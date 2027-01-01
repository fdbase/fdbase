/**
 * CalendarView — Native Flagship Calendar Workspace (`core.calendar`) for FDBase NSH Desktop.
 * Supports Month Grid, Week View, Agenda + Conflict Inspector + Recommended Free Slots,
 * full Event CRUD (RRULE, EXDATE, transparency, status, linked URIs), Calendar CRUD,
 * RFC 5545 ICS Import/Export, and direct `fdb://{space}/calendar/event/{eventId}` deep links.
 */
import { type JSX, Text, View } from "nsh";
import { t } from "../lib/i18n";
import { activeSpaceId } from "../lib/store";
import { ToneButton, ToneEmpty, ToneIcon } from "../ui";
import {
  CalendarAgendaView,
  CalendarConflictsSheet,
} from "./calendar/CalendarAgendaAndConflicts";
import { CalendarEventSheet } from "./calendar/CalendarEventSheet";
import { CalendarIcsDialog } from "./calendar/CalendarIcsDialog";
import { CalendarManagerDialog } from "./calendar/CalendarManagerDialog";
import { CalendarMonthGrid } from "./calendar/CalendarMonthGrid";
import { CalendarToolbar } from "./calendar/CalendarToolbar";
import { CalendarWeekView } from "./calendar/CalendarWeekView";
import { useCalendarController } from "./calendar/useCalendarController";

export function CalendarView(): JSX.Element {
  const ctrl = useCalendarController();

  return (
    <View testID="calendar-view" class="flex-1 bg-background px-6 py-5 gap-4 overflow-hidden">
      <CalendarToolbar
        anchorDate={ctrl.anchorDate}
        viewMode={ctrl.viewMode}
        calendars={ctrl.calendars}
        selectedCalendarId={ctrl.selectedCalendarId}
        conflictCount={() => ctrl.conflicts().length}
        loading={ctrl.loading}
        onPrev={() => ctrl.handleNavigatePeriod(-1)}
        onToday={() => ctrl.anchorDate.set(new Date())}
        onNext={() => ctrl.handleNavigatePeriod(1)}
        onViewModeChange={(mode) => ctrl.viewMode.set(mode)}
        onSelectCalendar={(calId) => ctrl.selectedCalendarId.set(calId)}
        onNewEvent={() => ctrl.openCreateEvent()}
        onOpenConflicts={() => ctrl.conflictsDrawerOpen.set(true)}
        onOpenManager={() => ctrl.managerOpen.set(true)}
        onOpenIcs={() => ctrl.icsOpen.set(true)}
        onRefresh={() => void ctrl.loadCalendarData(activeSpaceId())}
      />

      <If when={Boolean(ctrl.loadError())}>
        <View
          testID="cal-error-banner"
          class="flex-row items-center justify-between gap-3 rounded-md bg-destructive/10 px-3.5 py-2"
        >
          <View class="flex-row items-center gap-2 flex-1 min-w-0">
            <ToneIcon name="alert-circle" size={14} class="tint-destructive shrink-0" />
            <Text class="text-xs text-destructive truncate flex-1">{ctrl.loadError() ?? ""}</Text>
          </View>
          <ToneButton
            testID="cal-retry-btn"
            variant="secondary"
            size="sm"
            label={t("common.retry")}
            onPress={() => void ctrl.loadCalendarData(activeSpaceId())}
          />
        </View>
      </If>

      <If when={ctrl.truncated()}>
        <View
          testID="cal-truncated-banner"
          class="flex-row items-center gap-2 rounded-md bg-warning/15 px-3.5 py-2"
        >
          <ToneIcon name="info" size={14} class="tint-warning shrink-0" />
          <Text class="text-xs text-attention flex-1">{t("calendar.truncatedNotice")}</Text>
        </View>
      </If>

      {/* Cold-start empty state when no calendar exists */}
      <If
        when={ctrl.calendars().length > 0}
        else={
          <View testID="cal-empty-init" class="flex-1 items-center justify-center py-12">
            <ToneEmpty
              title={t("calendar.initTitle")}
              description={t("calendar.initDesc")}
            />
            <View class="pt-3">
              <ToneButton
                testID="cal-ensure-default-btn"
                variant="primary"
                size="md"
                busy={ctrl.initializing()}
                label={t("calendar.initCta")}
                onPress={() => void ctrl.handleEnsureDefault()}
              />
            </View>
          </View>
        }
      >
        <If when={ctrl.viewMode() === "month"}>
          <CalendarMonthGrid
            anchorDate={ctrl.anchorDate}
            calendars={ctrl.calendars}
            occurrences={ctrl.occurrences}
            conflictKeys={ctrl.conflictKeys}
            onSelectOccurrence={(occ) => void ctrl.openEventById(occ.event_id, occ.starts_at)}
            onCreateOnDate={(dateKey) => ctrl.openCreateEvent({ dateKey })}
            onOpenDayAgenda={ctrl.openDayAgenda}
          />
        </If>

        <If when={ctrl.viewMode() === "week"}>
          <CalendarWeekView
            anchorDate={ctrl.anchorDate}
            calendars={ctrl.calendars}
            occurrences={ctrl.occurrences}
            conflictKeys={ctrl.conflictKeys}
            onSelectOccurrence={(occ) => void ctrl.openEventById(occ.event_id, occ.starts_at)}
            onCreateOnDate={(dateKey) => ctrl.openCreateEvent({ dateKey })}
          />
        </If>

        <If when={ctrl.viewMode() === "agenda"}>
          <CalendarAgendaView
            calendars={ctrl.calendars}
            occurrences={ctrl.occurrences}
            conflicts={ctrl.conflicts}
            conflictKeys={ctrl.conflictKeys}
            freeSlots={ctrl.freeSlots}
            freeSlotsLoading={ctrl.freeSlotsLoading}
            slotDuration={ctrl.slotDuration}
            onSlotDurationChange={(mins) => {
              ctrl.slotDuration.set(mins);
              void ctrl.loadFreeSlots(
                activeSpaceId(),
                ctrl.anchorDate(),
                ctrl.selectedCalendarId(),
                mins,
              );
            }}
            onRefreshFreeSlots={() =>
              void ctrl.loadFreeSlots(
                activeSpaceId(),
                ctrl.anchorDate(),
                ctrl.selectedCalendarId(),
                ctrl.slotDuration(),
              )
            }
            onBookSlot={(slot) =>
              ctrl.openCreateEvent({
                startsAt: slot.starts_at,
                endsAt: slot.ends_at,
                allDay: false,
              })
            }
            onSelectOccurrence={(occ) => void ctrl.openEventById(occ.event_id, occ.starts_at)}
          />
        </If>
      </If>

      {/* Conditional Overlays (NSH v0.12 strict <If> mounting) */}
      <CalendarEventSheet
        open={ctrl.eventSheetOpen()}
        calendars={ctrl.calendars}
        editingEvent={ctrl.editingEvent()}
        occurrenceStartIso={ctrl.editingOccurrenceStart()}
        draftSeed={ctrl.draftSeed()}
        onClose={ctrl.handleCloseEventSheet}
        onCreate={ctrl.handleCreateEvent}
        onUpdate={ctrl.handleUpdateEvent}
        onDelete={ctrl.handleDeleteEvent}
      />

      <CalendarConflictsSheet
        open={ctrl.conflictsDrawerOpen()}
        conflicts={ctrl.conflicts}
        onClose={() => ctrl.conflictsDrawerOpen.set(false)}
        onSelectOccurrence={(occ) => void ctrl.openEventById(occ.event_id, occ.starts_at)}
      />

      <CalendarManagerDialog
        open={ctrl.managerOpen()}
        spaceId={activeSpaceId()}
        calendars={ctrl.calendars}
        onClose={() => ctrl.managerOpen.set(false)}
        onCreate={ctrl.handleCreateCalendar}
        onUpdate={ctrl.handleUpdateCalendar}
        onDelete={ctrl.handleDeleteCalendar}
      />

      <CalendarIcsDialog
        open={ctrl.icsOpen()}
        calendars={ctrl.calendars}
        initialCalendarId={ctrl.selectedCalendarId()}
        onClose={() => ctrl.icsOpen.set(false)}
        onImport={ctrl.handleImportIcs}
        onExport={ctrl.handleExportIcs}
      />
    </View>
  );
}

export default CalendarView;
