import type { TranslationKey } from "@/lib/locales/zh-CN";
import type { ToneBadgeTone } from "@/components/ui/badge";
import type { SearchHit } from "@/types";

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function isSpreadsheetFile(nameOrPath: string, mimeType = ""): boolean {
  const lower = nameOrPath.toLowerCase();
  return (
    lower.endsWith(".xlsx") ||
    lower.endsWith(".xlsm") ||
    mimeType.includes("spreadsheetml") ||
    mimeType.includes("ms-excel")
  );
}

export function isMarkdownFile(nameOrPath: string, mimeType = ""): boolean {
  const lower = nameOrPath.toLowerCase();
  return lower.endsWith(".md") || lower.endsWith(".markdown") || mimeType.includes("markdown");
}

export type FilePreviewMediaKind =
  | "sheet"
  | "image"
  | "pdf"
  | "audio"
  | "video"
  | "text"
  | "binary";

export function classifyFileKind(nameOrPath: string, mimeType = ""): FilePreviewMediaKind {
  const lower = nameOrPath.toLowerCase();
  const mime = mimeType.toLowerCase();

  if (isSpreadsheetFile(lower, mime)) return "sheet";

  if (
    lower.endsWith(".png") ||
    lower.endsWith(".jpg") ||
    lower.endsWith(".jpeg") ||
    lower.endsWith(".webp") ||
    lower.endsWith(".gif") ||
    lower.endsWith(".svg") ||
    mime.startsWith("image/")
  ) {
    return "image";
  }

  if (lower.endsWith(".pdf") || mime === "application/pdf") {
    return "pdf";
  }

  if (
    lower.endsWith(".mp3") ||
    lower.endsWith(".wav") ||
    lower.endsWith(".m4a") ||
    lower.endsWith(".ogg") ||
    lower.endsWith(".flac") ||
    mime.startsWith("audio/")
  ) {
    return "audio";
  }

  if (
    lower.endsWith(".mp4") ||
    lower.endsWith(".webm") ||
    lower.endsWith(".mov") ||
    mime.startsWith("video/")
  ) {
    return "video";
  }

  if (
    lower.endsWith(".zip") ||
    lower.endsWith(".tar") ||
    lower.endsWith(".gz") ||
    lower.endsWith(".docx") ||
    lower.endsWith(".pptx") ||
    lower.endsWith(".exe") ||
    lower.endsWith(".dmg")
  ) {
    return "binary";
  }

  if (
    mime &&
    !mime.startsWith("text/") &&
    !mime.includes("json") &&
    !mime.includes("yaml") &&
    !mime.includes("markdown") &&
    !mime.includes("csv") &&
    !mime.includes("xml") &&
    !mime.includes("javascript") &&
    !mime.includes("typescript")
  ) {
    return "binary";
  }

  return "text";
}

export function buildFileFdbUri(spaceSlug: string, relPath: string): string {
  const safeSpace = encodeURIComponent(spaceSlug.trim() || "org-all");
  const encodedPath = relPath
    .replace(/^\/+/, "")
    .split("/")
    .filter(Boolean)
    .map((part) => encodeURIComponent(part))
    .join("/");
  return `fdb://${safeSpace}/vfs/file/${encodedPath}`;
}

export function parseRelPathFromHit(hit: SearchHit): string | null {
  if (hit.rel_path) return hit.rel_path.replace(/^\/+/, "");
  if (hit.path) return hit.path.replace(/^\/+/, "");
  const metaPath = hit.anchor_meta?.rel_path;
  if (typeof metaPath === "string" && metaPath.trim()) {
    return metaPath.trim().replace(/^\/+/, "");
  }
  if (hit.source_uri) {
    const clean = hit.source_uri.split("#")[0];
    const marker = "/file/";
    const idx = clean.indexOf(marker);
    if (idx >= 0) {
      return decodeURIComponent(clean.slice(idx + marker.length)).replace(/^\/+/, "");
    }
  }
  return null;
}

export type HitSourceKind = "file" | "code" | "issue" | "meeting" | "table" | "chat";

export function resolveHitSourceKind(hit: SearchHit): HitSourceKind {
  const raw = (hit.source_kind ?? "").toLowerCase();
  if (
    raw === "code" ||
    raw === "issue" ||
    raw === "meeting" ||
    raw === "chat" ||
    raw === "table" ||
    raw === "file"
  ) {
    return raw;
  }
  const uri = (hit.source_uri ?? "").toLowerCase();
  const prov = (hit.source_provider ?? "").toLowerCase();
  if (uri.includes("/issue/") || uri.includes("issue/")) return "issue";
  if (uri.includes("/code/") || prov === "ext:git-kb") return "code";
  if (uri.includes("/meeting/") || prov === "ext:meetings") return "meeting";
  if (uri.includes("/table/") || uri.includes("/record/")) return "table";
  if (uri.includes("/conv/") || prov === "conv") return "chat";
  return "file";
}

export function sourceKindLabelKey(kind: HitSourceKind): TranslationKey {
  switch (kind) {
    case "code":
      return "vault.sourceKind.code";
    case "issue":
      return "vault.sourceKind.issue";
    case "meeting":
      return "vault.sourceKind.meeting";
    case "chat":
      return "vault.sourceKind.chat";
    case "table":
      return "nav.tables";
    default:
      return "vault.sourceKind.file";
  }
}

export function sourceKindTone(kind: HitSourceKind): ToneBadgeTone {
  switch (kind) {
    case "code":
      return "info";
    case "issue":
      return "warning";
    case "meeting":
      return "ai";
    case "table":
      return "info";
    case "chat":
      return "success";
    default:
      return "neutral";
  }
}

export function formatHitAnchorUri(hit: SearchHit): string {
  const base = hit.source_uri || "";
  const meta = hit.anchor_meta;
  if (!meta) return base;
  const lineStart = meta.line_start;
  const lineEnd = meta.line_end;
  if (typeof lineStart === "number" && !base.includes("#L")) {
    const range =
      typeof lineEnd === "number" && lineEnd > lineStart
        ? `#L${lineStart}-L${lineEnd}`
        : `#L${lineStart}`;
    return `${base}${range}`;
  }
  return base;
}
