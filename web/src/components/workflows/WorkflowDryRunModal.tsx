import { FlaskConical, Play } from "lucide-react";
import { useMemo, useState } from "react";

import { api } from "@/api";
import { ToneAgentPlanCard, type ToneAgentPlanStep } from "@/components/tone/agent-plan-card";
import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCollapsible } from "@/components/ui/collapsible";
import { ToneDialog } from "@/components/ui/dialog";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneLabel } from "@/components/ui/label";
import { ToneSeparator } from "@/components/ui/separator";
import { ToneStatefulButton } from "@/components/ui/stateful-button";
import { ToneTextarea } from "@/components/ui/textarea";
import { ToneThinkingShimmer } from "@/components/ui/thinking-shimmer";
import { toneToast } from "@/components/ui/toaster";
import { ToneToolTrace, type ToneToolTraceStep } from "@/components/ui/tool-trace";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import { apiWorkflowsStudio, type WorkflowRunDetailV2 } from "@/lib/api-workflows-studio";

import { STEP_TYPE_META, type WorkflowDraft } from "./workflow-types";

function formatRunStatusLabel(status: string | undefined, isZh: boolean): string {
  switch ((status || "").toLowerCase()) {
    case "succeeded":
      return isZh ? "已成功" : "Succeeded";
    case "failed":
      return isZh ? "执行失败" : "Failed";
    case "waiting_approval":
      return isZh ? "等待审批" : "Awaiting Approval";
    case "running":
      return isZh ? "运行中" : "Running";
    case "queued":
      return isZh ? "排队中" : "Queued";
    case "cancelled":
      return isZh ? "已取消" : "Cancelled";
    case "skipped":
      return isZh ? "已跳过" : "Skipped";
    default:
      return status || (isZh ? "未知状态" : "Unknown");
  }
}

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
  const { toneLocale, t } = useI18n();
  const isZh = toneLocale === "zh";

  const defaultSeedText = useMemo(() => {
    const seed = initialPayload ||
      draft?.sample_trigger_event || { title: "Sample Run", priority: "high" };
    return JSON.stringify(seed, null, 2);
  }, [initialPayload, draft?.sample_trigger_event]);

  const [payloadDraft, setPayloadDraft] = useState<string | null>(null);
  const payloadText = payloadDraft ?? defaultSeedText;
  const [parseErr, setParseErr] = useState("");
  const [showPayloadEditor, setShowPayloadEditor] = useState(false);
  const [showRunJsonDetails, setShowRunJsonDetails] = useState(false);
  const [runningMode, setRunningMode] = useState<"dry" | "real" | null>(null);
  const [result, setResult] = useState<WorkflowRunDetailV2 | null>(null);

  const handleClose = () => {
    setPayloadDraft(null);
    setParseErr("");
    setShowPayloadEditor(false);
    setShowRunJsonDetails(false);
    setResult(null);
    onOpenChange(false);
  };

  const parsePayload = (): Record<string, unknown> | null => {
    try {
      const parsed = JSON.parse(payloadText || "{}");
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        setShowPayloadEditor(true);
        setParseErr(isZh ? "模拟输入数据必须是 JSON 对象" : "Test input must be a JSON object");
        return null;
      }
      setParseErr("");
      return parsed as Record<string, unknown>;
    } catch (err) {
      setShowPayloadEditor(true);
      setParseErr(formatHumanError(err, t, "humanError.validation.generic").message);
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
        isZh ? "模拟运行完成，未产生外部变更" : "Simulation completed with no side effects",
      );
    } catch (err) {
      toneToast.error(formatHumanError(err, t).message);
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
      toneToast.error(formatHumanError(err, t).message);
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
          detail: node.error || formatRunStatusLabel(node.status, isZh),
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
          ? `模拟运行：${workflowName || "未命名流程"}`
          : `Test Run: ${workflowName || "Untitled Workflow"}`
      }
      description={
        isZh
          ? "模拟运行会真实检验流程条件与步骤，但不会发送外部消息、调用外部接口或修改业务表。"
          : "Simulates conditions and steps faithfully without sending notifications, calling external webhooks, or mutating tables."
      }
    >
      <div className="min-w-0 max-w-full space-y-4">
        <ToneCollapsible
          variant="bordered"
          open={showPayloadEditor}
          onOpenChange={setShowPayloadEditor}
          trigger={
            <span className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-secondary)]">
              {isZh
                ? "自定义模拟输入数据（高级 JSON，已预填示例）"
                : "Customize Test Input (Advanced JSON, pre-filled)"}
            </span>
          }
        >
          <div className="space-y-1.5 pt-1.5">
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
                title={isZh ? "JSON 输入格式有误" : "Invalid JSON Input"}
                dismissible
                onDismiss={() => setParseErr("")}
              >
                {parseErr}
              </ToneAlert>
            )}
          </div>
        </ToneCollapsible>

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
            idleLabel={isZh ? "开始模拟运行（不产生实际变更）" : "Run Simulation (No Side Effects)"}
            loadingLabel={isZh ? "模拟运行中..." : "Simulating..."}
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
              idleLabel={isZh ? "正式运行一次" : "Run Live"}
              loadingLabel={isZh ? "运行中..." : "Running..."}
            />
          )}
        </div>

        {runningMode !== null && (
          <div role="status" aria-live="polite" className="py-1">
            <ToneThinkingShimmer
              text={
                runningMode === "dry"
                  ? isZh
                    ? "正在模拟运行流程步骤…"
                    : "Simulating workflow steps…"
                  : isZh
                    ? "正在运行流程…"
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
                  {formatRunStatusLabel(result.status, isZh)}
                </ToneBadge>
                {result.is_dry_run && (
                  <ToneBadge tone="info">{isZh ? "模拟运行" : "Simulated"}</ToneBadge>
                )}
              </div>
              <span className="tone-tabular text-xs text-[var(--tone-ink-muted)]">
                {nodes.length} {isZh ? "个步骤" : "steps"}
              </span>
            </div>

            {result.error && (
              <ToneAlert
                tone="destructive"
                title={isZh ? "运行出现异常" : "Execution Error"}
                action={
                  <ToneButton
                    size="xs"
                    variant="secondary"
                    onClick={handleDryRun}
                    disabled={runningMode !== null}
                  >
                    {isZh ? "重新模拟" : "Retry Simulation"}
                  </ToneButton>
                }
              >
                {result.error}
              </ToneAlert>
            )}

            <div className="max-h-80 space-y-3 overflow-y-auto pr-1">
              {dryRunPlanSteps.length > 0 && (
                <ToneAgentPlanCard
                  title={isZh ? "模拟运行步骤" : "Simulated Execution Plan"}
                  steps={dryRunPlanSteps}
                  locale={toneLocale}
                />
              )}

              {/* L2 Collapsible: Run UUID & Raw Step I/O JSON */}
              <ToneCollapsible
                variant="bordered"
                open={showRunJsonDetails}
                onOpenChange={setShowRunJsonDetails}
                trigger={
                  <span className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-secondary)]">
                    {isZh
                      ? "查看运行详情（JSON 与步骤输入输出）"
                      : "Inspect Run Details (JSON & Step Trace)"}
                  </span>
                }
              >
                <div className="space-y-3 pt-1.5">
                  <div className="break-all font-mono text-xs text-[var(--tone-ink-muted)]">
                    {isZh ? "运行编号：" : "Run ID: "}
                    {result.id}
                  </div>
                  {dryRunTraceSteps.length > 0 && (
                    <ToneToolTrace
                      title={isZh ? "步骤输入 / 输出轨迹" : "Step I/O Trace"}
                      steps={dryRunTraceSteps}
                      defaultOpen
                      locale={toneLocale}
                    />
                  )}
                </div>
              </ToneCollapsible>
            </div>
          </div>
        )}
      </div>
    </ToneDialog>
  );
}
