/**
 * chatFileLinks — Pure workspace file reference parser (`ZC-19`).
 *
 * Parses relative workspace file links in chat prose / Markdown:
 * - `path/to/file.ts:42` (`path:line`)
 * - `path/to/file.ts:42:10` (`path:line:col`)
 * - `path/to/file.ts:42-58` (`path:start-end`)
 * - `path/to/file.ts#L42` / `path/to/file.ts#L42-L58` (`#Lstart-Lend`)
 *
 * Security guardrail: strictly blocks `../` path traversal, `%2e%2e` encoded traversal,
 * leading `/` absolute paths, `~` home expansion, Windows drive letters, null bytes,
 * and non-workspace URL schemes (`http://`, `https://`, `fdb://`, `javascript:`, etc.).
 */

export interface ParsedChatFileLink {
  raw: string;
  path: string;
  startLine?: number;
  endLine?: number;
  column?: number;
}

const EXTERNAL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const WINDOWS_DRIVE_RE = /^[a-zA-Z]:[\\/]/;
const ENCODED_DOT_DOT_RE = /%2e%2e|%2f|%5c/i;

/**
 * Validates that `rawPath` is a clean, workspace-relative path with zero traversal (`../`),
 * zero absolute prefixes, and zero control/null characters.
 */
export function isSafeWorkspaceRelPath(rawPath: string): boolean {
  if (!rawPath) return false;
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.length > 512) return false;
  if (trimmed.includes("\0") || /[\r\n\t]/.test(trimmed)) return false;
  if (EXTERNAL_SCHEME_RE.test(trimmed) || WINDOWS_DRIVE_RE.test(trimmed)) return false;
  if (trimmed.startsWith("/") || trimmed.startsWith("\\") || trimmed.startsWith("~")) return false;
  if (ENCODED_DOT_DOT_RE.test(trimmed)) return false;

  const normalized = trimmed.replace(/\\/g, "/");
  const segments = normalized.split("/");
  if (segments.length === 0) return false;

  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") return false;
    if (seg.includes("..")) {
      // Allow legitimate filenames like `foo..bar.ts` only if not traversal; block bare `..`
      if (/^\.\.$/.test(seg)) return false;
    }
  }

  // Must look like a file with an extension or a well-known dotless build file.
  const basename = segments[segments.length - 1];
  const knownDotless = new Set(["Makefile", "Dockerfile", "Justfile", "Containerfile", "Procfile"]);
  const hasExt = /\.[A-Za-z0-9_+-]{1,16}$/.test(basename);
  return hasExt || knownDotless.has(basename);
}

function parsePositiveInt(raw?: string): number | undefined {
  if (!raw) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) return undefined;
  return n;
}

/**
 * Parses a single file link token supporting:
 * - `path:line`
 * - `path:line:col`
 * - `path:start-end`
 * - `path#Lline`
 * - `path#Lstart-Lend` (also accepts `#Lstart-end`)
 * Returns `null` if malformed or blocked by traversal guard.
 */
export function parseChatFileLink(raw: string): ParsedChatFileLink | null {
  const cleaned = raw
    .trim()
    .replace(/^[`([<'"']+/, "")
    .replace(/[`)\]>'"',.;!?]+$/, "");
  if (!cleaned) return null;

  // 1. `#Lstart-Lend` or `#Lline`
  const hashMatch = /^([^#\s]+)#L(\d+)(?:-L?(\d+))?$/i.exec(cleaned);
  if (hashMatch) {
    const filePath = hashMatch[1].replace(/^\.\//, "");
    if (!isSafeWorkspaceRelPath(filePath)) return null;
    const startLine = parsePositiveInt(hashMatch[2]);
    const endLineRaw = parsePositiveInt(hashMatch[3]);
    const endLine =
      startLine && endLineRaw && endLineRaw >= startLine ? endLineRaw : undefined;
    return {
      raw: cleaned,
      path: filePath.replace(/\\/g, "/"),
      startLine,
      endLine,
    };
  }

  // 2. `path:start-end`
  const rangeMatch = /^([^:\s]+):(\d+)-(\d+)$/.exec(cleaned);
  if (rangeMatch) {
    const filePath = rangeMatch[1].replace(/^\.\//, "");
    if (!isSafeWorkspaceRelPath(filePath)) return null;
    const startLine = parsePositiveInt(rangeMatch[2]);
    const endLineRaw = parsePositiveInt(rangeMatch[3]);
    const endLine =
      startLine && endLineRaw && endLineRaw >= startLine ? endLineRaw : undefined;
    return {
      raw: cleaned,
      path: filePath.replace(/\\/g, "/"),
      startLine,
      endLine,
    };
  }

  // 3. `path:line:col`
  const lineColMatch = /^([^:\s]+):(\d+):(\d+)$/.exec(cleaned);
  if (lineColMatch) {
    const filePath = lineColMatch[1].replace(/^\.\//, "");
    if (!isSafeWorkspaceRelPath(filePath)) return null;
    const startLine = parsePositiveInt(lineColMatch[2]);
    const column = parsePositiveInt(lineColMatch[3]);
    return {
      raw: cleaned,
      path: filePath.replace(/\\/g, "/"),
      startLine,
      column,
    };
  }

  // 4. `path:line`
  const lineMatch = /^([^:\s]+):(\d+)$/.exec(cleaned);
  if (lineMatch) {
    const filePath = lineMatch[1].replace(/^\.\//, "");
    if (!isSafeWorkspaceRelPath(filePath)) return null;
    const startLine = parsePositiveInt(lineMatch[2]);
    return {
      raw: cleaned,
      path: filePath.replace(/\\/g, "/"),
      startLine,
    };
  }

  return null;
}

const MD_LINK_TARGET_RE = /\[[^\]]+\]\(([^)\s]+)\)/g;
const BARE_FILE_LINK_RE =
  /(?:^|[\s(`"'[（【])((?:\.\/)?(?:[A-Za-z0-9_@.-]+\/)*[A-Za-z0-9_@.-]+\.[A-Za-z0-9_+-]{1,16}(?::\d+(?:-\d+|:\d+)?|#L\d+(?:-L?\d+)?))/gi;

/**
 * Extracts unique, security-validated file line references from a chat message
 * (ignoring `tool_trace` fenced blocks and external URLs).
 */
export function extractChatFileLinks(content: string): ParsedChatFileLink[] {
  if (!content) return [];
  const stripped = content.replace(/```tool_trace[\s\S]*?```/gi, "");
  const results: ParsedChatFileLink[] = [];
  const seen = new Set<string>();

  const pushUnique = (parsed: ParsedChatFileLink | null) => {
    if (!parsed) return;
    const key = `${parsed.path}:${parsed.startLine ?? ""}:${parsed.endLine ?? ""}:${parsed.column ?? ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    results.push(parsed);
  };

  MD_LINK_TARGET_RE.lastIndex = 0;
  let mdMatch = MD_LINK_TARGET_RE.exec(stripped);
  while (mdMatch !== null) {
    pushUnique(parseChatFileLink(mdMatch[1]));
    mdMatch = MD_LINK_TARGET_RE.exec(stripped);
  }

  BARE_FILE_LINK_RE.lastIndex = 0;
  let bareMatch = BARE_FILE_LINK_RE.exec(stripped);
  while (bareMatch !== null) {
    pushUnique(parseChatFileLink(bareMatch[1]));
    bareMatch = BARE_FILE_LINK_RE.exec(stripped);
  }

  return results;
}

/** Formats a parsed file link into a compact clickable chip label (e.g. `src/app.ts:42-58`). */
export function formatChatFileLinkLabel(link: ParsedChatFileLink): string {
  if (link.startLine && link.endLine) {
    return `${link.path}:${link.startLine}-${link.endLine}`;
  }
  if (link.startLine && link.column) {
    return `${link.path}:${link.startLine}:${link.column}`;
  }
  if (link.startLine) {
    return `${link.path}:${link.startLine}`;
  }
  return link.path;
}
