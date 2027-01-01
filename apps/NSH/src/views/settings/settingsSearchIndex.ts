/**
 * settingsSearchIndex — Global bilingual fuzzy search index for SettingsView (`⌘/`).
 * Supports Chinese & English keyword/synonym matching and 2s target highlight signaling.
 */
import { signal } from "nsh";
import type { SettingsSection } from "../../lib/types";

export type ExtendedSettingsSection = SettingsSection | "harness";

export type SettingsScopeGroup = "instance" | "edge" | "prefs";

export interface SettingsSearchEntry {
  id: string;
  section: ExtendedSettingsSection;
  group: SettingsScopeGroup;
  anchorId: string;
  titleZh: string;
  titleEn: string;
  keywords: readonly string[];
}

export const SETTINGS_SEARCH_INDEX: readonly SettingsSearchEntry[] = [
  // Current Instance
  {
    id: "ai-providers",
    section: "ai",
    group: "instance",
    anchorId: "ai-settings-pane",
    titleZh: "模型与供应商",
    titleEn: "AI Models & Providers",
    keywords: ["ai", "model", "provider", "llm", "api key", "openai", "anthropic", "deepseek", "ollama", "模型", "供应商", "测速", "覆写", "override"],
  },
  {
    id: "ai-roles",
    section: "ai",
    group: "instance",
    anchorId: "ai-model-roles-section",
    titleZh: "按角色分派模型",
    titleEn: "Model Role Assignment",
    keywords: ["role", "default_chat", "fast_auxiliary", "compaction", "subagent", "角色", "分派", "压缩", "子智能体"],
  },
  {
    id: "ai-template",
    section: "ai",
    group: "instance",
    anchorId: "ai-template-toolbar",
    titleZh: "零密钥配置模板与跨实例复制",
    titleEn: "Zero-Secret Template & Cross-Instance Copy",
    keywords: ["template", "export", "import", "secret", "dry-run", "模板", "导出", "导入", "零密钥", "跨实例"],
  },
  {
    id: "ai-fallback",
    section: "ai",
    group: "instance",
    anchorId: "ai-fallback-subpane",
    titleZh: "自动故障转移与冷却重置",
    titleEn: "Fallback Chain & Cooldown Reset",
    keywords: ["fallback", "failover", "cooldown", "故障转移", "回退", "冷却"],
  },
  {
    id: "ai-usage",
    section: "ai",
    group: "instance",
    anchorId: "ai-usage-subpane",
    titleZh: "Token 用量账本与配额",
    titleEn: "Token Usage Ledger & Quota",
    keywords: ["usage", "token", "quota", "ledger", "用量", "账本", "配额", "统计"],
  },
  {
    id: "plugins-mcp",
    section: "plugins",
    group: "instance",
    anchorId: "plugins-store-pane",
    titleZh: "插件市场、MCP 服务器与 Skills",
    titleEn: "Plugins, MCP Servers & Skills",
    keywords: ["plugin", "mcp", "mcpServers", "skill", "tool", "circuit", "插件", "技能", "工具", "熔断", "只读"],
  },
  {
    id: "servers-main",
    section: "servers",
    group: "instance",
    anchorId: "servers-settings-pane",
    titleZh: "服务器实例与便携 PG17",
    titleEn: "Servers & Portable PG17",
    keywords: ["server", "pg17", "postgres", "oidc", "pair", "spki", "服务器", "实例", "数据库", "登录"],
  },
  {
    id: "servers-proxy",
    section: "servers",
    group: "instance",
    anchorId: "servers-proxy-card",
    titleZh: "受信任网络代理与自定义 CA 证书",
    titleEn: "Trusted Network Proxy & Custom CA",
    keywords: ["proxy", "http_proxy", "https_proxy", "no_proxy", "ca", "pem", "tls", "cert", "代理", "证书", "内网"],
  },

  // Local Edge
  {
    id: "harness-main",
    section: "harness",
    group: "edge",
    anchorId: "harness-settings-pane",
    titleZh: "本地 Harness 引擎与 ACP 注册",
    titleEn: "Local CLI Harness & Custom ACP",
    keywords: ["harness", "cli", "claude", "codex", "gemini", "acp", "byok", "semver", "own_memory", "自有记忆", "引擎", "探测"],
  },
  {
    id: "trust-folders",
    section: "trust",
    group: "edge",
    anchorId: "trust-settings-pane",
    titleZh: "工作区目录授权与权限白名单",
    titleEn: "Workspace Trust & Permission Whitelist",
    keywords: ["trust", "folder", "cap-std", "permission", "whitelist", "rules", "授权", "目录", "信任", "白名单", "权限"],
  },
  {
    id: "compute-node",
    section: "compute",
    group: "edge",
    anchorId: "compute-settings-pane",
    titleZh: "本机算力节点与 SSH 远程主机",
    titleEn: "Compute Node & SSH Hosts",
    keywords: ["compute", "node", "ssh", "worktree", "算力", "节点", "远程"],
  },
  {
    id: "diagnostics-airgap",
    section: "diagnostics",
    group: "edge",
    anchorId: "diag-offline-mode-row",
    titleZh: "气隙离线模式、崩溃上报与诊断快照",
    titleEn: "Air-Gap Offline Mode, Crash Reports & Diagnostics",
    keywords: ["airgap", "offline", "offline_mode", "crash", "telemetry", "install_id", "snapshot", "气隙", "离线", "诊断", "崩溃", "遥测", "快照"],
  },

  // App Preferences
  {
    id: "appearance-theme",
    section: "appearance",
    group: "prefs",
    anchorId: "appearance-settings-pane",
    titleZh: "外观主题、语言与排版字体",
    titleEn: "Appearance, Language & Typography",
    keywords: ["appearance", "theme", "dark", "light", "language", "font", "typography", "外观", "主题", "深色", "浅色", "语言", "字体", "排版"],
  },
  {
    id: "audio-capture",
    section: "audio",
    group: "prefs",
    anchorId: "audio-settings-pane",
    titleZh: "音频设备与会议录音合规",
    titleEn: "Audio Devices & Meeting Recording",
    keywords: ["audio", "mic", "recording", "pipl", "voice", "音频", "麦克风", "录音", "会议"],
  },
];

export interface SettingsSearchMatch {
  entry: SettingsSearchEntry;
  score: number;
}

export function searchSettingsIndex(query: string): SettingsSearchMatch[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return [];

  const tokens = normalized.split(/\s+/).filter(Boolean);
  const results: SettingsSearchMatch[] = [];

  for (const entry of SETTINGS_SEARCH_INDEX) {
    const titleZh = entry.titleZh.toLowerCase();
    const titleEn = entry.titleEn.toLowerCase();
    const kwJoined = entry.keywords.join(" ").toLowerCase();
    const haystack = `${titleZh} ${titleEn} ${kwJoined}`;

    let matchedAll = true;
    let score = 0;

    for (const token of tokens) {
      if (titleZh.includes(token) || titleEn.includes(token)) {
        score += 10;
      } else if (entry.keywords.some((kw) => kw.toLowerCase() === token)) {
        score += 12;
      } else if (kwJoined.includes(token)) {
        score += 6;
      } else if (haystack.includes(token)) {
        score += 3;
      } else {
        matchedAll = false;
        break;
      }
    }

    if (matchedAll && score > 0) {
      results.push({ entry, score });
    }
  }

  results.sort((a, b) => b.score - a.score);
  return results.slice(0, 8);
}

/** Reactive anchor ID currently highlighted for 2 seconds after a fuzzy-search jump. */
export const highlightedSettingAnchor = signal<string | null>(null);

let highlightTimer: ReturnType<typeof setTimeout> | null = null;

export function triggerSettingHighlight(anchorId: string, durationMs = 2000): void {
  highlightedSettingAnchor.set(anchorId);
  if (highlightTimer) {
    clearTimeout(highlightTimer);
  }
  highlightTimer = setTimeout(() => {
    if (highlightedSettingAnchor() === anchorId) {
      highlightedSettingAnchor.set(null);
    }
    highlightTimer = null;
  }, durationMs);
}
