/**
 * TranscriptSegmentsPane — Live / offline segmented transcript list with live partial ASR draft,
 * PIPL-compliant single-meeting speaker rename, manual note insertion, and local offline audio
 * spool queue management.
 */
import { type JSX, signal, Text, View } from "nsh";
import type { SelectItem } from "nsh/base";
import { resolvedLocale } from "../../lib/i18n";
import type { AudioSpoolItem } from "../../lib/types";
import { G2, ToneBadge, ToneButton, ToneEmpty, ToneInput } from "../../ui";
import { StyledSelect } from "../workspace/StyledSelect";
import { formatTimestampMs, type TranscriptSegment } from "./meetingsBridge";

export interface TranscriptSegmentsPaneProps {
  segments: () => TranscriptSegment[];
  partialTranscript: () => string;
  spoolItems: () => AudioSpoolItem[];
  renamingSpeaker: () => boolean;
  onAddManualSegment: (speaker: string, text: string) => void;
  onRenameSpeaker: (fromLabel: string, toLabel: string) => void;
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
  const renameFrom = signal("");
  const renameTo = signal("");

  const uniqueSpeakers = (): string[] => {
    const seen = new Set<string>();
    for (const seg of props.segments()) {
      const label = seg.speakerLabel?.trim() || "__unnamed__";
      seen.add(label);
    }
    return Array.from(seen);
  };

  const speakerSelectItems = (): SelectItem[] =>
    uniqueSpeakers().map((label) => ({
      value: label,
      title: label === "__unnamed__" ? (isZh() ? "未命名发言人" : "Unnamed Speaker") : label,
    }));

  const effectiveRenameFrom = (): string => {
    const speakers = uniqueSpeakers();
    const cur = renameFrom();
    if (cur && speakers.includes(cur)) return cur;
    return speakers[0] ?? "";
  };

  const handleAdd = () => {
    const body = textDraft().trim();
    if (!body) return;
    props.onAddManualSegment(speakerDraft().trim(), body);
    textDraft.set("");
  };

  const handleRename = () => {
    const fromLabel = effectiveRenameFrom().trim();
    const toLabel = renameTo().trim();
    if (!fromLabel || !toLabel) return;
    if (fromLabel !== "__unnamed__" && fromLabel === toLabel) return;
    props.onRenameSpeaker(fromLabel, toLabel);
    renameFrom.set(toLabel);
    renameTo.set("");
  };

  return (
    <View testID="meetings-transcript-pane" class="gap-4 flex-1 min-w-0">
      {/* Segmented Transcript List */}
      <View style={G2} class="rounded-[16px] bg-surface border border-border p-4 gap-3">
        <View class="flex-row items-center justify-between gap-2">
          <View class="gap-0.5">
            <Text class="text-base font-semibold text-foreground">
              {isZh() ? "会议听写分段" : "Meeting Transcript Segments"}
            </Text>
            <Text class="text-xs text-ink-tertiary tabular-nums">
              {isZh()
                ? `共 ${props.segments().length} 条时间戳分段（仅单次会议标签，零跨会议声纹）`
                : `${props.segments().length} timestamped segments (session-only labels, zero voiceprint)`}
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

        {/* Single-meeting PIPL-compliant speaker rename bar */}
        <If when={uniqueSpeakers().length > 0}>
          <View
            testID="meetings-speaker-rename-bar"
            class="flex-row items-center gap-2 flex-wrap rounded-[10px] bg-background border border-border px-2.5 py-2"
          >
            <View class="w-[140px] shrink-0">
              <StyledSelect
                testID="meetings-rename-from-select"
                items={speakerSelectItems()}
                value={effectiveRenameFrom()}
                placeholder={isZh() ? "选择发言人" : "Select speaker"}
                onChange={(v) => renameFrom.set(v ?? "")}
              />
            </View>
            <View class="flex-1 min-w-[120px]">
              <ToneInput
                testID="meetings-rename-to-input"
                value={renameTo()}
                placeholder={isZh() ? "本次会议内重命名为..." : "Rename speaker in this meeting..."}
                onChange={(v) => renameTo.set(v)}
                onSubmit={handleRename}
              />
            </View>
            <ToneButton
              testID="meetings-rename-speaker-btn"
              variant="secondary"
              size="sm"
              disabled={props.renamingSpeaker() || !renameTo().trim()}
              label={isZh() ? "重命名" : "Rename"}
              onPress={handleRename}
            />
          </View>
        </If>

        <If
          when={props.segments().length > 0 || props.partialTranscript().trim().length > 0}
          else={
            <ToneEmpty
              title={isZh() ? "暂无听写分段" : "No transcript segments yet"}
              description={
                isZh()
                  ? "点击上方「一键开录」开启实时本机听写，或在下方补充会议要点，即可生成结构化纪要与待办。"
                  : "Start recording above for live on-device dictation, or add a note below to generate structured minutes."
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
                        {seg().speakerLabel ||
                          (seg().channel === "system"
                            ? isZh()
                              ? "系统音频"
                              : "System"
                            : isZh()
                              ? "本机麦克风"
                              : "Local Mic")}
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

            {/* Real-time macOS Speech partial utterance draft */}
            <If when={props.partialTranscript().trim().length > 0}>
              <View
                testID="meetings-partial-transcript"
                class="rounded-[10px] bg-cobalt/8 border border-cobalt/25 px-3 py-2.5 gap-1"
              >
                <View class="flex-row items-center justify-between gap-2">
                  <Text class="text-xs font-medium text-cobalt">
                    {isZh() ? "实时听写中（草稿）" : "Live Dictation (Draft)"}
                  </Text>
                  <ToneBadge label="ASR" tone="accent" />
                </View>
                <Text class="text-sm italic text-ink-secondary leading-relaxed">
                  {props.partialTranscript()}
                </Text>
              </View>
            </If>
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
                      {`${formatBytes(item().sizeBytes)} · ${formatSpoolStatusLabel(item().status, isZh())}${item().meetingId ? (isZh() ? " · 已关联会议" : " · Linked") : ""}`}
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
