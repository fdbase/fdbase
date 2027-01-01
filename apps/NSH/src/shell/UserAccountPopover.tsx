/**
 * UserAccountPopover — Single unified bottom-left identity & preferences entry.
 * - Expanded mode (164px): single-line `h-9` row matching NavRail rhythm (avatar + display name).
 * - Rail mode (60px): `40x40` rounded-[10px] avatar button with tooltip.
 * - Popover (`224px`, `placement="top" align="start"`): opens directly above the bottom-left
 *   trigger with clickable-only entries (Profile, Quick Capture, Settings, Remote connection).
 */
import { cleanup, type JSX, type Placement, signal, Text, View } from "nsh";
import { Button, Popover } from "nsh/base";
import { t } from "../lib/i18n";
import { profileEditorOpen } from "../lib/profile";
import {
  ESCAPE_PRIORITY,
  getWorkbenchShortcutLabel,
  registerEscapeLayer,
} from "../lib/shortcuts";
import {
  activeRoute,
  activeServer,
  currentUser,
  disconnectRemoteServer,
  effectiveSidebarMode,
  navigate,
  quickCaptureOpen,
  settingsNotificationDot,
} from "../lib/store";
import type { NotificationDot } from "../lib/types";
import { MOTION, ToneAvatar, ToneIcon, ToneTooltip } from "../ui";
import { directionalPopoverClasses } from "./shellHelpers";

function dotColorClass(dot: NotificationDot): string {
  if (dot === "needs-you") return "bg-warning";
  if (dot === "failed") return "bg-dot-failed";
  return "bg-foreground";
}

export function UserAccountPopover(): JSX.Element {
  const userMenuOpen = signal(false);
  const actualPlacement = signal<Placement>("top");

  const unregisterEsc = registerEscapeLayer(ESCAPE_PRIORITY.POPOVER, () => {
    if (!userMenuOpen()) return false;
    userMenuOpen.set(false);
    return true;
  });

  cleanup(() => {
    unregisterEsc();
  });

  const isExpanded = () => effectiveSidebarMode() === "expanded";
  const popoverAnimClass = () => directionalPopoverClasses(actualPlacement());
  const isRemote = () => activeServer()?.isLocal === false;
  const isSettingsActive = () => activeRoute() === "settings";
  const settingsDot = () => settingsNotificationDot();
  const isTriggerHighlighted = () => userMenuOpen() || isSettingsActive();

  const avatarSeed = () => currentUser().id || currentUser().email || currentUser().name;

  const openProfileEditor = () => {
    userMenuOpen.set(false);
    profileEditorOpen.set(true);
  };

  return (
    <Popover
      open={userMenuOpen()}
      placement="top"
      align="start"
      offset={8}
      popupStyle={MOTION.popover}
      popupStartingClass={popoverAnimClass()}
      popupEndingClass={popoverAnimClass()}
      popupClass="w-[224px] rounded-[14px] bg-panel border border-outline shadow-tone-m p-1.5 gap-0.5"
      onPosition={({ placement }) => actualPlacement.set(placement)}
      onOpenChange={({ open }) => userMenuOpen.set(open)}
      trigger={
        <Button
          selected={isTriggerHighlighted()}
          accessibilityLabel={currentUser().name || t("nav.accountMenu")}
          tooltip={
            isExpanded() ? undefined : (
              <ToneTooltip
                label={currentUser().name || t("nav.accountMenu")}
                placement="right"
                offset={8}
              />
            )
          }
          testID="nav-user-menu"
          style={MOTION.press}
          class={
            isExpanded()
              ? `w-full h-9 px-2.5 flex-row items-center justify-between gap-2 rounded-[10px] active:scale-[0.98] focus-visible:outline-2 focus-visible:outline-ring ${
                  isTriggerHighlighted() ? "bg-tint-strong" : "bg-transparent hover:bg-tint-field"
                }`
              : `relative h-10 w-10 items-center justify-center rounded-[10px] active:scale-[0.96] focus-visible:outline-2 focus-visible:outline-ring ${
                  isTriggerHighlighted() ? "bg-tint-strong" : "bg-transparent hover:bg-tint-field"
                }`
          }
        >
          <If
            when={isExpanded()}
            else={
              <>
                <ToneAvatar
                  size="sm"
                  name={currentUser().name}
                  seed={avatarSeed()}
                  src={currentUser().avatar_url}
                  tone={currentUser().avatar_tone}
                  active={isTriggerHighlighted()}
                  statusRingClass="border-chrome"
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
            <View class="flex-row items-center gap-2 min-w-0 flex-1">
              <ToneAvatar
                size="xs"
                name={currentUser().name}
                seed={avatarSeed()}
                src={currentUser().avatar_url}
                tone={currentUser().avatar_tone}
                active={isTriggerHighlighted()}
                statusRingClass="border-chrome"
              />
              <Text class="text-sm font-medium text-foreground truncate text-left">
                {currentUser().name}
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
      }
    >
      {/* Account Profile (clickable) */}
      <Button
        testID="open-profile-editor"
        accessibilityLabel={t("account.editProfile")}
        style={MOTION.hover}
        onPress={openProfileEditor}
        class="w-full flex-row items-center justify-between gap-2 rounded-[8px] px-2.5 py-2 hover:bg-tint-field focus-visible:outline-2 focus-visible:outline-ring"
      >
        <Text class="text-sm font-medium text-foreground truncate">
          {currentUser().name}
        </Text>
        <ToneIcon name="chevron-right" size={14} class="tint-ink-tertiary shrink-0" />
      </Button>

      <View class="h-[1px] bg-border my-0.5 mx-1" />

      {/* Core Actions */}
      <View class="gap-0.5">
        <Button
          testID="open-quick-capture"
          style={MOTION.hover}
          onPress={() => {
            userMenuOpen.set(false);
            quickCaptureOpen.set(true);
          }}
          class="w-full flex-row items-center justify-between gap-2 rounded-[8px] px-2.5 py-1.5 hover:bg-tint-field focus-visible:outline-2 focus-visible:outline-ring"
        >
          <View class="flex-row items-center gap-2 min-w-0 flex-1">
            <ToneIcon name="plus" size={15} class="tint-ink-secondary shrink-0" />
            <Text class="text-sm text-foreground truncate">{t("nav.quickCapture")}</Text>
          </View>
          <Text class="text-xs text-ink-tertiary tabular-nums shrink-0">
            {getWorkbenchShortcutLabel("quick_capture.toggle")}
          </Text>
        </Button>

        <Button
          testID="nav-settings"
          selected={isSettingsActive()}
          style={MOTION.hover}
          onPress={() => {
            userMenuOpen.set(false);
            navigate("settings");
          }}
          class={`w-full flex-row items-center justify-between gap-2 rounded-[8px] px-2.5 py-1.5 hover:bg-tint-field focus-visible:outline-2 focus-visible:outline-ring ${
            isSettingsActive() ? "bg-tint-field" : ""
          }`}
        >
          <View class="flex-row items-center gap-2 min-w-0 flex-1">
            <ToneIcon
              name="settings"
              size={15}
              class={isSettingsActive() ? "tint-foreground shrink-0" : "tint-ink-secondary shrink-0"}
            />
            <Text
              class={`text-sm truncate ${
                isSettingsActive() ? "font-medium text-foreground" : "text-foreground"
              }`}
            >
              {t("nav.settings")}
            </Text>
          </View>
          <View class="flex-row items-center gap-1.5 shrink-0">
            <If when={settingsDot() !== "none"}>
              <View
                testID="menu-dot-settings"
                class={`h-2 w-2 rounded-full shrink-0 ${dotColorClass(settingsDot())}`}
              />
            </If>
            <Text class="text-xs text-ink-tertiary tabular-nums">
              {getWorkbenchShortcutLabel("nav.preferences")}
            </Text>
          </View>
        </Button>
      </View>

      <View class="h-[1px] bg-border my-0.5 mx-1" />

      {/* Server / Account Connection */}
      <View class="gap-0.5">
        <If
          when={isRemote()}
          else={
            <Button
              testID="user-connect-remote"
              style={MOTION.hover}
              onPress={() => {
                userMenuOpen.set(false);
                navigate("settings", { settingsSection: "servers" });
              }}
              class="w-full flex-row items-center gap-2 rounded-[8px] px-2.5 py-1.5 hover:bg-tint-field focus-visible:outline-2 focus-visible:outline-ring"
            >
              <ToneIcon name="users" size={15} class="tint-ink-secondary shrink-0" />
              <Text class="text-sm text-foreground truncate">{t("account.connectRemote")}</Text>
            </Button>
          }
        >
          <Button
            testID="user-sign-out-remote"
            style={MOTION.hover}
            onPress={() => {
              userMenuOpen.set(false);
              void disconnectRemoteServer();
            }}
            class="w-full flex-row items-center gap-2 rounded-[8px] px-2.5 py-1.5 hover:bg-tint-field focus-visible:outline-2 focus-visible:outline-ring"
          >
            <ToneIcon name="log-out" size={15} class="tint-destructive shrink-0" />
            <Text class="text-sm text-destructive truncate">{t("account.signOutRemote")}</Text>
          </Button>
        </If>
      </View>
    </Popover>
  );
}
