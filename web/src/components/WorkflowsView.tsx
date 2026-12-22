import {
  ArrowDown,
  ArrowUp,
  ArrowUpRight,
  CalendarCheck2,
  Clock,
  History,
  Pause,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Trash2,
  Workflow,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { api, isAbortError } from "@/api";
import { TonePageHeader } from "@/components/tone/page-header";
import { ToneAccordion, type ToneAccordionItem } from "@/components/ui/accordion";
import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge, type ToneBadgeTone } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCallout } from "@/components/ui/callout";
import { ToneCard, ToneCardContent } from "@/components/ui/card";
import { ToneConfirmDialog } from "@/components/ui/confirm-dialog";
import { ToneDialog } from "@/components/ui/dialog";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneLabel } from "@/components/ui/label";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneSheet } from "@/components/ui/sheet";
import { ToneSkeleton } from "@/components/ui/skeleton";
import {
  ToneStepper,
  type ToneStepperStep,
  type ToneStepperStepStatus,
} from "@/components/ui/stepper";
import { ToneSwitch } from "@/components/ui/switch";
import { ToneTextarea } from "@/components/ui/textarea";
import { ToneTimeline, type ToneTimelineItem } from "@/components/ui/timeline";
import { toneToast } from "@/components/ui/toaster";
import { ToneTooltip } from "@/components/ui/tooltip";
import { apiOps, useOpsT, type WorkflowNodeRunDetail, type WorkflowRunDetail } from "@/lib/api-ops";
import { useI18n } from "@/lib/i18n";
import type { TranslationKey } from "@/lib/locales/zh-CN";
import { buildFdbUri, type FdbNavigateHandler } from "@/lib/navigation";
import { shouldIgnoreEnterForIME } from "@/lib/tables-ux";
import { toneCn } from "@/lib/tone-cn";
import type {
  CreateWorkflowRequest,
  HolidayCheckResponse,
  SpaceSummary,
  TableSummary,
  WorkflowItem,
  WorkflowRunItem,
  WorkflowStep,
  WorkflowTriggerType,
} from "@/types";

export interface WorkflowsViewProps {
  spaces: SpaceSummary[];
  selectedSpaceSlug: string;
  onSelectSpace: (slug: string) => void;
  onApprovalsChanged?: () => void;
  onNavigateUri?: FdbNavigateHandler;
  initialTargetId?: string;
}

const HOLIDAY_COUNTRIES = ["CN", "US", "GB", "DE", "JP", "SG", "HK"] as const;
type HolidayCountry = (typeof HOLIDAY_COUNTRIES)[number];

const TIMEZONE_OPTIONS: ReadonlyArray<ToneSelectOption> = [
  { value: "Asia/Shanghai", label: "Asia/Shanghai (UTC+8)" },
  { value: "America/New_York", label: "America/New_York (ET)" },
  { value: "Europe/London", label: "Europe/London (UK)" },
  { value: "Europe/Berlin", label: "Europe/Berlin (CET)" },
  { value: "Asia/Tokyo", label: "Asia/Tokyo (JST)" },
  { value: "Asia/Singapore", label: "Asia/Singapore (SGT)" },
  { value: "Asia/Hong_Kong", label: "Asia/Hong_Kong (HKT)" },
  { value: "UTC", label: "UTC" },
];

type TriggerUiChoice = "schedule" | "table_change" | "file_ingested" | "manual";
type BuilderStepType =
  | "notify"
  | "http_webhook"
  | "table_upsert"
  | "approval_gate"
  | "agent_prompt"
  | "condition"
  | "kb_search";
type WebhookMethod = "POST" | "PUT" | "PATCH";
type WebhookBodyMode = "kv" | "json";

interface KeyValueRow {
  uid: string;
  key: string;
  value: string;
}

interface BuilderStep {
  uid: string;
  type: BuilderStepType;
  name: string;
  config: Record<string, unknown>;
  kvRows?: KeyValueRow[];
  bodyMode?: WebhookBodyMode;
  bodyJson?: string;
}

const WEBHOOK_METHOD_OPTIONS: ReadonlyArray<ToneSelectOption> = [
  { value: "POST", label: "POST" },
  { value: "PUT", label: "PUT" },
  { value: "PATCH", label: "PATCH" },
];

let stepUidSeq = 1;
function nextStepUid(): string {
  stepUidSeq += 1;
  return `step-${stepUidSeq}`;
}

let kvUidSeq = 1;
function createKvRow(key = "", value = ""): KeyValueRow {
  kvUidSeq += 1;
  return { uid: `kv-${kvUidSeq}`, key, value };
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

function isPrimitiveRecord(val: Record<string, unknown>): boolean {
  return Object.values(val).every(
    (v) => v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean",
  );
}

function kvRowsFromRecord(rec: Record<string, unknown>): KeyValueRow[] {
  const entries = Object.entries(rec);
  if (entries.length === 0) return [createKvRow()];
  return entries.map(([k, v]) => createKvRow(k, v === null || v === undefined ? "" : String(v)));
}

function recordFromKvRows(rows?: KeyValueRow[]): Record<string, string> {
  const out: Record<string, string> = {};
  if (!rows) return out;
  for (const row of rows) {
    const key = row.key.trim();
    if (!key) continue;
    out[key] = row.value;
  }
  return out;
}

function normalizeWebhookMethod(raw: unknown): WebhookMethod {
  const upper = typeof raw === "string" ? raw.trim().toUpperCase() : "";
  if (upper === "PUT" || upper === "PATCH") return upper;
  return "POST";
}

function defaultConfigForStep(type: BuilderStepType): Record<string, unknown> {
  switch (type) {
    case "approval_gate":
      return { title: "", risk_level: "medium" };
    case "http_webhook":
      return { url: "", method: "POST" };
    case "agent_prompt":
      return { prompt: "" };
    case "table_upsert":
      return { table_slug: "" };
    case "condition":
      return { field: "", operator: "not_empty", value: "" };
    case "kb_search":
      return { query: "" };
    default:
      return { message: "", digest_by_user: true };
  }
}

function createBuilderStep(
  type: BuilderStepType,
  index: number,
  defaultTableSlug = "",
): BuilderStep {
  const baseConfig = defaultConfigForStep(type);
  if (type === "table_upsert") {
    return {
      uid: nextStepUid(),
      type,
      name: `${type}_${index + 1}`,
      config: { ...baseConfig, table_slug: defaultTableSlug },
      kvRows: [createKvRow()],
    };
  }
  if (type === "http_webhook") {
    return {
      uid: nextStepUid(),
      type,
      name: `${type}_${index + 1}`,
      config: baseConfig,
      bodyMode: "kv",
      kvRows: [createKvRow()],
      bodyJson: "",
    };
  }
  return {
    uid: nextStepUid(),
    type,
    name: `${type}_${index + 1}`,
    config: baseConfig,
  };
}

function hydrateBuilderStep(step: WorkflowStep, idx: number): BuilderStep {
  const type = (step.type as BuilderStepType) || "notify";
  const rawCfg = isPlainRecord(step.config) ? { ...step.config } : {};
  const name = step.name || `${type}_${idx + 1}`;

  if (type === "table_upsert") {
    const dataSource = isPlainRecord(rawCfg.data)
      ? rawCfg.data
      : isPlainRecord(rawCfg.fields)
        ? rawCfg.fields
        : {};
    return {
      uid: nextStepUid(),
      type,
      name,
      config: rawCfg,
      kvRows: kvRowsFromRecord(dataSource),
    };
  }

  if (type === "http_webhook") {
    const { payload_summary: _dropped, ...cleanCfg } = rawCfg;
    void _dropped;
    cleanCfg.method = normalizeWebhookMethod(cleanCfg.method);
    const body = cleanCfg.body;
    if (isPlainRecord(body)) {
      if (isPrimitiveRecord(body)) {
        return {
          uid: nextStepUid(),
          type,
          name,
          config: cleanCfg,
          bodyMode: "kv",
          kvRows: kvRowsFromRecord(body),
          bodyJson: JSON.stringify(body, null, 2),
        };
      }
      return {
        uid: nextStepUid(),
        type,
        name,
        config: cleanCfg,
        bodyMode: "json",
        kvRows: [createKvRow()],
        bodyJson: JSON.stringify(body, null, 2),
      };
    }
    if (body !== undefined && body !== null && body !== "") {
      return {
        uid: nextStepUid(),
        type,
        name,
        config: cleanCfg,
        bodyMode: "json",
        kvRows: [createKvRow()],
        bodyJson: typeof body === "string" ? body : JSON.stringify(body, null, 2),
      };
    }
    return {
      uid: nextStepUid(),
      type,
      name,
      config: cleanCfg,
      bodyMode: "kv",
      kvRows: [createKvRow()],
      bodyJson: "",
    };
  }

  return {
    uid: nextStepUid(),
    type,
    name,
    config: rawCfg,
  };
}

function resolveWorkflowPipelineStepper(
  wf: WorkflowItem,
  latestRun: WorkflowRunItem | null | undefined,
  triggerLabel: string,
  formatStepLabel: (stepType: string) => string,
): { steps: ToneStepperStep[]; currentIndex: number } {
  if (!latestRun) {
    return {
      steps: [
        {
          id: `${wf.id}-trigger`,
          label: triggerLabel,
          status: wf.enabled ? "active" : "pending",
        },
        ...wf.steps.map((step, idx) => ({
          id: `${wf.id}-step-${idx}`,
          label: formatStepLabel(step.type),
          meta: step.name || undefined,
          status: "pending" as const,
        })),
      ],
      currentIndex: wf.enabled ? 0 : -1,
    };
  }

  const nodeByStep = new Map<number, WorkflowNodeRunDetail>();
  for (const rawNode of latestRun.nodes ?? []) {
    const node = rawNode as WorkflowNodeRunDetail;
    const stepIdx = typeof node.step_index === "number" ? node.step_index : -1;
    if (stepIdx < 0) continue;
    const prev = nodeByStep.get(stepIdx);
    if (!prev || (node.attempt ?? 1) >= (prev.attempt ?? 1)) {
      nodeByStep.set(stepIdx, node);
    }
  }

  const curIdx = latestRun.current_step_index ?? 0;
  const steps: ToneStepperStep[] = [
    {
      id: `${wf.id}-trigger`,
      label: triggerLabel,
      status: "done",
    },
    ...wf.steps.map((step, idx) => {
      const node = nodeByStep.get(idx);
      let status: ToneStepperStepStatus = "pending";
      if (node) {
        if (node.status === "succeeded" || node.status === "completed") status = "done";
        else if (node.status === "failed") status = "error";
        else if (
          node.status === "waiting_approval" ||
          node.status === "running" ||
          node.status === "queued"
        ) {
          status = "active";
        }
      } else if (latestRun.status === "succeeded" || latestRun.status === "completed") {
        status = "done";
      } else if (idx < curIdx) {
        status = "done";
      } else if (idx === curIdx) {
        if (latestRun.status === "failed") status = "error";
        else if (
          latestRun.status === "waiting_approval" ||
          latestRun.status === "running" ||
          latestRun.status === "queued"
        ) {
          status = "active";
        }
      }
      return {
        id: `${wf.id}-step-${idx}`,
        label: formatStepLabel(step.type),
        meta: step.name || undefined,
        status,
      };
    }),
  ];

  const currentIndex =
    latestRun.status === "succeeded" || latestRun.status === "completed"
      ? wf.steps.length + 1
      : Math.min(curIdx + 1, wf.steps.length);

  return { steps, currentIndex };
}

function inferTriggerChoice(wf: WorkflowItem): TriggerUiChoice {
  if (wf.trigger_type === "schedule") return "schedule";
  if (wf.trigger_type === "manual") return "manual";
  if (wf.trigger_type === "file_ingested") return "file_ingested";
  if (wf.trigger_type === "table_change") return "table_change";
  const evType =
    typeof wf.trigger_config?.event_type === "string" ? wf.trigger_config.event_type : "";
  if (evType === "vfs.file.upserted") return "file_ingested";
  return "table_change";
}

function todayIsoDate(): string {
  try {
    return new Date().toISOString().slice(0, 10);
  } catch {
    return "2026-01-01";
  }
}

function timelineToneFromStatus(status: string): ToneTimelineItem["tone"] {
  if (status === "succeeded" || status === "completed") return "success";
  if (status === "waiting_approval" || status === "running" || status === "queued")
    return "warning";
  if (status === "failed") return "danger";
  return "neutral";
}

function runStatusTone(status: string): ToneBadgeTone {
  if (status === "succeeded" || status === "completed") return "success";
  if (status === "waiting_approval" || status === "running" || status === "queued")
    return "warning";
  if (status === "failed") return "destructive";
  return "neutral";
}

function formatRunStatus(status: string, t: (key: TranslationKey) => string): string {
  const known: Readonly<Record<string, TranslationKey>> = {
    queued: "workflows.runStatus.queued",
    running: "workflows.runStatus.running",
    waiting_approval: "workflows.runStatus.waiting_approval",
    succeeded: "workflows.runStatus.succeeded",
    failed: "workflows.runStatus.failed",
    deduped: "workflows.runStatus.deduped",
  };
  const key = known[status];
  return key ? t(key) : status;
}

function formatTriggerLabel(
  triggerType: string,
  triggerConfig: Record<string, unknown> | undefined,
  t: (key: TranslationKey) => string,
): string {
  if (triggerType === "event") {
    const evType = typeof triggerConfig?.event_type === "string" ? triggerConfig.event_type : "";
    if (evType === "base.record.upserted") return t("workflows.trigger.table_change");
    if (evType === "vfs.file.upserted") return t("workflows.trigger.file_ingested");
  }
  const known: Readonly<Record<string, TranslationKey>> = {
    schedule: "workflows.trigger.schedule",
    table_change: "workflows.trigger.table_change",
    file_ingested: "workflows.trigger.file_ingested",
    manual: "workflows.trigger.manual",
    event: "workflows.trigger.table_change",
  };
  const key = known[triggerType];
  return key ? t(key) : triggerType;
}

function extractApprovalIdFromRun(
  run: WorkflowRunItem,
  detail?: WorkflowRunDetail,
): string | undefined {
  if (detail?.waiting_approval_id) return detail.waiting_approval_id;
  const runWithWaiting = run as WorkflowRunDetail;
  if (runWithWaiting.waiting_approval_id) return runWithWaiting.waiting_approval_id;
  const nodes = detail?.nodes ?? run.nodes ?? [];
  for (const n of nodes) {
    const node = n as WorkflowNodeRunDetail;
    if (typeof node.approval_id === "string" && node.approval_id) return node.approval_id;
    const out = node.output ?? node.output_json;
    if (out && typeof out.approval_id === "string" && out.approval_id) return out.approval_id;
  }
  const ev = run.trigger_event;
  if (ev && typeof ev.approval_id === "string" && ev.approval_id) return ev.approval_id;
  return undefined;
}

function formatRunDuration(startedAt?: string, finishedAt?: string | null): string | null {
  if (!startedAt || !finishedAt) return null;
  const start = Date.parse(startedAt);
  const end = Date.parse(finishedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  const ms = end - start;
  if (ms < 1000) return `${ms}ms`;
  const secs = ms / 1000;
  if (secs < 60) return `${secs.toFixed(1)}s`;
  const mins = Math.floor(secs / 60);
  const rem = Math.round(secs % 60);
  return `${mins}m ${rem}s`;
}

function formatNodeOutputSummary(output?: Record<string, unknown>): string {
  if (!output) return "";
  const entries = Object.entries(output).filter(
    ([, v]) => v !== null && v !== undefined && v !== "",
  );
  if (entries.length === 0) return "";
  return entries
    .slice(0, 3)
    .map(([k, v]) => `${k}: ${typeof v === "object" ? "…" : String(v).slice(0, 120)}`)
    .join(" · ");
}

export function WorkflowsView({
  spaces,
  selectedSpaceSlug,
  onSelectSpace,
  onApprovalsChanged,
  onNavigateUri,
  initialTargetId,
}: WorkflowsViewProps) {
  const { toneLocale, t } = useI18n();
  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  }, [t]);
  const tOps = useOpsT();
  const activeSpaceSlug = selectedSpaceSlug || spaces[0]?.slug || "org-all";

  const [workflows, setWorkflows] = useState<WorkflowItem[]>([]);
  const [spaceTablesState, setSpaceTablesState] = useState<{
    spaceSlug: string;
    items: TableSummary[];
  }>({ spaceSlug: "", items: [] });
  const spaceTables = useMemo(
    () => (spaceTablesState.spaceSlug === activeSpaceSlug ? spaceTablesState.items : []),
    [activeSpaceSlug, spaceTablesState],
  );
  const [latestRuns, setLatestRuns] = useState<Record<string, WorkflowRunDetail | null>>({});
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const [error, setError] = useState<string | null>(null);

  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [triggeringId, setTriggeringId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<WorkflowItem | null>(null);
  const [deleting, setDeleting] = useState(false);

  // Create / Edit dialog state
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingWorkflowId, setEditingWorkflowId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [formName, setFormName] = useState("");
  const [formEnabled, setFormEnabled] = useState(true);
  const [formServicePrincipal, setFormServicePrincipal] = useState(true);
  const [formTriggerChoice, setFormTriggerChoice] = useState<TriggerUiChoice>("schedule");
  const [formCron, setFormCron] = useState("0 17 * * 1-5");
  const [formTimezone, setFormTimezone] = useState("Asia/Shanghai");
  const [formHolidayCountry, setFormHolidayCountry] = useState<HolidayCountry>("CN");
  const [formWorkdaysOnly, setFormWorkdaysOnly] = useState(true);
  const [formSteps, setFormSteps] = useState<BuilderStep[]>([
    createBuilderStep("approval_gate", 0),
  ]);

  // Inline schedule advanced options, holiday tester & ICS import inside dialog
  const [scheduleAccordionIds, setScheduleAccordionIds] = useState<string[]>([]);
  const [modalHolidayDate, setModalHolidayDate] = useState(todayIsoDate);
  const [modalHolidayResult, setModalHolidayResult] = useState<HolidayCheckResponse | null>(null);
  const [checkingModalHoliday, setCheckingModalHoliday] = useState(false);
  const [importIcsOpen, setImportIcsOpen] = useState(false);
  const [importIcsText, setImportIcsText] = useState("");
  const [importingHolidays, setImportingHolidays] = useState(false);
  const [retryAccordionIds, setRetryAccordionIds] = useState<string[]>([]);

  // Run history drawer state
  const [historyWorkflow, setHistoryWorkflow] = useState<WorkflowItem | null>(null);
  const [runs, setRuns] = useState<WorkflowRunItem[]>([]);
  const [loadingRuns, setLoadingRuns] = useState(false);
  const [runsError, setRunsError] = useState<string | null>(null);
  const [expandedRunId, setExpandedRunId] = useState<string | null>(null);
  const [runDetails, setRunDetails] = useState<Record<string, WorkflowRunDetail>>({});
  const [loadingRunDetailId, setLoadingRunDetailId] = useState<string | null>(null);

  const queryKey = `${activeSpaceSlug}\0${refreshTick}`;
  const loading = loadedKey !== queryKey;

  const formatStepLabel = useCallback(
    (stepType: string): string => {
      if (stepType === "condition") return tOps("ops.workflows.step.condition");
      if (stepType === "kb_search") return tOps("ops.workflows.step.kb_search");
      const known: Readonly<Record<string, TranslationKey>> = {
        notify: "workflows.step.notify",
        approval_gate: "workflows.step.approval_gate",
        table_upsert: "workflows.step.table_upsert",
        http_webhook: "workflows.step.http_webhook",
        agent_prompt: "workflows.step.agent_prompt",
      };
      const key = known[stepType];
      return key ? t(key) : stepType;
    },
    [t, tOps],
  );

  const spaceOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => spaces.map((s) => ({ value: s.slug, label: s.name })),
    [spaces],
  );

  const countryOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () =>
      HOLIDAY_COUNTRIES.map((code) => ({
        value: code,
        label: t(`workflows.holiday.country.${code}` as TranslationKey),
      })),
    [t],
  );

  const triggerOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "schedule", label: t("workflows.trigger.schedule") },
      { value: "table_change", label: t("workflows.trigger.table_change") },
      { value: "file_ingested", label: t("workflows.trigger.file_ingested") },
      { value: "manual", label: t("workflows.trigger.manual") },
    ],
    [t],
  );

  const stepTypeOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "notify", label: formatStepLabel("notify") },
      { value: "approval_gate", label: formatStepLabel("approval_gate") },
      { value: "agent_prompt", label: formatStepLabel("agent_prompt") },
      { value: "http_webhook", label: formatStepLabel("http_webhook") },
      { value: "table_upsert", label: formatStepLabel("table_upsert") },
      { value: "condition", label: formatStepLabel("condition") },
      { value: "kb_search", label: formatStepLabel("kb_search") },
    ],
    [formatStepLabel],
  );

  const riskLevelOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "low", label: tOps("ops.workflows.risk.low") },
      { value: "medium", label: tOps("ops.workflows.risk.medium") },
      { value: "high", label: tOps("ops.workflows.risk.high") },
      { value: "critical", label: tOps("ops.workflows.risk.critical") },
    ],
    [tOps],
  );

  const conditionOpOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "not_empty", label: tOps("ops.workflows.op.not_empty") },
      { value: "equals", label: tOps("ops.workflows.op.equals") },
      { value: "contains", label: tOps("ops.workflows.op.contains") },
    ],
    [tOps],
  );

  const reload = useCallback(() => {
    setError(null);
    setRefreshTick((n) => n + 1);
  }, []);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    const key = `${activeSpaceSlug}\0${refreshTick}`;
    api
      .listWorkflows(activeSpaceSlug, { signal: controller.signal })
      .then((list) => {
        if (!active) return;
        setWorkflows(list);
        setError(null);
        // Consume server-provided wf.latest_run directly (eliminates N+1 20-request fanout)
        const nextMap: Record<string, WorkflowRunDetail | null> = {};
        let hasWaitingApproval = false;
        for (const wf of list) {
          if (wf.latest_run !== undefined) {
            if (wf.latest_run) {
              if (wf.latest_run.status === "waiting_approval") hasWaitingApproval = true;
              nextMap[wf.id] = {
                ...wf.latest_run,
                workflow_id: wf.latest_run.workflow_id || wf.id,
                depth: wf.latest_run.depth ?? 0,
                current_step_index: wf.latest_run.current_step_index ?? 0,
              } as WorkflowRunDetail;
            } else {
              nextMap[wf.id] = null;
            }
          }
        }
        setLatestRuns(nextMap);
        if (hasWaitingApproval) {
          onApprovalsChanged?.();
        }
        // Fallback only for explicitly targeted workflow when server omitted latest_run
        if (initialTargetId) {
          const targetWf = list.find(
            (wf) => wf.id === initialTargetId && wf.latest_run === undefined,
          );
          if (targetWf) {
            void api
              .listWorkflowRuns(targetWf.id, { signal: controller.signal })
              .then((wfRuns) => {
                if (!active) return;
                const top = wfRuns[0] ?? null;
                setLatestRuns((prev) => ({
                  ...prev,
                  [targetWf.id]: top as WorkflowRunDetail | null,
                }));
              })
              .catch(() => {});
          }
        }
      })
      .catch((err: unknown) => {
        if (!active || isAbortError(err)) return;
        setWorkflows([]);
        setLatestRuns({});
        setError(err instanceof Error ? err.message : tRef.current("workflows.loadFailed"));
      })
      .finally(() => {
        if (active) setLoadedKey(key);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [activeSpaceSlug, initialTargetId, onApprovalsChanged, refreshTick]);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    if (!activeSpaceSlug) return;
    api
      .listTables(activeSpaceSlug, { signal: controller.signal })
      .then((list) => {
        if (active) setSpaceTablesState({ spaceSlug: activeSpaceSlug, items: list });
      })
      .catch((err: unknown) => {
        if (active && !isAbortError(err)) {
          setSpaceTablesState({ spaceSlug: activeSpaceSlug, items: [] });
        }
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [activeSpaceSlug, refreshTick]);

  async function handleCheckModalHoliday() {
    if (!modalHolidayDate) return;
    setCheckingModalHoliday(true);
    try {
      const res = await api.checkHoliday(formHolidayCountry, modalHolidayDate);
      setModalHolidayResult(res);
    } catch (err) {
      toneToast.error(err instanceof Error ? err.message : t("workflows.holiday.checkFailed"));
    } finally {
      setCheckingModalHoliday(false);
    }
  }

  async function handleImportHolidays() {
    const ics = importIcsText.trim();
    if (!ics || importingHolidays) return;
    setImportingHolidays(true);
    try {
      const res = await apiOps.importHolidays({
        country_code: formHolidayCountry,
        ics,
      });
      toneToast.success(tOps("ops.workflows.importHolidaysToast", { count: res.imported }));
      setImportIcsText("");
      setImportIcsOpen(false);
      setModalHolidayResult(null);
    } catch (err) {
      toneToast.error(err instanceof Error ? err.message : t("workflows.holiday.checkFailed"));
    } finally {
      setImportingHolidays(false);
    }
  }

  function openCreateDialog() {
    setEditingWorkflowId(null);
    setFormError(null);
    setFormName("");
    setFormEnabled(true);
    setFormServicePrincipal(true);
    setFormTriggerChoice("schedule");
    setFormCron("0 17 * * 1-5");
    setFormTimezone("Asia/Shanghai");
    setFormHolidayCountry("CN");
    setFormWorkdaysOnly(true);
    setFormSteps([createBuilderStep("approval_gate", 0), createBuilderStep("notify", 1)]);
    setScheduleAccordionIds([]);
    setRetryAccordionIds([]);
    setModalHolidayDate(todayIsoDate());
    setModalHolidayResult(null);
    setEditorOpen(true);
  }

  function openEditDialog(wf: WorkflowItem) {
    setEditingWorkflowId(wf.id);
    setFormError(null);
    setFormName(wf.name);
    setFormEnabled(Boolean(wf.enabled));
    setFormServicePrincipal(Boolean(wf.run_as_service_principal));
    setFormTriggerChoice(inferTriggerChoice(wf));
    const sched = wf.schedule;
    setFormCron(
      sched?.cron_expr ||
        (typeof wf.trigger_config?.cron_expr === "string"
          ? wf.trigger_config.cron_expr
          : "0 17 * * 1-5"),
    );
    setFormTimezone(
      sched?.timezone ||
        (typeof wf.trigger_config?.timezone === "string"
          ? wf.trigger_config.timezone
          : "Asia/Shanghai"),
    );
    const rawCountry =
      sched?.holiday_country ||
      (typeof wf.trigger_config?.holiday_country === "string"
        ? wf.trigger_config.holiday_country
        : "CN");
    setFormHolidayCountry(
      (HOLIDAY_COUNTRIES.includes(rawCountry as HolidayCountry)
        ? rawCountry
        : "CN") as HolidayCountry,
    );
    setFormWorkdaysOnly(
      sched?.workdays_only ??
        (typeof wf.trigger_config?.workdays_only === "boolean"
          ? wf.trigger_config.workdays_only
          : true),
    );
    setFormSteps(
      wf.steps.length > 0
        ? wf.steps.map((s, idx) => hydrateBuilderStep(s, idx))
        : [createBuilderStep("notify", 0)],
    );
    setScheduleAccordionIds([]);
    setRetryAccordionIds([]);
    setModalHolidayDate(todayIsoDate());
    setModalHolidayResult(null);
    setEditorOpen(true);
  }

  function updateStep(uid: string, updater: (prev: BuilderStep) => BuilderStep) {
    setFormSteps((prev) => prev.map((step) => (step.uid === uid ? updater(step) : step)));
  }

  function moveStep(index: number, delta: -1 | 1) {
    setFormSteps((prev) => {
      const target = index + delta;
      if (target < 0 || target >= prev.length) return prev;
      const copy = [...prev];
      const [moved] = copy.splice(index, 1);
      copy.splice(target, 0, moved);
      return copy;
    });
  }

  function removeStep(uid: string) {
    setFormSteps((prev) => prev.filter((step) => step.uid !== uid));
  }

  function addStep() {
    setFormSteps((prev) => [...prev, createBuilderStep("notify", prev.length)]);
  }

  async function handleSaveWorkflow() {
    const name = formName.trim();
    if (!name) {
      setFormError(t("workflows.dialog.requiredError"));
      return;
    }
    if (formSteps.length === 0) {
      setFormError(tOps("ops.workflows.emptyStepsError"));
      return;
    }

    const backendTriggerType: WorkflowTriggerType =
      formTriggerChoice === "table_change" || formTriggerChoice === "file_ingested"
        ? "event"
        : formTriggerChoice;

    const triggerConfig: Record<string, unknown> =
      formTriggerChoice === "schedule"
        ? {
            cron_expr: formCron.trim() || "0 17 * * 1-5",
            timezone: formTimezone,
            holiday_country: formHolidayCountry,
            workdays_only: formWorkdaysOnly,
            dedupe_window_sec: 600,
          }
        : formTriggerChoice === "table_change"
          ? { event_type: "base.record.upserted", dedupe_window_sec: 600 }
          : formTriggerChoice === "file_ingested"
            ? { event_type: "vfs.file.upserted", dedupe_window_sec: 600 }
            : { dedupe_window_sec: 600 };

    const stepsPayload: WorkflowStep[] = [];
    for (let idx = 0; idx < formSteps.length; idx += 1) {
      const s = formSteps[idx];
      const stepName = s.name.trim() || `${s.type}_${idx + 1}`;
      let nextConfig: Record<string, unknown> = { ...s.config };

      if (s.type === "table_upsert") {
        const { fields: _oldFields, ...restCfg } = nextConfig;
        void _oldFields;
        const dataMap = recordFromKvRows(s.kvRows);
        nextConfig = {
          ...restCfg,
          table_slug: String(restCfg.table_slug ?? "").trim(),
          ...(Object.keys(dataMap).length > 0 ? { data: dataMap } : {}),
        };
        if (Object.keys(dataMap).length === 0) {
          delete nextConfig.data;
        }
      } else if (s.type === "http_webhook") {
        const { payload_summary: _droppedSummary, ...restCfg } = nextConfig;
        void _droppedSummary;
        const method = normalizeWebhookMethod(restCfg.method);
        const url = String(restCfg.url ?? "").trim();
        let bodyValue: unknown = undefined;
        if (s.bodyMode === "json") {
          const rawJson = (s.bodyJson ?? "").trim();
          if (rawJson) {
            try {
              bodyValue = JSON.parse(rawJson);
            } catch {
              setFormError(tOps("ops.workflows.stepConfig.bodyJsonInvalid", { step: stepName }));
              return;
            }
          }
        } else {
          const kvBody = recordFromKvRows(s.kvRows);
          if (Object.keys(kvBody).length > 0) {
            bodyValue = kvBody;
          }
        }
        nextConfig = {
          ...restCfg,
          url,
          method,
        };
        if (bodyValue !== undefined) {
          nextConfig.body = bodyValue;
        } else {
          delete nextConfig.body;
        }
      }

      stepsPayload.push({
        type: s.type,
        name: stepName,
        config: nextConfig,
      });
    }

    const payload: CreateWorkflowRequest = {
      name,
      run_as_service_principal: formServicePrincipal,
      trigger_type: backendTriggerType,
      trigger_config: triggerConfig,
      steps: stepsPayload,
      enabled: editingWorkflowId ? formEnabled : true,
      ...(formTriggerChoice === "schedule"
        ? {
            schedule: {
              cron_expr: formCron.trim() || "0 17 * * 1-5",
              timezone: formTimezone,
              holiday_country: formHolidayCountry,
              workdays_only: formWorkdaysOnly,
              misfire_policy: "skip",
            },
          }
        : {}),
    };

    setSaving(true);
    setFormError(null);
    try {
      if (editingWorkflowId) {
        const updated = await apiOps.updateWorkflow(editingWorkflowId, payload);
        setWorkflows((prev) =>
          prev.map((item) => (item.id === editingWorkflowId ? { ...item, ...updated } : item)),
        );
        toneToast.success(tOps("ops.workflows.updatedToast", { name }));
      } else {
        await api.createWorkflow(activeSpaceSlug, payload);
        toneToast.success(t("workflows.dialog.createdToast", { name }));
      }
      setEditorOpen(false);
      reload();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : t("workflows.dialog.createFailed"));
    } finally {
      setSaving(false);
    }
  }

  async function handleToggle(wf: WorkflowItem) {
    const prevEnabled = wf.enabled;
    const nextEnabled = !prevEnabled;
    setTogglingId(wf.id);
    try {
      const updated = await api.toggleWorkflow(wf.id, nextEnabled);
      const resolved = updated.enabled ?? nextEnabled;
      setWorkflows((prev) =>
        prev.map((item) => (item.id === wf.id ? { ...item, enabled: resolved } : item)),
      );
      toneToast.success(t("workflows.toggledToast"), {
        action: {
          label: t("common.undo"),
          onClick: () => {
            void api
              .toggleWorkflow(wf.id, prevEnabled)
              .then((reverted) => {
                setWorkflows((prev) =>
                  prev.map((item) =>
                    item.id === wf.id
                      ? { ...item, enabled: reverted.enabled ?? prevEnabled }
                      : item,
                  ),
                );
              })
              .catch((err: unknown) => {
                toneToast.error(err instanceof Error ? err.message : t("workflows.toggleFailed"));
              });
          },
        },
      });
    } catch (err) {
      toneToast.error(err instanceof Error ? err.message : t("workflows.toggleFailed"));
    } finally {
      setTogglingId(null);
    }
  }

  async function handleDeleteWorkflow() {
    if (!deleteTarget || deleting) return;
    const target = deleteTarget;
    setDeleting(true);
    try {
      await apiOps.deleteWorkflow(target.id);
      setWorkflows((prev) => prev.filter((item) => item.id !== target.id));
      setDeleteTarget(null);
      toneToast.success(tOps("ops.workflows.deletedToast", { name: target.name }));
    } catch (err) {
      toneToast.error(err instanceof Error ? err.message : t("settings.deleteFailed"));
    } finally {
      setDeleting(false);
    }
  }

  const loadRunsForWorkflow = useCallback(
    async (wf: WorkflowItem) => {
      setLoadingRuns(true);
      setRunsError(null);
      setExpandedRunId(null);
      try {
        const list = await api.listWorkflowRuns(wf.id);
        setRuns(list);
        const top = list[0];
        if (top) {
          if (top.status === "waiting_approval") {
            onApprovalsChanged?.();
          }
          if (top.status === "waiting_approval" && !extractApprovalIdFromRun(top)) {
            void apiOps
              .getWorkflowRunDetail(top.id)
              .then((detail) => {
                setLatestRuns((prev) => ({ ...prev, [wf.id]: detail }));
                setRunDetails((prev) => ({ ...prev, [top.id]: detail }));
              })
              .catch(() => {
                setLatestRuns((prev) => ({ ...prev, [wf.id]: top as WorkflowRunDetail }));
              });
          } else {
            setLatestRuns((prev) => ({ ...prev, [wf.id]: top as WorkflowRunDetail }));
          }
        } else {
          setLatestRuns((prev) => ({ ...prev, [wf.id]: null }));
        }
      } catch (err) {
        setRuns([]);
        setRunsError(err instanceof Error ? err.message : tRef.current("workflows.loadFailed"));
      } finally {
        setLoadingRuns(false);
      }
    },
    [onApprovalsChanged],
  );

  async function handleTrigger(wf: WorkflowItem) {
    setTriggeringId(wf.id);
    try {
      const triggered = await api.triggerWorkflow(wf.id, { source: "manual_ui" });
      if (triggered) {
        setLatestRuns((prev) => ({ ...prev, [wf.id]: triggered as WorkflowRunDetail }));
      }
      onApprovalsChanged?.();
      toneToast.success(t("workflows.triggeredToast", { name: wf.name }));
      setHistoryWorkflow(wf);
      await loadRunsForWorkflow(wf);
      onApprovalsChanged?.();
    } catch (err) {
      toneToast.error(err instanceof Error ? err.message : t("workflows.triggerFailed"));
    } finally {
      setTriggeringId(null);
    }
  }

  function openHistoryDrawer(wf: WorkflowItem) {
    setHistoryWorkflow(wf);
    void loadRunsForWorkflow(wf);
  }

  async function expandRunById(run: WorkflowRunItem) {
    setExpandedRunId(run.id);
    if (runDetails[run.id]) return;
    setLoadingRunDetailId(run.id);
    try {
      const detail = await apiOps.getWorkflowRunDetail(run.id);
      setRunDetails((prev) => ({ ...prev, [run.id]: detail }));
    } catch {
      // Fallback to inline run.nodes if endpoint is not yet available
      setRunDetails((prev) => ({
        ...prev,
        [run.id]: { ...run, nodes: (run.nodes ?? []) as WorkflowNodeRunDetail[] },
      }));
    } finally {
      setLoadingRunDetailId(null);
    }
  }

  return (
    <div className="space-y-5">
      <TonePageHeader
        title={t("nav.automations")}
        status={
          workflows.length > 0 ? (
            <ToneBadge tone="neutral" className="tone-tabular">
              {t("common.itemsCount", { count: workflows.length })}
            </ToneBadge>
          ) : undefined
        }
        actions={
          <>
            {spaceOptions.length > 0 && (
              <div className="w-48 lg:hidden">
                <ToneSelect
                  size="sm"
                  value={activeSpaceSlug}
                  onValueChange={onSelectSpace}
                  options={spaceOptions}
                  aria-label={t("workflows.selectSpace")}
                />
              </div>
            )}
            <ToneButton variant="ghost" size="sm" loading={loading} onClick={reload}>
              <RefreshCw
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              {t("common.refresh")}
            </ToneButton>
            <ToneButton
              variant={!loading && workflows.length === 0 ? "secondary" : "primary"}
              size="sm"
              onClick={openCreateDialog}
            >
              <Plus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              {t("workflows.newWorkflow")}
            </ToneButton>
          </>
        }
      />

      {error && (
        <ToneAlert
          tone="destructive"
          dismissible
          onDismiss={() => setError(null)}
          action={
            <ToneButton variant="secondary" size="xs" onClick={reload}>
              {t("common.refresh")}
            </ToneButton>
          }
        >
          {error}
        </ToneAlert>
      )}

      {/* Workflows List */}
      {loading && workflows.length === 0 ? (
        <div className="space-y-3 py-4">
          <ToneSkeleton className="h-24 w-full" />
          <ToneSkeleton className="h-24 w-full" />
        </div>
      ) : workflows.length === 0 ? (
        <div className="py-10">
          <ToneEmptyState
            illustration="empty"
            title={t("workflows.emptyTitle")}
            description={t("workflows.emptyDesc")}
            action={
              <ToneButton variant="primary" size="sm" onClick={openCreateDialog}>
                <Plus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                {t("workflows.newWorkflow")}
              </ToneButton>
            }
          />
        </div>
      ) : (
        <div className="space-y-3">
          {workflows.map((wf) => {
            const sched = wf.schedule;
            const cfgCountry =
              sched?.holiday_country ||
              (typeof wf.trigger_config?.holiday_country === "string"
                ? wf.trigger_config.holiday_country
                : "");
            const cfgCron =
              sched?.cron_expr ||
              (typeof wf.trigger_config?.cron_expr === "string" ? wf.trigger_config.cron_expr : "");
            const cfgTz =
              sched?.timezone ||
              (typeof wf.trigger_config?.timezone === "string" ? wf.trigger_config.timezone : "");
            const cfgWorkdays =
              sched?.workdays_only ??
              (typeof wf.trigger_config?.workdays_only === "boolean"
                ? wf.trigger_config.workdays_only
                : false);
            const highlighted = initialTargetId === wf.id;

            const scheduleParts: string[] = [];
            if (cfgCron) scheduleParts.push(cfgCron);
            if (cfgTz) scheduleParts.push(cfgTz);
            if (cfgCountry) scheduleParts.push(cfgCountry);
            if (cfgWorkdays) scheduleParts.push(t("workflows.workdaysOnly"));

            const latestRun = latestRuns[wf.id] ?? null;
            const triggerLabel = formatTriggerLabel(wf.trigger_type, wf.trigger_config, t);
            const { steps: pipelineSteps, currentIndex: stepperIndex } =
              resolveWorkflowPipelineStepper(wf, latestRun, triggerLabel, formatStepLabel);
            const latestDuration = latestRun
              ? formatRunDuration(latestRun.started_at, latestRun.finished_at)
              : null;
            const latestRunTimestamp =
              latestRun && (latestRun.started_at || latestRun.created_at)
                ? new Date((latestRun.started_at || latestRun.created_at) as string).toLocaleString(
                    toneLocale === "zh" ? "zh-CN" : "en-US",
                  )
                : null;
            const isLatestWaitingApproval = latestRun?.status === "waiting_approval";
            const latestApprovalId = latestRun ? extractApprovalIdFromRun(latestRun) : undefined;

            return (
              <ToneCard
                key={wf.id}
                className={toneCn(highlighted && "ring-1 ring-[var(--tone-border-strong)]")}
              >
                <ToneCardContent className="flex flex-col gap-3.5 p-4">
                  {/* Top Row: Name & Status Badges on Left, Actions on Right */}
                  <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <Workflow
                        className="h-4 w-4 shrink-0 text-[var(--tone-ink-muted)]"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                      <span className="truncate text-[length:var(--tone-text-base)] font-semibold text-[var(--tone-ink)]">
                        {wf.name}
                      </span>
                      <ToneBadge tone={wf.enabled ? "success" : "neutral"}>
                        {wf.enabled
                          ? tOps("ops.workflows.statusActive")
                          : tOps("ops.workflows.statusPaused")}
                      </ToneBadge>
                      {latestRun && (
                        <ToneBadge tone={runStatusTone(latestRun.status)}>
                          {formatRunStatus(latestRun.status, t)}
                        </ToneBadge>
                      )}
                      {latestDuration && (
                        <span className="font-sans tone-tabular text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                          {latestDuration}
                        </span>
                      )}
                    </div>

                    <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                      {isLatestWaitingApproval && onNavigateUri && (
                        <ToneButton
                          variant="secondary"
                          size="sm"
                          onClick={() =>
                            onNavigateUri(
                              buildFdbUri({
                                spaceSlug: activeSpaceSlug,
                                kind: "approval",
                                target: latestApprovalId,
                              }),
                            )
                          }
                        >
                          <ArrowUpRight
                            className="h-3.5 w-3.5"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                          {tOps("ops.workflows.openApproval")}
                        </ToneButton>
                      )}

                      <ToneButton
                        variant="secondary"
                        size="sm"
                        loading={togglingId === wf.id}
                        onClick={() => void handleToggle(wf)}
                      >
                        {wf.enabled ? (
                          <Pause
                            className="h-3.5 w-3.5"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        ) : (
                          <Play
                            className="h-3.5 w-3.5"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        )}
                        {wf.enabled
                          ? tOps("ops.workflows.pauseBtn")
                          : tOps("ops.workflows.enableBtn")}
                      </ToneButton>

                      <ToneButton
                        variant="secondary"
                        size="sm"
                        onClick={() => openHistoryDrawer(wf)}
                      >
                        <History
                          className="h-3.5 w-3.5"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                        {t("workflows.historyBtn")}
                      </ToneButton>

                      <ToneButton
                        variant="secondary"
                        size="sm"
                        loading={triggeringId === wf.id}
                        onClick={() => void handleTrigger(wf)}
                      >
                        <Play
                          className="h-3.5 w-3.5"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                        {triggeringId === wf.id ? t("workflows.runningNow") : t("workflows.runNow")}
                      </ToneButton>

                      <ToneTooltip content={tOps("ops.workflows.editBtn")}>
                        <ToneButton
                          variant="ghost"
                          size="icon-sm"
                          aria-label={`${tOps("ops.workflows.editBtn")} ${wf.name}`}
                          className="tone-touch-target"
                          onClick={() => openEditDialog(wf)}
                        >
                          <Pencil
                            className="h-3.5 w-3.5"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        </ToneButton>
                      </ToneTooltip>

                      <ToneTooltip content={tOps("ops.workflows.deleteBtn")}>
                        <ToneButton
                          variant="ghost"
                          size="icon-sm"
                          aria-label={`${tOps("ops.workflows.deleteBtn")} ${wf.name}`}
                          className="tone-touch-target text-[var(--tone-ink-muted)] hover:bg-[var(--tone-danger-soft)] hover:text-[var(--tone-danger-ink)]"
                          onClick={() => setDeleteTarget(wf)}
                        >
                          <Trash2
                            className="h-3.5 w-3.5"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        </ToneButton>
                      </ToneTooltip>
                    </div>
                  </div>

                  {/* Full-Width Visual Pipeline Stepper: Trigger -> Step 1 -> Step 2 ... */}
                  <div className="tone-scrollbar w-full min-w-0 overflow-x-auto pb-1">
                    <ToneStepper
                      steps={pipelineSteps}
                      currentIndex={stepperIndex}
                      orientation="horizontal"
                    />
                  </div>

                  {(scheduleParts.length > 0 || latestRunTimestamp) && (
                    <div className="flex flex-wrap items-center justify-between gap-2 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                      {scheduleParts.length > 0 ? (
                        <div className="tone-tabular flex flex-wrap items-center gap-1.5 font-mono">
                          <Clock
                            className="h-3.5 w-3.5 shrink-0"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                          <span>{scheduleParts.join(" · ")}</span>
                        </div>
                      ) : (
                        <span />
                      )}
                      {latestRunTimestamp && (
                        <span className="font-sans tone-tabular">
                          {tOps("ops.workflows.latestRun")}: {latestRunTimestamp}
                        </span>
                      )}
                    </div>
                  )}
                </ToneCardContent>
              </ToneCard>
            );
          })}
        </div>
      )}

      {/* Create / Edit Workflow Multi-Step Visual Builder Dialog */}
      <ToneDialog
        open={editorOpen}
        onClose={() => {
          if (!saving) setEditorOpen(false);
        }}
        closeDisabled={saving}
        title={editingWorkflowId ? tOps("ops.workflows.editTitle") : t("workflows.dialog.title")}
        maxWidth="lg"
        locale={toneLocale}
        footer={
          <>
            <ToneButton
              variant="secondary"
              size="sm"
              disabled={saving}
              onClick={() => setEditorOpen(false)}
            >
              {t("common.cancel")}
            </ToneButton>
            <ToneButton
              variant="primary"
              size="sm"
              loading={saving}
              onClick={() => void handleSaveWorkflow()}
            >
              {editingWorkflowId ? tOps("ops.workflows.saveChanges") : t("workflows.dialog.submit")}
            </ToneButton>
          </>
        }
      >
        <div className="space-y-4">
          {formError && <ToneAlert tone="destructive">{formError}</ToneAlert>}

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <ToneLabel htmlFor="wf-name" required>
                {t("workflows.dialog.name")}
              </ToneLabel>
              <ToneInput
                id="wf-name"
                value={formName}
                onChange={(e) => {
                  setFormName(e.target.value);
                  if (formError) setFormError(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !shouldIgnoreEnterForIME(e, false)) {
                    e.preventDefault();
                    void handleSaveWorkflow();
                  }
                }}
                placeholder={t("workflows.dialog.namePlaceholder")}
              />
            </div>

            <div className="space-y-1.5">
              <ToneLabel htmlFor="wf-trigger">{t("workflows.dialog.triggerType")}</ToneLabel>
              <ToneSelect
                id="wf-trigger"
                value={formTriggerChoice}
                onValueChange={(v) => setFormTriggerChoice(v as TriggerUiChoice)}
                options={triggerOptions}
                aria-label={t("workflows.dialog.triggerType")}
              />
            </div>
          </div>

          {/* Schedule Config: Quick Presets Upfront, Advanced Cron & Holiday Strategy Collapsed on Demand */}
          {formTriggerChoice === "schedule" && (
            <div className="space-y-2.5 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="tone-tabular inline-flex items-center gap-1.5 font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]">
                  <Clock
                    className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {formCron} · {formTimezone} · {formHolidayCountry}
                  {formWorkdaysOnly ? ` · ${t("workflows.workdaysOnly")}` : ""}
                </span>
                <div className="flex flex-wrap items-center gap-1.5">
                  <ToneButton
                    variant={formCron === "0 17 * * 1-5" ? "secondary" : "ghost"}
                    size="xs"
                    onClick={() => setFormCron("0 17 * * 1-5")}
                  >
                    {t("workflows.dialog.cronPresetWorkday")}
                  </ToneButton>
                  <ToneButton
                    variant={formCron === "0 9 * * *" ? "secondary" : "ghost"}
                    size="xs"
                    onClick={() => setFormCron("0 9 * * *")}
                  >
                    {t("workflows.dialog.cronPresetMorning")}
                  </ToneButton>
                </div>
              </div>

              <ToneAccordion
                type="multiple"
                value={scheduleAccordionIds}
                onValueChange={setScheduleAccordionIds}
                items={[
                  {
                    id: "schedule-advanced",
                    title: `${t("setup.provider.advanced")} · ${t("workflows.dialog.cron")} / ${t("workflows.dialog.holidayCountry")}`,
                    content: (
                      <div className="space-y-3 pt-1">
                        <div className="grid gap-3 sm:grid-cols-3">
                          <div className="space-y-1.5">
                            <ToneLabel htmlFor="wf-cron">{t("workflows.dialog.cron")}</ToneLabel>
                            <ToneInput
                              id="wf-cron"
                              size="sm"
                              value={formCron}
                              onChange={(e) => setFormCron(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === "Enter" && !shouldIgnoreEnterForIME(e, false)) {
                                  e.preventDefault();
                                  void handleSaveWorkflow();
                                }
                              }}
                              className="tone-tabular font-mono"
                            />
                          </div>

                          <div className="space-y-1.5">
                            <ToneLabel htmlFor="wf-tz">{t("workflows.dialog.timezone")}</ToneLabel>
                            <ToneSelect
                              id="wf-tz"
                              size="sm"
                              value={formTimezone}
                              onValueChange={setFormTimezone}
                              options={TIMEZONE_OPTIONS}
                              aria-label={t("workflows.dialog.timezone")}
                            />
                          </div>

                          <div className="space-y-1.5">
                            <ToneLabel htmlFor="wf-country">
                              {t("workflows.dialog.holidayCountry")}
                            </ToneLabel>
                            <ToneSelect
                              id="wf-country"
                              size="sm"
                              value={formHolidayCountry}
                              onValueChange={(v) => {
                                setFormHolidayCountry(v as HolidayCountry);
                                setModalHolidayResult(null);
                              }}
                              options={countryOptions}
                              aria-label={t("workflows.dialog.holidayCountry")}
                            />
                          </div>
                        </div>

                        <ToneSwitch
                          checked={formWorkdaysOnly}
                          onCheckedChange={setFormWorkdaysOnly}
                          label={t("workflows.dialog.workdaysOnly")}
                          locale={toneLocale}
                        />

                        <ToneSwitch
                          checked={formServicePrincipal}
                          onCheckedChange={setFormServicePrincipal}
                          label={t("workflows.dialog.servicePrincipal")}
                          locale={toneLocale}
                        />
                      </div>
                    ),
                  },
                  {
                    id: "holiday-test",
                    title: tOps("ops.workflows.testHolidayToggle"),
                    icon: (
                      <CalendarCheck2
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                    ),
                    content: (
                      <div className="space-y-3 pt-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <div className="w-40">
                            <ToneInput
                              id="wf-holiday-test"
                              size="sm"
                              type="date"
                              value={modalHolidayDate}
                              onChange={(e) => {
                                setModalHolidayDate(e.target.value);
                                setModalHolidayResult(null);
                              }}
                              onKeyDown={(e) => {
                                if (e.key === "Enter" && !shouldIgnoreEnterForIME(e, false)) {
                                  e.preventDefault();
                                  void handleCheckModalHoliday();
                                }
                              }}
                              className="font-sans tone-tabular"
                              aria-label={t("workflows.holiday.date")}
                            />
                          </div>
                          <ToneButton
                            variant="secondary"
                            size="sm"
                            loading={checkingModalHoliday}
                            onClick={() => void handleCheckModalHoliday()}
                          >
                            {t("workflows.holiday.checkBtn")}
                          </ToneButton>
                          <ToneButton
                            variant="ghost"
                            size="sm"
                            onClick={() => setImportIcsOpen((prev) => !prev)}
                          >
                            {tOps("ops.workflows.importHolidaysBtn")}
                          </ToneButton>
                          {modalHolidayResult && (
                            <div className="flex flex-wrap items-center gap-2 text-[length:var(--tone-text-sm)]">
                              <ToneBadge
                                tone={modalHolidayResult.is_workday ? "success" : "warning"}
                              >
                                {modalHolidayResult.is_workday
                                  ? t("workflows.holiday.workday")
                                  : t("workflows.holiday.offday")}
                              </ToneBadge>
                              {modalHolidayResult.name && (
                                <span className="font-medium text-[var(--tone-ink)]">
                                  {modalHolidayResult.name}
                                </span>
                              )}
                            </div>
                          )}
                        </div>

                        {importIcsOpen && (
                          <div className="space-y-2">
                            <ToneTextarea
                              rows={3}
                              value={importIcsText}
                              onChange={(e) => setImportIcsText(e.target.value)}
                              placeholder={tOps("ops.workflows.importHolidaysPlaceholder")}
                              aria-label={tOps("ops.workflows.importHolidaysBtn")}
                              className="font-mono! sm:text-[length:var(--tone-text-xs)]"
                            />
                            <div className="flex justify-end">
                              <ToneButton
                                variant="secondary"
                                size="xs"
                                loading={importingHolidays}
                                disabled={!importIcsText.trim()}
                                onClick={() => void handleImportHolidays()}
                              >
                                {tOps("ops.workflows.importHolidaysSubmit")}
                              </ToneButton>
                            </div>
                          </div>
                        )}
                      </div>
                    ),
                  },
                ]}
              />
            </div>
          )}

          {formTriggerChoice !== "schedule" && (
            <ToneAccordion
              type="single"
              items={[
                {
                  id: "trigger-advanced",
                  title: t("setup.provider.advanced"),
                  content: (
                    <div className="pt-1">
                      <ToneSwitch
                        checked={formServicePrincipal}
                        onCheckedChange={setFormServicePrincipal}
                        label={t("workflows.dialog.servicePrincipal")}
                        locale={toneLocale}
                      />
                    </div>
                  ),
                },
              ]}
            />
          )}

          {/* Multi-Step Visual Pipeline Builder */}
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[length:var(--tone-text-caption)] font-semibold text-[var(--tone-ink)]">
                  {tOps("ops.workflows.stepsTitle")}
                </span>
                <span className="text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                  {tOps("ops.workflows.templateHintLabel")}{" "}
                  <code className="font-mono text-[var(--tone-ink-secondary)]">
                    {"{{trigger.*}}"}
                  </code>{" "}
                  <code className="font-mono text-[var(--tone-ink-secondary)]">
                    {"{{steps.*}}"}
                  </code>
                </span>
              </div>

              <ToneButton variant="secondary" size="xs" onClick={addStep}>
                <Plus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                {tOps("ops.workflows.addStep")}
              </ToneButton>
            </div>

            <div className="space-y-2.5">
              {formSteps.map((step, idx) => {
                const setCfg = (key: string, value: unknown) =>
                  updateStep(step.uid, (prev) => ({
                    ...prev,
                    config: { ...prev.config, [key]: value },
                  }));

                return (
                  <div
                    key={step.uid}
                    className="space-y-3 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-3.5"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-1 flex-wrap items-center gap-2">
                        <ToneBadge tone="neutral" className="tone-tabular">
                          {idx + 1}
                        </ToneBadge>
                        <div className="w-44">
                          <ToneSelect
                            size="sm"
                            value={step.type}
                            onValueChange={(nextType) => {
                              const next = createBuilderStep(
                                nextType as BuilderStepType,
                                idx,
                                spaceTables[0]?.slug ?? "",
                              );
                              updateStep(step.uid, () => ({ ...next, uid: step.uid }));
                            }}
                            options={stepTypeOptions}
                            aria-label={tOps("ops.workflows.stepConfig.type")}
                          />
                        </div>
                        <div className="w-36">
                          <ToneInput
                            size="sm"
                            value={step.name}
                            onChange={(e) =>
                              updateStep(step.uid, (prev) => ({ ...prev, name: e.target.value }))
                            }
                            onKeyDown={(e) => {
                              if (e.key === "Enter" && shouldIgnoreEnterForIME(e, false)) {
                                e.stopPropagation();
                              }
                            }}
                            placeholder={tOps("ops.workflows.stepConfig.name")}
                            aria-label={tOps("ops.workflows.stepConfig.name")}
                            className="font-mono"
                          />
                        </div>
                      </div>

                      <div className="flex items-center gap-1">
                        <ToneButton
                          variant="ghost"
                          size="icon-sm"
                          disabled={idx === 0}
                          aria-label={tOps("ops.workflows.moveUp")}
                          className="tone-touch-target"
                          onClick={() => moveStep(idx, -1)}
                        >
                          <ArrowUp
                            className="h-3.5 w-3.5"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        </ToneButton>
                        <ToneButton
                          variant="ghost"
                          size="icon-sm"
                          disabled={idx === formSteps.length - 1}
                          aria-label={tOps("ops.workflows.moveDown")}
                          className="tone-touch-target"
                          onClick={() => moveStep(idx, 1)}
                        >
                          <ArrowDown
                            className="h-3.5 w-3.5"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        </ToneButton>
                        <ToneButton
                          variant="ghost"
                          size="icon-sm"
                          disabled={formSteps.length <= 1}
                          aria-label={tOps("ops.workflows.removeStep")}
                          className="tone-touch-target"
                          onClick={() => removeStep(step.uid)}
                        >
                          <X
                            className="h-3.5 w-3.5"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        </ToneButton>
                      </div>
                    </div>

                    {/* Step-Type Specific Fields */}
                    {step.type === "notify" && (
                      <ToneInput
                        size="sm"
                        value={String(step.config.message ?? "")}
                        onChange={(e) => setCfg("message", e.target.value)}
                        placeholder={tOps("ops.workflows.stepConfig.message")}
                        aria-label={tOps("ops.workflows.stepConfig.message")}
                      />
                    )}

                    {step.type === "approval_gate" && (
                      <div className="grid gap-2.5 sm:grid-cols-3">
                        <div className="sm:col-span-2">
                          <ToneInput
                            size="sm"
                            value={String(step.config.title ?? "")}
                            onChange={(e) => setCfg("title", e.target.value)}
                            placeholder={tOps("ops.workflows.stepConfig.approvalTitle")}
                            aria-label={tOps("ops.workflows.stepConfig.approvalTitle")}
                          />
                        </div>
                        <ToneSelect
                          size="sm"
                          value={String(step.config.risk_level ?? "medium")}
                          onValueChange={(v) => setCfg("risk_level", v)}
                          options={riskLevelOptions}
                          aria-label={tOps("ops.workflows.stepConfig.riskLevel")}
                        />
                      </div>
                    )}

                    {step.type === "agent_prompt" && (
                      <ToneTextarea
                        rows={2}
                        value={String(step.config.prompt ?? "")}
                        onChange={(e) => setCfg("prompt", e.target.value)}
                        placeholder={tOps("ops.workflows.stepConfig.prompt")}
                        aria-label={tOps("ops.workflows.stepConfig.prompt")}
                      />
                    )}

                    {step.type === "http_webhook" && (
                      <div className="space-y-2.5">
                        <div className="grid gap-2.5 sm:grid-cols-12">
                          <div className="sm:col-span-3">
                            <ToneSelect
                              size="sm"
                              value={normalizeWebhookMethod(step.config.method)}
                              onValueChange={(v) => setCfg("method", v)}
                              options={WEBHOOK_METHOD_OPTIONS}
                              aria-label={tOps("ops.workflows.stepConfig.webhookMethod")}
                            />
                          </div>
                          <div className="sm:col-span-9">
                            <ToneInput
                              size="sm"
                              value={String(step.config.url ?? "")}
                              onChange={(e) => setCfg("url", e.target.value)}
                              placeholder="https://hooks.internal/events"
                              aria-label={tOps("ops.workflows.stepConfig.webhookUrl")}
                              className="font-mono"
                            />
                          </div>
                        </div>

                        <div className="space-y-2">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-secondary)]">
                              {tOps("ops.workflows.stepConfig.webhookBody")}
                            </span>
                            <div className="flex items-center gap-1">
                              <ToneButton
                                variant={(step.bodyMode ?? "kv") === "kv" ? "secondary" : "ghost"}
                                size="xs"
                                onClick={() => {
                                  updateStep(step.uid, (prev) => {
                                    let nextRows = prev.kvRows ?? [createKvRow()];
                                    const raw = (prev.bodyJson ?? "").trim();
                                    if (raw) {
                                      try {
                                        const parsed = JSON.parse(raw) as unknown;
                                        if (isPlainRecord(parsed) && isPrimitiveRecord(parsed)) {
                                          nextRows = kvRowsFromRecord(parsed);
                                        }
                                      } catch {
                                        // Keep existing kvRows if JSON is incomplete
                                      }
                                    }
                                    return { ...prev, bodyMode: "kv", kvRows: nextRows };
                                  });
                                }}
                              >
                                {tOps("ops.workflows.stepConfig.bodyModeKv")}
                              </ToneButton>
                              <ToneButton
                                variant={step.bodyMode === "json" ? "secondary" : "ghost"}
                                size="xs"
                                onClick={() => {
                                  updateStep(step.uid, (prev) => {
                                    const kvObj = recordFromKvRows(prev.kvRows);
                                    const nextJson =
                                      Object.keys(kvObj).length > 0
                                        ? JSON.stringify(kvObj, null, 2)
                                        : (prev.bodyJson ?? "");
                                    return { ...prev, bodyMode: "json", bodyJson: nextJson };
                                  });
                                }}
                              >
                                {tOps("ops.workflows.stepConfig.bodyModeJson")}
                              </ToneButton>
                            </div>
                          </div>

                          {(step.bodyMode ?? "kv") === "kv" ? (
                            <div className="space-y-1.5">
                              {(step.kvRows ?? [createKvRow()]).map((row) => (
                                <div
                                  key={row.uid}
                                  className="grid grid-cols-1 items-center gap-2 sm:grid-cols-12"
                                >
                                  <div className="sm:col-span-4">
                                    <ToneInput
                                      size="sm"
                                      value={row.key}
                                      onChange={(e) =>
                                        updateStep(step.uid, (prev) => ({
                                          ...prev,
                                          kvRows: (prev.kvRows ?? []).map((r) =>
                                            r.uid === row.uid ? { ...r, key: e.target.value } : r,
                                          ),
                                        }))
                                      }
                                      placeholder={tOps("ops.workflows.stepConfig.fieldKey")}
                                      aria-label={tOps("ops.workflows.stepConfig.fieldKey")}
                                      className="font-mono"
                                    />
                                  </div>
                                  <div className="sm:col-span-7">
                                    <ToneInput
                                      size="sm"
                                      value={row.value}
                                      onChange={(e) =>
                                        updateStep(step.uid, (prev) => ({
                                          ...prev,
                                          kvRows: (prev.kvRows ?? []).map((r) =>
                                            r.uid === row.uid ? { ...r, value: e.target.value } : r,
                                          ),
                                        }))
                                      }
                                      placeholder={`${tOps("ops.workflows.stepConfig.fieldValue")} ({{trigger.title}})`}
                                      aria-label={tOps("ops.workflows.stepConfig.fieldValue")}
                                    />
                                  </div>
                                  <div className="flex justify-end sm:col-span-1">
                                    <ToneButton
                                      variant="ghost"
                                      size="icon-sm"
                                      className="tone-touch-target"
                                      disabled={(step.kvRows ?? []).length <= 1}
                                      aria-label={tOps("ops.workflows.stepConfig.removeField")}
                                      onClick={() =>
                                        updateStep(step.uid, (prev) => ({
                                          ...prev,
                                          kvRows: (prev.kvRows ?? []).filter(
                                            (r) => r.uid !== row.uid,
                                          ),
                                        }))
                                      }
                                    >
                                      <X
                                        className="h-3.5 w-3.5"
                                        strokeWidth={TONE_ICON_STROKE}
                                        absoluteStrokeWidth
                                      />
                                    </ToneButton>
                                  </div>
                                </div>
                              ))}
                              <div>
                                <ToneButton
                                  variant="ghost"
                                  size="xs"
                                  onClick={() =>
                                    updateStep(step.uid, (prev) => ({
                                      ...prev,
                                      kvRows: [...(prev.kvRows ?? []), createKvRow()],
                                    }))
                                  }
                                >
                                  <Plus
                                    className="h-3.5 w-3.5"
                                    strokeWidth={TONE_ICON_STROKE}
                                    absoluteStrokeWidth
                                  />
                                  {tOps("ops.workflows.stepConfig.addField")}
                                </ToneButton>
                              </div>
                            </div>
                          ) : (
                            <ToneTextarea
                              rows={3}
                              value={step.bodyJson ?? ""}
                              onChange={(e) => {
                                updateStep(step.uid, (prev) => ({
                                  ...prev,
                                  bodyJson: e.target.value,
                                }));
                                if (formError) setFormError(null);
                              }}
                              placeholder='{"event": "{{trigger.title}}"}'
                              aria-label={tOps("ops.workflows.stepConfig.webhookBody")}
                              className="font-mono! sm:text-[length:var(--tone-text-xs)]"
                            />
                          )}
                        </div>
                      </div>
                    )}

                    {step.type === "table_upsert" &&
                      (() => {
                        const currentSlug = String(step.config.table_slug ?? "");
                        const tableSelectOptions: ToneSelectOption[] = spaceTables.map((tbl) => ({
                          value: tbl.slug,
                          label: `${tbl.name} (${tbl.slug})`,
                        }));
                        if (
                          currentSlug &&
                          !tableSelectOptions.some((opt) => opt.value === currentSlug)
                        ) {
                          tableSelectOptions.unshift({
                            value: currentSlug,
                            label: currentSlug,
                          });
                        }
                        const dataRows =
                          step.kvRows && step.kvRows.length > 0 ? step.kvRows : [createKvRow()];

                        return (
                          <div className="space-y-2.5">
                            {tableSelectOptions.length > 0 ? (
                              <ToneSelect
                                size="sm"
                                value={currentSlug}
                                onValueChange={(v) => setCfg("table_slug", v)}
                                options={tableSelectOptions}
                                placeholder={tOps("ops.workflows.stepConfig.selectTable")}
                                aria-label={tOps("ops.workflows.stepConfig.tableSlug")}
                              />
                            ) : (
                              <ToneInput
                                size="sm"
                                value={currentSlug}
                                onChange={(e) => setCfg("table_slug", e.target.value)}
                                placeholder={tOps("ops.workflows.stepConfig.tableSlug")}
                                aria-label={tOps("ops.workflows.stepConfig.tableSlug")}
                                className="font-mono"
                              />
                            )}

                            <div className="space-y-1.5">
                              <div className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-secondary)]">
                                {tOps("ops.workflows.stepConfig.tableFields")}
                              </div>
                              {dataRows.map((row) => (
                                <div
                                  key={row.uid}
                                  className="grid grid-cols-1 items-center gap-2 sm:grid-cols-12"
                                >
                                  <div className="sm:col-span-4">
                                    <ToneInput
                                      size="sm"
                                      value={row.key}
                                      onChange={(e) =>
                                        updateStep(step.uid, (prev) => {
                                          const base =
                                            prev.kvRows && prev.kvRows.length > 0
                                              ? prev.kvRows
                                              : dataRows;
                                          return {
                                            ...prev,
                                            kvRows: base.map((r) =>
                                              r.uid === row.uid ? { ...r, key: e.target.value } : r,
                                            ),
                                          };
                                        })
                                      }
                                      placeholder={tOps("ops.workflows.stepConfig.fieldKey")}
                                      aria-label={tOps("ops.workflows.stepConfig.fieldKey")}
                                      className="font-mono"
                                    />
                                  </div>
                                  <div className="sm:col-span-7">
                                    <ToneInput
                                      size="sm"
                                      value={row.value}
                                      onChange={(e) =>
                                        updateStep(step.uid, (prev) => {
                                          const base =
                                            prev.kvRows && prev.kvRows.length > 0
                                              ? prev.kvRows
                                              : dataRows;
                                          return {
                                            ...prev,
                                            kvRows: base.map((r) =>
                                              r.uid === row.uid
                                                ? { ...r, value: e.target.value }
                                                : r,
                                            ),
                                          };
                                        })
                                      }
                                      placeholder={`${tOps("ops.workflows.stepConfig.fieldValue")} ({{trigger.title}})`}
                                      aria-label={tOps("ops.workflows.stepConfig.fieldValue")}
                                    />
                                  </div>
                                  <div className="flex justify-end sm:col-span-1">
                                    <ToneButton
                                      variant="ghost"
                                      size="icon-sm"
                                      className="tone-touch-target"
                                      disabled={dataRows.length <= 1}
                                      aria-label={tOps("ops.workflows.stepConfig.removeField")}
                                      onClick={() =>
                                        updateStep(step.uid, (prev) => ({
                                          ...prev,
                                          kvRows: (prev.kvRows ?? dataRows).filter(
                                            (r) => r.uid !== row.uid,
                                          ),
                                        }))
                                      }
                                    >
                                      <X
                                        className="h-3.5 w-3.5"
                                        strokeWidth={TONE_ICON_STROKE}
                                        absoluteStrokeWidth
                                      />
                                    </ToneButton>
                                  </div>
                                </div>
                              ))}
                              <div>
                                <ToneButton
                                  variant="ghost"
                                  size="xs"
                                  onClick={() =>
                                    updateStep(step.uid, (prev) => ({
                                      ...prev,
                                      kvRows: [...(prev.kvRows ?? dataRows), createKvRow()],
                                    }))
                                  }
                                >
                                  <Plus
                                    className="h-3.5 w-3.5"
                                    strokeWidth={TONE_ICON_STROKE}
                                    absoluteStrokeWidth
                                  />
                                  {tOps("ops.workflows.stepConfig.addField")}
                                </ToneButton>
                              </div>
                            </div>
                          </div>
                        );
                      })()}

                    {step.type === "condition" && (
                      <div className="grid gap-2.5 sm:grid-cols-3">
                        <ToneInput
                          size="sm"
                          value={String(step.config.field ?? "")}
                          onChange={(e) => setCfg("field", e.target.value)}
                          placeholder={tOps("ops.workflows.stepConfig.conditionField")}
                          aria-label={tOps("ops.workflows.stepConfig.conditionField")}
                          className="font-mono"
                        />
                        <ToneSelect
                          size="sm"
                          value={String(step.config.operator ?? "not_empty")}
                          onValueChange={(v) => setCfg("operator", v)}
                          options={conditionOpOptions}
                          aria-label={tOps("ops.workflows.stepConfig.conditionOp")}
                        />
                        <ToneInput
                          size="sm"
                          value={String(step.config.value ?? "")}
                          onChange={(e) => setCfg("value", e.target.value)}
                          placeholder={tOps("ops.workflows.stepConfig.conditionValue")}
                          aria-label={tOps("ops.workflows.stepConfig.conditionValue")}
                        />
                      </div>
                    )}

                    {step.type === "kb_search" && (
                      <ToneInput
                        size="sm"
                        value={String(step.config.query ?? "")}
                        onChange={(e) => setCfg("query", e.target.value)}
                        placeholder={tOps("ops.workflows.stepConfig.kbQuery")}
                        aria-label={tOps("ops.workflows.stepConfig.kbQuery")}
                      />
                    )}

                    {/* Per-Step Retry Settings */}
                    <div className="border-t border-[var(--tone-border-subtle)] pt-1">
                      <ToneAccordion
                        type="single"
                        value={retryAccordionIds.includes(step.uid) ? [step.uid] : []}
                        onValueChange={(next) =>
                          setRetryAccordionIds((prev) =>
                            next.includes(step.uid)
                              ? prev.includes(step.uid)
                                ? prev
                                : [...prev, step.uid]
                              : prev.filter((id) => id !== step.uid),
                          )
                        }
                        items={[
                          {
                            id: step.uid,
                            title: tOps("ops.workflows.stepConfig.retryToggle"),
                            meta:
                              typeof step.config.max_retries === "number" &&
                              step.config.max_retries > 0
                                ? `${step.config.max_retries}×`
                                : undefined,
                            content: (
                              <div className="grid gap-2.5 pt-1 sm:grid-cols-2">
                                <div className="space-y-1">
                                  <ToneLabel htmlFor={`step-retries-${step.uid}`}>
                                    {tOps("ops.workflows.stepConfig.maxRetries")}
                                  </ToneLabel>
                                  <ToneInput
                                    id={`step-retries-${step.uid}`}
                                    size="sm"
                                    type="number"
                                    min={0}
                                    max={5}
                                    value={String(step.config.max_retries ?? 0)}
                                    onChange={(e) =>
                                      setCfg(
                                        "max_retries",
                                        Math.max(0, Number(e.target.value) || 0),
                                      )
                                    }
                                    className="font-sans tone-tabular"
                                  />
                                </div>
                                <div className="space-y-1">
                                  <ToneLabel htmlFor={`step-backoff-${step.uid}`}>
                                    {tOps("ops.workflows.stepConfig.retryBackoffMs")}
                                  </ToneLabel>
                                  <ToneInput
                                    id={`step-backoff-${step.uid}`}
                                    size="sm"
                                    type="number"
                                    min={100}
                                    step={100}
                                    value={String(step.config.retry_backoff_ms ?? 500)}
                                    onChange={(e) =>
                                      setCfg(
                                        "retry_backoff_ms",
                                        Math.max(100, Number(e.target.value) || 500),
                                      )
                                    }
                                    className="font-sans tone-tabular"
                                  />
                                </div>
                              </div>
                            ),
                          },
                        ]}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      </ToneDialog>

      {/* Run History Side Sheet with Expandable Step Logs */}
      <ToneSheet
        open={historyWorkflow !== null}
        onClose={() => setHistoryWorkflow(null)}
        side="right"
        locale={toneLocale}
        title={
          historyWorkflow ? t("workflows.historyTitle", { name: historyWorkflow.name }) : undefined
        }
        footer={
          historyWorkflow ? (
            <ToneButton
              variant="secondary"
              size="sm"
              loading={loadingRuns}
              onClick={() => void loadRunsForWorkflow(historyWorkflow)}
            >
              <RefreshCw
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              {t("common.refresh")}
            </ToneButton>
          ) : undefined
        }
      >
        <div className="space-y-3">
          {runsError && (
            <ToneAlert
              tone="destructive"
              action={
                historyWorkflow ? (
                  <ToneButton
                    variant="secondary"
                    size="xs"
                    loading={loadingRuns}
                    onClick={() => void loadRunsForWorkflow(historyWorkflow)}
                  >
                    {t("common.refresh")}
                  </ToneButton>
                ) : undefined
              }
            >
              {runsError}
            </ToneAlert>
          )}

          {loadingRuns ? (
            <div className="py-4">
              <ToneSkeleton variant="text" lines={5} />
            </div>
          ) : runs.length === 0 ? (
            <ToneEmptyState
              compact
              illustration="inbox"
              title={t("workflows.historyEmpty")}
              description={t("workflows.historyEmptyDesc")}
            />
          ) : (
            <ToneAccordion
              type="single"
              value={expandedRunId ? [expandedRunId] : []}
              onValueChange={(next) => {
                const nextId = next[0] ?? null;
                if (!nextId) {
                  setExpandedRunId(null);
                  return;
                }
                const targetRun = runs.find((r) => r.id === nextId);
                if (targetRun) void expandRunById(targetRun);
              }}
              items={runs.map((run): ToneAccordionItem => {
                const detail = runDetails[run.id];
                const nodes = (detail?.nodes ?? run.nodes ?? []) as WorkflowNodeRunDetail[];
                const approvalId = extractApprovalIdFromRun(run, detail);
                const isWaitingApproval = run.status === "waiting_approval";
                const durationLabel = formatRunDuration(run.started_at, run.finished_at);
                const startedAtLabel =
                  run.started_at || run.created_at
                    ? new Date((run.started_at || run.created_at) as string).toLocaleString(
                        toneLocale === "zh" ? "zh-CN" : "en-US",
                      )
                    : "";

                const nodeTimelineItems: ToneTimelineItem[] = nodes.map((node, nIdx) => {
                  const outSummary = formatNodeOutputSummary(node.output ?? node.output_json);
                  return {
                    id: node.id || `${run.id}-n-${nIdx}`,
                    title: `${(node.step_index ?? nIdx) + 1}. ${formatStepLabel(node.step_type)}`,
                    time:
                      typeof node.attempt === "number" && node.attempt > 1
                        ? tOps("ops.workflows.stepAttempt", { attempt: node.attempt })
                        : "",
                    tone: timelineToneFromStatus(node.status),
                    badge: (
                      <ToneBadge tone={runStatusTone(node.status)}>
                        {formatRunStatus(node.status, t)}
                      </ToneBadge>
                    ),
                    detail: outSummary || undefined,
                    meta: node.error ? (
                      <ToneCallout tone="destructive" title={null} locale={toneLocale}>
                        {node.error}
                      </ToneCallout>
                    ) : undefined,
                  };
                });

                return {
                  id: run.id,
                  title: (
                    <span className="inline-flex min-w-0 flex-wrap items-center gap-2">
                      <ToneBadge tone={runStatusTone(run.status)}>
                        {formatRunStatus(run.status, t)}
                      </ToneBadge>
                      <span className="font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                        {run.id.slice(0, 8)}
                      </span>
                      <span className="font-sans tone-tabular text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]">
                        {t("workflows.runStepInfo", {
                          step: (run.current_step_index ?? 0) + 1,
                          depth: run.depth ?? 0,
                        })}
                      </span>
                    </span>
                  ),
                  meta: durationLabel || startedAtLabel || undefined,
                  content: (
                    <div className="space-y-3 pt-1">
                      {startedAtLabel && durationLabel && (
                        <div className="font-sans tone-tabular text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                          {startedAtLabel}
                        </div>
                      )}

                      <div className="space-y-2.5 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] p-3.5">
                        <div className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-secondary)]">
                          {tOps("ops.workflows.nodeLogs")}
                        </div>

                        {loadingRunDetailId === run.id ? (
                          <ToneSkeleton variant="text" lines={3} />
                        ) : nodes.length === 0 ? (
                          <p className="text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
                            {tOps("ops.workflows.noNodeLogs")}
                          </p>
                        ) : (
                          <ToneTimeline items={nodeTimelineItems} />
                        )}
                      </div>

                      {isWaitingApproval && onNavigateUri && (
                        <div>
                          <ToneButton
                            variant="secondary"
                            size="xs"
                            onClick={() =>
                              onNavigateUri(
                                buildFdbUri({
                                  spaceSlug: activeSpaceSlug,
                                  kind: "approval",
                                  target: approvalId,
                                }),
                              )
                            }
                          >
                            <ArrowUpRight
                              className="h-3.5 w-3.5"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                            {tOps("ops.workflows.openApproval")}
                          </ToneButton>
                        </div>
                      )}

                      {(run.error || run.status === "failed") && (
                        <div className="space-y-2">
                          {run.error && (
                            <ToneCallout tone="destructive" title={null} locale={toneLocale}>
                              {run.error}
                            </ToneCallout>
                          )}
                          {historyWorkflow && (
                            <div>
                              <ToneButton
                                variant="secondary"
                                size="xs"
                                loading={triggeringId === historyWorkflow.id}
                                onClick={() => void handleTrigger(historyWorkflow)}
                              >
                                <Play
                                  className="h-3 w-3"
                                  strokeWidth={TONE_ICON_STROKE}
                                  absoluteStrokeWidth
                                />
                                {tOps("ops.settings.jobs.retryBtn")}
                              </ToneButton>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  ),
                };
              })}
            />
          )}
        </div>
      </ToneSheet>

      {/* Delete Workflow Confirm */}
      <ToneConfirmDialog
        open={deleteTarget !== null}
        onClose={() => {
          if (!deleting) setDeleteTarget(null);
        }}
        onConfirm={() => void handleDeleteWorkflow()}
        title={tOps("ops.workflows.deleteTitle")}
        message={
          deleteTarget
            ? tOps("ops.workflows.deleteConfirm", { name: deleteTarget.name })
            : undefined
        }
        confirmLabel={t("common.delete")}
        cancelLabel={t("common.cancel")}
        destructive
        loading={deleting}
        locale={toneLocale}
      />
    </div>
  );
}
