import {
  ArrowDown,
  ArrowUp,
  Bot,
  ChevronLeft,
  Clock,
  Copy,
  Database,
  FlaskConical,
  GitBranch,
  Globe,
  Play,
  Plus,
  Radio,
  Save,
  Search,
  Send,
  ShieldCheck,
  Trash2,
  Webhook,
} from "lucide-react";
import { Suspense, lazy, useMemo, useState } from "react";

import {
  ToneAgentGraph,
  type ToneAgentGraphEdge,
  type ToneAgentGraphNode,
} from "@/components/tone/agent-graph";
import { ToneAnimatedItem, ToneAnimatedList } from "@/components/ui/animated-list";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCard } from "@/components/ui/card";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneCollapse } from "@/components/ui/presence";
import { ToneSegmentedControl } from "@/components/ui/segmented-control";
import { ToneSheet } from "@/components/ui/sheet";
import { ToneSpinner } from "@/components/ui/spinner";
import { ToneStatefulButton } from "@/components/ui/stateful-button";
import { pickLocalized, useI18n } from "@/lib/i18n";
import type { TranslationKey } from "@/lib/locales/zh-CN";
import type { WorkflowEventCatalogItem } from "@/lib/api-workflows-studio";
import { toneCn } from "@/lib/tone-cn";
import { isImeComposing } from "@/lib/tone-runtime";
import type { ChannelItem, TableSummary, WorkflowGraph, WorkflowStep } from "@/types";

import { WorkflowDryRunModal } from "./WorkflowDryRunModal";
import { WorkflowStepInspector } from "./WorkflowStepInspector";
import { WorkflowTriggerConfig } from "./WorkflowTriggerConfig";
import { WorkflowMcpPublishControl } from "./dag/WorkflowMcpPublishControl";
import { compileStepsToGraph, extractLinearStepsFromGraph } from "./dag/dag-compat";
import {
  createDefaultStep,
  STEP_TYPE_META,
  type WorkflowDraft,
  type WorkflowStepV2,
} from "./workflow-types";

const LazyWorkflowDagFlowCanvas = lazy(() =>
  import("./dag/WorkflowDagFlowCanvas").then((m) => ({
    default: m.WorkflowDagFlowCanvas,
  })),
);

export interface WorkflowCanvasEditorProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  inline?: boolean;
  onBack?: () => void;
  spaceSlug: string;
  draft: WorkflowDraft;
  onChangeDraft: (updater: (prev: WorkflowDraft) => WorkflowDraft) => void;
  saving: boolean;
  onSave: () => Promise<void> | void;
  eventCatalog: WorkflowEventCatalogItem[];
  agents?: Array<{ id: string; name: string }>;
  channels: ChannelItem[];
  tables: TableSummary[];
  onWebhookRotated?: (workflowId: string, token: string) => void;
}

const STEP_PALETTE: ReadonlyArray<WorkflowStep["type"]> = [
  "kb_search",
  "agent_prompt",
  "condition",
  "table_upsert",
  "approval_gate",
  "notify",
  "http_webhook",
];

function renderStepIcon(type: string) {
  switch (type) {
    case "kb_search":
      return <Search className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} />;
    case "agent_prompt":
      return <Bot className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} />;
    case "condition":
      return <GitBranch className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} />;
    case "table_upsert":
      return <Database className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} />;
    case "approval_gate":
      return <ShieldCheck className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} />;
    case "http_webhook":
      return <Globe className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} />;
    case "notify":
    default:
      return <Send className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} />;
  }
}

function renderTriggerIcon(type: string) {
  switch (type) {
    case "schedule":
      return <Clock className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} />;
    case "event":
      return <Radio className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} />;
    case "webhook":
      return <Webhook className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} />;
    default:
      return <Play className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} />;
  }
}

function summarizeStep(
  step: WorkflowStep,
  t: (key: TranslationKey, vars?: Record<string, string | number>) => string,
): string {
  const cfg = (step.config && typeof step.config === "object" ? step.config : {}) as Record<
    string,
    unknown
  >;
  switch (step.type) {
    case "condition":
      return `${String(cfg.left || "?")} ${String(cfg.operator || "equals")} ${String(cfg.right ?? "")} → false: ${String(cfg.on_false || "stop")}`;
    case "kb_search":
      return String(cfg.query || t("workflows.canvas.noQuerySet"));
    case "agent_prompt":
      return String(cfg.prompt || t("workflows.canvas.noPromptSet")).slice(0, 80);
    case "table_upsert":
      return String(cfg.table_slug || t("workflows.canvas.noTableSelected"));
    case "approval_gate":
      return String(cfg.title || t("workflows.canvas.humanApprovalRequired"));
    case "http_webhook":
      return `${String(cfg.method || "POST")} ${String(cfg.url || "https://...")}`;
    case "notify":
      return `[${String(cfg.channel || "default")}] ${String(cfg.title || cfg.message || "").slice(0, 60)}`;
    default:
      return step.type;
  }
}

export function WorkflowCanvasEditor({
  open,
  onOpenChange,
  inline = false,
  onBack,
  spaceSlug,
  draft,
  onChangeDraft,
  saving,
  onSave,
  eventCatalog,
  agents = [],
  channels,
  tables,
  onWebhookRotated,
}: WorkflowCanvasEditorProps) {
  const { toneLocale, t } = useI18n();

  // "trigger" or numeric step index
  const [selectedTarget, setSelectedTarget] = useState<"trigger" | number>("trigger");
  const [mobilePane, setMobilePane] = useState<"canvas" | "inspector">("canvas");
  const isV2Graph =
    draft.schema_version === 2 ||
    Boolean(draft.graph && Array.isArray(draft.graph.nodes) && draft.graph.nodes.length > 0);
  const [canvasMode, setCanvasMode] = useState<"steps" | "graph" | "dag">(
    isV2Graph ? "dag" : "steps",
  );
  const [insertMenuAt, setInsertMenuAt] = useState<number | null>(null);
  const [dryRunOpen, setDryRunOpen] = useState(false);

  const effectiveGraph = useMemo<WorkflowGraph>(() => {
    if (draft.graph && Array.isArray(draft.graph.nodes) && draft.graph.nodes.length > 0) {
      return draft.graph;
    }
    return compileStepsToGraph(draft);
  }, [draft]);

  const handleUpgradeToV2Dag = () => {
    const compiled = effectiveGraph;
    onChangeDraft((prev) => ({
      ...prev,
      schema_version: 2,
      graph: prev.graph && prev.graph.nodes.length > 0 ? prev.graph : compiled,
    }));
    setCanvasMode("dag");
  };

  const handleGraphChange = (updater: (prev: WorkflowGraph) => WorkflowGraph) => {
    onChangeDraft((prev) => {
      const base =
        prev.graph && Array.isArray(prev.graph.nodes) && prev.graph.nodes.length > 0
          ? prev.graph
          : compileStepsToGraph(prev);
      const nextGraph = updater(base);
      return {
        ...prev,
        schema_version: 2,
        graph: nextGraph,
        steps: extractLinearStepsFromGraph(nextGraph),
      };
    });
  };

  const hasRunnableNodes =
    canvasMode === "dag" || isV2Graph ? effectiveGraph.nodes.length > 1 : draft.steps.length > 0;

  const selectedStepIndex =
    typeof selectedTarget === "number" && selectedTarget < draft.steps.length
      ? selectedTarget
      : null;

  const selectNode = (target: "trigger" | number) => {
    setSelectedTarget(target);
    setMobilePane("inspector");
  };

  const insertStepAt = (index: number, type: WorkflowStep["type"]) => {
    const step = createDefaultStep(type, draft.steps.length);
    onChangeDraft((prev) => {
      const nextSteps = [...prev.steps];
      nextSteps.splice(index, 0, step);
      return { ...prev, steps: nextSteps };
    });
    setSelectedTarget(index);
    setInsertMenuAt(null);
  };

  const moveStep = (index: number, delta: -1 | 1) => {
    const nextIdx = index + delta;
    if (nextIdx < 0 || nextIdx >= draft.steps.length) return;
    onChangeDraft((prev) => {
      const arr = [...prev.steps];
      const [moved] = arr.splice(index, 1);
      arr.splice(nextIdx, 0, moved);
      return { ...prev, steps: arr };
    });
    setSelectedTarget(nextIdx);
  };

  const duplicateStep = (index: number) => {
    const src = draft.steps[index];
    if (!src) return;
    const copy: WorkflowStepV2 = {
      ...src,
      id: `${src.type}_${draft.steps.length + 1}`,
      name: `${src.name || src.type} (Copy)`,
      config: src.config ? JSON.parse(JSON.stringify(src.config)) : {},
    };
    onChangeDraft((prev) => {
      const arr = [...prev.steps];
      arr.splice(index + 1, 0, copy);
      return { ...prev, steps: arr };
    });
    setSelectedTarget(index + 1);
  };

  const removeStep = (index: number) => {
    onChangeDraft((prev) => ({
      ...prev,
      steps: prev.steps.filter((_, i) => i !== index),
    }));
    setSelectedTarget("trigger");
  };

  const triggerSubtitle = useMemo(() => {
    if (draft.trigger_type === "schedule") {
      return `${draft.schedule.cron_expr} · ${draft.schedule.timezone}${draft.schedule.workdays_only ? t("workflows.canvas.workdays") : ""}`;
    }
    if (draft.trigger_type === "event") {
      return String(draft.trigger_config.event_type || t("workflows.canvas.selectEvent"));
    }
    if (draft.trigger_type === "webhook") {
      return draft.webhook_token
        ? `/api/v1/webhooks/workflows/${draft.webhook_token.slice(0, 14)}…`
        : t("workflows.canvas.hmacWebhookUrlGeneratedOn");
    }
    return t("workflows.canvas.manualTriggerOrApiInvocation");
  }, [draft, t]);

  const dagGraphData = useMemo<{
    nodes: ToneAgentGraphNode[];
    edges: ToneAgentGraphEdge[];
  }>(() => {
    const nodes: ToneAgentGraphNode[] = [
      {
        id: "__trigger__",
        name: t("workflows.canvas.trigger"),
        role: draft.trigger_type,
        status: "done",
        layer: 0,
        input: draft.trigger_config,
      },
    ];
    const edges: ToneAgentGraphEdge[] = [];
    const stepIdToNodeId = new Map<string, string>();
    draft.steps.forEach((step, idx) => {
      const nodeId = `step-${idx}`;
      if (step.id) stepIdToNodeId.set(step.id, nodeId);
      const meta = STEP_TYPE_META[step.type];
      nodes.push({
        id: nodeId,
        name: `#${idx + 1} ${step.name || (meta ? pickLocalized(toneLocale, meta.labelZh, meta.labelEn) : step.type)}`,
        role: step.type,
        status: selectedStepIndex === idx ? "running" : "queued",
        layer: idx + 1,
        input: step.config,
      });
    });

    draft.steps.forEach((step, idx) => {
      const fromId = idx === 0 ? "__trigger__" : `step-${idx - 1}`;
      const toId = `step-${idx}`;
      edges.push({
        id: `e-${fromId}-${toId}`,
        from: fromId,
        to: toId,
        critical: step.type === "approval_gate",
      });
      if (step.type === "condition") {
        const cfg = (step.config && typeof step.config === "object" ? step.config : {}) as Record<
          string,
          unknown
        >;
        const jumpId = typeof cfg.jump_to_step_id === "string" ? cfg.jump_to_step_id : "";
        const targetNodeId = jumpId ? stepIdToNodeId.get(jumpId) : undefined;
        if (cfg.on_false === "jump" && targetNodeId) {
          edges.push({
            id: `e-branch-${toId}-${targetNodeId}`,
            from: toId,
            to: targetNodeId,
            label: "False",
            retry: true,
          });
        }
      }
    });

    return { nodes, edges };
  }, [draft.steps, draft.trigger_config, draft.trigger_type, selectedStepIndex, t, toneLocale]);

  const selectedGraphNodeId =
    selectedStepIndex === null ? "__trigger__" : `step-${selectedStepIndex}`;

  const inspectorPaneLabel =
    selectedStepIndex === null
      ? t("workflows.canvas.triggerConfig")
      : t("workflows.canvas.step", { value: selectedStepIndex + 1 });

  const editorBody = (
    <div className="min-w-0 max-w-full space-y-4">
      {/* Top Metadata & Action Bar */}
      <div className="flex min-w-0 flex-col gap-2.5 rounded-[var(--tone-radius-lg)] bg-[var(--tone-bg-subtle)] p-3.5 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0 flex-1 space-y-1.5">
          <ToneInput
            value={draft.name}
            onChange={(e) => onChangeDraft((prev) => ({ ...prev, name: e.target.value }))}
            placeholder={t("workflows.canvas.workflowName")}
            className="font-semibold"
          />
          <ToneInput
            value={draft.description}
            onChange={(e) => onChangeDraft((prev) => ({ ...prev, description: e.target.value }))}
            placeholder={t("workflows.canvas.shortDescriptionShownOnWorkflow")}
            className="sm:text-xs"
          />
        </div>
        <div className="grid w-full grid-cols-2 gap-2 sm:flex sm:w-auto sm:shrink-0 sm:flex-wrap sm:items-center">
          <ToneSegmentedControl<"dag" | "steps">
            size="sm"
            locale={toneLocale}
            aria-label={pickLocalized(toneLocale, "编辑画布模式", "Editor mode")}
            value={canvasMode === "dag" ? "dag" : "steps"}
            onChange={(mode) => {
              if (mode === "dag") {
                handleUpgradeToV2Dag();
              } else {
                setCanvasMode("steps");
              }
            }}
            options={[
              { value: "dag", label: pickLocalized(toneLocale, "v2 自由画布", "v2 Canvas") },
              { value: "steps", label: pickLocalized(toneLocale, "步骤列表", "Linear Steps") },
            ]}
          />
          <ToneButton
            variant="secondary"
            className="min-h-[44px] sm:min-h-0"
            onClick={() => setDryRunOpen(true)}
            disabled={!hasRunnableNodes}
          >
            <FlaskConical className="mr-1.5 h-4 w-4 shrink-0" strokeWidth={TONE_ICON_STROKE} />
            <span className="truncate">{t("workflows.canvas.dryRunDraft")}</span>
          </ToneButton>
          <ToneStatefulButton
            variant="primary"
            size="md"
            locale={toneLocale}
            status={saving ? "loading" : "idle"}
            className="min-h-[44px] sm:min-h-0"
            onClick={onSave}
            disabled={!draft.name.trim() || !hasRunnableNodes}
            idleIcon={<Save className="h-4 w-4 shrink-0" strokeWidth={TONE_ICON_STROKE} />}
            idleLabel={t("workflows.canvas.saveWorkflow")}
            loadingLabel={t("workflows.canvas.saving")}
          />
        </div>
      </div>

      <WorkflowMcpPublishControl
        key={draft.id || "new-workflow-mcp"}
        spaceSlug={spaceSlug}
        draft={draft}
        onChangeDraft={onChangeDraft}
      />

      {canvasMode === "dag" ? (
        <Suspense
          fallback={
            <div className="flex min-h-[420px] items-center justify-center rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)]">
              <ToneSpinner />
            </div>
          }
        >
          <LazyWorkflowDagFlowCanvas
            spaceSlug={spaceSlug}
            draft={draft}
            onChangeDraft={onChangeDraft}
            graph={effectiveGraph}
            onChangeGraph={handleGraphChange}
            eventCatalog={eventCatalog}
            agents={agents}
            channels={channels}
            tables={tables}
            onWebhookRotated={onWebhookRotated}
          />
        </Suspense>
      ) : (
        <>
          {!isV2Graph && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-surface)] px-3 py-2 text-xs">
              <span className="text-[var(--tone-ink-muted)]">
                {pickLocalized(
                  toneLocale,
                  "当前为兼容步骤模式，可一键无损切换至 v2 可视化拖拽画布（支持并行分支、多路路由与单节点调试）。",
                  "Editing in linear step mode. Upgrade losslessly to the v2 visual canvas for branching, parallelism, and Pin Data.",
                )}
              </span>
              <ToneButton size="xs" variant="secondary" onClick={handleUpgradeToV2Dag}>
                {pickLocalized(toneLocale, "一键切换 v2 画布", "Upgrade to v2 Canvas")}
              </ToneButton>
            </div>
          )}

          {/* Mobile/Tablet Canvas ↔ Inspector Switcher (< lg) */}
          <div className="lg:hidden">
            <ToneSegmentedControl
              size="sm"
              fullWidth
              locale={toneLocale}
              aria-label={t("workflows.canvas.switchBetweenCanvasAndInspector")}
              value={mobilePane}
              onChange={setMobilePane}
              options={[
                {
                  value: "canvas",
                  label: t("workflows.canvas.canvas", { stepsCount: draft.steps.length }),
                },
                {
                  value: "inspector",
                  label: inspectorPaneLabel,
                },
              ]}
            />
          </div>

          {/* Split Canvas + Inspector */}
          <div className="grid min-w-0 grid-cols-1 gap-4 lg:grid-cols-12">
            {/* LEFT: Visual Flow Canvas */}
            <div
              className={toneCn(
                "min-w-0 space-y-3 rounded-[var(--tone-radius-lg)] bg-[var(--tone-bg-subtle)] p-3 sm:p-4 lg:col-span-6 lg:block lg:max-h-[64vh] lg:overflow-y-auto",
                mobilePane === "canvas" ? "block" : "hidden",
              )}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-secondary)]">
                  {t("workflows.canvas.flowView")}
                </span>
                <ToneSegmentedControl<"steps" | "graph">
                  size="sm"
                  locale={toneLocale}
                  aria-label={t("workflows.canvas.canvasViewMode")}
                  value={canvasMode === "graph" ? "graph" : "steps"}
                  onChange={(m) => setCanvasMode(m)}
                  options={[
                    { value: "steps", label: t("workflows.canvas.steps") },
                    { value: "graph", label: t("workflows.canvas.dagGraph") },
                  ]}
                />
              </div>

              {canvasMode === "graph" ? (
                <ToneAgentGraph
                  title={draft.name || t("workflows.canvas.workflowDag")}
                  nodes={dagGraphData.nodes}
                  edges={dagGraphData.edges}
                  selectedNodeId={selectedGraphNodeId}
                  onSelectNode={(node) => {
                    if (!node) return;
                    if (node.id === "__trigger__") {
                      selectNode("trigger");
                    } else if (node.id.startsWith("step-")) {
                      const idx = Number.parseInt(node.id.slice("step-".length), 10);
                      if (Number.isFinite(idx) && idx >= 0 && idx < draft.steps.length) {
                        selectNode(idx);
                      }
                    }
                  }}
                  locale={toneLocale}
                  height={380}
                />
              ) : (
                <div className="mx-auto flex min-w-0 max-w-md flex-col items-center">
                  {/* TRIGGER NODE */}
                  <ToneCard
                    interactive
                    role="button"
                    tabIndex={0}
                    onClick={() => selectNode("trigger")}
                    onKeyDown={(e) => {
                      if (isImeComposing(e)) return;
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        selectNode("trigger");
                      }
                    }}
                    className={`tone-focus w-full min-w-0 p-3.5 text-left ${
                      selectedTarget === "trigger"
                        ? "border-[var(--tone-accent)] bg-[var(--tone-bg-selected)]"
                        : "hover:border-[var(--tone-border-strong)]"
                    }`}
                  >
                    <div className="flex min-w-0 items-start justify-between gap-2">
                      <div className="flex min-w-0 flex-1 items-start gap-2">
                        <span className="mt-0.5 shrink-0 text-[var(--tone-ink-muted)]">
                          {renderTriggerIcon(draft.trigger_type)}
                        </span>
                        <div className="min-w-0 flex-1">
                          <p className="text-sm font-semibold text-[var(--tone-ink)]">
                            {t("workflows.canvas.trigger2")}
                          </p>
                          <p className="break-all text-sm text-[var(--tone-ink-muted)]">
                            {triggerSubtitle}
                          </p>
                        </div>
                      </div>
                      <ToneBadge tone="info" className="shrink-0 uppercase">
                        {draft.trigger_type}
                      </ToneBadge>
                    </div>
                  </ToneCard>

                  {/* STEPS CHAIN */}
                  <ToneAnimatedList animateOnMount className="w-full min-w-0">
                    {draft.steps.map((step, idx) => {
                      const meta = STEP_TYPE_META[step.type];
                      const selected = selectedStepIndex === idx;
                      const cfg = (
                        step.config && typeof step.config === "object" ? step.config : {}
                      ) as Record<string, unknown>;
                      const isCondition = step.type === "condition";
                      const onFalse = String(cfg.on_false || "stop");

                      return (
                        <ToneAnimatedItem
                          key={`${step.id || idx}-${idx}`}
                          staggerIndex={idx}
                          className="flex w-full min-w-0 flex-col items-center"
                        >
                          {/* Connector + Insert Button */}
                          <div className="relative flex flex-col items-center py-1">
                            <svg width="2" height="16" className="text-[var(--tone-border-strong)]">
                              <line
                                x1="1"
                                y1="0"
                                x2="1"
                                y2="16"
                                stroke="currentColor"
                                strokeWidth="2"
                              />
                            </svg>
                            <ToneButton
                              size="icon-sm"
                              variant="secondary"
                              onClick={() => setInsertMenuAt(insertMenuAt === idx ? null : idx)}
                              className="h-7 w-7 rounded-[var(--tone-radius-pill)] sm:h-6 sm:w-6"
                              aria-label={t("workflows.canvas.insertStepHere")}
                              title={t("workflows.canvas.insertStepHere")}
                            >
                              <Plus className="h-3 w-3" />
                            </ToneButton>
                            <svg width="2" height="14" className="text-[var(--tone-border-strong)]">
                              <line
                                x1="1"
                                y1="0"
                                x2="1"
                                y2="14"
                                stroke="currentColor"
                                strokeWidth="2"
                              />
                            </svg>
                          </div>

                          <ToneCollapse open={insertMenuAt === idx} className="w-full">
                            <div className="mb-2 w-full rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-surface)] p-2.5">
                              <p className="mb-1.5 text-sm font-medium text-[var(--tone-ink-muted)]">
                                {t("workflows.canvas.chooseStepTypeToInsert")}
                              </p>
                              <div className="flex flex-wrap gap-1.5">
                                {STEP_PALETTE.map((stType) => {
                                  const stMeta = STEP_TYPE_META[stType];
                                  return (
                                    <ToneButton
                                      key={stType}
                                      size="sm"
                                      variant="secondary"
                                      className="min-h-[44px] sm:min-h-0"
                                      onClick={() => insertStepAt(idx, stType)}
                                    >
                                      {pickLocalized(toneLocale, stMeta.labelZh, stMeta.labelEn)}
                                    </ToneButton>
                                  );
                                })}
                              </div>
                            </div>
                          </ToneCollapse>

                          {/* STEP NODE CARD */}
                          <ToneCard
                            interactive
                            role="button"
                            tabIndex={0}
                            onClick={() => selectNode(idx)}
                            onKeyDown={(e) => {
                              if (isImeComposing(e)) return;
                              if (e.key === "Enter" || e.key === " ") {
                                e.preventDefault();
                                selectNode(idx);
                              }
                            }}
                            className={`tone-focus w-full min-w-0 p-3 text-left ${
                              selected
                                ? "border-[var(--tone-accent)] bg-[var(--tone-bg-selected)]"
                                : "hover:border-[var(--tone-border-strong)]"
                            }`}
                          >
                            <div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                              <div className="flex min-w-0 flex-1 items-start gap-2">
                                <span className="mt-0.5 shrink-0 text-[var(--tone-ink-muted)]">
                                  {renderStepIcon(step.type)}
                                </span>
                                <div className="min-w-0 flex-1">
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <span className="tone-tabular truncate text-xs font-semibold text-[var(--tone-ink)]">
                                      #{idx + 1}{" "}
                                      {step.name ||
                                        (meta
                                          ? pickLocalized(toneLocale, meta.labelZh, meta.labelEn)
                                          : step.type)}
                                    </span>
                                    <span className="max-w-[120px] shrink-0 truncate rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-subtle)] px-1.5 py-0.5 font-mono text-xs text-[var(--tone-ink-muted)]">
                                      {step.id || `step_${idx + 1}`}
                                    </span>
                                  </div>
                                  <p className="mt-0.5 truncate font-mono text-sm text-[var(--tone-ink-muted)]">
                                    {summarizeStep(step, t)}
                                  </p>
                                </div>
                              </div>

                              <div
                                className="flex shrink-0 items-center justify-end gap-0.5 border-t border-[var(--tone-border-subtle)] pt-1.5 sm:border-0 sm:pt-0"
                                onClick={(e) => e.stopPropagation()}
                              >
                                <ToneButton
                                  size="icon-sm"
                                  variant="ghost"
                                  disabled={idx === 0}
                                  onClick={() => moveStep(idx, -1)}
                                  aria-label="Move up"
                                >
                                  <ArrowUp className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} />
                                </ToneButton>
                                <ToneButton
                                  size="icon-sm"
                                  variant="ghost"
                                  disabled={idx === draft.steps.length - 1}
                                  onClick={() => moveStep(idx, 1)}
                                  aria-label="Move down"
                                >
                                  <ArrowDown
                                    className="h-3.5 w-3.5"
                                    strokeWidth={TONE_ICON_STROKE}
                                  />
                                </ToneButton>
                                <ToneButton
                                  size="icon-sm"
                                  variant="ghost"
                                  onClick={() => duplicateStep(idx)}
                                  aria-label="Duplicate"
                                >
                                  <Copy className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} />
                                </ToneButton>
                                <ToneButton
                                  size="icon-sm"
                                  variant="ghost"
                                  disabled={draft.steps.length <= 1}
                                  onClick={() => removeStep(idx)}
                                  aria-label="Delete"
                                >
                                  <Trash2
                                    className="h-3.5 w-3.5 text-[var(--tone-danger)]"
                                    strokeWidth={TONE_ICON_STROKE}
                                  />
                                </ToneButton>
                              </div>
                            </div>

                            {/* Visual Condition Branch Indicator */}
                            {isCondition && (
                              <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--tone-border-subtle)] pt-2 text-xs">
                                <span className="inline-flex items-center gap-1 rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-subtle)] px-1.5 py-0.5 font-medium text-[var(--tone-success-ink)]">
                                  ✓ True → {t("workflows.canvas.nextStep")}
                                </span>
                                <span className="inline-flex items-center gap-1 rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-subtle)] px-1.5 py-0.5 font-medium text-[var(--tone-warning-ink)]">
                                  ✗ False →{" "}
                                  {onFalse === "jump"
                                    ? `jump(${String(cfg.jump_to_step_id || "?")})`
                                    : onFalse}
                                </span>
                              </div>
                            )}
                          </ToneCard>
                        </ToneAnimatedItem>
                      );
                    })}
                  </ToneAnimatedList>

                  {/* Append New Step */}
                  <div className="mt-2 flex w-full flex-col items-center">
                    <svg width="2" height="16" className="text-[var(--tone-border-strong)]">
                      <line x1="1" y1="0" x2="1" y2="16" stroke="currentColor" strokeWidth="2" />
                    </svg>
                    <div className="mt-1 w-full rounded-[var(--tone-radius-lg)] border border-dashed border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-3">
                      <p className="mb-2 text-center text-sm font-medium text-[var(--tone-ink-muted)]">
                        {t("workflows.canvas.appendStep")}
                      </p>
                      <div className="flex flex-wrap justify-center gap-1.5">
                        {STEP_PALETTE.map((stType) => {
                          const stMeta = STEP_TYPE_META[stType];
                          return (
                            <ToneButton
                              key={stType}
                              size="sm"
                              variant="secondary"
                              className="min-h-[44px] sm:min-h-0"
                              onClick={() => insertStepAt(draft.steps.length, stType)}
                            >
                              <Plus className="mr-1 h-3 w-3" />
                              {pickLocalized(toneLocale, stMeta.labelZh, stMeta.labelEn)}
                            </ToneButton>
                          );
                        })}
                      </div>
                    </div>
                  </div>
                </div>
              )}
            </div>

            {/* RIGHT: Node Inspector */}
            <div
              className={toneCn(
                "min-w-0 rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-3.5 sm:p-4 lg:col-span-6 lg:block lg:max-h-[64vh] lg:overflow-y-auto",
                mobilePane === "inspector" ? "block" : "hidden",
              )}
            >
              {selectedStepIndex === null ? (
                <WorkflowTriggerConfig
                  draft={draft}
                  onChange={onChangeDraft}
                  eventCatalog={eventCatalog}
                  tables={tables}
                  onWebhookRotated={onWebhookRotated}
                />
              ) : (
                <WorkflowStepInspector
                  spaceSlug={spaceSlug}
                  draft={draft}
                  stepIndex={selectedStepIndex}
                  step={draft.steps[selectedStepIndex]}
                  onUpdateStep={(patch) =>
                    onChangeDraft((prev) => ({
                      ...prev,
                      steps: prev.steps.map((s, i) =>
                        i === selectedStepIndex ? { ...s, ...patch } : s,
                      ),
                    }))
                  }
                  onUpdateConfig={(patch) =>
                    onChangeDraft((prev) => ({
                      ...prev,
                      steps: prev.steps.map((s, i) =>
                        i === selectedStepIndex
                          ? {
                              ...s,
                              config: {
                                ...(s.config && typeof s.config === "object" ? s.config : {}),
                                ...patch,
                              },
                            }
                          : s,
                      ),
                    }))
                  }
                  eventCatalog={eventCatalog}
                  agents={agents}
                  channels={channels}
                  tables={tables}
                />
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );

  return (
    <>
      {inline ? (
        <div className="min-w-0 max-w-full space-y-4">
          <div className="flex items-center justify-between gap-2 border-b border-[var(--tone-border-subtle)] pb-2.5">
            <ToneButton
              variant="ghost"
              size="sm"
              className="-ml-2 min-h-[44px] gap-1.5 px-2.5 text-[var(--tone-ink)]"
              onClick={() => (onBack ? onBack() : onOpenChange(false))}
            >
              <ChevronLeft
                aria-hidden="true"
                className="h-4 w-4 shrink-0"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              <span>{t("workflows.canvas.backToWorkflows")}</span>
            </ToneButton>
            <span className="truncate text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)]">
              {draft.id
                ? t("workflows.canvas.visualWorkflowCanvas")
                : t("workflows.canvas.newWorkflow")}
            </span>
          </div>
          {editorBody}
        </div>
      ) : (
        <ToneSheet
          open={open}
          onClose={() => onOpenChange(false)}
          side="right"
          locale={toneLocale}
          className={canvasMode === "dag" ? "w-full sm:max-w-6xl" : "w-full sm:max-w-5xl"}
          title={
            draft.id
              ? t("workflows.canvas.visualWorkflowCanvas2")
              : t("workflows.canvas.newAutomationWorkflow")
          }
          subtitle={t("workflows.canvas.clickTheTriggerOrAny")}
        >
          {editorBody}
        </ToneSheet>
      )}

      <WorkflowDryRunModal
        open={dryRunOpen}
        onOpenChange={setDryRunOpen}
        spaceSlug={spaceSlug}
        workflowId={draft.id}
        workflowName={draft.name}
        draft={draft}
        initialPayload={draft.sample_trigger_event}
      />
    </>
  );
}
