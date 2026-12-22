import type { ToneBadgeTone } from "@/components/ui/badge";
import type { WorkflowItem, WorkflowStep, WorkflowTriggerType } from "@/types";
import type { WorkflowEventCatalogItem, WorkflowScheduleDraft } from "@/lib/api-workflows-studio";

export interface WorkflowStepV2 extends Omit<WorkflowStep, "config"> {
  id?: string;
  config?: Record<string, unknown>;
  max_retries?: number;
  retry_backoff_ms?: number;
}

export interface WorkflowDraft {
  id?: string;
  name: string;
  description: string;
  trigger_type: WorkflowTriggerType;
  trigger_config: Record<string, unknown>;
  schedule: WorkflowScheduleDraft;
  run_as_service_principal: boolean;
  dedupe_window_seconds: number;
  enabled: boolean;
  webhook_token?: string;
  steps: WorkflowStepV2[];
  sample_trigger_event?: Record<string, unknown>;
}

export const CONDITION_OPERATORS: ReadonlyArray<{
  value: string;
  labelZh: string;
  labelEn: string;
  needsRight: boolean;
}> = [
  { value: "equals", labelZh: "等于 (==)", labelEn: "Equals (==)", needsRight: true },
  { value: "not_equals", labelZh: "不等于 (!=)", labelEn: "Not Equals (!=)", needsRight: true },
  { value: "contains", labelZh: "包含", labelEn: "Contains", needsRight: true },
  { value: "not_contains", labelZh: "不包含", labelEn: "Does Not Contain", needsRight: true },
  { value: "starts_with", labelZh: "前缀匹配", labelEn: "Starts With", needsRight: true },
  { value: "ends_with", labelZh: "后缀匹配", labelEn: "Ends With", needsRight: true },
  { value: "gt", labelZh: "大于 (>)", labelEn: "Greater Than (>)", needsRight: true },
  { value: "gte", labelZh: "大于等于 (>=)", labelEn: "Greater or Equal (>=)", needsRight: true },
  { value: "lt", labelZh: "小于 (<)", labelEn: "Less Than (<)", needsRight: true },
  { value: "lte", labelZh: "小于等于 (<=)", labelEn: "Less or Equal (<=)", needsRight: true },
  { value: "exists", labelZh: "非空存在", labelEn: "Exists / Non-Empty", needsRight: false },
  { value: "not_exists", labelZh: "为空或缺失", labelEn: "Empty / Missing", needsRight: false },
];

export const CONDITION_ON_FALSE_OPTIONS: ReadonlyArray<{
  value: string;
  labelZh: string;
  labelEn: string;
}> = [
  { value: "stop", labelZh: "停止后续步骤（成功结束）", labelEn: "Stop remaining steps (succeed)" },
  { value: "skip_next", labelZh: "跳过紧邻下一步", labelEn: "Skip immediate next step" },
  { value: "jump", labelZh: "跳转到指定步骤 ID", labelEn: "Jump to target step ID" },
  { value: "continue", labelZh: "继续执行（仅记录结果）", labelEn: "Continue (record only)" },
  { value: "fail", labelZh: "标记流程失败", labelEn: "Fail workflow run" },
];

export const STEP_TYPE_META: Record<
  string,
  { labelZh: string; labelEn: string; descZh: string; descEn: string; tone: ToneBadgeTone }
> = {
  kb_search: {
    labelZh: "知识库检索",
    labelEn: "KB Search",
    descZh: "检索空间文档与知识片段供下游使用",
    descEn: "Search space docs & chunks for downstream context",
    tone: "info",
  },
  agent_prompt: {
    labelZh: "AI 员工处理",
    labelEn: "AI Agent",
    descZh: "调用指定 AI 员工完成摘要、分类或生成",
    descEn: "Invoke an AI employee to summarize, classify or draft",
    tone: "info",
  },
  condition: {
    labelZh: "条件分支",
    labelEn: "Condition",
    descZh: "按表达式判断停止、跳过或跳转分支",
    descEn: "Branch workflow via stop, skip_next, jump or fail",
    tone: "warning",
  },
  table_upsert: {
    labelZh: "业务表写入",
    labelEn: "Table Upsert",
    descZh: "新增或按匹配字段更新空间业务表记录",
    descEn: "Insert or update a record in a space business table",
    tone: "success",
  },
  approval_gate: {
    labelZh: "人工审批门禁",
    labelEn: "Approval Gate",
    descZh: "零内存挂起等待人工审批通过后继续",
    descEn: "Suspend run cleanly until human approval decides",
    tone: "destructive",
  },
  notify: {
    labelZh: "消息推送",
    labelEn: "Notify",
    descZh: "通过已配置外部渠道或站内通道发送消息",
    descEn: "Send notification via configured channel or inbox",
    tone: "neutral",
  },
  http_webhook: {
    labelZh: "HTTP Webhook",
    labelEn: "HTTP Webhook",
    descZh: "向外部系统发送自定义 JSON Webhook 请求",
    descEn: "Send outbound HTTP JSON request to external systems",
    tone: "neutral",
  },
};

export function createDefaultStep(type: WorkflowStep["type"], index: number): WorkflowStepV2 {
  const id = `${type}_${index + 1}`;
  switch (type) {
    case "kb_search":
      return {
        id,
        name: "Knowledge Lookup",
        type,
        config: { query: "{{trigger.title}}", top_k: 5 },
      };
    case "agent_prompt":
      return {
        id,
        name: "AI Process",
        type,
        config: { prompt: "Summarize the input:\n{{trigger}}", max_turns: 2 },
      };
    case "condition":
      return {
        id,
        name: "Check Condition",
        type,
        config: {
          left: "{{trigger.priority}}",
          operator: "equals",
          right: "high",
          on_false: "stop",
        },
      };
    case "table_upsert":
      return {
        id,
        name: "Upsert Record",
        type,
        config: { table_slug: "", fields: { title: "{{trigger.title}}" } },
      };
    case "approval_gate":
      return {
        id,
        name: "Human Approval",
        type,
        config: {
          title: "Review automated action",
          summary: "Please review before proceeding.",
        },
      };
    case "http_webhook":
      return {
        id,
        name: "Outbound Webhook",
        type,
        config: {
          url: "https://example.com/webhook",
          method: "POST",
          headers: {},
          body: { event: "{{trigger}}" },
          timeout_ms: 10000,
        },
      };
    case "notify":
    default:
      return {
        id,
        name: "Send Notification",
        type: "notify",
        config: { channel: "default", title: "Workflow Update", message: "{{trigger}}" },
      };
  }
}

export function createEmptyDraft(): WorkflowDraft {
  return {
    name: "",
    description: "",
    trigger_type: "manual",
    trigger_config: {},
    schedule: {
      cron_expr: "0 9 * * 1-5",
      timezone: "Asia/Shanghai",
      workdays_only: true,
      holiday_country: "CN",
      misfire_policy: "skip",
      enabled: true,
    },
    run_as_service_principal: true,
    dedupe_window_seconds: 0,
    enabled: true,
    steps: [createDefaultStep("notify", 0)],
    sample_trigger_event: { title: "Sample Event", priority: "high" },
  };
}

export function workflowToDraft(wf: WorkflowItem): WorkflowDraft {
  const wfAny = wf as WorkflowItem & {
    description?: string;
    webhook_token?: string;
    dedupe_window_seconds?: number;
  };
  const tc = (
    wf.trigger_config && typeof wf.trigger_config === "object" ? wf.trigger_config : {}
  ) as Record<string, unknown>;
  const sched = wf.schedule;
  return {
    id: wf.id,
    name: wf.name || "",
    description: wfAny.description || "",
    trigger_type: wf.trigger_type || "manual",
    trigger_config: tc,
    schedule: {
      cron_expr: sched?.cron_expr || "0 9 * * 1-5",
      timezone: sched?.timezone || "Asia/Shanghai",
      workdays_only: Boolean(sched?.workdays_only),
      holiday_country: sched?.holiday_country || "CN",
      misfire_policy: sched?.misfire_policy === "fire_once" ? "fire_once" : "skip",
      enabled: sched?.enabled ?? true,
    },
    run_as_service_principal: wf.run_as_service_principal ?? true,
    dedupe_window_seconds:
      typeof wfAny.dedupe_window_seconds === "number"
        ? wfAny.dedupe_window_seconds
        : Number(tc.dedupe_window_seconds || 0),
    enabled: wf.enabled ?? true,
    webhook_token: wfAny.webhook_token || "",
    steps: Array.isArray(wf.steps)
      ? (wf.steps as WorkflowStepV2[]).map((s, idx) => ({
          ...s,
          id: s.id && s.id.trim() ? s.id : `${s.type}_${idx + 1}`,
          config: s.config && typeof s.config === "object" ? { ...s.config } : {},
        }))
      : [],
  };
}

export interface VariableSuggestion {
  token: string;
  label: string;
  source: string;
}

export function buildUpstreamVariables(
  draft: WorkflowDraft,
  currentStepIndex: number,
  eventCatalog: WorkflowEventCatalogItem[],
): VariableSuggestion[] {
  const items: VariableSuggestion[] = [
    { token: "{{trigger}}", label: "trigger (Full JSON)", source: "trigger" },
  ];

  if (draft.trigger_type === "event") {
    const evType = String(draft.trigger_config.event_type || "");
    const match = eventCatalog.find((e) => e.event_type === evType);
    if (match) {
      for (const f of match.fields) {
        items.push({
          token: `{{trigger.${f.path}}}`,
          label: `trigger.${f.path}`,
          source: "event",
        });
      }
    }
  } else if (draft.trigger_type === "webhook" || draft.trigger_type === "manual") {
    const sample = draft.sample_trigger_event || {};
    for (const k of Object.keys(sample).slice(0, 8)) {
      items.push({
        token: `{{trigger.${k}}}`,
        label: `trigger.${k}`,
        source: draft.trigger_type,
      });
    }
  }

  for (let i = 0; i < currentStepIndex; i += 1) {
    const st = draft.steps[i];
    if (!st) continue;
    const refId = (st.id || `step_${i + 1}`).trim();
    switch (st.type) {
      case "kb_search":
        items.push(
          { token: `{{steps.${refId}.summary}}`, label: `${refId}.summary`, source: "kb_search" },
          { token: `{{steps.${refId}.hits}}`, label: `${refId}.hits`, source: "kb_search" },
        );
        break;
      case "agent_prompt":
        items.push(
          {
            token: `{{steps.${refId}.assistant_output}}`,
            label: `${refId}.assistant_output`,
            source: "agent_prompt",
          },
          {
            token: `{{steps.${refId}.conversation_id}}`,
            label: `${refId}.conversation_id`,
            source: "agent_prompt",
          },
        );
        break;
      case "table_upsert":
        items.push({
          token: `{{steps.${refId}.record_id}}`,
          label: `${refId}.record_id`,
          source: "table_upsert",
        });
        break;
      case "condition":
        items.push({
          token: `{{steps.${refId}.matched}}`,
          label: `${refId}.matched`,
          source: "condition",
        });
        break;
      case "http_webhook":
        items.push(
          {
            token: `{{steps.${refId}.status_code}}`,
            label: `${refId}.status_code`,
            source: "http_webhook",
          },
          { token: `{{steps.${refId}.body}}`, label: `${refId}.body`, source: "http_webhook" },
        );
        break;
      default:
        items.push({ token: `{{steps.${refId}}}`, label: refId, source: st.type });
    }
  }

  return items;
}
