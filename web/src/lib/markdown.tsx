import { Check, ExternalLink, Link2, WrapText } from "lucide-react";
import { Fragment, Suspense, lazy, memo, useMemo, useState, type ReactNode } from "react";

import type { ToneCitationSource } from "@/components/tone/sources-bar";
import { ToneButton } from "@/components/ui/button";
import { ToneCallout, type ToneCalloutTone } from "@/components/ui/callout";
import { ToneCopyButton } from "@/components/ui/copy-button";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneProse } from "@/components/ui/prose";
import {
  ToneTable,
  ToneTableBody,
  ToneTableCell,
  ToneTableHead,
  ToneTableHeader,
  ToneTableRow,
} from "@/components/ui/table";
import type { MarkdownArtifactOpenPayload } from "@/lib/markdown-code";
import { type FdbNavigateHandler, formatFdbUriLabel } from "@/lib/navigation";
import { toneCn } from "@/lib/tone-cn";
import { useToneLocale } from "@/lib/tone-runtime";

const LazyHighlightedCodeBlock = lazy(() => import("@/lib/markdown-code"));
const LazyMathRenderer = lazy(() => import("@/lib/markdown-math"));
const LazyArtifactCodeBlock = lazy(() => import("@/lib/markdown-artifact"));

export type { MarkdownArtifactOpenPayload };

export interface SafeMarkdownProps {
  content: string;
  onNavigateUri?: FdbNavigateHandler;
  locale?: "zh" | "en";
  className?: string;
  compact?: boolean;
  /** Enables gentle unclosed-syntax healing and defers heavy code/diagram rendering on the active trailing block. */
  streaming?: boolean;
  /** Optional citation sources used to turn inline `[1]` markers into interactive source badges. */
  sources?: ReadonlyArray<ToneCitationSource>;
  /** Optional handler invoked when clicking an inline `[1]` citation badge. */
  onCitationClick?: (source: ToneCitationSource) => void;
  /** Optional handler to open code, diff, mermaid, html, or svg artifacts in a side inspector pane. */
  onOpenArtifact?: (payload: MarkdownArtifactOpenPayload) => void;
}

interface ListItemNode {
  text: string;
  checked?: boolean;
  children?: ListBlockNode[];
}

interface ListBlockNode {
  type: "list";
  ordered: boolean;
  items: ListItemNode[];
}

type GfmCalloutKind = "NOTE" | "TIP" | "IMPORTANT" | "WARNING" | "CAUTION";

type BlockNode =
  | { type: "heading"; level: 1 | 2 | 3 | 4 | 5 | 6; text: string }
  | { type: "code"; lang: string; code: string; streamingFence?: boolean }
  | { type: "math"; expr: string; streamingMath?: boolean }
  | { type: "hr" }
  | { type: "callout"; kind: GfmCalloutKind; blocks: BlockNode[] }
  | { type: "blockquote"; blocks: BlockNode[] }
  | ListBlockNode
  | {
      type: "table";
      headers: string[];
      alignments: Array<"left" | "center" | "right">;
      rows: string[][];
    }
  | { type: "paragraph"; text: string };

const SAFE_EXTERNAL_URL_RE = /^(https?:\/\/|mailto:)/i;
const SAFE_IMAGE_URL_RE = /^(https?:\/\/|\/(?!\/))/i;
const FDB_URI_RE = /^fdb:\/\/[^\s<>"'`)\]]+/i;
const ARTIFACT_LANGS = new Set(["mermaid", "html", "svg"]);

function isSafeHref(href: string): boolean {
  const trimmed = href.trim();
  if (!trimmed) return false;
  if (trimmed.toLowerCase().startsWith("fdb://")) return true;
  if (SAFE_EXTERNAL_URL_RE.test(trimmed)) return true;
  if ((trimmed.startsWith("/") && !trimmed.startsWith("//")) || trimmed.startsWith("#"))
    return true;
  return false;
}

function isSafeImageSrc(src: string): boolean {
  const trimmed = src.trim();
  if (!trimmed) return false;
  return SAFE_IMAGE_URL_RE.test(trimmed);
}

/**
 * Strips a leading Markdown H1 (`# Heading`) when it duplicates a header title
 * already rendered directly above the document body (e.g. Storefront / Public Portal).
 */
export function stripLeadingDuplicateHeading(markdown: string, headerTitle: string): string {
  const normHeader = headerTitle.trim().replace(/\s+/g, " ").toLowerCase();
  if (!normHeader || !markdown) return markdown;

  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  let firstNonEmpty = 0;
  while (firstNonEmpty < lines.length && lines[firstNonEmpty].trim() === "") {
    firstNonEmpty += 1;
  }
  if (firstNonEmpty >= lines.length) return markdown;

  const h1Match = lines[firstNonEmpty].match(/^\s*#\s+(.+?)\s*#*\s*$/);
  if (!h1Match) return markdown;

  const h1Text = h1Match[1].trim().replace(/\s+/g, " ").toLowerCase();
  if (h1Text !== normHeader) return markdown;

  let nextIdx = firstNonEmpty + 1;
  while (nextIdx < lines.length && lines[nextIdx].trim() === "") {
    nextIdx += 1;
  }
  return lines.slice(nextIdx).join("\n");
}

/**
 * Gently heals unclosed inline markdown delimiters at the tail of an active streaming
 * block so bold/code/strike/links/math never flash raw markers while tokens arrive.
 */
export function healStreamingInline(text: string): string {
  if (!text) return text;

  // Trim trailing dangling link target like `[Guide](https://exam`
  let out = text.replace(/(!?\[[^\]\n]+\])\([^)\s\n]*$/, "$1");

  // Count unescaped backticks outside already-matched inline code spans
  const tickCount = (out.match(/(?<!\\)`/g) ?? []).length;
  if (tickCount % 2 === 1) {
    out += "`";
  }

  // Mask inline code spans before balancing emphasis & math delimiters
  const masked = out.replace(/`[^`\n]*`/g, (m) => " ".repeat(m.length));

  // Balance display / inline math if dangling `$`
  const doubleDollarCount = (masked.match(/\$\$/g) ?? []).length;
  if (doubleDollarCount % 2 === 1) {
    out += "$$";
  }

  // Balance `**`
  const boldCount = (masked.match(/\*\*/g) ?? []).length;
  if (boldCount % 2 === 1) {
    out += "**";
  }

  // Balance `~~`
  const strikeCount = (masked.match(/~~/g) ?? []).length;
  if (strikeCount % 2 === 1) {
    out += "~~";
  }

  // Balance single `*` (excluding `**`)
  const withoutBold = masked.replace(/\*\*/g, "");
  const singleStarCount = (withoutBold.match(/(?<!\\)\*/g) ?? []).length;
  if (singleStarCount % 2 === 1 && !/\*\s*$/.test(withoutBold)) {
    out += "*";
  }

  return out;
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  const cells: string[] = [];
  let current = "";
  let escaped = false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === "|") {
      cells.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

function isTableSeparatorLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("|") && !trimmed.includes("-")) return false;
  const cells = splitTableRow(trimmed);
  if (cells.length === 0) return false;
  return cells.every((c) => /^:?-{2,}:?$/.test(c));
}

function parseAlignments(line: string): Array<"left" | "center" | "right"> {
  return splitTableRow(line).map((cell) => {
    const starts = cell.startsWith(":");
    const ends = cell.endsWith(":");
    if (starts && ends) return "center";
    if (ends) return "right";
    return "left";
  });
}

function getIndentWidth(line: string): number {
  let width = 0;
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === " ") width += 1;
    else if (line[i] === "\t") width += 2;
    else break;
  }
  return width;
}

function parseListBlock(
  lines: string[],
  startIdx: number,
  baseIndent: number,
  ordered: boolean,
): { block: ListBlockNode; nextIdx: number } {
  const items: ListItemNode[] = [];
  let i = startIdx;
  const bulletRe = ordered ? /^\s*\d+[.)]\s+(.*)$/ : /^\s*[-*+]\s+(.*)$/;

  while (i < lines.length) {
    const raw = lines[i];
    if (!raw.trim()) break;
    const indent = getIndentWidth(raw);
    if (indent < baseIndent) break;

    if (indent > baseIndent) {
      // Nested child list
      const childUnordered = /^\s*[-*+]\s+/.test(raw);
      const childOrdered = /^\s*\d+[.)]\s+/.test(raw);
      if ((childUnordered || childOrdered) && items.length > 0) {
        const nested = parseListBlock(lines, i, indent, childOrdered);
        const parent = items[items.length - 1];
        parent.children = [...(parent.children ?? []), nested.block];
        i = nested.nextIdx;
        continue;
      }
      // Continuation line of the previous list item
      if (items.length > 0) {
        items[items.length - 1].text += `\n${raw.trim()}`;
        i += 1;
        continue;
      }
      break;
    }

    const match = raw.match(bulletRe);
    if (!match) break;
    const body = match[1] ?? "";
    if (!ordered) {
      const taskMatch = body.match(/^\[([ xX])\]\s+(.*)$/);
      if (taskMatch) {
        items.push({
          checked: taskMatch[1].toLowerCase() === "x",
          text: taskMatch[2],
        });
      } else {
        items.push({ text: body });
      }
    } else {
      items.push({ text: body });
    }
    i += 1;
  }

  return { block: { type: "list", ordered, items }, nextIdx: i };
}

function parseBlocks(markdown: string, streaming = false, depth = 0): BlockNode[] {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const blocks: BlockNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // Fenced code block (supports 3+ backticks or 3+ tildes with matching fence length)
    const fenceMatch = rawLine.match(/^\s*(`{3,}|~{3,})([^\s`~]*)\s*$/);
    if (fenceMatch) {
      const fenceSeq = fenceMatch[1];
      const fenceChar = fenceSeq[0];
      const fenceLen = fenceSeq.length;
      const lang = fenceMatch[2] ?? "";
      const closeRe = new RegExp(`^\\s*${fenceChar}{${fenceLen},}\\s*$`);
      const codeLines: string[] = [];
      i += 1;
      let closed = false;
      while (i < lines.length) {
        if (closeRe.test(lines[i])) {
          closed = true;
          i += 1;
          break;
        }
        codeLines.push(lines[i]);
        i += 1;
      }
      blocks.push({
        type: "code",
        lang,
        code: codeLines.join("\n"),
        streamingFence: streaming && !closed,
      });
      continue;
    }

    // Display math block: single-line `$$...$$` or multi-line `$$ \n ... \n $$`
    if (trimmed.startsWith("$$")) {
      const singleLineMatch = trimmed.match(/^\$\$(.+)\$\$$/);
      if (singleLineMatch && singleLineMatch[1].trim()) {
        blocks.push({ type: "math", expr: singleLineMatch[1].trim() });
        i += 1;
        continue;
      }
      if (trimmed === "$$") {
        const mathLines: string[] = [];
        i += 1;
        let closed = false;
        while (i < lines.length) {
          if (lines[i].trim() === "$$") {
            closed = true;
            i += 1;
            break;
          }
          mathLines.push(lines[i]);
          i += 1;
        }
        blocks.push({
          type: "math",
          expr: mathLines.join("\n").trim(),
          streamingMath: streaming && !closed,
        });
        continue;
      }
    }

    // Heading (h1-h6)
    const headingMatch = rawLine.match(/^\s*(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (headingMatch) {
      blocks.push({
        type: "heading",
        level: headingMatch[1].length as 1 | 2 | 3 | 4 | 5 | 6,
        text: headingMatch[2],
      });
      i += 1;
      continue;
    }

    // Horizontal rule
    if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(rawLine)) {
      blocks.push({ type: "hr" });
      i += 1;
      continue;
    }

    // Blockquote / GFM Callout Alert
    if (/^\s*>\s?/.test(rawLine)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ""));
        i += 1;
      }
      const alertMatch = quoteLines[0]
        ?.trim()
        .match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]$/i);
      if (alertMatch) {
        const kind = alertMatch[1].toUpperCase() as GfmCalloutKind;
        const innerMd = quoteLines.slice(1).join("\n");
        const innerBlocks =
          depth < 3 && innerMd.trim()
            ? parseBlocks(innerMd, streaming && i >= lines.length, depth + 1)
            : innerMd.trim()
              ? [{ type: "paragraph" as const, text: innerMd }]
              : [];
        blocks.push({ type: "callout", kind, blocks: innerBlocks });
      } else {
        const innerMd = quoteLines.join("\n");
        const innerBlocks =
          depth < 3
            ? parseBlocks(innerMd, streaming && i >= lines.length, depth + 1)
            : [{ type: "paragraph" as const, text: innerMd }];
        blocks.push({ type: "blockquote", blocks: innerBlocks });
      }
      continue;
    }

    // GFM Table
    if (trimmed.includes("|") && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1])) {
      const headers = splitTableRow(rawLine);
      const alignments = parseAlignments(lines[i + 1]);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
        rows.push(splitTableRow(lines[i]));
        i += 1;
      }
      blocks.push({ type: "table", headers, alignments, rows });
      continue;
    }

    // Unordered / Task list (with nested indentation support)
    if (/^\s*[-*+]\s+/.test(rawLine)) {
      const parsed = parseListBlock(lines, i, getIndentWidth(rawLine), false);
      blocks.push(parsed.block);
      i = parsed.nextIdx;
      continue;
    }

    // Ordered list (with nested indentation support)
    if (/^\s*\d+[.)]\s+/.test(rawLine)) {
      const parsed = parseListBlock(lines, i, getIndentWidth(rawLine), true);
      blocks.push(parsed.block);
      i = parsed.nextIdx;
      continue;
    }

    // Paragraph (coalesce contiguous non-special lines)
    const paraLines: string[] = [];
    while (i < lines.length) {
      const cur = lines[i];
      if (!cur.trim()) break;
      if (
        /^\s*(?:`{3,}|~{3,})/.test(cur) ||
        cur.trim() === "$$" ||
        /^\s*#{1,6}\s+/.test(cur) ||
        /^\s*(?:---+|\*\*\*+|___+)\s*$/.test(cur) ||
        /^\s*>\s?/.test(cur) ||
        /^\s*[-*+]\s+/.test(cur) ||
        /^\s*\d+[.)]\s+/.test(cur) ||
        (cur.includes("|") && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1]))
      ) {
        break;
      }
      paraLines.push(cur);
      i += 1;
    }
    blocks.push({ type: "paragraph", text: paraLines.join("\n") });
  }

  return blocks;
}

function FdbUriPill({
  uri,
  label,
  onNavigateUri,
}: {
  uri: string;
  label?: string;
  onNavigateUri?: FdbNavigateHandler;
}) {
  const display = label && label.trim() ? label : formatFdbUriLabel(uri);
  if (!onNavigateUri) {
    return (
      <code className="inline-flex items-center gap-1 rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-subtle)] px-1.5 py-0.5 font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink)]">
        <Link2
          className="h-3 w-3 shrink-0 text-[var(--tone-ink-muted)]"
          strokeWidth={TONE_ICON_STROKE}
          absoluteStrokeWidth
          aria-hidden="true"
        />
        <span>{display}</span>
      </code>
    );
  }
  return (
    <ToneButton
      type="button"
      variant="secondary"
      size="xs"
      onClick={() => onNavigateUri(uri)}
      title={uri}
      className="h-auto max-w-full gap-1 rounded-[var(--tone-radius-sm)] px-1.5 py-0.5 align-baseline font-mono text-[length:var(--tone-text-xs)] font-normal"
    >
      <Link2
        className="h-3 w-3 shrink-0 text-[var(--tone-accent)]"
        strokeWidth={TONE_ICON_STROKE}
        absoluteStrokeWidth
        aria-hidden="true"
      />
      <span className="truncate">{display}</span>
    </ToneButton>
  );
}

// Inline token pattern source (ALWAYS allocate a fresh local RegExp per renderInline call — NEVER share a stateful /g RegExp across recursion!)
// Underscore bold/italic enforces non-word ASCII boundaries so snake_case identifiers like `user_id_list` are never italicized.
// Capture groups 1..14 preserve exact positional compatibility with existing tokenizer regression tests.
const INLINE_TOKEN_SOURCE =
  "(`[^`\\n]+`)|(!?\\[([^\\]]+)\\]\\(([^)\\s]+)\\))|(fdb:\\/\\/[^\\s<>\"'`\\)\\],;]+)|(https?:\\/\\/[^\\s<>\"'`\\)\\]]+)|(\\*\\*([^*\\n]+)\\*\\*|(?<![a-zA-Z0-9_])__([^_\\n]+)__(?![a-zA-Z0-9_]))|(~~([^~\\n]+)~~)|(\\*([^*\\n]+)\\*|(?<![a-zA-Z0-9_])_([^_\\n]+)_(?![a-zA-Z0-9_]))|((?<!\\\\)\\$(?!\\s)(?!\\d+(?:[.,]\\d+)?(?:\\s|$))([^$\\n]+?)(?<!\\s)\\$)|(\\[(\\d{1,3})\\])";

const MAX_INLINE_DEPTH = 6;

interface InlineRenderContext {
  onNavigateUri?: FdbNavigateHandler;
  sourcesByIndex?: ReadonlyMap<number, ToneCitationSource>;
  onCitationClick?: (source: ToneCitationSource) => void;
}

function renderInline(
  text: string,
  ctx: InlineRenderContext,
  keyPrefix = "in",
  depth = 0,
): ReactNode[] {
  if (!text || depth >= MAX_INLINE_DEPTH) {
    return text ? [text] : [];
  }

  const tokenRe = new RegExp(INLINE_TOKEN_SOURCE, "g");
  const nodes: ReactNode[] = [];
  let lastIdx = 0;
  let matchIdx = 0;

  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(text)) !== null) {
    if (match[0].length === 0) {
      tokenRe.lastIndex += 1;
      continue;
    }
    if (match.index > lastIdx) {
      nodes.push(text.slice(lastIdx, match.index));
    }
    const key = `${keyPrefix}-${matchIdx}`;
    matchIdx += 1;

    if (match[1]) {
      // Inline code (if it's a bare fdb:// URI, make it clickable!)
      const codeText = match[1].slice(1, -1);
      if (FDB_URI_RE.test(codeText) && codeText.trim() === codeText) {
        nodes.push(<FdbUriPill key={key} uri={codeText} onNavigateUri={ctx.onNavigateUri} />);
      } else {
        nodes.push(
          <code
            key={key}
            className="rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-subtle)] px-1.5 py-0.5 font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink)]"
          >
            {codeText}
          </code>,
        );
      }
    } else if (match[2]) {
      // Markdown image `![alt](src)` or link `[label](href)`
      const isImage = match[2].startsWith("!");
      const label = match[3];
      const href = match[4];
      if (isImage) {
        if (isSafeImageSrc(href)) {
          nodes.push(
            <span key={key} className="my-2 block">
              <img
                src={href}
                alt={label}
                loading="lazy"
                className="max-h-80 max-w-full rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] object-contain"
              />
            </span>,
          );
        } else {
          nodes.push(label);
        }
      } else if (href.toLowerCase().startsWith("fdb://")) {
        nodes.push(
          <FdbUriPill key={key} uri={href} label={label} onNavigateUri={ctx.onNavigateUri} />,
        );
      } else if (isSafeHref(href)) {
        const isExternal = SAFE_EXTERNAL_URL_RE.test(href);
        nodes.push(
          <a
            key={key}
            href={href}
            target={isExternal ? "_blank" : undefined}
            rel={isExternal ? "noopener noreferrer" : undefined}
            className="inline-flex items-center gap-0.5 text-[var(--tone-accent)] underline decoration-[var(--tone-border-strong)] underline-offset-2 transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)] hover:decoration-[var(--tone-accent)]"
          >
            <span>{label}</span>
            {isExternal && (
              <ExternalLink
                className="h-3 w-3 shrink-0 opacity-75"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
                aria-hidden="true"
              />
            )}
          </a>,
        );
      } else {
        nodes.push(label);
      }
    } else if (match[5]) {
      // Bare fdb:// URI
      const rawUri = match[5].replace(/[.,;:!?)]+$/, "");
      const trailing = match[5].slice(rawUri.length);
      nodes.push(<FdbUriPill key={key} uri={rawUri} onNavigateUri={ctx.onNavigateUri} />);
      if (trailing) nodes.push(trailing);
    } else if (match[6]) {
      // Bare http(s):// URL
      const rawUrl = match[6].replace(/[.,;:!?)]+$/, "");
      const trailing = match[6].slice(rawUrl.length);
      nodes.push(
        <a
          key={key}
          href={rawUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="break-all text-[var(--tone-accent)] underline decoration-[var(--tone-border-strong)] underline-offset-2 transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)] hover:decoration-[var(--tone-accent)]"
        >
          {rawUrl}
        </a>,
      );
      if (trailing) nodes.push(trailing);
    } else if (match[7]) {
      const inner = match[8] ?? match[9] ?? "";
      nodes.push(
        <strong key={key} className="font-semibold text-[var(--tone-ink)]">
          {renderInline(inner, ctx, `${key}b`, depth + 1)}
        </strong>,
      );
    } else if (match[10]) {
      nodes.push(
        <del key={key} className="text-[var(--tone-ink-muted)] line-through">
          {renderInline(match[11], ctx, `${key}s`, depth + 1)}
        </del>,
      );
    } else if (match[12]) {
      const inner = match[13] ?? match[14] ?? "";
      nodes.push(
        <em key={key} className="italic">
          {renderInline(inner, ctx, `${key}i`, depth + 1)}
        </em>,
      );
    } else if (match[15]) {
      // Inline KaTeX MathML (lazy loaded on demand)
      const expr = match[16] ?? "";
      nodes.push(
        <Suspense
          key={key}
          fallback={
            <code className="rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-subtle)] px-1 py-0.5 font-mono text-[length:var(--tone-text-xs)]">
              {expr}
            </code>
          }
        >
          <LazyMathRenderer expr={expr} />
        </Suspense>,
      );
    } else if (match[17]) {
      // Inline citation badge `[1]` linked to ToneSourcesBar
      const num = Number.parseInt(match[18] ?? "", 10);
      const matchedSource = ctx.sourcesByIndex?.get(num);
      if (matchedSource) {
        const handleClick = () => {
          if (ctx.onCitationClick) {
            ctx.onCitationClick(matchedSource);
          } else if (matchedSource.url && ctx.onNavigateUri) {
            ctx.onNavigateUri(matchedSource.url);
          }
        };
        nodes.push(
          <ToneButton
            key={key}
            type="button"
            variant="secondary"
            size="xs"
            onClick={handleClick}
            title={`${matchedSource.title} · ${matchedSource.domain}`}
            aria-label={`Source ${num}: ${matchedSource.title}`}
            className="tone-tabular mx-0.5 h-auto min-w-0 rounded-[var(--tone-radius-sm)] border border-[var(--tone-accent-border)] bg-[var(--tone-accent-soft)] px-1.5 py-0 align-baseline font-mono text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-accent-ink)] hover:border-[var(--tone-accent)] hover:bg-[var(--tone-bg-selected)]"
          >
            {num}
          </ToneButton>,
        );
      } else {
        nodes.push(match[0]);
      }
    }

    lastIdx = tokenRe.lastIndex;
  }

  if (lastIdx < text.length) {
    nodes.push(text.slice(lastIdx));
  }
  return nodes;
}

function renderMultilineInline(
  text: string,
  ctx: InlineRenderContext,
  keyPrefix = "ml",
): ReactNode {
  const lines = text.split("\n");
  if (lines.length === 1) {
    return renderInline(lines[0], ctx, keyPrefix);
  }
  return lines.map((line, idx) => (
    <Fragment key={`${keyPrefix}-l${idx}`}>
      {idx > 0 && <br />}
      {renderInline(line, ctx, `${keyPrefix}-l${idx}`)}
    </Fragment>
  ));
}

function PlainCodeBlockFallback({
  lang,
  code,
  streamingFence,
  locale,
}: {
  lang: string;
  code: string;
  streamingFence?: boolean;
  locale?: "zh" | "en";
}) {
  const isZh = useToneLocale(locale) === "zh";
  const [wrapped, setWrapped] = useState(false);
  const lineCount = code.length === 0 ? 0 : code.split("\n").length;

  return (
    <div className="my-2 overflow-hidden rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)]">
      <div className="flex items-center justify-between gap-2 border-b border-[var(--tone-border)] px-3 py-1.5">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate font-mono text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-secondary)]">
            {lang || "text"}
          </span>
          <span className="font-sans tone-tabular shrink-0 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
            {isZh ? `${lineCount} 行` : `${lineCount} ${lineCount === 1 ? "line" : "lines"}`}
          </span>
          {streamingFence && (
            <span className="tone-shimmer-text text-[length:var(--tone-text-xs)] font-medium">
              {isZh ? "输出中…" : "Streaming…"}
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <ToneButton
            type="button"
            variant={wrapped ? "secondary" : "ghost"}
            size="xs"
            aria-pressed={wrapped}
            aria-label={isZh ? "切换代码自动折行" : "Toggle word wrap"}
            onClick={() => setWrapped((v) => !v)}
            className="h-6 gap-1 px-1.5 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
          >
            <WrapText
              className="h-3 w-3 shrink-0"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
              aria-hidden="true"
            />
            <span>{isZh ? "折行" : "Wrap"}</span>
          </ToneButton>
          <ToneCopyButton
            value={code}
            variant="ghost"
            size="xs"
            label={isZh ? "复制" : "Copy"}
            copiedLabel={isZh ? "已复制" : "Copied"}
            sound={false}
            className="h-6 px-1.5 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
          />
        </div>
      </div>
      <pre
        className={toneCn(
          "tone-scrollbar p-3 font-mono text-[length:var(--tone-text-xs)] leading-[var(--tone-leading-normal)] text-[var(--tone-ink)]",
          wrapped
            ? "overflow-x-hidden whitespace-pre-wrap break-words"
            : "overflow-x-auto whitespace-pre",
        )}
      >
        <code>{code}</code>
      </pre>
    </div>
  );
}

function renderListNode(
  block: ListBlockNode,
  ctx: InlineRenderContext,
  keyPrefix: string,
  healTail: boolean,
): ReactNode {
  const ListTag = block.ordered ? "ol" : "ul";
  return (
    <ListTag
      key={keyPrefix}
      className={toneCn(
        "space-y-1 pl-5 text-[length:var(--tone-text-sm)]",
        block.ordered ? "list-decimal" : "list-disc",
      )}
    >
      {block.items.map((item, itemIdx) => {
        const isLastItem = healTail && itemIdx === block.items.length - 1;
        const itemText =
          isLastItem && !item.children?.length ? healStreamingInline(item.text) : item.text;
        return (
          <li
            key={`${keyPrefix}-li-${itemIdx}`}
            className={toneCn(
              item.checked !== undefined && "list-none -ml-4 flex items-start gap-2",
            )}
          >
            {item.checked !== undefined && (
              <span
                aria-hidden="true"
                className={toneCn(
                  "mt-1 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-[var(--tone-radius-sm)] border text-[length:var(--tone-text-xs)]",
                  item.checked
                    ? "border-[var(--tone-primary)] bg-[var(--tone-primary)] text-[var(--tone-ink-on-primary)]"
                    : "border-[var(--tone-border-strong)] bg-[var(--tone-bg-surface)]",
                )}
              >
                {item.checked ? (
                  <Check
                    className="h-3 w-3"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                    aria-hidden="true"
                  />
                ) : null}
              </span>
            )}
            <span className="min-w-0 flex-1">
              {renderMultilineInline(itemText, ctx, `${keyPrefix}-li-${itemIdx}`)}
              {item.children && item.children.length > 0 && (
                <div className="mt-1 space-y-1">
                  {item.children.map((childList, cIdx) =>
                    renderListNode(
                      childList,
                      ctx,
                      `${keyPrefix}-li-${itemIdx}-c${cIdx}`,
                      isLastItem && cIdx === (item.children?.length ?? 0) - 1,
                    ),
                  )}
                </div>
              )}
            </span>
          </li>
        );
      })}
    </ListTag>
  );
}

function mapCalloutKind(
  kind: GfmCalloutKind,
  isZh: boolean,
): { tone: ToneCalloutTone; title: string } {
  switch (kind) {
    case "TIP":
      return { tone: "success", title: isZh ? "提示" : "Tip" };
    case "IMPORTANT":
      return { tone: "info", title: isZh ? "重要" : "Important" };
    case "WARNING":
      return { tone: "warning", title: isZh ? "注意" : "Warning" };
    case "CAUTION":
      return { tone: "destructive", title: isZh ? "警告" : "Caution" };
    case "NOTE":
    default:
      return { tone: "info", title: isZh ? "说明" : "Note" };
  }
}

interface MarkdownBlockViewProps {
  block: BlockNode;
  blockKey: string;
  healTail: boolean;
  locale?: "zh" | "en";
  ctx: InlineRenderContext;
  onOpenArtifact?: (payload: MarkdownArtifactOpenPayload) => void;
}

const MarkdownBlockView = memo(function MarkdownBlockView({
  block,
  blockKey,
  healTail,
  locale,
  ctx,
  onOpenArtifact,
}: MarkdownBlockViewProps) {
  const isZh = useToneLocale(locale) === "zh";
  const resolvedLocale: "zh" | "en" = isZh ? "zh" : "en";

  switch (block.type) {
    case "heading": {
      const text = healTail ? healStreamingInline(block.text) : block.text;
      const headingClass =
        block.level === 1
          ? "mt-3 text-[length:var(--tone-text-base)] font-semibold tracking-[var(--tone-tracking-heading)] text-[var(--tone-ink)] first:mt-0"
          : block.level === 2
            ? "mt-2.5 text-[length:var(--tone-text-sm)] font-semibold tracking-[var(--tone-tracking-heading)] text-[var(--tone-ink)] first:mt-0"
            : "mt-2 text-[length:var(--tone-text-sm)] font-medium tracking-[var(--tone-tracking-heading)] text-[var(--tone-ink)] first:mt-0";
      if (block.level === 1) {
        return <h1 className={headingClass}>{renderInline(text, ctx, blockKey)}</h1>;
      }
      if (block.level === 2) {
        return <h2 className={headingClass}>{renderInline(text, ctx, blockKey)}</h2>;
      }
      if (block.level === 3) {
        return <h3 className={headingClass}>{renderInline(text, ctx, blockKey)}</h3>;
      }
      if (block.level === 4) {
        return <h4 className={headingClass}>{renderInline(text, ctx, blockKey)}</h4>;
      }
      if (block.level === 5) {
        return <h5 className={headingClass}>{renderInline(text, ctx, blockKey)}</h5>;
      }
      return <h6 className={headingClass}>{renderInline(text, ctx, blockKey)}</h6>;
    }

    case "code": {
      const normalizedLang = block.lang.trim().toLowerCase();
      if (ARTIFACT_LANGS.has(normalizedLang)) {
        return (
          <Suspense
            fallback={
              <PlainCodeBlockFallback
                lang={block.lang}
                code={block.code}
                streamingFence={block.streamingFence}
                locale={resolvedLocale}
              />
            }
          >
            <LazyArtifactCodeBlock
              kind={normalizedLang as "mermaid" | "html" | "svg"}
              code={block.code}
              streamingFence={block.streamingFence}
              locale={resolvedLocale}
              onOpenArtifact={onOpenArtifact}
            />
          </Suspense>
        );
      }

      const needsEnhanced =
        Boolean(normalizedLang && normalizedLang !== "text" && normalizedLang !== "txt") ||
        block.code.split("\n").length > 5 ||
        Boolean(onOpenArtifact);

      if (!needsEnhanced) {
        return (
          <PlainCodeBlockFallback
            lang={block.lang}
            code={block.code}
            streamingFence={block.streamingFence}
            locale={resolvedLocale}
          />
        );
      }

      return (
        <Suspense
          fallback={
            <PlainCodeBlockFallback
              lang={block.lang}
              code={block.code}
              streamingFence={block.streamingFence}
              locale={resolvedLocale}
            />
          }
        >
          <LazyHighlightedCodeBlock
            lang={block.lang}
            code={block.code}
            streamingFence={block.streamingFence}
            locale={resolvedLocale}
            onOpenArtifact={onOpenArtifact}
          />
        </Suspense>
      );
    }

    case "math": {
      if (block.streamingMath || !block.expr) {
        return (
          <pre className="my-2 overflow-x-auto rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] p-3 font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]">
            <code>{block.expr || "…"}</code>
          </pre>
        );
      }
      return (
        <Suspense
          fallback={
            <pre className="my-2 overflow-x-auto rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] p-3 font-mono text-[length:var(--tone-text-xs)]">
              <code>{block.expr}</code>
            </pre>
          }
        >
          <LazyMathRenderer expr={block.expr} display />
        </Suspense>
      );
    }

    case "hr":
      return <hr className="my-3 border-0 border-t border-[var(--tone-border)]" />;

    case "callout": {
      const meta = mapCalloutKind(block.kind, isZh);
      return (
        <ToneCallout tone={meta.tone} title={meta.title} className="my-2">
          <div className="space-y-1.5">
            {block.blocks.map((inner, idx) => (
              <MarkdownBlockView
                key={`${blockKey}-co-${idx}`}
                block={inner}
                blockKey={`${blockKey}-co-${idx}`}
                healTail={healTail && idx === block.blocks.length - 1}
                locale={resolvedLocale}
                ctx={ctx}
                onOpenArtifact={onOpenArtifact}
              />
            ))}
          </div>
        </ToneCallout>
      );
    }

    case "blockquote":
      return (
        <blockquote className="space-y-1.5 border-l-2 border-[var(--tone-border-strong)] pl-3 text-[length:var(--tone-text-sm)] text-[var(--tone-ink-secondary)]">
          {block.blocks.map((inner, idx) => (
            <MarkdownBlockView
              key={`${blockKey}-bq-${idx}`}
              block={inner}
              blockKey={`${blockKey}-bq-${idx}`}
              healTail={healTail && idx === block.blocks.length - 1}
              locale={resolvedLocale}
              ctx={ctx}
              onOpenArtifact={onOpenArtifact}
            />
          ))}
        </blockquote>
      );

    case "list":
      return <>{renderListNode(block, ctx, blockKey, healTail)}</>;

    case "table":
      return (
        <ToneTable
          density="compact"
          wrapperClassName="my-2 rounded-[var(--tone-radius-md)] shadow-none"
          className="text-[length:var(--tone-text-xs)]"
        >
          <ToneTableHeader>
            <ToneTableRow className="hover:bg-transparent">
              {block.headers.map((header, hIdx) => (
                <ToneTableHead
                  key={`${blockKey}-h-${hIdx}`}
                  style={{ textAlign: block.alignments[hIdx] ?? "left" }}
                  className="text-[length:var(--tone-text-xs)] text-[var(--tone-ink)]"
                >
                  {renderInline(header, ctx, `${blockKey}-h-${hIdx}`)}
                </ToneTableHead>
              ))}
            </ToneTableRow>
          </ToneTableHeader>
          <ToneTableBody>
            {block.rows.map((row, rIdx) => (
              <ToneTableRow key={`${blockKey}-r-${rIdx}`}>
                {block.headers.map((_, cIdx) => (
                  <ToneTableCell
                    key={`${blockKey}-r-${rIdx}-c-${cIdx}`}
                    style={{ textAlign: block.alignments[cIdx] ?? "left" }}
                    className="text-[length:var(--tone-text-xs)]"
                  >
                    {renderInline(
                      healTail &&
                        rIdx === block.rows.length - 1 &&
                        cIdx === block.headers.length - 1
                        ? healStreamingInline(row[cIdx] ?? "")
                        : (row[cIdx] ?? ""),
                      ctx,
                      `${blockKey}-r-${rIdx}-c-${cIdx}`,
                    )}
                  </ToneTableCell>
                ))}
              </ToneTableRow>
            ))}
          </ToneTableBody>
        </ToneTable>
      );

    case "paragraph":
    default: {
      const text = healTail ? healStreamingInline(block.text) : block.text;
      return (
        <p className="text-[length:var(--tone-text-sm)] leading-[var(--tone-leading-normal)]">
          {renderMultilineInline(text, ctx, blockKey)}
        </p>
      );
    }
  }
});

/**
 * Splits a streaming markdown document into a stable committed prefix (split on blank-line
 * boundaries outside fenced code blocks) and an active tail segment so previously finalized
 * blocks stay memoized during high-frequency SSE token streaming.
 */
function splitStreamingSegments(markdown: string): { committed: string; tail: string } {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  let inMath = false;
  let lastSafeSplitLine = -1;

  for (let i = 0; i < lines.length - 1; i += 1) {
    const raw = lines[i];
    const trimmed = raw.trim();

    if (!inMath) {
      if (!inFence) {
        const openMatch = raw.match(/^\s*(`{3,}|~{3,})([^\s`~]*)\s*$/);
        if (openMatch) {
          inFence = true;
          fenceChar = openMatch[1][0];
          fenceLen = openMatch[1].length;
          continue;
        }
      } else {
        const closeRe = new RegExp(`^\\s*${fenceChar}{${fenceLen},}\\s*$`);
        if (closeRe.test(raw)) {
          inFence = false;
          fenceChar = "";
          fenceLen = 0;
          continue;
        }
      }
    }

    if (!inFence && trimmed === "$$") {
      inMath = !inMath;
      continue;
    }

    if (!inFence && !inMath && trimmed === "") {
      lastSafeSplitLine = i;
    }
  }

  if (lastSafeSplitLine < 0) {
    return { committed: "", tail: markdown };
  }
  return {
    committed: lines.slice(0, lastSafeSplitLine).join("\n"),
    tail: lines.slice(lastSafeSplitLine + 1).join("\n"),
  };
}

const CommittedMarkdownBlocks = memo(function CommittedMarkdownBlocks({
  committed,
  locale,
  ctx,
  onOpenArtifact,
}: {
  committed: string;
  locale?: "zh" | "en";
  ctx: InlineRenderContext;
  onOpenArtifact?: (payload: MarkdownArtifactOpenPayload) => void;
}) {
  const blocks = useMemo(() => (committed ? parseBlocks(committed, false) : []), [committed]);
  if (blocks.length === 0) return null;
  return (
    <>
      {blocks.map((block, idx) => (
        <MarkdownBlockView
          key={`c-${idx}`}
          block={block}
          blockKey={`c-${idx}`}
          healTail={false}
          locale={locale}
          ctx={ctx}
          onOpenArtifact={onOpenArtifact}
        />
      ))}
    </>
  );
});

export const SafeMarkdown = memo(function SafeMarkdown({
  content,
  onNavigateUri,
  locale,
  className,
  compact = false,
  streaming = false,
  sources,
  onCitationClick,
  onOpenArtifact,
}: SafeMarkdownProps) {
  const sourcesByIndex = useMemo(() => {
    if (!sources || sources.length === 0) return undefined;
    const map = new Map<number, ToneCitationSource>();
    for (const s of sources) {
      map.set(s.index, s);
    }
    return map;
  }, [sources]);

  const inlineCtx = useMemo<InlineRenderContext>(
    () => ({
      onNavigateUri,
      sourcesByIndex,
      onCitationClick,
    }),
    [onCitationClick, onNavigateUri, sourcesByIndex],
  );

  const { committed, tail } = useMemo(() => {
    if (!content) return { committed: "", tail: "" };
    if (!streaming) return { committed: content, tail: "" };
    return splitStreamingSegments(content);
  }, [content, streaming]);

  const tailBlocks = useMemo(() => (tail ? parseBlocks(tail, streaming) : []), [streaming, tail]);

  if (!content) return null;

  return (
    <ToneProse
      size={compact ? "sm" : "base"}
      measure={false}
      className={toneCn(
        "tn-prose-cjk min-w-0 text-[length:var(--tone-text-sm)] text-[var(--tone-ink)]",
        compact ? "space-y-1.5" : "space-y-2.5",
        className,
      )}
    >
      {committed && (
        <CommittedMarkdownBlocks
          committed={committed}
          locale={locale}
          ctx={inlineCtx}
          onOpenArtifact={onOpenArtifact}
        />
      )}
      {tailBlocks.map((block, idx) => (
        <MarkdownBlockView
          key={`t-${idx}`}
          block={block}
          blockKey={`t-${idx}`}
          healTail={streaming && idx === tailBlocks.length - 1}
          locale={locale}
          ctx={inlineCtx}
          onOpenArtifact={onOpenArtifact}
        />
      ))}
    </ToneProse>
  );
});
