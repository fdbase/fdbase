/**
 * Sidebar — Codync-aligned adaptive NavRail supporting 3-state cycling via `⌘\`:
 * - `expanded` (164px): icon + label rows + compact user row
 * - `rail` (60px): 40x40 monochrome icon rail with right-side shortcut tooltips
 * - `hidden` (0px): unmounted by `WorkbenchShell` for distraction-free canvas
 */
import { type JSX, signal, Text, View } from "nsh";
import { Button, Popover } from "nsh/base";
import { type MessageKey, t } from "../lib/i18n";
import {
  activeRoute,
  appearanceMode,
  currentUser,
  extensionSlotContributions,
  handleExtensionSlotAction,
  navigate,
  notificationDot,
  notificationsOpen,
  pendingApprovalsCount,
  quickCaptureOpen,
  setAppearanceMode,
  sidebarMode,
} from "../lib/store";
import type { WorkbenchRoute } from "../lib/types";
import { ExtensionSlotHost, MOTION, ToneIcon, type ToneIconName, ToneTooltip } from "../ui";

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

function userInitials(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return "FD";
  const parts = trimmed.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  return trimmed.slice(0, 2).toUpperCase();
}

export function Sidebar(): JSX.Element {
  const userMenuOpen = signal(false);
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

        <Popover
          open={userMenuOpen()}
          placement="right"
          align="end"
          offset={8}
          popupStyle={MOTION.popover}
          popupStartingClass="opacity-0 scale-[0.97] -translate-y-1"
          popupEndingClass="opacity-0 scale-[0.97] -translate-y-1"
          popupClass="w-[216px] rounded-[14px] bg-panel border border-outline shadow-tone-m p-1.5 gap-1"
          onOpenChange={({ open }) => userMenuOpen.set(open)}
          trigger={
            <Button
              accessibilityLabel={t("nav.accountMenu")}
              tooltip={
                isExpanded() ? undefined : (
                  <ToneTooltip label={t("nav.accountMenu")} placement="right" offset={8} />
                )
              }
              testID="nav-user-menu"
              style={MOTION.press}
              class={
                isExpanded()
                  ? "w-full h-9 px-2 flex-row items-center gap-2.5 rounded-[10px] hover:bg-tint-field active:scale-[0.98]"
                  : "relative h-7 w-7 items-center justify-center rounded-full bg-tint-strong hover:bg-tint-field active:scale-[0.95]"
              }
            >
              <If
                when={isExpanded()}
                else={
                  <>
                    <Text class="text-xs font-medium text-foreground">
                      {userInitials(currentUser().name)}
                    </Text>
                    <If when={notificationDot() !== "none"}>
                      <View
                        class={`absolute -top-0.5 -right-0.5 h-2 w-2 rounded-full ${
                          notificationDot() === "needs-you"
                            ? "bg-warning"
                            : notificationDot() === "failed"
                              ? "bg-dot-failed"
                              : "bg-foreground"
                        }`}
                      />
                    </If>
                  </>
                }
              >
                <View class="relative h-6 w-6 items-center justify-center rounded-full bg-tint-strong shrink-0">
                  <Text class="text-xs font-medium text-foreground">
                    {userInitials(currentUser().name)}
                  </Text>
                  <If when={notificationDot() !== "none"}>
                    <View
                      class={`absolute -top-0.5 -right-0.5 h-2 w-2 rounded-full ${
                        notificationDot() === "needs-you"
                          ? "bg-warning"
                          : notificationDot() === "failed"
                            ? "bg-dot-failed"
                            : "bg-foreground"
                      }`}
                    />
                  </If>
                </View>
                <Text class="text-sm font-medium text-foreground truncate flex-1 text-left">
                  {currentUser().name}
                </Text>
              </If>
            </Button>
          }
        >
          <View class="px-2.5 py-1.5 gap-0.5">
            <Text class="text-sm font-medium text-foreground truncate">{currentUser().name}</Text>
            <Text class="text-xs text-ink-tertiary truncate">{currentUser().email}</Text>
          </View>
          <View class="h-[1px] bg-border my-0.5" />
          <Button
            testID="open-quick-capture"
            style={MOTION.hover}
            onPress={() => {
              userMenuOpen.set(false);
              quickCaptureOpen.set(true);
            }}
            class="w-full flex-row items-center gap-2 rounded-[8px] px-2.5 py-1.5 hover:bg-tint-field"
          >
            <ToneIcon name="plus" size={14} class="tint-ink-secondary" />
            <Text class="text-sm text-foreground">{t("nav.quickCapture")}</Text>
          </Button>
          <Button
            testID="open-notifications"
            style={MOTION.hover}
            onPress={() => {
              userMenuOpen.set(false);
              notificationsOpen.set(true);
            }}
            class="w-full flex-row items-center justify-between rounded-[8px] px-2.5 py-1.5 hover:bg-tint-field"
          >
            <View class="flex-row items-center gap-2">
              <ToneIcon name="bell" size={14} class="tint-ink-secondary" />
              <Text class="text-sm text-foreground">{t("nav.notifications")}</Text>
            </View>
            <If when={notificationDot() !== "none"}>
              <View
                class={`h-2 w-2 rounded-full ${
                  notificationDot() === "needs-you"
                    ? "bg-warning"
                    : notificationDot() === "failed"
                      ? "bg-dot-failed"
                      : "bg-foreground"
                }`}
              />
            </If>
          </Button>
          <Button
            style={MOTION.hover}
            onPress={() => {
              const next = appearanceMode() === "dark" ? "light" : "dark";
              setAppearanceMode(next);
              userMenuOpen.set(false);
            }}
            class="w-full flex-row items-center gap-2 rounded-[8px] px-2.5 py-1.5 hover:bg-tint-field"
          >
            <ToneIcon
              name={appearanceMode() === "dark" ? "sun" : "moon"}
              size={14}
              class="tint-ink-secondary"
            />
            <Text class="text-sm text-foreground">
              {appearanceMode() === "dark" ? t("nav.switchLight") : t("nav.switchDark")}
            </Text>
          </Button>
        </Popover>
      </View>
    </View>
  );
}
