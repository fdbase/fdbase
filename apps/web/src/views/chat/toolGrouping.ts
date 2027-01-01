/* ==========================================================================
   ZCode-Style Tool Classification (6 Categories), Consecutive Grouping,
   Step Extraction Helpers, Turn-Level Rollup & Bounded Per-Conversation LRU
   ========================================================================== */

import type { ToolTraceStep } from './ThinkingRow.tsx';
import { stripMarkdownPreview } from './approvalCopy.ts';

export type ToolStepCategory = 'read_search' | 'prominent';
export type ToolRendererKind = 'read' | 'edit' | 'search' | 'execute' | 'mcp' | 'subagent';
export const TOOL_EXPAND_LRU_MAX = 200;
export const EXECUTE_SCROLL_FREEZE_THRESHOLD_PX = 8;

export type GroupedToolEntry =
  | { readonly kind: 'read_group'; readonly id: string; readonly steps: readonly ToolTraceStep[]; readonly isRunning: boolean; readonly totalDurationMs: number | undefined }
  | { readonly kind: 'single'; readonly id: string; readonly step: ToolTraceStep; readonly prominent: boolean };

export interface ExecuteScrollMetrics { readonly scrollTop: number; readonly scrollHeight: number; readonly clientHeight: number }
export interface EditDiffData {
  readonly path: string;
  readonly added: number;
  readonly deleted: number;
  readonly lines: readonly { readonly kind: 'add' | 'del' | 'ctx'; readonly text: string }[];
  readonly rawDiff: string;
}

const WRITE_OR_EXEC_RE =
  /(?:^|[._:-])(write|edit|update|create|delete|remove|patch|insert|upsert|mutate|drop|exec|execute|run|shell|bash|cmd|terminal|commit|push|deploy|approve|send|post|publish|apply|reset|truncate)(?:$|[._:-])/i;
const READ_OR_SEARCH_RE =
  /(?:^|[._:-])(read|get|list|search|find|grep|glob|query|fetch|inspect|view|lookup|recall|browse|cat|head|tail|stat|describe|show|check|diff|log|status|count|scan|ls)(?:$|[._:-])/i;
const SUBAGENT_RE = /(?:^|[._:-])(subagent|sub_agent|agent|task|delegate|spawn|worker)(?:$|[._:-])/i;
const MCP_RE = /^(?:mcp__|mcp[.:/])|::/i;
const EXECUTE_RE = /(?:^|[._:-])(exec|execute|bash|shell|sh|zsh|cmd|command|terminal|run_command|run_shell|run)(?:$|[._:-])/i;
const EDIT_WRITE_RE =
  /(?:^|[._:-])(edit|write|create_file|write_file|update_file|delete_file|patch|apply_patch|replace|multiedit|save|upsert|create|update|delete|remove|insert|mutate)(?:$|[._:-])/i;
const SEARCH_RE = /(?:^|[._:-])(search|grep|glob|find|rg|ripgrep|query|lookup|web_search|fetch|browse|recall)(?:$|[._:-])/i;
const READ_RE = /(?:^|[._:-])(read|cat|head|tail|view|open|inspect|list|ls|stat|get|show|describe|diff|log|status|count|scan|file)(?:$|[._:-])/i;

function asRecord(val: unknown): Record<string, unknown> | null {
  return typeof val === 'object' && val !== null && !Array.isArray(val) ? (val as Record<string, unknown>) : null;
}

function readStr(rec: Record<string, unknown> | null, keys: readonly string[]): string {
  if (!rec) return '';
  for (const key of keys) {
    const val = rec[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return '';
}

export function classifyToolRendererKind(step: ToolTraceStep): ToolRendererKind {
  const name = step.tool_name.trim();
  const args = asRecord(step.arguments);
  if (SUBAGENT_RE.test(name) || typeof args?.subagent_type === 'string' || typeof args?.parentToolCallId === 'string') return 'subagent';
  if (MCP_RE.test(name)) return 'mcp';
  if (EXECUTE_RE.test(name) || (typeof args?.command === 'string' && typeof args?.old_string !== 'string') || typeof args?.cmd === 'string') return 'execute';
  if (EDIT_WRITE_RE.test(name) || typeof args?.diff === 'string' || typeof args?.patch === 'string' || typeof args?.old_string === 'string' || typeof args?.new_string === 'string') return 'edit';
  if (SEARCH_RE.test(name) || typeof args?.search_query === 'string' || typeof args?.query === 'string' || typeof args?.pattern === 'string' || typeof args?.url === 'string') return 'search';
  if (READ_RE.test(name) || typeof args?.path === 'string' || typeof args?.file_path === 'string' || typeof args?.filepath === 'string') return 'read';
  return 'mcp';
}

export function classifyToolStep(step: ToolTraceStep): ToolStepCategory {
  if (step.status === 'pending_approval' || step.status === 'failed' || Boolean(step.approval_id)) return 'prominent';
  const name = step.tool_name.trim();
  if (SUBAGENT_RE.test(name) || MCP_RE.test(name) || WRITE_OR_EXEC_RE.test(name)) return 'prominent';
  return READ_OR_SEARCH_RE.test(name) ? 'read_search' : 'prominent';
}

export function sumToolDurationMs(steps: readonly ToolTraceStep[]): number | undefined {
  let total = 0;
  let hasAny = false;
  for (const step of steps) {
    if (typeof step.duration_ms === 'number' && Number.isFinite(step.duration_ms)) {
      total += Math.max(0, step.duration_ms);
      hasAny = true;
    }
  }
  return hasAny ? total : undefined;
}

export function groupToolTraceSteps(steps: readonly ToolTraceStep[]): readonly GroupedToolEntry[] {
  const result: GroupedToolEntry[] = [];
  let readRun: ToolTraceStep[] = [];
  let groupIndex = 0;

  const flushReadRun = (): void => {
    if (readRun.length === 0) return;
    if (readRun.length === 1) {
      const only = readRun[0];
      result.push({ kind: 'single', id: only.id ?? `single-${groupIndex}-${only.tool_name}`, step: only, prominent: false });
    } else {
      result.push({
        kind: 'read_group',
        id: `read-group-${groupIndex}`,
        steps: [...readRun],
        isRunning: readRun.some((s) => s.status === 'running'),
        totalDurationMs: sumToolDurationMs(readRun),
      });
    }
    groupIndex += 1;
    readRun = [];
  };

  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i];
    if (classifyToolStep(step) === 'read_search') readRun.push(step);
    else {
      flushReadRun();
      result.push({ kind: 'single', id: step.id ?? `prominent-${i}-${step.tool_name}`, step, prominent: true });
    }
  }
  flushReadRun();
  return result;
}

export function formatToolDuration(durationMs: number | undefined): string {
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs)) return '';
  const rounded = Math.max(0, Math.round(durationMs));
  return rounded < 1000 ? `${rounded}ms` : `${(rounded / 1000).toFixed(1)}s`;
}

export function formatReadGroupLabel(steps: readonly ToolTraceStep[], isRunning: boolean): string {
  const count = steps.length;
  if (isRunning) {
    const runningCount = steps.filter((s) => s.status === 'running').length;
    return runningCount > 1 ? `正在查阅 ${count} 项信息…` : `正在查阅（${count} 项）…`;
  }
  return `已查阅 ${count} 项`;
}

export function isExecuteScrollFrozen(metrics: ExecuteScrollMetrics, thresholdPx = EXECUTE_SCROLL_FREEZE_THRESHOLD_PX): boolean {
  return metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight > thresholdPx;
}

export function extractFileChipPath(step: ToolTraceStep): string {
  const direct = readStr(asRecord(step.arguments), ['file_path', 'filepath', 'path', 'target_file', 'file', 'filename']);
  return direct || stripMarkdownPreview(step.summary) || step.tool_name;
}

export function basenameOfToolPath(rawPath: string): string {
  const normalized = rawPath.replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = normalized.lastIndexOf('/');
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

export function extractEditDiffData(step: ToolTraceStep): EditDiffData {
  const args = asRecord(step.arguments);
  const path = extractFileChipPath(step);
  const rawDiff =
    readStr(args, ['diff', 'patch']) ||
    (typeof step.output === 'string' && /^(?:@@|\+\+\+|---|\+|-)/m.test(step.output) ? step.output : '');

  const lines: Array<{ kind: 'add' | 'del' | 'ctx'; text: string }> = [];
  let added = 0;
  let deleted = 0;

  if (rawDiff) {
    for (const line of rawDiff.split(/\r?\n/)) {
      if (line.startsWith('+++') || line.startsWith('---')) lines.push({ kind: 'ctx', text: line });
      else if (line.startsWith('+')) { added += 1; lines.push({ kind: 'add', text: line }); }
      else if (line.startsWith('-')) { deleted += 1; lines.push({ kind: 'del', text: line }); }
      else lines.push({ kind: 'ctx', text: line });
    }
    return { path, added, deleted, lines, rawDiff };
  }

  const oldStr = typeof args?.old_string === 'string' ? args.old_string : '';
  const newStr = typeof args?.new_string === 'string' ? args.new_string : typeof args?.content === 'string' ? args.content : '';
  if (oldStr || newStr) {
    const built: string[] = [];
    if (oldStr) for (const l of oldStr.split(/\r?\n/)) { deleted += 1; lines.push({ kind: 'del', text: `-${l}` }); built.push(`-${l}`); }
    if (newStr) for (const l of newStr.split(/\r?\n/)) { added += 1; lines.push({ kind: 'add', text: `+${l}` }); built.push(`+${l}`); }
    return { path, added, deleted, lines, rawDiff: built.join('\n') };
  }
  return { path, added: 0, deleted: 0, lines: [], rawDiff: '' };
}

export function extractSearchPhrase(step: ToolTraceStep): string {
  const args = asRecord(step.arguments);
  const parsedCmd = readStr(args, ['parsed_cmd']);
  if (parsedCmd) return parsedCmd;
  const query = readStr(args, ['search_query', 'query', 'q']);
  if (query) return `搜索 “${query}”`;
  const pattern = readStr(args, ['pattern', 'glob', 'regex']);
  if (pattern) return `匹配 ${pattern}`;
  const url = readStr(args, ['url', 'uri']);
  if (url) return `检索 ${url}`;
  const summary = stripMarkdownPreview(step.summary);
  if (summary && !summary.startsWith('{') && !summary.startsWith('[')) return summary;
  return `检索 ${step.tool_name}`;
}

export function stripShellWrapper(rawCommand: string): string {
  const trimmed = rawCommand.trim();
  const m = trimmed.match(/^(?:\/bin\/|\/usr\/bin\/)?(?:zsh|bash|sh)\s+-(?:l?c)\s+([\s\S]+)$/);
  if (!m) return trimmed;
  const inner = m[1].trim();
  return (inner.startsWith("'") && inner.endsWith("'")) || (inner.startsWith('"') && inner.endsWith('"'))
    ? inner.slice(1, -1)
    : inner;
}

export function extractExecuteLabel(step: ToolTraceStep): string {
  const args = asRecord(step.arguments);
  const desc = readStr(args, ['description']);
  if (desc) return desc;
  const cmd = readStr(args, ['command', 'cmd']);
  if (cmd) return stripShellWrapper(cmd);
  const summary = stripMarkdownPreview(step.summary);
  return summary ? stripShellWrapper(summary) : step.tool_name;
}

export function stripMcpToolPrefix(toolName: string): { readonly server: string | null; readonly action: string } {
  const doubleUnder = toolName.match(/^mcp__([^_]+(?:_[^_]+)*)__(.+)$/i);
  if (doubleUnder) return { server: doubleUnder[1], action: doubleUnder[2] };
  const colonSplit = toolName.split('::');
  if (colonSplit.length === 2 && colonSplit[0] && colonSplit[1]) return { server: colonSplit[0], action: colonSplit[1] };
  return { server: null, action: toolName.replace(/^mcp[.:/]/i, '') || toolName };
}

export function extractSubagentMeta(step: ToolTraceStep): { readonly agentType: string; readonly taskLabel: string } {
  const args = asRecord(step.arguments);
  return {
    agentType: readStr(args, ['subagent_type', 'agent', 'role']) || '子代理',
    taskLabel: stripMarkdownPreview(step.summary) || readStr(args, ['description', 'prompt', 'task']) || step.tool_name,
  };
}

export function computeTurnWorkDurationMs(thinkingElapsedMs: number | undefined, steps: readonly ToolTraceStep[]): number | undefined {
  let total = 0;
  let hasAny = false;
  if (typeof thinkingElapsedMs === 'number' && Number.isFinite(thinkingElapsedMs) && thinkingElapsedMs > 0) {
    total += thinkingElapsedMs;
    hasAny = true;
  }
  const stepsTotal = sumToolDurationMs(steps);
  if (stepsTotal !== undefined && stepsTotal > 0) {
    total += stepsTotal;
    hasAny = true;
  }
  return hasAny ? total : undefined;
}

export function formatTurnWorkedLabel(totalMs: number | undefined): string {
  if (totalMs === undefined || !Number.isFinite(totalMs) || totalMs <= 0) return '已工作';
  const totalSec = Math.max(1, Math.round(totalMs / 1000));
  if (totalSec < 60) return `已工作 ${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const remSec = totalSec % 60;
  return remSec > 0 ? `已工作 ${mins}m ${remSec}s` : `已工作 ${mins}m`;
}

export function shouldWrapTurnProcessRollup(params: {
  readonly isStreaming: boolean;
  readonly hasReasoning: boolean;
  readonly steps: readonly ToolTraceStep[];
}): boolean {
  if (params.isStreaming) return false;
  if (!params.hasReasoning && params.steps.length === 0) return false;
  return !params.steps.some((s) => s.status === 'pending_approval' || s.status === 'running');
}

export class BoundedLruMap<K, V> {
  private readonly maxEntries: number;
  private readonly map = new Map<K, V>();

  constructor(maxEntries = TOOL_EXPAND_LRU_MAX) {
    this.maxEntries = Math.max(1, maxEntries);
  }
  get size(): number { return this.map.size; }
  has(key: K): boolean { return this.map.has(key); }
  get(key: K): V | undefined {
    if (!this.map.has(key)) return undefined;
    const value = this.map.get(key) as V;
    this.map.delete(key);
    this.map.set(key, value);
    return value;
  }
  set(key: K, value: V): void {
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, value);
    while (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.map.delete(oldest);
    }
  }
  delete(key: K): boolean { return this.map.delete(key); }
  clear(): void { this.map.clear(); }
}

let activeToolConversationId: string | null = null;
const conversationToolExpandLru = new BoundedLruMap<string, boolean>(TOOL_EXPAND_LRU_MAX);

export function syncToolExpandConversation(conversationId: string | null | undefined): void {
  const normalized = conversationId ? conversationId.trim() : null;
  if (normalized === activeToolConversationId) return;
  activeToolConversationId = normalized;
  conversationToolExpandLru.clear();
}
export function getToolExpandState(key: string): boolean | undefined { return conversationToolExpandLru.get(key); }
export function setToolExpandState(key: string, expanded: boolean): void { conversationToolExpandLru.set(key, expanded); }
export function clearToolExpandStates(): void { conversationToolExpandLru.clear(); activeToolConversationId = null; }
export function getToolExpandStoreSize(): number { return conversationToolExpandLru.size; }
