/**
 * CalendarTimeCompass — Ultra-clean left Time Horizon rail for FDBase Calendar.
 * Eliminates all duplicate view-mode tabs, duplicate date headings, and heavy KPI cards
 * (the top toolbar is the single source of truth for period navigation & Year/Month/Week/Day scale).
 * Presents only the live 4-dimensional Time Horizon canvas (with FlareMo-aligned zoom transition),
 * a quiet single-line summary/hover caption underneath, and the calm calendar filter list.
 */
import {
  cleanup,
  createMotion,
  effect,
  type JSX,
  linkedSignal,
  reduceMotion,
  Scroll,
  Text,
  View,
} from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import type { CalendarSummary } from "../../lib/types";
import { G2, MOTION, ToneBadge, ToneIcon, ToneSegmented, ToneTooltip } from "../../ui";
import { CalendarClockDial } from "./CalendarClockDial";
import {
  buildYearMonthGrids,
  heatmapCellBgClass,
  heatmapTileClasses,
  WEEKDAY_NARROW_EN,
  WEEKDAY_NARROW_ZH,
} from "./calendarHorizonModel";
import {
  buildMonthGridCells,
  buildWeekDays,
  type CalendarViewMode,
  formatLocalDateKey,
  resolveCalendarDotClass,
} from "./calendarModel";

const HOURS_24 = Array.from({ length: 24 }, (_, i) => i);
const WEEK_HOUR_LABELS = ["00", "06", "12", "18", "23"] as const;

export interface CalendarTimeCompassProps {
  anchorDate: () => Date;
  viewMode: () => CalendarViewMode;
  calendars: () => CalendarSummary[];
  selectedCalendarId: () => string | null;
  dailyDensityMap: () => Map<string, number>;
  hourlyDensityMap: () => Map<string, number>;
  monthEventCount: () => number;
  todayEventCount: () => number;
  onSelectDate: (dateKey: string, nextMode?: CalendarViewMode) => void;
  onSelectMonth: (year: number, monthIndex: number) => void;
  onChangeMode: (mode: CalendarViewMode) => void;
  onToday: () => void;
  onSelectCalendar: (calendarId: string | null) => void;
  onToggleCalendarVisibility: (calendarId: string) => void;
  onShowAllCalendars: () => void;
  onRetrySync: (calendarId: string) => void;
  syncingCalendarIds?: () => Set<string>;
}

export function CalendarTimeCompass(props: CalendarTimeCompassProps): JSX.Element {
  const hoveredTip = linkedSignal<string | null>(() => {
    void props.viewMode();
    return null;
  });
  const horizonMotion = createMotion();

  const isZh = () => resolvedLocale() === "zh-CN";
  const todayKey = () => formatLocalDateKey(new Date());
  const selectedKey = () => formatLocalDateKey(props.anchorDate());
  const currentYear = () => props.anchorDate().getFullYear();

  // Mirror FlareMo's `flaremo-horizon-zoom` (220ms subtle scale + rise) when switching horizons
  effect(() => {
    void props.viewMode();
    if (reduceMotion()) {
      horizonMotion.stop();
      return;
    }
    void horizonMotion.play({
      keyframes: {
        opacity: [0, 1],
        scale: [0.95, 1],
        translateY: [4, 0],
      },
      duration: 220,
      easing: [0.22, 1, 0.36, 1],
    });
  });

  cleanup(() => {
    horizonMotion.stop();
  });

  const yearMonths = () => buildYearMonthGrids(currentYear(), isZh());
  const yearMonthRows = () => {
    const all = yearMonths();
    return [all.slice(0, 3), all.slice(3, 6), all.slice(6, 9), all.slice(9, 12)];
  };

  const monthRows = () => {
    const cells = buildMonthGridCells(props.anchorDate());
    return [0, 1, 2, 3, 4, 5].map((r) => cells.slice(r * 7, r * 7 + 7));
  };

  const weekDays = () => buildWeekDays(props.anchorDate());
  const narrowWeekdays = () => (isZh() ? WEEKDAY_NARROW_ZH : WEEKDAY_NARROW_EN);

  const summaryCaption = () =>
    t("calendar.compass.summaryLine", {
      month: props.monthEventCount(),
      today: props.todayEventCount(),
    });

  const modeItems = () => [
    { value: "year" as CalendarViewMode, label: t("calendar.view.year"), testID: "cal-mode-year" },
    { value: "month" as CalendarViewMode, label: t("calendar.view.month"), testID: "cal-mode-month" },
    { value: "week" as CalendarViewMode, label: t("calendar.view.week"), testID: "cal-mode-week" },
    { value: "day" as CalendarViewMode, label: t("calendar.view.day"), testID: "cal-mode-day" },
  ];

  return (
    <View
      testID="cal-time-compass"
      class="w-[244px] shrink-0 flex-col pr-3.5 border-r border-border overflow-hidden"
    >
      <Scroll class="flex-1" contentClass="gap-3 pb-4">
        {/* 1. Primary Year / Month / Week / Day Scale Switcher + Time Horizon Canvas + Quiet Caption */}
        <View class="gap-2">
          <ToneSegmented
            testID="cal-view-mode"
            size="sm"
            items={modeItems()}
            value={props.viewMode}
            onChange={props.onChangeMode}
          />

          <View
            testID="cal-compass-canvas"
            style={G2}
            class="rounded-lg bg-surface p-2.5 min-h-[212px] justify-center overflow-hidden"
          >
            <View style={horizonMotion.style}>
              {/* YEAR: 3x4 twelve-month 365 micro-dot matrix */}
              <If when={props.viewMode() === "year"}>
                <View testID="cal-compass-year" class="gap-2">
                  <Each of={yearMonthRows()} key={(_r, idx) => `ym-row-${idx}`}>
                    {(row) => (
                      <View class="flex-row gap-1.5">
                        <Each of={row()} key={(m) => m.monthKey}>
                          {(month) => {
                            const isCurrentMonth = () => todayKey().startsWith(month().monthKey);
                            const monthTotal = () => {
                              let sum = 0;
                              for (const c of month().cells) {
                                if (c.dateKey) sum += props.dailyDensityMap().get(c.dateKey) ?? 0;
                              }
                              return sum;
                            };
                            const dotRows = () => {
                              const cells = month().cells;
                              const out: typeof cells[] = [];
                              for (let i = 0; i < cells.length; i += 7) {
                                out.push(cells.slice(i, i + 7));
                              }
                              return out;
                            };

                            return (
                              <Button
                                testID={`cal-compass-ym-${month().monthKey}`}
                                style={MOTION.hover}
                                onPress={() => props.onSelectMonth(currentYear(), month().monthIndex)}
                                onMouseEnter={() =>
                                  hoveredTip.set(
                                    `${month().label} · ${t("calendar.compass.eventsCount", { count: monthTotal() })}`,
                                  )
                                }
                                onMouseLeave={() => hoveredTip.set(null)}
                                class="flex-1 rounded-sm p-1 gap-1 hover:bg-tint-field"
                              >
                                <View class="flex-row items-center justify-between">
                                  <Text
                                    class={`text-xs ${
                                      isCurrentMonth()
                                        ? "text-foreground"
                                        : "text-ink-secondary"
                                    }`}
                                  >
                                    {month().label}
                                  </Text>
                                  <If when={monthTotal() > 0}>
                                    <Text class="text-xs text-ink-tertiary tabular-nums">
                                      {String(monthTotal())}
                                    </Text>
                                  </If>
                                </View>
                                <View class="gap-[2px]">
                                  <Each of={dotRows()} key={(_dr, di) => `${month().monthKey}-r${di}`}>
                                    {(dr) => (
                                      <View class="flex-row gap-[2px]">
                                        <Each of={dr()} key={(c) => c.key}>
                                          {(cell) => {
                                            const count = () =>
                                              cell().dateKey
                                                ? (props.dailyDensityMap().get(cell().dateKey!) ?? 0)
                                                : 0;
                                            return (
                                              <If
                                                when={!cell().isPad}
                                                else={<View style={{ width: 5.5, height: 5.5 }} />}
                                              >
                                                <View
                                                  style={{ width: 5.5, height: 5.5, borderRadius: 1.5 }}
                                                  class={`${heatmapCellBgClass(count())} ${
                                                    cell().isToday ? "border border-primary" : ""
                                                  }`}
                                                />
                                              </If>
                                            );
                                          }}
                                        </Each>
                                      </View>
                                    )}
                                  </Each>
                                </View>
                              </Button>
                            );
                          }}
                        </Each>
                      </View>
                    )}
                  </Each>
                </View>
              </If>

              {/* MONTH: 7-column cohesive heatmap carpet */}
              <If when={props.viewMode() === "month"}>
                <View testID="cal-compass-month" class="gap-1">
                  <View class="flex-row gap-1 pb-0.5">
                    <Each of={narrowWeekdays()} key={(w, idx) => `mw-${idx}-${w}`}>
                      {(w) => (
                        <View class="flex-1 items-center">
                          <Text class="text-xs text-ink-tertiary">{w()}</Text>
                        </View>
                      )}
                    </Each>
                  </View>

                  <Each of={monthRows()} key={(_r, idx) => `cm-r-${idx}`}>
                    {(row) => (
                      <View class="flex-row gap-1">
                        <Each of={row()} key={(cell) => cell.dateKey}>
                          {(cell) => {
                            const count = () => props.dailyDensityMap().get(cell().dateKey) ?? 0;
                            const isSelected = () => cell().dateKey === selectedKey();
                            const tile = () => heatmapTileClasses(count());

                            return (
                              <If
                                when={cell().inCurrentMonth}
                                else={<View class="flex-1 h-7" />}
                              >
                                <Button
                                  testID={`cal-compass-day-${cell().dateKey}`}
                                  style={MOTION.press}
                                  onPress={() => props.onSelectDate(cell().dateKey, "day")}
                                  onMouseEnter={() =>
                                    hoveredTip.set(
                                      count() > 0
                                        ? `${cell().dateKey} · ${t("calendar.compass.eventsCount", { count: count() })}`
                                        : `${cell().dateKey} · ${t("calendar.compass.noEvents")}`,
                                    )
                                  }
                                  onMouseLeave={() => hoveredTip.set(null)}
                                  class={`flex-1 h-7 rounded-sm items-center justify-center relative ${tile().bg} ${
                                    isSelected() ? "border border-foreground/75" : ""
                                  }`}
                                >
                                  <Text
                                    class={`text-xs tabular-nums ${tile().text}`}
                                  >
                                    {String(cell().dayNumber)}
                                  </Text>
                                  <If when={cell().isToday}>
                                    <View
                                      style={{
                                        position: "absolute",
                                        bottom: 2,
                                        width: 3,
                                        height: 3,
                                        borderRadius: 1.5,
                                      }}
                                      class={count() >= 5 ? "bg-primary-foreground" : "bg-primary"}
                                    />
                                  </If>
                                </Button>
                              </If>
                            );
                          }}
                        </Each>
                      </View>
                    )}
                  </Each>
                </View>
              </If>

              {/* WEEK: 7 columns x 24 hours micro-bar heatmap matrix */}
              <If when={props.viewMode() === "week"}>
                <View testID="cal-compass-week" class="gap-1.5">
                  <View class="flex-row items-center gap-1">
                    <View class="w-5 shrink-0" />
                    <View class="flex-1 flex-row gap-1">
                      <Each of={weekDays()} key={(d) => d.dateKey}>
                        {(day) => {
                          const isSelected = () => day().dateKey === selectedKey();
                          return (
                            <Button
                              testID={`cal-compass-wday-${day().dateKey}`}
                              style={MOTION.hover}
                              onPress={() => props.onSelectDate(day().dateKey, "day")}
                              class={`flex-1 py-1 rounded-sm items-center gap-0.5 hover:bg-tint-field ${
                                isSelected() ? "border border-foreground/75" : ""
                              }`}
                            >
                              <Text
                                class={`text-xs ${
                                  day().isToday || isSelected()
                                    ? "text-foreground"
                                    : "text-ink-tertiary"
                                }`}
                              >
                                {narrowWeekdays()[day().weekdayIndex]}
                              </Text>
                              <Text class="text-xs text-foreground tabular-nums">
                                {String(day().dayNumber)}
                              </Text>
                              <If when={day().isToday}>
                                <View
                                  style={{ width: 3, height: 3, borderRadius: 1.5 }}
                                  class="bg-primary"
                                />
                              </If>
                            </Button>
                          );
                        }}
                      </Each>
                    </View>
                  </View>

                  <View class="flex-row gap-1">
                    <View class="w-5 shrink-0 justify-between py-0.5">
                      {WEEK_HOUR_LABELS.map((lbl) => (
                        <Text class="text-xs text-ink-tertiary tabular-nums">
                          {lbl}
                        </Text>
                      ))}
                    </View>

                    <View class="flex-1 flex-row gap-1">
                      <Each of={weekDays()} key={(d) => `wcol-${d.dateKey}`}>
                        {(day) => (
                          <View class="flex-1 gap-[2px]">
                            {HOURS_24.map((h) => {
                              const count = () =>
                                props.hourlyDensityMap().get(`${day().dateKey}_${h}`) ?? 0;
                              return (
                                <Button
                                  accessibilityLabel={`${day().dateKey} ${String(h).padStart(2, "0")}:00`}
                                  onPress={() => props.onSelectDate(day().dateKey, "day")}
                                  onMouseEnter={() =>
                                    hoveredTip.set(
                                      `${day().dateKey} ${String(h).padStart(2, "0")}:00 · ${
                                        count() > 0
                                          ? t("calendar.compass.eventsCount", { count: count() })
                                          : t("calendar.compass.noEvents")
                                      }`,
                                    )
                                  }
                                  onMouseLeave={() => hoveredTip.set(null)}
                                  style={{ height: 6, borderRadius: 1.5 }}
                                  class={`w-full ${heatmapCellBgClass(count())}`}
                                />
                              );
                            })}
                          </View>
                        )}
                      </Each>
                    </View>
                  </View>
                </View>
              </If>

              {/* DAY: Precision 12-hour Astronomical Mechanical Watch Dial */}
              <If when={props.viewMode() === "day"}>
                <CalendarClockDial
                  selectedDateKey={selectedKey}
                  hourlyMap={props.hourlyDensityMap}
                  onHoverTip={(tip) => hoveredTip.set(tip)}
                  onPressDial={() => props.onToday()}
                />
              </If>
            </View>
          </View>

          {/* Quiet bottom line: shows compact schedule summary at rest, swaps to hover detail */}
          <Text
            testID="cal-compass-caption"
            style={{ numberOfLines: 1 }}
            class={`px-1 text-xs tabular-nums truncate ${
              hoveredTip() ? "text-ink-secondary" : "text-ink-tertiary"
            }`}
          >
            {hoveredTip() ?? summaryCaption()}
          </Text>
        </View>

        {/* 2. Quiet Multi-Select Calendar Visibility List */}
        <If when={props.calendars().length > 0}>
          <View testID="cal-filter-bar" class="gap-1 pt-1">
            <Text class="px-2 pb-0.5 text-xs text-ink-tertiary">
              {t("calendar.compass.calendars")}
            </Text>

            <Button
              testID="cal-filter-all"
              style={MOTION.press}
              onPress={props.onShowAllCalendars}
              class={`w-full min-h-8 py-1 px-2.5 rounded-sm flex-row items-center justify-between gap-2 ${
                props.calendars().every((c) => c.is_visible !== false)
                  ? "bg-tint-strong"
                  : "hover:bg-tint-field"
              }`}
            >
              <Text
                class={`text-sm ${
                  props.calendars().every((c) => c.is_visible !== false)
                    ? "text-foreground"
                    : "text-ink-secondary"
                }`}
              >
                {t("calendar.allCalendars")}
              </Text>
              <If when={props.calendars().every((c) => c.is_visible !== false)}>
                <ToneIcon name="check" size={12} class="tint-foreground shrink-0" />
              </If>
            </Button>

            <Each of={props.calendars()} key={(cal) => cal.id}>
              {(cal) => {
                const isVisible = () => cal().is_visible !== false;
                const hasSyncError = () => cal().sync_status === "error" || cal().sync_status === "reauth_required";
                const errorHint = () =>
                  cal().sync_status === "reauth_required" ? t("calendar.sync.reauthHint") : t("calendar.sync.errorHint");
                return (
                  <View class="w-full min-h-8 rounded-sm flex-row items-center gap-1 pr-1 hover:bg-tint-field">
                    <Button
                      testID={`cal-filter-${cal().id}`} style={MOTION.press}
                      onPress={() => props.onToggleCalendarVisibility(cal().id)}
                      class="flex-1 min-h-8 py-1 px-2.5 rounded-sm flex-row items-center gap-2 min-w-0"
                    >
                      <View class={`h-2.5 w-2.5 rounded-full shrink-0 ${isVisible() ? resolveCalendarDotClass(cal().color) : "border border-ink-tertiary"}`} />
                      <Text style={{ numberOfLines: 1 }} class={`text-sm truncate flex-1 ${isVisible() ? "text-foreground" : "text-ink-tertiary"}`}>
                        {cal().name}
                      </Text>
                      <If when={cal().is_default}><ToneBadge label={t("calendar.mgr.defaultBadge")} tone="neutral" /></If>
                    </Button>
                    <If when={hasSyncError()}>
                      <View testID={`cal-sync-error-dot-${cal().id}`} class="h-1.5 w-1.5 rounded-full bg-warning shrink-0" />
                      <Button
                        testID={`cal-sync-retry-${cal().id}`} disabled={Boolean(props.syncingCalendarIds?.().has(cal().id))}
                        accessibilityLabel={t("calendar.sync.retry")} tooltip={<ToneTooltip label={errorHint()} />}
                        style={MOTION.press} onPress={() => props.onRetrySync(cal().id)}
                        class="h-6 w-6 rounded-xs items-center justify-center hover:bg-tint-strong shrink-0"
                      >
                        <ToneIcon name="refresh-cw" size={11} class="tint-warning" />
                      </Button>
                    </If>
                  </View>
                );
              }}
            </Each>
          </View>
        </If>
      </Scroll>
    </View>
  );
}
