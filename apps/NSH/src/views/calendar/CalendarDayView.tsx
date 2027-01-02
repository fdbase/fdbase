/**
 * CalendarDayView — Serene focused single-day 24-hour timeline paired with a calm
 * Day Overview rail showing scheduled hours, all-day badges, and chronological schedule list.
 */
import { cleanup, effect, type JSX, lifecycle, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import type { CalendarEventOccurrence, CalendarSummary } from "../../lib/types";
import { G2, MOTION, ToneBadge, ToneButton, ToneEmpty, ToneIcon } from "../../ui";
import { layoutDayTimedOccurrences, sumDayScheduledHours } from "./calendarHorizonModel";
import { getDateKeyLunarBadge } from "./calendarLunar";
import {
  formatLocalDateKey,
  formatOccurrenceTimeRange,
  formatTimeHm,
  occurrenceConflictKey,
  occurrenceTouchesDate,
  pad2,
  resolveCalendarDotClass,
} from "./calendarModel";

const HOURS = Array.from({ length: 24 }, (_, idx) => idx);
const HOUR_HEIGHT = 54;
const TIMELINE_HEIGHT = HOURS.length * HOUR_HEIGHT;

function findCalendarColor(
  calendars: readonly CalendarSummary[],
  calendarId: string,
): string | undefined {
  return calendars.find((c) => c.id === calendarId)?.color;
}

export interface CalendarDayViewProps {
  anchorDate: () => Date;
  calendars: () => CalendarSummary[];
  occurrences: () => CalendarEventOccurrence[];
  conflictKeys: () => Set<string>;
  showLunar?: () => boolean;
  onSelectOccurrence: (occ: CalendarEventOccurrence) => void;
  onCreateOnDate: (dateKey: string, hour?: number) => void;
}

export function CalendarDayView(props: CalendarDayViewProps): JSX.Element {
  const dateKey = () => formatLocalDateKey(props.anchorDate());
  const isToday = () => dateKey() === formatLocalDateKey(new Date());

  const readNowMinutes = () => {
    const n = new Date();
    return n.getHours() * 60 + n.getMinutes();
  };
  const nowMinutes = signal<number>(readNowMinutes());

  effect(() => {
    if (lifecycle() === "background") return;
    const timer = setInterval(() => {
      const n = new Date();
      nowMinutes.set(n.getHours() * 60 + n.getMinutes());
    }, 60_000);
    cleanup(() => clearInterval(timer));
  });

  const dayOccs = () =>
    props
      .occurrences()
      .filter((occ) => occurrenceTouchesDate(occ, dateKey()))
      .sort((a, b) => {
        if (a.all_day !== b.all_day) return a.all_day ? -1 : 1;
        return a.starts_at.localeCompare(b.starts_at);
      });

  const allDayOccs = () => dayOccs().filter((o) => o.all_day);
  const positioned = () => layoutDayTimedOccurrences(dayOccs(), dateKey());
  const scheduledHours = () => sumDayScheduledHours(dayOccs(), dateKey());
  const nowTop = () => (nowMinutes() / 60) * HOUR_HEIGHT;

  return (
    <View testID="cal-day-view" class="flex-1 flex-row gap-5 overflow-hidden">
      {/* Left/Center: 24-hour single-day timeline */}
      <View class="flex-1 min-w-0 overflow-hidden">
        <If when={allDayOccs().length > 0}>
          <View class="flex-row items-center gap-2 pb-2.5 mb-1 border-b border-border flex-wrap">
            <Text class="text-sm text-ink-tertiary pr-1">{t("calendar.allDay")}</Text>
            <Each
              of={allDayOccs()}
              key={(occ) => `day-ad-${occurrenceConflictKey(occ.event_id, occ.starts_at)}`}
            >
              {(occ) => {
                const dotClass = () =>
                  resolveCalendarDotClass(
                    findCalendarColor(props.calendars(), occ().calendar_id),
                  );
                return (
                  <Button
                    testID={`cal-day-allday-${occ().event_id}`}
                    style={MOTION.press}
                    onPress={() => props.onSelectOccurrence(occ())}
                    class="rounded-full px-2.5 py-1 bg-surface hover:bg-tint-field flex-row items-center gap-1.5"
                  >
                    <View class={`h-2 w-2 rounded-full shrink-0 ${dotClass()}`} />
                    <Text class="text-base text-foreground">{occ().title}</Text>
                  </Button>
                );
              }}
            </Each>
          </View>
        </If>

        <Scroll class="flex-1" contentClass="pb-8 pt-2">
          <View style={{ height: TIMELINE_HEIGHT }} class="flex-row relative">
            <View class="w-12 shrink-0 pr-2.5">
              {HOURS.map((hour) => (
                <View
                  style={{ height: HOUR_HEIGHT }}
                  class="items-end justify-start"
                >
                  <Text class="text-xs text-ink-tertiary tabular-nums">
                    {`${pad2(hour)}:00`}
                  </Text>
                </View>
              ))}
            </View>

            <View
              style={{ height: TIMELINE_HEIGHT }}
              class="flex-1 relative rounded-lg bg-surface/50 overflow-hidden"
            >
              {HOURS.map((hour) => (
                <Button
                  accessibilityLabel={`${dateKey()} ${pad2(hour)}:00`}
                  onPress={() => props.onCreateOnDate(dateKey(), hour)}
                  style={{ height: HOUR_HEIGHT }}
                  class="w-full border-t border-border/60 hover:bg-tint-field/60"
                />
              ))}

              <If when={isToday()}>
                <View
                  testID="cal-day-now-line"
                  style={{ position: "absolute", left: 0, right: 0, top: nowTop(), height: 2 }}
                  class="bg-primary"
                >
                  <View
                    style={{
                      position: "absolute",
                      left: -3,
                      top: -3,
                      width: 8,
                      height: 8,
                      borderRadius: 4,
                    }}
                    class="bg-primary"
                  />
                </View>
              </If>

              <Each
                of={positioned()}
                key={(item) =>
                  `dy-${occurrenceConflictKey(item.occurrence.event_id, item.occurrence.starts_at)}`
                }
              >
                {(item) => {
                  const occ = () => item().occurrence;
                  const hasConflict = () =>
                    props
                      .conflictKeys()
                      .has(occurrenceConflictKey(occ().event_id, occ().starts_at));
                  const dotClass = () =>
                    resolveCalendarDotClass(
                      findCalendarColor(props.calendars(), occ().calendar_id),
                    );
                  const topPx = () => (item().startMinutes / 60) * HOUR_HEIGHT;
                  const heightPx = () =>
                    Math.max(34, (item().durationMinutes / 60) * HOUR_HEIGHT - 3);
                  const widthPct = () => `${100 / item().totalColumns}%` as `${number}%`;
                  const leftPct = () =>
                    `${(item().column * 100) / item().totalColumns}%` as `${number}%`;

                  return (
                    <Button
                      testID={`cal-day-occ-${occ().event_id}`}
                      style={{
                        ...G2,
                        ...MOTION.press,
                        position: "absolute",
                        top: topPx(),
                        height: heightPx(),
                        left: leftPct(),
                        width: widthPct(),
                      }}
                      onPress={() => props.onSelectOccurrence(occ())}
                      class={`rounded-md px-3 py-1.5 gap-0.5 overflow-hidden ${
                        hasConflict()
                          ? "bg-warning/20 hover:bg-warning/30"
                          : "bg-panel hover:bg-tint-strong"
                      }`}
                    >
                      <View class="flex-row items-center gap-2">
                        <View class={`h-2 w-2 rounded-full shrink-0 ${dotClass()}`} />
                        <Text
                          style={{ numberOfLines: 1 }}
                          class="text-base text-foreground truncate flex-1"
                        >
                          {occ().title}
                        </Text>
                        <Text class="text-xs text-ink-tertiary tabular-nums shrink-0">
                          {`${formatTimeHm(occ().starts_at)} – ${formatTimeHm(occ().ends_at)}`}
                        </Text>
                      </View>
                      <If when={item().durationMinutes >= 45 && Boolean(occ().location)}>
                        <Text
                          style={{ numberOfLines: 1 }}
                          class="text-sm text-ink-secondary truncate pl-4"
                        >
                          {occ().location}
                        </Text>
                      </If>
                    </Button>
                  );
                }}
              </Each>
            </View>
          </View>
        </Scroll>
      </View>

      {/* Right: Calm Day Focus Panel */}
      <View
        testID="cal-day-summary-panel"
        style={G2}
        class="w-[280px] shrink-0 rounded-lg bg-surface p-4 gap-3 overflow-hidden"
      >
        <View class="flex-row items-center justify-between gap-2">
          <View class="gap-0.5">
            <Text class="text-lg font-medium text-foreground">
              {resolvedLocale() === "zh-CN" && (props.showLunar?.() ?? true) && getDateKeyLunarBadge(dateKey())
                ? `${t("calendar.day.summary")} · ${getDateKeyLunarBadge(dateKey())?.label ?? ""}`
                : t("calendar.day.summary")}
            </Text>
            <Text class="text-sm text-ink-tertiary tabular-nums">
              {`${t("calendar.compass.eventsCount", { count: dayOccs().length })} · ${t("calendar.day.busyDuration", { hours: scheduledHours() })}`}
            </Text>
          </View>
          <ToneButton
            testID="cal-day-quick-add"
            variant="secondary"
            size="icon"
            accessibilityLabel={t("calendar.newEvent")}
            onPress={() => props.onCreateOnDate(dateKey())}
          >
            <ToneIcon name="plus" size={14} class="tint-foreground" />
          </ToneButton>
        </View>

        <Scroll class="flex-1" contentClass="gap-2 pb-4">
          <If
            when={dayOccs().length > 0}
            else={<ToneEmpty title={t("calendar.day.freeDay")} />}
          >
            <Each
              of={dayOccs()}
              key={(occ) => `sum-${occurrenceConflictKey(occ.event_id, occ.starts_at)}`}
            >
              {(occ) => {
                const hasConflict = () =>
                  props
                    .conflictKeys()
                    .has(occurrenceConflictKey(occ().event_id, occ().starts_at));
                const dotClass = () =>
                  resolveCalendarDotClass(
                    findCalendarColor(props.calendars(), occ().calendar_id),
                  );
                const calName = () =>
                  props.calendars().find((c) => c.id === occ().calendar_id)?.name ?? "";

                return (
                  <Button
                    testID={`cal-day-list-occ-${occ().event_id}`}
                    style={{ ...G2, ...MOTION.press }}
                    onPress={() => props.onSelectOccurrence(occ())}
                    class={`w-full rounded-md p-2.5 gap-1 ${
                      hasConflict()
                        ? "bg-warning/15 hover:bg-warning/25"
                        : "bg-panel hover:bg-tint-strong"
                    }`}
                  >
                    <View class="flex-row items-center gap-2">
                      <View class={`h-2 w-2 rounded-full shrink-0 ${dotClass()}`} />
                      <Text
                        style={{ numberOfLines: 1 }}
                        class="text-base text-foreground truncate flex-1"
                      >
                        {occ().title}
                      </Text>
                    </View>
                    <Text class="text-xs text-ink-tertiary tabular-nums pl-4">
                      {formatOccurrenceTimeRange(occ(), t("calendar.allDay"))}
                    </Text>
                    <If when={Boolean(calName()) || Boolean(occ().location) || hasConflict()}>
                      <View class="flex-row items-center gap-1.5 flex-wrap pl-4 pt-0.5">
                        <If when={Boolean(calName())}>
                          <Text class="text-sm text-ink-secondary">{calName()}</Text>
                        </If>
                        <If when={Boolean(occ().location)}>
                          <Text class="text-sm text-ink-tertiary truncate">
                            {occ().location}
                          </Text>
                        </If>
                        <If when={hasConflict()}>
                          <ToneBadge label={t("calendar.conflictBadge")} tone="warning" />
                        </If>
                      </View>
                    </If>
                  </Button>
                );
              }}
            </Each>
          </If>
        </Scroll>
      </View>
    </View>
  );
}
