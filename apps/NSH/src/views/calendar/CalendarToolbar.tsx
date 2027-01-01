/**
 * CalendarToolbar — Period navigation, Month/Week/Agenda switcher, action bar,
 * and calendar filter pills for native FDBase CalendarView.
 */
import { type JSX, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import type { CalendarSummary } from "../../lib/types";
import { G2, MOTION, ToneBadge, ToneButton, ToneIcon, ToneSegmented } from "../../ui";
import {
  type CalendarViewMode,
  formatPeriodHeading,
  resolveCalendarDotClass,
} from "./calendarModel";

export interface CalendarToolbarProps {
  anchorDate: () => Date;
  viewMode: () => CalendarViewMode;
  calendars: () => CalendarSummary[];
  selectedCalendarId: () => string | null;
  conflictCount: () => number;
  loading: () => boolean;
  onPrev: () => void;
  onToday: () => void;
  onNext: () => void;
  onViewModeChange: (mode: CalendarViewMode) => void;
  onSelectCalendar: (calendarId: string | null) => void;
  onNewEvent: () => void;
  onOpenConflicts: () => void;
  onOpenManager: () => void;
  onOpenIcs: () => void;
  onRefresh: () => void;
}

export function CalendarToolbar(props: CalendarToolbarProps): JSX.Element {
  const isZh = () => resolvedLocale() === "zh-CN";
  const periodLabel = () => formatPeriodHeading(props.anchorDate(), props.viewMode(), isZh());

  const modeItems = () => [
    { value: "month" as CalendarViewMode, label: t("calendar.view.month"), testID: "cal-mode-month" },
    { value: "week" as CalendarViewMode, label: t("calendar.view.week"), testID: "cal-mode-week" },
    { value: "agenda" as CalendarViewMode, label: t("calendar.view.agenda"), testID: "cal-mode-agenda" },
  ];

  return (
    <View class="gap-3 pb-3 border-b border-border shrink-0">
      {/* Row 1: Period navigation + View Switcher + Actions */}
      <View class="flex-row items-center justify-between gap-3 flex-wrap">
        <View class="flex-row items-center gap-2.5 flex-wrap">
          <View class="flex-row items-center gap-2">
            <ToneIcon name="calendar" size={18} class="tint-foreground shrink-0" />
            <Text testID="cal-period-heading" class="text-xl font-semibold text-foreground tabular-nums">
              {periodLabel()}
            </Text>
          </View>

          <View class="flex-row items-center gap-1">
            <ToneButton
              testID="cal-prev-btn"
              variant="secondary"
              size="icon"
              accessibilityLabel={t("calendar.prev")}
              onPress={props.onPrev}
            >
              <ToneIcon name="chevron-left" size={15} class="tint-foreground" />
            </ToneButton>
            <ToneButton
              testID="cal-today-btn"
              variant="secondary"
              size="sm"
              label={t("calendar.today")}
              onPress={props.onToday}
            />
            <ToneButton
              testID="cal-next-btn"
              variant="secondary"
              size="icon"
              accessibilityLabel={t("calendar.next")}
              onPress={props.onNext}
            >
              <ToneIcon name="chevron-right" size={15} class="tint-foreground" />
            </ToneButton>
          </View>

          <ToneSegmented
            testID="cal-view-mode"
            items={modeItems()}
            value={props.viewMode}
            onChange={props.onViewModeChange}
          />
        </View>

        <View class="flex-row items-center gap-2 flex-wrap">
          <If when={props.conflictCount() > 0}>
            <Button
              testID="cal-conflicts-btn"
              style={{ ...G2, ...MOTION.press }}
              onPress={props.onOpenConflicts}
              class="h-8 px-2.5 rounded-md bg-warning/15 flex-row items-center gap-1.5 hover:bg-warning/25 active:scale-[0.98]"
            >
              <ToneIcon name="alert-circle" size={14} class="tint-warning shrink-0" />
              <Text class="text-xs font-medium text-attention tabular-nums">
                {t("calendar.conflictsCount", { count: props.conflictCount() })}
              </Text>
            </Button>
          </If>

          <ToneButton
            testID="cal-ics-btn"
            variant="secondary"
            size="sm"
            label={t("calendar.ics")}
            onPress={props.onOpenIcs}
          />
          <ToneButton
            testID="cal-manage-calendars-btn"
            variant="secondary"
            size="sm"
            label={t("calendar.manageCalendars")}
            onPress={props.onOpenManager}
          />
          <ToneButton
            testID="cal-refresh-btn"
            variant="ghost"
            size="icon"
            busy={props.loading()}
            accessibilityLabel={t("common.refresh")}
            onPress={props.onRefresh}
          >
            <ToneIcon name="refresh-cw" size={14} class="tint-ink-secondary" />
          </ToneButton>
          <ToneButton
            testID="cal-new-event-btn"
            variant="primary"
            size="sm"
            label={t("calendar.newEvent")}
            onPress={props.onNewEvent}
          >
            <ToneIcon name="plus" size={14} class="tint-primary-foreground" />
          </ToneButton>
        </View>
      </View>

      {/* Row 2: Calendar Filter Pills */}
      <If when={props.calendars().length > 0}>
        <View testID="cal-filter-bar" class="flex-row items-center gap-2 flex-wrap">
          <Button
            testID="cal-filter-all"
            style={{ ...G2, ...MOTION.press }}
            onPress={() => props.onSelectCalendar(null)}
            class={`h-7 px-2.5 rounded-full flex-row items-center gap-1.5 ${
              props.selectedCalendarId() === null
                ? "bg-tint-strong border border-outline"
                : "bg-tint-group hover:bg-tint-field"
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
          </Button>

          <Each of={props.calendars()} key={(cal) => cal.id}>
            {(cal) => {
              const isSelected = () => props.selectedCalendarId() === cal().id;
              return (
                <Button
                  testID={`cal-filter-${cal().id}`}
                  style={{ ...G2, ...MOTION.press }}
                  onPress={() => props.onSelectCalendar(isSelected() ? null : cal().id)}
                  class={`h-7 px-2.5 rounded-full flex-row items-center gap-1.5 ${
                    isSelected()
                      ? "bg-tint-strong border border-outline"
                      : "bg-tint-group hover:bg-tint-field"
                  }`}
                >
                  <View
                    class={`h-2 w-2 rounded-full shrink-0 ${resolveCalendarDotClass(cal().color)}`}
                  />
                  <Text
                    class={`text-xs truncate max-w-[140px] ${
                      isSelected() ? "font-semibold text-foreground" : "text-ink-secondary"
                    }`}
                  >
                    {cal().name}
                  </Text>
                  <If when={cal().is_default}>
                    <ToneBadge label={t("calendar.mgr.defaultBadge")} tone="neutral" />
                  </If>
                </Button>
              );
            }}
          </Each>
        </View>
      </If>
    </View>
  );
}
