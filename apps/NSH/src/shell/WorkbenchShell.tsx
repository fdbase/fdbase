/**
 * WorkbenchShell — Pixel-exact Codync 3-column chrome shell:
 * 46px `TitleBarChrome` + 64px `Sidebar` NavRail + inset 16px rounded `SplitCard` (`pr-2 pb-2`)
 * with whisper-fast 110ms GPU route settle (`createMotion`, honors macOS Reduce Motion).
 */
import { createMotion, effect, type JSX, View } from "nsh";
import { Application } from "nsh/desktop";
import { t } from "../lib/i18n";
import {
  activeRoute,
  bootState,
  extensionSlotContributions,
  handleExtensionSlotAction,
  prepareAppShutdown,
  quitConfirmOpen,
  sidebarCollapsed,
  zenMode,
} from "../lib/store";
import type { WorkbenchRoute } from "../lib/types";
import { ExtensionSlotHost, G2, ToneButton, ToneDialog, ToneToastHost } from "../ui";
import { LocaleTransitionEffect } from "../ui/LocaleTransitionEffect";
import { WorkbenchViewRouter } from "../views";
import { CommandPalette } from "./CommandPalette";
import { NotificationPopover } from "./NotificationPopover";
import { ProfileEditorDialog } from "./ProfileEditorDialog";
import { QuickCaptureWindow } from "./QuickCaptureWindow";
import { ServerOnboardingView } from "./ServerOnboardingView";
import { Sidebar } from "./Sidebar";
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

  return (
    <View testID="workbench-shell" class="flex-1 bg-chrome font-sans">
      <If when={!zenMode()}>
        <TitleBarChrome />
      </If>

      <View
        class={`flex-1 flex-row overflow-hidden ${
          zenMode()
            ? ""
            : sidebarCollapsed() || bootState() !== "ready"
              ? "px-2 pb-2"
              : "pr-2 pb-2"
        }`}
      >
        <If when={!zenMode() && !sidebarCollapsed() && bootState() === "ready"}>
          <Sidebar />
        </If>

        {/* Codync Inset SplitCard: 16px Apple G² continuous corners, hairline chrome stroke, opaque background */}
        <View
          style={zenMode() ? undefined : G2}
          class={`flex-1 bg-background overflow-hidden ${
            zenMode() ? "" : "rounded-[16px] border border-border"
          }`}
        >
          <View style={routeMotion.style} class="flex-1 flex-row overflow-hidden">
            <View class="flex-1 min-w-0">
              <If when={bootState() === "ready"} else={<ServerOnboardingView />}>
                {props.renderMain ? props.renderMain() : <WorkbenchViewRouter />}
              </If>
            </View>
            <If when={bootState() === "ready"}>
              <ExtensionSlotHost
                slot="detail_inspector"
                contributions={extensionSlotContributions()}
                onAction={handleExtensionSlotAction}
                class="w-[300px] border-l border-border bg-background p-3 shrink-0"
              />
            </If>
          </View>
        </View>
      </View>

      {/* Global Overlays (all conditionally mounted with <If>) */}
      <CommandPalette />
      <NotificationPopover />
      <QuickCaptureWindow />
      <ProfileEditorDialog />

      {/* Active Recording Quit Guard */}
      <ToneDialog
        open={quitConfirmOpen()}
        role="alertdialog"
        title={t("quit.recordingTitle")}
        description={t("quit.recordingDesc")}
        onClose={() => quitConfirmOpen.set(false)}
        footer={
          <>
            <ToneButton
              variant="ghost"
              label={t("quit.keepRecording")}
              onPress={() => quitConfirmOpen.set(false)}
            />
            <ToneButton
              variant="danger"
              label={t("quit.stopAndQuit")}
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
