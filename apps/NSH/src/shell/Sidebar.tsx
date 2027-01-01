/**
 * Sidebar — Adaptive NavRail supporting 3-state cycling via `sidebar.cycle`:
 * - `expanded` (164px): icon + label rows + compact user row
 * - `rail` (60px): 40x40 monochrome icon rail with right-side shortcut tooltips
 * - `hidden` (0px): unmounted by `WorkbenchShell` for distraction-free canvas or narrow window (<920px)
 *
 * Domain-isolated notification dots (ZC-08):
 * - `agent` consumes `agentNotificationDot()` (approvals & agent activity ONLY; excludes `meeting_detected`)
 * - `bots` consumes `botsNotificationDot()` (aggregates `botAttentionDots()`)
 * - `settings` consumes `settingsNotificationDot()` (`meeting_detected` & watch folders)
 */
import { type JSX, Text, View } from "nsh";
import { Button } from "nsh/base";
import { type MessageKey, t } from "../lib/i18n";
import { getRouteShortcutLabel, getWorkbenchShortcutLabel } from "../lib/shortcuts";
import {
  activeRoute,
  agentNotificationDot,
  botsNotificationDot,
  effectiveSidebarMode,
  extensionSlotContributions,
  handleExtensionSlotAction,
  isSpacePluginEnabled,
  navigate,
  settingsNotificationDot,
} from "../lib/store";
import type { NotificationDot, WorkbenchRoute } from "../lib/types";
import { ExtensionSlotHost, MOTION, ToneIcon, type ToneIconName, ToneTooltip } from "../ui";
import { UserAccountPopover } from "./UserAccountPopover";

interface NavItemSpec {
  route: WorkbenchRoute;
  labelKey: MessageKey;
  icon: ToneIconName;
  pluginId?: string;
}

const PRIMARY_ITEMS: NavItemSpec[] = [
  { route: "agent", labelKey: "nav.agent", icon: "message-square", pluginId: "core.chat" },
  { route: "home", labelKey: "nav.home", icon: "home" },
  { route: "workspace", labelKey: "nav.workspace", icon: "book-open" },
  { route: "memory", labelKey: "nav.memory", icon: "brain" },
  { route: "calendar", labelKey: "nav.calendar", icon: "calendar", pluginId: "core.calendar" },
  { route: "meetings", labelKey: "nav.meetings", icon: "mic" },
  { route: "plugins", labelKey: "nav.plugins", icon: "blocks" },
];

function isNavItemEnabled(item: NavItemSpec): boolean {
  return !item.pluginId || isSpacePluginEnabled(item.pluginId);
}

function isRouteSelected(itemRoute: WorkbenchRoute, current: WorkbenchRoute): boolean {
  if (itemRoute === "agent") {
    return current === "agent" || current === "bots" || current === "workflows";
  }
  if (itemRoute === "workspace") {
    return (
      current === "workspace" ||
      current === "pages" ||
      current === "tables" ||
      current === "files"
    );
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
  if (route === "settings") return settingsNotificationDot();
  return "none";
}

function dotColorClass(dot: NotificationDot): string {
  if (dot === "needs-you") return "bg-warning";
  if (dot === "failed") return "bg-dot-failed";
  return "bg-foreground";
}

export function Sidebar(): JSX.Element {
  const isExpanded = () => effectiveSidebarMode() === "expanded";
  const settingsShortcut = () => getWorkbenchShortcutLabel("nav.preferences");
  const settingsDot = () => resolveRouteDot("settings");

  const visiblePrimaryItems = () => PRIMARY_ITEMS.filter(isNavItemEnabled);

  return (
    <View
      testID="nav-rail"
      class={`bg-chrome justify-between pt-2.5 pb-3 select-none shrink-0 ${
        isExpanded() ? "w-[164px] px-2.5" : "w-[60px] items-center"
      }`}
    >
      <View class={isExpanded() ? "gap-1" : "items-center gap-1"}>
        <Each of={visiblePrimaryItems()} key={(item) => item.route}>
          {(item) => {
            const isSelected = () => isRouteSelected(item().route, activeRoute());
            const shortcut = () => getRouteShortcutLabel(item().route);
            const dot = () => resolveRouteDot(item().route);
            const showDot = () => dot() !== "none";

            return (
              <Button
                selected={isSelected()}
                accessibilityLabel={
                  shortcut() ? `${t(item().labelKey)} (${shortcut()})` : t(item().labelKey)
                }
                tooltip={
                  isExpanded() ? undefined : (
                    <ToneTooltip
                      label={t(item().labelKey)}
                      shortcut={shortcut()}
                      placement="right"
                      offset={8}
                    />
                  )
                }
                testID={`nav-${item().route}`}
                onPress={() => navigate(item().route)}
                style={MOTION.press}
                class={
                  isExpanded()
                    ? `w-full h-9 px-2.5 flex-row items-center justify-between rounded-[10px] active:scale-[0.98] focus-visible:outline-2 focus-visible:outline-ring ${
                        isSelected() ? "bg-tint-strong" : "bg-transparent hover:bg-tint-field"
                      }`
                    : `relative h-10 w-10 items-center justify-center rounded-[10px] active:scale-[0.96] focus-visible:outline-2 focus-visible:outline-ring ${
                        isSelected() ? "bg-tint-strong" : "bg-transparent hover:bg-tint-field"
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
                          testID={`nav-dot-${item().route}`}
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
                      testID={`nav-dot-${item().route}`}
                      class={`h-2 w-2 rounded-full shrink-0 ${dotColorClass(dot())}`}
                    />
                  </If>
                </If>
              </Button>
            );
          }}
        </Each>
        <If when={isExpanded()}>
          <ExtensionSlotHost
            slot="sidebar_panel"
            contributions={extensionSlotContributions()}
            onAction={handleExtensionSlotAction}
            class="pt-2"
          />
        </If>
      </View>

      {/* Bottom Rail: Settings + User avatar Popover */}
      <View class={isExpanded() ? "gap-1" : "items-center gap-1.5"}>
        <Button
          selected={activeRoute() === "settings"}
          accessibilityLabel={`${t("nav.settings")} (${settingsShortcut()})`}
          tooltip={
            isExpanded() ? undefined : (
              <ToneTooltip
                label={t("nav.settings")}
                shortcut={settingsShortcut()}
                placement="right"
                offset={8}
              />
            )
          }
          testID="nav-settings"
          onPress={() => navigate("settings")}
          style={MOTION.press}
          class={
            isExpanded()
              ? `w-full h-9 px-2.5 flex-row items-center justify-between rounded-[10px] active:scale-[0.98] focus-visible:outline-2 focus-visible:outline-ring ${
                  activeRoute() === "settings"
                    ? "bg-tint-strong"
                    : "bg-transparent hover:bg-tint-field"
                }`
              : `relative h-10 w-10 items-center justify-center rounded-[10px] active:scale-[0.96] focus-visible:outline-2 focus-visible:outline-ring ${
                  activeRoute() === "settings"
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
                  name="settings"
                  size={17}
                  class={activeRoute() === "settings" ? "tint-foreground" : "tint-ink-secondary"}
                />
                <If when={settingsDot() !== "none"}>
                  <View
                    testID="nav-dot-settings"
                    class={`absolute top-[5px] right-[5px] h-2 w-2 rounded-full ${dotColorClass(settingsDot())}`}
                  />
                </If>
              </>
            }
          >
            <View class="flex-row items-center gap-2.5 min-w-0 flex-1">
              <ToneIcon
                name="settings"
                size={16}
                class={activeRoute() === "settings" ? "tint-foreground" : "tint-ink-secondary"}
              />
              <Text
                class={`text-sm truncate ${
                  activeRoute() === "settings"
                    ? "font-medium text-foreground"
                    : "text-ink-secondary"
                }`}
              >
                {t("nav.settings")}
              </Text>
            </View>
            <If when={settingsDot() !== "none"}>
              <View
                testID="nav-dot-settings"
                class={`h-2 w-2 rounded-full shrink-0 ${dotColorClass(settingsDot())}`}
              />
            </If>
          </If>
        </Button>

        <UserAccountPopover />
      </View>
    </View>
  );
}
