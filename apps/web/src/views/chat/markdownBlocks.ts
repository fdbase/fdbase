/* ==========================================================================
   Markdown Fence Tracking & Memoizable Block Splitter
   Preserves 3+/4+ backtick and tilde fences, display math blocks, reference
   link definitions (`[id]: https://...`), and GFM footnotes (`[^id]: ...`).
   ========================================================================== */

export interface FenceToken {
  readonly char: '`' | '~';
  readonly len: number;
}

export function matchOpenFence(trimmedLine: string): FenceToken | null {
  const match = trimmedLine.match(/^(`{3,}|~{3,})(.*)$/);
  if (!match) return null;
  const char = match[1][0] as '`' | '~';
  const info = match[2] ?? '';
  // CommonMark: backtick fence info strings cannot contain backticks.
  if (char === '`' && info.includes('`')) return null;
  return { char, len: match[1].length };
}

export function isClosingFence(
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

const FOOTNOTE_DEF_RE = /^[ ]{0,3}\[\^[^\s\]]+\]:/;
const LINK_REF_DEF_RE =
  /^[ ]{0,3}\[(?!\^)([^\]]+)\]:[ \t]*(?:<([^>\n]+)>|(\S+))(?:[ \t]+(?:"[^"]*"|'[^']*'|\([^)]*\)))?[ \t]*$/;
const LINK_REF_TITLE_ONLY_RE =
  /^[ ]{0,3}(?:"[^"]*"|'[^']*'|\([^)]*\))[ \t]*$/;

function normalizeRefLabel(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ').toLowerCase();
}

interface RawMemoBlock {
  readonly text: string;
  readonly isAtomicCodeOrMath: boolean;
}

function collectLinkRefDefs(
  blockLines: readonly string[],
  defsByLabel: Map<string, string>,
): string[] {
  const remaining: string[] = [];
  let i = 0;
  while (i < blockLines.length) {
    const line = blockLines[i];
    const match = line.match(LINK_REF_DEF_RE);
    if (match) {
      const label = normalizeRefLabel(match[1]);
      let defText = line.trim();
      const hasInlineTitle =
        /[ \t]+(?:"[^"]*"|'[^']*'|\([^)]*\))[ \t]*$/.test(line);
      if (
        !hasInlineTitle &&
        i + 1 < blockLines.length &&
        LINK_REF_TITLE_ONLY_RE.test(blockLines[i + 1])
      ) {
        defText = `${defText}\n${blockLines[i + 1].trim()}`;
        i += 2;
      } else {
        i += 1;
      }
      if (label && !defsByLabel.has(label)) {
        defsByLabel.set(label, defText);
      }
      continue;
    }
    remaining.push(line);
    i += 1;
  }
  return remaining;
}

function attachReferencedLinkDefs(
  blockText: string,
  defsByLabel: ReadonlyMap<string, string>,
): string {
  const matched: string[] = [];
  const seen = new Set<string>();
  const refRe = /\[([^\]]+)\]/g;
  let m: RegExpExecArray | null = refRe.exec(blockText);
  while (m !== null) {
    const label = normalizeRefLabel(m[1]);
    if (label && !seen.has(label)) {
      const def = defsByLabel.get(label);
      if (def) {
        seen.add(label);
        matched.push(def);
      }
    }
    m = refRe.exec(blockText);
  }
  if (matched.length === 0) return blockText;
  return `${blockText}\n\n${matched.join('\n')}`;
}

/**
 * Splits a Markdown document into atomic top-level blocks (keeping nested/4+
 * code fences, math blocks, tables, lists, and blockquotes intact) so completed
 * blocks can be memoized independently while the trailing block streams.
 *
 * - Documents containing GFM footnote definitions (`[^1]: ...`) stay unified as
 *   a single block so footnote numbering, backreferences, and the trailing
 *   footnotes section remain consistent.
 * - Reference-style link definitions (`[1]: https://...`) are extracted at the
 *   document level and attached only to blocks that reference them, preserving
 *   block-level `React.memo` stability for unrelated blocks.
 */
export function splitMarkdownMemoBlocks(raw: string): string[] {
  const normalized = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (!normalized.trim()) return [];

  const lines = normalized.split('\n');
  const rawBlocks: RawMemoBlock[] = [];
  const defsByLabel = new Map<string, string>();
  let buf: string[] = [];
  let activeFence: FenceToken | null = null;
  let fenceStartedTopLevel = false;
  let inMath = false;
  let hasFootnoteDef = false;

  const flush = (isAtomicCodeOrMath = false) => {
    if (buf.length === 0) return;
    if (isAtomicCodeOrMath) {
      const joined = buf.join('\n').trim();
      if (joined) {
        rawBlocks.push({ text: joined, isAtomicCodeOrMath: true });
      }
      buf = [];
      return;
    }
    const contentLines = collectLinkRefDefs(buf, defsByLabel);
    const joined = contentLines.join('\n').trim();
    if (joined) {
      rawBlocks.push({ text: joined, isAtomicCodeOrMath: false });
    }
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
          flush(true);
          fenceStartedTopLevel = false;
        }
      }
      continue;
    }

    if (inMath) {
      buf.push(line);
      if (/^\$\$\s*$/.test(trimmed)) {
        inMath = false;
        flush(true);
      }
      continue;
    }

    const opened = matchOpenFence(trimmed);
    if (opened) {
      const isTopLevelFence = leadingSpaces < 2;
      if (isTopLevelFence && buf.length > 0) {
        flush(false);
      }
      activeFence = opened;
      fenceStartedTopLevel = isTopLevelFence;
      buf.push(line);
      continue;
    }

    if (/^\$\$\s*$/.test(trimmed)) {
      if (buf.length > 0) flush(false);
      inMath = true;
      buf.push(line);
      continue;
    }

    if (FOOTNOTE_DEF_RE.test(line)) {
      hasFootnoteDef = true;
    }

    if (line.trim() === '') {
      flush(false);
      continue;
    }

    buf.push(line);
  }

  flush(Boolean(activeFence && fenceStartedTopLevel) || inMath);

  if (hasFootnoteDef) {
    return [normalized.trim()];
  }

  if (defsByLabel.size === 0) {
    return rawBlocks.map((b) => b.text);
  }

  return rawBlocks.map((b) =>
    b.isAtomicCodeOrMath
      ? b.text
      : attachReferencedLinkDefs(b.text, defsByLabel),
  );
}
