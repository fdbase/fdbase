/**
 * WorkbenchShell — Frameless Full-Height 3-Column Fixed-Anchor Chrome Shell:
 * - Normal workspace mode: ZERO 46px global forehead bar. Full-height Sidebar (`y = 0`),
 *   Main Panel G² card, and Right Global Side Pane G² card rise directly to the top edge
 *   (`pt-1.5 pb-2 pr-2`, or `pl-2` when sidebar is hidden), with `<TitleBar>` top rows for
 *   native macOS window dragging.
 * - Fixed-Anchor Overlays (`position: absolute`, strict 0px jump):
 *   - `[◫左]` (`toggle-sidebar`) pinned beside traffic lights (`fixedLeftToggleX()`, `top: 12`).
 *   - `[◫右]` (`toggle-inspector`) globally unique, pinned at `right: 14`, `top: 12`.
 * - Dedicated `SettingsView` & pre-ready onboarding: retains clean 40px `<TitleBar>` spacer.
 * - Zen mode: retains 28px draggable `<TitleBar>` + explicit exit focus pill (`⇧⌘Z`).
 */
import { createMotion, effect, type JSX, Text, View } from "nsh";
import { Button, ResizablePanel, ResizablePanelGroup, TitleBar } from "nsh/base";
import { Application } from "nsh/desktop";
import { type MessageKey, t } from "../lib/i18n";
import { getWorkbenchShortcutLabel } from "../lib/shortcuts";
import {
  activeRecording,
  activeRoute,
  activeRunCount,
  activeSpace,
  bootState,
  effectiveSidebarCollapsed,
  effectiveSidebarMode,
  prepareAppShutdown,
  quitConfirmOpen,
  toggleSidebarCollapsed,
  zenMode,
} from "../lib/store";
import type { WorkbenchRoute } from "../lib/types";
import { G2, MOTION, ToneButton, ToneDialog, ToneIcon, ToneToastHost, ToneTooltip } from "../ui";
import { LocaleTransitionEffect } from "../ui/LocaleTransitionEffect";
import { WorkbenchViewRouter } from "../views";
import {
  FIXED_RIGHT_TOGGLE_RIGHT,
  FIXED_TOGGLE_TOP,
  fixedLeftToggleX,
  mainHeaderLeftClearance,
  mainHeaderRightClearance,
} from "./chromeInsets";
import { CommandPalette } from "./CommandPalette";
import { NotificationPopover } from "./NotificationPopover";
import { ProfileEditorDialog } from "./ProfileEditorDialog";
import { QuickCaptureWindow } from "./QuickCaptureWindow";
import { ServerOnboardingView } from "./ServerOnboardingView";
import { shellText } from "./shellHelpers";
import { Sidebar } from "./Sidebar";
import {
  effectiveSidePaneVisible,
  isSidePaneSuspended,
  renderSidePaneResizeHandle,
  setSidePaneWidth,
  SIDE_PANE_MAX_WIDTH,
  SIDE_PANE_MIN_WIDTH,
  sidePaneFullscreen,
  SidePaneHost,
  sidePaneWidth,
  toggleSidePane,
} from "./sidepane";

const ROUTE_TITLE_KEYS: Record<WorkbenchRoute, MessageKey> = {
  home: "nav.home",
  workspace: "nav.workspace",
  pages: "nav.pages",
  tables: "nav.tables",
  files: "nav.files",
  memory: "nav.memory",
  agent: "nav.agent",
  bots: "nav.bots",
  calendar: "nav.calendar",
  meetings: "nav.meetings",
  workflows: "nav.workflows",
  approvals: "nav.approvals",
  plugins: "nav.plugins",
  settings: "nav.settings",
};

export interface WorkbenchShellProps {
  /** Optional custom view renderer override for isolated shell unit tests. */
  renderMain?: () => JSX.Element;
}

export function WorkbenchShell(props: WorkbenchShellProps): JSX.Element {
  const routeMotion = createMotion();
  let lastRoute: WorkbenchRoute | null = null;
  effect(() => {
    const cur = activeRoute();
    if (lastRoute !== null && lastRoute !== cur) {
      void routeMotion.play({
        keyframes: { opacity: [0.86, 1], translateY: [2, 0] },
        duration: 110,
        easing: [0.22, 1, 0.36, 1],
      });
    }
    lastRoute = cur;
  });

  const dismissQuitDialog = () => {
    quitConfirmOpen.set(false);
    try {
      Application.cancelQuitRequest();
    } catch {
      // ignore outside standalone desktop quitRequest context
    }
  };

  const isDedicatedSettings = () => activeRoute() === "settings";
  const isNormalWorkspace = () => !zenMode() && bootState() === "ready" && !isDedicatedSettings();
  const showSidePane = () => !isDedicatedSettings() && effectiveSidePaneVisible();
  const sidePaneSuspended = () => isSidePaneSuspended();

  const sidebarToggleLabel = () => {
    const mode = effectiveSidebarMode();
    if (mode === "expanded") return t("nav.sidebarToRail");
    if (mode === "rail") return t("nav.sidebarToHidden");
    return t("nav.sidebarToExpanded");
  };

  const quitTitle = () => {
    const rec = activeRecording();
    const runs = activeRunCount();
    if (rec && runs > 0) {
      return shellText("正在录音且有活跃 Agent 任务", "Recording and Local Agent Runs in Progress");
    }
    if (runs > 0) {
      return shellText(
        `仍有 ${runs} 个本地 Agent 任务正在运行`,
        `${runs} Local Agent Run${runs > 1 ? "s" : ""} Still Active`,
      );
    }
    return t("quit.recordingTitle");
  };

  const quitDescription = () => {
    const rec = activeRecording();
    const runs = activeRunCount();
    if (rec && runs > 0) {
      return shellText(
        `退出将停止当前会议录音并中止 ${runs} 个进行中的本地 Agent 任务。`,
        `Quitting will stop the meeting recording and abort ${runs} active local Agent run${runs > 1 ? "s" : ""}.`,
      );
    }
    if (runs > 0) {
      return shellText(
        "退出将中止进行中的本地 Agent 任务，未保存的变更可能丢失。",
        "Quitting will abort active local Agent runs. Unsaved changes may be lost.",
      );
    }
    return t("quit.recordingDesc");
  };

  const quitKeepLabel = () =>
    activeRunCount() > 0 && !activeRecording()
      ? shellText("继续运行", "Keep Running")
      : t("quit.keepRecording");

  const quitStopLabel = () =>
    activeRunCount() > 0 && !activeRecording()
      ? shellText("中止并退出", "Abort & Quit")
      : t("quit.stopAndQuit");

  return (
    <View testID="workbench-shell" class="relative flex-1 bg-chrome font-sans">
      {/* Zen Mode 28px draggable bar */}
      <If when={zenMode()}>
        <TitleBar
          testID="zen-title-bar"
          class="h-7 flex-row items-center justify-end bg-chrome px-3 select-none shrink-0"
        >
          <Button
            testID="zen-exit-pill"
            accessibilityLabel={shellText("退出专注模式", "Exit Focus Mode")}
            style={MOTION.press}
            onPress={() => zenMode.set(false)}
            class="h-5 flex-row items-center gap-1.5 rounded-full bg-tint-field hover:bg-tint-strong active:scale-[0.97] px-2.5 focus-visible:outline-2 focus-visible:outline-ring"
          >
            <ToneIcon name="minimize-2" size={12} class="tint-ink-secondary" />
            <Text class="text-xs font-medium text-foreground">
              {shellText("退出专注", "Exit Focus")}
            </Text>
            <Text class="text-xs font-mono text-ink-tertiary tabular-nums">
              {getWorkbenchShortcutLabel("zen.toggle")}
            </Text>
          </Button>
        </TitleBar>
      </If>

      {/* Dedicated Settings or Pre-Ready Onboarding draggable spacer so traffic lights stay clear */}
      <If when={!zenMode() && (isDedicatedSettings() || bootState() !== "ready")}>
        <TitleBar
          testID="dedicated-title-bar"
          class="h-[40px] w-full bg-chrome select-none shrink-0"
        />
      </If>

      {/* Full-Height 3-Column Body extending directly to y = 0 in normal workspace mode */}
      <View class="flex-1 flex-row overflow-hidden">
        <If when={isNormalWorkspace() && !effectiveSidebarCollapsed()}>
          <Sidebar />
        </If>

        <View
          class={`flex-1 min-w-0 flex-row overflow-hidden ${
            zenMode()
              ? ""
              : isDedicatedSettings() || bootState() !== "ready"
                ? "px-2 pb-2"
                : effectiveSidebarCollapsed()
                  ? "pt-1.5 px-2 pb-2"
                  : "pt-1.5 pr-2 pb-2"
          }`}
        >
          <If
            when={bootState() === "ready"}
            else={
              <View
                style={zenMode() ? undefined : G2}
                class={`flex-1 bg-background overflow-hidden ${
                  zenMode() ? "" : "rounded-[16px] border border-border"
                }`}
              >
                <ServerOnboardingView />
              </View>
            }
          >
            <ResizablePanelGroup
              axis="horizontal"
              testID="workbench-dual-panel-group"
              class="flex-1 min-w-0 overflow-hidden bg-chrome"
              handleClass="w-[4px] bg-chrome"
              renderHandle={renderSidePaneResizeHandle}
            >
              {/* Center Main Panel: independent G² rounded card (hidden during Side Pane fullscreen) */}
              <ResizablePanel
                testID="workbench-main-panel"
                minSize={360}
                visible={!(showSidePane() && sidePaneFullscreen())}
                class="flex-1 min-w-0 overflow-hidden"
              >
                <View
                  style={zenMode() ? undefined : G2}
                  class={`flex-1 bg-background overflow-hidden flex-col ${
                    zenMode() ? "" : "rounded-[16px] border border-border"
                  }`}
                >
                  {/* Draggable 40px Main Panel <TitleBar> aligned with Sidebar & SidePaneTabBar; clears [◫左]/[◫右] */}
                  <If when={isNormalWorkspace()}>
                    <TitleBar
                      testID="main-panel-titlebar"
                      style={{
                        paddingLeft: mainHeaderLeftClearance(),
                        paddingRight: mainHeaderRightClearance(showSidePane()),
                      }}
                      class="h-[40px] w-full flex-row items-center justify-between border-b border-border/60 bg-background shrink-0 select-none"
                    >
                      <Text class="text-xs font-medium text-ink-secondary truncate">
                        {`${activeSpace()?.name ?? t("common.personalSpace")} · ${t(ROUTE_TITLE_KEYS[activeRoute()])}`}
                      </Text>
                    </TitleBar>
                  </If>

                  <View style={routeMotion.style} class="flex-1 flex-row overflow-hidden min-h-0">
                    <View class="flex-1 min-w-0">
                      {props.renderMain ? props.renderMain() : <WorkbenchViewRouter />}
                    </View>
                  </View>
                </View>
              </ResizablePanel>

              {/* Right Global Companion Side Pane: independent G² rounded card */}
              <ResizablePanel
                testID="workbench-sidepane-panel"
                size={sidePaneFullscreen() ? undefined : sidePaneWidth()}
                minSize={SIDE_PANE_MIN_WIDTH}
                maxSize={SIDE_PANE_MAX_WIDTH}
                fixed={!sidePaneFullscreen()}
                visible={showSidePane()}
                class="flex-col overflow-hidden bg-chrome"
                onResize={({ size }) => {
                  if (!sidePaneFullscreen()) setSidePaneWidth(size);
                }}
              >
                <SidePaneHost />
              </ResizablePanel>
            </ResizablePanelGroup>
          </If>
        </View>
      </View>

      {/* Fixed-Anchor Left Sidebar Toggle [◫左] — strict 0px jump across expanded / rail / hidden */}
      <If when={isNormalWorkspace()}>
        <View
          testID="fixed-left-toggle-anchor"
          style={{ position: "absolute", left: fixedLeftToggleX(), top: FIXED_TOGGLE_TOP, zIndex: 40 }}
        >
          <Button
            accessibilityLabel={sidebarToggleLabel()}
            tooltip={
              <ToneTooltip
                label={sidebarToggleLabel()}
                shortcut={getWorkbenchShortcutLabel("sidebar.cycle")}
                placement="bottom"
              />
            }
            testID="toggle-sidebar"
            onPress={toggleSidebarCollapsed}
            style={MOTION.press}
            class={`h-7 w-7 items-center justify-center rounded-[8px] hover:bg-tint-field active:scale-[0.96] ${
              effectiveSidebarCollapsed() ? "" : "bg-tint-group"
            }`}
          >
            <ToneIcon
              name="panel-left"
              size={15}
              class={effectiveSidebarCollapsed() ? "tint-ink-secondary" : "tint-foreground"}
            />
          </Button>
        </View>
      </If>

      {/* Fixed-Anchor Globally Unique Right Side Pane Toggle [◫右] — strict 0px jump */}
      <If when={isNormalWorkspace()}>
        <View
          testID="fixed-right-toggle-anchor"
          style={{ position: "absolute", right: FIXED_RIGHT_TOGGLE_RIGHT, top: FIXED_TOGGLE_TOP, zIndex: 40 }}
        >
          <Button
            disabled={sidePaneSuspended()}
            accessibilityLabel={
              sidePaneSuspended()
                ? t("sidepane.suspendedHint")
                : showSidePane()
                  ? t("sidepane.toggleClose")
                  : t("sidepane.toggleOpen")
            }
            tooltip={
              <ToneTooltip
                label={
                  sidePaneSuspended()
                    ? t("sidepane.suspendedHint")
                    : showSidePane()
                      ? t("sidepane.toggleClose")
                      : t("sidepane.toggleOpen")
                }
                shortcut={sidePaneSuspended() ? undefined : getWorkbenchShortcutLabel("inspector.toggle")}
                placement="bottom"
              />
            }
            testID="toggle-inspector"
            onPress={toggleSidePane}
            style={MOTION.press}
            class={`h-7 w-7 items-center justify-center rounded-[8px] hover:bg-tint-field active:scale-[0.96] disabled:opacity-40 ${
              showSidePane() ? "bg-tint-strong" : ""
            }`}
          >
            <ToneIcon
              name="panel-right"
              size={15}
              class={showSidePane() ? "tint-foreground" : "tint-ink-secondary"}
            />
          </Button>
        </View>
      </If>

      {/* Global Overlays (all conditionally mounted with <If>) */}
      <CommandPalette />
      <NotificationPopover />
      <QuickCaptureWindow />
      <ProfileEditorDialog />

      {/* Active Recording & Active Local Run Quit Guard */}
      <ToneDialog
        open={quitConfirmOpen()}
        role="alertdialog"
        testID="quit-confirm-dialog"
        title={quitTitle()}
        description={quitDescription()}
        onClose={dismissQuitDialog}
        footer={
          <>
            <ToneButton
              variant="ghost"
              testID="quit-keep-btn"
              label={quitKeepLabel()}
              onPress={dismissQuitDialog}
            />
            <ToneButton
              variant="danger"
              testID="quit-confirm-btn"
              label={quitStopLabel()}
              onPress={() => {
                quitConfirmOpen.set(false);
                void prepareAppShutdown().finally(() => Application.quit());
              }}
            />
          </>
        }
      />

      <ToneToastHost />
      <LocaleTransitionEffect />
    </View>
  );
}
