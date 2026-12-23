import {
  type ComponentType,
  type LazyExoticComponent,
  type ReactNode,
  useSyncExternalStore,
} from "react";

import type { UIManifestResponse, UIManifestSlotContribution } from "../api/shell.ts";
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

export type ShellSlotKind =
  | "nav.workspace"
  | "nav.operations"
  | "view.route"
  | "space.rightPanel"
  | "space.previewTab"
  | "space.fileBadge"
  | "space.fileAction"
  | "resource.drawer"
  | "hub.toolRenderer"
  | "hub.contextProvider"
  | "command.provider"
  | "settings.opsSection";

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
  slot: ShellSlotKind;
  pluginId: string;
  order: number;
  title?: string;
  titleZh?: string;
  labelKey?: TranslationKey;
  mobileLabelKey?: TranslationKey;
  icon?: string;
  iconComponent?: ShellIconComponent;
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
  meta?: Record<string, unknown>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  lazyComponent?: LazyExoticComponent<ComponentType<any>>;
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
}

const KNOWN_SLOT_KINDS = new Set<ShellSlotKind>([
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
]);

/**
 * Optional first-party Cordis modules whose backend HTTP routes are ONLY mounted
 * when active in the current Profile / Patch (returning 404 otherwise).
 * Whenever `/api/v1/extensions/ui-manifest` provides an `extensions` inventory,
 * these slugs are strictly gated across every profile (`minimal`, `workspace`, `enterprise`).
 */
const OPTIONAL_BACKEND_MODULE_SLUGS = new Set<string>([
  "mod-projects",
  "ext-projects",
  "projects",
  "mod-meetings",
  "ext-meetings",
  "meetings",
  "mod-workflows",
  "ext-workflows",
  "workflows",
  "automations",
  "mod-dev-studio",
  "ext-dev-studio",
  "dev-studio",
  "dev_studio",
  "devstudio",
  "mod-agent-rooms",
  "ext-agent-rooms",
  "agent-rooms",
  "agent_rooms",
  "mod-git-kb",
  "ext-git-kb",
  "ext-git",
  "git-kb",
  "gitkb",
  "mod-cloud-assets",
  "ext-cloud-assets",
  "cloud-assets",
  "cloudassets",
  "mod-collab",
  "ext-collab",
  "collab",
]);

function isShellSlotKind(value: string): value is ShellSlotKind {
  return KNOWN_SLOT_KINDS.has(value as ShellSlotKind);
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
  private readonly slots = new Map<ShellSlotKind, ShellSlotEntry[]>();
  private readonly scopes = new Map<string, () => void>();
  private readonly listeners = new Set<() => void>();
  private readonly slotCache = new Map<ShellSlotKind, ReadonlyArray<ShellSlotEntry>>();
  private readonly visibleSlotCache = new Map<ShellSlotKind, ReadonlyArray<ShellSlotEntry>>();
  private manifestScope: ShellPluginContext | null = null;

  private manifestLoaded = false;
  private profile = "";
  private baseCapabilitiesMap: Record<string, boolean> = {};
  private capabilitiesMap: Record<string, boolean> = {};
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

  private emit(): void {
    this.slotCache.clear();
    this.visibleSlotCache.clear();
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
    const ctx = this.createPluginContext(plugin.id);
    plugin.setup(ctx);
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
      // LIFO rollback matching Cordis Scope semantics
      for (let i = disposers.length - 1; i >= 0; i--) {
        try {
          disposers[i]();
        } catch {
          // Continue rolling back remaining resources
        }
      }
      disposers.length = 0;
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

  getSlots<TPayload = unknown>(slot: ShellSlotKind): ReadonlyArray<ShellSlotEntry<TPayload>> {
    const cached = this.slotCache.get(slot);
    if (cached) return cached as ReadonlyArray<ShellSlotEntry<TPayload>>;
    const list = Object.freeze([...(this.slots.get(slot) ?? [])]);
    this.slotCache.set(slot, list);
    return list as ReadonlyArray<ShellSlotEntry<TPayload>>;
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
      if (this.manifestLoaded && capState === undefined && !this.enabledExtensions.has(cap)) {
        // Explicit capability requirement not satisfied when manifest is loaded
        if (
          cap === "refinery" ||
          cap === "ext-refinery" ||
          cap === "rag" ||
          cap === "rag_pgvector" ||
          cap === "semantic_chunks" ||
          cap === "ext-rag-pgvector"
        ) {
          return false;
        }
      }
    }

    const candidates: string[] = [];
    if (entry.extensionSlug) candidates.push(entry.extensionSlug);
    if (entry.extensionAliases) candidates.push(...entry.extensionAliases);

    if (candidates.length > 0) {
      if (candidates.some((slug) => this.disabledExtensions.has(slug))) {
        return false;
      }
    }

    const isOptionalBackendModule = candidates.some((slug) =>
      OPTIONAL_BACKEND_MODULE_SLUGS.has(slug),
    );

    if (
      (entry.slot === "nav.workspace" ||
        entry.slot === "nav.operations" ||
        entry.slot === "view.route") &&
      navKey
    ) {
      // Remote manifest entries that explicitly contributed nav keys are visible if their extension isn't disabled
      if (this.manifestNavKeys !== null) {
        return this.manifestNavKeys.has(navKey);
      }
      // In `minimal` profile OR for optional Cordis backend modules when extensions list is authoritative,
      // gate strictly on active extensions / capabilities to guarantee 0 dead links and 0 HTTP 404s.
      if (
        this.manifestLoaded &&
        candidates.length > 0 &&
        (this.profile === "minimal" || (this.manifestHasExtensionsList && isOptionalBackendModule))
      ) {
        const matchedExt = candidates.some((slug) => this.enabledExtensions.has(slug));
        const matchedCap = Boolean(cap && this.capabilitiesMap[cap] === true);
        return matchedExt || matchedCap;
      }
    }

    if (
      this.manifestLoaded &&
      candidates.length > 0 &&
      this.manifestHasExtensionsList &&
      (this.profile === "minimal" || isOptionalBackendModule)
    ) {
      return candidates.some((slug) => this.enabledExtensions.has(slug));
    }

    return true;
  }

  /**
   * Returns deduplicated, capability-gated visible slots sorted by `order`.
   * When both a builtin plugin and `manifest:remote` declare the same `navKey`,
   * the builtin entry is kept (preserving its React icon/i18n/lazy loader) while merging remote order/meta overrides.
   */
  getVisibleSlots<TPayload = unknown>(
    slot: ShellSlotKind,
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
      }
    }

    const merged = [...byNavKey.values(), ...withoutNavKey];
    merged.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
    const frozen = Object.freeze(merged);
    this.visibleSlotCache.set(slot, frozen);
    return frozen as ReadonlyArray<ShellSlotEntry<TPayload>>;
  }

  getRouteEntry(navKey: string): ShellSlotEntry | undefined {
    const visible = this.getVisibleSlots("view.route");
    return visible.find((entry) => entry.navKey === navKey);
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
    for (const entry of this.getSlots("view.route")) {
      if (entry.navKey === navKey && entry.routeSlugs && entry.routeSlugs.length > 0) {
        return entry.routeSlugs[0];
      }
    }
    return navKey === "dev_studio" ? "dev-studio" : navKey;
  }

  getHashFormatForNav(navKey: NavKey): "standard" | "spaces" | "tables" {
    for (const entry of this.getSlots("view.route")) {
      if (entry.navKey === navKey && entry.hashFormat) {
        return entry.hashFormat;
      }
    }
    if (navKey === "spaces") return "spaces";
    if (navKey === "tables") return "tables";
    return "standard";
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
      }
    }

    // 2. Resource kind match across registered `view.route` slots
    for (const entry of routes) {
      if (entry.navKey && entry.uriKinds?.includes(parsed.kind)) {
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

  applyUIManifest(manifest: UIManifestResponse | null): void {
    // Cleanly dispose previously mounted manifest slots first
    if (this.manifestScope) {
      this.manifestScope.dispose();
      this.manifestScope = null;
    }

    if (!manifest) {
      this.manifestLoaded = false;
      this.profile = "";
      this.capabilitiesMap = { ...this.baseCapabilitiesMap };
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

    const rawSlots: UIManifestSlotContribution[] = Array.isArray(manifest.slots)
      ? manifest.slots
      : [];
    for (let i = 0; i < rawSlots.length; i++) {
      const s = rawSlots[i];
      if (!s || typeof s.slot !== "string" || !isShellSlotKind(s.slot)) continue;
      const derivedNavKey =
        typeof s.nav_key === "string" && s.nav_key.trim()
          ? s.nav_key.trim()
          : s.slot === "nav.workspace" || s.slot === "nav.operations"
            ? s.id?.trim()
            : undefined;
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
  }

  private hasSlot(slot: ShellSlotKind, predicate?: (entry: ShellSlotEntry) => boolean): boolean {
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

    const hasRefinerySlot =
      this.hasSlot(
        "space.previewTab",
        (e) =>
          e.id.includes("parsed") ||
          e.id.includes("refinery") ||
          e.capability === "refinery" ||
          e.capability === "ext-refinery",
      ) ||
      this.hasSlot(
        "settings.opsSection",
        (e) =>
          e.id.includes("refinery") ||
          e.id.includes("kreuzberg") ||
          e.capability === "refinery" ||
          e.capability === "ext-refinery",
      );

    const hasRagSlot = this.hasSlot(
      "space.previewTab",
      (e) =>
        e.id.includes("chunks") ||
        e.id.includes("rag") ||
        e.capability === "rag" ||
        e.capability === "ext-rag-pgvector",
    );

    const hasRefineryExt = exts.has("ext-refinery") || exts.has("refinery");
    const hasRagExt = exts.has("ext-rag-pgvector") || exts.has("rag-pgvector");

    let refineryEnabled: boolean;
    let ragChunksEnabled: boolean;

    if (this.manifestLoaded) {
      refineryEnabled = Boolean(explicitRefineryCap === true || hasRefineryExt || hasRefinerySlot);
      ragChunksEnabled = Boolean(explicitRagCap === true || hasRagExt || hasRagSlot);
    } else {
      refineryEnabled =
        explicitRefineryCap !== undefined ? explicitRefineryCap : hasRefineryExt || hasRefinerySlot;
      ragChunksEnabled = explicitRagCap !== undefined ? explicitRagCap : hasRagExt || hasRagSlot;
    }

    const isExtensionEnabled = (slug: string, aliases?: ReadonlyArray<string>): boolean => {
      const candidates = aliases ? [slug, ...aliases] : [slug];
      if (candidates.some((s) => disabledExts.has(s))) return false;
      if (!this.manifestLoaded) return true;
      const isOptional = candidates.some((s) => OPTIONAL_BACKEND_MODULE_SLUGS.has(s));
      if (this.manifestHasExtensionsList && (this.profile === "minimal" || isOptional)) {
        return candidates.some((s) => exts.has(s));
      }
      return true;
    };

    const isNavEnabled = (navKey: string): boolean => {
      if (navKey === "approvals" || navKey === "dashboard" || navKey === "settings") return true;
      // Check registered view.route or nav.* slots if present
      const routeSlot = (this.slots.get("view.route") ?? []).find((e) => e.navKey === navKey);
      if (routeSlot) {
        return this.isEntryEnabled(routeSlot);
      }
      const navSlot = [
        ...(this.slots.get("nav.workspace") ?? []),
        ...(this.slots.get("nav.operations") ?? []),
      ].find((e) => e.navKey === navKey);
      if (navSlot) {
        return this.isEntryEnabled(navSlot);
      }
      if (this.manifestNavKeys !== null) {
        return this.manifestNavKeys.has(navKey);
      }
      if (this.manifestLoaded && this.profile === "minimal" && this.manifestHasExtensionsList) {
        return exts.has(navKey) || exts.has(`mod-${navKey}`) || exts.has(`ext-${navKey}`);
      }
      return true;
    };

    const defaultNav: NavKey = isNavEnabled("hub")
      ? "hub"
      : isNavEnabled("approvals")
        ? "approvals"
        : isNavEnabled("dashboard")
          ? "dashboard"
          : "settings";

    return Object.freeze({
      manifestLoaded: this.manifestLoaded,
      profile: this.profile,
      capabilities: caps,
      enabledExtensions: exts,
      disabledExtensions: disabledExts,
      refineryEnabled,
      ragChunksEnabled,
      defaultNav,
      isNavEnabled,
      isExtensionEnabled,
    });
  }

  reset(): void {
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
    this.enabledExtensions = new Set();
    this.disabledExtensions = new Set();
    this.manifestHasExtensionsList = false;
    this.manifestNavKeys = null;
    this.drawerTarget = null;
    this.emit();
    this.emitDrawer();
  }
}

export const shellPluginRegistry = new ShellPluginRegistry();

export function useShellSlots<TPayload = unknown>(
  slot: ShellSlotKind,
): ReadonlyArray<ShellSlotEntry<TPayload>> {
  return useSyncExternalStore(
    shellPluginRegistry.subscribe,
    () => shellPluginRegistry.getSlots<TPayload>(slot),
    () => shellPluginRegistry.getSlots<TPayload>(slot),
  );
}

export function useVisibleShellSlots<TPayload = unknown>(
  slot: ShellSlotKind,
): ReadonlyArray<ShellSlotEntry<TPayload>> {
  return useSyncExternalStore(
    shellPluginRegistry.subscribe,
    () => shellPluginRegistry.getVisibleSlots<TPayload>(slot),
    () => shellPluginRegistry.getVisibleSlots<TPayload>(slot),
  );
}

export function useShellCapabilities(): ShellCapabilitiesSnapshot {
  return useSyncExternalStore(
    shellPluginRegistry.subscribe,
    shellPluginRegistry.getCapabilitiesSnapshot,
    shellPluginRegistry.getCapabilitiesSnapshot,
  );
}

export function useResourceDrawerTarget(): ResourceDrawerTarget | null {
  return useSyncExternalStore(
    shellPluginRegistry.subscribeDrawer,
    shellPluginRegistry.getResourceDrawerTarget,
    shellPluginRegistry.getResourceDrawerTarget,
  );
}
