/**
 * Centralized reactive app state for FDBase NSH Desktop.
 * - Auto-boots bundled local `fdbase local` + PG17 on launch and binds its dynamic loopback URL.
 * - Persists non-secret UI preferences (`route`, `space`, `appearance`, `sidebar`) via NSH `Storage`.
 * - Subscribes to both zero-IPC `fdbase-native` EdgeEvents and `/api/v1/events/stream` SSE.
 */
import { batch, computed, setColorScheme, signal, Storage } from "nsh";
import type {
  ExtensionSlotActionEvent,
  ExtensionSlotContribution,
  ExtensionUiSlotId,
} from "../ui/ExtensionSlotHost";
import { apiClient, configureApiClient } from "./api";
import { applyPersistedLocale, PREF_LOCALE, t } from "./i18n";
import { nativeBridge } from "./native";
import {
  applyProfileOverride,
  hasCustomProfileOverride,
  loadUserProfileOverrides,
  profileOverrideKey,
  resetUserProfileOverride,
  saveUserProfileOverride,
  userProfileOverrides,
} from "./profile";
import { resolveResourceDeepLink } from "./resourceDeepLink";
import { applyTypographyTheme, sanitizeTypographyPrefs } from "./typography";
import type {
  BootState,
  BotActivityEvent,
  BotAttentionDot,
  BotReplyDeltaEvent,
  BotStreamEvent,
  BotThinkingDeltaEvent,
  BotToolStepEvent,
  DesktopPrefs,
  EdgeEventEnvelope,
  LocalServerStatus,
  LocalUserProfileOverride,
  NotificationDot,
  NotificationItem,
  ServerProfile,
  SpaceItem,
  SystemEvent,
  UnifiedExtensionEntry,
  UserProfile,
  WorkbenchRoute,
} from "./types";
import {
  clearReconnectBannerTimer,
  sseConnectionState,
  updateConnectionState,
} from "./store/connection";
import {
  activeRoute,
  bumpNavigationGeneration,
  cleanupNavigationTimers,
  commandPaletteOpen,
  computeNodeState,
  navigate,
  navigationGeneration,
  pendingDeepLink,
  pendingPairLink,
  persistedWindowBounds,
  quickCaptureOpen,
  resetNavigationHistory,
  resolveCanonicalRoute,
  setPendingHighlightTarget,
  sidebarMode,
  toggleInspector,
  triggerDataRefresh,
  VALID_ROUTES,
  windowActive,
  windowFocused,
  windowMinimized,
  windowMode,
} from "./store/navigation";
import {
  activeRecording,
  activeThemePreset,
  appearanceMode,
  recordingSeconds,
  registerActiveLocalRun,
  setLocalRunProgress,
  typographyPrefs,
  unregisterActiveLocalRun,
} from "./store/theme";
import { cleanupToastTimer, pushToast } from "./store/toast";
import {
  DEEP_LINK_QUEUE_TTL_MS,
  PREF_APPEARANCE,
  PREF_ROUTE,
  PREF_SIDEBAR,
  PREF_SIDEBAR_MODE,
  PREF_SPACE,
  PREF_THEME_PRESET,
  PREF_TYPOGRAPHY,
  PREF_WINDOW_BOUNDS,
  type ConversationActivityInput,
  type OsNotificationRequest,
  type WindowBoundsRect,
} from "./store/types";

export {
  connectionState,
  showReconnectBanner,
  sseConnectionState,
  sseOffline,
  updateConnectionState,
} from "./store/connection";
export {
  activeEntry,
  activeRoute,
  activeRouteParams,
  bumpNavigationGeneration,
  canGoBack,
  canGoForward,
  clearPendingHighlightTarget,
  clearQuickCaptureDraft,
  commandPaletteOpen,
  computeNodeState,
  cycleSidebarMode,
  dataRefreshTick,
  effectiveSidebarCollapsed,
  effectiveSidebarMode,
  goBack,
  goForward,
  handleWindowBoundsChange,
  inspectorFullView,
  inspectorOpen,
  isNarrowWindow,
  navigate,
  navigationGeneration,
  newItemRequest,
  notificationsOpen,
  pendingDeepLink,
  pendingHighlightTarget,
  pendingPairLink,
  persistedWindowBounds,
  quickCaptureDraft,
  quickCaptureOpen,
  quitConfirmOpen,
  requestNewItem,
  requestThreadSwitch,
  resolveCanonicalRoute,
  setPendingHighlightTarget,
  setSidebarMode,
  sidebarCollapsed,
  sidebarMode,
  threadSwitchRequest,
  toggleInspector,
  toggleInspectorFullView,
  toggleSidebarCollapsed,
  triggerDataRefresh,
  windowActive,
  windowBounds,
  windowFocused,
  windowMinimized,
  windowMode,
  windowWidth,
  zenMode,
} from "./store/navigation";
export * from "./store/theme";
export {
  dismissToast,
  pushToast,
  toastManager,
  toastPaused,
  toastUndo,
  visibleToasts,
} from "./store/toast";
export {
  DEEP_LINK_QUEUE_TTL_MS,
  NARROW_WINDOW_BREAKPOINT,
  type ConnectionStatus,
  type ConversationActivityInput,
  type HighlightTarget,
  type OsNotificationRequest,
  type PendingDeepLinkEntry,
  type PendingPairLink,
  type QuickCaptureDraft,
  type StoreThemeSlug,
  type WindowBoundsRect,
} from "./store/types";

const DEFAULT_LOCAL_SERVER_NAMES = new Set(["", "我的本机", "Local Machine", "This Mac"]);
const DEFAULT_PERSONAL_SPACE_NAMES = new Set(["", "个人空间", "Personal Space"]);

function localizeServer(s: ServerProfile): ServerProfile {
  if (s.id === "local" && DEFAULT_LOCAL_SERVER_NAMES.has(s.name)) {
    return { ...s, name: t("common.localMachine") };
  }
  return s;
}

function localizeSpace(sp: SpaceItem): SpaceItem {
  if (sp.id === "default" && DEFAULT_PERSONAL_SPACE_NAMES.has(sp.name)) {
    return { ...sp, name: t("common.personalSpace") };
  }
  return sp;
}

function localizeUser(u: UserProfile): UserProfile {
  if (u.id === "local-owner" && DEFAULT_LOCAL_SERVER_NAMES.has(u.name)) {
    return { ...u, name: t("common.localMachine") };
  }
  return u;
}

/* ── Extension Slot Contributions ─────────────────────────────────────── */

/** Declarative ManifestV2 UI slot contributions rendered by `ExtensionSlotHost`. */
export const extensionSlotContributions = signal<ExtensionSlotContribution[]>([]);

const EXTENSION_SLOT_SET = new Set<string>([
  "home_widget",
  "sidebar_panel",
  "chat_toolbar",
  "detail_inspector",
  "settings_section",
  "command_palette",
]);

/** Converts enabled ManifestV2 extensions declaring `ui_slots` into safe declarative slot contributions. */
export function buildExtensionSlotContributions(
  entries: readonly UnifiedExtensionEntry[],
): ExtensionSlotContribution[] {
  const out: ExtensionSlotContribution[] = [];
  for (const entry of entries) {
    if (!entry.enabled || !Array.isArray(entry.ui_slots) || entry.ui_slots.length === 0) continue;
    const pluginId = entry.id;
    const pluginName = entry.name || entry.id;
    for (const rawSlot of entry.ui_slots) {
      if (!EXTENSION_SLOT_SET.has(rawSlot)) continue;
      const slot = rawSlot as ExtensionUiSlotId;
      if (slot === "command_palette" || slot === "chat_toolbar") {
        out.push({
          pluginId,
          pluginName,
          slot,
          node: {
            type: "action_bar",
            actions: [
              {
                id: `open-${pluginId}`,
                label: pluginName,
                actionType: "navigate",
                route: "plugins",
              },
            ],
          },
        });
      } else if (slot === "sidebar_panel") {
        out.push({
          pluginId,
          pluginName,
          slot,
          node: {
            type: "list",
            title: pluginName,
            items: [
              {
                id: `ext-${pluginId}`,
                title: pluginName,
                subtitle: entry.description || entry.driver,
                badge: entry.status === "connected" ? "ON" : undefined,
                action: {
                  id: `nav-${pluginId}`,
                  label: pluginName,
                  actionType: "navigate",
                  route: "plugins",
                },
              },
            ],
          },
        });
      } else {
        out.push({
          pluginId,
          pluginName,
          slot,
          node: {
            type: "card",
            title: pluginName,
            subtitle: entry.description || entry.driver,
            badge: entry.grade,
            children: [
              {
                type: "action_bar",
                actions: [
                  {
                    id: `inspect-${pluginId}`,
                    label: t("nav.plugins"),
                    actionType: "navigate",
                    route: "plugins",
                  },
                ],
              },
            ],
          },
        });
      }
    }
  }
  return out;
}

export async function syncExtensionSlotContributions(spaceId?: string): Promise<void> {
  if (!authToken()) return;
  const sid = spaceId || activeSpaceId();
  try {
    const res = await apiClient.getExtensionCatalog(sid);
    extensionSlotContributions.set(buildExtensionSlotContributions(res.entries ?? []));
  } catch {
    // keep existing slot contributions if extension catalog is unavailable
  }
}

export function setExtensionSlotContributions(items: ExtensionSlotContribution[]): void {
  extensionSlotContributions.set(items);
}

export function handleExtensionSlotAction(event: ExtensionSlotActionEvent): void {
  const { action } = event;
  if (action.actionType === "navigate" && action.route && VALID_ROUTES.has(action.route as WorkbenchRoute)) {
    navigate(action.route as WorkbenchRoute);
    return;
  }
  if (action.actionType === "command" && action.command) {
    if (action.command === "quick_capture") {
      quickCaptureOpen.set(true);
    } else if (action.command === "command_palette") {
      commandPaletteOpen.set(true);
    } else if (action.command === "toggle_inspector") {
      toggleInspector();
    } else {
      pushToast({ title: action.label, description: action.command, severity: "neutral" });
    }
  }
}

/* ── Boot, Servers, Auth & Workspace Signals ──────────────────────────── */

export const bootState = signal<BootState>("ready");
export const bootError = signal<string | null>(null);
export const localServerStatus = signal<LocalServerStatus>({
  phase: "stopped",
  url: null,
  dataDir: "",
  pgBinDir: null,
  bundledAvailable: false,
  error: null,
});

const rawServers = signal<ServerProfile[]>([
  {
    id: "local",
    name: "",
    origin: "http://127.0.0.1:8787",
    isLocal: true,
    hasToken: true,
    allowLocalCli: true,
    allowLocalLlm: true,
    allowComputeNode: true,
  },
]);
const localizedServers = computed<ServerProfile[]>(() => rawServers().map(localizeServer));
export const servers = Object.assign(() => localizedServers(), {
  set: (next: ServerProfile[]) => rawServers.set(next),
  update: (fn: (prev: ServerProfile[]) => ServerProfile[]) =>
    rawServers.update((prev) => fn(prev.map(localizeServer))),
});

export const activeServerId = signal<string>("local");
export const activeServer = computed<ServerProfile | null>(
  () => servers().find((s) => s.id === activeServerId()) ?? servers()[0] ?? null,
);
export const authToken = signal<string | null>(null);
export const backendConnected = computed<boolean>(() => Boolean(authToken()));

const rawCurrentUser = signal<UserProfile>({
  id: "local-owner",
  email: "local@fdbase.local",
  name: "",
});
const localizedCurrentUser = computed<UserProfile>(() => {
  const base = localizeUser(rawCurrentUser());
  const override = userProfileOverrides()[profileOverrideKey(activeServerId(), base.id)];
  return applyProfileOverride(base, override);
});
export const currentUser = Object.assign(() => localizedCurrentUser(), {
  set: (next: UserProfile) => rawCurrentUser.set(next),
  update: (fn: (prev: UserProfile) => UserProfile) =>
    rawCurrentUser.update((prev) => fn(localizeUser(prev))),
});

export const hasCustomCurrentProfile = computed<boolean>(() =>
  hasCustomProfileOverride(activeServerId(), rawCurrentUser().id),
);

export async function updateCurrentUserProfile(
  patch: Partial<LocalUserProfileOverride>,
): Promise<void> {
  await saveUserProfileOverride(activeServerId(), rawCurrentUser().id, patch);
}

export async function resetCurrentUserProfile(): Promise<void> {
  await resetUserProfileOverride(activeServerId(), rawCurrentUser().id);
}

const rawSpaces = signal<SpaceItem[]>([
  {
    id: "default",
    name: "",
    slug: "personal",
    enabled_plugins: [
      "core.workspace",
      "core.chat",
      "core.tables",
      "core.bots",
      "core.meetings",
      "core.workflows",
      "core.calendar",
    ],
  },
]);
const localizedSpaces = computed<SpaceItem[]>(() => rawSpaces().map(localizeSpace));
export const spaces = Object.assign(() => localizedSpaces(), {
  set: (next: SpaceItem[]) => rawSpaces.set(next),
  update: (fn: (prev: SpaceItem[]) => SpaceItem[]) =>
    rawSpaces.update((prev) => fn(prev.map(localizeSpace))),
});

export const activeSpaceId = signal<string>("default");
export const activeSpace = computed<SpaceItem>(
  () => spaces().find((s) => s.id === activeSpaceId()) ?? spaces()[0],
);

export function selectSpace(spaceId: string): void {
  bumpNavigationGeneration();
  activeSpaceId.set(spaceId);
  void Storage.setItem(PREF_SPACE, spaceId).catch(() => undefined);
  void nativeBridge.appStatePatch({ activeSpaceId: spaceId }).catch(() => undefined);
  restartSystemEventStream(spaceId);
  void syncPendingApprovals(spaceId);
  void syncExtensionSlotContributions(spaceId);
  triggerDataRefresh();
}

export async function createSpace(name: string): Promise<SpaceItem | null> {
  const trimmed = name.trim();
  if (!trimmed) return null;
  const created = await apiClient.createSpace({ name: trimmed });
  spaces.update((list) => (list.some((s) => s.id === created.id) ? list : [...list, created]));
  selectSpace(created.id);
  return created;
}

const CORE_PLUGIN_MODULES = new Set([
  "workspace",
  "chat",
  "kb",
  "tables",
  "bots",
  "meetings",
  "workflows",
  "calendar",
]);

function normalizePluginModuleId(pluginId: string): string {
  const trimmed = pluginId.trim();
  return trimmed.startsWith("core.") ? trimmed.slice(5) : trimmed;
}

function canonicalPluginId(pluginId: string): string {
  const trimmed = pluginId.trim();
  if (!trimmed) return "";
  if (trimmed.includes(".")) return trimmed;
  return CORE_PLUGIN_MODULES.has(trimmed) ? `core.${trimmed}` : trimmed;
}

/** Returns whether `pluginId` (e.g. `"core.workflows"` or `"workflows"`) is enabled in the active space. */
export function isSpacePluginEnabled(pluginId: string): boolean {
  const space = activeSpace();
  const enabled = space?.enabled_plugins;
  if (!Array.isArray(enabled)) return true;
  const targetModule = normalizePluginModuleId(pluginId);
  return enabled.some((id) => normalizePluginModuleId(id) === targetModule);
}

export function syncSpacePluginEnabled(spaceId: string, pluginId: string, enabled: boolean): void {
  const canonical = canonicalPluginId(pluginId);
  if (!spaceId || !canonical) return;
  const targetModule = normalizePluginModuleId(canonical);
  rawSpaces.update((list) =>
    list.map((sp) => {
      if (sp.id !== spaceId) return sp;
      const current = Array.isArray(sp.enabled_plugins) ? sp.enabled_plugins : [];
      const filtered = current.filter((id) => normalizePluginModuleId(id) !== targetModule);
      const nextPlugins = enabled ? [...filtered, canonical] : filtered;
      return { ...sp, enabled_plugins: nextPlugins };
    }),
  );
}

/* ── Notifications, Domain-Isolated Dots & Focus Unread State Machine ─── */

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

/* ── Edge Event Fan-Out & System SSE Stream ───────────────────────────── */

type EdgeListener = (ev: EdgeEventEnvelope) => void;
const edgeSubscribers = new Map<string, Set<EdgeListener>>();

type BotEventListener = (ev: BotStreamEvent) => void;
const botEventSubscribers = new Set<BotEventListener>();
let botEventSeq = 0;

/** Latest real-time Bot SSE event (`bot_reply_delta` / `bot_tool_step` / `bot_activity`). */
export const latestBotEvent = signal<(BotStreamEvent & { seq: number }) | null>(null);

/** Three Dots attention state keyed by bot ID or thread ID. */
export const botAttentionDots = signal<Record<string, BotAttentionDot>>({});

/** Domain-isolated dot for `bots` nav item derived from `botAttentionDots()`. */
export const botsNotificationDot = computed<NotificationDot>(() => {
  const dots = Object.values(botAttentionDots());
  if (dots.some((d) => d === "pending_approval")) return "needs-you";
  if (dots.some((d) => d === "failed")) return "failed";
  if (dots.some((d) => d === "unread")) return "unread";
  return "none";
});

const BOT_DOT_PRIORITY: Record<BotAttentionDot, number> = {
  none: 0,
  unread: 1,
  pending_approval: 2,
  failed: 3,
};

export function normalizeBotAttentionDot(raw?: string | null): BotAttentionDot {
  const val = String(raw ?? "").trim().toLowerCase();
  if (val === "failed" || val === "error") return "failed";
  if (val === "pending_approval" || val === "needs-you" || val === "needs_you") {
    return "pending_approval";
  }
  if (val === "unread") return "unread";
  return "none";
}

function mergeBotDot(current: BotAttentionDot | undefined, incoming: BotAttentionDot): BotAttentionDot {
  if (incoming === "none") return "none";
  const cur = current ?? "none";
  return BOT_DOT_PRIORITY[incoming] >= BOT_DOT_PRIORITY[cur] ? incoming : cur;
}

export function clearBotAttentionDot(botId?: string | null, threadId?: string | null): void {
  if (!botId && !threadId) return;
  botAttentionDots.update((prev) => {
    let changed = false;
    const next = { ...prev };
    if (botId && next[botId] && next[botId] !== "none") {
      delete next[botId];
      changed = true;
    }
    if (threadId && next[threadId] && next[threadId] !== "none") {
      delete next[threadId];
      changed = true;
    }
    return changed ? next : prev;
  });
}

export function subscribeBotEvent(listener: BotEventListener): () => void {
  botEventSubscribers.add(listener);
  return () => {
    botEventSubscribers.delete(listener);
  };
}

export function parseBotSystemEvent(ev: SystemEvent): BotStreamEvent | null {
  const raw = (ev.payload && typeof ev.payload === "object"
    ? ev.payload
    : (ev as unknown as Record<string, unknown>)) as Record<string, unknown>;
  const spaceId = String(raw.space_id ?? ev.space_id ?? "");

  if (ev.type === "bot_reply_delta") {
    const payload: BotReplyDeltaEvent = {
      space_id: spaceId,
      thread_id: String(raw.thread_id ?? ""),
      bot_id: String(raw.bot_id ?? ""),
      bot_slug: String(raw.bot_slug ?? ""),
      bot_name: String(raw.bot_name ?? raw.bot_slug ?? "AI 同事"),
      delta: String(raw.delta ?? ""),
      done: Boolean(raw.done),
    };
    if (!payload.thread_id || !payload.bot_id) return null;
    return { type: "bot_reply_delta", rev: ev.rev, payload };
  }

  if (ev.type === "bot_thinking_delta") {
    const roomId = String(raw.room_id ?? raw.thread_id ?? "");
    const payload: BotThinkingDeltaEvent = {
      space_id: spaceId,
      room_id: roomId,
      thread_id: roomId,
      bot_id: String(raw.bot_id ?? ""),
      message_id: raw.message_id ? String(raw.message_id) : undefined,
      bot_slug: raw.bot_slug ? String(raw.bot_slug) : undefined,
      bot_name: raw.bot_name ? String(raw.bot_name) : undefined,
      delta: String(raw.delta ?? raw.text ?? ""),
      done: Boolean(raw.done),
      elapsed_ms: typeof raw.elapsed_ms === "number" ? raw.elapsed_ms : undefined,
    };
    if (!roomId || !payload.bot_id) return null;
    return { type: "bot_thinking_delta", rev: ev.rev, payload };
  }

  if (ev.type === "bot_tool_step") {
    const payload: BotToolStepEvent = {
      space_id: spaceId,
      thread_id: String(raw.thread_id ?? ""),
      bot_id: String(raw.bot_id ?? ""),
      bot_slug: String(raw.bot_slug ?? ""),
      tool_name: String(raw.tool_name ?? "tool"),
      summary: String(raw.summary ?? raw.tool_name ?? ""),
      status: String(raw.status ?? "running"),
      approval_id: raw.approval_id ? String(raw.approval_id) : null,
    };
    if (!payload.thread_id) return null;
    return { type: "bot_tool_step", rev: ev.rev, payload };
  }

  if (ev.type === "bot_activity") {
    const payload: BotActivityEvent = {
      space_id: spaceId,
      thread_id: raw.thread_id ? String(raw.thread_id) : null,
      bot_id: raw.bot_id ? String(raw.bot_id) : null,
      action: String(raw.action ?? ""),
      summary: String(raw.summary ?? ""),
      attention_dot: raw.attention_dot ? normalizeBotAttentionDot(String(raw.attention_dot)) : "none",
    };
    return { type: "bot_activity", rev: ev.rev, payload };
  }

  return null;
}

export function dispatchBotStreamEvent(ev: BotStreamEvent): void {
  botEventSeq += 1;
  latestBotEvent.set({ ...ev, seq: botEventSeq });

  if (ev.type === "bot_activity") {
    const dot = normalizeBotAttentionDot(ev.payload.attention_dot);
    if (dot !== "none" && (ev.payload.bot_id || ev.payload.thread_id)) {
      botAttentionDots.update((prev) => {
        const next = { ...prev };
        if (ev.payload.bot_id) {
          next[ev.payload.bot_id] = mergeBotDot(prev[ev.payload.bot_id], dot);
        }
        if (ev.payload.thread_id) {
          next[ev.payload.thread_id] = mergeBotDot(prev[ev.payload.thread_id], dot);
        }
        return next;
      });
    }
  } else if (ev.type === "bot_tool_step" && (ev.payload.status === "pending_approval" || ev.payload.approval_id)) {
    botAttentionDots.update((prev) => {
      const next = { ...prev };
      if (ev.payload.bot_id) {
        next[ev.payload.bot_id] = mergeBotDot(prev[ev.payload.bot_id], "pending_approval");
      }
      if (ev.payload.thread_id) {
        next[ev.payload.thread_id] = mergeBotDot(prev[ev.payload.thread_id], "pending_approval");
      }
      return next;
    });
  }

  for (const fn of botEventSubscribers) {
    fn(ev);
  }
}

let stopSystemSse: ((() => void) & { reconnectNow?: () => void }) | null = null;
let resyncInFlight: Promise<void> | null = null;

export function reconnectSystemEventsNow(): void {
  if (stopSystemSse?.reconnectNow) {
    stopSystemSse.reconnectNow();
    return;
  }
  const spaceId = activeSpaceId();
  if (authToken() && spaceId) {
    restartSystemEventStream(spaceId);
  }
}

/**
 * Performs a seamless background full resync after `resync_required`.
 * Preserves existing UI state while fetching and swaps atomically via `batch()` once ready,
 * without tearing down the already-connected SSE stream.
 */
export async function resyncBootstrapInBackground(spaceId: string): Promise<void> {
  if (!authToken()) return;
  if (resyncInFlight) return resyncInFlight;
  const task = (async () => {
    try {
      const [boot, savedSpaceId] = await Promise.all([
        apiClient.getBootstrap(),
        Storage.getItem(PREF_SPACE).catch(() => null),
      ]);
      batch(() => {
        currentUser.set(boot.user);
        if (boot.spaces.length > 0) {
          spaces.set(boot.spaces);
          const currentId = activeSpaceId();
          const nextSpaceId = boot.spaces.some((sp) => sp.id === currentId)
            ? currentId
            : savedSpaceId && boot.spaces.some((sp) => sp.id === savedSpaceId)
              ? savedSpaceId
              : boot.default_space_id ?? boot.spaces[0].id;
          if (nextSpaceId !== currentId) {
            activeSpaceId.set(nextSpaceId);
          }
        }
        bootError.set(null);
      });
      await syncPendingApprovals(activeSpaceId() || spaceId);
      triggerDataRefresh();
    } catch {
      // Keep existing rendered state intact on transient resync failure.
    }
  })();
  resyncInFlight = task;
  try {
    await task;
  } finally {
    if (resyncInFlight === task) {
      resyncInFlight = null;
    }
  }
}

function restartSystemEventStream(spaceId: string): void {
  if (stopSystemSse) {
    stopSystemSse();
    stopSystemSse = null;
  }
  sseConnectionState.set("connecting");
  clearReconnectBannerTimer();
  if (!authToken() || !spaceId) return;
  stopSystemSse = apiClient.subscribeSystemEvents(
    spaceId,
    (ev) => {
      const botEv = parseBotSystemEvent(ev);
      if (botEv) {
        dispatchBotStreamEvent(botEv);
        return;
      }
      if (ev.type === "approval_created") {
        const approvalId = String(ev.payload?.approval_id ?? ev.payload?.id ?? "");
        const convId = ev.payload?.conversation_id ? String(ev.payload.conversation_id) : undefined;
        const title = String(ev.payload?.title ?? t("common.pendingApproval"));
        const body = String(ev.payload?.summary ?? "");
        const inAppId = pushNotification({
          approvalId: approvalId || undefined,
          title,
          body,
          severity: "needs-you",
          category: "approvals",
          route: "agent",
          params: convId ? { conversationId: convId } : {},
        });
        emitOsNotificationRequest({
          kind: "approval",
          requestId: approvalId || undefined,
          approvalId: approvalId || undefined,
          conversationId: convId,
          inAppNotificationId: inAppId ?? undefined,
          title,
          body,
          route: "agent",
          params: convId ? { conversationId: convId } : {},
        });
      } else if (ev.type === "approval_decided") {
        const approvalId = String(ev.payload?.approval_id ?? ev.payload?.id ?? "");
        if (approvalId) {
          clearApprovalNotification(approvalId);
        } else {
          void syncPendingApprovals(spaceId);
        }
      }
      if (
        ev.type === "approval_created" ||
        ev.type === "approval_decided" ||
        ev.type === "conversation_updated"
      ) {
        triggerDataRefresh();
      }
    },
    () => {
      void resyncBootstrapInBackground(spaceId);
    },
    {
      onConnectionStateChange: (state) => {
        sseConnectionState.set(state);
      },
      onStateChange: (st) => updateConnectionState(st),
    },
  );
}

export function subscribeEdgeEvent(eventType: string, listener: EdgeListener): () => void {
  let set = edgeSubscribers.get(eventType);
  if (!set) {
    set = new Set();
    edgeSubscribers.set(eventType, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
  };
}

function handleCoreEdgeEvent(ev: EdgeEventEnvelope): void {
  const payload = ev.payload ?? {};
  switch (ev.event_type) {
    case "audio.status": {
      const rec = Boolean(payload.recording);
      activeRecording.set(rec);
      if (typeof payload.durationSec === "number") {
        recordingSeconds.set(payload.durationSec);
      }
      break;
    }
    case "permission.requested": {
      const rawReqId = payload.requestId ? String(payload.requestId) : undefined;
      const reqId = rawReqId ? `local-perm:${rawReqId}` : undefined;
      const convId =
        typeof payload.conversationId === "string"
          ? payload.conversationId
          : typeof payload.threadId === "string"
            ? payload.threadId
            : undefined;
      const title = String(payload.title ?? t("common.agentPermissionRequest"));
      const body = String(payload.tool_name ?? payload.toolName ?? "");
      const inAppId = pushNotification({
        approvalId: reqId,
        title,
        body,
        severity: "needs-you",
        category: "approvals",
        route: "agent",
        params: convId ? { conversationId: convId } : {},
      });
      emitOsNotificationRequest({
        kind: "approval",
        requestId: rawReqId ?? reqId,
        approvalId: reqId,
        conversationId: convId,
        inAppNotificationId: inAppId ?? undefined,
        title,
        body,
        route: "agent",
        params: convId ? { conversationId: convId } : {},
      });
      break;
    }
    case "run.started": {
      const runId = typeof payload.runId === "string" ? payload.runId : typeof payload.run_id === "string" ? payload.run_id : "";
      if (runId) registerActiveLocalRun(runId);
      break;
    }
    case "run.progress": {
      const pct = typeof payload.progress === "number" ? payload.progress : null;
      if (pct !== null && Number.isFinite(pct)) {
        setLocalRunProgress(pct);
      }
      break;
    }
    case "run.completed":
    case "run.finished":
    case "run.failed":
    case "run.cancelled":
    case "run.stopped": {
      const runId = typeof payload.runId === "string" ? payload.runId : typeof payload.run_id === "string" ? payload.run_id : "";
      if (runId) unregisterActiveLocalRun(runId);
      const convId =
        typeof payload.conversationId === "string"
          ? payload.conversationId
          : typeof payload.threadId === "string"
            ? payload.threadId
            : "";
      if (convId && (ev.event_type === "run.completed" || ev.event_type === "run.finished" || ev.event_type === "run.failed")) {
        recordConversationActivity({
          conversationId: convId,
          title: typeof payload.title === "string" ? payload.title : t("common.unnamedConversation"),
          body: typeof payload.error === "string" ? payload.error : undefined,
          severity: ev.event_type === "run.failed" ? "failed" : "unread",
          route: "agent",
        });
      }
      break;
    }
    case "oidc_auth_result": {
      const ok = Boolean(payload.ok);
      const serverId = typeof payload.serverId === "string" ? payload.serverId : activeServerId();
      if (ok && serverId) {
        void (async () => {
          try {
            const [secret, srvList] = await Promise.all([
              nativeBridge.vaultGetSecret(`server:${serverId}:token`),
              nativeBridge.serversList().catch(() => servers()),
            ]);
            if (srvList.length > 0) {
              const hasLocal = srvList.some((s) => s.id === "local" || s.isLocal);
              servers.set(
                hasLocal
                  ? srvList.map((s) => (s.id === serverId ? { ...s, hasToken: true } : s))
                  : [
                      {
                        id: "local",
                        name: "",
                        origin: localServerStatus().url ?? "http://127.0.0.1:8787",
                        isLocal: true,
                        hasToken: true,
                        allowLocalCli: true,
                        allowLocalLlm: true,
                        allowComputeNode: true,
                      },
                      ...srvList.map((s) => (s.id === serverId ? { ...s, hasToken: true } : s)),
                    ],
              );
            }
            activeServerId.set(serverId);
            if (secret) {
              authToken.set(secret);
              bootError.set(null);
              await hydrateBootstrapData();
              pushToast({ title: t("onboarding.oidcSuccess"), severity: "success" });
            } else {
              bootError.set(t("onboarding.oidcFailed"));
              pushToast({ title: t("onboarding.oidcFailed"), severity: "danger" });
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            bootError.set(msg);
            pushToast({
              title: t("onboarding.oidcFailed"),
              description: msg,
              severity: "danger",
            });
          }
        })();
      } else {
        const detail =
          (typeof payload.rawDetail === "string" && payload.rawDetail) ||
          (typeof payload.errorCode === "string" && payload.errorCode) ||
          undefined;
        bootError.set(detail ?? t("onboarding.oidcFailed"));
        pushToast({
          title: t("onboarding.oidcFailed"),
          description: detail,
          severity: "warning",
        });
      }
      break;
    }
    case "meeting_detected": {
      // PIPL compliance: NEVER auto-start recording; surface a non-intrusive notification prompt only.
      const hasUnreadMeeting = notifications().some(
        (n) => !n.read && n.category === "meetings",
      );
      if (!hasUnreadMeeting) {
        const appName =
          typeof payload.appName === "string" && payload.appName
            ? payload.appName
            : typeof payload.title === "string" && payload.title
              ? payload.title
              : "";
        pushNotification({
          title: appName
            ? `${t("notif.meetingDetectedTitle")} · ${appName}`
            : t("notif.meetingDetectedTitle"),
          body: t("notif.meetingDetectedBody"),
          severity: "unread",
          category: "meetings",
          route: "settings",
          params: { settingsSection: "audio" },
        });
      }
      break;
    }
    case "local_server_state": {
      const prev = localServerStatus();
      const phase =
        payload.phase === "stopped" ||
        payload.phase === "starting" ||
        payload.phase === "running" ||
        payload.phase === "error"
          ? payload.phase
          : prev.phase;
      const url =
        typeof payload.url === "string"
          ? payload.url
          : typeof payload.baseUrl === "string"
            ? payload.baseUrl
            : payload.url === null
              ? null
              : prev.url;
      const errMsg =
        typeof payload.error === "string"
          ? payload.error
          : payload.error === null
            ? null
            : prev.error;
      localServerStatus.set({
        ...prev,
        phase,
        url,
        baseUrl: typeof payload.baseUrl === "string" ? payload.baseUrl : url,
        dataDir: typeof payload.dataDir === "string" ? payload.dataDir : prev.dataDir,
        pgBinDir:
          typeof payload.pgBinDir === "string" || payload.pgBinDir === null
            ? (payload.pgBinDir as string | null)
            : prev.pgBinDir,
        bundledAvailable:
          typeof payload.bundledAvailable === "boolean"
            ? payload.bundledAvailable
            : prev.bundledAvailable,
        error: errMsg,
      });
      if (phase === "running" && url) {
        updateLocalServerOrigin(url);
      } else if (phase === "error" && activeServer()?.isLocal) {
        bootError.set(errMsg ?? t("onboarding.localFailedTitle"));
        if (!authToken()) {
          bootState.set("local_failed");
        }
      }
      break;
    }
    case "compute_node_state": {
      const prev = computeNodeState();
      const caps = Array.isArray(payload.capabilities)
        ? (payload.capabilities as string[])
        : prev?.capabilities ?? [];
      const wsState = typeof payload.wsState === "string" ? payload.wsState : prev?.wsState;
      computeNodeState.set({
        bound: typeof payload.bound === "boolean" ? payload.bound : (prev?.bound ?? false),
        enabled: typeof payload.enabled === "boolean" ? payload.enabled : (prev?.enabled ?? false),
        connected:
          typeof payload.connected === "boolean"
            ? payload.connected
            : wsState === "connected"
              ? true
              : (prev?.connected ?? false),
        wsState,
        nodeSlug:
          typeof payload.nodeSlug === "string" || payload.nodeSlug === null
            ? (payload.nodeSlug as string | null)
            : prev?.nodeSlug,
        serverId:
          typeof payload.serverId === "string" || payload.serverId === null
            ? (payload.serverId as string | null)
            : prev?.serverId,
        capabilities: caps,
        activeJobs:
          typeof payload.activeJobs === "number"
            ? payload.activeJobs
            : typeof payload.activeSlots === "number"
              ? payload.activeSlots
              : (prev?.activeJobs ?? 0),
      });
      break;
    }
    default:
      break;
  }
}

export function dispatchEdgeEvent(ev: EdgeEventEnvelope): void {
  handleCoreEdgeEvent(ev);
  const exact = edgeSubscribers.get(ev.event_type);
  if (exact) {
    for (const fn of exact) fn(ev);
  }
  const wildcard = edgeSubscribers.get("*");
  if (wildcard) {
    for (const fn of wildcard) fn(ev);
  }
}

function applyResourceDeepLink(
  verdict: ReturnType<typeof nativeBridge.validateDeepLink>,
): void {
  const target = resolveResourceDeepLink(verdict);
  if (target.spaceRef) {
    const matchedSpace = spaces().find(
      (sp) => sp.slug === target.spaceRef || sp.id === target.spaceRef,
    );
    if (matchedSpace && matchedSpace.id !== activeSpaceId()) {
      selectSpace(matchedSpace.id);
    }
  }
  navigate(target.route, target.params);
  if (target.highlight) {
    setPendingHighlightTarget(target.highlight);
  }
}

/**
 * Flushes a cold-start queued resource deep link once `bootState() === "ready"`.
 * Drops stale entries if TTL (`15s`) elapsed or if the user manually navigated (`navigationGeneration` changed).
 */
export function flushPendingDeepLink(nowMs: number = Date.now()): boolean {
  const entry = pendingDeepLink();
  if (!entry) return false;
  if (bootState() !== "ready") return false;
  pendingDeepLink.set(null);

  if (nowMs - entry.queuedAt > DEEP_LINK_QUEUE_TTL_MS) {
    return false;
  }
  if (entry.generation !== navigationGeneration()) {
    return false;
  }

  try {
    const verdict = nativeBridge.validateDeepLink(entry.rawUri);
    if (!verdict.valid) return false;
    applyResourceDeepLink(verdict);
    return true;
  } catch {
    return false;
  }
}

/** Handles validated `fdb://` deep links (called by `main.tsx` and clickable `fdb://` links). */
export function openDeepLink(rawUri: string): void {
  let verdict;
  try {
    verdict = nativeBridge.validateDeepLink(rawUri);
  } catch (err) {
    pushToast({
      title: t("deeplink.blocked"),
      description: err instanceof Error ? err.message : String(err),
      severity: "warning",
    });
    return;
  }
  if (!verdict.valid) {
    pushToast({ title: t("deeplink.blocked"), description: verdict.error, severity: "warning" });
    return;
  }

  if (verdict.kind === "auth-callback") {
    const parsedCb =
      verdict.parsed?.kind === "auth-callback" ? verdict.parsed.authCallback : null;
    let origin = parsedCb?.origin ?? verdict.route ?? "";
    let code = parsedCb?.code ?? "";
    if (!origin || !code) {
      const qIdx = rawUri.indexOf("?");
      if (qIdx >= 0) {
        const qs = new URLSearchParams(rawUri.slice(qIdx + 1));
        origin = origin || qs.get("origin") || "";
        code = code || qs.get("code") || "";
      }
    }
    if (!origin || !code) {
      pushToast({ title: t("deeplink.blocked"), severity: "warning" });
      return;
    }
    void nativeBridge
      .oidcCompleteCallback(origin, code)
      .then((res) => {
        if (!res.ok) {
          pushToast({
            title: t("onboarding.oidcFailed"),
            description: res.rawDetail ?? res.errorCode ?? undefined,
            severity: "danger",
          });
        }
      })
      .catch((err) => {
        pushToast({
          title: t("onboarding.oidcFailed"),
          description: err instanceof Error ? err.message : String(err),
          severity: "danger",
        });
      });
    return;
  }

  if (verdict.kind === "pair") {
    const parsedPair = verdict.parsed?.kind === "pair" ? verdict.parsed.pair : null;
    let origin = parsedPair?.origin ?? verdict.route ?? "";
    let code = parsedPair?.code ?? null;
    let fingerprint = parsedPair?.fingerprint ?? null;
    if (!parsedPair) {
      const qIdx = rawUri.indexOf("?");
      if (qIdx >= 0) {
        const qs = new URLSearchParams(rawUri.slice(qIdx + 1));
        origin = origin || qs.get("origin") || "";
        code = code ?? qs.get("code");
        fingerprint = fingerprint ?? qs.get("fp");
      }
    }
    if (origin) {
      pendingPairLink.set({ origin, code, fingerprint });
    }
    if (bootState() === "ready") {
      navigate("settings", { settingsSection: "servers" });
    } else {
      bootState.set("onboarding");
    }
    return;
  }

  // Cold-start safety: queue resource deep links until workspace is ready and validate generation token
  if (bootState() !== "ready") {
    pendingDeepLink.set({
      rawUri,
      generation: navigationGeneration(),
      queuedAt: Date.now(),
    });
    return;
  }

  applyResourceDeepLink(verdict);
}

function updateLocalServerOrigin(url: string): void {
  servers.update((list) => {
    const hasLocal = list.some((s) => s.id === "local" || s.isLocal);
    if (!hasLocal) {
      return [
        {
          id: "local",
          name: "",
          origin: url,
          isLocal: true,
          hasToken: true,
          allowLocalCli: true,
          allowLocalLlm: true,
          allowComputeNode: true,
        },
        ...list,
      ];
    }
    return list.map((s) => (s.id === "local" || s.isLocal ? { ...s, origin: url } : s));
  });
}

async function restorePersistedPreferences(): Promise<DesktopPrefs> {
  try {
    const [
      prefs,
      savedAppearance,
      savedThemePreset,
      savedTypographyRaw,
      savedSidebarMode,
      savedSidebar,
      savedRoute,
      savedLocale,
      savedBoundsRaw,
      savedSpace,
    ] = await Promise.all([
      nativeBridge.appStateGet().catch((): DesktopPrefs => ({})),
      Storage.getItem(PREF_APPEARANCE).catch(() => null),
      Storage.getItem(PREF_THEME_PRESET).catch(() => null),
      Storage.getItem(PREF_TYPOGRAPHY).catch(() => null),
      Storage.getItem(PREF_SIDEBAR_MODE).catch(() => null),
      Storage.getItem(PREF_SIDEBAR).catch(() => null),
      Storage.getItem(PREF_ROUTE).catch(() => null),
      Storage.getItem(PREF_LOCALE).catch(() => null),
      Storage.getItem(PREF_WINDOW_BOUNDS).catch(() => null),
      Storage.getItem(PREF_SPACE).catch(() => null),
      loadUserProfileOverrides().catch(() => undefined),
    ]);
    const mode = prefs.appearanceMode ?? savedAppearance;
    if (mode === "light" || mode === "dark" || mode === "system") {
      appearanceMode.set(mode);
      setColorScheme(mode);
    }
    if (
      savedThemePreset === "tone-paper-light" ||
      savedThemePreset === "tone-obsidian-dark" ||
      savedThemePreset === "tone-slate-pro"
    ) {
      activeThemePreset.set(savedThemePreset);
    } else {
      activeThemePreset.set(
        appearanceMode() === "dark" ? "tone-obsidian-dark" : "tone-paper-light",
      );
    }
    let rawTypography: unknown = prefs.extra?.typography ?? prefs.typography ?? null;
    if (!rawTypography && savedTypographyRaw) {
      try {
        rawTypography = JSON.parse(savedTypographyRaw);
      } catch {
        rawTypography = null;
      }
    }
    const restoredTypography = sanitizeTypographyPrefs(rawTypography);
    typographyPrefs.set(restoredTypography);
    try {
      applyTypographyTheme(restoredTypography);
    } catch {
      // ignore in headless environments without theme host
    }
    applyPersistedLocale(prefs.locale ?? savedLocale);
    if (
      savedSidebarMode === "expanded" ||
      savedSidebarMode === "rail" ||
      savedSidebarMode === "hidden"
    ) {
      sidebarMode.set(savedSidebarMode);
    } else if (prefs.sidebarCollapsed === true || savedSidebar === "1") {
      sidebarMode.set("hidden");
    }
    const restoredSpace = savedSpace ?? prefs.activeSpaceId ?? null;
    if (restoredSpace) {
      activeSpaceId.set(restoredSpace);
    }
    if (savedBoundsRaw) {
      try {
        const parsed = JSON.parse(savedBoundsRaw) as Partial<WindowBoundsRect>;
        if (
          typeof parsed.width === "number" &&
          typeof parsed.height === "number" &&
          parsed.width >= 760 &&
          parsed.height >= 520
        ) {
          persistedWindowBounds.set({
            x: typeof parsed.x === "number" ? parsed.x : 0,
            y: typeof parsed.y === "number" ? parsed.y : 0,
            width: parsed.width,
            height: parsed.height,
          });
        }
      } catch {
        // ignore invalid saved bounds
      }
    }
    const route = prefs.activeRoute ?? savedRoute;
    if (route && VALID_ROUTES.has(route as WorkbenchRoute)) {
      const canonical = resolveCanonicalRoute(route as WorkbenchRoute, {});
      resetNavigationHistory(canonical);
    }
    return prefs;
  } catch {
    return {};
  }
}

export async function hydrateBootstrapData(): Promise<void> {
  if (!authToken()) return;
  try {
    const [boot, savedSpaceId] = await Promise.all([
      apiClient.getBootstrap(),
      Storage.getItem(PREF_SPACE).catch(() => null),
    ]);
    batch(() => {
      currentUser.set(boot.user);
      if (boot.spaces.length > 0) {
        spaces.set(boot.spaces);
        const preferredCandidate = savedSpaceId ?? activeSpaceId();
        const preferred =
          preferredCandidate && boot.spaces.some((sp) => sp.id === preferredCandidate)
            ? preferredCandidate
            : boot.default_space_id ?? boot.spaces[0].id;
        activeSpaceId.set(preferred);
      }
      bootState.set("ready");
      bootError.set(null);
    });
    restartSystemEventStream(activeSpaceId());
    void syncPendingApprovals(activeSpaceId());
    void syncExtensionSlotContributions(activeSpaceId());
    triggerDataRefresh();
    flushPendingDeepLink();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    bootError.set(msg);
    if (activeServer()?.isLocal) {
      bootState.set("local_failed");
    } else {
      bootState.set("onboarding");
    }
  }
}

/**
 * Configures API client, restores persisted preferences, starts `fdbase-native` event pump,
 * and auto-boots the embedded local `fdbase local` + PG17 runtime when available.
 */
export function initAppSession(): () => void {
  configureApiClient({
    getOrigin: () => {
      const srv = activeServer();
      if (srv?.isLocal && localServerStatus().url) {
        return localServerStatus().url!;
      }
      return srv?.origin ?? "http://127.0.0.1:8787";
    },
    getToken: () => authToken(),
    onUnauthorized: () => {
      authToken.set(null);
      if (activeServer()?.isLocal) {
        void nativeBridge
          .localServerExchangeSession()
          .then((sess) => {
            if (sess.token) {
              authToken.set(sess.token);
              void hydrateBootstrapData();
            } else {
              bootState.set("local_failed");
            }
          })
          .catch((err) => {
            bootError.set(err instanceof Error ? err.message : String(err));
            bootState.set("local_failed");
          });
      } else {
        bootState.set("onboarding");
      }
    },
  });

  let stopEdge: () => void = () => {};
  try {
    stopEdge = nativeBridge.onEvent((ev) => {
      dispatchEdgeEvent(ev);
    });
  } catch (err) {
    bootError.set(err instanceof Error ? err.message : String(err));
  }

  void (async () => {
    const prefs = await restorePersistedPreferences();
    await hydrateServersAndBootstrap(prefs.activeServerId ?? undefined);
  })();

  return () => {
    stopEdge();
    if (stopSystemSse) {
      stopSystemSse();
      stopSystemSse = null;
    }
    cleanupToastTimer();
    cleanupNavigationTimers();
  };
}

export async function hydrateServersAndBootstrap(preferredServerId?: string): Promise<void> {
  bootState.set("booting");
  bootError.set(null);
  try {
    const [srvList, initialLocal] = await Promise.all([
      nativeBridge.serversList(),
      nativeBridge.localServerStatus(),
    ]);

    let localStatus = initialLocal;
    localServerStatus.set(localStatus);

    if (srvList.length > 0) {
      const hasLocal = srvList.some((s) => s.id === "local" || s.isLocal);
      servers.set(
        hasLocal
          ? srvList
          : [
              {
                id: "local",
                name: "",
                origin: localStatus.url ?? "http://127.0.0.1:8787",
                isLocal: true,
                hasToken: true,
                allowLocalCli: true,
                allowLocalLlm: true,
                allowComputeNode: true,
              },
              ...srvList,
            ],
      );
    }

    const desiredId = preferredServerId ?? activeServerId();
    const targetServer = servers().find((s) => s.id === desiredId) ?? servers()[0];

    if (targetServer && !targetServer.isLocal) {
      activeServerId.set(targetServer.id);
      const secret = await nativeBridge
        .vaultGetSecret(`server:${targetServer.id}:token`)
        .catch(() => null);
      if (secret) {
        authToken.set(secret);
        await hydrateBootstrapData();
      } else {
        authToken.set(null);
        bootState.set("onboarding");
      }
      return;
    }

    // Auto-boot embedded local PG17 + fdbase local via single idempotent localServerEnsureReady
    if (localStatus.phase !== "running" && localStatus.bundledAvailable) {
      localServerStatus.set({ ...localStatus, phase: "starting" });
      try {
        const ensured = await nativeBridge.localServerEnsureReady({ readyTimeoutMs: 25000 });
        localStatus = ensured;
        localServerStatus.set(ensured);
        if (ensured.token) {
          authToken.set(ensured.token);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        localServerStatus.set({ ...localStatus, phase: "error", error: msg });
        bootError.set(msg);
        bootState.set("local_failed");
        return;
      }
    }

    if (localStatus.phase === "error") {
      bootError.set(localStatus.error ?? t("onboarding.localFailedTitle"));
      bootState.set("local_failed");
      return;
    }

    const liveUrl = localStatus.url ?? localStatus.baseUrl;
    if (localStatus.phase === "running" && liveUrl) {
      updateLocalServerOrigin(liveUrl);
      if (!authToken()) {
        try {
          const session = await nativeBridge.localServerExchangeSession();
          if (session.token) {
            authToken.set(session.token);
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          bootError.set(msg);
          bootState.set("local_failed");
          return;
        }
      }
    }

    if (authToken()) {
      await hydrateBootstrapData();
    } else if (localStatus.bundledAvailable) {
      bootError.set(localStatus.error ?? t("onboarding.localFailedTitle"));
      bootState.set("local_failed");
    } else {
      bootState.set("onboarding");
    }
  } catch (err) {
    bootError.set(err instanceof Error ? err.message : String(err));
    bootState.set("local_failed");
  }
}

export async function switchServer(serverId: string): Promise<void> {
  const target = servers().find((s) => s.id === serverId);
  if (!target) return;
  activeServerId.set(serverId);
  void nativeBridge.appStatePatch({ activeServerId: serverId }).catch(() => undefined);
  if (target.isLocal) {
    bootState.set("booting");
    bootError.set(null);
    try {
      const ensured = await nativeBridge.localServerEnsureReady({ readyTimeoutMs: 25000 });
      localServerStatus.set(ensured);
      const liveUrl = ensured.url ?? ensured.baseUrl;
      if (liveUrl) updateLocalServerOrigin(liveUrl);
      if (ensured.token) {
        authToken.set(ensured.token);
      } else {
        const session = await nativeBridge.localServerExchangeSession();
        if (session.token) authToken.set(session.token);
      }
      await hydrateBootstrapData();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      bootError.set(msg);
      bootState.set("local_failed");
    }
    return;
  }

  const secret = await nativeBridge.vaultGetSecret(`server:${serverId}:token`);
  authToken.set(secret);
  if (secret) {
    await hydrateBootstrapData();
  } else {
    bootState.set("onboarding");
  }
}

export async function disconnectRemoteServer(): Promise<void> {
  const srv = activeServer();
  if (!srv || srv.isLocal) return;

  const maybeLogout = (apiClient as unknown as { logout?: () => Promise<unknown> }).logout;
  if (typeof maybeLogout === "function") {
    await maybeLogout().catch(() => undefined);
  }

  await nativeBridge.vaultDeleteSecret(`server:${srv.id}:token`).catch(() => undefined);

  if (stopSystemSse) {
    stopSystemSse();
    stopSystemSse = null;
  }

  rawServers.update((list) =>
    list.map((s) => (s.id === srv.id ? { ...s, hasToken: false } : s)),
  );
  authToken.set(null);

  const localSrv = servers().find((s) => s.id === "local" || s.isLocal);
  if (localSrv) {
    await switchServer(localSrv.id);
  } else {
    bootState.set("onboarding");
  }

  pushToast({
    title: t("account.signedOutToast"),
    description: t("account.signedOutDesc"),
    severity: "neutral",
  });
}

/**
 * Closes open SSE streams, stops the bundled local server + PG17, and shuts down
 * all in-process `fdbase-native` subsystems cleanly before app exit.
 * Bounded to 3s so quitting the desktop window never hangs.
 */
export async function prepareAppShutdown(): Promise<void> {
  if (stopSystemSse) {
    stopSystemSse();
    stopSystemSse = null;
  }
  await Promise.race([
    (async () => {
      await nativeBridge.localServerStop().catch(() => undefined);
      await nativeBridge.shutdown().catch(() => undefined);
    })(),
    new Promise<void>((resolve) => setTimeout(resolve, 3000)),
  ]);
}
