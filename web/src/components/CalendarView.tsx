import { ChevronLeft, ChevronRight, Globe, PanelLeft, Plus, RefreshCw, Search } from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { calendarApi } from "@/api/calendar";
import { CalendarEventDetailDrawer } from "@/components/calendar/CalendarEventDetailDrawer";
import {
  CalendarEventFormDialog,
  type CalendarEventFormSeed,
} from "@/components/calendar/CalendarEventFormDialog";
import {
  CalendarAgendaView,
  CalendarMonthGrid,
  CalendarTimeGrid,
} from "@/components/calendar/CalendarGridViews";
import { CalendarRail } from "@/components/calendar/CalendarRail";
import { TonePageHeader } from "@/components/tone/page-header";
import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneConfirmDialog } from "@/components/ui/confirm-dialog";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneL2Disclosure } from "@/components/ui/l2-disclosure";
import { ToneSegmentedControl, type ToneSegmentedOption } from "@/components/ui/segmented-control";
import { toneToast } from "@/components/ui/toaster";
import {
  addDaysToDateKey,
  addMonthsToDateKey,
  formatDateKeyInTz,
  formatTimeZoneOffsetLabel,
  formatViewHeading,
  getBrowserTimeZone,
  getViewQueryWindow,
} from "@/lib/ext-calendar-grid";
import { isAbortError } from "@/lib/http";
import { formatHumanError, type PresentedHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import type { FdbNavigateHandler } from "@/lib/navigation";
import { isImeComposing, useToneIsMobile } from "@/lib/tone-runtime";
import type { SpaceSummary } from "@/types";
import type { Calendar, CalendarViewMode, EventOccurrence } from "@/types/calendar";

const LazyCalendarFormDialog = lazy(() =>
  import("@/components/calendar/CalendarDialogs").then((m) => ({ default: m.CalendarFormDialog })),
);
const LazyCalendarImportIcsDialog = lazy(() =>
  import("@/components/calendar/CalendarDialogs").then((m) => ({
    default: m.CalendarImportIcsDialog,
  })),
);

export interface CalendarViewProps {
  spaces: SpaceSummary[];
  selectedSpaceSlug: string;
  currentUserId?: string;
  onSelectSpace: (slug: string) => void;
  onNavigateUri?: FdbNavigateHandler;
  initialTargetId?: string;
  initialOccurrence?: string;
  onInitialTargetHandled?: () => void;
  /** Optional initial view override (mainly for tests or deep links). */
  initialView?: CalendarViewMode;
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName.toLowerCase();
  if (tag === "input" || tag === "textarea" || tag === "select") return true;
  if (target.isContentEditable) return true;
  return Boolean(target.closest("[contenteditable='true'], [role='dialog'], [role='textbox']"));
}

export function CalendarView({
  spaces,
  selectedSpaceSlug,
  currentUserId,
  onSelectSpace,
  onNavigateUri,
  initialTargetId,
  initialOccurrence,
  onInitialTargetHandled,
  initialView,
}: CalendarViewProps) {
  const { locale, toneLocale, t } = useI18n();
  const isMobile = useToneIsMobile();
  const activeSpaceSlug = selectedSpaceSlug || spaces[0]?.slug || "org-all";

  const displayTz = useMemo(() => getBrowserTimeZone(), []);
  const tzShortLabel = useMemo(() => formatTimeZoneOffsetLabel(displayTz), [displayTz]);
  const [todayDateKey] = useState<string>(() => formatDateKeyInTz(new Date(), displayTz));

  const [manualView, setManualView] = useState<CalendarViewMode | null>(initialView ?? null);
  const viewMode: CalendarViewMode = manualView ?? (isMobile ? "agenda" : "week");
  const [anchorDateKey, setAnchorDateKey] = useState<string>(todayDateKey);
  const [focusedDateKey, setFocusedDateKey] = useState<string>(todayDateKey);
  const [railOverride, setRailOverride] = useState<boolean | null>(null);
  const railOpen = railOverride ?? !isMobile;
  const [searchQuery, setSearchQuery] = useState("");

  const [calendars, setCalendars] = useState<Calendar[]>([]);
  const [visibleCalendarIds, setVisibleCalendarIds] = useState<Set<string>>(() => new Set());
  const [occurrences, setOccurrences] = useState<EventOccurrence[]>([]);
  const [loadedWindowKey, setLoadedWindowKey] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const [loadError, setLoadError] = useState<PresentedHumanError | null>(null);

  const [selectedOccurrence, setSelectedOccurrence] = useState<EventOccurrence | null>(null);
  const [eventDialogOpen, setEventDialogOpen] = useState(false);
  const [editingOccurrence, setEditingOccurrence] = useState<EventOccurrence | null>(null);
  const [eventSeed, setEventSeed] = useState<CalendarEventFormSeed | null>(null);

  const [calDialogOpen, setCalDialogOpen] = useState(false);
  const [editingCalendar, setEditingCalendar] = useState<Calendar | null>(null);
  const [deletingCalendar, setDeletingCalendar] = useState<Calendar | null>(null);
  const [deletingCalendarBusy, setDeletingCalendarBusy] = useState(false);

  const [importIcsOpen, setImportIcsOpen] = useState(false);
  const [importTargetCalId, setImportTargetCalId] = useState<string | undefined>(undefined);

  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  }, [t]);

  const queryWindow = useMemo(
    () => getViewQueryWindow(viewMode, anchorDateKey, 1),
    [anchorDateKey, viewMode],
  );

  // Load calendars for the active space
  useEffect(() => {
    let active = true;
    const controller = new AbortController();

    calendarApi
      .listCalendars({ space_slug: activeSpaceSlug, signal: controller.signal })
      .then((list) => {
        if (!active) return;
        setCalendars(list);
        setVisibleCalendarIds((prev) => {
          const next = new Set<string>();
          const prevKnown = new Set(list.map((c) => c.id));
          if (prev.size === 0) {
            for (const c of list) next.add(c.id);
          } else {
            for (const id of prev) {
              if (prevKnown.has(id)) next.add(id);
            }
            if (next.size === 0 && list.length > 0) {
              for (const c of list) next.add(c.id);
            }
          }
          return next;
        });
      })
      .catch((err: unknown) => {
        if (!active || isAbortError(err)) return;
        setLoadError(formatHumanError(err, tRef.current, "calendar.loadFailed"));
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, [activeSpaceSlug, refreshTick]);

  const activeCalendarIds = useMemo(
    () => calendars.filter((c) => visibleCalendarIds.has(c.id)).map((c) => c.id),
    [calendars, visibleCalendarIds],
  );

  const windowRequestKey = `${activeSpaceSlug}|${queryWindow.start}|${queryWindow.end}|${activeCalendarIds.join(",")}|${searchQuery.trim()}|${refreshTick}`;
  const loading = loadedWindowKey !== windowRequestKey;
  const handledTargetRef = useRef<string | undefined>(undefined);

  // Load occurrences for visible window (and resolve deep-link target inside the async callback)
  useEffect(() => {
    let active = true;
    const controller = new AbortController();

    if (calendars.length > 0 && activeCalendarIds.length === 0) {
      Promise.resolve().then(() => {
        if (!active) return;
        setOccurrences([]);
        setLoadError(null);
        setLoadedWindowKey(windowRequestKey);
      });
      return () => {
        active = false;
        controller.abort();
      };
    }

    calendarApi
      .listCalendarEvents(
        {
          start: queryWindow.start,
          end: queryWindow.end,
          space_slug: activeSpaceSlug,
          calendar_ids: activeCalendarIds.length > 0 ? activeCalendarIds : undefined,
          timezone: displayTz,
          q: searchQuery.trim() || undefined,
        },
        { signal: controller.signal },
      )
      .then((res) => {
        if (!active) return;
        setOccurrences(res.items);
        setLoadError(null);
        if (initialTargetId && handledTargetRef.current !== initialTargetId) {
          const match = res.items.find(
            (occ) =>
              occ.event_id === initialTargetId &&
              (!initialOccurrence || occ.recurrence_id === initialOccurrence),
          );
          if (match) {
            handledTargetRef.current = initialTargetId;
            setSelectedOccurrence(match);
            onInitialTargetHandled?.();
          }
        }
      })
      .catch((err: unknown) => {
        if (!active || isAbortError(err)) return;
        setLoadError(formatHumanError(err, tRef.current, "calendar.loadFailed"));
      })
      .finally(() => {
        if (active) setLoadedWindowKey(windowRequestKey);
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, [
    activeCalendarIds,
    activeSpaceSlug,
    calendars.length,
    displayTz,
    initialOccurrence,
    initialTargetId,
    onInitialTargetHandled,
    queryWindow.end,
    queryWindow.start,
    searchQuery,
    windowRequestKey,
  ]);

  const handleSelectView = useCallback((next: CalendarViewMode) => {
    setManualView(next);
  }, []);

  const handleNavigatePeriod = useCallback(
    (direction: -1 | 1) => {
      setAnchorDateKey((curr) => {
        const next =
          viewMode === "month"
            ? addMonthsToDateKey(curr, direction)
            : viewMode === "week"
              ? addDaysToDateKey(curr, direction * 7)
              : viewMode === "day"
                ? addDaysToDateKey(curr, direction)
                : addDaysToDateKey(curr, direction * 14);
        setFocusedDateKey(next);
        return next;
      });
    },
    [viewMode],
  );

  const handleJumpToday = useCallback(() => {
    setAnchorDateKey(todayDateKey);
    setFocusedDateKey(todayDateKey);
  }, [todayDateKey]);

  const openQuickCreate = useCallback(
    (dateKey: string, startHour?: number, isAllDay = false) => {
      const h = startHour ?? 9;
      const startTime = `${String(h).padStart(2, "0")}:00`;
      const endHour = Math.min(23, h + 1);
      const endTime = `${String(endHour).padStart(2, "0")}:00`;
      const defaultCal =
        calendars.find((c) => visibleCalendarIds.has(c.id) && !c.is_read_only)?.id ??
        calendars.find((c) => !c.is_read_only)?.id;
      setEditingOccurrence(null);
      setEventSeed({ dateKey, startTime, endTime, isAllDay, calendarId: defaultCal });
      setEventDialogOpen(true);
    },
    [calendars, visibleCalendarIds],
  );

  // Global keyboard shortcuts: t (today), d/w/m/a (views), c (create)
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.metaKey || e.ctrlKey || e.altKey || isImeComposing(e)) return;
      if (isEditableElement(e.target)) return;
      const key = e.key.toLowerCase();
      if (key === "t") {
        e.preventDefault();
        handleJumpToday();
      } else if (key === "d") {
        e.preventDefault();
        handleSelectView("day");
      } else if (key === "w") {
        e.preventDefault();
        handleSelectView("week");
      } else if (key === "m") {
        e.preventDefault();
        handleSelectView("month");
      } else if (key === "a") {
        e.preventDefault();
        handleSelectView("agenda");
      } else if (key === "c") {
        e.preventDefault();
        openQuickCreate(focusedDateKey || anchorDateKey, 9, false);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [anchorDateKey, focusedDateKey, handleJumpToday, handleSelectView, openQuickCreate]);

  const handleToggleCalendar = useCallback((calId: string) => {
    setVisibleCalendarIds((prev) => {
      const next = new Set(prev);
      if (next.has(calId)) next.delete(calId);
      else next.add(calId);
      return next;
    });
  }, []);

  const handleExportIcs = useCallback(
    async (cal: Calendar) => {
      try {
        const text = await calendarApi.exportCalendarIcsText(cal.id, {
          start: queryWindow.start,
          end: queryWindow.end,
        });
        const blob = new Blob([text], { type: "text/calendar;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `${cal.name || "calendar"}.ics`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
        toneToast.success(t("calendar.ics.exported"));
      } catch (err: unknown) {
        toneToast.error(formatHumanError(err, t, "calendar.exportFailed").message);
      }
    },
    [queryWindow.end, queryWindow.start, t],
  );

  const handleDeleteCalendarConfirm = useCallback(async () => {
    if (!deletingCalendar) return;
    setDeletingCalendarBusy(true);
    try {
      await calendarApi.deleteCalendar(deletingCalendar.id);
      toneToast.success(t("calendar.calendarDeleted"));
      setDeletingCalendar(null);
      setRefreshTick((n) => n + 1);
    } catch (err: unknown) {
      toneToast.error(formatHumanError(err, t, "calendar.deleteFailed").message);
    } finally {
      setDeletingCalendarBusy(false);
    }
  }, [deletingCalendar, t]);

  const headingRange = useMemo(
    () => formatViewHeading(viewMode, anchorDateKey, locale, 1),
    [anchorDateKey, locale, viewMode],
  );

  const viewOptions: ReadonlyArray<ToneSegmentedOption<CalendarViewMode>> = useMemo(
    () => [
      { value: "month", label: t("calendar.view.month") },
      { value: "week", label: t("calendar.view.week") },
      { value: "day", label: t("calendar.view.day") },
      { value: "agenda", label: t("calendar.view.agenda") },
    ],
    [t],
  );

  const selectedCalendarReadOnly = useMemo(() => {
    if (!selectedOccurrence) return false;
    return Boolean(calendars.find((c) => c.id === selectedOccurrence.calendar_id)?.is_read_only);
  }, [calendars, selectedOccurrence]);

  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--tone-bg)]">
      {/* Polite screen-reader announcement on range or count change */}
      <div aria-live="polite" className="sr-only">
        {t("calendar.ariaRangeAnnouncement", { range: headingRange, count: occurrences.length })}
      </div>

      {/* Header */}
      <div className="shrink-0 px-4 pt-4 pb-3 sm:px-6">
        <TonePageHeader
          title={t("calendar.title")}
          meta={
            <span className="inline-flex flex-wrap items-center gap-2">
              <ToneBadge
                tone="neutral"
                className="tone-tabular"
                icon={<Globe size={12} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />}
              >
                {tzShortLabel}
              </ToneBadge>
              <span className="hidden sm:inline">{t("calendar.shortcutsHint")}</span>
            </span>
          }
          actions={
            <div className="flex flex-wrap items-center gap-2 sm:flex-nowrap">
              <ToneInput
                size="sm"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (isImeComposing(e)) return;
                  if (e.key === "Escape" && searchQuery) {
                    e.preventDefault();
                    setSearchQuery("");
                  }
                }}
                placeholder={t("calendar.searchPlaceholder")}
                leadingIcon={
                  <Search size={14} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                }
                clearable
                onClear={() => setSearchQuery("")}
                wrapperClassName="w-full sm:w-[220px] sm:shrink-0"
              />
              <ToneButton
                variant="secondary"
                size="sm"
                className="shrink-0"
                onClick={() => setRefreshTick((n) => n + 1)}
                aria-label={t("common.refresh")}
                disabled={loading}
              >
                <RefreshCw size={14} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              </ToneButton>
              <ToneButton
                variant="primary"
                size="sm"
                className="shrink-0 whitespace-nowrap"
                onClick={() => openQuickCreate(focusedDateKey || anchorDateKey, 9, false)}
                disabled={calendars.filter((c) => !c.is_read_only).length === 0}
              >
                <Plus size={14} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                {t("calendar.newEvent")}
              </ToneButton>
            </div>
          }
        />

        {/* Calendar navigation bar */}
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <ToneButton
              variant="ghost"
              size="icon-sm"
              onClick={() => setRailOverride((v) => !(v ?? !isMobile))}
              aria-label={t("calendar.toggleRail")}
              aria-pressed={railOpen}
            >
              <PanelLeft size={16} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            </ToneButton>
            <ToneButton variant="secondary" size="sm" onClick={handleJumpToday}>
              {t("calendar.today")}
            </ToneButton>
            <div className="flex items-center">
              <ToneButton
                variant="ghost"
                size="icon-sm"
                onClick={() => handleNavigatePeriod(-1)}
                aria-label={t("calendar.prev")}
              >
                <ChevronLeft size={16} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              </ToneButton>
              <ToneButton
                variant="ghost"
                size="icon-sm"
                onClick={() => handleNavigatePeriod(1)}
                aria-label={t("calendar.next")}
              >
                <ChevronRight size={16} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              </ToneButton>
            </div>
            <h2 className="tone-tabular ml-1 text-[length:var(--tone-text-base)] font-semibold text-[var(--tone-ink)]">
              {headingRange}
            </h2>
          </div>

          <ToneSegmentedControl
            options={viewOptions}
            value={viewMode}
            onChange={handleSelectView}
            variant="floating"
            size="sm"
            locale={toneLocale}
            ariaLabel={t("calendar.viewSwitcherLabel")}
          />
        </div>

        {loadError && (
          <ToneAlert
            tone="destructive"
            title={loadError.title}
            className="mt-3"
            action={
              loadError.retryable ? (
                <ToneButton
                  variant="secondary"
                  size="xs"
                  onClick={() => setRefreshTick((n) => n + 1)}
                >
                  {t("common.refresh")}
                </ToneButton>
              ) : undefined
            }
          >
            <p>{loadError.message}</p>
            {loadError.technicalDetail && (
              <ToneL2Disclosure className="mt-2" copyValue={loadError.technicalDetail}>
                <pre className="whitespace-pre-wrap break-all font-mono text-[length:var(--tone-text-xs)]">
                  {loadError.technicalDetail}
                </pre>
              </ToneL2Disclosure>
            )}
          </ToneAlert>
        )}
      </div>

      {/* Main split workspace: Rail + Active Calendar View */}
      <div className="flex min-h-0 flex-1 flex-col border-t border-[var(--tone-border)] lg:flex-row">
        {railOpen && (
          <CalendarRail
            spaces={spaces}
            activeSpaceSlug={activeSpaceSlug}
            onSelectSpace={onSelectSpace}
            calendars={calendars}
            visibleCalendarIds={visibleCalendarIds}
            onToggleCalendar={handleToggleCalendar}
            onCreateCalendar={() => {
              setEditingCalendar(null);
              setCalDialogOpen(true);
            }}
            onEditCalendar={(cal) => {
              setEditingCalendar(cal);
              setCalDialogOpen(true);
            }}
            onDeleteCalendar={(cal) => setDeletingCalendar(cal)}
            onImportIcs={(calId) => {
              setImportTargetCalId(calId);
              setImportIcsOpen(true);
            }}
            onExportIcs={(cal) => void handleExportIcs(cal)}
          />
        )}

        <main className="flex min-h-0 min-w-0 flex-1 flex-col">
          {viewMode === "month" && (
            <CalendarMonthGrid
              occurrences={occurrences}
              anchorDateKey={anchorDateKey}
              focusedDateKey={focusedDateKey}
              todayDateKey={todayDateKey}
              displayTz={displayTz}
              onFocusDate={(dk) => {
                setFocusedDateKey(dk);
                if (dk.slice(0, 7) !== anchorDateKey.slice(0, 7)) {
                  setAnchorDateKey(dk);
                }
              }}
              onSelectOccurrence={setSelectedOccurrence}
              onQuickCreateSlot={openQuickCreate}
            />
          )}

          {(viewMode === "week" || viewMode === "day") && (
            <CalendarTimeGrid
              mode={viewMode}
              occurrences={occurrences}
              anchorDateKey={anchorDateKey}
              focusedDateKey={focusedDateKey}
              todayDateKey={todayDateKey}
              displayTz={displayTz}
              tzShortLabel={tzShortLabel}
              onFocusDate={setFocusedDateKey}
              onSelectOccurrence={setSelectedOccurrence}
              onQuickCreateSlot={openQuickCreate}
            />
          )}

          {viewMode === "agenda" && (
            <CalendarAgendaView
              occurrences={occurrences}
              anchorDateKey={anchorDateKey}
              todayDateKey={todayDateKey}
              displayTz={displayTz}
              onSelectOccurrence={setSelectedOccurrence}
              onQuickCreateSlot={openQuickCreate}
            />
          )}
        </main>
      </div>

      {/* Event Create / Edit Dialog (L0 Quick Create + L2 ToneL2Disclosure) */}
      <CalendarEventFormDialog
        open={eventDialogOpen}
        onClose={() => {
          setEventDialogOpen(false);
          setEditingOccurrence(null);
        }}
        calendars={calendars}
        displayTz={displayTz}
        editingOccurrence={editingOccurrence}
        seed={eventSeed}
        onSaved={() => setRefreshTick((n) => n + 1)}
      />

      {/* Event Detail Drawer */}
      <CalendarEventDetailDrawer
        occurrence={selectedOccurrence}
        displayTz={displayTz}
        currentUserId={currentUserId}
        readOnlyCalendar={selectedCalendarReadOnly}
        onClose={() => setSelectedOccurrence(null)}
        onEdit={(occ) => {
          setSelectedOccurrence(null);
          setEditingOccurrence(occ);
          setEventDialogOpen(true);
        }}
        onDeleted={() => setRefreshTick((n) => n + 1)}
        onNavigateUri={onNavigateUri}
      />

      {/* Lazy Calendar Create/Edit & ICS Import Dialogs */}
      {calDialogOpen && (
        <Suspense fallback={null}>
          <LazyCalendarFormDialog
            open={calDialogOpen}
            onClose={() => {
              setCalDialogOpen(false);
              setEditingCalendar(null);
            }}
            spaceSlug={activeSpaceSlug}
            defaultTimezone={displayTz}
            editingCalendar={editingCalendar}
            onSaved={(saved) => {
              setVisibleCalendarIds((prev) => new Set(prev).add(saved.id));
              setRefreshTick((n) => n + 1);
            }}
          />
        </Suspense>
      )}

      {importIcsOpen && (
        <Suspense fallback={null}>
          <LazyCalendarImportIcsDialog
            open={importIcsOpen}
            onClose={() => setImportIcsOpen(false)}
            calendars={calendars}
            initialCalendarId={importTargetCalId}
            onImported={() => setRefreshTick((n) => n + 1)}
          />
        </Suspense>
      )}

      {/* Delete Calendar Confirmation */}
      <ToneConfirmDialog
        open={Boolean(deletingCalendar)}
        onClose={() => setDeletingCalendar(null)}
        onConfirm={() => void handleDeleteCalendarConfirm()}
        title={t("calendar.deleteCalendarTitle")}
        message={t("calendar.deleteCalendarMessage", { name: deletingCalendar?.name ?? "" })}
        confirmLabel={deletingCalendarBusy ? t("common.deleting") : t("common.delete")}
        destructive
        loading={deletingCalendarBusy}
        locale={toneLocale}
      />
    </div>
  );
}
