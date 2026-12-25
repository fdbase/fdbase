import { Handle, Position, type NodeProps } from "@xyflow/react";
import {
  Bot,
  Clock,
  Code2,
  Database,
  Flag,
  GitBranch,
  GitMerge,
  Globe,
  Pin,
  Play,
  Radio,
  Repeat,
  Search,
  Send,
  ShieldCheck,
  Sparkles,
  Split,
  Trash2,
  Webhook,
  Workflow,
  Wrench,
} from "lucide-react";
import { memo } from "react";

import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { pickLocalized } from "@/lib/i18n";
import { toneCn } from "@/lib/tone-cn";
import type { WorkflowNode } from "@/types";

import { DAG_NODE_TYPE_META } from "../workflow-types";
import { getNodeSourceHandles, TRIGGER_NODE_ID } from "./dag-compat";

export interface WorkflowDagNodeData extends Record<string, unknown> {
  node: WorkflowNode;
  toneLocale: "zh" | "en";
  runStatus?: string;
  isPartialRunning?: boolean;
  onRunToNode?: (nodeId: string) => void;
  onDeleteNode?: (nodeId: string) => void;
}

function renderUnboxedNodeIcon(type: string, triggerType?: string) {
  const cls = "h-4 w-4 shrink-0";
  if (type === "trigger") {
    switch (triggerType) {
      case "schedule":
        return (
          <Clock
            className={toneCn(cls, "text-[var(--tone-info)]")}
            strokeWidth={TONE_ICON_STROKE}
          />
        );
      case "event":
        return (
          <Radio className={toneCn(cls, "text-[var(--tone-ai)]")} strokeWidth={TONE_ICON_STROKE} />
        );
      case "webhook":
        return (
          <Webhook
            className={toneCn(cls, "text-[var(--tone-warning)]")}
            strokeWidth={TONE_ICON_STROKE}
          />
        );
      default:
        return (
          <Play
            className={toneCn(cls, "text-[var(--tone-accent)]")}
            strokeWidth={TONE_ICON_STROKE}
          />
        );
    }
  }

  switch (type) {
    case "condition":
    case "if_else":
      return (
        <GitBranch
          className={toneCn(cls, "text-[var(--tone-warning)]")}
          strokeWidth={TONE_ICON_STROKE}
        />
      );
    case "switch":
      return (
        <Split
          className={toneCn(cls, "text-[var(--tone-warning)]")}
          strokeWidth={TONE_ICON_STROKE}
        />
      );
    case "merge":
      return (
        <GitMerge
          className={toneCn(cls, "text-[var(--tone-ink-secondary)]")}
          strokeWidth={TONE_ICON_STROKE}
        />
      );
    case "iteration":
    case "loop":
      return (
        <Repeat className={toneCn(cls, "text-[var(--tone-info)]")} strokeWidth={TONE_ICON_STROKE} />
      );
    case "wait_timer":
      return (
        <Clock
          className={toneCn(cls, "text-[var(--tone-warning)]")}
          strokeWidth={TONE_ICON_STROKE}
        />
      );
    case "wait_webhook":
      return (
        <Webhook
          className={toneCn(cls, "text-[var(--tone-warning)]")}
          strokeWidth={TONE_ICON_STROKE}
        />
      );
    case "end":
      return (
        <Flag
          className={toneCn(cls, "text-[var(--tone-success)]")}
          strokeWidth={TONE_ICON_STROKE}
        />
      );
    case "agent_prompt":
      return (
        <Bot className={toneCn(cls, "text-[var(--tone-ai)]")} strokeWidth={TONE_ICON_STROKE} />
      );
    case "llm_classify":
    case "llm_extract":
    case "llm_chat":
      return (
        <Sparkles className={toneCn(cls, "text-[var(--tone-ai)]")} strokeWidth={TONE_ICON_STROKE} />
      );
    case "kb_search":
      return (
        <Search className={toneCn(cls, "text-[var(--tone-info)]")} strokeWidth={TONE_ICON_STROKE} />
      );
    case "table_upsert":
      return (
        <Database
          className={toneCn(cls, "text-[var(--tone-success)]")}
          strokeWidth={TONE_ICON_STROKE}
        />
      );
    case "approval_gate":
      return (
        <ShieldCheck
          className={toneCn(cls, "text-[var(--tone-danger)]")}
          strokeWidth={TONE_ICON_STROKE}
        />
      );
    case "code":
      return (
        <Code2 className={toneCn(cls, "text-[var(--tone-info)]")} strokeWidth={TONE_ICON_STROKE} />
      );
    case "sub_workflow":
      return (
        <Workflow
          className={toneCn(cls, "text-[var(--tone-info)]")}
          strokeWidth={TONE_ICON_STROKE}
        />
      );
    case "http_request":
    case "http_webhook":
      return (
        <Globe
          className={toneCn(cls, "text-[var(--tone-ink-secondary)]")}
          strokeWidth={TONE_ICON_STROKE}
        />
      );
    case "tool":
      return (
        <Wrench className={toneCn(cls, "text-[var(--tone-ai)]")} strokeWidth={TONE_ICON_STROKE} />
      );
    case "notify":
    default:
      return (
        <Send
          className={toneCn(cls, "text-[var(--tone-ink-secondary)]")}
          strokeWidth={TONE_ICON_STROKE}
        />
      );
  }
}

function summarizeDagNode(node: WorkflowNode, toneLocale: "zh" | "en"): string {
  const cfg = (node.config && typeof node.config === "object" ? node.config : {}) as Record<
    string,
    unknown
  >;
  switch (node.type) {
    case "trigger": {
      const t = String(cfg.trigger_type || "manual");
      if (t === "event") {
        return String(
          cfg.event_type ||
            pickLocalized(toneLocale, "监听空间业务事件", "Listen to workspace event"),
        );
      }
      if (t === "schedule") {
        return pickLocalized(toneLocale, "按计划自动定时运行", "Scheduled automatic run");
      }
      if (t === "webhook") {
        return pickLocalized(toneLocale, "外部签名回调触发", "Signed external webhook");
      }
      return pickLocalized(toneLocale, "手动运行或测试触发", "Manual trigger");
    }
    case "condition":
    case "if_else":
      return `${String(cfg.left || "?")} ${String(cfg.operator || "equals")} ${String(cfg.right ?? "")}`;
    case "switch":
      return String(
        cfg.expression || pickLocalized(toneLocale, "按规则多路路由", "Route by branch rules"),
      );
    case "approval_gate":
      return String(
        cfg.title || pickLocalized(toneLocale, "等待负责人审批确认", "Wait for human approval"),
      );
    case "http_request":
    case "http_webhook":
      return `${String(cfg.method || "POST")} ${String(cfg.url || "https://...")}`;
    case "agent_prompt":
    case "llm_chat":
      return String(
        cfg.prompt || pickLocalized(toneLocale, "AI 生成与推理", "AI generation"),
      ).slice(0, 56);
    case "llm_classify":
      return String(
        cfg.input || pickLocalized(toneLocale, "智能判别意图分支", "Classify intent branch"),
      ).slice(0, 56);
    case "kb_search":
      return String(
        cfg.query || pickLocalized(toneLocale, "检索空间知识库", "Search space knowledge"),
      ).slice(0, 56);
    case "table_upsert":
      return String(
        cfg.table_slug || pickLocalized(toneLocale, "写入空间业务表", "Upsert table record"),
      );
    case "notify":
      return String(
        cfg.title || cfg.message || pickLocalized(toneLocale, "发送业务通知", "Send notification"),
      ).slice(0, 56);
    case "tool":
      return String(
        cfg.tool_name || pickLocalized(toneLocale, "选择工具或集成动作", "Select tool action"),
      );
    case "code":
      return pickLocalized(toneLocale, "安全沙盒数据转换", "Sandboxed data transform");
    case "wait_timer":
      return pickLocalized(
        toneLocale,
        `等待 ${Number(cfg.delay_seconds || 0)} 秒后继续`,
        `Wait ${Number(cfg.delay_seconds || 0)}s before resume`,
      );
    case "wait_webhook":
      return pickLocalized(toneLocale, "挂起等待签名回调", "Pause for signed callback");
    case "merge":
      return pickLocalized(toneLocale, "汇聚上游并行分支", "Join upstream branches");
    case "iteration":
      return pickLocalized(toneLocale, "批量遍历列表元素", "Iterate over list items");
    case "loop":
      return pickLocalized(toneLocale, "按条件重复执行", "Repeat until condition met");
    case "end":
      return pickLocalized(toneLocale, "返回最终结果", "Return final output");
    default:
      return node.type;
  }
}

function statusDotClass(status?: string): string {
  switch (status) {
    case "succeeded":
      return "bg-[var(--tone-success)]";
    case "failed":
      return "bg-[var(--tone-danger)]";
    case "waiting_approval":
    case "waiting":
      return "bg-[var(--tone-warning)]";
    case "running":
    case "queued":
      return "bg-[var(--tone-info)]";
    default:
      return "bg-[var(--tone-border-strong)]";
  }
}

function cardStatusClass(status?: string): string {
  switch (status) {
    case "succeeded":
      return "wf-dag-node-card-succeeded";
    case "failed":
      return "wf-dag-node-card-failed";
    case "waiting_approval":
    case "waiting":
      return "wf-dag-node-card-waiting";
    case "running":
    case "queued":
      return "wf-dag-node-card-running";
    default:
      return "";
  }
}

export const WorkflowDagNodeCard = memo(function WorkflowDagNodeCard({
  data,
  selected,
}: NodeProps) {
  const { node, toneLocale, runStatus, isPartialRunning, onRunToNode, onDeleteNode } =
    data as WorkflowDagNodeData;

  const isTrigger = node.id === TRIGGER_NODE_ID || node.type === "trigger";
  const meta = DAG_NODE_TYPE_META[node.type];
  const handles = getNodeSourceHandles(node);
  const hasPinnedData = node.pin_data !== undefined && node.pin_data !== null;
  const triggerType =
    isTrigger && node.config && typeof node.config.trigger_type === "string"
      ? node.config.trigger_type
      : undefined;

  const displayTitle =
    node.name ||
    (isTrigger
      ? pickLocalized(toneLocale, "触发器", "Trigger")
      : meta
        ? pickLocalized(toneLocale, meta.labelZh, meta.labelEn)
        : node.type);

  return (
    <div
      className={toneCn(
        "wf-dag-node-card relative px-3 py-2.5 text-left",
        selected && "wf-dag-node-card-selected",
        cardStatusClass(runStatus),
      )}
    >
      {!isTrigger && (
        <Handle
          type="target"
          id="default"
          position={Position.Left}
          className="wf-dag-handle"
          aria-label={pickLocalized(toneLocale, "节点输入端口", "Node input handle")}
        />
      )}

      {/* Header Row */}
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          {renderUnboxedNodeIcon(node.type, triggerType)}
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <span
                className={toneCn(
                  "h-2 w-2 shrink-0 rounded-[var(--tone-radius-pill)]",
                  statusDotClass(runStatus),
                )}
                aria-hidden="true"
              />
              <span
                className={toneCn(
                  "truncate text-xs font-semibold",
                  node.disabled
                    ? "text-[var(--tone-ink-muted)] line-through"
                    : "text-[var(--tone-ink)]",
                )}
              >
                {displayTitle}
              </span>
            </div>
          </div>
        </div>

        {/* Top Action Controls */}
        {!isTrigger && (
          <div
            className="nodrag nopan flex shrink-0 items-center gap-0.5"
            onClick={(e) => e.stopPropagation()}
          >
            {onRunToNode && (
              <ToneButton
                size="icon-sm"
                variant="ghost"
                loading={isPartialRunning}
                className="h-6 w-6"
                onClick={() => onRunToNode(node.id)}
                aria-label={pickLocalized(toneLocale, "仅运行到此节点", "Run up to this node")}
                title={pickLocalized(toneLocale, "仅运行到此节点", "Run up to this node")}
              >
                <Play
                  className="h-3.5 w-3.5 text-[var(--tone-accent)]"
                  strokeWidth={TONE_ICON_STROKE}
                />
              </ToneButton>
            )}
            {onDeleteNode && (
              <ToneButton
                size="icon-sm"
                variant="ghost"
                className="h-6 w-6"
                onClick={() => onDeleteNode(node.id)}
                aria-label={pickLocalized(toneLocale, "删除节点", "Delete node")}
                title={pickLocalized(toneLocale, "删除节点", "Delete node")}
              >
                <Trash2
                  className="h-3.5 w-3.5 text-[var(--tone-danger)]"
                  strokeWidth={TONE_ICON_STROKE}
                />
              </ToneButton>
            )}
          </div>
        )}
      </div>

      {/* L0 Human Summary */}
      <p className="mt-1.5 truncate text-xs text-[var(--tone-ink-muted)]">
        {summarizeDagNode(node, toneLocale)}
      </p>

      {/* Badges: Pin Data / Disabled */}
      {(hasPinnedData || node.disabled) && (
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          {hasPinnedData && (
            <ToneBadge
              tone="info"
              className="text-xs"
              icon={<Pin className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} />}
            >
              {pickLocalized(toneLocale, "已固定结果", "Pinned")}
            </ToneBadge>
          )}
          {node.disabled && (
            <ToneBadge tone="neutral" className="text-xs">
              {pickLocalized(toneLocale, "已禁用", "Disabled")}
            </ToneBadge>
          )}
        </div>
      )}

      {/* Multi-Port Source Handles */}
      {handles.length === 1 ? (
        <Handle
          type="source"
          id={handles[0].id}
          position={Position.Right}
          className={toneCn(
            "wf-dag-handle",
            handles[0].tone === "success" && "wf-dag-handle-success",
            handles[0].tone === "warning" && "wf-dag-handle-warning",
            handles[0].tone === "danger" && "wf-dag-handle-danger",
            handles[0].tone === "info" && "wf-dag-handle-info",
          )}
          aria-label={pickLocalized(toneLocale, handles[0].labelZh, handles[0].labelEn)}
        />
      ) : handles.length > 1 ? (
        <div className="mt-2.5 space-y-1.5 border-t border-[var(--tone-border-subtle)] pt-2">
          {handles.map((h) => (
            <div key={h.id} className="relative flex items-center justify-end pr-2.5">
              <span
                className={toneCn(
                  "truncate text-xs font-medium",
                  h.tone === "success" && "text-[var(--tone-success-ink)]",
                  h.tone === "warning" && "text-[var(--tone-warning-ink)]",
                  h.tone === "danger" && "text-[var(--tone-danger-ink)]",
                  h.tone === "info" && "text-[var(--tone-info-ink)]",
                  h.tone === "neutral" && "text-[var(--tone-ink-secondary)]",
                )}
              >
                {pickLocalized(toneLocale, h.labelZh, h.labelEn)}
              </span>
              <Handle
                type="source"
                id={h.id}
                position={Position.Right}
                style={{ top: "50%", right: -14 }}
                className={toneCn(
                  "wf-dag-handle",
                  h.tone === "success" && "wf-dag-handle-success",
                  h.tone === "warning" && "wf-dag-handle-warning",
                  h.tone === "danger" && "wf-dag-handle-danger",
                  h.tone === "info" && "wf-dag-handle-info",
                )}
                aria-label={pickLocalized(toneLocale, h.labelZh, h.labelEn)}
              />
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
});
