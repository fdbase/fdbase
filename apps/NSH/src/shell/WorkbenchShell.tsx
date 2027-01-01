/**
 * WorkbenchShell — Codync 3-column chrome shell:
 * - Normal mode: 46px `TitleBarChrome` + adaptive `Sidebar` (`effectiveSidebarCollapsed` for <920px narrow collapse)
 *   + inset 16px G² rounded `SplitCard` (`pr-2 pb-2`) with 110ms GPU route settle.
 * - Zen mode: retains 28px draggable `<TitleBar>` + explicit exit focus pill (`⇧⌘Z`).
 * - Quit guard: non-native `ToneDialog` intercepts quit/close when meeting audio recording
 *   or active local Agent runs are in progress.
 */
import { createMotion, effect, type JSX, Text, View } from "nsh";
import { Button, ResizablePanel, ResizablePanelGroup, TitleBar } from "nsh/base";
import { Application } from "nsh/desktop";
import { t } from "../lib/i18n";
import { getWorkbenchShortcutLabel } from "../lib/shortcuts";
import {
  activeRecording,
  activeRoute,
  activeRunCount,
  bootState,
  effectiveSidebarCollapsed,
  prepareAppShutdown,
  quitConfirmOpen,
  zenMode,
} from "../lib/store";
import type { WorkbenchRoute } from "../lib/types";
import { G2, MOTION, ToneButton, ToneDialog, ToneIcon, ToneToastHost } from "../ui";
import { LocaleTransitionEffect } from "../ui/LocaleTransitionEffect";
import { WorkbenchViewRouter } from "../views";
import { CommandPalette } from "./CommandPalette";
import { NotificationPopover } from "./NotificationPopover";
import { ProfileEditorDialog } from "./ProfileEditorDialog";
import { QuickCaptureWindow } from "./QuickCaptureWindow";
import { ServerOnboardingView } from "./ServerOnboardingView";
import { shellText } from "./shellHelpers";
import { Sidebar } from "./Sidebar";
import {
  effectiveSidePaneVisible,
  renderSidePaneResizeHandle,
  setSidePaneWidth,
  SIDE_PANE_MAX_WIDTH,
  SIDE_PANE_MIN_WIDTH,
  sidePaneFullscreen,
  SidePaneHost,
  sidePaneWidth,
} from "./sidepane";
import { TitleBarChrome } from "./TitleBarChrome";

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
  const showSidePane = () => !isDedicatedSettings() && effectiveSidePaneVisible();

  const quitTitle = () => {
    const rec = activeRecording();
    const runs = activeRunCount();
    if (rec && runs > 0) {
      return shellText(
        "正在录音且有活跃 Agent 任务",
        "Recording and Local Agent Runs in Progress",
      );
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
    <View testID="workbench-shell" class="flex-1 bg-chrome font-sans">
      <If
        when={!zenMode()}
        else={
          <TitleBar
            testID="zen-title-bar"
            class="h-7 flex-row items-center justify-end bg-chrome px-3 select-none"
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
        }
      >
        <TitleBarChrome />
      </If>

      <View
        class={`flex-1 flex-row overflow-hidden ${
          zenMode()
            ? ""
            : isDedicatedSettings() || effectiveSidebarCollapsed() || bootState() !== "ready"
              ? "px-2 pb-2"
              : "pr-2 pb-2"
        }`}
      >
        <If
          when={
            !zenMode() &&
            !isDedicatedSettings() &&
            !effectiveSidebarCollapsed() &&
            bootState() === "ready"
          }
        >
          <Sidebar />
        </If>

        {/* Independent Dual-Panel Shell: Center Main Stage + 4px Transparent Gap + Right Global Side Pane */}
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
            {/* Center Main Stage: independent G² rounded card (hidden during Side Pane fullscreen) */}
            <ResizablePanel
              testID="workbench-main-panel"
              minSize={360}
              visible={!(showSidePane() && sidePaneFullscreen())}
              class="flex-1 min-w-0 overflow-hidden"
            >
              <View
                style={zenMode() ? undefined : G2}
                class={`flex-1 bg-background overflow-hidden ${
                  zenMode() ? "" : "rounded-[16px] border border-border"
                }`}
              >
                <View style={routeMotion.style} class="flex-1 flex-row overflow-hidden">
                  <View class="flex-1 min-w-0">
                    {props.renderMain ? props.renderMain() : <WorkbenchViewRouter />}
                  </View>
                </View>
              </View>
            </ResizablePanel>

            {/* Right Global Companion Side Pane: independent G² rounded card (hidden in dedicated Settings mode) */}
            <ResizablePanel
              testID="workbench-sidepane-panel"
              size={sidePaneFullscreen() ? undefined : sidePaneWidth()}
              minSize={SIDE_PANE_MIN_WIDTH}
              maxSize={SIDE_PANE_MAX_WIDTH}
              fixed={!sidePaneFullscreen()}
              visible={showSidePane()}
              class="flex-col overflow-hidden bg-chrome"
              onResize={({ size }) => {
                if (!sidePaneFullscreen()) {
                  setSidePaneWidth(size);
                }
              }}
            >
              <SidePaneHost />
            </ResizablePanel>
          </ResizablePanelGroup>
        </If>
      </View>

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
