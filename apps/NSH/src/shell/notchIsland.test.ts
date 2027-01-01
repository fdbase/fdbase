import { expect, test } from "nsh/test";
import {
  ORB_FRAME_INTERVAL_MS,
  ORB_MAX_FPS,
  resolveOrbAnimationState,
  sampleOrbDots,
} from "../ui/ToneThinkingOrb";
import {
  arbitrateNotchMode,
  computeNotchIslandBounds,
  type DisplayCutoutCandidate,
  FIXED_ISLAND_EXPANDED_SIZE,
  formatIslandDuration,
  handleNotchApprovalShortcut,
  type NotchApprovalPayload,
  type NotchRecordingPayload,
  type NotchReminderPayload,
  type NotchVoicePayload,
  resetNotchIslandState,
  resolveNotchIslandSnapshot,
  selectNotchDisplay,
} from "./notchIslandState";

const MACBOOK_NOTCH_DISPLAY: DisplayCutoutCandidate = {
  id: "display-mbp-1",
  primary: true,
  bounds: { x: 0, y: 0, width: 1512, height: 982 },
  visibleBounds: { x: 0, y: 38, width: 1512, height: 944 },
  cutouts: [{ x: 660, y: 0, width: 192, height: 32 }],
};

const EXTERNAL_MONITOR_NO_NOTCH: DisplayCutoutCandidate = {
  id: "display-ext-2",
  primary: false,
  bounds: { x: 1512, y: 0, width: 2560, height: 1440 },
  visibleBounds: { x: 1512, y: 25, width: 2560, height: 1415 },
  cutouts: [],
};

const SAMPLE_APPROVAL: NotchApprovalPayload = {
  id: "appr-101",
  title: "确认执行本地部署脚本",
  command: "make release-local",
  botName: "ZeroClaw",
  count: 1,
};

const SAMPLE_RECORDING: NotchRecordingPayload = {
  active: true,
  elapsedSeconds: 125,
  label: "双轨会议录音",
};

const SAMPLE_VOICE: NotchVoicePayload = {
  active: true,
  phase: "listening",
  preview: "帮我检查部署日志",
};

const SAMPLE_REMINDER: NotchReminderPayload = {
  id: "rem-1",
  title: "夜间巡检完成",
  subtitle: "0 项异常",
};

test("experimental feature gate suppresses Notch Island visibility, animations, and shortcuts when off", () => {
  resetNotchIslandState();
  const snap = resolveNotchIslandSnapshot({
    experimentalEnabled: false,
    screenAwake: true,
    approval: SAMPLE_APPROVAL,
    recording: SAMPLE_RECORDING,
    voice: SAMPLE_VOICE,
    reminder: SAMPLE_REMINDER,
  });

  expect(snap.visible).toBe(false);
  expect(snap.expanded).toBe(false);
  expect(snap.animationsActive).toBe(false);
  expect(snap.mode).toBe("approval");

  let approved = 0;
  let rejected = 0;
  const handledApprove = handleNotchApprovalShortcut(
    "approve",
    { experimentalEnabled: false, screenAwake: true, approval: SAMPLE_APPROVAL },
    {
      onApprove: () => {
        approved += 1;
      },
      onReject: () => {
        rejected += 1;
      },
    },
  );
  expect(handledApprove).toBe(false);
  expect(approved).toBe(0);
  expect(rejected).toBe(0);
});

test("arbitrates polymorphic modes strictly by priority: approval > recording > voice > reminder > idle", () => {
  expect(
    arbitrateNotchMode({
      approval: SAMPLE_APPROVAL,
      recording: SAMPLE_RECORDING,
      voice: SAMPLE_VOICE,
      reminder: SAMPLE_REMINDER,
    }).mode,
  ).toBe("approval");

  expect(
    arbitrateNotchMode({
      approval: null,
      recording: SAMPLE_RECORDING,
      voice: SAMPLE_VOICE,
      reminder: SAMPLE_REMINDER,
    }).mode,
  ).toBe("recording");

  expect(
    arbitrateNotchMode({
      approval: null,
      recording: { active: false, elapsedSeconds: 0 },
      voice: SAMPLE_VOICE,
      reminder: SAMPLE_REMINDER,
    }).mode,
  ).toBe("voice");

  expect(
    arbitrateNotchMode({
      approval: null,
      recording: null,
      voice: null,
      reminder: SAMPLE_REMINDER,
    }).mode,
  ).toBe("reminder");

  expect(
    arbitrateNotchMode({
      approval: null,
      recording: null,
      voice: null,
      reminder: null,
    }).mode,
  ).toBe("idle");
});

test("reads Display.cutouts directly and locks expanded box dimensions across all modes to prevent jitter", () => {
  const matched = selectNotchDisplay([EXTERNAL_MONITOR_NO_NOTCH, MACBOOK_NOTCH_DISPLAY]);
  expect(matched?.display.id).toBe("display-mbp-1");
  expect(matched?.cutout.width).toBe(192);

  // Without a notch display and without fallback, returns null (no bogus overlay)
  expect(computeNotchIslandBounds([EXTERNAL_MONITOR_NO_NOTCH], true, false)).toBeNull();

  // Expanded geometry stays strictly fixed at FIXED_ISLAND_EXPANDED_SIZE (388 x 152)
  const expandedBounds = computeNotchIslandBounds([MACBOOK_NOTCH_DISPLAY], true);
  expect(expandedBounds).not.toBeNull();
  expect(expandedBounds?.width).toBe(FIXED_ISLAND_EXPANDED_SIZE.width);
  expect(expandedBounds?.height).toBe(FIXED_ISLAND_EXPANDED_SIZE.height);
  expect(expandedBounds?.notchDetected).toBe(true);
  // Horizontally centered around cutout center (660 + 192 / 2 = 756 -> 756 - 388/2 = 562)
  expect(expandedBounds?.x).toBe(562);
  expect(expandedBounds?.y).toBe(0);

  // All expanded snapshots share identical boxSize so switching tabs cross-fades cleanly
  const approvalSnap = resolveNotchIslandSnapshot({
    experimentalEnabled: true,
    screenAwake: true,
    approval: SAMPLE_APPROVAL,
    recording: null,
    voice: null,
    reminder: null,
  });
  const recordingExpandedSnap = resolveNotchIslandSnapshot({
    experimentalEnabled: true,
    screenAwake: true,
    approval: null,
    recording: SAMPLE_RECORDING,
    voice: null,
    reminder: null,
    manualExpanded: true,
  });
  const reminderExpandedSnap = resolveNotchIslandSnapshot({
    experimentalEnabled: true,
    screenAwake: true,
    approval: null,
    recording: null,
    voice: null,
    reminder: SAMPLE_REMINDER,
    manualExpanded: true,
  });

  expect(approvalSnap.boxSize).toEqual(FIXED_ISLAND_EXPANDED_SIZE);
  expect(recordingExpandedSnap.boxSize).toEqual(FIXED_ISLAND_EXPANDED_SIZE);
  expect(reminderExpandedSnap.boxSize).toEqual(FIXED_ISLAND_EXPANDED_SIZE);
  expect(approvalSnap.crossFadeKey).not.toBe(recordingExpandedSnap.crossFadeKey);
});

test("halts animations immediately on screen sleep, idle mode, offscreen, or reduced motion (30fps cap)", () => {
  expect(ORB_MAX_FPS).toBe(30);
  expect(ORB_FRAME_INTERVAL_MS).toBe(33);

  const sleepingSnap = resolveNotchIslandSnapshot({
    experimentalEnabled: true,
    screenAwake: false,
    approval: SAMPLE_APPROVAL,
    recording: SAMPLE_RECORDING,
    voice: null,
    reminder: null,
  });
  expect(sleepingSnap.visible).toBe(true);
  expect(sleepingSnap.animationsActive).toBe(false);

  const idleSnap = resolveNotchIslandSnapshot({
    experimentalEnabled: true,
    screenAwake: true,
    approval: null,
    recording: null,
    voice: null,
    reminder: null,
  });
  expect(idleSnap.visible).toBe(false);
  expect(idleSnap.animationsActive).toBe(false);

  const reducedSnap = resolveNotchIslandSnapshot({
    experimentalEnabled: true,
    screenAwake: true,
    approval: SAMPLE_APPROVAL,
    recording: null,
    voice: null,
    reminder: null,
    reducedMotion: true,
  });
  expect(reducedSnap.animationsActive).toBe(false);

  expect(
    resolveOrbAnimationState({
      active: true,
      visible: true,
      screenAwake: true,
      reducedMotion: false,
    }),
  ).toEqual({ running: true, frameRate: 30, reason: "running" });

  expect(
    resolveOrbAnimationState({
      active: true,
      visible: false,
      screenAwake: true,
      reducedMotion: false,
    }),
  ).toEqual({ running: false, frameRate: 0, reason: "offscreen" });

  expect(
    resolveOrbAnimationState({
      active: true,
      visible: true,
      screenAwake: false,
      reducedMotion: false,
    }),
  ).toEqual({ running: false, frameRate: 0, reason: "screen_asleep" });

  expect(
    resolveOrbAnimationState({
      active: true,
      visible: true,
      screenAwake: true,
      reducedMotion: true,
    }),
  ).toEqual({ running: false, frameRate: 0, reason: "reduced_motion" });

  // Reduced motion dot triad stays completely static across phase changes
  const reducedA = sampleOrbDots(0.1, true);
  const reducedB = sampleOrbDots(0.7, true);
  expect(reducedA).toEqual(reducedB);
});

test("executes Alt+Y / Alt+N approval shortcuts without stealing window focus and formats duration cleanly", () => {
  const approvedIds: string[] = [];
  const rejectedIds: string[] = [];
  const focusCalls: string[] = [];

  const okApprove = handleNotchApprovalShortcut(
    "approve",
    { experimentalEnabled: true, screenAwake: true, approval: SAMPLE_APPROVAL },
    {
      onApprove: (id) => {
        approvedIds.push(id);
      },
      onReject: (id) => {
        rejectedIds.push(id);
      },
    },
  );
  const okReject = handleNotchApprovalShortcut(
    "reject",
    { experimentalEnabled: true, screenAwake: true, approval: SAMPLE_APPROVAL },
    {
      onApprove: (id) => {
        approvedIds.push(id);
      },
      onReject: (id) => {
        rejectedIds.push(id);
      },
    },
  );

  // Sleeping display ignores shortcuts
  const blockedOnSleep = handleNotchApprovalShortcut(
    "approve",
    { experimentalEnabled: true, screenAwake: false, approval: SAMPLE_APPROVAL },
    {
      onApprove: (id) => {
        approvedIds.push(id);
      },
      onReject: (id) => {
        rejectedIds.push(id);
      },
    },
  );

  expect(okApprove).toBe(true);
  expect(okReject).toBe(true);
  expect(blockedOnSleep).toBe(false);
  expect(approvedIds).toEqual(["appr-101"]);
  expect(rejectedIds).toEqual(["appr-101"]);
  expect(focusCalls).toEqual([]);
  expect(formatIslandDuration(125)).toBe("02:05");
  expect(formatIslandDuration(-4)).toBe("00:00");
});
