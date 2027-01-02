/**
 * Official FDBase Plugin Marketplace catalog & runtime merge utilities for NSH Desktop.
 *
 * Strictly enforces the unified Plugin Contract (VS Code model):
 * - Every marketplace item is an installable/uninstallable plugin across 4 canonical kinds:
 *   1. `core`   — Built-in space capability modules (with two-layer parent-child hierarchy)
 *   2. `plugin` — Third-party / Wire v2 sidecar extensions
 *   3. `theme`  — Pure-JSON OKLCH Tone UI theme packs
 *   4. `locale` — Disk-backed G0 declarative language packs
 * - Non-plugin concepts (Fitout templates, local CLI harnesses, custom MCP/Skill management)
 *   are excluded from the marketplace.
 */
import type { PluginIconKey } from "../ui/PluginIcon";
import type { LocaleId, LocalePackDescriptor, MessageKey } from "./i18n";
import {
  isParentContainerPlugin,
  isSamePluginId,
  resolveBackendPluginHierarchy,
  resolvePluginParentId,
} from "./pluginHierarchy";
import { buildLocalePackStoreItems, type StoreLocalePackMeta } from "./pluginLocaleCatalog";
import type { StoreThemeSlug } from "./store/types";
import type { PluginItem, UnifiedExtensionEntry, WorkbenchRoute } from "./types";

export type { StoreLocalePackMeta };

export interface LocalizedText {
  en: string;
  "zh-CN": string;
}

export function pickLocalized(text: LocalizedText, locale: LocaleId): string {
  return locale === "zh-CN" ? text["zh-CN"] || text.en : text.en || text["zh-CN"];
}

export type PluginMarketGroup =
  | "ai_agents"
  | "knowledge_docs"
  | "data_extraction"
  | "team_collab"
  | "integration_auto"
  | "dev_tools"
  | "themes"
  | "locales";

export const PLUGIN_MARKET_GROUP_ORDER: readonly PluginMarketGroup[] = [
  "ai_agents",
  "knowledge_docs",
  "data_extraction",
  "team_collab",
  "integration_auto",
  "dev_tools",
  "themes",
  "locales",
] as const;

export const PLUGIN_MARKET_GROUP_LABEL_KEY: Record<PluginMarketGroup, MessageKey> = {
  ai_agents: "settings.plugins.group.aiAgents",
  knowledge_docs: "settings.plugins.group.knowledgeDocs",
  data_extraction: "settings.plugins.group.dataExtraction",
  team_collab: "settings.plugins.group.teamCollab",
  integration_auto: "settings.plugins.group.integrationAuto",
  dev_tools: "settings.plugins.group.devTools",
  themes: "settings.plugins.group.themes",
  locales: "settings.plugins.tab.locale",
};

export interface CorePluginMeta {
  id: string;
  moduleId: string;
  iconKey: PluginIconKey;
  category: string;
  marketGroup: PluginMarketGroup;
  openRoute?: WorkbenchRoute;
  defaultEnabled: boolean;
  title: LocalizedText;
  tagline: LocalizedText;
  summary: LocalizedText;
  highlights: LocalizedText[];
  capabilities: string[];
  uiSlots: string[];
  securityNote: LocalizedText;
}

export type RegistrySpecies = "plugin" | "theme";

export interface RegistryToolSpec {
  name: string;
  risk: "read_only" | "write_requires_approval";
  description: LocalizedText;
}

export interface RegistryPaletteSwatch {
  token: string;
  hex: string;
  oklch: string;
  label: LocalizedText;
}

export interface RegistryVaultSecretSpec {
  key: string;
  label: string;
  description: LocalizedText;
}

export interface OfficialRegistryEntry {
  id: string;
  slug: string;
  iconKey: PluginIconKey;
  species: RegistrySpecies;
  tier: "sidecar" | "declarative";
  version: string;
  license: string;
  platforms: string[];
  title: LocalizedText;
  tagline: LocalizedText;
  summary: LocalizedText;
  egressPolicy: LocalizedText;
  installCommand?: string;
  resourceEnvelope?: string;
  scopes?: string[];
  publicRoutes?: string[];
  tools?: RegistryToolSpec[];
  paletteSwatches?: RegistryPaletteSwatch[];
  vaultSecrets?: RegistryVaultSecretSpec[];
  supplyChain: {
    signature: string;
    sha256: string;
    sizeBytes: number;
  };
  relatedSlugs: string[];
}

export interface StoreThemePackMeta {
  slug: StoreThemeSlug;
  installed: boolean;
  isActive: boolean;
  canUninstall: boolean;
}

export type StorePluginCategory = "all" | "core" | "plugin" | "theme" | "locale";
export type StorePluginKind = "core" | "plugin" | "theme" | "locale";
export type StorePluginStatus = "enabled" | "disabled" | "connected" | "available" | "installed";

export interface StorePluginItem {
  id: string;
  slug: string;
  kind: StorePluginKind;
  marketGroup: PluginMarketGroup;
  developer: string;
  openRoute?: WorkbenchRoute;
  iconKey?: PluginIconKey | null;
  moduleId?: string;
  title: string;
  secondaryTitle?: string;
  tagline: string;
  summary: string;
  version: string;
  originLabel: string;
  runtimeLabel: string;
  securityLabel: string;
  platforms: string[];
  status: StorePluginStatus;
  installed: boolean;
  canUninstall: boolean;
  enabled: boolean;
  parentId?: string | null;
  selfEnabled?: boolean;
  effectiveEnabled?: boolean;
  inheritedDisabled?: boolean;
  toggleable: boolean;
  installCommand?: string;
  backendPluginId?: string;
  highlights?: string[];
  capabilities?: string[];
  uiSlots?: string[];
  securityNote?: string;
  resourceEnvelope?: string;
  scopes?: string[];
  publicRoutes?: string[];
  tools?: { name: string; risk: "read_only" | "write_requires_approval"; description: string }[];
  paletteSwatches?: { token: string; hex: string; oklch: string; label: string }[];
  vaultSecrets?: { key: string; label: string; description: string }[];
  supplyChain?: { signature: string; sha256: string; sizeBytes: number };
  relatedSlugs?: string[];
  isActiveTheme?: boolean;
  themePack?: StoreThemePackMeta;
  localePack?: StoreLocalePackMeta;
  healthWarning?: string | null;
  toolCount?: number;
  searchHaystack: string;
}

export const CORE_PLUGIN_META: readonly CorePluginMeta[] = [
  {
    id: "core.chat",
    moduleId: "chat",
    iconKey: "core-chat",
    category: "workspace",
    marketGroup: "ai_agents",
    openRoute: "agent",
    defaultEnabled: true,
    title: { en: "AI Chat & Agent Hub", "zh-CN": "AI 助手与对话编排" },
    tagline: {
      en: "Streaming AI conversations, tool invocation, and public #channel guardrails.",
      "zh-CN": "原生 SSE 流式对话、工具调用编排与公开群聊防越权护栏。",
    },
    summary: {
      en: "Core conversational workbench supporting multi-turn SSE streaming, grounded tool execution, human-in-the-loop approval cards, and space-scoped context boundaries.",
      "zh-CN": "提供低延迟 SSE 流式对话、结构化工具调用、人工审批卡片与空间级上下文边界，确保公开群聊与私密知识不越权泄漏。",
    },
    highlights: [
      { en: "Real-time SSE streaming with resumable message history", "zh-CN": "原生 SSE 流式输出与可中断/续传对话历史" },
      { en: "Deterministic HITL approval cards before sensitive writes", "zh-CN": "敏感写操作前置不可绕过的 HITL 审批卡片" },
      { en: "Space ACL guardrails prevent cross-space knowledge leakage", "zh-CN": "遵循空间 ACL 护栏，杜绝公开频道越权引用私有数据" },
    ],
    capabilities: ["agent", "tools", "ui"],
    uiSlots: ["agent-workbench", "quick-capture"],
    securityNote: {
      en: "Enforces PostgreSQL 17 space-level ACL isolation and local-first audit logs.",
      "zh-CN": "强制执行 PostgreSQL 17 空间级 ACL 隔离与本地优先审计记录。",
    },
  },
  {
    id: "core.workspace",
    moduleId: "workspace",
    iconKey: "core-workspace",
    category: "knowledge",
    marketGroup: "knowledge_docs",
    openRoute: "workspace",
    defaultEnabled: true,
    title: { en: "Knowledge Workspace", "zh-CN": "统一知识库工作区" },
    tagline: {
      en: "Unified workspace tree with Markdown pages, basic files, and embedded blocks.",
      "zh-CN": "统一知识管理工作区：混排嵌套 Markdown 文档、文件与跨类型互嵌。",
    },
    summary: {
      en: "Unified Knowledge Workspace (ADR-0005) managing workspace_nodes hierarchy, rich Markdown pages with WikiLinks, file uploads, and workspace_node / editor_embed UI slots while keeping underlying data isolated in PG17.",
      "zh-CN": "统一知识工作区插件（ADR-0005），内置树形导航、富文本/Markdown 文档、基础文件查看与上传及 workspace_node / editor_embed 受控槽位；卸载时仅移除工作台入口，底层文档与表数据零丢失。",
    },
    highlights: [
      { en: "Single mixed-nesting tree for Markdown pages, multidimensional tables, and files", "zh-CN": "Markdown 文档、多维表格与文件混排嵌套于同一棵工作区树" },
      { en: "Native rich block editor with bidirectional [[WikiLinks]] and full-text search", "zh-CN": "原生富块文档编辑，内置 [[双链]] 与 PG17 全文检索" },
      { en: "Non-destructive uninstall hides workspace chrome without deleting underlying data", "zh-CN": "按空间随时安装或卸载，卸载后退化为纯 AI Agent 工作台且底层数据零损" },
    ],
    capabilities: ["data", "memory", "ui"],
    uiSlots: ["workspace_node", "editor_embed", "pages-view", "files-view", "command-palette"],
    securityNote: {
      en: "All documents and tree topology are stored in PostgreSQL 17 with per-space ACL isolation.",
      "zh-CN": "所有文档、文件与树骨架均存储于 PostgreSQL 17 单真源并按空间执行行级权限控制。",
    },
  },
  {
    id: "core.tables",
    moduleId: "tables",
    iconKey: "core-tables",
    category: "data",
    marketGroup: "data_extraction",
    openRoute: "workspace",
    defaultEnabled: true,
    title: { en: "Multidimensional Tables", "zh-CN": "多维业务表" },
    tagline: {
      en: "Strongly-typed business tables, 4 views, and role-level field masking.",
      "zh-CN": "强类型结构化多维表、四视图切换与角色级字段剥敏。",
    },
    summary: {
      en: "Build structured operational trackers with Grid, Kanban, Gallery, and Calendar views, Row-as-Page Markdown notes, and role-aware OSP/PSP field masking.",
      "zh-CN": "面向业务运营的结构化多维数据表，支持表格、看板、画廊与日历四视图，每条记录均可展开为独立 Markdown 详情页。",
    },
    highlights: [
      { en: "Grid, Kanban, Gallery & Calendar views over one typed schema", "zh-CN": "同一强类型表结构无缝切换表格、看板、画廊与日历视图" },
      { en: "Row-as-Page sheet lets every record carry rich Markdown notes", "zh-CN": "每条记录自带富文本详情页，兼具结构化字段与非结构化上下文" },
      { en: "OSP/PSP role-based field masking protects sensitive columns", "zh-CN": "支持角色级字段剥敏，保护报价、薪资等敏感业务列" },
    ],
    capabilities: ["data", "tools", "ui"],
    uiSlots: ["workspace_node", "editor_embed", "tables-view", "home-recent"],
    securityNote: {
      en: "Typed schema validation and role-level field masking enforced on the Rust server.",
      "zh-CN": "Rust 服务端强制执行字段类型校验与角色级字段剥敏。",
    },
  },
  {
    id: "core.calendar",
    moduleId: "calendar",
    iconKey: "core-calendar",
    category: "workspace",
    marketGroup: "team_collab",
    defaultEnabled: true,
    title: { en: "Calendar & Deadlines", "zh-CN": "日历与节点提醒" },
    tagline: {
      en: "Unified team scheduling, statutory P0 deadlines, and milestone alerts.",
      "zh-CN": "统一日程排期、P0 关键节点预警与跨空间里程碑联动。",
    },
    summary: {
      en: "Coordinate personal and team schedules alongside table due dates, contract renewals, and statutory P0 deadlines with timely desktop notifications.",
      "zh-CN": "汇总个人日程、多维表截止日期、合同续签与关键交付节点，并提供桌面端前置提醒。",
    },
    highlights: [
      { en: "Aggregates schedules and table date columns in one timeline", "zh-CN": "聚合日程安排与多维表日期字段，统一视图追踪关键节点" },
      { en: "P0 statutory deadline escalation and advance reminders", "zh-CN": "支持 P0 关键截止日预警与分级提醒" },
      { en: "Direct jump from calendar events to linked pages or records", "zh-CN": "从日程条目一键跳转至关联文档或业务记录" },
    ],
    capabilities: ["data", "ui"],
    uiSlots: ["workspace_node", "editor_embed", "tables-calendar", "notifications"],
    securityNote: {
      en: "Schedule visibility strictly follows space membership and personal calendar scope.",
      "zh-CN": "日程可见性严格遵循空间成员权限与个人私密边界。",
    },
  },
  {
    id: "core.meetings",
    moduleId: "meetings",
    iconKey: "core-meetings",
    category: "workspace",
    marketGroup: "ai_agents",
    defaultEnabled: true,
    title: { en: "AI Meetings", "zh-CN": "AI 会议纪要" },
    tagline: {
      en: "Structured meeting transcripts, action items, and PIPL-compliant capture.",
      "zh-CN": "会议纪要沉淀、待办自动抽取与遵循 PIPL 合规的本地录音采集。",
    },
    summary: {
      en: "Capture local meetings with explicit consent banners, transcribe audio into structured minutes and action items, and sync outcomes into space knowledge.",
      "zh-CN": "通过合规明示横幅采集会议音频，自动生成结构化纪要与待办事项，并按空间权限沉淀至知识库与记忆中心。",
    },
    highlights: [
      { en: "Explicit-consent local audio capture with zero silent recording", "zh-CN": "遵循 PIPL 合规红线，仅在明确授权下采集，杜绝静默录音" },
      { en: "Automatic structured summary, decisions, and action items", "zh-CN": "自动提炼会议决策、行动项与责任人" },
      { en: "Offline spool queue ensures zero transcript loss on weak networks", "zh-CN": "内置离线缓冲队列，断网重连后自动续传不丢音频" },
    ],
    capabilities: ["agent", "memory", "ui"],
    uiSlots: ["workspace_node", "editor_embed", "settings-audio", "pages-view"],
    securityNote: {
      en: "Cross-meeting voiceprint is permanently disabled; raw audio stays encrypted locally.",
      "zh-CN": "跨会议声纹永久关闭，原始音频仅在本地安全加密缓冲。",
    },
  },
  {
    id: "core.workflows",
    moduleId: "workflows",
    iconKey: "core-workflows",
    category: "automation",
    marketGroup: "integration_auto",
    defaultEnabled: true,
    title: { en: "Automation Workflows", "zh-CN": "自动化工作流" },
    tagline: {
      en: "Event-driven DAG workflows with deterministic HITL approval checkpoints.",
      "zh-CN": "事件驱动自动化 DAG 编排与不可绕过的 HITL 人工审批节点。",
    },
    summary: {
      en: "Orchestrate multi-step automations triggered by table changes, webhooks, or schedules, with auditable execution traces and mandatory human approval gates.",
      "zh-CN": "基于表格变更、Webhook 或定时触发编排多步自动化流程，内置全链路执行追踪与高风险节点人工审批门禁。",
    },
    highlights: [
      { en: "Deterministic DAG execution with retry & idempotency keys", "zh-CN": "确定性 DAG 执行引擎，支持幂等键与失败重试" },
      { en: "Built-in HITL checkpoints pause execution until approved", "zh-CN": "内置人工审批检查点，未获批准前绝不执行敏感写入" },
      { en: "Extensible via Wire v2 Sidecar tools and MCP servers", "zh-CN": "可直接调用 Wire v2 扩展与 MCP 工具节点" },
    ],
    capabilities: ["tools", "agent"],
    uiSlots: ["notifications", "agent-workbench"],
    securityNote: {
      en: "Every workflow step executes under explicit space permissions and audit logs.",
      "zh-CN": "每个流程节点均在显式空间权限下运行并记录完整审计轨迹。",
    },
  },
  {
    id: "core.bots",
    moduleId: "bots",
    iconKey: "core-bots",
    category: "workspace",
    marketGroup: "ai_agents",
    openRoute: "agent",
    defaultEnabled: true,
    title: { en: "Multi-Agent & Bots", "zh-CN": "多智能体与机器人" },
    tagline: {
      en: "Role-specialized space bots, system prompts, and delegated agent runs.",
      "zh-CN": "按角色定制的空间机器人、专属提示词与多智能体协同编排。",
    },
    summary: {
      en: "Configure dedicated domain bots per space with tailored instructions, allowed tool scopes, model fallback profiles, and @mention delegation.",
      "zh-CN": "为不同业务空间配置专属角色机器人，支持独立系统指令、工具白名单、模型容灾回退与 @提及协同委派。",
    },
    highlights: [
      { en: "Per-space bot roster with tailored personas and tool scopes", "zh-CN": "按空间维护专属机器人矩阵，独立配置角色指令与工具范围" },
      { en: "Seamless switching between Space Bots and Local CLI Harnesses", "zh-CN": "在 Agent 工作台内无缝切换空间机器人与本机 CLI 引擎" },
      { en: "Automatic model fallback and usage limit observability", "zh-CN": "内置模型容灾回退链与 Token 用量可观测性" },
    ],
    capabilities: ["agent", "tools", "memory"],
    uiSlots: ["agent-workbench", "home-view"],
    securityNote: {
      en: "Bots only inherit the invoking user's space ACLs and explicit tool grants.",
      "zh-CN": "机器人仅继承当前调用者的空间权限，绝不越权提权访问。",
    },
  },
];

export const OFFICIAL_REGISTRY_ENTRIES: readonly OfficialRegistryEntry[] = [
  {
    id: "fdbase.theme.tone-paper-light",
    slug: "tone-paper-light",
    iconKey: "tone-paper-light",
    species: "theme",
    tier: "declarative",
    version: "1.0.0",
    license: "Apache-2.0",
    platforms: ["desktop", "web", "mobile"],
    title: { en: "Tone Paper Light", "zh-CN": "Tone 纸白浅色" },
    tagline: {
      en: "Pure-JSON OKLCH Tone UI v1.3 light theme with warm paper surfaces.",
      "zh-CN": "纯 JSON OKLCH Tone UI v1.3 浅色主题：实底纸白层次与高对比度墨阶。",
    },
    summary: {
      en: "Pure-JSON OKLCH Tone UI v1.3 light theme built on warm paper surfaces, high-contrast ink hierarchy, and zero CSS/JS injection. Applies instantaneously per workspace.",
      "zh-CN": "纯 JSON OKLCH Tone UI v1.3 浅色主题：采用实底纸白层次与高对比度墨阶，严格零 JS/CSS 注入，安装后可随时在详情页或外观设置中切换。",
    },
    egressPolicy: {
      en: "Pure JSON OKLCH tokens — zero JavaScript, zero CSS injection, zero egress.",
      "zh-CN": "纯 JSON OKLCH 语义令牌，零 JavaScript、零任意 CSS 注入、严格零外网出站。",
    },
    paletteSwatches: [
      { token: "--background", hex: "#FFFFFF", oklch: "oklch(1 0 0)", label: { en: "Canvas", "zh-CN": "画布背景" } },
      { token: "--surface", hex: "#F6F6F6", oklch: "oklch(0.973 0 0)", label: { en: "Paper", "zh-CN": "纸面层级" } },
      { token: "--text", hex: "#1B1D21", oklch: "oklch(0.226 0.006 258)", label: { en: "Ink", "zh-CN": "主正文墨阶" } },
      { token: "--accent", hex: "#1B1D21", oklch: "oklch(0.226 0.006 258)", label: { en: "Accent", "zh-CN": "主强调色" } },
      { token: "--border", hex: "#E5E6E8", oklch: "oklch(0.226 0.006 258 / 0.08)", label: { en: "Border", "zh-CN": "分割边界" } },
    ],
    supplyChain: {
      signature: "Ed25519 (v1.0.0)",
      sha256: "a0e13d80796903a32b61836cfc2e571350230d958c4fc8063bdc63b9784b58cc",
      sizeBytes: 2264,
    },
    relatedSlugs: ["tone-obsidian-dark", "tone-slate-pro"],
  },
  {
    id: "fdbase.theme.tone-obsidian-dark",
    slug: "tone-obsidian-dark",
    iconKey: "tone-obsidian-dark",
    species: "theme",
    tier: "declarative",
    version: "1.0.0",
    license: "Apache-2.0",
    platforms: ["desktop", "web", "mobile"],
    title: { en: "Tone Obsidian Dark", "zh-CN": "Tone 黑曜深色" },
    tagline: {
      en: "Monotonic obsidian surface elevation, crisp AA contrast, and zero neon glare.",
      "zh-CN": "单调递升黑曜表面层次、WCAG AA 对比度与零眩光夜间阅读体验。",
    },
    summary: {
      en: "Pure-JSON OKLCH Tone UI v1.3 dark theme with monotonic obsidian surface elevation, crisp WCAG AA contrast, and zero neon glare.",
      "zh-CN": "纯 JSON OKLCH Tone UI v1.3 深色主题：单调递升黑曜表面层次、WCAG AA 对比度与零眩光夜间阅读体验。",
    },
    egressPolicy: {
      en: "Pure JSON OKLCH tokens — zero JavaScript, zero CSS injection, zero egress.",
      "zh-CN": "纯 JSON OKLCH 语义令牌，零 JavaScript、零任意 CSS 注入、严格零外网出站。",
    },
    paletteSwatches: [
      { token: "--background", hex: "#161616", oklch: "oklch(0.199 0 0)", label: { en: "Canvas", "zh-CN": "深色画布" } },
      { token: "--surface", hex: "#0D0D0D", oklch: "oklch(0.159 0 0)", label: { en: "Chrome", "zh-CN": "深黑顶栏" } },
      { token: "--text", hex: "#F5F5F5", oklch: "oklch(0.970 0 0)", label: { en: "Ink", "zh-CN": "主正文墨阶" } },
      { token: "--accent", hex: "#FFFFFF", oklch: "oklch(1 0 0)", label: { en: "Accent", "zh-CN": "主强调色" } },
      { token: "--border", hex: "#262626", oklch: "oklch(1 0 0 / 0.09)", label: { en: "Border", "zh-CN": "分割边界" } },
    ],
    supplyChain: {
      signature: "Ed25519 (v1.0.0)",
      sha256: "c10fb73e103288abb6333b5528288a658208f9c5a9366a13ff2f47ed06972753",
      sizeBytes: 2206,
    },
    relatedSlugs: ["tone-paper-light", "tone-slate-pro"],
  },
  {
    id: "fdbase.theme.tone-slate-pro",
    slug: "tone-slate-pro",
    iconKey: "tone-slate-pro",
    species: "theme",
    tier: "declarative",
    version: "1.0.0",
    license: "Apache-2.0",
    platforms: ["desktop", "web", "mobile"],
    title: { en: "Tone Slate Pro", "zh-CN": "Tone 专业石板" },
    tagline: {
      en: "Enterprise slate palette tuned for high-density tables and executive cockpits.",
      "zh-CN": "专为高密度业务多维表、审批工作台与经营驾驶舱调校的专业石板主题。",
    },
    summary: {
      en: "Pure-JSON OKLCH Tone UI v1.3 enterprise slate theme tuned for high-density operational tables, approvals, and executive cockpits.",
      "zh-CN": "纯 JSON OKLCH Tone UI v1.3 专业石板主题：专为高密度业务多维表、审批工作台与经营驾驶舱调校。",
    },
    egressPolicy: {
      en: "Pure JSON OKLCH tokens — zero JavaScript, zero CSS injection, zero egress.",
      "zh-CN": "纯 JSON OKLCH 语义令牌，零 JavaScript、零任意 CSS 注入、严格零外网出站。",
    },
    paletteSwatches: [
      { token: "--background", hex: "#F9FAFC", oklch: "oklch(0.988 0.003 248)", label: { en: "Canvas", "zh-CN": "石板画布" } },
      { token: "--surface", hex: "#F1F4F8", oklch: "oklch(0.964 0.006 248)", label: { en: "Surface", "zh-CN": "纸面层级" } },
      { token: "--text", hex: "#1B2432", oklch: "oklch(0.235 0.022 252)", label: { en: "Ink", "zh-CN": "主正文墨阶" } },
      { token: "--accent", hex: "#355C8C", oklch: "oklch(0.455 0.095 252)", label: { en: "Accent", "zh-CN": "石板主色" } },
      { token: "--border", hex: "#DDE3EC", oklch: "oklch(0.245 0.022 252 / 0.09)", label: { en: "Border", "zh-CN": "分割边界" } },
    ],
    supplyChain: {
      signature: "Ed25519 (v1.0.0)",
      sha256: "7c3c3c284f615aab75c3d75e38021a6f8172929f073e910f4bc2629ea5d0fafa",
      sizeBytes: 2366,
    },
    relatedSlugs: ["tone-paper-light", "tone-obsidian-dark"],
  },
];

export function formatPackageBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const kib = 1024;
  const mib = kib * 1024;
  if (bytes < kib) return `${Math.round(bytes)} B`;
  if (bytes < mib) return `${(bytes / kib).toFixed(1)} KiB`;
  return `${(bytes / mib).toFixed(2)} MiB`;
}

export interface MergePluginStoreInput {
  backendPlugins: PluginItem[];
  extensionCatalog: UnifiedExtensionEntry[];
  locale: LocaleId;
  activeThemeSlug?: string | null;
  installedThemes?: readonly StoreThemeSlug[];
  installedLocales?: readonly LocaleId[];
  installedPacks?: readonly LocalePackDescriptor[];
  activeLocale?: LocaleId;
}

function matchBackendPlugin(meta: CorePluginMeta, list: PluginItem[]): PluginItem | undefined {
  return list.find(
    (p) =>
      p.id === meta.id ||
      p.id === meta.moduleId ||
      p.module_id === meta.moduleId ||
      p.id.toLowerCase() === `core.${meta.moduleId}` ||
      isSamePluginId(p.id, meta.id),
  );
}

function buildHaystack(parts: (string | undefined | null)[]): string {
  return parts
    .filter((p): p is string => Boolean(p && p.trim()))
    .join(" ")
    .toLowerCase();
}

function networkPolicyLabel(policy: string, locale: LocaleId): string {
  const norm = policy.trim().toLowerCase();
  if (norm === "none") return locale === "zh-CN" ? "零外网出站" : "Zero Egress";
  if (norm === "allowlist") return locale === "zh-CN" ? "域名白名单" : "Allowlist Egress";
  return locale === "zh-CN" ? "受控网络" : "Managed Network";
}

function runtimeLabelForDriver(driver: string, locale: LocaleId): string {
  switch (driver.trim().toLowerCase()) {
    case "sidecar":
      return locale === "zh-CN" ? "纯 Rust Sidecar" : "Pure-Rust Sidecar";
    case "wasm":
      return locale === "zh-CN" ? "Wasmtime 沙盒" : "Wasmtime Sandbox";
    default:
      return locale === "zh-CN" ? "空间扩展" : "Extension";
  }
}

function isExcludedNonPluginDriver(driver: string, id?: string): boolean {
  const norm = driver.trim().toLowerCase();
  const lowerId = (id ?? "").trim().toLowerCase();
  return (
    norm === "mcp" ||
    norm === "skill" ||
    norm === "harness" ||
    norm === "template" ||
    lowerId.startsWith("mcp.") ||
    lowerId.startsWith("skill.") ||
    lowerId.startsWith("harness:") ||
    lowerId.startsWith("fdbase.template.")
  );
}

/** Returns child plugins belonging to a parent plugin (strictly depth <= 2). */
export function resolveChildPlugins(
  parent: StorePluginItem,
  allItems: readonly StorePluginItem[],
): StorePluginItem[] {
  if (!isParentContainerPlugin(parent.id)) return [];
  return allItems.filter((candidate) => {
    if (candidate.id === parent.id) return false;
    const pid = resolvePluginParentId(candidate.id, candidate.parentId);
    return Boolean(pid && isSamePluginId(pid, parent.id));
  });
}

/** Returns the parent plugin for a child plugin, or null for top-level plugins. */
export function resolveParentPlugin(
  item: StorePluginItem,
  allItems: readonly StorePluginItem[],
): StorePluginItem | null {
  const pid = resolvePluginParentId(item.id, item.parentId);
  if (!pid) return null;
  return allItems.find((candidate) => isSamePluginId(candidate.id, pid)) ?? null;
}

/**
 * Merges live backend space plugins, unified extension catalog entries, G0 theme packs,
 * and G0 language packs into a single strictly-normalized marketplace list.
 */
export function mergePluginStoreCatalog(input: MergePluginStoreInput): StorePluginItem[] {
  const {
    backendPlugins,
    extensionCatalog,
    locale,
    activeThemeSlug,
    installedThemes,
    installedLocales,
    installedPacks,
    activeLocale,
  } = input;
  const isZh = locale === "zh-CN";
  const items: StorePluginItem[] = [];
  const matchedBackendIds = new Set<string>();
  const matchedCatalogIds = new Set<string>();

  // 1. Built-in Core Modules (hydrated with live backend installed & parent-child hierarchy state)
  for (const meta of CORE_PLUGIN_META) {
    const live = matchBackendPlugin(meta, backendPlugins);
    if (live) matchedBackendIds.add(live.id);
    const catalogHit = extensionCatalog.find(
      (e) => e.id === meta.id || e.id === meta.moduleId || isSamePluginId(e.id, meta.id),
    );
    if (catalogHit) matchedCatalogIds.add(catalogHit.id);
    const hierarchy = resolveBackendPluginHierarchy(
      live ?? {
        id: meta.id,
        module_id: meta.moduleId,
        name: meta.id,
        description: "",
        enabled: meta.defaultEnabled,
      },
      backendPlugins,
    );
    const enabled = hierarchy.effectiveEnabled;
    const installed = hierarchy.selfEnabled;
    const title = pickLocalized(meta.title, locale);
    const secondaryTitle = isZh ? meta.title.en : meta.title["zh-CN"];
    const tagline = pickLocalized(meta.tagline, locale);
    const summary = pickLocalized(meta.summary, locale);
    const highlights = meta.highlights.map((h) => pickLocalized(h, locale));
    const securityNote = pickLocalized(meta.securityNote, locale);
    const capabilities = catalogHit?.capabilities?.length ? catalogHit.capabilities : meta.capabilities;
    const uiSlots = catalogHit?.ui_slots?.length ? catalogHit.ui_slots : meta.uiSlots;

    items.push({
      id: meta.id,
      slug: meta.id,
      kind: "core",
      marketGroup: meta.marketGroup,
      developer: isZh ? "FDBase 官方" : "FDBase Official",
      openRoute: meta.openRoute,
      iconKey: meta.iconKey,
      moduleId: meta.moduleId,
      title,
      secondaryTitle,
      tagline,
      summary,
      version: live?.version ? `v${live.version.replace(/^v/, "")}` : isZh ? "内置 v1.0" : "Core v1.0",
      originLabel: isZh ? "核心插件" : "Core Plugin",
      runtimeLabel: isZh ? "核心插件" : "Core Plugin",
      securityLabel: isZh ? "PG17 空间隔离" : "PG17 Space ACL",
      platforms: ["desktop", "web", "mobile"],
      status: installed ? "installed" : "available",
      installed,
      canUninstall: installed,
      enabled,
      parentId: hierarchy.parentId,
      selfEnabled: hierarchy.selfEnabled,
      effectiveEnabled: hierarchy.effectiveEnabled,
      inheritedDisabled: hierarchy.inheritedDisabled,
      toggleable: true,
      backendPluginId: live?.id ?? meta.id,
      highlights,
      capabilities,
      uiSlots,
      securityNote,
      searchHaystack: buildHaystack([
        meta.id,
        meta.moduleId,
        meta.title.en,
        meta.title["zh-CN"],
        meta.tagline.en,
        meta.tagline["zh-CN"],
        meta.category,
        ...capabilities,
        live?.name,
        live?.description,
      ]),
    });
  }

  // 2. Official G0 Appearance Theme Packs (uniform install / uninstall lifecycle)
  const resolvedInstalledThemes = new Set<string>(
    installedThemes && installedThemes.length > 0
      ? installedThemes
      : activeThemeSlug
        ? [activeThemeSlug]
        : ["tone-paper-light"],
  );
  if (activeThemeSlug) {
    resolvedInstalledThemes.add(activeThemeSlug);
  }
  const canUninstallAnyTheme = resolvedInstalledThemes.size > 1;

  for (const entry of OFFICIAL_REGISTRY_ENTRIES) {
    const catalogHit = extensionCatalog.find((e) => e.id === entry.id || e.id === entry.slug);
    if (catalogHit) matchedCatalogIds.add(catalogHit.id);
    const liveBackend = backendPlugins.find((p) => p.id === entry.id || p.id === entry.slug);
    if (liveBackend) matchedBackendIds.add(liveBackend.id);

    const isThemeInstalled =
      entry.species === "theme"
        ? resolvedInstalledThemes.has(entry.slug) || resolvedInstalledThemes.has(entry.id)
        : Boolean(
            (catalogHit && (catalogHit.status === "connected" || catalogHit.status === "active")) ||
              (liveBackend && liveBackend.enabled),
          );
    const isActiveTheme =
      entry.species === "theme" &&
      isThemeInstalled &&
      Boolean(activeThemeSlug && (activeThemeSlug === entry.slug || activeThemeSlug === entry.id));
    const canUninstallTheme = entry.species === "theme" && isThemeInstalled && canUninstallAnyTheme;

    const title = pickLocalized(entry.title, locale);
    const secondaryTitle = isZh ? entry.title.en : entry.title["zh-CN"];
    const tagline = pickLocalized(entry.tagline, locale);
    const summary = pickLocalized(entry.summary, locale);
    const runtimeLabel =
      entry.species === "theme"
        ? isZh
          ? "外观主题"
          : "Theme Pack"
        : isZh
          ? "纯 Rust Sidecar"
          : "Pure-Rust Sidecar";

    items.push({
      id: entry.id,
      slug: entry.slug,
      kind: entry.species,
      marketGroup: entry.species === "theme" ? "themes" : "dev_tools",
      developer: isZh ? "FDBase 官方" : "FDBase Official",
      iconKey: entry.iconKey,
      title,
      secondaryTitle,
      tagline,
      summary,
      version: `v${entry.version}`,
      originLabel: isZh ? `FDBase 官方 · ${entry.license}` : `FDBase Official · ${entry.license}`,
      runtimeLabel,
      securityLabel: isZh ? "零外网出站" : "Zero Egress",
      platforms: entry.platforms,
      status: isThemeInstalled ? "installed" : "available",
      installed: isThemeInstalled,
      canUninstall: entry.species === "theme" ? canUninstallTheme : isThemeInstalled,
      enabled: isThemeInstalled,
      toggleable: false,
      installCommand: entry.installCommand,
      securityNote: pickLocalized(entry.egressPolicy, locale),
      resourceEnvelope: entry.resourceEnvelope,
      scopes: entry.scopes,
      publicRoutes: entry.publicRoutes,
      tools: entry.tools?.map((tool) => ({
        name: tool.name,
        risk: tool.risk,
        description: pickLocalized(tool.description, locale),
      })),
      paletteSwatches: entry.paletteSwatches?.map((sw) => ({
        token: sw.token,
        hex: sw.hex,
        oklch: sw.oklch,
        label: pickLocalized(sw.label, locale),
      })),
      vaultSecrets: entry.vaultSecrets?.map((sec) => ({
        key: sec.key,
        label: sec.label,
        description: pickLocalized(sec.description, locale),
      })),
      supplyChain: entry.supplyChain,
      relatedSlugs: entry.relatedSlugs,
      isActiveTheme: isActiveTheme || undefined,
      themePack:
        entry.species === "theme"
          ? {
              slug: entry.slug as StoreThemeSlug,
              installed: isThemeInstalled,
              isActive: isActiveTheme,
              canUninstall: canUninstallTheme,
            }
          : undefined,
      searchHaystack: buildHaystack([
        entry.id,
        entry.slug,
        entry.title.en,
        entry.title["zh-CN"],
        entry.tagline.en,
        entry.tagline["zh-CN"],
        entry.species,
        entry.installCommand,
        ...(entry.tools?.map((t) => t.name) ?? []),
      ]),
    });
  }

  // 3. G0 Declarative Language Packs (Official + Disk Community Packs)
  items.push(
    ...buildLocalePackStoreItems({
      locale,
      installedLocales,
      installedPacks,
      activeLocale: activeLocale ?? locale,
    }),
  );

  // 4. Dynamic Extension Catalog entries (Third-Party Sidecars / Wire Plugins only)
  for (const ext of extensionCatalog) {
    if (matchedCatalogIds.has(ext.id)) continue;
    if (ext.source === "core" || ext.driver === "builtin") continue;
    if (isExcludedNonPluginDriver(ext.driver, ext.id)) continue;

    const isInstalled = ext.status === "connected" || ext.status === "active" || ext.enabled;
    items.push({
      id: ext.id,
      slug: ext.id,
      kind: "plugin",
      marketGroup: "dev_tools",
      developer:
        ext.source === "wire"
          ? isZh
            ? "社区贡献"
            : "Community"
          : isZh
            ? "FDBase 官方"
            : "FDBase Official",
      iconKey: null,
      title: ext.name || ext.id,
      tagline: ext.description || runtimeLabelForDriver(ext.driver, locale),
      summary: ext.description || runtimeLabelForDriver(ext.driver, locale),
      version: ext.version ? `v${ext.version.replace(/^v/, "")}` : ext.grade || "G1",
      originLabel: isZh ? `扩展插件 · ${ext.source.toUpperCase()}` : `Extension · ${ext.source.toUpperCase()}`,
      runtimeLabel: runtimeLabelForDriver(ext.driver, locale),
      securityLabel: networkPolicyLabel(ext.network_policy, locale),
      platforms: ["desktop", "web"],
      status: isInstalled ? "installed" : "available",
      installed: isInstalled,
      canUninstall: isInstalled,
      enabled: ext.enabled,
      toggleable: true,
      backendPluginId: ext.id,
      capabilities: ext.capabilities,
      uiSlots: ext.ui_slots,
      searchHaystack: buildHaystack([
        ext.id,
        ext.name,
        ext.description,
        ext.driver,
        ext.source,
        ...ext.capabilities,
      ]),
    });
  }

  // 5. Unmatched extra backend plugins (e.g. core.agent.harness or custom space-level sidecars)
  for (const bp of backendPlugins) {
    if (matchedBackendIds.has(bp.id)) continue;
    const driver = (bp.driver ?? bp.category ?? "sidecar").toLowerCase();
    const lowerBpId = bp.id.toLowerCase();
    const isCoreSub = lowerBpId.startsWith("core.");
    if (!isCoreSub && isExcludedNonPluginDriver(driver, bp.id)) continue;

    const kind: StorePluginKind = isCoreSub || driver === "builtin" || driver === "core" ? "core" : "plugin";
    const hierarchy = resolveBackendPluginHierarchy(bp, backendPlugins);
    const effective = hierarchy.effectiveEnabled;
    const installed = isCoreSub ? hierarchy.selfEnabled : effective;

    items.push({
      id: bp.id,
      slug: bp.id,
      kind,
      marketGroup: isCoreSub ? "ai_agents" : "dev_tools",
      developer: isCoreSub ? (isZh ? "FDBase 官方" : "FDBase Official") : isZh ? "社区贡献" : "Community",
      iconKey: isCoreSub && lowerBpId.includes("harness") ? "core-harness" : null,
      moduleId: bp.module_id,
      title: bp.name || bp.id,
      tagline:
        bp.description ||
        (isCoreSub
          ? isZh
            ? "绑定本机算力节点与受控执行环境。"
            : "Bind local compute nodes and supervised execution environments."
          : runtimeLabelForDriver(driver, locale)),
      summary: bp.description || (isCoreSub ? bp.name || bp.id : runtimeLabelForDriver(driver, locale)),
      version: bp.version ? `v${bp.version.replace(/^v/, "")}` : bp.tier ?? "v1.0",
      originLabel: isCoreSub ? (isZh ? "核心子插件" : "Core Child Plugin") : isZh ? "空间扩展插件" : "Space Extension",
      runtimeLabel: isCoreSub ? (isZh ? "核心子插件" : "Core Child Plugin") : runtimeLabelForDriver(driver, locale),
      securityLabel: isZh ? "PG17 空间隔离" : "PG17 Space ACL",
      platforms: ["desktop", "web"],
      status: installed ? "installed" : "available",
      installed,
      canUninstall: installed,
      enabled: effective,
      parentId: hierarchy.parentId,
      selfEnabled: hierarchy.selfEnabled,
      effectiveEnabled: hierarchy.effectiveEnabled,
      inheritedDisabled: hierarchy.inheritedDisabled,
      toggleable: true,
      backendPluginId: bp.id,
      searchHaystack: buildHaystack([bp.id, bp.name, bp.description, bp.category, bp.driver]),
    });
  }

  return items;
}
