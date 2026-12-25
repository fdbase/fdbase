import type {
  PreviewAccessMode,
  PreviewRenderMode,
  PreviewSlotPlatform,
  PreviewTabSlotMeta,
  SlotFileMatch,
  SlotMobileFallback,
} from "../../api/shell.ts";
import { isFDBaseDesktop } from "../../lib/desktop-bridge.ts";
import type { ShellSlotEntry } from "../../shell/plugin-registry.ts";
import { resolveLocalizedSlotTitle } from "../../shell/slot-helpers.ts";

export type PreviewViewTab = "original" | "parsed" | "chunks" | `slot:${string}`;

export type PreviewFileKind =
  | "text"
  | "sheet"
  | "image"
  | "pdf"
  | "audio"
  | "video"
  | "binary"
  | "git-blob";

export interface PreviewFileDescriptor {
  readonly name: string;
  readonly relPath: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly kind: PreviewFileKind;
  readonly sha256?: string;
}

export interface ParsedPreviewTabMeta {
  readonly renderMode?: PreviewRenderMode;
  readonly defaultForBinary: boolean;
  readonly fileMatch?: SlotFileMatch;
  readonly modes: ReadonlyArray<PreviewAccessMode>;
  readonly platforms: ReadonlyArray<PreviewSlotPlatform>;
  readonly mobileFallback?: SlotMobileFallback;
  readonly sessionEndpoint?: string;
  readonly renderTool?: string;
  readonly sessionTool?: string;
  readonly statusTool?: string;
}

const VALID_PLATFORMS = new Set<PreviewSlotPlatform>(["web", "desktop", "mobile"]);
const VALID_MODES = new Set<PreviewAccessMode>(["view", "edit"]);

function cleanString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function cleanStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === "string" && item.trim()) {
      out.push(item.trim());
    }
  }
  return out;
}

export function detectPreviewPlatform(): PreviewSlotPlatform {
  return isFDBaseDesktop() ? "desktop" : "web";
}

export function parsePreviewTabMeta(slot: ShellSlotEntry): ParsedPreviewTabMeta {
  const meta = (slot.meta ?? {}) as PreviewTabSlotMeta;
  const rawRenderMode = cleanString(meta.render_mode);
  const renderMode: PreviewRenderMode | undefined =
    rawRenderMode === "stream_pdf" || rawRenderMode === "iframe" ? rawRenderMode : undefined;

  const rawFileMatch =
    meta.file_match && typeof meta.file_match === "object" && !Array.isArray(meta.file_match)
      ? (meta.file_match as Record<string, unknown>)
      : null;

  let fileMatch: SlotFileMatch | undefined;
  if (rawFileMatch) {
    const extensions = cleanStringArray(rawFileMatch.extensions);
    const mimeTypes = cleanStringArray(rawFileMatch.mime_types ?? rawFileMatch.mimeTypes);
    const maxBytes =
      typeof rawFileMatch.max_bytes === "number" &&
      Number.isFinite(rawFileMatch.max_bytes) &&
      rawFileMatch.max_bytes > 0
        ? Math.trunc(rawFileMatch.max_bytes)
        : undefined;
    if (extensions.length > 0 || mimeTypes.length > 0 || maxBytes !== undefined) {
      fileMatch = {
        ...(extensions.length > 0 ? { extensions } : {}),
        ...(mimeTypes.length > 0 ? { mime_types: mimeTypes } : {}),
        ...(maxBytes !== undefined ? { max_bytes: maxBytes } : {}),
      };
    }
  }

  const modes = cleanStringArray(meta.modes)
    .map((m) => m.toLowerCase())
    .filter((m): m is PreviewAccessMode => VALID_MODES.has(m as PreviewAccessMode));

  const platforms = cleanStringArray(meta.platforms)
    .map((p) => p.toLowerCase())
    .filter((p): p is PreviewSlotPlatform => VALID_PLATFORMS.has(p as PreviewSlotPlatform));

  const mobileFallback =
    meta.mobile_fallback &&
    typeof meta.mobile_fallback === "object" &&
    !Array.isArray(meta.mobile_fallback)
      ? (meta.mobile_fallback as SlotMobileFallback)
      : undefined;

  return {
    renderMode,
    defaultForBinary: meta.default_for_binary === true,
    fileMatch,
    modes,
    platforms,
    mobileFallback,
    sessionEndpoint: cleanString(meta.session_endpoint) || undefined,
    renderTool: cleanString(meta.render_tool) || undefined,
    sessionTool: cleanString(meta.session_tool) || undefined,
    statusTool: cleanString(meta.status_tool) || undefined,
  };
}

/**
 * Distinguishes renderable third-party `space.previewTab` slots from legacy capability-flag
 * entries (such as built-in refinery/rag flags that carry neither render_mode nor entry/session).
 */
export function isRenderablePreviewTabSlot(slot: ShellSlotEntry): boolean {
  if (slot.slot !== "space.previewTab") return false;
  const parsed = parsePreviewTabMeta(slot);
  return Boolean(
    parsed.renderMode ||
    parsed.sessionEndpoint ||
    cleanString(slot.entryUrl) ||
    typeof slot.render === "function" ||
    slot.component,
  );
}

function normalizeMimeType(raw: string): string {
  return raw.split(";", 1)[0]?.trim().toLowerCase() ?? "";
}

function matchesExtensionList(
  extensions: ReadonlyArray<string>,
  fileName: string,
  relPath: string,
): boolean {
  const lowerName = fileName.toLowerCase();
  const lowerPath = relPath.toLowerCase();
  for (const ext of extensions) {
    const norm = ext.trim().toLowerCase();
    if (!norm) continue;
    const suffix = norm.startsWith(".") ? norm : `.${norm}`;
    if (lowerName.endsWith(suffix) || lowerPath.endsWith(suffix)) {
      return true;
    }
  }
  return false;
}

function matchesMimeTypeList(mimeTypes: ReadonlyArray<string>, rawMime: string): boolean {
  const mime = normalizeMimeType(rawMime);
  if (!mime) return false;
  for (const target of mimeTypes) {
    const norm = normalizeMimeType(target);
    if (!norm) continue;
    if (norm.endsWith("*")) {
      if (mime.startsWith(norm.slice(0, -1))) return true;
    } else if (mime === norm) {
      return true;
    }
  }
  return false;
}

export function matchesPreviewSlot(
  slot: ShellSlotEntry,
  file: PreviewFileDescriptor,
  platform: PreviewSlotPlatform = detectPreviewPlatform(),
): boolean {
  if (file.kind === "git-blob") return false;
  if (!isRenderablePreviewTabSlot(slot)) return false;

  const meta = parsePreviewTabMeta(slot);
  if (meta.platforms.length > 0 && !meta.platforms.includes(platform)) {
    return false;
  }

  const fm = meta.fileMatch;
  if (fm) {
    if (typeof fm.max_bytes === "number" && fm.max_bytes > 0 && file.sizeBytes > fm.max_bytes) {
      return false;
    }
    const hasExts = Boolean(fm.extensions && fm.extensions.length > 0);
    const hasMimes = Boolean(fm.mime_types && fm.mime_types.length > 0);
    if (hasExts && hasMimes) {
      const extOk = matchesExtensionList(fm.extensions!, file.name, file.relPath);
      const mimeOk = matchesMimeTypeList(fm.mime_types!, file.mimeType);
      if (!extOk && !mimeOk) return false;
    } else if (hasExts) {
      if (!matchesExtensionList(fm.extensions!, file.name, file.relPath)) return false;
    } else if (hasMimes) {
      if (!matchesMimeTypeList(fm.mime_types!, file.mimeType)) return false;
    }
  }

  return true;
}

export function matchPreviewSlots(
  slots: ReadonlyArray<ShellSlotEntry>,
  file: PreviewFileDescriptor | null,
  platform: PreviewSlotPlatform = detectPreviewPlatform(),
): ReadonlyArray<ShellSlotEntry> {
  if (!file || file.kind === "git-blob" || slots.length === 0) return [];
  const matched = slots.filter((slot) => matchesPreviewSlot(slot, file, platform));
  matched.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
  return matched;
}

export function resolveDefaultPreviewTab(
  fileKind: PreviewFileKind | null,
  matchedSlots: ReadonlyArray<ShellSlotEntry>,
): PreviewViewTab {
  if (fileKind === "binary") {
    for (const slot of matchedSlots) {
      if (parsePreviewTabMeta(slot).defaultForBinary) {
        return `slot:${slot.id}`;
      }
    }
  }
  return "original";
}

export function resolvePreviewSlotId(tab: PreviewViewTab): string | null {
  return tab.startsWith("slot:") ? tab.slice("slot:".length) : null;
}

export interface PreviewSummaryLike {
  readonly kind: PreviewFileKind;
  readonly file?: {
    readonly rel_path: string;
    readonly name: string;
    readonly mime_type: string;
    readonly size_bytes: number;
  };
  readonly entry?: {
    readonly rel_path: string;
    readonly name: string;
    readonly mime_type: string;
    readonly size_bytes: number;
  };
  readonly blob?: { readonly path: string; readonly size_bytes: number };
  readonly sha256?: string;
}

export function extractPreviewFileDescriptor(
  preview: PreviewSummaryLike | null,
): PreviewFileDescriptor | null {
  if (!preview) return null;
  if (preview.kind === "text" && preview.file) {
    return {
      name: preview.file.name,
      relPath: preview.file.rel_path,
      mimeType: preview.file.mime_type,
      sizeBytes: preview.file.size_bytes,
      kind: "text",
      sha256: preview.sha256,
    };
  }
  if (preview.kind === "git-blob" && preview.blob) {
    return {
      name: preview.blob.path.split("/").pop() ?? preview.blob.path,
      relPath: preview.blob.path,
      mimeType: "",
      sizeBytes: preview.blob.size_bytes,
      kind: "git-blob",
    };
  }
  if (preview.entry) {
    return {
      name: preview.entry.name,
      relPath: preview.entry.rel_path,
      mimeType: preview.entry.mime_type,
      sizeBytes: preview.entry.size_bytes,
      kind: preview.kind,
      sha256: preview.sha256,
    };
  }
  return null;
}

export function resolveEffectivePreviewTab(opts: {
  isGitBlob: boolean;
  selectedTab: PreviewViewTab | null;
  defaultTab: PreviewViewTab;
  refineryEnabled: boolean;
  ragChunksEnabled: boolean;
  matchedSlots: ReadonlyArray<ShellSlotEntry>;
}): { viewTab: PreviewViewTab; activePluginSlot: ShellSlotEntry | null } {
  const rawTab: PreviewViewTab =
    !opts.isGitBlob && opts.selectedTab ? opts.selectedTab : opts.defaultTab;
  const resolveSlot = (tab: PreviewViewTab) => {
    const id = resolvePreviewSlotId(tab);
    return id ? (opts.matchedSlots.find((s) => s.id === id) ?? null) : null;
  };
  const requestedSlotId = resolvePreviewSlotId(rawTab);
  const requestedSlot = resolveSlot(rawTab);
  const invalid =
    (rawTab === "parsed" && !opts.refineryEnabled) ||
    (rawTab === "chunks" && !opts.ragChunksEnabled) ||
    (requestedSlotId !== null && !requestedSlot);
  const viewTab = invalid ? opts.defaultTab : rawTab;
  return { viewTab, activePluginSlot: resolveSlot(viewTab) };
}

export function getPreviewTabSlotTitle(slot: ShellSlotEntry, isZh: boolean): string {
  return resolveLocalizedSlotTitle(slot, isZh);
}

export function resolvePreviewSlotPluginId(slot: ShellSlotEntry): string {
  return (
    cleanString(slot.extensionSlug) ||
    (slot.pluginId && slot.pluginId !== "manifest:remote" ? slot.pluginId.trim() : "") ||
    slot.id
  );
}

/**
 * Validates a same-origin `preview_stream_url` returned by `/files/scoped-ticket` or a plugin
 * session endpoint before mounting it in a same-origin preview iframe.
 */
export function isSafePreviewStreamUrl(rawUrl?: string | null): boolean {
  if (typeof rawUrl !== "string") return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed !== rawUrl || trimmed.startsWith("//") || !trimmed.startsWith("/")) {
    return false;
  }
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) return false;
  }
  if (trimmed.includes("\\") || /%(?:2e|5c|00)/i.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed, "https://fdbase.invalid");
    if (parsed.origin !== "https://fdbase.invalid") return false;
    const rawPath = trimmed.split(/[?#]/, 1)[0] ?? "";
    if (rawPath.split("/").some((seg) => seg === "." || seg === "..")) return false;
    return /^\/api\/v1\/spaces\/[^/]+\/files\/preview-stream\/[^/]+$/.test(parsed.pathname);
  } catch {
    return false;
  }
}
