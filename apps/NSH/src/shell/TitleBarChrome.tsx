/**
 * TitleBarChrome — Codync-aligned 46px macOS window chrome (`bg-chrome`).
 * Left: traffic-light clearance (automatic via NSH TitleBar) + back/fwd + sidebar toggle + compact workspace pill.
 * Right: ZC-29 reconnect micro-bar (when disconnected) + borderless `bg-background` context `title-pill` (opens ⌘K)
 * + recording indicator (only while active) + notification bell + inspector toggle.
 */
import { cleanup, type JSX, signal, Text, View } from "nsh";
import { Button, Popover, TitleBar } from "nsh/base";
import { type MessageKey, t } from "../lib/i18n";
import { getWorkbenchShortcutLabel, registerEscapeDismiss } from "../lib/shortcuts";
import {
  activeRecording,
  activeRoute,
  activeServer,
  activeSpace,
  activeSpaceId,
  canGoBack,
  canGoForward,
  commandPaletteOpen,
  connectionState,
  createSpace,
  effectiveSidebarMode,
  goBack,
  goForward,
  inspectorOpen,
  navigate,
  notificationDot,
  notificationsOpen,
  pushToast,
  reconnectSystemEventsNow,
  recordingSeconds,
  selectSpace,
  servers,
  showReconnectBanner,
  sidebarCollapsed,
  spaces,
  switchServer,
  toggleInspector,
  toggleSidebarCollapsed,
} from "../lib/store";
import type { WorkbenchRoute } from "../lib/types";
import { MOTION, ToneButton, ToneIcon, ToneInput, ToneTooltip } from "../ui";

const ROUTE_TITLE_KEYS: Record<WorkbenchRoute, MessageKey> = {
  home: "nav.home",
  workspace: "nav.workspace",
  pages: "nav.pages",
  tables: "nav.tables",
  files: "nav.files",
  memory: "nav.memory",
  agent: "nav.agent",
  bots: "nav.bots",
  meetings: "nav.meetings",
  approvals: "nav.approvals",
  plugins: "nav.plugins",
  settings: "nav.settings",
};

function formatDuration(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

export function TitleBarChrome(): JSX.Element {
  const switcherOpen = signal(false);
  const creatingSpace = signal(false);
  const newSpaceName = signal("");
  const creatingBusy = signal(false);

  const unregisterEsc = registerEscapeDismiss(
    2,
    () => {
      if (!switcherOpen()) return false;
      switcherOpen.set(false);
      creatingSpace.set(false);
      newSpaceName.set("");
      return true;
    },
    "titlebar-workspace-switcher",
  );
  cleanup(unregisterEsc);

  const showInspectorToggle = () => activeRoute() === "agent";

  const handleCreateSpace = async () => {
    const trimmed = newSpaceName().trim();
    if (!trimmed || creatingBusy()) return;
    creatingBusy.set(true);
    try {
      await createSpace(trimmed);
      newSpaceName.set("");
      creatingSpace.set(false);
      switcherOpen.set(false);
    } catch (err) {
      pushToast({
        title: t("nav.createSpaceFailed"),
        description: err instanceof Error ? err.message : t("common.checkServerConnection"),
        severity: "danger",
      });
    } finally {
      creatingBusy.set(false);
    }
  };

  const sidebarToggleLabel = () => {
    const mode = effectiveSidebarMode();
    if (mode === "expanded") return t("nav.sidebarToRail");
    if (mode === "rail") return t("nav.sidebarToHidden");
    return t("nav.sidebarToExpanded");
  };

  const notifDotClass = () => {
    const dot = notificationDot();
    if (dot === "needs-you") return "bg-warning";
    if (dot === "failed") return "bg-dot-failed";
    return "bg-foreground";
  };

  const reconnectLabel = () => {
    const st = connectionState();
    if (st.state === "offline") return t("conn.offline");
    if (st.attempt > 1) return t("conn.reconnectingAttempt", { attempt: st.attempt });
    return t("conn.reconnecting");
  };

  return (
    <TitleBar class="h-[46px] flex-row items-center justify-between bg-chrome px-3 gap-2 select-none">
      {/* Left: history navigation + sidebar toggle + compact workspace pill */}
      <View class="flex-row items-center gap-1.5">
        <View class="flex-row items-center gap-0.5">
          <Button
            disabled={!canGoBack()}
            accessibilityLabel={t("common.backA11y")}
            tooltip={
              <ToneTooltip
                label={t("common.back")}
                shortcut={getWorkbenchShortcutLabel("navBack")}
                placement="bottom"
              />
            }
            testID="nav-back"
            onPress={goBack}
            style={MOTION.press}
            class="h-[30px] w-[30px] items-center justify-center rounded-[8px] hover:bg-tint-field active:scale-[0.96]"
          >
            <ToneIcon
              name="chevron-left"
              size={15}
              class={canGoBack() ? "tint-foreground" : "tint-ink-tertiary"}
            />
          </Button>
          <Button
            disabled={!canGoForward()}
            accessibilityLabel={t("common.forward")}
            tooltip={
              <ToneTooltip
                label={t("common.forward")}
                shortcut={getWorkbenchShortcutLabel("navForward")}
                placement="bottom"
              />
            }
            testID="nav-forward"
            onPress={goForward}
            style={MOTION.press}
            class="h-[30px] w-[30px] items-center justify-center rounded-[8px] hover:bg-tint-field active:scale-[0.96]"
          >
            <ToneIcon
              name="chevron-right"
              size={15}
              class={canGoForward() ? "tint-foreground" : "tint-ink-tertiary"}
            />
          </Button>
          <Button
            accessibilityLabel={sidebarToggleLabel()}
            tooltip={
              <ToneTooltip
                label={sidebarToggleLabel()}
                shortcut={getWorkbenchShortcutLabel("toggleSidebar")}
                placement="bottom"
              />
            }
            testID="toggle-sidebar"
            onPress={toggleSidebarCollapsed}
            style={MOTION.press}
            class={`h-[30px] w-[30px] items-center justify-center rounded-[8px] hover:bg-tint-field active:scale-[0.96] ${
              sidebarCollapsed() ? "" : "bg-tint-group"
            }`}
          >
            <ToneIcon
              name="panel-left"
              size={15}
              class={sidebarCollapsed() ? "tint-ink-secondary" : "tint-foreground"}
            />
          </Button>
        </View>

        <Popover
          open={switcherOpen()}
          placement="bottom"
          align="start"
          offset={6}
          popupStyle={MOTION.popover}
          popupStartingClass="opacity-0 scale-[0.97] -translate-y-1"
          popupEndingClass="opacity-0 scale-[0.97] -translate-y-1"
          popupClass="w-[256px] rounded-[14px] bg-panel border border-outline shadow-tone-m p-1.5 gap-1"
          onOpenChange={({ open }) => {
            switcherOpen.set(open);
            if (!open) {
              creatingSpace.set(false);
              newSpaceName.set("");
            }
          }}
          trigger={
            <Button
              accessibilityLabel={t("nav.switchWorkspace")}
              testID="workspace-switcher"
              style={MOTION.press}
              class="h-[26px] flex-row items-center gap-1.5 rounded-full bg-tint-field hover:bg-tint-strong px-2.5"
            >
              <ToneIcon
                name={activeServer()?.isLocal !== false ? "laptop" : "users"}
                size={13}
                class="tint-ink-secondary"
              />
              <Text class="text-xs font-medium text-foreground max-w-[120px] truncate">
                {activeServer()?.name ?? t("common.localMachine")}
              </Text>
              <ToneIcon name="chevron-down" size={12} class="tint-ink-tertiary" />
            </Button>
          }
        >
          <View class="gap-0.5">
            <Text class="px-2.5 py-1 text-xs font-medium text-ink-tertiary">{t("nav.servers")}</Text>
            <Each of={servers()} key={(s) => s.id}>
              {(srv) => (
                <Button
                  style={MOTION.hover}
                  onPress={() => {
                    switcherOpen.set(false);
                    void switchServer(srv().id);
                  }}
                  class={`w-full flex-row items-center justify-between rounded-[8px] px-2.5 py-1.5 hover:bg-tint-field ${
                    srv().id === activeServer()?.id ? "bg-tint-group" : ""
                  }`}
                >
                  <View class="flex-row items-center gap-2 min-w-0 flex-1">
                    <ToneIcon
                      name={srv().isLocal ? "laptop" : "users"}
                      size={14}
                      class="tint-ink-secondary"
                    />
                    <Text class="text-sm text-foreground truncate">{srv().name}</Text>
                  </View>
                  <If when={srv().id === activeServer()?.id}>
                    <ToneIcon name="check" size={14} class="tint-foreground" />
                  </If>
                </Button>
              )}
            </Each>
          </View>
          <View class="h-[1px] bg-border my-1" />
          <View class="gap-0.5">
            <View class="flex-row items-center justify-between px-2.5 py-1">
              <Text class="text-xs font-medium text-ink-tertiary">{t("nav.spaces")}</Text>
              <Button
                accessibilityLabel={t("nav.newSpace")}
                testID="toggle-create-space"
                style={MOTION.press}
                onPress={() => creatingSpace.update((v) => !v)}
                class="h-5 w-5 items-center justify-center rounded-[6px] hover:bg-tint-field active:scale-[0.95]"
              >
                <ToneIcon name="plus" size={12} class="tint-ink-secondary" />
              </Button>
            </View>
            <Each of={spaces()} key={(sp) => sp.id}>
              {(sp) => (
                <Button
                  style={MOTION.hover}
                  onPress={() => {
                    selectSpace(sp().id);
                    switcherOpen.set(false);
                  }}
                  class={`w-full flex-row items-center justify-between rounded-[8px] px-2.5 py-1.5 hover:bg-tint-field ${
                    sp().id === activeSpaceId() ? "bg-tint-group" : ""
                  }`}
                >
                  <Text class="text-sm text-foreground truncate">{sp().name}</Text>
                  <If when={sp().id === activeSpaceId()}>
                    <ToneIcon name="check" size={14} class="tint-foreground" />
                  </If>
                </Button>
              )}
            </Each>
            <If when={creatingSpace()}>
              <View class="px-1 pt-1 gap-1.5">
                <ToneInput
                  value={newSpaceName()}
                  autoFocus={true}
                  placeholder={t("nav.newSpacePlaceholder")}
                  testID="new-space-input"
                  onChange={(v) => newSpaceName.set(v)}
                  onSubmit={() => void handleCreateSpace()}
                />
                <View class="flex-row items-center justify-end gap-1.5">
                  <ToneButton
                    variant="ghost"
                    size="sm"
                    label={t("common.cancel")}
                    onPress={() => {
                      creatingSpace.set(false);
                      newSpaceName.set("");
                    }}
                  />
                  <ToneButton
                    variant="primary"
                    size="sm"
                    label={t("common.create")}
                    busy={creatingBusy()}
                    disabled={newSpaceName().trim().length === 0}
                    testID="confirm-create-space"
                    onPress={() => void handleCreateSpace()}
                  />
                </View>
              </View>
            </If>
          </View>
          <View class="h-[1px] bg-border my-1" />
          <Button
            style={MOTION.hover}
            onPress={() => {
              switcherOpen.set(false);
              navigate("settings", { settingsSection: "servers" });
            }}
            class="w-full flex-row items-center gap-2 rounded-[8px] px-2.5 py-1.5 hover:bg-tint-field"
          >
            <ToneIcon name="plus" size={14} class="tint-ink-secondary" />
            <Text class="text-xs text-ink-secondary">{t("nav.manageServers")}</Text>
          </Button>
        </Popover>
      </View>

      {/* Right: ZC-29 reconnect micro-bar + recording pill + title-pill (⌘K) + notification bell + inspector */}
      <View class="flex-row items-center gap-1.5">
        <If when={showReconnectBanner()}>
          <View
            testID="connection-reconnect-bar"
            class="h-7 flex-row items-center gap-1.5 rounded-full bg-tint-field border border-outline px-2.5"
          >
            <View
              class={`h-2 w-2 rounded-full ${
                connectionState().state === "offline" ? "bg-dot-failed" : "bg-warning"
              }`}
            />
            <Text class="text-xs font-medium text-foreground">{reconnectLabel()}</Text>
            <Button
              accessibilityLabel={t("conn.retryNow")}
              testID="connection-reconnect-btn"
              onPress={reconnectSystemEventsNow}
              style={MOTION.press}
              class="h-5 flex-row items-center gap-1 rounded-full bg-background hover:bg-surface px-2"
            >
              <ToneIcon name="refresh-cw" size={11} class="tint-foreground" />
              <Text class="text-xs text-foreground">{t("conn.retryNow")}</Text>
            </Button>
          </View>
        </If>

        <If when={activeRecording()}>
          <Button
            accessibilityLabel={t("nav.recording")}
            style={MOTION.press}
            onPress={() => navigate("meetings")}
            class="h-7 flex-row items-center gap-1.5 rounded-full bg-tint-field hover:bg-tint-strong px-2.5"
          >
            <View class="h-2 w-2 rounded-full bg-destructive" />
            <Text class="text-xs font-medium text-foreground tabular-nums">
              {formatDuration(recordingSeconds())}
            </Text>
          </Button>
        </If>

        <Button
          accessibilityLabel={t("nav.searchAndCommand")}
          testID="title-pill-command"
          onPress={() => commandPaletteOpen.set(true)}
          style={MOTION.press}
          class="h-7 flex-row items-center gap-1.5 rounded-full bg-background border border-border hover:bg-surface active:scale-[0.98] px-3"
        >
          <ToneIcon name="search" size={13} class="tint-ink-secondary" />
          <Text class="text-xs font-medium text-foreground max-w-[180px] truncate">
            {`${activeSpace()?.name ?? t("common.personalSpace")} · ${t(ROUTE_TITLE_KEYS[activeRoute()])}`}
          </Text>
          <Text class="text-xs text-ink-tertiary tabular-nums pl-1">
            {getWorkbenchShortcutLabel("commandPalette")}
          </Text>
        </Button>

        <Button
          accessibilityLabel={t("nav.notifications")}
          tooltip={<ToneTooltip label={t("nav.notifications")} placement="bottom" />}
          testID="title-bar-notifications"
          onPress={() => notificationsOpen.update((v) => !v)}
          style={MOTION.press}
          class={`relative h-[30px] w-[30px] items-center justify-center rounded-[8px] hover:bg-tint-field active:scale-[0.96] ${
            notificationsOpen() ? "bg-tint-strong" : ""
          }`}
        >
          <ToneIcon
            name="bell"
            size={15}
            class={notificationsOpen() ? "tint-foreground" : "tint-ink-secondary"}
          />
          <If when={notificationDot() !== "none"}>
            <View
              testID="title-bar-notifications-dot"
              class={`absolute top-[5px] right-[5px] h-2 w-2 rounded-full ${notifDotClass()}`}
            />
          </If>
        </Button>

        <If when={showInspectorToggle()}>
          <Button
            accessibilityLabel={
              inspectorOpen() ? t("nav.closeInspectorA11y") : t("nav.openInspectorA11y")
            }
            tooltip={
              <ToneTooltip
                label={inspectorOpen() ? t("nav.closeInspector") : t("nav.openInspector")}
                shortcut={getWorkbenchShortcutLabel("toggleInspector")}
                placement="bottom"
              />
            }
            testID="toggle-inspector"
            onPress={toggleInspector}
            style={MOTION.press}
            class={`h-[30px] w-[30px] items-center justify-center rounded-[8px] hover:bg-tint-field active:scale-[0.96] ${
              inspectorOpen() ? "bg-tint-strong" : ""
            }`}
          >
            <ToneIcon
              name="panel-right"
              size={15}
              class={inspectorOpen() ? "tint-foreground" : "tint-ink-secondary"}
            />
          </Button>
        </If>
      </View>
    </TitleBar>
  );
}
