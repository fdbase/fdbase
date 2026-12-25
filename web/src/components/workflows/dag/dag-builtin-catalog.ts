import type { WorkflowNodeCatalogItem } from "@/types";

export const DEFAULT_BUILTIN_NODE_CATALOG: ReadonlyArray<WorkflowNodeCatalogItem> = [
  {
    id: "builtin_condition",
    type: "condition",
    name: "Condition (IF/ELSE)",
    name_zh: "条件分支 (IF/ELSE)",
    name_en: "Condition (IF/ELSE)",
    description_zh: "按表达式结果分流到满足或不满足路径",
    description_en: "Route flow into True or False branch by expression",
    category: "control",
    ecosystem: "native",
    class: "branch",
    source_handles: ["true", "false"],
    default_config: { left: "{{trigger.priority}}", operator: "equals", right: "high" },
  },
  {
    id: "builtin_switch",
    type: "switch",
    name: "Switch Router",
    name_zh: "多路分流 (Switch)",
    name_en: "Switch Router",
    description_zh: "根据多组条件匹配动态分支出口",
    description_en: "Match multiple rules to named output branches",
    category: "control",
    ecosystem: "native",
    class: "branch",
    default_config: {
      expression: "{{trigger.category}}",
      cases: [
        { id: "case_1", label: "高优", value: "urgent" },
        { id: "case_2", label: "常规", value: "normal" },
      ],
    },
  },
  {
    id: "builtin_merge",
    type: "merge",
    name: "Merge",
    name_zh: "并行汇聚 (Merge)",
    name_en: "Merge Branches",
    description_zh: "等待多条并行路径汇合后继续执行",
    description_en: "Join multiple parallel branches before continuing",
    category: "control",
    ecosystem: "native",
    class: "executable",
    default_config: { join_mode: "all" },
  },
  {
    id: "builtin_iteration",
    type: "iteration",
    name: "Iteration",
    name_zh: "批量迭代",
    name_en: "Iteration",
    description_zh: "对数组每一项并行执行子流程",
    description_en: "Map over an array with isolated item frames",
    category: "control",
    ecosystem: "native",
    class: "container",
    default_config: { items_expr: "{{trigger.items}}", max_concurrency: 3 },
  },
  {
    id: "builtin_loop",
    type: "loop",
    name: "Loop",
    name_zh: "条件循环",
    name_en: "Loop",
    description_zh: "按退出条件重复执行直到达成目标",
    description_en: "Repeat execution until break condition is met",
    category: "control",
    ecosystem: "native",
    class: "container",
    default_config: { break_expr: "index >= 5", max_iterations: 20 },
  },
  {
    id: "builtin_wait_timer",
    type: "wait_timer",
    name: "Wait Timer",
    name_zh: "定时等待",
    name_en: "Wait Timer",
    description_zh: "挂起流程并在到达时间后自动恢复",
    description_en: "Pause execution with zero memory until resume time",
    category: "control",
    ecosystem: "native",
    class: "executable",
    default_config: { delay_seconds: 300 },
  },
  {
    id: "builtin_wait_webhook",
    type: "wait_webhook",
    name: "Wait Callback",
    name_zh: "等待外部回调",
    name_en: "Wait Callback",
    description_zh: "暂停流程直到收到签名回调事件",
    description_en: "Pause until an external signed callback arrives",
    category: "control",
    ecosystem: "native",
    class: "executable",
    default_config: { external_key: "{{run.id}}" },
  },
  {
    id: "builtin_end",
    type: "end",
    name: "End",
    name_zh: "结束输出",
    name_en: "End Output",
    description_zh: "汇总流程最终结果并结束当前分支",
    description_en: "Return final structured outputs for this branch",
    category: "control",
    ecosystem: "native",
    class: "response",
    default_config: { outputs: {} },
  },
  {
    id: "builtin_agent_prompt",
    type: "agent_prompt",
    name: "AI Agent",
    name_zh: "AI 员工处理",
    name_en: "AI Agent",
    description_zh: "指派空间 AI 员工执行分析、写作或工具协同",
    description_en: "Assign an AI employee for multi-step reasoning",
    category: "ai",
    ecosystem: "native",
    class: "executable",
    default_config: {
      agent_profile_id: "",
      prompt: "Summarize the input:\n{{trigger}}",
      timeout_seconds: 120,
      max_turns: 3,
    },
  },
  {
    id: "builtin_llm_classify",
    type: "llm_classify",
    name: "AI Classifier",
    name_zh: "AI 意图分类",
    name_en: "AI Classifier",
    description_zh: "快速判定文本意图并路由到对应分支",
    description_en: "Classify input intent and route to matched branch",
    category: "ai",
    ecosystem: "native",
    class: "branch",
    default_config: {
      input: "{{trigger.text}}",
      categories: [
        { id: "support", label: "售后咨询" },
        { id: "sales", label: "商机报价" },
      ],
    },
  },
  {
    id: "builtin_llm_extract",
    type: "llm_extract",
    name: "AI Extractor",
    name_zh: "AI 结构化提取",
    name_en: "AI Extractor",
    description_zh: "从非结构化文本精准提取结构化字段",
    description_en: "Extract typed JSON fields from raw text",
    category: "ai",
    ecosystem: "native",
    class: "executable",
    default_config: {
      input: "{{trigger.content}}",
      response_schema: {
        type: "object",
        properties: {
          summary: { type: "string" },
          priority: { type: "string" },
        },
      },
    },
  },
  {
    id: "builtin_llm_chat",
    type: "llm_chat",
    name: "AI Quick Prompt",
    name_zh: "AI 轻量生成",
    name_en: "AI Quick Prompt",
    description_zh: "无状态快速生成摘要或结构化回复",
    description_en: "Fast stateless LLM generation without chat history",
    category: "ai",
    ecosystem: "native",
    class: "executable",
    default_config: { prompt: "Summarize:\n{{trigger}}", model_alias: "default" },
  },
  {
    id: "builtin_kb_search",
    type: "kb_search",
    name: "KB Search",
    name_zh: "知识库检索",
    name_en: "KB Search",
    description_zh: "按空间权限混合检索文档与知识片段",
    description_en: "Hybrid search across authorized space knowledge",
    category: "ai",
    ecosystem: "native",
    class: "executable",
    default_config: { query: "{{trigger.title}}", top_k: 5 },
  },
  {
    id: "builtin_table_upsert",
    type: "table_upsert",
    name: "Table Upsert",
    name_zh: "业务表写入",
    name_en: "Table Upsert",
    description_zh: "新增或按匹配列幂等更新业务表记录",
    description_en: "Insert or idempotently update business table rows",
    category: "data",
    ecosystem: "native",
    class: "executable",
    default_config: { table_slug: "", match_field: "", fields: { title: "{{trigger.title}}" } },
  },
  {
    id: "builtin_approval_gate",
    type: "approval_gate",
    name: "Approval Gate",
    name_zh: "人工审批门禁",
    name_en: "Approval Gate",
    description_zh: "挂起等待负责人审批，支持通过与拒绝双出口",
    description_en: "Pause for human decision with Approved and Rejected branches",
    category: "data",
    ecosystem: "native",
    class: "branch",
    source_handles: ["approved", "rejected"],
    default_config: {
      title: "Review automated action",
      summary: "Please review before proceeding.",
    },
  },
  {
    id: "builtin_code",
    type: "code",
    name: "Code Transform",
    name_zh: "脚本计算",
    name_en: "Code Transform",
    description_zh: "在隔离沙盒中运行 JavaScript 或表达式处理数据",
    description_en: "Run isolated JavaScript or expression transforms",
    category: "data",
    ecosystem: "native",
    class: "executable",
    default_config: {
      language: "javascript",
      code: "return { ok: true, input };",
      timeout_ms: 3000,
    },
  },
  {
    id: "builtin_notify",
    type: "notify",
    name: "Notify",
    name_zh: "消息推送",
    name_en: "Send Notification",
    description_zh: "通过站内消息或飞书/企微/钉钉/Slack 卡片通知成员",
    description_en: "Send cards or messages to workspace or external channels",
    category: "data",
    ecosystem: "native",
    class: "executable",
    default_config: { channel: "default", title: "Workflow Update", message: "{{trigger}}" },
  },
  {
    id: "builtin_sub_workflow",
    type: "sub_workflow",
    name: "Sub-Workflow",
    name_zh: "子流程调用",
    name_en: "Sub-Workflow",
    description_zh: "复用当前空间内的其他自动流程并传参",
    description_en: "Invoke another workflow in this space with inputs",
    category: "data",
    ecosystem: "native",
    class: "container",
    default_config: { workflow_id: "", trigger_event: {} },
  },
  {
    id: "builtin_http_request",
    type: "http_request",
    name: "HTTP Request",
    name_zh: "HTTP 请求",
    name_en: "HTTP Request",
    description_zh: "向外部接口发起带凭据与安全防护的 HTTP 请求",
    description_en: "Call external APIs with guarded network and credentials",
    category: "integration",
    ecosystem: "native",
    class: "executable",
    default_config: {
      method: "POST",
      url: "https://api.example.com/v1/events",
      headers: {},
      body: { event: "{{trigger}}" },
      timeout_seconds: 15,
    },
  },
  {
    id: "builtin_tool",
    type: "tool",
    name: "Tool / MCP",
    name_zh: "扩展工具调用",
    name_en: "Tool / MCP Call",
    description_zh: "统一调用本体动作、外部 MCP 或已安装的生态插件",
    description_en: "Invoke ontology actions, MCP tools, or ecosystem plugins",
    category: "integration",
    ecosystem: "mcp",
    class: "executable",
    default_config: { tool_name: "", arguments: {} },
  },
];

function normalizeCatalogKey(item: WorkflowNodeCatalogItem): string {
  if (item.tool_name && item.tool_name.trim()) {
    return `tool:${item.tool_name.trim().toLowerCase()}`;
  }
  const rawType = (item.type || "").trim().toLowerCase();
  const canonicalType = rawType === "if_else" ? "condition" : rawType;
  return `type:${canonicalType}`;
}

export function mergeNodeCatalog(
  remote: ReadonlyArray<WorkflowNodeCatalogItem>,
): WorkflowNodeCatalogItem[] {
  const indexByKey = new Map<string, number>();
  const out: WorkflowNodeCatalogItem[] = [];

  for (const item of DEFAULT_BUILTIN_NODE_CATALOG) {
    if ((item.type || "").toLowerCase() === "trigger") continue;
    const key = normalizeCatalogKey(item);
    if (!indexByKey.has(key)) {
      indexByKey.set(key, out.length);
      out.push(item);
    }
  }

  for (const item of remote) {
    if ((item.type || "").toLowerCase() === "trigger") continue;
    const key = normalizeCatalogKey(item);
    const existingIdx = indexByKey.get(key);
    if (existingIdx !== undefined) {
      const base = out[existingIdx];
      out[existingIdx] = {
        ...base,
        ...(item.input_schema ? { input_schema: item.input_schema } : {}),
        ...(item.output_schema ? { output_schema: item.output_schema } : {}),
        ...(item.credential_schema ? { credential_schema: item.credential_schema } : {}),
        ...(item.source_handles?.length ? { source_handles: item.source_handles } : {}),
      };
    } else {
      indexByKey.set(key, out.length);
      out.push(item);
    }
  }

  return out;
}
