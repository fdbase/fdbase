#!/usr/bin/env node
/**
 * Deterministically syncs the 14 curated FDBase Registry entries (7 pure-Rust Wire v2
 * sidecar plugins + 4 zero-code declarative templates + 3 OKLCH Tone UI themes),
 * the 15 built-in Obsidian-style Core Plugins, and 4 declarative Presets from
 * ../plugins/registry/index.json (falling back to ../fdbase-plugins/registry/index.json
 * when run standalone) plus plugin/template/theme manifests.
 *
 * Outputs:
 *   - src/data/registry.ts
 *   - src/data/extensionDocs.ts
 *   - src/data/extensionIcons.ts
 *   - public/icons/extensions/<slug>.svg
 *   - public/llms.txt
 *   - public/llms-full.txt
 *   - public/sitemap.xml
 *
 * Usage:
 *   node scripts/sync-registry.mjs [path-to-registry-dir]
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const siteRoot = path.resolve(__dirname, "..");
const workspaceParent = path.resolve(siteRoot, "..");

function resolvePluginsRoot() {
  if (process.env.FDBASE_PLUGINS_DIR) {
    return path.resolve(process.env.FDBASE_PLUGINS_DIR);
  }
  const monorepoPlugins = path.resolve(workspaceParent, "plugins");
  if (fs.existsSync(path.join(monorepoPlugins, "registry", "index.json"))) {
    return monorepoPlugins;
  }
  const standalonePlugins = path.resolve(workspaceParent, "fdbase-plugins");
  if (fs.existsSync(path.join(standalonePlugins, "registry", "index.json"))) {
    return standalonePlugins;
  }
  return monorepoPlugins;
}

const pluginsRoot = resolvePluginsRoot();
const rawRegistryArg = process.argv[2] || process.env.FDBASE_REGISTRY_DIR;
const registryRoot = path.resolve(
  rawRegistryArg
    ? path.basename(rawRegistryArg) === "index.json"
      ? path.dirname(rawRegistryArg)
      : rawRegistryArg
    : path.join(pluginsRoot, "registry"),
);
const templatesRoot = path.resolve(
  process.env.FDBASE_TEMPLATES_DIR || pluginsRoot,
);

const outputPath = path.resolve(siteRoot, "src", "data", "registry.ts");
const docsOutputPath = path.resolve(siteRoot, "src", "data", "extensionDocs.ts");
const iconsListOutputPath = path.resolve(siteRoot, "src", "data", "extensionIcons.ts");
const iconsOutputDir = path.resolve(siteRoot, "public", "icons", "extensions");
const llmsTxtPath = path.resolve(siteRoot, "public", "llms.txt");
const llmsFullTxtPath = path.resolve(siteRoot, "public", "llms-full.txt");
const sitemapPath = path.resolve(siteRoot, "public", "sitemap.xml");

const REPOSITORY_URL = "https://github.com/fdbase/fdbase-plugins";
const MIN_HOST_VERSION = "1.0.0";

const THEME_METADATA = {
  "tone-paper-light": {
    nameZh: "Tone 纸白浅色",
    descEn:
      "Pure-JSON OKLCH Tone UI v1.3 light theme built on warm paper surfaces, high-contrast ink hierarchy, and zero CSS/JS injection.",
    descZh:
      "纯 JSON OKLCH Tone UI v1.3 浅色主题：采用实底纸白层次与高对比度墨阶，严格零 JS/CSS 注入。",
  },
  "tone-obsidian-dark": {
    nameZh: "Tone 黑曜深色",
    descEn:
      "Pure-JSON OKLCH Tone UI v1.3 dark theme with monotonic obsidian surface elevation, crisp AA contrast, and zero neon glare.",
    descZh:
      "纯 JSON OKLCH Tone UI v1.3 深色主题：单调递升黑曜表面层次、WCAG AA 对比度与零眩光夜间阅读体验。",
  },
  "tone-slate-pro": {
    nameZh: "Tone 专业石板",
    descEn:
      "Pure-JSON OKLCH Tone UI v1.3 enterprise slate theme tuned for high-density operational tables, approvals, and executive cockpits.",
    descZh:
      "纯 JSON OKLCH Tone UI v1.3 专业石板主题：专为高密度业务多维表、审批工作台与经营驾驶舱调校。",
  },
};

const TEMPLATE_ZH_DESCRIPTIONS = {
  "crm-pipeline":
    "端到端 B2B 线索采集、商机阶段管线、营收预测与超权限折扣 HITL 人工审批零代码模板。",
  "project-sprint":
    "敏捷迭代规划、缺陷分诊、里程碑追踪、CI Webhook 接入与发布门禁审批零代码模板。",
  "kb-wiki-ops":
    "结构化企业知识治理模板：融合 Office 文档解析、飞书协同同步、时效巡检与术语词典。",
  "finance-approval":
    "采购申请、供应商台账、Matrix Extractor 发票结构化提取与分层财务 HITL 审批零代码模板。",
};

const CORE_PLUGINS = [
  {
    id: "core.chat",
    moduleId: "chat",
    category: "workspace",
    defaultEnabled: true,
    name: { en: "AI Chat & Agent Hub", "zh-CN": "AI 助手与对话编排" },
    description: {
      en: "SSE streaming AI conversations, tool invocation, and public #channel guardrails.",
      "zh-CN": "原生 SSE 流式对话、工具调用编排与公开群聊防越权护栏。",
    },
  },
  {
    id: "core.kb",
    moduleId: "kb",
    category: "knowledge",
    defaultEnabled: true,
    name: { en: "Knowledge Base", "zh-CN": "AI 知识馆" },
    description: {
      en: "Space-scoped document spaces, Markdown/block editing, and PG17 ACL isolation.",
      "zh-CN": "基于空间隔离的企业知识库、富块编辑与 PostgreSQL 17 原生权限控制。",
    },
  },
  {
    id: "core.tables",
    moduleId: "tables",
    category: "data",
    defaultEnabled: true,
    name: { en: "Multidimensional Tables", "zh-CN": "多维业务表" },
    description: {
      en: "Strongly-typed business tables, views, formulas, and OSP/PSP field masking.",
      "zh-CN": "强类型结构化多维表、多视图切换与角色级 OSP/PSP 字段剥敏。",
    },
  },
  {
    id: "core.calendar",
    moduleId: "calendar",
    category: "workspace",
    defaultEnabled: true,
    name: { en: "Calendar & Deadlines", "zh-CN": "日历与节点提醒" },
    description: {
      en: "Unified team scheduling, statutory P0 deadlines, and milestone reminders.",
      "zh-CN": "统一日程排期、P0 关键节点预警与跨空间里程碑联动。",
    },
  },
  {
    id: "core.meetings",
    moduleId: "meetings",
    category: "workspace",
    defaultEnabled: true,
    name: { en: "AI Meetings", "zh-CN": "AI 会议纪要" },
    description: {
      en: "Structured meeting transcripts, action items, and permission-scoped summaries.",
      "zh-CN": "会议纪要沉淀、待办自动抽取与遵循空间权限的摘要检索。",
    },
  },
  {
    id: "core.projects",
    moduleId: "projects",
    category: "workspace",
    defaultEnabled: true,
    name: { en: "Projects & Milestones", "zh-CN": "项目与里程碑" },
    description: {
      en: "Sprint boards, Gantt schedules, dependency tracking, and delivery gates.",
      "zh-CN": "项目看板、甘特排期、依赖追踪与交付门禁管理。",
    },
  },
  {
    id: "core.collab",
    moduleId: "collab",
    category: "workspace",
    defaultEnabled: true,
    name: { en: "Collaboration & Reviews", "zh-CN": "协同评论与批注" },
    description: {
      en: "Inline comments, @mentions, review threads, and change notifications.",
      "zh-CN": "行内批注、@提及、评审讨论串与实时变更提醒。",
    },
  },
  {
    id: "core.refinery",
    moduleId: "refinery",
    category: "knowledge",
    defaultEnabled: true,
    name: { en: "Document Refinery", "zh-CN": "文档精炼引擎" },
    description: {
      en: "Built-in document chunking, metadata extraction, and normalized DocIr pipelines.",
      "zh-CN": "内置文档切分、元数据提取与标准化 DocIr 精炼流水线。",
    },
  },
  {
    id: "core.rag",
    moduleId: "rag",
    category: "ai",
    defaultEnabled: true,
    name: { en: "Hybrid Semantic RAG", "zh-CN": "混合向量检索 (RAG)" },
    description: {
      en: "PostgreSQL full-text + vector hybrid retrieval with minimal-intersection ACL guards.",
      "zh-CN": "基于 PostgreSQL 的全文 + 向量混合检索与最小交集权限守卫。",
    },
  },
  {
    id: "core.gitkb",
    moduleId: "gitkb",
    category: "knowledge",
    defaultEnabled: true,
    name: { en: "Git Knowledge Sync", "zh-CN": "Git 知识库同步" },
    description: {
      en: "Two-way Markdown & docs synchronization with Git repositories.",
      "zh-CN": "与 Git 代码仓库双向同步 Markdown 工程文档与变更历史。",
    },
  },
  {
    id: "core.workflows",
    moduleId: "workflows",
    category: "automation",
    defaultEnabled: true,
    name: { en: "Automation Workflows", "zh-CN": "自动化工作流" },
    description: {
      en: "Event-driven DAG workflows with deterministic HITL approval checkpoints.",
      "zh-CN": "事件驱动自动化 DAG 编排与不可绕过的 HITL 人工审批节点。",
    },
  },
  {
    id: "core.ontology",
    moduleId: "ontology",
    category: "enterprise",
    defaultEnabled: true,
    name: { en: "Enterprise Ontology", "zh-CN": "企业数据本体" },
    description: {
      en: "Semantic object types, Kinetic writeback actions, and RFC 7396 Fit-Out overlays.",
      "zh-CN": "语义对象建模、Kinetic 受控写回动作与 RFC 7396 精装三层叠加。",
    },
  },
  {
    id: "core.connectors",
    moduleId: "connectors",
    category: "integration",
    defaultEnabled: true,
    name: { en: "External Connectors", "zh-CN": "外部连接器框架" },
    description: {
      en: "Incremental cursor sync, ACL mirroring, and egress-audited connector runtime.",
      "zh-CN": "增量游标同步、源系统权限镜像与严格出网白名单托管。",
    },
  },
  {
    id: "core.channels",
    moduleId: "channels",
    category: "integration",
    defaultEnabled: true,
    name: { en: "IM Channels Gateway", "zh-CN": "IM 消息通道网关" },
    description: {
      en: "Unified inbound/outbound routing for Feishu, WeCom, and Email interactive cards.",
      "zh-CN": "飞书、企业微信与邮件通道统一路由及交互式审批卡片回调。",
    },
  },
  {
    id: "core.devstudio",
    moduleId: "devstudio",
    category: "developer",
    defaultEnabled: true,
    name: { en: "Developer Studio & MCP", "zh-CN": "开发者工坊与 MCP" },
    description: {
      en: "Wire v2 JSON-RPC 2.0 plugin bridge, Wasmtime sandbox, MCP tools, and OSDK.",
      "zh-CN": "Wire v2 JSON-RPC 2.0 插件桥、Wasmtime 沙盒、MCP 工具与 OSDK。",
    },
  },
];

const CURATED_PRESETS = [
  {
    schemaVersion: "fdbase.registry.preset/v1",
    id: "personal-ai-starter",
    version: "1.0.0",
    mode: "opc",
    name: {
      en: "Personal AI Starter",
      "zh-CN": "个人 AI 知识馆（极简起步）",
    },
    description: {
      en: "Minimal quiet solo workspace powered by the Rust microkernel with AI Chat, Knowledge Base, Tables, Hybrid RAG, and Developer Studio.",
      "zh-CN": "基于 Rust 微核的单人极简静默工作台：开启 AI 助手、知识馆、多维表、混合检索与 MCP 开发者工坊，零团队噪音。",
    },
    builtin_modules: {
      enable: ["chat", "kb", "tables", "rag", "devstudio"],
      disable: ["collab", "channels", "ontology"],
    },
    plugins: [],
    templates: [],
    theme: "tone-paper-light",
  },
  {
    schemaVersion: "fdbase.registry.preset/v1",
    id: "personal-workspace",
    version: "1.0.0",
    mode: "opc",
    name: {
      en: "Personal All-in-One Workspace",
      "zh-CN": "个人全能工作台",
    },
    description: {
      en: "Full solo AI workbench enabling 11 built-in Core Plugins plus the pure-Rust Office Refinery sidecar and Living KB template.",
      "zh-CN": "面向创作者与独立开发者的全能工作台：开启 11 项内置核心插件，联动纯 Rust Office 文档引擎与活水知识库模板。",
    },
    builtin_modules: {
      enable: [
        "chat",
        "kb",
        "tables",
        "calendar",
        "meetings",
        "projects",
        "refinery",
        "rag",
        "gitkb",
        "workflows",
        "devstudio",
      ],
      disable: ["collab", "channels"],
    },
    plugins: ["ext-office-refinery"],
    templates: ["kb-wiki-ops"],
    theme: "tone-paper-light",
  },
  {
    schemaVersion: "fdbase.registry.preset/v1",
    id: "enterprise-collab-suite",
    version: "1.0.0",
    mode: "enterprise",
    name: {
      en: "Enterprise Collaboration Suite",
      "zh-CN": "企业团队协作台",
    },
    description: {
      en: "Team-ready enterprise workspace pairing 12 built-in Core Plugins with pure-Rust Feishu, WeCom, and Email channels plus Sprint & Wiki templates.",
      "zh-CN": "开箱即用的企业团队协作底座：内置 12 项核心插件，联动飞书/企微/邮件纯 Rust 通道、飞书连接器及研发迭代与知识库模板。",
    },
    builtin_modules: {
      enable: [
        "chat",
        "kb",
        "tables",
        "calendar",
        "meetings",
        "projects",
        "collab",
        "refinery",
        "rag",
        "workflows",
        "channels",
        "devstudio",
      ],
      disable: [],
    },
    plugins: [
      "channel-feishu",
      "channel-wecom",
      "channel-email",
      "ext-conn-feishu",
    ],
    templates: ["project-sprint", "kb-wiki-ops"],
    theme: "tone-slate-pro",
  },
  {
    schemaVersion: "fdbase.registry.preset/v1",
    id: "enterprise-ontology-fde",
    version: "1.0.0",
    mode: "enterprise",
    name: {
      en: "Enterprise Ontology & FDE Base",
      "zh-CN": "企业数据本体与 FDE 交付底座",
    },
    description: {
      en: "Forward-Deployed Engineering foundation combining Enterprise Ontology, Connectors, pure-Rust Matrix Extractor, Webhook Ingest, CRM Pipeline, and Finance Approval templates.",
      "zh-CN": "面向企业数据本体与 FDE 现场交付的专业底座：开启本体引擎、连接器与工作流，集成矩阵提取、签名 Webhook、CRM 与财务审批模板。",
    },
    builtin_modules: {
      enable: [
        "chat",
        "kb",
        "tables",
        "collab",
        "refinery",
        "rag",
        "gitkb",
        "workflows",
        "ontology",
        "connectors",
        "channels",
        "devstudio",
      ],
      disable: [],
    },
    plugins: [
      "ext-office-refinery",
      "ext-matrix-extractor",
      "ext-webhook-ingest",
      "channel-email",
    ],
    templates: ["crm-pipeline", "finance-approval"],
    theme: "tone-obsidian-dark",
  },
];

function readSiteBuildVersion() {
  if (process.env.FDBASE_SOFTWARE_VERSION?.trim()) {
    return process.env.FDBASE_SOFTWARE_VERSION.trim().replace(/^v/, "");
  }
  const pkgPath = path.join(siteRoot, "package.json");
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  if (typeof pkg.version === "string" && /^\d+\.\d+\.\d+/.test(pkg.version)) {
    return pkg.version;
  }
  return "1.0.0";
}

function detectGeneratedAt(indexDoc, repoRoot) {
  if (process.env.REGISTRY_GENERATED_AT?.trim()) {
    return process.env.REGISTRY_GENERATED_AT.trim();
  }
  if (typeof indexDoc.published_at === "string" && indexDoc.published_at.trim()) {
    return indexDoc.published_at.trim();
  }
  try {
    const out = execFileSync("git", ["-C", repoRoot, "log", "-1", "--format=%cI"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (out) {
      return out.replace("+00:00", "Z");
    }
  } catch {
    // Fallback to deterministic epoch if git metadata is unavailable.
  }
  return "1970-01-01T00:00:00Z";
}

function inferPluginCategory(slug) {
  if (slug.startsWith("channel-")) return "channel";
  if (slug.startsWith("ext-conn-")) return "connector";
  if (slug.includes("office")) return "office";
  if (slug.includes("matrix")) return "extraction";
  if (slug.includes("webhook")) return "automation";
  return "plugin";
}

function readCuratedIndex(regRoot) {
  const indexPath = path.join(regRoot, "index.json");
  if (!fs.existsSync(indexPath)) {
    throw new Error(`Signed registry index not found: ${indexPath}`);
  }
  const indexDoc = JSON.parse(fs.readFileSync(indexPath, "utf8"));
  if (!Array.isArray(indexDoc.entries) || indexDoc.entries.length === 0) {
    throw new Error(`Registry index has no entries: ${indexPath}`);
  }

  const hydrated = [];
  const seenSlugs = new Set();

  for (const raw of indexDoc.entries) {
    const slug = String(raw.slug || "").trim();
    if (!slug || seenSlugs.has(slug)) {
      throw new Error(`Missing or duplicate slug "${slug}" in ${indexPath}`);
    }
    seenSlugs.add(slug);

    const artifact = {
      url: raw.download_url,
      sha256: raw.sha256 ?? null,
      sizeBytes: typeof raw.size_bytes === "number" ? raw.size_bytes : null,
    };

    if (raw.tier === "sidecar") {
      const manifestPath = path.join(pluginsRoot, "plugins", slug, "fdbase-extension.json");
      if (!fs.existsSync(manifestPath)) {
        throw new Error(`Missing pure-Rust plugin manifest: ${manifestPath}`);
      }
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      const nameEn = manifest.name?.en || slug;
      const nameZh = manifest.name?.["zh-CN"] || manifest.name?.zh || nameEn;
      const descEn = manifest.description?.en || "";
      const descZh = manifest.description?.["zh-CN"] || manifest.description?.zh || descEn;
      const egressDomains = Array.isArray(manifest.permissions?.egressDomains)
        ? manifest.permissions.egressDomains
        : [];
      const capabilities = Array.isArray(manifest.capabilities)
        ? manifest.capabilities
        : [];

      hydrated.push({
        entry: {
          schemaVersion: manifest.schemaVersion || "fdbase.ext/v2",
          species: "plugin",
          id: raw.id || manifest.id || slug,
          slug,
          version: raw.version || manifest.version || "0.1.0",
          minHostVersion: MIN_HOST_VERSION,
          tier: "sidecar",
          status: "published",
          certification: "official",
          category: inferPluginCategory(slug),
          license: manifest.license || "Apache-2.0",
          repository: REPOSITORY_URL,
          platforms: ["web", "desktop", "mobile"],
          capabilities,
          name: { en: nameEn, "zh-CN": nameZh },
          description: { en: descEn, "zh-CN": descZh },
          egressDomains,
          artifacts: {
            fdbpkg: artifact,
          },
        },
        sourceKind: "plugin",
        rawMeta: manifest,
        indexMeta: raw,
      });
    } else if (String(raw.id || "").startsWith("fdbase.template.")) {
      const templatePath = path.join(templatesRoot, "templates", `${slug}.json`);
      if (!fs.existsSync(templatePath)) {
        throw new Error(`Missing template asset JSON: ${templatePath}`);
      }
      const tpl = JSON.parse(fs.readFileSync(templatePath, "utf8"));
      const nameEn = tpl.config_json?.locale_names?.en || tpl.name || slug;
      const nameZh = tpl.config_json?.locale_names?.["zh-CN"] || nameEn;
      const descEn = tpl.config_json?.summary || `${nameEn} zero-code declarative template.`;
      const descZh = TEMPLATE_ZH_DESCRIPTIONS[slug] || descEn;

      hydrated.push({
        entry: {
          schemaVersion: "fdbase.asset/v1",
          species: "template",
          id: raw.id || tpl.pack_id || `fdbase.template.${slug}`,
          slug,
          version: raw.version || tpl.version || "1.0.0",
          minHostVersion: MIN_HOST_VERSION,
          tier: "declarative",
          status: "published",
          certification: "official",
          category: "template",
          templateKind: "starter",
          license: "Apache-2.0",
          repository: REPOSITORY_URL,
          platforms: ["web", "desktop", "mobile"],
          name: { en: nameEn, "zh-CN": nameZh },
          description: { en: descEn, "zh-CN": descZh },
          egressDomains: [],
          requiresPlugins: Array.isArray(tpl.requires_plugins) ? tpl.requires_plugins : [],
          artifacts: {
            fdbpkg: artifact,
          },
        },
        sourceKind: "template",
        rawMeta: tpl,
        indexMeta: raw,
      });
    } else if (String(raw.id || "").startsWith("fdbase.theme.")) {
      const themePath = path.join(templatesRoot, "themes", `${slug}.json`);
      if (!fs.existsSync(themePath)) {
        throw new Error(`Missing theme asset JSON: ${themePath}`);
      }
      const th = JSON.parse(fs.readFileSync(themePath, "utf8"));
      const override = THEME_METADATA[slug] || {};
      const nameEn = th.name || slug;
      const nameZh = override.nameZh || nameEn;
      const descEn =
        override.descEn ||
        `Pure-JSON OKLCH Tone UI v1.3 theme (${Object.keys(th.theme_tokens || {}).length} semantic tokens, zero JS/CSS injection).`;
      const descZh =
        override.descZh ||
        `纯 JSON OKLCH Tone UI v1.3 主题（${Object.keys(th.theme_tokens || {}).length} 个语义 Token，严格零 JS/CSS 注入）。`;

      hydrated.push({
        entry: {
          schemaVersion: "fdbase.asset/v1",
          species: "theme",
          id: raw.id || th.pack_id || `fdbase.theme.${slug}`,
          slug,
          version: raw.version || th.version || "1.0.0",
          minHostVersion: MIN_HOST_VERSION,
          tier: "declarative",
          status: "published",
          certification: "official",
          category: "theme",
          license: "Apache-2.0",
          repository: REPOSITORY_URL,
          platforms: ["web", "desktop", "mobile"],
          name: { en: nameEn, "zh-CN": nameZh },
          description: { en: descEn, "zh-CN": descZh },
          egressDomains: [],
          artifacts: {
            fdbpkg: artifact,
            themeJson: artifact,
          },
        },
        sourceKind: "theme",
        rawMeta: th,
        indexMeta: raw,
      });
    } else {
      throw new Error(`Unsupported entry type for "${slug}" (id=${raw.id}, tier=${raw.tier})`);
    }
  }

  return { indexDoc, hydrated };
}

function buildPluginDocs(entry, manifest) {
  const egress = entry.egressDomains ?? [];
  const tools = Array.isArray(manifest.tools) ? manifest.tools : [];
  const secrets = Array.isArray(manifest.vaultSecrets) ? manifest.vaultSecrets : [];
  const routes = Array.isArray(manifest.publicRoutes) ? manifest.publicRoutes : [];
  const scopes = Array.isArray(manifest.permissions?.scopes) ? manifest.permissions.scopes : [];
  const mem = manifest.resources?.memoryMib ?? 256;
  const cpu = manifest.resources?.cpuMillis ?? 500;

  const enTools = tools.length
    ? tools
        .map(
          (t) =>
            `- \`${t.name}\` (\`${t.risk_level || "read_only"}\`): ${t.description || "Wire v2 tool action."}`,
        )
        .join("\n")
    : "- Exposes verified Wire v2 capabilities over JSON-RPC 2.0.";

  const zhTools = tools.length
    ? tools
        .map(
          (t) =>
            `- \`${t.name}\`（风险级别 \`${t.risk_level || "read_only"}\`）：${t.description || "Wire v2 工具能力。"}`,
        )
        .join("\n")
    : "- 通过 Wire v2 JSON-RPC 2.0 双向协议向宿主提供受控能力。";

  const enSecrets = secrets.length
    ? secrets.map((s) => `- \`${s.key}\` (${s.label || s.key}): ${s.description || "Stored in L1 Vault."}`).join("\n")
    : "- No external Vault credentials required.";

  const zhSecrets = secrets.length
    ? secrets.map((s) => `- \`${s.key}\`（${s.label || s.key}）：${s.description || "由 L1 Vault 加密托管。"}`).join("\n")
    : "- 无需配置外部密钥，开箱即用。";

  const enEgress =
    egress.length > 0
      ? `Strictly restricted to: ${egress.map((d) => `\`${d}\``).join(", ")}.`
      : "Strictly zero external network egress (100% air-gapped capable).";

  const zhEgress =
    egress.length > 0
      ? `严格限制在白名单域名：${egress.map((d) => `\`${d}\``).join("、")}。`
      : "严格零外网出站，完整支持纯内网与气隙环境运行。";

  const en = `# ${entry.name.en} (\`${entry.slug}\`)

${entry.description.en}

## Runtime & Architecture
- **Runtime**: Pure-Rust Wire v2 sidecar (\`${manifest.runtime?.transport || "reverse_ws"}\` JSON-RPC 2.0, \`${manifest.schemaVersion || "fdbase.ext/v2"}\`).
- **Resource Envelope**: \`${cpu}m\` CPU · \`${mem} MiB\` RAM · isolated unprivileged sidecar boundary.
- **Scopes**: ${scopes.length ? scopes.map((s) => `\`${s}\``).join(", ") : "Minimal default permissions"}${routes.length ? `\n- **Public Routes**: ${routes.map((r) => `\`${r}\``).join(", ")}` : ""}

## Exposed Tools
${enTools}

## Vault Secrets
${enSecrets}

## Network & Security
- **Egress Policy**: ${enEgress}
- **Supply Chain**: Signed with Ed25519 (\`${entry.version}\`), SHA-256 pinned in \`registry/index.json\`.
`;

  const zh = `# ${entry.name["zh-CN"]}（\`${entry.slug}\`）

${entry.description["zh-CN"]}

## 运行时与架构
- **运行形态**：纯 Rust Wire v2 独立边车（\`${manifest.runtime?.transport || "reverse_ws"}\` JSON-RPC 2.0，\`${manifest.schemaVersion || "fdbase.ext/v2"}\`）。
- **资源配额**：\`${cpu}m\` CPU · \`${mem} MiB\` 内存 · 独立降权沙盒隔离运行。
- **权限范围**：${scopes.length ? scopes.map((s) => `\`${s}\``).join("、") : "最小默认权限"}${routes.length ? `\n- **公开回调路由**：${routes.map((r) => `\`${r}\``).join("、")}` : ""}

## 提供的工具能力
${zhTools}

## 密钥与凭据（L1 Vault 托管）
${zhSecrets}

## 联网与安全边界
- **出网白名单**：${zhEgress}
- **供应链校验**：Ed25519 离线签名（\`v${entry.version}\`），SHA-256 摘要固化于 \`registry/index.json\`。
`;

  return { en: en.trim(), zh: zh.trim() };
}

function buildTemplateDocs(entry, tpl) {
  const tables = Array.isArray(tpl.config_json?.tables) ? tpl.config_json.tables : [];
  const reqPlugins = Array.isArray(tpl.requires_plugins) ? tpl.requires_plugins : [];

  const tableListEn = tables.length
    ? tables
        .map((t) => `- \`${t.slug}\` (**${t.name}**): ${Array.isArray(t.fields) ? t.fields.length : 0} typed fields`)
        .join("\n")
    : "- Declarative business tables and views.";

  const tableListZh = tables.length
    ? tables
        .map((t) => `- \`${t.slug}\`（**${t.name}**）：${Array.isArray(t.fields) ? t.fields.length : 0} 个强类型字段`)
        .join("\n")
    : "- 声明式业务多维表与视图配置。";

  const en = `# ${entry.name.en} (\`${entry.slug}\`)

${entry.description.en}

## Included Data Model
${tableListEn}

## Declarative Guarantees
- **Zero-Code Tier**: Pure declarative JSON template with zero executable code and zero external network egress.
- **L5 Sovereignty**: Applying or upgrading this template never overwrites your custom fields or approval rules.
${reqPlugins.length ? `- **Recommended Sidecar Plugins**: ${reqPlugins.map((p) => `\`${p}\``).join(", ")}` : ""}
`;

  const zh = `# ${entry.name["zh-CN"]}（\`${entry.slug}\`）

${entry.description["zh-CN"]}

## 内置数据模型
${tableListZh}

## 声明式与升级保障
- **零代码形态**：纯声明式 JSON 模板，不含任何可执行代码，严格零外网出站。
- **升级保真**：套用或升级模板绝不覆盖租户 L5 自定义字段与审批规则，卸载绝不删表。
${reqPlugins.length ? `- **联动纯 Rust 插件**：${reqPlugins.map((p) => `\`${p}\``).join("、")}` : ""}
`;

  return { en: en.trim(), zh: zh.trim() };
}

function buildThemeDocs(entry, th) {
  const tokenKeys = Object.keys(th.theme_tokens || {});
  const previewTokens = ["--background", "--surface", "--text", "--accent", "--border"]
    .filter((k) => th.theme_tokens && th.theme_tokens[k])
    .map((k) => `- \`${k}\`: \`${th.theme_tokens[k]}\``)
    .join("\n");

  const en = `# ${entry.name.en} (\`${entry.slug}\`)

${entry.description.en}

## Tone UI v1.3 OKLCH Palette (${tokenKeys.length} Tokens)
${previewTokens}

## Security Guarantees
- **Zero Code Execution**: Strictly declarative OKLCH JSON tokens — zero JavaScript, zero arbitrary CSS injection, zero external network egress.
- **Instant Switch**: Apply per workspace or tenant without restarting the Rust server.
`;

  const zh = `# ${entry.name["zh-CN"]}（\`${entry.slug}\`）

${entry.description["zh-CN"]}

## Tone UI v1.3 OKLCH 色阶（${tokenKeys.length} 项语义 Token）
${previewTokens}

## 安全与切换保障
- **零代码执行**：纯 JSON OKLCH 语义令牌，零 JavaScript、零任意 CSS 注入、严格零外网出站。
- **即时生效**：支持按工作空间与租户即时切换，无需重启 Rust 服务。
`;

  return { en: en.trim(), zh: zh.trim() };
}

function syncExtensionAssets(hydratedItems) {
  fs.mkdirSync(iconsOutputDir, { recursive: true });
  const activeSet = new Set(hydratedItems.map((item) => `${item.entry.slug}.svg`));

  for (const existing of fs.readdirSync(iconsOutputDir)) {
    if (existing.endsWith(".svg") && !activeSet.has(existing)) {
      fs.unlinkSync(path.join(iconsOutputDir, existing));
    }
  }

  const docsMap = {};
  let iconCount = 0;
  let readmeCount = 0;

  for (const item of hydratedItems) {
    const { entry, sourceKind, rawMeta } = item;
    const dstIcon = path.join(iconsOutputDir, `${entry.slug}.svg`);
    const upstreamDir =
      sourceKind === "plugin" ? path.join(pluginsRoot, "plugins", entry.slug) : null;

    let hasIcon = false;
    if (upstreamDir && fs.existsSync(path.join(upstreamDir, "icon.svg"))) {
      fs.copyFileSync(path.join(upstreamDir, "icon.svg"), dstIcon);
      hasIcon = true;
    } else if (fs.existsSync(dstIcon)) {
      hasIcon = true;
    }
    if (hasIcon) {
      iconCount += 1;
    }

    let en = "";
    let zh = "";
    if (upstreamDir) {
      const enPath = path.join(upstreamDir, "README.md");
      const zhPath = path.join(upstreamDir, "README.zh-CN.md");
      if (fs.existsSync(enPath)) en = fs.readFileSync(enPath, "utf8").trim();
      if (fs.existsSync(zhPath)) zh = fs.readFileSync(zhPath, "utf8").trim();
    }

    if (!en || !zh) {
      const synthesized =
        sourceKind === "plugin"
          ? buildPluginDocs(entry, rawMeta)
          : sourceKind === "template"
            ? buildTemplateDocs(entry, rawMeta)
            : buildThemeDocs(entry, rawMeta);
      if (!en) en = synthesized.en;
      if (!zh) zh = synthesized.zh;
    }

    if (en || zh) {
      readmeCount += 1;
    }

    docsMap[entry.slug] = {
      hasIcon,
      en,
      zh: zh || en,
    };
  }

  const docsTs = `// AUTO-GENERATED by scripts/sync-registry.mjs from ../plugins/registry/index.json. Do not edit manually.

export interface ExtensionDocAsset {
  hasIcon: boolean;
  en: string;
  zh: string;
}

export const EXTENSION_DOCS: Record<string, ExtensionDocAsset> = ${JSON.stringify(docsMap, null, 2)};
`;
  fs.writeFileSync(docsOutputPath, docsTs, "utf8");

  const iconSlugs = Object.entries(docsMap)
    .filter(([, asset]) => asset.hasIcon)
    .map(([slug]) => slug)
    .sort((a, b) => a.localeCompare(b, "en"));
  const iconsTs = `// AUTO-GENERATED by scripts/sync-registry.mjs from ../plugins/registry/index.json. Do not edit manually.

export const EXTENSION_ICON_SLUGS: ReadonlySet<string> = new Set(${JSON.stringify(iconSlugs, null, 2)});
`;
  fs.writeFileSync(iconsListOutputPath, iconsTs, "utf8");

  return { iconCount, readmeCount };
}

function generateTypeScript(snapshot, buildSoftwareVersion) {
  const serialized = JSON.stringify(snapshot, null, 2);
  const serializedCorePlugins = JSON.stringify(CORE_PLUGINS, null, 2);
  return `// AUTO-GENERATED by scripts/sync-registry.mjs from ../plugins/registry/index.json. Do not edit manually.

export type RegistrySpecies = "plugin" | "template" | "theme";
export type RegistryTier = "sidecar" | "declarative" | "tier1" | "tier1.5" | "tier2" | "tier3";
export type RegistryPresetMode = "opc" | "enterprise";

export interface CorePluginInfo {
  id: string;
  moduleId: string;
  category: string;
  defaultEnabled: boolean;
  name: { en: string; "zh-CN": string };
  description: { en: string; "zh-CN": string };
}

export interface RegistryArtifact {
  url: string;
  sha256: string | null;
  sizeBytes: number | null;
  maxSizeBytes?: number;
}

export interface RegistryMobileSupport {
  renderTier: string;
  mobileFallback: string;
  toneIrSchema?: string;
  toneIrEndpoints?: string[];
}

export interface RegistryEntry {
  schemaVersion: string;
  species: RegistrySpecies;
  id: string;
  slug: string;
  version: string;
  minHostVersion: string;
  extsdkRange?: string;
  hostSdkRange?: string;
  renderMode?: string;
  tier: RegistryTier;
  status: string;
  certification?: string;
  category?: string;
  templateKind?: string;
  scope?: string;
  license: string;
  repository: string;
  platforms: string[];
  capabilities?: string[];
  mobileSupport?: RegistryMobileSupport;
  name: { en: string; "zh-CN": string };
  description: { en: string; "zh-CN": string };
  egressDomains?: string[];
  requiresPlugins?: string[];
  artifacts?: {
    fdbpkg?: RegistryArtifact | Record<string, RegistryArtifact>;
    oci?: { image: string; digest: string | null };
    manifestUrl?: string | null;
    themeJson?: RegistryArtifact;
  };
}

export interface RegistryPreset {
  schemaVersion: string;
  id: string;
  version: string;
  mode: RegistryPresetMode;
  name: { en: string; "zh-CN": string };
  description: { en: string; "zh-CN": string };
  builtin_modules: {
    enable: string[];
    disable: string[];
  };
  plugins: string[];
  templates: string[];
  theme: string;
}

export interface RegistrySnapshot {
  generatedAt: string;
  source: string;
  entries: RegistryEntry[];
  presets: RegistryPreset[];
}

export const BUILD_SOFTWARE_VERSION = ${JSON.stringify(buildSoftwareVersion)};

export const CORE_PLUGINS: ReadonlyArray<CorePluginInfo> = ${serializedCorePlugins};

export const REGISTRY_SNAPSHOT: RegistrySnapshot = ${serialized};

export const REGISTRY_PRESETS: RegistryPreset[] = REGISTRY_SNAPSHOT.presets;

interface LiveRegistryIndexDocument {
  generatedAt?: unknown;
  published_at?: unknown;
  registry?: unknown;
  entries?: unknown;
  plugins?: unknown;
  templates?: unknown;
  themes?: unknown;
  presets?: unknown;
}

interface CompactIndexEntry {
  id: string;
  slug: string;
  version: string;
  tier?: string;
  download_url?: string;
  sha256?: string;
  size_bytes?: number;
}

function isRegistryEntry(value: unknown): value is RegistryEntry {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<RegistryEntry>;
  return (
    typeof candidate.slug === "string" &&
    (candidate.species === "plugin" ||
      candidate.species === "template" ||
      candidate.species === "theme") &&
    typeof candidate.id === "string" &&
    typeof candidate.version === "string" &&
    typeof candidate.name?.en === "string" &&
    typeof candidate.name?.["zh-CN"] === "string" &&
    typeof candidate.description?.en === "string" &&
    typeof candidate.description?.["zh-CN"] === "string"
  );
}

function isCompactIndexEntry(value: unknown): value is CompactIndexEntry {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<CompactIndexEntry>;
  return (
    typeof candidate.slug === "string" &&
    typeof candidate.id === "string" &&
    typeof candidate.version === "string"
  );
}

function isRegistryPreset(value: unknown): value is RegistryPreset {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<RegistryPreset>;
  return (
    typeof candidate.id === "string" &&
    typeof candidate.version === "string" &&
    (candidate.mode === "opc" || candidate.mode === "enterprise") &&
    typeof candidate.name?.en === "string" &&
    typeof candidate.name?.["zh-CN"] === "string" &&
    typeof candidate.description?.en === "string" &&
    typeof candidate.description?.["zh-CN"] === "string" &&
    Array.isArray(candidate.builtin_modules?.enable) &&
    Array.isArray(candidate.builtin_modules?.disable) &&
    Array.isArray(candidate.plugins) &&
    Array.isArray(candidate.templates) &&
    typeof candidate.theme === "string"
  );
}

export async function fetchLiveRegistry(signal?: AbortSignal): Promise<RegistrySnapshot | null> {
  try {
    const response = await fetch("https://fdbase.com/registry/index.json", {
      signal,
      headers: { Accept: "application/json" },
    });
    if (!response.ok) {
      return null;
    }
    const doc = (await response.json()) as LiveRegistryIndexDocument;
    if (!doc || typeof doc !== "object") {
      return null;
    }

    let rawEntries: unknown[] = [];
    if (Array.isArray(doc.entries)) {
      rawEntries = doc.entries;
    } else {
      const plugins = Array.isArray(doc.plugins) ? doc.plugins : [];
      const templates = Array.isArray(doc.templates) ? doc.templates : [];
      const themes = Array.isArray(doc.themes) ? doc.themes : [];
      rawEntries = [...plugins, ...templates, ...themes];
    }

    const snapshotBySlug = new Map(REGISTRY_SNAPSHOT.entries.map((entry) => [entry.slug, entry]));
    const entries: RegistryEntry[] = [];
    for (const raw of rawEntries) {
      if (isRegistryEntry(raw)) {
        entries.push(raw);
      } else if (isCompactIndexEntry(raw)) {
        const base = snapshotBySlug.get(raw.slug);
        if (base) {
          entries.push({
            ...base,
            id: raw.id,
            version: raw.version,
            artifacts: raw.download_url
              ? {
                  ...base.artifacts,
                  fdbpkg: {
                    url: raw.download_url,
                    sha256: typeof raw.sha256 === "string" ? raw.sha256 : null,
                    sizeBytes: typeof raw.size_bytes === "number" ? raw.size_bytes : null,
                  },
                }
              : base.artifacts,
          });
        }
      }
    }

    if (entries.length === 0) {
      return null;
    }

    const livePresets = Array.isArray(doc.presets) ? doc.presets.filter(isRegistryPreset) : [];
    const liveTimestamp =
      typeof doc.generatedAt === "string" && doc.generatedAt.trim()
        ? doc.generatedAt
        : typeof doc.published_at === "string" && doc.published_at.trim()
          ? doc.published_at
          : REGISTRY_SNAPSHOT.generatedAt;

    return {
      generatedAt: liveTimestamp,
      source:
        typeof doc.registry === "string" && doc.registry.trim()
          ? doc.registry
          : REGISTRY_SNAPSHOT.source,
      entries,
      presets: livePresets.length > 0 ? livePresets : REGISTRY_SNAPSHOT.presets,
    };
  } catch {
    return null;
  }
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return "0 B";
  }
  const kib = 1024;
  const mib = kib * 1024;
  const gib = mib * 1024;
  if (bytes < kib) {
    return \`\${Math.round(bytes)} B\`;
  }
  if (bytes < mib) {
    return \`\${(bytes / kib).toFixed(1)} KiB\`;
  }
  if (bytes < gib) {
    return \`\${(bytes / mib).toFixed(2)} MiB\`;
  }
  return \`\${(bytes / gib).toFixed(2)} GiB\`;
}

export function getEntryInstallCommand(entry: RegistryEntry): string {
  return \`fdbase ext install \${entry.slug}\`;
}

export function getPresetStartCommand(preset: RegistryPreset): string {
  if (preset.mode === "opc") {
    return "fdbase local up";
  }
  return "docker compose up -d";
}
`;
}

function generateLlmsTxt(snapshot) {
  const plugins = snapshot.entries.filter((e) => e.species === "plugin");
  const templates = snapshot.entries.filter((e) => e.species === "template");
  const themes = snapshot.entries.filter((e) => e.species === "theme");
  const presets = snapshot.presets;

  const corePluginLines = CORE_PLUGINS.map(
    (cp) => `- \`${cp.id}\` (\`${cp.moduleId}\`): **${cp.name.en}** — ${cp.description.en}`,
  ).join("\n");

  const presetLines = presets
    .map(
      (p) =>
        `- \`${p.id}\` (${p.mode === "opc" ? "Personal" : "Enterprise"} · v${p.version}): **${p.name.en}** — ${p.description.en}`,
    )
    .join("\n");

  const pluginLines = plugins
    .map(
      (e) =>
        `- [${e.slug}](https://fdbase.com/extensions/${e.slug}): ${e.name.en} (\`v${e.version}\`, \`${e.tier}\`, \`${e.status}\`)`,
    )
    .join("\n");

  const templateLines = templates
    .map(
      (e) =>
        `- [${e.slug}](https://fdbase.com/extensions/${e.slug}): ${e.name.en} (\`v${e.version}\`, \`${e.status}\`)`,
    )
    .join("\n");

  const themeLines = themes
    .map(
      (e) =>
        `- [${e.slug}](https://fdbase.com/extensions/${e.slug}): ${e.name.en} (\`v${e.version}\`, \`${e.status}\`)`,
    )
    .join("\n");

  return `# FDBase

> Open-source, modular AI-Native digital base for individuals and enterprises. One 512 MB immutable security microkernel (single static Rust binary + standard PostgreSQL 17 + S3/local storage) with 15 Obsidian-style built-in Core Plugins, dual-mode onboarding (Personal / Enterprise), declarative Presets, and ${plugins.length} pure-Rust Wire v2 sidecar plugins that never drop your tables on uninstall.

FDBase unifies Personal AI Knowledge & Workspace capabilities with Enterprise Data Ontology, Kinetic HITL writeback actions, and Dynamic AI agent guardrails on standard PostgreSQL 17 without Neo4j, Spark, or Kafka. Extensions communicate over Wire v2 JSON-RPC 2.0 WebSocket (\`fdbase.ext/v2\`) and distribute through an Ed25519-signed registry (\`fdbase.registry.index/v1\`).

## Core Pages

- [Home](https://fdbase.com/): Dual-mode Personal / Enterprise AI-Native digital base overview, interactive 4-mode Preset Morph Showcase, live workspace preview, commercial industry Fit-Out bridges, and curated extensions.
- [Extensions Directory](https://fdbase.com/extensions): ${CORE_PLUGINS.length} built-in Obsidian-style Core Plugins, ${presets.length} official declarative Presets, and all ${snapshot.entries.length} curated Ed25519-signed registry entries (${plugins.length} pure-Rust sidecar plugins, ${templates.length} zero-code templates, ${themes.length} OKLCH themes) with explicit egress allowlists and SHA-256 supply-chain ledgers.
- [30-Second Interactive Playground](https://fdbase.com/playground): Zero-login browser simulators for (A) public \`#channel\` minimal-intersection RAG guardrails + HITL ERP writeback approval audit loops and (B) RFC 7396 \`Base <- Fit-Out <- Tenant Overlay\` upgrades that never overwrite L5 tenant customizations.
- [Download & Deployment](https://fdbase.com/download): 1-minute Personal quickstart (\`fdbase local up\` / \`docker-compose.personal.yml\` + Desktop thin shell), pure-native Android/iOS clients, and Enterprise 4-mode deployment (Docker Compose, Linux systemd, Kubernetes Helm OCI, Source / Air-Gapped).
- [Quickstart Docs](https://fdbase.com/docs): Hands-on guides covering Personal & Enterprise self-hosting, pure-Rust connectors, Preset & industry Fit-Out installation, Desktop/Mobile pairing, and building & signing custom \`.fdbpkg\` packages with \`fdbase-plugin-sdk\`.
- [Architecture & Security](https://fdbase.com/architecture): 5-layer clean stack (L1 immutable Rust security microkernel to L5 tenant overlay), 15 Obsidian-style Core Plugins, Wire v2 JSON-RPC 2.0 sidecars, dual-UID 10001/10002 isolation, and Ed25519 offline signing.
- [Enterprise Security Review Packet](https://fdbase.com/security): Print-ready CTO & InfoSec dossier detailing Dual-UID 10001/10002 isolation, OSP/PSP row & field policies, HITL gates, Ed25519 + Cosign/SLSA/SBOM verification commands, zero telemetry, and responsible disclosure.
- [Engineering Changelog](https://fdbase.com/changelog): Chronological milestones, live stable manifest feed, and Atom/RSS subscriptions.
- [FDE Partner & Delivery Hub](https://fdbase.com/fde): Dual-track hub for Forward Deployed Engineers building reusable vertical \`.fdbpkg\` Fit-Outs and enterprise teams comparing free self-hosting with FDE-assisted delivery (connected to [FDE Academy](https://learn.fdbase.com)).
- [Full Machine Reference](https://fdbase.com/llms-full.txt): Complete structured catalog including all ${CORE_PLUGINS.length} Core Plugins, ${presets.length} Presets, and ${snapshot.entries.length} curated registry entries.

## Built-in Core Plugins (${CORE_PLUGINS.length} — Obsidian-Style Independent Toggles)

${corePluginLines}

## Official Declarative Presets (${presets.length})

${presetLines}

## Industry Solutions

- [Solutions Overview](https://fdbase.com/solutions): Commercial vertical Fit-Out showrooms (signed proprietary \`.fdbpkg\` packages built on the open-source FDBase Rust core) and open-source starter blueprints.
- [B2B Foreign Trade Mid/Back-Office & Anti-Leakage Commercial Fit-Out](https://fdbase.com/solutions/trade): Commercial \`.fdbpkg\` Fit-Out with 6 live product screens covering regional OSP isolation, physical factory-cost PSP masking, >10% discount HITL, 3-doc matrix auditing, passwordless buyer reconciliation, atomic handover, and CEO true-margin cockpit (1-on-1 demo & licensing: \`business@fdbase.com\`).
- [Zero-Trust Law Firm Legal Operations Commercial Fit-Out](https://fdbase.com/solutions/law-firm): On-premise commercial \`.fdbpkg\` Fit-Out with 6 live product screens covering mutual \`LIT\`/\`CORP\`/\`IP_INTL\` Chinese-wall isolation, conflict-of-interest HITL blocks, page-cited M&A DD matrix auditing, P0 statutory deadline calendars, passwordless client portals, and zero-miss lawyer departure handovers (1-on-1 demo & licensing: \`business@fdbase.com\`).
- [Interior Design & Build Multi-Site Operations Commercial Fit-Out](https://fdbase.com/solutions/interior-renovation): On-premise commercial \`.fdbpkg\` Fit-Out with 6 live product screens covering multi-site Gantt scheduling, \`WEST_RES\`/\`BINJIANG_RES\`/\`COMM\` regional isolation, factory supplier-cost and site-margin PSP masking, >=CNY 20,000 change-order and procurement HITL, blueprint-vs-BOQ omission auditing, passwordless homeowner e-sign portals, and per-site CEO margin cockpit (1-on-1 demo & licensing: \`business@fdbase.com\`).
- [Discrete Manufacturing & OEM Factory Operations Commercial Fit-Out](https://fdbase.com/solutions/oem-manufacturing): Plant-intranet commercial \`.fdbpkg\` Fit-Out (512 MB RAM baseline) with 6 live product screens covering multi-line production Gantt & kitting alerts, \`DIE_CAST\`/\`CNC_MACH\`/\`ASSEMBLY\` plant-unit OSP isolation, raw-material and target-cost PSP masking, BOM revision omission auditing, passwordless anti-kickback supplier bidding portals, >=CNY 500K OEM quote & >8% supplier PO HITL, and per-line net margin & stagnant-stock cockpit (1-on-1 demo & licensing: \`business@fdbase.com\`).
- [Omnichannel B2B Sales & AI Pre-Sales CRM](https://fdbase.com/solutions/sales-crm): Open-source starter unifying Feishu, WeCom, Email, and signed webhook leads into a deal pipeline with AI qualification and HITL discount approvals (\`crm-pipeline\`, \`channel-feishu\`, \`channel-wecom\`, \`channel-email\`, \`ext-webhook-ingest\`).
- [Zero-Leak Enterprise Private Knowledge Base](https://fdbase.com/solutions/enterprise-kb): Open-source starter mirroring Feishu workspace ACLs and parsing DOCX/XLSX/PPTX/PDF with public \`#channel\` minimal-intersection RAG isolation (\`kb-wiki-ops\`, \`ext-conn-feishu\`, \`ext-office-refinery\`, \`tone-slate-pro\`).

## Honest Architecture Comparisons

- [Comparisons Overview](https://fdbase.com/compare): Engineering-grounded decision guides comparing architecture, deployment footprint, sovereignty, and best-fit scenarios.
- [FDBase vs Palantir Foundry](https://fdbase.com/compare/foundry): When Fortune 500 enterprises should buy Foundry vs when teams and FDEs choose single Rust binary + standard PostgreSQL 17 FDBase.
- [FDBase vs Dify / n8n / Coze](https://fdbase.com/compare/workflow): Prompt and workflow orchestrators vs OS-grade enterprise data ontology, Dual-UID security microkernel, native clients, and upgradeable \`.fdbpkg\` Fit-Outs.
- [FDBase with Feishu / DingTalk / Slack](https://fdbase.com/compare/im): How FDBase complements workplace IM as thin chat front-ends and knowledge sources while keeping ontology, approvals, and audit trails sovereign in your PostgreSQL 17.

## Open-Source Repository Matrix

- [fdbase/fdbase](https://github.com/fdbase/fdbase): Pure-Rust microkernel (\`fdbased\`, Axum + SQLx + Tokio + Wasmtime), 15 Obsidian-style Core Plugins, L1/L2 open protocols, Web Studio, \`fdbase-cli\`, and \`fdbase-conformance\`.
- [fdbase/desktop](https://github.com/fdbase/desktop): Cross-platform Electron thin shell (\`< 3,000 LOC\`) + native Rust \`edge/\` daemon (\`~9.1 MiB\`, zero embedded PG17/Docker).
- [fdbase/ios](https://github.com/fdbase/ios): Pure-native iOS (Swift 6 + SwiftUI) client implementing native 14+9 L1 Tone IR.
- [fdbase/android](https://github.com/fdbase/android): Pure-native Android (Kotlin 2 + Jetpack Compose) client implementing native 14+9 L1 Tone IR.
- [fdbase/fdbase-plugins](https://github.com/fdbase/fdbase-plugins): Pure-Rust Apache-2.0 official ecosystem — \`fdbase-plugin-sdk\` (Wire v2 JSON-RPC 2.0), ${plugins.length} curated pure-Rust sidecar plugins, ${templates.length} zero-code declarative templates, ${themes.length} OKLCH Tone UI themes, and Ed25519-signed \`registry/index.json\`.
- [fdbase/site](https://github.com/fdbase/site): Official website (\`https://fdbase.com\`, All Rights Reserved — Ningbo Xinghe Chuangzhi Technology Co., Ltd.) and Cloudflare R2 edge gateway.

## Verified Extensions Index (${snapshot.entries.length} Curated — Ed25519 Signed)

### Pure-Rust Sidecar Plugins (${plugins.length} — Wire v2 JSON-RPC 2.0)
${pluginLines}

### Declarative Templates (${templates.length} — Zero-Code, Zero Egress)
${templateLines}

### OKLCH Themes (${themes.length} — Tone UI v1.3, Zero Egress)
${themeLines}

## Quick Install Commands

\`\`\`bash
# Personal 1-minute local quickstart (PostgreSQL 17 + local storage, zero RustFS)
fdbase local up

# Or manually with Personal Docker Compose
POSTGRES_PASSWORD="$(openssl rand -hex 32)" docker compose -f deploy/compose/docker-compose.personal.yml up -d

# Enterprise / Team self-hosted deployment
git clone https://github.com/fdbase/fdbase.git && cd fdbase
cp .env.example .env && make docker-up

# Install any verified extension from the signed registry
fdbase ext install <slug>
\`\`\`

## Live Feeds & Resources

- FDE Academy: https://learn.fdbase.com
- Signed Registry JSON Feed: https://fdbase.com/registry/index.json
- Detached Ed25519 Signature: https://fdbase.com/registry/index.json.sig
- Release Manifest: https://fdbase.com/releases/manifest.json
- Release Atom Feed: https://fdbase.com/releases/atom.xml
- Security Atom Feed: https://fdbase.com/releases/security-atom.xml
`;
}

function generateLlmsFullTxt(snapshot) {
  const plugins = snapshot.entries.filter((e) => e.species === "plugin");
  const templates = snapshot.entries.filter((e) => e.species === "template");
  const themes = snapshot.entries.filter((e) => e.species === "theme");
  const presets = snapshot.presets;

  const formatCorePluginLine = (cp, idx) =>
    `${idx + 1}. \`${cp.id}\` (\`${cp.moduleId}\`) — **${cp.name.en}** / ${cp.name["zh-CN"]} (${cp.category}): ${cp.description.en}`;

  const formatPresetBlock = (p, idx) => {
    const modeLabel = p.mode === "opc" ? "Personal (`opc`)" : "Enterprise (`enterprise`)";
    const enabled = p.builtin_modules.enable.join(", ") || "none";
    const disabled = p.builtin_modules.disable.join(", ") || "none";
    const pluginList = p.plugins.join(", ") || "none";
    const templateList = p.templates.join(", ") || "none";
    return `#### ${idx + 1}. \`${p.id}\` — ${p.name.en} / ${p.name["zh-CN"]}
- **Version**: \`${p.version}\` | **Mode**: ${modeLabel} | **Theme**: \`${p.theme}\`
- **Description (EN)**: ${p.description.en}
- **Description (ZH)**: ${p.description["zh-CN"]}
- **Built-in Core Plugins Enabled**: ${enabled}
- **Built-in Core Plugins Disabled**: ${disabled}
- **Sidecar Plugins**: ${pluginList}
- **Templates**: ${templateList}`;
  };

  const formatEntryBlock = (e, idx) => {
    const egress =
      Array.isArray(e.egressDomains) && e.egressDomains.length > 0
        ? e.egressDomains.join(", ")
        : "none (zero external network egress)";
    const metaParts = [
      `**ID**: \`${e.id}\``,
      `**Version**: \`${e.version}\``,
      `**Min Host**: \`${e.minHostVersion}\``,
      `**Tier**: \`${e.tier}\``,
      `**Status**: \`${e.status}\``,
    ];
    if (e.category) metaParts.push(`**Category**: \`${e.category}\``);
    metaParts.push(`**License**: \`${e.license}\``);

    const lines = [
      `#### ${idx + 1}. \`${e.slug}\` — ${e.name.en} / ${e.name["zh-CN"]}`,
      `- ${metaParts.join(" | ")}`,
      `- **URL**: https://fdbase.com/extensions/${e.slug}`,
      `- **Repository**: ${e.repository}`,
      `- **Install**: \`fdbase ext install ${e.slug}\``,
      `- **Description**: ${e.description.en}`,
    ];
    if (e.species === "plugin") {
      lines.push(`- **Egress Allowlist**: ${egress}`);
    }
    if (Array.isArray(e.requiresPlugins) && e.requiresPlugins.length > 0) {
      lines.push(`- **Requires Plugins**: ${e.requiresPlugins.join(", ")}`);
    }
    if (e.artifacts?.fdbpkg && "sha256" in e.artifacts.fdbpkg && e.artifacts.fdbpkg.sha256) {
      lines.push(`- **SHA-256**: \`${e.artifacts.fdbpkg.sha256}\``);
    }
    return lines.join("\n");
  };

  return `# FDBase — Complete Technical & Extensions Reference

> Canonical AI-agent reference for FDBase (\`https://fdbase.com\`), an open-source, modular AI-Native digital base for individuals and enterprises built on one 512 MB immutable Rust security microkernel (single static Rust binary + standard PostgreSQL 17 + S3/local storage) with ${CORE_PLUGINS.length} Obsidian-style built-in Core Plugins and ${snapshot.entries.length} curated signed extensions.

## 1. Platform Overview

- **Website**: https://fdbase.com (Copyright © 2026 Ningbo Xinghe Chuangzhi Technology Co., Ltd. — All Rights Reserved)
- **Interactive 30-Second Playground**: https://fdbase.com/playground
- **Industry Solutions**: https://fdbase.com/solutions
- **Honest Architecture Comparisons**: https://fdbase.com/compare
- **Enterprise Security Review Packet**: https://fdbase.com/security
- **Engineering Changelog**: https://fdbase.com/changelog
- **FDE Partner & Delivery Hub**: https://fdbase.com/fde
- **Quickstart Documentation**: https://fdbase.com/docs
- **FDE Academy**: https://learn.fdbase.com
- **Signed Registry Feed**: https://fdbase.com/registry/index.json
- **Detached Ed25519 Signature**: https://fdbase.com/registry/index.json.sig
- **Release Manifest**: https://fdbase.com/releases/manifest.json
- **Registry Snapshot Synced At**: \`${snapshot.generatedAt}\`
- **Dual Onboarding Modes**: **Personal (\`opc\`)** — quiet solo AI workbench with controlled single-owner self-approval and lightweight local storage; **Team & Enterprise (\`enterprise\`)** — full multi-member RBAC/ACL, mandatory dual-person HITL approvals, S3/HA/K8s. Personal workspaces upgrade in-place to Enterprise with zero data migration.
- **Data Sovereignty Guarantee**: All ${CORE_PLUGINS.length} Obsidian-style Core Plugins and all external sidecars can be toggled or uninstalled independently at runtime — **uninstalling never runs \`DROP TABLE\` or \`DROP SCHEMA\`** so historical data is preserved losslessly.
- **Licensing**: Core & Clients (\`fdbase/fdbase\`, \`desktop\`, \`ios\`, \`android\`): Apache-2.0 / FDBase Open Source License; SDKs & Ecosystem (\`fdbase-plugin-sdk\`, \`fdbase/fdbase-plugins\` incl. 7 pure-Rust sidecars, 4 templates, 3 OKLCH themes, and signed \`registry/\`): Apache-2.0.

## 2. Five-Layer Clean Architecture

1. **L5 — Tenant Overlay**: Workspace-level overrides, role/field dynamic policies (OSP/PSP), and white-label brand bindings without forking core code.
2. **L4 — Turnkey Industry Fit-Out (\`.fdbpkg\`)**: Zero-code declarative blueprints combining ontology schemas, views, Tone IR bindings, HITL actions, and sandboxed AI evals.
3. **L3 — Unprivileged Bricks**: ${CORE_PLUGINS.length} Obsidian-style toggleable built-in Core Plugins (\`core.chat\` through \`core.devstudio\`) plus out-of-process pure-Rust sidecars executed under lowered UID \`10002\` (\`cap_drop: [ALL]\`, \`read_only\`, \`egressDomains\` allowlist) communicating over \`Wire v2\` JSON-RPC 2.0 Reverse WebSocket (\`fdbase.ext/v2\`) and Wasmtime sandboxes.
4. **L2 — Locked Open Protocols**: Open Enterprise Ontology (\`fdbase.ontology/v1\`), OSDK, MCP, \`Wire v2\`, and 14+9 L1 Tone IR rendered natively across Web, Desktop, Android, and iOS.
5. **L1 — Immutable Rust Security Microkernel**: Single static Rust binary (\`fdbased\`, \`UID 10001\`, Axum + Tokio + SQLx + Ed25519) backed by standard PostgreSQL 17 with Materialized Projections, HITL Writeback, dual-layer Ed25519 offline signing, and public \`#channel\` minimal-intersection RAG guardrails.

## 3. Built-in Obsidian-Style Core Plugins (${CORE_PLUGINS.length})

${CORE_PLUGINS.map(formatCorePluginLine).join("\n")}

## 4. Official Declarative Presets (${presets.length})

${presets.map(formatPresetBlock).join("\n\n")}

## 5. Open-Source Repository Matrix

| Repository | URL | Role |
| :--- | :--- | :--- |
| \`fdbase/fdbase\` | https://github.com/fdbase/fdbase | Pure-Rust microkernel (\`fdbased\`), ${CORE_PLUGINS.length} Obsidian-style Core Plugins, L1/L2 open protocols, Web Studio, \`fdbase-cli\`, \`fdbase-conformance\` |
| \`fdbase/desktop\` | https://github.com/fdbase/desktop | Cross-platform Electron thin shell (\`< 3,000 LOC\`) + native Rust \`edge/\` daemon (\`~9.1 MiB\`, zero embedded PG17/Docker) |
| \`fdbase/ios\` | https://github.com/fdbase/ios | Pure-native iOS (Swift 6 + SwiftUI, Keychain) client with native 14+9 L1 Tone IR |
| \`fdbase/android\` | https://github.com/fdbase/android | Pure-native Android (Kotlin 2 + Jetpack Compose, API 36, Tink+Keystore, SPKI pinning) client with native 14+9 L1 Tone IR |
| \`fdbase/fdbase-plugins\` | https://github.com/fdbase/fdbase-plugins | Pure-Rust Apache-2.0 official ecosystem (\`fdbase-plugin-sdk\`, ${plugins.length} pure-Rust sidecars, ${templates.length} declarative templates, ${themes.length} OKLCH themes, Ed25519-signed \`registry/index.json\`) |
| \`fdbase/site\` | https://github.com/fdbase/site | Official website (\`https://fdbase.com\`, All Rights Reserved) & Cloudflare R2 edge gateway (\`/releases/*\`, \`/registry/*\`) |

## 6. Official Signed Registry Catalog (${snapshot.entries.length} Curated Entries)

All entries below are verified in \`https://fdbase.com/registry/index.json\`.

### Pure-Rust Sidecar Plugins (${plugins.length} — Wire v2 JSON-RPC 2.0)

${plugins.map(formatEntryBlock).join("\n\n")}

### Declarative Templates (${templates.length} — Zero-Code, Zero Egress)

${templates.map(formatEntryBlock).join("\n\n")}

### OKLCH Themes (${themes.length} — Tone UI v1.3, Zero Egress)

${themes.map(formatEntryBlock).join("\n\n")}
`;
}

function generateSitemapXml(snapshot) {
  const lastmod = snapshot.generatedAt.slice(0, 10) || "2026-12-31";
  const staticUrls = [
    { loc: "https://fdbase.com/", changefreq: "weekly", priority: "1.0" },
    { loc: "https://fdbase.com/extensions", changefreq: "weekly", priority: "0.9" },
    { loc: "https://fdbase.com/download", changefreq: "weekly", priority: "0.9" },
    { loc: "https://fdbase.com/architecture", changefreq: "monthly", priority: "0.8" },
    { loc: "https://fdbase.com/solutions", changefreq: "weekly", priority: "0.9" },
    { loc: "https://fdbase.com/solutions/trade", changefreq: "weekly", priority: "0.9" },
    { loc: "https://fdbase.com/solutions/law-firm", changefreq: "weekly", priority: "0.9" },
    { loc: "https://fdbase.com/solutions/interior-renovation", changefreq: "weekly", priority: "0.9" },
    { loc: "https://fdbase.com/solutions/oem-manufacturing", changefreq: "weekly", priority: "0.9" },
    { loc: "https://fdbase.com/solutions/sales-crm", changefreq: "weekly", priority: "0.85" },
    { loc: "https://fdbase.com/solutions/enterprise-kb", changefreq: "weekly", priority: "0.85" },
    { loc: "https://fdbase.com/playground", changefreq: "weekly", priority: "0.9" },
    { loc: "https://fdbase.com/compare", changefreq: "monthly", priority: "0.85" },
    { loc: "https://fdbase.com/compare/foundry", changefreq: "monthly", priority: "0.8" },
    { loc: "https://fdbase.com/compare/workflow", changefreq: "monthly", priority: "0.8" },
    { loc: "https://fdbase.com/compare/im", changefreq: "monthly", priority: "0.8" },
    { loc: "https://fdbase.com/security", changefreq: "monthly", priority: "0.85" },
    { loc: "https://fdbase.com/changelog", changefreq: "weekly", priority: "0.8" },
    { loc: "https://fdbase.com/fde", changefreq: "monthly", priority: "0.85" },
    { loc: "https://fdbase.com/docs", changefreq: "weekly", priority: "0.9" },
  ];

  const extensionUrls = snapshot.entries.map((entry) => ({
    loc: `https://fdbase.com/extensions/${entry.slug}`,
    changefreq: "weekly",
    priority: entry.species === "theme" ? "0.7" : "0.8",
  }));

  const allUrls = [...staticUrls, ...extensionUrls];
  const items = allUrls
    .map(
      (u) => `  <url>
    <loc>${u.loc}</loc>
    <lastmod>${lastmod}</lastmod>
    <changefreq>${u.changefreq}</changefreq>
    <priority>${u.priority}</priority>
  </url>`,
    )
    .join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${items}
</urlset>
`;
}

const buildSoftwareVersion = readSiteBuildVersion();
const { indexDoc, hydrated } = readCuratedIndex(registryRoot);
const entries = hydrated.map((item) => item.entry);
const snapshot = {
  generatedAt: detectGeneratedAt(indexDoc, registryRoot),
  source: "https://fdbase.com/registry/index.json",
  entries,
  presets: CURATED_PRESETS,
};

fs.mkdirSync(path.dirname(outputPath), { recursive: true });
fs.writeFileSync(outputPath, generateTypeScript(snapshot, buildSoftwareVersion), "utf8");
const { iconCount, readmeCount } = syncExtensionAssets(hydrated);
fs.writeFileSync(llmsTxtPath, generateLlmsTxt(snapshot), "utf8");
fs.writeFileSync(llmsFullTxtPath, generateLlmsFullTxt(snapshot), "utf8");
fs.writeFileSync(sitemapPath, generateSitemapXml(snapshot), "utf8");

const counts = {
  plugins: entries.filter((e) => e.species === "plugin").length,
  templates: entries.filter((e) => e.species === "template").length,
  themes: entries.filter((e) => e.species === "theme").length,
  presets: CURATED_PRESETS.length,
  corePlugins: CORE_PLUGINS.length,
};
console.log(
  `Synced ${entries.length} curated registry entries (${counts.plugins} pure-Rust plugins, ${counts.templates} templates, ${counts.themes} OKLCH themes) + ${counts.corePlugins} Core Plugins + ${counts.presets} presets, ${iconCount} icon.svg assets, ${readmeCount} bilingual docs, plus llms.txt, llms-full.txt & sitemap.xml (host v${buildSoftwareVersion}).`,
);
