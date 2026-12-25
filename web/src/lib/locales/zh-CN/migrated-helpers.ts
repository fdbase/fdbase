export const migratedHelpersZh = {
  // SpacesConnectorsTab helper labels
  "spaces.connectors.status.ready": "已就绪",
  "spaces.connectors.status.syncing": "同步中",
  "spaces.connectors.status.reauth": "需重新授权",
  "spaces.connectors.status.paused": "已暂停",
  "spaces.connectors.status.error": "同步异常",
  "spaces.connectors.status.pending": "待同步",
  "spaces.connectors.syncMode.federated": "实时联邦查询",
  "spaces.connectors.syncMode.mirror": "镜像索引",
  "spaces.connectors.aclMode.spaceOnly": "仅空间权限",
  "spaces.connectors.aclMode.strictExternal": "严格外部权限",
  "spaces.connectors.aclMode.intersection": "空间与外部交集",

  // CommandPalette hit types & search placeholder
  "cmdPalette.hitType.meeting": "会议",
  "cmdPalette.hitType.event": "日程",
  "cmdPalette.hitType.ontology": "本体",
  "cmdPalette.hitType.connector": "连接器",
  "cmdPalette.hitType.table": "业务表",
  "cmdPalette.hitType.record": "记录",
  "cmdPalette.hitType.project": "项目",
  "cmdPalette.hitType.document": "文档",
  "cmdPalette.hitType.approval": "审批",
  "cmdPalette.hitType.workflow": "流程",
  "cmdPalette.hitType.conversation": "对话",
  "cmdPalette.hitType.app": "应用",
  "cmdPalette.hitType.skill": "技能",
  "cmdPalette.hitType.extension": "扩展",
  "cmdPalette.hitType.comment": "评论",
  "cmdPalette.searchDomainsPlaceholder": "搜索{{domains}}或快捷命令…",
  "cmdPalette.domainSeparator": "、",

  // SettingsAuditTab targets & actions (ops.audit.*)
  "ops.audit.action.userMember": "成员与权限变更",
  "ops.audit.action.auth": "账号安全操作",
  "ops.audit.action.oidc": "企业单点登录变更",
  "ops.audit.action.gateway": "模型连接变更",
  "ops.audit.action.ops": "系统运维操作",
  "ops.audit.action.org": "组织设置变更",
  "ops.audit.action.approval": "审批状态更新",
  "ops.audit.action.audit": "审计记录操作",
  "ops.audit.target.user": "成员",
  "ops.audit.target.space": "空间",
  "ops.audit.target.document": "文档",
  "ops.audit.target.file": "文件",
  "ops.audit.target.table": "业务表",
  "ops.audit.target.approval": "审批",
  "ops.audit.target.project": "项目",
  "ops.audit.target.meeting": "会议",
  "ops.audit.target.workflow": "自动化",
  "ops.audit.target.org": "组织",
  "ops.audit.target.session": "会话",
  "ops.audit.target.token": "访问令牌",
  "ops.audit.target.oidc": "企业登录",
  "ops.audit.target.gateway": "模型连接",
  "ops.audit.target.backup": "数据备份",
  "ops.audit.target.audit": "审计日志",

  // WorkflowCanvasEditor & WorkflowDryRunModal
  "workflows.canvas.noQuerySet": "未设置检索词",
  "workflows.canvas.noPromptSet": "未设置提示词",
  "workflows.canvas.noTableSelected": "未绑定业务表",
  "workflows.canvas.humanApprovalRequired": "人工审批确认",
  "workflows.dryRun.untitledWorkflow": "未命名流程",
  "workflows.dryRun.dialogTitle": "模拟运行：{{name}}",

  // OpsHealthSection
  "ops.health.backupsCountValue": "{{count}} 份",
  "ops.health.diagnosticsTriggerWithRefinery":
    "系统诊断与底层参数（数据库、运行时、安全权限与文档解析引擎）",
  "ops.health.diagnosticsTriggerBasic": "系统诊断与底层参数（数据库、运行时与安全权限）",

  // ApprovalDetailPane timeline actions
  "approvals.detail.timeline.created": "发起审批申请",
  "approvals.detail.timeline.cancelled": "申请已撤销",
  "approvals.detail.timeline.expired": "超时自动过期",
  "approvals.detail.timeline.resumed": "下游任务已恢复执行",
  "approvals.detail.timeline.rejected": "审批已拒绝",
  "approvals.detail.timeline.approved": "审批已批准",

  // ToolCallTimeline
} as const;
