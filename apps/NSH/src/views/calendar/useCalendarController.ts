/**
 * useCalendarController — Reactive data, density aggregation, CRUD, free-slot lookup,
 * deep-link consumption, and overlay state controller for native FDBase CalendarView.
 */
import { computed, effect, signal } from "nsh";
import { apiClient } from "../../lib/api";
import { t } from "../../lib/i18n";
import {
  activeRoute,
  activeRouteParams,
  activeSpaceId,
  dataRefreshTick,
  navigate,
  newItemRequest,
  pushToast,
} from "../../lib/store";
import type {
  CalendarConflict,
  CalendarDensityBucket,
  CalendarEventOccurrence,
  CalendarEventSummary,
  CalendarFreeSlot,
  CalendarSummary,
  CreateCalendarEventRequest,
  CreateCalendarRequest,
  CreateIcsSubscriptionRequest,
  ImportIcsResponse,
  UpdateCalendarEventRequest,
  UpdateCalendarRequest,
} from "../../lib/types";
import type { EventDraftSeed } from "./CalendarEventSheet";
import {
  buildDailyDensityMap,
  buildHourlyDensityMap,
  getWeekDensityRange,
  getYearDensityRange,
} from "./calendarHorizonModel";
import {
  addDays,
  addMonths,
  buildConflictKeySet,
  type CalendarViewMode,
  formatLocalDateKey,
  getRangeForView,
  pad2,
  parseLocalDateKey,
  resolveDefaultTimezone,
} from "./calendarModel";

export function useCalendarController() {
  const viewMode = signal<CalendarViewMode>("month");
  const anchorDate = signal<Date>(new Date());
  const compassOpen = signal(true);
  const calendars = signal<CalendarSummary[]>([]);
  const selectedCalendarId = signal<string | null>(null);
  const occurrences = signal<CalendarEventOccurrence[]>([]);
  const conflicts = signal<CalendarConflict[]>([]);
  const truncated = signal(false);
  const dailyDensityBuckets = signal<CalendarDensityBucket[]>([]);
  const hourlyDensityBuckets = signal<CalendarDensityBucket[]>([]);
  const freeSlots = signal<CalendarFreeSlot[]>([]);
  const slotDuration = signal("30");

  const loading = signal(false);
  const freeSlotsLoading = signal(false);
  const initializing = signal(false);
  const loadError = signal<string | null>(null);

  const eventSheetOpen = signal(false);
  const editingEvent = signal<CalendarEventSummary | null>(null);
  const editingOccurrenceStart = signal<string | null>(null);
  const draftSeed = signal<EventDraftSeed | null>(null);

  const conflictsDrawerOpen = signal(false);
  const freeSlotsSheetOpen = signal(false);
  const managerOpen = signal(false);
  const icsOpen = signal(false);
  const showLunar = signal(true);
  const syncingCalendarIds = signal<Set<string>>(new Set());

  let reqSeq = 0;
  let lastAutoEnsuredSpace: string | null = null;
  let lastConsumedDeepLinkEventId: string | null = null;
  let lastNewItemSeq = newItemRequest().seq;

  const conflictKeys = computed<Set<string>>(() => buildConflictKeySet(conflicts()));

  const dailyDensityMap = computed<Map<string, number>>(() =>
    buildDailyDensityMap(dailyDensityBuckets(), occurrences()),
  );

  const hourlyDensityMap = computed<Map<string, number>>(() =>
    buildHourlyDensityMap(hourlyDensityBuckets(), occurrences()),
  );

  const monthEventCount = computed<number>(() => {
    const d = anchorDate();
    const prefix = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-`;
    let sum = 0;
    for (const [k, v] of dailyDensityMap().entries()) {
      if (k.startsWith(prefix)) sum += v;
    }
    return sum;
  });

  const todayEventCount = computed<number>(() => {
    const todayKey = formatLocalDateKey(new Date());
    return dailyDensityMap().get(todayKey) ?? 0;
  });

  const loadFreeSlots = async (
    targetSpaceId = activeSpaceId(),
    targetAnchor = anchorDate(),
    targetCalId = selectedCalendarId(),
    durationStr = slotDuration(),
  ) => {
    freeSlotsLoading.set(true);
    try {
      const start = new Date(
        targetAnchor.getFullYear(),
        targetAnchor.getMonth(),
        targetAnchor.getDate(),
        0,
        0,
        0,
        0,
      );
      const end = addDays(start, 14);
      const res = await apiClient.findCalendarFreeSlots({
        space_id: targetSpaceId,
        start: start.toISOString(),
        end: end.toISOString(),
        duration_minutes: Number(durationStr) || 30,
        calendar_id: targetCalId ?? undefined,
        timezone: resolveDefaultTimezone(calendars()),
      });
      freeSlots.set(res.slots ?? []);
    } catch {
      freeSlots.set([]);
    } finally {
      freeSlotsLoading.set(false);
    }
  };

  const loadDensityData = async (
    seq: number,
    targetSpaceId: string,
    targetAnchor: Date,
    targetCalId: string | null,
    tz: string,
  ) => {
    const yearRange = getYearDensityRange(targetAnchor.getFullYear());
    const weekRange = getWeekDensityRange(targetAnchor);
    try {
      const [dailyRes, hourlyRes] = await Promise.all([
        apiClient
          .getCalendarDensity({
            space_id: targetSpaceId,
            start: yearRange.start,
            end: yearRange.end,
            granularity: "day",
            calendar_id: targetCalId ?? undefined,
            timezone: tz,
          })
          .catch(() => null),
        apiClient
          .getCalendarDensity({
            space_id: targetSpaceId,
            start: weekRange.start,
            end: weekRange.end,
            granularity: "hour",
            calendar_id: targetCalId ?? undefined,
            timezone: tz,
          })
          .catch(() => null),
      ]);
      if (seq !== reqSeq || activeSpaceId() !== targetSpaceId) return;
      dailyDensityBuckets.set(dailyRes?.buckets ?? []);
      hourlyDensityBuckets.set(hourlyRes?.buckets ?? []);
    } catch {
      if (seq !== reqSeq) return;
      dailyDensityBuckets.set([]);
      hourlyDensityBuckets.set([]);
    }
  };

  const loadCalendarData = async (targetSpaceId = activeSpaceId()) => {
    const seq = ++reqSeq;
    loading.set(true);
    try {
      let calList = await apiClient.listCalendars(targetSpaceId);
      if (seq !== reqSeq || activeSpaceId() !== targetSpaceId) return;

      if (calList.length === 0 && lastAutoEnsuredSpace !== targetSpaceId) {
        lastAutoEnsuredSpace = targetSpaceId;
        try {
          const ensured = await apiClient.ensureDefaultCalendar(targetSpaceId);
          calList = [ensured];
        } catch {
          // Viewer or offline error: show explicit 1-click Initialize CTA
        }
      }
      if (seq !== reqSeq || activeSpaceId() !== targetSpaceId) return;

      calendars.set(calList);
      const currentSelected = selectedCalendarId();
      const effectiveCalId =
        currentSelected && calList.some((c) => c.id === currentSelected) ? currentSelected : null;
      if (effectiveCalId !== currentSelected) {
        selectedCalendarId.set(effectiveCalId);
      }

      if (calList.length === 0) {
        occurrences.set([]);
        conflicts.set([]);
        truncated.set(false);
        dailyDensityBuckets.set([]);
        hourlyDensityBuckets.set([]);
        freeSlots.set([]);
        loadError.set(null);
        return;
      }

      const currentAnchor = anchorDate();
      const currentMode = viewMode();
      const range = getRangeForView(currentAnchor, currentMode);
      const tz = resolveDefaultTimezone(calList);

      const fb = await apiClient.getCalendarFreeBusy({
        space_id: targetSpaceId,
        start: range.start,
        end: range.end,
        calendar_id: effectiveCalId ?? undefined,
      });
      if (seq !== reqSeq || activeSpaceId() !== targetSpaceId) return;

      occurrences.set(fb.occurrences ?? []);
      conflicts.set(fb.conflicts ?? []);
      truncated.set(Boolean(fb.truncated));
      loadError.set(null);

      void loadDensityData(seq, targetSpaceId, currentAnchor, effectiveCalId, tz);
    } catch (err) {
      if (seq !== reqSeq) return;
      loadError.set(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === reqSeq) loading.set(false);
    }
  };

  const openEventById = async (eventId: string, occurrenceStartIso: string | null) => {
    try {
      const fullEvent = await apiClient.getCalendarEvent(eventId);
      editingEvent.set(fullEvent);
      editingOccurrenceStart.set(occurrenceStartIso);
      draftSeed.set(null);
      eventSheetOpen.set(true);
    } catch (err) {
      pushToast({
        title: t("calendar.event.fetchFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    }
  };

  const openCreateEvent = (seed?: EventDraftSeed) => {
    const writable = calendars().filter((c) => !c.read_only);
    const preferredCalId =
      selectedCalendarId() && writable.some((c) => c.id === selectedCalendarId())
        ? (selectedCalendarId() ?? undefined)
        : (writable.find((c) => c.is_default)?.id ?? writable[0]?.id);
    editingEvent.set(null);
    editingOccurrenceStart.set(null);
    draftSeed.set({
      calendarId: preferredCalId,
      ...seed,
    });
    eventSheetOpen.set(true);
  };

  const openCreateOnDate = (dateKey: string, hour?: number) => {
    if (typeof hour === "number") {
      const base = parseLocalDateKey(dateKey);
      const start = new Date(base.getFullYear(), base.getMonth(), base.getDate(), hour, 0, 0, 0);
      const end = new Date(start.getTime() + 60 * 60_000);
      openCreateEvent({
        dateKey,
        startsAt: start.toISOString(),
        endsAt: end.toISOString(),
        allDay: false,
      });
      return;
    }
    openCreateEvent({ dateKey });
  };

  const openFreeSlotsSheet = () => {
    freeSlotsSheetOpen.set(true);
    void loadFreeSlots(activeSpaceId(), anchorDate(), selectedCalendarId(), slotDuration());
  };

  const handleCloseEventSheet = () => {
    eventSheetOpen.set(false);
    editingEvent.set(null);
    editingOccurrenceStart.set(null);
    draftSeed.set(null);
    if (activeRouteParams().eventId) {
      navigate("calendar", {}, { bumpGeneration: false });
    }
  };

  const handleEnsureDefault = async () => {
    initializing.set(true);
    try {
      await apiClient.ensureDefaultCalendar(activeSpaceId());
      pushToast({ title: t("calendar.initSuccess"), severity: "success" });
      await loadCalendarData(activeSpaceId());
    } catch (err) {
      pushToast({
        title: t("calendar.loadFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      initializing.set(false);
    }
  };

  const handleNavigatePeriod = (delta: -1 | 1) => {
    const mode = viewMode();
    if (mode === "year") {
      anchorDate.update((d) => new Date(d.getFullYear() + delta, d.getMonth(), 1, 0, 0, 0, 0));
    } else if (mode === "month") {
      anchorDate.update((d) => addMonths(d, delta));
    } else if (mode === "week") {
      anchorDate.update((d) => addDays(d, delta * 7));
    } else {
      anchorDate.update((d) => addDays(d, delta));
    }
  };

  const selectDate = (dateKey: string, nextMode?: CalendarViewMode) => {
    anchorDate.set(parseLocalDateKey(dateKey));
    if (nextMode) viewMode.set(nextMode);
  };

  const selectMonth = (year: number, monthIndex: number) => {
    anchorDate.set(new Date(year, monthIndex, 1, 0, 0, 0, 0));
    viewMode.set("month");
  };

  const handleCreateEvent = async (body: CreateCalendarEventRequest) => {
    await apiClient.createCalendarEvent(body);
    pushToast({ title: t("calendar.event.created"), severity: "success" });
    await loadCalendarData(activeSpaceId());
  };

  const handleUpdateEvent = async (eventId: string, body: UpdateCalendarEventRequest) => {
    await apiClient.updateCalendarEvent(eventId, body);
    pushToast({ title: t("calendar.event.updated"), severity: "success" });
    await loadCalendarData(activeSpaceId());
  };

  const handleDeleteEvent = async (eventId: string) => {
    await apiClient.deleteCalendarEvent(eventId);
    pushToast({ title: t("calendar.event.deleted"), severity: "neutral" });
    await loadCalendarData(activeSpaceId());
  };

  const handleCreateCalendar = async (body: CreateCalendarRequest) => {
    await apiClient.createCalendar(body);
    pushToast({ title: t("calendar.mgr.created"), severity: "success" });
    await loadCalendarData(activeSpaceId());
  };

  const handleUpdateCalendar = async (calendarId: string, body: UpdateCalendarRequest) => {
    await apiClient.updateCalendar(calendarId, body);
    pushToast({ title: t("calendar.mgr.updated"), severity: "success" });
    await loadCalendarData(activeSpaceId());
  };

  const handleDeleteCalendar = async (calendarId: string) => {
    await apiClient.deleteCalendar(calendarId);
    pushToast({ title: t("calendar.mgr.deleted"), severity: "neutral" });
    await loadCalendarData(activeSpaceId());
  };

  const handleToggleCalendarVisibility = async (calendarId: string) => {
    const target = calendars().find((c) => c.id === calendarId);
    if (!target) return;
    const prev = target.is_visible !== false;
    calendars.update((list) => list.map((c) => (c.id === calendarId ? { ...c, is_visible: !prev } : c)));
    try {
      await apiClient.updateCalendar(calendarId, { is_visible: !prev });
      selectedCalendarId.set(null);
      await loadCalendarData(activeSpaceId());
    } catch (err) {
      calendars.update((list) => list.map((c) => (c.id === calendarId ? { ...c, is_visible: prev } : c)));
      pushToast({ title: t("calendar.loadFailed"), description: err instanceof Error ? err.message : String(err), severity: "danger" });
    }
  };

  const handleShowAllCalendars = async () => {
    const hidden = calendars().filter((c) => c.is_visible === false);
    selectedCalendarId.set(null);
    if (hidden.length === 0) return;
    calendars.update((list) => list.map((c) => ({ ...c, is_visible: true })));
    try {
      await Promise.all(hidden.map((c) => apiClient.updateCalendar(c.id, { is_visible: true })));
      await loadCalendarData(activeSpaceId());
    } catch (err) {
      pushToast({ title: t("calendar.loadFailed"), description: err instanceof Error ? err.message : String(err), severity: "danger" });
      await loadCalendarData(activeSpaceId());
    }
  };

  const handleCreateSubscription = async (body: CreateIcsSubscriptionRequest) => {
    await apiClient.createIcsSubscription(body);
    pushToast({ title: t("calendar.sub.created"), severity: "success" });
    await loadCalendarData(activeSpaceId());
  };

  const handleTriggerSync = async (calendarId: string) => {
    syncingCalendarIds.update((prev) => new Set(prev).add(calendarId));
    try {
      await apiClient.triggerCalendarSync(calendarId);
      pushToast({ title: t("calendar.sync.triggered"), severity: "success" });
      await loadCalendarData(activeSpaceId());
    } catch (err) {
      pushToast({ title: t("calendar.loadFailed"), description: err instanceof Error ? err.message : String(err), severity: "danger" });
    } finally {
      syncingCalendarIds.update((prev) => { const next = new Set(prev); next.delete(calendarId); return next; });
    }
  };

  const handleImportIcs = async (
    calendarId: string,
    icsContent: string,
  ): Promise<ImportIcsResponse> => {
    const res = await apiClient.importCalendarIcs({
      calendar_id: calendarId,
      ics_content: icsContent,
    });
    pushToast({
      title: t("calendar.ics.imported", {
        imported: res.imported_count,
        updated: res.updated_count,
      }),
      severity: "success",
    });
    await loadCalendarData(activeSpaceId());
    return res;
  };

  const handleExportIcs = async (calendarId: string): Promise<string> => {
    const text = await apiClient.exportCalendarIcs(calendarId);
    pushToast({ title: t("calendar.ics.exported"), severity: "success" });
    return text;
  };

  effect(() => {
    const spaceId = activeSpaceId();
    void anchorDate();
    void viewMode();
    void selectedCalendarId();
    void dataRefreshTick();
    queueMicrotask(() => {
      void loadCalendarData(spaceId);
    });
  });

  effect(() => {
    if (activeRoute() !== "calendar") return;
    const eventId = activeRouteParams().eventId;
    if (!eventId) {
      lastConsumedDeepLinkEventId = null;
      return;
    }
    if (eventId === lastConsumedDeepLinkEventId) return;
    lastConsumedDeepLinkEventId = eventId;
    queueMicrotask(() => {
      void openEventById(eventId, null);
    });
  });

  effect(() => {
    const req = newItemRequest();
    if (req.seq !== lastNewItemSeq) {
      lastNewItemSeq = req.seq;
      if (req.route === "calendar" && calendars().length > 0) {
        openCreateEvent();
      }
    }
  });

  return {
    viewMode,
    anchorDate,
    compassOpen,
    calendars,
    selectedCalendarId,
    occurrences,
    conflicts,
    conflictKeys,
    dailyDensityMap,
    hourlyDensityMap,
    monthEventCount,
    todayEventCount,
    truncated,
    freeSlots,
    slotDuration,
    loading,
    freeSlotsLoading,
    initializing,
    loadError,
    eventSheetOpen,
    editingEvent,
    editingOccurrenceStart,
    draftSeed,
    conflictsDrawerOpen,
    freeSlotsSheetOpen,
    managerOpen,
    icsOpen,
    showLunar,
    syncingCalendarIds,
    loadCalendarData,
    loadFreeSlots,
    openEventById,
    openCreateEvent,
    openCreateOnDate,
    openFreeSlotsSheet,
    selectDate,
    selectMonth,
    handleCloseEventSheet,
    handleEnsureDefault,
    handleNavigatePeriod,
    handleCreateEvent,
    handleUpdateEvent,
    handleDeleteEvent,
    handleCreateCalendar,
    handleUpdateCalendar,
    handleDeleteCalendar,
    handleToggleCalendarVisibility,
    handleShowAllCalendars,
    handleCreateSubscription,
    handleTriggerSync,
    handleImportIcs,
    handleExportIcs,
  };
}
