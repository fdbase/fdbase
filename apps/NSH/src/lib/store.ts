/**
 * Centralized reactive app state for FDBase NSH Desktop.
 * - Auto-boots bundled local `fdbase local` + PG17 on launch and binds its dynamic loopback URL.
 * - Persists non-secret UI preferences (`route`, `space`, `appearance`, `sidebar`) via NSH `Storage`.
 * - Subscribes to both zero-IPC `fdbase-native` EdgeEvents and `/api/v1/events/stream` SSE.
 * - Tracks window lifecycle, non-destructive narrow-screen yielding, connectionState reconnect micro-bar,
 *   domain-isolated sidebar attention dots, active run quit guard, and generation-safe cold-start deep links.
 */
import { batch, computed, setColorScheme, signal, Storage } from "nsh";
import { ToastManager } from "nsh/base";
import type {
  ExtensionSlotActionEvent,
  ExtensionSlotContribution,
  ExtensionUiSlotId,
} from "../ui/ExtensionSlotHost";
import { animateLayout } from "../ui/motion";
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
import {
  applyTypographyTheme,
  DEFAULT_TYPOGRAPHY,
  sanitizeTypographyPrefs,
  type TypographyPrefs,
} from "./typography";
import type {
  AppearanceMode,
  BootState,
  BotActivityEvent,
  BotAttentionDot,
  BotReplyDeltaEvent,
  BotStreamEvent,
  BotThinkingDeltaEvent,
  BotToolStepEvent,
  ComputeNodeStatus,
  ConnectionStatus,
  DesktopPrefs,
  EdgeEventEnvelope,
  LocalServerStatus,
  LocalUserProfileOverride,
  NotificationDot,
  NotificationItem,
  PendingDeepLink,
  QuickCaptureMode,
  RouteParams,
  ServerProfile,
  SidebarMode,
  SpaceItem,
  SystemEvent,
  ToastRecord,
  UnifiedExtensionEntry,
  UserProfile,
  WorkbenchRoute,
} from "./types";

interface HistoryEntry {
  route: WorkbenchRoute;
  params: RouteParams;
}

export interface PendingPairLink {
  origin: string;
  code?: string | null;
  fingerprint?: string | null;
}

export interface QuickCaptureDraft {
  mode: QuickCaptureMode;
  title: string;
  body: string;
}

export type DesktopNotificationHookEvent =
  | {
      kind: "approval";
      requestId: string;
      title: string;
      body?: string;
      conversationId?: string;
    }
  | {
      kind: "run_completed" | "run_failed";
      conversationId: string;
      title?: string;
      body?: string;
    };

const PREF_APPEARANCE = "fdbase.pref.appearance";
const PREF_THEME_PRESET = "fdbase.pref.themePreset";
const PREF_TYPOGRAPHY = "fdbase.pref.typography";
const PREF_SIDEBAR = "fdbase.pref.sidebarCollapsed";
const PREF_SIDEBAR_MODE = "fdbase.pref.sidebarMode";
const PREF_SPACE = "fdbase.pref.activeSpaceId";
const PREF_ROUTE = "fdbase.pref.activeRoute";

export const PENDING_DEEP_LINK_TTL_MS = 15_000;
const RECONNECT_BANNER_DELAY_MS = 1_500;
const TARGET_HIGHLIGHT_MS = 2_400;

const VALID_ROUTES = new Set<WorkbenchRoute>([
  "home",
  "workspace",
  "pages",
  "tables",
  "files",
  "memory",
  "agent",
  "bots",
  "meetings",
  "approvals",
  "plugins",
  "settings",
]);

/** Maps legacy parallel routes (`pages`/`tables`/`files`) into the unified `workspace` route. */
export function resolveCanonicalRoute(
  route: WorkbenchRoute,
  params: RouteParams = {},
): { route: WorkbenchRoute; params: RouteParams } {
  if (route === "pages") {
    return {
      route: "workspace",
      params: { ...params, workspaceKind: params.workspaceKind ?? "page" },
    };
  }
  if (route === "tables") {
    return {
      route: "workspace",
      params: { ...params, workspaceKind: params.workspaceKind ?? "table" },
    };
  }
  if (route === "files") {
    return {
      route: "workspace",
      params: { ...params, workspaceKind: params.workspaceKind ?? "file" },
    };
  }
  return { route, params };
}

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

/* ── Navigation & Shell Chrome Signals ────────────────────────────────── */

const historyStack = signal<HistoryEntry[]>([{ route: "home", params: {} }]);
const historyIndex = signal<number>(0);

/** Monotonic generation bumped on every user navigation so stale cold-start deep links cannot hijack navigation. */
export const navigationGeneration = signal<number>(0);

/** Pending cold-start resource deep link (valid for 15s and only if `navigationGeneration` did not advance). */
export const pendingDeepLink = signal<PendingDeepLink | null>(null);

export const activeEntry = computed<HistoryEntry>(
  () => historyStack()[historyIndex()] ?? { route: "home", params: {} },
);
export const activeRoute = computed<WorkbenchRoute>(() => activeEntry().route);
export const activeRouteParams = computed<RouteParams>(() => activeEntry().params);
export const canGoBack = computed<boolean>(() => historyIndex() > 0);
export const canGoForward = computed<boolean>(() => historyIndex() < historyStack().length - 1);

export const zenMode = signal<boolean>(false);

/** Persisted user preference for sidebar mode (`expanded` | `rail` | `hidden`). */
export const sidebarMode = signal<SidebarMode>("expanded");

/** Window lifecycle & responsive breakpoints (ZC-17 / ZC-31). */
export const windowActive = signal<boolean>(true);
export const windowMinimized = signal<boolean>(false);
export const windowSize = signal<{ width: number; height: number }>({ width: 1360, height: 860 });

/** Narrow-screen responsive yielding (<960px yields expanded sidebar to rail; <820px compacts secondary panes). */
export const narrowScreenRailActive = computed<boolean>(() => windowSize().width < 960);
export const narrowScreenCompactSecondary = computed<boolean>(() => windowSize().width < 820);

/**
 * Effective sidebar mode rendered by the shell.
 * Non-destructively yields `expanded` -> `rail` below 960px without mutating persisted `sidebarMode`.
 */
export const effectiveSidebarMode = computed<SidebarMode>(() => {
  const saved = sidebarMode();
  if (saved === "hidden") return "hidden";
  if (narrowScreenRailActive() && saved === "expanded") return "rail";
  return saved;
});

export const sidebarCollapsed = computed<boolean>(() => effectiveSidebarMode() === "hidden");

export function setWindowBounds(width: number, height: number): void {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return;
  const prev = windowSize();
  if (prev.width === width && prev.height === height) return;
  windowSize.set({ width, height });
}

export function setWindowFocused(focused: boolean): void {
  windowActive.set(Boolean(focused));
  // Focus unread invariant (ZC-17): returning focus NEVER auto-clears `needs-you` approval notifications.
}

export function setWindowMode(mode: string): void {
  windowMinimized.set(mode === "minimized");
  if (mode === "minimized") {
    windowActive.set(false);
  }
}

export const inspectorOpen = signal<boolean>(false);
export const commandPaletteOpen = signal<boolean>(false);
export const quickCaptureOpen = signal<boolean>(false);
export const notificationsOpen = signal<boolean>(false);
export const quitConfirmOpen = signal<boolean>(false);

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

/** ZC-08: QuickCapture draft preserved across accidental close; cleared only on successful submit or explicit reset. */
export const quickCaptureDraft = signal<QuickCaptureDraft>({
  mode: "note",
  title: "",
  body: "",
});

export function clearQuickCaptureDraft(): void {
  quickCaptureDraft.set({
    mode: quickCaptureDraft().mode,
    title: "",
    body: "",
  });
}

/** ZC-33: Transient target highlight ID when jumping from an OS notification or deep link. */
export const highlightedTargetId = signal<string | null>(null);
let highlightTimer: ReturnType<typeof setTimeout> | null = null;

export function triggerTargetHighlight(id?: string | null): void {
  if (highlightTimer) {
    clearTimeout(highlightTimer);
    highlightTimer = null;
  }
  const clean = id?.trim() || null;
  highlightedTargetId.set(clean);
  if (clean) {
    highlightTimer = setTimeout(() => {
      highlightedTargetId.set(null);
      highlightTimer = null;
    }, TARGET_HIGHLIGHT_MS);
  }
}

/** Pending `fdb://pair` payload received via deep link for onboarding/settings pre-fill. */
export const pendingPairLink = signal<PendingPairLink | null>(null);

/** Live compute node status pushed by `compute_node_state` EdgeEvents. */
export const computeNodeState = signal<ComputeNodeStatus | null>(null);

/** Monotonic counter bumped whenever backend data should refresh (e.g. after boot or SSE resync). */
export const dataRefreshTick = signal<number>(0);

export function triggerDataRefresh(): void {
  dataRefreshTick.update((n) => n + 1);
}

/** Contextual `⌘N` signal observed by active views to open their primary creation flow. */
export const newItemRequest = signal<{ route: WorkbenchRoute; seq: number }>({
  route: "home",
  seq: 0,
});

export function requestNewItem(route: WorkbenchRoute = activeRoute()): void {
  newItemRequest.update((prev) => ({ route, seq: prev.seq + 1 }));
}

export function toggleInspector(): void {
  animateLayout(200);
  inspectorOpen.update((v) => !v);
}

export function navigate(
  route: WorkbenchRoute,
  params: RouteParams = {},
  opts?: { internal?: boolean },
): void {
  const canonical = resolveCanonicalRoute(route, params);
  batch(() => {
    if (!opts?.internal) {
      navigationGeneration.update((g) => g + 1);
    }
    const stack = historyStack().slice(0, historyIndex() + 1);
    const current = stack[stack.length - 1];
    if (
      current &&
      current.route === canonical.route &&
      JSON.stringify(current.params) === JSON.stringify(canonical.params)
    ) {
      return;
    }
    const nextStack = [...stack, canonical].slice(-64);
    historyStack.set(nextStack);
    historyIndex.set(nextStack.length - 1);
  });
  if (canonical.params.highlightId) {
    triggerTargetHighlight(canonical.params.highlightId);
  }
  void Storage.setItem(PREF_ROUTE, canonical.route).catch(() => undefined);
  void nativeBridge.appStatePatch({ activeRoute: canonical.route }).catch(() => undefined);
}

export function goBack(): void {
  if (historyIndex() > 0) {
    batch(() => {
      navigationGeneration.update((g) => g + 1);
      historyIndex.update((i) => i - 1);
    });
  }
}

export function goForward(): void {
  if (historyIndex() < historyStack().length - 1) {
    batch(() => {
      navigationGeneration.update((g) => g + 1);
      historyIndex.update((i) => i + 1);
    });
  }
}

const SIDEBAR_CYCLE: Record<SidebarMode, SidebarMode> = {
  expanded: "rail",
  rail: "hidden",
  hidden: "expanded",
};

export function setSidebarMode(next: SidebarMode): void {
  if (sidebarMode() === next) return;
  animateLayout(180);
  sidebarMode.set(next);
  const isHidden = next === "hidden";
  void Storage.setItem(PREF_SIDEBAR_MODE, next).catch(() => undefined);
  void Storage.setItem(PREF_SIDEBAR, isHidden ? "1" : "0").catch(() => undefined);
  void nativeBridge.appStatePatch({ sidebarCollapsed: isHidden }).catch(() => undefined);
}

export function cycleSidebarMode(): void {
  setSidebarMode(SIDEBAR_CYCLE[sidebarMode()]);
}

export function toggleSidebarCollapsed(): void {
  cycleSidebarMode();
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
      "core.kb",
      "core.tables",
      "core.bots",
      "core.meetings",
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

/* ── Appearance, Recording, Active Runs & Notifications ("Three Dots") ── */

export const appearanceMode = signal<AppearanceMode>("system");

export function setAppearanceMode(mode: AppearanceMode): void {
  appearanceMode.set(mode);
  setColorScheme(mode);
  void Storage.setItem(PREF_APPEARANCE, mode).catch(() => undefined);
  void nativeBridge.appStatePatch({ appearanceMode: mode }).catch(() => undefined);
}

export type StoreThemeSlug = "tone-paper-light" | "tone-obsidian-dark" | "tone-slate-pro";

export const activeThemePreset = signal<StoreThemeSlug>("tone-paper-light");

export function applyStoreTheme(slug: StoreThemeSlug): void {
  activeThemePreset.set(slug);
  setAppearanceMode(slug === "tone-obsidian-dark" ? "dark" : "light");
  void Storage.setItem(PREF_THEME_PRESET, slug).catch(() => undefined);
}

export const typographyPrefs = signal<TypographyPrefs>({ ...DEFAULT_TYPOGRAPHY });

export function setTypographyPrefs(patch: Partial<TypographyPrefs>): void {
  const next = sanitizeTypographyPrefs({ ...typographyPrefs(), ...patch });
  typographyPrefs.set(next);
  try {
    applyTypographyTheme(next);
  } catch {
    // ignore in headless environments without theme host
  }
  void Storage.setItem(PREF_TYPOGRAPHY, JSON.stringify(next)).catch(() => undefined);
  void nativeBridge
    .appStatePatch({ typography: next as unknown as Record<string, unknown> })
    .catch(() => undefined);
}

export function resetTypographyPrefs(): void {
  setTypographyPrefs(DEFAULT_TYPOGRAPHY);
}

export const activeRecording = signal<boolean>(false);
export const recordingSeconds = signal<number>(0);

/** ZC-17 / ZC-33: Active background/streaming Agent or Bot run tracking for Quit Guard & Window.progress. */
export const activeRunCount = signal<number>(0);
export const activeRunProgress = signal<number | null>(null);

export const hasActiveWorkForQuitGuard = computed<boolean>(
  () => activeRecording() || activeRunCount() > 0,
);

export function setActiveRunCount(count: number): void {
  activeRunCount.set(Math.max(0, Math.floor(count)));
}

export function beginActiveRun(): () => void {
  activeRunCount.update((n) => n + 1);
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    activeRunCount.update((n) => Math.max(0, n - 1));
  };
}

export const notifications = signal<NotificationItem[]>([]);

function highestDotSeverity(items: NotificationItem[]): NotificationDot {
  if (items.some((n) => n.severity === "needs-you")) return "needs-you";
  if (items.some((n) => n.severity === "failed")) return "failed";
  if (items.length > 0) return "unread";
  return "none";
}

export const notificationDot = computed<NotificationDot>(() => {
  const unread = notifications().filter((n) => !n.read);
  return highestDotSeverity(unread);
});

export const pendingApprovalItems = computed<NotificationItem[]>(() =>
  notifications().filter((n) => !n.read && n.category === "approvals"),
);

export const pendingApprovalsCount = computed<number>(() => pendingApprovalItems().length);

/** ZC-08: Domain-isolated sidebar dot for Agent (`approvals` / `agent` only). */
export const agentAttentionDot = computed<NotificationDot>(() => {
  const unread = notifications().filter(
    (n) => !n.read && (n.category === "approvals" || n.category === "agent"),
  );
  return highestDotSeverity(unread);
});

/** ZC-08: Domain-isolated sidebar dot for Settings (`meetings` / `watch_folder` only). */
export const settingsAttentionDot = computed<NotificationDot>(() => {
  const unread = notifications().filter(
    (n) => !n.read && (n.category === "meetings" || n.category === "watch_folder"),
  );
  return highestDotSeverity(unread);
});

const desktopNotificationListeners = new Set<(ev: DesktopNotificationHookEvent) => void>();

export function subscribeDesktopNotificationEvents(
  listener: (ev: DesktopNotificationHookEvent) => void,
): () => void {
  desktopNotificationListeners.add(listener);
  return () => {
    desktopNotificationListeners.delete(listener);
  };
}

export function emitDesktopNotificationEvent(ev: DesktopNotificationHookEvent): void {
  for (const fn of desktopNotificationListeners) {
    fn(ev);
  }
}

export function pushNotification(item: Omit<NotificationItem, "id" | "read" | "createdAt">): void {
  if (item.approvalId) {
    const exists = notifications().some(
      (n) => !n.read && n.category === "approvals" && n.approvalId === item.approvalId,
    );
    if (exists) return;
  }
  const next: NotificationItem = {
    ...item,
    id: `ntf-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    read: false,
    createdAt: new Date().toISOString(),
  };
  notifications.update((list) => [next, ...list].slice(0, 60));
  if (next.category === "approvals") {
    emitDesktopNotificationEvent({
      kind: "approval",
      requestId: next.approvalId ?? next.id,
      title: next.title,
      body: next.body,
      conversationId: next.params?.conversationId,
    });
  }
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
      // Remove stale server approval items that are no longer pending; keep local permission prompts (no server match) intact if prefixed with local-perm:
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
): void {
  const pendingIds = new Set(pendingItems.map((p) => p.id));
  notifications.update((list) => {
    const kept = list.filter((n) => {
      if (n.category !== "approvals" || !n.approvalId) return true;
      if (n.approvalId.startsWith("local-perm:")) return true;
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

/* ── Headless ToastManager Integration (100ms tick, paused when unfocused) ── */

export const toastManager = new ToastManager();
const toastActions = new Map<string, () => void>();
export const visibleToasts = signal<
  { id: string; record: ToastRecord; status: "starting" | "present" | "ending" }[]
>([]);
export const toastPaused = signal<boolean>(false);

let toastTickTimer: ReturnType<typeof setInterval> | null = null;

function syncToasts(): void {
  const entries = toastManager.visible(4);
  const activeIds = new Set(toastManager.entries().map((e) => e.id));
  for (const key of toastActions.keys()) {
    if (!activeIds.has(key)) toastActions.delete(key);
  }
  visibleToasts.set(
    entries.map((e) => {
      const serialized = e.value as ToastRecord;
      const onAction = toastActions.get(e.id);
      return {
        id: e.id,
        record: onAction ? { ...serialized, onAction } : serialized,
        status: e.status as "starting" | "present" | "ending",
      };
    }),
  );
  if (toastManager.isEmpty() && toastTickTimer) {
    clearInterval(toastTickTimer);
    toastTickTimer = null;
  }
}

function ensureToastTimer(): void {
  if (toastTickTimer) return;
  toastTickTimer = setInterval(() => {
    toastManager.advance(toastPaused() || !windowActive());
    syncToasts();
  }, 100);
}

export function pushToast(record: Omit<ToastRecord, "id"> & { id?: string }): string {
  const id = record.id ?? `toast-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  if (record.onAction) {
    toastActions.set(id, record.onAction);
  }
  const { onAction: _fn, ...serializable } = record;
  toastManager.push(id, { ...serializable, id }, { timeout: record.timeout ?? 4200 });
  syncToasts();
  ensureToastTimer();
  return id;
}

export function dismissToast(id: string): void {
  toastActions.delete(id);
  toastManager.dismiss(id);
  syncToasts();
}

export function toastUndo(title: string, onUndo: () => void, description?: string): string {
  return pushToast({
    title,
    description,
    severity: "neutral",
    actionLabel: t("common.undo"),
    onAction: onUndo,
    timeout: 6000,
  });
}

/* ── Edge Event Fan-Out & System SSE Stream (+ ZC-29 Connection State) ── */

export const connectionState = signal<ConnectionStatus>({
  state: "connected",
  attempt: 0,
  sinceMs: null,
  lastError: null,
});

/** ZC-29: Shown when SSE has >=1 consecutive failure or stays disconnected >1.5s; auto-hides on recovery. */
export const showReconnectBanner = signal<boolean>(false);
let reconnectBannerTimer: ReturnType<typeof setTimeout> | null = null;

function clearReconnectBannerTimer(): void {
  if (reconnectBannerTimer) {
    clearTimeout(reconnectBannerTimer);
    reconnectBannerTimer = null;
  }
}

export function updateConnectionState(next: {
  status: "connecting" | "connected" | "reconnecting" | "offline";
  consecutiveFailures: number;
  lastError?: string | null;
}): void {
  const prev = connectionState();
  const now = Date.now();
  if (next.status === "connected") {
    clearReconnectBannerTimer();
    connectionState.set({
      state: "connected",
      attempt: 0,
      sinceMs: null,
      lastError: null,
    });
    showReconnectBanner.set(false);
    return;
  }

  const mappedState = next.status === "offline" ? "offline" : "reconnecting";
  const sinceMs = prev.sinceMs ?? now;
  connectionState.set({
    state: mappedState,
    attempt: next.consecutiveFailures,
    sinceMs,
    lastError: next.lastError ?? null,
  });

  if (next.consecutiveFailures >= 1 || now - sinceMs >= RECONNECT_BANNER_DELAY_MS) {
    clearReconnectBannerTimer();
    showReconnectBanner.set(true);
  } else if (!reconnectBannerTimer) {
    reconnectBannerTimer = setTimeout(() => {
      reconnectBannerTimer = null;
      if (connectionState().state !== "connected") {
        showReconnectBanner.set(true);
      }
    }, RECONNECT_BANNER_DELAY_MS);
  }
}

type EdgeListener = (ev: EdgeEventEnvelope) => void;
const edgeSubscribers = new Map<string, Set<EdgeListener>>();

type BotEventListener = (ev: BotStreamEvent) => void;
const botEventSubscribers = new Set<BotEventListener>();
let botEventSeq = 0;

/** Latest real-time Bot SSE event (`bot_reply_delta` / `bot_tool_step` / `bot_activity`). */
export const latestBotEvent = signal<(BotStreamEvent & { seq: number }) | null>(null);

/** Three Dots attention state keyed by bot ID or thread ID. */
export const botAttentionDots = signal<Record<string, BotAttentionDot>>({});

/** ZC-08: Domain-isolated sidebar dot for Bots (`botAttentionDots` only). */
export const botsAttentionDot = computed<NotificationDot>(() => {
  const values = Object.values(botAttentionDots());
  if (values.includes("pending_approval")) return "needs-you";
  if (values.includes("failed")) return "failed";
  if (values.includes("unread")) return "unread";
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

function restartSystemEventStream(spaceId: string): void {
  if (stopSystemSse) {
    stopSystemSse();
    stopSystemSse = null;
  }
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
        pushNotification({
          approvalId: approvalId || undefined,
          title: String(ev.payload?.title ?? t("common.pendingApproval")),
          body: String(ev.payload?.summary ?? ""),
          severity: "needs-you",
          category: "approvals",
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
      } else if (ev.type === "conversation_updated") {
        const convId = String(ev.payload?.conversation_id ?? ev.payload?.id ?? "");
        const runStatus = String(ev.payload?.status ?? ev.payload?.run_status ?? "").toLowerCase();
        if (convId && (runStatus === "completed" || runStatus === "done")) {
          emitDesktopNotificationEvent({
            kind: "run_completed",
            conversationId: convId,
            title: ev.payload?.title ? String(ev.payload.title) : undefined,
            body: ev.payload?.summary ? String(ev.payload.summary) : undefined,
          });
        } else if (convId && (runStatus === "failed" || runStatus === "error")) {
          emitDesktopNotificationEvent({
            kind: "run_failed",
            conversationId: convId,
            title: ev.payload?.title ? String(ev.payload.title) : undefined,
            body: ev.payload?.error ? String(ev.payload.error) : undefined,
          });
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
      void hydrateBootstrapData();
    },
    {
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
      const reqId = payload.requestId ? `local-perm:${String(payload.requestId)}` : undefined;
      pushNotification({
        approvalId: reqId,
        title: String(payload.title ?? t("common.agentPermissionRequest")),
        body: String(payload.tool_name ?? payload.toolName ?? ""),
        severity: "needs-you",
        category: "approvals",
        route: "agent",
      });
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

/** Flushes a queued cold-start deep link once `bootState === "ready"` if within 15s and generation unchanged. */
export function flushPendingDeepLink(nowMs: number = Date.now()): boolean {
  const pending = pendingDeepLink();
  if (!pending) return false;
  pendingDeepLink.set(null);
  if (bootState() !== "ready") return false;
  if (nowMs - pending.enqueuedAt > PENDING_DEEP_LINK_TTL_MS) return false;
  if (pending.generation !== navigationGeneration()) return false;
  openDeepLink(pending.rawUri, { fromPending: true });
  return true;
}

/** Handles validated `fdb://` deep links (called by `main.tsx` and clickable `fdb://` links). */
export function openDeepLink(
  rawUri: string,
  opts?: { fromPending?: boolean; nowMs?: number },
): void {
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

  // ZC-27: Queue resource deep links during cold-start until bootState === "ready".
  if (bootState() !== "ready" && !opts?.fromPending) {
    pendingDeepLink.set({
      rawUri,
      enqueuedAt: opts?.nowMs ?? Date.now(),
      generation: navigationGeneration(),
    });
    return;
  }

  const res = verdict.parsed?.kind === "resource" ? verdict.parsed.resource : null;
  const route = verdict.route ?? res?.routePath ?? "";
  const anchor = res?.anchor ?? (route.includes("#") ? route.split("#")[1] : undefined);
  const cleanRoute = route.split("#")[0];

  if (res?.space) {
    const matchedSpace = spaces().find(
      (sp) => sp.slug === res.space || sp.id === res.space,
    );
    if (matchedSpace && matchedSpace.id !== activeSpaceId()) {
      selectSpace(matchedSpace.id);
    }
  }

  const tablesMatch = /\/tables\/([^/?#]+)/.exec(cleanRoute);
  const convMatch = /\/conversations\/([^/?#]+)/.exec(cleanRoute);
  const pagesMatch = /\/pages\/([^/?#]+)/.exec(cleanRoute);
  const filesMatch = /\/files\/([^/?#]+)/.exec(cleanRoute);

  if (res?.provider === "tables" || res?.kind === "table" || tablesMatch) {
    const tableId = res?.id ?? (tablesMatch ? decodeURIComponent(tablesMatch[1]) : undefined);
    navigate("tables", {
      ...(tableId ? { tableId, highlightId: tableId } : {}),
      ...(anchor ? { anchor } : {}),
    });
    return;
  }
  if (
    res?.provider === "conversations" ||
    res?.provider === "chat" ||
    res?.kind === "conversation" ||
    convMatch
  ) {
    const conversationId = res?.id ?? (convMatch ? decodeURIComponent(convMatch[1]) : undefined);
    navigate("agent", {
      ...(conversationId ? { conversationId, highlightId: conversationId } : {}),
      ...(anchor ? { anchor } : {}),
    });
    return;
  }
  if (res?.provider === "files" || res?.kind === "file" || filesMatch) {
    const fileId = res?.id ?? (filesMatch ? decodeURIComponent(filesMatch[1]) : undefined);
    navigate("files", {
      ...(fileId ? { fileId, highlightId: fileId } : {}),
      ...(anchor ? { anchor } : {}),
    });
    return;
  }
  if (res?.provider === "memory" || res?.kind === "memory" || cleanRoute.includes("/memory")) {
    navigate("memory", anchor ? { anchor } : {});
    return;
  }

  const pageId =
    res?.id ??
    (pagesMatch ? decodeURIComponent(pagesMatch[1]) : undefined);
  navigate("pages", {
    ...(pageId ? { pageId, highlightId: pageId } : {}),
    ...(anchor ? { anchor } : {}),
  });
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
    ] = await Promise.all([
      nativeBridge.appStateGet().catch((): DesktopPrefs => ({})),
      Storage.getItem(PREF_APPEARANCE).catch(() => null),
      Storage.getItem(PREF_THEME_PRESET).catch(() => null),
      Storage.getItem(PREF_TYPOGRAPHY).catch(() => null),
      Storage.getItem(PREF_SIDEBAR_MODE).catch(() => null),
      Storage.getItem(PREF_SIDEBAR).catch(() => null),
      Storage.getItem(PREF_ROUTE).catch(() => null),
      Storage.getItem(PREF_LOCALE).catch(() => null),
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
    const route = prefs.activeRoute ?? savedRoute;
    if (route && VALID_ROUTES.has(route as WorkbenchRoute)) {
      const canonical = resolveCanonicalRoute(route as WorkbenchRoute, {});
      historyStack.set([canonical]);
      historyIndex.set(0);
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
        const preferred =
          savedSpaceId && boot.spaces.some((sp) => sp.id === savedSpaceId)
            ? savedSpaceId
            : boot.default_space_id ?? boot.spaces[0].id;
        activeSpaceId.set(preferred);
      }
      bootState.set("ready");
      bootError.set(null);
    });
    restartSystemEventStream(activeSpaceId());
    void syncPendingApprovals(activeSpaceId());
    void syncExtensionSlotContributions(activeSpaceId());
    flushPendingDeepLink();
    triggerDataRefresh();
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
    clearReconnectBannerTimer();
    if (highlightTimer) {
      clearTimeout(highlightTimer);
      highlightTimer = null;
    }
    if (toastTickTimer) {
      clearInterval(toastTickTimer);
      toastTickTimer = null;
    }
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
  clearReconnectBannerTimer();
  await Promise.race([
    (async () => {
      await nativeBridge.localServerStop().catch(() => undefined);
      await nativeBridge.shutdown().catch(() => undefined);
    })(),
    new Promise<void>((resolve) => setTimeout(resolve, 3000)),
  ]);
}
