import { useI18n } from "@/lib/i18n";
import type { TranslationKey } from "@/lib/locales/zh-CN";
import { ChevronDown, Cpu, FileDiff, PanelRightOpen } from "lucide-react";
import { Suspense, lazy, memo, useMemo, useState } from "react";

import type { ToneDiffHunk } from "@/components/tone/diff-viewer";
import {
  ToneToolCallCard,
  type ToneToolCallKind,
  type ToneToolCallStatus,
  type ToneToolSearchResult,
  type ToneToolSqlResult,
} from "@/components/tone/tool-call-card";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCard } from "@/components/ui/card";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneL2Disclosure } from "@/components/ui/l2-disclosure";
import { ToneCollapse } from "@/components/ui/presence";
import { ToneToolTrace, type ToneToolTraceStep } from "@/components/ui/tool-trace";
import { toneCn } from "@/lib/tone-cn";
import type { RunContextManifest, ToolCallView } from "@/types";

const LazyToneDiffViewer = lazy(() =>
  import("@/components/tone/diff-viewer").then((m) => ({ default: m.ToneDiffViewer })),
);

export interface ToolDiffInspectPayload {
  filename: string;
  oldCode?: string;
  newCode?: string;
  diffText?: string;
}

function mapToolStatus(status: ToolCallView["status"]): ToneToolCallStatus {
  if (status === "running") return "running";
  if (status === "error") return "error";
  return "success";
}

function inferToolCallKind(toolName: string): ToneToolCallKind {
  const lower = toolName.toLowerCase();
  if (/(bash|shell|exec|terminal|command|sh$|run_cmd)/.test(lower)) return "terminal";
  if (/(sql|postgres|sqlite|db_query|query_db|table_query|table_list)/.test(lower)) return "sql";
  if (/(search|kb_search|web_search|retrieve|lookup|resource_resolve)/.test(lower)) return "search";
  if (/(screenshot|browser|snapshot|page_capture)/.test(lower)) return "screenshot";
  return "generic";
}

function extractToolArgsField(args: unknown, keys: readonly string[]): string | undefined {
  if (!args || typeof args !== "object" || Array.isArray(args)) return undefined;
  const rec = args as Record<string, unknown>;
  for (const key of keys) {
    const val = rec[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return undefined;
}

function extractExitCode(result: unknown): number | undefined {
  if (!result || typeof result !== "object" || Array.isArray(result)) return undefined;
  const rec = result as Record<string, unknown>;
  const raw = rec.exit_code ?? rec.exitCode ?? rec.code;
  return typeof raw === "number" && Number.isFinite(raw) ? raw : undefined;
}

function extractSqlResult(result: unknown): ToneToolSqlResult | undefined {
  if (!result || typeof result !== "object") return undefined;
  if (
    Array.isArray(result) &&
    result.length > 0 &&
    typeof result[0] === "object" &&
    result[0] !== null
  ) {
    const first = result[0] as Record<string, unknown>;
    const columns = Object.keys(first).slice(0, 12);
    if (columns.length === 0) return undefined;
    const rows = result.slice(0, 50).map((item) => {
      const r = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
      return columns.map((col) => {
        const v = r[col];
        if (v === null || v === undefined) return null;
        if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") return v;
        return JSON.stringify(v);
      });
    });
    return { columns, rows, rowCount: result.length };
  }
  const rec = result as Record<string, unknown>;
  if (Array.isArray(rec.columns) && Array.isArray(rec.rows)) {
    const columns = rec.columns.map((c) => String(c)).slice(0, 12);
    const rows = (rec.rows as unknown[]).slice(0, 50).map((row) => {
      if (Array.isArray(row)) {
        return columns.map((_, idx) => {
          const v = row[idx];
          if (v === null || v === undefined) return null;
          if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") return v;
          return JSON.stringify(v);
        });
      }
      const r = (row && typeof row === "object" ? row : {}) as Record<string, unknown>;
      return columns.map((col) => {
        const v = r[col];
        if (v === null || v === undefined) return null;
        if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") return v;
        return JSON.stringify(v);
      });
    });
    const rowCount =
      typeof rec.total === "number"
        ? rec.total
        : typeof rec.row_count === "number"
          ? rec.row_count
          : rows.length;
    return columns.length > 0 ? { columns, rows, rowCount } : undefined;
  }
  const listCandidate = rec.records ?? rec.items ?? rec.tables ?? rec.data;
  if (Array.isArray(listCandidate) && listCandidate.length > 0) {
    return extractSqlResult(listCandidate);
  }
  return undefined;
}

function extractSearchResults(result: unknown): ToneToolSearchResult[] | undefined {
  let rawItems: unknown[] | null = null;
  if (Array.isArray(result)) {
    rawItems = result;
  } else if (result && typeof result === "object") {
    const rec = result as Record<string, unknown>;
    const list = rec.results ?? rec.hits ?? rec.items ?? rec.chunks ?? rec.matches;
    if (Array.isArray(list)) rawItems = list;
  }
  if (!rawItems || rawItems.length === 0) return undefined;
  const out: ToneToolSearchResult[] = [];
  for (const item of rawItems.slice(0, 8)) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const title = String(rec.title ?? rec.name ?? rec.path ?? rec.rel_path ?? rec.uri ?? "").trim();
    if (!title) continue;
    const url =
      typeof rec.url === "string" ? rec.url : typeof rec.uri === "string" ? rec.uri : undefined;
    const domain =
      typeof rec.domain === "string"
        ? rec.domain
        : typeof rec.space_slug === "string"
          ? rec.space_slug
          : typeof rec.source === "string"
            ? rec.source
            : undefined;
    const snippet =
      typeof rec.snippet === "string"
        ? rec.snippet
        : typeof rec.excerpt === "string"
          ? rec.excerpt
          : typeof rec.content === "string"
            ? rec.content.slice(0, 180)
            : undefined;
    out.push({ title, url, domain, snippet });
  }
  return out.length > 0 ? out : undefined;
}

function extractFileDiffInfo(tc: ToolCallView): ToolDiffInspectPayload | null {
  const lowerName = tc.tool_name.toLowerCase();
  const isEditTool = /(edit|patch|replace|write_file|update_file|diff)/.test(lowerName);
  if (tc.args && typeof tc.args === "object" && !Array.isArray(tc.args)) {
    const rec = tc.args as Record<string, unknown>;
    const filename =
      extractToolArgsField(rec, ["path", "rel_path", "file_path", "file", "filename", "target"]) ??
      tc.tool_name;
    const oldText =
      typeof rec.old_text === "string"
        ? rec.old_text
        : typeof rec.old_string === "string"
          ? rec.old_string
          : typeof rec.target === "string" && typeof rec.replacement === "string"
            ? rec.target
            : typeof rec.before === "string"
              ? rec.before
              : undefined;
    const newText =
      typeof rec.new_text === "string"
        ? rec.new_text
        : typeof rec.new_string === "string"
          ? rec.new_string
          : typeof rec.replacement === "string"
            ? rec.replacement
            : typeof rec.after === "string"
              ? rec.after
              : undefined;
    if (
      oldText !== undefined &&
      newText !== undefined &&
      (oldText.length > 0 || newText.length > 0)
    ) {
      return { filename, oldCode: oldText, newCode: newText };
    }
    if (typeof rec.patch === "string" && rec.patch.includes("@@")) {
      return { filename, diffText: rec.patch };
    }
    if (typeof rec.diff === "string" && rec.diff.includes("@@")) {
      return { filename, diffText: rec.diff };
    }
  }
  if (
    isEditTool &&
    typeof tc.result === "string" &&
    tc.result.includes("@@") &&
    (tc.result.includes("\n+") || tc.result.includes("\n-"))
  ) {
    const filename =
      extractToolArgsField(tc.args, ["path", "rel_path", "file_path", "file", "filename"]) ??
      tc.tool_name;
    return { filename, diffText: tc.result };
  }
  return null;
}

function parseSimpleDiffHunks(diffText: string): ToneDiffHunk[] {
  const lines = diffText.replace(/\r\n?/g, "\n").split("\n");
  const hunks: ToneDiffHunk[] = [];
  let current: { id: string; header: string; lines: ToneDiffHunk["lines"][number][] } | null = null;
  let oldLine = 1;
  let newLine = 1;

  const flush = () => {
    if (current && current.lines.length > 0) hunks.push(current);
    current = null;
  };

  for (const raw of lines) {
    if (raw.startsWith("--- ") || raw.startsWith("+++ ") || raw.startsWith("diff --git ")) continue;
    const m = raw.match(/^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/);
    if (m) {
      flush();
      oldLine = Number.parseInt(m[1], 10) || 1;
      newLine = Number.parseInt(m[2], 10) || 1;
      current = { id: `hunk-${hunks.length + 1}`, header: raw, lines: [] };
      continue;
    }
    if (!current && (raw.startsWith("+") || raw.startsWith("-") || raw.startsWith(" "))) {
      current = {
        id: `hunk-${hunks.length + 1}`,
        header: `@@ -${oldLine} +${newLine} @@`,
        lines: [],
      };
    }
    if (!current) continue;
    if (raw.startsWith("+")) {
      current.lines.push({ kind: "add", newLine: newLine++, content: raw.slice(1) });
    } else if (raw.startsWith("-")) {
      current.lines.push({ kind: "del", oldLine: oldLine++, content: raw.slice(1) });
    } else if (raw.startsWith(" ")) {
      current.lines.push({
        kind: "context",
        oldLine: oldLine++,
        newLine: newLine++,
        content: raw.slice(1),
      });
    }
  }
  flush();
  return hunks;
}

type TimelineTranslateFn = (key: TranslationKey, vars?: Record<string, string | number>) => string;

function resolveToolActionKey(toolName: string): TranslationKey {
  const lower = toolName.toLowerCase();
  if (lower.startsWith("mcp__") || lower.includes("mcp_")) {
    return "hub.timeline.action.externalTool";
  }
  if (/(kb_search|vector_search|rag_search|search_files|search_docs)/.test(lower)) {
    return "hub.timeline.action.searchWorkspace";
  }
  if (/(web_search|internet|browse|fetch_url)/.test(lower)) {
    return "hub.timeline.action.webSearch";
  }
  if (/(read_file|get_file|file_read|open_file|cat_file)/.test(lower)) {
    return "hub.timeline.action.readFile";
  }
  if (/(edit|patch|replace|write_file|update_file|create_file)/.test(lower)) {
    return "hub.timeline.action.updateFile";
  }
  if (/(table_|sql|postgres|sqlite|db_query|query_db)/.test(lower)) {
    return "hub.timeline.action.queryTable";
  }
  if (/(meeting|transcript)/.test(lower)) {
    return "hub.timeline.action.checkMeeting";
  }
  if (/(approval|approve)/.test(lower)) {
    return "hub.timeline.action.requestApproval";
  }
  if (/(bash|shell|exec|terminal|command|sh$|run_cmd)/.test(lower)) {
    return "hub.timeline.action.runCommand";
  }
  if (/(screenshot|browser|snapshot|page_capture)/.test(lower)) {
    return "hub.timeline.action.inspectPage";
  }
  if (/(search|retrieve|lookup|resource_resolve)/.test(lower)) {
    return "hub.timeline.action.searchContent";
  }
  return "hub.timeline.action.assistantAction";
}

function humanizeToolAction(toolName: string, t?: TimelineTranslateFn): string {
  const key = resolveToolActionKey(toolName);
  return t ? t(key) : key;
}

function summarizeHumanActions(
  toolCalls: ReadonlyArray<ToolCallView>,
  t: TimelineTranslateFn,
): string {
  const counts = new Map<string, number>();
  for (const tc of toolCalls) {
    const kind = inferToolCallKind(tc.tool_name);
    const label =
      kind === "search"
        ? t("hub.timeline.summary.lookups")
        : kind === "sql"
          ? t("hub.timeline.summary.tableQueries")
          : kind === "terminal"
            ? t("hub.timeline.summary.commands")
            : kind === "screenshot"
              ? t("hub.timeline.summary.webChecks")
              : extractFileDiffInfo(tc)
                ? t("hub.timeline.summary.edits")
                : t("hub.timeline.summary.actions");
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return Array.from(counts.entries())
    .slice(0, 2)
    .map(([label, count]) => t("hub.timeline.summary.countItem", { label, count }))
    .join(t("hub.timeline.summary.sep"));
}

function SingleToolCallView({
  tc,
  locale,
  defaultExpanded,
  onInspectDiff,
}: {
  tc: ToolCallView;
  locale: "zh" | "en";
  defaultExpanded: boolean;
  onInspectDiff?: (payload: ToolDiffInspectPayload) => void;
}) {
  const { t } = useI18n();
  const kind = inferToolCallKind(tc.tool_name);
  const diffInfo = useMemo(() => extractFileDiffInfo(tc), [tc]);
  const command =
    kind === "terminal" ? extractToolArgsField(tc.args, ["command", "cmd", "script"]) : undefined;
  const query =
    kind === "sql" ? extractToolArgsField(tc.args, ["sql", "query", "table_id"]) : undefined;
  const searchQuery =
    kind === "search" ? extractToolArgsField(tc.args, ["query", "q", "keyword", "uri"]) : undefined;
  const exitCode = kind === "terminal" ? extractExitCode(tc.result) : undefined;
  const sqlResult = useMemo(
    () => (kind === "sql" ? extractSqlResult(tc.result) : undefined),
    [kind, tc.result],
  );
  const searchResults = useMemo(
    () => (kind === "search" ? extractSearchResults(tc.result) : undefined),
    [kind, tc.result],
  );
  const resolvedError =
    tc.error ?? (tc.status === "error" && typeof tc.result === "string" ? tc.result : undefined);

  const parsedDiffHunks = useMemo(
    () => (diffInfo?.diffText ? parseSimpleDiffHunks(diffInfo.diffText) : undefined),
    [diffInfo],
  );

  return (
    <div data-tool-name={tc.tool_name} className="min-w-0 max-w-full space-y-1.5">
      <ToneToolCallCard
        kind={kind}
        toolName={humanizeToolAction(tc.tool_name, t)}
        status={mapToolStatus(tc.status)}
        command={command}
        exitCode={exitCode}
        logs={tc.logs}
        query={query}
        sqlResult={sqlResult}
        searchQuery={searchQuery}
        searchResults={searchResults}
        input={tc.args}
        output={tc.result}
        error={resolvedError}
        defaultExpanded={defaultExpanded}
        locale={locale}
      />
      {diffInfo && tc.status !== "running" && (
        <div className="min-w-0 max-w-full space-y-1.5">
          <div className="flex min-w-0 items-center justify-between gap-2 px-1">
            <span className="inline-flex min-w-0 flex-1 items-center gap-1.5 text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-secondary)]">
              <FileDiff
                className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
                aria-hidden="true"
              />
              <span className="truncate font-mono">{diffInfo.filename}</span>
            </span>
            {onInspectDiff && (
              <ToneButton
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => onInspectDiff(diffInfo)}
                className="h-6 gap-1 px-1.5 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
              >
                <PanelRightOpen
                  className="h-3 w-3"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                  aria-hidden="true"
                />
                <span>{t("hub.timeline.inspectDiff")}</span>
              </ToneButton>
            )}
          </div>
          <Suspense fallback={null}>
            <LazyToneDiffViewer
              filename={diffInfo.filename}
              oldCode={diffInfo.oldCode}
              newCode={diffInfo.newCode}
              hunks={parsedDiffHunks}
              locale={locale}
            />
          </Suspense>
        </div>
      )}
    </div>
  );
}

export interface ToolCallTimelineProps {
  toolCalls: ReadonlyArray<ToolCallView>;
  locale: "zh" | "en";
  onInspectDiff?: (payload: ToolDiffInspectPayload) => void;
}

export function mapToolCallsToTraceSteps(
  toolCalls: ReadonlyArray<ToolCallView>,
  localeOrT: "zh" | "en" | TimelineTranslateFn = "zh",
): ToneToolTraceStep[] {
  const translate = typeof localeOrT === "function" ? localeOrT : undefined;
  return toolCalls.map((tc, idx) => {
    const kind = inferToolCallKind(tc.tool_name);
    const hint =
      kind === "terminal"
        ? extractToolArgsField(tc.args, ["command", "cmd", "script"])
        : kind === "sql"
          ? extractToolArgsField(tc.args, ["sql", "query", "table_id"])
          : kind === "search"
            ? extractToolArgsField(tc.args, ["query", "q", "keyword", "uri"])
            : extractToolArgsField(tc.args, ["path", "rel_path", "file_path", "target", "uri"]);
    const diffInfo = extractFileDiffInfo(tc);
    const traceDiff: ToneToolTraceStep["diff"] = diffInfo
      ? diffInfo.diffText
        ? parseSimpleDiffHunks(diffInfo.diffText)
            .flatMap((h) => h.lines)
            .slice(0, 24)
            .map((l) => ({
              kind: l.kind === "add" ? "add" : l.kind === "del" ? "del" : "ctx",
              line: l.content,
            }))
        : [
            ...(diffInfo.oldCode
              ? diffInfo.oldCode
                  .split("\n")
                  .slice(0, 8)
                  .map((line) => ({ kind: "del" as const, line }))
              : []),
            ...(diffInfo.newCode
              ? diffInfo.newCode
                  .split("\n")
                  .slice(0, 8)
                  .map((line) => ({ kind: "add" as const, line }))
              : []),
          ]
      : undefined;

    const actionLabel = humanizeToolAction(tc.tool_name, translate);
    return {
      id: tc.tool_call_id || `tool-step-${idx + 1}`,
      tool: tc.tool_name,
      label: hint ? `${actionLabel}：${hint.slice(0, 56)}` : actionLabel,
      status: tc.status === "running" ? "running" : tc.status === "error" ? "error" : "done",
      input: tc.args,
      output: tc.error ?? tc.result ?? tc.logs,
      diff: traceDiff && traceDiff.length > 0 ? traceDiff : undefined,
    };
  });
}

export const ToolCallTimeline = memo(function ToolCallTimeline({
  toolCalls,
  locale,
  onInspectDiff,
}: ToolCallTimelineProps) {
  const { t } = useI18n();
  const hasRunning = toolCalls.some((tc) => tc.status === "running");
  const hasError = toolCalls.some((tc) => tc.status === "error");
  const [showCards, setShowCards] = useState(false);

  const traceSteps = useMemo(() => mapToolCallsToTraceSteps(toolCalls, t), [t, toolCalls]);
  const diffCalls = useMemo(
    () =>
      toolCalls
        .map((tc) => ({ tc, diff: extractFileDiffInfo(tc) }))
        .filter((entry): entry is { tc: ToolCallView; diff: ToolDiffInspectPayload } =>
          Boolean(entry.diff && entry.tc.status !== "running"),
        ),
    [toolCalls],
  );

  if (toolCalls.length === 0) return null;

  if (toolCalls.length === 1) {
    const tc = toolCalls[0];
    return (
      <SingleToolCallView
        tc={tc}
        locale={locale}
        defaultExpanded={tc.status === "running" || tc.status === "error"}
        onInspectDiff={onInspectDiff}
      />
    );
  }

  const actionSummary = summarizeHumanActions(toolCalls, t);
  const traceTitle = actionSummary
    ? t("hub.timeline.traceTitleWithSummary", { summary: actionSummary })
    : t("hub.timeline.traceTitleSteps", { count: toolCalls.length });

  return (
    <div className="min-w-0 max-w-full space-y-2">
      <div className="rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-2.5 py-2">
        <ToneToolTrace
          steps={traceSteps}
          title={traceTitle}
          defaultOpen={hasRunning || hasError}
          locale={locale}
        />

        <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--tone-border-subtle)] pt-1.5">
          <div className="flex flex-wrap items-center gap-1.5">
            {diffCalls.map(({ tc, diff }) =>
              onInspectDiff ? (
                <ToneButton
                  key={tc.tool_call_id}
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={() => onInspectDiff(diff)}
                  className="h-6 gap-1 px-1.5 font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]"
                >
                  <FileDiff
                    className="h-3 w-3 shrink-0 text-[var(--tone-ink-muted)]"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                    aria-hidden="true"
                  />
                  <span className="max-w-[160px] truncate">{diff.filename}</span>
                </ToneButton>
              ) : null,
            )}
          </div>
          <ToneButton
            type="button"
            variant="ghost"
            size="xs"
            aria-expanded={showCards}
            onClick={() => setShowCards((v) => !v)}
            className="h-6 px-2 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
          >
            <span>{showCards ? t("hub.timeline.hideDetails") : t("hub.timeline.stepDetails")}</span>
            <ChevronDown
              className={toneCn(
                "h-3 w-3 transition-transform duration-[var(--tone-dur-micro)]",
                showCards && "rotate-180",
              )}
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
              aria-hidden="true"
            />
          </ToneButton>
        </div>
      </div>

      <ToneCollapse open={showCards} unmountOnExit>
        <div className="space-y-2" data-hci-layer="l2">
          {toolCalls.map((tc, idx) => (
            <SingleToolCallView
              key={tc.tool_call_id || `${idx}`}
              tc={tc}
              locale={locale}
              defaultExpanded={tc.status === "error"}
              onInspectDiff={onInspectDiff}
            />
          ))}
        </div>
      </ToneCollapse>
    </div>
  );
});

export interface RunManifestChipProps {
  manifest: RunContextManifest;
  locale: "zh" | "en";
}

export const RunManifestChip = memo(function RunManifestChip({
  manifest,
  locale,
}: RunManifestChipProps) {
  const { t } = useI18n();

  const skillsActivated = manifest.skills_activated ?? [];
  const mcpUsed = manifest.mcp_servers_used ?? [];
  const hasDetails =
    Boolean(manifest.agent_profile_name) ||
    Boolean(manifest.engine) ||
    skillsActivated.length > 0 ||
    mcpUsed.length > 0 ||
    typeof manifest.tools_count === "number" ||
    Boolean(manifest.compacted) ||
    Boolean(manifest.project_pack_injected);

  if (!hasDetails) return null;

  const triggerLabel = manifest.agent_profile_name
    ? t("hub.timeline.runDetailsNamed", { name: manifest.agent_profile_name })
    : t("hub.timeline.runDetails");

  return (
    <div className="mt-2">
      <ToneL2Disclosure
        label={
          <span className="inline-flex items-center gap-1.5">
            <Cpu
              className="h-3 w-3 shrink-0"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
              aria-hidden="true"
            />
            <span>{triggerLabel}</span>
          </span>
        }
        locale={locale}
      >
        <ToneCard
          variant="subtle"
          radius="md"
          className="flex flex-wrap items-center gap-1.5 px-2.5 py-2 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]"
        >
          {manifest.engine && (
            <ToneBadge tone="neutral" className="font-mono">
              {manifest.engine}
            </ToneBadge>
          )}
          {manifest.model_alias && (
            <ToneBadge tone="neutral" className="font-mono">
              {manifest.model_alias}
            </ToneBadge>
          )}
          {typeof manifest.estimated_tokens === "number" && manifest.estimated_tokens > 0 && (
            <ToneBadge tone="neutral" className="tone-tabular">
              {Math.round(manifest.estimated_tokens)} tok
            </ToneBadge>
          )}
          {manifest.approval_mode && (
            <ToneBadge tone="neutral">
              {t("hub.timeline.l2.policy", { mode: manifest.approval_mode })}
            </ToneBadge>
          )}
          {typeof manifest.tools_count === "number" && (
            <ToneBadge tone="neutral" className="tone-tabular">
              {t("hub.timeline.l2.toolsCount", { count: manifest.tools_count })}
            </ToneBadge>
          )}
          {manifest.compacted && (
            <ToneBadge tone="neutral">{t("hub.timeline.l2.compacted")}</ToneBadge>
          )}
          {skillsActivated.map((slug) => (
            <ToneBadge key={slug} tone="ai" className="font-mono">
              /{slug}
            </ToneBadge>
          ))}
          {mcpUsed.map((slug) => (
            <ToneBadge key={slug} tone="info" className="font-mono">
              MCP:{slug}
            </ToneBadge>
          ))}
          {manifest.project_pack_injected && (
            <ToneBadge tone="info">{t("hub.timeline.l2.projectContext")}</ToneBadge>
          )}
        </ToneCard>
      </ToneL2Disclosure>
    </div>
  );
});
