/**
 * CalendarWeekView — 7-column weekly schedule layout with daily event cards,
 * recurring/conflict badges, and quick per-day creation.
 */
import { type JSX, Scroll, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import type { CalendarEventOccurrence, CalendarSummary } from "../../lib/types";
import { G2, MOTION, ToneBadge, ToneButton, ToneIcon } from "../../ui";
import {
  buildWeekDays,
  formatOccurrenceTimeRange,
  occurrenceConflictKey,
  occurrenceTouchesDate,
  resolveCalendarDotClass,
  WEEKDAY_LABELS_EN,
  WEEKDAY_LABELS_ZH,
} from "./calendarModel";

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
  onSelectOccurrence: (occ: CalendarEventOccurrence) => void;
  onCreateOnDate: (dateKey: string) => void;
}

export function CalendarWeekView(props: CalendarWeekViewProps): JSX.Element {
  const isZh = () => resolvedLocale() === "zh-CN";
  const weekdays = () => (isZh() ? WEEKDAY_LABELS_ZH : WEEKDAY_LABELS_EN);
  const days = () => buildWeekDays(props.anchorDate());

  return (
    <Scroll testID="cal-week-view" class="flex-1" contentClass="pb-6">
      <View class="flex-row items-stretch gap-2">
        <Each of={days()} key={(day) => day.dateKey}>
          {(day) => {
            const dayOccs = () =>
              props
                .occurrences()
                .filter((occ) => occurrenceTouchesDate(occ, day().dateKey))
                .sort((a, b) => a.starts_at.localeCompare(b.starts_at));

            return (
              <View
                testID={`cal-week-day-${day().dateKey}`}
                style={G2}
                class={`flex-1 min-h-[380px] rounded-[12px] border p-2.5 gap-2 ${
                  day().isToday ? "bg-accent/40 border-cobalt/40" : "bg-panel border-border"
                }`}
              >
                <View class="flex-row items-center justify-between pb-2 border-b border-border">
                  <View class="gap-0.5">
                    <Text class="text-xs text-ink-tertiary">
                      {weekdays()[day().weekdayIndex]}
                    </Text>
                    <Text
                      class={`text-sm font-semibold tabular-nums ${
                        day().isToday ? "text-cobalt" : "text-foreground"
                      }`}
                    >
                      {day().dateKey.slice(5)}
                    </Text>
                  </View>
                  <ToneButton
                    testID={`cal-week-add-${day().dateKey}`}
                    variant="ghost"
                    size="icon"
                    accessibilityLabel={t("calendar.newEvent")}
                    onPress={() => props.onCreateOnDate(day().dateKey)}
                  >
                    <ToneIcon name="plus" size={13} class="tint-ink-secondary" />
                  </ToneButton>
                </View>

                <View class="gap-1.5 flex-1">
                  <Each
                    of={dayOccs()}
                    key={(occ) => occurrenceConflictKey(occ.event_id, occ.starts_at)}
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

                      return (
                        <Button
                          testID={`cal-week-occ-${occ().event_id}`}
                          style={{ ...G2, ...MOTION.press }}
                          onPress={() => props.onSelectOccurrence(occ())}
                          class={`w-full rounded-md p-2 gap-1 border ${
                            hasConflict()
                              ? "bg-warning/15 border-warning/40 hover:bg-warning/25"
                              : "bg-surface border-border hover:bg-tint-field"
                          }`}
                        >
                          <View class="flex-row items-center gap-1.5">
                            <View class={`h-2 w-2 rounded-full shrink-0 ${dotClass()}`} />
                            <Text class="text-xs font-medium text-foreground flex-1 truncate">
                              {occ().title}
                            </Text>
                          </View>
                          <Text class="text-xs text-ink-tertiary tabular-nums">
                            {formatOccurrenceTimeRange(occ(), t("calendar.allDay"))}
                          </Text>
                          <View class="flex-row items-center gap-1 flex-wrap">
                            <If when={occ().is_recurring}>
                              <ToneBadge label={t("calendar.recurring")} tone="neutral" />
                            </If>
                            <If when={hasConflict()}>
                              <ToneBadge label={t("calendar.conflictBadge")} tone="warning" />
                            </If>
                          </View>
                        </Button>
                      );
                    }}
                  </Each>
                </View>
              </View>
            );
          }}
        </Each>
      </View>
    </Scroll>
  );
}
