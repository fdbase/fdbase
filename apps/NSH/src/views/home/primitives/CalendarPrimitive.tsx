/**
 * CalendarPrimitive — Pure NSH View/Text/Button 7-column strictly equal-width compact month grid
 * (ADR-0004 T2 & T9).
 *
 * Eliminates weekday/date column drift, right-edge Sunday clipping, and bottom-row crowding.
 * Features single-row header (`YYYY年M月` + silent "今天 / Today" jump button when off current month
 * + `< >`), Mon–Sun equal-width headers, 5–6 compact rows, solid inverted today badge, thin-outline
 * selected circle, multi-dot event density indicator (up to 3 monochrome 3px dots), and full
 * split-card selection linkage.
 */
import { computed, type JSX, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale, t } from "../../../lib/i18n";
import type { WidgetCalendarEvent, WidgetListItem, WidgetPrimitiveSpec } from "../../../lib/types";
import { MOTION, ToneIcon } from "../../../ui";

export interface CalendarCell {
  iso: string;
  day: number;
  inMonth: boolean;
}

const WEEKDAY_LABELS = ["一", "二", "三", "四", "五", "六", "日"] as const;

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

export function formatIsoDate(year: number, monthIndex: number, day: number): string {
  return `${year}-${pad2(monthIndex + 1)}-${pad2(day)}`;
}

export function parseInitialMonth(
  month?: string,
  selectedDate?: string,
  fallbackIso?: string,
): { year: number; monthIndex: number } {
  const source = month || selectedDate || fallbackIso || new Date().toISOString().slice(0, 10);
  const m = /^(\d{4})-(\d{1,2})/.exec(source.trim());
  if (m) {
    const year = Number(m[1]);
    const monthNum = Number(m[2]);
    if (Number.isFinite(year) && monthNum >= 1 && monthNum <= 12) {
      return { year, monthIndex: monthNum - 1 };
    }
  }
  const now = new Date();
  return { year: now.getFullYear(), monthIndex: now.getMonth() };
}

/**
 * Returns true if the displayed `(viewYear, viewMonthIndex)` matches `todayIso`'s month.
 */
export function isCurrentMonthView(
  viewYear: number,
  viewMonthIndex: number,
  todayIso: string,
): boolean {
  const today = parseInitialMonth(todayIso);
  return viewYear === today.year && viewMonthIndex === today.monthIndex;
}

/**
 * Counts events per `YYYY-MM-DD` date for multi-dot density indicators.
 */
export function countEventsByDate(
  events?: readonly WidgetCalendarEvent[],
): ReadonlyMap<string, number> {
  const map = new Map<string, number>();
  for (const ev of events ?? []) {
    if (!ev.date) continue;
    const key = ev.date.slice(0, 10);
    map.set(key, (map.get(key) ?? 0) + 1);
  }
  return map;
}

/**
 * Clamps daily event count to 0–3 monochrome 3px indicator dots.
 */
export function getEventDotCount(eventCount: number): number {
  if (!Number.isFinite(eventCount) || eventCount <= 0) return 0;
  return Math.min(3, Math.floor(eventCount));
}

/**
 * Builds a Monday-first 7-column month grid (5 or 6 rows, 35 or 42 cells).
 * Every row has strictly 7 cells so flex-1 columns align with zero drift.
 */
export function buildMonthGrid(year: number, monthIndex: number): CalendarCell[][] {
  const firstDay = new Date(Date.UTC(year, monthIndex, 1));
  // Convert JS Sunday=0..Saturday=6 into Monday=0..Sunday=6
  const startOffset = (firstDay.getUTCDay() + 6) % 7;
  const daysInMonth = new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
  const prevMonthDays = new Date(Date.UTC(year, monthIndex, 0)).getUTCDate();

  const totalCells = startOffset + daysInMonth <= 35 ? 35 : 42;
  const prevYear = monthIndex === 0 ? year - 1 : year;
  const prevMonth = monthIndex === 0 ? 11 : monthIndex - 1;
  const nextYear = monthIndex === 11 ? year + 1 : year;
  const nextMonth = monthIndex === 11 ? 0 : monthIndex + 1;

  const cells: CalendarCell[] = [];
  for (let i = 0; i < totalCells; i += 1) {
    if (i < startOffset) {
      const day = prevMonthDays - startOffset + i + 1;
      cells.push({
        iso: formatIsoDate(prevYear, prevMonth, day),
        day,
        inMonth: false,
      });
    } else if (i < startOffset + daysInMonth) {
      const day = i - startOffset + 1;
      cells.push({
        iso: formatIsoDate(year, monthIndex, day),
        day,
        inMonth: true,
      });
    } else {
      const day = i - (startOffset + daysInMonth) + 1;
      cells.push({
        iso: formatIsoDate(nextYear, nextMonth, day),
        day,
        inMonth: false,
      });
    }
  }

  const rows: CalendarCell[][] = [];
  for (let r = 0; r < cells.length; r += 7) {
    rows.push(cells.slice(r, r + 7));
  }
  return rows;
}

/**
 * Filters or derives left-pane agenda list items when a date is selected on a split calendar card.
 */
export function filterCalendarSplitItems(
  allItems: readonly WidgetListItem[],
  calendarEvents: readonly WidgetCalendarEvent[],
  selectedIso: string | null,
): WidgetListItem[] {
  if (!selectedIso) return [...allItems];
  const mmdd = selectedIso.slice(5);
  const monthNum = Number(selectedIso.slice(5, 7));
  const dayNum = Number(selectedIso.slice(8, 10));
  const cnDate = `${monthNum}月${dayNum}日`;

  const dayEvents = calendarEvents.filter((ev) => ev.date === selectedIso);
  const dayEventTitles = new Set(dayEvents.map((ev) => ev.title.trim()));

  const matchedFromList = allItems.filter((item) => {
    if (dayEventTitles.has(item.title.trim())) return true;
    const haystack = `${item.title} ${item.subtitle ?? ""} ${item.meta ?? ""}`;
    return (
      haystack.includes(selectedIso) ||
      haystack.includes(mmdd) ||
      haystack.includes(cnDate)
    );
  });

  if (matchedFromList.length > 0) return matchedFromList;

  if (dayEvents.length > 0) {
    return dayEvents.map((ev, idx) => ({
      id: `cal-ev-${selectedIso}-${idx}`,
      title: ev.title,
      meta: ev.time || mmdd,
      uri: ev.uri,
      icon: "calendar",
    }));
  }

  return [];
}

export interface CalendarPrimitiveProps {
  spec: Extract<WidgetPrimitiveSpec, { kind: "calendar" }>;
  inverted?: boolean;
  /** Controlled active date (used by split calendar+list cards). */
  selectedDate?: () => string | null;
  /** Notifies parent when user clicks a calendar day cell. */
  onSelectDate?: (iso: string) => void;
  /** Optional prefix for deterministic testIDs when multiple calendars mount on screen. */
  testIdPrefix?: string;
  onEventPress?: (uri?: string) => void;
}

export function CalendarPrimitive(props: CalendarPrimitiveProps): JSX.Element {
  const todayIso = new Date().toISOString().slice(0, 10);
  const todayParts = parseInitialMonth(todayIso);
  const init = parseInitialMonth(props.spec.month, props.spec.selected_date, todayIso);
  const viewYear = signal<number>(init.year);
  const viewMonth = signal<number>(init.monthIndex);
  const localSelected = signal<string | null>(props.spec.selected_date || null);

  const activeSelected = (): string | null =>
    props.selectedDate ? props.selectedDate() : localSelected();

  const isViewingTodayMonth = computed<boolean>(() =>
    isCurrentMonthView(viewYear(), viewMonth(), todayIso),
  );

  const eventCounts = computed<ReadonlyMap<string, number>>(() =>
    countEventsByDate(props.spec.events),
  );

  const rows = computed<CalendarCell[][]>(() => buildMonthGrid(viewYear(), viewMonth()));

  const shiftMonth = (delta: -1 | 1) => {
    let nextMonth = viewMonth() + delta;
    let nextYear = viewYear();
    if (nextMonth < 0) {
      nextMonth = 11;
      nextYear -= 1;
    } else if (nextMonth > 11) {
      nextMonth = 0;
      nextYear += 1;
    }
    viewYear.set(nextYear);
    viewMonth.set(nextMonth);
  };

  const jumpToToday = () => {
    viewYear.set(todayParts.year);
    viewMonth.set(todayParts.monthIndex);
    if (props.onSelectDate) {
      if (activeSelected() !== todayIso) {
        props.onSelectDate(todayIso);
      }
      return;
    }
    localSelected.set(todayIso);
  };

  const handleDayPress = (cell: CalendarCell) => {
    if (!cell.inMonth) {
      const parsed = parseInitialMonth(cell.iso);
      viewYear.set(parsed.year);
      viewMonth.set(parsed.monthIndex);
    }
    if (props.onSelectDate) {
      props.onSelectDate(cell.iso);
      return;
    }
    localSelected.set(localSelected() === cell.iso ? null : cell.iso);
  };

  const primaryText = () => (props.inverted ? "text-background" : "text-foreground");
  const secondaryText = () => (props.inverted ? "text-background/85" : "text-ink-secondary");
  const mutedText = () => (props.inverted ? "text-background/75" : "text-ink-tertiary");
  const outsideText = () => (props.inverted ? "text-background/50" : "text-ink-tertiary");
  const dotBg = () => (props.inverted ? "bg-background" : "bg-foreground");
  const todayPillClass = () =>
    props.inverted
      ? "bg-background/15 hover:bg-background/25"
      : "bg-tint-group hover:bg-tint-field";
  const navBtnHover = () =>
    props.inverted
      ? "hover:bg-background/15 active:bg-background/25"
      : "hover:bg-tint-field active:bg-tint-strong";

  const isSixRows = () => rows().length >= 6;
  const idPrefix = props.testIdPrefix ?? "calendar";
  const todayLabel = () => (resolvedLocale() === "zh-CN" ? "今天" : "Today");

  return (
    <View
      class="flex-1 min-h-0 w-full justify-between gap-0.5 overflow-hidden pb-1"
      testID="primitive-calendar"
    >
      {/* Single-row compact month header + silent Today jump pill */}
      <View class="flex-row items-center justify-between gap-1 px-0.5 h-[18px] shrink-0">
        <View class="flex-row items-center gap-1.5 min-w-0">
          <Text
            testID={`${idPrefix}-month-label`}
            class={`text-xs font-semibold tabular-nums leading-none ${primaryText()}`}
          >
            {`${viewYear()}年${viewMonth() + 1}月`}
          </Text>
          <If when={!isViewingTodayMonth()}>
            <Button
              testID={`${idPrefix}-today-btn`}
              accessibilityLabel={todayLabel()}
              style={MOTION.press}
              class={`px-1.5 py-0.5 rounded-[5px] ${todayPillClass()}`}
              onPress={jumpToToday}
            >
              <Text class={`text-[10px] font-medium leading-none ${secondaryText()}`}>
                {todayLabel()}
              </Text>
            </Button>
          </If>
        </View>
        <View class="flex-row items-center gap-0.5">
          <Button
            testID={`${idPrefix}-prev-month`}
            accessibilityLabel={t("common.back")}
            style={MOTION.press}
            class={`w-[18px] h-[18px] rounded-[5px] items-center justify-center ${navBtnHover()}`}
            onPress={() => shiftMonth(-1)}
          >
            <ToneIcon name="chevron-left" size={11} />
          </Button>
          <Button
            testID={`${idPrefix}-next-month`}
            accessibilityLabel={t("common.forward")}
            style={MOTION.press}
            class={`w-[18px] h-[18px] rounded-[5px] items-center justify-center ${navBtnHover()}`}
            onPress={() => shiftMonth(1)}
          >
            <ToneIcon name="chevron-right" size={11} />
          </Button>
        </View>
      </View>

      {/* Strictly 7 equal-width weekday headers (Mon–Sun) */}
      <View class="flex-row w-full h-[14px] items-center shrink-0" testID="calendar-weekdays">
        <Each of={WEEKDAY_LABELS} key={(wd) => wd}>
          {(wd) => (
            <View class="flex-1 items-center justify-center">
              <Text class={`text-[10px] font-medium leading-none ${mutedText()}`}>{wd()}</Text>
            </View>
          )}
        </Each>
      </View>

      {/* Strictly 7 equal-width date grid (5–6 compact rows, zero bottom clipping) */}
      <View class="flex-1 min-h-0 justify-between">
        <Each of={rows()} key={(_, rowIdx) => `cal-row-${rowIdx}`}>
          {(row) => (
            <View class="flex-row w-full items-center">
              <Each of={row()} key={(cell) => cell.iso}>
                {(cell) => {
                  const isToday = () => cell().iso === todayIso;
                  const isSelected = () => activeSelected() === cell().iso;
                  const dotCount = () => getEventDotCount(eventCounts().get(cell().iso) ?? 0);
                  const circleSize = () => (isSixRows() ? "w-[17px] h-[17px]" : "w-5 h-5");
                  const circleClass = () => {
                    if (isToday()) {
                      return props.inverted
                        ? `${circleSize()} rounded-full bg-background items-center justify-center`
                        : `${circleSize()} rounded-full bg-foreground items-center justify-center`;
                    }
                    if (isSelected()) {
                      return props.inverted
                        ? `${circleSize()} rounded-full border border-background items-center justify-center`
                        : `${circleSize()} rounded-full border border-foreground items-center justify-center`;
                    }
                    return `${circleSize()} rounded-full items-center justify-center ${navBtnHover()}`;
                  };
                  const dayTextClass = () => {
                    if (isToday()) {
                      return props.inverted
                        ? "text-[10px] font-semibold tabular-nums leading-none text-foreground"
                        : "text-[10px] font-semibold tabular-nums leading-none text-background";
                    }
                    if (!cell().inMonth) {
                      return `text-[10px] tabular-nums leading-none ${outsideText()}`;
                    }
                    return `text-[10px] tabular-nums leading-none ${
                      isSelected() ? `font-semibold ${primaryText()}` : primaryText()
                    }`;
                  };

                  return (
                    <Button
                      testID={`${idPrefix}-day-${cell().iso}`}
                      class="flex-1 items-center justify-center"
                      onPress={() => handleDayPress(cell())}
                    >
                      <View class={circleClass()}>
                        <Text class={dayTextClass()}>{String(cell().day)}</Text>
                      </View>
                      <View class="h-[4px] flex-row items-center justify-center gap-[2px]">
                        <If when={dotCount() >= 1}>
                          <View class={`w-[3px] h-[3px] rounded-full ${dotBg()}`} />
                        </If>
                        <If when={dotCount() >= 2}>
                          <View class={`w-[3px] h-[3px] rounded-full ${dotBg()}`} />
                        </If>
                        <If when={dotCount() >= 3}>
                          <View class={`w-[3px] h-[3px] rounded-full ${dotBg()}`} />
                        </If>
                      </View>
                    </Button>
                  );
                }}
              </Each>
            </View>
          )}
        </Each>
      </View>
    </View>
  );
}
