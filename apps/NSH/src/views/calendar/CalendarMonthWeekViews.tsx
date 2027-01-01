/**
 * CalendarMonthWeekViews — Native Month Grid, Week View, Agenda + Conflict Inspector +
 * Recommended Free Slots panels, and the reusable Conflict Drawer ToneSheet.
 */
import { type JSX, Scroll, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import type {
  CalendarConflict,
  CalendarEventOccurrence,
  CalendarFreeSlot,
  CalendarSummary,
} from "../../lib/types";
import {
  G2,
  MOTION,
  ToneBadge,
  ToneButton,
  ToneEmpty,
  ToneIcon,
  ToneSegmented,
  ToneSheet,
} from "../../ui";
import {
  buildMonthGridCells,
  buildWeekDays,
  formatDateTimeBadge,
  formatOccurrenceTimeRange,
  formatSlotWindow,
  groupOccurrencesByDate,
  occurrenceConflictKey,
  occurrenceTouchesDate,
  resolveCalendarDotClass,
  WEEKDAY_LABELS_EN,
  WEEKDAY_LABELS_ZH,
} from "./calendarModel";

function findCalendarColor(
  calendars: readonly CalendarSummary[],
  calendarId: string,
): string | undefined {
  return calendars.find((c) => c.id === calendarId)?.color;
}

/* ── Month Grid View ─────────────────────────────────────────────────── */

export interface CalendarMonthGridProps {
  anchorDate: () => Date;
  calendars: () => CalendarSummary[];
  occurrences: () => CalendarEventOccurrence[];
  conflictKeys: () => Set<string>;
  onSelectOccurrence: (occ: CalendarEventOccurrence) => void;
  onCreateOnDate: (dateKey: string) => void;
  onOpenDayAgenda: (dateKey: string) => void;
}

export function CalendarMonthGrid(props: CalendarMonthGridProps): JSX.Element {
  const isZh = () => resolvedLocale() === "zh-CN";
  const weekdays = () => (isZh() ? WEEKDAY_LABELS_ZH : WEEKDAY_LABELS_EN);
  const rows = () => {
    const cells = buildMonthGridCells(props.anchorDate());
    return [0, 1, 2, 3, 4, 5].map((r) => cells.slice(r * 7, r * 7 + 7));
  };

  return (
    <Scroll testID="cal-month-grid" class="flex-1" contentClass="gap-2 pb-6">
      {/* Weekday Header */}
      <View class="flex-row gap-1.5">
        <Each of={weekdays()} key={(label) => label}>
          {(label) => (
            <View class="flex-1 px-2 py-1">
              <Text class="text-xs font-medium text-ink-tertiary">{label()}</Text>
            </View>
          )}
        </Each>
      </View>

      {/* 6 x 7 Month Matrix */}
      <Each of={rows()} key={(_row, idx) => `week-row-${idx}`}>
        {(row) => (
          <View class="flex-row gap-1.5">
            <Each of={row()} key={(cell) => cell.dateKey}>
              {(cell) => {
                const dayOccs = () =>
                  props
                    .occurrences()
                    .filter((occ) => occurrenceTouchesDate(occ, cell().dateKey))
                    .sort((a, b) => a.starts_at.localeCompare(b.starts_at));
                const visible = () => dayOccs().slice(0, 3);
                const overflowCount = () => Math.max(0, dayOccs().length - 3);

                return (
                  <View
                    testID={`cal-day-${cell().dateKey}`}
                    style={G2}
                    class={`flex-1 min-h-[108px] rounded-[10px] border p-1.5 gap-1 ${
                      cell().isToday
                        ? "bg-accent/50 border-cobalt/40"
                        : cell().inCurrentMonth
                          ? "bg-panel border-border"
                          : "bg-surface/60 border-border/60"
                    }`}
                  >
                    <View class="flex-row items-center justify-between px-0.5">
                      <Text
                        class={`text-xs tabular-nums ${
                          cell().isToday
                            ? "font-semibold text-cobalt"
                            : cell().inCurrentMonth
                              ? "font-medium text-foreground"
                              : "text-ink-tertiary"
                        }`}
                      >
                        {String(cell().dayNumber)}
                      </Text>
                      <Button
                        testID={`cal-day-add-${cell().dateKey}`}
                        accessibilityLabel={t("calendar.newEvent")}
                        onPress={() => props.onCreateOnDate(cell().dateKey)}
                        class="h-5 w-5 rounded-xs items-center justify-center hover:bg-tint-field"
                      >
                        <ToneIcon name="plus" size={11} class="tint-ink-tertiary" />
                      </Button>
                    </View>

                    <View class="gap-1">
                      <Each
                        of={visible()}
                        key={(occ) => occurrenceConflictKey(occ.event_id, occ.starts_at)}
                      >
                        {(occ) => {
                          const hasConflict = () =>
                            props
                              .conflictKeys()
                              .has(occurrenceConflictKey(occ().event_id, occ().starts_at));
                          const dotClass = () =>
                            resolveCalendarDotClass(
                              findCalendarColor(props.calendars(), occ().calendar_id),
                            );
                          const isCancelled = () => occ().status === "cancelled";

                          return (
                            <Button
                              testID={`cal-occ-${occ().event_id}`}
                              style={MOTION.press}
                              onPress={() => props.onSelectOccurrence(occ())}
                              class={`w-full rounded-xs px-1.5 py-1 flex-row items-center gap-1 ${
                                hasConflict()
                                  ? "bg-warning/15 hover:bg-warning/25 border border-warning/40"
                                  : "bg-tint-field hover:bg-tint-strong"
                              }`}
                            >
                              <View class={`h-1.5 w-1.5 rounded-full shrink-0 ${dotClass()}`} />
                              <Text
                                style={{ numberOfLines: 1 }}
                                class={`flex-1 text-xs truncate ${
                                  isCancelled()
                                    ? "line-through text-ink-tertiary"
                                    : "text-foreground font-medium"
                                }`}
                              >
                                {occ().title}
                              </Text>
                              <If when={occ().is_recurring}>
                                <ToneIcon name="refresh-cw" size={10} class="tint-ink-tertiary shrink-0" />
                              </If>
                              <If when={hasConflict()}>
                                <View
                                  testID={`cal-conflict-dot-${occ().event_id}`}
                                  class="h-1.5 w-1.5 rounded-full bg-warning shrink-0"
                                />
                              </If>
                            </Button>
                          );
                        }}
                      </Each>

                      <If when={overflowCount() > 0}>
                        <Button
                          testID={`cal-day-more-${cell().dateKey}`}
                          onPress={() => props.onOpenDayAgenda(cell().dateKey)}
                          class="px-1.5 py-0.5 rounded-xs hover:bg-tint-field self-start"
                        >
                          <Text class="text-xs font-medium text-cobalt tabular-nums">
                            {t("calendar.moreCount", { count: overflowCount() })}
                          </Text>
                        </Button>
                      </If>
                    </View>
                  </View>
                );
              }}
            </Each>
          </View>
        )}
      </Each>
    </Scroll>
  );
}

/* ── Week View ───────────────────────────────────────────────────────── */

export interface CalendarWeekViewProps {
  anchorDate: () => Date;
  calendars: () => CalendarSummary[];
  occurrences: () => CalendarEventOccurrence[];
  conflictKeys: () => Set<string>;
  onSelectOccurrence: (occ: CalendarEventOccurrence) => void;
  onCreateOnDate: (dateKey: string) => void;
}

export function CalendarWeekView(props: CalendarWeekViewProps): JSX.Element {
  const isZh = () => resolvedLocale() === "zh-CN";
  const weekdays = () => (isZh() ? WEEKDAY_LABELS_ZH : WEEKDAY_LABELS_EN);
  const days = () => buildWeekDays(props.anchorDate());

  return (
    <Scroll testID="cal-week-view" class="flex-1" contentClass="pb-6">
      <View class="flex-row items-stretch gap-2">
        <Each of={days()} key={(day) => day.dateKey}>
          {(day) => {
            const dayOccs = () =>
              props
                .occurrences()
                .filter((occ) => occurrenceTouchesDate(occ, day().dateKey))
                .sort((a, b) => a.starts_at.localeCompare(b.starts_at));

            return (
              <View
                testID={`cal-week-day-${day().dateKey}`}
                style={G2}
                class={`flex-1 min-h-[380px] rounded-[12px] border p-2.5 gap-2 ${
                  day().isToday
                    ? "bg-accent/40 border-cobalt/40"
                    : "bg-panel border-border"
                }`}
              >
                <View class="flex-row items-center justify-between pb-2 border-b border-border">
                  <View class="gap-0.5">
                    <Text class="text-xs text-ink-tertiary">
                      {weekdays()[day().weekdayIndex]}
                    </Text>
                    <Text
                      class={`text-sm font-semibold tabular-nums ${
                        day().isToday ? "text-cobalt" : "text-foreground"
                      }`}
                    >
                      {day().dateKey.slice(5)}
                    </Text>
                  </View>
                  <ToneButton
                    testID={`cal-week-add-${day().dateKey}`}
                    variant="ghost"
                    size="icon"
                    accessibilityLabel={t("calendar.newEvent")}
                    onPress={() => props.onCreateOnDate(day().dateKey)}
                  >
                    <ToneIcon name="plus" size={13} class="tint-ink-secondary" />
                  </ToneButton>
                </View>

                <View class="gap-1.5 flex-1">
                  <Each
                    of={dayOccs()}
                    key={(occ) => occurrenceConflictKey(occ.event_id, occ.starts_at)}
                  >
                    {(occ) => {
                      const hasConflict = () =>
                        props
                          .conflictKeys()
                          .has(occurrenceConflictKey(occ().event_id, occ().starts_at));
                      const dotClass = () =>
                        resolveCalendarDotClass(
                          findCalendarColor(props.calendars(), occ().calendar_id),
                        );

                      return (
                        <Button
                          testID={`cal-week-occ-${occ().event_id}`}
                          style={{ ...G2, ...MOTION.press }}
                          onPress={() => props.onSelectOccurrence(occ())}
                          class={`w-full rounded-md p-2 gap-1 border ${
                            hasConflict()
                              ? "bg-warning/15 border-warning/40 hover:bg-warning/25"
                              : "bg-surface border-border hover:bg-tint-field"
                          }`}
                        >
                          <View class="flex-row items-center gap-1.5">
                            <View class={`h-2 w-2 rounded-full shrink-0 ${dotClass()}`} />
                            <Text class="text-xs font-medium text-foreground flex-1 truncate">
                              {occ().title}
                            </Text>
                          </View>
                          <Text class="text-xs text-ink-tertiary tabular-nums">
                            {formatOccurrenceTimeRange(occ(), t("calendar.allDay"))}
                          </Text>
                          <View class="flex-row items-center gap-1 flex-wrap">
                            <If when={occ().is_recurring}>
                              <ToneBadge label={t("calendar.recurring")} tone="neutral" />
                            </If>
                            <If when={hasConflict()}>
                              <ToneBadge label={t("calendar.conflictBadge")} tone="warning" />
                            </If>
                          </View>
                        </Button>
                      );
                    }}
                  </Each>
                </View>
              </View>
            );
          }}
        </Each>
      </View>
    </Scroll>
  );
}

/* ── Agenda + Conflict Inspector + Recommended Free Slots ────────────── */

export interface CalendarAgendaViewProps {
  calendars: () => CalendarSummary[];
  occurrences: () => CalendarEventOccurrence[];
  conflicts: () => CalendarConflict[];
  conflictKeys: () => Set<string>;
  freeSlots: () => CalendarFreeSlot[];
  freeSlotsLoading: () => boolean;
  slotDuration: () => string;
  onSlotDurationChange: (minutes: string) => void;
  onRefreshFreeSlots: () => void;
  onBookSlot: (slot: CalendarFreeSlot) => void;
  onSelectOccurrence: (occ: CalendarEventOccurrence) => void;
}

export function CalendarAgendaView(props: CalendarAgendaViewProps): JSX.Element {
  const groups = () => groupOccurrencesByDate(props.occurrences());
  const durationItems = () => [
    { value: "30", label: t("calendar.durationMinutes", { minutes: 30 }), testID: "cal-slot-dur-30" },
    { value: "60", label: t("calendar.durationMinutes", { minutes: 60 }), testID: "cal-slot-dur-60" },
    { value: "90", label: t("calendar.durationMinutes", { minutes: 90 }), testID: "cal-slot-dur-90" },
  ];

  return (
    <Scroll testID="cal-agenda-view" class="flex-1" contentClass="pb-6">
      <View class="flex-row items-start gap-5">
        {/* Left: Chronological Agenda */}
        <View testID="cal-agenda-list" class="flex-1 min-w-0 gap-3">
          <If
            when={groups().length > 0}
            else={<ToneEmpty title={t("calendar.noEvents")} />}
          >
            <Each of={groups()} key={(g) => g.dateKey}>
              {(group) => (
                <View style={G2} class="rounded-[12px] bg-panel border border-border p-3.5 gap-2">
                  <Text class="text-xs font-semibold text-ink-secondary tabular-nums">
                    {group().dateKey}
                  </Text>
                  <View class="gap-1.5">
                    <Each
                      of={group().items}
                      key={(occ) => occurrenceConflictKey(occ.event_id, occ.starts_at)}
                    >
                      {(occ) => {
                        const hasConflict = () =>
                          props
                            .conflictKeys()
                            .has(occurrenceConflictKey(occ().event_id, occ().starts_at));
                        const dotClass = () =>
                          resolveCalendarDotClass(
                            findCalendarColor(props.calendars(), occ().calendar_id),
                          );
                        const calName = () =>
                          props.calendars().find((c) => c.id === occ().calendar_id)?.name ?? "";

                        return (
                          <Button
                            testID={`cal-agenda-occ-${occ().event_id}`}
                            style={{ ...G2, ...MOTION.press }}
                            onPress={() => props.onSelectOccurrence(occ())}
                            class={`w-full rounded-md px-3 py-2.5 flex-row items-center justify-between gap-3 ${
                              hasConflict()
                                ? "bg-warning/15 border border-warning/35 hover:bg-warning/25"
                                : "bg-surface hover:bg-tint-field"
                            }`}
                          >
                            <View class="flex-row items-center gap-2.5 min-w-0 flex-1">
                              <View class={`h-2.5 w-2.5 rounded-full shrink-0 ${dotClass()}`} />
                              <View class="min-w-0 flex-1 gap-0.5">
                                <Text class="text-sm font-semibold text-foreground truncate">
                                  {occ().title}
                                </Text>
                                <View class="flex-row items-center gap-2 flex-wrap">
                                  <Text class="text-xs text-ink-tertiary tabular-nums">
                                    {formatOccurrenceTimeRange(occ(), t("calendar.allDay"))}
                                  </Text>
                                  <If when={Boolean(calName())}>
                                    <Text class="text-xs text-ink-tertiary">{calName()}</Text>
                                  </If>
                                  <If when={Boolean(occ().location)}>
                                    <Text class="text-xs text-ink-secondary truncate">
                                      {occ().location}
                                    </Text>
                                  </If>
                                </View>
                              </View>
                            </View>

                            <View class="flex-row items-center gap-1.5 shrink-0">
                              <If when={occ().is_recurring}>
                                <ToneBadge label={t("calendar.recurring")} tone="neutral" />
                              </If>
                              <If when={occ().transparency === "transparent"}>
                                <ToneBadge label={t("calendar.event.transparent")} tone="success" />
                              </If>
                              <If when={hasConflict()}>
                                <ToneBadge label={t("calendar.conflictBadge")} tone="warning" />
                              </If>
                            </View>
                          </Button>
                        );
                      }}
                    </Each>
                  </View>
                </View>
              )}
            </Each>
          </If>
        </View>

        {/* Right Column: Conflict Inspector + Recommended Free Slots */}
        <View class="w-[340px] shrink-0 gap-4">
          {/* Conflict Inspector Card */}
          <View
            testID="cal-conflicts-panel"
            style={G2}
            class="rounded-[12px] bg-panel border border-border p-4 gap-3"
          >
            <View class="flex-row items-center justify-between gap-2">
              <View class="flex-row items-center gap-1.5">
                <ToneIcon name="alert-circle" size={15} class="tint-warning shrink-0" />
                <Text class="text-sm font-semibold text-foreground">
                  {t("calendar.conflictsTitle")}
                </Text>
              </View>
              <ToneBadge
                label={String(props.conflicts().length)}
                tone={props.conflicts().length > 0 ? "warning" : "neutral"}
              />
            </View>

            <If
              when={props.conflicts().length > 0}
              else={
                <Text class="text-xs text-ink-tertiary">{t("calendar.conflictsEmpty")}</Text>
              }
            >
              <View class="gap-2">
                <Each
                  of={props.conflicts()}
                  key={(c, idx) => `${idx}-${c.event_a.event_id}-${c.event_b.event_id}`}
                >
                  {(conflict) => (
                    <View
                      style={G2}
                      class="rounded-md bg-warning/10 border border-warning/30 p-2.5 gap-1.5"
                    >
                      <Text class="text-xs font-mono text-attention tabular-nums">
                        {`${formatDateTimeBadge(conflict().overlap_start)} – ${formatDateTimeBadge(conflict().overlap_end)}`}
                      </Text>
                      <View class="gap-1">
                        <Button
                          onPress={() => props.onSelectOccurrence(conflict().event_a)}
                          class="rounded-xs px-1.5 py-1 hover:bg-warning/20 flex-row items-center justify-between"
                        >
                          <Text class="text-xs font-medium text-foreground truncate flex-1">
                            {conflict().event_a.title}
                          </Text>
                          <ToneIcon name="pencil" size={11} class="tint-ink-secondary shrink-0" />
                        </Button>
                        <Button
                          onPress={() => props.onSelectOccurrence(conflict().event_b)}
                          class="rounded-xs px-1.5 py-1 hover:bg-warning/20 flex-row items-center justify-between"
                        >
                          <Text class="text-xs font-medium text-foreground truncate flex-1">
                            {conflict().event_b.title}
                          </Text>
                          <ToneIcon name="pencil" size={11} class="tint-ink-secondary shrink-0" />
                        </Button>
                      </View>
                    </View>
                  )}
                </Each>
              </View>
            </If>
          </View>

          {/* Recommended Free Slots Card */}
          <View
            testID="cal-free-slots-panel"
            style={G2}
            class="rounded-[12px] bg-panel border border-border p-4 gap-3"
          >
            <View class="flex-row items-center justify-between gap-2">
              <View class="flex-row items-center gap-1.5">
                <ToneIcon name="clock" size={15} class="tint-cobalt shrink-0" />
                <Text class="text-sm font-semibold text-foreground">
                  {t("calendar.freeSlotsTitle")}
                </Text>
              </View>
              <ToneButton
                testID="cal-free-slots-refresh-btn"
                variant="ghost"
                size="sm"
                busy={props.freeSlotsLoading()}
                label={t("calendar.freeSlotsRefresh")}
                onPress={props.onRefreshFreeSlots}
              />
            </View>

            <ToneSegmented
              testID="cal-slot-duration"
              size="sm"
              items={durationItems()}
              value={props.slotDuration}
              onChange={props.onSlotDurationChange}
            />

            <If
              when={props.freeSlots().length > 0}
              else={
                <Text class="text-xs text-ink-tertiary">{t("calendar.freeSlotsEmpty")}</Text>
              }
            >
              <View class="gap-1.5">
                <Each of={props.freeSlots()} key={(slot, idx) => `${idx}-${slot.starts_at}`}>
                  {(slot, idx) => (
                    <View
                      testID={`cal-free-slot-${idx()}`}
                      style={G2}
                      class="flex-row items-center justify-between gap-2 rounded-md bg-surface border border-border px-2.5 py-2"
                    >
                      <Text class="text-xs font-mono text-foreground tabular-nums flex-1 truncate">
                        {formatSlotWindow(slot().starts_at, slot().ends_at)}
                      </Text>
                      <ToneButton
                        testID={`cal-book-slot-${idx()}`}
                        variant="secondary"
                        size="sm"
                        label={t("calendar.freeSlotsBook")}
                        onPress={() => props.onBookSlot(slot())}
                      />
                    </View>
                  )}
                </Each>
              </View>
            </If>
          </View>
        </View>
      </View>
    </Scroll>
  );
}

/* ── Conflicts Inspector Drawer (accessible from Month/Week views) ──── */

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
                  class="rounded-md bg-warning/10 border border-warning/30 p-3 gap-2"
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
                      <Text class="text-sm font-medium text-foreground truncate flex-1">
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
                      <Text class="text-sm font-medium text-foreground truncate flex-1">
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
