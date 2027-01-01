/**
 * MeetingTranscriptDrawer — Feishu Minutes-inspired collapsible right transcript column (340px).
 * - Clean conversational timeline with timestamps and inline click-to-rename speaker labels
 *   (no bulky permanent speaker-rename toolbar).
 * - Live partial ASR draft flows naturally at the bottom during recording.
 * - Minimal bottom quick-note bar lets users append timestamped points effortlessly.
 */
import { type JSX, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale } from "../../lib/i18n";
import { G2, MOTION, ToneBadge, ToneButton, ToneIcon, ToneInput, ToneTooltip } from "../../ui";
import { formatTimestampMs, type TranscriptSegment } from "./meetingsBridge";

export interface MeetingTranscriptDrawerProps {
  segments: () => TranscriptSegment[];
  partialTranscript: () => string;
  renamingSpeaker: () => boolean;
  onAddManualSegment: (speaker: string, text: string) => void;
  onRenameSpeaker: (fromLabel: string, toLabel: string) => void;
  onExportTranscript: () => void;
  onClose: () => void;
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

export function MeetingTranscriptDrawer(props: MeetingTranscriptDrawerProps): JSX.Element {
  const isZh = () => resolvedLocale() === "zh-CN";
  const editingSpeakerKey = signal<string | null>(null);
  const renameDraft = signal("");
  const speakerDraft = signal("");
  const showSpeakerField = signal(false);
  const textDraft = signal("");

  const startInlineRename = (rawSpeaker: string) => {
    const key = rawSpeaker.trim() || "__unnamed__";
    editingSpeakerKey.set(key);
    renameDraft.set("");
  };

  const commitInlineRename = () => {
    const fromKey = editingSpeakerKey();
    const toLabel = renameDraft().trim();
    if (!fromKey || !toLabel) {
      editingSpeakerKey.set(null);
      return;
    }
    if (fromKey !== "__unnamed__" && fromKey === toLabel) {
      editingSpeakerKey.set(null);
      return;
    }
    props.onRenameSpeaker(fromKey, toLabel);
    editingSpeakerKey.set(null);
    renameDraft.set("");
  };

  const handleAdd = () => {
    const body = textDraft().trim();
    if (!body) return;
    props.onAddManualSegment(speakerDraft().trim(), body);
    textDraft.set("");
  };

  return (
    <View
      testID="meetings-transcript-pane"
      class="w-[348px] shrink-0 bg-sidebar/40 border-l border-border flex-col"
    >
      {/* Compact 46px Drawer Header */}
      <View class="h-[46px] px-4 border-b border-outline/40 flex-row items-center justify-between gap-2 shrink-0">
        <View class="flex-row items-center gap-2 min-w-0">
          <Text class="text-sm font-semibold text-foreground">
            {isZh() ? "逐字稿" : "Transcript"}
          </Text>
          <Text class="text-xs text-ink-tertiary tabular-nums">
            {String(props.segments().length)}
          </Text>
        </View>

        <View class="flex-row items-center gap-1 shrink-0">
          <Button
            testID="meetings-export-transcript-btn"
            accessibilityLabel={isZh() ? "导出听写稿" : "Export Transcript"}
            tooltip={<ToneTooltip label={isZh() ? "导出听写稿" : "Export Transcript"} />}
            style={MOTION.press}
            class="h-7 w-7 rounded-md items-center justify-center hover:bg-tint-field active:scale-[0.96]"
            onPress={() => props.onExportTranscript()}
          >
            <ToneIcon name="copy" size={13} class="tint-ink-secondary" />
          </Button>
          <Button
            testID="meetings-transcript-close-btn"
            accessibilityLabel={isZh() ? "收起逐字稿" : "Close transcript"}
            style={MOTION.press}
            class="h-7 w-7 rounded-md items-center justify-center hover:bg-tint-field active:scale-[0.96]"
            onPress={() => props.onClose()}
          >
            <ToneIcon name="x" size={14} class="tint-ink-secondary" />
          </Button>
        </View>
      </View>

      {/* Inline Speaker Rename Bar — ONLY mounts when user clicks a speaker name */}
      <If when={editingSpeakerKey() !== null}>
        <View
          testID="meetings-speaker-rename-bar"
          class="px-3 py-2.5 border-b border-border bg-surface flex-row items-center gap-1.5"
        >
          <View class="flex-1 min-w-0">
            <ToneInput
              testID="meetings-rename-to-input"
              value={renameDraft()}
              autoFocus={true}
              placeholder={
                editingSpeakerKey() && editingSpeakerKey() !== "__unnamed__"
                  ? isZh()
                    ? `将「${editingSpeakerKey()}」重命名为…`
                    : `Rename "${editingSpeakerKey()}" to…`
                  : isZh()
                    ? "输入本次会议发言人名称…"
                    : "Rename speaker for this meeting…"
              }
              onChange={(v) => renameDraft.set(v)}
              onSubmit={commitInlineRename}
            />
          </View>
          <ToneButton
            testID="meetings-rename-speaker-btn"
            variant="primary"
            size="sm"
            disabled={props.renamingSpeaker() || !renameDraft().trim()}
            label={isZh() ? "确定" : "Save"}
            onPress={commitInlineRename}
          />
          <Button
            accessibilityLabel={isZh() ? "取消" : "Cancel"}
            class="h-7 w-7 rounded-md items-center justify-center hover:bg-tint-field"
            onPress={() => editingSpeakerKey.set(null)}
          >
            <ToneIcon name="x" size={13} class="tint-ink-tertiary" />
          </Button>
        </View>
      </If>

      {/* Top Quick-Note Composer (clear of bottom-right global Toast overlay) */}
      <View class="px-3 py-2.5 border-b border-outline/40 bg-background/60 gap-2 shrink-0">
        <If when={showSpeakerField()}>
          <ToneInput
            testID="meetings-manual-speaker-input"
            value={speakerDraft()}
            placeholder={isZh() ? "发言人（选填，默认主持人）" : "Speaker (optional)"}
            onChange={(v) => speakerDraft.set(v)}
            prefix={<ToneIcon name="users" size={12} class="tint-ink-tertiary" />}
          />
        </If>
        <View class="flex-row items-center gap-1.5">
          <Button
            testID="meetings-manual-speaker-toggle"
            accessibilityLabel={isZh() ? "指定发言人" : "Set speaker"}
            tooltip={<ToneTooltip label={isZh() ? "指定发言人" : "Set speaker"} />}
            style={MOTION.press}
            class={`h-8 w-8 shrink-0 rounded-md items-center justify-center ${
              showSpeakerField() || speakerDraft().trim()
                ? "bg-tint-strong"
                : "hover:bg-tint-field"
            }`}
            onPress={() => showSpeakerField.update((v) => !v)}
          >
            <ToneIcon name="users" size={13} class="tint-ink-secondary" />
          </Button>
          <View class="flex-1 min-w-0">
            <ToneInput
              testID="meetings-manual-text-input"
              value={textDraft()}
              placeholder={isZh() ? "补充一条会议要点，回车添加…" : "Add a note and press Enter…"}
              onChange={(v) => textDraft.set(v)}
              onSubmit={handleAdd}
            />
          </View>
          <ToneButton
            testID="meetings-add-segment-btn"
            variant="secondary"
            size="sm"
            disabled={!textDraft().trim()}
            label={isZh() ? "添加" : "Add"}
            onPress={handleAdd}
          />
        </View>
      </View>

      {/* Conversational Transcript Stream */}
      <Scroll class="flex-1" contentClass="px-4 py-3.5 pb-8 gap-3.5">
        <If
          when={props.segments().length > 0 || props.partialTranscript().trim().length > 0}
          else={
            <View class="py-12 items-center gap-2">
              <ToneIcon name="align-left" size={18} class="tint-ink-tertiary" />
              <Text class="text-xs font-medium text-ink-secondary">
                {isZh() ? "暂无逐字稿记录" : "No transcript yet"}
              </Text>
              <Text class="text-[11px] text-ink-tertiary text-center leading-relaxed px-2">
                {isZh()
                  ? "开录后实时听写将在此滚动；也可在上方随时手动记下一条发言。"
                  : "Live speech appears here during recording, or add a note above."}
              </Text>
            </View>
          }
        >
          <View testID="meetings-segment-list" class="gap-3.5">
            <Each of={props.segments()} key={(seg) => seg.segmentId}>
              {(seg) => {
                const displaySpeaker = () =>
                  seg().speakerLabel ||
                  (seg().channel === "system"
                    ? isZh()
                      ? "系统音频"
                      : "System"
                    : isZh()
                      ? "本机麦克风"
                      : "Local Mic");
                const rawSpeaker = () => seg().speakerLabel || "";

                return (
                  <View testID={`meetings-segment-${seg().segmentId}`} class="gap-1">
                    <View class="flex-row items-center justify-between gap-2">
                      <View class="flex-row items-center gap-2 min-w-0">
                        <Button
                          testID={`meetings-speaker-chip-${seg().segmentId}`}
                          tooltip={
                            <ToneTooltip
                              label={isZh() ? "点击重命名发言人（仅本次会议）" : "Click to rename speaker"}
                            />
                          }
                          style={MOTION.hover}
                          class="rounded-sm px-1 py-0.5 -ml-1 hover:bg-tint-field flex-row items-center gap-1"
                          onPress={() => startInlineRename(rawSpeaker())}
                        >
                          <Text class="text-xs font-semibold text-foreground truncate">
                            {displaySpeaker()}
                          </Text>
                          <ToneIcon name="pencil" size={10} class="tint-ink-tertiary" />
                        </Button>
                        <Text class="text-[11px] font-mono text-ink-tertiary tabular-nums">
                          {formatTimestampMs(seg().startMs)}
                        </Text>
                      </View>
                      <If when={seg().channel === "system"}>
                        <ToneBadge
                          label={formatTranscriptChannelLabel(seg().channel, isZh())}
                          tone="accent"
                        />
                      </If>
                    </View>
                    <Text class="text-[13px] text-foreground/90 leading-relaxed">{seg().text}</Text>
                  </View>
                );
              }}
            </Each>

            {/* Live Partial ASR Utterance */}
            <If when={props.partialTranscript().trim().length > 0}>
              <View
                testID="meetings-partial-transcript"
                style={G2}
                class="rounded-[10px] bg-cobalt/8 border border-cobalt/20 px-3 py-2 gap-1"
              >
                <View class="flex-row items-center justify-between">
                  <Text class="text-[11px] font-medium text-cobalt">
                    {isZh() ? "实时听写中…" : "Listening…"}
                  </Text>
                  <ToneBadge label="ASR" tone="accent" />
                </View>
                <Text class="text-[13px] italic text-ink-secondary leading-relaxed">
                  {props.partialTranscript()}
                </Text>
              </View>
            </If>
          </View>
        </If>
      </Scroll>
    </View>
  );
}
