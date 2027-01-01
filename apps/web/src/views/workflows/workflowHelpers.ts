import { resolveApiUrl } from '../../api/client';
import type {
  WorkflowDefinitionSummary,
  WorkflowId,
  WorkflowStepKind,
  WorkflowStepSpec,
  WorkflowTriggerKind,
} from '../../api/workflows';
import { CONDITION_OPERATORS } from './workflowConstants';

export type JsonParseResult =
  | { ok: true; value: unknown }
  | { ok: false; error: string };

export function parseJsonStrict(
  raw: string,
  allowEmpty = true,
): JsonParseResult {
  const trimmed = raw.trim();
  if (!trimmed) {
    return allowEmpty
      ? { ok: true, value: {} }
      : { ok: false, error: 'JSON 不能为空' };
  }
  try {
    return { ok: true, value: JSON.parse(trimmed) as unknown };
  } catch (err) {
    return {
      ok: false,
      error:
        err instanceof Error ? `JSON 语法错误：${err.message}` : 'JSON 语法错误',
    };
  }
}

export function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

export function parseScalarValue(raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (trimmed === 'null') return null;
  if (trimmed.length > 0 && !Number.isNaN(Number(trimmed))) {
    return Number(trimmed);
  }
  if (
    (trimmed.startsWith('[') && trimmed.endsWith(']')) ||
    (trimmed.startsWith('{') && trimmed.endsWith('}'))
  ) {
    const parsed = parseJsonStrict(trimmed, false);
    if (parsed.ok) return parsed.value;
  }
  return raw;
}

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  const ss = String(date.getSeconds()).padStart(2, '0');
  return `${m}-${d} ${hh}:${mm}:${ss}`;
}

export function formatDuration(
  startedAt: string | null | undefined,
  finishedAt: string | null | undefined,
): string {
  if (!startedAt) return '—';
  const startMs = Date.parse(startedAt);
  if (Number.isNaN(startMs)) return '—';
  const endMs = finishedAt ? Date.parse(finishedAt) : Date.now();
  if (Number.isNaN(endMs) || endMs < startMs) return '—';
  const deltaMs = endMs - startMs;
  if (deltaMs < 1000) return `${deltaMs}ms`;
  const secs = deltaMs / 1000;
  if (secs < 60) return `${secs.toFixed(1)}s`;
  const mins = Math.floor(secs / 60);
  const remSecs = Math.round(secs % 60);
  return `${mins}m ${remSecs}s`;
}

export function formatJsonCompact(value: unknown): string {
  if (value === null || value === undefined) return '{}';
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export function buildWebhookUrl(workflowId: WorkflowId): string {
  const path = `/api/v1/workflows/${encodeURIComponent(workflowId)}/webhook`;
  const resolved = resolveApiUrl(path);
  if (resolved.startsWith('http://') || resolved.startsWith('https://')) {
    return resolved;
  }
  if (typeof window !== 'undefined' && window.location?.origin) {
    return `${window.location.origin}${resolved}`;
  }
  return resolved;
}

export function buildWebhookCurl(
  workflowId: WorkflowId,
  hasSecret: boolean,
): string {
  const url = buildWebhookUrl(workflowId);
  const secretLine = hasSecret
    ? '  -H "X-Webhook-Secret: <your-secret>" \\\n'
    : '';
  return `curl -X POST "${url}" \\\n  -H "Content-Type: application/json" \\\n${secretLine}  -d '{"source":"webhook","event":"ping"}'`;
}

export function summarizeWhen(when: unknown): string | null {
  if (!when || typeof when !== 'object' || Array.isArray(when)) return null;
  const obj = when as Record<string, unknown>;
  if (typeof obj.step === 'string') {
    if (obj.branch !== undefined) {
      return `${obj.step}.branch == ${String(obj.branch)}`;
    }
    if (typeof obj.matched === 'boolean') {
      return `${obj.step}.matched == ${String(obj.matched)}`;
    }
    if (typeof obj.status === 'string') {
      return `${obj.step}.status == ${obj.status}`;
    }
  }
  if (typeof obj.field === 'string') {
    for (const op of CONDITION_OPERATORS) {
      if (op in obj) {
        return `${obj.field} ${op} ${JSON.stringify(obj[op])}`;
      }
    }
  }
  if ('all' in obj) return 'all(...)';
  if ('any' in obj) return 'any(...)';
  if ('not' in obj) return 'not(...)';
  return 'when';
}

export interface DagLayer {
  layerIndex: number;
  steps: Array<{ step: WorkflowStepSpec; originalIndex: number }>;
}

export function buildDagLayers(steps: WorkflowStepSpec[]): DagLayer[] {
  if (steps.length === 0) return [];
  const keyToIdx = new Map<string, number>();
  steps.forEach((step, idx) => keyToIdx.set(step.step_key, idx));

  const depthByIdx = new Map<number, number>();
  const visiting = new Set<number>();

  const computeDepth = (idx: number): number => {
    const cached = depthByIdx.get(idx);
    if (cached !== undefined) return cached;
    if (visiting.has(idx)) return 0;
    visiting.add(idx);
    let maxParent = -1;
    for (const dep of steps[idx].depends_on) {
      const parentIdx = keyToIdx.get(dep);
      if (parentIdx !== undefined && parentIdx !== idx) {
        maxParent = Math.max(maxParent, computeDepth(parentIdx));
      }
    }
    visiting.delete(idx);
    const depth = maxParent + 1;
    depthByIdx.set(idx, depth);
    return depth;
  };

  const layerMap = new Map<
    number,
    Array<{ step: WorkflowStepSpec; originalIndex: number }>
  >();
  steps.forEach((step, originalIndex) => {
    const layer = computeDepth(originalIndex);
    const bucket = layerMap.get(layer) ?? [];
    bucket.push({ step, originalIndex });
    layerMap.set(layer, bucket);
  });

  return Array.from(layerMap.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([layerIndex, items]) => ({ layerIndex, steps: items }));
}

export interface StepDraft {
  step_key: string;
  name: string;
  kind: WorkflowStepKind;
  depends_on: string[];
  requires_approval: boolean;
  configText: string;
  editorMode: 'structured' | 'raw';
  whenText: string;
  timeoutSecsText: string;
  maxRetriesText: string;
  continue_on_error: boolean;
}

export interface WorkflowBuilderDraft {
  mode: 'create' | 'edit';
  workflowId?: WorkflowId;
  hasWebhookSecret: boolean;
  name: string;
  description: string;
  triggerKind: WorkflowTriggerKind;
  triggerConfigText: string;
  webhookSecretAction: 'keep' | 'set' | 'clear';
  webhookSecretValue: string;
  enabled: boolean;
  steps: StepDraft[];
}

export function stepSpecToDraft(spec: WorkflowStepSpec): StepDraft {
  return {
    step_key: spec.step_key,
    name: spec.name,
    kind: spec.kind,
    depends_on: [...spec.depends_on],
    requires_approval: Boolean(spec.requires_approval),
    configText: formatJsonCompact(spec.config_json ?? {}),
    editorMode: 'structured',
    whenText:
      spec.when !== undefined && spec.when !== null
        ? formatJsonCompact(spec.when)
        : '',
    timeoutSecsText:
      spec.timeout_secs !== undefined && spec.timeout_secs !== null
        ? String(spec.timeout_secs)
        : '',
    maxRetriesText:
      spec.max_retries !== undefined && spec.max_retries !== null
        ? String(spec.max_retries)
        : '',
    continue_on_error: Boolean(spec.continue_on_error),
  };
}

export function createInitialSteps(): StepDraft[] {
  return [
    {
      step_key: 'step_1',
      name: '数据采集与预处理',
      kind: 'compute',
      depends_on: [],
      requires_approval: false,
      configText: formatJsonCompact({
        operation: 'template',
        template: '收到触发来源：{{input.source}}',
      }),
      editorMode: 'structured',
      whenText: '',
      timeoutSecsText: '',
      maxRetriesText: '',
      continue_on_error: false,
    },
    {
      step_key: 'step_2',
      name: '受控写入操作',
      kind: 'write_action',
      depends_on: ['step_1'],
      requires_approval: true,
      configText: formatJsonCompact({
        action: 'ledger.post',
        payload: { summary: '{{steps.step_1.result}}' },
      }),
      editorMode: 'structured',
      whenText: '',
      timeoutSecsText: '',
      maxRetriesText: '',
      continue_on_error: false,
    },
  ];
}

export function createEmptyBuilderDraft(): WorkflowBuilderDraft {
  return {
    mode: 'create',
    hasWebhookSecret: false,
    name: '',
    description: '',
    triggerKind: 'manual',
    triggerConfigText: '{}',
    webhookSecretAction: 'keep',
    webhookSecretValue: '',
    enabled: true,
    steps: createInitialSteps(),
  };
}

export function workflowToBuilderDraft(
  wf: WorkflowDefinitionSummary,
): WorkflowBuilderDraft {
  return {
    mode: 'edit',
    workflowId: wf.id,
    hasWebhookSecret: wf.has_webhook_secret,
    name: wf.name,
    description: wf.description,
    triggerKind: wf.trigger_kind,
    triggerConfigText: formatJsonCompact(wf.trigger_config_json ?? {}),
    webhookSecretAction: 'keep',
    webhookSecretValue: '',
    enabled: wf.enabled,
    steps:
      wf.steps.length > 0
        ? wf.steps.map(stepSpecToDraft)
        : createInitialSteps(),
  };
}
