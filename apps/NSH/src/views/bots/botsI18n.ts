/**
 * Reactive bilingual i18n catalog for the AI Colleagues (`BotsView`) workbench.
 * Tracks `resolvedLocale` from `../../lib/i18n` so switching between `zh-CN` and `en`
 * updates all labels, badges, tooltips, and dialogs live without touching global locale files.
 */
import { type LocaleId, resolvedLocale } from "../../lib/i18n";

export type BotMessageParams = Record<string, string | number>;

const zhCN = {
  // Roster groups & filters
  "roster.filter.all": "全部",
  "roster.filter.pendingApproval": "待审批",
  "roster.filter.onDuty": "值班中",
  "roster.group.rooms": "协作群聊",
  "roster.group.bots": "AI 同事",
  "roster.searchPlaceholder": "搜索群聊或 AI 同事…",
  "roster.empty": "暂无匹配的群聊或 AI 同事",
  "roster.newBot": "雇佣 AI 同事",
  "roster.newRoom": "新建协作群聊",
  "roster.onDutyBadge": "值班中",
  "roster.pendingApprovalBadge": "待审批",
  "roster.disabledBadge": "已停用",
  "roster.memberCount": "{count} 位同事",

  // Hire wizard
  "wizard.title": "雇佣新 AI 同事",
  "wizard.subtitle": "选一个角色模板，30 秒即可入职空间并加入协作群聊。",
  "wizard.presetLabel": "角色模板",
  "wizard.nameLabel": "显示名称",
  "wizard.namePlaceholder": "例如：研发搭子",
  "wizard.slugLabel": "唯一标识（@提及）",
  "wizard.slugPlaceholder": "例如：dev-buddy",
  "wizard.emojiLabel": "头像图标",
  "wizard.descLabel": "职责简介",
  "wizard.descPlaceholder": "一句话说明这位同事擅长什么",
  "wizard.promptLabel": "人设与工作准则",
  "wizard.engineLabel": "执行引擎（Harness）",
  "wizard.modelLabel": "指定模型（可选）",
  "wizard.advancedToggle": "展开高级配置",
  "wizard.advancedHide": "收起高级配置",
  "wizard.recommendedCaps": "推荐权限配置",
  "wizard.submit": "确认入职",
  "wizard.creating": "正在入职…",
  "wizard.cancel": "取消",

  // Drawer 5 sections
  "drawer.title": "同事设定与权限",
  "drawer.save": "保存更改",
  "drawer.saving": "保存中…",
  "drawer.saved": "已保存 {name} 设定与权限",
  "drawer.close": "关闭",

  "drawer.section.persona": "人设与基本信息",
  "drawer.persona.name": "名称",
  "drawer.persona.emoji": "头像 Emoji",
  "drawer.persona.description": "职责说明",
  "drawer.persona.systemPrompt": "系统提示词",
  "drawer.persona.enabled": "启用该 AI 同事",

  "drawer.section.model": "模型与思考深度",
  "drawer.model.auto": "跟随空间默认模型",
  "drawer.model.placeholder": "选择或输入模型 ID",
  "drawer.model.effort": "思考深度",

  "drawer.section.harness": "执行引擎与本机就绪态",
  "drawer.harness.ready": "本机已就绪",
  "drawer.harness.unavailable": "本机未检测到",
  "drawer.harness.serverBuiltin": "服务端内置，免安装",
  "drawer.engine.zeroclaw": "ZeroClaw（推荐）",
  "drawer.engine.claude": "Claude Code",
  "drawer.engine.codex": "Codex",
  "drawer.engine.pi": "Pi",
  "drawer.engine.react": "轻量 ReAct",
  "drawer.engine.acp": "ACP 协议引擎",
  "drawer.engine.pty": "本地终端 PTY",

  "drawer.section.rbac": "插件权限矩阵（RBAC）",
  "drawer.rbac.read": "只读",
  "drawer.rbac.write": "读写",
  "drawer.rbac.admin": "管理",
  "drawer.rbac.hitl": "需人工审批",
  "drawer.rbac.role": "最低角色",
  "drawer.rbac.testTitle": "权限试算",
  "drawer.rbac.testPlugin": "目标插件",
  "drawer.rbac.testCapability": "请求动作",
  "drawer.rbac.testRun": "立即试算",
  "drawer.rbac.testAllowed": "允许执行",
  "drawer.rbac.testDenied": "已拦截",
  "drawer.rbac.testHitl": "需经人工审批后执行",

  "drawer.section.skills": "已挂载技能（SKILL.md）",
  "drawer.skills.empty": "当前空间暂无可用 SKILL.md 技能",
  "drawer.skills.count": "共 {count} 项空间技能",

  "drawer.section.danger": "危险操作",
  "drawer.danger.deleteBot": "移除该 AI 同事",
  "drawer.danger.deleteBotDesc": "移除后将停止其值班触发器，历史对话记录仍可留存。",
  "drawer.danger.deleteThread": "删除当前群聊",
  "drawer.danger.deleteThreadDesc": "删除后无法恢复该群聊及消息列表。",

  // Triggers & Cron
  "triggers.title": "自主值班与触发器",
  "triggers.new": "新建触发器",
  "triggers.empty": "暂未配置定时或事件值班任务",
  "triggers.kind.cron": "定时值班",
  "triggers.kind.event": "事件响应",
  "triggers.kind.manual": "手动试跑",
  "triggers.cronLabel": "Cron 表达式（5 段）",
  "triggers.cronUtcHint": "服务端按 UTC 时区调度，以下预览已自动换算为您本机时区。",
  "triggers.nextRunsTitle": "未来触发时间预览",
  "triggers.cronInvalid": "请输入合法的 5 段 Cron 表达式（分 时 日 月 周）",
  "triggers.eventLabel": "监听事件类型",
  "triggers.eventVarHint": "可在提示词中插入 {{input_context}} 引用事件载荷",
  "triggers.threadLabel": "输出目标群聊",
  "triggers.promptLabel": "值班执行指令",
  "triggers.requireHitl": "执行前需要人工确认",
  "triggers.runNow": "立即试跑",
  "triggers.runWithContext": "带上下文试跑",
  "triggers.history": "最近执行记录",
  "triggers.status.idle": "尚未运行",
  "triggers.status.running": "运行中",
  "triggers.status.succeeded": "上次成功",
  "triggers.status.failed": "上次失败",
  "triggers.source.cron": "定时触发",
  "triggers.source.event": "事件触发",
  "triggers.source.manual": "手动试跑",

  // SopGraph editor & validation
  "sop.title": "SOP 步骤编排",
  "sop.addNode": "添加步骤",
  "sop.addWire": "添加连线",
  "sop.stepCount": "SOP · {count} 步",
  "sop.valid": "编排校验通过",
  "sop.invalid": "发现 {count} 处编排问题",
  "sop.flowRole.sequence": "顺序执行",
  "sop.flowRole.dependency": "前置依赖",
  "sop.flowRole.failure": "失败兜底",
  "sop.flowRole.switch": "条件分支",
  "sop.flowRole.trigger": "触发入口",
  "sop.err.edgesNotAllowed": "请使用 wires 字段连接节点，不要使用 edges",
  "sop.err.emptyNodes": "至少需要一个可执行步骤节点",
  "sop.err.duplicateStep": "步骤编号 {step} 重复",
  "sop.err.cycleDetected": "检测到循环依赖，涉及步骤：{steps}",
  "sop.err.isolatedNodes": "存在孤立未连接节点：{steps}",
  "sop.err.forbiddenTool": "步骤 {step} 引用了禁止在服务端运行的宿主机工具：{tool}",
  "sop.err.unauthorizedTool": "步骤 {step} 引用了当前同事未获授权的工具：{tool}",

  // Team Tasks board
  "tasks.title": "协作任务看板",
  "tasks.new": "派发新任务",
  "tasks.empty": "当前空间暂无同事间协作任务",
  "tasks.filterAll": "全部状态",
  "tasks.status.pending": "待执行",
  "tasks.status.in_progress": "进行中",
  "tasks.status.completed": "已完成",
  "tasks.status.failed": "已失败",
  "tasks.status.cancelled": "已取消",
  "tasks.assignee": "负责同事",
  "tasks.fromBot": "发起方",
  "tasks.result": "执行结果",
  "tasks.markDone": "标记完成",
  "tasks.retry": "重试任务",
  "tasks.cancel": "取消任务",

  // Message actions & stream status
  "msg.copy": "复制正文",
  "msg.copied": "已复制",
  "msg.quote": "引用回复",
  "msg.summaryBadge": "群聊总结",
  "msg.thinking": "正在思考…",
  "msg.thoughtElapsed": "已思考 {seconds}s",
  "msg.streaming": "正在回复…",
  "msg.stop": "停止生成",
  "msg.stopped": "已停止本次回复",
  "msg.queued": "排队中（{count}）",
  "msg.clearQueue": "清空队列",
  "msg.dateToday": "今天",
  "msg.dateYesterday": "昨天",
  "msg.send": "发送",
  "msg.composerPlaceholder": "输入消息，输入 @ 可指定同事或 @all 全体回复…",
  "msg.mentionAll": "@all 全体同事",

  // Confirmation modal
  "confirm.title": "请确认操作",
  "confirm.cancel": "取消",
  "confirm.confirm": "确认",
  "confirm.deleteBotTitle": "移除 AI 同事「{name}」？",
  "confirm.deleteBotBody": "移除后将立即停用其所有定时与事件触发器，此操作不可撤销。",
  "confirm.deleteThreadTitle": "删除群聊「{title}」？",
  "confirm.deleteThreadBody": "群聊内所有消息记录将被永久删除，确定继续吗？",
  "confirm.deleteTriggerTitle": "删除触发器「{name}」？",
  "confirm.deleteTriggerBody": "删除后该定时或事件值班规则将不再运行。",
} as const;

export type BotMessageKey = keyof typeof zhCN;
export type BotMessageCatalog = Record<BotMessageKey, string>;

const en: BotMessageCatalog = {
  // Roster groups & filters
  "roster.filter.all": "All",
  "roster.filter.pendingApproval": "Needs Approval",
  "roster.filter.onDuty": "On Duty",
  "roster.group.rooms": "Rooms",
  "roster.group.bots": "AI Colleagues",
  "roster.searchPlaceholder": "Search rooms or AI colleagues…",
  "roster.empty": "No matching rooms or AI colleagues",
  "roster.newBot": "Hire AI Colleague",
  "roster.newRoom": "New Room",
  "roster.onDutyBadge": "On Duty",
  "roster.pendingApprovalBadge": "Approval",
  "roster.disabledBadge": "Disabled",
  "roster.memberCount": "{count} colleagues",

  // Hire wizard
  "wizard.title": "Hire an AI Colleague",
  "wizard.subtitle": "Pick a role preset to onboard a colleague into this space in 30 seconds.",
  "wizard.presetLabel": "Role Preset",
  "wizard.nameLabel": "Display Name",
  "wizard.namePlaceholder": "e.g. Dev Buddy",
  "wizard.slugLabel": "Handle (@mention)",
  "wizard.slugPlaceholder": "e.g. dev-buddy",
  "wizard.emojiLabel": "Avatar Emoji",
  "wizard.descLabel": "Role Summary",
  "wizard.descPlaceholder": "Briefly describe what this colleague helps with",
  "wizard.promptLabel": "Persona & Instructions",
  "wizard.engineLabel": "Harness Engine",
  "wizard.modelLabel": "Model Override (Optional)",
  "wizard.advancedToggle": "Show advanced options",
  "wizard.advancedHide": "Hide advanced options",
  "wizard.recommendedCaps": "Recommended Permissions",
  "wizard.submit": "Hire Colleague",
  "wizard.creating": "Hiring…",
  "wizard.cancel": "Cancel",

  // Drawer 5 sections
  "drawer.title": "Colleague Settings & Permissions",
  "drawer.save": "Save Changes",
  "drawer.saving": "Saving…",
  "drawer.saved": "Saved settings and permissions for {name}",
  "drawer.close": "Close",

  "drawer.section.persona": "Persona & Identity",
  "drawer.persona.name": "Name",
  "drawer.persona.emoji": "Avatar Emoji",
  "drawer.persona.description": "Description",
  "drawer.persona.systemPrompt": "System Prompt",
  "drawer.persona.enabled": "Enable this AI colleague",

  "drawer.section.model": "Model & Reasoning",
  "drawer.model.auto": "Use space default model",
  "drawer.model.placeholder": "Select or enter a model ID",
  "drawer.model.effort": "Reasoning Effort",

  "drawer.section.harness": "Harness & Local Readiness",
  "drawer.harness.ready": "Ready locally",
  "drawer.harness.unavailable": "Not detected locally",
  "drawer.harness.serverBuiltin": "Built into server, zero setup",
  "drawer.engine.zeroclaw": "ZeroClaw (Recommended)",
  "drawer.engine.claude": "Claude Code",
  "drawer.engine.codex": "Codex",
  "drawer.engine.pi": "Pi",
  "drawer.engine.react": "Lightweight ReAct",
  "drawer.engine.acp": "ACP Harness",
  "drawer.engine.pty": "Local PTY",

  "drawer.section.rbac": "Plugin Permissions (RBAC)",
  "drawer.rbac.read": "Read",
  "drawer.rbac.write": "Write",
  "drawer.rbac.admin": "Admin",
  "drawer.rbac.hitl": "Require approval",
  "drawer.rbac.role": "Min Role",
  "drawer.rbac.testTitle": "Access Dry-Run",
  "drawer.rbac.testPlugin": "Plugin",
  "drawer.rbac.testCapability": "Capability",
  "drawer.rbac.testRun": "Evaluate",
  "drawer.rbac.testAllowed": "Allowed",
  "drawer.rbac.testDenied": "Denied",
  "drawer.rbac.testHitl": "Allowed with human approval",

  "drawer.section.skills": "Mounted Skills (SKILL.md)",
  "drawer.skills.empty": "No SKILL.md skills available in this space",
  "drawer.skills.count": "{count} space skills",

  "drawer.section.danger": "Danger Zone",
  "drawer.danger.deleteBot": "Remove AI Colleague",
  "drawer.danger.deleteBotDesc": "Stops all duty triggers for this colleague. Past messages remain.",
  "drawer.danger.deleteThread": "Delete Current Room",
  "drawer.danger.deleteThreadDesc": "Permanently deletes this room and its message history.",

  // Triggers & Cron
  "triggers.title": "Autonomous Duty Triggers",
  "triggers.new": "New Trigger",
  "triggers.empty": "No scheduled or event triggers configured yet",
  "triggers.kind.cron": "Scheduled",
  "triggers.kind.event": "Event",
  "triggers.kind.manual": "Manual",
  "triggers.cronLabel": "Cron Expression (5-field)",
  "triggers.cronUtcHint": "Schedules run in UTC on the server; preview times below are converted to your local timezone.",
  "triggers.nextRunsTitle": "Upcoming Runs",
  "triggers.cronInvalid": "Enter a valid 5-field Cron expression (min hour dom month dow)",
  "triggers.eventLabel": "Domain Event",
  "triggers.eventVarHint": "Use {{input_context}} in the prompt to inject the event payload",
  "triggers.threadLabel": "Target Room",
  "triggers.promptLabel": "Duty Prompt",
  "triggers.requireHitl": "Require human approval before running",
  "triggers.runNow": "Run Now",
  "triggers.runWithContext": "Run with Context",
  "triggers.history": "Recent Runs",
  "triggers.status.idle": "Never run",
  "triggers.status.running": "Running",
  "triggers.status.succeeded": "Succeeded",
  "triggers.status.failed": "Failed",
  "triggers.source.cron": "Scheduled",
  "triggers.source.event": "Event",
  "triggers.source.manual": "Manual Run",

  // SopGraph editor & validation
  "sop.title": "SOP Workflow Graph",
  "sop.addNode": "Add Step",
  "sop.addWire": "Add Wire",
  "sop.stepCount": "SOP · {count} steps",
  "sop.valid": "Workflow graph is valid",
  "sop.invalid": "{count} validation issue(s) found",
  "sop.flowRole.sequence": "Sequence",
  "sop.flowRole.dependency": "Dependency",
  "sop.flowRole.failure": "On Failure",
  "sop.flowRole.switch": "Branch",
  "sop.flowRole.trigger": "Trigger Entry",
  "sop.err.edgesNotAllowed": "Use 'wires' instead of 'edges' to connect SOP nodes",
  "sop.err.emptyNodes": "At least one executable step node is required",
  "sop.err.duplicateStep": "Duplicate step ID {step}",
  "sop.err.cycleDetected": "Cycle detected involving step(s): {steps}",
  "sop.err.isolatedNodes": "Isolated or disconnected node(s): {steps}",
  "sop.err.forbiddenTool": "Step {step} references forbidden host/shell tool: {tool}",
  "sop.err.unauthorizedTool": "Step {step} references unauthorized tool: {tool}",

  // Team Tasks board
  "tasks.title": "Team Tasks",
  "tasks.new": "Delegate Task",
  "tasks.empty": "No collaborative team tasks in this space yet",
  "tasks.filterAll": "All Statuses",
  "tasks.status.pending": "Pending",
  "tasks.status.in_progress": "In Progress",
  "tasks.status.completed": "Completed",
  "tasks.status.failed": "Failed",
  "tasks.status.cancelled": "Cancelled",
  "tasks.assignee": "Assignee",
  "tasks.fromBot": "From",
  "tasks.result": "Result",
  "tasks.markDone": "Mark Completed",
  "tasks.retry": "Retry",
  "tasks.cancel": "Cancel",

  // Message actions & stream status
  "msg.copy": "Copy",
  "msg.copied": "Copied",
  "msg.quote": "Quote",
  "msg.summaryBadge": "Room Summary",
  "msg.thinking": "Thinking…",
  "msg.thoughtElapsed": "Thought for {seconds}s",
  "msg.streaming": "Replying…",
  "msg.stop": "Stop",
  "msg.stopped": "Stopped reply",
  "msg.queued": "Queued ({count})",
  "msg.clearQueue": "Clear queue",
  "msg.dateToday": "Today",
  "msg.dateYesterday": "Yesterday",
  "msg.send": "Send",
  "msg.composerPlaceholder": "Message… type @ to mention a colleague or @all",
  "msg.mentionAll": "@all Everyone",

  // Confirmation modal
  "confirm.title": "Confirm Action",
  "confirm.cancel": "Cancel",
  "confirm.confirm": "Confirm",
  "confirm.deleteBotTitle": "Remove AI colleague “{name}”?",
  "confirm.deleteBotBody": "This stops all duty triggers for this colleague and cannot be undone.",
  "confirm.deleteThreadTitle": "Delete room “{title}”?",
  "confirm.deleteThreadBody": "All messages in this room will be permanently deleted.",
  "confirm.deleteTriggerTitle": "Delete trigger “{name}”?",
  "confirm.deleteTriggerBody": "This scheduled or event trigger will stop running.",
};

const BOT_CATALOGS: Record<LocaleId, BotMessageCatalog> = {
  "zh-CN": zhCN,
  en,
};

function interpolate(template: string, params?: BotMessageParams): string {
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (_, k: string) =>
    Object.prototype.hasOwnProperty.call(params, k) ? String(params[k]) : `{${k}}`,
  );
}

/** Look up a localized Bots workbench string for a specific locale. */
export function btForLocale(
  locale: LocaleId,
  key: BotMessageKey,
  params?: BotMessageParams,
): string {
  const template =
    BOT_CATALOGS[locale]?.[key] ??
    BOT_CATALOGS.en[key] ??
    BOT_CATALOGS["zh-CN"][key] ??
    key;
  return interpolate(template, params);
}

/** Reactive translation helper for the AI Colleagues (`BotsView`) workbench. */
export function bt(key: BotMessageKey, params?: BotMessageParams): string {
  return btForLocale(resolvedLocale(), key, params);
}
