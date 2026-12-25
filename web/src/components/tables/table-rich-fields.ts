/**
 * Pure normalization & formatting helpers for Phase 2 rich table field types:
 * - `user` (org/space members)
 * - `attachment` (Space VFS / BlobStore references `fdb://<space>/vfs/file/<id>`)
 * - `ai` (AI autofill column config & provenance confidence helpers)
 *
 * Strictly free of `@/` path aliases so `node --test` can import directly.
 */

import type { TableField } from "../../types.ts";

export interface UserFieldValue {
  id: string;
  display_name?: string;
  username?: string;
  email?: string;
  avatar_url?: string;
}

export interface AttachmentFieldItem {
  id: string;
  name: string;
  uri: string;
  path?: string;
  mime_type?: string;
  size_bytes?: number;
  preview_url?: string;
}

export interface AiFieldConfig {
  input_fields: string[];
  prompt: string;
  model_alias?: string;
  auto_run: boolean;
}

export function isUserField(field: Pick<TableField, "type"> | string | null | undefined): boolean {
  const t = typeof field === "string" ? field : field?.type;
  return t === "user";
}

export function isAttachmentField(
  field: Pick<TableField, "type"> | string | null | undefined,
): boolean {
  const t = typeof field === "string" ? field : field?.type;
  return t === "attachment";
}

export function isAiField(field: Pick<TableField, "type"> | string | null | undefined): boolean {
  const t = typeof field === "string" ? field : field?.type;
  return t === "ai";
}

/**
 * Normalizes a `user` field value (single ID, array of IDs, or member objects) into a uniform list.
 */
export function normalizeUserFieldValues(value: unknown): UserFieldValue[] {
  if (value === null || value === undefined || value === "") return [];
  const rawList = Array.isArray(value) ? value : [value];
  const out: UserFieldValue[] = [];
  const seen = new Set<string>();

  for (const item of rawList) {
    if (typeof item === "string") {
      const id = item.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push({ id });
    } else if (item && typeof item === "object") {
      const obj = item as Record<string, unknown>;
      const id =
        (typeof obj.id === "string" && obj.id.trim()) ||
        (typeof obj.user_id === "string" && obj.user_id.trim()) ||
        (typeof obj.username === "string" && obj.username.trim()) ||
        "";
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push({
        id,
        display_name:
          typeof obj.display_name === "string" && obj.display_name.trim()
            ? obj.display_name.trim()
            : typeof obj.name === "string" && obj.name.trim()
              ? obj.name.trim()
              : undefined,
        username:
          typeof obj.username === "string" && obj.username.trim() ? obj.username.trim() : undefined,
        email: typeof obj.email === "string" && obj.email.trim() ? obj.email.trim() : undefined,
        avatar_url:
          typeof obj.avatar_url === "string" && obj.avatar_url.trim()
            ? obj.avatar_url.trim()
            : undefined,
      });
    }
  }
  return out;
}

/**
 * Extracts initials (1-2 chars) from a user display name or identifier for Tone avatar pills.
 */
export function getUserInitials(label: string): string {
  const trimmed = label.trim();
  if (!trimmed) return "?";
  const parts = trimmed.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0]!.charAt(0)}${parts[1]!.charAt(0)}`.toUpperCase();
  }
  return trimmed.slice(0, 2).toUpperCase();
}

/**
 * Builds the canonical FDBase VFS URI for an uploaded attachment file.
 */
export function buildVfsAttachmentUri(spaceSlug: string, fileIdOrPath: string): string {
  const cleanSpace = spaceSlug.trim() || "default";
  const cleanTarget = fileIdOrPath.trim().replace(/^\/+/, "");
  return `fdb://${encodeURIComponent(cleanSpace)}/vfs/file/${cleanTarget}`;
}

const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|avif|bmp|svg)$/i;

export function isImageAttachment(
  item: Pick<AttachmentFieldItem, "name" | "mime_type" | "uri">,
): boolean {
  if (item.mime_type && item.mime_type.toLowerCase().startsWith("image/")) {
    return true;
  }
  return IMAGE_EXT_RE.test(item.name) || IMAGE_EXT_RE.test(item.uri);
}

/**
 * Extracts a safe relative VFS path from an `fdb://<space>/vfs/file/<path>` URI.
 */
export function parseVfsFilePathFromUri(
  uri: string,
): { spaceSlug: string; relPath: string } | null {
  const trimmed = uri.trim();
  const match = /^fdb:\/\/([^/]+)\/vfs\/file\/(.+)$/i.exec(trimmed);
  if (!match) return null;
  try {
    return {
      spaceSlug: decodeURIComponent(match[1]!),
      relPath: decodeURIComponent(match[2]!.split("#")[0]!),
    };
  } catch {
    return {
      spaceSlug: match[1]!,
      relPath: match[2]!.split("#")[0]!,
    };
  }
}

function isTrustedPreviewUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("/api/v1/") && !trimmed.startsWith("//")) return true;
  if (/^blob:/i.test(trimmed)) return true;
  if (typeof window !== "undefined" && window.location?.origin) {
    try {
      const parsed = new URL(trimmed, window.location.origin);
      return (
        parsed.origin === window.location.origin &&
        (parsed.pathname.startsWith("/api/v1/") || parsed.pathname.startsWith("/assets/"))
      );
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Resolves a browser-loadable preview/download URL for an attachment item.
 * Only permits same-origin FDBase VFS / API endpoints or browser `blob:` URLs —
 * rejects untrusted external `preview_url` links to prevent tracking beacons & SSRF/phishing previews.
 */
export function resolveAttachmentDownloadUrl(
  item: AttachmentFieldItem,
  fallbackSpaceSlug?: string,
): string | null {
  if (item.preview_url && isTrustedPreviewUrl(item.preview_url)) {
    return item.preview_url.trim();
  }
  const parsed = parseVfsFilePathFromUri(item.uri);
  if (parsed) {
    return `/api/v1/spaces/${encodeURIComponent(parsed.spaceSlug)}/download?path=${encodeURIComponent(parsed.relPath)}`;
  }
  if (item.path && fallbackSpaceSlug) {
    return `/api/v1/spaces/${encodeURIComponent(fallbackSpaceSlug)}/download?path=${encodeURIComponent(item.path)}`;
  }
  if (item.uri && isTrustedPreviewUrl(item.uri)) {
    return item.uri.trim();
  }
  return null;
}

/**
 * Normalizes an `attachment` field value (URI string, array of URIs, or attachment objects).
 */
export function normalizeAttachmentFieldValues(value: unknown): AttachmentFieldItem[] {
  if (value === null || value === undefined || value === "") return [];
  const rawList = Array.isArray(value) ? value : [value];
  const out: AttachmentFieldItem[] = [];

  for (let i = 0; i < rawList.length; i += 1) {
    const item = rawList[i];
    if (typeof item === "string") {
      const uri = item.trim();
      if (!uri) continue;
      const base = uri.split("/").pop()?.split("?")[0]?.split("#")[0] || `file-${i + 1}`;
      out.push({
        id: uri,
        name: decodeURIComponentSafe(base),
        uri,
      });
    } else if (item && typeof item === "object") {
      const obj = item as Record<string, unknown>;
      const uri =
        (typeof obj.uri === "string" && obj.uri.trim()) ||
        (typeof obj.url === "string" && obj.url.trim()) ||
        (typeof obj.path === "string" && obj.path.trim()) ||
        "";
      const id =
        (typeof obj.id === "string" && obj.id.trim()) ||
        (typeof obj.file_id === "string" && obj.file_id.trim()) ||
        uri ||
        `att-${i + 1}`;
      const name =
        (typeof obj.name === "string" && obj.name.trim()) ||
        (typeof obj.filename === "string" && obj.filename.trim()) ||
        (uri ? decodeURIComponentSafe(uri.split("/").pop()?.split("?")[0] || id) : id);
      if (!uri && !name) continue;
      out.push({
        id,
        name,
        uri: uri || id,
        path: typeof obj.path === "string" ? obj.path : undefined,
        mime_type:
          typeof obj.mime_type === "string"
            ? obj.mime_type
            : typeof obj.content_type === "string"
              ? obj.content_type
              : undefined,
        size_bytes:
          typeof obj.size_bytes === "number" && Number.isFinite(obj.size_bytes)
            ? obj.size_bytes
            : typeof obj.size === "number" && Number.isFinite(obj.size)
              ? obj.size
              : undefined,
        preview_url:
          typeof obj.preview_url === "string"
            ? obj.preview_url
            : typeof obj.thumbnail_url === "string"
              ? obj.thumbnail_url
              : undefined,
      });
    }
  }
  return out;
}

function decodeURIComponentSafe(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function formatAttachmentSize(bytes?: number): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Extracts normalized AI autofill column configuration from `field.options`.
 */
export function parseAiFieldConfig(field?: TableField | null): AiFieldConfig {
  const opts = field?.options ?? {};
  const rawInputs = Array.isArray(opts.input_fields)
    ? opts.input_fields.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
    : [];
  const prompt =
    typeof opts.prompt === "string"
      ? opts.prompt
      : typeof opts.ai_prompt === "string"
        ? opts.ai_prompt
        : "";
  const model_alias =
    typeof opts.model_alias === "string" && opts.model_alias.trim()
      ? opts.model_alias.trim()
      : undefined;
  const auto_run = opts.auto_run !== false;
  return { input_fields: rawInputs, prompt, model_alias, auto_run };
}
