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
  UIManifestTrustedEsmDescriptor,
} from "../api/shell.ts";
import type { TrustedEsmLoadResult, TrustedEsmPluginModule } from "./trusted-esm-loader.ts";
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
  prefer_remote_views?: boolean | string[];
  slots?: ExtendedUIManifestSlotContribution[];
};

export type RemoteViewPrecedence = "builtin-first" | "remote-first" | ReadonlyArray<string>;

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
  /** When true on a remote slot, overrides a colliding built-in view for the same `navKey`. */
  overrideBuiltin?: boolean;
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

export type ShellOrgMode = "opc" | "enterprise" | "";

const PERSONAL_NAV_STORAGE_KEY = "fdbase_personal_nav_v1";

function readStoredPersonalNavSet(): Set<string> {
  try {
    if (typeof window === "undefined" || !window.localStorage) return new Set();
    const raw = window.localStorage.getItem(PERSONAL_NAV_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((v): v is string => typeof v === "string" && v.trim().length > 0));
  } catch {
    return new Set();
  }
}

function writeStoredPersonalNavSet(keys: ReadonlySet<string>): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    window.localStorage.setItem(PERSONAL_NAV_STORAGE_KEY, JSON.stringify(Array.from(keys)));
  } catch {
    // Ignore storage quota/privacy mode failures
  }
}

export interface ShellCapabilitiesSnapshot {
  /** True when `/api/v1/extensions/ui-manifest` succeeded and drives slot visibility. */
  manifestLoaded: boolean;
  /** Profile reported by backend (e.g. `minimal`, `workspace`, `enterprise`). */
  profile: string;
  /** Active organization operating mode (`"opc"`, `"enterprise"`, or `""` before auth loads). */
  orgMode: ShellOrgMode;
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
  /** Whether a quiet personal-mode nav item (`approvals` / `dashboard`) is pinned by the user. */
  isPersonalNavEnabled: (navKey: string) => boolean;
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

const KNOWN_FDB_RESOURCE_KINDS = new Set<FdbResourceKind>([
  "file",
  "table",
  "record",
  "project",
  "meeting",
  "calendar",
  "event",
  "approval",
  "workflow",
  "conversation",
  "space",
  "app",
  "code",
  "issue",
  "ontology",
  "connector",
  "dashboard",
  "settings",
]);

function isShellSlotKind(value: string): value is ShellSlotKind {
  return KNOWN_SLOT_KINDS.has(value as ShellSlotKind);
}

function asMetaRecord(meta: unknown): Record<string, unknown> | undefined {
  return meta && typeof meta === "object" && !Array.isArray(meta)
    ? (meta as Record<string, unknown>)
    : undefined;
}

function extractFirstPathSegment(rawPath?: string): string {
  if (typeof rawPath !== "string") return "";
  const trimmed = rawPath.trim();
  if (!trimmed) return "";
  const cleaned = trimmed.replace(/^#?\/+/, "").split(/[?#]/, 1)[0] ?? "";
  if (!cleaned) return "";
  for (const seg of cleaned.split("/")) {
    const s = seg.trim();
    if (s) return s;
  }
  return "";
}

function dedupeStrings(
  first?: ReadonlyArray<string>,
  second?: ReadonlyArray<string>,
): ReadonlyArray<string> | undefined {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (list?: ReadonlyArray<string>) => {
    if (!list) return;
    for (const raw of list) {
      if (typeof raw !== "string") continue;
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const key = trimmed.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(trimmed);
    }
  };
  add(first);
  add(second);
  return out.length > 0 ? out : undefined;
}

function readStringArrayProp(
  direct: unknown,
  meta: Record<string, unknown> | undefined,
  ...metaKeys: string[]
): string[] {
  const rawList: unknown[] = [];
  if (Array.isArray(direct)) {
    rawList.push(...direct);
  }
  if (meta) {
    for (const key of metaKeys) {
      const val = meta[key];
      if (Array.isArray(val)) {
        rawList.push(...val);
      } else if (typeof val === "string" && val.trim()) {
        rawList.push(val);
      }
    }
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of rawList) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

function readBooleanProp(
  direct: unknown,
  meta: Record<string, unknown> | undefined,
  ...metaKeys: string[]
): boolean | undefined {
  if (typeof direct === "boolean") return direct;
  if (meta) {
    for (const key of metaKeys) {
      if (typeof meta[key] === "boolean") return meta[key] as boolean;
    }
  }
  return undefined;
}

function readSafeCssClassProp(
  direct: unknown,
  meta: Record<string, unknown> | undefined,
  ...metaKeys: string[]
): string | undefined {
  const candidates: unknown[] = [direct];
  if (meta) {
    for (const key of metaKeys) candidates.push(meta[key]);
  }
  for (const cand of candidates) {
    if (typeof cand !== "string") continue;
    const trimmed = cand.trim();
    if (!trimmed || trimmed.length > 256) continue;
    if (/[\r\n\0<>'"]/.test(trimmed)) continue;
    return trimmed;
  }
  return undefined;
}

function readHashFormatProp(
  direct: unknown,
  meta: Record<string, unknown> | undefined,
): "standard" | "spaces" | "tables" | undefined {
  const candidates: unknown[] = [direct, meta?.hash_format, meta?.hashFormat];
  for (const cand of candidates) {
    if (cand === "standard" || cand === "spaces" || cand === "tables") {
      return cand;
    }
  }
  return undefined;
}

function readOverrideBuiltinProp(
  direct: unknown,
  meta: Record<string, unknown> | undefined,
): boolean | undefined {
  const explicit = readBooleanProp(direct, meta, "override_builtin", "overrideBuiltin");
  if (explicit !== undefined) return explicit;
  const prec = typeof meta?.precedence === "string" ? meta.precedence.trim().toLowerCase() : "";
  if (prec === "remote") return true;
  if (prec === "builtin") return false;
  return undefined;
}

function extractUriHintsFromPattern(uriPattern?: string): {
  provider?: string;
  kind?: FdbResourceKind;
} {
  if (typeof uriPattern !== "string") return {};
  const trimmed = uriPattern.trim();
  if (!trimmed.toLowerCase().startsWith("fdb://")) return {};
  const rest = trimmed.slice("fdb://".length).split(/[?#]/, 1)[0] ?? "";
  const parts = rest.split("/").filter(Boolean);
  // Canonical pattern: fdb://<space>/<provider>/<kind>/<id>
  const out: { provider?: string; kind?: FdbResourceKind } = {};
  if (parts.length >= 2) {
    const rawProv = parts[1].trim();
    if (rawProv && !rawProv.includes("*")) {
      out.provider = rawProv;
    }
  }
  if (parts.length >= 3) {
    const rawKind = parts[2].trim().toLowerCase() as FdbResourceKind;
    if (rawKind && !rawKind.includes("*") && KNOWN_FDB_RESOURCE_KINDS.has(rawKind)) {
      out.kind = rawKind;
    }
  }
  return out;
}

function hasRemoteViewRenderer(entry: ShellSlotEntry): boolean {
  if (entry.entryUrl) return true;
  if (
    entry.renderTier === "l1_block" ||
    entry.renderTier === "l2_iframe" ||
    entry.renderTier === "l3_iframe"
  ) {
    return true;
  }
  const meta = asMetaRecord(entry.meta);
  return Boolean(meta && ("tone_ir" in meta || "root" in meta || "blocks" in meta));
}

export interface ResolvedRemoteRouteSlot {
  readonly slot: ShellSlotEntry | undefined;
  readonly preferRemote: boolean;
  readonly isRemoteL1Block: boolean;
  readonly isRemoteIframe: boolean;
  readonly entryUrl: string | undefined;
  readonly renderTier: string | undefined;
  readonly meta: ShellSlotEntry["meta"];
  readonly extensionSlug: string | undefined;
  readonly fullHeight: boolean | undefined;
  readonly showHeaderSpaceContext: boolean | undefined;
  readonly maxWidthClass: string | undefined;
}

function isSlotRemoteViewCandidate(entry: ShellSlotEntry | undefined): entry is ShellSlotEntry {
  if (!entry || entry.renderTier === "builtin") return false;
  return hasRemoteViewRenderer(entry);
}

/**
 * Resolves the authoritative remote renderer slot and layout hints across `view.route` and
 * `nav.workspace`/`nav.operations` slots. Ensures `nav.workspace`-only Stage 2 overrides
 * (with `override_builtin: true` or `prefer_remote_views`) are never shadowed by a colliding
 * built-in `view.route` slot's `renderTier: "builtin"` or `extensionSlug: "mod-*"`, and
 * guards against empty overrides that lack an actual remote renderer.
 */
export function resolveActiveRemoteSlot(
  exactActiveRoute: ShellSlotEntry | undefined,
  activeNavEntry: ShellSlotEntry | undefined,
): ResolvedRemoteRouteSlot {
  const remoteSlot = isSlotRemoteViewCandidate(exactActiveRoute)
    ? exactActiveRoute
    : isSlotRemoteViewCandidate(activeNavEntry)
      ? activeNavEntry
      : undefined;

  const preferRemote = Boolean(
    remoteSlot && (exactActiveRoute?.overrideBuiltin || activeNavEntry?.overrideBuiltin),
  );
  const hasLocalViewRenderer =
    !preferRemote && Boolean(exactActiveRoute?.component || exactActiveRoute?.renderView);

  const entryUrl = remoteSlot?.entryUrl;
  const renderTier = remoteSlot?.renderTier;
  const meta = remoteSlot?.meta;
  const metaObj = asMetaRecord(meta);
  const hasToneIR = Boolean(
    metaObj && ("tone_ir" in metaObj || "root" in metaObj || "blocks" in metaObj),
  );

  const isRemoteL1Block =
    !hasLocalViewRenderer &&
    Boolean(remoteSlot) &&
    (renderTier === "l1_block" || (!entryUrl && hasToneIR));
  const isRemoteIframe =
    !hasLocalViewRenderer &&
    !isRemoteL1Block &&
    Boolean(entryUrl) &&
    (renderTier === "l2_iframe" || renderTier === "l3_iframe");

  return {
    slot: remoteSlot,
    preferRemote,
    isRemoteL1Block,
    isRemoteIframe,
    entryUrl,
    renderTier,
    meta,
    extensionSlug: remoteSlot?.extensionSlug,
    fullHeight: preferRemote
      ? (remoteSlot?.fullHeight ?? exactActiveRoute?.fullHeight ?? activeNavEntry?.fullHeight)
      : (exactActiveRoute?.fullHeight ?? activeNavEntry?.fullHeight),
    showHeaderSpaceContext: preferRemote
      ? (remoteSlot?.showHeaderSpaceContext ??
        exactActiveRoute?.showHeaderSpaceContext ??
        activeNavEntry?.showHeaderSpaceContext)
      : (exactActiveRoute?.showHeaderSpaceContext ?? activeNavEntry?.showHeaderSpaceContext),
    maxWidthClass: preferRemote
      ? (remoteSlot?.maxWidthClass ??
        exactActiveRoute?.maxWidthClass ??
        activeNavEntry?.maxWidthClass)
      : (exactActiveRoute?.maxWidthClass ?? activeNavEntry?.maxWidthClass),
  };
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
  private orgMode: ShellOrgMode = "";
  private pendingApprovalsCount = 0;
  private personalNavEnabled = readStoredPersonalNavSet();
  private baseCapabilitiesMap: Record<string, boolean> = {};
  private capabilitiesMap: Record<string, boolean> = {};
  private allowedEntryOrigins: ReadonlyArray<string> = Object.freeze([]);
  private trustedEsmDescriptors: ReadonlyArray<UIManifestTrustedEsmDescriptor> = Object.freeze([]);
  private trustedEsmLoadResults = new Map<string, TrustedEsmLoadResult>();
  private trustedEsmImporter?: (entryUrl: string) => Promise<TrustedEsmPluginModule>;
  private pendingTrustedEsmLoad: Promise<ReadonlyArray<TrustedEsmLoadResult>> | null = null;
  private trustedEsmEpoch = 0;
  private enabledExtensions = new Set<string>();
  private disabledExtensions = new Set<string>();
  private manifestHasExtensionsList = false;
  private manifestNavKeys: Set<string> | null = null;
  private remoteViewPrecedence: RemoteViewPrecedence = "builtin-first";
  private manifestPreferRemoteViews: boolean | ReadonlySet<string> | null = null;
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

  /** Synchronizes the active organization operating mode (`opc` vs `enterprise`) into slot visibility. */
  setOrgMode(mode: string | null | undefined): void {
    const raw = (mode ?? "").trim().toLowerCase();
    const next: ShellOrgMode = raw === "opc" || raw === "enterprise" ? raw : "";
    if (next === this.orgMode) return;
    this.orgMode = next;
    this.emit();
  }

  getOrgMode(): ShellOrgMode {
    return this.orgMode;
  }

  /** Updates pending approval count so personal mode can surface `approvals` nav automatically when > 0. */
  setPendingApprovalsCount(count: number): void {
    const next = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
    const prevVisible = this.pendingApprovalsCount > 0;
    const nextVisible = next > 0;
    this.pendingApprovalsCount = next;
    if (this.orgMode === "opc" && prevVisible !== nextVisible) {
      this.emit();
    }
  }

  /** Allows personal-mode users to opt in/out of pinning optional nav items (`approvals`, `dashboard`). */
  setPersonalNavEnabled(navKey: string, enabled: boolean): void {
    const key = navKey.trim();
    if (!key) return;
    const has = this.personalNavEnabled.has(key);
    if (has === enabled) return;
    const next = new Set(this.personalNavEnabled);
    if (enabled) {
      next.add(key);
    } else {
      next.delete(key);
    }
    this.personalNavEnabled = next;
    writeStoredPersonalNavSet(next);
    this.emit();
  }

  isPersonalNavEnabled(navKey: string): boolean {
    return this.personalNavEnabled.has(navKey.trim());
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
    if (navKey === "settings") return true;

    if (navKey) {
      if (this.capabilitiesMap[navKey] === false || this.disabledExtensions.has(navKey)) {
        return false;
      }
    }

    if (
      this.orgMode === "opc" &&
      (entry.slot === "nav.operations" || entry.slot === "nav.workspace") &&
      (navKey === "approvals" || navKey === "dashboard")
    ) {
      const explicitlyEnabled =
        this.capabilitiesMap[navKey] === true || this.personalNavEnabled.has(navKey);
      const surfacedByPending = navKey === "approvals" && this.pendingApprovalsCount > 0;
      if (!explicitlyEnabled && !surfacedByPending) {
        return false;
      }
    }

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
   * Configures Stage 2 view precedence when a remote `manifest:remote` slot collides with a
   * built-in React slot on the same `navKey`:
   * - `"builtin-first"` (default): built-in React views win unless the remote slot sets `override_builtin: true`.
   * - `"remote-first"`: remote views with an active renderer override colliding built-in views.
   * - `string[]`: only the specified `navKey`s prefer remote views over built-in views.
   */
  setRemoteViewPrecedence(precedence: RemoteViewPrecedence): void {
    this.remoteViewPrecedence = Array.isArray(precedence)
      ? Object.freeze(precedence.map((s) => s.trim()).filter(Boolean))
      : precedence;
    this.emit();
  }

  getRemoteViewPrecedence(): RemoteViewPrecedence {
    return this.remoteViewPrecedence;
  }

  private shouldRemoteOverrideBuiltin(
    slot: AnyShellSlotKind,
    remote: ShellSlotEntry,
    navKey: string,
  ): boolean {
    if (remote.pluginId !== "manifest:remote") return false;
    if (slot === "view.route" && !hasRemoteViewRenderer(remote)) return false;
    if (remote.overrideBuiltin === true) return true;
    if (remote.overrideBuiltin === false) return false;
    if (this.manifestPreferRemoteViews === true) {
      return slot === "view.route" || hasRemoteViewRenderer(remote);
    }
    if (
      this.manifestPreferRemoteViews instanceof Set &&
      this.manifestPreferRemoteViews.has(navKey)
    ) {
      return true;
    }
    if (this.remoteViewPrecedence === "remote-first") {
      return slot === "view.route" || hasRemoteViewRenderer(remote);
    }
    if (Array.isArray(this.remoteViewPrecedence) && this.remoteViewPrecedence.includes(navKey)) {
      return true;
    }
    return false;
  }

  private mergeCollidingNavSlot(
    slot: AnyShellSlotKind,
    builtin: ShellSlotEntry,
    remote: ShellSlotEntry,
    navKey: string,
  ): ShellSlotEntry {
    if (this.shouldRemoteOverrideBuiltin(slot, remote, navKey)) {
      return {
        ...remote,
        title: remote.title ?? builtin.title,
        titleZh: remote.titleZh ?? builtin.titleZh,
        labelKey: remote.labelKey ?? builtin.labelKey,
        mobileLabelKey: remote.mobileLabelKey ?? builtin.mobileLabelKey,
        icon: remote.icon ?? builtin.icon,
        iconComponent: remote.iconComponent ?? builtin.iconComponent,
        routeSlugs: dedupeStrings(remote.routeSlugs, builtin.routeSlugs),
        hashFormat: remote.hashFormat ?? builtin.hashFormat,
        uriKinds: dedupeStrings(remote.uriKinds, builtin.uriKinds) as
          | ReadonlyArray<FdbResourceKind>
          | undefined,
        uriProviders: dedupeStrings(remote.uriProviders, builtin.uriProviders),
        uriKindQueryDefaults: remote.uriKindQueryDefaults ?? builtin.uriKindQueryDefaults,
        showHeaderSpaceContext: remote.showHeaderSpaceContext ?? builtin.showHeaderSpaceContext,
        keepNavOnSpaceSwitch: remote.keepNavOnSpaceSwitch ?? builtin.keepNavOnSpaceSwitch,
        overrideBuiltin: true,
        component: undefined,
        renderView: undefined,
        lazyComponent: undefined,
        meta: builtin.meta || remote.meta ? { ...builtin.meta, ...remote.meta } : undefined,
      };
    }

    return {
      ...builtin,
      title: builtin.title ?? remote.title,
      titleZh: builtin.titleZh ?? remote.titleZh,
      entryUrl: builtin.entryUrl ?? remote.entryUrl,
      routeSlugs: dedupeStrings(builtin.routeSlugs, remote.routeSlugs),
      uriKinds: dedupeStrings(builtin.uriKinds, remote.uriKinds) as
        | ReadonlyArray<FdbResourceKind>
        | undefined,
      uriProviders: dedupeStrings(builtin.uriProviders, remote.uriProviders),
      fullHeight: builtin.fullHeight ?? remote.fullHeight,
      maxWidthClass: builtin.maxWidthClass ?? remote.maxWidthClass,
      showHeaderSpaceContext: builtin.showHeaderSpaceContext ?? remote.showHeaderSpaceContext,
      meta: remote.meta ? { ...remote.meta, ...builtin.meta } : builtin.meta,
    };
  }

  /**
   * Returns deduplicated, capability-gated visible slots sorted by `order`.
   * When both a builtin plugin and `manifest:remote` declare the same `navKey`,
   * precedence follows `override_builtin` / `prefer_remote_views` / `setRemoteViewPrecedence`
   * (defaulting to builtin-first while merging remote metadata).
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
        byNavKey.set(nk, this.mergeCollidingNavSlot(slot, entry, existing, nk));
      } else if (existing.pluginId !== "manifest:remote" && entry.pluginId === "manifest:remote") {
        byNavKey.set(nk, this.mergeCollidingNavSlot(slot, existing, entry, nk));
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
    for (const slotKind of ["view.route", "nav.workspace", "nav.operations"] as const) {
      for (const entry of this.getSlots(slotKind)) {
        if (entry.navKey && entry.navKey.toLowerCase() === lower) {
          return entry.navKey as NavKey;
        }
        if (entry.routeSlugs?.some((s) => s.toLowerCase() === lower)) {
          return (entry.navKey ?? entry.routeSlugs[0]) as NavKey;
        }
        const pathSeg = extractFirstPathSegment(entry.path);
        if (pathSeg && pathSeg.toLowerCase() === lower) {
          return (entry.navKey ?? pathSeg) as NavKey;
        }
      }
    }
    return null;
  }

  getSlugForNav(navKey: NavKey): string {
    for (const slotKind of ["view.route", "nav.workspace", "nav.operations"] as const) {
      const entry = this.getSlots(slotKind).find(
        (e) => e.navKey === navKey && Boolean(e.routeSlugs?.length),
      );
      if (entry?.routeSlugs?.length) return entry.routeSlugs[0];
    }
    for (const slotKind of ["view.route", "nav.workspace", "nav.operations"] as const) {
      const entry = this.getSlots(slotKind).find((e) => e.navKey === navKey && Boolean(e.path));
      const seg = extractFirstPathSegment(entry?.path);
      if (seg) return seg;
    }
    return navKey === "dev_studio" ? "dev-studio" : navKey;
  }

  getHashFormatForNav(navKey: NavKey): "standard" | "spaces" | "tables" {
    for (const slotKind of ["view.route", "nav.workspace", "nav.operations"] as const) {
      const entry = this.getSlots(slotKind).find(
        (e) => e.navKey === navKey && Boolean(e.hashFormat),
      );
      if (entry?.hashFormat) return entry.hashFormat;
    }
    return navKey === "spaces" ? "spaces" : navKey === "tables" ? "tables" : "standard";
  }

  resolveRouteForFdbUri(parsed: ParsedFdbUri, fallbackSpaceSlug?: string): HashRoute | null {
    const query = Object.keys(parsed.params).length > 0 ? parsed.params : undefined;
    const spaceSlug = parsed.spaceSlug || fallbackSpaceSlug;
    const routes: ShellSlotEntry[] = [
      ...this.getSlots("view.route"),
      ...this.getSlots("nav.workspace"),
      ...this.getSlots("nav.operations"),
    ];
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

    // 2. Resource kind match across registered `view.route` and nav slots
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
        this.manifestPreferRemoteViews = null;
        this.trustedEsmEpoch += 1;
        this.trustedEsmDescriptors = Object.freeze([]);
        this.trustedEsmLoadResults.clear();
        this.pendingTrustedEsmLoad = null;
        this.emit();
        return;
      }

      this.manifestLoaded = true;
      this.profile =
        typeof manifest.profile === "string" ? manifest.profile.trim().toLowerCase() : "";
      if (manifest.prefer_remote_views === true) {
        this.manifestPreferRemoteViews = true;
      } else if (Array.isArray(manifest.prefer_remote_views)) {
        this.manifestPreferRemoteViews = new Set(
          manifest.prefer_remote_views
            .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
            .map((s) => s.trim()),
        );
      } else {
        this.manifestPreferRemoteViews = null;
      }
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
        const meta = asMetaRecord(s.meta);
        if (typeof s.nav_key === "string" && s.nav_key.trim()) {
          return s.nav_key.trim();
        }
        const metaNavKey =
          typeof meta?.nav_key === "string"
            ? meta.nav_key.trim()
            : typeof meta?.navKey === "string"
              ? meta.navKey.trim()
              : "";
        if (metaNavKey) {
          return metaNavKey;
        }
        if (s.slot === "nav.workspace" || s.slot === "nav.operations" || s.slot === "view.route") {
          const firstSeg = extractFirstPathSegment(s.path);
          if (firstSeg) {
            const matched =
              this.resolveNavFromSlug(firstSeg) ?? CANONICAL_PATH_TO_NAV[firstSeg.toLowerCase()];
            if (matched) return matched;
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
        const meta = asMetaRecord(s.meta);
        const derivedNavKey = resolveManifestNavKey(s);
        if (s.slot === "nav.workspace" || s.slot === "nav.operations") {
          hasNavDeclaration = true;
          if (derivedNavKey) {
            navKeys.add(derivedNavKey);
          }
        }
        const firstPathSeg = extractFirstPathSegment(s.path);
        const explicitRouteSlugs = readStringArrayProp(
          s.route_slugs,
          meta,
          "route_slugs",
          "routeSlugs",
        );
        const routeSlugs = dedupeStrings(
          explicitRouteSlugs,
          firstPathSeg ? [firstPathSeg] : undefined,
        );
        const uriHints = extractUriHintsFromPattern(s.uri_pattern);
        const uriProviders = dedupeStrings(
          readStringArrayProp(s.uri_providers, meta, "uri_providers", "uriProviders"),
          uriHints.provider ? [uriHints.provider] : undefined,
        );
        const rawUriKinds = dedupeStrings(
          readStringArrayProp(s.uri_kinds, meta, "uri_kinds", "uriKinds"),
          uriHints.kind ? [uriHints.kind] : undefined,
        );
        const uriKinds = rawUriKinds
          ?.map((k) => k.toLowerCase())
          .filter((k): k is FdbResourceKind => KNOWN_FDB_RESOURCE_KINDS.has(k as FdbResourceKind));
        const fullHeight = readBooleanProp(s.full_height, meta, "full_height", "fullHeight");
        const showHeaderSpaceContext = readBooleanProp(
          s.show_header_space_context,
          meta,
          "show_header_space_context",
          "showHeaderSpaceContext",
        );
        const keepNavOnSpaceSwitch = readBooleanProp(
          s.keep_nav_on_space_switch,
          meta,
          "keep_nav_on_space_switch",
          "keepNavOnSpaceSwitch",
        );
        const maxWidthClass = readSafeCssClassProp(
          s.max_width_class,
          meta,
          "max_width_class",
          "maxWidthClass",
        );
        const hashFormat = readHashFormatProp(s.hash_format, meta);
        const overrideBuiltin = readOverrideBuiltinProp(s.override_builtin, meta);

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
          ...(routeSlugs ? { routeSlugs } : {}),
          ...(hashFormat ? { hashFormat } : {}),
          ...(uriProviders ? { uriProviders } : {}),
          ...(uriKinds && uriKinds.length > 0 ? { uriKinds } : {}),
          ...(fullHeight !== undefined ? { fullHeight } : {}),
          ...(maxWidthClass ? { maxWidthClass } : {}),
          ...(showHeaderSpaceContext !== undefined ? { showHeaderSpaceContext } : {}),
          ...(keepNavOnSpaceSwitch !== undefined ? { keepNavOnSpaceSwitch } : {}),
          ...(overrideBuiltin !== undefined ? { overrideBuiltin } : {}),
          extensionSlug: s.extension,
          capability: s.capability,
          requiredCapability: s.capability,
          renderTier: s.render_tier,
          entryUrl: s.entry_url,
          meta: s.meta,
        });
      }

      this.manifestNavKeys = hasNavDeclaration ? navKeys : null;
      const nextTrustedEsm = Array.isArray(manifest.trusted_esm)
        ? Object.freeze(manifest.trusted_esm.filter((item) => Boolean(item?.plugin_id)))
        : Object.freeze([]);
      this.trustedEsmEpoch += 1;
      const loadEpoch = this.trustedEsmEpoch;
      this.trustedEsmDescriptors = nextTrustedEsm;
      this.trustedEsmLoadResults.clear();
      if (nextTrustedEsm.length > 0) {
        const importer = this.trustedEsmImporter;
        this.pendingTrustedEsmLoad = import("./trusted-esm-loader.ts")
          .then((mod) => mod.hydrateTrustedEsmPluginsFromManifest(nextTrustedEsm, { importer }))
          .then((results) => {
            if (this.trustedEsmEpoch === loadEpoch) {
              for (const res of results) {
                this.trustedEsmLoadResults.set(res.pluginId, res);
              }
            }
            return results;
          })
          .catch(() => Object.freeze([]));
      } else {
        this.pendingTrustedEsmLoad = null;
      }
      this.emit();
    });
  }

  getTrustedEsmDescriptors(): ReadonlyArray<UIManifestTrustedEsmDescriptor> {
    return this.trustedEsmDescriptors;
  }

  getTrustedEsmLoadResults(): ReadonlyMap<string, TrustedEsmLoadResult> {
    return this.trustedEsmLoadResults;
  }

  setTrustedEsmImporter(importer?: (entryUrl: string) => Promise<TrustedEsmPluginModule>): void {
    this.trustedEsmImporter = importer;
  }

  async waitForTrustedEsmLoads(): Promise<ReadonlyArray<TrustedEsmLoadResult>> {
    if (!this.pendingTrustedEsmLoad) {
      return Object.freeze([]);
    }
    return this.pendingTrustedEsmLoad;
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
      if (navKey === "settings") return true;
      if (caps[navKey] === false || disabledExts.has(navKey)) return false;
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
      // Excised Stage 3A office-suite nav keys (`hub`, `projects`, `calendar`) are disabled unless
      // mounted dynamically via ui-manifest by an external sidecar plugin (e.g. workspace-suite).
      // `meetings` stays enabled when its builtin plugin is mounted, and disabled when pruned
      // (e.g. VITE_FDBASE_STRIP_WORKSPACE=1 compile-time pruning).
      if (
        navKey === "hub" ||
        navKey === "projects" ||
        navKey === "calendar" ||
        (this.hasPlugin("builtin:settings") && navKey === "meetings")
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
        : isNavEnabled("ontology")
          ? "ontology"
          : isNavEnabled("hub")
            ? "hub"
            : isNavEnabled("approvals")
              ? "approvals"
              : isNavEnabled("dashboard")
                ? "dashboard"
                : "settings";

    const personalNavSnapshot = new Set(this.personalNavEnabled);
    const isPersonalNavEnabled = (navKey: string): boolean =>
      personalNavSnapshot.has(navKey.trim());

    return Object.freeze({
      manifestLoaded: this.manifestLoaded,
      profile: this.profile,
      orgMode: this.orgMode,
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
      isPersonalNavEnabled,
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
      this.orgMode = "";
      this.pendingApprovalsCount = 0;
      this.personalNavEnabled = new Set();
      this.baseCapabilitiesMap = {};
      this.capabilitiesMap = {};
      this.allowedEntryOrigins = Object.freeze([]);
      this.enabledExtensions = new Set();
      this.disabledExtensions = new Set();
      this.manifestHasExtensionsList = false;
      this.manifestNavKeys = null;
      this.remoteViewPrecedence = "builtin-first";
      this.manifestPreferRemoteViews = null;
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
