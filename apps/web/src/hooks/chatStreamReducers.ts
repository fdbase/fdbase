import type { ApprovalSummary, ToolExecutionOutput } from '../api/types';
import type { LiveToolTraceStep } from './useChatCanvas';

export function applyToolCompletedToSteps(
  existing: readonly LiveToolTraceStep[] | undefined,
  out: ToolExecutionOutput,
  finishedAt = Date.now(),
): LiveToolTraceStep[] {
  const current = [...(existing ?? [])];
  let idx = -1;
  for (let i = current.length - 1; i >= 0; i -= 1) {
    if (
      current[i].tool_name === out.tool_name &&
      (current[i].status === 'running' ||
        current[i].status === 'pending_approval')
    ) {
      idx = i;
      break;
    }
  }
  if (idx >= 0) {
    const startedAt = current[idx].startedAt;
    current[idx] = {
      ...current[idx],
      status: out.ok ? 'completed' : 'failed',
      summary: out.summary,
      output: out.result_json,
      duration_ms:
        typeof startedAt === 'number'
          ? Math.max(0, finishedAt - startedAt)
          : current[idx].duration_ms,
    };
  } else {
    current.push({
      id: `${out.tool_name}-${current.length}`,
      tool_name: out.tool_name,
      status: out.ok ? 'completed' : 'failed',
      summary: out.summary,
      output: out.result_json,
    });
  }
  return current;
}

export function applyApprovalRequiredToSteps(
  existing: readonly LiveToolTraceStep[] | undefined,
  approval: ApprovalSummary,
): LiveToolTraceStep[] {
  const current = [...(existing ?? [])];
  let updated = false;
  for (let i = current.length - 1; i >= 0; i -= 1) {
    if (current[i].status === 'running') {
      current[i] = {
        ...current[i],
        status: 'pending_approval',
        summary: approval.title || current[i].summary,
      };
      updated = true;
      break;
    }
  }
  if (!updated && approval.action_kind) {
    current.push({
      id: `approval-${approval.id}`,
      tool_name: approval.action_kind,
      status: 'pending_approval',
      summary: approval.title,
      arguments: approval.payload_json,
    });
  }
  return current;
}

export function remapRecordKey<T>(
  prev: Record<string, T>,
  fromKey: string,
  toKey: string,
  transform?: (val: T) => T,
): Record<string, T> {
  if (fromKey === toKey || !prev[fromKey]) return prev;
  const next = {
    ...prev,
    [toKey]: transform ? transform(prev[fromKey]) : prev[fromKey],
  };
  delete next[fromKey];
  return next;
}
