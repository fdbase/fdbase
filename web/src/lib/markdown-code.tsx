import { common, createLowlight } from "lowlight";
import { ChevronDown, ChevronUp, Hash, PanelRightOpen, WrapText } from "lucide-react";
import { Fragment, Suspense, lazy, memo, useMemo, useState, type ReactNode } from "react";

import type { ToneDiffHunk, ToneDiffLine } from "@/components/tone/diff-viewer";
import { ToneButton } from "@/components/ui/button";
import { ToneCopyButton } from "@/components/ui/copy-button";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { toneCn } from "@/lib/tone-cn";
import { useToneLocale } from "@/lib/tone-runtime";

const LazyToneDiffViewer = lazy(() =>
  import("@/components/tone/diff-viewer").then((m) => ({ default: m.ToneDiffViewer })),
);

const lowlight = createLowlight(common);

const LANG_ALIAS_MAP: Record<string, string> = {
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "javascript",
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "typescript",
  py: "python",
  python3: "python",
  sh: "bash",
  zsh: "bash",
  shell: "bash",
  console: "bash",
  yml: "yaml",
  golang: "go",
  rs: "rust",
  rb: "ruby",
  cs: "csharp",
  "c#": "csharp",
  "c++": "cpp",
  cc: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  h: "c",
  md: "markdown",
  html: "xml",
  htm: "xml",
  svg: "xml",
  xhtml: "xml",
  jsonc: "json",
  json5: "json",
  pgsql: "sql",
  postgres: "sql",
  postgresql: "sql",
  sqlite: "sql",
  mysql: "sql",
  dockerfile: "dockerfile",
  docker: "dockerfile",
  kt: "kotlin",
  tf: "ini",
  toml: "ini",
  conf: "ini",
  env: "ini",
};

interface HastText {
  type: "text";
  value: string;
}

interface HastElement {
  type: "element";
  tagName: string;
  properties?: { className?: string[] | string };
  children?: HastNode[];
}

interface HastRoot {
  type: "root";
  children: HastNode[];
}

type HastNode = HastText | HastElement | HastRoot;

function resolveLowlightLanguage(lang: string): string | null {
  const clean = lang.trim().toLowerCase();
  if (!clean || clean === "text" || clean === "txt" || clean === "plain" || clean === "plaintext") {
    return null;
  }
  const mapped = LANG_ALIAS_MAP[clean] ?? clean;
  return lowlight.registered(mapped) ? mapped : null;
}

function hastNodeToReact(node: HastNode, keyPrefix: string): ReactNode {
  if (node.type === "text") {
    return node.value;
  }
  if (node.type === "root") {
    return node.children.map((child, idx) => (
      <Fragment key={`${keyPrefix}-${idx}`}>
        {hastNodeToReact(child, `${keyPrefix}-${idx}`)}
      </Fragment>
    ));
  }
  if (node.type === "element") {
    const rawClass = node.properties?.className;
    const className = Array.isArray(rawClass)
      ? rawClass.filter((c) => typeof c === "string" && /^hljs-[a-zA-Z0-9_-]+$/.test(c)).join(" ")
      : typeof rawClass === "string" && /^hljs-[a-zA-Z0-9_-]+$/.test(rawClass)
        ? rawClass
        : undefined;
    const children = (node.children ?? []).map((child, idx) => (
      <Fragment key={`${keyPrefix}-${idx}`}>
        {hastNodeToReact(child, `${keyPrefix}-${idx}`)}
      </Fragment>
    ));
    return (
      <span key={keyPrefix} className={className || undefined}>
        {children}
      </span>
    );
  }
  return null;
}

function highlightCodeToNodes(code: string, lang: string): ReactNode | null {
  if (!code || code.length > 60_000) return null;
  const resolved = resolveLowlightLanguage(lang);
  if (!resolved) return null;
  try {
    const tree = lowlight.highlight(resolved, code) as unknown as HastRoot;
    return hastNodeToReact(tree, "hl");
  } catch {
    return null;
  }
}

function highlightLineToNodes(line: string, lang: string, lineIdx: number): ReactNode {
  const resolved = resolveLowlightLanguage(lang);
  if (!resolved || !line) return line || " ";
  try {
    const tree = lowlight.highlight(resolved, line) as unknown as HastRoot;
    return hastNodeToReact(tree, `l${lineIdx}`);
  } catch {
    return line;
  }
}

export function parseUnifiedDiffBlock(code: string): {
  filename: string;
  hunks: ToneDiffHunk[];
} | null {
  const lines = code.replace(/\r\n?/g, "\n").split("\n");
  let filename = "changes.diff";
  const hunks: ToneDiffHunk[] = [];
  let currentHunk: { id: string; header: string; lines: ToneDiffLine[] } | null = null;
  let oldLine = 1;
  let newLine = 1;
  let hasDiffMarker = false;

  const pushCurrent = () => {
    if (currentHunk && currentHunk.lines.length > 0) {
      hunks.push(currentHunk);
    }
    currentHunk = null;
  };

  for (const raw of lines) {
    if (raw.startsWith("+++ ")) {
      const candidate = raw.slice(4).trim().replace(/^b\//, "");
      if (candidate && candidate !== "/dev/null") filename = candidate;
      hasDiffMarker = true;
      continue;
    }
    if (raw.startsWith("--- ") || raw.startsWith("diff --git ") || raw.startsWith("index ")) {
      if (raw.startsWith("--- ")) {
        const candidate = raw.slice(4).trim().replace(/^a\//, "");
        if (candidate && candidate !== "/dev/null" && filename === "changes.diff") {
          filename = candidate;
        }
      }
      hasDiffMarker = true;
      continue;
    }
    const hunkMatch = raw.match(/^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@(.*)$/);
    if (hunkMatch) {
      pushCurrent();
      oldLine = Number.parseInt(hunkMatch[1], 10) || 1;
      newLine = Number.parseInt(hunkMatch[2], 10) || 1;
      currentHunk = {
        id: `hunk-${hunks.length + 1}`,
        header: raw,
        lines: [],
      };
      hasDiffMarker = true;
      continue;
    }
    if (raw.startsWith("\\ No newline")) continue;

    if (raw.startsWith("+") || raw.startsWith("-") || raw.startsWith(" ")) {
      if (!currentHunk) {
        currentHunk = {
          id: `hunk-${hunks.length + 1}`,
          header: `@@ -${oldLine} +${newLine} @@`,
          lines: [],
        };
      }
      const prefix = raw[0];
      const content = raw.slice(1);
      if (prefix === "+") {
        hasDiffMarker = true;
        currentHunk.lines.push({ kind: "add", newLine: newLine++, content });
      } else if (prefix === "-") {
        hasDiffMarker = true;
        currentHunk.lines.push({ kind: "del", oldLine: oldLine++, content });
      } else {
        currentHunk.lines.push({
          kind: "context",
          oldLine: oldLine++,
          newLine: newLine++,
          content,
        });
      }
    } else if (currentHunk && raw.trim() === "") {
      currentHunk.lines.push({
        kind: "context",
        oldLine: oldLine++,
        newLine: newLine++,
        content: "",
      });
    }
  }
  pushCurrent();

  if (!hasDiffMarker || hunks.length === 0) return null;
  return { filename, hunks };
}

export interface MarkdownArtifactOpenPayload {
  kind: "code" | "diff" | "mermaid" | "html" | "svg";
  title: string;
  lang: string;
  code: string;
}

export interface HighlightedCodeBlockProps {
  lang: string;
  code: string;
  streamingFence?: boolean;
  locale?: "zh" | "en";
  onOpenArtifact?: (payload: MarkdownArtifactOpenPayload) => void;
}

const COLLAPSE_LINE_THRESHOLD = 40;
const COLLAPSED_PREVIEW_LINES = 18;

export const HighlightedCodeBlock = memo(function HighlightedCodeBlock({
  lang,
  code,
  streamingFence = false,
  locale,
  onOpenArtifact,
}: HighlightedCodeBlockProps) {
  const resolvedLocale = useToneLocale(locale);
  const isZh = resolvedLocale === "zh";
  const normalizedLang = lang.trim().toLowerCase();
  const isDiffFence = normalizedLang === "diff" || normalizedLang === "patch";

  const lines = useMemo(() => (code.length === 0 ? [] : code.split("\n")), [code]);
  const lineCount = lines.length;
  const isLongCode = lineCount > COLLAPSE_LINE_THRESHOLD;

  const [wrapped, setWrapped] = useState(false);
  const [showLineNumbers, setShowLineNumbers] = useState(false);
  const [collapsed, setCollapsed] = useState(isLongCode);
  const [rawDiffFallback, setRawDiffFallback] = useState(false);

  const parsedDiff = useMemo(() => {
    if (!isDiffFence || streamingFence || rawDiffFallback) return null;
    return parseUnifiedDiffBlock(code);
  }, [code, isDiffFence, rawDiffFallback, streamingFence]);

  const highlightedFull = useMemo(() => {
    if (streamingFence || showLineNumbers || parsedDiff) return null;
    const text =
      collapsed && isLongCode ? lines.slice(0, COLLAPSED_PREVIEW_LINES).join("\n") : code;
    return highlightCodeToNodes(text, normalizedLang);
  }, [
    code,
    collapsed,
    isLongCode,
    lines,
    normalizedLang,
    parsedDiff,
    showLineNumbers,
    streamingFence,
  ]);

  const visibleLines = useMemo(() => {
    if (collapsed && isLongCode) return lines.slice(0, COLLAPSED_PREVIEW_LINES);
    return lines;
  }, [collapsed, isLongCode, lines]);

  if (parsedDiff) {
    return (
      <div className="my-2 space-y-1.5">
        <div className="flex items-center justify-end gap-1.5">
          {onOpenArtifact && (
            <ToneButton
              type="button"
              variant="ghost"
              size="xs"
              onClick={() =>
                onOpenArtifact({
                  kind: "diff",
                  title: parsedDiff.filename,
                  lang: "diff",
                  code,
                })
              }
              className="h-6 gap-1 px-1.5 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
            >
              <PanelRightOpen
                className="h-3 w-3 shrink-0"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
                aria-hidden="true"
              />
              <span>{isZh ? "侧栏查看" : "Inspect"}</span>
            </ToneButton>
          )}
          <ToneButton
            type="button"
            variant="ghost"
            size="xs"
            onClick={() => setRawDiffFallback(true)}
            className="h-6 px-1.5 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
          >
            {isZh ? "原始文本" : "Raw"}
          </ToneButton>
        </div>
        <Suspense
          fallback={
            <pre className="tone-scrollbar overflow-x-auto rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] p-3 font-mono text-[length:var(--tone-text-xs)]">
              <code>{code}</code>
            </pre>
          }
        >
          <LazyToneDiffViewer
            filename={parsedDiff.filename}
            hunks={parsedDiff.hunks}
            locale={resolvedLocale}
          />
        </Suspense>
      </div>
    );
  }

  return (
    <div className="my-2 overflow-hidden rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)]">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--tone-border)] px-3 py-1.5">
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
          {isDiffFence && rawDiffFallback && !streamingFence && (
            <ToneButton
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => setRawDiffFallback(false)}
              className="h-6 px-1.5 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
            >
              {isZh ? "对比视图" : "Diff view"}
            </ToneButton>
          )}
          {lineCount > 5 && (
            <ToneButton
              type="button"
              variant={showLineNumbers ? "secondary" : "ghost"}
              size="xs"
              aria-pressed={showLineNumbers}
              aria-label={isZh ? "切换代码行号" : "Toggle line numbers"}
              onClick={() => setShowLineNumbers((v) => !v)}
              className="h-6 gap-1 px-1.5 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
            >
              <Hash
                className="h-3 w-3 shrink-0"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
                aria-hidden="true"
              />
              <span className="hidden sm:inline">{isZh ? "行号" : "Lines"}</span>
            </ToneButton>
          )}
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
            <span className="hidden sm:inline">{isZh ? "折行" : "Wrap"}</span>
          </ToneButton>
          {onOpenArtifact && !streamingFence && (
            <ToneButton
              type="button"
              variant="ghost"
              size="xs"
              aria-label={isZh ? "在右侧速览栏打开代码" : "Open code in inspector"}
              onClick={() =>
                onOpenArtifact({
                  kind: isDiffFence ? "diff" : "code",
                  title: lang ? `${lang} snippet` : "Code snippet",
                  lang: lang || "text",
                  code,
                })
              }
              className="h-6 gap-1 px-1.5 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
            >
              <PanelRightOpen
                className="h-3 w-3 shrink-0"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
                aria-hidden="true"
              />
              <span className="hidden sm:inline">{isZh ? "侧栏" : "Inspect"}</span>
            </ToneButton>
          )}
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

      {showLineNumbers ? (
        <div
          className={toneCn(
            "tone-scrollbar tone-code-syntax p-3 font-mono text-[length:var(--tone-text-xs)] leading-[var(--tone-leading-normal)] text-[var(--tone-ink)]",
            wrapped ? "overflow-x-hidden" : "overflow-x-auto",
          )}
        >
          {visibleLines.map((line, idx) => (
            <div key={idx} className="grid grid-cols-[2.5rem_minmax(0,1fr)] gap-3">
              <span className="tone-tabular select-none text-right text-[var(--tone-ink-faint)]">
                {idx + 1}
              </span>
              <span className={wrapped ? "whitespace-pre-wrap break-words" : "whitespace-pre"}>
                {streamingFence ? line || " " : highlightLineToNodes(line, normalizedLang, idx)}
              </span>
            </div>
          ))}
        </div>
      ) : (
        <pre
          className={toneCn(
            "tone-scrollbar tone-code-syntax p-3 font-mono text-[length:var(--tone-text-xs)] leading-[var(--tone-leading-normal)] text-[var(--tone-ink)]",
            wrapped
              ? "overflow-x-hidden whitespace-pre-wrap break-words"
              : "overflow-x-auto whitespace-pre",
          )}
        >
          <code>
            {highlightedFull ??
              (collapsed && isLongCode ? lines.slice(0, COLLAPSED_PREVIEW_LINES).join("\n") : code)}
          </code>
        </pre>
      )}

      {isLongCode && (
        <div className="border-t border-[var(--tone-border-subtle)] bg-[var(--tone-bg-surface)] px-3 py-1">
          <ToneButton
            type="button"
            variant="ghost"
            size="xs"
            onClick={() => setCollapsed((v) => !v)}
            className="h-6 w-full justify-center gap-1 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
          >
            {collapsed ? (
              <>
                <ChevronDown
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                  aria-hidden="true"
                />
                <span>
                  {isZh
                    ? `展开其余 ${lineCount - COLLAPSED_PREVIEW_LINES} 行`
                    : `Show remaining ${lineCount - COLLAPSED_PREVIEW_LINES} lines`}
                </span>
              </>
            ) : (
              <>
                <ChevronUp
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                  aria-hidden="true"
                />
                <span>{isZh ? "收起长代码" : "Collapse code"}</span>
              </>
            )}
          </ToneButton>
        </div>
      )}
    </div>
  );
});

export default HighlightedCodeBlock;
