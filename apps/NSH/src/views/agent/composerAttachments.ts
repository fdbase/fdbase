/**
 * composerAttachments — Rich attachment state machine, clipboard paste routing,
 * >= 15 KiB large-text-to-chip conversion, `.ts` MIME normalization, and native
 * `onFileDragEnter/Leave/Drop` full-window dropzone classification (ZC-07).
 */
import type { PasteEvent } from "nsh";
import { composerLocaleText } from "./composerDraftStore";

export const MAX_CHAT_ATTACHMENTS = 10;
export const LARGE_PASTE_TEXT_THRESHOLD_BYTES = 15 * 1024;
export const MAX_ATTACHMENT_FILE_BYTES = 20 * 1024 * 1024;

export type ComposerAttachmentKind =
  | "file"
  | "image"
  | "clipboard-text"
  | "directory"
  | "link";

export type ComposerAttachmentStatus = "ready" | "uploading" | "error";

export interface ComposerAttachment {
  id: string;
  name: string;
  kind: ComposerAttachmentKind;
  mimeType?: string;
  sizeBytes?: number;
  uri?: string;
  textContent?: string;
  file?: File | null;
  status: ComposerAttachmentStatus;
  errorMessage?: string;
}

export interface LegacyAttachmentLike {
  id: string;
  name: string;
  kind?: ComposerAttachmentKind;
  mimeType?: string;
  sizeBytes?: number;
  uri?: string;
  textContent?: string;
  file?: File | null;
  status?: ComposerAttachmentStatus;
  errorMessage?: string;
}

export interface FileDropEventLike {
  uris: string[];
  mimeTypes: string[];
  files: Array<{
    file: File | null;
    name: string;
    type: string;
    size: number;
    status: "read" | "tooLarge";
  }>;
  links: string[];
}

export interface PasteClassificationResult {
  attachments: ComposerAttachment[];
  warnings: string[];
  /** True when the pasted large text was converted to a chip and should NOT stay inline in input. */
  convertedLargeText: boolean;
  /** True when HTML table + plain text preferred text over screenshot bitmap. */
  preferredPlainTextForTable: boolean;
  /** Original raw text when converted to a chip so caller can strip it from controlled input. */
  strippedText?: string;
}

export interface FileDropClassificationResult {
  attachments: ComposerAttachment[];
  directoryPaths: string[];
  warnings: string[];
}

let attachmentSeq = 0;

function nextAttachmentId(prefix = "att"): string {
  attachmentSeq += 1;
  return `${prefix}-${Date.now().toString(36)}-${attachmentSeq}`;
}

/** Normalizes any legacy `{ id, name }` item into a full `ComposerAttachment`. */
export function normalizeComposerAttachment(item: LegacyAttachmentLike): ComposerAttachment {
  const mime = normalizeAttachmentMime(item.name, item.mimeType);
  const inferredKind: ComposerAttachmentKind =
    item.kind ??
    (mime.startsWith("image/") ? "image" : item.uri?.startsWith("http") ? "link" : "file");
  return {
    id: item.id,
    name: item.name,
    kind: inferredKind,
    mimeType: mime,
    sizeBytes: item.sizeBytes,
    uri: item.uri,
    textContent: item.textContent,
    file: item.file,
    status: item.status ?? "ready",
    errorMessage: item.errorMessage,
  };
}

/** Accurate UTF-8 byte length calculation without requiring browser `Blob`. */
export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      // Surrogate pair (4 UTF-8 bytes)
      bytes += 4;
      i += 1;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/** Fixes common OS MIME misclassifications (notably `.ts` misdetected as `video/mp2t`). */
export function normalizeAttachmentMime(name: string, rawMime?: string | null): string {
  const lowerName = name.trim().toLowerCase();
  const cleanMime = (rawMime ?? "").trim().toLowerCase();

  if (/\.(ts|tsx|mts|cts)$/.test(lowerName)) {
    if (!cleanMime || cleanMime === "video/mp2t" || cleanMime === "application/octet-stream") {
      return "text/typescript";
    }
  }
  if (/\.mdx?$/.test(lowerName)) return "text/markdown";
  if (/\.json$/.test(lowerName)) return "application/json";
  if (/\.rs$/.test(lowerName)) return "text/x-rust";
  if (/\.py$/.test(lowerName)) return "text/x-python";
  if (/\.sql$/.test(lowerName)) return "application/sql";
  if (/\.(ya?ml)$/.test(lowerName)) return "text/yaml";
  if (/\.csv$/.test(lowerName)) return "text/csv";
  if (/\.png$/.test(lowerName)) return "image/png";
  if (/\.(jpe?g)$/.test(lowerName)) return "image/jpeg";
  if (/\.webp$/.test(lowerName)) return "image/webp";
  if (/\.gif$/.test(lowerName)) return "image/gif";
  if (/\.pdf$/.test(lowerName)) return "application/pdf";

  return cleanMime || "application/octet-stream";
}

export function formatAttachmentSize(bytes?: number): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes >= 10 * 1024 ? 0 : 1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Detects spreadsheet / rich HTML table clipboard payloads (Excel, Numbers, Google Sheets). */
export function isHtmlTablePaste(html?: string | null): boolean {
  if (!html) return false;
  return /<table[\s>]/i.test(html);
}

function basenameFromUri(uri: string): string {
  const clean = uri.replace(/^file:\/\//i, "").replace(/\/+$/, "");
  const parts = clean.split("/");
  const last = parts[parts.length - 1] || clean;
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}

function toRelativeDisplayPath(uri: string, repoRoot?: string | null): string {
  let path = uri.replace(/^file:\/\//i, "");
  try {
    path = decodeURIComponent(path);
  } catch {
    // Keep raw path if percent-decoding fails.
  }
  path = path.replace(/\/+$/, "");
  if (repoRoot) {
    const normRoot = repoRoot.replace(/\/+$/, "");
    if (path === normRoot) return ".";
    if (path.startsWith(`${normRoot}/`)) {
      return path.slice(normRoot.length + 1);
    }
  }
  return path;
}

/**
 * Classifies a native NSH `<Input onPaste>` payload into attachments + warnings:
 * - Surfaces `tooLarge` files with human-readable warnings.
 * - Prefers plain text over spreadsheet screenshot when `html` contains `<table>` and `text` is non-empty.
 * - Converts large pasted text (`>= 15 KiB` UTF-8) into a `clipboard-text` attachment chip.
 * - Enforces `MAX_CHAT_ATTACHMENTS = 10`.
 */
export function classifyPasteEvent(
  event: Pick<PasteEvent, "text" | "html" | "files" | "tooLarge" | "uris">,
  existingCount: number,
  maxAttachments = MAX_CHAT_ATTACHMENTS,
): PasteClassificationResult {
  const warnings: string[] = [];
  const incoming: ComposerAttachment[] = [];
  let convertedLargeText = false;
  let strippedText: string | undefined;

  for (const oversized of event.tooLarge ?? []) {
    warnings.push(
      composerLocaleText(
        `已忽略超大文件「${oversized.name}」（${formatAttachmentSize(oversized.size)}）`,
        `Skipped oversized file "${oversized.name}" (${formatAttachmentSize(oversized.size)})`,
      ),
    );
  }

  const hasText = Boolean(event.text && event.text.trim().length > 0);
  const preferredPlainTextForTable = isHtmlTablePaste(event.html) && hasText;

  // 1. Large plain text (>= 15 KiB) -> clipboard-text chip
  if (event.text && utf8ByteLength(event.text) >= LARGE_PASTE_TEXT_THRESHOLD_BYTES) {
    const bytes = utf8ByteLength(event.text);
    const lineCount = event.text.split(/\r?\n/).length;
    convertedLargeText = true;
    strippedText = event.text;
    incoming.push({
      id: nextAttachmentId("clip"),
      name: composerLocaleText(
        `粘贴文本（${lineCount} 行）.txt`,
        `pasted-text-${lineCount}-lines.txt`,
      ),
      kind: "clipboard-text",
      mimeType: "text/plain",
      sizeBytes: bytes,
      textContent: event.text,
      status: "ready",
    });
  }

  // 2. Pasted Files (screenshots/images/docs), skipped if spreadsheet table prefers plain text
  if (!preferredPlainTextForTable) {
    for (const file of event.files ?? []) {
      const name = file.name?.trim() || `clipboard-image-${attachmentSeq + 1}.png`;
      const mime = normalizeAttachmentMime(name, file.type);
      incoming.push({
        id: nextAttachmentId("paste"),
        name,
        kind: mime.startsWith("image/") ? "image" : "file",
        mimeType: mime,
        sizeBytes: typeof file.size === "number" ? file.size : undefined,
        file,
        status: "ready",
      });
    }
  }

  // 3. Local file URIs copied from Finder / file manager
  for (const uri of event.uris ?? []) {
    if (!uri.trim()) continue;
    const name = basenameFromUri(uri);
    const mime = normalizeAttachmentMime(name);
    incoming.push({
      id: nextAttachmentId("uri"),
      name,
      kind: mime.startsWith("image/") ? "image" : "file",
      mimeType: mime,
      uri,
      status: "ready",
    });
  }

  const remaining = Math.max(0, maxAttachments - existingCount);
  if (incoming.length > remaining) {
    warnings.push(
      composerLocaleText(
        `单条消息最多附加 ${maxAttachments} 个附件，已保留前 ${remaining} 项`,
        `Maximum ${maxAttachments} attachments per message; kept first ${remaining}`,
      ),
    );
  }

  return {
    attachments: incoming.slice(0, remaining),
    warnings,
    convertedLargeText,
    preferredPlainTextForTable,
    strippedText,
  };
}

/**
 * Classifies a native `<View onFileDrop>` payload into attachments, local directory paths,
 * web link chips, and oversized warnings.
 */
export function classifyFileDropEvent(
  event: FileDropEventLike,
  existingCount: number,
  options?: { repoRoot?: string | null; maxAttachments?: number },
): FileDropClassificationResult {
  const maxAttachments = options?.maxAttachments ?? MAX_CHAT_ATTACHMENTS;
  const warnings: string[] = [];
  const incoming: ComposerAttachment[] = [];
  const directoryPaths: string[] = [];

  for (const droppedFile of event.files ?? []) {
    if (droppedFile.status === "tooLarge") {
      warnings.push(
        composerLocaleText(
          `已忽略超大文件「${droppedFile.name}」（${formatAttachmentSize(droppedFile.size)}）`,
          `Skipped oversized file "${droppedFile.name}" (${formatAttachmentSize(droppedFile.size)})`,
        ),
      );
      continue;
    }
    const mime = normalizeAttachmentMime(droppedFile.name, droppedFile.type);
    incoming.push({
      id: nextAttachmentId("drop"),
      name: droppedFile.name,
      kind: mime.startsWith("image/") ? "image" : "file",
      mimeType: mime,
      sizeBytes: droppedFile.size,
      file: droppedFile.file,
      status: "ready",
    });
  }

  const uris = event.uris ?? [];
  const mimeTypes = event.mimeTypes ?? [];
  for (let i = 0; i < uris.length; i += 1) {
    const uri = uris[i];
    if (!uri?.trim()) continue;
    const rawMime = mimeTypes[i] ?? "";
    const isDir = uri.endsWith("/") || rawMime === "inode/directory";
    const relPath = toRelativeDisplayPath(uri, options?.repoRoot);
    if (isDir) {
      directoryPaths.push(relPath);
      incoming.push({
        id: nextAttachmentId("dir"),
        name: basenameFromUri(uri),
        kind: "directory",
        mimeType: "inode/directory",
        uri: `file://${relPath}`,
        status: "ready",
      });
      continue;
    }
    const name = basenameFromUri(uri);
    const mime = normalizeAttachmentMime(name, rawMime);
    incoming.push({
      id: nextAttachmentId("drop-uri"),
      name,
      kind: mime.startsWith("image/") ? "image" : "file",
      mimeType: mime,
      uri,
      status: "ready",
    });
  }

  for (const link of event.links ?? []) {
    const clean = link.trim();
    if (!clean) continue;
    let display = clean;
    try {
      const parsed = new URL(clean);
      display = `${parsed.hostname}${parsed.pathname === "/" ? "" : parsed.pathname}`;
    } catch {
      // Keep raw link string.
    }
    incoming.push({
      id: nextAttachmentId("link"),
      name: display.slice(0, 64),
      kind: "link",
      mimeType: "text/uri-list",
      uri: clean,
      status: "ready",
    });
  }

  const remaining = Math.max(0, maxAttachments - existingCount);
  if (incoming.length > remaining) {
    warnings.push(
      composerLocaleText(
        `单条消息最多附加 ${maxAttachments} 个附件，已保留前 ${remaining} 项`,
        `Maximum ${maxAttachments} attachments per message; kept first ${remaining}`,
      ),
    );
  }

  return {
    attachments: incoming.slice(0, remaining),
    directoryPaths,
    warnings,
  };
}

/** Merges new attachments up to `maxCount`, deduplicating identical URIs. */
export function mergeAttachments(
  existing: readonly ComposerAttachment[],
  incoming: readonly ComposerAttachment[],
  maxCount = MAX_CHAT_ATTACHMENTS,
): { next: ComposerAttachment[]; droppedCount: number } {
  const seenUris = new Set(existing.map((a) => a.uri).filter((u): u is string => Boolean(u)));
  const result = [...existing];
  let droppedCount = 0;

  for (const item of incoming) {
    if (item.uri && seenUris.has(item.uri)) continue;
    if (result.length >= maxCount) {
      droppedCount += 1;
      continue;
    }
    if (item.uri) seenUris.add(item.uri);
    result.push(item);
  }
  return { next: result, droppedCount };
}

/**
 * Returns true when the composer is eligible to submit:
 * - Blocks when any attachment is `uploading` or `error`.
 * - Allows empty text when at least one `ready` attachment is present.
 */
export function canSubmitComposerPayload(
  text: string,
  attachments: readonly ComposerAttachment[],
  contextRefsCount = 0,
): boolean {
  if (attachments.some((a) => a.status === "uploading" || a.status === "error")) {
    return false;
  }
  if (text.trim().length > 0) return true;
  if (attachments.some((a) => a.status === "ready")) return true;
  return contextRefsCount > 0;
}

/** Single-owner drag depth tracker preventing flicker when pointer crosses child views. */
export function createFileDragCounter() {
  let depth = 0;
  return {
    enter(): boolean {
      depth += 1;
      return depth > 0;
    },
    leave(): boolean {
      depth = Math.max(0, depth - 1);
      return depth > 0;
    },
    reset(): boolean {
      depth = 0;
      return false;
    },
    active(): boolean {
      return depth > 0;
    },
  };
}

/** Partitions classified paste/drop attachments into local paths vs file/clipboard items honoring the 10-attachment cap. */
export function partitionClassifiedAttachments(
  existing: readonly ComposerAttachment[],
  classified: readonly ComposerAttachment[],
): {
  localPaths: string[];
  fileItems: Array<{
    name?: string;
    size?: number;
    type?: string;
    textContent?: string;
    kind?: "image" | "pdf" | "code" | "file" | "clipboard-text";
    uri?: string;
  }>;
} {
  const { next } = mergeAttachments(existing, classified);
  const prevIds = new Set(existing.map((a) => a.id));
  const accepted = next.filter((a) => !prevIds.has(a.id));
  const localPaths: string[] = [];
  const fileItems: Array<{
    name?: string;
    size?: number;
    type?: string;
    textContent?: string;
    kind?: "image" | "pdf" | "code" | "file" | "clipboard-text";
    uri?: string;
  }> = [];
  for (const a of accepted) {
    if (a.uri && !a.textContent && a.kind !== "clipboard-text" && !a.uri.startsWith("http")) {
      localPaths.push(a.uri);
    } else {
      fileItems.push({
        name: a.name,
        size: a.sizeBytes,
        type: a.mimeType,
        textContent: a.textContent,
        kind: a.kind === "clipboard-text" ? "clipboard-text" : a.kind === "image" ? "image" : "file",
        uri: a.uri,
      });
    }
  }
  return { localPaths, fileItems };
}
