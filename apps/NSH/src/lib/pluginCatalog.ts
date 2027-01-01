/**
 * Official FDBase Plugin Store catalog & runtime merge utilities for NSH Desktop.
 *
 * Self-contained typed metadata for:
 * - 16 built-in Core modules (`CORE_PLUGIN_META`, including `core.workspace` host container)
 * - 10 official Registry entries (`OFFICIAL_REGISTRY_ENTRIES`: 3 Sidecars + 4 Templates + 3 Themes)
 * - Live merge with `/api/v1/plugins`, `/api/v1/extensions/catalog`, and local CLI Harnesses.
 */
import type { PluginIconKey } from "../ui/PluginIcon";
import type { LocaleId, MessageKey } from "./i18n";
import type {
  FitoutInstallSummary,
  HarnessAgentInfo,
  McpServerSummary,
  PluginItem,
  SkillSummary,
  UnifiedExtensionEntry,
  WorkbenchRoute,
} from "./types";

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
  | "local_engines"
  | "templates"
  | "themes";

export const PLUGIN_MARKET_GROUP_ORDER: readonly PluginMarketGroup[] = [
  "ai_agents",
  "knowledge_docs",
  "data_extraction",
  "team_collab",
  "integration_auto",
  "dev_tools",
  "local_engines",
  "templates",
  "themes",
] as const;

export const PLUGIN_MARKET_GROUP_LABEL_KEY: Record<PluginMarketGroup, MessageKey> = {
  ai_agents: "settings.plugins.group.aiAgents",
  knowledge_docs: "settings.plugins.group.knowledgeDocs",
  data_extraction: "settings.plugins.group.dataExtraction",
  team_collab: "settings.plugins.group.teamCollab",
  integration_auto: "settings.plugins.group.integrationAuto",
  dev_tools: "settings.plugins.group.devTools",
  local_engines: "settings.plugins.group.localEngines",
  templates: "settings.plugins.group.templates",
  themes: "settings.plugins.group.themes",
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

export type RegistrySpecies = "plugin" | "template" | "theme";

export interface RegistryToolSpec {
  name: string;
  risk: "read_only" | "write_requires_approval";
  description: LocalizedText;
}

export interface RegistryDataModelSpec {
  tableName: string;
  label: string;
  fieldCount: number;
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
  installCommand: string;
  resourceEnvelope?: string;
  scopes?: string[];
  publicRoutes?: string[];
  tools?: RegistryToolSpec[];
  dataModels?: RegistryDataModelSpec[];
  paletteSwatches?: RegistryPaletteSwatch[];
  vaultSecrets?: RegistryVaultSecretSpec[];
  supplyChain: {
    signature: string;
    sha256: string;
    sizeBytes: number;
  };
  relatedSlugs: string[];
}

export type StorePluginCategory =
  | "all"
  | "core"
  | "mcp"
  | "skill"
  | "plugin"
  | "template"
  | "theme"
  | "harness";
export type StorePluginKind =
  | "core"
  | "mcp"
  | "skill"
  | "plugin"
  | "template"
  | "theme"
  | "harness";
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
  enabled: boolean;
  toggleable: boolean;
  backendPluginId?: string;
  installCommand?: string;
  highlights?: string[];
  capabilities?: string[];
  uiSlots?: string[];
  securityNote?: string;
  resourceEnvelope?: string;
  scopes?: string[];
  publicRoutes?: string[];
  tools?: { name: string; risk: "read_only" | "write_requires_approval"; description: string }[];
  dataModels?: RegistryDataModelSpec[];
  paletteSwatches?: { token: string; hex: string; oklch: string; label: string }[];
  vaultSecrets?: { key: string; label: string; description: string }[];
  supplyChain?: { signature: string; sha256: string; sizeBytes: number };
  relatedSlugs?: string[];
  harnessCommand?: string;
  harnessTier?: "L1" | "L2" | "L3";
  mcpServer?: McpServerSummary;
  skillRecord?: SkillSummary;
  fitoutInstall?: FitoutInstallSummary;
  isActiveTheme?: boolean;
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
    title: { en: "Unified Knowledge Workspace", "zh-CN": "统一知识库工作区" },
    tagline: {
      en: "Unified workspace tree hosting pages, tables, files, meetings, and embedded blocks.",
      "zh-CN": "统一知识管理宿主容器：混排嵌套文档、多维表、文件、会议与跨类型互嵌。",
    },
    summary: {
      en: "Host container plugin (ADR-0005) managing workspace_nodes hierarchy, aggregated + New creation, breadcrumbs, and workspace_node / editor_embed UI slots while keeping underlying plugin data isolated.",
      "zh-CN": "知识管理宿主容器插件（ADR-0005），维护 workspace_nodes 极薄树骨架、聚合新建、面包屑与 workspace_node / editor_embed 受控槽位；停用时仅隐藏入口，底层文档与表数据零丢失。",
    },
    highlights: [
      { en: "Single mixed-nesting tree for pages, multidimensional tables, files, and media", "zh-CN": "文档、多维表格与文件混排嵌套于同一棵工作区树" },
      { en: "Extensible via workspace_node and editor_embed UI slots without cross-module coupling", "zh-CN": "通过 workspace_node 与 editor_embed 槽位扁平挂载知识子插件" },
      { en: "Non-destructive toggle hides workspace chrome without deleting underlying data", "zh-CN": "按空间随时启停，关闭后退化为纯 AI Agent 工作台且底层数据零损" },
    ],
    capabilities: ["data", "ui"],
    uiSlots: ["workspace_node", "editor_embed", "command-palette"],
    securityNote: {
      en: "Stores only space-scoped tree topology (`workspace_nodes`) with zero cross-module foreign keys.",
      "zh-CN": "仅存储空间级树骨架（workspace_nodes），严守零跨模块外键与 PG17 空间权限隔离。",
    },
  },
  {
    id: "core.kb",
    moduleId: "kb",
    iconKey: "core-kb",
    category: "knowledge",
    marketGroup: "knowledge_docs",
    openRoute: "workspace",
    defaultEnabled: true,
    title: { en: "Knowledge Base", "zh-CN": "AI 知识馆" },
    tagline: {
      en: "Space-scoped document spaces, block editing, and PG17 ACL isolation.",
      "zh-CN": "基于空间隔离的企业知识库、富块编辑与 PostgreSQL 17 权限控制。",
    },
    summary: {
      en: "Hierarchical folders, ProseMirror rich Markdown pages, WikiLinks, backlinks, and full-text hybrid search backed by PostgreSQL 17 single source of truth.",
      "zh-CN": "支持多级目录、富文本与 Markdown 双模编辑、双链与反向链接，以及基于 PG17 单真源的全文与语义检索。",
    },
    highlights: [
      { en: "Native rich block editor with bidirectional [[WikiLinks]]", "zh-CN": "原生富块文档编辑，内置 [[双链]] 与反向引用索引" },
      { en: "Unified file & page tree with instant full-text search", "zh-CN": "文件夹、页面与附件统一树形管理与毫秒级全文检索" },
      { en: "Strict space-scoped RLS & version history tracking", "zh-CN": "严格按空间隔离权限，完整保留版本演进记录" },
    ],
    capabilities: ["data", "memory", "ui"],
    uiSlots: ["workspace_node", "editor_embed", "pages-view", "files-view", "command-palette"],
    securityNote: {
      en: "All documents are stored in PostgreSQL 17 with per-space permission enforcement.",
      "zh-CN": "所有文档均存储于 PostgreSQL 17 单真源并按空间执行行级权限控制。",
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
    id: "core.projects",
    moduleId: "projects",
    iconKey: "core-projects",
    category: "workspace",
    marketGroup: "team_collab",
    openRoute: "workspace",
    defaultEnabled: false,
    title: { en: "Engineering Issues & Sprints", "zh-CN": "研发工单 / Issue 追踪" },
    tagline: {
      en: "Linear-style issue tracker for engineering teams (use Multidimensional Tables for general tasks).",
      "zh-CN": "Linear 模式研发工单与迭代追踪（通用任务请走多维表，研发团队按需开启）。",
    },
    summary: {
      en: "Optional Linear-mode issue tracking with KEY-123 identifiers, strict 6-state workflows, and Git/Agent Worktree links. Use Multidimensional Tables for general tasks and lightweight projects; enable on demand for engineering spaces.",
      "zh-CN": "面向专业研发团队的 Linear 模式工单追踪器，提供 KEY-123 自增工单号、强 6 态状态机与 Git/Agent Worktree 联动。通用任务与轻量项目请统一使用多维业务表，研发团队按需开启。",
    },
    highlights: [
      { en: "KEY-123 issue identifiers and strict 6-state engineering workflow", "zh-CN": "KEY-123 自增工单编号与标准 6 态研发流转" },
      { en: "General tasks belong in Multidimensional Tables to avoid split mental models", "zh-CN": "通用任务统一走多维表与预设模板，按需启用避免心智分裂" },
      { en: "Links directly to Git branches, PR diffs, and Agent Worktree runs", "zh-CN": "直连 Git 分支、PR Diff 与 Agent Worktree 自动化执行" },
    ],
    capabilities: ["data", "ui"],
    uiSlots: ["workspace_node", "tables-view", "home-view"],
    securityNote: {
      en: "Project boards inherit space ACLs and full change audit trails.",
      "zh-CN": "项目看板继承空间权限体系，所有状态变更留存审计日志。",
    },
  },
  {
    id: "core.collab",
    moduleId: "collab",
    iconKey: "core-collab",
    category: "workspace",
    marketGroup: "team_collab",
    defaultEnabled: true,
    title: { en: "Collaboration & Reviews", "zh-CN": "协同评论与批注" },
    tagline: {
      en: "Inline comments, @mentions, review threads, and live activity alerts.",
      "zh-CN": "行内批注、@提及、评审讨论串与实时变更提醒。",
    },
    summary: {
      en: "Collaborate asynchronously on documents and records with anchored review comments, @mentions, resolution states, and real-time SSE notifications.",
      "zh-CN": "围绕文档与记录开展异步评审，支持行内锚点批注、@成员提醒、讨论串闭环与实时系统事件推送。",
    },
    highlights: [
      { en: "Anchored inline comments and threaded discussions", "zh-CN": "支持文档行内锚点批注与嵌套评审讨论串" },
      { en: "@mentions route directly to desktop Notification Center", "zh-CN": "@提及自动推送至桌面通知中心，减少跨群漏看" },
      { en: "Can be disabled cleanly in solo personal workspaces", "zh-CN": "个人单人空间可一键关闭，保持界面极简安静" },
    ],
    capabilities: ["ui"],
    uiSlots: ["notifications", "pages-view"],
    securityNote: {
      en: "Comments and notifications are strictly filtered by space read permissions.",
      "zh-CN": "评论与通知严格受空间可读权限约束。",
    },
  },
  {
    id: "core.refinery",
    moduleId: "refinery",
    iconKey: "core-refinery",
    category: "knowledge",
    marketGroup: "knowledge_docs",
    openRoute: "files",
    defaultEnabled: true,
    title: { en: "Document Refinery", "zh-CN": "文档精炼引擎" },
    tagline: {
      en: "Built-in chunking, metadata extraction, and normalized DocIr pipelines.",
      "zh-CN": "内置文档切分、元数据提取与标准化 DocIr 精炼流水线。",
    },
    summary: {
      en: "Transforms uploaded documents and notes into normalized DocIr blocks with clean structural headings, table slices, and provenance anchors for accurate AI retrieval.",
      "zh-CN": "将上传的文档与笔记自动精炼为标准 DocIr 结构化块，保留章节层级、表格切片与精确出处锚点，显著提升 AI 问答准确度。",
    },
    highlights: [
      { en: "Deterministic structure-aware chunking without losing tables", "zh-CN": "按文档结构确定性切分，完整保留表格与标题上下文" },
      { en: "Pairs seamlessly with Office Refinery sidecar for binary docs", "zh-CN": "可与 Office Refinery 边车无缝联动，解析复杂二进制 Office 文档" },
      { en: "Exact source provenance attached to every refined segment", "zh-CN": "每个精炼片段均附带精确页码与文档来源锚点" },
    ],
    capabilities: ["data", "memory"],
    uiSlots: ["files-view", "pages-view"],
    securityNote: {
      en: "Runs locally inside the FDBase Rust kernel with zero third-party document upload.",
      "zh-CN": "完全运行于 FDBase Rust 内核内部，文档不外传第三方云服务。",
    },
  },
  {
    id: "core.gitkb",
    moduleId: "gitkb",
    iconKey: "core-gitkb",
    category: "knowledge",
    marketGroup: "dev_tools",
    defaultEnabled: true,
    title: { en: "Git Knowledge Sync", "zh-CN": "Git 知识库同步" },
    tagline: {
      en: "Two-way Markdown & docs synchronization with Git repositories.",
      "zh-CN": "与 Git 代码仓库双向同步 Markdown 工程文档与变更历史。",
    },
    summary: {
      en: "Keep architecture docs, ADRs, and runbooks in sync between your Git repositories and FDBase Knowledge Base with full commit history and diff visibility.",
      "zh-CN": "让代码仓库中的架构文档、ADR 与运维手册与 FDBase 知识馆保持双向同步，保留完整提交记录与差异视图。",
    },
    highlights: [
      { en: "Bidirectional Markdown sync with branch & commit tracking", "zh-CN": "支持指定分支双向同步 Markdown，完整映射提交历史" },
      { en: "Native diff inspection inside Agent Workbench", "zh-CN": "在 Agent 工作台内可直接查看文档与代码差异" },
      { en: "Ideal for engineering handbooks and Living Wiki workflows", "zh-CN": "专为工程文档、ADR 与活水知识库场景打造" },
    ],
    capabilities: ["data", "tools"],
    uiSlots: ["pages-view", "agent-workbench"],
    securityNote: {
      en: "Local repo access is gated by FolderTrustStore and OS Keychain credentials.",
      "zh-CN": "本地仓库访问受信任目录机制约束，凭据仅存系统钥匙串。",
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
    id: "core.ontology",
    moduleId: "ontology",
    iconKey: "core-ontology",
    category: "enterprise",
    marketGroup: "data_extraction",
    openRoute: "memory",
    defaultEnabled: true,
    title: { en: "Enterprise Ontology", "zh-CN": "企业数据本体" },
    tagline: {
      en: "Semantic object types, Kinetic writeback actions, and Fit-Out overlays.",
      "zh-CN": "语义对象建模、Kinetic 受控写回动作与三层精装叠加。",
    },
    summary: {
      en: "Model core business entities, relations, and governed writeback actions on top of structured tables so AI agents reason over real operational semantics.",
      "zh-CN": "在多维业务表之上定义企业核心实体、关联关系与受控写回动作，让 AI 与工作流基于统一业务语义安全协作。",
    },
    highlights: [
      { en: "Typed object definitions and cross-table relation graphs", "zh-CN": "强类型业务对象建模与跨表关联图谱" },
      { en: "Kinetic governed writeback actions with approval policies", "zh-CN": "受控 Kinetic 写回动作，确保数据修改合规可审计" },
      { en: "RFC 7396 Fit-Out overlays preserve tenant customizations", "zh-CN": "三层精装叠加模型，模板升级绝不覆盖企业自定义字段" },
    ],
    capabilities: ["data", "tools", "memory"],
    uiSlots: ["tables-view", "memory-view"],
    securityNote: {
      en: "Ontology actions enforce server-side RBAC and transactional PG17 writes.",
      "zh-CN": "本体动作由服务端强校验 RBAC，并在 PG17 事务内原子提交。",
    },
  },
  {
    id: "core.connectors",
    moduleId: "connectors",
    iconKey: "core-connectors",
    category: "integration",
    marketGroup: "integration_auto",
    defaultEnabled: true,
    title: { en: "External Connectors", "zh-CN": "外部连接器框架" },
    tagline: {
      en: "Incremental cursor sync, ACL mirroring, and egress-audited runtime.",
      "zh-CN": "增量游标同步、源系统权限镜像与严格出网白名单托管。",
    },
    summary: {
      en: "Ingest external business data sources incrementally while mirroring source ACLs and enforcing strict per-connector domain egress allowlists.",
      "zh-CN": "以增量游标方式持续同步外部数据源，完整镜像源系统访问权限，并强制执行连接器级出网域名白名单。",
    },
    highlights: [
      { en: "Incremental cursor synchronization minimizes API load", "zh-CN": "增量游标同步机制，降低外部接口开销并支持断点续传" },
      { en: "Source ACL mirroring preserves least-privilege visibility", "zh-CN": "同步镜像源系统权限，维持最小权限可见原则" },
      { en: "Vault-managed credentials with strict egress allowlisting", "zh-CN": "凭据由 Vault 统一加密托管，仅允许白名单域名出站" },
    ],
    capabilities: ["data", "tools"],
    uiSlots: ["settings-plugins"],
    securityNote: {
      en: "Every outbound connector call is gated by an explicit domain allowlist.",
      "zh-CN": "所有外部连接请求均受显式域名白名单与审计日志约束。",
    },
  },
  {
    id: "core.channels",
    moduleId: "channels",
    iconKey: "core-channels",
    category: "integration",
    marketGroup: "integration_auto",
    defaultEnabled: true,
    title: { en: "IM Channels Gateway", "zh-CN": "IM 消息通道网关" },
    tagline: {
      en: "Unified routing for MCP, SKILL.md, and IM/Email channel adapters.",
      "zh-CN": "支持 MCP、SKILL.md 与 IM/邮件通道适配器的统一消息路由。",
    },
    summary: {
      en: "Bridge enterprise IM tools and email channels into FDBase spaces with interactive HITL approval cards and consistent workspace permission guardrails.",
      "zh-CN": "将企业 IM 群聊与邮件渠道接入 FDBase 工作空间，支持在聊天端直接完成交互式审批卡片回调与合规问答。",
    },
    highlights: [
      { en: "Interactive HITL approval callbacks directly inside IM chats", "zh-CN": "支持在 IM 对话中直接响应人工审批卡片" },
      { en: "Pluggable adapters for Feishu, WeCom, Email, and custom bots", "zh-CN": "兼容飞书、企微、邮件及社区自定义消息通道适配器" },
      { en: "Channel-level sandboxing prevents leaking private space data", "zh-CN": "按频道隔离上下文边界，防止公开群聊误泄私密数据" },
    ],
    capabilities: ["agent", "tools"],
    uiSlots: ["notifications", "agent-workbench"],
    securityNote: {
      en: "Inbound webhook payloads require signature verification and replay checks.",
      "zh-CN": "入站消息回调强制签名校验与防重放保护。",
    },
  },
  {
    id: "core.devstudio",
    moduleId: "devstudio",
    iconKey: "core-devstudio",
    category: "developer",
    marketGroup: "dev_tools",
    defaultEnabled: true,
    title: { en: "Developer Studio & MCP", "zh-CN": "开发者工坊与 MCP" },
    tagline: {
      en: "Wire v2 JSON-RPC 2.0 plugin bridge, Wasmtime sandbox, and MCP tools.",
      "zh-CN": "Wire v2 JSON-RPC 2.0 插件桥、Wasmtime 沙盒与 MCP 工具生态。",
    },
    summary: {
      en: "Inspect connected Wire v2 sidecars, register external MCP tool servers, manage SKILL.md packages, and build custom space extensions with OSDK.",
      "zh-CN": "统一管理 Wire v2 边车扩展、外部 MCP 工具服务与 SKILL.md 技能包，为开发者提供安全可控的扩展调试与集成能力。",
    },
    highlights: [
      { en: "Wire v2 reverse-WebSocket JSON-RPC 2.0 extension bridge", "zh-CN": "内置 Wire v2 反向 WebSocket JSON-RPC 2.0 扩展通信桥" },
      { en: "Native MCP server discovery & Wasmtime sandboxed runtime", "zh-CN": "原生接入 MCP 工具服务并支持 Wasmtime 安全沙盒" },
      { en: "Full OpenAPI & OSDK typing for custom internal automations", "zh-CN": "完整 OpenAPI 与 OSDK 类型契约，方便企业二次开发" },
    ],
    capabilities: ["tools", "agent", "ui"],
    uiSlots: ["settings-plugins", "agent-workbench"],
    securityNote: {
      en: "Extension permissions are scoped per space with G0–G3 capability grading.",
      "zh-CN": "扩展按 G0–G3 自由度分级授权，并在空间粒度严格收敛权限。",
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
    id: "ext-office-refinery",
    slug: "ext-office-refinery",
    iconKey: "ext-office-refinery",
    species: "plugin",
    tier: "sidecar",
    version: "1.0.0",
    license: "Apache-2.0",
    platforms: ["desktop", "web", "mobile"],
    title: { en: "Office Refinery", "zh-CN": "Office 文档解析与生成引擎" },
    tagline: {
      en: "Pure-Rust zero-egress sidecar for DOCX/XLSX/PPTX/PDF parsing & offline generation.",
      "zh-CN": "纯 Rust 零外网 Office 边车：解析 DOCX/XLSX/PPTX/PDF 并离线生成标准文档。",
    },
    summary: {
      en: "Pure-Rust zero-egress Wire v2 sidecar that parses DOCX, XLSX, PPTX, and PDF files into structured DocIr JSON and generates clean OOXML DOCX/XLSX files completely offline.",
      "zh-CN": "纯 Rust 零外网出站 Office 文档边车：将 DOCX/XLSX/PPTX/PDF 高保真解析为结构化 DocIr，并支持完全离线生成标准 OOXML DOCX 与 XLSX 文档。",
    },
    egressPolicy: {
      en: "Strictly zero external network egress (100% air-gapped capable).",
      "zh-CN": "严格零外网出站，完整支持纯内网与气隙环境运行。",
    },
    installCommand: "fdbase plugin install ext-office-refinery",
    resourceEnvelope: "2000m CPU · 512 MiB RAM",
    scopes: ["tools", "http"],
    publicRoutes: ["/api/office/parse"],
    tools: [
      {
        name: "office_parse_docir",
        risk: "read_only",
        description: {
          en: "Parse a DOCX, XLSX, PPTX, or PDF document into normalized DocIr JSON.",
          "zh-CN": "将 DOCX、XLSX、PPTX 或 PDF 文档解析为标准化 DocIr 结构化 JSON。",
        },
      },
      {
        name: "office_extract_tables",
        risk: "read_only",
        description: {
          en: "Extract structured tables from DOCX, XLSX, PPTX, or PDF files.",
          "zh-CN": "从 DOCX、XLSX、PPTX 或 PDF 中精准提取结构化表格数据。",
        },
      },
      {
        name: "office_generate_docx",
        risk: "read_only",
        description: {
          en: "Generate a valid OOXML .docx document from title, paragraphs, and tables.",
          "zh-CN": "根据标题、段落与表格离线生成标准 OOXML .docx 文档。",
        },
      },
      {
        name: "office_generate_xlsx",
        risk: "read_only",
        description: {
          en: "Generate a valid OOXML .xlsx workbook from headers and typed rows.",
          "zh-CN": "根据表头与行数据离线生成标准 OOXML .xlsx 工作簿。",
        },
      },
    ],
    vaultSecrets: [],
    supplyChain: {
      signature: "Ed25519 (v1.0.0)",
      sha256: "63e2bc460a537b825f9421d62a27328404c73b85b152afb221d9b6b3e723c0d7",
      sizeBytes: 3120000,
    },
    relatedSlugs: ["kb-wiki-ops", "ext-matrix-extractor", "core.refinery"],
  },
  {
    id: "ext-matrix-extractor",
    slug: "ext-matrix-extractor",
    iconKey: "ext-matrix-extractor",
    species: "plugin",
    tier: "sidecar",
    version: "1.0.0",
    license: "Apache-2.0",
    platforms: ["desktop", "web", "mobile"],
    title: { en: "Batch Document Matrix Extractor", "zh-CN": "批量合同与单据结构化矩阵提取器" },
    tagline: {
      en: "Concurrent Rust extraction from bilingual contracts, invoices, PI/B/L with provenance.",
      "zh-CN": "高性能纯 Rust 并发提取引擎，批量抽取中英双语合同、发票、提单与报价单字段。",
    },
    summary: {
      en: "High-throughput concurrent Rust sidecar extracting typed fields from bilingual EN/ZH contracts, invoices, PI/B/L, and quotations with exact source provenance and missing required field diagnostics.",
      "zh-CN": "高性能纯 Rust 并发提取引擎，从中英双语合同、发票、形式发票（PI）、提单（B/L）和报价单中批量抽取结构化字段，为每个单元格附带精确来源溯源并输出必填项缺失诊断。",
    },
    egressPolicy: {
      en: "Strictly zero external network egress (100% air-gapped capable).",
      "zh-CN": "严格零外网出站，完整支持纯内网与气隙环境运行。",
    },
    installCommand: "fdbase plugin install ext-matrix-extractor",
    resourceEnvelope: "1000m CPU · 512 MiB RAM",
    scopes: ["space:read", "space:write"],
    publicRoutes: ["/api/matrix/extract", "/healthz"],
    tools: [
      {
        name: "matrix_extract_batch",
        risk: "read_only",
        description: {
          en: "Concurrently extract typed fields with exact source provenance and completeness checks.",
          "zh-CN": "并发抽取文本、金额、日期与布尔字段，附带精确来源溯源与缺失项诊断。",
        },
      },
      {
        name: "matrix_validate_schema",
        risk: "read_only",
        description: {
          en: "Validate MatrixTableSchema field keys, types, labels, and alias collisions.",
          "zh-CN": "校验矩阵提取 Schema 的表名、字段唯一键、类型与别名冲突。",
        },
      },
      {
        name: "matrix_commit_rows",
        risk: "write_requires_approval",
        description: {
          en: "Approval-gated idempotent commit of extracted rows into the target workspace table.",
          "zh-CN": "经人工审批后，按幂等提交 ID 将提取结果安全写入目标多维业务表。",
        },
      },
    ],
    vaultSecrets: [],
    supplyChain: {
      signature: "Ed25519 (v1.0.0)",
      sha256: "e9cbdead66efba94957427821a2e94e898b6cf4615107ffe1999e111a8785ae4",
      sizeBytes: 2890000,
    },
    relatedSlugs: ["finance-approval", "ext-office-refinery", "core.tables"],
  },
  {
    id: "ext-webhook-ingest",
    slug: "ext-webhook-ingest",
    iconKey: "ext-webhook-ingest",
    species: "plugin",
    tier: "sidecar",
    version: "1.0.0",
    license: "Apache-2.0",
    platforms: ["desktop", "web", "mobile"],
    title: { en: "Webhook Ingest", "zh-CN": "通用签名 Webhook 接入" },
    tagline: {
      en: "Pure-Rust signed webhook ingestion, field transform, and workflow trigger sidecar.",
      "zh-CN": "纯 Rust 签名 Webhook 接入与点路径字段映射引擎，内置 HMAC 验签与防重放。",
    },
    summary: {
      en: "High-throughput pure-Rust signed webhook ingestion, declarative dotted-path field transformation, and workflow trigger sidecar with constant-time HMAC-SHA256 verification and replay protection.",
      "zh-CN": "高性能纯 Rust 签名 Webhook 接入、声明式点路径字段映射与工作流触发 Sidecar，内置常量时间 HMAC-SHA256 验签、防重放与回环保护。",
    },
    egressPolicy: {
      en: "Strictly zero external network egress (100% air-gapped capable).",
      "zh-CN": "严格零外网出站，完整支持纯内网与气隙环境运行。",
    },
    installCommand: "fdbase plugin install ext-webhook-ingest",
    resourceEnvelope: "1000m CPU · 256 MiB RAM",
    scopes: ["tables.write", "workflows.trigger"],
    publicRoutes: ["/webhook/ingest/{source}"],
    tools: [
      {
        name: "webhook_test_transform",
        risk: "read_only",
        description: {
          en: "Dry-run a dotted-path field mapping transform and antiloop check without side effects.",
          "zh-CN": "对样例 Webhook 报文执行无副作用干跑映射与回环保护校验。",
        },
      },
      {
        name: "webhook_dispatch_workflow",
        risk: "write_requires_approval",
        description: {
          en: "Transform a webhook payload and dispatch a workflow trigger (requires approval).",
          "zh-CN": "完成报文转换后触发 FDBase 工作流执行（需人工审批确认）。",
        },
      },
    ],
    vaultSecrets: [
      {
        key: "WEBHOOK_SIGNING_SECRET",
        label: "Webhook Signing Secret",
        description: {
          en: "Shared HMAC-SHA256 signing secret used to authenticate inbound webhook requests.",
          "zh-CN": "用于常量时间校验入站 Webhook 请求签名的 HMAC-SHA256 共享密钥。",
        },
      },
    ],
    supplyChain: {
      signature: "Ed25519 (v1.0.0)",
      sha256: "eaa4f32cf56824c37aeeb5340f256b282da90cad17fe47e2769c2ff96bb2780b",
      sizeBytes: 2240000,
    },
    relatedSlugs: ["crm-pipeline", "project-sprint", "core.workflows"],
  },
  {
    id: "fdbase.template.crm-pipeline",
    slug: "crm-pipeline",
    iconKey: "crm-pipeline",
    species: "template",
    tier: "declarative",
    version: "1.0.0",
    license: "Apache-2.0",
    platforms: ["desktop", "web", "mobile"],
    title: { en: "CRM Sales Pipeline", "zh-CN": "CRM 销售商机管道" },
    tagline: {
      en: "B2B lead capture, deal stage pipeline, revenue forecast, and HITL discount approval.",
      "zh-CN": "端到端 B2B 线索采集、商机阶段管线、营收预测与超权限折扣审批模板。",
    },
    summary: {
      en: "Zero-code declarative B2B CRM starter template with Accounts, Contacts, and Deals tables, stage forecasting views, and human-in-the-loop discount approval checkpoints.",
      "zh-CN": "端到端 B2B 线索采集、商机阶段管线、营收预测与超权限折扣 HITL 人工审批零代码模板，开箱即可导入工作空间使用。",
    },
    egressPolicy: {
      en: "Zero executable code and strictly zero external network egress.",
      "zh-CN": "纯声明式 JSON 模板，不含任何可执行代码，严格零外网出站。",
    },
    installCommand: "fdbase template apply crm-pipeline",
    dataModels: [
      { tableName: "accounts", label: "Accounts", fieldCount: 5 },
      { tableName: "contacts", label: "Contacts", fieldCount: 5 },
      { tableName: "deals", label: "Deals", fieldCount: 7 },
    ],
    supplyChain: {
      signature: "Ed25519 (v1.0.0)",
      sha256: "18232aba86f5aa46c091cf9c12ba2b82bc7156ddc19f54fcc078146e792e5402",
      sizeBytes: 3847,
    },
    relatedSlugs: ["ext-webhook-ingest", "finance-approval", "core.tables"],
  },
  {
    id: "fdbase.template.project-sprint",
    slug: "project-sprint",
    iconKey: "project-sprint",
    species: "template",
    tier: "declarative",
    version: "1.0.0",
    license: "Apache-2.0",
    platforms: ["desktop", "web", "mobile"],
    title: { en: "Project Sprint & Delivery", "zh-CN": "研发迭代与交付管理" },
    tagline: {
      en: "Agile sprint planning, issue triage, CI webhook ingestion, and release gates.",
      "zh-CN": "敏捷迭代规划、缺陷分诊、里程碑追踪与发布门禁审批零代码模板。",
    },
    summary: {
      en: "Agile engineering delivery template modeling Sprints, Issues, and Delivery Risks with CI webhook ingestion hooks and release gate approval workflows.",
      "zh-CN": "敏捷迭代规划、缺陷分诊、里程碑追踪、CI Webhook 接入与发布门禁审批零代码模板，升级保真不覆盖自定义字段。",
    },
    egressPolicy: {
      en: "Zero executable code and strictly zero external network egress.",
      "zh-CN": "纯声明式 JSON 模板，不含任何可执行代码，严格零外网出站。",
    },
    installCommand: "fdbase template apply project-sprint",
    dataModels: [
      { tableName: "sprints", label: "Sprints", fieldCount: 5 },
      { tableName: "issues", label: "Issues", fieldCount: 7 },
      { tableName: "risk_register", label: "Delivery Risks", fieldCount: 4 },
    ],
    supplyChain: {
      signature: "Ed25519 (v1.0.0)",
      sha256: "41fb89fd6d2d1242285ab9da29c77dc03ea8117e5b0e6973d29281514c0ae2c1",
      sizeBytes: 3888,
    },
    relatedSlugs: ["ext-webhook-ingest", "core.projects", "kb-wiki-ops"],
  },
  {
    id: "fdbase.template.kb-wiki-ops",
    slug: "kb-wiki-ops",
    iconKey: "kb-wiki-ops",
    species: "template",
    tier: "declarative",
    version: "1.0.0",
    license: "Apache-2.0",
    platforms: ["desktop", "web", "mobile"],
    title: { en: "Living Knowledge Base & Wiki Ops", "zh-CN": "活水知识库与文档运营" },
    tagline: {
      en: "Enterprise knowledge governance with freshness audits, Office parsing & glossary.",
      "zh-CN": "企业知识治理模板：融合 Office 解析、时效巡检与术语词典管理。",
    },
    summary: {
      en: "Structured enterprise knowledge governance template combining pure-Rust Office parsing, MCP external doc sync, freshness audits, and domain glossary management.",
      "zh-CN": "结构化企业知识治理模板：融合 Office 文档解析、外部文档 MCP 同步、知识时效巡检与业务术语词典。",
    },
    egressPolicy: {
      en: "Zero executable code and strictly zero external network egress.",
      "zh-CN": "纯声明式 JSON 模板，不含任何可执行代码，严格零外网出站。",
    },
    installCommand: "fdbase template apply kb-wiki-ops",
    dataModels: [
      { tableName: "doc_catalog", label: "Document Catalog", fieldCount: 6 },
      { tableName: "glossary_terms", label: "Domain Glossary", fieldCount: 4 },
    ],
    supplyChain: {
      signature: "Ed25519 (v1.0.0)",
      sha256: "821739e6ac44dd9c1aec858b0854d312156ffd3e660b15fe1ae2f74135bc8653",
      sizeBytes: 3135,
    },
    relatedSlugs: ["ext-office-refinery", "core.kb", "core.gitkb"],
  },
  {
    id: "fdbase.template.finance-approval",
    slug: "finance-approval",
    iconKey: "finance-approval",
    species: "template",
    tier: "declarative",
    version: "1.0.0",
    license: "Apache-2.0",
    platforms: ["desktop", "web", "mobile"],
    title: { en: "Finance & Procurement Approval", "zh-CN": "财务采购与分层审批" },
    tagline: {
      en: "Purchase requests, vendor ledger, invoice extraction & tiered HITL approvals.",
      "zh-CN": "采购申请、供应商台账、发票矩阵提取与分层财务审批零代码模板。",
    },
    summary: {
      en: "Purchase requests, approved vendor ledger, structured invoice extraction via Matrix Extractor, and tiered human-in-the-loop finance approvals.",
      "zh-CN": "采购申请、供应商台账、Matrix Extractor 发票结构化提取与分层财务 HITL 审批零代码模板。",
    },
    egressPolicy: {
      en: "Zero executable code and strictly zero external network egress.",
      "zh-CN": "纯声明式 JSON 模板，不含任何可执行代码，严格零外网出站。",
    },
    installCommand: "fdbase template apply finance-approval",
    dataModels: [
      { tableName: "vendors", label: "Approved Vendors", fieldCount: 4 },
      { tableName: "purchase_requests", label: "Purchase Requests", fieldCount: 7 },
      { tableName: "invoices", label: "Invoices", fieldCount: 5 },
    ],
    supplyChain: {
      signature: "Ed25519 (v1.0.0)",
      sha256: "86dabed45328276172f312270c4b55d8908f65a5477c64be864a2cc5ed61f414",
      sizeBytes: 4063,
    },
    relatedSlugs: ["ext-matrix-extractor", "crm-pipeline", "core.workflows"],
  },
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
      "zh-CN": "纯 JSON OKLCH Tone UI v1.3 浅色主题：采用实底纸白层次与高对比度墨阶，严格零 JS/CSS 注入，支持按空间即时切换。",
    },
    egressPolicy: {
      en: "Pure JSON OKLCH tokens — zero JavaScript, zero CSS injection, zero egress.",
      "zh-CN": "纯 JSON OKLCH 语义令牌，零 JavaScript、零任意 CSS 注入、严格零外网出站。",
    },
    installCommand: "fdbase theme apply tone-paper-light",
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
    installCommand: "fdbase theme apply tone-obsidian-dark",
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
    installCommand: "fdbase theme apply tone-slate-pro",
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
  harnesses: HarnessAgentInfo[];
  locale: LocaleId;
  mcpServers?: McpServerSummary[];
  skills?: SkillSummary[];
  fitoutInstalls?: FitoutInstallSummary[];
  activeThemeSlug?: string | null;
}

function matchBackendPlugin(meta: CorePluginMeta, list: PluginItem[]): PluginItem | undefined {
  return list.find(
    (p) =>
      p.id === meta.id ||
      p.id === meta.moduleId ||
      p.module_id === meta.moduleId ||
      p.id.toLowerCase() === `core.${meta.moduleId}`,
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
    case "mcp":
      return "MCP Server";
    case "skill":
      return locale === "zh-CN" ? "SKILL.md 技能" : "SKILL.md Skill";
    case "wasm":
      return locale === "zh-CN" ? "Wasmtime 沙盒" : "Wasmtime Sandbox";
    case "harness":
      return locale === "zh-CN" ? "本机 CLI 引擎" : "Local CLI Harness";
    default:
      return locale === "zh-CN" ? "空间扩展" : "Extension";
  }
}

/**
 * Merges live backend space plugins, unified extension catalog entries, local CLI harnesses,
 * and built-in official Registry metadata into a single normalized store list.
 */

function resolveHarnessDeveloper(agent: HarnessAgentInfo, locale: LocaleId): string {
  const id = `${agent.id} ${agent.name}`.toLowerCase();
  if (id.includes("claude")) return "Anthropic";
  if (id.includes("codex") || id.includes("openai")) return "OpenAI";
  if (id.includes("gemini") || id.includes("antigravity")) return "Google";
  return locale === "zh-CN" ? "社区贡献" : "Community";
}

function resolveRegistryMarketGroup(entry: OfficialRegistryEntry): PluginMarketGroup {
  if (entry.species === "template") return "templates";
  if (entry.species === "theme") return "themes";
  if (entry.slug === "ext-office-refinery") return "knowledge_docs";
  if (entry.slug === "ext-matrix-extractor") return "data_extraction";
  if (entry.slug === "ext-webhook-ingest") return "integration_auto";
  return "dev_tools";
}

function resolveDynamicMarketGroup(driver: string, id?: string): PluginMarketGroup {
  const norm = driver.trim().toLowerCase();
  const lowerId = (id ?? "").trim().toLowerCase();
  if (norm === "skill" || lowerId.startsWith("skill.")) return "ai_agents";
  if (norm === "mcp" || lowerId.startsWith("mcp.")) return "integration_auto";
  if (norm === "harness") return "local_engines";
  return "dev_tools";
}

export function mergePluginStoreCatalog(input: MergePluginStoreInput): StorePluginItem[] {
  const {
    backendPlugins,
    extensionCatalog,
    harnesses,
    locale,
    mcpServers,
    skills,
    fitoutInstalls,
    activeThemeSlug,
  } = input;
  const isZh = locale === "zh-CN";
  const items: StorePluginItem[] = [];
  const matchedBackendIds = new Set<string>();
  const matchedCatalogIds = new Set<string>();

  // 1. 15 Built-in Core Modules (hydrated with live backend enabled state when available)
  for (const meta of CORE_PLUGIN_META) {
    const live = matchBackendPlugin(meta, backendPlugins);
    if (live) matchedBackendIds.add(live.id);
    const catalogHit = extensionCatalog.find(
      (e) => e.id === meta.id || e.id === meta.moduleId,
    );
    if (catalogHit) matchedCatalogIds.add(catalogHit.id);

    const enabled = live ? live.enabled : meta.defaultEnabled;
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
      originLabel: isZh ? "空间核心模块" : "Space Core Module",
      runtimeLabel: isZh ? "内置模块" : "Built-in Module",
      securityLabel: isZh ? "PG17 空间隔离" : "PG17 Space ACL",
      platforms: ["desktop", "web", "mobile"],
      status: enabled ? "enabled" : "disabled",
      enabled,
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

  // 2. 10 Official Registry Entries (Sidecar Extensions, Declarative Templates, Tone Themes)
  for (const entry of OFFICIAL_REGISTRY_ENTRIES) {
    const catalogHit = extensionCatalog.find(
      (e) => e.id === entry.id || e.id === entry.slug,
    );
    if (catalogHit) matchedCatalogIds.add(catalogHit.id);
    const liveBackend = backendPlugins.find(
      (p) => p.id === entry.id || p.id === entry.slug,
    );
    if (liveBackend) matchedBackendIds.add(liveBackend.id);

    const isConnected =
      Boolean(catalogHit && (catalogHit.status === "connected" || catalogHit.status === "active")) ||
      Boolean(liveBackend && liveBackend.enabled);

    const fitoutHit =
      entry.species === "template" && fitoutInstalls?.length
        ? fitoutInstalls.find(
            (rec) =>
              rec.status !== "rolled_back" &&
              (rec.pack_id === entry.id ||
                rec.pack_id === entry.slug ||
                rec.pack_id === `fdbase.template.${entry.slug}`),
          )
        : undefined;

    const isActiveTheme =
      entry.species === "theme" &&
      Boolean(activeThemeSlug && (activeThemeSlug === entry.slug || activeThemeSlug === entry.id));

    let status: StorePluginStatus = isConnected ? "connected" : "available";
    let enabled = isConnected;
    let openRoute: WorkbenchRoute | undefined;

    if (fitoutHit) {
      status = "installed";
      enabled = true;
      openRoute = "workspace";
    } else if (isActiveTheme) {
      status = "connected";
      enabled = true;
    }

    const title = pickLocalized(entry.title, locale);
    const secondaryTitle = isZh ? entry.title.en : entry.title["zh-CN"];
    const tagline = pickLocalized(entry.tagline, locale);
    const summary = pickLocalized(entry.summary, locale);
    const runtimeLabel =
      entry.species === "plugin"
        ? isZh
          ? "纯 Rust Sidecar"
          : "Pure-Rust Sidecar"
        : entry.species === "template"
          ? isZh
            ? "零代码模板"
            : "Zero-Code Template"
          : isZh
            ? "Tone 主题"
            : "Tone Theme";

    items.push({
      id: entry.id,
      slug: entry.slug,
      kind: entry.species,
      marketGroup: resolveRegistryMarketGroup(entry),
      developer: isZh ? "FDBase 官方" : "FDBase Official",
      openRoute,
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
      status,
      enabled,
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
      dataModels: entry.dataModels,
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
      fitoutInstall: fitoutHit,
      isActiveTheme: isActiveTheme || undefined,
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
        ...(entry.dataModels?.map((m) => `${m.tableName} ${m.label}`) ?? []),
      ]),
    });
  }

  // 2.5. Live MCP Servers (when provided)
  if (mcpServers?.length) {
    for (const srv of mcpServers) {
      const itemId = `mcp.${srv.id}`;
      matchedCatalogIds.add(itemId);
      matchedCatalogIds.add(srv.id);
      matchedBackendIds.add(itemId);
      matchedBackendIds.add(srv.id);

      const transportUpper = srv.transport.toUpperCase();
      const toolCount = srv.discovered_tools.length;
      const tagline = isZh
        ? `${transportUpper} · ${toolCount} 个工具`
        : `${transportUpper} · ${toolCount} tools`;
      const summary =
        srv.endpoint_url ||
        (srv.command ? [srv.command, ...srv.args].join(" ") : tagline);
      const healthWarning = srv.circuit_open_until
        ? isZh
          ? "熔断保护中"
          : "Circuit open"
        : srv.last_error || null;

      items.push({
        id: itemId,
        slug: itemId,
        kind: "mcp",
        marketGroup: "integration_auto",
        developer: isZh ? "MCP 工具服务" : "MCP Server",
        iconKey: null,
        title: srv.name || srv.id,
        tagline,
        summary,
        version: transportUpper,
        originLabel: isZh ? `MCP 服务 · ${transportUpper}` : `MCP Server · ${transportUpper}`,
        runtimeLabel: "MCP Server",
        securityLabel:
          srv.transport === "stdio"
            ? isZh
              ? "本机进程"
              : "Local Stdio"
            : isZh
              ? "域名白名单"
              : "Allowlist Egress",
        platforms: srv.transport === "stdio" ? ["desktop"] : ["desktop", "web"],
        status: srv.enabled ? "connected" : "disabled",
        enabled: srv.enabled,
        toggleable: true,
        toolCount,
        tools: srv.discovered_tools.map((t) => ({
          name: t.name,
          risk: t.read_only ? "read_only" : "write_requires_approval",
          description: t.description,
        })),
        healthWarning,
        mcpServer: srv,
        searchHaystack: buildHaystack([
          itemId,
          srv.id,
          srv.name,
          srv.transport,
          srv.endpoint_url,
          srv.command,
          "mcp",
          ...srv.discovered_tools.flatMap((t) => [t.name, t.description]),
        ]),
      });
    }
  }

  // 2.6. Live Space AI Skills (when provided)
  if (skills?.length) {
    for (const sk of skills) {
      const itemId = `skill.${sk.id}`;
      const itemSlug = `skill.${sk.slug}`;
      matchedCatalogIds.add(itemId);
      matchedCatalogIds.add(itemSlug);
      matchedCatalogIds.add(sk.id);
      matchedCatalogIds.add(sk.slug);
      matchedBackendIds.add(itemId);
      matchedBackendIds.add(itemSlug);
      matchedBackendIds.add(sk.id);
      matchedBackendIds.add(sk.slug);

      const title = sk.name || sk.slug;
      const tagline =
        sk.description || (sk.triggers.length ? sk.triggers.join(", ") : "SKILL.md");
      const summary = sk.description || sk.name;
      const scanPassed = sk.scan_status === "passed" || sk.scan_status === "safe";

      items.push({
        id: itemId,
        slug: itemSlug,
        kind: "skill",
        marketGroup: "ai_agents",
        developer: isZh ? "空间 AI 技能" : "Space AI Skill",
        iconKey: null,
        title,
        tagline,
        summary,
        version: "SKILL.md",
        originLabel: isZh ? "空间 AI 技能 · SKILL.md" : "Space AI Skill · SKILL.md",
        runtimeLabel: isZh ? "SKILL.md 技能" : "SKILL.md Skill",
        securityLabel: scanPassed
          ? isZh
            ? "扫描安全"
            : "Scan Passed"
          : isZh
            ? "待复核"
            : "Needs Review",
        platforms: ["desktop", "web", "mobile"],
        status: sk.enabled ? "enabled" : "disabled",
        enabled: sk.enabled,
        toggleable: true,
        skillRecord: sk,
        searchHaystack: buildHaystack([
          itemId,
          itemSlug,
          sk.id,
          sk.slug,
          sk.name,
          sk.description,
          "skill",
          ...sk.triggers,
        ]),
      });
    }
  }

  // 3. Dynamic Extension Catalog entries (MCP Servers / Skills / Third-Party Sidecars)
  for (const ext of extensionCatalog) {
    if (matchedCatalogIds.has(ext.id)) continue;
    if (ext.source === "core" || ext.driver === "builtin" || ext.driver === "harness") continue;
    const isConnected = ext.status === "connected" || ext.status === "active" || ext.enabled;
    const normDriver = ext.driver.trim().toLowerCase();
    const lowerId = ext.id.trim().toLowerCase();
    const kind: StorePluginKind =
      normDriver === "mcp" || lowerId.startsWith("mcp.")
        ? "mcp"
        : normDriver === "skill" || lowerId.startsWith("skill.")
          ? "skill"
          : "plugin";
    const marketGroup: PluginMarketGroup =
      kind === "mcp"
        ? "integration_auto"
        : kind === "skill"
          ? "ai_agents"
          : resolveDynamicMarketGroup(ext.driver, ext.id);
    items.push({
      id: ext.id,
      slug: ext.id,
      kind,
      marketGroup,
      developer: ext.source === "wire" || ext.source === "mcp" ? (isZh ? "社区贡献" : "Community") : (isZh ? "FDBase 官方" : "FDBase Official"),
      iconKey: null,
      title: ext.name || ext.id,
      tagline: ext.description || runtimeLabelForDriver(ext.driver, locale),
      summary: ext.description || runtimeLabelForDriver(ext.driver, locale),
      version: ext.version ? `v${ext.version.replace(/^v/, "")}` : ext.grade || "G1",
      originLabel: isZh ? `动态接入 · ${ext.source.toUpperCase()}` : `Connected · ${ext.source.toUpperCase()}`,
      runtimeLabel: runtimeLabelForDriver(ext.driver, locale),
      securityLabel: networkPolicyLabel(ext.network_policy, locale),
      platforms: ["desktop", "web"],
      status: isConnected ? "connected" : "available",
      enabled: ext.enabled,
      toggleable: false,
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

  // 4. Unmatched extra backend plugins (e.g. custom space-level sidecars or skills)
  for (const bp of backendPlugins) {
    if (matchedBackendIds.has(bp.id)) continue;
    const driver = (bp.driver ?? bp.category ?? "sidecar").toLowerCase();
    const lowerBpId = bp.id.toLowerCase();
    const kind: StorePluginKind =
      driver === "builtin" || driver === "core"
        ? "core"
        : driver === "mcp" || lowerBpId.startsWith("mcp.")
          ? "mcp"
          : driver === "skill" || lowerBpId.startsWith("skill.")
            ? "skill"
            : "plugin";
    items.push({
      id: bp.id,
      slug: bp.id,
      kind,
      marketGroup: resolveDynamicMarketGroup(driver, bp.id),
      developer: isZh ? "社区贡献" : "Community",
      iconKey: null,
      moduleId: bp.module_id,
      title: bp.name || bp.id,
      tagline: bp.description || "",
      summary: bp.description || "",
      version: bp.version ? `v${bp.version.replace(/^v/, "")}` : bp.tier ?? "v1.0",
      originLabel: isZh ? "空间已注册扩展" : "Space Extension",
      runtimeLabel: runtimeLabelForDriver(driver, locale),
      securityLabel: isZh ? "PG17 空间隔离" : "PG17 Space ACL",
      platforms: ["desktop", "web"],
      status: bp.enabled ? "enabled" : "disabled",
      enabled: bp.enabled,
      toggleable: true,
      backendPluginId: bp.id,
      searchHaystack: buildHaystack([bp.id, bp.name, bp.description, bp.category, bp.driver]),
    });
  }

  // 5. Installed Local CLI Agent Harnesses
  for (const agent of harnesses) {
    if (!agent.available) continue;
    const tierNote =
      agent.tier === "L1"
        ? isZh
          ? "L1 原生 ACP 协议直连，支持结构化工具调用与流式增量。"
          : "L1 native ACP protocol with structured tool calls and streaming deltas."
        : agent.tier === "L2"
          ? isZh
            ? "L2 结构化 CLI 桥接模式，在受信任工作区目录内安全运行。"
            : "L2 structured CLI bridge running safely inside trusted workspace folders."
          : isZh
            ? "L3 本机终端适配模式，支持交互式任务协作。"
            : "L3 local terminal adapter for interactive task collaboration.";

    items.push({
      id: `harness:${agent.id}`,
      slug: `harness:${agent.id}`,
      kind: "harness",
      marketGroup: "local_engines",
      developer: resolveHarnessDeveloper(agent, locale),
      openRoute: "agent",
      iconKey: null,
      title: agent.name,
      tagline: isZh
        ? `本机已检测 · ${agent.command}${agent.version ? ` ${agent.version}` : ""}`
        : `Detected locally · ${agent.command}${agent.version ? ` ${agent.version}` : ""}`,
      summary: isZh
        ? `${agent.name} 已安装在当前 Mac 环境中，可直接作为 Agent 工作台的本地执行引擎运行。${tierNote}`
        : `${agent.name} is installed on this Mac and ready to run as a local execution engine in Agent Workbench. ${tierNote}`,
      version: agent.version ? agent.version : agent.tier,
      originLabel: isZh ? `本机 ACP Harness · ${agent.tier}` : `Local ACP Harness · ${agent.tier}`,
      runtimeLabel: isZh ? "本机引擎" : "Local Engine",
      securityLabel: isZh ? "本机目录沙盒" : "Local Sandbox",
      platforms: ["desktop"],
      status: "installed",
      enabled: true,
      toggleable: false,
      installCommand: agent.command,
      harnessCommand: agent.command,
      harnessTier: agent.tier,
      securityNote: isZh
        ? "仅在「信任目录」已授权的工作区内读写文件，且遵守敏感路径黑名单。"
        : "Reads and writes only inside approved Trusted Folders with sensitive-path protection.",
      searchHaystack: buildHaystack([
        agent.id,
        agent.name,
        agent.command,
        agent.version,
        agent.tier,
        "harness",
        "cli",
      ]),
    });
  }

  return items;
}
