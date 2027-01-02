/**
 * MeetingSidePane — Standalone Side Pane renderer for `meeting` tabs (`core.meetings`).
 * Displays meeting title, time, duration, structured minutes Markdown (`<TextView>`),
 * action items checklist, collapsible transcript segments, and "在会议中打开" action.
 */
import { cleanup, computed, effect, type JSX, Scroll, signal, Text, View } from "nsh";
import { Button, TextView } from "nsh/base";
import { apiClient } from "../../lib/api";
import { resolvedLocale } from "../../lib/i18n";
import { navigate, typographyPrefs } from "../../lib/store";
import type {
  MeetingActionItemSummary,
  MeetingDetail,
  MeetingStatus,
  MeetingSummary,
} from "../../lib/types";
import {
  buildToneMarkdownStyles,
  G2,
  getToneMarkdownOptions,
  MOTION,
  TONE_MARKDOWN_CLASSES,
  ToneBadge,
  type ToneBadgeTone,
  ToneIcon,
} from "../../ui";
import { formatDateTimeBadge, pad2 } from "../calendar/calendarModel";
import { SidePaneStateShell } from "./SidePaneStateShell";

export interface MeetingSidePaneProps {
  meetingId?: string | null;
  initialDetail?: MeetingDetail | null;
  onOpenInMeetings?: (detail: MeetingDetail) => void;
  testID?: string;
}

function resolveMeetingStatusMeta(
  status: MeetingStatus,
  isEn: boolean,
): { label: string; tone: ToneBadgeTone } {
  if (status === "in_progress") return { label: isEn ? "In progress" : "进行中", tone: "warning" };
  if (status === "completed") return { label: isEn ? "Completed" : "已完成", tone: "success" };
  if (status === "cancelled") return { label: isEn ? "Cancelled" : "已取消", tone: "danger" };
  return { label: isEn ? "Scheduled" : "待开始", tone: "neutral" };
}

function formatDurationMs(ms: number | undefined, isEn: boolean): string {
  if (!ms || !Number.isFinite(ms) || ms <= 0) return "";
  const totalSec = Math.round(ms / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins >= 60) {
    const hrs = Math.floor(mins / 60);
    return isEn ? `${hrs}h ${mins % 60}m` : `${hrs}小时 ${mins % 60}分`;
  }
  return mins > 0 ? (isEn ? `${mins}m ${secs}s` : `${mins}分 ${secs}秒`) : isEn ? `${secs}s` : `${secs}秒`;
}

function computeMeetingDuration(m: MeetingSummary, isEn: boolean): string {
  if (m.audio_duration_ms && m.audio_duration_ms > 0) return formatDurationMs(m.audio_duration_ms, isEn);
  if (m.started_at && m.ended_at) {
    const diff = Date.parse(m.ended_at) - Date.parse(m.started_at);
    if (Number.isFinite(diff) && diff > 0) return formatDurationMs(diff, isEn);
  }
  return "";
}

function formatSegmentTime(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  return `${pad2(Math.floor(totalSec / 60))}:${pad2(totalSec % 60)}`;
}

function priorityTone(priority: MeetingActionItemSummary["priority"]): ToneBadgeTone {
  return priority === "high" ? "warning" : "neutral";
}

export function MeetingSidePane(props: MeetingSidePaneProps): JSX.Element {
  const fetchedDetail = signal<MeetingDetail | null>(null);
  const loading = signal(false);
  const error = signal<string | null>(null);
  const transcriptExpanded = signal(false);
  const refreshTick = signal(0);
  let reqSeq = 0;
  cleanup(() => {
    reqSeq += 1;
  });

  const isEn = () => resolvedLocale() === "en";
  const baseId = () => props.testID ?? "sidepane-meeting";

  const activeDetail = computed<MeetingDetail | null>(() => {
    const loaded = fetchedDetail();
    if (loaded && (!props.meetingId || loaded.meeting.id === props.meetingId)) return loaded;
    const init = props.initialDetail ?? null;
    if (init && (!props.meetingId || init.meeting.id === props.meetingId)) return init;
    return null;
  });

  effect(() => {
    const id = props.meetingId?.trim() ?? "";
    const init = props.initialDetail ?? null;
    const tick = refreshTick();
    const seq = ++reqSeq;
    queueMicrotask(() => {
      if (seq !== reqSeq) return;
      if (!id) { fetchedDetail.set(null); error.set(null); loading.set(false); return; }
      if (init && init.meeting.id === id && tick === 0) {
        fetchedDetail.set(init); error.set(null); loading.set(false); return;
      }
      loading.set(true);
      error.set(null);
      void apiClient
        .getMeeting(id)
        .then((detail) => { if (seq === reqSeq) fetchedDetail.set(detail); })
        .catch((err) => {
          if (seq !== reqSeq) return;
          fetchedDetail.set(null);
          error.set(err instanceof Error ? err.message : String(err));
        })
        .finally(() => { if (seq === reqSeq) loading.set(false); });
    });
  });

  const handleOpenInMeetings = () => {
    const detail = activeDetail();
    if (!detail) return;
    if (props.onOpenInMeetings) props.onOpenInMeetings(detail);
    else navigate("meetings", { nodeId: detail.meeting.id });
  };

  const statusMeta = () => {
    const d = activeDetail();
    return d ? resolveMeetingStatusMeta(d.meeting.status, isEn()) : null;
  };

  return (
    <SidePaneStateShell
      baseId={baseId()}
      loading={loading()}
      loadingText={isEn() ? "Loading meeting record…" : "正在加载会议记录…"}
      error={error()}
      errorTitle={isEn() ? "Failed to load meeting" : "加载会议记录失败"}
      hasData={Boolean(activeDetail())}
      emptyTitle={isEn() ? "No meeting selected" : "未选择会议记录"}
      emptyDescription={
        isEn()
          ? "Open a meeting from Meetings or search to review minutes and transcript."
          : "从会议页面或搜索中选择一场会议即可在此对照纪要与转写。"
      }
      icon="mic"
      title={activeDetail()?.meeting.title ?? ""}
      badgeLabel={statusMeta()?.label}
      badgeTone={statusMeta()?.tone}
      canRefresh={Boolean(props.meetingId)}
      openLabel={isEn() ? "Open in Meetings" : "在会议中打开"}
      onRefresh={() => refreshTick.update((n) => n + 1)}
      onRetry={() => refreshTick.update((n) => n + 1)}
      onOpenInMain={handleOpenInMeetings}
    >
      <If when={activeDetail()}>
        {(detail) => {
          const meeting = () => detail().meeting;
          const durationText = () => computeMeetingDuration(meeting(), isEn());
          const minutesMd = () => (meeting().summary_md || detail().notes_md || "").trim();
          const segments = () => detail().segments ?? [];
          const hasTranscript = () => segments().length > 0 || Boolean(detail().transcript_md?.trim());

          return (
            <Scroll class="flex-1" contentClass="p-4 gap-4">
              <View class="gap-1.5">
                <Text class="text-lg font-semibold text-foreground">{meeting().title}</Text>
                <View class="flex-row items-center gap-3 flex-wrap">
                  <If when={Boolean(meeting().started_at)}>
                    <View class="flex-row items-center gap-1">
                      <ToneIcon name="clock" size={12} class="tint-ink-tertiary shrink-0" />
                      <Text class="text-sm text-ink-secondary tabular-nums">
                        {formatDateTimeBadge(meeting().started_at!)}
                      </Text>
                    </View>
                  </If>
                  <If when={durationText().length > 0}>
                    <Text class="text-xs text-ink-tertiary tabular-nums">{durationText()}</Text>
                  </If>
                  <If when={Boolean(meeting().participants?.length)}>
                    <View class="flex-row items-center gap-1">
                      <ToneIcon name="users" size={12} class="tint-ink-tertiary shrink-0" />
                      <Text class="text-sm text-ink-secondary">
                        {(meeting().participants ?? []).join(", ")}
                      </Text>
                    </View>
                  </If>
                </View>
              </View>

              <View class="gap-1.5">
                <Text class="text-sm font-medium text-ink-secondary">
                  {isEn() ? "Structured minutes" : "结构化纪要"}
                </Text>
                <If
                  when={minutesMd().length > 0}
                  else={
                    <View style={G2} class="rounded-[10px] bg-tint-field px-3 py-2.5">
                      <Text class="text-sm text-ink-tertiary">
                        {isEn() ? "No structured minutes yet." : "暂无结构化会议纪要。"}
                      </Text>
                    </View>
                  }
                >
                  <View style={G2} class="rounded-[10px] bg-tint-field p-3">
                    <TextView
                      markdown={minutesMd()}
                      options={getToneMarkdownOptions(false)}
                      classes={TONE_MARKDOWN_CLASSES}
                      styles={buildToneMarkdownStyles(typographyPrefs())}
                      selectable={true}
                      class="text-base text-foreground"
                    />
                  </View>
                </If>
              </View>

              <If when={detail().action_items.length > 0}>
                <View class="gap-2">
                  <View class="flex-row items-center gap-1.5">
                    <ToneIcon name="check-square" size={13} class="tint-ink-tertiary shrink-0" />
                    <Text class="text-sm font-medium text-ink-secondary tabular-nums">
                      {isEn()
                        ? `Action items (${detail().action_items.length})`
                        : `待办事项 (${detail().action_items.length})`}
                    </Text>
                  </View>
                  <View class="gap-1.5">
                    <Each of={detail().action_items} key={(item) => item.id}>
                      {(item) => (
                        <View
                          style={G2}
                          class="rounded-[10px] bg-tint-field px-3 py-2 flex-row items-start justify-between gap-2"
                        >
                          <View class="flex-row items-start gap-2 flex-1 min-w-0">
                            <ToneIcon
                              name={item().status === "done" ? "check" : "check-square"}
                              size={13}
                              class={item().status === "done" ? "tint-added mt-0.5 shrink-0" : "tint-ink-tertiary mt-0.5 shrink-0"}
                            />
                            <View class="flex-1 min-w-0 gap-0.5">
                              <Text class="text-base text-foreground">{item().title}</Text>
                              <If when={Boolean(item().assignee_name || item().due_at)}>
                                <Text class="text-xs text-ink-tertiary tabular-nums">
                                  {[item().assignee_name, item().due_at?.slice(0, 10)].filter(Boolean).join(" · ")}
                                </Text>
                              </If>
                            </View>
                          </View>
                          <ToneBadge label={item().priority} tone={priorityTone(item().priority)} />
                        </View>
                      )}
                    </Each>
                  </View>
                </View>
              </If>

              <If when={hasTranscript()}>
                <View class="gap-2">
                  <Button
                    testID={`${baseId()}-transcript-toggle`}
                    style={MOTION.hover}
                    onPress={() => transcriptExpanded.update((v) => !v)}
                    class="px-3 py-2 rounded-[10px] bg-tint-field hover:bg-tint-strong flex-row items-center justify-between gap-2"
                  >
                    <View class="flex-row items-center gap-2">
                      <ToneIcon name="file-text" size={13} class="tint-ink-secondary shrink-0" />
                      <Text class="text-base font-medium text-foreground tabular-nums">
                        {segments().length > 0
                          ? isEn() ? `Transcript (${segments().length} segments)` : `语音转写 (${segments().length} 段)`
                          : isEn() ? "Transcript" : "语音转写"}
                      </Text>
                    </View>
                    <ToneIcon
                      name={transcriptExpanded() ? "chevron-down" : "chevron-right"}
                      size={12}
                      class="tint-ink-tertiary"
                    />
                  </Button>

                  <If when={transcriptExpanded()}>
                    <View testID={`${baseId()}-transcript-body`} style={G2} class="rounded-[10px] bg-surface p-3 gap-2">
                      <If
                        when={segments().length > 0}
                        else={
                          <Text class="text-base text-ink-secondary leading-relaxed">
                            {detail().transcript_md}
                          </Text>
                        }
                      >
                        <Each of={segments()} key={(seg) => seg.id}>
                          {(seg) => (
                            <View class="gap-0.5">
                              <View class="flex-row items-center gap-2">
                                <Text class="text-sm font-medium text-foreground">{seg().speaker_label}</Text>
                                <Text class="text-xs font-mono text-ink-tertiary tabular-nums">
                                  {formatSegmentTime(seg().start_ms)}
                                </Text>
                              </View>
                              <Text class="text-base text-ink-secondary leading-relaxed">{seg().text}</Text>
                            </View>
                          )}
                        </Each>
                      </If>
                    </View>
                  </If>
                </View>
              </If>
            </Scroll>
          );
        }}
      </If>
    </SidePaneStateShell>
  );
}
