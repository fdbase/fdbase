/**
 * Pure parser & path-traversal guard for `path:line`, `path:line:col`,
 * `path:start-end`, and `path#L30-L35` semantic file links in chat streams (ZC-19).
 */

export interface ParsedFileLink {
  raw: string;
  relPath: string;
  line: number | null;
  endLine: number | null;
  column: number | null;
}

const FILE_EXT_HINT_RE =
  /\.(ts|tsx|js|jsx|mjs|cjs|rs|py|go|java|kt|swift|c|cc|cpp|h|hpp|cs|rb|php|sh|zsh|bash|sql|json|toml|yaml|yml|md|mdx|css|scss|html|xml|txt|env|lock)$/i;

/** Rejects `..` segments, NUL bytes, leading `/` or drive letters, and URL schemes. */
export function isSafeWorkspaceRelPath(rawPath: string): boolean {
  const clean = rawPath.trim().replace(/\\/g, "/");
  if (!clean) return false;
  if (clean.includes("\0")) return false;
  if (/^[a-zA-Z]+:\/\//.test(clean)) return false;
  if (clean.startsWith("/") || /^[a-zA-Z]:/.test(clean)) return false;
  const parts = clean.split("/");
  for (const part of parts) {
    if (part === "..") return false;
  }
  return true;
}

function parsePositiveInt(raw?: string): number | null {
  if (!raw) return null;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Parses a workspace-relative file link token into structured path + line range.
 * Supported forms:
 * - `src/foo.ts:42`
 * - `src/foo.ts:42:7`
 * - `src/foo.ts:42-58`
 * - `src/foo.ts#L42`
 * - `src/foo.ts#L42-L58`
 * - `file://src/foo.ts:42` (relative only; absolute `file:///...` rejected unless normalized safely)
 */
export function parseFileLinkTarget(rawInput: string): ParsedFileLink | null {
  let clean = rawInput.trim();
  if (!clean) return null;
  // Strip wrapping backticks / quotes / parens
  clean = clean.replace(/^[`"'(\[]+|[`"'.,;)\]]+$/g, "");
  if (clean.startsWith("file://")) {
    clean = clean.slice("file://".length);
  }
  if (clean.startsWith("./")) {
    clean = clean.slice(2);
  }

  // Case 1: path#L30 or path#L30-L45
  const hashMatch = /^([^#\s]+)#L(\d+)(?:-L?(\d+))?$/i.exec(clean);
  if (hashMatch) {
    const relPath = hashMatch[1];
    if (!isSafeWorkspaceRelPath(relPath)) return null;
    const line = parsePositiveInt(hashMatch[2]);
    const endLine = parsePositiveInt(hashMatch[3]);
    return {
      raw: rawInput,
      relPath,
      line,
      endLine: endLine && line && endLine >= line ? endLine : line,
      column: null,
    };
  }

  // Case 2: path:30-45
  const rangeMatch = /^([^:\s]+):(\d+)-(\d+)$/.exec(clean);
  if (rangeMatch) {
    const relPath = rangeMatch[1];
    if (!isSafeWorkspaceRelPath(relPath)) return null;
    const line = parsePositiveInt(rangeMatch[2]);
    const endLine = parsePositiveInt(rangeMatch[3]);
    return {
      raw: rawInput,
      relPath,
      line,
      endLine: endLine && line && endLine >= line ? endLine : line,
      column: null,
    };
  }

  // Case 3: path:30 or path:30:12
  const colonMatch = /^([^:\s]+):(\d+)(?::(\d+))?$/.exec(clean);
  if (colonMatch) {
    const relPath = colonMatch[1];
    if (!isSafeWorkspaceRelPath(relPath)) return null;
    const line = parsePositiveInt(colonMatch[2]);
    const column = parsePositiveInt(colonMatch[3]);
    return {
      raw: rawInput,
      relPath,
      line,
      endLine: line,
      column,
    };
  }

  // Case 4: plain relative file path with recognizable extension
  if (isSafeWorkspaceRelPath(clean) && FILE_EXT_HINT_RE.test(clean) && !/\s/.test(clean)) {
    return {
      raw: rawInput,
      relPath: clean,
      line: null,
      endLine: null,
      column: null,
    };
  }

  return null;
}

const INLINE_FILE_LINK_RE =
  /(?:^|[\s(`"\[])((?:\.\/)?[a-zA-Z0-9_\u4e00-\u9fff./-]+\.[a-zA-Z0-9]{1,8}(?::\d+(?:-\d+|:\d+)?|#L\d+(?:-L?\d+)?))(?=$|[\s)`"',.;\]])/g;

/** Extracts deduplicated safe `path:line` / `#L30-L35` references from assistant text. */
export function extractFileLinksFromText(text: string): ParsedFileLink[] {
  if (!text) return [];
  const out: ParsedFileLink[] = [];
  const seen = new Set<string>();
  INLINE_FILE_LINK_RE.lastIndex = 0;
  let match: RegExpExecArray | null = INLINE_FILE_LINK_RE.exec(text);
  while (match !== null) {
    const token = match[1];
    const parsed = parseFileLinkTarget(token);
    if (parsed) {
      const key = `${parsed.relPath}:${parsed.line ?? 0}:${parsed.endLine ?? 0}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.push(parsed);
      }
    }
    match = INLINE_FILE_LINK_RE.exec(text);
  }
  return out;
}
