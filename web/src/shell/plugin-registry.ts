import {
  type ComponentType,
  type LazyExoticComponent,
  type ReactNode,
  createContext,
  useContext,
  useMemo,
  useSyncExternalStore,
} from "react";

import type {
  PreviewTabSlotMeta,
  UIManifestResponse,
  UIManifestSlotContribution,
} from "../api/shell.ts";
import type { TranslationKey } from "../lib/locales/zh-CN.ts";
import type {
  FdbNavigateHandler,
  FdbResourceKind,
  HashRoute,
  NavKey,
  ParsedFdbUri,
} from "../lib/navigation.ts";
import type {
  AuthMeResponse,
  AuthOrg,
  AuthUser,
  SpaceSummary,
  SystemInfo,
  SystemUpdateStatus,
} from "../types.ts";
import {
  inferProfileNavKeyFromExtension,
  isNavAllowedByDataProfile,
  resolveProfilePreferredNav,
} from "./profile-gating.ts";

export const STANDARD_UI_SLOTS = Object.freeze([
  "nav.workspace",
  "nav.operations",
  "view.route",
  "space.rightPanel",
  "space.previewTab",
  "space.fileBadge",
  "space.fileAction",
  "resource.drawer",
  "hub.toolRenderer",
  "hub.contextProvider",
  "command.provider",
  "settings.opsSection",
] as const);

export type ShellSlotKind = (typeof STANDARD_UI_SLOTS)[number];

/**
 * Frontend host-internal extension slots (not part of the 12 Go<->TS protocol `STANDARD_UI_SLOTS`).
 * Enables first-party and future settings tabs to mount declaratively through `ShellPluginRegistry`
 * without hardcoding cross-view component imports inside `SettingsView`.
 */
export const HOST_UI_SLOTS = Object.freeze(["settings.tab"] as const);

export type HostUISlotKind = (typeof HOST_UI_SLOTS)[number];

export type AnyShellSlotKind = ShellSlotKind | HostUISlotKind;

export type ShellSlotLifecycleStatus = "active" | "planned";
export type ShellSlotWiringMode = "host_rendered" | "capability_flag" | "planned";

export interface ShellSlotMetadata {
  readonly slot: ShellSlotKind;
  readonly status: ShellSlotLifecycleStatus;
  readonly mode: ShellSlotWiringMode;
  readonly host: string;
  readonly description: string;
}

/**
 * Explicit lifecycle & host wiring inventory for all 12 standard UI slots.
 * Prevents "phantom slots" by declaring which slots are actively host-rendered,
 * which drive built-in capability flags, and which remain planned.
 */
export const STANDARD_UI_SLOT_METADATA: Readonly<Record<ShellSlotKind, ShellSlotMetadata>> =
  Object.freeze({
    "nav.workspace": Object.freeze({
      slot: "nav.workspace",
      status: "active",
      mode: "host_rendered",
      host: "ShellSidebar",
      description: "Primary workspace navigation items in the left sidebar and mobile drawer.",
    }),
    "nav.operations": Object.freeze({
      slot: "nav.operations",
      status: "active",
      mode: "host_rendered",
      host: "ShellSidebar",
      description: "Operations and governance navigation items in the sidebar footer section.",
    }),
    "view.route": Object.freeze({
      slot: "view.route",
      status: "active",
      mode: "host_rendered",
      host: "ShellViewHost",
      description:
        "Main canvas route views (builtin React, L1 Tone IR blocks, or sandboxed L2/L3 iframe).",
    }),
    "space.rightPanel": Object.freeze({
      slot: "space.rightPanel",
      status: "active",
      mode: "host_rendered",
      host: "SpacesRightCanvas",
      description:
        "Space workspace right-hand extension panels (L1 Tone IR or custom renderers) alongside file preview.",
    }),
    "space.previewTab": Object.freeze({
      slot: "space.previewTab",
      status: "active",
      mode: "capability_flag",
      host: "SpacesFilePreview (via useShellCapabilities)",
      description:
        "Capability-flag slot toggling built-in Document Refinery parsed preview and RAG semantic chunks tabs.",
    }),
    "space.fileBadge": Object.freeze({
      slot: "space.fileBadge",
      status: "active",
      mode: "host_rendered",
      host: "SpacesTreeRow",
      description: "Per-file metadata badges rendered inline on Space file tree rows.",
    }),
    "space.fileAction": Object.freeze({
      slot: "space.fileAction",
      status: "planned",
      mode: "planned",
      host: "SpacesTreeRow (planned)",
      description:
        "Planned per-file context menu action extension slot; not yet dynamically rendered.",
    }),
    "resource.drawer": Object.freeze({
      slot: "resource.drawer",
      status: "active",
      mode: "host_rendered",
      host: "ShellResourceDrawerHost",
      description:
        "Global fdb:// resource drawer hosting built-in CollabDrawer and registered plugin drawer panels.",
    }),
    "hub.toolRenderer": Object.freeze({
      slot: "hub.toolRenderer",
      status: "planned",
      mode: "planned",
      host: "HubView (planned)",
      description:
        "Planned custom AI tool-call output renderer slot in Hub conversations; not yet dynamically rendered.",
    }),
    "hub.contextProvider": Object.freeze({
      slot: "hub.contextProvider",
      status: "planned",
      mode: "planned",
      host: "HubView (planned)",
      description:
        "Planned AI conversation context provider slot; built-in entries are declared for discovery only.",
    }),
    "command.provider": Object.freeze({
      slot: "command.provider",
      status: "active",
      mode: "host_rendered",
      host: "CommandPalette",
      description:
        "Global Command Palette (Cmd/Ctrl+K) plugin commands, navigation shortcuts, and dynamic providers.",
    }),
    "settings.opsSection": Object.freeze({
      slot: "settings.opsSection",
      status: "active",
      mode: "capability_flag",
      host: "SettingsOpsTab (via useShellCapabilities)",
      description:
        "Capability-flag slot controlling built-in operations cards such as Document Refinery status.",
    }),
  });

type ExtendedUIManifestSlotContribution = UIManifestSlotContribution & {
  path?: string;
  uri_pattern?: string;
};

type ExtendedUIManifestResponse = Omit<UIManifestResponse, "slots"> & {
  allowed_entry_origins?: string[];
  slots?: ExtendedUIManifestSlotContribution[];
};

export type ShellIconComponent = ComponentType<{
  className?: string;
  strokeWidth?: number;
  absoluteStrokeWidth?: boolean;
}>;

export interface ShellNavBadgeContext {
  pendingApprovalsCount: number;
  showL0UpdateDot: boolean;
  hasSecurityUpdateAlert: boolean;
}

export interface ShellViewRenderContext {
  activeNav: NavKey;
  spaces: SpaceSummary[];
  currentSpace: SpaceSummary | undefined;
  selectedSpaceSlug: string;
  workspaceLoaded: boolean;
  apiError: string | null;
  auth: AuthMeResponse | null;
  authDisabled: boolean;
  canReadSystemInfo: boolean;
  sysInfo: SystemInfo | null;
  updateStatus: SystemUpdateStatus | null;
  demoMode: boolean;
  vaultTargetFile: string | null;
  routeTargetId: string | null;
  routeSubTarget: string | null;
  routeQuery: Record<string, string> | null;
  newChatCounter: number;
  setSelectedSpaceSlug: (slug: string) => void;
  setVaultTargetFile: (path: string | null) => void;
  setRouteTargetId: (id: string | null) => void;
  setRouteQuery: (query: Record<string, string> | null) => void;
  setUpdateStatus: (status: SystemUpdateStatus | null) => void;
  navigateTo: (
    nav: NavKey,
    opts?: {
      spaceSlug?: string;
      target?: string | null;
      subTarget?: string | null;
      query?: Record<string, string> | null;
    },
  ) => void;
  syncHash: (route: HashRoute, opts?: { replace?: boolean }) => void;
  onNavigateUri: FdbNavigateHandler;
  onAuthRevoked: () => void;
  onRefreshPendingApprovals: () => void;
  onRefreshWorkspace: () => Promise<void>;
  onWorkspaceChanged: () => void;
  onOpenCreateSpace: () => void;
  onSettingsSignOut: () => void;
  onProvidersChanged: (count: number) => void;
  onOrgUpdated: (org: AuthOrg) => void;
  onUserUpdated: (user: AuthUser) => void;
}

export interface ShellSlotEntry<TPayload = unknown> {
  id: string;
  slot: AnyShellSlotKind;
  pluginId: string;
  order: number;
  title?: string;
  titleZh?: string;
  labelKey?: TranslationKey;
  mobileLabelKey?: TranslationKey;
  icon?: string;
  iconComponent?: ShellIconComponent;
  path?: string;
  uriPattern?: string;
  navKey?: string;
  /** Canonical hash route slug first, followed by accepted aliases. */
  routeSlugs?: ReadonlyArray<string>;
  /** Hash segment format for `view.route` slots. */
  hashFormat?: "standard" | "spaces" | "tables";
  /** `fdb://` resource kinds routed to this view. */
  uriKinds?: ReadonlyArray<FdbResourceKind>;
  /** Canonical `fdb://` providers owned by this slot (e.g. `meetings`, `ext:crm`). */
  uriProviders?: ReadonlyArray<string>;
  /** Optional default query parameters appended per resource kind (e.g. `code -> { tab: "git" }`). */
  uriKindQueryDefaults?: Readonly<
    Partial<Record<FdbResourceKind, Readonly<Record<string, string>>>>
  >;
  capability?: string;
  /** Alias for `capability`; if set, the capability must be enabled in ui-manifest. */
  requiredCapability?: string;
  /** Extension slug that owns this slot (e.g. `mod-meetings`). */
  extensionSlug?: string;
  /** Alternative extension slugs recognized from ui-manifest (e.g. `ext-meetings`, `meetings`). */
  extensionAliases?: ReadonlyArray<string>;
  /** Core kernel slots (e.g. `hub`, `settings`) stay enabled even in `minimal` profile. */
  alwaysEnabled?: boolean;
  /** Layout hints for `view.route` slots. */
  fullHeight?: boolean;
  maxWidthClass?: string;
  showHeaderSpaceContext?: boolean;
  keepNavOnSpaceSwitch?: boolean;
  renderTier?: "builtin" | "l1_block" | "l2_iframe" | "l3_iframe" | string;
  entryUrl?: string;
  meta?: PreviewTabSlotMeta | Record<string, unknown>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  lazyComponent?: LazyExoticComponent<ComponentType<any>>;
  /** Granular hook-connected React component for built-in and modern plugin route views. */
  component?: ComponentType;
  render?: (payload: TPayload) => ReactNode;
  renderView?: (ctx: ShellViewRenderContext) => ReactNode;
  resolveBadgeCount?: (ctx: ShellNavBadgeContext) => number | string | undefined;
}

export interface ShellPluginContext {
  readonly pluginId: string;
  registerSlot<TPayload = unknown>(
    entry: Omit<ShellSlotEntry<TPayload>, "pluginId" | "order"> & { order?: number },
  ): () => void;
  onDispose(fn: () => void): void;
  dispose(): void;
}

export interface ShellPluginDefinition {
  id: string;
  setup: (ctx: ShellPluginContext) => void;
}

export interface ResourceDrawerTarget {
  uri: string;
  title?: string;
  spaceSlug: string;
  currentUserId?: string;
  initialSlotId?: string;
  onOpenUri?: (uri: string) => void;
  onNavigateUri?: FdbNavigateHandler;
}

export interface ShellCapabilitiesSnapshot {
  /** True when `/api/v1/extensions/ui-manifest` succeeded and drives slot visibility. */
  manifestLoaded: boolean;
  /** Profile reported by backend (e.g. `minimal`, `workspace`, `enterprise`). */
  profile: string;
  /** Explicit capability booleans from ui-manifest / bootstrap / capabilities endpoint. */
  capabilities: Readonly<Record<string, boolean>>;
  /** Allowlisted HTTPS origins for L2/L3 plugin iframes propagated from server ui-manifest. */
  allowedEntryOrigins: ReadonlyArray<string>;
  /** Enabled extension slugs reported by ui-manifest. */
  enabledExtensions: ReadonlySet<string>;
  /** Explicitly disabled extension slugs reported by ui-manifest (`enabled: false`). */
  disabledExtensions: ReadonlySet<string>;
  /** Whether document refinery (parsed markdown / reindex / Kreuzberg ops card) is active. */
  refineryEnabled: boolean;
  /** Whether vector chunks RAG (chunks preview tab / semantic chunks) is active. */
  ragChunksEnabled: boolean;
  /** Default/fallback navigation key resolved dynamically from active L1/L3 capabilities. */
  defaultNav: NavKey;
  /** Whether a given nav key is enabled (all built-ins enabled unless manifest explicitly narrows). */
  isNavEnabled: (navKey: string) => boolean;
  /** Whether a given extension slug is active under the current manifest. */
  isExtensionEnabled: (slug: string, aliases?: ReadonlyArray<string>) => boolean;
  /** Whether a specific capability key or extension capability is enabled. */
  hasCapability: (capability: string) => boolean;
}

export interface ShellCapabilitiesContextValue extends ShellCapabilitiesSnapshot {
  readonly registry: ShellPluginRegistry;
  readonly getSlots: <TPayload = unknown>(
    slot: AnyShellSlotKind,
  ) => ReadonlyArray<ShellSlotEntry<TPayload>>;
  readonly getVisibleSlots: <TPayload = unknown>(
    slot: AnyShellSlotKind,
  ) => ReadonlyArray<ShellSlotEntry<TPayload>>;
}

const KNOWN_SLOT_KINDS = new Set<ShellSlotKind>(STANDARD_UI_SLOTS);

/**
 * Optional first-party Cordis modules whose backend HTTP routes are ONLY mounted
 * when active in the current Profile / Patch (returning 404 otherwise).
 * Whenever `/api/v1/extensions/ui-manifest` provides an `extensions` inventory,
 * these slugs are strictly gated across every profile (`minimal`, `workspace`, `enterprise`).
 */
const OPTIONAL_BACKEND_MODULE_SLUGS = new Set<string>([
  ...[
    "conversations",
    "channels",
    "kb-connectors",
    "projects",
    "meetings",
    "calendar",
    "workflows",
    "dev-studio",
    "agent-rooms",
    "git-kb",
    "cloud-assets",
    "collab",
    "refinery",
    "rag-pgvector",
  ].flatMap((s) => [`mod-${s}`, `ext-${s}`, s]),
  "automations",
  "dev_studio",
  "devstudio",
  "ext-devstudio",
  "agent_rooms",
  "agentrooms",
  "ext-agentrooms",
  "ext-git",
  "gitkb",
  "cloudassets",
  "ext-cloudassets",
  "kbconnectors",
  "rag_pgvector",
]);

const MANIFEST_GATED_CAPABILITIES = new Set<string>([
  "refinery",
  "ext-refinery",
  "rag",
  "rag_pgvector",
  "semantic_chunks",
  "ext-rag-pgvector",
]);

const CANONICAL_PATH_TO_NAV: Readonly<Record<string, NavKey>> = Object.freeze({
  hub: "hub",
  spaces: "spaces",
  vault: "spaces",
  projects: "projects",
  tables: "tables",
  ontology: "ontology",
  "data-foundation": "ontology",
  meetings: "meetings",
  calendar: "calendar",
  approvals: "approvals",
  workflows: "workflows",
  automations: "workflows",
  "dev-studio": "dev_studio",
  dev_studio: "dev_studio",
  dashboard: "dashboard",
  settings: "settings",
});

const EMPTY_SLOTS: ReadonlyArray<ShellSlotEntry> = Object.freeze([]);

function isShellSlotKind(value: string): value is ShellSlotKind {
  return KNOWN_SLOT_KINDS.has(value as ShellSlotKind);
}

function matchesSet(
  set: ReadonlySet<string>,
  first?: string,
  rest?: ReadonlyArray<string>,
): boolean {
  if (first && set.has(first)) return true;
  if (rest) {
    for (let i = 0; i < rest.length; i++) {
      if (set.has(rest[i])) return true;
    }
  }
  return false;
}

function buildMatchedHashRoute(
  entry: ShellSlotEntry,
  parsed: ParsedFdbUri,
  spaceSlug: string | undefined,
  query: Record<string, string> | undefined,
): HashRoute {
  const kindQuery = entry.uriKindQueryDefaults?.[parsed.kind];
  const mergedQuery = kindQuery || query ? { ...query, ...kindQuery } : undefined;
  return {
    nav: entry.navKey as NavKey,
    spaceSlug,
    target:
      parsed.kind === "space" || parsed.kind === "dashboard"
        ? undefined
        : parsed.target || undefined,
    subTarget: parsed.subTarget,
    query: mergedQuery,
  };
}

function normalizeCapabilities(
  raw?: Record<string, boolean> | string[] | null,
): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  if (!raw) return out;
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === "string" && item.trim()) {
        out[item.trim()] = true;
      }
    }
    return out;
  }
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === "boolean") out[k] = v;
  }
  return out;
}

export class ShellPluginRegistry {
  private readonly slots = new Map<AnyShellSlotKind, ShellSlotEntry[]>();
  private readonly scopes = new Map<string, () => void>();
  private readonly listeners = new Set<() => void>();
  private readonly slotCache = new Map<AnyShellSlotKind, ReadonlyArray<ShellSlotEntry>>();
  private readonly visibleSlotCache = new Map<AnyShellSlotKind, ReadonlyArray<ShellSlotEntry>>();
  private readonly snapshotGetters = new Map<string, () => ReadonlyArray<ShellSlotEntry>>();
  private visibleRouteIndex: Map<string, ShellSlotEntry> | null = null;
  private manifestScope: ShellPluginContext | null = null;
  private batchDepth = 0;
  private batchDirty = false;

  private manifestLoaded = false;
  private profile = "";
  private baseCapabilitiesMap: Record<string, boolean> = {};
  private capabilitiesMap: Record<string, boolean> = {};
  private allowedEntryOrigins: ReadonlyArray<string> = Object.freeze([]);
  private enabledExtensions = new Set<string>();
  private disabledExtensions = new Set<string>();
  private manifestHasExtensionsList = false;
  private manifestNavKeys: Set<string> | null = null;
  private capabilitiesSnapshot: ShellCapabilitiesSnapshot;

  private drawerTarget: ResourceDrawerTarget | null = null;
  private readonly drawerListeners = new Set<() => void>();

  constructor() {
    this.capabilitiesSnapshot = this.buildCapabilitiesSnapshot();
  }

  private batch<T>(fn: () => T): T {
    this.batchDepth += 1;
    try {
      return fn();
    } finally {
      this.batchDepth -= 1;
      if (this.batchDepth === 0 && this.batchDirty) {
        this.batchDirty = false;
        this.emit();
      }
    }
  }

  private emit(): void {
    if (this.batchDepth > 0) {
      this.batchDirty = true;
      return;
    }
    this.slotCache.clear();
    this.visibleSlotCache.clear();
    this.visibleRouteIndex = null;
    this.capabilitiesSnapshot = this.buildCapabilitiesSnapshot();
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // Ignore subscriber errors during teardown
      }
    }
  }

  private emitDrawer(): void {
    for (const listener of this.drawerListeners) {
      try {
        listener();
      } catch {
        // Ignore subscriber errors
      }
    }
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  subscribeDrawer = (listener: () => void): (() => void) => {
    this.drawerListeners.add(listener);
    return () => {
      this.drawerListeners.delete(listener);
    };
  };

  openResourceDrawer(target: ResourceDrawerTarget): void {
    this.drawerTarget = target;
    this.emitDrawer();
  }

  closeResourceDrawer(): void {
    if (this.drawerTarget === null) return;
    this.drawerTarget = null;
    this.emitDrawer();
  }

  getResourceDrawerTarget = (): ResourceDrawerTarget | null => {
    return this.drawerTarget;
  };

  registerSlot<TPayload = unknown>(entry: ShellSlotEntry<TPayload>): () => void {
    const list = this.slots.get(entry.slot) ?? [];
    const filtered = list.filter((item) => item.id !== entry.id);
    filtered.push(entry as ShellSlotEntry);
    filtered.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
    this.slots.set(entry.slot, filtered);
    this.emit();

    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      const curr = this.slots.get(entry.slot);
      if (!curr) return;
      const next = curr.filter((item) => item.id !== entry.id);
      if (next.length === 0) {
        this.slots.delete(entry.slot);
      } else {
        this.slots.set(entry.slot, next);
      }
      this.emit();
    };
  }

  registerPlugin(plugin: ShellPluginDefinition): () => void {
    const ctx = this.batch(() => {
      const nextCtx = this.createPluginContext(plugin.id);
      plugin.setup(nextCtx);
      return nextCtx;
    });
    return () => ctx.dispose();
  }

  createPluginContext(pluginId: string): ShellPluginContext {
    // Dispose previous scope with the same pluginId to guarantee idempotent hot-reload
    this.scopes.get(pluginId)?.();

    const disposers: Array<() => void> = [];
    let disposed = false;

    const dispose = () => {
      if (disposed) return;
      disposed = true;
      this.scopes.delete(pluginId);
      // LIFO rollback matching Cordis Scope semantics (coalesced into one emit)
      this.batch(() => {
        for (let i = disposers.length - 1; i >= 0; i--) {
          try {
            disposers[i]();
          } catch {
            // Continue rolling back remaining resources
          }
        }
        disposers.length = 0;
      });
    };

    this.scopes.set(pluginId, dispose);

    return {
      pluginId,
      registerSlot: (entry) => {
        if (disposed) return () => {};
        const unregister = this.registerSlot({
          ...entry,
          pluginId,
          order: entry.order ?? 100,
        });
        disposers.push(unregister);
        return unregister;
      },
      onDispose: (fn) => {
        if (disposed) {
          fn();
          return;
        }
        disposers.push(fn);
      },
      dispose,
    };
  }

  disposePlugin(pluginId: string): void {
    this.scopes.get(pluginId)?.();
  }

  hasPlugin(pluginId: string): boolean {
    return this.scopes.has(pluginId);
  }

  getSlots<TPayload = unknown>(slot: AnyShellSlotKind): ReadonlyArray<ShellSlotEntry<TPayload>> {
    const cached = this.slotCache.get(slot);
    if (cached) return cached as ReadonlyArray<ShellSlotEntry<TPayload>>;
    const raw = this.slots.get(slot);
    const list = raw && raw.length > 0 ? Object.freeze([...raw]) : EMPTY_SLOTS;
    this.slotCache.set(slot, list);
    return list as ReadonlyArray<ShellSlotEntry<TPayload>>;
  }

  getSnapshotGetter<TPayload = unknown>(
    slot: AnyShellSlotKind,
    visible: boolean,
  ): () => ReadonlyArray<ShellSlotEntry<TPayload>> {
    const key = visible ? `v:${slot}` : slot;
    let getter = this.snapshotGetters.get(key);
    if (!getter) {
      getter = visible ? () => this.getVisibleSlots(slot) : () => this.getSlots(slot);
      this.snapshotGetters.set(key, getter);
    }
    return getter as () => ReadonlyArray<ShellSlotEntry<TPayload>>;
  }

  /**
   * Evaluates whether a registered slot entry is currently active under the loaded `ui-manifest`,
   * profile (`minimal` vs `workspace`/`enterprise`), extension state, and capability flags.
   */
  isEntryEnabled(entry: ShellSlotEntry): boolean {
    if (entry.alwaysEnabled) return true;
    const navKey = entry.navKey?.trim();
    if (navKey === "approvals" || navKey === "dashboard" || navKey === "settings") return true;

    const cap = entry.requiredCapability ?? entry.capability;
    if (cap) {
      const capState = this.capabilitiesMap[cap];
      if (capState === false) return false;
      if (
        this.manifestLoaded &&
        capState === undefined &&
        !this.enabledExtensions.has(cap) &&
        MANIFEST_GATED_CAPABILITIES.has(cap)
      ) {
        return false;
      }
    }

    const hasCandidates = Boolean(entry.extensionSlug || entry.extensionAliases?.length);
    if (
      hasCandidates &&
      matchesSet(this.disabledExtensions, entry.extensionSlug, entry.extensionAliases)
    ) {
      return false;
    }

    const isNavOrView =
      (entry.slot === "nav.workspace" ||
        entry.slot === "nav.operations" ||
        entry.slot === "view.route") &&
      Boolean(navKey);

    // Partial nav.workspace / nav.operations slots in ui-manifest are additive (never a
    // strict allowlist that hides unrelated builtin/enabled workspace modules).
    // Only in `minimal` profile without an extensions list do manifest nav keys act as the gate.
    if (
      isNavOrView &&
      this.manifestLoaded &&
      this.profile === "minimal" &&
      !this.manifestHasExtensionsList &&
      this.manifestNavKeys !== null
    ) {
      return this.manifestNavKeys.has(navKey!);
    }

    // Narrowing profile gate for `base` / `fde` across BOTH route/nav slots and non-route slots
    // (`command.provider`, `resource.drawer`, `hub.contextProvider`, etc.).
    // Returning `false` blocks disallowed modules; `true` continues into backend `strictGate` below
    // so disabled/unmounted optional modules cannot bypass `manifest.extensions`.
    if (this.manifestLoaded && entry.pluginId !== "manifest:remote") {
      const profileNavKey =
        navKey ||
        inferProfileNavKeyFromExtension(
          entry.extensionSlug,
          entry.extensionAliases,
          entry.pluginId,
        );
      const profileAllowed = isNavAllowedByDataProfile(
        this.profile,
        profileNavKey,
        this.enabledExtensions,
        entry.extensionSlug,
        entry.extensionAliases,
      );
      if (profileAllowed === false) {
        return false;
      }
    }

    if (this.manifestLoaded && hasCandidates) {
      const isOptional = matchesSet(
        OPTIONAL_BACKEND_MODULE_SLUGS,
        entry.extensionSlug,
        entry.extensionAliases,
      );
      const strictGate = isNavOrView
        ? this.profile === "minimal" || (this.manifestHasExtensionsList && isOptional)
        : this.manifestHasExtensionsList && (this.profile === "minimal" || isOptional);
      if (strictGate) {
        return (
          matchesSet(this.enabledExtensions, entry.extensionSlug, entry.extensionAliases) ||
          (isNavOrView && Boolean(cap && this.capabilitiesMap[cap] === true)) ||
          (isNavOrView &&
            entry.pluginId === "manifest:remote" &&
            Boolean(navKey && this.manifestNavKeys?.has(navKey)))
        );
      }
    }

    return true;
  }

  /**
   * Returns deduplicated, capability-gated visible slots sorted by `order`.
   * When both a builtin plugin and `manifest:remote` declare the same `navKey`,
   * the builtin entry is kept (preserving its React icon/i18n/lazy loader) while merging remote order/meta overrides.
   */
  getVisibleSlots<TPayload = unknown>(
    slot: AnyShellSlotKind,
  ): ReadonlyArray<ShellSlotEntry<TPayload>> {
    const cached = this.visibleSlotCache.get(slot);
    if (cached) return cached as ReadonlyArray<ShellSlotEntry<TPayload>>;

    const raw = this.slots.get(slot) ?? [];
    const isNavOrView =
      slot === "nav.workspace" || slot === "nav.operations" || slot === "view.route";

    if (!isNavOrView) {
      const visible = Object.freeze(raw.filter((entry) => this.isEntryEnabled(entry)));
      this.visibleSlotCache.set(slot, visible);
      return visible as ReadonlyArray<ShellSlotEntry<TPayload>>;
    }

    const byNavKey = new Map<string, ShellSlotEntry>();
    const withoutNavKey: ShellSlotEntry[] = [];

    for (const entry of raw) {
      if (!this.isEntryEnabled(entry)) continue;
      const nk = entry.navKey?.trim();
      if (!nk) {
        withoutNavKey.push(entry);
        continue;
      }
      const existing = byNavKey.get(nk);
      if (!existing) {
        byNavKey.set(nk, entry);
      } else if (existing.pluginId === "manifest:remote" && entry.pluginId !== "manifest:remote") {
        // Prefer rich builtin/local entry while preserving remote metadata if needed
        byNavKey.set(nk, {
          ...entry,
          order: entry.order,
          title: entry.title ?? existing.title,
          titleZh: entry.titleZh ?? existing.titleZh,
          entryUrl: entry.entryUrl ?? existing.entryUrl,
          meta: existing.meta ? { ...existing.meta, ...entry.meta } : entry.meta,
        });
      } else if (existing.pluginId !== "manifest:remote" && entry.pluginId === "manifest:remote") {
        // Symmetrically merge remote metadata onto already-seen builtin entry without clobbering it
        byNavKey.set(nk, {
          ...existing,
          title: existing.title ?? entry.title,
          titleZh: existing.titleZh ?? entry.titleZh,
          entryUrl: existing.entryUrl ?? entry.entryUrl,
          meta: entry.meta ? { ...entry.meta, ...existing.meta } : existing.meta,
        });
      }
    }

    const merged = [...byNavKey.values(), ...withoutNavKey];
    merged.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
    const frozen = Object.freeze(merged);
    this.visibleSlotCache.set(slot, frozen);
    return frozen as ReadonlyArray<ShellSlotEntry<TPayload>>;
  }

  getPreviewTabSlots(): ReadonlyArray<ShellSlotEntry> {
    return this.getVisibleSlots("space.previewTab");
  }

  getRouteEntry(navKey: string): ShellSlotEntry | undefined {
    if (!this.visibleRouteIndex) {
      const idx = new Map<string, ShellSlotEntry>();
      for (const entry of this.getVisibleSlots("view.route")) {
        if (entry.navKey && !idx.has(entry.navKey)) idx.set(entry.navKey, entry);
      }
      this.visibleRouteIndex = idx;
    }
    return this.visibleRouteIndex.get(navKey);
  }

  getAllRouteEntries(): ReadonlyArray<ShellSlotEntry> {
    return this.getSlots("view.route");
  }

  resolveNavFromSlug(slug: string): NavKey | null {
    const lower = slug.trim().toLowerCase();
    if (!lower) return null;
    for (const entry of this.getSlots("view.route")) {
      if (entry.navKey && entry.navKey.toLowerCase() === lower) {
        return entry.navKey as NavKey;
      }
      if (entry.routeSlugs?.some((s) => s.toLowerCase() === lower)) {
        return (entry.navKey ?? entry.routeSlugs[0]) as NavKey;
      }
    }
    return null;
  }

  getSlugForNav(navKey: NavKey): string {
    const entry = this.getSlots("view.route").find(
      (e) => e.navKey === navKey && Boolean(e.routeSlugs?.length),
    );
    if (entry?.routeSlugs?.length) return entry.routeSlugs[0];
    return navKey === "dev_studio" ? "dev-studio" : navKey;
  }

  getHashFormatForNav(navKey: NavKey): "standard" | "spaces" | "tables" {
    const entry = this.getSlots("view.route").find(
      (e) => e.navKey === navKey && Boolean(e.hashFormat),
    );
    if (entry?.hashFormat) return entry.hashFormat;
    return navKey === "spaces" ? "spaces" : navKey === "tables" ? "tables" : "standard";
  }

  resolveRouteForFdbUri(parsed: ParsedFdbUri, fallbackSpaceSlug?: string): HashRoute | null {
    const query = Object.keys(parsed.params).length > 0 ? parsed.params : undefined;
    const spaceSlug = parsed.spaceSlug || fallbackSpaceSlug;
    const routes = this.getSlots("view.route");
    if (routes.length === 0) return null;

    // 1. Exact provider match first (supports custom third-party `ext:<slug>` providers)
    const normalizedProvider = parsed.provider?.toLowerCase();
    if (normalizedProvider) {
      for (const entry of routes) {
        if (
          entry.navKey &&
          entry.uriProviders?.some((p) => p.toLowerCase() === normalizedProvider)
        ) {
          return buildMatchedHashRoute(entry, parsed, spaceSlug, query);
        }
      }
    }

    // 2. Resource kind match across registered `view.route` slots
    for (const entry of routes) {
      if (entry.navKey && entry.uriKinds?.includes(parsed.kind)) {
        return buildMatchedHashRoute(entry, parsed, spaceSlug, query);
      }
    }

    return null;
  }

  getCapabilitiesSnapshot = (): ShellCapabilitiesSnapshot => {
    return this.capabilitiesSnapshot;
  };

  applyCapabilities(raw?: Record<string, boolean> | string[] | null): void {
    const normalized = normalizeCapabilities(raw);
    this.baseCapabilitiesMap = { ...this.baseCapabilitiesMap, ...normalized };
    this.capabilitiesMap = { ...this.capabilitiesMap, ...normalized };
    this.emit();
  }

  applyUIManifest(manifest: ExtendedUIManifestResponse | null): void {
    this.batch(() => {
      // Cleanly dispose previously mounted manifest slots first
      if (this.manifestScope) {
        this.manifestScope.dispose();
        this.manifestScope = null;
      }

      if (!manifest) {
        this.manifestLoaded = false;
        this.profile = "";
        this.capabilitiesMap = { ...this.baseCapabilitiesMap };
        this.allowedEntryOrigins = Object.freeze([]);
        this.enabledExtensions = new Set();
        this.disabledExtensions = new Set();
        this.manifestHasExtensionsList = false;
        this.manifestNavKeys = null;
        this.emit();
        return;
      }

      this.manifestLoaded = true;
      this.profile =
        typeof manifest.profile === "string" ? manifest.profile.trim().toLowerCase() : "";
      this.capabilitiesMap = {
        ...this.baseCapabilitiesMap,
        ...normalizeCapabilities(manifest.capabilities),
      };
      this.allowedEntryOrigins = Array.isArray(manifest.allowed_entry_origins)
        ? Object.freeze(
            manifest.allowed_entry_origins
              .filter((o): o is string => typeof o === "string" && o.trim().length > 0)
              .map((o) => o.trim()),
          )
        : Object.freeze([]);

      const nextEnabled = new Set<string>();
      const nextDisabled = new Set<string>();
      this.manifestHasExtensionsList = Array.isArray(manifest.extensions);
      if (Array.isArray(manifest.extensions)) {
        for (const ext of manifest.extensions) {
          if (!ext || typeof ext.slug !== "string") continue;
          const slug = ext.slug.trim();
          if (!slug) continue;
          if (ext.enabled === false) {
            nextDisabled.add(slug);
            continue;
          }
          nextEnabled.add(slug);
          if (Array.isArray(ext.capabilities)) {
            for (const cap of ext.capabilities) {
              if (typeof cap === "string" && cap.trim()) {
                this.capabilitiesMap[cap.trim()] = true;
              }
            }
          }
        }
      }
      this.enabledExtensions = nextEnabled;
      this.disabledExtensions = nextDisabled;

      const scope = this.createPluginContext("manifest:remote");
      this.manifestScope = scope;

      const navKeys = new Set<string>();
      let hasNavDeclaration = false;

      const resolveManifestNavKey = (s: ExtendedUIManifestSlotContribution): string | undefined => {
        if (typeof s.nav_key === "string" && s.nav_key.trim()) {
          return s.nav_key.trim();
        }
        if (s.slot === "nav.workspace" || s.slot === "nav.operations" || s.slot === "view.route") {
          if (typeof s.path === "string" && s.path.trim()) {
            const normalizedPath =
              s.path
                .trim()
                .replace(/^#?\/+/, "")
                .split(/[?#]/)[0] ?? "";
            if (normalizedPath && !normalizedPath.includes("/")) {
              const matched =
                this.resolveNavFromSlug(normalizedPath) ??
                CANONICAL_PATH_TO_NAV[normalizedPath.toLowerCase()];
              if (matched) return matched;
            }
          }
          return s.id?.trim() || undefined;
        }
        return undefined;
      };

      const rawSlots: ExtendedUIManifestSlotContribution[] = Array.isArray(manifest.slots)
        ? (manifest.slots as ExtendedUIManifestSlotContribution[])
        : [];
      for (let i = 0; i < rawSlots.length; i++) {
        const s = rawSlots[i];
        if (!s || typeof s.slot !== "string" || !isShellSlotKind(s.slot)) continue;
        const derivedNavKey = resolveManifestNavKey(s);
        if (s.slot === "nav.workspace" || s.slot === "nav.operations") {
          hasNavDeclaration = true;
          if (derivedNavKey) {
            navKeys.add(derivedNavKey);
          }
        }
        scope.registerSlot({
          id: s.id || `${s.slot}:${s.extension ?? "ext"}:${i}`,
          slot: s.slot,
          order: typeof s.order === "number" ? s.order : 100 + i,
          title: s.title,
          titleZh: s.title_zh,
          icon: s.icon,
          path: typeof s.path === "string" ? s.path : undefined,
          uriPattern: typeof s.uri_pattern === "string" ? s.uri_pattern : undefined,
          navKey: derivedNavKey,
          extensionSlug: s.extension,
          capability: s.capability,
          requiredCapability: s.capability,
          renderTier: s.render_tier,
          entryUrl: s.entry_url,
          meta: s.meta,
        });
      }

      this.manifestNavKeys = hasNavDeclaration ? navKeys : null;
      this.emit();
    });
  }

  private hasSlot(slot: AnyShellSlotKind, predicate?: (entry: ShellSlotEntry) => boolean): boolean {
    const entries = this.slots.get(slot);
    if (!entries || entries.length === 0) return false;
    return predicate ? entries.some(predicate) : true;
  }

  private buildCapabilitiesSnapshot(): ShellCapabilitiesSnapshot {
    const caps = Object.freeze({ ...this.capabilitiesMap });
    const exts = new Set(this.enabledExtensions);
    const disabledExts = new Set(this.disabledExtensions);

    const explicitRefineryCap =
      caps["ext-refinery"] ??
      caps.refinery ??
      caps.kb_refinery ??
      caps.document_refinery ??
      undefined;
    const explicitRagCap =
      caps["ext-rag-pgvector"] ??
      caps.rag_pgvector ??
      caps.rag ??
      caps.semantic_chunks ??
      caps.pgvector ??
      undefined;

    const hasSlotMatching = (
      slot: AnyShellSlotKind,
      ids: readonly string[],
      capSet: readonly string[],
    ) =>
      this.hasSlot(
        slot,
        (e) =>
          ids.some((n) => e.id.includes(n)) ||
          Boolean(e.capability && capSet.includes(e.capability)),
      );

    const hasRefinerySlot =
      hasSlotMatching("space.previewTab", ["parsed", "refinery"], ["refinery", "ext-refinery"]) ||
      hasSlotMatching(
        "settings.opsSection",
        ["refinery", "kreuzberg"],
        ["refinery", "ext-refinery"],
      );

    const hasRagSlot = hasSlotMatching(
      "space.previewTab",
      ["chunks", "rag"],
      ["rag", "ext-rag-pgvector"],
    );

    const hasRefineryExt = exts.has("ext-refinery") || exts.has("refinery");
    const hasRagExt = exts.has("ext-rag-pgvector") || exts.has("rag-pgvector");
    const isRefineryDisabled =
      disabledExts.has("ext-refinery") ||
      disabledExts.has("refinery") ||
      explicitRefineryCap === false;
    const isRagDisabled =
      disabledExts.has("ext-rag-pgvector") ||
      disabledExts.has("rag-pgvector") ||
      explicitRagCap === false;

    let refineryEnabled: boolean;
    let ragChunksEnabled: boolean;

    if (isRefineryDisabled) {
      refineryEnabled = false;
    } else if (this.manifestLoaded) {
      refineryEnabled = Boolean(explicitRefineryCap === true || hasRefineryExt || hasRefinerySlot);
    } else {
      refineryEnabled =
        explicitRefineryCap !== undefined ? explicitRefineryCap : hasRefineryExt || hasRefinerySlot;
    }

    if (isRagDisabled) {
      ragChunksEnabled = false;
    } else if (this.manifestLoaded) {
      ragChunksEnabled = Boolean(explicitRagCap === true || hasRagExt || hasRagSlot);
    } else {
      ragChunksEnabled = explicitRagCap !== undefined ? explicitRagCap : hasRagExt || hasRagSlot;
    }

    const isExtensionEnabled = (slug: string, aliases?: ReadonlyArray<string>): boolean => {
      if (matchesSet(disabledExts, slug, aliases)) return false;
      const capCandidates = aliases ? [slug, ...aliases] : [slug];
      let hasExplicitTrueCap = false;
      for (let i = 0; i < capCandidates.length; i++) {
        const capVal = caps[capCandidates[i]];
        if (capVal === false) return false;
        if (capVal === true) hasExplicitTrueCap = true;
      }
      if (hasExplicitTrueCap) return true;
      if (!this.manifestLoaded) return true;
      const profileNavKey = inferProfileNavKeyFromExtension(slug, aliases);
      const profileAllowed = isNavAllowedByDataProfile(
        this.profile,
        profileNavKey,
        exts,
        slug,
        aliases,
      );
      if (profileAllowed === false) return false;
      const isOptional = matchesSet(OPTIONAL_BACKEND_MODULE_SLUGS, slug, aliases);
      if (this.manifestHasExtensionsList && (this.profile === "minimal" || isOptional)) {
        return matchesSet(exts, slug, aliases);
      }
      return true;
    };

    const isNavEnabled = (navKey: string): boolean => {
      if (navKey === "approvals" || navKey === "dashboard" || navKey === "settings") return true;
      for (const slotKind of ["view.route", "nav.workspace", "nav.operations"] as const) {
        const hits = this.slots.get(slotKind)?.filter((e) => e.navKey === navKey);
        if (hits && hits.length > 0) {
          return hits.some((e) => this.isEntryEnabled(e));
        }
      }
      if (this.manifestNavKeys?.has(navKey)) {
        return true;
      }
      if (this.manifestLoaded && this.profile === "minimal") {
        if (this.manifestHasExtensionsList) {
          return exts.has(navKey) || exts.has(`mod-${navKey}`) || exts.has(`ext-${navKey}`);
        }
        return false;
      }
      // When builtin core plugins are mounted without the optional workspace suite
      // (e.g. VITE_FDBASE_PROFILE=base|fde compile-time pruning), treat unmounted
      // workspace navs as disabled so defaultNav resolves cleanly to ontology.
      if (
        this.hasPlugin("builtin:settings") &&
        (navKey === "hub" ||
          navKey === "projects" ||
          navKey === "meetings" ||
          navKey === "calendar")
      ) {
        return false;
      }
      return true;
    };

    const hasCapability = (capability: string): boolean => {
      const key = capability.trim();
      if (!key) return false;
      if (key === "refinery" || key === "ext-refinery") return refineryEnabled;
      if (
        key === "rag" ||
        key === "rag_pgvector" ||
        key === "ext-rag-pgvector" ||
        key === "semantic_chunks"
      ) {
        return ragChunksEnabled;
      }
      if (caps[key] === false || disabledExts.has(key)) return false;
      return Boolean(caps[key] === true || exts.has(key));
    };

    const preferredNav = resolveProfilePreferredNav(this.profile);
    const defaultNav: NavKey =
      preferredNav && isNavEnabled(preferredNav)
        ? preferredNav
        : isNavEnabled("hub")
          ? "hub"
          : isNavEnabled("ontology")
            ? "ontology"
            : isNavEnabled("approvals")
              ? "approvals"
              : isNavEnabled("dashboard")
                ? "dashboard"
                : "settings";

    return Object.freeze({
      manifestLoaded: this.manifestLoaded,
      profile: this.profile,
      capabilities: caps,
      allowedEntryOrigins: this.allowedEntryOrigins,
      enabledExtensions: exts,
      disabledExtensions: disabledExts,
      refineryEnabled,
      ragChunksEnabled,
      defaultNav,
      isNavEnabled,
      isExtensionEnabled,
      hasCapability,
    });
  }

  reset(): void {
    this.batch(() => {
      for (const dispose of Array.from(this.scopes.values())) {
        dispose();
      }
      this.scopes.clear();
      this.slots.clear();
      this.manifestScope = null;
      this.manifestLoaded = false;
      this.profile = "";
      this.baseCapabilitiesMap = {};
      this.capabilitiesMap = {};
      this.allowedEntryOrigins = Object.freeze([]);
      this.enabledExtensions = new Set();
      this.disabledExtensions = new Set();
      this.manifestHasExtensionsList = false;
      this.manifestNavKeys = null;
      this.drawerTarget = null;
      this.emit();
    });
    this.emitDrawer();
  }
}

export const shellPluginRegistry = new ShellPluginRegistry();

const UNSET_SHELL_REGISTRY = Symbol.for("fdbase.shell.unset_registry");

export const ShellRegistryContext = createContext<
  ShellPluginRegistry | typeof UNSET_SHELL_REGISTRY
>(UNSET_SHELL_REGISTRY);

function isProvidedShellRegistry(value: unknown): value is ShellPluginRegistry {
  return (
    value !== UNSET_SHELL_REGISTRY &&
    value !== null &&
    typeof value === "object" &&
    typeof (value as ShellPluginRegistry).getCapabilitiesSnapshot === "function"
  );
}

export interface UseShellCapabilitiesOptions {
  /** When true, throws an error if called outside `<ShellContextProvider>`. */
  requireProvider?: boolean;
}

export function useShellSlots<TPayload = unknown>(
  slot: AnyShellSlotKind,
): ReadonlyArray<ShellSlotEntry<TPayload>> {
  const ctxRegistry = useContext(ShellRegistryContext);
  const activeRegistry = isProvidedShellRegistry(ctxRegistry) ? ctxRegistry : shellPluginRegistry;
  const getSnapshot = activeRegistry.getSnapshotGetter<TPayload>(slot, false);
  return useSyncExternalStore(activeRegistry.subscribe, getSnapshot, getSnapshot);
}

export function useVisibleShellSlots<TPayload = unknown>(
  slot: AnyShellSlotKind,
): ReadonlyArray<ShellSlotEntry<TPayload>> {
  const ctxRegistry = useContext(ShellRegistryContext);
  const activeRegistry = isProvidedShellRegistry(ctxRegistry) ? ctxRegistry : shellPluginRegistry;
  const getSnapshot = activeRegistry.getSnapshotGetter<TPayload>(slot, true);
  return useSyncExternalStore(activeRegistry.subscribe, getSnapshot, getSnapshot);
}

export function useShellCapabilities(
  options?: UseShellCapabilitiesOptions,
): ShellCapabilitiesContextValue {
  const ctxRegistry = useContext(ShellRegistryContext);
  const hasProvider = isProvidedShellRegistry(ctxRegistry);
  if (options?.requireProvider && !hasProvider) {
    throw new Error("useShellCapabilities must be used within a ShellContextProvider");
  }
  const activeRegistry = hasProvider ? ctxRegistry : shellPluginRegistry;
  const snapshot = useSyncExternalStore(
    activeRegistry.subscribe,
    activeRegistry.getCapabilitiesSnapshot,
    activeRegistry.getCapabilitiesSnapshot,
  );
  return useMemo(
    () =>
      Object.freeze({
        ...snapshot,
        registry: activeRegistry,
        getSlots: <TPayload = unknown>(slot: AnyShellSlotKind) =>
          activeRegistry.getSlots<TPayload>(slot),
        getVisibleSlots: <TPayload = unknown>(slot: AnyShellSlotKind) =>
          activeRegistry.getVisibleSlots<TPayload>(slot),
      }),
    [activeRegistry, snapshot],
  );
}

export function useResourceDrawerTarget(): ResourceDrawerTarget | null {
  const ctxRegistry = useContext(ShellRegistryContext);
  const activeRegistry = isProvidedShellRegistry(ctxRegistry) ? ctxRegistry : shellPluginRegistry;
  return useSyncExternalStore(
    activeRegistry.subscribeDrawer,
    activeRegistry.getResourceDrawerTarget,
    activeRegistry.getResourceDrawerTarget,
  );
}
