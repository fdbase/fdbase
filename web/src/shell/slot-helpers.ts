import type { FdbNavigateHandler, NavKey } from "../lib/navigation.ts";
import type { ShellNavBadgeContext, ShellSlotEntry } from "./plugin-registry.ts";

export type SlotBadgeTone =
  | "neutral"
  | "accent"
  | "info"
  | "success"
  | "warning"
  | "destructive"
  | "ai";

const VALID_BADGE_TONES = new Set<SlotBadgeTone>([
  "neutral",
  "accent",
  "info",
  "success",
  "warning",
  "destructive",
  "ai",
]);

export interface SpaceFileBadgeEntryLike {
  name: string;
  rel_path: string;
  mime_type?: string;
  is_dir?: boolean;
  kind?: string;
  refinery_status?: string;
}

export interface SpaceFileBadgePayload {
  spaceSlug?: string;
  entry: SpaceFileBadgeEntryLike;
  relPath: string;
  isDir: boolean;
}

export interface ResolvedFileBadge {
  id: string;
  label: string;
  tone: SlotBadgeTone;
  tooltip?: string;
}

export interface CommandProviderContext {
  query: string;
  selectedSpaceSlug?: string;
  navigateNav: (nav: NavKey) => void;
  navigateUri: FdbNavigateHandler;
}

export interface PluginCommandDescriptor {
  id?: string;
  label?: string;
  labelZh?: string;
  title?: string;
  titleZh?: string;
  subtitle?: string;
  subtitleZh?: string;
  description?: string;
  descriptionZh?: string;
  group?: string;
  groupZh?: string;
  badge?: string;
  shortcut?: string;
  keywords?: string | ReadonlyArray<string>;
  uri?: string;
  path?: string;
  navKey?: string;
  onSelect?: (ctx: CommandProviderContext) => void;
  execute?: (ctx: CommandProviderContext) => void;
}

export interface ResolvedPluginCommand {
  id: string;
  slotId: string;
  group: string;
  label: string;
  subtitle?: string;
  badge?: string;
  shortcut?: string;
  uri?: string;
  run: () => void;
}

function asCleanString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function resolveLocalizedSlotTitle<TPayload = unknown>(
  slot: ShellSlotEntry<TPayload>,
  isZh: boolean,
): string {
  const localized = isZh ? slot.titleZh || slot.title : slot.title || slot.titleZh;
  return localized?.trim() || slot.id;
}

function matchesSimpleGlob(pattern: string, candidate: string): boolean {
  const p = pattern.toLowerCase();
  const s = candidate.toLowerCase();
  let pi = 0;
  let si = 0;
  let starIdx = -1;
  let matchIdx = 0;

  while (si < s.length) {
    if (pi < p.length && p[pi] === s[si]) {
      pi += 1;
      si += 1;
    } else if (pi < p.length && p[pi] === "*") {
      starIdx = pi;
      matchIdx = si;
      pi += 1;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx += 1;
      si = matchIdx;
    } else {
      return false;
    }
  }

  while (pi < p.length && p[pi] === "*") {
    pi += 1;
  }
  return pi === p.length;
}

export function matchesFileBadgeSlot<TPayload = unknown>(
  slot: ShellSlotEntry<TPayload>,
  payload: SpaceFileBadgePayload,
): boolean {
  const meta = slot.meta;
  if (payload.isDir && meta?.includeDirs !== true) {
    return false;
  }

  if (Array.isArray(meta?.extensions) && meta.extensions.length > 0) {
    const lowerName = payload.entry.name.toLowerCase();
    const matched = meta.extensions.some((ext) => {
      if (typeof ext !== "string" || !ext.trim()) return false;
      const norm = ext.trim().toLowerCase();
      return lowerName.endsWith(norm.startsWith(".") ? norm : `.${norm}`);
    });
    if (!matched) return false;
  }

  if (Array.isArray(meta?.mimeTypes) && meta.mimeTypes.length > 0) {
    const mime = (payload.entry.mime_type ?? "").toLowerCase();
    const matched = meta.mimeTypes.some((target) => {
      if (typeof target !== "string" || !target.trim()) return false;
      const norm = target.trim().toLowerCase();
      return norm.endsWith("/*") ? mime.startsWith(norm.slice(0, -1)) : mime === norm;
    });
    if (!matched) return false;
  }

  const matchStatus = asCleanString(meta?.matchStatus);
  if (matchStatus && (payload.entry.refinery_status ?? "") !== matchStatus) {
    return false;
  }

  const uriPattern = asCleanString(slot.uriPattern);
  if (uriPattern) {
    const fdbUri = payload.spaceSlug
      ? `fdb://${payload.spaceSlug}/vfs/file/${payload.relPath}`
      : payload.relPath;
    if (!matchesSimpleGlob(uriPattern, payload.relPath) && !matchesSimpleGlob(uriPattern, fdbUri)) {
      return false;
    }
  }

  return true;
}

function isDynamicRefineryStatusSlot<TPayload = unknown>(slot: ShellSlotEntry<TPayload>): boolean {
  const meta = slot.meta;
  if (
    asCleanString(meta?.badgeText) ||
    asCleanString(meta?.badgeTextZh) ||
    asCleanString(meta?.label) ||
    asCleanString(meta?.labelZh) ||
    asCleanString(meta?.matchStatus)
  ) {
    return false;
  }
  const id = slot.id.trim().toLowerCase();
  if (id === "refinery-status-badge" || id === "refinery_status_badge") {
    return true;
  }
  const ext = slot.extensionSlug?.trim().toLowerCase();
  const cap = (slot.requiredCapability ?? slot.capability)?.trim().toLowerCase();
  return (
    slot.renderTier === "l1_native" &&
    (ext === "ext-refinery" || ext === "refinery" || cap === "refinery" || cap === "ext-refinery")
  );
}

function resolveRefineryStatusFileBadge(
  slotId: string,
  rawStatus: string | undefined,
  isZh: boolean,
): ResolvedFileBadge | null {
  const status = asCleanString(rawStatus).toLowerCase();
  switch (status) {
    case "queued":
      return { id: slotId, label: isZh ? "排队中" : "Queued", tone: "neutral" };
    case "pending":
      return { id: slotId, label: isZh ? "待解析" : "Pending", tone: "neutral" };
    case "parsing":
      return { id: slotId, label: isZh ? "解析中" : "Parsing", tone: "info" };
    case "indexed":
    case "ready":
      return { id: slotId, label: isZh ? "已索引" : "Indexed", tone: "success" };
    case "partial":
      return { id: slotId, label: isZh ? "部分解析" : "Partial", tone: "warning" };
    case "failed":
      return { id: slotId, label: isZh ? "解析失败" : "Failed", tone: "destructive" };
    default:
      return null;
  }
}

export function resolveDeclarativeFileBadge<TPayload = unknown>(
  slot: ShellSlotEntry<TPayload>,
  payload: SpaceFileBadgePayload,
  isZh: boolean,
): ResolvedFileBadge | null {
  if (!matchesFileBadgeSlot(slot, payload)) return null;
  if (isDynamicRefineryStatusSlot(slot)) {
    return resolveRefineryStatusFileBadge(slot.id, payload.entry.refinery_status, isZh);
  }
  const meta = slot.meta;
  const label =
    (isZh
      ? asCleanString(meta?.badgeTextZh) ||
        asCleanString(meta?.labelZh) ||
        asCleanString(slot.titleZh)
      : asCleanString(meta?.badgeText) ||
        asCleanString(meta?.label) ||
        asCleanString(slot.title)) ||
    asCleanString(meta?.badgeText) ||
    asCleanString(meta?.label) ||
    asCleanString(slot.title) ||
    asCleanString(slot.titleZh) ||
    slot.id;
  if (!label) return null;

  const rawTone = asCleanString(meta?.tone).toLowerCase() as SlotBadgeTone;
  const tone: SlotBadgeTone = VALID_BADGE_TONES.has(rawTone) ? rawTone : "neutral";
  const tooltip =
    (isZh
      ? asCleanString(meta?.tooltipZh) || asCleanString(meta?.descriptionZh)
      : asCleanString(meta?.tooltip) || asCleanString(meta?.description)) ||
    asCleanString(meta?.description) ||
    undefined;

  return { id: slot.id, label, tone, tooltip };
}

function normalizeKeywords(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === "string").join(" ");
  }
  return "";
}

function buildCommandRunner<TPayload = unknown>(
  desc: PluginCommandDescriptor,
  fallbackSlot: ShellSlotEntry<TPayload>,
  ctx: CommandProviderContext,
): (() => void) | null {
  if (typeof desc.onSelect === "function") {
    const fn = desc.onSelect;
    return () => fn(ctx);
  }
  if (typeof desc.execute === "function") {
    const fn = desc.execute;
    return () => fn(ctx);
  }
  const uri = asCleanString(desc.uri) || asCleanString(fallbackSlot.uriPattern);
  if (uri && (uri.startsWith("fdb://") || uri.startsWith("#/"))) {
    return () => ctx.navigateUri(uri);
  }
  const rawPath = asCleanString(desc.path) || asCleanString(fallbackSlot.path);
  if (rawPath) {
    const hashTarget = rawPath.startsWith("#")
      ? rawPath
      : rawPath.startsWith("/")
        ? `#${rawPath}`
        : `#/${rawPath}`;
    return () => ctx.navigateUri(hashTarget);
  }
  const navKey = asCleanString(desc.navKey) || asCleanString(fallbackSlot.navKey);
  if (navKey) {
    return () => ctx.navigateNav(navKey as NavKey);
  }
  return null;
}

export function resolveCommandProviderEntries<TPayload = unknown>(
  slots: ReadonlyArray<ShellSlotEntry<TPayload>>,
  ctx: CommandProviderContext,
  isZh: boolean,
  opts?: { hasBuiltinNewChat?: boolean },
): ReadonlyArray<ResolvedPluginCommand> {
  const lowerQuery = ctx.query.trim().toLowerCase();
  const out: ResolvedPluginCommand[] = [];
  const defaultGroup = isZh ? "扩展命令" : "Plugin Commands";

  for (const slot of slots) {
    if (opts?.hasBuiltinNewChat && slot.id === "cmd.hub.new-chat") {
      continue;
    }

    const meta = slot.meta;
    const descriptors: PluginCommandDescriptor[] = [];

    if (typeof meta?.getCommands === "function") {
      try {
        const dynamic = (meta.getCommands as (c: CommandProviderContext) => unknown)(ctx);
        if (Array.isArray(dynamic)) {
          for (const item of dynamic) {
            if (item && typeof item === "object" && !Array.isArray(item)) {
              descriptors.push(item as PluginCommandDescriptor);
            }
          }
        }
      } catch {
        // Isolate misbehaving third-party command providers cleanly
      }
    } else if (Array.isArray(meta?.commands)) {
      for (const item of meta.commands) {
        if (item && typeof item === "object" && !Array.isArray(item)) {
          descriptors.push(item as PluginCommandDescriptor);
        }
      }
    } else {
      descriptors.push({
        id: slot.id,
        title: slot.title,
        titleZh: slot.titleZh,
        subtitle: asCleanString(meta?.subtitle) || asCleanString(meta?.description) || undefined,
        subtitleZh:
          asCleanString(meta?.subtitleZh) || asCleanString(meta?.descriptionZh) || undefined,
        group: asCleanString(meta?.group) || undefined,
        groupZh: asCleanString(meta?.groupZh) || undefined,
        badge: asCleanString(meta?.badge) || undefined,
        shortcut: asCleanString(meta?.shortcut) || undefined,
        keywords: meta?.keywords as string | ReadonlyArray<string> | undefined,
        uri: asCleanString(meta?.uri) || undefined,
        path: slot.path,
        navKey: slot.navKey,
        onSelect:
          typeof meta?.onSelect === "function"
            ? (meta.onSelect as (c: CommandProviderContext) => void)
            : undefined,
        execute:
          typeof meta?.execute === "function"
            ? (meta.execute as (c: CommandProviderContext) => void)
            : undefined,
      });
    }

    for (let i = 0; i < descriptors.length; i += 1) {
      const desc = descriptors[i]!;
      const run = buildCommandRunner(desc, slot, ctx);
      if (!run) continue;

      const label =
        (isZh
          ? asCleanString(desc.labelZh) ||
            asCleanString(desc.titleZh) ||
            asCleanString(desc.label) ||
            asCleanString(desc.title)
          : asCleanString(desc.label) ||
            asCleanString(desc.title) ||
            asCleanString(desc.labelZh) ||
            asCleanString(desc.titleZh)) || slot.id;

      const subtitle =
        (isZh
          ? asCleanString(desc.subtitleZh) ||
            asCleanString(desc.descriptionZh) ||
            asCleanString(desc.subtitle) ||
            asCleanString(desc.description)
          : asCleanString(desc.subtitle) ||
            asCleanString(desc.description) ||
            asCleanString(desc.subtitleZh) ||
            asCleanString(desc.descriptionZh)) || undefined;

      const group =
        (isZh
          ? asCleanString(desc.groupZh) || asCleanString(desc.group)
          : asCleanString(desc.group) || asCleanString(desc.groupZh)) || defaultGroup;

      const badge =
        asCleanString(desc.badge) ||
        asCleanString(slot.extensionSlug) ||
        (isZh ? "插件" : "Plugin");

      const searchable = [
        label,
        subtitle ?? "",
        badge,
        slot.id,
        slot.pluginId,
        normalizeKeywords(desc.keywords),
      ]
        .join(" ")
        .toLowerCase();

      if (lowerQuery && !searchable.includes(lowerQuery)) continue;

      const cmdId = asCleanString(desc.id)
        ? `cmd-slot:${slot.id}:${asCleanString(desc.id)}`
        : `cmd-slot:${slot.id}:${i}`;

      out.push({
        id: cmdId,
        slotId: slot.id,
        group,
        label,
        subtitle,
        badge,
        shortcut: asCleanString(desc.shortcut) || undefined,
        uri: asCleanString(desc.uri) || undefined,
        run,
      });
    }
  }

  return out;
}

export interface MobileBottomTabDescriptor {
  readonly id: string;
  readonly kind: "slot" | "vault" | "capture";
  readonly slot?: ShellSlotEntry;
  readonly badge?: number;
}

export interface ResolvedMobileBottomTabs {
  readonly tabs: ReadonlyArray<MobileBottomTabDescriptor>;
  readonly hasMergedVaultTab: boolean;
}

function resolveNumericSlotBadge(
  slot: ShellSlotEntry,
  badgeContext: ShellNavBadgeContext,
): number | undefined {
  if (typeof slot.resolveBadgeCount === "function") {
    const raw = slot.resolveBadgeCount(badgeContext);
    if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
      return raw;
    }
  }
  if (slot.navKey === "approvals" && badgeContext.pendingApprovalsCount > 0) {
    return badgeContext.pendingApprovalsCount;
  }
  return undefined;
}

/**
 * Dynamically builds up to `maxTabs` (default 5) mobile bottom dock descriptors from
 * visible `nav.workspace` slots (including installed external plugins) and `nav.operations`
 * slots in deterministic registry `(order, id)` order with zero hardcoded navKey allowlist.
 */
export function resolveMobileBottomTabDescriptors(params: {
  workspaceSlots: ReadonlyArray<ShellSlotEntry>;
  opsSlots: ReadonlyArray<ShellSlotEntry>;
  badgeContext: ShellNavBadgeContext;
  maxTabs?: number;
}): ResolvedMobileBottomTabs {
  const maxTabs = Math.max(1, params.maxTabs ?? 5);
  const workspaceSlots = params.workspaceSlots.filter((s) => Boolean(s.navKey));
  const opsSlots = params.opsSlots.filter((s) => Boolean(s.navKey));

  const hasSpaces = workspaceSlots.some((s) => s.navKey === "spaces");
  const hasTables = workspaceSlots.some((s) => s.navKey === "tables");
  const hasMergedVaultTab = hasSpaces && hasTables;

  const urgentApprovalsSlot =
    params.badgeContext.pendingApprovalsCount > 0
      ? opsSlots.find((s) => s.navKey === "approvals")
      : undefined;
  const workspaceQuota = urgentApprovalsSlot && maxTabs >= 2 ? maxTabs - 1 : maxTabs;

  const tabs: MobileBottomTabDescriptor[] = [];
  const seen = new Set<string>();

  for (const slot of workspaceSlots) {
    if (tabs.length >= workspaceQuota) break;
    const navKey = slot.navKey!;
    if (hasMergedVaultTab && (navKey === "spaces" || navKey === "tables")) {
      if (seen.has("vault")) continue;
      seen.add("vault");
      seen.add("spaces");
      seen.add("tables");
      tabs.push({ id: "vault", kind: "vault", slot });
      continue;
    }
    if (seen.has(navKey)) continue;
    seen.add(navKey);
    const badge = resolveNumericSlotBadge(slot, params.badgeContext);
    tabs.push({ id: navKey, kind: "slot", slot, ...(badge !== undefined ? { badge } : {}) });
  }

  if (urgentApprovalsSlot && !seen.has("approvals") && tabs.length < maxTabs) {
    seen.add("approvals");
    const badge = resolveNumericSlotBadge(urgentApprovalsSlot, params.badgeContext);
    tabs.push({
      id: "approvals",
      kind: "slot",
      slot: urgentApprovalsSlot,
      ...(badge !== undefined ? { badge } : {}),
    });
  }

  for (const slot of opsSlots) {
    if (tabs.length >= maxTabs) break;
    const navKey = slot.navKey!;
    if (seen.has(navKey)) continue;
    seen.add(navKey);
    const badge = resolveNumericSlotBadge(slot, params.badgeContext);
    tabs.push({ id: navKey, kind: "slot", slot, ...(badge !== undefined ? { badge } : {}) });
  }

  const hasCaptureCapableSlot = workspaceSlots.some(
    (s) => s.navKey === "hub" || s.navKey === "meetings",
  );
  if (hasCaptureCapableSlot && !seen.has("capture") && tabs.length < maxTabs) {
    seen.add("capture");
    tabs.push({ id: "capture", kind: "capture" });
  }

  return { tabs, hasMergedVaultTab };
}

export interface SpaceFileActionPayload extends SpaceFileBadgePayload {
  onNavigateUri?: FdbNavigateHandler;
  openResourceDrawer?: (uri: string, title?: string, initialSlotId?: string) => void;
}

export interface ResolvedFileAction {
  readonly id: string;
  readonly slotId: string;
  readonly label: string;
  readonly destructive?: boolean;
  readonly run: () => void;
}

function interpolateFileTemplate(template: string, payload: SpaceFileBadgePayload): string {
  const space = encodeURIComponent(payload.spaceSlug ?? "default");
  const encodedPath = payload.relPath
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
  return template
    .replaceAll("{space}", space)
    .replaceAll("{spaceSlug}", space)
    .replaceAll("{path}", encodedPath)
    .replaceAll("{relPath}", encodedPath)
    .replaceAll("{name}", encodeURIComponent(payload.entry.name));
}

function pickLocalizedPair(zhPreferred: boolean, zhValue: string, enValue: string): string {
  if (zhPreferred) return zhValue || enValue;
  return enValue || zhValue;
}

export function resolveDeclarativeFileActions<TPayload = SpaceFileActionPayload>(
  slots: ReadonlyArray<ShellSlotEntry<TPayload>>,
  payload: SpaceFileActionPayload,
  isZh: boolean,
): ReadonlyArray<ResolvedFileAction> {
  const out: ResolvedFileAction[] = [];
  for (const slot of slots) {
    if (!matchesFileBadgeSlot(slot, payload)) continue;
    const meta = slot.meta;
    const label =
      pickLocalizedPair(
        isZh,
        asCleanString(meta?.labelZh) || asCleanString(slot.titleZh),
        asCleanString(meta?.label) || asCleanString(slot.title),
      ) || slot.id;
    const destructive = meta?.destructive === true;

    let run: (() => void) | null = null;
    if (typeof meta?.onSelect === "function") {
      const fn = meta.onSelect as (p: SpaceFileActionPayload) => void;
      run = () => {
        try {
          fn(payload);
        } catch {
          // Isolate misbehaving plugin file action handlers
        }
      };
    } else if (typeof meta?.execute === "function") {
      const fn = meta.execute as (p: SpaceFileActionPayload) => void;
      run = () => {
        try {
          fn(payload);
        } catch {
          // Isolate misbehaving plugin file action handlers
        }
      };
    } else if (asCleanString(meta?.drawerSlotId) && payload.openResourceDrawer) {
      const drawerSlotId = asCleanString(meta?.drawerSlotId);
      const fileUri = `fdb://${payload.spaceSlug || "default"}/vfs/file/${payload.relPath}`;
      run = () => payload.openResourceDrawer?.(fileUri, payload.entry.name, drawerSlotId);
    } else if (asCleanString(meta?.uri)) {
      const resolvedUri = interpolateFileTemplate(asCleanString(meta?.uri), payload);
      if (meta?.openInDrawer === true && payload.openResourceDrawer) {
        run = () => payload.openResourceDrawer?.(resolvedUri, payload.entry.name);
      } else if (payload.onNavigateUri) {
        run = () => payload.onNavigateUri?.(resolvedUri);
      }
    } else if (asCleanString(slot.path) || asCleanString(meta?.path)) {
      const rawPath = interpolateFileTemplate(
        asCleanString(meta?.path) || asCleanString(slot.path),
        payload,
      );
      const hashTarget = rawPath.startsWith("#")
        ? rawPath
        : rawPath.startsWith("/")
          ? `#${rawPath}`
          : `#/${rawPath}`;
      if (payload.onNavigateUri) {
        run = () => payload.onNavigateUri?.(hashTarget);
      }
    }

    if (!run) continue;
    out.push({
      id: `file-action:${slot.id}`,
      slotId: slot.id,
      label,
      ...(destructive ? { destructive: true } : {}),
      run,
    });
  }
  return out;
}

export function matchHubToolRendererSlots<TPayload = unknown>(
  slots: ReadonlyArray<ShellSlotEntry<TPayload>>,
  toolName: string,
): ReadonlyArray<ShellSlotEntry<TPayload>> {
  const normalizedTool = toolName.trim();
  if (!normalizedTool || slots.length === 0) return [];
  const matched: ShellSlotEntry<TPayload>[] = [];
  for (const slot of slots) {
    const meta = slot.meta;
    const patterns: string[] = [];
    const single = asCleanString(meta?.toolName) || asCleanString(meta?.tool_name);
    if (single) patterns.push(single);
    const list = meta?.toolNames ?? meta?.tool_names;
    if (Array.isArray(list)) {
      for (const item of list) {
        if (typeof item === "string" && item.trim()) patterns.push(item.trim());
      }
    }
    const uriPat = asCleanString(slot.uriPattern);
    if (uriPat) patterns.push(uriPat);

    if (patterns.length > 0) {
      if (patterns.some((pat) => matchesSimpleGlob(pat, normalizedTool))) {
        matched.push(slot);
      }
    } else if (meta?.matchAll === true || meta?.match_all === true) {
      matched.push(slot);
    }
  }
  return matched;
}

export interface ResolvedHubContextProvider {
  readonly id: string;
  readonly pluginId: string;
  readonly label: string;
  readonly description?: string;
  readonly badge?: string;
  readonly uriPattern?: string;
  readonly extensionSlug?: string;
  readonly isExternal: boolean;
  readonly slot: ShellSlotEntry;
}

export function resolveHubContextProviders(
  slots: ReadonlyArray<ShellSlotEntry>,
  isZh: boolean,
  opts?: { includeBuiltin?: boolean },
): ReadonlyArray<ResolvedHubContextProvider> {
  const includeBuiltin = opts?.includeBuiltin ?? true;
  const out: ResolvedHubContextProvider[] = [];
  for (const slot of slots) {
    const isExternal = slot.renderTier !== "builtin";
    if (!includeBuiltin && !isExternal) continue;
    const meta = slot.meta;
    const label = resolveLocalizedSlotTitle(slot, isZh);
    const description =
      pickLocalizedPair(
        isZh,
        asCleanString(meta?.descriptionZh) || asCleanString(meta?.subtitleZh),
        asCleanString(meta?.description) || asCleanString(meta?.subtitle),
      ) || undefined;
    const defaultBadge = isExternal
      ? pickLocalizedPair(isZh, "扩展", "Plugin")
      : pickLocalizedPair(isZh, "内置", "Built-in");
    const badge = asCleanString(meta?.badge) || asCleanString(slot.extensionSlug) || defaultBadge;
    out.push({
      id: slot.id,
      pluginId: slot.pluginId,
      label,
      description,
      badge,
      uriPattern: asCleanString(slot.uriPattern) || undefined,
      extensionSlug: asCleanString(slot.extensionSlug) || undefined,
      isExternal,
      slot,
    });
  }
  return out;
}
