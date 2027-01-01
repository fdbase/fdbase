/* ==========================================================================
   Incremental Streaming Markdown Normalizer, URL/Image Guards & Block Splitter
   Pure TypeScript — handles nested/4+ code fences, partial GFM tables,
   multi-backtick inline code, and safe URL/image validation during streaming.
   ========================================================================== */

export function sanitizeHref(raw: string): string {
  const withoutEncodedZeroWidth = raw.replace(
    /%(?:e2%80%8[bcd]|ef%bb%bf)/gi,
    '',
  );
  let cleaned = '';
  for (let i = 0; i < withoutEncodedZeroWidth.length; i += 1) {
    const code = withoutEncodedZeroWidth.charCodeAt(i);
    if (
      code <= 0x1f ||
      code === 0x7f ||
      (code >= 0x80 && code <= 0x9f) ||
      code === 0xfeff ||
      (code >= 0x200b && code <= 0x200d)
    ) {
      continue;
    }
    cleaned += withoutEncodedZeroWidth[i];
  }
  return cleaned.trim();
}

export function isWebLink(href: string): boolean {
  const cleaned = sanitizeHref(href);
  if (!cleaned) return false;
  if (!/^(?:https?:\/\/|mailto:)/i.test(cleaned)) {
    return false;
  }
  try {
    const url = new URL(cleaned);
    if (url.protocol === 'http:' || url.protocol === 'https:') {
      return url.hostname.length > 0;
    }
    if (url.protocol === 'mailto:') {
      return cleaned.slice('mailto:'.length).trim().length > 0;
    }
    return false;
  } catch {
    return false;
  }
}

function isPrivateOrLocalHostname(rawHost: string): boolean {
  const host = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === '::1' ||
    host === '::' ||
    host.startsWith('fe80:') ||
    host.startsWith('fc') ||
    host.startsWith('fd') ||
    host.startsWith('::ffff:')
  ) {
    return true;
  }
  // Reject obfuscated single-number / hex integer hosts (e.g. 2130706433, 0x7f000001).
  if (/^(?:0x[0-9a-f]+|\d+)$/i.test(host)) {
    return true;
  }
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Validates Markdown `<img src>` URLs:
 * - Only allows public `https://` / `http://` URLs or same-origin `/api/` paths.
 * - Blocks unsafe protocols (`javascript:`, `data:`, `file:`, `vbscript:`, `blob:`).
 * - Blocks loopback/private/link-local hosts (SSRF/LAN probing).
 * - Blocks `.svg` / `.svgz` remote images to prevent active SVG script injection.
 */
export function isSafeMarkdownImageSrc(rawSrc: string): boolean {
  const cleaned = sanitizeHref(rawSrc);
  if (!cleaned) return false;
  if (cleaned.startsWith('/api/') && !cleaned.startsWith('//')) {
    const pathOnly = cleaned.split(/[?#]/, 1)[0].toLowerCase();
    return !pathOnly.endsWith('.svg') && !pathOnly.endsWith('.svgz');
  }
  if (!/^https?:\/\//i.test(cleaned)) {
    return false;
  }
  try {
    const url = new URL(cleaned);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    if (url.username || url.password) return false;
    if (isPrivateOrLocalHostname(url.hostname)) return false;
    const lowerPath = url.pathname.toLowerCase();
    if (lowerPath.endsWith('.svg') || lowerPath.endsWith('.svgz')) return false;
    return true;
  } catch {
    return false;
  }
}

const TABLE_SEP_CELL_RE = /^:?-{3,}:?$/;

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1);
  return trimmed.split('|').map((cell) => cell.trim());
}

function isTableSeparatorLine(line: string): boolean {
  if (!line.includes('|') || !line.includes('-')) return false;
  const cells = splitTableRow(line);
  return cells.length >= 2 && cells.every((cell) => TABLE_SEP_CELL_RE.test(cell));
}

function looksLikeTableRow(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('|')) return false;
  return splitTableRow(trimmed).length >= 2;
}

interface FenceToken {
  readonly char: '`' | '~';
  readonly len: number;
}

function matchOpenFence(trimmedLine: string): FenceToken | null {
  const match = trimmedLine.match(/^(`{3,}|~{3,})(.*)$/);
  if (!match) return null;
  const char = match[1][0] as '`' | '~';
  const info = match[2] ?? '';
  // CommonMark: backtick fence info strings cannot contain backticks.
  if (char === '`' && info.includes('`')) return null;
  return { char, len: match[1].length };
}

function isClosingFence(
  trimmedLine: string,
  char: '`' | '~',
  minLen: number,
): boolean {
  const re = char === '`' ? /^`{3,}\s*$/ : /^~{3,}\s*$/;
  if (!re.test(trimmedLine)) return false;
  let count = 0;
  while (count < trimmedLine.length && trimmedLine[count] === char) {
    count += 1;
  }
  return count >= minLen;
}

function scanInlineCodeSpans(line: string): {
  readonly openTickLen: number;
  readonly outsideCode: string;
} {
  let openTickLen = 0;
  let outsideCode = '';
  let i = 0;

  while (i < line.length) {
    const ch = line[i];
    if (openTickLen === 0 && ch === '\\' && i + 1 < line.length) {
      outsideCode += ch + line[i + 1];
      i += 2;
      continue;
    }
    if (ch === '`') {
      let run = 0;
      while (i + run < line.length && line[i + run] === '`') {
        run += 1;
      }
      if (openTickLen === 0) {
        openTickLen = run;
      } else if (run === openTickLen) {
        openTickLen = 0;
      }
      i += run;
      continue;
    }
    if (openTickLen === 0) {
      outsideCode += ch;
    }
    i += 1;
  }

  return { openTickLen, outsideCode };
}

function countEmphasisDelimiter(text: string, marker: '**' | '~~'): number {
  const withoutMath = text.replace(/(?<!\\)\$[^$]+\$/g, '');
  let count = 0;
  let i = 0;
  while (i < withoutMath.length) {
    if (withoutMath[i] === '\\' && i + 1 < withoutMath.length) {
      i += 2;
      continue;
    }
    if (withoutMath.startsWith(marker, i)) {
      const prev = i > 0 ? withoutMath[i - 1] : '';
      const next = i + marker.length < withoutMath.length ? withoutMath[i + marker.length] : '';
      const surroundedBySpaces = (!prev || /\s/.test(prev)) && (!next || /\s/.test(next));
      const numericExponent =
        marker === '**' && /\d/.test(prev) && /\d/.test(next);
      if (!surroundedBySpaces && !numericExponent) {
        count += 1;
      }
      i += marker.length;
      continue;
    }
    i += 1;
  }
  return count;
}

/**
 * Stabilizes incomplete Markdown tokens at the trailing edge of an active
 * stream so unclosed code fences or half-typed table separators don't flicker.
 */
export function normalizeStreamingMarkdown(raw: string, isStreaming: boolean): string {
  const normalized = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (!isStreaming) return normalized;

  const lines = normalized.split('\n');
  let activeFence: FenceToken | null = null;
  for (const line of lines) {
    const trimmed = line.trimStart();
    if (!activeFence) {
      activeFence = matchOpenFence(trimmed);
    } else if (isClosingFence(trimmed, activeFence.char, activeFence.len)) {
      activeFence = null;
    }
  }

  if (activeFence) {
    return normalized;
  }

  // Suppress a half-typed table separator row at the very end of the stream (e.g. `| --- | --`)
  if (lines.length >= 2) {
    const lastLine = lines[lines.length - 1] ?? '';
    const prevLine = lines[lines.length - 2] ?? '';
    if (
      looksLikeTableRow(prevLine) &&
      /^\s*\|?[\s:|-]*$/.test(lastLine) &&
      lastLine.includes('-') &&
      !isTableSeparatorLine(lastLine)
    ) {
      return lines.slice(0, -1).join('\n');
    }
  }

  return normalized;
}

/**
 * Closes incomplete Markdown tokens at the trailing edge of an active stream
 * (unclosed 3+/4+ backtick or tilde fences, display math blocks, half-typed
 * table separators, and dangling inline code/emphasis/strikethrough delimiters)
 * so incremental rendering never flashes raw syntax characters.
 */
export function remendStreamingMarkdown(raw: string, isStreaming: boolean): string {
  const base = normalizeStreamingMarkdown(raw, isStreaming);
  if (!isStreaming || base.length === 0) return base;

  const lines = base.split('\n');
  let activeFence: FenceToken | null = null;
  let insideMathBlock = false;

  for (const line of lines) {
    const trimmed = line.trimStart();
    if (!activeFence) {
      const opened = matchOpenFence(trimmed);
      if (opened) {
        activeFence = opened;
        continue;
      }
      if (/^\$\$\s*$/.test(trimmed)) {
        insideMathBlock = !insideMathBlock;
      }
    } else if (isClosingFence(trimmed, activeFence.char, activeFence.len)) {
      activeFence = null;
    }
  }

  if (activeFence) {
    return `${base}\n${activeFence.char.repeat(activeFence.len)}`;
  }

  if (insideMathBlock) {
    return `${base}\n$$`;
  }

  const lastLine = lines[lines.length - 1] ?? '';
  let patchedLast = lastLine;

  const { openTickLen, outsideCode } = scanInlineCodeSpans(patchedLast);
  if (openTickLen > 0) {
    patchedLast += '`'.repeat(openTickLen);
  } else {
    const boldMarkers = countEmphasisDelimiter(outsideCode, '**');
    if (boldMarkers % 2 === 1 && !patchedLast.endsWith('**')) {
      patchedLast += '**';
    }
    const strikeMarkers = countEmphasisDelimiter(outsideCode, '~~');
    if (strikeMarkers % 2 === 1 && !patchedLast.endsWith('~~')) {
      patchedLast += '~~';
    }
  }

  if (patchedLast !== lastLine) {
    lines[lines.length - 1] = patchedLast;
    return lines.join('\n');
  }

  return base;
}

/**
 * Splits a Markdown document into atomic top-level blocks (keeping nested/4+
 * code fences, math blocks, tables, lists, and blockquotes intact) so completed
 * blocks can be memoized independently while the trailing block streams.
 */
export function splitMarkdownMemoBlocks(raw: string): string[] {
  const normalized = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (!normalized.trim()) return [];

  const lines = normalized.split('\n');
  const blocks: string[] = [];
  let buf: string[] = [];
  let activeFence: FenceToken | null = null;
  let fenceStartedTopLevel = false;
  let inMath = false;

  const flush = () => {
    const joined = buf.join('\n').trim();
    if (joined) blocks.push(joined);
    buf = [];
  };

  for (const line of lines) {
    const trimmed = line.trimStart();
    const leadingSpaces = line.length - trimmed.length;

    if (activeFence) {
      buf.push(line);
      if (isClosingFence(trimmed, activeFence.char, activeFence.len)) {
        activeFence = null;
        if (fenceStartedTopLevel) {
          flush();
          fenceStartedTopLevel = false;
        }
      }
      continue;
    }

    if (inMath) {
      buf.push(line);
      if (/^\$\$\s*$/.test(trimmed)) {
        inMath = false;
        flush();
      }
      continue;
    }

    const opened = matchOpenFence(trimmed);
    if (opened) {
      const isTopLevelFence = leadingSpaces < 2;
      if (isTopLevelFence && buf.length > 0) {
        flush();
      }
      activeFence = opened;
      fenceStartedTopLevel = isTopLevelFence;
      buf.push(line);
      continue;
    }

    if (/^\$\$\s*$/.test(trimmed)) {
      if (buf.length > 0) flush();
      inMath = true;
      buf.push(line);
      continue;
    }

    if (line.trim() === '') {
      flush();
      continue;
    }

    buf.push(line);
  }

  flush();
  return blocks;
}
