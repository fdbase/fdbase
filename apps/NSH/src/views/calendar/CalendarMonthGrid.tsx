/**
 * CalendarMonthGrid — Refined 6x7 Month canvas with subtle density wash, warm Today anchor,
 * hover-only quick `+` (eliminating 42 permanent `+` icons), start-time pills, and Day-view overflow jump.
 */
import { type JSX, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import type { CalendarEventOccurrence, CalendarSummary } from "../../lib/types";
import { G2, MOTION, ToneIcon } from "../../ui";
import { monthCellDensityBgClass } from "./calendarHorizonModel";
import { getDateKeyLunarBadge } from "./calendarLunar";
import {
  buildMonthGridCells,
  formatTimeHm,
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
  showLunar?: () => boolean;
  onSelectOccurrence: (occ: CalendarEventOccurrence) => void;
  onCreateOnDate: (dateKey: string) => void;
  onOpenDay: (dateKey: string) => void;
}

export function CalendarMonthGrid(props: CalendarMonthGridProps): JSX.Element {
  const hoveredCell = signal<string | null>(null);
  const isZh = () => resolvedLocale() === "zh-CN";
  const weekdays = () => (isZh() ? WEEKDAY_LABELS_ZH : WEEKDAY_LABELS_EN);
  const rows = () => {
    const cells = buildMonthGridCells(props.anchorDate());
    return [0, 1, 2, 3, 4, 5].map((r) => cells.slice(r * 7, r * 7 + 7));
  };

  return (
    <Scroll testID="cal-month-grid" class="flex-1" contentClass="gap-1.5 pb-6">
      <View class="flex-row gap-1.5 pb-1">
        <Each of={weekdays()} key={(label) => label}>
          {(label) => (
            <View class="flex-1 px-2">
              <Text class="text-sm text-ink-tertiary">{label()}</Text>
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
                    .sort((a, b) => {
                      if (a.all_day !== b.all_day) return a.all_day ? -1 : 1;
                      return a.starts_at.localeCompare(b.starts_at);
                    });
                const activeCount = () =>
                  dayOccs().filter((o) => o.status !== "cancelled").length;
                const visible = () => dayOccs().slice(0, 3);
                const overflowCount = () => Math.max(0, dayOccs().length - 3);
                const isHovered = () => hoveredCell() === cell().dateKey;
                const lunar = () =>
                  isZh() && (props.showLunar?.() ?? true) ? getDateKeyLunarBadge(cell().dateKey) : null;

                return (
                  <View
                    testID={`cal-day-${cell().dateKey}`}
                    style={G2}
                    onMouseEnter={() => hoveredCell.set(cell().dateKey)}
                    onMouseLeave={() => {
                      if (hoveredCell() === cell().dateKey) hoveredCell.set(null);
                    }}
                    class={`flex-1 min-h-[112px] rounded-lg p-2 gap-1.5 ${
                      cell().isToday
                        ? "bg-primary/10"
                        : monthCellDensityBgClass(activeCount(), cell().inCurrentMonth)
                    }`}
                  >
                    {/* Date header row: Today accent pill + hover-only quick `+` */}
                    <View class="flex-row items-center justify-between">
                      <Button
                        testID={`cal-day-head-${cell().dateKey}`}
                        onPress={() => props.onOpenDay(cell().dateKey)}
                        class={`h-7 min-w-[28px] px-1.5 rounded-full items-center justify-center ${
                          cell().isToday
                            ? "bg-primary"
                            : "hover:bg-tint-field"
                        }`}
                      >
                        <Text
                          class={`text-sm tabular-nums ${
                            cell().isToday
                              ? "text-primary-foreground"
                              : cell().inCurrentMonth
                                ? "text-foreground"
                                : "text-ink-tertiary"
                          }`}
                        >
                          {String(cell().dayNumber)}
                        </Text>
                      </Button>

                      <If when={Boolean(lunar())}>
                        <Text
                          testID={`cal-lunar-${cell().dateKey}`}
                          style={{ numberOfLines: 1 }}
                          class={`text-xs truncate flex-1 px-1 ${
                            lunar()?.kind === "festival" || lunar()?.kind === "term" ? "text-primary" : "text-ink-tertiary"
                          }`}
                        >
                          {lunar()?.label ?? ""}
                        </Text>
                      </If>

                      <If when={isHovered() || cell().isToday}>
                        <Button
                          testID={`cal-day-add-${cell().dateKey}`}
                          accessibilityLabel={t("calendar.newEvent")}
                          style={MOTION.press}
                          onPress={() => props.onCreateOnDate(cell().dateKey)}
                          class="h-5 w-5 rounded-xs items-center justify-center hover:bg-tint-strong"
                        >
                          <ToneIcon name="plus" size={11} class="tint-ink-secondary" />
                        </Button>
                      </If>
                    </View>

                    {/* Event pills */}
                    <View class="gap-1 flex-1">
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
                              class={`w-full rounded-sm px-1.5 py-1 flex-row items-center gap-1.5 ${
                                hasConflict()
                                  ? "bg-warning/15 hover:bg-warning/25"
                                  : "bg-panel hover:bg-tint-strong"
                              }`}
                            >
                              <View class={`h-1.5 w-1.5 rounded-full shrink-0 ${dotClass()}`} />
                              <If when={!occ().all_day}>
                                <Text class="text-xs text-ink-tertiary tabular-nums shrink-0">
                                  {formatTimeHm(occ().starts_at)}
                                </Text>
                              </If>
                              <Text
                                style={{ numberOfLines: 1 }}
                                class={`flex-1 text-sm truncate ${
                                  isCancelled()
                                    ? "line-through text-ink-tertiary"
                                    : "text-foreground"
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
                          onPress={() => props.onOpenDay(cell().dateKey)}
                          class="px-1.5 py-0.5 rounded-xs hover:bg-tint-field self-start"
                        >
                          <Text class="text-xs text-ink-secondary tabular-nums">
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
