/**
 * Native Desktop OS Notifications, Dock Badge/Progress & Press Navigation Router (ZC-33).
 *
 * Guarantees:
 * - Only emits OS notifications while the main window is unfocused or minimized (`!windowActive()`).
 * - Deduplicates approval prompts strictly by `requestId` (consecutive approvals in the same
 *   conversation/run with distinct `requestId`s are NEVER falsely collapsed).
 * - Deduplicates completion / failure notifications by `conversationId` within a 3000ms window.
 * - On OS notification press: restores & focuses the main window, navigates directly to the
 *   target route/conversation/approval (cold-start safe), and sets `pendingHighlightTarget`
 *   for 1.5s–3s view-level card highlight.
 * - Keeps Dock badge (`Notifications.setBadge`) synced with unread/pending approvals and
 *   Dock/taskbar progress (`Window.set({ progress })`) synced with active local runs.
 */
import { effect, Notifications, platform } from "nsh";
import { Window } from "nsh/desktop";
import {
  activeRunCount,
  bootState,
  localRunProgress,
  markNotificationRead,
  navigate,
  type OsNotificationRequest,
  pendingApprovalsCount,
  pendingHighlightTarget,
  setPendingHighlightTarget,
  subscribeOsNotificationRequest,
  unreadNotificationsCount,
  windowActive,
} from "../lib/store";
import type { RouteParams, WorkbenchRoute } from "../lib/types";

export const COMPLETION_DEDUP_WINDOW_MS = 3000;

export interface StoredNotificationTarget {
  notificationId: string;
  kind: OsNotificationRequest["kind"];
  route: WorkbenchRoute;
  params: RouteParams;
  approvalId?: string;
  conversationId?: string;
  inAppNotificationId?: string;
  severity: "needs-you" | "failed" | "unread";
}

const dispatchedApprovalRequestIds = new Set<string>();
const lastConversationNotifyAt = new Map<string, number>();
const activeNotificationTargets = new Map<string, StoredNotificationTarget>();

export function buildOsNotificationId(req: OsNotificationRequest): string {
  if (req.kind === "approval") {
    const key = (req.requestId || req.approvalId || req.conversationId || "pending").trim();
    return `approval:${key}`;
  }
  const convKey = (req.conversationId || req.route || "general").trim();
  return `conv:${req.kind}:${convKey}`;
}

export function shouldDispatchOsNotification(
  req: OsNotificationRequest,
  nowMs: number = Date.now(),
  isWindowActiveNow: boolean = windowActive(),
): { emit: boolean; notificationId: string; reason?: string } {
  const notificationId = buildOsNotificationId(req);

  if (isWindowActiveNow && !req.forceWhileFocused) {
    return { emit: false, notificationId, reason: "window_active" };
  }

  if (req.kind === "approval") {
    const reqKey = (req.requestId || req.approvalId || "").trim();
    if (reqKey) {
      if (dispatchedApprovalRequestIds.has(reqKey)) {
        return { emit: false, notificationId, reason: "duplicate_request_id" };
      }
      dispatchedApprovalRequestIds.add(reqKey);
    }
    return { emit: true, notificationId };
  }

  const dedupKey = (req.conversationId || notificationId).trim();
  const prevAt = lastConversationNotifyAt.get(dedupKey);
  if (prevAt !== undefined && nowMs - prevAt < COMPLETION_DEDUP_WINDOW_MS) {
    return { emit: false, notificationId, reason: "conversation_cooldown" };
  }
  lastConversationNotifyAt.set(dedupKey, nowMs);
  return { emit: true, notificationId };
}

export function releaseApprovalOsNotification(requestOrApprovalId?: string | null): void {
  const clean = requestOrApprovalId?.trim();
  if (!clean) return;
  dispatchedApprovalRequestIds.delete(clean);
  const notifId = `approval:${clean}`;
  activeNotificationTargets.delete(notifId);
  try {
    void Notifications.close(notifId).catch(() => undefined);
  } catch {
    // ignore in headless test environments
  }
}

export function clearDesktopNotificationStateForTest(): void {
  dispatchedApprovalRequestIds.clear();
  lastConversationNotifyAt.clear();
  activeNotificationTargets.clear();
}

export function getTrackedNotificationTarget(id: string): StoredNotificationTarget | undefined {
  return activeNotificationTargets.get(id);
}

/**
 * Evaluates dedup rules, records the navigation target, and dispatches an OS notification
 * via NSH `Notifications.show`. Returns `true` if a dispatch was issued.
 */
export async function dispatchDesktopNotification(
  req: OsNotificationRequest,
  nowMs: number = Date.now(),
): Promise<boolean> {
  const decision = shouldDispatchOsNotification(req, nowMs);
  if (!decision.emit) return false;

  const route: WorkbenchRoute = req.route ?? "agent";
  const params: RouteParams = {
    ...(req.params ?? {}),
    ...(req.conversationId ? { conversationId: req.conversationId } : {}),
  };

  activeNotificationTargets.set(decision.notificationId, {
    notificationId: decision.notificationId,
    kind: req.kind,
    route,
    params,
    approvalId: req.approvalId ?? req.requestId,
    conversationId: req.conversationId,
    inAppNotificationId: req.inAppNotificationId,
    severity: req.kind === "approval" ? "needs-you" : req.kind === "failed" ? "failed" : "unread",
  });

  if (req.kind === "approval" && platform.idiom === "desktop") {
    try {
      Window.get("main")?.requestAttention({ critical: false });
    } catch {
      // ignore if unavailable
    }
  }

  try {
    const perm = await Notifications.permission().catch(() => "unavailable" as const);
    if (perm === "unavailable" || perm === "denied") {
      return false;
    }
    if (perm === "default") {
      const granted = await Notifications.requestPermission().catch(() => "denied" as const);
      if (granted !== "granted") return false;
    }
    return await Notifications.show({
      id: decision.notificationId,
      title: req.title,
      body: req.body ?? null,
      silent: req.kind === "completed",
    });
  } catch {
    return false;
  }
}

/**
 * Handles a press on an OS notification (or Tray direct-approval shortcut):
 * restores & focuses the main window, navigates cleanly to the target view/conversation,
 * and sets `pendingHighlightTarget` so the destination view highlights the target card.
 */
export function handleDesktopNotificationPress(press: {
  id: string;
  action?: string | null;
}): boolean {
  try {
    const win = Window.get("main");
    win?.restore();
    win?.focus();
  } catch {
    // ignore in headless test environments
  }

  const tracked = activeNotificationTargets.get(press.id);
  if (tracked) {
    if (tracked.severity !== "needs-you" && tracked.inAppNotificationId) {
      markNotificationRead(tracked.inAppNotificationId);
    }
    if (bootState() === "ready") {
      navigate(tracked.route, tracked.params);
    }
    setPendingHighlightTarget({
      kind: tracked.kind === "approval" ? "approval" : "conversation",
      id: tracked.approvalId ?? tracked.conversationId ?? tracked.notificationId,
      route: tracked.route,
      approvalId: tracked.approvalId,
      conversationId: tracked.conversationId,
    });
    return true;
  }

  // Fallback for notifications that launched the app cold (parsed from encoded ID)
  if (press.id.startsWith("approval:")) {
    const approvalId = press.id.slice("approval:".length);
    if (bootState() === "ready") {
      navigate("agent");
    }
    setPendingHighlightTarget({
      kind: "approval",
      id: approvalId,
      route: "agent",
      approvalId,
    });
    return true;
  }

  if (press.id.startsWith("conv:")) {
    const parts = press.id.split(":");
    const convId = parts.slice(2).join(":");
    if (convId) {
      if (bootState() === "ready") {
        navigate("agent", { conversationId: convId });
      }
      setPendingHighlightTarget({
        kind: "conversation",
        id: convId,
        route: "agent",
        conversationId: convId,
      });
      return true;
    }
  }

  return Boolean(pendingHighlightTarget());
}

/**
 * Wires desktop OS notifications, Dock badge counts, and Dock/taskbar progress bar.
 * Safe to run in desktop runtime; degrades silently if notifications capability is absent.
 */
export function setupDesktopNotifications(): () => void {
  const stopSub = subscribeOsNotificationRequest((req) => {
    void dispatchDesktopNotification(req);
  });

  let stopPress: () => void = () => {};
  try {
    stopPress = Notifications.on("press", (press) => {
      handleDesktopNotificationPress(press);
    });
  } catch {
    // Notifications capability or platform unavailable
  }

  // Reactive Dock badge count: unread notifications + pending approvals
  effect(() => {
    const count = Math.max(unreadNotificationsCount(), pendingApprovalsCount());
    try {
      void Notifications.setBadge(count).catch(() => undefined);
    } catch {
      // ignore in environments without badge support
    }
  });

  // Reactive Dock / Taskbar progress for active local runs
  effect(() => {
    if (platform.idiom !== "desktop") return;
    const runs = activeRunCount();
    const progressValue = localRunProgress();
    try {
      const win = Window.get("main");
      if (!win) return;
      if (runs > 0) {
        if (typeof progressValue === "number" && Number.isFinite(progressValue)) {
          win.set({
            progress: {
              value: Math.max(0, Math.min(1, progressValue)),
              state: "normal",
            },
          });
        } else {
          win.set({ progress: { state: "indeterminate" } });
        }
      } else {
        win.set({ progress: null });
      }
    } catch {
      // ignore in environments without Window.progress support
    }
  });

  return () => {
    stopSub();
    stopPress();
  };
}
