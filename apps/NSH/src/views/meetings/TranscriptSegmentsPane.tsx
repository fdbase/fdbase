/**
 * TranscriptSegmentsPane — Live / offline segmented transcript list with manual note
 * insertion and local offline audio spool queue management.
 */
import { type JSX, signal, Text, View } from "nsh";
import { resolvedLocale } from "../../lib/i18n";
import type { AudioSpoolItem } from "../../lib/types";
import { G2, ToneBadge, ToneButton, ToneEmpty, ToneInput } from "../../ui";
import { formatTimestampMs, type TranscriptSegment } from "./meetingsBridge";

export interface TranscriptSegmentsPaneProps {
  segments: () => TranscriptSegment[];
  spoolItems: () => AudioSpoolItem[];
  onAddManualSegment: (speaker: string, text: string) => void;
  onExportTranscript: () => void;
  onRetrySpool: (id: string) => void;
  onDeleteSpool: (id: string) => void;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatTranscriptChannelLabel(channel: string, isZh: boolean): string {
  switch (channel.trim().toLowerCase()) {
    case "mic":
      return isZh ? "麦克风" : "Mic";
    case "system":
      return isZh ? "系统音频" : "System";
    case "dual_lr":
      return isZh ? "双轨采集" : "Dual Track";
    case "mixed":
      return isZh ? "混音" : "Mixed";
    default:
      return channel;
  }
}

export function formatSpoolStatusLabel(status: string, isZh: boolean): string {
  switch (status.trim().toLowerCase()) {
    case "pending":
      return isZh ? "待上传" : "Pending";
    case "uploading":
      return isZh ? "上传中" : "Uploading";
    case "failed":
      return isZh ? "上传失败" : "Failed";
    case "uploaded":
    case "done":
      return isZh ? "已上传" : "Uploaded";
    default:
      return status;
  }
}

export function TranscriptSegmentsPane(props: TranscriptSegmentsPaneProps): JSX.Element {
  const isZh = () => resolvedLocale() === "zh-CN";
  const speakerDraft = signal("");
  const textDraft = signal("");

  const handleAdd = () => {
    const body = textDraft().trim();
    if (!body) return;
    props.onAddManualSegment(speakerDraft().trim(), body);
    textDraft.set("");
  };

  return (
    <View testID="meetings-transcript-pane" class="gap-4 flex-1 min-w-0">
      {/* Segmented Transcript List */}
      <View style={G2} class="rounded-[16px] bg-surface border border-border p-4 gap-3">
        <View class="flex-row items-center justify-between gap-2">
          <View class="gap-0.5">
            <Text class="text-base font-semibold text-foreground">
              {isZh() ? "离线听写分段" : "Offline Transcript Segments"}
            </Text>
            <Text class="text-xs text-ink-tertiary tabular-nums">
              {isZh()
                ? `共 ${props.segments().length} 条时间戳分段（零跨会议声纹）`
                : `${props.segments().length} timestamped segments (zero cross-meeting voiceprint)`}
            </Text>
          </View>
          <ToneButton
            testID="meetings-export-transcript-btn"
            variant="secondary"
            size="sm"
            label={isZh() ? "导出听写稿" : "Export Transcript"}
            onPress={() => props.onExportTranscript()}
          />
        </View>

        <If
          when={props.segments().length > 0}
          else={
            <ToneEmpty
              title={isZh() ? "暂无听写分段" : "No transcript segments yet"}
              description={
                isZh()
                  ? "点击上方「一键开录」或在下方补充一条会议要点，即可生成结构化纪要与待办。"
                  : "Start recording above or add a transcript note below to generate structured minutes."
              }
            />
          }
        >
          <View testID="meetings-segment-list" class="gap-2">
            <Each of={props.segments()} key={(seg) => seg.segmentId}>
              {(seg) => (
                <View
                  testID={`meetings-segment-${seg().segmentId}`}
                  class="rounded-[10px] bg-background border border-border px-3 py-2.5 gap-1"
                >
                  <View class="flex-row items-center justify-between gap-2">
                    <View class="flex-row items-center gap-2">
                      <Text class="text-xs font-mono text-ink-tertiary tabular-nums">
                        {`[${formatTimestampMs(seg().startMs)}]`}
                      </Text>
                      <Text class="text-xs font-medium text-foreground">
                        {seg().speakerLabel || (seg().channel === "system" ? (isZh() ? "系统音频" : "System") : isZh() ? "本机麦克风" : "Local Mic")}
                      </Text>
                    </View>
                    <ToneBadge
                      label={formatTranscriptChannelLabel(seg().channel, isZh())}
                      tone={seg().channel === "system" ? "accent" : "neutral"}
                    />
                  </View>
                  <Text class="text-sm text-foreground leading-relaxed">{seg().text}</Text>
                </View>
              )}
            </Each>
          </View>
        </If>

        {/* Quick Append Transcript / Note Line */}
        <View class="flex-row items-center gap-2 pt-1">
          <View class="w-[120px] shrink-0">
            <ToneInput
              testID="meetings-manual-speaker-input"
              value={speakerDraft()}
              placeholder={isZh() ? "发言人" : "Speaker"}
              onChange={(v) => speakerDraft.set(v)}
            />
          </View>
          <View class="flex-1 min-w-0">
            <ToneInput
              testID="meetings-manual-text-input"
              value={textDraft()}
              placeholder={
                isZh()
                  ? "补充听写内容（含「决定/结论」或「待办/跟进」将自动抽取）"
                  : "Add segment text (decisions & action items auto-extracted)"
              }
              onChange={(v) => textDraft.set(v)}
              onSubmit={handleAdd}
            />
          </View>
          <ToneButton
            testID="meetings-add-segment-btn"
            variant="secondary"
            size="sm"
            label={isZh() ? "添加分段" : "Add"}
            onPress={handleAdd}
          />
        </View>
      </View>

      {/* Offline Audio Spool Queue */}
      <View style={G2} class="rounded-[16px] bg-surface border border-border p-4 gap-3">
        <View class="flex-row items-center justify-between">
          <Text class="text-sm font-semibold text-foreground">
            {isZh() ? "离线音频队列 (Local Spool)" : "Offline Audio Spool"}
          </Text>
          <ToneBadge label={String(props.spoolItems().length)} tone="neutral" />
        </View>
        <If
          when={props.spoolItems().length > 0}
          else={
            <Text class="text-xs text-ink-tertiary">
              {isZh() ? "当前无待同步的离线录音文件。" : "No pending offline recordings in spool."}
            </Text>
          }
        >
          <View class="gap-2">
            <Each of={props.spoolItems()} key={(item) => item.id}>
              {(item) => (
                <View
                  testID={`meetings-spool-${item().id}`}
                  class="flex-row items-center justify-between gap-2 rounded-[10px] bg-background border border-border px-3 py-2"
                >
                  <View class="flex-1 min-w-0 gap-0.5">
                    <Text class="text-sm font-medium text-foreground truncate">
                      {item().title || item().id}
                    </Text>
                    <Text class="text-xs text-ink-tertiary tabular-nums">
                      {`${formatBytes(item().sizeBytes)} · ${formatSpoolStatusLabel(item().status, isZh())}`}
                    </Text>
                  </View>
                  <View class="flex-row items-center gap-1.5 shrink-0">
                    <ToneButton
                      testID={`meetings-spool-retry-${item().id}`}
                      variant="secondary"
                      size="sm"
                      label={isZh() ? "重试上传" : "Retry"}
                      onPress={() => props.onRetrySpool(item().id)}
                    />
                    <ToneButton
                      testID={`meetings-spool-delete-${item().id}`}
                      variant="ghost"
                      size="sm"
                      label={isZh() ? "删除" : "Delete"}
                      onPress={() => props.onDeleteSpool(item().id)}
                    />
                  </View>
                </View>
              )}
            </Each>
          </View>
        </If>
      </View>
    </View>
  );
}
