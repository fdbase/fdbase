/**
 * Sidebar — Full-height frameless adaptive NavRail (`y = 0` to bottom):
 * - Top: 44px `<TitleBar>` traffic-light spacer (`rail` mode is strictly empty — ZERO icons
 *   under traffic lights; `expanded` mode places compact `[<] [>]` history arrows on the right).
 *   The `[◫左]` sidebar toggle lives at a fixed window coordinate in `WorkbenchShell` (0px jump!).
 * - Middle: Magnetic drag-and-drop primary nav items (`176px` expanded / `72px` rail, 1 centered
 *   40×40 icon per row in rail mode).
 * - Bottom-left Utility Zone (above `UserAccountPopover`): active recording indicator (when live),
 *   `🔍 查找` (`⌘K`), and `🔔 通知` (with Three Dots dot). Settings & Workspace switcher live inside
 *   `UserAccountPopover` (zero standalone Settings button).
 */
import { cleanup, type JSX, signal, Text, View } from "nsh";
import { Button, ContextMenu, MenuItem, TitleBar } from "nsh/base";
import { type MessageKey, t } from "../lib/i18n";
import { getRouteShortcutLabel, getWorkbenchShortcutLabel } from "../lib/shortcuts";
import {
  activeRecording,
  activeRoute,
  agentNotificationDot,
  botsNotificationDot,
  canGoBack,
  canGoForward,
  commandPaletteOpen,
  effectiveSidebarMode,
  extensionSlotContributions,
  goBack,
  goForward,
  handleExtensionSlotAction,
  isCustomNavOrder,
  isSpacePluginEnabled,
  navigate,
  notificationDot,
  notificationsOpen,
  primaryNavOrder,
  recordingSeconds,
  resetPrimaryNavOrder,
} from "../lib/store";
import type { NotificationDot, WorkbenchRoute } from "../lib/types";
import { ExtensionSlotHost, MOTION, ToneIcon, type ToneIconName, ToneTooltip } from "../ui";
import { SIDEBAR_WIDTH_EXPANDED, SIDEBAR_WIDTH_RAIL } from "./chromeInsets";
import { shellText } from "./shellHelpers";
import {
  createSidebarDragController,
  NAV_ROW_GAP,
  NAV_ROW_HEIGHT_EXPANDED,
  NAV_ROW_HEIGHT_RAIL,
  triggerNavReflow,
} from "./sidebarDrag";
import { UserAccountPopover } from "./UserAccountPopover";

interface NavItemSpec {
  route: WorkbenchRoute;
  labelKey: MessageKey;
  icon: ToneIconName;
  pluginId?: string;
}

const PRIMARY_ITEM_BY_ROUTE: Partial<Record<WorkbenchRoute, NavItemSpec>> = {
  agent: { route: "agent", labelKey: "nav.agent", icon: "message-square", pluginId: "core.chat" },
  home: { route: "home", labelKey: "nav.home", icon: "home" },
  workspace: { route: "workspace", labelKey: "nav.workspace", icon: "book-open" },
  memory: { route: "memory", labelKey: "nav.memory", icon: "brain" },
  calendar: { route: "calendar", labelKey: "nav.calendar", icon: "calendar", pluginId: "core.calendar" },
  meetings: { route: "meetings", labelKey: "nav.meetings", icon: "mic" },
  plugins: { route: "plugins", labelKey: "nav.plugins", icon: "blocks" },
};

function isNavItemEnabled(item: NavItemSpec): boolean {
  return !item.pluginId || isSpacePluginEnabled(item.pluginId);
}

function isRouteSelected(itemRoute: WorkbenchRoute, current: WorkbenchRoute): boolean {
  if (itemRoute === "agent") {
    return current === "agent" || current === "bots" || current === "workflows";
  }
  if (itemRoute === "workspace") {
    return current === "workspace" || current === "pages" || current === "tables" || current === "files";
  }
  return current === itemRoute;
}

function mergeNavDots(a: NotificationDot, b: NotificationDot): NotificationDot {
  if (a === "needs-you" || b === "needs-you") return "needs-you";
  if (a === "failed" || b === "failed") return "failed";
  if (a === "unread" || b === "unread") return "unread";
  return "none";
}

function resolveRouteDot(route: WorkbenchRoute): NotificationDot {
  if (route === "agent") return mergeNavDots(agentNotificationDot(), botsNotificationDot());
  return "none";
}

function dotColorClass(dot: NotificationDot): string {
  if (dot === "needs-you") return "bg-warning";
  if (dot === "failed") return "bg-dot-failed";
  return "bg-foreground";
}

function formatDuration(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

export function Sidebar(): JSX.Element {
  const isExpanded = () => effectiveSidebarMode() === "expanded";
  const openMenuRoute = signal<WorkbenchRoute | null>(null);

  const visiblePrimaryItems = (): NavItemSpec[] => {
    const items: NavItemSpec[] = [];
    for (const route of primaryNavOrder()) {
      const spec = PRIMARY_ITEM_BY_ROUTE[route];
      if (spec && isNavItemEnabled(spec)) items.push(spec);
    }
    return items;
  };

  const dragCtrl = createSidebarDragController({
    getVisibleRoutes: () => visiblePrimaryItems().map((item) => item.route),
    isExpanded,
  });
  cleanup(() => dragCtrl.cleanup());

  const rowHeight = () => (isExpanded() ? NAV_ROW_HEIGHT_EXPANDED : NAV_ROW_HEIGHT_RAIL);
  const rowWidth = () => (isExpanded() ? SIDEBAR_WIDTH_EXPANDED - 20 : 40);
  const rowStep = () => rowHeight() + NAV_ROW_GAP;
  const listHeight = () => {
    const count = visiblePrimaryItems().length;
    return count > 0 ? count * rowStep() - NAV_ROW_GAP : 0;
  };

  const handleResetOrder = () => {
    openMenuRoute.set(null);
    triggerNavReflow(180);
    resetPrimaryNavOrder();
  };

  const bellDotClass = () => dotColorClass(notificationDot());

  return (
    <View
      testID="nav-rail"
      style={{ width: isExpanded() ? SIDEBAR_WIDTH_EXPANDED : SIDEBAR_WIDTH_RAIL }}
      class="bg-chrome justify-between pb-3 select-none shrink-0"
    >
      {/* Top: 46px draggable <TitleBar> traffic-light spacer + primary nav items */}
      <View class="gap-1">
        <If
          when={isExpanded()}
          else={<TitleBar testID="sidebar-title-spacer" class="h-[46px] w-full select-none shrink-0" />}
        >
          <TitleBar
            testID="sidebar-title-spacer"
            class="h-[46px] pt-1.5 w-full flex-row items-center justify-end pr-2 gap-0.5 select-none shrink-0"
          >
            <Button
              disabled={!canGoBack()}
              accessibilityLabel={t("common.backA11y")}
              tooltip={
                <ToneTooltip
                  label={t("common.back")}
                  shortcut={getWorkbenchShortcutLabel("nav.back")}
                  placement="bottom"
                />
              }
              testID="nav-back"
              onPress={goBack}
              style={MOTION.press}
              class="h-[26px] w-[26px] items-center justify-center rounded-[7px] hover:bg-tint-field active:scale-[0.96]"
            >
              <ToneIcon
                name="chevron-left"
                size={14}
                class={canGoBack() ? "tint-foreground" : "tint-ink-tertiary"}
              />
            </Button>
            <Button
              disabled={!canGoForward()}
              accessibilityLabel={t("common.forward")}
              tooltip={
                <ToneTooltip
                  label={t("common.forward")}
                  shortcut={getWorkbenchShortcutLabel("nav.forward")}
                  placement="bottom"
                />
              }
              testID="nav-forward"
              onPress={goForward}
              style={MOTION.press}
              class="h-[26px] w-[26px] items-center justify-center rounded-[7px] hover:bg-tint-field active:scale-[0.96]"
            >
              <ToneIcon
                name="chevron-right"
                size={14}
                class={canGoForward() ? "tint-foreground" : "tint-ink-tertiary"}
              />
            </Button>
          </TitleBar>
        </If>

        <View class={isExpanded() ? "px-2.5 gap-1" : "items-center gap-1"}>
          <View
            testID="nav-primary-list"
            class={isExpanded() ? "relative w-full" : "relative w-10"}
            style={{ height: listHeight() }}
          >
            <If when={Boolean(dragCtrl.drag() && !dragCtrl.drag()?.cancelled)}>
              {() => {
                const d = dragCtrl.drag();
                if (!d || d.cancelled) return null;
                return (
                  <View
                    testID="nav-drag-slot"
                    style={{
                      position: "absolute",
                      left: 0,
                      width: rowWidth(),
                      top: d.targetIdx * rowStep(),
                      height: rowHeight(),
                      zIndex: 0,
                    }}
                    class="rounded-[10px] bg-tint-field/60"
                  />
                );
              }}
            </If>

            <Each of={visiblePrimaryItems()} key={(item) => item.route}>
              {(item) => {
                const route = () => item().route;
                const isSelected = () => isRouteSelected(route(), activeRoute());
                const shortcut = () => getRouteShortcutLabel(route());
                const dot = () => resolveRouteDot(route());
                const showDot = () => dot() !== "none";
                const isDragging = () => dragCtrl.drag()?.route === route();
                const isCancelledDrag = () => Boolean(isDragging() && dragCtrl.drag()?.cancelled);

                const slotStyle = () => {
                  const step = rowStep();
                  const h = rowHeight();
                  const w = rowWidth();
                  const d = dragCtrl.drag();
                  if (d && d.route === route()) {
                    const maxTop = Math.max(0, (visiblePrimaryItems().length - 1) * step);
                    const rawTop = d.originIdx * step + d.dy;
                    const top = Math.max(-8, Math.min(rawTop, maxTop + 8));
                    const dampedX = Math.max(-18, Math.min(18, Math.round(d.dx * 0.14)));
                    return {
                      position: "absolute" as const,
                      left: dampedX,
                      width: w,
                      top,
                      height: h,
                      zIndex: 50,
                      opacity: d.cancelled ? 0.62 : 0.98,
                    };
                  }
                  const preview = dragCtrl.previewRoutes();
                  const idx = Math.max(0, preview.indexOf(route()));
                  return { position: "absolute" as const, left: 0, width: w, top: idx * step, height: h, zIndex: 1 };
                };

                return (
                  <View
                    testID={`nav-slot-${route()}`}
                    class={isDragging() ? "z-50" : "z-0"}
                    style={slotStyle()}
                    {...dragCtrl.createPanHandlers(route())}
                  >
                    <ContextMenu
                      disabled={!isCustomNavOrder()}
                      open={isCustomNavOrder() && openMenuRoute() === route()}
                      closeOnPressOutside={false}
                      offset={4}
                      popupStyle={MOTION.popover}
                      popupStartingClass="opacity-0 scale-[0.97] -translate-y-0.5"
                      popupEndingClass="opacity-0 scale-[0.97] -translate-y-0.5"
                      popupClass="w-[172px] rounded-[12px] bg-panel border border-outline shadow-tone-m p-1.5"
                      onOpenChange={({ open }) => {
                        if (open && isCustomNavOrder()) openMenuRoute.set(route());
                        else if (openMenuRoute() === route()) openMenuRoute.set(null);
                      }}
                      onCancel={() => {
                        if (openMenuRoute() === route()) openMenuRoute.set(null);
                      }}
                      trigger={
                        <Button
                          selected={isSelected()}
                          accessibilityLabel={
                            shortcut() ? `${t(item().labelKey)} (${shortcut()})` : t(item().labelKey)
                          }
                          tooltip={
                            isExpanded() || Boolean(dragCtrl.drag()) ? undefined : (
                              <ToneTooltip
                                label={t(item().labelKey)}
                                shortcut={shortcut()}
                                placement="right"
                                offset={8}
                              />
                            )
                          }
                          testID={`nav-${route()}`}
                          onPress={() => {
                            if (dragCtrl.shouldSuppressPress()) return;
                            navigate(route());
                          }}
                          style={isDragging() ? MOTION.springPanel : MOTION.press}
                          class={
                            isExpanded()
                              ? `w-full h-9 px-2.5 flex-row items-center justify-between rounded-[10px] active:scale-[0.98] focus-visible:outline-2 focus-visible:outline-ring ${
                                  isDragging()
                                    ? isCancelledDrag()
                                      ? "bg-tint-field border border-outline"
                                      : "bg-panel border border-outline shadow-tone-m scale-[1.02]"
                                    : isSelected()
                                      ? "bg-tint-strong"
                                      : "bg-transparent hover:bg-tint-field"
                                }`
                              : `relative h-10 w-10 items-center justify-center rounded-[10px] active:scale-[0.96] focus-visible:outline-2 focus-visible:outline-ring ${
                                  isDragging()
                                    ? isCancelledDrag()
                                      ? "bg-tint-field border border-outline"
                                      : "bg-panel border border-outline shadow-tone-m scale-[1.04]"
                                    : isSelected()
                                      ? "bg-tint-strong"
                                      : "bg-transparent hover:bg-tint-field"
                                }`
                          }
                        >
                          <If
                            when={isExpanded()}
                            else={
                              <>
                                <ToneIcon
                                  name={item().icon}
                                  size={17}
                                  class={isSelected() ? "tint-foreground" : "tint-ink-secondary"}
                                />
                                <If when={showDot()}>
                                  <View
                                    testID={`nav-dot-${route()}`}
                                    class={`absolute top-[5px] right-[5px] h-2 w-2 rounded-full ${dotColorClass(dot())}`}
                                  />
                                </If>
                              </>
                            }
                          >
                            <View class="flex-row items-center gap-2.5 min-w-0 flex-1">
                              <ToneIcon
                                name={item().icon}
                                size={16}
                                class={isSelected() ? "tint-foreground" : "tint-ink-secondary"}
                              />
                              <Text
                                class={`text-sm truncate ${
                                  isSelected() ? "font-medium text-foreground" : "text-ink-secondary"
                                }`}
                              >
                                {t(item().labelKey)}
                              </Text>
                            </View>
                            <If when={showDot()}>
                              <View
                                testID={`nav-dot-${route()}`}
                                class={`h-2 w-2 rounded-full shrink-0 ${dotColorClass(dot())}`}
                              />
                            </If>
                          </If>
                        </Button>
                      }
                    >
                      <MenuItem
                        testID={`nav-reset-order-${route()}`}
                        class="w-full flex-row items-center gap-2 rounded-[7px] px-2.5 py-1.5 hover:bg-tint-field focus:bg-tint-field"
                        onSelect={handleResetOrder}
                      >
                        <ToneIcon name="rotate-ccw" size={13} class="tint-ink-secondary shrink-0" />
                        <Text class="text-sm text-foreground truncate">{t("nav.resetOrder")}</Text>
                      </MenuItem>
                    </ContextMenu>
                  </View>
                );
              }}
            </Each>
          </View>
          <If when={isExpanded()}>
            <ExtensionSlotHost
              slot="sidebar_panel"
              contributions={extensionSlotContributions()}
              onAction={handleExtensionSlotAction}
              class="pt-2"
            />
          </If>
        </View>
      </View>

      {/* Bottom-Left Utility Zone: Recording (when live) + Search (⌘K) + Notifications + Account Popover */}
      <View class={isExpanded() ? "px-2.5 gap-1" : "items-center gap-1"}>
        <If when={activeRecording()}>
          <Button
            accessibilityLabel={t("nav.recording")}
            tooltip={
              isExpanded() ? undefined : (
                <ToneTooltip
                  label={`${t("nav.recording")} ${formatDuration(recordingSeconds())}`}
                  placement="right"
                  offset={8}
                />
              )
            }
            testID="sidebar-recording-pill"
            style={MOTION.press}
            onPress={() => navigate("meetings")}
            class={
              isExpanded()
                ? "w-full h-8 px-2.5 flex-row items-center gap-2 rounded-[10px] bg-tint-field hover:bg-tint-strong"
                : "h-10 w-10 items-center justify-center rounded-[10px] bg-tint-field hover:bg-tint-strong"
            }
          >
            <View class="h-2 w-2 rounded-full bg-destructive shrink-0" />
            <If when={isExpanded()}>
              <Text class="text-xs font-medium text-foreground tabular-nums truncate">
                {`${t("nav.recording")} · ${formatDuration(recordingSeconds())}`}
              </Text>
            </If>
          </Button>
        </If>

        {/* Global Search (⌘K) */}
        <Button
          accessibilityLabel={t("nav.searchAndCommand")}
          tooltip={
            isExpanded() ? undefined : (
              <ToneTooltip
                label={t("nav.searchAndCommand")}
                shortcut={getWorkbenchShortcutLabel("command_palette.toggle")}
                placement="right"
                offset={8}
              />
            )
          }
          testID="title-pill-command"
          onPress={() => commandPaletteOpen.set(true)}
          style={MOTION.press}
          class={
            isExpanded()
              ? "w-full h-9 px-2.5 flex-row items-center justify-between rounded-[10px] bg-transparent hover:bg-tint-field active:scale-[0.98] focus-visible:outline-2 focus-visible:outline-ring"
              : "h-10 w-10 items-center justify-center rounded-[10px] bg-transparent hover:bg-tint-field active:scale-[0.96] focus-visible:outline-2 focus-visible:outline-ring"
          }
        >
          <If
            when={isExpanded()}
            else={<ToneIcon name="search" size={17} class="tint-ink-secondary" />}
          >
            <View class="flex-row items-center gap-2.5 min-w-0 flex-1">
              <ToneIcon name="search" size={16} class="tint-ink-secondary shrink-0" />
              <Text class="text-sm text-ink-secondary truncate">{shellText("查找", "Search")}</Text>
            </View>
            <Text class="text-xs text-ink-tertiary tabular-nums shrink-0">
              {getWorkbenchShortcutLabel("command_palette.toggle")}
            </Text>
          </If>
        </Button>

        {/* Notifications Bell (Three Dots) */}
        <Button
          selected={notificationsOpen()}
          accessibilityLabel={t("nav.notifications")}
          tooltip={
            isExpanded() ? undefined : (
              <ToneTooltip
                label={t("nav.notifications")}
                shortcut={getWorkbenchShortcutLabel("notifications.toggle")}
                placement="right"
                offset={8}
              />
            )
          }
          testID="title-notifications-btn"
          onPress={() => notificationsOpen.update((v) => !v)}
          style={MOTION.press}
          class={
            isExpanded()
              ? `w-full h-9 px-2.5 flex-row items-center justify-between rounded-[10px] active:scale-[0.98] focus-visible:outline-2 focus-visible:outline-ring ${
                  notificationsOpen() ? "bg-tint-strong" : "bg-transparent hover:bg-tint-field"
                }`
              : `relative h-10 w-10 items-center justify-center rounded-[10px] active:scale-[0.96] focus-visible:outline-2 focus-visible:outline-ring ${
                  notificationsOpen() ? "bg-tint-strong" : "bg-transparent hover:bg-tint-field"
                }`
          }
        >
          <If
            when={isExpanded()}
            else={
              <>
                <ToneIcon
                  name="bell"
                  size={17}
                  class={notificationsOpen() ? "tint-foreground" : "tint-ink-secondary"}
                />
                <If when={notificationDot() !== "none"}>
                  <View
                    testID="title-notifications-dot"
                    class={`absolute top-[5px] right-[5px] h-2 w-2 rounded-full ${bellDotClass()}`}
                  />
                </If>
              </>
            }
          >
            <View class="flex-row items-center gap-2.5 min-w-0 flex-1">
              <ToneIcon
                name="bell"
                size={16}
                class={notificationsOpen() ? "tint-foreground" : "tint-ink-secondary"}
              />
              <Text
                class={`text-sm truncate ${
                  notificationsOpen() ? "font-medium text-foreground" : "text-ink-secondary"
                }`}
              >
                {t("nav.notifications")}
              </Text>
            </View>
            <If when={notificationDot() !== "none"}>
              <View
                testID="title-notifications-dot"
                class={`h-2 w-2 rounded-full shrink-0 ${bellDotClass()}`}
              />
            </If>
          </If>
        </Button>

        <UserAccountPopover />
      </View>
    </View>
  );
}
