import { ToneAlert } from "@/components/ui/alert";
import { ToneInput } from "@/components/ui/input";
import { ToneLabel } from "@/components/ui/label";
import { ToneSelect } from "@/components/ui/select";
import { ToneTextarea } from "@/components/ui/textarea";
import { pickLocalized } from "@/lib/i18n";
import type { ChannelItem, TableSummary, WorkflowNode, WorkflowNodeCatalogItem } from "@/types";

import { WorkflowBranchPortsEditor } from "./WorkflowNodeConfigFields";

export interface WorkflowActionConfigFieldsProps {
  node: WorkflowNode;
  toneLocale: "zh" | "en";
  cfg: Record<string, unknown>;
  catalogMatch?: WorkflowNodeCatalogItem;
  agents?: Array<{ id: string; name: string }>;
  channels: ChannelItem[];
  tables: TableSummary[];
  jsonDrafts: Record<string, string>;
  jsonErrors: Record<string, string>;
  safeJsonText: (val: unknown) => string;
  onJsonChange: (key: string, raw: string, onValid: (parsed: unknown) => void) => void;
  onFocusField: (field: string) => void;
  onUpdateConfig: (patch: Record<string, unknown>) => void;
}

export function WorkflowActionConfigFields({
  node,
  toneLocale,
  cfg,
  catalogMatch,
  agents = [],
  channels,
  tables,
  jsonDrafts,
  jsonErrors,
  safeJsonText,
  onJsonChange,
  onFocusField,
  onUpdateConfig,
}: WorkflowActionConfigFieldsProps) {
  const schemaProperties =
    catalogMatch?.input_schema &&
    typeof catalogMatch.input_schema.properties === "object" &&
    catalogMatch.input_schema.properties !== null
      ? (catalogMatch.input_schema.properties as Record<string, Record<string, unknown>>)
      : null;
  const toolArgs =
    cfg.arguments && typeof cfg.arguments === "object" && !Array.isArray(cfg.arguments)
      ? (cfg.arguments as Record<string, unknown>)
      : {};

  if (node.type === "llm_classify") {
    return (
      <>
        <div className="space-y-1">
          <ToneLabel>{pickLocalized(toneLocale, "待分类文本", "Input Text")}</ToneLabel>
          <ToneTextarea
            rows={3}
            value={String(cfg.input ?? "")}
            onFocus={() => onFocusField("input")}
            onChange={(e) => onUpdateConfig({ input: e.target.value })}
            className="font-mono sm:text-xs"
          />
        </div>
        <WorkflowBranchPortsEditor
          configKey="categories"
          needsValue={false}
          toneLocale={toneLocale}
          cfg={cfg}
          onUpdateConfig={onUpdateConfig}
        />
      </>
    );
  }

  if (node.type === "llm_chat" || node.type === "llm_extract") {
    const isExtract = node.type === "llm_extract";
    return (
      <>
        <div className="space-y-1">
          <ToneLabel>{pickLocalized(toneLocale, "提示词或输入内容", "Prompt / Input")}</ToneLabel>
          <ToneTextarea
            rows={4}
            value={String(cfg.prompt ?? cfg.input ?? "")}
            onFocus={() => onFocusField(isExtract ? "input" : "prompt")}
            onChange={(e) =>
              onUpdateConfig(isExtract ? { input: e.target.value } : { prompt: e.target.value })
            }
            className="font-mono sm:text-xs"
          />
        </div>
        <div className="space-y-1">
          <ToneLabel>{pickLocalized(toneLocale, "模型别名（可选）", "Model Alias")}</ToneLabel>
          <ToneInput
            value={String(cfg.model_alias ?? "default")}
            onChange={(e) => onUpdateConfig({ model_alias: e.target.value })}
            className="font-mono sm:text-xs"
          />
        </div>
        {isExtract && (
          <div className="space-y-1">
            <ToneLabel>
              {pickLocalized(
                toneLocale,
                "输出结构 Schema (response_schema JSON)",
                "Response Schema JSON",
              )}
            </ToneLabel>
            <ToneTextarea
              rows={5}
              value={
                jsonDrafts[`${node.id}:schema`] ??
                safeJsonText(cfg.response_schema ?? cfg.schema ?? {})
              }
              onChange={(e) =>
                onJsonChange(`${node.id}:schema`, e.target.value, (parsed) =>
                  onUpdateConfig({ response_schema: parsed, schema: undefined }),
                )
              }
              className="font-mono sm:text-xs"
            />
            {jsonErrors[`${node.id}:schema`] && (
              <ToneAlert
                tone="destructive"
                title={pickLocalized(toneLocale, "Schema JSON 格式有误", "Invalid Schema JSON")}
              >
                {jsonErrors[`${node.id}:schema`]}
              </ToneAlert>
            )}
          </div>
        )}
      </>
    );
  }

  if (node.type === "agent_prompt") {
    return (
      <>
        <div className="space-y-1">
          <ToneLabel>{pickLocalized(toneLocale, "指定 AI 员工", "AI Employee")}</ToneLabel>
          <ToneSelect
            value={String(cfg.agent_profile_id || cfg.agent_id || "__default__")}
            onValueChange={(v) =>
              onUpdateConfig({
                agent_profile_id: v === "__default__" ? "" : v,
                agent_id: undefined,
              })
            }
            options={[
              {
                value: "__default__",
                label: pickLocalized(toneLocale, "空间默认 AI 员工", "Default Space Agent"),
              },
              ...agents.map((a) => ({ value: a.id, label: a.name })),
            ]}
          />
        </div>
        <div className="space-y-1">
          <ToneLabel>{pickLocalized(toneLocale, "任务提示词", "Prompt")}</ToneLabel>
          <ToneTextarea
            rows={4}
            value={String(cfg.prompt ?? "")}
            onFocus={() => onFocusField("prompt")}
            onChange={(e) => onUpdateConfig({ prompt: e.target.value })}
            className="font-mono sm:text-xs"
          />
        </div>
        <div className="space-y-1">
          <ToneLabel>{pickLocalized(toneLocale, "超时秒数", "Timeout (seconds)")}</ToneLabel>
          <ToneInput
            type="number"
            min={10}
            max={600}
            value={String(cfg.timeout_seconds ?? 120)}
            onChange={(e) =>
              onUpdateConfig({
                timeout_seconds: Math.min(600, Math.max(10, Number(e.target.value) || 120)),
              })
            }
            className="w-28 font-mono tone-tabular sm:text-xs"
          />
        </div>
      </>
    );
  }

  if (node.type === "kb_search") {
    return (
      <>
        <div className="space-y-1">
          <ToneLabel>{pickLocalized(toneLocale, "检索查询词", "Search Query")}</ToneLabel>
          <ToneTextarea
            rows={3}
            value={String(cfg.query ?? "")}
            onFocus={() => onFocusField("query")}
            onChange={(e) => onUpdateConfig({ query: e.target.value })}
            className="font-mono sm:text-xs"
          />
        </div>
        <div className="space-y-1">
          <ToneLabel>{pickLocalized(toneLocale, "返回片段数", "Top K")}</ToneLabel>
          <ToneInput
            type="number"
            min={1}
            max={20}
            value={String(cfg.top_k ?? 5)}
            onChange={(e) =>
              onUpdateConfig({ top_k: Math.min(20, Math.max(1, Number(e.target.value) || 5)) })
            }
            className="w-24 font-mono tone-tabular sm:text-xs"
          />
        </div>
      </>
    );
  }

  if (node.type === "http_request" || node.type === "http_webhook") {
    return (
      <>
        <div className="grid grid-cols-3 gap-2">
          <div className="space-y-1">
            <ToneLabel>{pickLocalized(toneLocale, "方法", "Method")}</ToneLabel>
            <ToneSelect
              value={String(cfg.method || "POST")}
              onValueChange={(v) => onUpdateConfig({ method: v })}
              options={["GET", "POST", "PUT", "PATCH", "DELETE"].map((m) => ({
                value: m,
                label: m,
              }))}
            />
          </div>
          <div className="col-span-2 space-y-1">
            <ToneLabel>{pickLocalized(toneLocale, "目标 URL", "Target URL")}</ToneLabel>
            <ToneInput
              value={String(cfg.url ?? "")}
              onFocus={() => onFocusField("url")}
              onChange={(e) => onUpdateConfig({ url: e.target.value })}
              className="font-mono sm:text-xs"
            />
          </div>
        </div>
        <div className="space-y-1">
          <ToneLabel>
            {pickLocalized(toneLocale, "超时秒数 (timeout_seconds)", "Timeout (seconds)")}
          </ToneLabel>
          <ToneInput
            type="number"
            min={1}
            max={120}
            value={String(
              cfg.timeout_seconds ??
                (typeof cfg.timeout_ms === "number"
                  ? Math.max(1, Math.round(cfg.timeout_ms / 1000))
                  : 15),
            )}
            onChange={(e) =>
              onUpdateConfig({
                timeout_seconds: Math.min(120, Math.max(1, Number(e.target.value) || 15)),
                timeout_ms: undefined,
              })
            }
            className="w-28 font-mono tone-tabular sm:text-xs"
          />
        </div>
        <div className="space-y-1">
          <ToneLabel>{pickLocalized(toneLocale, "请求体 JSON", "JSON Body")}</ToneLabel>
          <ToneTextarea
            rows={4}
            value={jsonDrafts[`${node.id}:body`] ?? safeJsonText(cfg.body ?? {})}
            onChange={(e) =>
              onJsonChange(`${node.id}:body`, e.target.value, (parsed) =>
                onUpdateConfig({ body: parsed }),
              )
            }
            className="font-mono sm:text-xs"
          />
          {jsonErrors[`${node.id}:body`] && (
            <ToneAlert
              tone="destructive"
              title={pickLocalized(toneLocale, "JSON 格式有误", "Invalid JSON")}
            >
              {jsonErrors[`${node.id}:body`]}
            </ToneAlert>
          )}
        </div>
      </>
    );
  }

  if (node.type === "table_upsert") {
    return (
      <>
        <div className="space-y-1">
          <ToneLabel>{pickLocalized(toneLocale, "目标业务表", "Target Table")}</ToneLabel>
          <ToneSelect
            value={String(cfg.table_slug || "__none__")}
            onValueChange={(v) => onUpdateConfig({ table_slug: v === "__none__" ? "" : v })}
            options={[
              {
                value: "__none__",
                label: pickLocalized(toneLocale, "请选择业务表...", "Select table..."),
              },
              ...tables.map((tb) => ({ value: tb.slug, label: `${tb.name} (${tb.slug})` })),
            ]}
          />
        </div>
        <div className="space-y-1">
          <ToneLabel>
            {pickLocalized(toneLocale, "幂等匹配列（可选）", "Match Field (Optional)")}
          </ToneLabel>
          <ToneInput
            value={String(cfg.match_field ?? "")}
            onChange={(e) => onUpdateConfig({ match_field: e.target.value })}
            placeholder="external_id"
            className="font-mono sm:text-xs"
          />
        </div>
      </>
    );
  }

  if (node.type === "approval_gate") {
    return (
      <>
        <div className="space-y-1">
          <ToneLabel>{pickLocalized(toneLocale, "审批标题", "Approval Title")}</ToneLabel>
          <ToneInput
            value={String(cfg.title ?? "")}
            onFocus={() => onFocusField("title")}
            onChange={(e) => onUpdateConfig({ title: e.target.value })}
            className="sm:text-xs"
          />
        </div>
        <div className="space-y-1">
          <ToneLabel>{pickLocalized(toneLocale, "审批说明", "Approval Summary")}</ToneLabel>
          <ToneTextarea
            rows={3}
            value={String(cfg.summary ?? "")}
            onFocus={() => onFocusField("summary")}
            onChange={(e) => onUpdateConfig({ summary: e.target.value })}
            className="font-mono sm:text-xs"
          />
        </div>
      </>
    );
  }

  if (node.type === "notify") {
    return (
      <>
        <div className="space-y-1">
          <ToneLabel>{pickLocalized(toneLocale, "通知渠道", "Channel")}</ToneLabel>
          <ToneSelect
            value={String(cfg.channel || "default")}
            onValueChange={(v) => onUpdateConfig({ channel: v })}
            options={[
              {
                value: "default",
                label: pickLocalized(toneLocale, "默认站内通知", "Default Channel"),
              },
              ...channels.map((ch) => ({ value: ch.id, label: ch.name })),
            ]}
          />
        </div>
        <div className="space-y-1">
          <ToneLabel>{pickLocalized(toneLocale, "消息标题", "Title")}</ToneLabel>
          <ToneInput
            value={String(cfg.title ?? "")}
            onFocus={() => onFocusField("title")}
            onChange={(e) => onUpdateConfig({ title: e.target.value })}
            className="sm:text-xs"
          />
        </div>
        <div className="space-y-1">
          <ToneLabel>{pickLocalized(toneLocale, "消息内容", "Message")}</ToneLabel>
          <ToneTextarea
            rows={4}
            value={String(cfg.message ?? "")}
            onFocus={() => onFocusField("message")}
            onChange={(e) => onUpdateConfig({ message: e.target.value })}
            className="font-mono sm:text-xs"
          />
        </div>
      </>
    );
  }

  if (node.type === "code") {
    return (
      <>
        <div className="space-y-1">
          <ToneLabel>{pickLocalized(toneLocale, "脚本语言", "Language")}</ToneLabel>
          <ToneSelect
            value={String(cfg.language || "javascript")}
            onValueChange={(v) => onUpdateConfig({ language: v })}
            options={[
              { value: "javascript", label: "JavaScript (Wasm Sandbox)" },
              { value: "expr", label: "Expression (expr)" },
            ]}
          />
        </div>
        <div className="space-y-1">
          <ToneLabel>{pickLocalized(toneLocale, "脚本源码", "Script Code")}</ToneLabel>
          <ToneTextarea
            rows={5}
            value={String(cfg.code ?? "")}
            onFocus={() => onFocusField("code")}
            onChange={(e) => onUpdateConfig({ code: e.target.value })}
            className="font-mono sm:text-xs"
          />
        </div>
      </>
    );
  }

  if (node.type === "tool") {
    return (
      <>
        <div className="space-y-1">
          <ToneLabel>{pickLocalized(toneLocale, "工具名称", "Tool Name")}</ToneLabel>
          <ToneInput
            value={String(cfg.tool_name ?? "")}
            onChange={(e) => onUpdateConfig({ tool_name: e.target.value })}
            placeholder="fdbase_search"
            className="font-mono sm:text-xs"
          />
        </div>
        {schemaProperties ? (
          <div className="space-y-2">
            {Object.entries(schemaProperties).map(([propKey, schema]) => (
              <div key={propKey} className="space-y-1">
                <ToneLabel>{typeof schema.title === "string" ? schema.title : propKey}</ToneLabel>
                <ToneInput
                  value={String(toolArgs[propKey] ?? "")}
                  onChange={(e) =>
                    onUpdateConfig({ arguments: { ...toolArgs, [propKey]: e.target.value } })
                  }
                  placeholder={
                    typeof schema.description === "string" ? schema.description : propKey
                  }
                  className="font-mono sm:text-xs"
                />
              </div>
            ))}
          </div>
        ) : (
          <div className="space-y-1">
            <ToneLabel>{pickLocalized(toneLocale, "调用参数 JSON", "Arguments JSON")}</ToneLabel>
            <ToneTextarea
              rows={4}
              value={jsonDrafts[`${node.id}:args`] ?? safeJsonText(cfg.arguments ?? {})}
              onChange={(e) =>
                onJsonChange(`${node.id}:args`, e.target.value, (parsed) =>
                  onUpdateConfig({ arguments: parsed }),
                )
              }
              className="font-mono sm:text-xs"
            />
          </div>
        )}
      </>
    );
  }

  return null;
}
