/**
 * CalendarAgendaAndConflicts — Reusable Conflicts Inspector ToneSheet and
 * Recommended Free Slots booking ToneSheet (invoked cleanly from the overflow menu or conflict badge).
 */
import { type JSX, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../lib/i18n";
import type {
  CalendarConflict,
  CalendarEventOccurrence,
  CalendarFreeSlot,
} from "../../lib/types";
import {
  G2,
  ToneButton,
  ToneEmpty,
  ToneIcon,
  ToneSegmented,
  ToneSheet,
} from "../../ui";
import { formatDateTimeBadge, formatSlotWindow } from "./calendarModel";

export interface CalendarConflictsSheetProps {
  open: boolean;
  conflicts: () => CalendarConflict[];
  onClose: () => void;
  onSelectOccurrence: (occ: CalendarEventOccurrence) => void;
}

export function CalendarConflictsSheet(props: CalendarConflictsSheetProps): JSX.Element {
  return (
    <If when={props.open}>
      <ToneSheet
        open={true}
        title={t("calendar.conflictsTitle")}
        widthClass="w-[440px]"
        onClose={props.onClose}
      >
        <View testID="cal-conflicts-sheet" class="gap-2.5">
          <If
            when={props.conflicts().length > 0}
            else={<ToneEmpty title={t("calendar.conflictsEmpty")} />}
          >
            <Each
              of={props.conflicts()}
              key={(c, idx) => `${idx}-${c.event_a.event_id}-${c.event_b.event_id}`}
            >
              {(conflict, idx) => (
                <View
                  testID={`cal-conflict-item-${idx()}`}
                  style={G2}
                  class="rounded-md bg-warning/10 p-3 gap-2"
                >
                  <Text class="text-xs font-mono text-attention tabular-nums">
                    {`${formatDateTimeBadge(conflict().overlap_start)} – ${formatDateTimeBadge(conflict().overlap_end)}`}
                  </Text>
                  <View class="gap-1.5">
                    <Button
                      testID={`cal-conflict-edit-a-${idx()}`}
                      onPress={() => {
                        props.onClose();
                        props.onSelectOccurrence(conflict().event_a);
                      }}
                      class="rounded-sm bg-panel px-2.5 py-1.5 hover:bg-tint-field flex-row items-center justify-between gap-2"
                    >
                      <Text class="text-base font-medium text-foreground truncate flex-1">
                        {conflict().event_a.title}
                      </Text>
                      <ToneIcon name="pencil" size={13} class="tint-ink-secondary shrink-0" />
                    </Button>
                    <Button
                      testID={`cal-conflict-edit-b-${idx()}`}
                      onPress={() => {
                        props.onClose();
                        props.onSelectOccurrence(conflict().event_b);
                      }}
                      class="rounded-sm bg-panel px-2.5 py-1.5 hover:bg-tint-field flex-row items-center justify-between gap-2"
                    >
                      <Text class="text-base font-medium text-foreground truncate flex-1">
                        {conflict().event_b.title}
                      </Text>
                      <ToneIcon name="pencil" size={13} class="tint-ink-secondary shrink-0" />
                    </Button>
                  </View>
                </View>
              )}
            </Each>
          </If>
        </View>
      </ToneSheet>
    </If>
  );
}

export interface CalendarFreeSlotsSheetProps {
  open: boolean;
  freeSlots: () => CalendarFreeSlot[];
  freeSlotsLoading: () => boolean;
  slotDuration: () => string;
  onSlotDurationChange: (minutes: string) => void;
  onRefreshFreeSlots: () => void;
  onBookSlot: (slot: CalendarFreeSlot) => void;
  onClose: () => void;
}

export function CalendarFreeSlotsSheet(props: CalendarFreeSlotsSheetProps): JSX.Element {
  const durationItems = () => [
    { value: "30", label: t("calendar.durationMinutes", { minutes: 30 }), testID: "cal-slot-dur-30" },
    { value: "60", label: t("calendar.durationMinutes", { minutes: 60 }), testID: "cal-slot-dur-60" },
    { value: "90", label: t("calendar.durationMinutes", { minutes: 90 }), testID: "cal-slot-dur-90" },
  ];

  return (
    <If when={props.open}>
      <ToneSheet
        open={true}
        title={t("calendar.freeSlotsTitle")}
        widthClass="w-[440px]"
        onClose={props.onClose}
      >
        <View testID="cal-free-slots-panel" class="gap-3">
          <View class="flex-row items-center justify-between gap-2">
            <ToneSegmented
              testID="cal-slot-duration"
              size="sm"
              items={durationItems()}
              value={props.slotDuration}
              onChange={props.onSlotDurationChange}
            />
            <ToneButton
              testID="cal-free-slots-refresh-btn"
              variant="ghost"
              size="sm"
              busy={props.freeSlotsLoading()}
              label={t("calendar.freeSlotsRefresh")}
              onPress={props.onRefreshFreeSlots}
            />
          </View>

          <If
            when={props.freeSlots().length > 0}
            else={<ToneEmpty title={t("calendar.freeSlotsEmpty")} />}
          >
            <View class="gap-2">
              <Each of={props.freeSlots()} key={(slot, idx) => `${idx}-${slot.starts_at}`}>
                {(slot, idx) => (
                  <View
                    testID={`cal-free-slot-${idx()}`}
                    style={G2}
                    class="flex-row items-center justify-between gap-2 rounded-md bg-surface px-3 py-2.5"
                  >
                    <Text class="text-base font-mono text-foreground tabular-nums flex-1 truncate">
                      {formatSlotWindow(slot().starts_at, slot().ends_at)}
                    </Text>
                    <ToneButton
                      testID={`cal-book-slot-${idx()}`}
                      variant="secondary"
                      size="sm"
                      label={t("calendar.freeSlotsBook")}
                      onPress={() => {
                        props.onClose();
                        props.onBookSlot(slot());
                      }}
                    />
                  </View>
                )}
              </Each>
            </View>
          </If>
        </View>
      </ToneSheet>
    </If>
  );
}
