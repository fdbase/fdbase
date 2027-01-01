/**
 * CalendarMonthGrid — 6x7 Month Matrix view with per-occurrence conflict dots,
 * recurring indicators, quick `+` event creation, and `+N` overflow agenda jump.
 */
import { type JSX, Scroll, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import type { CalendarEventOccurrence, CalendarSummary } from "../../lib/types";
import { G2, MOTION, ToneIcon } from "../../ui";
import {
  buildMonthGridCells,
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

export interface CalendarMonthGridProps {
  anchorDate: () => Date;
  calendars: () => CalendarSummary[];
  occurrences: () => CalendarEventOccurrence[];
  conflictKeys: () => Set<string>;
  onSelectOccurrence: (occ: CalendarEventOccurrence) => void;
  onCreateOnDate: (dateKey: string) => void;
  onOpenDayAgenda: (dateKey: string) => void;
}

export function CalendarMonthGrid(props: CalendarMonthGridProps): JSX.Element {
  const isZh = () => resolvedLocale() === "zh-CN";
  const weekdays = () => (isZh() ? WEEKDAY_LABELS_ZH : WEEKDAY_LABELS_EN);
  const rows = () => {
    const cells = buildMonthGridCells(props.anchorDate());
    return [0, 1, 2, 3, 4, 5].map((r) => cells.slice(r * 7, r * 7 + 7));
  };

  return (
    <Scroll testID="cal-month-grid" class="flex-1" contentClass="gap-2 pb-6">
      <View class="flex-row gap-1.5">
        <Each of={weekdays()} key={(label) => label}>
          {(label) => (
            <View class="flex-1 px-2 py-1">
              <Text class="text-xs font-medium text-ink-tertiary">{label()}</Text>
            </View>
          )}
        </Each>
      </View>

      <Each of={rows()} key={(_row, idx) => `week-row-${idx}`}>
        {(row) => (
          <View class="flex-row gap-1.5">
            <Each of={row()} key={(cell) => cell.dateKey}>
              {(cell) => {
                const dayOccs = () =>
                  props
                    .occurrences()
                    .filter((occ) => occurrenceTouchesDate(occ, cell().dateKey))
                    .sort((a, b) => a.starts_at.localeCompare(b.starts_at));
                const visible = () => dayOccs().slice(0, 3);
                const overflowCount = () => Math.max(0, dayOccs().length - 3);

                return (
                  <View
                    testID={`cal-day-${cell().dateKey}`}
                    style={G2}
                    class={`flex-1 min-h-[108px] rounded-[10px] border p-1.5 gap-1 ${
                      cell().isToday
                        ? "bg-accent/50 border-cobalt/40"
                        : cell().inCurrentMonth
                          ? "bg-panel border-border"
                          : "bg-surface/60 border-border/60"
                    }`}
                  >
                    <View class="flex-row items-center justify-between px-0.5">
                      <Text
                        class={`text-xs tabular-nums ${
                          cell().isToday
                            ? "font-semibold text-cobalt"
                            : cell().inCurrentMonth
                              ? "font-medium text-foreground"
                              : "text-ink-tertiary"
                        }`}
                      >
                        {String(cell().dayNumber)}
                      </Text>
                      <Button
                        testID={`cal-day-add-${cell().dateKey}`}
                        accessibilityLabel={t("calendar.newEvent")}
                        onPress={() => props.onCreateOnDate(cell().dateKey)}
                        class="h-5 w-5 rounded-xs items-center justify-center hover:bg-tint-field"
                      >
                        <ToneIcon name="plus" size={11} class="tint-ink-tertiary" />
                      </Button>
                    </View>

                    <View class="gap-1">
                      <Each
                        of={visible()}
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
                          const isCancelled = () => occ().status === "cancelled";

                          return (
                            <Button
                              testID={`cal-occ-${occ().event_id}`}
                              style={MOTION.press}
                              onPress={() => props.onSelectOccurrence(occ())}
                              class={`w-full rounded-xs px-1.5 py-1 flex-row items-center gap-1 ${
                                hasConflict()
                                  ? "bg-warning/15 hover:bg-warning/25 border border-warning/40"
                                  : "bg-tint-field hover:bg-tint-strong"
                              }`}
                            >
                              <View class={`h-1.5 w-1.5 rounded-full shrink-0 ${dotClass()}`} />
                              <Text
                                style={{ numberOfLines: 1 }}
                                class={`flex-1 text-xs truncate ${
                                  isCancelled()
                                    ? "line-through text-ink-tertiary"
                                    : "text-foreground font-medium"
                                }`}
                              >
                                {occ().title}
                              </Text>
                              <If when={occ().is_recurring}>
                                <ToneIcon
                                  name="refresh-cw"
                                  size={10}
                                  class="tint-ink-tertiary shrink-0"
                                />
                              </If>
                              <If when={hasConflict()}>
                                <View
                                  testID={`cal-conflict-dot-${occ().event_id}`}
                                  class="h-1.5 w-1.5 rounded-full bg-warning shrink-0"
                                />
                              </If>
                            </Button>
                          );
                        }}
                      </Each>

                      <If when={overflowCount() > 0}>
                        <Button
                          testID={`cal-day-more-${cell().dateKey}`}
                          onPress={() => props.onOpenDayAgenda(cell().dateKey)}
                          class="px-1.5 py-0.5 rounded-xs hover:bg-tint-field self-start"
                        >
                          <Text class="text-xs font-medium text-cobalt tabular-nums">
                            {t("calendar.moreCount", { count: overflowCount() })}
                          </Text>
                        </Button>
                      </If>
                    </View>
                  </View>
                );
              }}
            </Each>
          </View>
        )}
      </Each>
    </Scroll>
  );
}
