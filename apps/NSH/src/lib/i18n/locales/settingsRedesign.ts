/**
 * Dedicated locale keys for the redesigned ZCode-style Settings architecture.
 * Spread into `zh-CN.ts` and `en.ts` so both catalogs stay strictly symmetrical
 * without growing legacy locale files past the file-size ratchet baseline.
 */
export const settingsRedesignZhCN = {
  "settings.backToWorkspace": "返回工作区",
  "settings.group.basic": "基础设置",
  "settings.group.agent": "Agent 能力",
  "settings.group.device": "本机与连接",
  "settings.group.system": "数据与系统",
  "settings.nav.general": "常规",
  "settings.nav.models": "模型与供应商",
  "settings.nav.engines": "本地引擎",
  "settings.nav.permissions": "权限与目录",
  "settings.scope.switchInstance": "切换实例",
  "settings.scope.localTag": "本机",
  "settings.scope.remoteTag": "远程",
  "settings.general.menuBarIcon": "显示菜单栏图标",
  "settings.models.tab.providers": "供应商与密钥",
  "settings.models.tab.roles": "角色路由",
  "settings.models.tab.fallback": "容灾切换",
  "settings.models.tab.discovery": "本地模型发现",
} as const;

export const settingsRedesignEn: Record<keyof typeof settingsRedesignZhCN, string> = {
  "settings.backToWorkspace": "Back to Workspace",
  "settings.group.basic": "General",
  "settings.group.agent": "Agent Capabilities",
  "settings.group.device": "Device & Connection",
  "settings.group.system": "Data & System",
  "settings.nav.general": "General",
  "settings.nav.models": "Models & Providers",
  "settings.nav.engines": "Local Engines",
  "settings.nav.permissions": "Permissions",
  "settings.scope.switchInstance": "Switch instance",
  "settings.scope.localTag": "Local",
  "settings.scope.remoteTag": "Remote",
  "settings.general.menuBarIcon": "Show menu bar icon",
  "settings.models.tab.providers": "Providers & Keys",
  "settings.models.tab.roles": "Model Roles",
  "settings.models.tab.fallback": "Fallback Chain",
  "settings.models.tab.discovery": "Local Discovery",
};
