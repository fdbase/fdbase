import { Pin, Variable } from "lucide-react";
import { useMemo, useState } from "react";

import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneL2Disclosure } from "@/components/ui/l2-disclosure";
import { ToneLabel } from "@/components/ui/label";
import { ToneSelect } from "@/components/ui/select";
import { ToneSwitch } from "@/components/ui/switch";
import { ToneTextarea } from "@/components/ui/textarea";
import type { WorkflowEventCatalogItem } from "@/lib/api-workflows-studio";
import { formatHumanError } from "@/lib/human-error";
import { pickLocalized, useI18n } from "@/lib/i18n";
import type {
  ChannelItem,
  TableSummary,
  WorkflowCredentialSummary,
  WorkflowErrorStrategy,
  WorkflowGraph,
  WorkflowNode,
  WorkflowNodeCatalogItem,
} from "@/types";

import { WorkflowTriggerConfig } from "../WorkflowTriggerConfig";
import { DAG_NODE_TYPE_META, type WorkflowDraft } from "../workflow-types";
import { WorkflowActionConfigFields } from "./WorkflowActionConfigFields";
import { WorkflowCredentialPicker } from "./WorkflowCredentialPicker";
import { WorkflowNodeConfigFields } from "./WorkflowNodeConfigFields";
import { buildDagUpstreamVariables, TRIGGER_NODE_ID } from "./dag-compat";

export interface WorkflowNodeInspectorV2Props {
  spaceSlug: string;
  draft: WorkflowDraft;
  onChangeDraft: (updater: (prev: WorkflowDraft) => WorkflowDraft) => void;
  graph: WorkflowGraph;
  node: WorkflowNode;
  onUpdateNode: (patch: Partial<WorkflowNode>) => void;
  onUpdateConfig: (patch: Record<string, unknown>) => void;
  catalog: ReadonlyArray<WorkflowNodeCatalogItem>;
  credentials: ReadonlyArray<WorkflowCredentialSummary>;
  onCredentialsChanged: () => void;
  latestNodeOutput?: unknown;
  eventCatalog: WorkflowEventCatalogItem[];
  agents?: Array<{ id: string; name: string }>;
  channels: ChannelItem[];
  tables: TableSummary[];
  onWebhookRotated?: (workflowId: string, token: string) => void;
}

function defaultTargetField(type: string): string {
  switch (type) {
    case "condition":
    case "if_else":
      return "left";
    case "switch":
      return "expression";
    case "llm_classify":
    case "llm_extract":
      return "input";
    case "agent_prompt":
    case "llm_chat":
      return "prompt";
    case "kb_search":
      return "query";
    case "http_request":
    case "http_webhook":
      return "url";
    case "approval_gate":
      return "summary";
    case "notify":
      return "message";
    case "code":
      return "code";
    case "wait_webhook":
      return "external_key";
    case "iteration":
      return "items_expr";
    case "loop":
      return "break_expr";
    default:
      return "prompt";
  }
}

function safeJsonText(val: unknown): string {
  try {
    return JSON.stringify(val ?? {}, null, 2);
  } catch {
    return "{}";
  }
}

export function WorkflowNodeInspectorV2({
  spaceSlug,
  draft,
  onChangeDraft,
  graph,
  node,
  onUpdateNode,
  onUpdateConfig,
  catalog,
  credentials,
  onCredentialsChanged,
  latestNodeOutput,
  eventCatalog,
  agents,
  channels,
  tables,
  onWebhookRotated,
}: WorkflowNodeInspectorV2Props) {
  const { toneLocale, t } = useI18n();

  const isTrigger = node.id === TRIGGER_NODE_ID || node.type === "trigger";
  const cfg = (node.config && typeof node.config === "object" ? node.config : {}) as Record<
    string,
    unknown
  >;

  const [activeField, setActiveField] = useState<string>(() => defaultTargetField(node.type));
  const [jsonDrafts, setJsonDrafts] = useState<Record<string, string>>({});
  const [jsonErrors, setJsonErrors] = useState<Record<string, string>>({});

  const variables = useMemo(
    () =>
      buildDagUpstreamVariables(
        graph,
        node.id,
        draft.trigger_type,
        draft.trigger_config,
        eventCatalog,
        draft.sample_trigger_event,
      ),
    [
      graph,
      node.id,
      draft.trigger_type,
      draft.trigger_config,
      eventCatalog,
      draft.sample_trigger_event,
    ],
  );

  const catalogMatch = useMemo(() => {
    const toolName = typeof cfg.tool_name === "string" ? cfg.tool_name : "";
    return (
      catalog.find((c) => toolName && c.tool_name === toolName) ??
      catalog.find((c) => c.type === node.type && c.input_schema)
    );
  }, [catalog, cfg.tool_name, node.type]);

  if (isTrigger) {
    return (
      <WorkflowTriggerConfig
        draft={draft}
        onChange={onChangeDraft}
        eventCatalog={eventCatalog}
        tables={tables}
        onWebhookRotated={onWebhookRotated}
      />
    );
  }

  const meta = DAG_NODE_TYPE_META[node.type];
  const pinEnabled = node.pin_data !== undefined && node.pin_data !== null;
  const pinDraftKey = `${node.id}:pin`;
  const pinText = jsonDrafts[pinDraftKey] ?? safeJsonText(node.pin_data ?? { ok: true });

  const insertVariable = (token: string) => {
    const target = activeField || defaultTargetField(node.type);
    const current = String(cfg[target] ?? "");
    onUpdateConfig({ [target]: `${current}${token}` });
  };

  const handleJsonChange = (draftKey: string, raw: string, onValid: (parsed: unknown) => void) => {
    setJsonDrafts((prev) => ({ ...prev, [draftKey]: raw }));
    try {
      const parsed = JSON.parse(raw || "{}");
      setJsonErrors((prev) => ({ ...prev, [draftKey]: "" }));
      onValid(parsed);
    } catch (err) {
      setJsonErrors((prev) => ({
        ...prev,
        [draftKey]: formatHumanError(err, t, "humanError.validation.generic").message,
      }));
    }
  };

  const errorStrategy = (node.on_error ||
    (node.error_policy?.strategy === "route_error_edge"
      ? "error_branch"
      : node.error_policy?.strategy === "continue_default"
        ? "default_value"
        : "stop")) as WorkflowErrorStrategy;

  return (
    <div className="min-w-0 max-w-full space-y-3.5">
      {/* Header */}
      <div className="flex items-center justify-between gap-2">
        <ToneBadge tone={meta?.tone || "neutral"}>
          {meta ? pickLocalized(toneLocale, meta.labelZh, meta.labelEn) : node.type}
        </ToneBadge>
        <div className="flex items-center gap-2">
          <span className="text-xs text-[var(--tone-ink-muted)]">
            {pickLocalized(toneLocale, "启用", "Enabled")}
          </span>
          <ToneSwitch
            checked={!node.disabled}
            onCheckedChange={(checked) => onUpdateNode({ disabled: !checked })}
          />
        </div>
      </div>

      {/* Identity */}
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <div className="space-y-1">
          <ToneLabel>{pickLocalized(toneLocale, "节点名称", "Node Name")}</ToneLabel>
          <ToneInput
            value={node.name || ""}
            onChange={(e) => onUpdateNode({ name: e.target.value })}
            className="sm:text-xs"
          />
        </div>
        <div className="space-y-1">
          <ToneLabel>{pickLocalized(toneLocale, "节点引用 ID", "Node ID")}</ToneLabel>
          <ToneInput value={node.id} readOnly className="font-mono sm:text-xs" />
        </div>
      </div>

      {/* Upstream Variable Chips */}
      <div className="space-y-1.5 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] p-2.5">
        <span className="inline-flex items-center gap-1 text-xs font-medium text-[var(--tone-ink)]">
          <Variable
            aria-hidden="true"
            className="h-3.5 w-3.5 text-[var(--tone-accent)]"
            strokeWidth={TONE_ICON_STROKE}
          />
          {pickLocalized(toneLocale, "上游变量快速插入", "Insert Upstream Variable")}
        </span>
        <div className="flex max-h-20 flex-wrap gap-1 overflow-y-auto">
          {variables.map((v) => (
            <ToneButton
              key={v.token}
              size="xs"
              variant="secondary"
              onClick={() => insertVariable(v.token)}
              className="font-mono"
              title={v.token}
            >
              {v.label}
            </ToneButton>
          ))}
        </div>
      </div>

      {/* Type-Specific & Dynamic JSON Schema Fields */}
      <div className="space-y-3 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] p-3">
        <WorkflowNodeConfigFields
          node={node}
          toneLocale={toneLocale}
          cfg={cfg}
          jsonDrafts={jsonDrafts}
          safeJsonText={safeJsonText}
          onJsonChange={handleJsonChange}
          onFocusField={setActiveField}
          onUpdateNode={onUpdateNode}
          onUpdateConfig={onUpdateConfig}
        />
        <WorkflowActionConfigFields
          node={node}
          toneLocale={toneLocale}
          cfg={cfg}
          catalogMatch={catalogMatch}
          agents={agents}
          channels={channels}
          tables={tables}
          jsonDrafts={jsonDrafts}
          jsonErrors={jsonErrors}
          safeJsonText={safeJsonText}
          onJsonChange={handleJsonChange}
          onFocusField={setActiveField}
          onUpdateConfig={onUpdateConfig}
        />
      </div>

      {/* Vault Credential Picker for HTTP & Tool Nodes */}
      {(node.type === "http_request" || node.type === "http_webhook" || node.type === "tool") && (
        <WorkflowCredentialPicker
          spaceSlug={spaceSlug}
          credentials={credentials}
          selectedId={node.credentials?.default || String(cfg.credential_id || "")}
          onSelect={(credId) => {
            onUpdateNode({ credentials: credId ? { default: credId } : undefined });
            onUpdateConfig({ credential_id: credId || undefined });
          }}
          onCredentialsChanged={onCredentialsChanged}
        />
      )}

      {/* Pin Data Debugging Card */}
      <div className="space-y-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] p-2.5">
        <div className="flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--tone-ink)]">
            <Pin
              aria-hidden="true"
              className="h-3.5 w-3.5 text-[var(--tone-info)]"
              strokeWidth={TONE_ICON_STROKE}
            />
            {pickLocalized(toneLocale, "固定调试数据 (Pin Data)", "Pin Output for Debugging")}
          </span>
          <ToneSwitch
            checked={pinEnabled}
            onCheckedChange={(checked) =>
              onUpdateNode({ pin_data: checked ? (latestNodeOutput ?? { ok: true }) : undefined })
            }
          />
        </div>
        {latestNodeOutput !== undefined && !pinEnabled && (
          <ToneButton
            size="xs"
            variant="secondary"
            onClick={() => {
              onUpdateNode({ pin_data: latestNodeOutput });
              setJsonDrafts((prev) => ({ ...prev, [pinDraftKey]: safeJsonText(latestNodeOutput) }));
            }}
          >
            {pickLocalized(toneLocale, "固定最近一次运行输出", "Pin latest run output")}
          </ToneButton>
        )}
        {pinEnabled && (
          <div className="space-y-1.5">
            <ToneTextarea
              rows={4}
              value={pinText}
              onChange={(e) =>
                handleJsonChange(pinDraftKey, e.target.value, (parsed) =>
                  onUpdateNode({ pin_data: parsed }),
                )
              }
              className="font-mono sm:text-xs"
            />
            {jsonErrors[pinDraftKey] && (
              <ToneAlert
                tone="destructive"
                title={pickLocalized(toneLocale, "Pin JSON 格式有误", "Invalid Pin JSON")}
              >
                {jsonErrors[pinDraftKey]}
              </ToneAlert>
            )}
          </div>
        )}
      </div>

      {/* L2 Advanced Disclosure: Error & Retry Policy */}
      <ToneL2Disclosure
        variant="bordered"
        locale={toneLocale}
        label={pickLocalized(
          toneLocale,
          "错误策略与重试配置（高级）",
          "Error Handling & Retry Policy",
        )}
      >
        <div className="space-y-2.5 pt-1">
          <div className="space-y-1">
            <ToneLabel>{pickLocalized(toneLocale, "节点出错时处理", "On Node Error")}</ToneLabel>
            <ToneSelect
              value={errorStrategy}
              onValueChange={(v) => {
                const next = v as WorkflowErrorStrategy;
                const policyMap: Record<string, string> = {
                  stop: "fail_run",
                  error_branch: "route_error_edge",
                  default_value: "continue_default",
                  continue: "continue_default",
                };
                onUpdateNode({
                  on_error: next,
                  error_policy: {
                    strategy: policyMap[next] || "fail_run",
                    ...(node.error_policy?.default_output !== undefined
                      ? { default_output: node.error_policy.default_output }
                      : {}),
                  },
                });
              }}
              options={[
                {
                  value: "stop",
                  label: pickLocalized(toneLocale, "终止流程（默认）", "Stop workflow (Default)"),
                },
                {
                  value: "error_branch",
                  label: pickLocalized(
                    toneLocale,
                    "走异常处理分支 (Error 口)",
                    "Route to Error branch",
                  ),
                },
                {
                  value: "default_value",
                  label: pickLocalized(
                    toneLocale,
                    "注入默认值继续主路径",
                    "Use default output & continue",
                  ),
                },
                {
                  value: "continue",
                  label: pickLocalized(toneLocale, "忽略错误继续", "Continue on error"),
                },
              ]}
            />
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div className="space-y-1">
              <ToneLabel>{pickLocalized(toneLocale, "重试次数 (0-5)", "Max Retries")}</ToneLabel>
              <ToneInput
                type="number"
                min={0}
                max={5}
                value={String(node.retry?.max_retries ?? 0)}
                onChange={(e) =>
                  onUpdateNode({
                    retry: {
                      max_retries: Math.min(5, Math.max(0, Number(e.target.value) || 0)),
                      backoff_ms: node.retry?.backoff_ms ?? 1000,
                    },
                  })
                }
                className="font-mono tone-tabular sm:text-xs"
              />
            </div>
            <div className="space-y-1">
              <ToneLabel>{pickLocalized(toneLocale, "退避间隔 (ms)", "Backoff (ms)")}</ToneLabel>
              <ToneInput
                type="number"
                min={0}
                max={60000}
                value={String(node.retry?.backoff_ms ?? 1000)}
                onChange={(e) =>
                  onUpdateNode({
                    retry: {
                      max_retries: node.retry?.max_retries ?? 0,
                      backoff_ms: Math.max(0, Number(e.target.value) || 0),
                    },
                  })
                }
                className="font-mono tone-tabular sm:text-xs"
              />
            </div>
          </div>
        </div>
      </ToneL2Disclosure>
    </div>
  );
}
