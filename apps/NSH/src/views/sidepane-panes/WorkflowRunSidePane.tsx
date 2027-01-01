/**
 * WorkflowRunSidePane — Standalone Side Pane renderer for `workflow_run` tabs (`core.agent.workflows`).
 * Displays workflow name, status badge, trigger metadata, expandable step timeline with
 * per-step duration & JSON output/error viewer, run output logs, and "在工作流中打开" action.
 */
import { cleanup, computed, effect, type JSX, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import {
  getWorkflow,
  getWorkflowRun,
  type WorkflowRunDetail,
  type WorkflowStepRunSummary,
} from "../../api/workflows";
import { resolvedLocale } from "../../lib/i18n";
import { navigate, typographyPrefs } from "../../lib/store";
import { resolveMonoFontFamily } from "../../lib/typography";
import { G2, MOTION, ToneBadge, ToneCopyButton, ToneIcon } from "../../ui";
import {
  formatJsonPretty,
  formatShortTimestamp,
  runStatusLabel,
  runStatusTone,
  stepKindIcon,
  stepStatusLabel,
  stepStatusTone,
  triggerKindIcon,
  triggerKindLabel,
} from "../workflows/workflowsModel";
import { SidePaneStateShell } from "./SidePaneStateShell";

export interface WorkflowRunSidePaneProps {
  runId?: string | null;
  workflowId?: string | null;
  workflowName?: string | null;
  initialDetail?: WorkflowRunDetail | null;
  onOpenInWorkflows?: (detail: WorkflowRunDetail) => void;
  testID?: string;
}

function formatElapsedRange(startIso?: string | null, endIso?: string | null): string {
  if (!startIso) return "—";
  const s = Date.parse(startIso);
  if (!Number.isFinite(s)) return "—";
  const e = endIso ? Date.parse(endIso) : Date.now();
  if (!Number.isFinite(e) || e < s) return "—";
  const ms = e - s;
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`;
}

function hasNonEmptyPayload(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === "string") return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") return Object.keys(value as Record<string, unknown>).length > 0;
  return true;
}

export function WorkflowRunSidePane(props: WorkflowRunSidePaneProps): JSX.Element {
  const fetchedDetail = signal<WorkflowRunDetail | null>(null);
  const resolvedName = signal<string>("");
  const loading = signal(false);
  const error = signal<string | null>(null);
  const expandedStepKeys = signal<Record<string, boolean>>({});
  const refreshTick = signal(0);
  let reqSeq = 0;
  cleanup(() => {
    reqSeq += 1;
  });

  const isEn = () => resolvedLocale() === "en";
  const baseId = () => props.testID ?? "sidepane-workflow-run";

  const activeDetail = computed<WorkflowRunDetail | null>(() => {
    const loaded = fetchedDetail();
    if (loaded && (!props.runId || loaded.run.id === props.runId)) return loaded;
    const init = props.initialDetail ?? null;
    if (init && (!props.runId || init.run.id === props.runId)) return init;
    return null;
  });

  const orderedSteps = computed<WorkflowStepRunSummary[]>(() => {
    const detail = activeDetail();
    return detail ? [...detail.steps].sort((a, b) => a.step_order - b.step_order) : [];
  });

  const displayWorkflowName = computed<string>(() => {
    if (props.workflowName?.trim()) return props.workflowName.trim();
    if (resolvedName().trim()) return resolvedName().trim();
    const d = activeDetail();
    if (!d) return isEn() ? "Workflow Run" : "工作流运行";
    return `${isEn() ? "Run" : "运行"} ${d.run.id.slice(0, 8)}`;
  });

  effect(() => {
    const id = props.runId?.trim() ?? "";
    const init = props.initialDetail ?? null;
    const tick = refreshTick();
    const seq = ++reqSeq;
    queueMicrotask(() => {
      if (seq !== reqSeq) return;
      if (!id) { fetchedDetail.set(null); error.set(null); loading.set(false); return; }
      if (init && init.run.id === id && tick === 0) {
        fetchedDetail.set(init); error.set(null); loading.set(false); return;
      }
      loading.set(true);
      error.set(null);
      void getWorkflowRun(id)
        .then(async (detail) => {
          if (seq !== reqSeq) return;
          fetchedDetail.set(detail);
          if (!props.workflowName?.trim() && detail.run.workflow_id) {
            const wf = await getWorkflow(detail.run.workflow_id).catch(() => null);
            if (seq === reqSeq && wf?.name) resolvedName.set(wf.name);
          }
        })
        .catch((err) => {
          if (seq !== reqSeq) return;
          fetchedDetail.set(null);
          error.set(err instanceof Error ? err.message : String(err));
        })
        .finally(() => { if (seq === reqSeq) loading.set(false); });
    });
  });

  const handleOpenInWorkflows = () => {
    const detail = activeDetail();
    if (!detail) return;
    if (props.onOpenInWorkflows) props.onOpenInWorkflows(detail);
    else navigate("workflows", { workflowId: props.workflowId ?? detail.run.workflow_id, runId: detail.run.id });
  };

  const toggleStep = (stepKey: string) => {
    expandedStepKeys.update((m) => ({ ...m, [stepKey]: !m[stepKey] }));
  };

  return (
    <SidePaneStateShell
      baseId={baseId()}
      loading={loading()}
      loadingText={isEn() ? "Loading workflow run…" : "正在加载工作流运行记录…"}
      error={error()}
      errorTitle={isEn() ? "Failed to load workflow run" : "加载工作流运行记录失败"}
      hasData={Boolean(activeDetail())}
      emptyTitle={isEn() ? "No workflow run selected" : "未选择工作流运行记录"}
      emptyDescription={
        isEn()
          ? "Select a run in Workflows to inspect step timeline and logs here."
          : "在工作流中选择一次运行记录即可在此查看步骤进度与输出日志。"
      }
      icon="workflow"
      title={displayWorkflowName()}
      badgeLabel={activeDetail() ? runStatusLabel(activeDetail()!.run.status) : null}
      badgeTone={activeDetail() ? runStatusTone(activeDetail()!.run.status) : "neutral"}
      canRefresh={Boolean(props.runId)}
      openLabel={isEn() ? "Open in Workflows" : "在工作流中打开"}
      onRefresh={() => refreshTick.update((n) => n + 1)}
      onRetry={() => refreshTick.update((n) => n + 1)}
      onOpenInMain={handleOpenInWorkflows}
    >
      <If when={activeDetail()}>
        {(detail) => {
          const run = () => detail().run;
          return (
            <Scroll class="flex-1" contentClass="p-4 gap-4">
              <View class="gap-1.5">
                <Text class="text-base font-semibold text-foreground">{displayWorkflowName()}</Text>
                <View class="flex-row items-center gap-3 flex-wrap">
                  <View class="flex-row items-center gap-1">
                    <ToneIcon name={triggerKindIcon(run().trigger_kind)} size={12} class="tint-ink-tertiary shrink-0" />
                    <Text class="text-xs text-ink-secondary">{triggerKindLabel(run().trigger_kind)}</Text>
                  </View>
                  <Text class="text-xs font-mono text-ink-tertiary tabular-nums">
                    {formatShortTimestamp(run().started_at)}
                  </Text>
                  <Text class="text-xs font-mono text-ink-tertiary tabular-nums">
                    {formatElapsedRange(run().started_at, run().finished_at)}
                  </Text>
                  <Text class="text-xs font-mono text-ink-tertiary tabular-nums">
                    {`v${run().workflow_version}`}
                  </Text>
                </View>
              </View>

              <If when={Boolean(run().error_message)}>
                <View style={G2} class="rounded-[10px] bg-destructive/10 px-3 py-2 flex-row items-start gap-2">
                  <ToneIcon name="alert-circle" size={13} class="tint-destructive mt-0.5 shrink-0" />
                  <Text class="text-xs text-destructive flex-1">{run().error_message ?? ""}</Text>
                </View>
              </If>

              <View class="gap-2">
                <Text class="text-xs font-medium text-ink-secondary tabular-nums">
                  {isEn() ? `Steps (${orderedSteps().length})` : `执行步骤 (${orderedSteps().length})`}
                </Text>
                <If
                  when={orderedSteps().length > 0}
                  else={
                    <View style={G2} class="rounded-[10px] bg-tint-field px-3 py-2.5">
                      <Text class="text-xs text-ink-tertiary">
                        {isEn() ? "No step checkpoints recorded yet." : "暂无步骤执行记录。"}
                      </Text>
                    </View>
                  }
                >
                  <View class="gap-1.5">
                    <Each of={orderedSteps()} key={(s) => s.id}>
                      {(step) => {
                        const open = () => Boolean(expandedStepKeys()[step().step_key]);
                        return (
                          <View style={G2} class="rounded-[10px] bg-tint-field overflow-hidden">
                            <Button
                              testID={`${baseId()}-step-${step().step_key}`}
                              style={MOTION.hover}
                              onPress={() => toggleStep(step().step_key)}
                              class="w-full px-3 py-2 hover:bg-tint-strong flex-row items-center justify-between gap-2"
                            >
                              <View class="flex-row items-center gap-2 min-w-0 flex-1">
                                <ToneIcon name={stepKindIcon(step().kind)} size={13} class="tint-ink-secondary shrink-0" />
                                <Text class="text-xs font-medium text-foreground truncate">
                                  {step().step_name || step().step_key}
                                </Text>
                              </View>
                              <View class="flex-row items-center gap-1.5 shrink-0">
                                <Text class="text-xs font-mono text-ink-tertiary tabular-nums">
                                  {formatElapsedRange(step().started_at, step().finished_at)}
                                </Text>
                                <ToneBadge label={stepStatusLabel(step().status)} tone={stepStatusTone(step().status)} />
                                <ToneIcon name={open() ? "chevron-down" : "chevron-right"} size={12} class="tint-ink-tertiary" />
                              </View>
                            </Button>

                            <If when={open()}>
                              <View testID={`${baseId()}-step-detail-${step().step_key}`} class="px-3 pb-2.5 pt-1 border-t border-border gap-2">
                                <If when={Boolean(step().error_message)}>
                                  <Text class="text-xs text-destructive">{step().error_message ?? ""}</Text>
                                </If>
                                <View style={G2} class="rounded-[8px] bg-code-bg p-2.5">
                                  <Text
                                    style={{
                                      fontSize: typographyPrefs().codeFontSize,
                                      fontFamily: resolveMonoFontFamily(typographyPrefs().monoFamily),
                                    }}
                                    class="text-xs font-mono text-foreground"
                                  >
                                    {formatJsonPretty(step().output_json ?? step().input_json, 1200)}
                                  </Text>
                                </View>
                              </View>
                            </If>
                          </View>
                        );
                      }}
                    </Each>
                  </View>
                </If>
              </View>

              <If when={hasNonEmptyPayload(run().output_json)}>
                <View class="gap-1.5">
                  <View class="flex-row items-center justify-between gap-2">
                    <Text class="text-xs font-medium text-ink-secondary">
                      {isEn() ? "Output & Logs" : "运行产物与日志"}
                    </Text>
                    <ToneCopyButton
                      text={() => formatJsonPretty(run().output_json, 4000)}
                      size="icon"
                      tooltip={isEn() ? "Copy output" : "复制输出"}
                    />
                  </View>
                  <View style={G2} class="rounded-[10px] bg-code-bg p-3">
                    <Text
                      testID={`${baseId()}-output`}
                      style={{
                        fontSize: typographyPrefs().codeFontSize,
                        fontFamily: resolveMonoFontFamily(typographyPrefs().monoFamily),
                      }}
                      class="text-xs font-mono text-foreground"
                    >
                      {formatJsonPretty(run().output_json, 2400)}
                    </Text>
                  </View>
                </View>
              </If>
            </Scroll>
          );
        }}
      </If>
    </SidePaneStateShell>
  );
}
