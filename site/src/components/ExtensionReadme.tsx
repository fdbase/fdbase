import { Fragment, type ReactNode, useEffect, useMemo, useState } from "react";
import type { Locale } from "../content";
import type { ExtensionDocAsset } from "../data/extensionDocs";

type ExtensionDocsMap = Record<string, ExtensionDocAsset>;

let docsCache: ExtensionDocsMap | null = null;
let docsPromise: Promise<ExtensionDocsMap> | null = null;

function loadExtensionDocs(): Promise<ExtensionDocsMap> {
  if (docsCache) return Promise.resolve(docsCache);
  if (!docsPromise) {
    docsPromise = import("../data/extensionDocs").then((mod) => {
      docsCache = mod.EXTENSION_DOCS;
      return docsCache;
    });
  }
  return docsPromise;
}

type ReadmeBlock =
  | { kind: "p"; text: string }
  | { kind: "h3"; text: string }
  | { kind: "ul"; items: string[] }
  | { kind: "ol"; items: string[] }
  | { kind: "code"; lang: string; code: string }
  | { kind: "table"; headers: string[]; rows: string[][] };

interface ReadmeSection {
  heading: string;
  blocks: ReadmeBlock[];
}

function isSafeHref(rawHref: string): boolean {
  const href = rawHref.trim();
  return href.startsWith("https://") || href.startsWith("http://") || href.startsWith("/");
}

function renderInlineCodeOnly(text: string, keyPrefix: string): ReactNode[] {
  const tokens = text.split(/(`[^`]+`)/g);
  return tokens.map((tok, i) => {
    if (tok.startsWith("`") && tok.endsWith("`") && tok.length > 2) {
      return (
        <code
          key={`${keyPrefix}-c-${i}`}
          className="rounded-[4px] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-1.5 py-0.5 font-mono text-[12.5px] font-normal text-[var(--tone-ink)]"
        >
          {tok.slice(1, -1)}
        </code>
      );
    }
    return <Fragment key={`${keyPrefix}-t-${i}`}>{tok}</Fragment>;
  });
}

/**
 * Render inline **bold** (including nested `code`), `code`, and safe [label](url) links
 * safely as React nodes (zero dangerouslySetInnerHTML).
 */
function renderInline(text: string): ReactNode[] {
  const pattern = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^)\s]+\))/g;
  const result: ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      result.push(<Fragment key={`txt-${idx++}`}>{text.slice(lastIndex, match.index)}</Fragment>);
    }

    const tok = match[0];
    if (tok.startsWith("**") && tok.endsWith("**") && tok.length > 4) {
      const inner = tok.slice(2, -2);
      result.push(
        <strong key={`b-${idx}`} className="font-semibold text-[var(--tone-ink)]">
          {renderInlineCodeOnly(inner, `b-${idx}`)}
        </strong>,
      );
      idx++;
    } else if (tok.startsWith("`") && tok.endsWith("`") && tok.length > 2) {
      result.push(
        <code
          key={`c-${idx++}`}
          className="rounded-[4px] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-1.5 py-0.5 font-mono text-[12.5px] text-[var(--tone-ink)]"
        >
          {tok.slice(1, -1)}
        </code>,
      );
    } else if (tok.startsWith("[")) {
      const linkMatch = tok.match(/^\[([^\]]+)\]\(([^)\s]+)\)$/);
      if (linkMatch) {
        const [, label, href] = linkMatch;
        if (isSafeHref(href)) {
          const isExternal = href.startsWith("http://") || href.startsWith("https://");
          result.push(
            <a
              key={`a-${idx++}`}
              href={href}
              {...(isExternal ? { target: "_blank", rel: "noopener noreferrer" } : {})}
              className="tone-focus tone-link-transition font-medium text-[var(--tone-ink)] underline decoration-[var(--tone-border-strong)] underline-offset-4 hover:decoration-[var(--tone-ink)]"
            >
              {renderInlineCodeOnly(label, `a-${idx}`)}
            </a>,
          );
        } else {
          result.push(<Fragment key={`u-${idx++}`}>{label}</Fragment>);
        }
      } else {
        result.push(<Fragment key={`r-${idx++}`}>{tok}</Fragment>);
      }
    }

    lastIndex = pattern.lastIndex;
  }

  if (lastIndex < text.length) {
    result.push(<Fragment key={`tail-${idx}`}>{text.slice(lastIndex)}</Fragment>);
  }

  return result;
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map((cell) => cell.trim());
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("|")) return false;
  const cells = splitTableRow(trimmed);
  return cells.length > 0 && cells.every((c) => /^:?-{3,}:?$/.test(c));
}

function isTableRow(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.startsWith("|") && trimmed.includes("|", 1);
}

function parseReadme(markdown: string): { lead: string; sections: ReadmeSection[] } {
  const lines = markdown.split(/\r?\n/);
  let lead = "";
  const sections: ReadmeSection[] = [];
  let current: ReadmeSection | null = null;

  const ensureSection = (): ReadmeSection => {
    if (!current) {
      current = { heading: "", blocks: [] };
      sections.push(current);
    }
    return current;
  };

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i] ?? "";
    const line = rawLine.trim();

    if (!line) continue;

    // Fenced code blocks (```lang ... ```)
    if (line.startsWith("```")) {
      const lang = line.slice(3).trim();
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !(lines[i] ?? "").trim().startsWith("```")) {
        codeLines.push(lines[i] ?? "");
        i++;
      }
      ensureSection().blocks.push({
        kind: "code",
        lang,
        code: codeLines.join("\n").replace(/\n+$/, ""),
      });
      continue;
    }

    // Skip top-level H1 (already shown in page header)
    if (line.startsWith("# ") && !line.startsWith("## ")) {
      continue;
    }

    if (line.startsWith("## ") && !line.startsWith("### ")) {
      current = { heading: line.slice(3).trim(), blocks: [] };
      sections.push(current);
      continue;
    }

    if (line.startsWith("### ")) {
      ensureSection().blocks.push({ kind: "h3", text: line.slice(4).trim() });
      continue;
    }

    // Markdown pipe tables
    if (isTableRow(line) && i + 1 < lines.length && isTableSeparator(lines[i + 1] ?? "")) {
      const headers = splitTableRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && isTableRow(lines[i] ?? "")) {
        rows.push(splitTableRow(lines[i] ?? ""));
        i++;
      }
      i--; // compensate for loop increment
      ensureSection().blocks.push({ kind: "table", headers, rows });
      continue;
    }

    if (!current) {
      lead = lead ? `${lead} ${line}` : line;
      continue;
    }

    if (line.startsWith("- ") || line.startsWith("* ")) {
      const item = line.slice(2).trim();
      const last = current.blocks[current.blocks.length - 1];
      if (last && last.kind === "ul") {
        last.items.push(item);
      } else {
        current.blocks.push({ kind: "ul", items: [item] });
      }
      continue;
    }

    const orderedMatch = line.match(/^\d+\.\s+(.+)$/);
    if (orderedMatch) {
      const item = orderedMatch[1].trim();
      const last = current.blocks[current.blocks.length - 1];
      if (last && last.kind === "ol") {
        last.items.push(item);
      } else {
        current.blocks.push({ kind: "ol", items: [item] });
      }
      continue;
    }

    current.blocks.push({ kind: "p", text: line });
  }

  return { lead, sections };
}

export function ExtensionReadme({ slug, locale }: { slug: string; locale: Locale }) {
  const [docs, setDocs] = useState<ExtensionDocsMap | null>(docsCache);

  useEffect(() => {
    if (docsCache) {
      setDocs(docsCache);
      return;
    }
    let cancelled = false;
    void loadExtensionDocs()
      .then((loaded) => {
        if (!cancelled) setDocs(loaded);
      })
      .catch(() => {
        if (!cancelled) setDocs({});
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const doc = docs ? docs[slug] : undefined;
  const raw = doc ? (locale === "zh" ? doc.zh : doc.en) : "";

  const parsed = useMemo(() => (raw ? parseReadme(raw) : null), [raw]);

  if (docs === null) {
    return (
      <section
        aria-busy="true"
        className="mt-10 max-w-[720px] space-y-3 border-t border-[var(--tone-border-subtle)] pt-8"
      >
        <div className="h-4 w-40 rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-subtle)]" />
        <div className="h-3.5 w-full rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-subtle)]" />
        <div className="h-3.5 w-5/6 rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-subtle)]" />
      </section>
    );
  }

  if (!parsed || (!parsed.lead && parsed.sections.length === 0)) return null;

  const { lead, sections } = parsed;

  return (
    <section className="mt-10 max-w-[720px] min-w-0 space-y-7 border-t border-[var(--tone-border-subtle)] pt-8">
      {lead && (
        <p className="text-[15.5px] leading-[1.72] text-[var(--tone-ink-secondary)]">
          {renderInline(lead)}
        </p>
      )}

      {sections.map((section, sIdx) => (
        <div key={`${section.heading}-${sIdx}`} className="min-w-0 space-y-3">
          {section.heading && (
            <h2 className="text-[17px] font-semibold text-[var(--tone-ink)]">
              {renderInline(section.heading)}
            </h2>
          )}

          {section.blocks.map((block, idx) => {
            if (block.kind === "h3") {
              return (
                <h3 key={idx} className="pt-1 text-[15px] font-semibold text-[var(--tone-ink)]">
                  {renderInline(block.text)}
                </h3>
              );
            }
            if (block.kind === "code") {
              return (
                <pre
                  key={idx}
                  className="max-w-full overflow-x-auto rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] p-3.5 font-mono text-[12.5px] leading-[1.6] text-[var(--tone-ink)]"
                >
                  <code>{block.code}</code>
                </pre>
              );
            }
            if (block.kind === "table") {
              return (
                <div
                  key={idx}
                  className="max-w-full overflow-x-auto rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)]"
                >
                  <table className="w-full border-collapse text-left text-[13.5px]">
                    <thead>
                      <tr className="border-b border-[var(--tone-border)] bg-[var(--tone-bg-subtle)]">
                        {block.headers.map((header, hIdx) => (
                          <th
                            key={hIdx}
                            className="px-3.5 py-2.5 font-semibold text-[var(--tone-ink)]"
                          >
                            {renderInline(header)}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--tone-border-subtle)]">
                      {block.rows.map((row, rIdx) => (
                        <tr key={rIdx}>
                          {block.headers.map((_, cIdx) => (
                            <td
                              key={cIdx}
                              className="px-3.5 py-2.5 align-top leading-[1.6] text-[var(--tone-ink-secondary)]"
                            >
                              {renderInline(row[cIdx] ?? "")}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              );
            }
            if (block.kind === "ul") {
              return (
                <ul
                  key={idx}
                  className="space-y-2 text-[14.5px] leading-[1.7] text-[var(--tone-ink-secondary)]"
                >
                  {block.items.map((item, iIdx) => (
                    <li key={`${item}-${iIdx}`} className="flex items-start gap-2.5">
                      <span
                        aria-hidden="true"
                        className="mt-2.5 h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--tone-ink-faint)]"
                      />
                      <span className="min-w-0">{renderInline(item)}</span>
                    </li>
                  ))}
                </ul>
              );
            }
            if (block.kind === "ol") {
              return (
                <ol
                  key={idx}
                  className="space-y-2 text-[14.5px] leading-[1.7] text-[var(--tone-ink-secondary)]"
                >
                  {block.items.map((item, stepIdx) => (
                    <li key={`${item}-${stepIdx}`} className="flex items-start gap-2.5">
                      <span className="tone-tabular mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[var(--tone-bg-subtle)] font-mono text-[12px] font-medium text-[var(--tone-ink-muted)]">
                        {stepIdx + 1}
                      </span>
                      <span className="min-w-0">{renderInline(item)}</span>
                    </li>
                  ))}
                </ol>
              );
            }
            return (
              <p
                key={idx}
                className="text-[14.5px] leading-[1.7] text-[var(--tone-ink-secondary)]"
              >
                {renderInline(block.text)}
              </p>
            );
          })}
        </div>
      ))}
    </section>
  );
}
