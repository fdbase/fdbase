/**
 * CalendarTimeCompass — Left 4-dimensional Time Horizon sidebar inspired by FlareMo's
 * restrained horology & heatmap aesthetic: 3-metric stats card, Year 365-dot matrix,
 * Month heatmap carpet, Week 7x24 hourly matrix, Day mechanical clock dial, and quiet calendar list.
 */
import { type JSX, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import type { CalendarSummary } from "../../lib/types";
import { G2, MOTION, ToneBadge, ToneButton, ToneIcon, ToneSegmented } from "../../ui";
import { CalendarClockDial } from "./CalendarClockDial";
import {
  buildYearMonthGrids,
  getDayOfYear,
  heatmapCellBgClass,
  heatmapTileClasses,
  MONTH_SHORT_EN,
  MONTH_SHORT_ZH,
  WEEKDAY_NARROW_EN,
  WEEKDAY_NARROW_ZH,
} from "./calendarHorizonModel";
import {
  buildMonthGridCells,
  buildWeekDays,
  type CalendarViewMode,
  formatLocalDateKey,
  parseLocalDateKey,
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
  onNavigatePeriod: (delta: -1 | 1) => void;
  onToday: () => void;
  onSelectCalendar: (calendarId: string | null) => void;
}

export function CalendarTimeCompass(props: CalendarTimeCompassProps): JSX.Element {
  const hoveredTip = signal<string | null>(null);
  const isZh = () => resolvedLocale() === "zh-CN";
  const todayKey = () => formatLocalDateKey(new Date());
  const selectedKey = () => formatLocalDateKey(props.anchorDate());
  const currentYear = () => props.anchorDate().getFullYear();
  const dayOfYear = () => getDayOfYear(new Date());

  const tabItems = () => [
    { value: "year" as CalendarViewMode, label: t("calendar.view.year"), testID: "cal-compass-tab-year" },
    { value: "month" as CalendarViewMode, label: t("calendar.view.month"), testID: "cal-compass-tab-month" },
    { value: "week" as CalendarViewMode, label: t("calendar.view.week"), testID: "cal-compass-tab-week" },
    { value: "day" as CalendarViewMode, label: t("calendar.view.day"), testID: "cal-compass-tab-day" },
  ];

  const compactRangeTitle = () => {
    const d = props.anchorDate();
    const mode = props.viewMode();
    if (mode === "year") {
      return isZh() ? `${d.getFullYear()}年` : String(d.getFullYear());
    }
    if (mode === "month") {
      const mLabel = isZh() ? MONTH_SHORT_ZH[d.getMonth()] : MONTH_SHORT_EN[d.getMonth()];
      return isZh() ? `${d.getFullYear()}年${mLabel}` : `${mLabel} ${d.getFullYear()}`;
    }
    if (mode === "week") {
      const days = buildWeekDays(d);
      const first = parseLocalDateKey(days[0].dateKey);
      const last = parseLocalDateKey(days[6].dateKey);
      return `${first.getMonth() + 1}/${first.getDate()} – ${last.getMonth() + 1}/${last.getDate()}`;
    }
    const dowIdx = d.getDay() === 0 ? 6 : d.getDay() - 1;
    const dow = isZh() ? `周${WEEKDAY_NARROW_ZH[dowIdx]}` : WEEKDAY_NARROW_EN[dowIdx];
    return `${d.getMonth() + 1}/${d.getDate()} ${dow}`;
  };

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

  return (
    <View
      testID="cal-time-compass"
      class="w-[264px] shrink-0 flex-col gap-3 pr-4 border-r border-border overflow-hidden"
    >
      <Scroll class="flex-1" contentClass="gap-3 pb-4">
        {/* 1. Three-metric quiet grounding card */}
        <View
          testID="cal-compass-stats"
          style={G2}
          class="flex-row items-center rounded-lg bg-surface py-2.5"
        >
          <View class="flex-1 items-center gap-0.5 border-r border-border">
            <Text class="text-base font-semibold text-foreground tabular-nums">
              {String(props.monthEventCount())}
            </Text>
            <Text class="text-[11px] text-ink-tertiary">{t("calendar.stats.monthEvents")}</Text>
          </View>
          <View class="flex-1 items-center gap-0.5 border-r border-border">
            <Text class="text-base font-semibold text-foreground tabular-nums">
              {String(props.todayEventCount())}
            </Text>
            <Text class="text-[11px] text-ink-tertiary">{t("calendar.stats.todayEvents")}</Text>
          </View>
          <View class="flex-1 items-center gap-0.5">
            <Text class="text-base font-semibold text-foreground tabular-nums">
              {String(dayOfYear())}
            </Text>
            <Text class="text-[11px] text-ink-tertiary">{t("calendar.stats.dayOfYear")}</Text>
          </View>
        </View>

        {/* 2. 4-Dimension Horizon Switcher + Range Navigator */}
        <View class="gap-2">
          <ToneSegmented
            testID="cal-compass-tabs"
            size="sm"
            items={tabItems()}
            value={props.viewMode}
            onChange={props.onChangeMode}
          />

          <View class="flex-row items-center justify-between px-0.5">
            <ToneButton
              testID="cal-compass-prev"
              variant="ghost"
              size="icon"
              accessibilityLabel={t("calendar.prev")}
              onPress={() => props.onNavigatePeriod(-1)}
            >
              <ToneIcon name="chevron-left" size={14} class="tint-ink-secondary" />
            </ToneButton>

            <Text
              testID="cal-compass-range"
              style={{ numberOfLines: 1 }}
              class={`flex-1 text-center text-xs tabular-nums truncate px-1 ${
                hoveredTip() ? "text-ink-tertiary font-normal" : "text-foreground font-semibold"
              }`}
            >
              {hoveredTip() ?? compactRangeTitle()}
            </Text>

            <ToneButton
              testID="cal-compass-next"
              variant="ghost"
              size="icon"
              accessibilityLabel={t("calendar.next")}
              onPress={() => props.onNavigatePeriod(1)}
            >
              <ToneIcon name="chevron-right" size={14} class="tint-ink-secondary" />
            </ToneButton>
          </View>

          {/* 3. Unified Time Horizon Canvas */}
          <View
            testID="cal-compass-canvas"
            style={G2}
            class="rounded-lg bg-surface p-2.5 min-h-[214px]"
          >
            {/* YEAR: 3x4 twelve-month 365 micro-dot matrix */}
            <If when={props.viewMode() === "year"}>
              <View testID="cal-compass-year" class="gap-2.5">
                <Each of={yearMonthRows()} key={(_r, idx) => `ym-row-${idx}`}>
                  {(row) => (
                    <View class="flex-row gap-2">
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
                                  class={`text-[11px] ${
                                    isCurrentMonth()
                                      ? "font-semibold text-foreground"
                                      : "text-ink-secondary"
                                  }`}
                                >
                                  {month().label}
                                </Text>
                                <If when={monthTotal() > 0}>
                                  <Text class="text-[10px] text-ink-tertiary tabular-nums">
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
                                              else={<View style={{ width: 6, height: 6 }} />}
                                            >
                                              <View
                                                style={{ width: 6, height: 6, borderRadius: 1.5 }}
                                                class={`${heatmapCellBgClass(count())} ${
                                                  cell().isToday ? "border border-dot-failed" : ""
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
                        <Text class="text-[11px] font-medium text-ink-tertiary">{w()}</Text>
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
                                  class={`text-xs tabular-nums ${tile().text} ${
                                    cell().isToday || count() > 0 ? "font-semibold" : "font-normal"
                                  }`}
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
                                    class={count() >= 5 ? "bg-primary-foreground" : "bg-dot-failed"}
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
                            onPress={() => props.onSelectDate(day().dateKey, "day")}
                            class={`flex-1 py-1 rounded-sm items-center gap-0.5 hover:bg-tint-field ${
                              isSelected() ? "border border-foreground/75" : ""
                            }`}
                          >
                            <Text
                              class={`text-[10px] ${
                                day().isToday || isSelected()
                                  ? "font-semibold text-foreground"
                                  : "text-ink-tertiary"
                              }`}
                            >
                              {narrowWeekdays()[day().weekdayIndex]}
                            </Text>
                            <Text class="text-xs font-medium text-foreground tabular-nums">
                              {String(day().dayNumber)}
                            </Text>
                            <If when={day().isToday}>
                              <View
                                style={{ width: 3, height: 3, borderRadius: 1.5 }}
                                class="bg-dot-failed"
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
                      <Text class="text-[10px] text-ink-tertiary tabular-nums">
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

            {/* DAY: Precision 12-hour mechanical watch dial */}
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

        {/* 4. Quiet Calendar Filter List (replaces top-bar filter clutter) */}
        <If when={props.calendars().length > 0}>
          <View testID="cal-filter-bar" class="gap-1 pt-1">
            <Text class="px-2 pb-0.5 text-[11px] font-medium text-ink-tertiary">
              {t("calendar.compass.calendars")}
            </Text>

            <Button
              testID="cal-filter-all"
              style={MOTION.press}
              onPress={() => props.onSelectCalendar(null)}
              class={`w-full h-8 px-2.5 rounded-sm flex-row items-center justify-between gap-2 ${
                props.selectedCalendarId() === null
                  ? "bg-tint-strong"
                  : "hover:bg-tint-field"
              }`}
            >
              <Text
                class={`text-xs ${
                  props.selectedCalendarId() === null
                    ? "font-semibold text-foreground"
                    : "text-ink-secondary"
                }`}
              >
                {t("calendar.allCalendars")}
              </Text>
              <If when={props.selectedCalendarId() === null}>
                <ToneIcon name="check" size={12} class="tint-foreground shrink-0" />
              </If>
            </Button>

            <Each of={props.calendars()} key={(cal) => cal.id}>
              {(cal) => {
                const isSelected = () => props.selectedCalendarId() === cal().id;
                return (
                  <Button
                    testID={`cal-filter-${cal().id}`}
                    style={MOTION.press}
                    onPress={() => props.onSelectCalendar(isSelected() ? null : cal().id)}
                    class={`w-full h-8 px-2.5 rounded-sm flex-row items-center justify-between gap-2 ${
                      isSelected() ? "bg-tint-strong" : "hover:bg-tint-field"
                    }`}
                  >
                    <View class="flex-row items-center gap-2 min-w-0 flex-1">
                      <View
                        class={`h-2 w-2 rounded-full shrink-0 ${resolveCalendarDotClass(cal().color)}`}
                      />
                      <Text
                        style={{ numberOfLines: 1 }}
                        class={`text-xs truncate flex-1 ${
                          isSelected() ? "font-semibold text-foreground" : "text-ink-secondary"
                        }`}
                      >
                        {cal().name}
                      </Text>
                    </View>
                    <If when={cal().is_default}>
                      <ToneBadge label={t("calendar.mgr.defaultBadge")} tone="neutral" />
                    </If>
                  </Button>
                );
              }}
            </Each>
          </View>
        </If>
      </Scroll>
    </View>
  );
}
