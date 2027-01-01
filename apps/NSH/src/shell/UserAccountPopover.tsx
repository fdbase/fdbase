/**
 * UserAccountPopover — Restrained Tone UI identity trigger + 4-zone account popover.
 * - Rail mode (60px): 40x40 rounded-[10px] button matching NavRail items with ToneAvatar + tooltip.
 * - Expanded mode (164px): compact 2-line identity row with ToneAvatar + status/instance subtitle.
 * - Popover (276px): Identity Header -> Quick Actions -> Live Appearance & Language -> Instance Footer.
 */
import { cleanup, Clipboard, type JSX, type Placement, signal, Text, View } from "nsh";
import { Button, Popover } from "nsh/base";
import {
  localePreference,
  type LocalePreference,
  setLocalePreference,
  t,
} from "../lib/i18n";
import { profileEditorOpen } from "../lib/profile";
import {
  ESCAPE_PRIORITY,
  getWorkbenchShortcutLabel,
  registerEscapeLayer,
} from "../lib/shortcuts";
import {
  activeServer,
  appearanceMode,
  backendConnected,
  commandPaletteOpen,
  currentUser,
  disconnectRemoteServer,
  effectiveSidebarMode,
  localServerStatus,
  navigate,
  notificationDot,
  notifications,
  notificationsOpen,
  pendingApprovalsCount,
  pushToast,
  quickCaptureOpen,
  setAppearanceMode,
  settingsNotificationDot,
} from "../lib/store";
import type { AppearanceMode } from "../lib/types";
import {
  G2,
  MOTION,
  ToneAvatar,
  ToneIcon,
  ToneSegmented,
  type ToneSegmentedItem,
  ToneTooltip,
} from "../ui";
import { directionalPopoverClasses } from "./shellHelpers";
import { WorkspaceSwitcherSection } from "./WorkspaceSwitcherPopover";

async function copyTextToClipboard(text: string): Promise<void> {
  if (typeof Clipboard.writeText === "function") {
    await Clipboard.writeText(text);
    return;
  }
  const fallback = (Clipboard as unknown as { write?: (item: { text: string }) => Promise<void> })
    .write;
  if (typeof fallback === "function") {
    await fallback({ text });
  }
}

export function UserAccountPopover(): JSX.Element {
  const userMenuOpen = signal(false);
  const actualPlacement = signal<Placement>("right");
  const emailCopied = signal(false);
  let copiedTimer: ReturnType<typeof setTimeout> | null = null;

  const unregisterEsc = registerEscapeLayer(ESCAPE_PRIORITY.POPOVER, () => {
    if (!userMenuOpen()) return false;
    userMenuOpen.set(false);
    return true;
  });

  cleanup(() => {
    unregisterEsc();
    if (copiedTimer) {
      clearTimeout(copiedTimer);
      copiedTimer = null;
    }
  });

  const isExpanded = () => effectiveSidebarMode() === "expanded";
  const popoverAnimClass = () => directionalPopoverClasses(actualPlacement());
  const isRemote = () => activeServer()?.isLocal === false;
  const isConnected = () => {
    if (isRemote()) return backendConnected();
    return localServerStatus().phase === "running" || backendConnected();
  };

  const avatarSeed = () => currentUser().id || currentUser().email || currentUser().name;

  const triggerSubtitle = () =>
    currentUser().status_note?.trim() ||
    activeServer()?.name ||
    (isRemote() ? t("account.remoteInstance") : t("account.localInstance"));

  const instanceStatusLabel = () => {
    if (isRemote()) {
      return isConnected() ? t("account.statusConnected") : t("account.statusOffline");
    }
    return isConnected() ? t("account.statusRunning") : t("account.statusOffline");
  };

  const settingsDot = () => settingsNotificationDot();
  const settingsDotClass = () => {
    const dot = settingsDot();
    if (dot === "needs-you") return "bg-warning";
    if (dot === "failed") return "bg-dot-failed";
    return "bg-foreground";
  };

  const unreadCount = () => {
    const unread = notifications().filter((n) => !n.read).length;
    return Math.max(unread, pendingApprovalsCount());
  };

  const hasNotifAttention = () => unreadCount() > 0 || notificationDot() !== "none";

  const notifDotClass = () => {
    const dot = notificationDot();
    if (dot === "needs-you") return "bg-warning";
    if (dot === "failed") return "bg-dot-failed";
    return "bg-foreground";
  };

  const openProfileEditor = () => {
    userMenuOpen.set(false);
    profileEditorOpen.set(true);
  };

  const handleCopyEmail = async () => {
    const email = currentUser().email?.trim();
    if (!email) return;
    try {
      await copyTextToClipboard(email);
      emailCopied.set(true);
      if (copiedTimer) clearTimeout(copiedTimer);
      copiedTimer = setTimeout(() => {
        emailCopied.set(false);
        copiedTimer = null;
      }, 1500);
      pushToast({ title: t("account.emailCopied"), severity: "neutral" });
    } catch {
      // ignore clipboard errors silently
    }
  };

  const themeOptions = (): readonly ToneSegmentedItem<AppearanceMode>[] => [
    { value: "system", label: t("account.themeSystem"), testID: "user-theme-system" },
    { value: "light", label: t("account.themeLight"), testID: "user-theme-light" },
    { value: "dark", label: t("account.themeDark"), testID: "user-theme-dark" },
  ];

  const localeOptions = (): readonly ToneSegmentedItem<LocalePreference>[] => [
    { value: "system", label: t("account.langSystem"), testID: "user-locale-system" },
    { value: "zh-CN", label: t("account.langZh"), testID: "user-locale-zh" },
    { value: "en", label: t("account.langEn"), testID: "user-locale-en" },
  ];

  return (
    <Popover
      open={userMenuOpen()}
      placement="right"
      align="end"
      offset={8}
      popupStyle={MOTION.popover}
      popupStartingClass={popoverAnimClass()}
      popupEndingClass={popoverAnimClass()}
      popupClass="w-[276px] rounded-[14px] bg-panel border border-outline shadow-tone-m p-1.5 gap-1"
      onPosition={({ placement }) => actualPlacement.set(placement)}
      onOpenChange={({ open }) => userMenuOpen.set(open)}
      trigger={
        <Button
          selected={userMenuOpen()}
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
              ? `w-full h-11 px-2 flex-row items-center gap-2 rounded-[10px] active:scale-[0.98] focus-visible:outline-2 focus-visible:outline-ring ${
                  userMenuOpen() ? "bg-tint-strong" : "bg-transparent hover:bg-tint-field"
                }`
              : `h-10 w-10 items-center justify-center rounded-[10px] active:scale-[0.96] focus-visible:outline-2 focus-visible:outline-ring ${
                  userMenuOpen() ? "bg-tint-strong" : "bg-transparent hover:bg-tint-field"
                }`
          }
        >
          <If
            when={isExpanded()}
            else={
              <ToneAvatar
                size="sm"
                name={currentUser().name}
                seed={avatarSeed()}
                src={currentUser().avatar_url}
                tone={currentUser().avatar_tone}
                active={userMenuOpen()}
                statusDot={notificationDot()}
                statusRingClass="border-chrome"
              />
            }
          >
            <ToneAvatar
              size="sm"
              name={currentUser().name}
              seed={avatarSeed()}
              src={currentUser().avatar_url}
              tone={currentUser().avatar_tone}
              active={userMenuOpen()}
              statusDot={notificationDot()}
              statusRingClass="border-chrome"
            />
            <View class="flex-1 min-w-0">
              <Text class="text-sm font-medium text-foreground truncate text-left">
                {currentUser().name}
              </Text>
              <Text class="text-xs text-ink-tertiary truncate text-left">
                {triggerSubtitle()}
              </Text>
            </View>
            <ToneIcon
              name="more-horizontal"
              size={14}
              class="tint-ink-tertiary shrink-0"
            />
          </If>
        </Button>
      }
    >
      {/* Zone 1 · Identity Header */}
      <View style={G2} class="px-2.5 py-2 rounded-[10px] gap-2">
        <View class="flex-row items-center gap-2.5">
          <Button
            accessibilityLabel={t("account.editProfile")}
            onPress={openProfileEditor}
            style={MOTION.press}
            class="rounded-full active:scale-[0.96] focus-visible:outline-2 focus-visible:outline-ring shrink-0"
          >
            <ToneAvatar
              size="lg"
              name={currentUser().name}
              seed={avatarSeed()}
              src={currentUser().avatar_url}
              tone={currentUser().avatar_tone}
              statusDot={isConnected() ? "online" : "none"}
              statusRingClass="border-panel"
            />
          </Button>

          <View class="flex-1 min-w-0 gap-0.5">
            <Text class="text-sm font-semibold text-foreground truncate">
              {currentUser().name}
            </Text>
            <Button
              testID="copy-user-email"
              accessibilityLabel={t("account.copyEmail")}
              tooltip={<ToneTooltip label={t("account.copyEmail")} placement="top" />}
              style={MOTION.hover}
              onPress={() => void handleCopyEmail()}
              class="flex-row items-center gap-1 self-start max-w-full rounded-[6px] -ml-1 px-1 py-0.5 hover:bg-tint-field focus-visible:outline-2 focus-visible:outline-ring"
            >
              <Text class="text-xs text-ink-tertiary truncate">{currentUser().email}</Text>
              <ToneIcon
                name={emailCopied() ? "check" : "copy"}
                size={11}
                class={emailCopied() ? "tint-added shrink-0" : "tint-ink-tertiary shrink-0"}
              />
            </Button>
          </View>

          <Button
            testID="open-profile-editor"
            accessibilityLabel={t("account.editProfile")}
            tooltip={<ToneTooltip label={t("account.editProfile")} placement="top" />}
            style={MOTION.press}
            onPress={openProfileEditor}
            class="h-7 w-7 self-start items-center justify-center rounded-[8px] hover:bg-tint-field active:scale-[0.96] focus-visible:outline-2 focus-visible:outline-ring shrink-0"
          >
            <ToneIcon name="pencil" size={13} class="tint-ink-secondary" />
          </Button>
        </View>

        <View class="gap-1">
          <WorkspaceSwitcherSection
            onCloseMenu={() => userMenuOpen.set(false)}
            statusLabel={instanceStatusLabel()}
          />
          <If when={Boolean(currentUser().status_note?.trim())}>
            <Text class="text-xs text-ink-tertiary truncate">
              {currentUser().status_note}
            </Text>
          </If>
        </View>
      </View>

      <View class="h-[1px] bg-border my-0.5" />

      {/* Zone 2 · Quick Actions */}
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
            <ToneIcon name="plus" size={14} class="tint-ink-secondary shrink-0" />
            <Text class="text-sm text-foreground truncate">{t("nav.quickCapture")}</Text>
          </View>
          <Text class="text-xs text-ink-tertiary tabular-nums shrink-0">
            {getWorkbenchShortcutLabel("quick_capture.toggle")}
          </Text>
        </Button>

        <Button
          testID="open-notifications"
          style={MOTION.hover}
          onPress={() => {
            userMenuOpen.set(false);
            notificationsOpen.set(true);
          }}
          class="w-full flex-row items-center justify-between gap-2 rounded-[8px] px-2.5 py-1.5 hover:bg-tint-field focus-visible:outline-2 focus-visible:outline-ring"
        >
          <View class="flex-row items-center gap-2 min-w-0 flex-1">
            <ToneIcon name="bell" size={14} class="tint-ink-secondary shrink-0" />
            <Text class="text-sm text-foreground truncate">{t("nav.notifications")}</Text>
          </View>
          <If when={hasNotifAttention()}>
            <View class="flex-row items-center gap-1.5 shrink-0">
              <If when={unreadCount() > 0}>
                <Text class="text-xs text-ink-tertiary tabular-nums">
                  {t("account.unreadCount", { count: unreadCount() })}
                </Text>
              </If>
              <View class={`h-2 w-2 rounded-full shrink-0 ${notifDotClass()}`} />
            </View>
          </If>
        </Button>

        <Button
          testID="open-command-palette"
          style={MOTION.hover}
          onPress={() => {
            userMenuOpen.set(false);
            commandPaletteOpen.set(true);
          }}
          class="w-full flex-row items-center justify-between gap-2 rounded-[8px] px-2.5 py-1.5 hover:bg-tint-field focus-visible:outline-2 focus-visible:outline-ring"
        >
          <View class="flex-row items-center gap-2 min-w-0 flex-1">
            <ToneIcon name="command" size={14} class="tint-ink-secondary shrink-0" />
            <Text class="text-sm text-foreground truncate">{t("account.commandPalette")}</Text>
          </View>
          <Text class="text-xs text-ink-tertiary tabular-nums shrink-0">
            {getWorkbenchShortcutLabel("command_palette.toggle")}
          </Text>
        </Button>
      </View>

      <View class="h-[1px] bg-border my-0.5" />

      {/* Zone 3 · Live Appearance & Language Controls */}
      <View class="px-2 py-1 gap-2">
        <View class="flex-row items-center justify-between gap-2">
          <Text class="text-xs text-ink-secondary shrink-0">{t("account.appearance")}</Text>
          <View class="w-[168px] shrink-0">
            <ToneSegmented
              size="sm"
              items={themeOptions()}
              value={appearanceMode}
              accessibilityLabel={t("account.appearance")}
              testID="user-theme-segmented"
              onChange={(mode) => setAppearanceMode(mode)}
            />
          </View>
        </View>

        <View class="flex-row items-center justify-between gap-2">
          <Text class="text-xs text-ink-secondary shrink-0">{t("account.language")}</Text>
          <View class="w-[168px] shrink-0">
            <ToneSegmented
              size="sm"
              items={localeOptions()}
              value={localePreference}
              accessibilityLabel={t("account.language")}
              testID="user-locale-segmented"
              onChange={(loc) => setLocalePreference(loc)}
            />
          </View>
        </View>
      </View>

      <View class="h-[1px] bg-border my-0.5" />

      {/* Zone 4 · Settings, Instance & Account Footer */}
      <View class="gap-0.5">
        <Button
          testID="nav-settings"
          style={MOTION.hover}
          onPress={() => {
            userMenuOpen.set(false);
            navigate("settings");
          }}
          class="w-full flex-row items-center justify-between gap-2 rounded-[8px] px-2.5 py-1.5 hover:bg-tint-field focus-visible:outline-2 focus-visible:outline-ring"
        >
          <View class="flex-row items-center gap-2 min-w-0 flex-1">
            <ToneIcon name="settings" size={14} class="tint-ink-secondary shrink-0" />
            <Text class="text-sm text-foreground truncate">{t("nav.settings")}</Text>
          </View>
          <View class="flex-row items-center gap-1.5 shrink-0">
            <If when={settingsDot() !== "none"}>
              <View
                testID="nav-dot-settings"
                class={`h-2 w-2 rounded-full shrink-0 ${settingsDotClass()}`}
              />
            </If>
            <Text class="text-xs text-ink-tertiary tabular-nums">
              {getWorkbenchShortcutLabel("nav.preferences")}
            </Text>
          </View>
        </Button>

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
              <ToneIcon name="users" size={14} class="tint-ink-secondary shrink-0" />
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
            <ToneIcon name="log-out" size={14} class="tint-destructive shrink-0" />
            <Text class="text-sm text-destructive truncate">{t("account.signOutRemote")}</Text>
          </Button>
        </If>

        <View class="px-2.5 pt-1 pb-0.5 flex-row items-center justify-between gap-2">
          <Text class="text-xs text-ink-tertiary tabular-nums">FDBase v1.0.0</Text>
          <Button
            testID="user-open-diagnostics"
            style={MOTION.hover}
            onPress={() => {
              userMenuOpen.set(false);
              navigate("settings", { settingsSection: "diagnostics" });
            }}
            class="rounded-[6px] px-1.5 py-0.5 hover:bg-tint-field focus-visible:outline-2 focus-visible:outline-ring"
          >
            <Text class="text-xs text-ink-tertiary">{t("account.diagnostics")}</Text>
          </Button>
        </View>
      </View>
    </Popover>
  );
}
