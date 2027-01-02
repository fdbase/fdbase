import type {
  WorkflowRunStatus,
  WorkflowStepKind,
  WorkflowStepStatus,
  WorkflowTriggerKind,
} from '../../api/workflows';

export const TRIGGER_KIND_LABELS: Record<WorkflowTriggerKind, string> = {
  manual: '手动触发',
  webhook: 'Webhook',
  schedule: '定时调度',
  event: '事件驱动',
};

export const TRIGGER_KIND_OPTIONS = [
  { value: 'manual', label: '手动触发' },
  { value: 'webhook', label: 'Webhook 回调' },
  { value: 'schedule', label: '定时调度' },
  { value: 'event', label: '事件驱动' },
];

export const STEP_KIND_LABELS: Record<WorkflowStepKind, string> = {
  compute: '计算',
  condition: '条件分支',
  write_action: '写入动作',
  notify: '通知推送',
  tool_call: '工具调用',
  ai_prompt: 'AI 推理',
  http_request: 'HTTP 请求',
  delay: '延时等待',
};

export const STEP_KIND_OPTIONS = [
  { value: 'compute', label: '计算节点 · Compute' },
  { value: 'condition', label: '条件分支 · Condition' },
  { value: 'write_action', label: '写入动作 · WriteAction' },
  { value: 'notify', label: '通知推送 · Notify' },
  { value: 'tool_call', label: '工具调用 · ToolCall' },
  { value: 'ai_prompt', label: 'AI 推理 · AiPrompt' },
  { value: 'http_request', label: 'HTTP 请求 · HttpRequest' },
  { value: 'delay', label: '延时等待 · Delay' },
];

export const COMPUTE_OP_OPTIONS = [
  { value: 'template', label: '模板渲染 · template' },
  { value: 'add', label: '加法 · add' },
  { value: 'subtract', label: '减法 · subtract' },
  { value: 'multiply', label: '乘法 · multiply' },
  { value: 'divide', label: '除法 · divide' },
  { value: 'round', label: '四舍五入 · round' },
  { value: 'concat', label: '字符串拼接 · concat' },
  { value: 'merge', label: '对象合并 · merge' },
  { value: 'set', label: '字段赋值 · set' },
  { value: 'json_extract', label: '路径提取 · json_extract' },
  { value: 'echo', label: '原样透传 · echo' },
];

export const CONDITION_OP_OPTIONS = [
  { value: 'eq', label: '等于 · eq' },
  { value: 'neq', label: '不等于 · neq' },
  { value: 'gt', label: '大于 · gt' },
  { value: 'gte', label: '大于等于 · gte' },
  { value: 'lt', label: '小于 · lt' },
  { value: 'lte', label: '小于等于 · lte' },
  { value: 'contains', label: '包含 · contains' },
  { value: 'in', label: '属于列表 · in' },
  { value: 'exists', label: '字段存在 · exists' },
  { value: 'regex', label: '模式匹配 · regex' },
];

export interface WorkflowEventTypePreset {
  value: string;
  label: string;
  shortLabel: string;
  description: string;
}

/**
 * ADR-0010 §2.2 canonical read-only updater lifecycle events subscribable by
 * `WorkflowTriggerKind = 'event'` for notification, HITL approval, and
 * scheduled maintenance-window upgrade automation.
 */
export const UPDATER_WORKFLOW_EVENT_OPTIONS: ReadonlyArray<WorkflowEventTypePreset> =
  [
    {
      value: 'updater.available',
      label: '检测到新版本可用 · updater.available',
      shortLabel: '新版本可用',
      description:
        '检测到新版本可用（验签通过且存在更高版本），适合推送更新摘要并发起 HITL 升级审批。',
    },
    {
      value: 'updater.downloading',
      label: '开始下载更新包 · updater.downloading',
      shortLabel: '开始下载',
      description: '开始下载或拉取目标版本制品，适合同步运维进度看板。',
    },
    {
      value: 'updater.verified',
      label: '更新包验签通过 · updater.verified',
      shortLabel: '验签通过',
      description:
        '制品 SHA-256 与 Ed25519 校验通过，适合记录合规审计或等待维护窗口切换。',
    },
    {
      value: 'updater.completed',
      label: '升级完成 · updater.completed',
      shortLabel: '升级完成',
      description: '升级完成且健康探活通过，适合回传升级成功战报与变更摘要。',
    },
    {
      value: 'updater.rolled_back',
      label: '升级失败已自动回滚 · updater.rolled_back',
      shortLabel: '已自动回滚',
      description:
        '升级失败已自动回滚至备份版本，适合触发 P1 告警值守并锁定自动重试。',
    },
    {
      value: 'updater.failed',
      label: '更新检查或执行异常 · updater.failed',
      shortLabel: '更新异常',
      description:
        '更新检查或执行异常（源不可达、验签拒收或预检阻塞），适合告警排查。',
    },
  ];

export const EVENT_TYPE_OPTIONS = [
  { value: 'tables.row.created', label: '多维表新增行 · tables.row.created' },
  { value: 'tables.row.updated', label: '多维表更新行 · tables.row.updated' },
  { value: 'workspace.doc.updated', label: '知识库文档更新 · workspace.doc.updated' },
  { value: 'meetings.completed', label: '会议纪要完成 · meetings.completed' },
  ...UPDATER_WORKFLOW_EVENT_OPTIONS.map(({ value, label }) => ({
    value,
    label,
  })),
  { value: '*', label: '全部空间事件 · *' },
];

export const EVENT_TYPE_LABELS: Readonly<Record<string, string>> = {
  'tables.row.created': '多维表新增行',
  'tables.row.updated': '多维表更新行',
  'workspace.doc.updated': '知识库文档更新',
  'meetings.completed': '会议纪要完成',
  '*': '全部空间事件',
  ...Object.fromEntries(
    UPDATER_WORKFLOW_EVENT_OPTIONS.map((item) => [
      item.value,
      item.label.split(' · ')[0] ?? item.shortLabel,
    ]),
  ),
};

export const EVENT_TYPE_DESCRIPTIONS: Readonly<Record<string, string>> = {
  'tables.row.created': '空间内任意多维表新增记录时触发，可配合 filter 匹配目标表。',
  'tables.row.updated': '空间内多维表记录字段变更时触发。',
  'workspace.doc.updated': '知识库文档内容保存或更新时触发。',
  'meetings.completed': '会议纪要转写与摘要生成完成时触发。',
  '*': '订阅当前空间全部事件，建议配合 filter 或条件节点精准分流。',
  ...Object.fromEntries(
    UPDATER_WORKFLOW_EVENT_OPTIONS.map((item) => [item.value, item.description]),
  ),
};

export const CRON_PRESETS = [
  { label: '每小时整点', cron: '0 * * * *' },
  { label: '每日 09:00', cron: '0 9 * * *' },
  { label: '每周一 09:00', cron: '0 9 * * 1' },
  { label: '每 15 分钟', cron: '*/15 * * * *' },
];

export const HTTP_METHOD_OPTIONS = [
  { value: 'GET', label: 'GET' },
  { value: 'POST', label: 'POST' },
  { value: 'PUT', label: 'PUT' },
  { value: 'PATCH', label: 'PATCH' },
  { value: 'DELETE', label: 'DELETE' },
];

export const WRITE_ACTION_PRESETS = [
  { value: 'tables.create_record', label: '新增多维表记录 · tables.create_record' },
  { value: 'workspace.create_doc', label: '新建知识库文档 · workspace.create_doc' },
  { value: 'calendar.create_event', label: '创建日程事件 · calendar.create_event' },
  { value: 'ledger.post', label: '声明式记录 · ledger.post' },
];

export const TOOL_CALL_PRESETS = [
  { value: 'tables.list_tables', label: '列出多维表 · tables.list_tables' },
  { value: 'tables.create_record', label: '写入多维表 · tables.create_record' },
  { value: 'workspace.search', label: '检索知识库 · workspace.search' },
  { value: 'workspace.create_doc', label: '新建知识库文档 · workspace.create_doc' },
  { value: 'calendar.list_events', label: '查询日程 · calendar.list_events' },
];

export const NOTIFY_CHANNEL_OPTIONS = [
  { value: 'in_app', label: '站内实时通知 · in_app' },
  { value: 'chat', label: '对话频道推送 · chat' },
];

export const RUN_STATUS_LABELS: Record<WorkflowRunStatus, string> = {
  pending: '排队中',
  running: '执行中',
  waiting_approval: '等待审批',
  succeeded: '已完成',
  failed: '失败',
  cancelled: '已取消',
};

export const STEP_STATUS_LABELS: Record<WorkflowStepStatus, string> = {
  pending: '待执行',
  running: '执行中',
  waiting_approval: '等待审批',
  succeeded: '已完成',
  failed: '失败',
  skipped: '已跳过',
};

export const CONDITION_OPERATORS = [
  'eq',
  'neq',
  'gt',
  'gte',
  'lt',
  'lte',
  'contains',
  'in',
  'exists',
  'regex',
] as const;

export type ConditionOperator = (typeof CONDITION_OPERATORS)[number];

export function defaultConfigForKind(
  kind: WorkflowStepKind,
): Record<string, unknown> {
  switch (kind) {
    case 'compute':
      return {
        operation: 'template',
        template: '处理请求来源：{{input.source}}',
      };
    case 'condition':
      return {
        field: 'input.amount',
        gt: 1000,
        true_branch: 'high',
        false_branch: 'normal',
      };
    case 'write_action':
      return {
        action: 'tables.create_record',
        payload: {
          source: '{{input.source}}',
        },
      };
    case 'notify':
      return {
        channel: 'in_app',
        message: '工作流执行通知：{{input.source}}',
      };
    case 'tool_call':
      return {
        tool: 'workspace.search',
        arguments: { query: '{{input.query}}' },
      };
    case 'ai_prompt':
      return {
        prompt: '请总结以下输入并提炼 3 条行动项：{{input.content}}',
      };
    case 'http_request':
      return {
        method: 'POST',
        url: 'https://example.com/webhook',
        headers: {},
        body: { source: '{{input.source}}' },
      };
    case 'delay':
      return { seconds: 5 };
  }
}
