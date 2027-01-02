/**
 * CalendarWeekView — True 24-hour 7-column weekly rhythm timeline with sticky weekday headers,
 * all-day strip, clickable hour slots, live warm ember Now line, and collision-column event layout.
 */
import { cleanup, effect, type JSX, lifecycle, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import type { CalendarEventOccurrence, CalendarSummary } from "../../lib/types";
import { G2, MOTION, ToneIcon } from "../../ui";
import { layoutDayTimedOccurrences } from "./calendarHorizonModel";
import { getDateKeyLunarBadge } from "./calendarLunar";
import {
  buildWeekDays,
  formatTimeHm,
  occurrenceConflictKey,
  occurrenceTouchesDate,
  pad2,
  resolveCalendarDotClass,
  WEEKDAY_LABELS_EN,
  WEEKDAY_LABELS_ZH,
} from "./calendarModel";

const HOURS = Array.from({ length: 24 }, (_, idx) => idx);
const HOUR_HEIGHT = 48;
const TIMELINE_HEIGHT = HOURS.length * HOUR_HEIGHT;

function findCalendarColor(
  calendars: readonly CalendarSummary[],
  calendarId: string,
): string | undefined {
  return calendars.find((c) => c.id === calendarId)?.color;
}

export interface CalendarWeekViewProps {
  anchorDate: () => Date;
  calendars: () => CalendarSummary[];
  occurrences: () => CalendarEventOccurrence[];
  conflictKeys: () => Set<string>;
  showLunar?: () => boolean;
  onSelectOccurrence: (occ: CalendarEventOccurrence) => void;
  onCreateOnDate: (dateKey: string, hour?: number) => void;
  onOpenDay: (dateKey: string) => void;
}

export function CalendarWeekView(props: CalendarWeekViewProps): JSX.Element {
  const isZh = () => resolvedLocale() === "zh-CN";
  const weekdays = () => (isZh() ? WEEKDAY_LABELS_ZH : WEEKDAY_LABELS_EN);
  const days = () => buildWeekDays(props.anchorDate());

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

  const hasAnyAllDay = () =>
    days().some((day) =>
      props.occurrences().some((occ) => occ.all_day && occurrenceTouchesDate(occ, day.dateKey)),
    );

  const nowTop = () => (nowMinutes() / 60) * HOUR_HEIGHT;

  return (
    <View testID="cal-week-view" class="flex-1 overflow-hidden">
      {/* Sticky weekday header row */}
      <View class="flex-row items-center pb-2 border-b border-border shrink-0">
        <View class="w-12 shrink-0 pr-2 items-end">
          <Text class="text-sm text-ink-tertiary">{t("calendar.allDay")}</Text>
        </View>
        <View class="flex-1 flex-row gap-1">
          <Each of={days()} key={(day) => day.dateKey}>
            {(day) => (
              <Button
                testID={`cal-week-day-${day().dateKey}`}
                style={MOTION.press}
                onPress={() => props.onOpenDay(day().dateKey)}
                class="flex-1 py-1.5 rounded-md items-center gap-1 hover:bg-tint-field"
              >
                <Text
                  class={`text-sm ${
                    day().isToday ? "text-primary" : "text-ink-tertiary"
                  }`}
                >
                  {weekdays()[day().weekdayIndex]}
                </Text>
                <View
                  class={`h-7 min-w-[28px] px-1.5 rounded-full items-center justify-center ${
                    day().isToday ? "bg-primary" : ""
                  }`}
                >
                  <Text
                    class={`text-base tabular-nums ${
                      day().isToday ? "text-primary-foreground" : "text-foreground"
                    }`}
                  >
                    {String(day().dayNumber)}
                  </Text>
                </View>
                <If when={isZh() && (props.showLunar?.() ?? true) && Boolean(getDateKeyLunarBadge(day().dateKey))}>
                  <Text class="text-xs text-ink-tertiary">
                    {getDateKeyLunarBadge(day().dateKey)?.label ?? ""}
                  </Text>
                </If>
              </Button>
            )}
          </Each>
        </View>
      </View>

      {/* Optional all-day row */}
      <If when={hasAnyAllDay()}>
        <View class="flex-row py-1.5 border-b border-border shrink-0">
          <View class="w-12 shrink-0 pr-2 items-end justify-center">
            <Text class="text-sm text-ink-tertiary">{t("calendar.allDay")}</Text>
          </View>
          <View class="flex-1 flex-row gap-1">
            <Each of={days()} key={(day) => `ad-${day.dateKey}`}>
              {(day) => {
                const allDayOccs = () =>
                  props
                    .occurrences()
                    .filter((occ) => occ.all_day && occurrenceTouchesDate(occ, day().dateKey));
                return (
                  <View class="flex-1 gap-1 min-w-0">
                    <Each
                      of={allDayOccs()}
                      key={(occ) => `ad-${occurrenceConflictKey(occ.event_id, occ.starts_at)}`}
                    >
                      {(occ) => {
                        const dotClass = () =>
                          resolveCalendarDotClass(
                            findCalendarColor(props.calendars(), occ().calendar_id),
                          );
                        return (
                          <Button
                            testID={`cal-week-occ-${occ().event_id}`}
                            style={MOTION.press}
                            onPress={() => props.onSelectOccurrence(occ())}
                            class="w-full rounded-xs px-1.5 py-1 bg-panel hover:bg-tint-strong flex-row items-center gap-1"
                          >
                            <View class={`h-1.5 w-1.5 rounded-full shrink-0 ${dotClass()}`} />
                            <Text
                              style={{ numberOfLines: 1 }}
                              class="text-sm text-foreground truncate flex-1"
                            >
                              {occ().title}
                            </Text>
                          </Button>
                        );
                      }}
                    </Each>
                  </View>
                );
              }}
            </Each>
          </View>
        </View>
      </If>

      {/* Scrollable 24-hour grid */}
      <Scroll class="flex-1" contentClass="pb-8 pt-2">
        <View style={{ height: TIMELINE_HEIGHT }} class="flex-row relative">
          {/* Left hour gutter */}
          <View class="w-12 shrink-0 pr-2">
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

          {/* 7 day columns */}
          <View class="flex-1 flex-row gap-1">
            <Each of={days()} key={(day) => `col-${day.dateKey}`}>
              {(day) => {
                const positioned = () => {
                  const dayOccs = props
                    .occurrences()
                    .filter((occ) => !occ.all_day && occurrenceTouchesDate(occ, day().dateKey));
                  return layoutDayTimedOccurrences(dayOccs, day().dateKey);
                };

                return (
                  <View
                    style={{ height: TIMELINE_HEIGHT }}
                    class={`flex-1 relative rounded-md overflow-hidden ${
                      day().isToday ? "bg-primary/5" : "bg-surface/40"
                    }`}
                  >
                    {/* 24 clickable hour slots */}
                    {HOURS.map((hour) => (
                      <Button
                        accessibilityLabel={`${day().dateKey} ${pad2(hour)}:00`}
                        onPress={() => props.onCreateOnDate(day().dateKey, hour)}
                        style={{ height: HOUR_HEIGHT }}
                        class="w-full border-t border-border/60 hover:bg-tint-field/60"
                      />
                    ))}

                    {/* Live accent Now line */}
                    <If when={day().isToday}>
                      <View
                        testID="cal-week-now-line"
                        style={{ position: "absolute", left: 0, right: 0, top: nowTop(), height: 2 }}
                        class="bg-primary flex-row items-center"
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

                    {/* Positioned timed event cards */}
                    <Each
                      of={positioned()}
                      key={(item) =>
                        `wk-${occurrenceConflictKey(item.occurrence.event_id, item.occurrence.starts_at)}`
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
                          Math.max(28, (item().durationMinutes / 60) * HOUR_HEIGHT - 2);
                        const widthPct = () => `${100 / item().totalColumns}%` as `${number}%`;
                        const leftPct = () =>
                          `${(item().column * 100) / item().totalColumns}%` as `${number}%`;

                        return (
                          <Button
                            testID={`cal-week-occ-${occ().event_id}`}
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
                            class={`rounded-sm px-1.5 py-1 overflow-hidden ${
                              hasConflict()
                                ? "bg-warning/20 hover:bg-warning/30"
                                : "bg-panel hover:bg-tint-strong"
                            }`}
                          >
                            <View class="flex-row items-center gap-1">
                              <View class={`h-1.5 w-1.5 rounded-full shrink-0 ${dotClass()}`} />
                              <Text
                                style={{ numberOfLines: 1 }}
                                class="text-sm text-foreground truncate flex-1"
                              >
                                {occ().title}
                              </Text>
                              <If when={occ().is_recurring}>
                                <ToneIcon
                                  name="refresh-cw"
                                  size={9}
                                  class="tint-ink-tertiary shrink-0"
                                />
                              </If>
                            </View>
                            <If when={item().durationMinutes >= 35}>
                              <Text class="text-xs text-ink-tertiary tabular-nums">
                                {`${formatTimeHm(occ().starts_at)} – ${formatTimeHm(occ().ends_at)}`}
                              </Text>
                            </If>
                          </Button>
                        );
                      }}
                    </Each>
                  </View>
                );
              }}
            </Each>
          </View>
        </View>
      </Scroll>
    </View>
  );
}
