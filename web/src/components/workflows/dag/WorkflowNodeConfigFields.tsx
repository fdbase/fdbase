import { Plus, Trash2 } from "lucide-react";
import { useState } from "react";

import { ToneButton } from "@/components/ui/button";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneLabel } from "@/components/ui/label";
import { ToneSelect } from "@/components/ui/select";
import { ToneTextarea } from "@/components/ui/textarea";
import { pickLocalized } from "@/lib/i18n";
import { isImeComposing } from "@/lib/tone-runtime";
import type { WorkflowJoinPolicy, WorkflowNode } from "@/types";

import { CONDITION_OPERATORS } from "../workflow-types";

export interface BranchEditorProps {
  configKey: "cases" | "categories";
  needsValue: boolean;
  toneLocale: "zh" | "en";
  cfg: Record<string, unknown>;
  onUpdateConfig: (patch: Record<string, unknown>) => void;
}

export function WorkflowBranchPortsEditor({
  configKey,
  needsValue,
  toneLocale,
  cfg,
  onUpdateConfig,
}: BranchEditorProps) {
  const [label, setLabel] = useState("");
  const [val, setVal] = useState("");

  const list = Array.isArray(cfg[configKey])
    ? (cfg[configKey] as Array<Record<string, unknown>>).map((item, idx) => ({
        id: String(item.id || item.key || `${configKey}_${idx + 1}`),
        label: String(item.label || item.id || `Case ${idx + 1}`),
        value: item.value !== undefined ? String(item.value) : "",
      }))
    : [];

  const addBranch = () => {
    if (!label.trim()) return;
    const slug = label
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_]+/g, "_")
      .replace(/^_+|_+$/g, "");
    const id = `${slug || "branch"}_${list.length + 1}`;
    onUpdateConfig({
      [configKey]: [
        ...list,
        { id, label: label.trim(), ...(needsValue ? { value: val.trim() || label.trim() } : {}) },
      ],
    });
    setLabel("");
    setVal("");
  };

  return (
    <div className="space-y-2">
      <ToneLabel>{pickLocalized(toneLocale, "动态分支出口", "Branch Ports")}</ToneLabel>
      <div className="space-y-1.5">
        {list.map((entry, idx) => (
          <div
            key={`${entry.id}-${idx}`}
            className="flex items-center gap-1.5 rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-surface)] px-2 py-1.5"
          >
            <span className="min-w-0 flex-1 truncate text-xs font-medium text-[var(--tone-ink)]">
              {entry.label}
            </span>
            {needsValue && (
              <span className="max-w-[96px] truncate font-mono text-xs text-[var(--tone-ink-muted)]">
                = {entry.value}
              </span>
            )}
            <ToneButton
              size="icon-sm"
              variant="ghost"
              aria-label={pickLocalized(toneLocale, "移除分支", "Remove branch")}
              onClick={() => onUpdateConfig({ [configKey]: list.filter((_, i) => i !== idx) })}
            >
              <Trash2
                className="h-3.5 w-3.5 text-[var(--tone-ink-muted)]"
                strokeWidth={TONE_ICON_STROKE}
              />
            </ToneButton>
          </div>
        ))}
      </div>
      <div
        className="flex flex-col gap-1.5 sm:flex-row"
        onKeyDown={(e) => {
          if (isImeComposing(e)) return;
          if (e.key === "Enter") {
            e.preventDefault();
            addBranch();
          }
        }}
      >
        <ToneInput
          value={label}
          onChange={(e) => setLabel(e.target.value)}
          placeholder={pickLocalized(toneLocale, "分支名称", "Branch label")}
          className="sm:text-xs"
        />
        {needsValue && (
          <ToneInput
            value={val}
            onChange={(e) => setVal(e.target.value)}
            placeholder={pickLocalized(toneLocale, "匹配值", "Match value")}
            className="font-mono sm:text-xs"
          />
        )}
        <ToneButton
          size="sm"
          variant="secondary"
          aria-label={pickLocalized(toneLocale, "新增分支端口", "Add branch port")}
          onClick={addBranch}
        >
          <Plus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} />
        </ToneButton>
      </div>
    </div>
  );
}

export interface WorkflowControlConfigFieldsProps {
  node: WorkflowNode;
  toneLocale: "zh" | "en";
  cfg: Record<string, unknown>;
  jsonDrafts: Record<string, string>;
  safeJsonText: (val: unknown) => string;
  onJsonChange: (key: string, raw: string, onValid: (parsed: unknown) => void) => void;
  onFocusField: (field: string) => void;
  onUpdateNode: (patch: Partial<WorkflowNode>) => void;
  onUpdateConfig: (patch: Record<string, unknown>) => void;
}

export function WorkflowNodeConfigFields({
  node,
  toneLocale,
  cfg,
  jsonDrafts,
  safeJsonText,
  onJsonChange,
  onFocusField,
  onUpdateNode,
  onUpdateConfig,
}: WorkflowControlConfigFieldsProps) {
  const opMeta = CONDITION_OPERATORS.find((o) => o.value === String(cfg.operator || "equals"));

  if (node.type === "condition" || node.type === "if_else") {
    return (
      <>
        <div className="space-y-1">
          <ToneLabel>{pickLocalized(toneLocale, "左值表达式", "Left Expression")}</ToneLabel>
          <ToneInput
            value={String(cfg.left ?? "")}
            onFocus={() => onFocusField("left")}
            onChange={(e) => onUpdateConfig({ left: e.target.value })}
            placeholder="{{trigger.priority}}"
            className="font-mono sm:text-xs"
          />
        </div>
        <div className="space-y-1">
          <ToneLabel>{pickLocalized(toneLocale, "比较运算符", "Operator")}</ToneLabel>
          <ToneSelect
            value={String(cfg.operator || "equals")}
            onValueChange={(v) => onUpdateConfig({ operator: v })}
            options={CONDITION_OPERATORS.map((o) => ({
              value: o.value,
              label: pickLocalized(toneLocale, o.labelZh, o.labelEn),
            }))}
          />
        </div>
        {opMeta?.needsRight !== false && (
          <div className="space-y-1">
            <ToneLabel>{pickLocalized(toneLocale, "右值目标", "Right Value")}</ToneLabel>
            <ToneInput
              value={String(cfg.right ?? "")}
              onFocus={() => onFocusField("right")}
              onChange={(e) => onUpdateConfig({ right: e.target.value })}
              className="font-mono sm:text-xs"
            />
          </div>
        )}
      </>
    );
  }

  if (node.type === "switch") {
    return (
      <>
        <div className="space-y-1">
          <ToneLabel>{pickLocalized(toneLocale, "判定表达式", "Switch Expression")}</ToneLabel>
          <ToneInput
            value={String(cfg.expression ?? "")}
            onFocus={() => onFocusField("expression")}
            onChange={(e) => onUpdateConfig({ expression: e.target.value })}
            placeholder="{{trigger.category}}"
            className="font-mono sm:text-xs"
          />
        </div>
        <WorkflowBranchPortsEditor
          configKey="cases"
          needsValue
          toneLocale={toneLocale}
          cfg={cfg}
          onUpdateConfig={onUpdateConfig}
        />
      </>
    );
  }

  if (node.type === "merge") {
    const currentJoinMode = String(node.join_mode || cfg.join_mode || "all");
    const currentJoinReq = Number(node.join_required ?? cfg.join_required ?? 2);
    return (
      <div className="space-y-2">
        <div className="space-y-1">
          <ToneLabel>{pickLocalized(toneLocale, "分支汇聚策略", "Join Mode")}</ToneLabel>
          <ToneSelect
            value={currentJoinMode}
            onValueChange={(v) => {
              const jm = v as WorkflowJoinPolicy;
              const nextReq = jm === "n_of_m" ? Math.max(1, currentJoinReq || 2) : undefined;
              onUpdateNode({ join_mode: jm, join_required: nextReq });
              onUpdateConfig({ join_mode: jm, join_required: nextReq });
            }}
            options={[
              {
                value: "all",
                label: pickLocalized(toneLocale, "等待全部上游完成 (All)", "Wait for all (All)"),
              },
              {
                value: "any",
                label: pickLocalized(toneLocale, "任一分支到达即继续 (Any)", "First arrival (Any)"),
              },
              {
                value: "n_of_m",
                label: pickLocalized(toneLocale, "达到指定数量继续 (N of M)", "Threshold (N of M)"),
              },
            ]}
          />
        </div>
        {currentJoinMode === "n_of_m" && (
          <div className="space-y-1">
            <ToneLabel>
              {pickLocalized(toneLocale, "至少完成分支数 (join_required)", "Required Branches (N)")}
            </ToneLabel>
            <ToneInput
              type="number"
              min={1}
              max={20}
              value={String(Math.max(1, currentJoinReq || 2))}
              onChange={(e) => {
                const n = Math.min(20, Math.max(1, Number(e.target.value) || 1));
                onUpdateNode({ join_required: n });
                onUpdateConfig({ join_required: n });
              }}
              className="w-28 font-mono tone-tabular sm:text-xs"
            />
          </div>
        )}
      </div>
    );
  }

  if (node.type === "wait_timer") {
    return (
      <div className="space-y-1">
        <ToneLabel>{pickLocalized(toneLocale, "等待时长（秒）", "Delay (seconds)")}</ToneLabel>
        <ToneInput
          type="number"
          min={1}
          value={String(cfg.delay_seconds ?? 300)}
          onChange={(e) =>
            onUpdateConfig({ delay_seconds: Math.max(1, Number(e.target.value) || 60) })
          }
          className="w-32 font-mono tone-tabular sm:text-xs"
        />
      </div>
    );
  }

  if (node.type === "wait_webhook") {
    return (
      <div className="space-y-1">
        <ToneLabel>
          {pickLocalized(toneLocale, "回调关联键 (external_key)", "Callback External Key")}
        </ToneLabel>
        <ToneInput
          value={String(cfg.external_key ?? cfg.correlation_key ?? "{{run.id}}")}
          onFocus={() => onFocusField("external_key")}
          onChange={(e) =>
            onUpdateConfig({ external_key: e.target.value, correlation_key: undefined })
          }
          className="font-mono sm:text-xs"
        />
      </div>
    );
  }

  if (node.type === "iteration" || node.type === "loop") {
    const isIter = node.type === "iteration";
    return (
      <div className="space-y-2">
        <div className="space-y-1">
          <ToneLabel>
            {isIter
              ? pickLocalized(toneLocale, "遍历列表表达式", "Items Expression")
              : pickLocalized(toneLocale, "退出循环条件", "Break Condition")}
          </ToneLabel>
          <ToneInput
            value={String(isIter ? (cfg.items_expr ?? "") : (cfg.break_expr ?? ""))}
            onFocus={() => onFocusField(isIter ? "items_expr" : "break_expr")}
            onChange={(e) =>
              onUpdateConfig(
                isIter ? { items_expr: e.target.value } : { break_expr: e.target.value },
              )
            }
            className="font-mono sm:text-xs"
          />
        </div>
        <div className="space-y-1">
          <ToneLabel>
            {isIter
              ? pickLocalized(toneLocale, "最大并发数 (1-10)", "Max Concurrency")
              : pickLocalized(toneLocale, "最大循环次数", "Max Iterations")}
          </ToneLabel>
          <ToneInput
            type="number"
            min={1}
            max={isIter ? 10 : 500}
            value={String(isIter ? (cfg.max_concurrency ?? 3) : (cfg.max_iterations ?? 20))}
            onChange={(e) =>
              onUpdateConfig(
                isIter
                  ? { max_concurrency: Math.min(10, Math.max(1, Number(e.target.value) || 3)) }
                  : { max_iterations: Math.min(500, Math.max(1, Number(e.target.value) || 20)) },
              )
            }
            className="w-28 font-mono tone-tabular sm:text-xs"
          />
        </div>
      </div>
    );
  }

  if (node.type === "sub_workflow") {
    return (
      <div className="space-y-2">
        <div className="space-y-1">
          <ToneLabel>{pickLocalized(toneLocale, "子流程 ID", "Target Workflow ID")}</ToneLabel>
          <ToneInput
            value={String(cfg.workflow_id ?? "")}
            onChange={(e) => onUpdateConfig({ workflow_id: e.target.value })}
            className="font-mono sm:text-xs"
          />
        </div>
        <div className="space-y-1">
          <ToneLabel>
            {pickLocalized(toneLocale, "传入触发载荷 (trigger_event JSON)", "Trigger Event JSON")}
          </ToneLabel>
          <ToneTextarea
            rows={4}
            value={
              jsonDrafts[`${node.id}:sub_ev`] ?? safeJsonText(cfg.trigger_event ?? cfg.input ?? {})
            }
            onChange={(e) =>
              onJsonChange(`${node.id}:sub_ev`, e.target.value, (parsed) =>
                onUpdateConfig({ trigger_event: parsed, input: undefined }),
              )
            }
            className="font-mono sm:text-xs"
          />
        </div>
      </div>
    );
  }

  if (node.type === "end") {
    return (
      <div className="space-y-1">
        <ToneLabel>{pickLocalized(toneLocale, "输出映射 JSON", "Outputs JSON")}</ToneLabel>
        <ToneTextarea
          rows={4}
          value={jsonDrafts[`${node.id}:out`] ?? safeJsonText(cfg.outputs ?? {})}
          onChange={(e) =>
            onJsonChange(`${node.id}:out`, e.target.value, (parsed) =>
              onUpdateConfig({ outputs: parsed }),
            )
          }
          className="font-mono sm:text-xs"
        />
      </div>
    );
  }

  return null;
}
