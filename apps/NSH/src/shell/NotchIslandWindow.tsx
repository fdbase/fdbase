/**
 * NotchIslandWindow — Pure NSH Native macOS Notch Island (C16).
 * Reads `Display.cutouts` directly via `displays()` + native `Window(kind="panel",
 * level="aboveDock", workspaces="all", transparent=true, focusable=false, pointerEvents="box-none")`.
 * Zero JXA `osascript`, zero 60Hz mouse polling, fixed expanded size (`388 × 152`) cross-fade,
 * non-focus-stealing `⌥Y`/`⌥N` approval shortcuts, and instant animation halt on sleep/idle.
 */
import {
  cleanup,
  computed,
  effect,
  type JSX,
  platform,
  reduceMotion,
  Text,
  View,
  type ViewStyle,
  wakeCount,
} from "nsh";
import { displays, GlobalShortcut, Window } from "nsh/desktop";
import { typographyPrefs } from "../lib/store";
import { resolveFontWeightScale } from "../lib/typography";
import { G2, ToneButton } from "../ui";
import { ToneThinkingOrb } from "../ui/ToneThinkingOrb";
import {
  computeNotchIslandBounds,
  FIXED_ISLAND_EXPANDED_SIZE,
  formatIslandDuration,
  handleNotchApprovalShortcut,
  NOTCH_APPROVE_SHORTCUT,
  NOTCH_REJECT_SHORTCUT,
  notchIslandExperimentEnabled,
  notchManualExpanded,
  notchPendingApproval,
  notchRecordingState,
  notchReminderState,
  notchScreenAwake,
  notchVoiceState,
  resolveNotchIslandSnapshot,
  setNotchScreenAwake,
} from "./notchIslandState";

export interface NotchIslandWindowProps {
  allowNonNotchFallback?: boolean;
  onApprove?: (approvalId: string) => void | Promise<void>;
  onReject?: (approvalId: string) => void | Promise<void>;
  onStopRecording?: () => void | Promise<void>;
  onDismissReminder?: (reminderId: string) => void;
}

export function NotchIslandWindow(props: NotchIslandWindowProps): JSX.Element {
  const snapshot = computed(() =>
    resolveNotchIslandSnapshot({
      experimentalEnabled: notchIslandExperimentEnabled(),
      screenAwake: notchScreenAwake(),
      approval: notchPendingApproval(),
      recording: notchRecordingState(),
      voice: notchVoiceState(),
      reminder: notchReminderState(),
      manualExpanded: notchManualExpanded(),
      reducedMotion: reduceMotion(),
    }),
  );

  const bounds = computed(() =>
    computeNotchIslandBounds(displays(), snapshot().expanded, Boolean(props.allowNonNotchFallback)),
  );
  const shouldShowWindow = computed(() => platform.idiom === "desktop" && snapshot().visible && bounds() !== null);

  effect(() => {
    void wakeCount();
    setNotchScreenAwake(true);
  });

  effect(() => {
    const snap = snapshot();
    if (platform.idiom !== "desktop" || !snap.visible || snap.mode !== "approval" || !snap.approval) return;
    const run = (decision: "approve" | "reject") =>
      handleNotchApprovalShortcut(
        decision,
        { experimentalEnabled: notchIslandExperimentEnabled(), screenAwake: notchScreenAwake(), approval: notchPendingApproval() },
        { onApprove: (id) => props.onApprove?.(id), onReject: (id) => props.onReject?.(id) },
      );
    void GlobalShortcut.register(NOTCH_APPROVE_SHORTCUT, () => run("approve"));
    void GlobalShortcut.register(NOTCH_REJECT_SHORTCUT, () => run("reject"));
    cleanup(() => {
      GlobalShortcut.unregister(NOTCH_APPROVE_SHORTCUT);
      GlobalShortcut.unregister(NOTCH_REJECT_SHORTCUT);
    });
  });

  return (
    <If when={shouldShowWindow()}>
      <Window
        id="notch-island"
        kind="panel"
        level="aboveDock"
        workspaces="all"
        transparent={true}
        focusable={false}
        activate={false}
        pointerEvents="box-none"
        frame="none"
        shadow={false}
        resizable={false}
        movable={false}
        defaultSize={{ width: bounds()?.width ?? FIXED_ISLAND_EXPANDED_SIZE.width, height: bounds()?.height ?? FIXED_ISLAND_EXPANDED_SIZE.height }}
        defaultPosition={{ x: bounds()?.x ?? 0, y: bounds()?.y ?? 0 }}
      >
        <NotchIslandSurface
          onApprove={props.onApprove}
          onReject={props.onReject}
          onStopRecording={props.onStopRecording}
          onDismissReminder={props.onDismissReminder}
        />
      </Window>
    </If>
  );
}

interface NotchIslandSurfaceProps {
  onApprove?: (approvalId: string) => void | Promise<void>;
  onReject?: (approvalId: string) => void | Promise<void>;
  onStopRecording?: () => void | Promise<void>;
  onDismissReminder?: (reminderId: string) => void;
}

export function NotchIslandSurface(props: NotchIslandSurfaceProps): JSX.Element {
  const snapshot = computed(() =>
    resolveNotchIslandSnapshot({
      experimentalEnabled: notchIslandExperimentEnabled(),
      screenAwake: notchScreenAwake(),
      approval: notchPendingApproval(),
      recording: notchRecordingState(),
      voice: notchVoiceState(),
      reminder: notchReminderState(),
      manualExpanded: notchManualExpanded(),
      reducedMotion: reduceMotion(),
    }),
  );

  const crossFadeStyle = (): ViewStyle => ({
    ...G2,
    transitionProperty: "opacity",
    transitionDuration: reduceMotion() ? 0 : 150,
    transitionTimingFunction: "cubic-bezier(0.25, 0.1, 0.25, 1)",
  });

  const handleToggleExpand = () => {
    if (snapshot().mode !== "approval") notchManualExpanded.update((v) => !v);
  };

  return (
    <View
      testID="notch-island-root"
      class="w-full h-full items-center justify-start"
      style={
        {
          pointerEvents: "box-none",
          fontWeight: resolveFontWeightScale(typographyPrefs()).normal,
        } as ViewStyle
      }
    >
      <If when={snapshot().expanded}>
        <View
          testID="notch-island-expanded"
          class="bg-chrome border border-outline shadow-tone-l px-4 pt-3 pb-3 justify-between"
          style={{
            ...crossFadeStyle(),
            width: FIXED_ISLAND_EXPANDED_SIZE.width,
            height: FIXED_ISLAND_EXPANDED_SIZE.height,
            borderBottomLeftRadius: 22,
            borderBottomRightRadius: 22,
            borderTopLeftRadius: 0,
            borderTopRightRadius: 0,
            pointerEvents: "auto",
          }}
        >
          <If when={snapshot().mode === "approval" && Boolean(snapshot().approval)}>
            <View testID="notch-panel-approval" class="flex-1 justify-between gap-2">
              <View class="flex-row items-center justify-between gap-2">
                <View class="flex-row items-center gap-2 flex-1">
                  <View class="w-2 h-2 rounded-full bg-warning" />
                  <Text class="text-base font-medium text-foreground line-clamp-1" style={{ numberOfLines: 1 }}>
                    {snapshot().approval?.title ?? ""}
                  </Text>
                </View>
                <ToneThinkingOrb size="sm" tone="amber" active={snapshot().animationsActive} screenAwake={notchScreenAwake()} label="等待审批" testID="notch-approval-orb" />
              </View>
              <If when={Boolean(snapshot().approval?.command)}>
                <View class="rounded-sm bg-tint-field px-2.5 py-1.5">
                  <Text class="text-sm font-mono text-ink-secondary line-clamp-2" style={{ numberOfLines: 2 }}>
                    {snapshot().approval?.command ?? ""}
                  </Text>
                </View>
              </If>
              <View class="flex-row items-center justify-end gap-2">
                <ToneButton variant="ghost" size="sm" label="拒绝 ⌥N" testID="notch-reject-btn" onPress={() => { const a = snapshot().approval; if (a) void props.onReject?.(a.id); }} />
                <ToneButton variant="primary" size="sm" label="允许 ⌥Y" testID="notch-approve-btn" onPress={() => { const a = snapshot().approval; if (a) void props.onApprove?.(a.id); }} />
              </View>
            </View>
          </If>

          <If when={snapshot().mode === "recording" && Boolean(snapshot().recording)}>
            <View testID="notch-panel-recording" class="flex-1 justify-between gap-2">
              <View class="flex-row items-center justify-between gap-2">
                <View class="flex-row items-center gap-2">
                  <View class="w-2 h-2 rounded-full bg-dot-failed" />
                  <Text class="text-base font-medium text-foreground">{snapshot().recording?.label ?? "正在录音"}</Text>
                </View>
                <Text class="text-xs font-mono text-ink-secondary">{formatIslandDuration(snapshot().recording?.elapsedSeconds ?? 0)}</Text>
              </View>
              <View class="flex-row items-center justify-between gap-2">
                <ToneThinkingOrb size="sm" tone="coral" active={snapshot().animationsActive} screenAwake={notchScreenAwake()} label="录音进行中" testID="notch-recording-orb" />
                <View class="flex-row items-center gap-2">
                  <ToneButton variant="ghost" size="sm" label="收起" onPress={handleToggleExpand} />
                  <ToneButton variant="danger" size="sm" label="停止录音" testID="notch-stop-recording-btn" onPress={() => void props.onStopRecording?.()} />
                </View>
              </View>
            </View>
          </If>

          <If when={snapshot().mode === "voice" && Boolean(snapshot().voice)}>
            <View testID="notch-panel-voice" class="flex-1 justify-between gap-2">
              <View class="flex-row items-center justify-between gap-2">
                <Text class="text-base font-medium text-foreground">{snapshot().voice?.phase === "transcribing" ? "正在转写语音" : "正在聆听"}</Text>
                <ToneThinkingOrb size="sm" tone="neutral" active={snapshot().animationsActive} screenAwake={notchScreenAwake()} label="语音处理中" testID="notch-voice-orb" />
              </View>
              <Text class="text-sm text-ink-secondary line-clamp-2" style={{ numberOfLines: 2 }}>
                {snapshot().voice?.preview ?? "再次按快捷键结束"}
              </Text>
              <View class="flex-row justify-end"><ToneButton variant="ghost" size="sm" label="收起" onPress={handleToggleExpand} /></View>
            </View>
          </If>

          <If when={snapshot().mode === "reminder" && Boolean(snapshot().reminder)}>
            <View testID="notch-panel-reminder" class="flex-1 justify-between gap-2">
              <View class="gap-1">
                <Text class="text-base font-medium text-foreground line-clamp-1" style={{ numberOfLines: 1 }}>{snapshot().reminder?.title ?? ""}</Text>
                <If when={Boolean(snapshot().reminder?.subtitle)}>
                  <Text class="text-sm text-ink-secondary line-clamp-2" style={{ numberOfLines: 2 }}>{snapshot().reminder?.subtitle ?? ""}</Text>
                </If>
              </View>
              <View class="flex-row justify-end gap-2">
                <ToneButton variant="ghost" size="sm" label="收起" onPress={handleToggleExpand} />
                <ToneButton variant="secondary" size="sm" label="知道了" testID="notch-dismiss-reminder-btn" onPress={() => { const r = snapshot().reminder; if (r) props.onDismissReminder?.(r.id); }} />
              </View>
            </View>
          </If>
        </View>
      </If>

      <If when={!snapshot().expanded && snapshot().visible}>
        <View
          testID="notch-island-compact"
          onPress={handleToggleExpand}
          role="button"
          accessibilityLabel="展开状态岛"
          class="bg-chrome border border-outline flex-row items-center justify-between px-3"
          style={{
            ...crossFadeStyle(),
            width: snapshot().boxSize.width,
            height: snapshot().boxSize.height,
            borderBottomLeftRadius: 16,
            borderBottomRightRadius: 16,
            borderTopLeftRadius: 0,
            borderTopRightRadius: 0,
            pointerEvents: "auto",
          }}
        >
          <View class="flex-row items-center gap-1.5">
            <View class={`w-2 h-2 rounded-full ${snapshot().mode === "recording" ? "bg-dot-failed" : snapshot().mode === "approval" ? "bg-warning" : "bg-foreground"}`} />
            <Text class="text-xs text-foreground">
              {snapshot().mode === "recording" ? formatIslandDuration(snapshot().recording?.elapsedSeconds ?? 0) : snapshot().mode === "voice" ? "聆听中" : (snapshot().reminder?.title ?? "提醒")}
            </Text>
          </View>
          <ToneThinkingOrb size="sm" tone={snapshot().mode === "recording" ? "coral" : "neutral"} active={snapshot().animationsActive} screenAwake={notchScreenAwake()} testID="notch-compact-orb" />
        </View>
      </If>
    </View>
  );
}
