/**
 * useCalendarController — Reactive data, CRUD, free-slot lookup, deep-link consumption,
 * and overlay state controller for native FDBase CalendarView.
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
  CalendarEventOccurrence,
  CalendarEventSummary,
  CalendarFreeSlot,
  CalendarSummary,
  CreateCalendarEventRequest,
  CreateCalendarRequest,
  ImportIcsResponse,
  UpdateCalendarEventRequest,
  UpdateCalendarRequest,
} from "../../lib/types";
import type { EventDraftSeed } from "./CalendarEventSheet";
import {
  addDays,
  addMonths,
  buildConflictKeySet,
  type CalendarViewMode,
  getRangeForView,
  parseLocalDateKey,
  resolveDefaultTimezone,
} from "./calendarModel";

export function useCalendarController() {
  const viewMode = signal<CalendarViewMode>("month");
  const anchorDate = signal<Date>(new Date());
  const calendars = signal<CalendarSummary[]>([]);
  const selectedCalendarId = signal<string | null>(null);
  const occurrences = signal<CalendarEventOccurrence[]>([]);
  const conflicts = signal<CalendarConflict[]>([]);
  const truncated = signal(false);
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
  const managerOpen = signal(false);
  const icsOpen = signal(false);

  let reqSeq = 0;
  let lastAutoEnsuredSpace: string | null = null;
  let lastConsumedDeepLinkEventId: string | null = null;
  let lastNewItemSeq = newItemRequest().seq;

  const conflictKeys = computed<Set<string>>(() => buildConflictKeySet(conflicts()));

  const loadFreeSlots = async (
    targetSpaceId = activeSpaceId(),
    targetAnchor = anchorDate(),
    targetCalId = selectedCalendarId(),
    durationStr = slotDuration(),
  ) => {
    freeSlotsLoading.set(true);
    try {
      const range = getRangeForView(targetAnchor, "agenda");
      const res = await apiClient.findCalendarFreeSlots({
        space_id: targetSpaceId,
        start: range.start,
        end: range.end,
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
        freeSlots.set([]);
        loadError.set(null);
        return;
      }

      const range = getRangeForView(anchorDate(), viewMode());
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

      if (viewMode() === "agenda") {
        void loadFreeSlots(targetSpaceId, anchorDate(), effectiveCalId, slotDuration());
      }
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
    editingEvent.set(null);
    editingOccurrenceStart.set(null);
    draftSeed.set({
      calendarId: selectedCalendarId() ?? undefined,
      ...seed,
    });
    eventSheetOpen.set(true);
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
    if (mode === "month") {
      anchorDate.update((d) => addMonths(d, delta));
    } else if (mode === "week") {
      anchorDate.update((d) => addDays(d, delta * 7));
    } else {
      anchorDate.update((d) => addDays(d, delta * 14));
    }
  };

  const openDayAgenda = (dateKey: string) => {
    anchorDate.set(parseLocalDateKey(dateKey));
    viewMode.set("agenda");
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
    calendars,
    selectedCalendarId,
    occurrences,
    conflicts,
    conflictKeys,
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
    managerOpen,
    icsOpen,
    loadCalendarData,
    loadFreeSlots,
    openEventById,
    openCreateEvent,
    openDayAgenda,
    handleCloseEventSheet,
    handleEnsureDefault,
    handleNavigatePeriod,
    handleCreateEvent,
    handleUpdateEvent,
    handleDeleteEvent,
    handleCreateCalendar,
    handleUpdateCalendar,
    handleDeleteCalendar,
    handleImportIcs,
    handleExportIcs,
  };
}
