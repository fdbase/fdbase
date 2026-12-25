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
import { formatRunStatus } from "@/lib/human-format";
import { pickLocalized, useI18n } from "@/lib/i18n";
import { apiWorkflowsStudio, type WorkflowRunDetailV2 } from "@/lib/api-workflows-studio";

import { DAG_NODE_TYPE_META, type WorkflowDraft } from "./workflow-types";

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
        setParseErr(t("workflows.dryRun.testInputMustBeA"));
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
        const pinData: Record<string, unknown> = {};
        if (draft.graph?.nodes) {
          for (const n of draft.graph.nodes) {
            if (n.pin_data !== undefined && n.pin_data !== null) pinData[n.id] = n.pin_data;
          }
        }
        run = await apiWorkflowsStudio.dryRunWorkflowDraft(spaceSlug, {
          name: draft.name || workflowName || "Draft",
          trigger_type: draft.trigger_type,
          trigger_config: draft.trigger_config,
          steps: draft.steps,
          ...(draft.schema_version === 2 && draft.graph
            ? {
                schema_version: 2,
                graph: draft.graph,
                ...(Object.keys(pinData).length > 0 ? { pin_data: pinData } : {}),
              }
            : {}),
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
      toneToast.success(t("workflows.dryRun.simulationCompletedWithNoSide"));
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
      toneToast.success(t("workflows.dryRun.realWorkflowExecutionTriggered"));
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
        const meta = DAG_NODE_TYPE_META[node.step_type];
        const label = meta ? pickLocalized(toneLocale, meta.labelZh, meta.labelEn) : node.step_type;
        return {
          id: node.id || `dry-plan-${idx}`,
          title: `#${node.step_index + 1} ${label}`,
          detail: node.error || formatRunStatus(node.status, t),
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
    [nodes, t, toneLocale],
  );

  const dryRunTraceSteps = useMemo<ReadonlyArray<ToneToolTraceStep>>(
    () =>
      nodes.map((node, idx) => {
        const meta = DAG_NODE_TYPE_META[node.step_type];
        const label = meta ? pickLocalized(toneLocale, meta.labelZh, meta.labelEn) : node.step_type;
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
    [nodes, toneLocale],
  );

  return (
    <ToneDialog
      open={open}
      onClose={handleClose}
      maxWidth="lg"
      locale={toneLocale}
      title={t("workflows.dryRun.dialogTitle", {
        name: workflowName || t("workflows.dryRun.untitledWorkflow"),
      })}
      description={t("workflows.dryRun.simulatesConditionsAndStepsFaithfully")}
    >
      <div className="min-w-0 max-w-full space-y-4">
        <ToneCollapsible
          variant="bordered"
          open={showPayloadEditor}
          onOpenChange={setShowPayloadEditor}
          trigger={
            <span className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-secondary)]">
              {t("workflows.dryRun.customizeTestInputAdvancedJson")}
            </span>
          }
        >
          <div className="space-y-1.5 pt-1.5">
            <ToneLabel>{t("workflows.dryRun.mockTriggerEventJson")}</ToneLabel>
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
                title={t("workflows.dryRun.invalidJsonInput")}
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
            idleLabel={t("workflows.dryRun.runSimulationNoSideEffects")}
            loadingLabel={t("workflows.dryRun.simulating")}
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
              idleLabel={t("workflows.dryRun.runLive")}
              loadingLabel={t("workflows.dryRun.running")}
            />
          )}
        </div>

        {runningMode !== null && (
          <div role="status" aria-live="polite" className="py-1">
            <ToneThinkingShimmer
              text={
                runningMode === "dry"
                  ? t("workflows.dryRun.simulatingWorkflowSteps")
                  : t("workflows.dryRun.executingWorkflow")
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
                  {formatRunStatus(result.status, t)}
                </ToneBadge>
                {result.is_dry_run && (
                  <ToneBadge tone="info">{t("workflows.dryRun.simulated")}</ToneBadge>
                )}
              </div>
              <span className="tone-tabular text-xs text-[var(--tone-ink-muted)]">
                {nodes.length} {t("workflows.dryRun.steps")}
              </span>
            </div>

            {result.error && (
              <ToneAlert
                tone="destructive"
                title={t("workflows.dryRun.executionError")}
                action={
                  <ToneButton
                    size="xs"
                    variant="secondary"
                    onClick={handleDryRun}
                    disabled={runningMode !== null}
                  >
                    {t("workflows.dryRun.retrySimulation")}
                  </ToneButton>
                }
              >
                {result.error}
              </ToneAlert>
            )}

            <div className="max-h-80 space-y-3 overflow-y-auto pr-1">
              {dryRunPlanSteps.length > 0 && (
                <ToneAgentPlanCard
                  title={t("workflows.dryRun.simulatedExecutionPlan")}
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
                    {t("workflows.dryRun.inspectRunDetailsJsonStep")}
                  </span>
                }
              >
                <div className="space-y-3 pt-1.5">
                  <div className="break-all font-mono text-xs text-[var(--tone-ink-muted)]">
                    {t("workflows.dryRun.runId")}
                    {result.id}
                  </div>
                  {dryRunTraceSteps.length > 0 && (
                    <ToneToolTrace
                      title={t("workflows.dryRun.stepIOTrace")}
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
