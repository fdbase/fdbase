/**
 * MediaSubPlugins — W30 Full-Media Knowledge Sub-Plugin Reference Views & Graceful Degradation
 * implementing ADR-0005 (`workspace_node` + `editor_embed` slots):
 * - `ext.photos`     — Balanced multi-column Photo Masonry / Waterfall gallery
 * - `ext.videos`     — Video player frame + synchronized interactive subtitle timeline
 * - `ext.audio`      — Monochrome audio waveform + merged meeting transcript view
 * - `ext.whiteboard` — Lightweight spatial card / sticky-note board
 * - `MediaPluginFallbackCard` — Unified ADR-0005 graceful degradation to `core.workspace` File card
 *   whenever any media sub-plugin is disabled in the active space (zero crash, zero Emoji).
 */
import { computed, Image, type JSX, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale } from "../../../lib/i18n";
import {
  G2,
  MOTION,
  ToneButton,
  ToneIcon,
  type ToneIconName,
  ToneInput,
  ToneSlider,
} from "../../../ui";

/* ==========================================================================
   ADR-0005 Media Sub-Plugin Registry & Pure Domain Helpers
   ========================================================================== */

export type MediaPluginId =
  | "ext.photos"
  | "ext.videos"
  | "ext.audio"
  | "ext.whiteboard";

export type MediaSlotMode = "workspace_node" | "editor_embed";

export interface MediaSubPluginSpec {
  id: MediaPluginId;
  nodeKind: "photo" | "video" | "audio" | "whiteboard";
  embedSlashCommand: string;
  uiSlots: readonly MediaSlotMode[];
  fallbackKind: "file";
  icon: ToneIconName;
  titleZh: string;
  titleEn: string;
  descZh: string;
  descEn: string;
  mimeTypes: readonly string[];
}

export const MEDIA_SUB_PLUGIN_REGISTRY: Record<MediaPluginId, MediaSubPluginSpec> = {
  "ext.photos": {
    id: "ext.photos",
    nodeKind: "photo",
    embedSlashCommand: "/photos",
    uiSlots: ["workspace_node", "editor_embed"],
    fallbackKind: "file",
    icon: "image",
    titleZh: "照片瀑布流",
    titleEn: "Photo Masonry",
    descZh: "自适应多列照片画廊与元信息浏览",
    descEn: "Balanced multi-column photo gallery",
    mimeTypes: ["image/jpeg", "image/png", "image/webp", "image/heic"],
  },
  "ext.videos": {
    id: "ext.videos",
    nodeKind: "video",
    embedSlashCommand: "/video",
    uiSlots: ["workspace_node", "editor_embed"],
    fallbackKind: "file",
    icon: "layers",
    titleZh: "视频字幕轴",
    titleEn: "Video Subtitle Player",
    descZh: "视频帧预览与可点选时间轴字幕联动",
    descEn: "Video playback with interactive subtitle timeline",
    mimeTypes: ["video/mp4", "video/quicktime", "video/webm"],
  },
  "ext.audio": {
    id: "ext.audio",
    nodeKind: "audio",
    embedSlashCommand: "/audio",
    uiSlots: ["workspace_node", "editor_embed"],
    fallbackKind: "file",
    icon: "mic",
    titleZh: "音频波形与会议合流",
    titleEn: "Audio Waveform & Transcript",
    descZh: "单色波形定位与说话人转写段落合并",
    descEn: "Monochrome waveform scrubber and merged meeting transcript",
    mimeTypes: ["audio/mpeg", "audio/wav", "audio/mp4", "audio/ogg"],
  },
  "ext.whiteboard": {
    id: "ext.whiteboard",
    nodeKind: "whiteboard",
    embedSlashCommand: "/whiteboard",
    uiSlots: ["workspace_node", "editor_embed"],
    fallbackKind: "file",
    icon: "palette",
    titleZh: "轻量空间白板",
    titleEn: "Spatial Whiteboard",
    descZh: "自由排布的卡片便签与结构化分区",
    descEn: "Lightweight spatial sticky-note & card canvas",
    mimeTypes: ["application/vnd.fdbase.whiteboard+json"],
  },
};

export function isMediaPluginId(value: string): value is MediaPluginId {
  return Object.prototype.hasOwnProperty.call(MEDIA_SUB_PLUGIN_REGISTRY, value);
}

/** Resolves the owning ADR-0005 media sub-plugin from a MIME type, if any. */
export function resolveMediaPluginForMime(mimeType: string): MediaPluginId | null {
  const normalized = mimeType.trim().toLowerCase();
  if (!normalized) return null;
  for (const spec of Object.values(MEDIA_SUB_PLUGIN_REGISTRY)) {
    if (spec.mimeTypes.includes(normalized)) {
      return spec.id;
    }
  }
  return null;
}

/** Returns true when `pluginId` is not active in the space and must degrade to a `core.workspace` File card. */
export function shouldDegradeMediaPlugin(
  pluginId: MediaPluginId,
  enabledPlugins: readonly string[],
): boolean {
  return !enabledPlugins.includes(pluginId);
}

/** Formats playback seconds into `MM:SS` or `H:MM:SS` for `tabular-nums` labels. */
export function formatMediaTimestamp(seconds: number): string {
  const safe = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return hrs > 0 ? `${hrs}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
}

/** Packs masonry items greedily into the shortest column using inverse aspect ratio height weights. */
export function distributeMasonryColumns<T extends { aspectRatio?: number }>(
  items: readonly T[],
  columnCount: number,
): T[][] {
  const cols = Math.max(1, Math.floor(columnCount));
  const buckets: T[][] = Array.from({ length: cols }, () => []);
  const heights: number[] = Array.from({ length: cols }, () => 0);

  for (const item of items) {
    let minIdx = 0;
    for (let i = 1; i < cols; i += 1) {
      if ((heights[i] ?? 0) < (heights[minIdx] ?? 0)) {
        minIdx = i;
      }
    }
    buckets[minIdx]?.push(item);
    const ratio = item.aspectRatio && item.aspectRatio > 0 ? item.aspectRatio : 1.33;
    heights[minIdx] = (heights[minIdx] ?? 0) + 1 / ratio;
  }
  return buckets;
}

export interface VideoSubtitleCue {
  id: string;
  startSec: number;
  endSec: number;
  text: string;
  speaker?: string;
}

/** Finds the active subtitle cue index for `currentSec` (`-1` when outside all cue ranges). */
export function findActiveSubtitleIndex(
  cues: readonly VideoSubtitleCue[],
  currentSec: number,
): number {
  for (let i = 0; i < cues.length; i += 1) {
    const cue = cues[i];
    if (cue && currentSec >= cue.startSec && currentSec <= cue.endSec) {
      return i;
    }
  }
  return -1;
}

export interface AudioTranscriptSegment {
  id: string;
  speaker: string;
  startSec: number;
  endSec: number;
  text: string;
}

export interface MergedTranscriptBlock {
  id: string;
  speaker: string;
  startSec: number;
  endSec: number;
  text: string;
  segmentCount: number;
}

/** Merges consecutive transcript segments from the same speaker within `maxGapSec` into clean meeting blocks. */
export function mergeAudioTranscriptSegments(
  segments: readonly AudioTranscriptSegment[],
  maxGapSec = 8,
): MergedTranscriptBlock[] {
  const merged: MergedTranscriptBlock[] = [];
  for (const seg of segments) {
    const prev = merged[merged.length - 1];
    if (
      prev &&
      prev.speaker === seg.speaker &&
      seg.startSec - prev.endSec <= maxGapSec
    ) {
      prev.endSec = Math.max(prev.endSec, seg.endSec);
      prev.text = `${prev.text} ${seg.text}`.trim();
      prev.segmentCount += 1;
    } else {
      merged.push({
        id: seg.id,
        speaker: seg.speaker,
        startSec: seg.startSec,
        endSec: seg.endSec,
        text: seg.text.trim(),
        segmentCount: 1,
      });
    }
  }
  return merged;
}

/* ==========================================================================
   1. Unified Graceful Degradation Card (`MediaPluginFallbackCard`)
   ========================================================================== */

export interface MediaFileMeta {
  fileName: string;
  mimeType: string;
  sizeLabel?: string;
  targetUri: string;
}

export interface MediaPluginFallbackCardProps {
  pluginId: MediaPluginId;
  file: MediaFileMeta;
  slot?: MediaSlotMode;
  onOpenOriginalFile?: (uri: string) => void;
  onEnablePlugin?: (pluginId: MediaPluginId) => void;
}

export function MediaPluginFallbackCard(
  props: MediaPluginFallbackCardProps,
): JSX.Element {
  const isEn = () => resolvedLocale() === "en";
  const spec = () => MEDIA_SUB_PLUGIN_REGISTRY[props.pluginId];

  return (
    <View
      testID={`media-fallback-card-${props.pluginId}`}
      style={G2}
      class="w-full rounded-[12px] border border-border bg-surface p-3.5 gap-2.5 flex-col"
    >
      <View class="flex-row items-center justify-between gap-2">
        <View class="flex-row items-center gap-2.5 flex-1 min-w-0">
          <View
            style={G2}
            class="h-9 w-9 rounded-[8px] bg-tint-field items-center justify-center shrink-0"
          >
            <ToneIcon name="file" size={16} class="tint-ink-secondary" />
          </View>
          <View class="flex-1 min-w-0 flex-col gap-0.5">
            <Text class="text-base font-medium text-foreground truncate">
              {props.file.fileName}
            </Text>
            <Text class="text-xs text-ink-tertiary tabular-nums truncate">
              {`${props.file.mimeType}${props.file.sizeLabel ? ` · ${props.file.sizeLabel}` : ""}`}
            </Text>
          </View>
        </View>

        <View class="flex-row items-center gap-1 px-2 py-0.5 rounded-[6px] bg-tint-group shrink-0">
          <ToneIcon name="lock" size={12} class="tint-ink-tertiary" />
          <Text class="text-xs text-ink-tertiary">
            {isEn() ? "Plugin disabled" : "插件已停用"}
          </Text>
        </View>
      </View>

      <Text
        testID="media-fallback-hint"
        class="text-sm text-ink-secondary leading-relaxed"
      >
        {isEn()
          ? `"${spec().titleEn}" is disabled. Original file data is preserved.`
          : `「${spec().titleZh}」未启用，原数据已保留。`}
      </Text>

      <View class="flex-row items-center gap-2">
        <If when={Boolean(props.onOpenOriginalFile)}>
          <ToneButton
            label={isEn() ? "Open original file" : "打开原件"}
            variant="secondary"
            size="sm"
            testID="media-fallback-open-file"
            onPress={() => props.onOpenOriginalFile?.(props.file.targetUri)}
          />
        </If>
        <If when={Boolean(props.onEnablePlugin)}>
          <ToneButton
            label={isEn() ? "Enable plugin" : "重新启用插件"}
            variant="ghost"
            size="sm"
            testID="media-fallback-enable-plugin"
            onPress={() => props.onEnablePlugin?.(props.pluginId)}
          />
        </If>
      </View>
    </View>
  );
}

/* ==========================================================================
   2. `ext.photos` — Photo Masonry / Waterfall Gallery
   ========================================================================== */

export interface PhotoGalleryItem {
  id: string;
  title: string;
  src: string;
  aspectRatio?: number;
  dimensionsLabel?: string;
  tag?: string;
}

export interface PhotosMasonryViewProps {
  title: string;
  items: readonly PhotoGalleryItem[];
  columns?: number;
  slot?: MediaSlotMode;
  onSelectPhoto?: (item: PhotoGalleryItem) => void;
}

export function PhotosMasonryView(props: PhotosMasonryViewProps): JSX.Element {
  const isEn = () => resolvedLocale() === "en";
  const selectedId = signal<string | null>(null);
  const activeTag = signal<string>("all");

  const tags = computed(() => {
    const set = new Set<string>();
    for (const item of props.items) {
      if (item.tag) set.add(item.tag);
    }
    return ["all", ...Array.from(set)];
  });

  const filteredItems = computed(() => {
    const tag = activeTag();
    return tag === "all" ? props.items : props.items.filter((i) => i.tag === tag);
  });

  const columnsData = computed(() =>
    distributeMasonryColumns(filteredItems(), props.columns ?? (props.slot === "editor_embed" ? 2 : 3)),
  );

  return (
    <View
      testID="media-photos-view"
      style={G2}
      class="w-full rounded-[12px] border border-border bg-background p-3.5 gap-3 flex-col"
    >
      <View class="flex-row items-center justify-between gap-2">
        <View class="flex-row items-center gap-2">
          <ToneIcon name="image" size={15} class="tint-ink-secondary" />
          <Text class="text-base font-semibold text-foreground">{props.title}</Text>
          <Text class="text-xs text-ink-tertiary tabular-nums">
            {`${filteredItems().length}`}
          </Text>
        </View>

        <If when={tags().length > 1}>
          <View class="flex-row items-center gap-1">
            <Each of={tags()} key={(tag) => tag}>
              {(tag) => (
                <Button
                  testID={`photos-tag-${tag()}`}
                  style={MOTION.hover}
                  class={`min-h-7 px-2.5 py-0.5 rounded-[6px] items-center justify-center ${
                    activeTag() === tag() ? "bg-tint-strong" : "hover:bg-tint-field"
                  }`}
                  onPress={() => activeTag.set(tag())}
                >
                  <Text
                    class={`text-base ${
                      activeTag() === tag() ? "font-medium text-foreground" : "text-ink-secondary"
                    }`}
                  >
                    {tag() === "all" ? (isEn() ? "All" : "全部") : tag()}
                  </Text>
                </Button>
              )}
            </Each>
          </View>
        </If>
      </View>

      <View class="flex-row items-start gap-2.5" testID="photos-masonry-columns">
        <Each of={columnsData()} key={(_, idx) => `col-${idx}`}>
          {(col) => (
            <View class="flex-1 flex-col gap-2.5">
              <Each of={col()} key={(item) => item.id}>
                {(item) => {
                  const isPicked = () => selectedId() === item().id;
                  const heightPx = () =>
                    Math.round(160 / (item().aspectRatio && item().aspectRatio! > 0 ? item().aspectRatio! : 1.33));
                  return (
                    <Button
                      testID={`photo-card-${item().id}`}
                      accessibilityLabel={item().title}
                      style={{ ...G2, ...MOTION.press }}
                      class={`w-full rounded-[10px] overflow-hidden border flex-col items-start active:scale-[0.985] ${
                        isPicked() ? "border-foreground" : "border-border hover:border-outline"
                      }`}
                      onPress={() => {
                        selectedId.set(item().id);
                        props.onSelectPhoto?.(item());
                      }}
                    >
                      <View
                        style={{ height: Math.max(96, Math.min(220, heightPx())) }}
                        class="w-full bg-surface overflow-hidden"
                      >
                        <Image
                          src={item().src}
                          style={{ width: "100%", height: "100%", objectFit: "cover" }}
                        />
                      </View>
                      <View class="w-full px-2.5 py-1.5 bg-surface flex-row items-center justify-between gap-2">
                        <Text class="text-base text-foreground truncate flex-1">
                          {item().title}
                        </Text>
                        <If when={Boolean(item().dimensionsLabel)}>
                          <Text class="text-xs text-ink-tertiary tabular-nums shrink-0">
                            {item().dimensionsLabel ?? ""}
                          </Text>
                        </If>
                      </View>
                    </Button>
                  );
                }}
              </Each>
            </View>
          )}
        </Each>
      </View>
    </View>
  );
}

/* ==========================================================================
   3. `ext.videos` — Video Player with Interactive Subtitle Timeline
   ========================================================================== */

export interface VideoSubtitlePlayerViewProps {
  title: string;
  posterSrc?: string;
  durationSec: number;
  cues: readonly VideoSubtitleCue[];
  slot?: MediaSlotMode;
  onSeek?: (seconds: number) => void;
}

export function VideoSubtitlePlayerView(
  props: VideoSubtitlePlayerViewProps,
): JSX.Element {
  const isEn = () => resolvedLocale() === "en";
  const currentSec = signal<number>(0);
  const playing = signal<boolean>(false);

  const safeDuration = computed(() => Math.max(1, Math.round(props.durationSec)));
  const activeCueIdx = computed(() => findActiveSubtitleIndex(props.cues, currentSec()));
  const activeCue = computed(() =>
    activeCueIdx() >= 0 ? props.cues[activeCueIdx()] ?? null : null,
  );

  const seekTo = (nextSec: number) => {
    const clamped = Math.max(0, Math.min(safeDuration(), Math.round(nextSec)));
    currentSec.set(clamped);
    props.onSeek?.(clamped);
  };

  return (
    <View
      testID="media-videos-view"
      style={G2}
      class="w-full rounded-[12px] border border-border bg-background overflow-hidden flex-col"
    >
      {/* 16:9 Stage with live caption overlay */}
      <View class="w-full h-[210px] bg-surface relative items-center justify-center overflow-hidden">
        <If when={Boolean(props.posterSrc)}>
          <Image
            src={props.posterSrc!}
            style={{ width: "100%", height: "100%", objectFit: "cover" }}
          />
        </If>
        <If when={!props.posterSrc}>
          <View class="flex-col items-center gap-1.5">
            <ToneIcon name="layers" size={24} class="tint-ink-tertiary" />
            <Text class="text-sm text-ink-tertiary">{props.title}</Text>
          </View>
        </If>

        <If when={Boolean(activeCue())}>
          <View
            testID="video-active-caption"
            style={{
              ...G2,
              position: "absolute",
              bottom: 12,
              left: 16,
              right: 16,
              backgroundColor: "rgba(18, 18, 20, 0.78)",
            }}
            class="px-3 py-1.5 rounded-[8px] items-center"
          >
            <Text class="text-base text-white">{activeCue()?.text ?? ""}</Text>
          </View>
        </If>
      </View>

      {/* Transport & Scrubber */}
      <View class="px-3.5 py-2.5 border-t border-border bg-surface flex-row items-center justify-between gap-3">
        <View class="flex-row items-center gap-1.5">
          <ToneButton
            label={playing() ? (isEn() ? "Pause" : "暂停") : isEn() ? "Play" : "播放"}
            variant="secondary"
            size="sm"
            testID="video-play-toggle"
            onPress={() => playing.update((v) => !v)}
          />
          <Button
            testID="video-seek-back"
            accessibilityLabel="-10s"
            style={MOTION.press}
            class="min-h-7 px-2.5 py-0.5 rounded-[6px] items-center justify-center hover:bg-tint-field active:scale-[0.96]"
            onPress={() => seekTo(currentSec() - 10)}
          >
            <Text class="text-base text-ink-secondary tabular-nums">-10s</Text>
          </Button>
          <Button
            testID="video-seek-forward"
            accessibilityLabel="+10s"
            style={MOTION.press}
            class="min-h-7 px-2.5 py-0.5 rounded-[6px] items-center justify-center hover:bg-tint-field active:scale-[0.96]"
            onPress={() => seekTo(currentSec() + 10)}
          >
            <Text class="text-base text-ink-secondary tabular-nums">+10s</Text>
          </Button>
        </View>

        <ToneSlider
          testID="video-scrubber"
          min={0}
          max={safeDuration()}
          step={1}
          value={currentSec()}
          valueLabel={`${formatMediaTimestamp(currentSec())} / ${formatMediaTimestamp(safeDuration())}`}
          onChange={seekTo}
        />
      </View>

      {/* Interactive Subtitle Timeline */}
      <Scroll class="max-h-[180px] border-t border-border" contentClass="p-2 gap-1">
        <Each of={props.cues} key={(cue) => cue.id}>
          {(cue, idx) => {
            const isCurrent = () => activeCueIdx() === idx();
            return (
              <Button
                testID={`video-cue-${cue().id}`}
                style={MOTION.hover}
                class={`w-full flex-row items-start gap-2.5 px-2.5 py-1.5 rounded-[8px] ${
                  isCurrent() ? "bg-tint-strong" : "hover:bg-tint-field"
                }`}
                onPress={() => seekTo(cue().startSec)}
              >
                <Text class="text-xs text-ink-tertiary font-mono tabular-nums shrink-0 pt-0.5">
                  {formatMediaTimestamp(cue().startSec)}
                </Text>
                <Text
                  class={`text-base flex-1 ${
                    isCurrent() ? "font-medium text-foreground" : "text-ink-secondary"
                  }`}
                >
                  {cue().text}
                </Text>
              </Button>
            );
          }}
        </Each>
      </Scroll>
    </View>
  );
}

/* ==========================================================================
   4. `ext.audio` — Audio Waveform & Meeting Transcript Merger
   ========================================================================== */

export interface AudioWaveformTranscriptViewProps {
  title: string;
  durationSec: number;
  peaks: readonly number[];
  segments: readonly AudioTranscriptSegment[];
  initialSec?: number;
  slot?: MediaSlotMode;
  onSeek?: (seconds: number) => void;
}

export function AudioWaveformTranscriptView(
  props: AudioWaveformTranscriptViewProps,
): JSX.Element {
  const isEn = () => resolvedLocale() === "en";
  const safeDuration = computed(() => Math.max(1, Math.round(props.durationSec)));
  const initialPos = Math.max(
    0,
    Math.min(
      Math.max(1, Math.round(props.durationSec)),
      Math.round(props.initialSec ?? (props.segments[0]?.endSec ?? 0)),
    ),
  );
  const currentSec = signal<number>(initialPos);
  const playing = signal<boolean>(false);
  const queryInput = signal<string>("");
  const queryCommitted = signal<string>("");

  const mergedBlocks = computed(() => mergeAudioTranscriptSegments(props.segments));
  const peakRange = computed(() => {
    let min = Number.POSITIVE_INFINITY;
    let max = Number.NEGATIVE_INFINITY;
    for (const p of props.peaks) {
      if (Number.isFinite(p)) {
        if (p < min) min = p;
        if (p > max) max = p;
      }
    }
    if (!Number.isFinite(min) || !Number.isFinite(max) || max - min < 0.05) {
      return { min: 0, span: 1 };
    }
    return { min, span: max - min };
  });
  const visibleBlocks = computed(() => {
    const q = queryCommitted().trim().toLowerCase();
    if (!q) return mergedBlocks();
    return mergedBlocks().filter(
      (b) =>
        b.speaker.toLowerCase().includes(q) || b.text.toLowerCase().includes(q),
    );
  });

  const seekTo = (nextSec: number) => {
    const clamped = Math.max(0, Math.min(safeDuration(), Math.round(nextSec)));
    currentSec.set(clamped);
    props.onSeek?.(clamped);
  };

  return (
    <View
      testID="media-audio-view"
      style={G2}
      class="w-full rounded-[12px] border border-border bg-background p-3.5 pb-4 gap-3 flex-col"
    >
      <View class="flex-row items-center justify-between gap-2">
        <View class="flex-row items-center gap-2">
          <ToneIcon name="mic" size={15} class="tint-ink-secondary" />
          <Text class="text-base font-semibold text-foreground">{props.title}</Text>
        </View>
        <View class="flex-row items-center gap-2">
          <Text class="text-xs text-ink-tertiary font-mono tabular-nums">
            {`${formatMediaTimestamp(currentSec())} / ${formatMediaTimestamp(safeDuration())}`}
          </Text>
          <ToneButton
            label={playing() ? (isEn() ? "Pause" : "暂停") : isEn() ? "Play" : "播放"}
            variant="secondary"
            size="sm"
            testID="audio-play-toggle"
            onPress={() => playing.update((v) => !v)}
          />
        </View>
      </View>

      {/* Monochrome Geometric Waveform Bar Strip (18%–95% dynamic height, crisp played contrast) */}
      <View
        testID="audio-waveform-bars"
        class="h-[56px] w-full px-2.5 py-1.5 rounded-[8px] bg-surface border border-border/60 flex-row items-center gap-1"
      >
        <Each of={props.peaks} key={(_, idx) => `pk-${idx}`}>
          {(peak, idx) => {
            const barSec = () =>
              Math.round(((idx() + 0.5) / Math.max(1, props.peaks.length)) * safeDuration());
            const played = () =>
              barSec() <= currentSec() || (currentSec() === 0 && idx() === 0);
            const heightPx = () => {
              const raw = Number.isFinite(peak()) ? Math.max(0, Math.min(1, peak())) : 0.3;
              const { min, span } = peakRange();
              const norm = Math.max(0, Math.min(1, (raw - min) / span));
              return Math.max(8, Math.min(42, Math.round(44 * (0.18 + norm * 0.77))));
            };
            return (
              <Button
                testID={`audio-wave-bar-${idx()}`}
                accessibilityLabel={formatMediaTimestamp(barSec())}
                class="flex-1 h-full items-center justify-center"
                onPress={() => seekTo(barSec())}
              >
                <View
                  style={{ height: heightPx() }}
                  class={`w-[4px] rounded-full ${
                    played() ? "bg-foreground" : "bg-ink-tertiary"
                  }`}
                />
              </Button>
            );
          }}
        </Each>
      </View>

      {/* IME-guarded transcript search */}
      <ToneInput
        value={queryInput()}
        placeholder={isEn() ? "Filter transcript or speaker…" : "筛选说话人或转写关键词…"}
        testID="audio-transcript-search"
        prefix={<ToneIcon name="search" size={14} class="tint-ink-tertiary" />}
        onChange={(v) => queryInput.set(v)}
        onCommittedChange={(v) => queryCommitted.set(v)}
      />

      {/* Merged Meeting Transcript Blocks */}
      <Scroll class="max-h-[200px]" contentClass="gap-2 pb-4">
        <Each of={visibleBlocks()} key={(block) => block.id}>
          {(block) => {
            const isActiveBlock = () =>
              currentSec() >= block().startSec && currentSec() <= block().endSec;
            return (
              <Button
                testID={`audio-transcript-${block().id}`}
                style={MOTION.hover}
                class={`w-full px-3 pt-2.5 pb-3.5 rounded-[8px] border flex-col items-start gap-1 ${
                  isActiveBlock()
                    ? "bg-tint-field border-outline"
                    : "bg-surface border-transparent hover:bg-tint-field"
                }`}
                onPress={() => seekTo(block().startSec)}
              >
                <View class="w-full flex-row items-center justify-between gap-2">
                  <Text class="text-base font-medium text-foreground">{block().speaker}</Text>
                  <Text class="text-xs text-ink-tertiary font-mono tabular-nums">
                    {formatMediaTimestamp(block().startSec)}
                  </Text>
                </View>
                <Text class="text-base text-ink-secondary leading-relaxed">{block().text}</Text>
              </Button>
            );
          }}
        </Each>
      </Scroll>
    </View>
  );
}

/* ==========================================================================
   5. `ext.whiteboard` — Lightweight Spatial Card / Sticky-Note Board
   ========================================================================== */

export interface WhiteboardCard {
  id: string;
  title: string;
  x: number;
  y: number;
  group?: string;
}

export interface WhiteboardSpatialViewProps {
  title: string;
  initialCards: readonly WhiteboardCard[];
  slot?: MediaSlotMode;
  onChangeCards?: (cards: WhiteboardCard[]) => void;
}

export function WhiteboardSpatialView(
  props: WhiteboardSpatialViewProps,
): JSX.Element {
  const isEn = () => resolvedLocale() === "en";
  const cards = signal<WhiteboardCard[]>([...props.initialCards]);
  const selectedId = signal<string | null>(props.initialCards[0]?.id ?? null);
  const newCardDraft = signal<string>("");

  const commitCards = (next: WhiteboardCard[]) => {
    cards.set(next);
    props.onChangeCards?.(next);
  };

  const handleAddCard = () => {
    const title = newCardDraft().trim();
    if (!title) return;
    const idx = cards().length;
    const created: WhiteboardCard = {
      id: `wb-${Date.now()}-${idx}`,
      title,
      x: 16 + (idx % 3) * 168,
      y: 16 + Math.floor(idx / 3) * 86,
    };
    commitCards([...cards(), created]);
    selectedId.set(created.id);
    newCardDraft.set("");
  };

  const nudgeSelected = (dx: number, dy: number) => {
    const id = selectedId();
    if (!id) return;
    commitCards(
      cards().map((c) =>
        c.id === id
          ? { ...c, x: Math.max(8, c.x + dx), y: Math.max(8, c.y + dy) }
          : c,
      ),
    );
  };

  const removeSelected = () => {
    const id = selectedId();
    if (!id) return;
    const remaining = cards().filter((c) => c.id !== id);
    commitCards(remaining);
    selectedId.set(remaining[0]?.id ?? null);
  };

  return (
    <View
      testID="media-whiteboard-view"
      style={G2}
      class="w-full rounded-[12px] border border-border bg-background p-3.5 gap-3 flex-col"
    >
      <View class="flex-row items-center justify-between gap-2">
        <View class="flex-row items-center gap-2">
          <ToneIcon name="palette" size={15} class="tint-ink-secondary" />
          <Text class="text-base font-semibold text-foreground">{props.title}</Text>
          <Text class="text-xs text-ink-tertiary tabular-nums">
            {`${cards().length}`}
          </Text>
        </View>

        <If when={Boolean(selectedId())}>
          <View class="flex-row items-center gap-1">
            <Button
              testID="whiteboard-nudge-right"
              accessibilityLabel="Move right"
              style={MOTION.press}
              class="h-7 w-7 rounded-[6px] items-center justify-center hover:bg-tint-field active:scale-[0.95]"
              onPress={() => nudgeSelected(24, 0)}
            >
              <ToneIcon name="chevron-right" size={13} class="tint-ink-secondary" />
            </Button>
            <Button
              testID="whiteboard-delete-card"
              accessibilityLabel={isEn() ? "Delete card" : "删除卡片"}
              style={MOTION.press}
              class="h-7 w-7 rounded-[6px] items-center justify-center hover:bg-tint-field active:scale-[0.95]"
              onPress={removeSelected}
            >
              <ToneIcon name="trash-2" size={13} class="tint-destructive" />
            </Button>
          </View>
        </If>
      </View>

      <View class="flex-row items-center gap-2">
        <View class="flex-1">
          <ToneInput
            value={newCardDraft()}
            placeholder={isEn() ? "Add a spatial card…" : "输入新便签卡片内容…"}
            testID="whiteboard-card-input"
            onChange={(v) => newCardDraft.set(v)}
            onSubmit={handleAddCard}
          />
        </View>
        <ToneButton
          label={isEn() ? "Add card" : "添加卡片"}
          variant="secondary"
          size="md"
          testID="whiteboard-add-card-btn"
          onPress={handleAddCard}
        />
      </View>

      {/* Spatial Canvas */}
      <View
        testID="whiteboard-canvas"
        style={G2}
        class="w-full h-[220px] rounded-[10px] bg-surface border border-border relative overflow-hidden"
      >
        <Each of={cards()} key={(card) => card.id}>
          {(card) => {
            const isActive = () => selectedId() === card().id;
            return (
              <Button
                testID={`whiteboard-card-${card().id}`}
                style={{
                  ...G2,
                  ...MOTION.press,
                  position: "absolute",
                  left: card().x,
                  top: card().y,
                  width: 152,
                }}
                class={`p-2.5 rounded-[10px] bg-background border flex-col items-start gap-1 shadow-tone-s ${
                  isActive() ? "border-foreground" : "border-border hover:border-outline"
                }`}
                onPress={() => selectedId.set(card().id)}
              >
                <If when={Boolean(card().group)}>
                  <Text class="text-xs text-ink-tertiary">{card().group ?? ""}</Text>
                </If>
                <Text class="text-base font-medium text-foreground">{card().title}</Text>
              </Button>
            );
          }}
        </Each>
      </View>
    </View>
  );
}

/* ==========================================================================
   6. Unified ADR-0005 Slot Host with Automatic Graceful Degradation
   ========================================================================== */

export interface MediaSubPluginHostProps {
  pluginId: MediaPluginId;
  enabledPlugins: readonly string[];
  file: MediaFileMeta;
  slot?: MediaSlotMode;
  onOpenOriginalFile?: (uri: string) => void;
  onEnablePlugin?: (pluginId: MediaPluginId) => void;
  photos?: readonly PhotoGalleryItem[];
  videoDurationSec?: number;
  videoPosterSrc?: string;
  videoCues?: readonly VideoSubtitleCue[];
  audioDurationSec?: number;
  audioPeaks?: readonly number[];
  audioSegments?: readonly AudioTranscriptSegment[];
  whiteboardCards?: readonly WhiteboardCard[];
}

export function MediaSubPluginHost(props: MediaSubPluginHostProps): JSX.Element {
  const degraded = computed(() =>
    shouldDegradeMediaPlugin(props.pluginId, props.enabledPlugins),
  );

  return (
    <View testID={`media-plugin-host-${props.pluginId}`} class="w-full flex-col">
      <If when={degraded()}>
        <MediaPluginFallbackCard
          pluginId={props.pluginId}
          file={props.file}
          slot={props.slot}
          onOpenOriginalFile={props.onOpenOriginalFile}
          onEnablePlugin={props.onEnablePlugin}
        />
      </If>

      <If when={!degraded() && props.pluginId === "ext.photos"}>
        <PhotosMasonryView
          title={props.file.fileName}
          items={props.photos ?? []}
          slot={props.slot}
        />
      </If>

      <If when={!degraded() && props.pluginId === "ext.videos"}>
        <VideoSubtitlePlayerView
          title={props.file.fileName}
          posterSrc={props.videoPosterSrc}
          durationSec={props.videoDurationSec ?? 60}
          cues={props.videoCues ?? []}
          slot={props.slot}
        />
      </If>

      <If when={!degraded() && props.pluginId === "ext.audio"}>
        <AudioWaveformTranscriptView
          title={props.file.fileName}
          durationSec={props.audioDurationSec ?? 60}
          peaks={props.audioPeaks ?? [0.2, 0.5, 0.8, 0.4, 0.7, 0.3]}
          segments={props.audioSegments ?? []}
          slot={props.slot}
        />
      </If>

      <If when={!degraded() && props.pluginId === "ext.whiteboard"}>
        <WhiteboardSpatialView
          title={props.file.fileName}
          initialCards={props.whiteboardCards ?? []}
          slot={props.slot}
        />
      </If>
    </View>
  );
}
