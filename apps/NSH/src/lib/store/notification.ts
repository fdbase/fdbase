/**
 * In-app notifications, OS notification requests, domain-isolated navigation dots,
 * focus-aware unread state machine, and pending approvals synchronization.
 */
import { computed, signal } from "nsh";
import { apiClient } from "../api";
import { t } from "../i18n";
import type { NotificationDot, NotificationItem } from "../types";
import { authToken } from "./authServer";
import {
  activeRoute,
  windowActive,
  windowFocused,
  windowMinimized,
  windowMode,
} from "./navigation";
import type { ConversationActivityInput, OsNotificationRequest } from "./types";

type OsNotificationListener = (req: OsNotificationRequest) => void;
const osNotificationListeners = new Set<OsNotificationListener>();

export function subscribeOsNotificationRequest(listener: OsNotificationListener): () => void {
  osNotificationListeners.add(listener);
  return () => {
    osNotificationListeners.delete(listener);
  };
}

export function emitOsNotificationRequest(req: OsNotificationRequest): void {
  for (const fn of osNotificationListeners) {
    fn(req);
  }
}

export const notifications = signal<NotificationItem[]>([]);

function resolveNotificationDot(list: NotificationItem[]): NotificationDot {
  const unread = list.filter((n) => !n.read);
  if (unread.some((n) => n.severity === "needs-you")) return "needs-you";
  if (unread.some((n) => n.severity === "failed")) return "failed";
  if (unread.length > 0) return "unread";
  return "none";
}

export const notificationDot = computed<NotificationDot>(() =>
  resolveNotificationDot(notifications()),
);

/** Domain-isolated dot for `agent` nav item (approvals & agent activity ONLY; excludes meetings). */
export const agentNotificationDot = computed<NotificationDot>(() =>
  resolveNotificationDot(
    notifications().filter(
      (n) => n.category === "approvals" || n.category === "agent" || n.route === "agent",
    ),
  ),
);

/** Domain-isolated dot for `settings` nav item (meetings & watch folders). */
export const settingsNotificationDot = computed<NotificationDot>(() =>
  resolveNotificationDot(
    notifications().filter(
      (n) => n.category === "meetings" || n.category === "watch_folder" || n.route === "settings",
    ),
  ),
);

export const unreadNotificationsCount = computed<number>(
  () => notifications().filter((n) => !n.read).length,
);

export const pendingApprovalNotifications = computed<NotificationItem[]>(() =>
  notifications().filter((n) => !n.read && n.category === "approvals"),
);

export const pendingApprovalsCount = computed<number>(() => pendingApprovalNotifications().length);

/** Active conversation currently viewed on screen, used by the focus-aware unread state machine. */
export const activeConversationIdForUnread = signal<string | null>(null);
/** Conversations that finished or errored while unfocused or while user was elsewhere. */
export const unreadConversationIds = signal<string[]>([]);
/** Latest completion marker per conversation (`conversationId -> marker`). */
export const conversationCompletionMarkers = signal<Record<string, string>>({});

export function clearConversationUnread(conversationId: string): void {
  const clean = conversationId.trim();
  if (!clean) return;
  unreadConversationIds.update((list) => list.filter((id) => id !== clean));
  // Auto-clear non-approval unread notifications for this conversation; NEVER clear `needs-you` approvals!
  notifications.update((list) =>
    list.map((n) => {
      if (n.severity === "needs-you") return n;
      if (n.params?.conversationId === clean) return { ...n, read: true };
      return n;
    }),
  );
}

export function setActiveConversationForUnread(conversationId: string | null): void {
  const clean = conversationId?.trim() || null;
  activeConversationIdForUnread.set(clean);
  if (clean && windowActive()) {
    clearConversationUnread(clean);
  }
}

export function recordConversationActivity(input: ConversationActivityInput): void {
  const convId = input.conversationId.trim();
  if (!convId) return;
  const route = input.route ?? "agent";
  const marker = input.marker ?? new Date().toISOString();
  conversationCompletionMarkers.update((prev) => ({ ...prev, [convId]: marker }));

  const viewingInForeground =
    windowActive() && activeRoute() === route && activeConversationIdForUnread() === convId;
  if (viewingInForeground) {
    return;
  }

  unreadConversationIds.update((list) => (list.includes(convId) ? list : [...list, convId]));

  const sev = input.severity ?? "unread";
  const inAppId = pushNotification({
    title: input.title ?? t("common.unnamedConversation"),
    body: input.body,
    severity: sev,
    category: "agent",
    route,
    params: { ...(input.params ?? {}), conversationId: convId },
  });

  if (!windowActive()) {
    emitOsNotificationRequest({
      kind: sev === "failed" ? "failed" : "completed",
      title: input.title ?? t("common.unnamedConversation"),
      body: input.body,
      conversationId: convId,
      inAppNotificationId: inAppId ?? undefined,
      route,
      params: { ...(input.params ?? {}), conversationId: convId },
    });
  }
}

function syncUnreadOnWindowActivated(): void {
  const activeConv = activeConversationIdForUnread();
  if (activeConv && (activeRoute() === "agent" || activeRoute() === "bots")) {
    clearConversationUnread(activeConv);
  }
}

export function handleWindowFocusChange(focused: boolean): void {
  const wasActive = windowActive();
  windowFocused.set(focused);
  if (!wasActive && windowActive()) {
    syncUnreadOnWindowActivated();
  }
}

export function handleWindowModeChange(
  mode: "normal" | "maximized" | "fullScreen",
  minimized: boolean,
): void {
  const wasActive = windowActive();
  windowMode.set(mode);
  windowMinimized.set(minimized);
  if (!wasActive && windowActive()) {
    syncUnreadOnWindowActivated();
  }
}

export function pushNotification(
  item: Omit<NotificationItem, "id" | "read" | "createdAt">,
): string | null {
  if (item.approvalId) {
    const exists = notifications().some(
      (n) => !n.read && n.category === "approvals" && n.approvalId === item.approvalId,
    );
    if (exists) return null;
  }
  const id = `ntf-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const next: NotificationItem = {
    ...item,
    id,
    read: false,
    createdAt: new Date().toISOString(),
  };
  notifications.update((list) => [next, ...list].slice(0, 60));
  return id;
}

export function clearApprovalNotification(approvalId?: string | null): void {
  const cleanId = approvalId?.trim();
  if (!cleanId) return;
  notifications.update((list) =>
    list.filter(
      (n) =>
        !(
          n.category === "approvals" &&
          (n.approvalId === cleanId || n.id === cleanId)
        ),
    ),
  );
}

export function markNotificationRead(id: string): void {
  notifications.update((list) => list.map((n) => (n.id === id ? { ...n, read: true } : n)));
}

export function markAllNotificationsRead(): void {
  notifications.update((list) =>
    list.map((n) => (n.severity === "needs-you" ? n : { ...n, read: true })),
  );
}

export async function syncPendingApprovals(spaceId: string): Promise<void> {
  if (!authToken() || !spaceId) return;
  try {
    const { approvals } = await apiClient.listApprovals(spaceId);
    const pending = approvals.filter((a) => a.status === "pending");
    const pendingIds = new Set(pending.map((a) => a.id));
    notifications.update((list) => {
      // Remove stale server approval items that are no longer pending; keep local permission prompts (no server match) intact if prefixed with req-
      const kept = list.filter((n) => {
        if (n.category !== "approvals" || !n.approvalId) return true;
        if (n.approvalId.startsWith("local-perm:")) return true;
        return pendingIds.has(n.approvalId);
      });
      const existingIds = new Set(
        kept.filter((n) => n.category === "approvals" && n.approvalId).map((n) => n.approvalId!),
      );
      const additions: NotificationItem[] = pending
        .filter((a) => !existingIds.has(a.id))
        .map((a) => ({
          id: `ntf-approval-${a.id}`,
          approvalId: a.id,
          title: a.title || t("common.pendingApproval"),
          body: a.payload_preview || a.tool_name,
          severity: "needs-you",
          category: "approvals",
          read: false,
          createdAt: a.created_at || new Date().toISOString(),
          route: "agent",
          params: a.conversation_id ? { conversationId: a.conversation_id } : {},
        }));
      return [...additions, ...kept].slice(0, 60);
    });
  } catch {
    // ignore if approvals endpoint is temporarily unavailable
  }
}

/** Synchronizes live pending approvals (server + local Shim HITL) from ApprovalsView into Sidebar dot state. */
export function syncApprovalsPendingState(
  pendingItems: readonly { id: string; title: string; summary?: string; createdAt?: string }[],
  opts?: { scope?: "all" | "shim_only" },
): void {
  const scope = opts?.scope ?? "all";
  const pendingIds = new Set(pendingItems.map((p) => p.id));
  notifications.update((list) => {
    const kept = list.filter((n) => {
      if (n.category !== "approvals" || !n.approvalId) return true;
      if (n.approvalId.startsWith("local-perm:")) return true;
      if (scope === "shim_only" && !n.approvalId.startsWith("shim:")) return true;
      return pendingIds.has(n.approvalId);
    });
    const existingIds = new Set(
      kept.filter((n) => n.category === "approvals" && n.approvalId).map((n) => n.approvalId!),
    );
    const additions: NotificationItem[] = pendingItems
      .filter((p) => !existingIds.has(p.id))
      .map((p) => ({
        id: `ntf-approval-${p.id}`,
        approvalId: p.id,
        title: p.title || t("common.pendingApproval"),
        body: p.summary ?? "",
        severity: "needs-you",
        category: "approvals",
        read: false,
        createdAt: p.createdAt || new Date().toISOString(),
        route: "approvals",
        params: {},
      }));
    return [...additions, ...kept].slice(0, 60);
  });
}
