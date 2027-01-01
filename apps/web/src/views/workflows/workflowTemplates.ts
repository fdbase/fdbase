import { formatJsonCompact, stepSpecToDraft, type WorkflowBuilderDraft } from './workflowHelpers';

export interface WorkflowStarterTemplate {
  id: string;
  label: string;
  summary: string;
  build: () => WorkflowBuilderDraft;
}

export const WORKFLOW_STARTER_TEMPLATES: WorkflowStarterTemplate[] = [
  {
    id: 'approval_pipeline',
    label: '审批入库流水线',
    summary: '模板计算 → 审批写入 → 通知',
    build: () => ({
      mode: 'create',
      hasWebhookSecret: false,
      name: '审批入库流水线',
      description: '格式化输入后进入人工审批，批准后再执行写入与站内通知',
      triggerKind: 'manual',
      triggerConfigText: '{}',
      webhookSecretAction: 'keep',
      webhookSecretValue: '',
      enabled: true,
      steps: [
        stepSpecToDraft({
          step_key: 'prepare',
          name: '整理入库摘要',
          kind: 'compute',
          depends_on: [],
          requires_approval: false,
          config_json: {
            operation: 'template',
            template: '待入库条目：{{input.title}}（金额：{{input.amount}}）',
          },
        }),
        stepSpecToDraft({
          step_key: 'commit',
          name: '审批后写入记录',
          kind: 'write_action',
          depends_on: ['prepare'],
          requires_approval: true,
          config_json: {
            action: 'tables.create_record',
            payload: { summary: '{{steps.prepare.result}}' },
          },
        }),
        stepSpecToDraft({
          step_key: 'notify_done',
          name: '发送完成通知',
          kind: 'notify',
          depends_on: ['commit'],
          requires_approval: false,
          config_json: {
            channel: 'in_app',
            message: '已完成入库：{{steps.prepare.result}}',
          },
        }),
      ],
    }),
  },
  {
    id: 'conditional_alert',
    label: '条件告警路由',
    summary: '乘法计算 → 阈值判断 → 双分支并行',
    build: () => ({
      mode: 'create',
      hasWebhookSecret: false,
      name: '条件告警路由',
      description: '根据计算金额自动分流至高额风险告警或常规归档路径',
      triggerKind: 'event',
      triggerConfigText: formatJsonCompact({
        event_type: 'tables.row.created',
      }),
      webhookSecretAction: 'keep',
      webhookSecretValue: '',
      enabled: true,
      steps: [
        stepSpecToDraft({
          step_key: 'calc_total',
          name: '计算总金额',
          kind: 'compute',
          depends_on: [],
          requires_approval: false,
          config_json: {
            operation: 'multiply',
            lhs: '{{input.unit_price}}',
            rhs: '{{input.quantity}}',
          },
        }),
        stepSpecToDraft({
          step_key: 'check_risk',
          name: '风险阈值判断',
          kind: 'condition',
          depends_on: ['calc_total'],
          requires_approval: false,
          config_json: {
            field: 'steps.calc_total.result',
            gt: 10000,
            true_branch: 'high',
            false_branch: 'normal',
          },
        }),
        stepSpecToDraft({
          step_key: 'alert_high',
          name: '高额风险告警',
          kind: 'notify',
          depends_on: ['check_risk'],
          requires_approval: false,
          when: { step: 'check_risk', branch: 'high' },
          config_json: {
            channel: 'in_app',
            message: '高额告警：总金额 {{steps.calc_total.result}} 超出阈值',
          },
        }),
        stepSpecToDraft({
          step_key: 'archive_normal',
          name: '常规自动归档',
          kind: 'compute',
          depends_on: ['check_risk'],
          requires_approval: false,
          when: { step: 'check_risk', branch: 'normal' },
          config_json: {
            operation: 'template',
            template: '常规单据已自动归档（金额 {{steps.calc_total.result}}）',
          },
        }),
      ],
    }),
  },
  {
    id: 'scheduled_ai_digest',
    label: '定时 AI 摘要',
    summary: '每日定时 → AI 推理 → 站内推送',
    build: () => ({
      mode: 'create',
      hasWebhookSecret: false,
      name: '每日 AI 摘要推送',
      description: '每个工作日早 9 点生成空间重点摘要并推送给成员',
      triggerKind: 'schedule',
      triggerConfigText: formatJsonCompact({
        cron: '0 9 * * 1-5',
        timezone: 'Asia/Shanghai',
      }),
      webhookSecretAction: 'keep',
      webhookSecretValue: '',
      enabled: true,
      steps: [
        stepSpecToDraft({
          step_key: 'ai_summary',
          name: '生成重点摘要',
          kind: 'ai_prompt',
          depends_on: [],
          requires_approval: false,
          timeout_secs: 90,
          max_retries: 1,
          config_json: {
            prompt: '请汇总当前空间最新进展与待办事项，输出 3-5 条简明要点。',
          },
        }),
        stepSpecToDraft({
          step_key: 'push_digest',
          name: '推送每日简报',
          kind: 'notify',
          depends_on: ['ai_summary'],
          requires_approval: false,
          config_json: {
            channel: 'in_app',
            message: '{{steps.ai_summary.text}}',
          },
        }),
      ],
    }),
  },
];
