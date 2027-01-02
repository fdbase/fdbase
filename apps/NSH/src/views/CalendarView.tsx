/**
 * CalendarView — "One Page, One World" Flagship Calendar Workspace (`core.calendar`) for NSH Desktop.
 * Pairs a collapsible 4-dimensional Time Compass (Year 365-dot heatmap, Month heat carpet,
 * Week 7x24 rhythm matrix, Day mechanical clock dial + quiet calendar list) with a serene,
 * zero-clutter Year / Month / Week / Day main canvas.
 */
import { cleanup, createMotion, effect, type JSX, reduceMotion, Text, View } from "nsh";
import { t } from "../lib/i18n";
import { activeSpaceId } from "../lib/store";
import { animateLayout, ToneButton, ToneEmpty, ToneIcon } from "../ui";
import {
  CalendarConflictsSheet,
  CalendarFreeSlotsSheet,
} from "./calendar/CalendarAgendaAndConflicts";
import { CalendarDayView } from "./calendar/CalendarDayView";
import { CalendarEventSheet } from "./calendar/CalendarEventSheet";
import { CalendarIcsDialog } from "./calendar/CalendarIcsDialog";
import { CalendarManagerDialog } from "./calendar/CalendarManagerDialog";
import { CalendarMonthGrid } from "./calendar/CalendarMonthGrid";
import { CalendarTimeCompass } from "./calendar/CalendarTimeCompass";
import { CalendarToolbar } from "./calendar/CalendarToolbar";
import { CalendarWeekView } from "./calendar/CalendarWeekView";
import { CalendarYearView } from "./calendar/CalendarYearView";
import { useCalendarController } from "./calendar/useCalendarController";

export function CalendarView(): JSX.Element {
  const ctrl = useCalendarController();
  const mainCanvasMotion = createMotion();

  // Subtle FlareMo-aligned zoom reveal when switching between Year / Month / Week / Day canvases
  effect(() => {
    void ctrl.viewMode();
    if (reduceMotion()) {
      mainCanvasMotion.stop();
      return;
    }
    void mainCanvasMotion.play({
      keyframes: {
        opacity: [0.55, 1],
        scale: [0.985, 1],
      },
      duration: 180,
      easing: [0.22, 1, 0.36, 1],
    });
  });

  cleanup(() => {
    mainCanvasMotion.stop();
  });

  const handleToggleCompass = () => {
    animateLayout(180);
    ctrl.compassOpen.update((v) => !v);
  };

  const handleViewModeChange = (mode: typeof ctrl.viewMode extends () => infer M ? M : never) => {
    if (mode !== ctrl.viewMode()) {
      animateLayout(160);
      ctrl.viewMode.set(mode);
    }
  };

  return (
    <View testID="calendar-view" class="flex-1 bg-background px-6 py-4 gap-3.5 overflow-hidden">
      <CalendarToolbar
        anchorDate={ctrl.anchorDate}
        viewMode={ctrl.viewMode}
        compassOpen={ctrl.compassOpen}
        conflictCount={() => ctrl.conflicts().length}
        loading={ctrl.loading}
        onToggleCompass={handleToggleCompass}
        onPrev={() => ctrl.handleNavigatePeriod(-1)}
        onToday={() => ctrl.anchorDate.set(new Date())}
        onNext={() => ctrl.handleNavigatePeriod(1)}
        onViewModeChange={handleViewModeChange}
        onNewEvent={() => ctrl.openCreateEvent()}
        onOpenConflicts={() => ctrl.conflictsDrawerOpen.set(true)}
        onOpenFreeSlots={ctrl.openFreeSlotsSheet}
        onOpenManager={() => ctrl.managerOpen.set(true)}
        onOpenIcs={() => ctrl.icsOpen.set(true)}
        onRefresh={() => void ctrl.loadCalendarData(activeSpaceId())}
        showLunar={ctrl.showLunar}
        onToggleLunar={() => ctrl.showLunar.update((v) => !v)}
      />

      <If when={Boolean(ctrl.loadError())}>
        <View
          testID="cal-error-banner"
          class="flex-row items-center justify-between gap-3 rounded-md bg-destructive/10 px-3.5 py-2 shrink-0"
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
          class="flex-row items-center gap-2 rounded-md bg-warning/15 px-3.5 py-2 shrink-0"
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
        <View class="flex-1 flex-row gap-4 min-h-0 overflow-hidden">
          {/* Left Wing: Streamlined 4-Dimensional Time Compass */}
          <If when={ctrl.compassOpen()}>
            <CalendarTimeCompass
              anchorDate={ctrl.anchorDate}
              viewMode={ctrl.viewMode}
              calendars={ctrl.calendars}
              selectedCalendarId={ctrl.selectedCalendarId}
              dailyDensityMap={ctrl.dailyDensityMap}
              hourlyDensityMap={ctrl.hourlyDensityMap}
              monthEventCount={ctrl.monthEventCount}
              todayEventCount={ctrl.todayEventCount}
              onSelectDate={ctrl.selectDate}
              onSelectMonth={ctrl.selectMonth}
              onChangeMode={handleViewModeChange}
              onToday={() => ctrl.anchorDate.set(new Date())}
              onSelectCalendar={(calId) => ctrl.selectedCalendarId.set(calId)}
              onToggleCalendarVisibility={(calId) => void ctrl.handleToggleCalendarVisibility(calId)}
              onShowAllCalendars={() => void ctrl.handleShowAllCalendars()}
              onRetrySync={(calId) => void ctrl.handleTriggerSync(calId)}
              syncingCalendarIds={ctrl.syncingCalendarIds}
            />
          </If>

          {/* Main Canvas: Pure Year / Month / Week / Day Zoom */}
          <View style={mainCanvasMotion.style} class="flex-1 min-w-0 overflow-hidden">
            <If when={ctrl.viewMode() === "year"}>
              <CalendarYearView
                anchorDate={ctrl.anchorDate}
                dailyDensityMap={ctrl.dailyDensityMap}
                onSelectMonth={ctrl.selectMonth}
                onSelectDay={(dateKey) => ctrl.selectDate(dateKey, "day")}
              />
            </If>

            <If when={ctrl.viewMode() === "month"}>
              <CalendarMonthGrid
                anchorDate={ctrl.anchorDate}
                calendars={ctrl.calendars}
                occurrences={ctrl.occurrences}
                conflictKeys={ctrl.conflictKeys}
                showLunar={ctrl.showLunar}
                onSelectOccurrence={(occ) => void ctrl.openEventById(occ.event_id, occ.starts_at)}
                onCreateOnDate={(dateKey) => ctrl.openCreateOnDate(dateKey)}
                onOpenDay={(dateKey) => ctrl.selectDate(dateKey, "day")}
              />
            </If>

            <If when={ctrl.viewMode() === "week"}>
              <CalendarWeekView
                anchorDate={ctrl.anchorDate}
                calendars={ctrl.calendars}
                occurrences={ctrl.occurrences}
                conflictKeys={ctrl.conflictKeys}
                showLunar={ctrl.showLunar}
                onSelectOccurrence={(occ) => void ctrl.openEventById(occ.event_id, occ.starts_at)}
                onCreateOnDate={(dateKey, hour) => ctrl.openCreateOnDate(dateKey, hour)}
                onOpenDay={(dateKey) => ctrl.selectDate(dateKey, "day")}
              />
            </If>

            <If when={ctrl.viewMode() === "day"}>
              <CalendarDayView
                anchorDate={ctrl.anchorDate}
                calendars={ctrl.calendars}
                occurrences={ctrl.occurrences}
                conflictKeys={ctrl.conflictKeys}
                showLunar={ctrl.showLunar}
                onSelectOccurrence={(occ) => void ctrl.openEventById(occ.event_id, occ.starts_at)}
                onCreateOnDate={(dateKey, hour) => ctrl.openCreateOnDate(dateKey, hour)}
              />
            </If>
          </View>
        </View>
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

      <CalendarFreeSlotsSheet
        open={ctrl.freeSlotsSheetOpen()}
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
        onClose={() => ctrl.freeSlotsSheetOpen.set(false)}
      />

      <CalendarManagerDialog
        open={ctrl.managerOpen()}
        spaceId={activeSpaceId()}
        calendars={ctrl.calendars}
        syncingCalendarIds={ctrl.syncingCalendarIds}
        onClose={() => ctrl.managerOpen.set(false)}
        onCreate={ctrl.handleCreateCalendar}
        onUpdate={ctrl.handleUpdateCalendar}
        onDelete={ctrl.handleDeleteCalendar}
        onCreateSubscription={ctrl.handleCreateSubscription}
        onTriggerSync={ctrl.handleTriggerSync}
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
