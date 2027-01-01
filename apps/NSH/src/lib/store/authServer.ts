/**
 * Boot state, server profiles, auth session signals, localized current user profile,
 * active workspace spaces, and per-space plugin enablement helpers.
 */
import { computed, signal } from "nsh";
import { t } from "../i18n";
import {
  applyProfileOverride,
  hasCustomProfileOverride,
  profileOverrideKey,
  resetUserProfileOverride,
  saveUserProfileOverride,
  userProfileOverrides,
} from "../profile";
import {
  getPluginAliases,
  isSamePluginId,
  normalizePluginAlias,
  resolvePluginParentId,
} from "../pluginHierarchy";
import type {
  BootState,
  LocalServerStatus,
  LocalUserProfileOverride,
  ServerProfile,
  SpaceItem,
  UserProfile,
} from "../types";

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

export function markServerTokenCleared(serverId: string): void {
  rawServers.update((list) =>
    list.map((s) => (s.id === serverId ? { ...s, hasToken: false } : s)),
  );
}

export function updateLocalServerOrigin(url: string): void {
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

const CORE_PLUGIN_MODULES = new Set([
  "workspace",
  "chat",
  "agent",
  "kb",
  "tables",
  "bots",
  "meetings",
  "workflows",
  "calendar",
  "harness",
]);

/** Tracks parent plugins explicitly disabled locally so child plugins cascade-off without losing child self_enabled. */
const explicitlyDisabledParents = signal<Record<string, string[]>>({});

function canonicalPluginId(pluginId: string): string {
  const trimmed = pluginId.trim();
  if (!trimmed) return "";
  const norm = normalizePluginAlias(trimmed);
  if (norm.includes(".")) return norm;
  return CORE_PLUGIN_MODULES.has(norm) ? `core.${norm}` : norm;
}

/** Returns whether `pluginId` (supports legacy & ADR-0008 aliases) is effectively enabled in the active space. */
export function isSpacePluginEnabled(pluginId: string): boolean {
  const space = activeSpace();
  const enabled = space?.enabled_plugins;
  if (!Array.isArray(enabled)) return true;
  const targetAliases = getPluginAliases(pluginId);
  const selfOn = enabled.some((id) => targetAliases.some((alias) => isSamePluginId(id, alias)));
  if (!selfOn) return false;
  const parentId = resolvePluginParentId(pluginId);
  if (!parentId) return true;
  const disabledParents = explicitlyDisabledParents()[space.id] ?? [];
  if (disabledParents.some((p) => isSamePluginId(p, parentId))) return false;
  return true;
}

export function syncSpacePluginEnabled(spaceId: string, pluginId: string, enabled: boolean): void {
  const canonical = canonicalPluginId(pluginId);
  if (!spaceId || !canonical) return;
  if (canonical === "core.chat" || canonical === "core.workspace") {
    explicitlyDisabledParents.update((prev) => {
      const cur = prev[spaceId] ?? [];
      const next = enabled
        ? cur.filter((id) => !isSamePluginId(id, canonical))
        : cur.some((id) => isSamePluginId(id, canonical))
          ? cur
          : [...cur, canonical];
      return { ...prev, [spaceId]: next };
    });
  }
  rawSpaces.update((list) =>
    list.map((sp) => {
      if (sp.id !== spaceId) return sp;
      const current = Array.isArray(sp.enabled_plugins) ? sp.enabled_plugins : [];
      const filtered = current.filter((id) => !isSamePluginId(id, canonical));
      const nextPlugins = enabled ? [...filtered, canonical] : filtered;
      return { ...sp, enabled_plugins: nextPlugins };
    }),
  );
}
