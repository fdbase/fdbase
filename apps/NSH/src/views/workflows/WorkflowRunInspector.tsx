/**
 * WorkflowRunInspector — Run History list + Per-Step Checkpoint Inspector.
 * Supports:
 * - Run status dots (Three Dots discipline), trigger kind, version, timestamps
 * - Inspecting ordered step runs (`succeeded` / `waiting_approval` / `skipped` / `failed`)
 * - Formatted input / output JSON wells
 * - Cancel active runs, Retry failed/cancelled runs (from checkpoint or from scratch)
 * - Inline Approve / Reject HITL resume controls with IME-guarded note input
 */
import { computed, type JSX, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import type {
  WorkflowRunDetail,
  WorkflowRunSummary,
  WorkflowStepRunSummary,
} from "../../api/workflows";
import { t } from "../../lib/i18n";
import { openWorkflowRunInSidePane } from "../../shell/sidepane";
import {
  G2,
  MOTION,
  resolveMotionStyle,
  ToneBadge,
  ToneButton,
  ToneEmpty,
  ToneIcon,
  ToneInput,
} from "../../ui";
import {
  formatJsonPretty,
  formatShortTimestamp,
  isRunActive,
  isRunRetryable,
  runStatusDotClass,
  runStatusLabel,
  runStatusTone,
  stepKindLabel,
  stepStatusLabel,
  stepStatusTone,
  triggerKindLabel,
} from "./workflowsModel";

interface StepHitlResumeBoxProps {
  runId: () => string;
  stepRun: () => WorkflowStepRunSummary;
  busy: () => boolean;
  onResume: (runId: string, stepRunId: string, approved: boolean, note: string) => void;
}

function StepHitlResumeBox(props: StepHitlResumeBoxProps): JSX.Element {
  const noteDraft = signal("");

  const handleDecision = (approved: boolean) => {
    props.onResume(props.runId(), props.stepRun().id, approved, noteDraft().trim());
    noteDraft.set("");
  };

  return (
    <View
      testID={`workflow-hitl-box-${props.stepRun().step_key}`}
      class="rounded-[10px] bg-tint-field p-3 gap-2.5"
    >
      <View class="flex-row items-center gap-2">
        <View class="h-2 w-2 rounded-full bg-warning shrink-0" />
        <Text class="text-base font-medium text-attention flex-1">
          {t("workflows.hitlWaitingPrompt")}
        </Text>
      </View>
      <ToneInput
        testID={`workflow-hitl-note-${props.stepRun().step_key}`}
        value={noteDraft()}
        placeholder={t("workflows.hitlNotePlaceholder")}
        onChange={(val) => noteDraft.set(val)}
      />
      <View class="flex-row items-center justify-end gap-2">
        <ToneButton
          testID={`workflow-hitl-reject-${props.stepRun().step_key}`}
          variant="danger"
          size="sm"
          disabled={props.busy()}
          label={t("workflows.hitlReject")}
          onPress={() => handleDecision(false)}
        />
        <ToneButton
          testID={`workflow-hitl-approve-${props.stepRun().step_key}`}
          variant="primary"
          size="sm"
          busy={props.busy()}
          label={t("workflows.hitlApprove")}
          onPress={() => handleDecision(true)}
        />
      </View>
    </View>
  );
}

export interface WorkflowRunInspectorProps {
  runs: () => WorkflowRunSummary[];
  selectedRunId: () => string | null;
  runDetail: () => WorkflowRunDetail | null;
  loadingRuns: () => boolean;
  loadingDetail: () => boolean;
  actionBusy: () => boolean;
  onSelectRun: (runId: string) => void;
  onRefreshRuns: () => void;
  onCancelRun: (runId: string) => void;
  onRetryRun: (runId: string, fromScratch: boolean) => void;
  onResumeRun: (runId: string, stepRunId: string, approved: boolean, note: string) => void;
}

export function WorkflowRunInspector(props: WorkflowRunInspectorProps): JSX.Element {
  const orderedSteps = computed<WorkflowStepRunSummary[]>(() => {
    const detail = props.runDetail();
    if (!detail) return [];
    return [...detail.steps].sort((a, b) => {
      if (a.step_order !== b.step_order) return a.step_order - b.step_order;
      return a.step_key.localeCompare(b.step_key);
    });
  });

  return (
    <View testID="workflow-run-inspector" class="gap-4">
      {/* Top Toolbar */}
      <View class="flex-row items-center justify-between gap-2">
        <Text class="text-base font-medium text-ink-secondary tabular-nums">
          {t("workflows.runHistoryCount", { count: props.runs().length })}
        </Text>
        <ToneButton
          testID="workflow-runs-refresh-btn"
          variant="ghost"
          size="sm"
          disabled={props.loadingRuns()}
          label={t("common.refresh")}
          onPress={props.onRefreshRuns}
        >
          <ToneIcon name="refresh-cw" size={13} class="tint-ink-secondary" />
        </ToneButton>
      </View>

      <If
        when={props.runs().length > 0 || props.runDetail() !== null}
        else={
          <View class="py-8">
            <ToneEmpty
              title={t("workflows.noRunsTitle")}
              description={t("workflows.noRunsDesc")}
            />
          </View>
        }
      >
        <View class="flex-row items-start gap-4">
          {/* Left Run List */}
          <View testID="workflow-runs-list" class="w-[248px] shrink-0 gap-1.5">
            <Each of={props.runs()} key={(run) => run.id}>
              {(run) => {
                const selected = () => props.selectedRunId() === run().id;
                const dotClass = () => runStatusDotClass(run().status);
                return (
                  <Button
                    testID={`workflow-run-row-${run().id}`}
                    selected={selected()}
                    style={{ ...G2, ...resolveMotionStyle(MOTION.press) }}
                    onPress={() => props.onSelectRun(run().id)}
                    class={`w-full rounded-[12px] p-2.5 gap-1.5 items-start active:scale-[0.99] ${
                      selected() ? "bg-tint-strong" : "bg-surface hover:bg-tint-field"
                    }`}
                  >
                    <View class="flex-row items-center justify-between gap-2 w-full">
                      <View class="flex-row items-center gap-1.5 min-w-0 flex-1">
                        <If when={dotClass() !== null}>
                          <View
                            testID={`workflow-run-dot-${run().id}`}
                            class={`h-2 w-2 rounded-full shrink-0 ${dotClass() ?? ""}`}
                          />
                        </If>
                        <ToneBadge
                          label={runStatusLabel(run().status)}
                          tone={runStatusTone(run().status)}
                        />
                      </View>
                      <Text class="text-xs font-mono text-ink-tertiary tabular-nums shrink-0">
                        {`v${run().workflow_version}`}
                      </Text>
                    </View>
                    <View class="flex-row items-center justify-between gap-2 w-full">
                      <Text class="text-sm text-ink-secondary truncate">
                        {triggerKindLabel(run().trigger_kind)}
                      </Text>
                      <Text class="text-xs font-mono text-ink-tertiary tabular-nums shrink-0">
                        {formatShortTimestamp(run().started_at)}
                      </Text>
                    </View>
                    <If when={Boolean(run().current_step_key)}>
                      <Text class="text-xs font-mono text-ink-tertiary truncate">
                        {`${t("workflows.currentStepPrefix")} ${run().current_step_key ?? ""}`}
                      </Text>
                    </If>
                  </Button>
                );
              }}
            </Each>
          </View>

          {/* Right Checkpoint Detail Inspector */}
          <View
            testID="workflow-run-detail-panel"
            style={G2}
            class="flex-1 min-w-0 rounded-[16px] bg-surface p-4 gap-4"
          >
            <If
              when={props.runDetail() !== null}
              else={
                <View class="py-8">
                  <ToneEmpty
                    title={
                      props.loadingDetail()
                        ? t("workflows.loadingRunDetail")
                        : t("workflows.selectRunPrompt")
                    }
                  />
                </View>
              }
            >
              <View class="gap-4">
                {/* Run Summary Header + Cancel / Retry Actions */}
                <View class="flex-row items-start justify-between gap-3 flex-wrap">
                  <View class="gap-1 min-w-0 flex-1">
                    <View class="flex-row items-center gap-2 flex-wrap">
                      <ToneBadge
                        label={runStatusLabel(props.runDetail()!.run.status)}
                        tone={runStatusTone(props.runDetail()!.run.status)}
                      />
                      <ToneBadge
                        label={triggerKindLabel(props.runDetail()!.run.trigger_kind)}
                        tone="neutral"
                      />
                      <Text class="text-xs font-mono text-ink-tertiary tabular-nums">
                        {`v${props.runDetail()!.run.workflow_version}`}
                      </Text>
                    </View>
                    <Text
                      testID="workflow-run-detail-id"
                      class="text-xs font-mono text-ink-secondary truncate"
                    >
                      {props.runDetail()!.run.id}
                    </Text>
                    <Text class="text-xs text-ink-tertiary tabular-nums">
                      {`${t("workflows.startedAtLabel")} ${formatShortTimestamp(props.runDetail()!.run.started_at)}  ·  ${t("workflows.finishedAtLabel")} ${formatShortTimestamp(props.runDetail()!.run.finished_at)}`}
                    </Text>
                  </View>

                  <View class="flex-row items-center gap-2 shrink-0">
                    <ToneButton
                      testID="workflow-run-open-sidepane-btn"
                      variant="ghost"
                      size="sm"
                      label={t("sidepane.openInSidePane")}
                      onPress={() => {
                        const detail = props.runDetail();
                        if (!detail) return;
                        openWorkflowRunInSidePane({
                          runId: detail.run.id,
                          workflowId: detail.run.workflow_id,
                          initialDetail: detail,
                        });
                      }}
                    >
                      <ToneIcon name="panel-right" size={13} class="tint-ink-secondary" />
                    </ToneButton>
                    <If when={isRunActive(props.runDetail()!.run.status)}>
                      <ToneButton
                        testID="workflow-run-cancel-btn"
                        variant="danger"
                        size="sm"
                        disabled={props.actionBusy()}
                        label={t("workflows.cancelRun")}
                        onPress={() => props.onCancelRun(props.runDetail()!.run.id)}
                      />
                    </If>
                    <If when={isRunRetryable(props.runDetail()!.run.status)}>
                      <ToneButton
                        testID="workflow-run-retry-scratch-btn"
                        variant="ghost"
                        size="sm"
                        disabled={props.actionBusy()}
                        label={t("workflows.retryFromScratch")}
                        onPress={() => props.onRetryRun(props.runDetail()!.run.id, true)}
                      />
                      <ToneButton
                        testID="workflow-run-retry-btn"
                        variant="primary"
                        size="sm"
                        busy={props.actionBusy()}
                        label={t("workflows.retryRun")}
                        onPress={() => props.onRetryRun(props.runDetail()!.run.id, false)}
                      />
                    </If>
                  </View>
                </View>

                {/* Run-level Error Banner */}
                <If when={Boolean(props.runDetail()!.run.error_message)}>
                  <View
                    testID="workflow-run-error-banner"
                    class="rounded-[10px] bg-destructive/10 px-3 py-2 flex-row items-start gap-2"
                  >
                    <ToneIcon
                      name="alert-circle"
                      size={14}
                      class="tint-destructive shrink-0 mt-0.5"
                    />
                    <Text class="text-sm text-destructive flex-1">
                      {props.runDetail()!.run.error_message ?? ""}
                    </Text>
                  </View>
                </If>

                {/* Run Input / Output Summary Wells */}
                <View class="flex-row gap-3">
                  <View class="flex-1 min-w-0 rounded-[10px] bg-code-bg p-2.5 gap-1">
                    <Text class="text-sm font-medium text-ink-tertiary">{t("workflows.runInputLabel")}</Text>
                    <Text
                      testID="workflow-run-input-json"
                      class="text-sm font-mono text-ink-secondary"
                    >
                      {formatJsonPretty(props.runDetail()!.run.input_json, 500)}
                    </Text>
                  </View>
                  <View class="flex-1 min-w-0 rounded-[10px] bg-code-bg p-2.5 gap-1">
                    <Text class="text-sm font-medium text-ink-tertiary">{t("workflows.runOutputLabel")}</Text>
                    <Text
                      testID="workflow-run-output-json"
                      class="text-sm font-mono text-ink-secondary"
                    >
                      {formatJsonPretty(props.runDetail()!.run.output_json, 500)}
                    </Text>
                  </View>
                </View>

                {/* Per-Step Checkpoint Cards */}
                <View class="gap-2.5">
                  <Text class="text-lg font-semibold text-foreground tabular-nums">
                    {t("workflows.stepCheckpointsTitle", { count: orderedSteps().length })}
                  </Text>
                  <Each of={orderedSteps()} key={(st) => st.id}>
                    {(stepRun) => (
                      <View
                        testID={`workflow-step-run-${stepRun().step_key}`}
                        style={G2}
                        class="rounded-[12px] bg-background p-3 gap-2.5"
                      >
                        {/* Step Run Header */}
                        <View class="flex-row items-center justify-between gap-2 flex-wrap">
                          <View class="flex-row items-center gap-2 min-w-0 flex-1">
                            <Text class="text-xs font-mono text-ink-tertiary tabular-nums">
                              {`#${stepRun().step_order + 1}`}
                            </Text>
                            <Text class="text-base font-medium text-foreground truncate">
                              {stepRun().step_name}
                            </Text>
                            <Text class="text-xs font-mono text-ink-tertiary truncate">
                              {stepRun().step_key}
                            </Text>
                          </View>
                          <View class="flex-row items-center gap-1.5 shrink-0">
                            <ToneBadge
                              label={stepKindLabel(stepRun().kind)}
                              tone="neutral"
                            />
                            <ToneBadge
                              label={stepStatusLabel(stepRun().status)}
                              tone={stepStatusTone(stepRun().status)}
                            />
                            <If when={stepRun().attempt_count > 1}>
                              <Text class="text-xs font-mono text-ink-tertiary tabular-nums">
                                {`×${stepRun().attempt_count}`}
                              </Text>
                            </If>
                          </View>
                        </View>

                        {/* Step Error Message */}
                        <If when={Boolean(stepRun().error_message)}>
                          <View class="rounded-[8px] bg-destructive/10 px-2.5 py-1.5">
                            <Text class="text-sm text-destructive">
                              {stepRun().error_message ?? ""}
                            </Text>
                          </View>
                        </If>

                        {/* Step Input / Output JSON */}
                        <View class="flex-row gap-2">
                          <View class="flex-1 min-w-0 rounded-[8px] bg-code-bg px-2.5 py-1.5 gap-0.5">
                            <Text class="text-sm font-medium text-ink-tertiary">
                              {t("workflows.stepInputLabel")}
                            </Text>
                            <Text class="text-sm font-mono text-ink-secondary">
                              {formatJsonPretty(stepRun().input_json, 400)}
                            </Text>
                          </View>
                          <View class="flex-1 min-w-0 rounded-[8px] bg-code-bg px-2.5 py-1.5 gap-0.5">
                            <Text class="text-sm font-medium text-ink-tertiary">
                              {t("workflows.stepOutputLabel")}
                            </Text>
                            <Text class="text-sm font-mono text-ink-secondary">
                              {formatJsonPretty(stepRun().output_json, 400)}
                            </Text>
                          </View>
                        </View>

                        {/* Inline HITL Approval Controls */}
                        <If when={stepRun().status === "waiting_approval"}>
                          <StepHitlResumeBox
                            runId={() => props.runDetail()!.run.id}
                            stepRun={stepRun}
                            busy={props.actionBusy}
                            onResume={props.onResumeRun}
                          />
                        </If>
                      </View>
                    )}
                  </Each>
                </View>
              </View>
            </If>
          </View>
        </View>
      </If>
    </View>
  );
}
