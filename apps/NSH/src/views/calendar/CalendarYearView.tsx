/**
 * CalendarYearView — Spacious 12-month annual heatmap panorama for the main canvas.
 * Shows every day of the year tinted by schedule density with Today ember highlight;
 * clicking a month header drills into Month view, clicking a day drills into Day view.
 */
import { type JSX, Scroll, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import { G2, MOTION } from "../../ui";
import {
  buildYearMonthGrids,
  heatmapTileClasses,
  WEEKDAY_NARROW_EN,
  WEEKDAY_NARROW_ZH,
} from "./calendarHorizonModel";
import { formatLocalDateKey } from "./calendarModel";

export interface CalendarYearViewProps {
  anchorDate: () => Date;
  dailyDensityMap: () => Map<string, number>;
  onSelectMonth: (year: number, monthIndex: number) => void;
  onSelectDay: (dateKey: string) => void;
}

export function CalendarYearView(props: CalendarYearViewProps): JSX.Element {
  const isZh = () => resolvedLocale() === "zh-CN";
  const year = () => props.anchorDate().getFullYear();
  const todayKey = () => formatLocalDateKey(new Date());
  const weekdays = () => (isZh() ? WEEKDAY_NARROW_ZH : WEEKDAY_NARROW_EN);

  const monthRows = () => {
    const all = buildYearMonthGrids(year(), isZh());
    return [all.slice(0, 4), all.slice(4, 8), all.slice(8, 12)];
  };

  return (
    <Scroll testID="cal-year-view" class="flex-1" contentClass="gap-4 pb-8">
      <Each of={monthRows()} key={(_row, idx) => `year-grid-row-${idx}`}>
        {(row) => (
          <View class="flex-row gap-4">
            <Each of={row()} key={(m) => m.monthKey}>
              {(month) => {
                const isCurrentMonth = () => todayKey().startsWith(month().monthKey);
                const stats = () => {
                  let total = 0;
                  let activeDays = 0;
                  for (const c of month().cells) {
                    if (!c.dateKey) continue;
                    const n = props.dailyDensityMap().get(c.dateKey) ?? 0;
                    if (n > 0) {
                      total += n;
                      activeDays += 1;
                    }
                  }
                  return { total, activeDays };
                };

                const weekRows = () => {
                  const cells = month().cells;
                  const out: typeof cells[] = [];
                  for (let i = 0; i < cells.length; i += 7) {
                    out.push(cells.slice(i, i + 7));
                  }
                  return out;
                };

                return (
                  <View
                    testID={`cal-year-month-${month().monthKey}`}
                    style={G2}
                    class="flex-1 rounded-lg bg-surface p-3.5 gap-2"
                  >
                    <Button
                      style={MOTION.press}
                      onPress={() => props.onSelectMonth(year(), month().monthIndex)}
                      class="flex-row items-center justify-between rounded-xs px-1 py-0.5 hover:bg-tint-field"
                    >
                      <Text
                        class={`text-sm font-semibold ${
                          isCurrentMonth() ? "text-dot-failed" : "text-foreground"
                        }`}
                      >
                        {month().label}
                      </Text>
                      <If when={stats().total > 0}>
                        <Text class="text-[11px] text-ink-tertiary tabular-nums">
                          {t("calendar.compass.eventsCount", { count: stats().total })}
                        </Text>
                      </If>
                    </Button>

                    <View class="flex-row gap-1">
                      <Each of={weekdays()} key={(w, idx) => `yw-${idx}-${w}`}>
                        {(w) => (
                          <View class="flex-1 items-center">
                            <Text class="text-[10px] text-ink-tertiary">{w()}</Text>
                          </View>
                        )}
                      </Each>
                    </View>

                    <View class="gap-1">
                      <Each of={weekRows()} key={(_wr, wi) => `${month().monthKey}-w${wi}`}>
                        {(wr) => (
                          <View class="flex-row gap-1">
                            <Each of={wr()} key={(c) => c.key}>
                              {(cell) => {
                                const count = () =>
                                  cell().dateKey
                                    ? (props.dailyDensityMap().get(cell().dateKey!) ?? 0)
                                    : 0;
                                const tile = () => heatmapTileClasses(count());

                                return (
                                  <If
                                    when={!cell().isPad}
                                    else={<View class="flex-1 h-6" />}
                                  >
                                    <Button
                                      testID={`cal-year-day-${cell().dateKey}`}
                                      style={MOTION.press}
                                      onPress={() => {
                                        if (cell().dateKey) props.onSelectDay(cell().dateKey!);
                                      }}
                                      class={`flex-1 h-6 rounded-xs items-center justify-center relative ${tile().bg} ${
                                        cell().isToday ? "border border-dot-failed" : ""
                                      }`}
                                    >
                                      <Text
                                        class={`text-[11px] tabular-nums ${tile().text} ${
                                          cell().isToday || count() > 0
                                            ? "font-semibold"
                                            : "font-normal"
                                        }`}
                                      >
                                        {String(cell().day)}
                                      </Text>
                                    </Button>
                                  </If>
                                );
                              }}
                            </Each>
                          </View>
                        )}
                      </Each>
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
