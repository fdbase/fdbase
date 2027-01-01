/**
 * Sidebar — Codync-aligned adaptive NavRail supporting 3-state cycling via `⌘\`:
 * - `expanded` (164px): icon + label rows + compact user row
 * - `rail` (60px): 40x40 monochrome icon rail with right-side shortcut tooltips
 * - `hidden` (0px): unmounted by `WorkbenchShell` for distraction-free canvas
 * ZC-08 & ZC-17:
 * - Reads `effectiveSidebarMode()` (non-destructive `<960px` rail yielding).
 * - Domain-isolated attention dots (`agent` / `bots` / `settings`).
 * - Zero hardcoded shortcut strings (all resolved via `getWorkbenchShortcutLabel`).
 */
import { type JSX, Text, View } from "nsh";
import { Button } from "nsh/base";
import { type MessageKey, t } from "../lib/i18n";
import { getWorkbenchShortcutLabel, type WorkbenchCommandId } from "../lib/shortcuts";
import {
  activeRoute,
  agentAttentionDot,
  botsAttentionDot,
  effectiveSidebarMode,
  extensionSlotContributions,
  handleExtensionSlotAction,
  navigate,
  pendingApprovalsCount,
  settingsAttentionDot,
} from "../lib/store";
import type { NotificationDot, WorkbenchRoute } from "../lib/types";
import { ExtensionSlotHost, MOTION, ToneIcon, type ToneIconName, ToneTooltip } from "../ui";
import { UserAccountPopover } from "./UserAccountPopover";

interface NavItemSpec {
  route: WorkbenchRoute;
  labelKey: MessageKey;
  icon: ToneIconName;
  commandId: WorkbenchCommandId;
}

const PRIMARY_ITEMS: NavItemSpec[] = [
  { route: "agent", labelKey: "nav.agent", icon: "message-square", commandId: "navAgent" },
  { route: "home", labelKey: "nav.home", icon: "home", commandId: "navHomeSlot" },
  { route: "workspace", labelKey: "nav.workspace", icon: "book-open", commandId: "navWorkspace" },
  { route: "memory", labelKey: "nav.memory", icon: "brain", commandId: "navMemory" },
  { route: "bots", labelKey: "nav.bots", icon: "users", commandId: "navBots" },
  { route: "meetings", labelKey: "nav.meetings", icon: "mic", commandId: "navMeetings" },
  { route: "approvals", labelKey: "nav.approvals", icon: "shield", commandId: "navApprovals" },
  { route: "plugins", labelKey: "nav.plugins", icon: "blocks", commandId: "navPlugins" },
];

function isRouteSelected(itemRoute: WorkbenchRoute, current: WorkbenchRoute): boolean {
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

function getRouteDot(route: WorkbenchRoute): NotificationDot {
  if (route === "agent") return agentAttentionDot();
  if (route === "bots") return botsAttentionDot();
  if (route === "approvals") return pendingApprovalsCount() > 0 ? "needs-you" : "none";
  if (route === "settings") return settingsAttentionDot();
  return "none";
}

function dotColorClass(dot: NotificationDot): string {
  if (dot === "needs-you") return "bg-warning";
  if (dot === "failed") return "bg-dot-failed";
  return "bg-foreground";
}

export function Sidebar(): JSX.Element {
  const isExpanded = () => effectiveSidebarMode() === "expanded";
  const settingsDot = () => getRouteDot("settings");
  const settingsShortcut = () => getWorkbenchShortcutLabel("openSettings");

  return (
    <View
      testID="nav-rail"
      class={`bg-chrome justify-between pt-2.5 pb-3 select-none shrink-0 ${
        isExpanded() ? "w-[164px] px-2.5" : "w-[60px] items-center"
      }`}
    >
      <View class={isExpanded() ? "gap-1" : "items-center gap-1"}>
        <Each of={PRIMARY_ITEMS} key={(item) => item.route}>
          {(item) => {
            const isSelected = () => isRouteSelected(item().route, activeRoute());
            const dot = () => getRouteDot(item().route);
            const showDot = () => dot() !== "none";
            const shortcut = () => getWorkbenchShortcutLabel(item().commandId);

            return (
              <Button
                selected={isSelected()}
                accessibilityLabel={`${t(item().labelKey)} (${shortcut()})`}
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
