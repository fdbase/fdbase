import { FlaskConical, Play } from "lucide-react";
import { useMemo, useState } from "react";

import { api } from "@/api";
import { ToneAgentPlanCard, type ToneAgentPlanStep } from "@/components/tone/agent-plan-card";
import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneDialog } from "@/components/ui/dialog";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneLabel } from "@/components/ui/label";
import { ToneSeparator } from "@/components/ui/separator";
import { ToneStatefulButton } from "@/components/ui/stateful-button";
import { ToneTextarea } from "@/components/ui/textarea";
import { ToneThinkingShimmer } from "@/components/ui/thinking-shimmer";
import { toneToast } from "@/components/ui/toaster";
import { ToneToolTrace, type ToneToolTraceStep } from "@/components/ui/tool-trace";
import { useI18n } from "@/lib/i18n";
import { apiWorkflowsStudio, type WorkflowRunDetailV2 } from "@/lib/api-workflows-studio";

import { STEP_TYPE_META, type WorkflowDraft } from "./workflow-types";

export interface WorkflowDryRunModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  spaceSlug: string;
  workflowId?: string;
  workflowName: string;
  draft?: WorkflowDraft;
  initialPayload?: Record<string, unknown>;
  onRunCompleted?: () => void;
}

export function WorkflowDryRunModal({
  open,
  onOpenChange,
  spaceSlug,
  workflowId,
  workflowName,
  draft,
  initialPayload,
  onRunCompleted,
}: WorkflowDryRunModalProps) {
  const { toneLocale } = useI18n();
  const isZh = toneLocale === "zh";

  const defaultSeedText = useMemo(() => {
    const seed = initialPayload ||
      draft?.sample_trigger_event || { title: "Sample Run", priority: "high" };
    return JSON.stringify(seed, null, 2);
  }, [initialPayload, draft?.sample_trigger_event]);

  const [payloadDraft, setPayloadDraft] = useState<string | null>(null);
  const payloadText = payloadDraft ?? defaultSeedText;
  const [parseErr, setParseErr] = useState("");
  const [runningMode, setRunningMode] = useState<"dry" | "real" | null>(null);
  const [result, setResult] = useState<WorkflowRunDetailV2 | null>(null);

  const handleClose = () => {
    setPayloadDraft(null);
    setParseErr("");
    setResult(null);
    onOpenChange(false);
  };

  const parsePayload = (): Record<string, unknown> | null => {
    try {
      const parsed = JSON.parse(payloadText || "{}");
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        setParseErr(isZh ? "触发数据必须是 JSON 对象" : "Trigger payload must be a JSON object");
        return null;
      }
      setParseErr("");
      return parsed as Record<string, unknown>;
    } catch (err) {
      setParseErr(err instanceof Error ? err.message : "Invalid JSON");
      return null;
    }
  };

  const handleDryRun = async () => {
    const payload = parsePayload();
    if (!payload) return;
    setRunningMode("dry");
    try {
      let run: WorkflowRunDetailV2;
      if (draft) {
        run = await apiWorkflowsStudio.dryRunWorkflowDraft(spaceSlug, {
          name: draft.name || workflowName || "Draft",
          trigger_type: draft.trigger_type,
          trigger_config: draft.trigger_config,
          steps: draft.steps,
          trigger_event: payload,
        });
      } else if (workflowId) {
        run = await apiWorkflowsStudio.dryRunWorkflow(workflowId, {
          trigger_event: payload,
        });
      } else {
        throw new Error("Missing workflow or draft");
      }
      setResult(run);
      onRunCompleted?.();
      toneToast.success(
        isZh ? "模拟试跑完成（零外部副作用）" : "Dry-run completed with 0 side effects",
      );
    } catch (err) {
      toneToast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setRunningMode(null);
    }
  };

  const handleRealRun = async () => {
    if (!workflowId) return;
    const payload = parsePayload();
    if (!payload) return;
    setRunningMode("real");
    try {
      const run = await api.triggerWorkflow(workflowId, payload);
      setResult(run as unknown as WorkflowRunDetailV2);
      onRunCompleted?.();
      toneToast.success(isZh ? "真实执行已触发" : "Real workflow execution triggered");
    } catch (err) {
      toneToast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setRunningMode(null);
    }
  };

  const nodes = useMemo(() => result?.nodes || result?.node_runs || [], [result]);

  const dryRunPlanSteps = useMemo<ReadonlyArray<ToneAgentPlanStep>>(
    () =>
      nodes.map((node, idx) => {
        const meta = STEP_TYPE_META[node.step_type];
        const label = meta ? (isZh ? meta.labelZh : meta.labelEn) : node.step_type;
        return {
          id: node.id || `dry-plan-${idx}`,
          title: `#${node.step_index + 1} ${label}`,
          detail: node.error || node.status,
          status:
            node.status === "succeeded"
              ? "done"
              : node.status === "skipped"
                ? "skipped"
                : node.status === "running"
                  ? "in_progress"
                  : "pending",
        };
      }),
    [isZh, nodes],
  );

  const dryRunTraceSteps = useMemo<ReadonlyArray<ToneToolTraceStep>>(
    () =>
      nodes.map((node, idx) => {
        const meta = STEP_TYPE_META[node.step_type];
        const label = meta ? (isZh ? meta.labelZh : meta.labelEn) : node.step_type;
        return {
          id: node.id || `dry-trace-${idx}`,
          tool: node.step_type,
          label: `#${node.step_index + 1} ${label}`,
          status:
            node.status === "failed"
              ? "error"
              : node.status === "skipped"
                ? "cancelled"
                : node.status === "running"
                  ? "running"
                  : "done",
          input: node.input_json ?? node.input ?? {},
          output: node.error
            ? { error: node.error, output: node.output_json ?? node.output ?? {} }
            : (node.output_json ?? node.output ?? {}),
        };
      }),
    [isZh, nodes],
  );

  return (
    <ToneDialog
      open={open}
      onClose={handleClose}
      maxWidth="lg"
      locale={toneLocale}
      title={
        isZh
          ? `试跑与调试：${workflowName || "未命名流程"}`
          : `Test & Dry-Run: ${workflowName || "Untitled Workflow"}`
      }
      description={
        isZh
          ? "Dry-Run 模拟模式会真实渲染变量与条件分支，绝不发送外部通知、Webhook 或写入业务表。"
          : "Dry-Run evaluates templates and condition branches faithfully without sending webhooks, notifications, or mutating tables."
      }
    >
      <div className="min-w-0 max-w-full space-y-4">
        <div className="space-y-1.5">
          <ToneLabel>
            {isZh ? "模拟触发载荷 (trigger_event JSON)" : "Mock Trigger Event (JSON)"}
          </ToneLabel>
          <ToneTextarea
            rows={6}
            value={payloadText}
            onChange={(e) => {
              setPayloadDraft(e.target.value);
              setParseErr("");
            }}
            className="font-mono sm:text-xs"
          />
          {parseErr && (
            <ToneAlert
              tone="destructive"
              title={isZh ? "JSON 载荷格式有误" : "Invalid JSON Payload"}
              dismissible
              onDismiss={() => setParseErr("")}
            >
              {parseErr}
            </ToneAlert>
          )}
        </div>

        <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center sm:justify-end">
          <ToneStatefulButton
            variant="primary"
            size="md"
            locale={toneLocale}
            status={runningMode === "dry" ? "loading" : "idle"}
            className="min-h-[44px] w-full sm:min-h-0 sm:w-auto"
            onClick={handleDryRun}
            disabled={runningMode !== null && runningMode !== "dry"}
            idleIcon={<FlaskConical className="h-4 w-4 shrink-0" strokeWidth={TONE_ICON_STROKE} />}
            idleLabel={isZh ? "一键 Dry-Run 模拟（零副作用）" : "Run Dry-Run (0 Side Effects)"}
            loadingLabel={isZh ? "模拟中..." : "Simulating..."}
          />
          {workflowId && !draft && (
            <ToneStatefulButton
              variant="secondary"
              size="md"
              locale={toneLocale}
              status={runningMode === "real" ? "loading" : "idle"}
              className="min-h-[44px] w-full sm:min-h-0 sm:w-auto"
              onClick={handleRealRun}
              disabled={runningMode !== null && runningMode !== "real"}
              idleIcon={<Play className="h-4 w-4 shrink-0" strokeWidth={TONE_ICON_STROKE} />}
              idleLabel={isZh ? "执行真实试跑" : "Run Live"}
              loadingLabel={isZh ? "执行中..." : "Running..."}
            />
          )}
        </div>

        {runningMode !== null && (
          <div role="status" aria-live="polite" className="py-1">
            <ToneThinkingShimmer
              text={
                runningMode === "dry"
                  ? isZh
                    ? "正在执行 Dry-Run 模拟推演…"
                    : "Simulating workflow dry-run…"
                  : isZh
                    ? "正在触发工作流执行…"
                    : "Executing workflow…"
              }
            />
          </div>
        )}

        {result && (
          <div className="space-y-3">
            <ToneSeparator decorative />
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <ToneBadge
                  tone={
                    result.status === "succeeded"
                      ? "success"
                      : result.status === "failed"
                        ? "destructive"
                        : "warning"
                  }
                >
                  {result.status}
                </ToneBadge>
                {result.is_dry_run && <ToneBadge tone="info">DRY-RUN</ToneBadge>}
                <span className="break-all font-mono text-xs text-[var(--tone-ink-muted)]">
                  {result.id}
                </span>
              </div>
              <span className="tone-tabular text-xs text-[var(--tone-ink-muted)]">
                {nodes.length} {isZh ? "步轨迹" : "steps traced"}
              </span>
            </div>

            {result.error && (
              <ToneAlert
                tone="destructive"
                title={isZh ? "执行报错" : "Execution Error"}
                action={
                  <ToneButton
                    size="xs"
                    variant="secondary"
                    onClick={handleDryRun}
                    disabled={runningMode !== null}
                  >
                    {isZh ? "重新模拟" : "Retry Dry-Run"}
                  </ToneButton>
                }
              >
                {result.error}
              </ToneAlert>
            )}

            <div className="max-h-80 space-y-3 overflow-y-auto pr-1">
              {dryRunPlanSteps.length > 0 && (
                <ToneAgentPlanCard
                  title={isZh ? "模拟执行计划" : "Simulated Execution Plan"}
                  steps={dryRunPlanSteps}
                  locale={toneLocale}
                />
              )}
              {dryRunTraceSteps.length > 0 && (
                <ToneToolTrace
                  title={isZh ? "步骤输入 / 输出轨迹" : "Step I/O Trace"}
                  steps={dryRunTraceSteps}
                  defaultOpen
                  locale={toneLocale}
                />
              )}
            </div>
          </div>
        )}
      </div>
    </ToneDialog>
  );
}
