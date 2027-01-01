/**
 * Pure state machine, `Display.cutouts` geometry solver, priority arbiter, and
 * non-focus-stealing shortcut controller for NSH Native Notch Island (C16).
 * Zero JXA `osascript`, zero 60Hz mouse polling, fixed expanded size (`388 x 152`).
 */
import { computed, signal, Storage } from "nsh";

export const NOTCH_ISLAND_EXPERIMENT_KEY = "fdbase.exp.notchIsland";
export const NOTCH_APPROVE_SHORTCUT = "alt+y";
export const NOTCH_REJECT_SHORTCUT = "alt+n";
export const FIXED_ISLAND_EXPANDED_SIZE = { width: 388, height: 152 } as const;
export const FIXED_ISLAND_COMPACT_HEIGHT = 36;
export const ISLAND_WING_PADDING_X = 76;
export const ISLAND_FALLBACK_NOTCH_WIDTH = 188;

export interface NotchRect { readonly x: number; readonly y: number; readonly width: number; readonly height: number; }
export interface NshBoundsLike { readonly origin: { readonly x: number; readonly y: number }; readonly size: { readonly width: number; readonly height: number }; }
export type RectOrBounds = NotchRect | NshBoundsLike;

export function normalizeNotchRect(rect: RectOrBounds): NotchRect {
  return "origin" in rect
    ? { x: rect.origin.x, y: rect.origin.y, width: rect.size.width, height: rect.size.height }
    : rect;
}

export interface DisplayCutoutCandidate {
  readonly id?: string;
  readonly primary: boolean;
  readonly bounds: RectOrBounds;
  readonly visibleBounds: RectOrBounds;
  readonly cutouts: readonly RectOrBounds[];
}

export type NotchIslandMode = "approval" | "recording" | "voice" | "reminder" | "idle";
export const NOTCH_MODE_PRIORITY: Readonly<Record<NotchIslandMode, number>> = { approval: 4, recording: 3, voice: 2, reminder: 1, idle: 0 };

export interface NotchApprovalPayload { readonly id: string; readonly title: string; readonly command?: string; readonly botName?: string; readonly count: number; readonly risky?: boolean; }
export interface NotchRecordingPayload { readonly active: boolean; readonly elapsedSeconds: number; readonly label?: string; }
export interface NotchVoicePayload { readonly active: boolean; readonly phase: "listening" | "transcribing"; readonly preview?: string; }
export interface NotchReminderPayload { readonly id: string; readonly title: string; readonly subtitle?: string; readonly urgent?: boolean; }
export interface NotchShortcutCallbacks { readonly onApprove: (approvalId: string) => void | Promise<void>; readonly onReject: (approvalId: string) => void | Promise<void>; }

export interface NotchIslandInputs {
  readonly experimentalEnabled: boolean;
  readonly screenAwake: boolean;
  readonly approval: NotchApprovalPayload | null;
  readonly recording: NotchRecordingPayload | null;
  readonly voice: NotchVoicePayload | null;
  readonly reminder: NotchReminderPayload | null;
  readonly manualExpanded?: boolean;
  readonly reducedMotion?: boolean;
}

export interface NotchIslandBounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly cutoutWidth: number;
  readonly cutoutHeight: number;
  readonly notchDetected: boolean;
}

export interface NotchIslandSnapshot {
  readonly experimentalEnabled: boolean;
  readonly visible: boolean;
  readonly mode: NotchIslandMode;
  readonly expanded: boolean;
  readonly animationsActive: boolean;
  readonly secondaryActiveCount: number;
  readonly crossFadeKey: string;
  readonly boxSize: { readonly width: number; readonly height: number };
  readonly approval: NotchApprovalPayload | null;
  readonly recording: NotchRecordingPayload | null;
  readonly voice: NotchVoicePayload | null;
  readonly reminder: NotchReminderPayload | null;
}

export function selectNotchDisplay(
  allDisplays: readonly DisplayCutoutCandidate[],
): { display: DisplayCutoutCandidate; cutout: NotchRect } | null {
  const firstCutout = (d: DisplayCutoutCandidate): NotchRect | null => {
    for (const raw of d.cutouts) {
      const c = normalizeNotchRect(raw);
      if (c.width > 0 && c.height > 0) return c;
    }
    return null;
  };
  const primary = allDisplays.find((d) => d.primary);
  if (primary) {
    const cutout = firstCutout(primary);
    if (cutout) return { display: primary, cutout };
  }
  for (const display of allDisplays) {
    const cutout = firstCutout(display);
    if (cutout) return { display, cutout };
  }
  return null;
}

export function computeNotchIslandBounds(
  allDisplays: readonly DisplayCutoutCandidate[],
  expanded: boolean,
  allowNonNotchFallback = false,
): NotchIslandBounds | null {
  const matched = selectNotchDisplay(allDisplays);
  if (matched) {
    const { display, cutout } = matched;
    const db = normalizeNotchRect(display.bounds);
    const width = expanded
      ? FIXED_ISLAND_EXPANDED_SIZE.width
      : Math.max(cutout.width + ISLAND_WING_PADDING_X * 2, 240);
    const height = expanded
      ? FIXED_ISLAND_EXPANDED_SIZE.height
      : Math.max(cutout.height, FIXED_ISLAND_COMPACT_HEIGHT);
    const x = Math.max(db.x, Math.min(db.x + Math.max(0, db.width - width), Math.round(cutout.x + cutout.width / 2 - width / 2)));
    return { x, y: Math.round(db.y), width, height, cutoutWidth: cutout.width, cutoutHeight: cutout.height, notchDetected: true };
  }
  if (!allowNonNotchFallback) return null;
  const primary = allDisplays.find((d) => d.primary) ?? allDisplays[0];
  if (!primary) return null;
  const pb = normalizeNotchRect(primary.bounds);
  const width = expanded ? FIXED_ISLAND_EXPANDED_SIZE.width : ISLAND_FALLBACK_NOTCH_WIDTH + ISLAND_WING_PADDING_X * 2;
  const height = expanded ? FIXED_ISLAND_EXPANDED_SIZE.height : FIXED_ISLAND_COMPACT_HEIGHT;
  return {
    x: Math.round(pb.x + (pb.width - width) / 2),
    y: Math.round(pb.y),
    width,
    height,
    cutoutWidth: ISLAND_FALLBACK_NOTCH_WIDTH,
    cutoutHeight: FIXED_ISLAND_COMPACT_HEIGHT,
    notchDetected: false,
  };
}

export function arbitrateNotchMode(inputs: {
  approval: NotchApprovalPayload | null;
  recording: NotchRecordingPayload | null;
  voice: NotchVoicePayload | null;
  reminder: NotchReminderPayload | null;
}): { mode: NotchIslandMode; activeModes: NotchIslandMode[] } {
  const activeModes: NotchIslandMode[] = [];
  if (inputs.approval && inputs.approval.count > 0) activeModes.push("approval");
  if (inputs.recording?.active) activeModes.push("recording");
  if (inputs.voice?.active) activeModes.push("voice");
  if (inputs.reminder) activeModes.push("reminder");
  if (activeModes.length === 0) return { mode: "idle", activeModes };
  activeModes.sort((a, b) => NOTCH_MODE_PRIORITY[b] - NOTCH_MODE_PRIORITY[a]);
  return { mode: activeModes[0], activeModes };
}

export function resolveNotchIslandSnapshot(inputs: NotchIslandInputs): NotchIslandSnapshot {
  const { mode, activeModes } = arbitrateNotchMode(inputs);
  const visible = inputs.experimentalEnabled && mode !== "idle";
  const expanded = visible && (mode === "approval" || Boolean(inputs.manualExpanded));
  const animationsActive = visible && inputs.screenAwake && !Boolean(inputs.reducedMotion);
  const crossFadeId =
    mode === "approval" ? (inputs.approval?.id ?? "none")
      : mode === "reminder" ? (inputs.reminder?.id ?? "none")
      : mode === "voice" ? (inputs.voice?.phase ?? "listening") : mode;
  const boxSize = expanded
    ? { width: FIXED_ISLAND_EXPANDED_SIZE.width, height: FIXED_ISLAND_EXPANDED_SIZE.height }
    : { width: ISLAND_FALLBACK_NOTCH_WIDTH + ISLAND_WING_PADDING_X * 2, height: FIXED_ISLAND_COMPACT_HEIGHT };

  return {
    experimentalEnabled: inputs.experimentalEnabled,
    visible,
    mode,
    expanded,
    animationsActive,
    secondaryActiveCount: Math.max(0, activeModes.length - 1),
    crossFadeKey: `${mode}:${crossFadeId}`,
    boxSize,
    approval: inputs.approval,
    recording: inputs.recording,
    voice: inputs.voice,
    reminder: inputs.reminder,
  };
}

export function handleNotchApprovalShortcut(
  decision: "approve" | "reject",
  state: { experimentalEnabled: boolean; screenAwake: boolean; approval: NotchApprovalPayload | null },
  callbacks: NotchShortcutCallbacks,
): boolean {
  if (!state.experimentalEnabled || !state.screenAwake || !state.approval || state.approval.count <= 0) {
    return false;
  }
  if (decision === "approve") void callbacks.onApprove(state.approval.id);
  else void callbacks.onReject(state.approval.id);
  return true;
}

export function formatIslandDuration(seconds: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  return `${String(Math.floor(safe / 60)).padStart(2, "0")}:${String(safe % 60).padStart(2, "0")}`;
}

export const notchIslandExperimentEnabled = signal<boolean>(false);
export const notchScreenAwake = signal<boolean>(true);
export const notchPendingApproval = signal<NotchApprovalPayload | null>(null);
export const notchRecordingState = signal<NotchRecordingPayload | null>(null);
export const notchVoiceState = signal<NotchVoicePayload | null>(null);
export const notchReminderState = signal<NotchReminderPayload | null>(null);
export const notchManualExpanded = signal<boolean>(false);

export async function hydrateNotchIslandExperiment(): Promise<boolean> {
  try {
    const raw = await Storage.getItem(NOTCH_ISLAND_EXPERIMENT_KEY);
    const enabled = raw === "1" || raw === "true";
    notchIslandExperimentEnabled.set(enabled);
    return enabled;
  } catch {
    return notchIslandExperimentEnabled();
  }
}

export function setNotchIslandExperimentEnabled(enabled: boolean): void {
  notchIslandExperimentEnabled.set(enabled);
  try {
    void Storage.setItem(NOTCH_ISLAND_EXPERIMENT_KEY, enabled ? "1" : "0");
  } catch {
    // Headless test environment without native Storage.
  }
}

export function setNotchScreenAwake(awake: boolean): void {
  notchScreenAwake.set(awake);
}

export function resetNotchIslandState(): void {
  notchIslandExperimentEnabled.set(false);
  notchScreenAwake.set(true);
  notchPendingApproval.set(null);
  notchRecordingState.set(null);
  notchVoiceState.set(null);
  notchReminderState.set(null);
  notchManualExpanded.set(false);
}

export const notchIslandSnapshot = computed<NotchIslandSnapshot>(() =>
  resolveNotchIslandSnapshot({
    experimentalEnabled: notchIslandExperimentEnabled(),
    screenAwake: notchScreenAwake(),
    approval: notchPendingApproval(),
    recording: notchRecordingState(),
    voice: notchVoiceState(),
    reminder: notchReminderState(),
    manualExpanded: notchManualExpanded(),
  }),
);
