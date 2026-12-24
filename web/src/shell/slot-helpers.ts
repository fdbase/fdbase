import type { FdbNavigateHandler, NavKey } from "../lib/navigation.ts";
import type { ShellSlotEntry } from "./plugin-registry.ts";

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
