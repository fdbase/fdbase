"use client";

/* @tone-ui-primitive */

import { ToneCitationChip } from "@/components/tone/citation-chip";
import { ToneCopyButton } from "@/components/ui/copy-button";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { toneCn } from "@/lib/tone-cn";
import {
  isToneZhLocale,
  sanitizeToneSafeHref,
  type ToneLocale,
  triggerToneSound,
} from "@/lib/tone-format";
import { triggerToneHaptic, useToneLocale } from "@/lib/tone-runtime";
import { ExternalLink, Link2 } from "lucide-react";
import * as React from "react";

export interface ToneStreamCitation {
  id: string;
  index: number;
  title: string;
  domain: string;
  url?: string;
  excerpt: string;
  confidence?: number;
  publishedAt?: string;
}

export interface ToneStreamMarkdownArtifactPayload {
  kind: "code" | "diff" | "mermaid" | "html" | "svg";
  language: string;
  content: string;
  title?: string;
}

export interface ToneStreamMarkdownProps {
  /** Markdown content string */
  children?: string;
  /** Alternative prop alias for markdown string content */
  content?: string;
  /** Render mode: `"streaming"` enables incomplete syntax healing (default), `"static"` renders verbatim */
  mode?: "streaming" | "static";
  /** True while tokens are actively arriving; displays optional streaming caret */
  isAnimating?: boolean;
  /** Optional caret indicator shown while `isAnimating` is true */
  caret?: "block" | "circle" | boolean;
  /** Heal unclosed markdown delimiters during streaming (default `true`) */
  parseIncompleteMarkdown?: boolean;
  /** Show copy/action controls on fenced code blocks (default `true`) */
  controls?: boolean;
  /** Max scroll height in px for fenced code blocks (default `360`) */
  codeBlockMaxHeight?: number;
  /** Max scroll height in px for tables (default `280`) */
  tableMaxHeight?: number;
  /** Show line numbers in fenced code blocks (default `false`) */
  lineNumbers?: boolean;
  /** Typography scale: `"sm"` for chat & side panels (default), `"base"` for longform */
  size?: "sm" | "base";
  /** Optional inline citation sources; renders `[1]` / `[^1]` markers as interactive hover-card badges */
  citations?: ReadonlyArray<ToneStreamCitation>;
  /** Called when the user clicks an inline citation chip */
  onSelectCitation?: (source: ToneStreamCitation) => void;
  /** Optional handler for internal URIs (such as `fdb://...`) */
  onNavigateUri?: (uri: string) => void;
  /** Optional handler to open a fenced block inside `ToneArtifactCanvas` */
  onOpenArtifact?: (payload: ToneStreamMarkdownArtifactPayload) => void;
  locale?: ToneLocale;
  className?: string;
}

/**
 * Heals unclosed inline and block markdown delimiters at the tail of an active stream
 * so bold, inline code, links, and code fences render smoothly with zero flicker.
 */
export function healIncompleteStreamMarkdown(raw: string): string {
  if (!raw) return raw;

  const lines = raw.split("\n");
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;

  for (const line of lines) {
    const trimmed = line.trimStart();
    if (!fenceChar) {
      const openMatch = trimmed.match(/^(`{3,}|~{3,})/);
      if (openMatch) {
        fenceChar = openMatch[1]![0] as "`" | "~";
        fenceLen = openMatch[1]!.length;
      }
    } else {
      const closeRe = new RegExp(`^${fenceChar}{${fenceLen},}\\s*$`);
      if (closeRe.test(trimmed)) {
        fenceChar = null;
        fenceLen = 0;
      }
    }
  }

  if (fenceChar) {
    return `${raw}\n${fenceChar.repeat(fenceLen)}`;
  }

  // Heal dangling inline syntax only on the final paragraph line
  let out = raw.replace(/(!?\[[^\]\n]+\])\([^)\s\n]*$/, "$1");

  const tickCount = (out.match(/(?<!\\)`/g) ?? []).length;
  if (tickCount % 2 === 1) {
    out += "`";
  }

  const masked = out.replace(/`[^`\n]*`/g, (m) => " ".repeat(m.length));
  const boldCount = (masked.match(/\*\*/g) ?? []).length;
  if (boldCount % 2 === 1) {
    out += "**";
  }

  const strikeCount = (masked.match(/~~/g) ?? []).length;
  if (strikeCount % 2 === 1) {
    out += "~~";
  }

  const withoutBold = masked.replace(/\*\*/g, "");
  const singleStarCount = (withoutBold.match(/(?<!\\)\*/g) ?? []).length;
  if (singleStarCount % 2 === 1 && !/\*\s*$/.test(withoutBold)) {
    out += "*";
  }

  return out;
}

interface StreamListItem {
  text: string;
  checked?: boolean;
}

type StreamBlock =
  | { type: "heading"; level: 1 | 2 | 3 | 4 | 5 | 6; text: string }
  | { type: "code"; lang: string; code: string }
  | { type: "hr" }
  | { type: "blockquote"; lines: string[] }
  | { type: "list"; ordered: boolean; items: StreamListItem[] }
  | {
      type: "table";
      headers: string[];
      alignments: Array<"left" | "center" | "right">;
      rows: string[][];
    }
  | { type: "paragraph"; text: string };

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  const cells: string[] = [];
  let cur = "";
  let escaped = false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === "|") {
      cells.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("|") || !trimmed.includes("-")) return false;
  return splitTableRow(trimmed).every((cell) => /^:?-{3,}:?$/.test(cell));
}

function parseTableAlignments(line: string): Array<"left" | "center" | "right"> {
  return splitTableRow(line).map((cell) => {
    const starts = cell.startsWith(":");
    const ends = cell.endsWith(":");
    if (starts && ends) return "center";
    if (ends) return "right";
    return "left";
  });
}

function parseMarkdownBlocks(markdown: string): StreamBlock[] {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const blocks: StreamBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // Fenced code block
    const fenceMatch = line.trimStart().match(/^(`{3,}|~{3,})\s*([^\s`~]*)?/);
    if (fenceMatch) {
      const fence = fenceMatch[1]!;
      const lang = (fenceMatch[2] ?? "").trim();
      const closeRe = new RegExp(`^${fence[0]}{${fence.length},}\\s*$`);
      i += 1;
      const codeLines: string[] = [];
      while (i < lines.length && !closeRe.test(lines[i]!.trimStart())) {
        codeLines.push(lines[i]!);
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push({ type: "code", lang, code: codeLines.join("\n") });
      continue;
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      blocks.push({ type: "hr" });
      i += 1;
      continue;
    }

    // Heading
    const headingMatch = line.match(/^(#{1,6})\s+(.+?)\s*#*$/);
    if (headingMatch) {
      blocks.push({
        type: "heading",
        level: headingMatch[1]!.length as 1 | 2 | 3 | 4 | 5 | 6,
        text: headingMatch[2]!,
      });
      i += 1;
      continue;
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const bqLines: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i]!)) {
        bqLines.push(lines[i]!.replace(/^\s*>\s?/, ""));
        i += 1;
      }
      blocks.push({ type: "blockquote", lines: bqLines });
      continue;
    }

    // GFM Table
    if (trimmed.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1]!)) {
      const headers = splitTableRow(line);
      const alignments = parseTableAlignments(lines[i + 1]!);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length) {
        const rowLine = lines[i]!;
        if (!rowLine.trim() || !rowLine.includes("|")) break;
        rows.push(splitTableRow(rowLine));
        i += 1;
      }
      blocks.push({ type: "table", headers, alignments, rows });
      continue;
    }

    // Lists (unordered / ordered / task)
    const ulMatch = line.match(/^\s*[-*+]\s+(.*)$/);
    const olMatch = line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (ulMatch || olMatch) {
      const ordered = Boolean(olMatch);
      const itemRe = ordered ? /^\s*\d+[.)]\s+(.*)$/ : /^\s*[-*+]\s+(.*)$/;
      const items: StreamListItem[] = [];
      while (i < lines.length) {
        const m = lines[i]!.match(itemRe);
        if (!m) break;
        let text = m[1] ?? "";
        let checked: boolean | undefined;
        const taskMatch = text.match(/^\[([ xX])\]\s+(.*)$/);
        if (taskMatch) {
          checked = taskMatch[1]!.toLowerCase() === "x";
          text = taskMatch[2] ?? "";
        }
        items.push({ text, checked });
        i += 1;
      }
      blocks.push({ type: "list", ordered, items });
      continue;
    }

    // Paragraph (collect consecutive plain lines)
    const paraLines: string[] = [line];
    i += 1;
    while (i < lines.length) {
      const next = lines[i]!;
      const nextTrim = next.trim();
      if (
        !nextTrim ||
        /^(`{3,}|~{3,})/.test(next.trimStart()) ||
        /^#{1,6}\s+/.test(next) ||
        /^\s*>\s?/.test(next) ||
        /^\s*([-*+]|\d+[.)])\s+/.test(next) ||
        /^(-{3,}|\*{3,}|_{3,})$/.test(nextTrim) ||
        (nextTrim.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1]!))
      ) {
        break;
      }
      paraLines.push(next);
      i += 1;
    }
    blocks.push({ type: "paragraph", text: paraLines.join("\n") });
  }

  return blocks;
}

const STREAM_INLINE_TOKEN_SOURCE =
  "(`[^`\\n]+`)|(\\[([^\\]]+)\\]\\(([^)\\s]+)\\))|(fdb:\\/\\/[^\\s<>\"'`\\)\\],;]+)|(\\*\\*([^*\\n]+)\\*\\*)|(~~([^~\\n]+)~~)|(\\*([^*\\n]+)\\*)|(\\[\\^?(\\d{1,3})\\])";

interface InlineCtx {
  citationMap: ReadonlyMap<number, ToneStreamCitation>;
  onSelectCitation?: (source: ToneStreamCitation) => void;
  onNavigateUri?: (uri: string) => void;
  locale: ToneLocale;
}

function renderInlineNodes(
  text: string,
  ctx: InlineCtx,
  keyPrefix = "sm",
  depth = 0,
): React.ReactNode[] {
  if (!text || depth > 5) return text ? [text] : [];

  const re = new RegExp(STREAM_INLINE_TOKEN_SOURCE, "g");
  const out: React.ReactNode[] = [];
  let lastIdx = 0;
  let match: RegExpExecArray | null = null;
  let seq = 0;

  while ((match = re.exec(text)) !== null) {
    if (match.index > lastIdx) {
      out.push(text.slice(lastIdx, match.index));
    }

    const key = `${keyPrefix}-${seq}`;
    seq += 1;

    if (match[1]) {
      // Inline code
      out.push(
        <code key={key} data-streamdown="inline-code">
          {match[1].slice(1, -1)}
        </code>,
      );
    } else if (match[2]) {
      // Markdown link [label](href)
      const label = match[3] ?? "";
      const rawHref = match[4] ?? "";
      if (rawHref.toLowerCase().startsWith("fdb://") && ctx.onNavigateUri) {
        out.push(
          <button
            key={key}
            type="button"
            data-streamdown="link"
            onClick={() => ctx.onNavigateUri?.(rawHref)}
            className="tone-focus inline-flex cursor-pointer items-center gap-1 align-baseline font-medium text-[var(--tone-accent-ink)] underline decoration-[var(--tone-border-strong)] underline-offset-[3px] transition-colors duration-[var(--tone-dur-micro)] hover:decoration-[var(--tone-accent-ink)]"
          >
            <Link2 size={12} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            <span>{label}</span>
          </button>,
        );
      } else {
        const safeHref = sanitizeToneSafeHref(rawHref);
        if (safeHref) {
          out.push(
            <a
              key={key}
              href={safeHref}
              target={safeHref.startsWith("#") ? undefined : "_blank"}
              rel={safeHref.startsWith("#") ? undefined : "noreferrer noopener"}
              data-streamdown="link"
            >
              {renderInlineNodes(label, ctx, `${key}-a`, depth + 1)}
            </a>,
          );
        } else {
          out.push(label);
        }
      }
    } else if (match[5]) {
      // Bare fdb:// URI
      const uri = match[5];
      if (ctx.onNavigateUri) {
        out.push(
          <button
            key={key}
            type="button"
            data-streamdown="link"
            onClick={() => ctx.onNavigateUri?.(uri)}
            className="tone-focus inline-flex cursor-pointer items-center gap-1 align-baseline font-mono text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-accent-ink)] underline decoration-[var(--tone-border-strong)] underline-offset-[3px] transition-colors duration-[var(--tone-dur-micro)] hover:decoration-[var(--tone-accent-ink)]"
          >
            <Link2 size={12} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            <span>{uri}</span>
          </button>,
        );
      } else {
        out.push(uri);
      }
    } else if (match[6]) {
      out.push(
        <strong key={key} className="font-semibold text-[var(--tone-ink)]">
          {renderInlineNodes(match[7] ?? "", ctx, `${key}-b`, depth + 1)}
        </strong>,
      );
    } else if (match[8]) {
      out.push(
        <del key={key} className="text-[var(--tone-ink-muted)]">
          {renderInlineNodes(match[9] ?? "", ctx, `${key}-d`, depth + 1)}
        </del>,
      );
    } else if (match[10]) {
      out.push(
        <em key={key} className="italic">
          {renderInlineNodes(match[11] ?? "", ctx, `${key}-i`, depth + 1)}
        </em>,
      );
    } else if (match[12]) {
      const idxNum = Number.parseInt(match[13] ?? "", 10);
      const source = ctx.citationMap.get(idxNum);
      if (source) {
        out.push(
          <ToneCitationChip
            key={`${key}-${source.id}`}
            source={source}
            onSelect={(src) => {
              triggerToneHaptic("selection");
              triggerToneSound("tick");
              ctx.onSelectCitation?.(src);
            }}
            locale={ctx.locale}
          />,
        );
      } else {
        out.push(match[0]);
      }
    }

    lastIdx = re.lastIndex;
  }

  if (lastIdx < text.length) {
    out.push(text.slice(lastIdx));
  }
  return out;
}

function resolveArtifactKind(lang: string): ToneStreamMarkdownArtifactPayload["kind"] {
  const norm = lang.toLowerCase();
  if (norm === "diff" || norm === "patch") return "diff";
  if (norm === "mermaid") return "mermaid";
  if (norm === "html") return "html";
  if (norm === "svg") return "svg";
  return "code";
}

export function ToneStreamMarkdown({
  children,
  content,
  mode = "streaming",
  isAnimating = false,
  caret,
  parseIncompleteMarkdown = true,
  controls = true,
  codeBlockMaxHeight = 360,
  tableMaxHeight = 280,
  lineNumbers = false,
  size = "sm",
  citations,
  onSelectCitation,
  onNavigateUri,
  onOpenArtifact,
  locale,
  className = "",
}: ToneStreamMarkdownProps) {
  const activeLocale = useToneLocale(locale);
  const isZh = isToneZhLocale(activeLocale);
  const rawMarkdown = children ?? content ?? "";

  const effectiveMarkdown = React.useMemo(() => {
    if (parseIncompleteMarkdown && (mode === "streaming" || isAnimating)) {
      return healIncompleteStreamMarkdown(rawMarkdown);
    }
    return rawMarkdown;
  }, [rawMarkdown, parseIncompleteMarkdown, mode, isAnimating]);

  const blocks = React.useMemo(() => parseMarkdownBlocks(effectiveMarkdown), [effectiveMarkdown]);

  const citationMap = React.useMemo(() => {
    const map = new Map<number, ToneStreamCitation>();
    if (citations) {
      for (const src of citations) {
        map.set(src.index, src);
      }
    }
    return map;
  }, [citations]);

  const inlineCtx = React.useMemo<InlineCtx>(
    () => ({
      citationMap,
      onSelectCitation,
      onNavigateUri,
      locale: activeLocale,
    }),
    [citationMap, onSelectCitation, onNavigateUri, activeLocale],
  );

  const showCaret = isAnimating && caret !== false;

  const renderHeading = (
    level: 1 | 2 | 3 | 4 | 5 | 6,
    text: string,
    key: string,
  ): React.ReactNode => {
    const nodes = renderInlineNodes(text, inlineCtx, key);
    const headingClasses: Record<1 | 2 | 3 | 4 | 5 | 6, string> = {
      1: "mt-4 mb-2 text-[length:var(--tone-text-xl)] font-semibold tracking-[var(--tone-tracking-heading)] text-[var(--tone-ink)]",
      2: "mt-3.5 mb-1.5 text-[length:var(--tone-text-lg)] font-semibold tracking-[var(--tone-tracking-heading)] text-[var(--tone-ink)]",
      3: "mt-3 mb-1 text-[length:var(--tone-text-base)] font-semibold text-[var(--tone-ink)]",
      4: "mt-2.5 mb-1 text-[length:var(--tone-text-caption)] font-semibold text-[var(--tone-ink)]",
      5: "mt-2 mb-1 text-[length:var(--tone-text-caption)] font-semibold text-[var(--tone-ink-secondary)]",
      6: "mt-2 mb-1 text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink-muted)]",
    };
    return React.createElement(`h${level}`, { key, className: headingClasses[level] }, nodes);
  };

  return (
    <div
      data-slot="tone-stream-markdown"
      data-tone-stream-markdown="true"
      data-streaming={isAnimating ? "true" : "false"}
      style={{
        fontSize: size === "sm" ? "var(--tone-text-caption)" : "var(--tone-text-base)",
      }}
      className={toneCn(
        "tone-prose min-w-0 max-w-none space-y-2.5 leading-[1.65] text-[var(--tone-ink)]",
        "[&_[data-streamdown=link]]:font-medium [&_[data-streamdown=link]]:text-[var(--tone-accent-ink)] [&_[data-streamdown=link]]:underline [&_[data-streamdown=link]]:decoration-[var(--tone-border-strong)] [&_[data-streamdown=link]]:underline-offset-[3px] [&_[data-streamdown=link]]:transition-colors [&_[data-streamdown=link]]:duration-[var(--tone-dur-micro)] [&_[data-streamdown=link]:hover]:decoration-[var(--tone-accent-ink)]",
        "[&_[data-streamdown=inline-code]]:rounded-[var(--tone-radius-sm)] [&_[data-streamdown=inline-code]]:border [&_[data-streamdown=inline-code]]:border-[var(--tone-border)] [&_[data-streamdown=inline-code]]:bg-[var(--tone-bg-subtle)] [&_[data-streamdown=inline-code]]:px-1.5 [&_[data-streamdown=inline-code]]:py-0.5 [&_[data-streamdown=inline-code]]:font-mono [&_[data-streamdown=inline-code]]:text-[0.86em] [&_[data-streamdown=inline-code]]:text-[var(--tone-ink)]",
        "[&_table]:m-0 [&_table]:w-full [&_table]:border-collapse [&_th]:border-b [&_th]:border-[var(--tone-border)] [&_th]:bg-[var(--tone-bg-subtle)] [&_th]:px-3 [&_th]:py-2 [&_th]:text-start [&_th]:text-[length:var(--tone-text-sm)] [&_th]:font-semibold [&_th]:text-[var(--tone-ink-secondary)] [&_td]:border-b [&_td]:border-[var(--tone-border-subtle)] [&_td]:px-3 [&_td]:py-2 [&_td]:text-[length:var(--tone-text-caption)]",
        className,
      )}
    >
      {blocks.map((block, idx) => {
        const key = `blk-${idx}`;
        const isLast = idx === blocks.length - 1;

        if (block.type === "heading") {
          return renderHeading(block.level, block.text, key);
        }

        if (block.type === "hr") {
          return <hr key={key} className="my-4 border-0 border-t border-[var(--tone-border)]" />;
        }

        if (block.type === "blockquote") {
          return (
            <blockquote
              key={key}
              className="my-3 border-s-2 border-[var(--tone-border-strong)] ps-3.5 text-[var(--tone-ink-secondary)]"
            >
              {block.lines.map((line, lIdx) => (
                <p key={`${key}-q-${lIdx}`} className="my-1">
                  {renderInlineNodes(line, inlineCtx, `${key}-q-${lIdx}`)}
                </p>
              ))}
            </blockquote>
          );
        }

        if (block.type === "list") {
          const Tag = block.ordered ? "ol" : "ul";
          return (
            <Tag
              key={key}
              className={toneCn(
                "my-2 space-y-1 ps-5",
                block.ordered ? "list-decimal" : "list-disc",
              )}
            >
              {block.items.map((item, lIdx) => (
                <li key={`${key}-li-${lIdx}`} className="text-[var(--tone-ink)]">
                  {item.checked !== undefined ? (
                    <span className="inline-flex items-start gap-2">
                      <input
                        type="checkbox"
                        checked={item.checked}
                        readOnly
                        aria-label={item.text}
                        className="mt-1 h-3.5 w-3.5 rounded-[var(--tone-radius-sm)] border-[var(--tone-border-strong)] accent-[var(--tone-accent)]"
                      />
                      <span>{renderInlineNodes(item.text, inlineCtx, `${key}-li-${lIdx}`)}</span>
                    </span>
                  ) : (
                    renderInlineNodes(item.text, inlineCtx, `${key}-li-${lIdx}`)
                  )}
                </li>
              ))}
            </Tag>
          );
        }

        if (block.type === "table") {
          return (
            <figure
              key={key}
              data-streamdown="table-wrapper"
              className="my-3 overflow-hidden rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)]"
            >
              <div style={{ maxHeight: tableMaxHeight }} className="tone-scrollbar overflow-auto">
                <table>
                  <thead>
                    <tr>
                      {block.headers.map((header, hIdx) => (
                        <th
                          key={`${key}-th-${hIdx}`}
                          style={{ textAlign: block.alignments[hIdx] ?? "left" }}
                        >
                          {renderInlineNodes(header, inlineCtx, `${key}-th-${hIdx}`)}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {block.rows.map((row, rIdx) => (
                      <tr key={`${key}-tr-${rIdx}`}>
                        {block.headers.map((_, cIdx) => (
                          <td
                            key={`${key}-td-${rIdx}-${cIdx}`}
                            style={{ textAlign: block.alignments[cIdx] ?? "left" }}
                          >
                            {renderInlineNodes(
                              row[cIdx] ?? "",
                              inlineCtx,
                              `${key}-td-${rIdx}-${cIdx}`,
                            )}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </figure>
          );
        }

        if (block.type === "code") {
          const codeLines = block.code.split("\n");
          return (
            <figure
              key={key}
              data-streamdown="code-block"
              className="my-3 overflow-hidden rounded-[var(--tone-radius-xl)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)]"
            >
              <div
                data-streamdown="code-block-header"
                className="flex h-9 items-center justify-between gap-2 border-b border-[var(--tone-border-subtle)] px-3.5 text-[var(--tone-ink-muted)]"
              >
                <span
                  style={{ fontFamily: "var(--tone-font-mono)", fontSize: "var(--tone-text-sm)" }}
                  className="truncate font-medium"
                >
                  {block.lang || (isZh ? "代码" : "text")}
                </span>
                {controls && (
                  <div data-streamdown="code-block-actions" className="flex items-center gap-1">
                    {onOpenArtifact && (
                      <button
                        type="button"
                        onClick={() =>
                          onOpenArtifact({
                            kind: resolveArtifactKind(block.lang),
                            language: block.lang || "text",
                            content: block.code,
                            title: block.lang ? `${block.lang.toUpperCase()} Artifact` : undefined,
                          })
                        }
                        aria-label={isZh ? "在画布中打开" : "Open in canvas"}
                        className="tone-focus tone-touch-target inline-flex cursor-pointer items-center gap-1 rounded-[var(--tone-radius-sm)] px-2 py-1 text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)] transition-colors duration-[var(--tone-dur-micro)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
                      >
                        <ExternalLink
                          size={12}
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                        <span>{isZh ? "画布" : "Canvas"}</span>
                      </button>
                    )}
                    <ToneCopyButton
                      value={block.code}
                      label={isZh ? "复制" : "Copy"}
                      copiedLabel={isZh ? "已复制" : "Copied"}
                      variant="ghost"
                      size="sm"
                    />
                  </div>
                )}
              </div>
              <div
                data-streamdown="code-block-body"
                style={{ maxHeight: codeBlockMaxHeight }}
                className="tone-scrollbar overflow-auto bg-[var(--tone-bg-surface)] p-3.5 text-[length:var(--tone-text-sm)]"
              >
                <pre
                  style={{ fontFamily: "var(--tone-font-mono)" }}
                  className="m-0 text-[var(--tone-ink)]"
                >
                  {lineNumbers ? (
                    <code className="grid gap-0.5">
                      {codeLines.map((cl, cIdx) => (
                        <span key={`${key}-cl-${cIdx}`} className="flex gap-3">
                          <span className="tone-tabular w-7 shrink-0 text-end text-[var(--tone-ink-muted)] select-none">
                            {cIdx + 1}
                          </span>
                          <span className="whitespace-pre">{cl}</span>
                        </span>
                      ))}
                    </code>
                  ) : (
                    <code className="whitespace-pre">{block.code}</code>
                  )}
                </pre>
              </div>
            </figure>
          );
        }

        // Paragraph
        const paraLines = block.text.split("\n");
        return (
          <p key={key} className="my-0 text-[var(--tone-ink)]">
            {paraLines.map((pl, pIdx) => (
              <React.Fragment key={`${key}-p-${pIdx}`}>
                {pIdx > 0 && <br />}
                {renderInlineNodes(pl, inlineCtx, `${key}-p-${pIdx}`)}
              </React.Fragment>
            ))}
            {isLast && showCaret && (
              <span
                aria-hidden="true"
                data-caret={caret === "circle" ? "circle" : "block"}
                className={toneCn(
                  "tone-stream-caret ms-1 inline-block align-baseline",
                  caret === "circle" && "h-2 w-2 rounded-full",
                )}
              />
            )}
          </p>
        );
      })}

      {blocks.length === 0 && showCaret && (
        <span aria-hidden="true" className="tone-stream-caret inline-block align-baseline" />
      )}
    </div>
  );
}
