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
import { useMemo, useState } from "react";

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
import { ToneStatefulButton } from "@/components/ui/stateful-button";
import { useI18n } from "@/lib/i18n";
import type { WorkflowEventCatalogItem } from "@/lib/api-workflows-studio";
import { toneCn } from "@/lib/tone-cn";
import type { AgentProfile, ChannelItem, TableSummary, WorkflowStep } from "@/types";

import { WorkflowDryRunModal } from "./WorkflowDryRunModal";
import { WorkflowStepInspector } from "./WorkflowStepInspector";
import { WorkflowTriggerConfig } from "./WorkflowTriggerConfig";
import {
  createDefaultStep,
  STEP_TYPE_META,
  type WorkflowDraft,
  type WorkflowStepV2,
} from "./workflow-types";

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
  agents: AgentProfile[];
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

function summarizeStep(step: WorkflowStep, isZh: boolean): string {
  const cfg = (step.config && typeof step.config === "object" ? step.config : {}) as Record<
    string,
    unknown
  >;
  switch (step.type) {
    case "condition":
      return `${String(cfg.left || "?")} ${String(cfg.operator || "equals")} ${String(cfg.right ?? "")} → false: ${String(cfg.on_false || "stop")}`;
    case "kb_search":
      return String(cfg.query || (isZh ? "未设置检索词" : "No query set"));
    case "agent_prompt":
      return String(cfg.prompt || (isZh ? "未设置提示词" : "No prompt set")).slice(0, 80);
    case "table_upsert":
      return String(cfg.table_slug || (isZh ? "未绑定业务表" : "No table selected"));
    case "approval_gate":
      return String(cfg.title || (isZh ? "人工审批确认" : "Human approval required"));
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
  agents,
  channels,
  tables,
  onWebhookRotated,
}: WorkflowCanvasEditorProps) {
  const { toneLocale } = useI18n();
  const isZh = toneLocale === "zh";

  // "trigger" or numeric step index
  const [selectedTarget, setSelectedTarget] = useState<"trigger" | number>("trigger");
  const [mobilePane, setMobilePane] = useState<"canvas" | "inspector">("canvas");
  const [canvasMode, setCanvasMode] = useState<"steps" | "graph">("steps");
  const [insertMenuAt, setInsertMenuAt] = useState<number | null>(null);
  const [dryRunOpen, setDryRunOpen] = useState(false);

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
      return `${draft.schedule.cron_expr} · ${draft.schedule.timezone}${draft.schedule.workdays_only ? (isZh ? " · 仅工作日" : " · Workdays") : ""}`;
    }
    if (draft.trigger_type === "event") {
      return String(draft.trigger_config.event_type || (isZh ? "请选择订阅事件" : "Select event"));
    }
    if (draft.trigger_type === "webhook") {
      return draft.webhook_token
        ? `/api/v1/webhooks/workflows/${draft.webhook_token.slice(0, 14)}…`
        : isZh
          ? "保存后自动生成 HMAC Webhook 地址"
          : "HMAC Webhook URL generated on save";
    }
    return isZh ? "手动触发或通过 API 调用" : "Manual trigger or API invocation";
  }, [draft, isZh]);

  const dagGraphData = useMemo<{
    nodes: ToneAgentGraphNode[];
    edges: ToneAgentGraphEdge[];
  }>(() => {
    const nodes: ToneAgentGraphNode[] = [
      {
        id: "__trigger__",
        name: isZh ? "触发器" : "Trigger",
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
        name: `#${idx + 1} ${step.name || (meta ? (isZh ? meta.labelZh : meta.labelEn) : step.type)}`,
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
  }, [draft.steps, draft.trigger_config, draft.trigger_type, isZh, selectedStepIndex]);

  const selectedGraphNodeId =
    selectedStepIndex === null ? "__trigger__" : `step-${selectedStepIndex}`;

  const inspectorPaneLabel =
    selectedStepIndex === null
      ? isZh
        ? "触发器配置"
        : "Trigger Config"
      : isZh
        ? `步骤 #${selectedStepIndex + 1} 配置`
        : `Step #${selectedStepIndex + 1}`;

  const editorBody = (
    <div className="min-w-0 max-w-full space-y-4">
      {/* Top Metadata & Action Bar */}
      <div className="flex min-w-0 flex-col gap-2.5 rounded-[var(--tone-radius-lg)] bg-[var(--tone-bg-subtle)] p-3.5 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0 flex-1 space-y-1.5">
          <ToneInput
            value={draft.name}
            onChange={(e) => onChangeDraft((prev) => ({ ...prev, name: e.target.value }))}
            placeholder={
              isZh ? "输入自动流程名称，例如：会议结束自动分发待办..." : "Workflow name..."
            }
            className="font-semibold"
          />
          <ToneInput
            value={draft.description}
            onChange={(e) => onChangeDraft((prev) => ({ ...prev, description: e.target.value }))}
            placeholder={
              isZh
                ? "简要说明业务用途（将展示在流程卡片中）"
                : "Short description shown on workflow card"
            }
            className="sm:text-xs"
          />
        </div>
        <div className="grid w-full grid-cols-2 gap-2 sm:flex sm:w-auto sm:shrink-0 sm:flex-wrap sm:items-center">
          <ToneButton
            variant="secondary"
            className="min-h-[44px] sm:min-h-0"
            onClick={() => setDryRunOpen(true)}
            disabled={draft.steps.length === 0}
          >
            <FlaskConical className="mr-1.5 h-4 w-4 shrink-0" strokeWidth={TONE_ICON_STROKE} />
            <span className="truncate">{isZh ? "模拟 Dry-Run" : "Dry-Run Draft"}</span>
          </ToneButton>
          <ToneStatefulButton
            variant="primary"
            size="md"
            locale={toneLocale}
            status={saving ? "loading" : "idle"}
            className="min-h-[44px] sm:min-h-0"
            onClick={onSave}
            disabled={!draft.name.trim() || draft.steps.length === 0}
            idleIcon={<Save className="h-4 w-4 shrink-0" strokeWidth={TONE_ICON_STROKE} />}
            idleLabel={isZh ? "保存流程" : "Save Workflow"}
            loadingLabel={isZh ? "保存中..." : "Saving..."}
          />
        </div>
      </div>

      {/* Mobile/Tablet Canvas ↔ Inspector Switcher (< lg) */}
      <div className="lg:hidden">
        <ToneSegmentedControl
          size="sm"
          fullWidth
          locale={toneLocale}
          aria-label={isZh ? "切换画布与节点配置" : "Switch between canvas and inspector"}
          value={mobilePane}
          onChange={setMobilePane}
          options={[
            {
              value: "canvas",
              label: isZh ? `流程画布 (${draft.steps.length})` : `Canvas (${draft.steps.length})`,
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
              {isZh ? "编排视图" : "Flow View"}
            </span>
            <ToneSegmentedControl<"steps" | "graph">
              size="sm"
              locale={toneLocale}
              aria-label={isZh ? "画布视图模式" : "Canvas view mode"}
              value={canvasMode}
              onChange={setCanvasMode}
              options={[
                { value: "steps", label: isZh ? "步骤编排" : "Steps" },
                { value: "graph", label: isZh ? "拓扑图 (DAG)" : "DAG Graph" },
              ]}
            />
          </div>

          {canvasMode === "graph" ? (
            <ToneAgentGraph
              title={draft.name || (isZh ? "流程拓扑预览" : "Workflow DAG")}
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
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    selectNode("trigger");
                  }
                }}
                className={`tone-focus w-full min-w-0 p-3.5 text-left ${
                  selectedTarget === "trigger"
                    ? "border-[var(--tone-accent)] bg-[var(--tone-bg-selected)]/40"
                    : "hover:border-[var(--tone-border-strong)]"
                }`}
              >
                <div className="flex min-w-0 items-start justify-between gap-2">
                  <div className="flex min-w-0 flex-1 items-start gap-2">
                    <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] text-[var(--tone-ink)]">
                      {renderTriggerIcon(draft.trigger_type)}
                    </span>
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-semibold text-[var(--tone-ink)]">
                        {isZh ? "触发器 (Trigger)" : "Trigger"}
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
                          aria-label={isZh ? "在此处插入步骤" : "Insert step here"}
                          title={isZh ? "在此处插入步骤" : "Insert step here"}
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
                            {isZh ? "选择要插入的步骤类型" : "Choose step type to insert"}
                          </p>
                          <div className="flex flex-wrap gap-1.5">
                            {STEP_PALETTE.map((stType) => {
                              const stMeta = STEP_TYPE_META[stType];
                              return (
                                <ToneButton
                                  key={stType}
                                  size="sm"
                                  variant="secondary"
                                  className="min-h-[40px] sm:min-h-0"
                                  onClick={() => insertStepAt(idx, stType)}
                                >
                                  {isZh ? stMeta.labelZh : stMeta.labelEn}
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
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            selectNode(idx);
                          }
                        }}
                        className={`tone-focus w-full min-w-0 p-3 text-left ${
                          selected
                            ? "border-[var(--tone-accent)] bg-[var(--tone-bg-selected)]/40"
                            : "hover:border-[var(--tone-border-strong)]"
                        }`}
                      >
                        <div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                          <div className="flex min-w-0 flex-1 items-start gap-2">
                            <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] text-[var(--tone-ink)]">
                              {renderStepIcon(step.type)}
                            </span>
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="truncate text-xs font-semibold text-[var(--tone-ink)]">
                                  #{idx + 1}{" "}
                                  {step.name ||
                                    (meta ? (isZh ? meta.labelZh : meta.labelEn) : step.type)}
                                </span>
                                <span className="max-w-[120px] shrink-0 truncate rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-subtle)] px-1.5 py-0.5 font-mono text-xs text-[var(--tone-ink-muted)]">
                                  {step.id || `step_${idx + 1}`}
                                </span>
                              </div>
                              <p className="mt-0.5 truncate font-mono text-sm text-[var(--tone-ink-muted)]">
                                {summarizeStep(step, isZh)}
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
                              <ArrowDown className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} />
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
                              ✓ True → {isZh ? "继续下一步" : "Next Step"}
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
                <div className="mt-1 w-full rounded-[var(--tone-radius-lg)] border border-dashed border-[var(--tone-border)] bg-[var(--tone-bg-surface)]/80 p-3">
                  <p className="mb-2 text-center text-sm font-medium text-[var(--tone-ink-muted)]">
                    {isZh ? "在末尾追加步骤" : "Append Step"}
                  </p>
                  <div className="flex flex-wrap justify-center gap-1.5">
                    {STEP_PALETTE.map((stType) => {
                      const stMeta = STEP_TYPE_META[stType];
                      return (
                        <ToneButton
                          key={stType}
                          size="sm"
                          variant="secondary"
                          className="min-h-[40px] sm:min-h-0"
                          onClick={() => insertStepAt(draft.steps.length, stType)}
                        >
                          <Plus className="mr-1 h-3 w-3" />
                          {isZh ? stMeta.labelZh : stMeta.labelEn}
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
              <span>{isZh ? "返回流程列表" : "Back to workflows"}</span>
            </ToneButton>
            <span className="truncate text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)]">
              {draft.id
                ? isZh
                  ? "可视化流程画布"
                  : "Visual Workflow Canvas"
                : isZh
                  ? "新建自动流程"
                  : "New Workflow"}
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
          className="w-full sm:max-w-5xl"
          title={
            draft.id
              ? isZh
                ? "可视化流程画布编排"
                : "Visual Workflow Canvas"
              : isZh
                ? "新建自动流程"
                : "New Automation Workflow"
          }
          subtitle={
            isZh
              ? "左侧点击任意触发器或步骤节点，右侧配置参数与上游变量；支持保存前一键 Dry-Run 模拟。"
              : "Click the trigger or any step node on the canvas to configure it on the right; Dry-Run drafts before saving."
          }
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
