"use client";
/* @tone-ui-primitive */

import { ChevronDown, ChevronLeft, ChevronRight } from "lucide-react";
import { AnimatePresence, m as motion } from "motion/react";
import * as React from "react";
import { toneCn } from "@/lib/tone-cn";
import { isToneZhLocale, type ToneLocale } from "@/lib/tone-format";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import {
  resolveToneTransition,
  TONE_ENTER_TRANSITION,
  TONE_EXIT_TRANSITION,
} from "@/lib/tone-motion";
import { triggerToneHaptic, useToneLocale, useToneMotionMode } from "@/lib/tone-runtime";
import { ToneTransitionPanel } from "@/components/ui/transition-panel";

function dfAddDays(date: Date, amount: number): Date {
  const next = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  next.setDate(next.getDate() + amount);
  return next;
}

function dfAddMonths(date: Date, amount: number): Date {
  const targetMonth = date.getMonth() + amount;
  const first = new Date(date.getFullYear(), targetMonth, 1);
  const lastDay = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate();
  return new Date(first.getFullYear(), first.getMonth(), Math.min(date.getDate(), lastDay));
}

function startOfMonth(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), 1);
}

function endOfMonth(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth() + 1, 0);
}

function startOfWeek(date: Date, options: { weekStartsOn: 0 | 1 }): Date {
  const day = date.getDay();
  const diff = (day < options.weekStartsOn ? 7 : 0) + day - options.weekStartsOn;
  return dfAddDays(date, -diff);
}

function endOfWeek(date: Date, options: { weekStartsOn: 0 | 1 }): Date {
  return dfAddDays(startOfWeek(date, options), 6);
}

function eachDayOfInterval(interval: { start: Date; end: Date }): Date[] {
  const out: Date[] = [];
  let cur = new Date(
    interval.start.getFullYear(),
    interval.start.getMonth(),
    interval.start.getDate(),
  );
  const endTime = new Date(
    interval.end.getFullYear(),
    interval.end.getMonth(),
    interval.end.getDate(),
  ).getTime();
  while (cur.getTime() <= endTime) {
    out.push(cur);
    cur = dfAddDays(cur, 1);
  }
  return out;
}

function isSameMonth(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth();
}

function dfFormat(date: Date, _fmt: string): string {
  const y = String(date.getFullYear()).padStart(4, "0");
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function parseISO(iso: string): Date {
  const parts = iso.split("-").map(Number);
  const y = parts[0] ?? Number.NaN;
  const m = parts[1] ?? Number.NaN;
  const d = parts[2] ?? Number.NaN;
  const dt = new Date(y, m - 1, d);
  if (dt.getFullYear() !== y || dt.getMonth() !== m - 1 || dt.getDate() !== d) {
    return new Date(Number.NaN);
  }
  return dt;
}

function dfIsValid(date: Date): boolean {
  return !Number.isNaN(date.getTime());
}

export interface ToneCalendarRange {
  from?: string;
  to?: string;
}

export interface ToneCalendarProps extends Omit<
  React.HTMLAttributes<HTMLDivElement>,
  "defaultValue" | "onChange"
> {
  /** Single-date or range selection mode (default `"single"`). */
  mode?: "single" | "range";
  /** Controlled ISO date string (`YYYY-MM-DD`) in single mode. */
  value?: string;
  /** Initial uncontrolled ISO date string (`YYYY-MM-DD`) in single mode. */
  defaultValue?: string;
  onChange?: (isoDate: string) => void;
  /** Controlled ISO date range in range mode. */
  rangeValue?: ToneCalendarRange;
  /** Initial uncontrolled range in range mode. */
  defaultRangeValue?: ToneCalendarRange;
  onRangeChange?: (range: ToneCalendarRange) => void;
  minDate?: string;
  maxDate?: string;
  isDateDisabled?: (isoDate: string) => boolean;
  /** First day of week: `0` = Sunday, `1` = Monday (defaults to `1` for `zh`, `0` for `en`). */
  weekStartsOn?: 0 | 1;
  showTodayButton?: boolean;
  /** Render borderless without outer card chrome (for embedding inside popovers or sheets). */
  embedded?: boolean;
  /** Enlarged touch targets for bottom sheets and mobile surfaces. */
  touch?: boolean;
  locale?: ToneLocale;
  className?: string;
}

function parseIsoDate(iso?: string): { year: number; month: number; day: number } | null {
  if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null;
  const dt = parseISO(iso);
  if (!dfIsValid(dt) || dt.getFullYear() < 1900) return null;
  return { year: dt.getFullYear(), month: dt.getMonth(), day: dt.getDate() };
}

function formatIsoDate(year: number, month: number, day: number): string {
  return dfFormat(new Date(year, month, day), "yyyy-MM-dd");
}

function addMonthsClamped(year: number, month: number, day: number, deltaMonths: number): Date {
  return dfAddMonths(new Date(year, month, day), deltaMonths);
}

const SSR_FALLBACK_VIEW = { year: 2026, month: 0 };
const SSR_FALLBACK_ISO = "2026-01-01";

type CalendarPanelView = "days" | "months" | "years";

/**
 * Standalone interactive calendar primitive with real roving-tabindex keyboard grid navigation,
 * quick month/year jump picker, configurable week start, single & range modes, and bilingual labels.
 */
export const ToneCalendar = React.forwardRef<HTMLDivElement, ToneCalendarProps>(
  function ToneCalendar(
    {
      mode = "single",
      value: controlledValue,
      defaultValue,
      onChange,
      rangeValue: controlledRange,
      defaultRangeValue,
      onRangeChange,
      minDate,
      maxDate,
      isDateDisabled,
      weekStartsOn: weekStartsOnProp,
      showTodayButton = true,
      embedded = false,
      touch = false,
      locale: localeProp,
      className = "",
      style,
      ...rest
    },
    ref,
  ) {
    const locale = useToneLocale(localeProp);
    const motionMode = useToneMotionMode();
    const isZh = isToneZhLocale(locale);
    const weekStartsOn: 0 | 1 = weekStartsOnProp ?? (isZh ? 1 : 0);
    const rootRef = React.useRef<HTMLDivElement | null>(null);
    const dateAriaFormatter = React.useMemo(() => {
      try {
        return new Intl.DateTimeFormat(isZh ? "zh-CN" : "en-US", { dateStyle: "full" });
      } catch {
        return null;
      }
    }, [isZh]);

    // Compute local calendar "today" post-mount to avoid UTC-server vs client-timezone SSR hydration mismatches.
    const [today, setToday] = React.useState<{
      year: number;
      month: number;
      day: number;
      iso: string;
    } | null>(null);

    const [uncontrolledValue, setUncontrolledValue] = React.useState<string>(defaultValue ?? "");
    const isSingleControlled = controlledValue !== undefined;
    const activeValue = isSingleControlled ? controlledValue : uncontrolledValue;

    const [uncontrolledRange, setUncontrolledRange] = React.useState<ToneCalendarRange>(
      () => defaultRangeValue ?? {},
    );
    const isRangeControlled = controlledRange !== undefined;
    const activeRange = isRangeControlled ? controlledRange : uncontrolledRange;

    const [hoverIso, setHoverIso] = React.useState<string | null>(null);
    const [panelView, setPanelView] = React.useState<CalendarPanelView>("days");
    const [slideDir, setSlideDir] = React.useState(1);

    const anchorIso = mode === "range" ? (activeRange.from ?? activeRange.to ?? "") : activeValue;
    const parsedAnchor = React.useMemo(() => parseIsoDate(anchorIso), [anchorIso]);
    const userNavigatedRef = React.useRef(false);

    const [view, setView] = React.useState<{ year: number; month: number }>(() => ({
      year: parsedAnchor?.year ?? SSR_FALLBACK_VIEW.year,
      month: parsedAnchor?.month ?? SSR_FALLBACK_VIEW.month,
    }));

    const [focusedIso, setFocusedIso] = React.useState<string>(() =>
      parsedAnchor ? anchorIso : SSR_FALLBACK_ISO,
    );
    const cellRefs = React.useRef<Record<string, HTMLButtonElement | null>>({});

    const initialHasAnchorRef = React.useRef(Boolean(parsedAnchor));
    React.useEffect(() => {
      const now = new Date();
      const clientToday = {
        year: now.getFullYear(),
        month: now.getMonth(),
        day: now.getDate(),
        iso: formatIsoDate(now.getFullYear(), now.getMonth(), now.getDate()),
      };
      setToday(clientToday);
      if (!initialHasAnchorRef.current && !userNavigatedRef.current) {
        setView({ year: clientToday.year, month: clientToday.month });
        setFocusedIso(clientToday.iso);
      }
    }, []);

    React.useEffect(() => {
      if (!parsedAnchor) return;
      setView((prev) =>
        prev.year === parsedAnchor.year && prev.month === parsedAnchor.month
          ? prev
          : { year: parsedAnchor.year, month: parsedAnchor.month },
      );
      setFocusedIso(anchorIso);
    }, [parsedAnchor, anchorIso]);

    const checkDisabled = React.useCallback(
      (iso: string) => {
        if (minDate && iso < minDate) return true;
        if (maxDate && iso > maxDate) return true;
        return Boolean(isDateDisabled?.(iso));
      },
      [minDate, maxDate, isDateDisabled],
    );

    const selectIso = React.useCallback(
      (iso: string) => {
        if (checkDisabled(iso)) return;
        triggerToneHaptic("selection");
        setFocusedIso(iso);

        if (mode === "range") {
          let nextRange: ToneCalendarRange;
          if (!activeRange.from || (activeRange.from && activeRange.to)) {
            nextRange = { from: iso, to: undefined };
          } else if (iso < activeRange.from) {
            nextRange = { from: iso, to: activeRange.from };
          } else {
            nextRange = { from: activeRange.from, to: iso };
          }
          if (!isRangeControlled) setUncontrolledRange(nextRange);
          onRangeChange?.(nextRange);
          return;
        }

        if (!isSingleControlled) setUncontrolledValue(iso);
        onChange?.(iso);
      },
      [
        checkDisabled,
        mode,
        activeRange.from,
        activeRange.to,
        isRangeControlled,
        onRangeChange,
        isSingleControlled,
        onChange,
      ],
    );

    const shiftMonth = (delta: number) => {
      userNavigatedRef.current = true;
      setSlideDir(delta >= 0 ? 1 : -1);
      setView((prev) => {
        const next = dfAddMonths(new Date(prev.year, prev.month, 1), delta);
        return { year: next.getFullYear(), month: next.getMonth() };
      });
    };

    const shiftYearBlock = (deltaYears: number) => {
      userNavigatedRef.current = true;
      setSlideDir(deltaYears >= 0 ? 1 : -1);
      setView((prev) => ({ year: Math.max(1900, prev.year + deltaYears), month: prev.month }));
    };

    const monthNamesEn = [
      "January",
      "February",
      "March",
      "April",
      "May",
      "June",
      "July",
      "August",
      "September",
      "October",
      "November",
      "December",
    ];
    const monthShortEn = [
      "Jan",
      "Feb",
      "Mar",
      "Apr",
      "May",
      "Jun",
      "Jul",
      "Aug",
      "Sep",
      "Oct",
      "Nov",
      "Dec",
    ];
    const weekdaysBase = isZh
      ? ["日", "一", "二", "三", "四", "五", "六"]
      : ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"];
    const weekdays =
      weekStartsOn === 1 ? [...weekdaysBase.slice(1), weekdaysBase[0]!] : weekdaysBase;

    const viewDate = new Date(view.year, view.month, 1);
    const gridStart = startOfWeek(startOfMonth(viewDate), { weekStartsOn });
    const gridEnd = endOfWeek(endOfMonth(viewDate), { weekStartsOn });
    const cells: Array<{
      iso: string;
      day: number;
      outside: boolean;
    }> = eachDayOfInterval({ start: gridStart, end: gridEnd }).map((dt) => ({
      iso: dfFormat(dt, "yyyy-MM-dd"),
      day: dt.getDate(),
      outside: !isSameMonth(dt, viewDate),
    }));

    // Roving tabindex: exactly one cell in the grid has tabIndex={0}
    const tabStopIso = React.useMemo(() => {
      if (cells.some((c) => c.iso === focusedIso && !checkDisabled(c.iso))) return focusedIso;
      if (anchorIso && cells.some((c) => c.iso === anchorIso && !checkDisabled(c.iso))) {
        return anchorIso;
      }
      if (today && cells.some((c) => c.iso === today.iso && !checkDisabled(c.iso)))
        return today.iso;
      const firstInMonth = cells.find((c) => !c.outside && !checkDisabled(c.iso));
      return firstInMonth?.iso ?? cells[0]?.iso ?? "";
    }, [cells, focusedIso, anchorIso, today, checkDisabled]);

    const focusDateCell = React.useCallback(
      (nextDate: Date, dir: number, stepDays = dir >= 0 ? 1 : -1) => {
        userNavigatedRef.current = true;
        let candidate = nextDate;
        let candidateIso = formatIsoDate(
          candidate.getFullYear(),
          candidate.getMonth(),
          candidate.getDate(),
        );
        // Skip contiguous disabled dates so keyboard navigation never stalls on a disabled cell.
        if (checkDisabled(candidateIso)) {
          const step = stepDays === 0 ? 1 : stepDays;
          let found: Date | null = null;
          for (let i = 1; i <= 45; i += 1) {
            const probe = dfAddDays(nextDate, i * step);
            const probeIso = dfFormat(probe, "yyyy-MM-dd");
            if (!checkDisabled(probeIso)) {
              found = probe;
              candidateIso = probeIso;
              break;
            }
          }
          if (!found) return;
          candidate = found;
        }
        setSlideDir(dir);
        setFocusedIso(candidateIso);
        setView((prev) =>
          prev.year === candidate.getFullYear() && prev.month === candidate.getMonth()
            ? prev
            : { year: candidate.getFullYear(), month: candidate.getMonth() },
        );
        if (typeof window !== "undefined") {
          window.requestAnimationFrame(() => {
            cellRefs.current[candidateIso]?.focus();
          });
        }
      },
      [checkDisabled],
    );

    const handleCellKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, iso: string) => {
      const p = parseIsoDate(iso);
      if (!p) return;
      const isRtl =
        typeof window !== "undefined" &&
        rootRef.current !== null &&
        window.getComputedStyle(rootRef.current).direction === "rtl";
      const prevKey = isRtl ? "ArrowRight" : "ArrowLeft";
      const nextKey = isRtl ? "ArrowLeft" : "ArrowRight";

      if (e.key === prevKey) {
        e.preventDefault();
        focusDateCell(new Date(p.year, p.month, p.day - 1), -1, -1);
      } else if (e.key === nextKey) {
        e.preventDefault();
        focusDateCell(new Date(p.year, p.month, p.day + 1), 1, 1);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        focusDateCell(new Date(p.year, p.month, p.day - 7), -1, -1);
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        focusDateCell(new Date(p.year, p.month, p.day + 7), 1, 1);
      } else if (e.key === "Home") {
        e.preventDefault();
        const dow = new Date(p.year, p.month, p.day).getDay();
        const offset = (dow - weekStartsOn + 7) % 7;
        focusDateCell(new Date(p.year, p.month, p.day - offset), -1, 1);
      } else if (e.key === "End") {
        e.preventDefault();
        const dow = new Date(p.year, p.month, p.day).getDay();
        const offset = 6 - ((dow - weekStartsOn + 7) % 7);
        focusDateCell(new Date(p.year, p.month, p.day + offset), 1, -1);
      } else if (e.key === "PageUp") {
        e.preventDefault();
        focusDateCell(addMonthsClamped(p.year, p.month, p.day, e.shiftKey ? -12 : -1), -1, -1);
      } else if (e.key === "PageDown") {
        e.preventDefault();
        focusDateCell(addMonthsClamped(p.year, p.month, p.day, e.shiftKey ? 12 : 1), 1, 1);
      }
    };

    const rangePreview = React.useMemo(() => {
      if (mode !== "range" || !activeRange.from) return null;
      const end = activeRange.to ?? hoverIso;
      if (!end) return { start: activeRange.from, end: activeRange.from };
      return end < activeRange.from
        ? { start: end, end: activeRange.from }
        : { start: activeRange.from, end };
    }, [mode, activeRange.from, activeRange.to, hoverIso]);

    const yearBlockStart = Math.floor(view.year / 12) * 12;
    const headerLabel =
      panelView === "years"
        ? `${yearBlockStart} – ${yearBlockStart + 11}`
        : panelView === "months"
          ? isZh
            ? `${view.year} 年`
            : `${view.year}`
          : isZh
            ? `${view.year} 年 ${view.month + 1} 月`
            : `${monthNamesEn[view.month]} ${view.year}`;

    const handlePrev = () => {
      if (panelView === "years") shiftYearBlock(-12);
      else if (panelView === "months") shiftYearBlock(-1);
      else shiftMonth(-1);
    };

    const handleNext = () => {
      if (panelView === "years") shiftYearBlock(12);
      else if (panelView === "months") shiftYearBlock(1);
      else shiftMonth(1);
    };

    const cyclePanelView = () => {
      setPanelView((prev) => (prev === "days" ? "months" : prev === "months" ? "years" : "days"));
    };

    const footerReadout =
      mode === "range"
        ? activeRange.from
          ? activeRange.to
            ? `${activeRange.from} → ${activeRange.to}`
            : `${activeRange.from} → …`
          : isZh
            ? "选择起止日期"
            : "Select date range"
        : activeValue || (isZh ? "未选择日期" : "No date selected");

    return (
      <div
        ref={(node) => {
          rootRef.current = node;
          if (typeof ref === "function") ref(node);
          else if (ref) ref.current = node;
        }}
        role="group"
        aria-label={isZh ? "日历" : "Calendar"}
        style={{ fontFamily: "var(--tone-font-sans)", ...style }}
        className={toneCn(
          "w-full text-[var(--tone-ink)] select-none",
          embedded
            ? ""
            : "max-w-[300px] rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-3.5",
          className,
        )}
        {...rest}
      >
        <div className="mb-3 flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={handlePrev}
            aria-label={
              panelView === "days"
                ? isZh
                  ? "上个月"
                  : "Previous month"
                : isZh
                  ? "上一段"
                  : "Previous"
            }
            className={toneCn(
              "tone-pressable tone-press-icon tone-focus tone-touch-target inline-flex cursor-pointer items-center justify-center rounded-[var(--tone-radius-md)] border border-[var(--tone-border-control)] bg-[var(--tone-bg-surface)] text-[var(--tone-ink-secondary)] hover:border-[var(--tone-border-hover)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]",
              touch ? "h-11 w-11" : "h-7 w-7",
            )}
          >
            <ChevronLeft
              size={14}
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
              className="tone-rtl-flip"
            />
          </button>

          <button
            type="button"
            onClick={cyclePanelView}
            aria-label={isZh ? "切换年月视图" : "Switch month or year view"}
            className="tone-focus tone-touch-target tone-tabular inline-flex cursor-pointer items-center gap-1 rounded-[var(--tone-radius-sm)] px-2 py-1 text-[length:var(--tone-text-caption)] font-semibold tracking-[var(--tone-tracking-heading)] text-[var(--tone-ink)] transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)] hover:bg-[var(--tone-bg-hover)]"
          >
            <span>{headerLabel}</span>
            <ChevronDown
              size={12}
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
              className={toneCn(
                "text-[var(--tone-ink-faint)] transition-transform duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)]",
                panelView !== "days" && "rotate-180",
              )}
            />
          </button>

          <button
            type="button"
            onClick={handleNext}
            aria-label={
              panelView === "days" ? (isZh ? "下个月" : "Next month") : isZh ? "下一段" : "Next"
            }
            className={toneCn(
              "tone-pressable tone-press-icon tone-focus tone-touch-target inline-flex cursor-pointer items-center justify-center rounded-[var(--tone-radius-md)] border border-[var(--tone-border-control)] bg-[var(--tone-bg-surface)] text-[var(--tone-ink-secondary)] hover:border-[var(--tone-border-hover)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]",
              touch ? "h-11 w-11" : "h-7 w-7",
            )}
          >
            <ChevronRight
              size={14}
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
              className="tone-rtl-flip"
            />
          </button>
        </div>

        <AnimatePresence mode="wait" initial={false}>
          <motion.div
            key={panelView}
            initial={
              motionMode === "normal"
                ? { opacity: 0, scale: 0.96 }
                : motionMode === "reduced"
                  ? { opacity: 0 }
                  : false
            }
            animate={{ opacity: 1, scale: 1 }}
            exit={
              motionMode === "normal"
                ? { opacity: 0, scale: 0.96, transition: TONE_EXIT_TRANSITION }
                : motionMode === "reduced"
                  ? {
                      opacity: 0,
                      transition: resolveToneTransition(TONE_EXIT_TRANSITION, motionMode),
                    }
                  : { opacity: 0, transition: { duration: 0 } }
            }
            transition={resolveToneTransition(TONE_ENTER_TRANSITION, motionMode)}
          >
            {panelView === "months" && (
              <ToneTransitionPanel activeKey={String(view.year)} direction={slideDir}>
                <div className="grid grid-cols-3 gap-1.5 py-1">
                  {Array.from({ length: 12 }, (_, mIdx) => {
                    const isCurrent = mIdx === view.month;
                    return (
                      <button
                        key={mIdx}
                        type="button"
                        onClick={() => {
                          setView((prev) => ({ ...prev, month: mIdx }));
                          setPanelView("days");
                        }}
                        className={toneCn(
                          "tone-focus tone-tabular cursor-pointer rounded-[var(--tone-radius-md)] text-[length:var(--tone-text-sm)] font-medium transition-colors duration-[var(--tone-dur-instant)] ease-[var(--tone-ease-out)]",
                          touch ? "h-11" : "h-9",
                          isCurrent
                            ? "bg-[var(--tone-accent-solid)] font-semibold text-[var(--tone-ink-on-accent)]"
                            : "text-[var(--tone-ink-secondary)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]",
                        )}
                      >
                        {isZh ? `${mIdx + 1} 月` : monthShortEn[mIdx]}
                      </button>
                    );
                  })}
                </div>
              </ToneTransitionPanel>
            )}

            {panelView === "years" && (
              <ToneTransitionPanel activeKey={String(yearBlockStart)} direction={slideDir}>
                <div className="grid grid-cols-3 gap-1.5 py-1">
                  {Array.from({ length: 12 }, (_, idx) => {
                    const y = yearBlockStart + idx;
                    const isCurrent = y === view.year;
                    return (
                      <button
                        key={y}
                        type="button"
                        onClick={() => {
                          setView((prev) => ({ ...prev, year: y }));
                          setPanelView("months");
                        }}
                        className={toneCn(
                          "tone-focus tone-tabular cursor-pointer rounded-[var(--tone-radius-md)] text-[length:var(--tone-text-sm)] font-medium transition-colors duration-[var(--tone-dur-instant)] ease-[var(--tone-ease-out)]",
                          touch ? "h-11" : "h-9",
                          isCurrent
                            ? "bg-[var(--tone-accent-solid)] font-semibold text-[var(--tone-ink-on-accent)]"
                            : "text-[var(--tone-ink-secondary)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]",
                        )}
                      >
                        {y}
                      </button>
                    );
                  })}
                </div>
              </ToneTransitionPanel>
            )}

            {panelView === "days" && (
              <>
                <div
                  role="grid"
                  aria-label={isZh ? "日期选择网格" : "Calendar dates"}
                  onMouseLeave={() => setHoverIso(null)}
                  className="flex flex-col gap-y-1"
                >
                  <div role="row" className="mb-1 grid grid-cols-7 text-center">
                    {weekdays.map((wd) => (
                      <span
                        key={wd}
                        role="columnheader"
                        className="text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink-muted)]"
                      >
                        {wd}
                      </span>
                    ))}
                  </div>
                  <ToneTransitionPanel
                    activeKey={`${view.year}-${view.month}`}
                    direction={slideDir}
                  >
                    <div className="flex flex-col gap-y-1">
                      {Array.from({ length: Math.ceil(cells.length / 7) }, (_, weekIndex) => {
                        const week = cells.slice(weekIndex * 7, weekIndex * 7 + 7);
                        return (
                          <div
                            key={week[0]?.iso ?? weekIndex}
                            role="row"
                            className={toneCn(
                              "grid grid-cols-7",
                              mode === "range" ? "gap-x-0" : "gap-x-0.5",
                            )}
                          >
                            {week.map((cell) => {
                              const isSingleSelected =
                                mode === "single" && activeValue === cell.iso;
                              const isRangeStart =
                                mode === "range" && rangePreview?.start === cell.iso;
                              const isRangeEnd = mode === "range" && rangePreview?.end === cell.iso;
                              const isRangeEdge =
                                mode === "range" &&
                                (activeRange.from === cell.iso || activeRange.to === cell.iso);
                              const isInRange =
                                mode === "range" &&
                                rangePreview !== null &&
                                cell.iso > rangePreview.start &&
                                cell.iso < rangePreview.end;
                              const hasRangeBand =
                                mode === "range" &&
                                rangePreview !== null &&
                                rangePreview.start !== rangePreview.end;
                              const selected = isSingleSelected || isRangeEdge;
                              const isToday = today !== null && cell.iso === today.iso;
                              const disabled = checkDisabled(cell.iso);
                              const isTabStop = cell.iso === tabStopIso;
                              const formattedAria = dateAriaFormatter
                                ? dateAriaFormatter.format(
                                    new Date(
                                      Number(cell.iso.slice(0, 4)),
                                      Number(cell.iso.slice(5, 7)) - 1,
                                      Number(cell.iso.slice(8, 10)),
                                    ),
                                  )
                                : cell.iso;

                              return (
                                <div
                                  key={cell.iso}
                                  role="gridcell"
                                  aria-selected={selected || undefined}
                                  className={toneCn(
                                    hasRangeBand && isInRange && "bg-[var(--tone-accent-soft)]",
                                    hasRangeBand &&
                                      isRangeStart &&
                                      "rounded-s-[var(--tone-radius-sm)] bg-[var(--tone-accent-soft)]",
                                    hasRangeBand &&
                                      isRangeEnd &&
                                      "rounded-e-[var(--tone-radius-sm)] bg-[var(--tone-accent-soft)]",
                                  )}
                                >
                                  <button
                                    ref={(el) => {
                                      cellRefs.current[cell.iso] = el;
                                    }}
                                    type="button"
                                    tabIndex={disabled ? -1 : isTabStop ? 0 : -1}
                                    disabled={disabled}
                                    aria-label={formattedAria}
                                    aria-current={isToday ? "date" : undefined}
                                    onMouseEnter={() => {
                                      if (mode === "range" && !disabled) setHoverIso(cell.iso);
                                    }}
                                    onFocus={() => setFocusedIso(cell.iso)}
                                    onClick={() => selectIso(cell.iso)}
                                    onKeyDown={(e) => handleCellKeyDown(e, cell.iso)}
                                    className={toneCn(
                                      "tone-tabular tone-focus relative flex w-full items-center justify-center font-medium transition-colors duration-[var(--tone-dur-instant)] ease-[var(--tone-ease-out)]",
                                      selected
                                        ? isRangeStart && hasRangeBand
                                          ? "rounded-s-[var(--tone-radius-sm)] rounded-e-none bg-[var(--tone-accent-solid)] font-semibold text-[var(--tone-ink-on-accent)]"
                                          : isRangeEnd && hasRangeBand
                                            ? "rounded-e-[var(--tone-radius-sm)] rounded-s-none bg-[var(--tone-accent-solid)] font-semibold text-[var(--tone-ink-on-accent)]"
                                            : "rounded-[var(--tone-radius-sm)] bg-[var(--tone-accent-solid)] font-semibold text-[var(--tone-ink-on-accent)]"
                                        : isInRange
                                          ? "rounded-none text-[var(--tone-accent-ink)] hover:bg-[var(--tone-bg-hover)]"
                                          : isToday
                                            ? "rounded-[var(--tone-radius-sm)] border border-[var(--tone-border-strong)] bg-[var(--tone-bg-subtle)] text-[var(--tone-ink)]"
                                            : cell.outside
                                              ? "rounded-[var(--tone-radius-sm)] text-[var(--tone-ink-muted)] hover:bg-[var(--tone-bg-hover)]"
                                              : "rounded-[var(--tone-radius-sm)] text-[var(--tone-ink-secondary)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]",
                                      touch
                                        ? "h-11 text-[length:var(--tone-text-base)]"
                                        : "h-8 text-[length:var(--tone-text-sm)]",
                                      disabled
                                        ? "cursor-not-allowed opacity-[var(--tone-opacity-disabled,0.45)]"
                                        : "cursor-pointer",
                                    )}
                                  >
                                    <span>{cell.day}</span>
                                    {isToday && !selected && (
                                      <span
                                        aria-hidden="true"
                                        className="absolute bottom-1 h-1 w-1 rounded-full bg-[var(--tone-accent)]"
                                      />
                                    )}
                                  </button>
                                </div>
                              );
                            })}
                          </div>
                        );
                      })}
                    </div>
                  </ToneTransitionPanel>
                </div>
              </>
            )}
          </motion.div>
        </AnimatePresence>

        {showTodayButton && (
          <div className="mt-3 flex items-center justify-between gap-2 border-t border-[var(--tone-border-subtle)] pt-2.5">
            <span className="tone-tabular truncate text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
              {footerReadout}
            </span>
            <button
              type="button"
              disabled={today ? checkDisabled(today.iso) : false}
              onClick={() => {
                const now = new Date();
                const resolvedToday = today ?? {
                  year: now.getFullYear(),
                  month: now.getMonth(),
                  day: now.getDate(),
                  iso: formatIsoDate(now.getFullYear(), now.getMonth(), now.getDate()),
                };
                if (checkDisabled(resolvedToday.iso)) return;
                userNavigatedRef.current = true;
                setPanelView("days");
                setView({ year: resolvedToday.year, month: resolvedToday.month });
                selectIso(resolvedToday.iso);
              }}
              className="tone-focus tone-touch-target shrink-0 cursor-pointer rounded-[var(--tone-radius-sm)] px-2 py-0.5 text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-accent-ink)] transition-colors duration-[var(--tone-dur-instant)] ease-[var(--tone-ease-out)] hover:bg-[var(--tone-accent-soft)] disabled:cursor-not-allowed disabled:opacity-[var(--tone-opacity-disabled,0.45)]"
            >
              {isZh ? "今天" : "Today"}
            </button>
          </div>
        )}
      </div>
    );
  },
);

ToneCalendar.displayName = "ToneCalendar";

export const Calendar = ToneCalendar;
export type CalendarProps = ToneCalendarProps;
export type CalendarRange = ToneCalendarRange;
