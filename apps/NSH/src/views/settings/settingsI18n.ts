/**
 * settingsI18n — Self-contained bilingual (zh-CN / en) dictionary for Settings Hub upgrades.
 * Reads `resolvedLocale()` reactively without modifying shared `lib/i18n/locales/*.ts`.
 */
import { resolvedLocale } from "../../lib/i18n";

type BilingualEntry = { zh: string; en: string };

const DICT = {
  // ZC-30: 3-Layer Scope Navigation & Header
  "scope.group.instance": { zh: "当前实例", en: "Current Instance" },
  "scope.group.edge": { zh: "本机 Edge", en: "Local Edge" },
  "scope.group.prefs": { zh: "应用偏好", en: "App Preferences" },
  "scope.nav.harness": { zh: "本地引擎与 Harness", en: "Local Harness" },
  "scope.portablePg": { zh: "便携 PG17", en: "Portable PG17" },
  "scope.enterpriseServer": { zh: "企业实例", en: "Enterprise Server" },
  "scope.adminWritable": { zh: "管理员可写", en: "Admin Writable" },
  "scope.memberReadOnly": { zh: "成员只读", en: "Member Read-only" },
  "scope.switchServer": { zh: "切换实例", en: "Switch Instance" },
  "scope.memberGuide": {
    zh: "当前为成员只读权限，可浏览配置与测速；个人引擎可在「本机 Edge」配置。",
    en: "Member read-only mode: you can browse and benchmark; configure personal engines under Local Edge.",
  },
  "scope.goLocalHarness": { zh: "前往本机引擎", en: "Open Local Harness" },
  "scope.policyLockedTitle": { zh: "企业策略锁定", en: "Enterprise Policy Lock" },
  "scope.policyLockedCli": {
    zh: "当前企业服务器策略已禁用本机 CLI 引擎（allowLocalCli: false）。",
    en: "Current enterprise server policy disables local CLI engines (allowLocalCli: false).",
  },
  "scope.policyLockedLlm": {
    zh: "当前企业服务器策略已禁用本机 LLM 桥接（allowLocalLlm: false）。",
    en: "Current enterprise server policy disables local LLM bridge (allowLocalLlm: false).",
  },
  "scope.policyLockedCompute": {
    zh: "当前企业服务器策略已禁用本机算力节点（allowComputeNode: false），已禁止绑定与启用。",
    en: "Current enterprise server policy disables local compute nodes (allowComputeNode: false). Binding and enabling are locked.",
  },

  // ZC-27: Global Settings Fuzzy Search
  "search.placeholder": { zh: "搜索设置... (⌘/)", en: "Search settings... (⌘/)" },
  "search.empty": { zh: "未找到匹配的设置项", en: "No matching settings found" },
  "search.clear": { zh: "清空搜索", en: "Clear search" },

  // ZC-10: Providers Smart Assist, Batch Speed Test, Redacted Diag, Clone
  "providers.batchTest": { zh: "批量测速", en: "Batch Test" },
  "providers.batchTesting": { zh: "测速中...", en: "Testing..." },
  "providers.batchStop": { zh: "停止测速", en: "Stop" },
  "providers.ttftBadge": { zh: "TTFT {ms} ms", en: "TTFT {ms} ms" },
  "providers.copyRedactedDiag": { zh: "复制脱敏诊断", en: "Copy Redacted Diag" },
  "providers.copiedDiag": { zh: "已复制脱敏诊断（已擦除密钥）", en: "Redacted diagnostic copied (keys stripped)" },
  "providers.clone": { zh: "克隆", en: "Clone" },
  "providers.clonedToast": { zh: "已安全克隆供应商「{name}」", en: "Safely cloned provider \"{name}\"" },
  "providers.cloneFailed": { zh: "克隆供应商失败", en: "Failed to clone provider" },
  "providers.override": { zh: "覆写", en: "Override" },
  "providers.disableCascadeHint": {
    zh: "停用后将保留 Vault 密钥与模型覆写；默认供应商停用时会自动回退至其他可用供应商。",
    en: "Disabling preserves Vault secrets and overrides; disabling the default provider falls back to another active provider.",
  },
  "providers.smartStripNotice": {
    zh: "已自动剥离尾路径 {suffix}",
    en: "Auto-stripped trailing path {suffix}",
  },
  "providers.restoreOriginalUrl": { zh: "还原原址", en: "Restore URL" },
  "providers.endpointPreview": { zh: "实际请求预览：{url}", en: "Resolved endpoint: {url}" },
  "providers.keySanitizedNotice": {
    zh: "已本地清洗 Bearer 前缀或换行符（零外发）",
    en: "Sanitized Bearer prefix / newlines locally (zero egress)",
  },
  "providers.keyMismatchNotice": {
    zh: "检测到密钥前缀疑似 {expected}，当前协议为 {current}",
    en: "Key prefix looks like {expected}, but current protocol is {current}",
  },
  "providers.applySuggestedKind": { zh: "切换为 {kind}", en: "Switch to {kind}" },
  "providers.fetchModels": { zh: "拉取模型", en: "Fetch Models" },
  "providers.fetchingModels": { zh: "拉取中...", en: "Fetching..." },
  "providers.fetchedModelsToast": { zh: "已拉取 {count} 个可用模型", en: "Fetched {count} models" },
  "providers.fetchModelsFailed": { zh: "拉取模型列表失败", en: "Failed to fetch models" },
  "providers.advancedToggleShow": { zh: "展开高阶选项", en: "Show Advanced" },
  "providers.advancedToggleHide": { zh: "收起高阶选项", en: "Hide Advanced" },

  // ZC-20: Model Override Dialog
  "override.title": { zh: "单模型能力覆写与高阶注入", en: "Model Capability Override & Injection" },
  "override.selectModel": { zh: "目标模型", en: "Target Model" },
  "override.displayName": { zh: "自定义显示名", en: "Display Name Override" },
  "override.contextWindow": { zh: "上下文窗口 (Tokens)", en: "Context Window (Tokens)" },
  "override.capThinking": { zh: "启用推理 / Thinking", en: "Enable Thinking" },
  "override.capVision": { zh: "启用多模态视觉", en: "Enable Vision" },
  "override.capTools": { zh: "启用工具调用", en: "Enable Tool Use" },
  "override.capDisabled": { zh: "在对话模型列表隐藏此模型", en: "Hide Model from Chat Picker" },
  "override.advancedSection": { zh: "高阶参数（Effort / Headers / extra_body）", en: "Advanced (Effort / Headers / extra_body)" },
  "override.defaultEffort": { zh: "默认推理强度", en: "Default Effort" },
  "override.extraHeaders": { zh: "Provider 自定义 Headers (JSON)", en: "Provider Custom Headers (JSON)" },
  "override.extraBody": { zh: "模型 extra_body Merge Patch (JSON)", en: "Model extra_body Merge Patch (JSON)" },
  "override.resetDefaults": { zh: "恢复默认", en: "Reset Defaults" },
  "override.save": { zh: "保存覆写", en: "Save Override" },
  "override.savedToast": { zh: "已保存模型覆写配置", en: "Model override saved" },
  "override.errInvalidJson": { zh: "{field} 不是合法的 JSON 对象", en: "{field} must be a valid JSON object" },
  "override.errForbiddenHeader": {
    zh: "自定义 Headers 禁止覆写安全头：{header}",
    en: "Custom headers cannot override protected header: {header}",
  },
  "override.errForbiddenBodyKey": {
    zh: "extra_body 禁止覆写受保护字段：{key}",
    en: "extra_body cannot override protected key: {key}",
  },
  "override.badgeOverridden": { zh: "已覆写", en: "Overridden" },

  // ZC-22: Model Roles, Fallback Clear Cooldown, Usage By-Day/By-Provider
  "roles.section": { zh: "按角色分派模型", en: "Model Role Assignment" },
  "roles.default_chat": { zh: "默认对话 (default_chat)", en: "Default Chat (default_chat)" },
  "roles.fast_auxiliary": { zh: "快速辅助 (fast_auxiliary)", en: "Fast Auxiliary (fast_auxiliary)" },
  "roles.compaction": { zh: "上下文压缩 (compaction)", en: "Context Compaction (compaction)" },
  "roles.subagent": { zh: "子智能体 (subagent)", en: "Subagent (subagent)" },
  "roles.followDefault": { zh: "跟随默认策略", en: "Follow Default Policy" },
  "roles.savedToast": { zh: "已更新模型角色分派", en: "Model role assignment updated" },
  "fallback.clearCooldown": { zh: "清除冷却", en: "Clear Cooldown" },
  "fallback.clearedToast": { zh: "已重置 Fallback 冷却状态", en: "Fallback cooldown cleared" },
  "usage.tabByModel": { zh: "按模型", en: "By Model" },
  "usage.tabByProvider": { zh: "按供应商", en: "By Provider" },
  "usage.tabByDay": { zh: "按日趋势", en: "By Day" },

  // ZC-28: Zero-Secret Templates & Cross-Instance Copy
  "template.btn": { zh: "零密钥模板", en: "Zero-Secret Template" },
  "template.copyCrossInstance": { zh: "跨实例复制", en: "Copy Across Instances" },
  "template.title": { zh: "零密钥配置模板（fdbase-config-template.v1.json）", en: "Zero-Secret Template (fdbase-config-template.v1.json)" },
  "template.exportTab": { zh: "导出脱敏模板", en: "Export Redacted" },
  "template.importTab": { zh: "导入 Dry-Run", en: "Import Dry-Run" },
  "template.exportHint": {
    zh: "密钥字段统一占位为 {\"$secret_required\":true}，绝不解密 Vault 或包含实例 UUID。",
    en: "All secrets are replaced with {\"$secret_required\":true}; Vault is never decrypted and instance UUIDs are stripped.",
  },
  "template.copyJson": { zh: "复制模板 JSON", en: "Copy Template JSON" },
  "template.copiedToast": { zh: "已复制零密钥脱敏模板", en: "Zero-secret template copied" },
  "template.pastePlaceholder": {
    zh: "粘贴 fdbase-config-template.v1.json 内容进行 Dry-Run 冲突预览...",
    en: "Paste fdbase-config-template.v1.json for Dry-Run conflict preview...",
  },
  "template.previewBtn": { zh: "预览冲突 (Dry-Run)", en: "Preview Conflicts (Dry-Run)" },
  "template.applyBtn": { zh: "执行导入", en: "Apply Import" },
  "template.strategySkip": { zh: "跳过 (默认)", en: "Skip (Default)" },
  "template.strategyMerge": { zh: "合并", en: "Merge" },
  "template.strategyOverwrite": { zh: "覆盖", en: "Overwrite" },
  "template.statusNew": { zh: "新增", en: "New" },
  "template.statusConflict": { zh: "冲突", en: "Conflict" },
  "template.importedToast": {
    zh: "模板导入完成：新增 {created}，更新 {updated}，跳过 {skipped}",
    en: "Template imported: {created} created, {updated} updated, {skipped} skipped",
  },
  "template.crossInstanceDesc": {
    zh: "选择目标实例，将当前供应商脱敏模板复制到剪贴板并快速切换实例导入。",
    en: "Pick a target instance to copy the redacted template and switch over to import.",
  },
  "template.noOtherInstances": { zh: "暂无其他可切换的实例", en: "No other instances configured" },

  // ZC-12: TrustSettingsPane In-place Level & Persistent Whitelist Rules
  "trust.changeLevel": { zh: "原地调整权限等级", en: "Update trust level" },
  "trust.levelUpdatedToast": { zh: "已更新「{name}」权限等级", en: "Updated trust level for \"{name}\"" },
  "trust.rulesSection": { zh: "持久化执行白名单规则 (permission-rules.json · 0600)", en: "Persistent Permission Whitelist (permission-rules.json · 0600)" },
  "trust.rulesEmpty": { zh: "暂无持久化的命令或 MCP 工具白名单规则。", en: "No persisted command or MCP tool whitelist rules." },
  "trust.ruleRevoke": { zh: "撤销规则", en: "Revoke" },
  "trust.ruleRevokedToast": { zh: "已撤销白名单规则「{pattern}」", en: "Revoked whitelist rule \"{pattern}\"" },
  "trust.ruleKindBash": { zh: "Shell 前缀", en: "Shell Prefix" },
  "trust.ruleKindMcp": { zh: "MCP 工具", en: "MCP Tool" },

  // ZC-13: MCP Dry-Run Import, Per-Tool Toggle, Stats, Read-Only Filter
  "mcp.importJson": { zh: "导入 MCP JSON (Dry-Run)", en: "Import MCP JSON (Dry-Run)" },
  "mcp.importTitle": { zh: "导入 mcpServers 配置（Dry-Run 冲突预览）", en: "Import mcpServers JSON (Dry-Run Preview)" },
  "mcp.importPlaceholder": {
    zh: "粘贴 {\"mcpServers\": { ... }} 配置 JSON...",
    en: "Paste {\"mcpServers\": { ... }} JSON...",
  },
  "mcp.readonlyOnly": { zh: "仅保留只读工具", en: "Keep Read-Only Only" },
  "mcp.readonlyAppliedToast": {
    zh: "已禁用 {count} 个写入/审批类工具，仅保留只读工具",
    en: "Disabled {count} write/approval tools; read-only tools kept",
  },
  "mcp.toolCallsMeta": { zh: "{calls} 次调用 · 均值 {ms} ms", en: "{calls} calls · avg {ms} ms" },
  "mcp.toolErrorsMeta": { zh: "{errors} 次失败", en: "{errors} failed" },
  "mcp.toolDisabledBadge": { zh: "已裁剪", en: "Trimmed" },

  // ZC-23: HarnessSettingsPane & Proxy/CA
  "harness.title": { zh: "本地引擎与 Harness 诊断", en: "Local Engines & Harness Diagnostics" },
  "harness.rescanBtn": { zh: "清缓存重探测", en: "Clear Cache & Rescan" },
  "harness.rescanDone": { zh: "已完成探测（{count} 个引擎）", en: "Rescan complete ({count} engines)" },
  "harness.copyFixCmd": { zh: "复制修复命令", en: "Copy Fix Command" },
  "harness.copiedFixCmd": { zh: "已复制修复命令（请手动在终端执行）", en: "Fix command copied (run manually in terminal)" },
  "harness.status.ready": { zh: "就绪", en: "Ready" },
  "harness.status.outdated": { zh: "版本过旧", en: "Outdated" },
  "harness.status.auth_missing": { zh: "缺少凭据 (BYOK)", en: "Missing Auth (BYOK)" },
  "harness.status.not_installed": { zh: "未安装", en: "Not Installed" },
  "harness.byokNotice": {
    zh: "Claude Code 采用 BYOK 合规模式：需配置 ANTHROPIC_API_KEY，不复用浏览器 OAuth 凭据。",
    en: "Claude Code runs in BYOK compliance mode: configure ANTHROPIC_API_KEY (browser OAuth is not reused).",
  },
  "harness.memorySection": { zh: "Harness 自有记忆隔离策略", en: "Harness Own-Memory Isolation" },
  "harness.memory.FdbaseManaged": { zh: "FDBase 托管 (推荐)", en: "FDBase Managed" },
  "harness.memory.HarnessOwn": { zh: "仅 Harness 自有记忆", en: "Harness Own" },
  "harness.memory.BothWarned": { zh: "双源并存（存在冲突风险）", en: "Both (Conflict Risk)" },
  "harness.sharedRiskTitle": { zh: "自有记忆双源冲突风险提示", en: "Dual-Source Memory Risk Warning" },
  "harness.sharedRiskDesc": {
    zh: "FDBase 绝不篡改您的 $HOME 目录；启用自有记忆可能与 Space MemoryHub 产生双源规则冲突或重复召回。",
    en: "FDBase never mutates your $HOME directory; enabling harness own memory may cause dual-source conflicts with Space MemoryHub.",
  },
  "proxy.sectionTitle": { zh: "受信任网络代理与自定义 CA（0600）", en: "Trusted Network Proxy & Custom CA (0600)" },
  "proxy.expand": { zh: "展开配置", en: "Configure" },
  "proxy.collapse": { zh: "收起", en: "Collapse" },
  "proxy.httpProxy": { zh: "HTTP / HTTPS 代理地址", en: "HTTP / HTTPS Proxy URL" },
  "proxy.noProxy": { zh: "直连白名单 (NO_PROXY)", en: "Bypass List (NO_PROXY)" },
  "proxy.caCertPath": { zh: "自定义根证书 PEM 路径", en: "Custom CA Cert PEM Path" },
  "proxy.securityNote": {
    zh: "仅由 edge-core 从 0600 配置文件向 TLS 与子进程安全注入；外部 runStart.env 传入的代理变量仍 100% 拦截。",
    en: "Injected exclusively by edge-core from 0600 config into TLS and child processes; external runStart.env proxy vars remain 100% blocked.",
  },
  "proxy.savedToast": { zh: "已保存受信任代理与 CA 配置", en: "Trusted proxy & CA settings saved" },

  // ZC-22: Diagnostics Air-gap, Crash Reports, Install ID Reset
  "diag.offlineMode": { zh: "气隙离线模式 (offline_mode)", en: "Air-Gap Offline Mode (offline_mode)" },
  "diag.offlineModeHint": { zh: "开启后禁止遥测、崩溃上报与检查更新出站请求。", en: "Blocks all outbound telemetry, crash uploads, and update checks." },
  "diag.crashReporting": { zh: "脱敏崩溃报告", en: "Redacted Crash Reporting" },
  "diag.telemetryToggle": { zh: "匿名使用遥测", en: "Anonymous Telemetry" },
  "diag.installId": { zh: "匿名安装标识 (install_id)", en: "Anonymous Install ID (install_id)" },
  "diag.resetInstallId": { zh: "重置 ID", en: "Reset ID" },
  "diag.resetInstallIdTitle": { zh: "重置匿名安装标识？", en: "Reset Anonymous Install ID?" },
  "diag.resetInstallIdDesc": {
    zh: "将生成新的随机 install_id，与历史诊断记录解除关联。",
    en: "Generates a new random install_id, unlinking future diagnostics from prior records.",
  },
  "diag.resetInstallIdDone": { zh: "已重置匿名安装标识", en: "Install ID reset" },
  "diag.pendingCrashes": { zh: "待处理脱敏崩溃报告", en: "Pending Redacted Crash Reports" },
  "diag.submitCrash": { zh: "脱敏提交", en: "Submit Redacted" },
  "diag.dismissCrash": { zh: "忽略", en: "Dismiss" },
  "diag.crashSubmitted": { zh: "已提交脱敏崩溃报告", en: "Redacted crash report submitted" },
  "diag.prefsUpdated": { zh: "已更新诊断偏好设置", en: "Diagnostics preferences updated" },
} as const satisfies Record<string, BilingualEntry>;

export type SettingsCopyKey = keyof typeof DICT;

export function st(
  key: SettingsCopyKey,
  params?: Record<string, string | number>,
): string {
  const entry = DICT[key];
  let text: string = resolvedLocale() === "en" ? entry.en : entry.zh;
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      text = text.replace(new RegExp(`\\{${k}\\}`, "g"), String(v));
    }
  }
  return text;
}
