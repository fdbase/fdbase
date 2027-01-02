/**
 * Global fuzzy search index & 2-second highlight anchor for SettingsView (ZC-27).
 * Matches localized titles, section names, bilingual synonyms, and field labels across
 * all canonical settings sections (`general`, `appearance`, `typography`, `models`, `plugins`,
 * `mcp`, `skills`, `engines`, `permissions`, `servers`, `compute`, `audio`, `usage`, `approvals`,
 * `diagnostics`) while preserving backwards-compatible legacy section aliasing.
 */
import { signal } from "nsh";
import { type MessageKey, t } from "../../lib/i18n";
import { canonicalizeSettingsSection } from "../../lib/store/navigation";
import type { CanonicalSettingsSection, SettingsSection } from "../../lib/types";

export type SettingsScopeId = "instance" | "edge" | "app";

export interface SettingsSearchEntry {
  id: string;
  section: CanonicalSettingsSection;
  scope: SettingsScopeId;
  titleKey: MessageKey;
  sectionLabelKey: MessageKey;
  anchor?: string;
  keywords: readonly string[];
}

export interface SettingsSearchResult {
  entry: SettingsSearchEntry;
  title: string;
  sectionLabel: string;
  score: number;
}

/** Resolves any canonical or legacy settings section ID to its canonical target & optional anchor. */
export function resolveSettingsSectionAlias(
  section?: SettingsSection | null,
): { section: CanonicalSettingsSection; anchor?: string } {
  const canonical = canonicalizeSettingsSection(section);
  if (section === "network") {
    return { section: "general", anchor: "network-proxy" };
  }
  return { section: canonical };
}

export const SETTINGS_SEARCH_INDEX: readonly SettingsSearchEntry[] = [
  {
    id: "general-language",
    section: "general",
    scope: "app",
    titleKey: "settings.nav.general",
    sectionLabelKey: "settings.nav.general",
    anchor: "general-language",
    keywords: [
      "general",
      "language",
      "locale",
      "english",
      "chinese",
      "menubar",
      "tray",
      "常规",
      "通用",
      "语言",
      "中文",
      "英文",
      "菜单栏",
      "托盘",
    ],
  },
  {
    id: "general-network-proxy",
    section: "general",
    scope: "app",
    titleKey: "settings.network.title",
    sectionLabelKey: "settings.nav.general",
    anchor: "network-proxy",
    keywords: [
      "proxy",
      "http_proxy",
      "https_proxy",
      "no_proxy",
      "ca",
      "pem",
      "certificate",
      "network",
      "代理",
      "自签",
      "企业证书",
      "网络",
    ],
  },
  {
    id: "general-updater",
    section: "general",
    scope: "app",
    titleKey: "settings.updater.title",
    sectionLabelKey: "settings.nav.general",
    anchor: "general-updater",
    keywords: [
      "update",
      "updater",
      "upgrade",
      "release",
      "version",
      "check updates",
      "更新",
      "升级",
      "增量更新",
      "检查更新",
      "版本",
    ],
  },
  {
    id: "appearance-main",
    section: "appearance",
    scope: "app",
    titleKey: "settings.nav.appearance",
    sectionLabelKey: "settings.nav.appearance",
    anchor: "appearance-theme",
    keywords: [
      "appearance", "theme", "theme pack", "slate", "obsidian", "paper",
      "dark", "light", "外观", "主题", "主题包", "深色", "浅色",
    ],
  },
  {
    id: "appearance-accent",
    section: "appearance",
    scope: "app",
    titleKey: "settings.appearance.label",
    sectionLabelKey: "settings.nav.appearance",
    anchor: "appearance-accent",
    keywords: [
      "accent", "accent color", "color", "monochrome", "cobalt", "indigo",
      "emerald", "terracotta", "rose", "强调色", "主题色", "配色",
      "纯墨", "钴蓝", "靛紫", "翠绿", "陶红", "玫瑰",
    ],
  },
  {
    id: "typography-main",
    section: "typography",
    scope: "app",
    titleKey: "settings.nav.typography",
    sectionLabelKey: "settings.nav.typography",
    anchor: "typography-interface",
    keywords: [
      "font", "fonts", "typography", "size", "weight", "line height", "monospace",
      "misans", "harmony", "oppo", "code", "terminal",
      "字体", "字号", "字重", "行高", "行距", "排版", "等宽",
    ],
  },
  {
    id: "models-providers",
    section: "models",
    scope: "instance",
    titleKey: "settings.providers.title",
    sectionLabelKey: "settings.nav.models",
    anchor: "providers-list",
    keywords: [
      "provider",
      "providers",
      "model",
      "models",
      "llm",
      "ai",
      "openai",
      "responses",
      "anthropic",
      "claude",
      "gemini",
      "deepseek",
      "ollama",
      "openrouter",
      "api key",
      "base url",
      "ttft",
      "clone",
      "override",
      "供应商",
      "模型",
      "密钥",
      "测速",
      "覆写",
      "克隆",
      "模板",
    ],
  },
  {
    id: "models-roles",
    section: "models",
    scope: "instance",
    titleKey: "settings.modelRoles.title",
    sectionLabelKey: "settings.nav.models",
    anchor: "model-roles",
    keywords: [
      "role",
      "roles",
      "default model",
      "reasoning",
      "effort",
      "title",
      "compact",
      "subagent",
      "角色",
      "分派",
      "路由",
      "思考深度",
      "压缩",
      "子代理",
      "标题",
    ],
  },
  {
    id: "models-fallback",
    section: "models",
    scope: "instance",
    titleKey: "settings.fallback.title",
    sectionLabelKey: "settings.nav.models",
    anchor: "fallback-chain",
    keywords: [
      "fallback",
      "cooldown",
      "failover",
      "health",
      "priority",
      "容灾",
      "切换链",
      "冷却",
      "备用",
    ],
  },
  {
    id: "models-discovery",
    section: "models",
    scope: "instance",
    titleKey: "settings.models.tab.discovery",
    sectionLabelKey: "settings.nav.models",
    anchor: "local-discovery",
    keywords: [
      "discovery",
      "import",
      "dry run",
      "template",
      "ollama",
      "lm studio",
      "local model",
      "env",
      "本地模型",
      "发现",
      "导入",
      "扫描",
      "零密钥",
      "跨实例",
    ],
  },
  {
    id: "plugins-main",
    section: "plugins",
    scope: "instance",
    titleKey: "settings.plugins.title",
    sectionLabelKey: "settings.nav.plugins",
    anchor: "plugins-store",
    keywords: [
      "plugin",
      "plugins",
      "extension",
      "marketplace",
      "template",
      "插件",
      "扩展",
      "商店",
      "市场",
    ],
  },
  {
    id: "mcp-servers",
    section: "mcp",
    scope: "instance",
    titleKey: "settings.mcp.title",
    sectionLabelKey: "settings.nav.mcp",
    anchor: "mcp-list",
    keywords: [
      "mcp",
      "stdio",
      "http",
      "sse",
      "tool",
      "tools",
      "circuit",
      "schema",
      "工具",
      "熔断",
      "同步",
      "裁剪",
    ],
  },
  {
    id: "skills-main",
    section: "skills",
    scope: "instance",
    titleKey: "settings.skills.title",
    sectionLabelKey: "settings.nav.skills",
    anchor: "skills-list",
    keywords: [
      "skill",
      "skills",
      "skill.md",
      "scan",
      "security",
      "trigger",
      "技能",
      "触发词",
      "安全扫描",
    ],
  },
  {
    id: "engines-main",
    section: "engines",
    scope: "edge",
    titleKey: "settings.nav.engines",
    sectionLabelKey: "settings.nav.engines",
    anchor: "harness-list",
    keywords: [
      "harness",
      "engine",
      "engines",
      "zeroclaw",
      "claude",
      "codex",
      "pi",
      "acp",
      "cli",
      "byok",
      "semver",
      "memory",
      "own memory",
      "runtime",
      "引擎",
      "本地引擎",
      "诊断",
      "记忆隔离",
      "生效环境",
    ],
  },
  {
    id: "permissions-main",
    section: "permissions",
    scope: "edge",
    titleKey: "settings.nav.permissions",
    sectionLabelKey: "settings.nav.permissions",
    anchor: "trust-folders",
    keywords: [
      "trust",
      "folder",
      "workspace",
      "permission",
      "permissions",
      "plan",
      "ask",
      "guarded",
      "auto",
      "whitelist",
      "allowlist",
      "sandbox",
      "信任",
      "目录",
      "权限",
      "白名单",
      "沙箱",
    ],
  },
  {
    id: "servers-main",
    section: "servers",
    scope: "instance",
    titleKey: "settings.nav.servers",
    sectionLabelKey: "settings.nav.servers",
    anchor: "servers-list",
    keywords: [
      "server",
      "servers",
      "sync",
      "backup",
      "pg17",
      "postgres",
      "local",
      "lan",
      "oidc",
      "pair",
      "spki",
      "tls",
      "cert",
      "服务器",
      "同步",
      "备份",
      "多实例",
      "便携",
      "局域网",
      "证书",
      "配对码",
    ],
  },
  {
    id: "compute-main",
    section: "compute",
    scope: "edge",
    titleKey: "settings.compute.title",
    sectionLabelKey: "settings.nav.compute",
    anchor: "compute-node",
    keywords: [
      "compute",
      "node",
      "ssh",
      "gpu",
      "算力",
      "节点",
      "主机",
    ],
  },
  {
    id: "audio-main",
    section: "audio",
    scope: "edge",
    titleKey: "settings.audio.title",
    sectionLabelKey: "settings.nav.audio",
    anchor: "audio-capture",
    keywords: [
      "audio",
      "mic",
      "meeting",
      "record",
      "watch",
      "tencent",
      "voiceprint",
      "录音",
      "会议",
      "麦克风",
      "监听目录",
      "腾讯会议",
    ],
  },
  {
    id: "usage-stats",
    section: "usage",
    scope: "instance",
    titleKey: "settings.usage.title",
    sectionLabelKey: "settings.nav.usage",
    anchor: "usage-summary",
    keywords: [
      "usage",
      "token",
      "tokens",
      "quota",
      "limit",
      "cost",
      "stats",
      "用量",
      "额度",
      "配额",
      "统计",
      "按日",
    ],
  },
  {
    id: "approvals-log",
    section: "approvals",
    scope: "instance",
    titleKey: "settings.nav.approvals",
    sectionLabelKey: "settings.nav.approvals",
    anchor: "approvals-log",
    keywords: [
      "approval",
      "approvals",
      "hitl",
      "audit",
      "review",
      "decision",
      "shim",
      "审批",
      "审批记录",
      "审批日志",
      "审批中心",
      "高危",
      "审计",
    ],
  },
  {
    id: "diagnostics-main",
    section: "diagnostics",
    scope: "app",
    titleKey: "settings.diag.title",
    sectionLabelKey: "settings.nav.diagnostics",
    anchor: "diagnostics-prefs",
    keywords: [
      "diagnostics",
      "privacy",
      "offline",
      "airgap",
      "telemetry",
      "crash",
      "installid",
      "snapshot",
      "诊断",
      "隐私",
      "气隙",
      "离线",
      "遥测",
      "崩溃",
      "快照",
    ],
  },
];

function isSubsequence(needle: string, haystack: string): boolean {
  let ni = 0;
  for (let hi = 0; hi < haystack.length && ni < needle.length; hi += 1) {
    if (haystack[hi] === needle[ni]) ni += 1;
  }
  return ni === needle.length;
}

/** Searches settings entries using bilingual title/keyword substring & fuzzy scoring. */
export function searchSettings(rawQuery: string): SettingsSearchResult[] {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return [];
  const tokens = query.split(/\s+/).filter(Boolean);

  const results: SettingsSearchResult[] = [];
  for (const entry of SETTINGS_SEARCH_INDEX) {
    const title = t(entry.titleKey);
    const sectionLabel = t(entry.sectionLabelKey);
    const titleLower = title.toLowerCase();
    const sectionLower = sectionLabel.toLowerCase();
    const keywordList = entry.keywords.map((k) => k.toLowerCase());

    let totalScore = 0;
    let allTokensMatched = true;

    for (const tok of tokens) {
      let tokenBest = 0;
      if (titleLower === tok) tokenBest = Math.max(tokenBest, 120);
      else if (titleLower.startsWith(tok)) tokenBest = Math.max(tokenBest, 100);
      else if (titleLower.includes(tok)) tokenBest = Math.max(tokenBest, 85);

      if (sectionLower === tok) tokenBest = Math.max(tokenBest, 95);
      else if (sectionLower.includes(tok)) tokenBest = Math.max(tokenBest, 75);

      for (const kw of keywordList) {
        if (kw === tok) tokenBest = Math.max(tokenBest, 90);
        else if (kw.startsWith(tok)) tokenBest = Math.max(tokenBest, 72);
        else if (kw.includes(tok)) tokenBest = Math.max(tokenBest, 60);
        else if (tok.length >= 2 && isSubsequence(tok, kw)) {
          tokenBest = Math.max(tokenBest, 32);
        }
      }

      if (tokenBest === 0 && tok.length >= 2 && isSubsequence(tok, titleLower)) {
        tokenBest = 28;
      }

      if (tokenBest === 0) {
        allTokensMatched = false;
        break;
      }
      totalScore += tokenBest;
    }

    if (allTokensMatched && totalScore > 0) {
      results.push({ entry, title, sectionLabel, score: totalScore });
    }
  }

  return results.sort((a, b) => b.score - a.score);
}

/** Reactive anchor highlighted for 2 seconds after jumping from settings search (`ZC-27`). */
export const settingsHighlightAnchor = signal<string | null>(null);
let highlightTimer: ReturnType<typeof setTimeout> | null = null;

export function triggerSettingsHighlight(anchor?: string | null): void {
  if (highlightTimer) {
    clearTimeout(highlightTimer);
    highlightTimer = null;
  }
  const clean = anchor?.trim() || null;
  settingsHighlightAnchor.set(clean);
  if (clean) {
    highlightTimer = setTimeout(() => {
      if (settingsHighlightAnchor() === clean) {
        settingsHighlightAnchor.set(null);
      }
      highlightTimer = null;
    }, 2000);
  }
}
