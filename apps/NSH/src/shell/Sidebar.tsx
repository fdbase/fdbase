/**
 * Sidebar — Codync-aligned adaptive NavRail supporting 3-state cycling via `⌘\`:
 * - `expanded` (164px): icon + label rows + compact user row
 * - `rail` (60px): 40x40 monochrome icon rail with right-side shortcut tooltips
 * - `hidden` (0px): unmounted by `WorkbenchShell` for distraction-free canvas
 */
import { type JSX, Text, View } from "nsh";
import { Button } from "nsh/base";
import { type MessageKey, t } from "../lib/i18n";
import {
  activeRoute,
  extensionSlotContributions,
  handleExtensionSlotAction,
  navigate,
  notificationDot,
  pendingApprovalsCount,
  sidebarMode,
} from "../lib/store";
import type { WorkbenchRoute } from "../lib/types";
import { ExtensionSlotHost, MOTION, ToneIcon, type ToneIconName, ToneTooltip } from "../ui";
import { UserAccountPopover } from "./UserAccountPopover";

interface NavItemSpec {
  route: WorkbenchRoute;
  labelKey: MessageKey;
  icon: ToneIconName;
  shortcut: string;
}

const PRIMARY_ITEMS: NavItemSpec[] = [
  { route: "agent", labelKey: "nav.agent", icon: "message-square", shortcut: "⌘1" },
  { route: "home", labelKey: "nav.home", icon: "home", shortcut: "⌘2" },
  { route: "workspace", labelKey: "nav.workspace", icon: "book-open", shortcut: "⌘3" },
  { route: "memory", labelKey: "nav.memory", icon: "brain", shortcut: "⌘4" },
  { route: "bots", labelKey: "nav.bots", icon: "users", shortcut: "⌘5" },
  { route: "meetings", labelKey: "nav.meetings", icon: "mic", shortcut: "⌘6" },
  { route: "approvals", labelKey: "nav.approvals", icon: "shield", shortcut: "⌘7" },
  { route: "plugins", labelKey: "nav.plugins", icon: "blocks", shortcut: "⌘8" },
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

export function Sidebar(): JSX.Element {
  const isExpanded = () => sidebarMode() === "expanded";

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
            const showDot = () =>
              (item().route === "approvals" && pendingApprovalsCount() > 0) ||
              (item().route === "agent" &&
                (pendingApprovalsCount() > 0 || notificationDot() !== "none"));
            const dotClass = () =>
              item().route === "approvals" || pendingApprovalsCount() > 0
                ? "bg-warning"
                : notificationDot() === "failed"
                  ? "bg-dot-failed"
                  : "bg-foreground";

            return (
              <Button
                selected={isSelected()}
                accessibilityLabel={`${t(item().labelKey)} (${item().shortcut})`}
                tooltip={
                  isExpanded() ? undefined : (
                    <ToneTooltip
                      label={t(item().labelKey)}
                      shortcut={item().shortcut}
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
                          class={`absolute top-[5px] right-[5px] h-2 w-2 rounded-full ${dotClass()}`}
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
                    <View class={`h-2 w-2 rounded-full shrink-0 ${dotClass()}`} />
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
          accessibilityLabel={t("nav.settingsShortcut")}
          tooltip={
            isExpanded() ? undefined : (
              <ToneTooltip label={t("nav.settings")} shortcut="⌘," placement="right" offset={8} />
            )
          }
          testID="nav-settings"
          onPress={() => navigate("settings")}
          style={MOTION.press}
          class={
            isExpanded()
              ? `w-full h-9 px-2.5 flex-row items-center gap-2.5 rounded-[10px] active:scale-[0.98] focus-visible:outline-2 focus-visible:outline-ring ${
                  activeRoute() === "settings"
                    ? "bg-tint-strong"
                    : "bg-transparent hover:bg-tint-field"
                }`
              : `h-10 w-10 items-center justify-center rounded-[10px] active:scale-[0.96] focus-visible:outline-2 focus-visible:outline-ring ${
                  activeRoute() === "settings"
                    ? "bg-tint-strong"
                    : "bg-transparent hover:bg-tint-field"
                }`
          }
        >
          <ToneIcon
            name="settings"
            size={isExpanded() ? 16 : 17}
            class={activeRoute() === "settings" ? "tint-foreground" : "tint-ink-secondary"}
          />
          <If when={isExpanded()}>
            <Text
              class={`text-sm truncate ${
                activeRoute() === "settings"
                  ? "font-medium text-foreground"
                  : "text-ink-secondary"
              }`}
            >
              {t("nav.settings")}
            </Text>
          </If>
        </Button>

        <UserAccountPopover />
      </View>
    </View>
  );
}
