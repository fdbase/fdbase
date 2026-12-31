/* ==========================================================================
   Incremental Streaming Markdown Normalizer & Block Parser
   Pure TypeScript — handles incomplete code fences and partial GFM tables
   cleanly during live streaming to prevent layout flicker.
   ========================================================================== */

export type TableAlign = 'left' | 'center' | 'right';

export type MarkdownBlock =
  | { readonly type: 'code'; readonly language: string; readonly code: string; readonly unclosed?: boolean }
  | { readonly type: 'heading'; readonly level: 1 | 2 | 3 | 4; readonly text: string }
  | { readonly type: 'blockquote'; readonly lines: readonly string[] }
  | { readonly type: 'ul'; readonly items: readonly string[] }
  | { readonly type: 'ol'; readonly items: readonly string[] }
  | {
      readonly type: 'table';
      readonly headers: readonly string[];
      readonly alignments: readonly TableAlign[];
      readonly rows: readonly (readonly string[])[];
    }
  | { readonly type: 'paragraph'; readonly lines: readonly string[] };

export function sanitizeHref(raw: string): string {
  let cleaned = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (
      code <= 0x1f ||
      code === 0x7f ||
      (code >= 0x80 && code <= 0x9f) ||
      code === 0xfeff ||
      (code >= 0x200b && code <= 0x200d)
    ) {
      continue;
    }
    cleaned += raw[i];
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

function parseTableAlignments(line: string): TableAlign[] {
  return splitTableRow(line).map((cell) => {
    const starts = cell.startsWith(':');
    const ends = cell.endsWith(':');
    if (starts && ends) return 'center';
    if (ends) return 'right';
    return 'left';
  });
}

function looksLikeTableRow(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('|')) return false;
  return splitTableRow(trimmed).length >= 2;
}

/**
 * Stabilizes incomplete Markdown tokens at the trailing edge of an active
 * stream so unclosed code fences or half-typed table separators don't flicker.
 */
export function normalizeStreamingMarkdown(raw: string, isStreaming: boolean): string {
  const normalized = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (!isStreaming) return normalized;

  const lines = normalized.split('\n');
  let insideFence = false;
  for (const line of lines) {
    if (/^```/.test(line.trimStart())) {
      insideFence = !insideFence;
    }
  }

  // If streaming inside an unclosed code fence, leave it as-is for parseMarkdownBlocks
  // to mark `unclosed: true`, and avoid touching code contents.
  if (insideFence) {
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

export function parseMarkdownBlocks(raw: string, isStreaming = false): MarkdownBlock[] {
  const prepared = normalizeStreamingMarkdown(raw, isStreaming);
  const lines = prepared.split('\n');
  const blocks: MarkdownBlock[] = [];

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];

    if (line.trim() === '') {
      i += 1;
      continue;
    }

    // Fenced code block (cleanly tolerates unclosed fence during streaming)
    const fenceMatch = line.match(/^```([A-Za-z0-9_+.-]*)\s*$/);
    if (fenceMatch) {
      const language = fenceMatch[1] ?? '';
      const codeLines: string[] = [];
      i += 1;
      let closed = false;
      while (i < lines.length) {
        if (lines[i].match(/^```\s*$/)) {
          closed = true;
          i += 1;
          break;
        }
        codeLines.push(lines[i]);
        i += 1;
      }
      blocks.push({
        type: 'code',
        language,
        code: codeLines.join('\n'),
        unclosed: !closed,
      });
      continue;
    }

    // GFM Table: header row + separator row + optional body rows
    if (
      i + 1 < lines.length &&
      looksLikeTableRow(line) &&
      isTableSeparatorLine(lines[i + 1])
    ) {
      const headers = splitTableRow(line);
      const alignments = parseTableAlignments(lines[i + 1]);
      i += 2;
      const rows: string[][] = [];
      while (
        i < lines.length &&
        lines[i].trim() !== '' &&
        looksLikeTableRow(lines[i]) &&
        !lines[i].match(/^```/)
      ) {
        const rawCells = splitTableRow(lines[i]);
        const padded = headers.map((_, colIdx) => rawCells[colIdx] ?? '');
        rows.push(padded);
        i += 1;
      }
      blocks.push({ type: 'table', headers, alignments, rows });
      continue;
    }

    // Heading (# .. ####)
    const headingMatch = line.match(/^(#{1,4})\s+(.+?)\s*#*$/);
    if (headingMatch) {
      const level = headingMatch[1].length as 1 | 2 | 3 | 4;
      blocks.push({ type: 'heading', level, text: headingMatch[2] });
      i += 1;
      continue;
    }

    // Blockquote
    if (line.match(/^>\s?/)) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].match(/^>\s?/)) {
        quoteLines.push(lines[i].replace(/^>\s?/, ''));
        i += 1;
      }
      blocks.push({ type: 'blockquote', lines: quoteLines });
      continue;
    }

    // Unordered list
    if (line.match(/^\s*[-*+]\s+/)) {
      const items: string[] = [];
      while (i < lines.length && lines[i].match(/^\s*[-*+]\s+/)) {
        items.push(lines[i].replace(/^\s*[-*+]\s+/, ''));
        i += 1;
      }
      blocks.push({ type: 'ul', items });
      continue;
    }

    // Ordered list
    if (line.match(/^\s*\d+\.\s+/)) {
      const items: string[] = [];
      while (i < lines.length && lines[i].match(/^\s*\d+\.\s+/)) {
        items.push(lines[i].replace(/^\s*\d+\.\s+/, ''));
        i += 1;
      }
      blocks.push({ type: 'ol', items });
      continue;
    }

    // Paragraph: consume until blank line or next structural block
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() !== '' &&
      !lines[i].match(/^```/) &&
      !lines[i].match(/^#{1,4}\s+/) &&
      !lines[i].match(/^>\s?/) &&
      !lines[i].match(/^\s*[-*+]\s+/) &&
      !lines[i].match(/^\s*\d+\.\s+/) &&
      !(
        i + 1 < lines.length &&
        looksLikeTableRow(lines[i]) &&
        isTableSeparatorLine(lines[i + 1])
      )
    ) {
      paraLines.push(lines[i]);
      i += 1;
    }
    if (paraLines.length > 0) {
      blocks.push({ type: 'paragraph', lines: paraLines });
    }
  }

  return blocks;
}
