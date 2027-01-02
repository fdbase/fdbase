/**
 * CalendarEventSidePane — Standalone Side Pane renderer for `calendar_event` tabs (`core.calendar`).
 * Displays event title, status, date/time range, recurrence, location, attendees,
 * Markdown notes (`<TextView>`), linked workspace assets, and "在日历中打开" action.
 */
import { cleanup, computed, effect, type JSX, Scroll, signal, Text, View } from "nsh";
import { Button, TextView } from "nsh/base";
import { apiClient } from "../../lib/api";
import { findLinkedMeetingUri } from "../../lib/calendarApi";
import { resolvedLocale, t } from "../../lib/i18n";
import {
  navigate,
  openDeepLink,
  pushToast,
  triggerDataRefresh,
  typographyPrefs,
} from "../../lib/store";
import type { CalendarEventStatus, CalendarEventSummary } from "../../lib/types";
import {
  buildToneMarkdownStyles,
  G2,
  getToneMarkdownOptions,
  MOTION,
  TONE_MARKDOWN_CLASSES,
  type ToneBadgeTone,
  ToneButton,
  ToneIcon,
} from "../../ui";
import {
  detectRrulePreset,
  formatLocalDateKey,
  formatSlotWindow,
} from "../calendar/calendarModel";
import { SidePaneStateShell } from "./SidePaneStateShell";

export interface CalendarEventSidePaneProps {
  eventId?: string | null;
  initialEvent?: CalendarEventSummary | null;
  onOpenInCalendar?: (event: CalendarEventSummary) => void;
  onOpenLinkedUri?: (uri: string) => void;
  testID?: string;
}

function resolveStatusMeta(
  status: CalendarEventStatus,
  isEn: boolean,
): { label: string; tone: ToneBadgeTone } {
  if (status === "cancelled") return { label: isEn ? "Cancelled" : "已取消", tone: "danger" };
  if (status === "tentative") return { label: isEn ? "Tentative" : "暂定", tone: "warning" };
  return { label: isEn ? "Confirmed" : "已确认", tone: "success" };
}

function formatRecurrenceLabel(rrule: string | null | undefined, isEn: boolean): string {
  const preset = detectRrulePreset(rrule);
  if (preset === "none") return "";
  if (preset === "DAILY") return isEn ? "Repeats daily" : "每天重复";
  if (preset === "WEEKLY") return isEn ? "Repeats weekly" : "每周重复";
  if (preset === "MONTHLY") return isEn ? "Repeats monthly" : "每月重复";
  if (preset === "YEARLY") return isEn ? "Repeats yearly" : "每年重复";
  return (rrule ?? "").trim();
}

function formatEventTimeSummary(ev: CalendarEventSummary, isEn: boolean): string {
  if (ev.all_day) {
    const startKey = ev.starts_at.slice(0, 10) || formatLocalDateKey(new Date(ev.starts_at));
    return isEn ? `${startKey} · All day` : `${startKey} · 全天`;
  }
  return formatSlotWindow(ev.starts_at, ev.ends_at);
}

export function CalendarEventSidePane(props: CalendarEventSidePaneProps): JSX.Element {
  const fetchedEvent = signal<CalendarEventSummary | null>(null);
  const loading = signal(false);
  const error = signal<string | null>(null);
  const refreshTick = signal(0);
  const startingMeeting = signal(false);
  let reqSeq = 0;
  cleanup(() => {
    reqSeq += 1;
  });

  const isEn = () => resolvedLocale() === "en";
  const baseId = () => props.testID ?? "sidepane-calendar-event";

  const activeEvent = computed<CalendarEventSummary | null>(() => {
    const loaded = fetchedEvent();
    if (loaded && (!props.eventId || loaded.id === props.eventId)) return loaded;
    const init = props.initialEvent ?? null;
    if (init && (!props.eventId || init.id === props.eventId)) return init;
    return null;
  });

  effect(() => {
    const id = props.eventId?.trim() ?? "";
    const init = props.initialEvent ?? null;
    const tick = refreshTick();
    const seq = ++reqSeq;
    queueMicrotask(() => {
      if (seq !== reqSeq) return;
      if (!id) { fetchedEvent.set(null); error.set(null); loading.set(false); return; }
      if (init && init.id === id && tick === 0) {
        fetchedEvent.set(init); error.set(null); loading.set(false); return;
      }
      loading.set(true);
      error.set(null);
      void apiClient
        .getCalendarEvent(id)
        .then((ev) => { if (seq === reqSeq) fetchedEvent.set(ev); })
        .catch((err) => {
          if (seq !== reqSeq) return;
          fetchedEvent.set(null);
          error.set(err instanceof Error ? err.message : String(err));
        })
        .finally(() => { if (seq === reqSeq) loading.set(false); });
    });
  });

  const handleOpenInCalendar = () => {
    const ev = activeEvent();
    if (!ev) return;
    if (props.onOpenInCalendar) props.onOpenInCalendar(ev);
    else navigate("calendar", { eventId: ev.id });
  };

  const handleOpenLinked = (uri: string) => {
    if (props.onOpenLinkedUri) props.onOpenLinkedUri(uri);
    else openDeepLink(uri);
  };

  const linkedMeetingUri = computed<string | null>(() =>
    findLinkedMeetingUri(activeEvent()?.linked_uris),
  );

  const handleMeetingAction = async () => {
    const ev = activeEvent();
    if (!ev) return;
    const existing = linkedMeetingUri();
    if (existing) {
      handleOpenLinked(existing);
      return;
    }
    startingMeeting.set(true);
    try {
      const res = await apiClient.startCalendarEventMeeting(ev.id, {
        space_id: ev.space_id,
      });
      if (res.event) fetchedEvent.set(res.event);
      pushToast({ title: t("calendar.event.meetingStarted"), severity: "success" });
      triggerDataRefresh();
      handleOpenLinked(res.meeting_uri);
    } catch (err) {
      pushToast({
        title: t("calendar.event.meetingStartFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      startingMeeting.set(false);
    }
  };

  const statusMeta = () => {
    const ev = activeEvent();
    return ev ? resolveStatusMeta(ev.status, isEn()) : null;
  };

  return (
    <SidePaneStateShell
      baseId={baseId()}
      loading={loading()}
      loadingText={isEn() ? "Loading event…" : "正在加载日程详情…"}
      error={error()}
      errorTitle={isEn() ? "Failed to load event" : "加载日程失败"}
      hasData={Boolean(activeEvent())}
      emptyTitle={isEn() ? "No calendar event selected" : "未选择日程"}
      emptyDescription={
        isEn()
          ? "Open an event from Calendar or search to inspect it here."
          : "从日历或搜索中选择一条日程即可在此对照查看。"
      }
      icon="calendar"
      title={activeEvent()?.title ?? ""}
      badgeLabel={statusMeta()?.label}
      badgeTone={statusMeta()?.tone}
      canRefresh={Boolean(props.eventId)}
      openLabel={isEn() ? "Open in Calendar" : "在日历中打开"}
      onRefresh={() => refreshTick.update((n) => n + 1)}
      onRetry={() => refreshTick.update((n) => n + 1)}
      onOpenInMain={handleOpenInCalendar}
    >
      <If when={activeEvent()}>
        {(ev) => {
          const recurrence = () => formatRecurrenceLabel(ev().rrule, isEn());
          return (
            <Scroll class="flex-1" contentClass="p-4 gap-4">
              <View class="gap-1.5">
                <Text class="text-lg font-medium text-foreground">{ev().title}</Text>
                <View class="flex-row items-center gap-2 flex-wrap">
                  <ToneIcon name="clock" size={13} class="tint-ink-tertiary shrink-0" />
                  <Text class="text-sm text-ink-secondary tabular-nums">
                    {formatEventTimeSummary(ev(), isEn())}
                  </Text>
                  <If when={Boolean(ev().timezone)}>
                    <Text class="text-xs font-mono text-ink-tertiary">{ev().timezone}</Text>
                  </If>
                </View>
                <If when={recurrence().length > 0}>
                  <View class="flex-row items-center gap-2">
                    <ToneIcon name="refresh-cw" size={13} class="tint-ink-tertiary shrink-0" />
                    <Text class="text-sm text-ink-secondary">{recurrence()}</Text>
                  </View>
                </If>
                <If when={ev().location.trim().length > 0}>
                  <View class="flex-row items-center gap-2">
                    <ToneIcon name="map-pin" size={13} class="tint-ink-tertiary shrink-0" />
                    <Text class="text-sm text-ink-secondary flex-1">{ev().location}</Text>
                  </View>
                </If>
                <View class="pt-1.5 flex-row items-center">
                  <ToneButton
                    testID="cal-event-start-meeting-btn"
                    variant="secondary"
                    size="sm"
                    busy={startingMeeting()}
                    label={
                      linkedMeetingUri()
                        ? t("calendar.event.openMeeting")
                        : t("calendar.event.startMeeting")
                    }
                    onPress={() => void handleMeetingAction()}
                  >
                    <ToneIcon name="mic" size={13} class="tint-ink-secondary" />
                  </ToneButton>
                </View>
              </View>

              <If when={ev().attendees.length > 0}>
                <View class="gap-2">
                  <View class="flex-row items-center gap-1.5">
                    <ToneIcon name="users" size={13} class="tint-ink-tertiary shrink-0" />
                    <Text class="text-sm text-ink-secondary tabular-nums">
                      {isEn() ? `Attendees (${ev().attendees.length})` : `参会人 (${ev().attendees.length})`}
                    </Text>
                  </View>
                  <View class="flex-row items-center gap-1.5 flex-wrap">
                    <Each of={ev().attendees} key={(a, i) => `${a}:${i}`}>
                      {(attendee) => (
                        <View style={G2} class="rounded-full bg-tint-field px-2.5 py-0.5">
                          <Text class="text-xs text-foreground">{attendee()}</Text>
                        </View>
                      )}
                    </Each>
                  </View>
                </View>
              </If>

              <If when={ev().description.trim().length > 0}>
                <View class="gap-1.5">
                  <Text class="text-sm text-ink-secondary">
                    {isEn() ? "Notes" : "备注"}
                  </Text>
                  <View style={G2} class="rounded-[10px] bg-tint-field p-3">
                    <TextView
                      markdown={ev().description}
                      options={getToneMarkdownOptions(false)}
                      classes={TONE_MARKDOWN_CLASSES}
                      styles={buildToneMarkdownStyles(typographyPrefs())}
                      selectable={true}
                      class="text-base text-foreground"
                    />
                  </View>
                </View>
              </If>

              <If when={ev().linked_uris.length > 0}>
                <View class="gap-2">
                  <View class="flex-row items-center gap-1.5">
                    <ToneIcon name="link" size={13} class="tint-ink-tertiary shrink-0" />
                    <Text class="text-sm text-ink-secondary tabular-nums">
                      {isEn()
                        ? `Linked assets (${ev().linked_uris.length})`
                        : `关联工作区资产 (${ev().linked_uris.length})`}
                    </Text>
                  </View>
                  <View class="gap-1">
                    <Each of={ev().linked_uris} key={(u) => u}>
                      {(uri, idx) => (
                        <Button
                          testID={`${baseId()}-linked-${idx()}`}
                          style={MOTION.hover}
                          onPress={() => handleOpenLinked(uri())}
                          class="px-2.5 py-1.5 rounded-[8px] bg-tint-field hover:bg-tint-strong flex-row items-center justify-between gap-2"
                        >
                          <View class="flex-row items-center gap-2 min-w-0 flex-1">
                            <ToneIcon name="file-text" size={12} class="tint-ink-secondary shrink-0" />
                            <Text class="text-base font-mono text-foreground truncate">{uri()}</Text>
                          </View>
                          <ToneIcon name="chevron-right" size={12} class="tint-ink-tertiary shrink-0" />
                        </Button>
                      )}
                    </Each>
                  </View>
                </View>
              </If>
            </Scroll>
          );
        }}
      </If>
    </SidePaneStateShell>
  );
}
