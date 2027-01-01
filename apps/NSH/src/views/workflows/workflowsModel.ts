/**
 * Pure domain helpers for `WorkflowsView`:
 * - DAG topological layering (Kahn's algorithm with safe cycle fallback)
 * - Workflow filtering, JSON validation & formatting, `when` condition summary
 * - Tone UI badge tones, Three Dots status dots, and localized labels
 */
import type {
  WorkflowDefinitionSummary,
  WorkflowRunStatus,
  WorkflowStepKind,
  WorkflowStepSpec,
  WorkflowStepStatus,
  WorkflowTriggerKind,
} from "../../api/workflows";
import { t } from "../../lib/i18n";
import type { ToneBadgeTone, ToneIconName } from "../../ui";

export type WorkflowTriggerFilter = "all" | WorkflowTriggerKind;

export const ALL_TRIGGER_KINDS: readonly WorkflowTriggerKind[] = [
  "manual",
  "schedule",
  "webhook",
  "event",
] as const;

export const ALL_STEP_KINDS: readonly WorkflowStepKind[] = [
  "compute",
  "condition",
  "write_action",
  "notify",
  "tool_call",
  "ai_prompt",
  "http_request",
  "delay",
] as const;

export interface TopologicalLayer {
  depth: number;
  steps: WorkflowStepSpec[];
}

/**
 * Groups workflow DAG steps into topological execution layers using Kahn's algorithm.
 * Steps whose dependencies are all satisfied in earlier layers appear together in the same layer.
 * If a cyclic or unknown dependency exists, remaining steps are appended in a final fallback layer
 * so the UI never hangs or drops steps.
 */
export function computeTopologicalLayers(
  steps: readonly WorkflowStepSpec[],
): TopologicalLayer[] {
  if (steps.length === 0) return [];

  const byKey = new Map<string, WorkflowStepSpec>();
  const orderIdx = new Map<string, number>();
  steps.forEach((step, idx) => {
    byKey.set(step.step_key, step);
    orderIdx.set(step.step_key, idx);
  });

  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();

  for (const step of steps) {
    inDegree.set(step.step_key, 0);
    dependents.set(step.step_key, []);
  }

  for (const step of steps) {
    const seenDeps = new Set<string>();
    for (const dep of step.depends_on ?? []) {
      if (dep === step.step_key || seenDeps.has(dep) || !byKey.has(dep)) continue;
      seenDeps.add(dep);
      inDegree.set(step.step_key, (inDegree.get(step.step_key) ?? 0) + 1);
      dependents.get(dep)?.push(step.step_key);
    }
  }

  const sortByOriginalOrder = (keys: string[]) =>
    keys.sort((a, b) => (orderIdx.get(a) ?? 0) - (orderIdx.get(b) ?? 0));

  let frontier = sortByOriginalOrder(
    steps.filter((s) => (inDegree.get(s.step_key) ?? 0) === 0).map((s) => s.step_key),
  );

  const layers: TopologicalLayer[] = [];
  const visited = new Set<string>();

  while (frontier.length > 0) {
    const currentSteps: WorkflowStepSpec[] = [];
    const nextFrontier: string[] = [];

    for (const key of frontier) {
      if (visited.has(key)) continue;
      visited.add(key);
      const spec = byKey.get(key);
      if (spec) currentSteps.push(spec);

      for (const child of dependents.get(key) ?? []) {
        const nextDeg = (inDegree.get(child) ?? 1) - 1;
        inDegree.set(child, nextDeg);
        if (nextDeg === 0) {
          nextFrontier.push(child);
        }
      }
    }

    if (currentSteps.length > 0) {
      layers.push({ depth: layers.length, steps: currentSteps });
    }
    frontier = sortByOriginalOrder(nextFrontier);
  }

  // Fallback for cyclic graphs so every step remains visible
  const remaining = steps.filter((s) => !visited.has(s.step_key));
  if (remaining.length > 0) {
    layers.push({ depth: layers.length, steps: remaining });
  }

  return layers;
}

/** Filters workflows by trigger kind and search query (matches name, description, trigger, or step keys). */
export function filterWorkflows(
  workflows: readonly WorkflowDefinitionSummary[],
  query: string,
  triggerFilter: WorkflowTriggerFilter,
): WorkflowDefinitionSummary[] {
  const term = query.trim().toLowerCase();
  return workflows.filter((wf) => {
    if (triggerFilter !== "all" && wf.trigger_kind !== triggerFilter) {
      return false;
    }
    if (!term) return true;
    if (wf.name.toLowerCase().includes(term)) return true;
    if (wf.description.toLowerCase().includes(term)) return true;
    if (wf.trigger_kind.toLowerCase().includes(term)) return true;
    for (const step of wf.steps) {
      if (step.step_key.toLowerCase().includes(term) || step.name.toLowerCase().includes(term)) {
        return true;
      }
    }
    return false;
  });
}

export type JsonParseResult<T> = { ok: true; value: T } | { ok: false; error: string };

/** Parses a JSON string and guarantees the top-level value is a plain object (`{}`). */
export function parseJsonObjectSafe(raw: string): JsonParseResult<Record<string, unknown>> {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, value: {} };
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { ok: false, error: t("workflows.jsonMustBeObject") };
    }
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : t("workflows.invalidJson"),
    };
  }
}

/** Parses optional `when` JSON; empty string yields `undefined`. */
export function parseOptionalJsonSafe(raw: string): JsonParseResult<unknown | undefined> {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, value: undefined };
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { ok: false, error: t("workflows.jsonMustBeObject") };
    }
    return { ok: true, value: parsed };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : t("workflows.invalidJson"),
    };
  }
}

/** Formats arbitrary JSON payload for quiet monospace preview wells. */
export function formatJsonPretty(value: unknown, maxChars = 1600): string {
  if (value === undefined || value === null) return "{}";
  try {
    const text = JSON.stringify(value, null, 2);
    if (text.length <= maxChars) return text;
    return `${text.slice(0, maxChars)}\n…`;
  } catch {
    return String(value);
  }
}

/** Summarizes a structured `when` branch guard into a readable single-line expression. */
export function formatWhenCondition(when: unknown): string {
  if (when === undefined || when === null) return "";
  if (typeof when !== "object" || Array.isArray(when)) return String(when);

  const obj = when as Record<string, unknown>;
  if (typeof obj.step === "string") {
    if (obj.branch !== undefined) return `step.${obj.step}.branch == ${JSON.stringify(obj.branch)}`;
    if (obj.matched !== undefined) return `step.${obj.step}.matched == ${String(obj.matched)}`;
    if (obj.status !== undefined) return `step.${obj.step}.status == ${JSON.stringify(obj.status)}`;
  }
  if (typeof obj.field === "string") {
    const ops = ["eq", "neq", "gt", "gte", "lt", "lte", "contains", "in", "exists", "regex"];
    for (const op of ops) {
      if (obj[op] !== undefined) {
        return `${obj.field} ${op} ${JSON.stringify(obj[op])}`;
      }
    }
  }
  if (Array.isArray(obj.all)) {
    return `ALL(${obj.all.map((sub) => formatWhenCondition(sub)).join(" && ")})`;
  }
  if (Array.isArray(obj.any)) {
    return `ANY(${obj.any.map((sub) => formatWhenCondition(sub)).join(" || ")})`;
  }
  if (obj.not !== undefined) {
    return `NOT(${formatWhenCondition(obj.not)})`;
  }
  try {
    return JSON.stringify(obj);
  } catch {
    return String(when);
  }
}

/** Formats concise trigger configuration summary for workflow header & rail. */
export function summarizeTriggerConfig(wf: WorkflowDefinitionSummary): string {
  const cfg = wf.trigger_config_json ?? {};
  if (wf.trigger_kind === "schedule") {
    const cron = typeof cfg.cron === "string" ? cfg.cron : typeof cfg.cron_expr === "string" ? cfg.cron_expr : "";
    return cron ? cron : t("workflows.trigger.schedule");
  }
  if (wf.trigger_kind === "event") {
    const evt = typeof cfg.event_type === "string" ? cfg.event_type : typeof cfg.event === "string" ? cfg.event : "";
    return evt ? evt : t("workflows.trigger.event");
  }
  if (wf.trigger_kind === "webhook") {
    return wf.has_webhook_secret
      ? t("workflows.webhookSecretConfigured")
      : t("workflows.webhookSecretMissing");
  }
  return t("workflows.trigger.manual");
}

export function triggerKindLabel(kind: WorkflowTriggerKind): string {
  switch (kind) {
    case "manual":
      return t("workflows.trigger.manual");
    case "schedule":
      return t("workflows.trigger.schedule");
    case "webhook":
      return t("workflows.trigger.webhook");
    case "event":
      return t("workflows.trigger.event");
  }
}

export function triggerKindIcon(kind: WorkflowTriggerKind): ToneIconName {
  switch (kind) {
    case "manual":
      return "zap";
    case "schedule":
      return "clock";
    case "webhook":
      return "globe";
    case "event":
      return "bell";
  }
}

export function stepKindLabel(kind: WorkflowStepKind): string {
  switch (kind) {
    case "compute":
      return t("workflows.stepKind.compute");
    case "condition":
      return t("workflows.stepKind.condition");
    case "write_action":
      return t("workflows.stepKind.write_action");
    case "notify":
      return t("workflows.stepKind.notify");
    case "tool_call":
      return t("workflows.stepKind.tool_call");
    case "ai_prompt":
      return t("workflows.stepKind.ai_prompt");
    case "http_request":
      return t("workflows.stepKind.http_request");
    case "delay":
      return t("workflows.stepKind.delay");
  }
}

export function stepKindIcon(kind: WorkflowStepKind): ToneIconName {
  switch (kind) {
    case "compute":
      return "sigma";
    case "condition":
      return "git-branch";
    case "write_action":
      return "pencil";
    case "notify":
      return "bell";
    case "tool_call":
      return "terminal";
    case "ai_prompt":
      return "sparkles";
    case "http_request":
      return "globe";
    case "delay":
      return "clock";
  }
}

export function runStatusLabel(status: WorkflowRunStatus): string {
  switch (status) {
    case "pending":
      return t("workflows.status.pending");
    case "running":
      return t("workflows.status.running");
    case "waiting_approval":
      return t("workflows.status.waiting_approval");
    case "succeeded":
      return t("workflows.status.succeeded");
    case "failed":
      return t("workflows.status.failed");
    case "cancelled":
      return t("workflows.status.cancelled");
  }
}

export function stepStatusLabel(status: WorkflowStepStatus): string {
  switch (status) {
    case "pending":
      return t("workflows.status.pending");
    case "running":
      return t("workflows.status.running");
    case "waiting_approval":
      return t("workflows.status.waiting_approval");
    case "succeeded":
      return t("workflows.status.succeeded");
    case "failed":
      return t("workflows.status.failed");
    case "skipped":
      return t("workflows.status.skipped");
  }
}

export function runStatusTone(status: WorkflowRunStatus): ToneBadgeTone {
  switch (status) {
    case "succeeded":
      return "success";
    case "waiting_approval":
      return "warning";
    case "failed":
      return "danger";
    case "running":
      return "accent";
    default:
      return "neutral";
  }
}

export function stepStatusTone(status: WorkflowStepStatus): ToneBadgeTone {
  switch (status) {
    case "succeeded":
      return "success";
    case "waiting_approval":
      return "warning";
    case "failed":
      return "danger";
    case "running":
      return "accent";
    default:
      return "neutral";
  }
}

/** Three Dots discipline: warning (amber), failed (coral), active/running (ink), null for settled neutral. */
export function runStatusDotClass(status: WorkflowRunStatus): string | null {
  switch (status) {
    case "waiting_approval":
      return "bg-warning";
    case "failed":
      return "bg-dot-failed";
    case "running":
    case "pending":
      return "bg-foreground";
    default:
      return null;
  }
}

export function isRunActive(status: WorkflowRunStatus): boolean {
  return status === "pending" || status === "running" || status === "waiting_approval";
}

export function isRunRetryable(status: WorkflowRunStatus): boolean {
  return status === "failed" || status === "cancelled";
}

export function formatShortTimestamp(iso?: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const min = String(d.getMinutes()).padStart(2, "0");
  const sec = String(d.getSeconds()).padStart(2, "0");
  return `${mm}-${dd} ${hh}:${min}:${sec}`;
}

export function defaultConfigForStepKind(kind: WorkflowStepKind): Record<string, unknown> {
  switch (kind) {
    case "compute":
      return { op: "echo", value: "{{input}}" };
    case "condition":
      return { field: "input.amount", gte: 100 };
    case "write_action":
      return { action: "tables.create_record", params: {} };
    case "notify":
      return { title: "Workflow notification", message: "Completed" };
    case "tool_call":
      return { tool: "workspace.search", args: {} };
    case "ai_prompt":
      return { prompt: "Summarize {{input}}" };
    case "http_request":
      return { method: "POST", url: "https://example.com/hook", body: {} };
    case "delay":
      return { seconds: 5 };
  }
}
