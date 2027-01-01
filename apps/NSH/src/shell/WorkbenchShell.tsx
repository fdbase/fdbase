/**
 * WorkbenchShell — Pixel-exact Codync 3-column chrome shell:
 * 46px `TitleBarChrome` + adaptive `Sidebar` NavRail + inset 16px rounded `SplitCard` (`pr-2 pb-2`)
 * with whisper-fast 110ms GPU route settle (`createMotion`, honors macOS Reduce Motion).
 * ZC-17 & ZC-31:
 * - Zen mode keeps a transparent `h-7` (28px) `<TitleBar>` drag strip + hover exit button.
 * - Quit Guard dynamically covers both active recordings and active background/streaming runs.
 */
import { createMotion, effect, type JSX, Text, View } from "nsh";
import { Button, TitleBar } from "nsh/base";
import { Application } from "nsh/desktop";
import { t } from "../lib/i18n";
import { getWorkbenchShortcutLabel } from "../lib/shortcuts";
import {
  activeRecording,
  activeRoute,
  activeRunCount,
  bootState,
  extensionSlotContributions,
  handleExtensionSlotAction,
  prepareAppShutdown,
  quitConfirmOpen,
  sidebarCollapsed,
  zenMode,
} from "../lib/store";
import type { WorkbenchRoute } from "../lib/types";
import { ExtensionSlotHost, G2, MOTION, ToneButton, ToneDialog, ToneIcon, ToneToastHost } from "../ui";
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

  const quitTitle = () => {
    const rec = activeRecording();
    const runs = activeRunCount();
    if (rec && runs > 0) return t("quit.recordingAndRunsTitle");
    if (runs > 0) return t("quit.activeRunsTitle");
    return t("quit.recordingTitle");
  };

  const quitDescription = () => {
    const rec = activeRecording();
    const runs = activeRunCount();
    if (rec && runs > 0) return t("quit.recordingAndRunsDesc", { count: runs });
    if (runs > 0) return t("quit.activeRunsDesc", { count: runs });
    return t("quit.recordingDesc");
  };

  const quitKeepLabel = () =>
    activeRecording() && activeRunCount() === 0 ? t("quit.keepRecording") : t("quit.keepWorking");

  return (
    <View testID="workbench-shell" class="flex-1 bg-chrome font-sans">
      <If
        when={!zenMode()}
        else={
          <TitleBar
            testID="zen-titlebar"
            class="h-7 flex-row items-center justify-end bg-transparent px-3 select-none"
          >
            <Button
              accessibilityLabel={t("zen.exitHint", {
                shortcut: getWorkbenchShortcutLabel("toggleZen"),
              })}
              testID="zen-exit-btn"
              onPress={() => zenMode.set(false)}
              style={MOTION.press}
              class="h-6 flex-row items-center gap-1.5 rounded-full bg-tint-field/70 hover:bg-tint-strong px-2.5 opacity-60 hover:opacity-100 transition-opacity duration-150"
            >
              <ToneIcon name="minimize-2" size={12} class="tint-ink-secondary" />
              <Text class="text-xs text-ink-secondary">{t("zen.exit")}</Text>
              <Text class="text-xs text-ink-tertiary tabular-nums">
                {getWorkbenchShortcutLabel("toggleZen")}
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

      {/* Active Recording & Active Runs Quit Guard */}
      <ToneDialog
        open={quitConfirmOpen()}
        role="alertdialog"
        title={quitTitle()}
        description={quitDescription()}
        onClose={() => quitConfirmOpen.set(false)}
        footer={
          <>
            <ToneButton
              variant="ghost"
              label={quitKeepLabel()}
              testID="quit-guard-keep-btn"
              onPress={() => quitConfirmOpen.set(false)}
            />
            <ToneButton
              variant="danger"
              label={t("quit.stopAndQuit")}
              testID="quit-guard-confirm-btn"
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
