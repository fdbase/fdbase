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
  "settings.general.languageDesc": "切换桌面端界面与菜单语言，立即生效",
  "settings.general.menuBarIcon": "显示菜单栏图标",
  "settings.general.menuBarIconDesc": "在 macOS 顶部菜单栏常驻快捷入口",
  "settings.general.networkDesc": "配置受信任的 HTTP/HTTPS 代理、绕过规则与企业自签 CA 证书",
  "settings.appearance.themeDesc": "跟随系统自动切换浅色或深色主题",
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
  "settings.general.languageDesc": "Switch desktop interface and menu language immediately",
  "settings.general.menuBarIcon": "Show menu bar icon",
  "settings.general.menuBarIconDesc": "Keep quick-access icon visible in macOS menu bar",
  "settings.general.networkDesc": "Configure trusted HTTP/HTTPS proxy, bypass rules, and custom CA certificates",
  "settings.appearance.themeDesc": "Match system theme automatically or choose light/dark",
  "settings.models.tab.providers": "Providers & Keys",
  "settings.models.tab.roles": "Model Roles",
  "settings.models.tab.fallback": "Fallback Chain",
  "settings.models.tab.discovery": "Local Discovery",
};
