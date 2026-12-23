import {
  ArrowUpRight,
  CheckCircle2,
  ChevronLeft,
  Clock,
  FlaskConical,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  SkipForward,
  XCircle,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";

import { api } from "@/api";
import {
  ToneAgentGraph,
  type ToneAgentGraphEdge,
  type ToneAgentGraphNode,
} from "@/components/tone/agent-graph";
import { ToneAgentPlanCard, type ToneAgentPlanStep } from "@/components/tone/agent-plan-card";
import { ToneAgentTree, type ToneAgentTreeNode } from "@/components/tone/agent-tree";
import { ToneStreamMarkdown } from "@/components/tone/stream-markdown";
import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge, type ToneBadgeTone } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCard } from "@/components/ui/card";
import { ToneCodeBlock } from "@/components/ui/code-block";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneListCell } from "@/components/ui/list-cell";
import { ToneProgress } from "@/components/ui/progress";
import { ToneScrollArea } from "@/components/ui/scroll-area";
import { ToneSegmentedControl } from "@/components/ui/segmented-control";
import { ToneSheet } from "@/components/ui/sheet";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { ToneThinkingShimmer } from "@/components/ui/thinking-shimmer";
import { toneToast } from "@/components/ui/toaster";
import { ToneToolTrace, type ToneToolTraceStep } from "@/components/ui/tool-trace";
import { apiOps } from "@/lib/api-ops";
import { apiWorkflowsStudio, type WorkflowRunDetailV2 } from "@/lib/api-workflows-studio";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import { buildFdbUri, type FdbNavigateHandler } from "@/lib/navigation";
import { toneCn } from "@/lib/tone-cn";
import type { WorkflowItem } from "@/types";

import { STEP_TYPE_META } from "./workflow-types";

export interface WorkflowRunTraceSheetProps {
  workflow: WorkflowItem | null;
  spaceSlug: string;
  onClose: () => void;
  onNavigateUri?: FdbNavigateHandler;
  onRunsChanged?: () => void;
}

function statusTone(status: string): ToneBadgeTone {
  switch (status) {
    case "succeeded":
      return "success";
    case "failed":
      return "destructive";
    case "waiting_approval":
      return "warning";
    case "running":
    case "queued":
      return "info";
    default:
      return "neutral";
  }
}

function durationMs(start?: string | null, end?: string | null): number {
  if (!start) return 0;
  const s = new Date(start).getTime();
  const e = end ? new Date(end).getTime() : Date.now();
  if (Number.isNaN(s) || Number.isNaN(e)) return 0;
  return Math.max(0, e - s);
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

export function WorkflowRunTraceSheet({
  workflow,
  spaceSlug,
  onClose,
  onNavigateUri,
  onRunsChanged,
}: WorkflowRunTraceSheetProps) {
  const { toneLocale, t } = useI18n();
  const isZh = toneLocale === "zh";

  const [runs, setRuns] = useState<WorkflowRunDetailV2[]>([]);
  const [reloadTick, setReloadTick] = useState(0);
  const [loadedRunsKey, setLoadedRunsKey] = useState("");
  const [selectedRunId, setSelectedRunId] = useState<string>("");
  const [mobileShowRunDetail, setMobileShowRunDetail] = useState(false);
  const [detailCache, setDetailCache] = useState<{ id: string; data: WorkflowRunDetailV2 } | null>(
    null,
  );
  const [loadedDetailId, setLoadedDetailId] = useState("");
  const [filter, setFilter] = useState<"all" | "real" | "dry" | "failed">("all");
  const [traceViewMode, setTraceViewMode] = useState<"trace" | "tree" | "graph">("trace");
  const [retrying, setRetrying] = useState(false);

  const workflowId = workflow?.id || "";
  const runsKey = workflowId ? `${workflowId}:${reloadTick}` : "";
  const loading = Boolean(runsKey) && loadedRunsKey !== runsKey;

  const loadRuns = useCallback(() => {
    setReloadTick((t) => t + 1);
  }, []);

  useEffect(() => {
    if (!workflowId) return;
    let active = true;
    const key = `${workflowId}:${reloadTick}`;
    void api
      .listWorkflowRuns(workflowId)
      .then((res) => {
        if (!active) return;
        const list = (res || []) as unknown as WorkflowRunDetailV2[];
        setRuns(list);
      })
      .catch((err) => {
        if (active) toneToast.error(formatHumanError(err, t).message);
      })
      .finally(() => {
        if (active) setLoadedRunsKey(key);
      });
    return () => {
      active = false;
    };
  }, [workflowId, reloadTick, t]);

  const effectiveSelectedRunId = useMemo(() => {
    if (!workflowId || runs.length === 0) return "";
    if (selectedRunId && runs.some((r) => r.id === selectedRunId)) return selectedRunId;
    return runs[0].id;
  }, [workflowId, runs, selectedRunId]);

  useEffect(() => {
    if (!effectiveSelectedRunId) return;
    let active = true;
    apiOps
      .getWorkflowRunDetail(effectiveSelectedRunId)
      .then((res) => {
        if (!active) return;
        setDetailCache({
          id: effectiveSelectedRunId,
          data: res as unknown as WorkflowRunDetailV2,
        });
      })
      .catch(() => {
        if (!active) return;
        const fallback = runs.find((r) => r.id === effectiveSelectedRunId);
        if (fallback) {
          setDetailCache({ id: effectiveSelectedRunId, data: fallback });
        }
      })
      .finally(() => {
        if (active) setLoadedDetailId(effectiveSelectedRunId);
      });
    return () => {
      active = false;
    };
  }, [effectiveSelectedRunId, runs]);

  const detailLoading =
    Boolean(effectiveSelectedRunId) && loadedDetailId !== effectiveSelectedRunId;
  const selectedDetail =
    effectiveSelectedRunId && detailCache?.id === effectiveSelectedRunId
      ? detailCache.data
      : runs.find((r) => r.id === effectiveSelectedRunId) || null;

  const filteredRuns = useMemo(() => {
    return runs.filter((r) => {
      if (filter === "real") return !r.is_dry_run;
      if (filter === "dry") return Boolean(r.is_dry_run);
      if (filter === "failed") return r.status === "failed";
      return true;
    });
  }, [runs, filter]);

  const handleRetryRun = async (runId: string) => {
    setRetrying(true);
    try {
      const retried = await apiWorkflowsStudio.retryWorkflowRun(runId);
      toneToast.success(
        isZh
          ? `已从失败节点续跑：${retried.status}`
          : `Resumed from failed step: ${retried.status}`,
      );
      loadRuns();
      setSelectedRunId(retried.id);
      setDetailCache({ id: retried.id, data: retried });
      setLoadedDetailId(retried.id);
      onRunsChanged?.();
    } catch (err) {
      toneToast.error(formatHumanError(err, t).message);
    } finally {
      setRetrying(false);
    }
  };

  const activeNodes = useMemo(
    () => selectedDetail?.nodes || selectedDetail?.node_runs || [],
    [selectedDetail],
  );
  const totalRunMs = Math.max(
    1,
    durationMs(selectedDetail?.started_at, selectedDetail?.finished_at),
  );

  const runPlanSteps = useMemo<ReadonlyArray<ToneAgentPlanStep>>(() => {
    return activeNodes.map((node, idx) => {
      const meta = STEP_TYPE_META[node.step_type];
      const label =
        node.step_name || (meta ? (isZh ? meta.labelZh : meta.labelEn) : node.step_type);
      const st: ToneAgentPlanStep["status"] =
        node.status === "succeeded"
          ? "done"
          : node.status === "running" || node.status === "waiting_approval"
            ? "in_progress"
            : node.status === "skipped"
              ? "skipped"
              : "pending";
      return {
        id: node.id || `plan-${idx}`,
        title: `#${node.step_index + 1} ${label}`,
        detail: node.error || formatDuration(durationMs(node.started_at, node.finished_at)),
        status: st,
      };
    });
  }, [activeNodes, isZh]);

  const toolTraceSteps = useMemo<ReadonlyArray<ToneToolTraceStep>>(() => {
    return activeNodes.map((node, idx) => {
      const meta = STEP_TYPE_META[node.step_type];
      const label =
        node.step_name || (meta ? (isZh ? meta.labelZh : meta.labelEn) : node.step_type);
      const st: ToneToolTraceStep["status"] =
        node.status === "succeeded"
          ? "done"
          : node.status === "failed"
            ? "error"
            : node.status === "running"
              ? "running"
              : node.status === "skipped"
                ? "cancelled"
                : "pending";
      return {
        id: node.id || `trace-${idx}`,
        tool: node.step_type,
        label: `#${node.step_index + 1} ${label}`,
        status: st,
        durationMs: durationMs(node.started_at, node.finished_at),
        input: node.input_json ?? node.input,
        output: node.error
          ? { error: node.error, output: node.output_json ?? node.output }
          : (node.output_json ?? node.output),
      };
    });
  }, [activeNodes, isZh]);

  const runStartedAt = selectedDetail?.started_at;
  const agentTreeNodes = useMemo<ReadonlyArray<ToneAgentTreeNode>>(() => {
    const runStartMs = runStartedAt ? new Date(runStartedAt).getTime() : 0;
    return activeNodes.map((node, idx) => {
      const meta = STEP_TYPE_META[node.step_type];
      const label =
        node.step_name || (meta ? (isZh ? meta.labelZh : meta.labelEn) : node.step_type);
      const nodeStartMs = node.started_at ? new Date(node.started_at).getTime() : runStartMs;
      const offsetMs = Number.isFinite(nodeStartMs - runStartMs)
        ? Math.max(0, nodeStartMs - runStartMs)
        : 0;
      const st: ToneAgentTreeNode["status"] =
        node.status === "succeeded"
          ? "done"
          : node.status === "failed"
            ? "error"
            : node.status === "running" || node.status === "waiting_approval"
              ? "running"
              : "queued";
      return {
        id: node.id || `tree-${idx}`,
        name: `#${node.step_index + 1} ${label}`,
        role: node.step_type,
        status: st,
        startMs: offsetMs,
        durationMs: Math.max(1, durationMs(node.started_at, node.finished_at)),
        input: node.input_json ?? node.input,
        output: node.output_json ?? node.output,
        error: node.error || undefined,
      };
    });
  }, [activeNodes, isZh, runStartedAt]);

  const runGraphData = useMemo<{
    nodes: ToneAgentGraphNode[];
    edges: ToneAgentGraphEdge[];
  }>(() => {
    const nodes: ToneAgentGraphNode[] = activeNodes.map((node, idx) => {
      const meta = STEP_TYPE_META[node.step_type];
      const label =
        node.step_name || (meta ? (isZh ? meta.labelZh : meta.labelEn) : node.step_type);
      const st: ToneAgentGraphNode["status"] =
        node.status === "succeeded"
          ? "done"
          : node.status === "failed"
            ? "error"
            : node.status === "running" || node.status === "waiting_approval"
              ? "running"
              : "queued";
      return {
        id: node.id || `gnode-${idx}`,
        name: `#${node.step_index + 1} ${label}`,
        role: node.step_type,
        status: st,
        layer: idx,
        durationMs: durationMs(node.started_at, node.finished_at),
        input: node.input_json ?? node.input,
        output: node.output_json ?? node.output,
        error: node.error || undefined,
      };
    });
    const edges: ToneAgentGraphEdge[] = [];
    for (let i = 1; i < nodes.length; i += 1) {
      edges.push({
        id: `ge-${nodes[i - 1].id}-${nodes[i].id}`,
        from: nodes[i - 1].id,
        to: nodes[i].id,
        critical: nodes[i].status === "error",
      });
    }
    return { nodes, edges };
  }, [activeNodes, isZh]);

  return (
    <ToneSheet
      open={Boolean(workflow)}
      onClose={() => {
        setMobileShowRunDetail(false);
        onClose();
      }}
      side="right"
      locale={toneLocale}
      className="w-full sm:max-w-4xl"
      title={
        workflow
          ? isZh
            ? `执行追踪与步骤日志 · ${workflow.name}`
            : `Execution Trace · ${workflow.name}`
          : ""
      }
      subtitle={
        isZh
          ? "自动展开最新一次执行，支持按节点查看输入/输出 JSON、耗时瀑布图、审批直达与失败节点续跑。"
          : "Auto-expands the latest execution with per-step I/O traces, latency waterfall, direct approval jump, and failed-step retry."
      }
    >
      <div className="min-w-0 max-w-full space-y-4">
        {/* Toolbar */}
        <div className="flex min-w-0 items-center justify-between gap-2">
          <div className="min-w-0 flex-1 overflow-x-auto pb-0.5">
            <ToneSegmentedControl
              size="sm"
              locale={toneLocale}
              aria-label={isZh ? "按执行类型筛选" : "Filter runs"}
              value={filter}
              onChange={(val) => {
                setFilter(val);
                setMobileShowRunDetail(false);
              }}
              className="w-max"
              options={[
                { value: "all", label: isZh ? "全部" : "All" },
                { value: "real", label: isZh ? "真实执行" : "Live" },
                { value: "dry", label: isZh ? "模拟 Dry-Run" : "Dry-Run" },
                { value: "failed", label: isZh ? "失败" : "Failed" },
              ]}
            />
          </div>
          <ToneButton
            size="sm"
            variant="secondary"
            className="min-h-[40px] shrink-0 sm:min-h-0"
            onClick={loadRuns}
            disabled={loading}
          >
            <RefreshCw className={`mr-1.5 h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            {isZh ? "刷新" : "Refresh"}
          </ToneButton>
        </div>

        {loading && runs.length === 0 ? (
          <div className="space-y-3">
            <ToneSkeleton className="h-24 rounded-[var(--tone-radius-md)]" />
            <ToneSkeleton className="h-48 rounded-[var(--tone-radius-md)]" />
          </div>
        ) : filteredRuns.length === 0 ? (
          <ToneEmptyState
            icon={<Clock className="h-5 w-5" strokeWidth={TONE_ICON_STROKE} />}
            title={isZh ? "暂无匹配的执行记录" : "No matching workflow runs"}
            description={
              isZh
                ? "点击「Dry-Run 试跑」或「立即触发」生成第一条可视化步骤追踪记录。"
                : "Click Dry-Run or Trigger Now to produce your first execution trace."
            }
          />
        ) : (
          <div className="grid min-w-0 grid-cols-1 gap-4 md:grid-cols-12">
            {/* Left Run List */}
            <ToneScrollArea
              maxHeight="68vh"
              viewportClassName="space-y-1.5 pr-1"
              className={toneCn(
                "min-w-0 md:col-span-4 md:block",
                mobileShowRunDetail ? "hidden" : "block",
              )}
            >
              {filteredRuns.map((run) => {
                const selected = run.id === effectiveSelectedRunId;
                const ms = durationMs(run.started_at, run.finished_at);
                return (
                  <ToneListCell
                    key={run.id}
                    showChevron={false}
                    onClick={() => {
                      setSelectedRunId(run.id);
                      setMobileShowRunDetail(true);
                    }}
                    title={
                      <div className="flex min-w-0 items-center justify-between gap-1.5">
                        <div className="flex min-w-0 flex-wrap items-center gap-1">
                          <ToneBadge tone={statusTone(run.status)} className="text-xs">
                            {run.status}
                          </ToneBadge>
                          {run.is_dry_run && (
                            <ToneBadge tone="info" className="text-xs">
                              DRY-RUN
                            </ToneBadge>
                          )}
                          {run.parent_run_id && (
                            <ToneBadge tone="neutral" className="text-xs">
                              RETRY
                            </ToneBadge>
                          )}
                        </div>
                        <span className="tone-tabular shrink-0 font-mono text-xs text-[var(--tone-ink-muted)]">
                          {formatDuration(ms)}
                        </span>
                      </div>
                    }
                    description={
                      <span className="block space-y-0.5">
                        <span className="block truncate font-mono text-xs text-[var(--tone-ink-muted)]">
                          {run.id}
                        </span>
                        <span className="tone-tabular block text-xs text-[var(--tone-ink-muted)]">
                          {run.started_at ? new Date(run.started_at).toLocaleString() : "—"}
                        </span>
                      </span>
                    }
                    className={`rounded-[var(--tone-radius-md)] px-3 py-2 ${
                      selected
                        ? "bg-[var(--tone-bg-selected)]"
                        : "bg-[var(--tone-bg-subtle)] hover:bg-[var(--tone-bg-hover)]"
                    }`}
                  />
                );
              })}
            </ToneScrollArea>

            {/* Right Selected Trace Detail */}
            <div
              className={toneCn(
                "min-w-0 md:col-span-8 md:block",
                mobileShowRunDetail ? "block" : "hidden",
              )}
            >
              <div className="mb-2 flex items-center justify-between gap-2 md:hidden">
                <ToneButton
                  variant="ghost"
                  size="sm"
                  className="-ml-2 min-h-[44px] gap-1.5 px-2.5 text-[var(--tone-ink)]"
                  onClick={() => setMobileShowRunDetail(false)}
                >
                  <ChevronLeft
                    aria-hidden="true"
                    className="h-4 w-4 shrink-0"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  <span>{isZh ? "返回执行列表" : "Back to runs"}</span>
                </ToneButton>
              </div>
              <ToneScrollArea maxHeight="68vh" viewportClassName="space-y-3 pr-1">
                {detailLoading || !selectedDetail ? (
                  <ToneSkeleton className="h-64 rounded-[var(--tone-radius-md)]" />
                ) : (
                  <>
                    {/* Run Summary Banner */}
                    <div className="rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] p-3.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <ToneBadge tone={statusTone(selectedDetail.status)}>
                            {selectedDetail.status}
                          </ToneBadge>
                          {selectedDetail.is_dry_run && (
                            <ToneBadge tone="info">
                              <FlaskConical className="mr-1 h-3 w-3" />
                              DRY-RUN
                            </ToneBadge>
                          )}
                          <span className="tone-tabular font-mono text-xs text-[var(--tone-ink-muted)]">
                            {formatDuration(totalRunMs)}
                          </span>
                        </div>

                        <div className="flex flex-wrap items-center gap-1.5">
                          {selectedDetail.waiting_approval_id && onNavigateUri && (
                            <ToneButton
                              size="sm"
                              variant="primary"
                              onClick={() => {
                                onNavigateUri(
                                  buildFdbUri({
                                    spaceSlug,
                                    kind: "approval",
                                    target: selectedDetail.waiting_approval_id!,
                                  }),
                                );
                                onClose();
                              }}
                            >
                              <ShieldAlert className="mr-1.5 h-3.5 w-3.5" />
                              {isZh ? "立即前往审批" : "Open Approval"}
                              <ArrowUpRight className="ml-1 h-3.5 w-3.5" />
                            </ToneButton>
                          )}
                          {selectedDetail.status === "failed" && !selectedDetail.is_dry_run && (
                            <ToneButton
                              size="sm"
                              variant="primary"
                              onClick={() => handleRetryRun(selectedDetail.id)}
                              disabled={retrying}
                            >
                              <RotateCcw
                                className={`mr-1.5 h-3.5 w-3.5 ${retrying ? "animate-spin" : ""}`}
                              />
                              {isZh ? "从失败节点续跑" : "Retry Failed Step"}
                            </ToneButton>
                          )}
                        </div>
                      </div>

                      {selectedDetail.parent_run_id && (
                        <p className="mt-1.5 break-all font-mono text-sm text-[var(--tone-ink-muted)]">
                          {isZh ? "续跑自父执行：" : "Retried from: "}
                          {selectedDetail.parent_run_id}
                        </p>
                      )}

                      {(selectedDetail.status === "running" ||
                        selectedDetail.status === "queued") && (
                        <div className="mt-2">
                          <ToneThinkingShimmer
                            text={isZh ? "工作流节点执行中…" : "Executing workflow steps…"}
                          />
                        </div>
                      )}

                      {selectedDetail.error && (
                        <div className="mt-2">
                          <ToneAlert
                            tone="destructive"
                            title={isZh ? "运行错误" : "Run Error"}
                            action={
                              !selectedDetail.is_dry_run ? (
                                <ToneButton
                                  size="xs"
                                  variant="secondary"
                                  onClick={() => handleRetryRun(selectedDetail.id)}
                                  disabled={retrying}
                                >
                                  {isZh ? "从失败节点续跑" : "Retry Failed Step"}
                                </ToneButton>
                              ) : undefined
                            }
                          >
                            {selectedDetail.error}
                          </ToneAlert>
                        </div>
                      )}
                    </div>

                    {/* Trigger Event Payload */}
                    {selectedDetail.trigger_event &&
                      Object.keys(selectedDetail.trigger_event).length > 0 && (
                        <div className="min-w-0 max-w-full overflow-x-auto">
                          <ToneCodeBlock
                            title={isZh ? "触发载荷 (trigger_event)" : "Trigger Event Payload"}
                            language="json"
                            code={JSON.stringify(selectedDetail.trigger_event, null, 2)}
                            showLineNumbers={false}
                            showWrapToggle={false}
                            maxHeight={132}
                            locale={toneLocale}
                            className="min-w-0 max-w-full"
                          />
                        </div>
                      )}

                    {/* Step Plan & Visualization Mode Switcher */}
                    {activeNodes.length > 0 && (
                      <div className="space-y-2.5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-secondary)]">
                            {isZh ? "步骤执行追踪" : "Step Execution Trace"}
                          </span>
                          <ToneSegmentedControl<"trace" | "tree" | "graph">
                            size="sm"
                            locale={toneLocale}
                            aria-label={isZh ? "执行追踪视图" : "Execution trace view"}
                            value={traceViewMode}
                            onChange={setTraceViewMode}
                            options={[
                              { value: "trace", label: isZh ? "轨迹明细" : "Trace" },
                              { value: "tree", label: isZh ? "耗时树" : "Tree" },
                              { value: "graph", label: isZh ? "拓扑图" : "Graph" },
                            ]}
                          />
                        </div>

                        <ToneAgentPlanCard
                          title={isZh ? "流程执行计划" : "Workflow Execution Plan"}
                          steps={runPlanSteps}
                          locale={toneLocale}
                        />

                        {traceViewMode === "tree" ? (
                          <ToneAgentTree
                            nodes={agentTreeNodes}
                            totalDurationMs={totalRunMs}
                            locale={toneLocale}
                          />
                        ) : traceViewMode === "graph" ? (
                          <ToneAgentGraph
                            title={workflow?.name || (isZh ? "执行拓扑" : "Execution Graph")}
                            nodes={runGraphData.nodes}
                            edges={runGraphData.edges}
                            locale={toneLocale}
                            height={300}
                          />
                        ) : (
                          <ToneToolTrace
                            title={isZh ? "步骤调用轨迹" : "Step Tool Trace"}
                            steps={toolTraceSteps}
                            defaultOpen
                            locale={toneLocale}
                          />
                        )}
                      </div>
                    )}

                    {/* Step Waterfall & I/O Diff */}
                    <div className="space-y-2.5">
                      {activeNodes.length === 0 ? (
                        <p className="text-sm text-[var(--tone-ink-muted)]">
                          {isZh
                            ? "本次执行尚未产生步骤节点轨迹。"
                            : "No step traces recorded for this run."}
                        </p>
                      ) : traceViewMode === "trace" ? (
                        activeNodes.map((node, idx) => {
                          const meta = STEP_TYPE_META[node.step_type];
                          const nodeMs = durationMs(node.started_at, node.finished_at);
                          const pct = Math.max(
                            4,
                            Math.min(100, Math.round((nodeMs / totalRunMs) * 100)),
                          );
                          const outputObj = (node.output_json ?? node.output ?? {}) as Record<
                            string,
                            unknown
                          >;
                          const assistantText =
                            typeof outputObj.assistant_output === "string"
                              ? outputObj.assistant_output
                              : "";
                          const convId =
                            typeof outputObj.conversation_id === "string"
                              ? outputObj.conversation_id
                              : "";

                          return (
                            <ToneCard
                              key={node.id || `${idx}`}
                              className="min-w-0 max-w-full overflow-hidden p-3.5"
                            >
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <div className="flex items-center gap-2">
                                  {node.status === "failed" ? (
                                    <XCircle className="h-4 w-4 text-[var(--tone-danger)]" />
                                  ) : node.status === "skipped" ? (
                                    <SkipForward className="h-4 w-4 text-[var(--tone-ink-muted)]" />
                                  ) : (
                                    <CheckCircle2 className="h-4 w-4 text-[var(--tone-success-ink)]" />
                                  )}
                                  <span className="text-xs font-semibold text-[var(--tone-ink)]">
                                    #{node.step_index + 1}{" "}
                                    {node.step_name ||
                                      (meta
                                        ? isZh
                                          ? meta.labelZh
                                          : meta.labelEn
                                        : node.step_type)}
                                  </span>
                                  <ToneBadge tone={statusTone(node.status)} className="text-xs">
                                    {node.status}
                                  </ToneBadge>
                                </div>
                                <span className="tone-tabular font-mono text-xs text-[var(--tone-ink-muted)]">
                                  {formatDuration(nodeMs)}
                                </span>
                              </div>

                              {/* Waterfall Bar */}
                              <ToneProgress
                                value={pct}
                                max={100}
                                size="sm"
                                tone={
                                  node.status === "failed"
                                    ? "destructive"
                                    : node.status === "skipped"
                                      ? "neutral"
                                      : "accent"
                                }
                                ariaLabel={
                                  node.step_name ||
                                  (meta ? (isZh ? meta.labelZh : meta.labelEn) : node.step_type)
                                }
                                locale={toneLocale}
                                className="mt-2"
                              />

                              {node.error && (
                                <ToneAlert
                                  tone="destructive"
                                  title={isZh ? "步骤执行报错" : "Step Error"}
                                  className="mt-2"
                                >
                                  {node.error}
                                </ToneAlert>
                              )}

                              {assistantText && (
                                <div className="mt-2.5 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] p-3">
                                  <div className="mb-1 flex items-center justify-between">
                                    <span className="text-xs font-semibold text-[var(--tone-ink-muted)]">
                                      {isZh ? "AI 员工输出" : "AI Output"}
                                    </span>
                                    {convId && onNavigateUri && (
                                      <ToneButton
                                        size="sm"
                                        variant="ghost"
                                        onClick={() => {
                                          onNavigateUri(
                                            buildFdbUri({
                                              spaceSlug,
                                              kind: "conversation",
                                              target: convId,
                                            }),
                                          );
                                          onClose();
                                        }}
                                      >
                                        {isZh ? "查看对话" : "Open Chat"}
                                        <ArrowUpRight className="ml-1 h-3 w-3" />
                                      </ToneButton>
                                    )}
                                  </div>
                                  <ToneStreamMarkdown
                                    content={assistantText}
                                    mode="static"
                                    onNavigateUri={onNavigateUri}
                                    locale={toneLocale}
                                  />
                                </div>
                              )}

                              <div className="mt-2.5 grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-2">
                                <div className="min-w-0 max-w-full overflow-x-auto">
                                  <ToneCodeBlock
                                    title={isZh ? "输入 (Input)" : "Input"}
                                    language="json"
                                    code={JSON.stringify(
                                      node.input_json ?? node.input ?? {},
                                      null,
                                      2,
                                    )}
                                    showLineNumbers={false}
                                    showWrapToggle={false}
                                    maxHeight={140}
                                    locale={toneLocale}
                                    className="min-w-0 max-w-full"
                                  />
                                </div>
                                <div className="min-w-0 max-w-full overflow-x-auto">
                                  <ToneCodeBlock
                                    title={isZh ? "输出 (Output)" : "Output"}
                                    language="json"
                                    code={JSON.stringify(outputObj, null, 2)}
                                    showLineNumbers={false}
                                    showWrapToggle={false}
                                    maxHeight={140}
                                    locale={toneLocale}
                                    className="min-w-0 max-w-full"
                                  />
                                </div>
                              </div>
                            </ToneCard>
                          );
                        })
                      ) : null}
                    </div>
                  </>
                )}
              </ToneScrollArea>
            </div>
          </div>
        )}
      </div>
    </ToneSheet>
  );
}
