/**
 * Native OS Notifications, Dock/Taskbar badge & attention, Window progress, and Tray approval shortcuts (ZC-33).
 * - Sends OS notifications only when the main window is unfocused or minimized.
 * - Deduplicates approval prompts by `requestId` and run completion/failure by `conversationId` (3000ms window).
 * - Handles notification clicks (`on("press")`) with `restore() -> focus() -> generation-safe navigation + 1.5s highlight`.
 * - Builds dynamic top-3 pending approval menu items for `Tray.set`.
 */
import { effect, Notifications, platform } from "nsh";
import { Window, type WindowProgress } from "nsh/desktop";
import { t } from "./i18n";
import {
  activeRunCount,
  activeRunProgress,
  type DesktopNotificationHookEvent,
  navigate,
  navigationGeneration,
  openDeepLink,
  pendingApprovalItems,
  pendingApprovalsCount,
  subscribeDesktopNotificationEvents,
  triggerTargetHighlight,
  windowActive,
  windowMinimized,
} from "./store";

export const RUN_DEDUPE_WINDOW_MS = 3_000;
export const MAX_TRAY_APPROVALS = 3;

export interface DesktopNotificationPayload {
  id: string;
  title: string;
  body: string;
  data?: Record<string, string>;
}

export interface DesktopNotificationDriver {
  send: (payload: DesktopNotificationPayload) => void | Promise<void>;
  setBadge?: (count: number) => void | Promise<void>;
  requestAttention?: (kind: "informational" | "critical") => void;
  restoreAndFocus?: () => void;
}

const notifiedApprovalIds = new Set<string>();
const notifiedRunByConv = new Map<string, number>();
let customDriver: DesktopNotificationDriver | null = null;

export function setDesktopNotificationDriverForTest(driver: DesktopNotificationDriver | null): void {
  customDriver = driver;
}

export function resetDesktopNotificationDedupeForTest(): void {
  notifiedApprovalIds.clear();
  notifiedRunByConv.clear();
}

function getMainWindow(): {
  restore?: () => void;
  focus?: () => void;
  requestAttention?: (type?: "informational" | "critical") => void;
} | null {
  try {
    return (Window.get("main") as unknown as {
      restore?: () => void;
      focus?: () => void;
      requestAttention?: (type?: "informational" | "critical") => void;
    }) ?? null;
  } catch {
    return null;
  }
}

export function restoreAndFocusMainWindow(): void {
  if (customDriver?.restoreAndFocus) {
    customDriver.restoreAndFocus();
    return;
  }
  const win = getMainWindow();
  try {
    win?.restore?.();
  } catch {
    // ignore if window is not minimized
  }
  try {
    win?.focus?.();
  } catch {
    // ignore in headless test environments
  }
}

function getDefaultDriver(): DesktopNotificationDriver {
  const notifApi = Notifications as unknown as {
    send?: (opts: { title: string; body?: string; id?: string; data?: Record<string, string> }) => Promise<unknown> | void;
    setBadge?: (count: number) => Promise<unknown> | void;
  };
  return {
    send: (payload) => {
      try {
        void notifApi.send?.({
          id: payload.id,
          title: payload.title,
          body: payload.body,
          data: payload.data,
        });
      } catch {
        // ignore if OS notification permission not granted
      }
    },
    setBadge: (count) => {
      try {
        void notifApi.setBadge?.(count);
      } catch {
        // ignore
      }
    },
    requestAttention: (kind) => {
      try {
        getMainWindow()?.requestAttention?.(kind);
      } catch {
        // ignore
      }
    },
    restoreAndFocus: restoreAndFocusMainWindow,
  };
}

/**
 * Evaluates dedupe & unfocused/minimized gating, then dispatches an OS notification if eligible.
 * Returns `true` when dispatched, `false` when suppressed.
 */
export function dispatchDesktopNotification(
  ev: DesktopNotificationHookEvent,
  opts?: { nowMs?: number; forceUnfocused?: boolean },
): boolean {
  const isBackground = opts?.forceUnfocused ?? (!windowActive() || windowMinimized());
  if (!isBackground) return false;

  const now = opts?.nowMs ?? Date.now();
  const driver = customDriver ?? getDefaultDriver();

  if (ev.kind === "approval") {
    const reqId = ev.requestId.trim();
    if (!reqId || notifiedApprovalIds.has(reqId)) return false;
    notifiedApprovalIds.add(reqId);
    if (notifiedApprovalIds.size > 500) {
      const oldest = notifiedApprovalIds.values().next().value;
      if (oldest) notifiedApprovalIds.delete(oldest);
    }

    const payload: DesktopNotificationPayload = {
      id: `approval:${reqId}`,
      title: t("osNotif.approvalTitle"),
      body: ev.title || ev.body || t("osNotif.approvalBody", { tool: t("common.pendingApproval") }),
      data: {
        kind: "approval",
        requestId: reqId,
        ...(ev.conversationId ? { conversationId: ev.conversationId } : {}),
        highlightId: reqId,
        generation: String(navigationGeneration()),
      },
    };
    void driver.send(payload);
    driver.requestAttention?.("informational");
    return true;
  }

  const convId = ev.conversationId.trim();
  if (!convId) return false;
  const lastAt = notifiedRunByConv.get(convId);
  if (lastAt !== undefined && now - lastAt < RUN_DEDUPE_WINDOW_MS) {
    return false;
  }
  notifiedRunByConv.set(convId, now);

  const isFailed = ev.kind === "run_failed";
  const payload: DesktopNotificationPayload = {
    id: `${ev.kind}:${convId}`,
    title: isFailed ? t("osNotif.runFailedTitle") : t("osNotif.runDoneTitle"),
    body: isFailed
      ? t("osNotif.runFailedBody", { title: ev.body || ev.title || t("common.unnamedConversation") })
      : t("osNotif.runDoneBody", { title: ev.title || ev.body || t("common.unnamedConversation") }),
    data: {
      kind: ev.kind,
      conversationId: convId,
      highlightId: convId,
      generation: String(navigationGeneration()),
    },
  };
  void driver.send(payload);
  return true;
}

/** Handles notification click (`restore() -> focus() -> generation-safe deep link + highlight`). */
export function handleDesktopNotificationPress(data?: Record<string, unknown> | null): void {
  restoreAndFocusMainWindow();
  if (!data) {
    navigate("agent");
    return;
  }

  const deepLink = typeof data.deepLink === "string" ? data.deepLink : null;
  if (deepLink) {
    openDeepLink(deepLink);
    return;
  }

  const convId = typeof data.conversationId === "string" ? data.conversationId : undefined;
  const highlightId =
    typeof data.highlightId === "string"
      ? data.highlightId
      : typeof data.requestId === "string"
        ? data.requestId
        : convId;

  navigate("agent", {
    ...(convId ? { conversationId: convId } : {}),
    ...(highlightId ? { highlightId } : {}),
  });
  if (highlightId) {
    triggerTargetHighlight(highlightId);
  }
}

export interface TrayApprovalMenuEntry {
  label: string;
  disabled?: boolean;
  onSelect?: () => void;
}

/** Builds dynamic top-3 pending approval items for `Tray.set` menu. */
export function buildTrayApprovalMenuItems(): TrayApprovalMenuEntry[] {
  const pending = pendingApprovalItems();
  if (pending.length === 0) return [];

  const items: TrayApprovalMenuEntry[] = [
    {
      label: t("tray.pendingApprovalsHeader", { count: pending.length }),
      disabled: true,
    },
  ];

  for (const appr of pending.slice(0, MAX_TRAY_APPROVALS)) {
    const targetId = appr.approvalId ?? appr.id;
    const convId = appr.params?.conversationId;
    items.push({
      label: t("tray.approvalItem", { title: appr.title }),
      onSelect: () => {
        restoreAndFocusMainWindow();
        navigate("agent", {
          ...(convId ? { conversationId: convId } : {}),
          highlightId: targetId,
        });
        triggerTargetHighlight(targetId);
      },
    });
  }

  return items;
}

/** Computes Window progress value for Dock/Taskbar progress bar during active background runs. */
export function getWindowRunProgress(): WindowProgress | null {
  const runs = activeRunCount();
  if (runs <= 0) return null;
  const pct = activeRunProgress();
  if (typeof pct === "number" && Number.isFinite(pct) && pct >= 0 && pct <= 1) {
    return { value: pct };
  }
  return { state: "indeterminate" };
}

/**
 * Wires OS Notifications press listener, store event bridge, and reactive Dock badge sync.
 * Returns a single cleanup function.
 */
export function initDesktopNotifications(): () => void {
  const stopStoreEvents = subscribeDesktopNotificationEvents((ev) => {
    dispatchDesktopNotification(ev);
  });

  if (platform.idiom !== "desktop") {
    return stopStoreEvents;
  }

  let stopPress: (() => void) | null = null;
  try {
    const notifApi = Notifications as unknown as {
      requestPermission?: () => Promise<unknown>;
      on?: (event: "press", cb: (ev: { data?: Record<string, unknown> }) => void) => () => void;
    };
    void notifApi.requestPermission?.();
    stopPress =
      notifApi.on?.("press", (ev) => {
        handleDesktopNotificationPress(ev?.data);
      }) ?? null;
  } catch {
    // ignore if unavailable in headless test runner
  }

  effect(() => {
    const count = pendingApprovalsCount();
    const driver = customDriver ?? getDefaultDriver();
    void driver.setBadge?.(count);
  });

  return () => {
    stopStoreEvents();
    stopPress?.();
  };
}
