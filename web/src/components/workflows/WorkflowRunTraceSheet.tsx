import {
  ArrowUpRight,
  CheckCircle2,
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
import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge, type ToneBadgeTone } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneSheet } from "@/components/ui/sheet";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { toneToast } from "@/components/ui/toaster";
import { apiOps } from "@/lib/api-ops";
import { apiWorkflowsStudio, type WorkflowRunDetailV2 } from "@/lib/api-workflows-studio";
import { useI18n } from "@/lib/i18n";
import { SafeMarkdown } from "@/lib/markdown";
import { buildFdbUri, type FdbNavigateHandler } from "@/lib/navigation";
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
  const { toneLocale } = useI18n();
  const isZh = toneLocale === "zh";

  const [runs, setRuns] = useState<WorkflowRunDetailV2[]>([]);
  const [reloadTick, setReloadTick] = useState(0);
  const [loadedRunsKey, setLoadedRunsKey] = useState("");
  const [selectedRunId, setSelectedRunId] = useState<string>("");
  const [detailCache, setDetailCache] = useState<{ id: string; data: WorkflowRunDetailV2 } | null>(
    null,
  );
  const [loadedDetailId, setLoadedDetailId] = useState("");
  const [filter, setFilter] = useState<"all" | "real" | "dry" | "failed">("all");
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
        if (active) toneToast.error(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (active) setLoadedRunsKey(key);
      });
    return () => {
      active = false;
    };
  }, [workflowId, reloadTick]);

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
      toneToast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setRetrying(false);
    }
  };

  const activeNodes = selectedDetail?.nodes || selectedDetail?.node_runs || [];
  const totalRunMs = Math.max(
    1,
    durationMs(selectedDetail?.started_at, selectedDetail?.finished_at),
  );

  return (
    <ToneSheet
      open={Boolean(workflow)}
      onClose={onClose}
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
      <div className="space-y-4">
        {/* Toolbar */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1">
            {(
              [
                { id: "all", zh: "全部", en: "All" },
                { id: "real", zh: "真实执行", en: "Live" },
                { id: "dry", zh: "模拟 Dry-Run", en: "Dry-Run" },
                { id: "failed", zh: "失败", en: "Failed" },
              ] as const
            ).map((f) => (
              <ToneButton
                key={f.id}
                size="sm"
                variant={filter === f.id ? "primary" : "ghost"}
                onClick={() => setFilter(f.id)}
              >
                {isZh ? f.zh : f.en}
              </ToneButton>
            ))}
          </div>
          <ToneButton size="sm" variant="secondary" onClick={loadRuns} disabled={loading}>
            <RefreshCw className={`mr-1.5 h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            {isZh ? "刷新" : "Refresh"}
          </ToneButton>
        </div>

        {loading && runs.length === 0 ? (
          <div className="space-y-3">
            <ToneSkeleton className="h-24 rounded-lg" />
            <ToneSkeleton className="h-48 rounded-lg" />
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
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
            {/* Left Run List */}
            <div className="max-h-[68vh] space-y-1.5 overflow-y-auto pr-1 lg:col-span-4">
              {filteredRuns.map((run) => {
                const selected = run.id === effectiveSelectedRunId;
                const ms = durationMs(run.started_at, run.finished_at);
                return (
                  <button
                    key={run.id}
                    type="button"
                    onClick={() => setSelectedRunId(run.id)}
                    className={`w-full rounded-lg border p-2.5 text-left transition-colors ${
                      selected
                        ? "border-primary bg-primary/5"
                        : "border-border/80 bg-background hover:bg-muted/40"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-1.5">
                      <div className="flex flex-wrap items-center gap-1">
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
                      <span className="font-mono text-xs text-muted-foreground tone-tabular">
                        {formatDuration(ms)}
                      </span>
                    </div>
                    <p className="mt-1 truncate font-mono text-sm text-muted-foreground">
                      {run.id}
                    </p>
                    <p className="mt-0.5 text-sm text-muted-foreground tone-tabular">
                      {run.started_at ? new Date(run.started_at).toLocaleString() : "—"}
                    </p>
                  </button>
                );
              })}
            </div>

            {/* Right Selected Trace Detail */}
            <div className="max-h-[68vh] space-y-3 overflow-y-auto pr-1 lg:col-span-8">
              {detailLoading || !selectedDetail ? (
                <ToneSkeleton className="h-64 rounded-lg" />
              ) : (
                <>
                  {/* Run Summary Banner */}
                  <div className="rounded-lg border border-border bg-muted/20 p-3">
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
                        <span className="font-mono text-xs text-muted-foreground tone-tabular">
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
                      <p className="mt-1.5 font-mono text-sm text-muted-foreground">
                        {isZh ? "续跑自父执行：" : "Retried from: "}
                        {selectedDetail.parent_run_id}
                      </p>
                    )}

                    {selectedDetail.error && (
                      <div className="mt-2">
                        <ToneAlert tone="destructive" title={isZh ? "运行错误" : "Run Error"}>
                          {selectedDetail.error}
                        </ToneAlert>
                      </div>
                    )}
                  </div>

                  {/* Trigger Event Payload */}
                  {selectedDetail.trigger_event &&
                    Object.keys(selectedDetail.trigger_event).length > 0 && (
                      <div className="rounded-lg border border-border/80 bg-background p-3">
                        <p className="mb-1 text-sm font-semibold text-muted-foreground">
                          {isZh ? "触发载荷 (trigger_event)" : "Trigger Event Payload"}
                        </p>
                        <pre className="max-h-28 overflow-auto rounded bg-muted/30 p-2 font-mono text-xs text-foreground">
                          {JSON.stringify(selectedDetail.trigger_event, null, 2)}
                        </pre>
                      </div>
                    )}

                  {/* Step Waterfall & I/O Diff */}
                  <div className="space-y-2.5">
                    {activeNodes.length === 0 ? (
                      <p className="text-sm text-muted-foreground">
                        {isZh
                          ? "本次执行尚未产生步骤节点轨迹。"
                          : "No step traces recorded for this run."}
                      </p>
                    ) : (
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
                          <div
                            key={node.id || `${idx}`}
                            className="rounded-lg border border-border/80 bg-background p-3"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex items-center gap-2">
                                {node.status === "failed" ? (
                                  <XCircle className="h-4 w-4 text-destructive" />
                                ) : node.status === "skipped" ? (
                                  <SkipForward className="h-4 w-4 text-muted-foreground" />
                                ) : (
                                  <CheckCircle2 className="h-4 w-4 text-[var(--tone-success-ink)]" />
                                )}
                                <span className="text-xs font-semibold text-foreground">
                                  #{node.step_index + 1}{" "}
                                  {node.step_name ||
                                    (meta ? (isZh ? meta.labelZh : meta.labelEn) : node.step_type)}
                                </span>
                                <ToneBadge tone={statusTone(node.status)} className="text-xs">
                                  {node.status}
                                </ToneBadge>
                              </div>
                              <span className="font-mono text-xs text-muted-foreground tone-tabular">
                                {formatDuration(nodeMs)}
                              </span>
                            </div>

                            {/* Waterfall Bar */}
                            <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-muted">
                              <div
                                className={`h-full rounded-full ${
                                  node.status === "failed"
                                    ? "bg-destructive"
                                    : node.status === "skipped"
                                      ? "bg-muted-foreground/40"
                                      : "bg-primary"
                                }`}
                                style={{ width: `${pct}%` }}
                              />
                            </div>

                            {node.error && (
                              <p className="mt-2 rounded bg-destructive/10 px-2 py-1 text-sm text-destructive">
                                {node.error}
                              </p>
                            )}

                            {assistantText && (
                              <div className="mt-2.5 rounded-md border border-border/70 bg-muted/20 p-2.5">
                                <div className="mb-1 flex items-center justify-between">
                                  <span className="text-xs font-semibold text-muted-foreground">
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
                                <div className="prose prose-xs max-w-none text-xs">
                                  <SafeMarkdown content={assistantText} />
                                </div>
                              </div>
                            )}

                            <div className="mt-2.5 grid grid-cols-1 gap-2 sm:grid-cols-2">
                              <div>
                                <p className="mb-1 text-sm font-medium text-muted-foreground">
                                  {isZh ? "输入 (Input)" : "Input"}
                                </p>
                                <pre className="max-h-32 overflow-auto rounded border border-border/60 bg-muted/20 p-2 font-mono text-xs text-muted-foreground">
                                  {JSON.stringify(node.input_json ?? node.input ?? {}, null, 2)}
                                </pre>
                              </div>
                              <div>
                                <p className="mb-1 text-sm font-medium text-muted-foreground">
                                  {isZh ? "输出 (Output)" : "Output"}
                                </p>
                                <pre className="max-h-32 overflow-auto rounded border border-border/60 bg-muted/20 p-2 font-mono text-xs text-foreground">
                                  {JSON.stringify(outputObj, null, 2)}
                                </pre>
                              </div>
                            </div>
                          </div>
                        );
                      })
                    )}
                  </div>
                </>
              )}
            </div>
          </div>
        )}
      </div>
    </ToneSheet>
  );
}
