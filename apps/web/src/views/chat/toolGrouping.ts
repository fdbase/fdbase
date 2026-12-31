/* ==========================================================================
   ZCode-Style Consecutive Read/Search Tool Grouping & Classification
   Pure TypeScript — merges consecutive read/search tool steps into sleek
   collapsible groups while keeping write, approval, and failed tools prominent.
   ========================================================================== */

import type { ToolTraceStep } from './ThinkingRow.tsx';

export type ToolStepCategory = 'read_search' | 'prominent';

export type GroupedToolEntry =
  | {
      readonly kind: 'read_group';
      readonly id: string;
      readonly steps: readonly ToolTraceStep[];
      readonly isRunning: boolean;
      readonly totalDurationMs: number | undefined;
    }
  | {
      readonly kind: 'single';
      readonly id: string;
      readonly step: ToolTraceStep;
      readonly prominent: boolean;
    };

const WRITE_OR_EXEC_RE =
  /(?:^|[._-])(write|edit|update|create|delete|remove|patch|insert|upsert|mutate|drop|exec|execute|run|shell|bash|cmd|terminal|commit|push|deploy|approve|send|post|publish|apply|reset|truncate)(?:$|[._-])/i;

const READ_OR_SEARCH_RE =
  /(?:^|[._-])(read|get|list|search|find|grep|glob|query|fetch|inspect|view|lookup|recall|browse|cat|head|tail|stat|describe|show|check|diff|log|status|count|scan|ls)(?:$|[._-])/i;

/**
 * Classifies a tool step:
 * - Any pending_approval, failed, or approval-linked step is ALWAYS prominent.
 * - Any write/mutate/exec tool name is ALWAYS prominent.
 * - Read/search/list/query/inspect tools are eligible for consecutive grouping.
 */
export function classifyToolStep(step: ToolTraceStep): ToolStepCategory {
  if (
    step.status === 'pending_approval' ||
    step.status === 'failed' ||
    Boolean(step.approval_id)
  ) {
    return 'prominent';
  }
  const name = step.tool_name.trim();
  if (WRITE_OR_EXEC_RE.test(name)) {
    return 'prominent';
  }
  if (READ_OR_SEARCH_RE.test(name)) {
    return 'read_search';
  }
  return 'prominent';
}

function sumDurationMs(steps: readonly ToolTraceStep[]): number | undefined {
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

/**
 * Groups consecutive read/search tool steps (>= 2 in a run) into a collapsible
 * `read_group` entry, while preserving standalone order for prominent write /
 * approval / failed steps (and isolated single read steps).
 */
export function groupToolTraceSteps(
  steps: readonly ToolTraceStep[],
): readonly GroupedToolEntry[] {
  const result: GroupedToolEntry[] = [];
  let readRun: ToolTraceStep[] = [];
  let groupIndex = 0;

  const flushReadRun = (): void => {
    if (readRun.length === 0) return;
    if (readRun.length === 1) {
      const only = readRun[0];
      result.push({
        kind: 'single',
        id: only.id ?? `single-${groupIndex}-${only.tool_name}`,
        step: only,
        prominent: false,
      });
    } else {
      const isRunning = readRun.some((s) => s.status === 'running');
      result.push({
        kind: 'read_group',
        id: `read-group-${groupIndex}`,
        steps: [...readRun],
        isRunning,
        totalDurationMs: sumDurationMs(readRun),
      });
    }
    groupIndex += 1;
    readRun = [];
  };

  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i];
    if (classifyToolStep(step) === 'read_search') {
      readRun.push(step);
    } else {
      flushReadRun();
      result.push({
        kind: 'single',
        id: step.id ?? `prominent-${i}-${step.tool_name}`,
        step,
        prominent: true,
      });
    }
  }
  flushReadRun();

  return result;
}

export function formatToolDuration(durationMs: number | undefined): string {
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs)) return '';
  const rounded = Math.max(0, Math.round(durationMs));
  if (rounded < 1000) return `${rounded}ms`;
  return `${(rounded / 1000).toFixed(1)}s`;
}

export function formatReadGroupLabel(
  steps: readonly ToolTraceStep[],
  isRunning: boolean,
): string {
  const count = steps.length;
  if (isRunning) {
    const runningCount = steps.filter((s) => s.status === 'running').length;
    return runningCount > 1
      ? `正在查阅 ${count} 项信息…`
      : `正在查阅（${count} 项）…`;
  }
  return `已查阅 ${count} 项`;
}
