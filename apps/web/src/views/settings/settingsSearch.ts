import {
  normalizeSettingsSection,
  type LiveSettingsSection,
} from '../../hooks/settings/types';

export { normalizeSettingsSection };

export type SettingsNavIconName =
  | 'SlidersHorizontal'
  | 'Palette'
  | 'Type'
  | 'Cpu'
  | 'FolderKanban'
  | 'Blocks'
  | 'Users'
  | 'KeyRound'
  | 'Globe'
  | 'DatabaseBackup'
  | 'CheckSquare'
  | 'ScrollText';

export type SettingsNavGroupId = 'basics' | 'workspace' | 'governance';

export interface SettingsNavItem {
  readonly id: LiveSettingsSection;
  readonly label: string;
  readonly groupId: SettingsNavGroupId;
  readonly groupLabel: string;
  readonly icon: SettingsNavIconName;
  readonly description: string;
}

export interface SettingsNavGroup {
  readonly id: SettingsNavGroupId;
  readonly label: string;
  readonly items: readonly SettingsNavItem[];
}

export interface SettingsSearchEntry {
  readonly id: string;
  readonly section: LiveSettingsSection;
  readonly anchorId?: string;
  readonly title: string;
  readonly subtitle: string;
  readonly groupLabel: string;
  readonly keywords: readonly string[];
}

export interface SettingsSearchResult extends SettingsSearchEntry {
  readonly score: number;
}

export const WIDE_SETTINGS_SECTIONS: ReadonlySet<LiveSettingsSection> = new Set(
  ['approvals', 'audit', 'plugins'],
);

const nav = (
  id: LiveSettingsSection,
  label: string,
  groupId: SettingsNavGroupId,
  groupLabel: string,
  icon: SettingsNavIconName,
  description: string,
): SettingsNavItem => ({ id, label, groupId, groupLabel, icon, description });

export const SETTINGS_NAV_GROUPS: readonly SettingsNavGroup[] = [
  {
    id: 'basics',
    label: '基础设置',
    items: [
      nav('general', '常规', 'basics', '基础设置', 'SlidersHorizontal', '站点名称、更新通道与自动增量更新'),
      nav('appearance', '外观', 'basics', '基础设置', 'Palette', '当前设备主题、主题包、主题色与组织默认主题'),
      nav('typography', '字体与排版', 'basics', '基础设置', 'Type', '全局界面字号、字体方案与实时排版预览'),
      nav('providers', '模型与供应商', 'basics', '基础设置', 'Cpu', '模型供应商配置、角色路由与用量统计'),
    ],
  },
  {
    id: 'workspace',
    label: '工作区与团队',
    items: [
      nav('spaces', '空间', 'workspace', '工作区与团队', 'FolderKanban', '管理工作区空间与成员归属'),
      nav('plugins', '插件', 'workspace', '工作区与团队', 'Blocks', '按空间或组织启停核心功能插件'),
      nav('members', '成员', 'workspace', '工作区与团队', 'Users', '管理组织成员、角色与账号启停'),
      nav('security', '安全与令牌', 'workspace', '工作区与团队', 'KeyRound', '活跃会话、API 令牌、外部分享链与 OIDC'),
      nav('connect', '远程连接', 'workspace', '工作区与团队', 'Globe', 'core.connect 远程驱动、E2EE 中继、授权设备与 netcheck 诊断'),
    ],
  },
  {
    id: 'governance',
    label: '数据与治理',
    items: [
      nav('backup', '数据备份', 'governance', '数据与治理', 'DatabaseBackup', '加密快照、校验恢复与远端实例同步'),
      nav('approvals', '审批记录', 'governance', '数据与治理', 'CheckSquare', '高危操作人工审批队列与历史裁决'),
      nav('audit', '审计日志', 'governance', '数据与治理', 'ScrollText', '组织关键操作与管理员审计记录'),
    ],
  },
];

export const SETTINGS_NAV_ITEMS: readonly SettingsNavItem[] =
  SETTINGS_NAV_GROUPS.flatMap((group) => group.items);

const entry = (
  id: string,
  section: LiveSettingsSection,
  anchorId: string,
  title: string,
  subtitle: string,
  groupLabel: string,
  keywords: readonly string[],
): SettingsSearchEntry => ({ id, section, anchorId, title, subtitle, groupLabel, keywords });

export const SETTINGS_SEARCH_ENTRIES: readonly SettingsSearchEntry[] = [
  entry('sec-general', 'general', 'general-site', '常规 · 站点名称与更新通道', '配置站点名称、更新通道与更新清单 URL', '基础设置', ['常规', 'general', 'site', '站点', '更新通道', 'stable', 'beta', 'manifest', 'release.json', '系统']),
  entry('sec-general-version', 'general', 'general-version', '运行版本与升级历史', '查看当前版本、检查更新与历史升级任务', '基础设置', ['版本', 'version', '升级', '更新', 'update', 'whatsnew', '发布']),
  entry('sec-general-updater', 'general', 'general-updater', '增量更新与 Ed25519 验签', '实时更新进度、清单签名校验与一键安全升级', '基础设置', ['增量更新', 'updater', 'ed25519', '验签', '回滚', 'rollback', 'sha256', 'binary', 'docker']),
  entry('sec-appearance-device', 'appearance', 'appearance-device-theme', '外观 · 当前设备主题', '切换浅色、深色或跟随系统外观', '基础设置', ['外观', 'appearance', '主题', 'theme', '浅色', '深色', '暗黑', 'light', 'dark', 'system', '配色']),
  entry('sec-appearance-theme-pack', 'appearance', 'appearance-theme-pack', '外观 · 当前主题包', '切换主题包插件（Tone Paper Light / Tone Obsidian Dark / Tone Slate Pro）或前往插件市场管理', '基础设置', ['主题包', 'theme pack', '插件', 'plugin', 'tone-paper-light', 'tone-obsidian-dark', 'tone-slate-pro', 'slate', 'obsidian', 'paper', '外观', 'appearance']),
  entry('sec-appearance-accent', 'appearance', 'appearance-accent-color', '外观 · 主题色', '选择跟随主题默认或 6 款 WCAG AA 校准主题色，仅覆写交互强调态', '基础设置', ['主题色', '强调色', 'accent', 'accent color', 'monochrome', 'cobalt', 'indigo', 'emerald', 'terracotta', 'rose', '钴蓝', '靛蓝', '翡翠绿', '陶土橙', '玫瑰红', '配色', '外观', 'appearance']),
  entry('sec-appearance-org', 'appearance', 'appearance-org-theme', '组织默认主题', '为组织成员设置默认浅色或深色主题', '基础设置', ['组织默认主题', 'default theme', 'org', '外观', '主题']),
  entry('sec-typography-font-size', 'typography', 'typography-font-size', '字体与排版 · 界面字号', '调节全局界面字号（12px–20px，默认 14px），实时生效并跨标签页同步', '基础设置', ['字号', '字体', '排版', '字体大小', 'font', 'fonts', 'font size', 'typography', '缩放', 'scale']),
  entry('sec-typography-font-preset', 'typography', 'typography-font-preset', '字体与排版 · 字体方案', '切换 HarmonyOS Sans、OPPO Sans 4.0、MiSans VF 或系统原生字体', '基础设置', ['字体', '字体方案', '排版', 'font', 'fonts', 'typography', 'harmony', 'oppo', 'misans', '系统原生']),
  entry('sec-providers', 'providers', 'providers-list', '模型与供应商', '接入 OpenAI、Anthropic、Gemini、Ollama 与密钥测试', '基础设置', ['模型', '供应商', 'providers', 'models', 'ai', 'llm', 'openai', 'anthropic', 'claude', 'gemini', 'ollama', 'api key', '网关']),
  entry('sec-providers-usage', 'providers', 'providers-usage', 'Token 用量统计', '查看近 30 天模型请求次数与 Token 消耗', '基础设置', ['用量', 'usage', 'token', '统计', '账本', '消耗']),
  entry('sec-providers-routing', 'providers', 'providers-routing', '按角色分派模型', '配置默认对话、标题摘要、压缩与子代理模型路由', '基础设置', ['角色路由', 'routing', 'subagent', 'compact', 'title', '模型分配']),
  entry('sec-spaces', 'spaces', 'spaces-list', '空间', '新建、编辑或删除工作区空间，管理空间成员', '工作区与团队', ['空间', 'spaces', '工作区', 'workspace', 'slug', '默认空间']),
  entry('sec-plugins', 'plugins', 'plugins-list', '插件', '按空间或组织粒度启停核心功能插件', '工作区与团队', ['插件', '核心插件', 'plugins', 'core', '开关', '知识库', '表格', '日历', '会议']),
  entry('sec-members', 'members', 'members-list', '成员', '新增组织成员、调整管理员角色与停用账号', '工作区与团队', ['成员', 'members', 'users', '用户', '团队', 'role', '角色', 'rbac', '管理员', '停用']),
  entry('sec-security-sessions', 'security', 'security-sessions', '安全与令牌 · 活跃会话', '查看已登录设备与 IP，一键吊销异常会话', '工作区与团队', ['安全', 'security', '会话', 'sessions', '登录', '吊销', '设备']),
  entry('sec-security-tokens', 'security', 'security-tokens', 'Scoped API 令牌', '创建、轮换或吊销 API 访问令牌', '工作区与团队', ['令牌', 'token', 'api', 'key', '轮换', 'rotate', 'scope']),
  entry('sec-security-shares', 'security', 'security-shares', '外部只读分享链', '管理知识库文档与数据表的只读分享链接', '工作区与团队', ['分享', 'share', '只读', '链接', '提取码', '外部分享']),
  entry('sec-security-oidc', 'security', 'security-oidc', '企业 OIDC SSO', '配置企业单点登录（OIDC / PKCE / 自动开通）', '工作区与团队', ['oidc', 'sso', '单点登录', '企业', 'pkce', 'issuer']),
  entry('sec-connect-drivers', 'connect', 'connect-drivers', '远程连接 · 驱动与 E2EE 中继', '管理 core.connect、LAN、Tailscale、可卸载 connect.cloud 与自建中继', '工作区与团队', ['远程连接', 'connect', 'core.connect', 'relay', '中继', 'tailscale', 'lan', 'cloud', 'netcheck', '配对', 'sas', 'e2ee']),
  entry('sec-backup-create', 'backup', 'backup-create', '数据备份 · 生成加密备份', '打包 PG17 数据库快照与对象存储附件（AES-256-GCM）', '数据与治理', ['备份', '数据备份', 'backup', '快照', 'pg17', 'fdbak', '加密', '导出']),
  entry('sec-backup-restore', 'backup', 'backup-restore', '备份完整性校验与恢复', '验证加密备份摘要或解包恢复至演练目录', '数据与治理', ['恢复', 'restore', '校验', 'verify', '解包', '备份']),
  entry('sec-backup-sync', 'backup', 'backup-sync', '同步加密备份至远端实例', '将本地加密备份推送到远端 FDBase 服务器', '数据与治理', ['同步', 'sync', '远端', 'remote', '推送', '备份']),
  entry('sec-approvals', 'approvals', 'approvals-center', '审批记录', '处理待审批请求与查看历史人工裁决记录', '数据与治理', ['审批', 'approvals', 'hitl', '批准', '拒绝', '高危', '裁决']),
  entry('sec-audit', 'audit', 'audit-logs', '审计日志', '分页查看组织操作审计日志与 JSON 明细', '数据与治理', ['审计', 'audit', '日志', 'logs', '追踪', '合规', 'json']),
];

function isSubsequence(needle: string, haystack: string): boolean {
  let ni = 0;
  for (let hi = 0; hi < haystack.length && ni < needle.length; hi += 1) {
    if (haystack[hi] === needle[ni]) ni += 1;
  }
  return ni === needle.length;
}

function scoreField(query: string, field: string, baseWeight: number): number {
  const lower = field.toLowerCase();
  if (!lower) return 0;
  if (lower === query) return baseWeight + 50;
  if (lower.startsWith(query)) return baseWeight + 30;
  if (lower.includes(query)) return baseWeight + 16;
  return query.length >= 2 && isSubsequence(query, lower) ? Math.max(4, Math.floor(baseWeight * 0.45)) : 0;
}

function scoreToken(token: string, item: SettingsSearchEntry): number {
  let best = Math.max(
    scoreField(token, item.title, 90),
    scoreField(token, item.section, 75),
    scoreField(token, item.groupLabel, 50),
    scoreField(token, item.subtitle, 45),
  );
  for (const kw of item.keywords) best = Math.max(best, scoreField(token, kw, 70));
  return best;
}

export function searchSettings(rawQuery: string): SettingsSearchResult[] {
  const normalized = rawQuery.trim().toLowerCase();
  if (!normalized) return [];
  const tokens = normalized.split(/\s+/).filter(Boolean);
  const results: SettingsSearchResult[] = [];
  for (const item of SETTINGS_SEARCH_ENTRIES) {
    let total = 0;
    let matched = true;
    for (const token of tokens) {
      const s = scoreToken(token, item);
      if (s <= 0) { matched = false; break; }
      total += s;
    }
    if (matched && total > 0) results.push({ ...item, score: total });
  }
  return results.sort((a, b) => b.score - a.score);
}
