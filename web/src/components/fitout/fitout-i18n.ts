export type FitoutLocale = "en" | "zh-CN";

const en = {
  // Tab & Header
  "fitout.tab.title": "Fit-Out Center",
  "fitout.tab.subtitle":
    "Install signed turnkey packages, inspect dry-run diffs, manage release rollbacks, and protect tenant customizations.",
  "fitout.action.import": "Import .fdbpkg",
  "fitout.action.hideImport": "Hide Import",
  "fitout.action.refresh": "Refresh",
  "fitout.action.close": "Close",
  "fitout.action.cancel": "Cancel",

  // L0 Installed Cards
  "fitout.installed.title": "Installed Fit-Out Packages",
  "fitout.installed.count": "{{count}} installed",
  "fitout.installed.emptyTitle": "No Fit-Out packages installed",
  "fitout.installed.emptyDesc":
    "Import a signed .fdbpkg archive to provision domain starter tables, workflows, skills, and defaults without modifying the core runtime.",
  "fitout.installed.emptyAction": "Import .fdbpkg Package",
  "fitout.card.version": "Version {{version}}",
  "fitout.card.isolation.shared": "Shared RLS",
  "fitout.card.isolation.schema": "Isolated Schema",
  "fitout.card.overlay.active": "Overlay Active · {{count}} keys",
  "fitout.card.overlay.clean": "Clean Defaults",
  "fitout.card.updatedAt": "Updated {{time}}",
  "fitout.card.inspect": "Inspect",
  "fitout.card.selected": "Selected",

  // Import & Dry-Run Panel
  "fitout.import.title": "Import .fdbpkg Package",
  "fitout.import.hint":
    "Always run a dry-run preview first to verify signatures and check Layer 5 tenant overlay impact before applying.",
  "fitout.import.dropHint": ".fdbpkg archive · max 11 MB",
  "fitout.import.tooLarge": "Archive exceeds the 11 MB raw size limit (16 MB encoded request cap).",
  "fitout.import.spaceLabel": "Overlay Conflict Scope",
  "fitout.import.spaceOrgDefault": "Organization-wide (default)",
  "fitout.import.requireSig": "Require trusted signature",
  "fitout.import.requireSigDesc":
    "Reject unsigned packages or packages not signed by the server trust root.",
  "fitout.import.provisionSchema": "Provision isolated schema",
  "fitout.import.provisionSchemaDesc":
    "Create a dedicated database schema and least-privilege role for this package.",
  "fitout.import.pubkeyLabel": "Ed25519 public key (Base64, optional)",
  "fitout.import.pubkeyPlaceholder": "Optional override when server trust root is unset",
  "fitout.import.advancedOptions": "Verification & advanced options",
  "fitout.import.dryRunBtn": "Dry-Run Preview",
  "fitout.import.applyBtn": "Apply Fit-Out Package",
  "fitout.import.clearBtn": "Clear Preview",
  "fitout.import.readFailed": "Unable to read the selected archive file.",
  "fitout.import.previewFailed": "Dry-run preview failed.",
  "fitout.import.applyFailed": "Failed to apply Fit-Out package.",
  "fitout.import.applySuccess": "{{name}} ({{version}}) applied successfully.",

  // Plan Preview
  "fitout.plan.title": "Dry-Run Transition Plan",
  "fitout.plan.action.install": "Install",
  "fitout.plan.action.upgrade": "Upgrade",
  "fitout.plan.action.downgrade": "Downgrade",
  "fitout.plan.action.reinstall": "Reinstall",
  "fitout.plan.action.rollback": "Rollback",
  "fitout.plan.action.uninstall": "Uninstall",
  "fitout.plan.action.noop": "No Changes",
  "fitout.plan.sig.verified": "Signature Verified",
  "fitout.plan.sig.unverified": "Unverified Signature",
  "fitout.plan.preservedTitle": "Preserved by Tenant Overlay",
  "fitout.plan.preservedHint":
    "These customized keys remain untouched during install, upgrade, or rollback.",
  "fitout.plan.conflictTitle": "Conflicting with Tenant Overlay",
  "fitout.plan.cautionReview": "Review downgrade or removed default keys before applying.",
  "fitout.plan.conflictHint":
    "Incoming package defaults changed under these keys. Your tenant overrides stay active; review or reset after applying if you want the new defaults.",
  "fitout.plan.addedTitle": "Added Default Keys",
  "fitout.plan.updatedTitle": "Changed Default Keys",
  "fitout.plan.removedTitle": "Removed Default Keys",
  "fitout.plan.noDefaultDiff": "No Layer 2 default key changes detected.",
  "fitout.plan.assetsTitle": "Declarative Starter Assets",
  "fitout.plan.assetsEmpty": "No bundled starter assets declared.",
  "fitout.plan.asset.spaces": "Spaces",
  "fitout.plan.asset.tables": "Tables",
  "fitout.plan.asset.workflows": "Workflows",
  "fitout.plan.asset.skills": "Skills",
  "fitout.plan.asset.toneBlocks": "UI Views",
  "fitout.plan.asset.brand": "Brand Kit",
  "fitout.plan.l2Label": "Package digest, isolation & raw manifest",
  "fitout.plan.sha256": "Archive SHA-256",
  "fitout.plan.keyId": "Signing Key ID",
  "fitout.plan.isolation": "Storage Isolation",
  "fitout.plan.rawManifest": "Raw fitout.json Manifest",

  // Detail Tabs
  "fitout.detail.overlayTab": "Tenant Overlay & Config",
  "fitout.detail.releasesTab": "Release History",

  // Release Timeline & Rollback
  "fitout.releases.title": "Release History",
  "fitout.releases.empty": "No release history recorded for this package yet.",
  "fitout.releases.revision": "Rev #{{rev}}",
  "fitout.releases.current": "Current",
  "fitout.releases.actor": "By {{actor}}",
  "fitout.releases.rollbackBtn": "Rollback",
  "fitout.releases.rollbackTitle": "Rollback to Revision #{{rev}} ({{version}})?",
  "fitout.releases.rollbackMessage":
    "This restores the Layer 2 defaults from Revision #{{rev}}. Your Layer 5 Tenant Overlays are 100% preserved and no business tables or records will be dropped.",
  "fitout.releases.rollbackConfirm": "Confirm Rollback",
  "fitout.releases.rollbackSuccess": "Rolled back {{slug}} to revision #{{rev}} ({{version}}).",
  "fitout.releases.rollbackFailed": "Rollback failed.",
  "fitout.releases.loadFailed": "Failed to load release history.",
  "fitout.releases.l2Label": "Release digest & manifest snapshot",

  // Overlay Inspector & Uninstall
  "fitout.overlay.title": "Layer 5 Tenant Overlay",
  "fitout.overlay.hint":
    "Tenant overlays sit on top of Fit-Out defaults and are never overwritten by package upgrades or rollbacks.",
  "fitout.overlay.scopeLabel": "Scope",
  "fitout.overlay.overriddenKeys": "Overridden Keys",
  "fitout.overlay.noOverrides": "Using clean Fit-Out defaults (no active tenant overrides).",
  "fitout.overlay.patchLabel": "Quick JSON Merge Patch",
  "fitout.overlay.patchHint":
    'Enter a valid JSON object (RFC 7396). Set a key to null to remove an inherited default, e.g. {"theme":{"density":"compact"}}.',
  "fitout.overlay.applyPatch": "Apply Patch",
  "fitout.overlay.invalidJson": "Please enter a valid JSON object (must be {...}).",
  "fitout.overlay.patchSuccess": "Tenant overlay updated.",
  "fitout.overlay.patchFailed": "Failed to update tenant overlay.",
  "fitout.overlay.resetBtn": "Reset to Fit-Out Defaults",
  "fitout.overlay.resetTitle": "Reset Tenant Overlay to Defaults?",
  "fitout.overlay.resetMessage":
    "This deletes your Layer 5 Tenant Overlay for {{slug}} in the selected scope and reverts immediately to the installed Fit-Out defaults.",
  "fitout.overlay.resetConfirm": "Reset to Defaults",
  "fitout.overlay.resetSuccess": "Tenant overlay reset to Fit-Out defaults.",
  "fitout.overlay.resetFailed": "Failed to reset tenant overlay.",
  "fitout.overlay.l2Label": "Effective config & bundle defaults JSON",
  "fitout.overlay.effectiveJson": "Effective Merged Configuration",
  "fitout.overlay.bundleDefaultsJson": "Layer 2 Bundle Defaults",
  "fitout.overlay.loadFailed": "Failed to load effective configuration.",

  // Uninstall
  "fitout.uninstall.sectionTitle": "Danger Zone",
  "fitout.uninstall.desc":
    "Uninstalling detaches this Fit-Out package from active routing. Isolated schemas and business tables are never dropped automatically.",
  "fitout.uninstall.btn": "Uninstall Fit-Out",
  "fitout.uninstall.title": "Uninstall {{name}}?",
  "fitout.uninstall.message":
    "This removes the active Fit-Out bundle ({{slug}}). Existing business data and schemas remain intact.",
  "fitout.uninstall.purgeCheckbox": "Also purge my org's Tenant Overlays",
  "fitout.uninstall.purgeDesc":
    "Leave unchecked to keep your Layer 5 customizations so they automatically resume if you reinstall later.",
  "fitout.uninstall.confirm": "Confirm Uninstall",
  "fitout.uninstall.success": "Uninstalled {{slug}}.",
  "fitout.uninstall.failed": "Failed to uninstall Fit-Out package.",
} as const;

export type FitoutI18nKey = keyof typeof en;

const zhCN: Record<FitoutI18nKey, string> = {
  // Tab & Header
  "fitout.tab.title": "精装中心",
  "fitout.tab.subtitle": "导入签名精装包、预演差异、管理版本回滚，并保护客户软装配置不被覆盖。",
  "fitout.action.import": "导入 .fdbpkg",
  "fitout.action.hideImport": "收起导入",
  "fitout.action.refresh": "刷新",
  "fitout.action.close": "关闭",
  "fitout.action.cancel": "取消",

  // L0 Installed Cards
  "fitout.installed.title": "已安装的精装包",
  "fitout.installed.count": "已安装 {{count}} 个",
  "fitout.installed.emptyTitle": "暂未安装精装包",
  "fitout.installed.emptyDesc":
    "导入经签名的 .fdbpkg 精装交付包，即可在不修改底座运行时的前提下启用行业多维表、工作流、技能与默认配置。",
  "fitout.installed.emptyAction": "导入 .fdbpkg 精装包",
  "fitout.card.version": "版本 {{version}}",
  "fitout.card.isolation.shared": "共享 RLS",
  "fitout.card.isolation.schema": "独立 Schema",
  "fitout.card.overlay.active": "软装生效 · {{count}} 项",
  "fitout.card.overlay.clean": "默认配置",
  "fitout.card.updatedAt": "更新于 {{time}}",
  "fitout.card.inspect": "查看详情",
  "fitout.card.selected": "当前选中",

  // Import & Dry-Run Panel
  "fitout.import.title": "导入 .fdbpkg 精装包",
  "fitout.import.hint": "建议先执行 Dry-Run 差异预演，核验签名并确认对客户软装层的影响后再应用。",
  "fitout.import.dropHint": ".fdbpkg 归档文件 · 最大 11 MB",
  "fitout.import.tooLarge": "归档文件超过 11 MB 原始体积上限（编码后受 16 MB 请求限制）。",
  "fitout.import.spaceLabel": "软装冲突检查范围",
  "fitout.import.spaceOrgDefault": "全组织默认",
  "fitout.import.requireSig": "强制校验可信签名",
  "fitout.import.requireSigDesc": "拒绝未签名或未经服务端受信任公钥签发的精装包。",
  "fitout.import.provisionSchema": "创建独立数据 Schema",
  "fitout.import.provisionSchemaDesc": "为该精装包分配独立数据库 Schema 与最小权限角色。",
  "fitout.import.pubkeyLabel": "Ed25519 公钥（Base64，可选）",
  "fitout.import.pubkeyPlaceholder": "当服务端未预设受信任公钥时可选填",
  "fitout.import.advancedOptions": "验签与高级选项",
  "fitout.import.dryRunBtn": "Dry-Run 预演",
  "fitout.import.applyBtn": "确认应用精装包",
  "fitout.import.clearBtn": "清除预演",
  "fitout.import.readFailed": "无法读取所选精装包文件。",
  "fitout.import.previewFailed": "Dry-Run 差异预演失败。",
  "fitout.import.applyFailed": "应用精装包失败。",
  "fitout.import.applySuccess": "已成功应用 {{name}}（{{version}}）。",

  // Plan Preview
  "fitout.plan.title": "Dry-Run 变更预演",
  "fitout.plan.action.install": "首次安装",
  "fitout.plan.action.upgrade": "平滑升级",
  "fitout.plan.action.downgrade": "版本降级",
  "fitout.plan.action.reinstall": "重新安装",
  "fitout.plan.action.rollback": "版本回滚",
  "fitout.plan.action.uninstall": "卸载",
  "fitout.plan.action.noop": "无变更",
  "fitout.plan.sig.verified": "签名已验证",
  "fitout.plan.sig.unverified": "未验证签名",
  "fitout.plan.preservedTitle": "客户软装已保护",
  "fitout.plan.preservedHint": "以下客户自定义配置键在安装、升级或回滚期间均会原样保留。",
  "fitout.plan.conflictTitle": "与客户软装存在重叠",
  "fitout.plan.cautionReview": "应用前请核对版本降级或移除的默认键。",
  "fitout.plan.conflictHint":
    "新版精装包修改了以下键的默认值，但您的客户软装覆盖将继续优先保留；如需采用新默认值，可在应用后按需重置。",
  "fitout.plan.addedTitle": "新增默认配置键",
  "fitout.plan.updatedTitle": "变更默认配置键",
  "fitout.plan.removedTitle": "移除默认配置键",
  "fitout.plan.noDefaultDiff": "未检测到精装包默认配置键变更。",
  "fitout.plan.assetsTitle": "声明式启动资产",
  "fitout.plan.assetsEmpty": "该精装包未声明额外的启动资产。",
  "fitout.plan.asset.spaces": "工作空间",
  "fitout.plan.asset.tables": "多维表",
  "fitout.plan.asset.workflows": "工作流",
  "fitout.plan.asset.skills": "技能",
  "fitout.plan.asset.toneBlocks": "视图积木",
  "fitout.plan.asset.brand": "品牌套件",
  "fitout.plan.l2Label": "包摘要、隔离配置与原始清单",
  "fitout.plan.sha256": "归档 SHA-256",
  "fitout.plan.keyId": "签名密钥 ID",
  "fitout.plan.isolation": "存储隔离模式",
  "fitout.plan.rawManifest": "原始 fitout.json 清单",

  // Detail Tabs
  "fitout.detail.overlayTab": "客户软装与配置",
  "fitout.detail.releasesTab": "发布历史",

  // Release Timeline & Rollback
  "fitout.releases.title": "发布历史",
  "fitout.releases.empty": "该精装包暂无发布历史记录。",
  "fitout.releases.revision": "修订 #{{rev}}",
  "fitout.releases.current": "当前生效",
  "fitout.releases.actor": "操作人：{{actor}}",
  "fitout.releases.rollbackBtn": "一键回滚",
  "fitout.releases.rollbackTitle": "确认回滚至修订 #{{rev}}（{{version}}）？",
  "fitout.releases.rollbackMessage":
    "将恢复修订 #{{rev}} 的精装包默认配置。您的客户软装覆盖层将 100% 原样保留，且不会删除任何业务表或业务数据。",
  "fitout.releases.rollbackConfirm": "确认回滚",
  "fitout.releases.rollbackSuccess": "已将 {{slug}} 回滚至修订 #{{rev}}（{{version}}）。",
  "fitout.releases.rollbackFailed": "版本回滚失败。",
  "fitout.releases.loadFailed": "加载发布历史失败。",
  "fitout.releases.l2Label": "发布摘要与清单快照",

  // Overlay Inspector & Uninstall
  "fitout.overlay.title": "客户软装覆盖层（Layer 5）",
  "fitout.overlay.hint": "客户软装叠于精装包默认配置之上，任何精装包升级或回滚都不会覆盖它。",
  "fitout.overlay.scopeLabel": "生效范围",
  "fitout.overlay.overriddenKeys": "已覆盖配置键",
  "fitout.overlay.noOverrides": "当前使用精装包默认配置（暂无客户软装覆盖）。",
  "fitout.overlay.patchLabel": "快速 JSON 合并补丁",
  "fitout.overlay.patchHint":
    '输入合法 JSON 对象（RFC 7396）。将键设为 null 可移除继承的默认值，例如 {"theme":{"density":"compact"}}。',
  "fitout.overlay.applyPatch": "应用补丁",
  "fitout.overlay.invalidJson": "请输入合法的 JSON 对象（需以 { 开头并以 } 结尾）。",
  "fitout.overlay.patchSuccess": "客户软装配置已更新。",
  "fitout.overlay.patchFailed": "更新客户软装配置失败。",
  "fitout.overlay.resetBtn": "一键恢复默认",
  "fitout.overlay.resetTitle": "恢复为精装包默认配置？",
  "fitout.overlay.resetMessage":
    "此操作将清除当前范围内 {{slug}} 的客户软装覆盖层，并立即恢复为已安装精装包的默认配置。",
  "fitout.overlay.resetConfirm": "确认恢复默认",
  "fitout.overlay.resetSuccess": "已恢复为精装包默认配置。",
  "fitout.overlay.resetFailed": "恢复默认配置失败。",
  "fitout.overlay.l2Label": "生效配置与精装默认配置 JSON",
  "fitout.overlay.effectiveJson": "合并后生效配置",
  "fitout.overlay.bundleDefaultsJson": "精装包默认配置（Layer 2）",
  "fitout.overlay.loadFailed": "加载生效配置失败。",

  // Uninstall
  "fitout.uninstall.sectionTitle": "卸载精装包",
  "fitout.uninstall.desc":
    "卸载会解除精装包与活跃路由的挂载，但绝不会自动删除独立 Schema 或客户业务表数据。",
  "fitout.uninstall.btn": "卸载精装包",
  "fitout.uninstall.title": "确认卸载 {{name}}？",
  "fitout.uninstall.message":
    "将移除当前活跃的精装包（{{slug}}），既有业务数据与独立 Schema 将保持完整。",
  "fitout.uninstall.purgeCheckbox": "同时清理本组织的客户软装覆盖层",
  "fitout.uninstall.purgeDesc": "保持不勾选可保留您的定制配置，后续重新安装时将自动恢复。",
  "fitout.uninstall.confirm": "确认卸载",
  "fitout.uninstall.success": "已卸载 {{slug}}。",
  "fitout.uninstall.failed": "卸载精装包失败。",
};

export const fitoutDicts = {
  en,
  "zh-CN": zhCN,
} as const;

export function formatFitoutText(
  locale: string,
  key: FitoutI18nKey,
  vars?: Record<string, string | number>,
): string {
  const dict = locale === "zh-CN" ? zhCN : en;
  const template = dict[key] ?? en[key] ?? key;
  if (!vars) return template;
  return template.replace(/\{\{(\w+)\}\}/g, (_, name: string) => {
    const val = vars[name];
    return val === undefined ? "" : String(val);
  });
}

export function formatFitoutTimestamp(iso: string | null | undefined, isZh: boolean): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat(isZh ? "zh-CN" : "en-US", {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }).format(d);
  } catch {
    return iso.slice(0, 16).replace("T", " ");
  }
}
