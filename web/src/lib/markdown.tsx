import { Check, ExternalLink, Link2, WrapText } from "lucide-react";
import { Fragment, memo, useMemo, useState, type ReactNode } from "react";

import { ToneButton } from "@/components/ui/button";
import { ToneCopyButton } from "@/components/ui/copy-button";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import {
  ToneTable,
  ToneTableBody,
  ToneTableCell,
  ToneTableHead,
  ToneTableHeader,
  ToneTableRow,
} from "@/components/ui/table";
import { type FdbNavigateHandler, formatFdbUriLabel } from "@/lib/navigation";
import { toneCn } from "@/lib/tone-cn";
import { useToneLocale } from "@/lib/tone-runtime";

export interface SafeMarkdownProps {
  content: string;
  onNavigateUri?: FdbNavigateHandler;
  locale?: "zh" | "en";
  className?: string;
  compact?: boolean;
}

type BlockNode =
  | { type: "heading"; level: 1 | 2 | 3 | 4 | 5 | 6; text: string }
  | { type: "code"; lang: string; code: string }
  | { type: "hr" }
  | { type: "blockquote"; lines: string[] }
  | {
      type: "list";
      ordered: boolean;
      items: Array<{ text: string; checked?: boolean }>;
    }
  | {
      type: "table";
      headers: string[];
      alignments: Array<"left" | "center" | "right">;
      rows: string[][];
    }
  | { type: "paragraph"; text: string };

const SAFE_EXTERNAL_URL_RE = /^(https?:\/\/|mailto:)/i;
const FDB_URI_RE = /^fdb:\/\/[^\s<>"'`)\]]+/i;

function isSafeHref(href: string): boolean {
  const trimmed = href.trim();
  if (!trimmed) return false;
  if (trimmed.toLowerCase().startsWith("fdb://")) return true;
  if (SAFE_EXTERNAL_URL_RE.test(trimmed)) return true;
  if (trimmed.startsWith("/") || trimmed.startsWith("#")) return true;
  return false;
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

function parseBlocks(markdown: string): BlockNode[] {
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
      while (i < lines.length && !closeRe.test(lines[i])) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push({ type: "code", lang, code: codeLines.join("\n") });
      continue;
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

    // Blockquote
    if (/^\s*>\s?/.test(rawLine)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ""));
        i += 1;
      }
      blocks.push({ type: "blockquote", lines: quoteLines });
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

    // Unordered / Task list
    if (/^\s*[-*+]\s+/.test(rawLine)) {
      const items: Array<{ text: string; checked?: boolean }> = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        const body = lines[i].replace(/^\s*[-*+]\s+/, "");
        const taskMatch = body.match(/^\[([ xX])\]\s+(.*)$/);
        if (taskMatch) {
          items.push({
            checked: taskMatch[1].toLowerCase() === "x",
            text: taskMatch[2],
          });
        } else {
          items.push({ text: body });
        }
        i += 1;
      }
      blocks.push({ type: "list", ordered: false, items });
      continue;
    }

    // Ordered list
    if (/^\s*\d+[.)]\s+/.test(rawLine)) {
      const items: Array<{ text: string; checked?: boolean }> = [];
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
        items.push({ text: lines[i].replace(/^\s*\d+[.)]\s+/, "") });
        i += 1;
      }
      blocks.push({ type: "list", ordered: true, items });
      continue;
    }

    // Paragraph (coalesce contiguous non-special lines)
    const paraLines: string[] = [];
    while (i < lines.length) {
      const cur = lines[i];
      if (!cur.trim()) break;
      if (
        /^\s*(?:`{3,}|~{3,})/.test(cur) ||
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
const INLINE_TOKEN_SOURCE =
  "(`[^`\\n]+`)|(\\[([^\\]]+)\\]\\(([^)\\s]+)\\))|(fdb:\\/\\/[^\\s<>\"'`\\)\\],;]+)|(https?:\\/\\/[^\\s<>\"'`\\)\\]]+)|(\\*\\*([^*\\n]+)\\*\\*|(?<![a-zA-Z0-9_])__([^_\\n]+)__(?![a-zA-Z0-9_]))|(~~([^~\\n]+)~~)|(\\*([^*\\n]+)\\*|(?<![a-zA-Z0-9_])_([^_\\n]+)_(?![a-zA-Z0-9_]))";

const MAX_INLINE_DEPTH = 6;

function renderInline(
  text: string,
  onNavigateUri?: FdbNavigateHandler,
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
        nodes.push(<FdbUriPill key={key} uri={codeText} onNavigateUri={onNavigateUri} />);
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
      // Markdown link [label](href)
      const label = match[3];
      const href = match[4];
      if (href.toLowerCase().startsWith("fdb://")) {
        nodes.push(<FdbUriPill key={key} uri={href} label={label} onNavigateUri={onNavigateUri} />);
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
      nodes.push(<FdbUriPill key={key} uri={rawUri} onNavigateUri={onNavigateUri} />);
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
          {renderInline(inner, onNavigateUri, `${key}b`, depth + 1)}
        </strong>,
      );
    } else if (match[10]) {
      nodes.push(
        <del key={key} className="text-[var(--tone-ink-muted)] line-through">
          {renderInline(match[11], onNavigateUri, `${key}s`, depth + 1)}
        </del>,
      );
    } else if (match[12]) {
      const inner = match[13] ?? match[14] ?? "";
      nodes.push(
        <em key={key} className="italic">
          {renderInline(inner, onNavigateUri, `${key}i`, depth + 1)}
        </em>,
      );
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
  onNavigateUri?: FdbNavigateHandler,
  keyPrefix = "ml",
): ReactNode {
  const lines = text.split("\n");
  if (lines.length === 1) {
    return renderInline(lines[0], onNavigateUri, keyPrefix);
  }
  return lines.map((line, idx) => (
    <Fragment key={`${keyPrefix}-l${idx}`}>
      {idx > 0 && <br />}
      {renderInline(line, onNavigateUri, `${keyPrefix}-l${idx}`)}
    </Fragment>
  ));
}

function CodeBlock({ lang, code, locale }: { lang: string; code: string; locale?: "zh" | "en" }) {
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

export const SafeMarkdown = memo(function SafeMarkdown({
  content,
  onNavigateUri,
  locale,
  className,
  compact = false,
}: SafeMarkdownProps) {
  const blocks = useMemo(() => (content ? parseBlocks(content) : []), [content]);
  if (!content || blocks.length === 0) return null;

  return (
    <div
      className={toneCn(
        "tn-prose-cjk min-w-0 text-[length:var(--tone-text-sm)] text-[var(--tone-ink)]",
        compact ? "space-y-1.5" : "space-y-2.5",
        className,
      )}
    >
      {blocks.map((block, idx) => {
        const key = `blk-${idx}`;
        switch (block.type) {
          case "heading": {
            const headingClass =
              block.level === 1
                ? "mt-3 text-[length:var(--tone-text-base)] font-semibold tracking-[var(--tone-tracking-heading)] text-[var(--tone-ink)] first:mt-0"
                : block.level === 2
                  ? "mt-2.5 text-[length:var(--tone-text-sm)] font-semibold tracking-[var(--tone-tracking-heading)] text-[var(--tone-ink)] first:mt-0"
                  : "mt-2 text-[length:var(--tone-text-sm)] font-medium tracking-[var(--tone-tracking-heading)] text-[var(--tone-ink)] first:mt-0";
            if (block.level === 1) {
              return (
                <h1 key={key} className={headingClass}>
                  {renderInline(block.text, onNavigateUri, key)}
                </h1>
              );
            }
            if (block.level === 2) {
              return (
                <h2 key={key} className={headingClass}>
                  {renderInline(block.text, onNavigateUri, key)}
                </h2>
              );
            }
            if (block.level === 3) {
              return (
                <h3 key={key} className={headingClass}>
                  {renderInline(block.text, onNavigateUri, key)}
                </h3>
              );
            }
            if (block.level === 4) {
              return (
                <h4 key={key} className={headingClass}>
                  {renderInline(block.text, onNavigateUri, key)}
                </h4>
              );
            }
            if (block.level === 5) {
              return (
                <h5 key={key} className={headingClass}>
                  {renderInline(block.text, onNavigateUri, key)}
                </h5>
              );
            }
            return (
              <h6 key={key} className={headingClass}>
                {renderInline(block.text, onNavigateUri, key)}
              </h6>
            );
          }

          case "code":
            return <CodeBlock key={key} lang={block.lang} code={block.code} locale={locale} />;

          case "hr":
            return <hr key={key} className="my-3 border-0 border-t border-[var(--tone-border)]" />;

          case "blockquote":
            return (
              <blockquote
                key={key}
                className="border-l-2 border-[var(--tone-border-strong)] pl-3 text-[length:var(--tone-text-sm)] text-[var(--tone-ink-secondary)]"
              >
                {renderMultilineInline(block.lines.join("\n"), onNavigateUri, key)}
              </blockquote>
            );

          case "list": {
            const ListTag = block.ordered ? "ol" : "ul";
            return (
              <ListTag
                key={key}
                className={toneCn(
                  "space-y-1 pl-5 text-[length:var(--tone-text-sm)]",
                  block.ordered ? "list-decimal" : "list-disc",
                )}
              >
                {block.items.map((item, itemIdx) => (
                  <li
                    key={`${key}-li-${itemIdx}`}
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
                      {renderInline(item.text, onNavigateUri, `${key}-li-${itemIdx}`)}
                    </span>
                  </li>
                ))}
              </ListTag>
            );
          }

          case "table":
            return (
              <ToneTable
                key={key}
                density="compact"
                wrapperClassName="my-2 rounded-[var(--tone-radius-md)] shadow-none"
                className="text-[length:var(--tone-text-xs)]"
              >
                <ToneTableHeader>
                  <ToneTableRow className="hover:bg-transparent">
                    {block.headers.map((header, hIdx) => (
                      <ToneTableHead
                        key={`${key}-h-${hIdx}`}
                        style={{ textAlign: block.alignments[hIdx] ?? "left" }}
                        className="text-[length:var(--tone-text-xs)] text-[var(--tone-ink)]"
                      >
                        {renderInline(header, onNavigateUri, `${key}-h-${hIdx}`)}
                      </ToneTableHead>
                    ))}
                  </ToneTableRow>
                </ToneTableHeader>
                <ToneTableBody>
                  {block.rows.map((row, rIdx) => (
                    <ToneTableRow key={`${key}-r-${rIdx}`}>
                      {block.headers.map((_, cIdx) => (
                        <ToneTableCell
                          key={`${key}-r-${rIdx}-c-${cIdx}`}
                          style={{ textAlign: block.alignments[cIdx] ?? "left" }}
                          className="text-[length:var(--tone-text-xs)]"
                        >
                          {renderInline(
                            row[cIdx] ?? "",
                            onNavigateUri,
                            `${key}-r-${rIdx}-c-${cIdx}`,
                          )}
                        </ToneTableCell>
                      ))}
                    </ToneTableRow>
                  ))}
                </ToneTableBody>
              </ToneTable>
            );

          case "paragraph":
          default:
            return (
              <p
                key={key}
                className="text-[length:var(--tone-text-sm)] leading-[var(--tone-leading-normal)]"
              >
                {renderMultilineInline(block.text, onNavigateUri, key)}
              </p>
            );
        }
      })}
    </div>
  );
});
