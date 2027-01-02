/**
 * CalendarToolbar — Restrained single-row header for the "One Page, One World" Calendar.
 * Keeps primary navigation & Year/Month/Week/Day switcher front and center while folding
 * low-frequency management utilities (Free Slots, Manage Calendars, ICS, Refresh) into `···`.
 */
import { type JSX, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import {
  G2,
  MOTION,
  ToneButton,
  ToneIcon,
  TonePopover,
  TonePopoverContent,
  ToneSegmented,
  ToneTooltip,
} from "../../ui";
import { type CalendarViewMode, formatPeriodHeading } from "./calendarModel";

export interface CalendarToolbarProps {
  anchorDate: () => Date;
  viewMode: () => CalendarViewMode;
  compassOpen: () => boolean;
  conflictCount: () => number;
  loading: () => boolean;
  onToggleCompass: () => void;
  onPrev: () => void;
  onToday: () => void;
  onNext: () => void;
  onViewModeChange: (mode: CalendarViewMode) => void;
  onNewEvent: () => void;
  onOpenConflicts: () => void;
  onOpenFreeSlots: () => void;
  onOpenManager: () => void;
  onOpenIcs: () => void;
  onRefresh: () => void;
  showLunar?: () => boolean;
  onToggleLunar?: () => void;
}

export function CalendarToolbar(props: CalendarToolbarProps): JSX.Element {
  const menuOpen = signal(false);
  const isZh = () => resolvedLocale() === "zh-CN";
  const periodLabel = () => formatPeriodHeading(props.anchorDate(), props.viewMode(), isZh());

  const modeItems = () => [
    { value: "year" as CalendarViewMode, label: t("calendar.view.year"), testID: "cal-mode-year" },
    { value: "month" as CalendarViewMode, label: t("calendar.view.month"), testID: "cal-mode-month" },
    { value: "week" as CalendarViewMode, label: t("calendar.view.week"), testID: "cal-mode-week" },
    { value: "day" as CalendarViewMode, label: t("calendar.view.day"), testID: "cal-mode-day" },
  ];

  const runMenuAction = (fn: () => void) => {
    menuOpen.set(false);
    fn();
  };

  return (
    <View class="flex-row items-center justify-between gap-3 pb-2.5 border-b border-border shrink-0">
      {/* Left: Compass toggle + Period Heading + Compact Nav */}
      <View class="flex-row items-center gap-2.5 min-w-0">
        <ToneButton
          testID="cal-compass-toggle-btn"
          variant={props.compassOpen() ? "secondary" : "ghost"}
          size="icon"
          accessibilityLabel={t("calendar.toggleCompass")}
          onPress={props.onToggleCompass}
        >
          <ToneIcon name="panel-left" size={15} class="tint-foreground" />
        </ToneButton>

        <Text
          testID="cal-period-heading"
          style={{ numberOfLines: 1 }}
          class="text-xl font-medium text-foreground tabular-nums truncate"
        >
          {periodLabel()}
        </Text>

        <View class="flex-row items-center gap-1 ml-1">
          <ToneButton
            testID="cal-prev-btn"
            variant="ghost"
            size="icon"
            accessibilityLabel={t("calendar.prev")}
            onPress={props.onPrev}
          >
            <ToneIcon name="chevron-left" size={15} class="tint-ink-secondary" />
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
            variant="ghost"
            size="icon"
            accessibilityLabel={t("calendar.next")}
            onPress={props.onNext}
          >
            <ToneIcon name="chevron-right" size={15} class="tint-ink-secondary" />
          </ToneButton>
        </View>
      </View>

      {/* Right: Fallback Scale Switcher (only when left compass is collapsed) + Conflict + New + Overflow */}
      <View class="flex-row items-center gap-2 shrink-0">
        <If when={!props.compassOpen()}>
          <ToneSegmented
            testID="cal-view-mode"
            items={modeItems()}
            value={props.viewMode}
            onChange={props.onViewModeChange}
          />
        </If>

        <If when={props.conflictCount() > 0}>
          <Button
            testID="cal-conflicts-btn"
            style={{ ...G2, ...MOTION.press }}
            onPress={props.onOpenConflicts}
            class="h-8 px-2.5 rounded-full bg-warning/15 flex-row items-center gap-1.5 hover:bg-warning/25 active:scale-[0.98]"
          >
            <ToneIcon name="alert-circle" size={13} class="tint-warning shrink-0" />
            <Text class="text-sm text-attention tabular-nums">
              {t("calendar.conflictsCount", { count: props.conflictCount() })}
            </Text>
          </Button>
        </If>

        <ToneButton
          testID="cal-new-event-btn"
          variant="primary"
          size="sm"
          label={t("calendar.newEvent")}
          onPress={props.onNewEvent}
        >
          <ToneIcon name="plus" size={14} class="tint-primary-foreground" />
        </ToneButton>

        <TonePopover
          open={menuOpen()}
          onOpenChange={(event) => menuOpen.set(event.open)}
          placement="bottom"
          align="end"
          offset={6}
          popupClass="w-[224px]"
          trigger={
            <Button
              testID="cal-more-menu-btn"
              accessibilityLabel={t("calendar.moreActions")}
              tooltip={<ToneTooltip label={t("calendar.moreActions")} />}
              style={{ ...G2, ...MOTION.press }}
              class="h-8 w-8 rounded-md items-center justify-center hover:bg-tint-field active:scale-[0.96]"
            >
              <ToneIcon name="more-horizontal" size={16} class="tint-ink-secondary" />
            </Button>
          }
        >
          <TonePopoverContent testID="cal-more-menu-popover">
            <Button
              testID="cal-free-slots-btn"
              style={MOTION.press}
              onPress={() => runMenuAction(props.onOpenFreeSlots)}
              class="w-full min-h-8 py-1 px-2.5 rounded-sm flex-row items-center gap-2 hover:bg-tint-field"
            >
              <ToneIcon name="clock" size={14} class="tint-ink-secondary shrink-0" />
              <Text class="text-base text-foreground">{t("calendar.freeSlotsTitle")}</Text>
            </Button>

            <Button
              testID="cal-menu-conflicts-btn"
              style={MOTION.press}
              onPress={() => runMenuAction(props.onOpenConflicts)}
              class="w-full min-h-8 py-1 px-2.5 rounded-sm flex-row items-center gap-2 hover:bg-tint-field"
            >
              <ToneIcon name="alert-circle" size={14} class="tint-ink-secondary shrink-0" />
              <Text class="text-base text-foreground">{t("calendar.conflictsTitle")}</Text>
            </Button>

            <Button
              testID="cal-manage-calendars-btn"
              style={MOTION.press}
              onPress={() => runMenuAction(props.onOpenManager)}
              class="w-full min-h-8 py-1 px-2.5 rounded-sm flex-row items-center gap-2 hover:bg-tint-field"
            >
              <ToneIcon name="sliders-horizontal" size={14} class="tint-ink-secondary shrink-0" />
              <Text class="text-base text-foreground">{t("calendar.manageCalendars")}</Text>
            </Button>

            <Button
              testID="cal-ics-btn"
              style={MOTION.press}
              onPress={() => runMenuAction(props.onOpenIcs)}
              class="w-full min-h-8 py-1 px-2.5 rounded-sm flex-row items-center gap-2 hover:bg-tint-field"
            >
              <ToneIcon name="upload" size={14} class="tint-ink-secondary shrink-0" />
              <Text class="text-base text-foreground">{t("calendar.ics")}</Text>
            </Button>

            <If when={isZh() && Boolean(props.onToggleLunar)}>
              <Button
                testID="cal-toggle-lunar-btn"
                style={MOTION.press}
                onPress={() => runMenuAction(() => props.onToggleLunar?.())}
                class="w-full min-h-8 py-1 px-2.5 rounded-sm flex-row items-center justify-between gap-2 hover:bg-tint-field"
              >
                <View class="flex-row items-center gap-2 min-w-0 flex-1">
                  <ToneIcon name="moon" size={14} class="tint-ink-secondary shrink-0" />
                  <Text style={{ numberOfLines: 1 }} class="text-base text-foreground truncate flex-1">
                    {t("calendar.lunar.toggle")}
                  </Text>
                </View>
                <If when={Boolean(props.showLunar?.())}>
                  <ToneIcon name="check" size={13} class="tint-foreground shrink-0" />
                </If>
              </Button>
            </If>

            <View class="h-px bg-border my-1" />

            <Button
              testID="cal-refresh-btn"
              style={MOTION.press}
              onPress={() => runMenuAction(props.onRefresh)}
              class="w-full min-h-8 py-1 px-2.5 rounded-sm flex-row items-center gap-2 hover:bg-tint-field"
            >
              <ToneIcon name="refresh-cw" size={14} class="tint-ink-secondary shrink-0" />
              <Text class="text-base text-foreground">{t("common.refresh")}</Text>
            </Button>
          </TonePopoverContent>
        </TonePopover>
      </View>
    </View>
  );
}
