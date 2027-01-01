/**
 * composerAttachments — Unified attachment normalization, `.ts` MIME correction,
 * max-10 capacity cap, full `PasteEvent` routing (files / URIs / tooLarge / HTML `<table>`
 * plain-text preference over screenshot / `>=15KB` clipboard-text auto-chip),
 * per-chip status & retry helpers, and send-lock predicates (ZC-07).
 */
import type { PasteEvent, UnreadFile } from "nsh";
import { resolveFileIconKind } from "../../ui";

export const MAX_COMPOSER_ATTACHMENTS = 10;
export const DEFAULT_PASTE_MAX_SIZE_BYTES = 25 * 1024 * 1024;
export const LARGE_PASTE_TEXT_THRESHOLD_BYTES = 15 * 1024;

export type ComposerAttachmentKind = "image" | "pdf" | "code" | "text" | "file";
export type ComposerAttachmentStatus = "ready" | "uploading" | "failed";
export type ComposerAttachmentSource =
  | "picker"
  | "drop"
  | "paste-file"
  | "paste-uri"
  | "clipboard-text";

export interface ComposerAttachmentItem {
  id: string;
  name: string;
  sizeBytes?: number;
  mimeType?: string;
  kind?: ComposerAttachmentKind;
  status?: ComposerAttachmentStatus;
  /** Legacy boolean kept in sync for backwards compatibility with existing callers. */
  uploading?: boolean;
  error?: string | null;
  uri?: string;
  localPath?: string;
  source?: ComposerAttachmentSource;
  /** Inline payload for `clipboard-text` chips converted from `>=15KB` pasted text. */
  textContent?: string;
  /** Raw pasted `File` object when created from `PasteEvent.files`. */
  file?: File;
}

const EXT_TO_MIME: Readonly<Record<string, string>> = {
  ts: "text/typescript",
  tsx: "text/typescript",
  mts: "text/typescript",
  cts: "text/typescript",
  js: "text/javascript",
  jsx: "text/javascript",
  mjs: "text/javascript",
  cjs: "text/javascript",
  json: "application/json",
  md: "text/markdown",
  markdown: "text/markdown",
  txt: "text/plain",
  log: "text/plain",
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  rs: "text/x-rust",
  py: "text/x-python",
  go: "text/x-go",
  sql: "application/sql",
  yaml: "application/yaml",
  yml: "application/yaml",
  toml: "application/toml",
  sh: "text/x-shellscript",
  zsh: "text/x-shellscript",
  bash: "text/x-shellscript",
  html: "text/html",
  htm: "text/html",
  css: "text/css",
  xml: "application/xml",
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  svg: "image/svg+xml",
  heic: "image/heic",
};

const CODE_EXTENSIONS = new Set([
  "ts",
  "tsx",
  "mts",
  "cts",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "rs",
  "py",
  "go",
  "java",
  "kt",
  "swift",
  "c",
  "cc",
  "cpp",
  "h",
  "hpp",
  "cs",
  "rb",
  "php",
  "sql",
  "sh",
  "zsh",
  "bash",
  "json",
  "yaml",
  "yml",
  "toml",
  "xml",
  "html",
  "css",
  "scss",
]);

const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "webp", "gif", "svg", "heic", "bmp", "ico"]);

const TABLE_HTML_RE = /<table(?:\s|>)/i;

let attachmentSeq = 0;

function nextAttachmentId(prefix: string, now = Date.now()): string {
  attachmentSeq += 1;
  return `${prefix}-${now}-${attachmentSeq}`;
}

function extractExtension(filename: string): string {
  const base = filename.split(/[\\/]/).pop() ?? filename;
  const dotIdx = base.lastIndexOf(".");
  if (dotIdx <= 0 || dotIdx === base.length - 1) return "";
  return base.slice(dotIdx + 1).toLowerCase();
}

/** Computes exact UTF-8 byte length without relying on Node `Buffer`. */
export function utf8ByteLength(text: string): number {
  if (!text) return 0;
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(text).length;
  }
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      bytes += 4;
      i += 1;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/**
 * Normalizes attachment MIME types, explicitly fixing macOS/browser `.ts` -> `video/mp2t`
 * misclassification to `text/typescript` and filling missing/generic MIME types by extension.
 */
export function normalizeAttachmentMimeType(name: string, rawMime?: string | null): string {
  const ext = extractExtension(name);
  const cleanRaw = (rawMime ?? "").trim().toLowerCase();

  // Fix `.ts` / `.tsx` / `.mts` / `.cts` misdetected as MPEG-2 Transport Stream (`video/mp2t`)
  if (ext === "ts" || ext === "tsx" || ext === "mts" || ext === "cts") {
    return "text/typescript";
  }

  if (ext && EXT_TO_MIME[ext]) {
    if (
      !cleanRaw ||
      cleanRaw === "application/octet-stream" ||
      cleanRaw === "video/mp2t" ||
      cleanRaw === "unknown/unknown"
    ) {
      return EXT_TO_MIME[ext];
    }
  }

  if (cleanRaw) return cleanRaw;
  return ext && EXT_TO_MIME[ext] ? EXT_TO_MIME[ext] : "application/octet-stream";
}

/** Infers a concise Tone UI attachment kind from filename and normalized MIME type. */
export function inferAttachmentKind(
  name: string,
  mimeType?: string | null,
): ComposerAttachmentKind {
  const ext = extractExtension(name);
  const mime = normalizeAttachmentMimeType(name, mimeType);

  if (mime.startsWith("image/") || IMAGE_EXTENSIONS.has(ext)) return "image";
  if (mime === "application/pdf" || ext === "pdf") return "pdf";
  if (CODE_EXTENSIONS.has(ext) || mime === "text/typescript" || mime === "text/javascript") {
    return "code";
  }
  if (mime.startsWith("text/") || ext === "txt" || ext === "md" || ext === "csv" || ext === "log") {
    return "text";
  }
  return "file";
}

/** Resolves effective attachment status (`ready` | `uploading` | `failed`) including legacy `uploading` flag. */
export function resolveAttachmentStatus(att: ComposerAttachmentItem): ComposerAttachmentStatus {
  if (att.status === "uploading" || att.status === "failed" || att.status === "ready") {
    return att.status;
  }
  if (att.uploading) return "uploading";
  if (att.error && att.error.trim().length > 0) return "failed";
  return "ready";
}

/** Formats attachment byte size into crisp tabular-friendly text (e.g. `512 B`, `4.2 KB`, `1.8 MB`). */
export function formatAttachmentSize(sizeBytes?: number): string {
  if (sizeBytes === undefined || !Number.isFinite(sizeBytes) || sizeBytes < 0) {
    return "";
  }
  if (sizeBytes < 1024) {
    return `${Math.round(sizeBytes)} B`;
  }
  if (sizeBytes < 1024 * 1024) {
    const kb = sizeBytes / 1024;
    return `${kb >= 10 ? Math.round(kb) : kb.toFixed(1)} KB`;
  }
  const mb = sizeBytes / (1024 * 1024);
  return `${mb >= 100 ? Math.round(mb) : mb.toFixed(1)} MB`;
}

/** Maps an attachment's name and optional `kind` to a filename recognized by `FileTypeIcon`. */
export function resolveAttachmentIconName(att: ComposerAttachmentItem): string {
  const name = (att.name || "").trim();
  if (name && resolveFileIconKind(name) !== "file") {
    return name;
  }
  switch (att.kind) {
    case "image":
      return "attachment.png";
    case "pdf":
      return "attachment.pdf";
    case "code":
      return "attachment.ts";
    case "text":
      return "clipboard.txt";
    default:
      return name || "attachment.bin";
  }
}

/**
 * Send-lock gate (ZC-07):
 * - Blocks send while any attachment is `uploading` or `failed`.
 * - Allows sending empty text when at least one attachment is `ready`.
 */
export function evaluateComposerSendReadiness(
  text: string,
  attachments: readonly ComposerAttachmentItem[] = [],
): { allowed: boolean; reason?: "empty" | "uploading" | "failed" } {
  let hasReadyAttachment = false;
  for (const att of attachments) {
    const st = resolveAttachmentStatus(att);
    if (st === "uploading") return { allowed: false, reason: "uploading" };
    if (st === "failed") return { allowed: false, reason: "failed" };
    hasReadyAttachment = true;
  }
  if (text.trim().length > 0 || hasReadyAttachment) {
    return { allowed: true };
  }
  return { allowed: false, reason: "empty" };
}

/** Appends incoming attachments while enforcing the max attachment cap (default 10). */
export function appendAttachmentsWithCap(
  existing: readonly ComposerAttachmentItem[],
  incoming: readonly ComposerAttachmentItem[],
  maxAttachments = MAX_COMPOSER_ATTACHMENTS,
): {
  next: ComposerAttachmentItem[];
  added: ComposerAttachmentItem[];
  droppedCount: number;
} {
  const cap = Math.max(1, Math.floor(maxAttachments));
  const remaining = Math.max(0, cap - existing.length);
  const added = incoming.slice(0, remaining);
  const droppedCount = Math.max(0, incoming.length - added.length);
  return {
    next: [...existing, ...added],
    added,
    droppedCount,
  };
}

/** Marks a failed attachment back to `uploading` (or `ready`) when retrying a chip. */
export function markAttachmentRetrying(
  list: readonly ComposerAttachmentItem[],
  id: string,
): ComposerAttachmentItem[] {
  return list.map((item) =>
    item.id === id
      ? { ...item, status: "uploading", uploading: true, error: null }
      : item,
  );
}

/** Extracts a clean display basename and local path from a `file://` URI. */
export function parseFileUriToNameAndPath(uri: string): { name: string; localPath: string } {
  let raw = uri.trim();
  if (raw.toLowerCase().startsWith("file://")) {
    raw = raw.slice("file://".length);
    if (raw.startsWith("localhost/")) {
      raw = raw.slice("localhost".length);
    }
  }
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    decoded = raw;
  }
  const cleanPath = decoded.replace(/\/+$/, "");
  const segments = cleanPath.split(/[\\/]/).filter(Boolean);
  const name = segments[segments.length - 1] || "file";
  return { name, localPath: cleanPath };
}

/** Creates a `clipboard-text` attachment chip for large (`>=15KB`) pasted text blocks. */
export function createClipboardTextAttachment(
  text: string,
  now = Date.now(),
): ComposerAttachmentItem {
  const sizeBytes = utf8ByteLength(text);
  const lineCount = text.replace(/\r\n?/g, "\n").split("\n").length;
  return {
    id: nextAttachmentId("clip-text", now),
    name: `pasted-text-${lineCount}L.txt`,
    sizeBytes,
    mimeType: "text/plain",
    kind: "text",
    status: "ready",
    uploading: false,
    source: "clipboard-text",
    textContent: text,
  };
}

export type ComposerPasteEventLike = Pick<
  PasteEvent,
  "text" | "html" | "files" | "tooLarge" | "uris"
>;

export interface ComposerPasteResult {
  /** Non-null when plain text should be inserted directly into the input. */
  insertPlainText: string | null;
  /** Attachments produced from pasted `files`, `uris`, or `>=15KB` text. */
  attachments: ComposerAttachmentItem[];
  /** Oversized files rejected natively before reading (for explicit Toast notice). */
  tooLargeFiles: UnreadFile[];
  /** Number of attachments dropped because the max-10 limit was reached. */
  droppedByCapCount: number;
  /** `true` when `>=15KB` pasted text was converted into a `clipboard-text` chip. */
  convertedLargeText: boolean;
  /** `true` when HTML containing `<table>` + non-empty `text` prioritized plain text over screenshot files. */
  tablePreferredPlainText: boolean;
}

/**
 * Full ZC-07 `PasteEvent` router:
 * 1. Collects `tooLarge` files for explicit Toast notification.
 * 2. When `html` contains `<table>` and `text` is non-empty (e.g. Excel / Numbers / Sheets),
 *    prefers plain text over bundled screenshot `files`.
 * 3. Converts `>=15KB` plain text into a `clipboard-text` attachment chip.
 * 4. Normalizes `files` and `file:` `uris` with `.ts` MIME correction and enforces max-10 cap.
 */
export function processComposerPasteEvent(
  event: ComposerPasteEventLike,
  options?: {
    existingCount?: number;
    maxAttachments?: number;
    largeTextThresholdBytes?: number;
    now?: number;
  },
): ComposerPasteResult {
  const now = options?.now ?? Date.now();
  const existingCount = Math.max(0, options?.existingCount ?? 0);
  const maxAttachments = Math.max(1, options?.maxAttachments ?? MAX_COMPOSER_ATTACHMENTS);
  const threshold = options?.largeTextThresholdBytes ?? LARGE_PASTE_TEXT_THRESHOLD_BYTES;

  const text = typeof event.text === "string" ? event.text : "";
  const html = typeof event.html === "string" ? event.html : "";
  const files = Array.isArray(event.files) ? event.files : [];
  const uris = Array.isArray(event.uris) ? event.uris : [];
  const tooLargeFiles = Array.isArray(event.tooLarge) ? [...event.tooLarge] : [];

  const isHtmlTableWithText = TABLE_HTML_RE.test(html) && text.trim().length > 0;
  const candidateAttachments: ComposerAttachmentItem[] = [];
  let insertPlainText: string | null = null;
  let convertedLargeText = false;

  if (isHtmlTableWithText) {
    // Spreadsheet copy puts both HTML <table>, tab-separated text, and a PNG screenshot in `files`:
    // strictly prefer text over screenshot!
    if (utf8ByteLength(text) >= threshold) {
      candidateAttachments.push(createClipboardTextAttachment(text, now));
      convertedLargeText = true;
    } else {
      insertPlainText = text;
    }
  } else {
    for (const file of files) {
      const name = (file.name || "").trim() || "pasted-image.png";
      const mimeType = normalizeAttachmentMimeType(name, file.type);
      const kind = inferAttachmentKind(name, mimeType);
      candidateAttachments.push({
        id: nextAttachmentId("paste-file", now),
        name,
        sizeBytes: typeof file.size === "number" ? file.size : undefined,
        mimeType,
        kind,
        status: "ready",
        uploading: false,
        source: "paste-file",
        file,
      });
    }

    for (const rawUri of uris) {
      const cleanUri = rawUri.trim();
      if (!cleanUri) continue;
      const { name, localPath } = parseFileUriToNameAndPath(cleanUri);
      const mimeType = normalizeAttachmentMimeType(name);
      const kind = inferAttachmentKind(name, mimeType);
      candidateAttachments.push({
        id: nextAttachmentId("paste-uri", now),
        name,
        mimeType,
        kind,
        status: "ready",
        uploading: false,
        uri: cleanUri,
        localPath,
        source: "paste-uri",
      });
    }

    if (text.length > 0) {
      if (utf8ByteLength(text) >= threshold) {
        candidateAttachments.push(createClipboardTextAttachment(text, now));
        convertedLargeText = true;
      } else if (candidateAttachments.length === 0) {
        insertPlainText = text;
      }
    }
  }

  const remaining = Math.max(0, maxAttachments - existingCount);
  const attachments = candidateAttachments.slice(0, remaining);
  const droppedByCapCount = Math.max(0, candidateAttachments.length - attachments.length);

  return {
    insertPlainText,
    attachments,
    tooLargeFiles,
    droppedByCapCount,
    convertedLargeText,
    tablePreferredPlainText: isHtmlTableWithText,
  };
}
