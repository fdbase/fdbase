export type Locale = "zh" | "en";

export interface ScreenshotAsset {
  id: string;
  lightSrc: string;
  darkSrc?: string;
  title: string;
  caption: string;
  aspect?: "desktop" | "mobile";
}

export interface StageTab {
  id: string;
  label: string;
  screenshotId: string;
}

export interface OntologyPillar {
  tag: string;
  title: string;
  detail: string;
}

export interface ProfileTier {
  id: string;
  badge: string;
  title: string;
  summary: string;
}

export interface ModuleCard {
  id: string;
  screenshotId: string;
  title: string;
  summary: string;
}

export interface ArchitectureTier {
  label: string;
  summary: string;
}

export interface ArchitectureFact {
  metric: string;
  title: string;
  detail: string;
}

export interface DeployTab {
  id: "docker" | "source" | "client" | "cluster";
  label: string;
  meta: string;
  command: string;
}

export interface SiteCopy {
  metaTitle: string;
  nav: {
    ontology: string;
    modules: string;
    architecture: string;
    deploy: string;
    menuOpen: string;
    menuClose: string;
  };
  hero: {
    eyebrow: string;
    title: string;
    lead: string;
    primaryCta: string;
    secondaryCta: string;
    inspectLabel: string;
    stageTabs: StageTab[];
  };
  ontologySection: {
    title: string;
    subtitle: string;
    pillars: OntologyPillar[];
    profilesTitle: string;
    profiles: ProfileTier[];
  };
  modulesSection: {
    title: string;
    subtitle: string;
    items: ModuleCard[];
  };
  architectureSection: {
    title: string;
    tiers: ArchitectureTier[];
    facts: ArchitectureFact[];
  };
  deploySection: {
    title: string;
    copyLabel: string;
    copiedLabel: string;
    copyFailedLabel: string;
    tabs: DeployTab[];
  };
  footer: {
    license: string;
    links: {
      live: string;
      courses: string;
      github: string;
    };
  };
  lightbox: {
    close: string;
    prev: string;
    next: string;
    lightView: string;
    darkView: string;
  };
  screenshots: Record<string, ScreenshotAsset>;
}

export const LINKS = {
  github: "https://github.com/fdbase/fdbase",
  liveDemo: "https://box.fdbase.com",
  courses: "https://learn.fdbase.com",
  author: "https://chendahuang.com",
} as const;

export const GALLERY_ORDER: readonly string[] = [
  "devstudio-mcp",
  "approvals-workbench",
  "tables-grid",
  "workflows-canvas",
  "hub-ai",
  "dashboard-exec",
  "settings-control-plane",
  "tables-kanban",
  "projects-space",
  "meetings-sync",
  "mobile-showcase",
];

export const COPY: Record<Locale, SiteCopy> = {
  zh: {
    metaTitle: "FDBase — FDE 开源企业数据本体与行动基座",
    nav: {
      ontology: "数据本体",
      modules: "Studio 与套件",
      architecture: "架构",
      deploy: "部署",
      menuOpen: "打开菜单",
      menuClose: "关闭菜单",
    },
    hero: {
      eyebrow: "FDE 行业的 Supabase · Open Enterprise Ontology × 零信任安全微核",
      title: "开源企业级数据本体与行动基座，跑在自己的 PostgreSQL 17 上。",
      lead: "把企业散落的 SQL、ERP、合同 PDF 与多维表收敛为声明式数据本体，自动长出 REST API、MCP 工具、强类型 OSDK 与受 HITL 审批保护的业务写回。单一 Go 二进制，Apache-2.0 永久开源。",
      primaryCta: "在线体验 Studio",
      secondaryCta: "快速部署",
      inspectLabel: "全屏查看",
      stageTabs: [
        { id: "devstudio-mcp", label: "Studio & MCP", screenshotId: "devstudio-mcp" },
        { id: "approvals-workbench", label: "HITL 审批总闸", screenshotId: "approvals-workbench" },
        { id: "tables-grid", label: "结构化数据引擎", screenshotId: "tables-grid" },
        { id: "workflows-canvas", label: "自动化编排", screenshotId: "workflows-canvas" },
        { id: "hub-ai", label: "AI 员工（可选）", screenshotId: "hub-ai" },
      ],
    },
    ontologySection: {
      title: "一份 ontology.yaml，打通企业数据与 AI 行动闭环",
      subtitle:
        "对标 Palantir Foundry 的语义本体与动力层写回，坚持 Supabase 的标准 PG17 极简哲学——零图数据库、零大数据巨兽。",
      pillars: [
        {
          tag: "Semantic · fdbase.ontology/v1",
          title: "声明式企业数据本体",
          detail:
            "用一份 YAML 统一建模原生 PG17 表、非结构化 VFS 合同文件与外部 ERP 投影，定义强类型 ObjectType、LinkType 与多态 Interface。",
        },
        {
          tag: "Kinetic · ActionType + HITL",
          title: "受控动力层与人工审批",
          detail:
            "彻底终结 AI 裸写 SQL：expr 前置校验 → 暂存 Diff → 条件挂起 L1 HITL 审批总闸 → 原子提交、事件广播与不可篡改审计。",
        },
        {
          tag: "Data Connection · fdbase.connector/v1",
          title: "企业数据源连接器与血缘",
          detail:
            "增量游标物化投影进本地 PG17 并保留 source_pk/synced_at 血缘；内置 PG/REST/Mock 驱动，并支持 ext/wire v2 接入金蝶/用友/SAP 写回。",
        },
        {
          tag: "Dynamic Security · OSP + PSP",
          title: "行级过滤与字段级掩码",
          detail:
            "基于 Principal.Attrs 编译参数化行级 SQL 谓词（OSP），在 REST 与 MCP 返回前自动剥离底价等敏感字段（PSP），防 Prompt 注入越权。",
        },
        {
          tag: "Developer DX · MCP & OSDK",
          title: "Ontology-as-MCP 与强类型 OSDK",
          detail:
            "激活本体即自动注册 Streamable HTTP MCP 语义工具；一条命令生成零外部依赖的 TypeScript / Python / Go 业务领域 SDK。",
        },
        {
          tag: "Quality Gate · fdbase eval",
          title: "沙箱 AI 回归评测与精装交付",
          detail:
            "在临时 PG17 沙箱自动化评测检索准确度、HITL 触发与零越权泄漏，打包 Ed25519 签名 .fdbpkg 交付且永不覆盖 L5 客户软装。",
        },
      ],
      profilesTitle: "三档渐进 Profile（按需装配，100% 向后兼容）",
      profiles: [
        {
          id: "base",
          badge: "FDBASE_PROFILE=base",
          title: "纯数据与治理基座",
          summary:
            "L1 微核 + L2 协议 + FDBase Studio + Ontology / Connectors / Tables / VFS / Collab / MCP，适合 Headless 嵌入与 Agent 后端。",
        },
        {
          id: "fde",
          badge: "FDBASE_PROFILE=fde",
          title: "FDE 精装交付底座",
          summary:
            "在 base 之上加入 Workflows、可选 Refinery/RAG、.fdbpkg 签名精装引擎、fdbase-node 边缘桥接与 L1 Tone IR 声明式作战面板。",
        },
        {
          id: "workspace",
          badge: "FDBASE_PROFILE=workspace",
          title: "可选官方办公套件",
          summary:
            "在 fde 之上按需挂载 AI 员工对话、会议中心、项目空间、看板视图与 IM 通道插件，给需要一站式拎包入住的团队。",
        },
      ],
    },
    modulesSection: {
      title: "FDBase Studio 控制面与可选 Workspace 套件",
      subtitle: "默认聚焦数据本体、连接器、HITL 治理与开发者调试；重型办公界面收敛为可插拔可选套件。",
      items: [
        {
          id: "dashboard",
          screenshotId: "dashboard-exec",
          title: "治理与成本看板",
          summary: "集中监控全员 LLM 用量与预算、本地算力分流、HITL 审批耗时与自动化执行遥测。",
        },
        {
          id: "settings",
          screenshotId: "settings-control-plane",
          title: "系统控制面与免费白标",
          summary: "统一管理模型网关路由、OIDC/RBAC 权限、健康检查与零闪烁双语商业换标。",
        },
        {
          id: "kanban",
          screenshotId: "tables-kanban",
          title: "看板视图（可选 Workspace）",
          summary: "共享底层强类型数据结构，按阶段流转业务对象并自动汇总金额与数量。",
        },
        {
          id: "projects",
          screenshotId: "projects-space",
          title: "项目空间与白盒记忆（可选）",
          summary: "按空间与项目隔离文档、业务表与人工审定的 .fdbase/MEMORY.md 白盒记忆。",
        },
        {
          id: "meetings",
          screenshotId: "meetings-sync",
          title: "AI 会议中心（可选 Workspace）",
          summary: "音字波形同步、跳过静音、说话人标注与结构化纪要模板，按需启用零负担。",
        },
        {
          id: "mobile",
          screenshotId: "mobile-showcase",
          title: "移动触屏 PWA",
          summary: "免装应用商店，随时在手机端拍板高风险 HITL 审批并查阅业务数据。",
        },
      ],
    },
    architectureSection: {
      title: "四层自由度定界 · 单二进制自托管架构",
      tiers: [
        {
          label: "L4 可选与精装",
          summary: "独立仓 .fdbpkg 行业精装包（+ L5 客户软装永不覆盖）· 可选 Workspace 办公套件 · 全渠道 IM Sidecar",
        },
        {
          label: "L3 核心数据引擎",
          summary: "modules/ontology（查询/OSP/PSP/Action/MCP）· modules/connectors（物化投影/写回）· tables · vfs · collab · FDBase Studio",
        },
        {
          label: "L2 锁死协议总线",
          summary: "fdb:// · fdbase.ontology/v1 · fdbase.connector/v1 · Tone IR · Cordis Scope (LIFO) · ext/wire v2 · OpenAPI 3.1 · conformance",
        },
        {
          label: "L1 锁死安全微核",
          summary: "标准 PG17（双 DSN，零 pgvector 硬依赖）· 标准 S3（默认 RustFS/local）· Auth/Principal.Attrs · 双 UID · Vault · HITL · Audit",
        },
      ],
      facts: [
        {
          metric: "Apache-2.0",
          title: "开源且免费白标",
          detail: "服务端直注 brand.json，商用改名与换 Logo 永久零付费墙。",
        },
        {
          metric: "Go + PG17 + S3",
          title: "零图库与大数据包袱",
          detail: "单静态二进制配标准 PG17 与 S3，无需运维 Neo4j、Spark、Redis 或 Kafka。",
        },
        {
          metric: "双 UID · OSP/PSP",
          title: "企业级零信任围栏",
          detail: "控制面独占主密钥、Agent 降权运行，行列动态策略与 HITL 审批不可绕过。",
        },
        {
          metric: "512 MB · 零 Fork",
          title: "单机起步，精装可升级",
          detail: "512 MB 内存即可启动，Docker / systemd / K8s / OEM 一体机同源交付。",
        },
      ],
    },
    deploySection: {
      title: "部署与开发工具链",
      copyLabel: "复制",
      copiedLabel: "已复制",
      copyFailedLabel: "复制失败",
      tabs: [
        {
          id: "docker",
          label: "Docker",
          meta: "512 MB 内存起步 · 支持 FDBASE_PROFILE=base|fde|workspace · 访问 http://localhost:8080/setup",
          command: `git clone https://github.com/fdbase/fdbase.git && cd fdbase
cp .env.example .env
FDBASE_PROFILE=fde make docker-up`,
        },
        {
          id: "client",
          label: "Ontology CLI & OSDK",
          meta: "静态验房 · 生成 TS/Python/Go 强类型 OSDK · 沙箱回归评测 · Streamable HTTP MCP",
          command: `fdbase-conformance ontology ontology.yaml
fdbase ontology codegen ontology.yaml --lang ts --out ./generated/sdk
fdbase eval run evals/trade-eval.yaml --ontology ontology.yaml
# MCP Endpoint: https://box.fdbase.com/api/v1/mcp`,
        },
        {
          id: "source",
          label: "源码构建",
          meta: "Go 1.26+ · Node.js 22 · pnpm 12+ · 全量门禁 + 静态二进制构建",
          command: `make env-up
make check && make build && make conformance
make dev-server`,
        },
        {
          id: "cluster",
          label: "systemd / K8s",
          meta: "脱离容器部署至 Linux 裸机 + Pigsty，或通过 Helm 水平扩容",
          command: `sudo bash deploy/systemd/install.sh --dry-run
sudo bash deploy/systemd/install.sh

helm upgrade --install fdbase deploy/helm/fdbase --set ha.enabled=true --set replicaCount=2`,
        },
      ],
    },
    footer: {
      license: "Apache-2.0",
      links: {
        live: "在线 Studio",
        courses: "FDE 课程",
        github: "GitHub",
      },
    },
    lightbox: {
      close: "关闭预览",
      prev: "上一张",
      next: "下一张",
      lightView: "浅色",
      darkView: "深色",
    },
    screenshots: {
      "devstudio-mcp": {
        id: "devstudio-mcp",
        lightSrc: "/screenshots/devstudio-mcp-light.webp",
        title: "Studio & MCP 调试台",
        caption: "在线试跑本体 MCP 工具与 OpenAPI 3.1 接口，一键复制 OSDK、cURL 与 mcp.json。",
        aspect: "desktop",
      },
      "approvals-workbench": {
        id: "approvals-workbench",
        lightSrc: "/screenshots/approvals-workbench-light.webp",
        title: "HITL 审批总闸",
        caption: "高风险 ActionType 变更落盘挂起，按风险等级展示暂存 Diff 与不可篡改审计线。",
        aspect: "desktop",
      },
      "tables-grid": {
        id: "tables-grid",
        lightSrc: "/screenshots/tables-grid-light.webp",
        title: "结构化数据引擎",
        caption: "强类型 fld_* 逻辑键、单元格血缘、乐观锁与暂存 Diff 审核。",
        aspect: "desktop",
      },
      "workflows-canvas": {
        id: "workflows-canvas",
        lightSrc: "/screenshots/workflows-canvas-light.webp",
        title: "自动化编排",
        caption: "串联 CloudEvents、Ontology 动作、条件分支与审批门禁，支持保存前 Dry-Run。",
        aspect: "desktop",
      },
      "hub-ai": {
        id: "hub-ai",
        lightSrc: "/screenshots/hub-ai-light.webp",
        darkSrc: "/screenshots/hub-ai-dark.webp",
        title: "AI 员工（可选 Workspace）",
        caption: "基于受治理的企业数据本体与空间资产，输出表格、Mermaid 图表与来源溯源。",
        aspect: "desktop",
      },
      "dashboard-exec": {
        id: "dashboard-exec",
        lightSrc: "/screenshots/dashboard-exec-light.webp",
        title: "治理与成本看板",
        caption: "聚合全员 LLM Token 账本、本地算力分流、审批响应耗时与自动化执行量。",
        aspect: "desktop",
      },
      "settings-control-plane": {
        id: "settings-control-plane",
        lightSrc: "/screenshots/settings-control-plane-light.webp",
        title: "系统控制面与白标",
        caption: "健康遥测、多模型网关路由、OIDC/RBAC 权限与免费双语零闪烁白标。",
        aspect: "desktop",
      },
      "tables-kanban": {
        id: "tables-kanban",
        lightSrc: "/screenshots/tables-kanban-light.webp",
        title: "看板视图（可选 Workspace）",
        caption: "与底层结构化对象共享 Schema，按阶段分组并自动汇总金额与记录数。",
        aspect: "desktop",
      },
      "projects-space": {
        id: "projects-space",
        lightSrc: "/screenshots/projects-space-light.webp",
        title: "项目空间与白盒记忆",
        caption: "按项目隔离文档、业务表、里程碑与人工采纳的 .fdbase/MEMORY.md。",
        aspect: "desktop",
      },
      "meetings-sync": {
        id: "meetings-sync",
        lightSrc: "/screenshots/meetings-sync-light.webp",
        darkSrc: "/screenshots/meetings-sync-dark.webp",
        title: "AI 会议中心（可选 Workspace）",
        caption: "音字波形同步、跳过静音、说话人改名与结构化纪要模板。",
        aspect: "desktop",
      },
      "mobile-showcase": {
        id: "mobile-showcase",
        lightSrc: "/screenshots/mobile-showcase-390.webp",
        title: "移动触屏 PWA",
        caption: "专为手机触屏优化，外出随时拍板高风险 HITL 审批并查阅业务数据。",
        aspect: "mobile",
      },
    },
  },

  en: {
    metaTitle: "FDBase — Open-Source Enterprise Data & Action Foundation for FDEs",
    nav: {
      ontology: "Ontology",
      modules: "Studio & Suites",
      architecture: "Architecture",
      deploy: "Deploy",
      menuOpen: "Open menu",
      menuClose: "Close menu",
    },
    hero: {
      eyebrow: "The Supabase for FDEs · Open Enterprise Ontology × Zero-Trust Microkernel",
      title: "Open enterprise data & action foundation on standard PostgreSQL 17.",
      lead: "Unify SQL tables, external ERPs, and contract PDFs into one declarative ontology that auto-generates REST APIs, MCP tools, typed OSDKs, and HITL-governed writebacks. Single Go binary, 100% Apache-2.0.",
      primaryCta: "Try Live Studio",
      secondaryCta: "Quick Deploy",
      inspectLabel: "Inspect full screen",
      stageTabs: [
        { id: "devstudio-mcp", label: "Studio & MCP", screenshotId: "devstudio-mcp" },
        { id: "approvals-workbench", label: "HITL Approvals", screenshotId: "approvals-workbench" },
        { id: "tables-grid", label: "Data Engine", screenshotId: "tables-grid" },
        { id: "workflows-canvas", label: "Workflows", screenshotId: "workflows-canvas" },
        { id: "hub-ai", label: "AI Hub (Optional)", screenshotId: "hub-ai" },
      ],
    },
    ontologySection: {
      title: "One ontology.yaml, five governed enterprise surfaces",
      subtitle:
        "Palantir Foundry's Semantic + Kinetic + Dynamic model built with Supabase's standard-PostgreSQL simplicity — zero graph DB, zero Spark/Kafka.",
      pillars: [
        {
          tag: "Semantic · fdbase.ontology/v1",
          title: "Declarative Enterprise Ontology",
          detail:
            "Model native PG17 tables, unstructured VFS PDFs, and external ERP projections as strongly typed ObjectTypes, LinkTypes, and polymorphic Interfaces.",
        },
        {
          tag: "Kinetic · ActionType + HITL",
          title: "Governed Actions & HITL Gate",
          detail:
            "End raw AI SQL writes: expr validations, staging diffs, conditional L1 HITL approvals, atomic commits, writeback outbox, and immutable audit trails.",
        },
        {
          tag: "Data Connection · fdbase.connector/v1",
          title: "Enterprise Data Connectors",
          detail:
            "Incremental cursor materialized projections into PG17 with mandatory source_pk/synced_at lineage — built-in PG/REST/Mock drivers + ext/wire v2 ERP sidecars.",
        },
        {
          tag: "Dynamic Security · OSP + PSP",
          title: "Row Filters & Field Masking",
          detail:
            "Compile OSP row predicates against Principal.Attrs into parameterized SQL, and enforce PSP field masking before REST or LLM MCP responses.",
        },
        {
          tag: "Developer DX · MCP & OSDK",
          title: "Ontology-as-MCP & Typed OSDK",
          detail:
            "Auto-register typed Streamable HTTP MCP tools per namespace with LIFO cleanup, and generate zero-dep TypeScript, Python, or Go SDKs in one command.",
        },
        {
          tag: "Quality Gate · fdbase eval",
          title: "Sandboxed Eval & Signed Fit-Outs",
          detail:
            "Test agent accuracy, HITL triggers, and zero policy leakage in ephemeral PG17 sandboxes, then ship Ed25519-signed .fdbpkg packs preserving L5 Tenant Overlays.",
        },
      ],
      profilesTitle: "Three progressive profiles (100% backward compatible)",
      profiles: [
        {
          id: "base",
          badge: "FDBASE_PROFILE=base",
          title: "Core Data Foundation",
          summary:
            "L1 microkernel + L2 protocols + FDBase Studio + Ontology, Connectors, Tables, VFS, Collab & MCP. Clean headless backend for apps & AI agents.",
        },
        {
          id: "fde",
          badge: "FDBASE_PROFILE=fde",
          title: "FDE Delivery Base",
          summary:
            "Everything in base + Workflows, optional Refinery/RAG, signed .fdbpkg Fit-Out engine, fdbase-node edge bridge & L1 Tone IR Workshop panels.",
        },
        {
          id: "workspace",
          badge: "FDBASE_PROFILE=workspace",
          title: "Optional Workspace Suite",
          summary:
            "Adds optional batteries-included office apps (AI Hub Chat, Meetings, Projects, Kanban/Form views & IM Channels) for turnkey teams.",
        },
      ],
    },
    modulesSection: {
      title: "FDBase Studio & optional Workspace suite",
      subtitle:
        "Focused by default on data ontology, connectors, approvals, and developer DX — with office apps cleanly modularized as an optional suite.",
      items: [
        {
          id: "dashboard",
          screenshotId: "dashboard-exec",
          title: "Executive Governance Cockpit",
          summary: "Track LLM spend, local model offload, HITL turnaround, and automation throughput.",
        },
        {
          id: "settings",
          screenshotId: "settings-control-plane",
          title: "Control Plane & Free White-Label",
          summary: "Manage LLM gateway routing, OIDC/RBAC policies, telemetry, and zero-FOUC branding.",
        },
        {
          id: "kanban",
          screenshotId: "tables-kanban",
          title: "Kanban Board (Optional Workspace)",
          summary: "Shares the underlying typed schema with per-stage counts and monetary rollups.",
        },
        {
          id: "projects",
          screenshotId: "projects-space",
          title: "Project Spaces & Memory (Optional)",
          summary: "Scope files, tables, and human-curated .fdbase/MEMORY.md per project boundary.",
        },
        {
          id: "meetings",
          screenshotId: "meetings-sync",
          title: "AI Meetings (Optional Workspace)",
          summary: "Waveform-synced transcripts, speaker stats, and summary templates when enabled.",
        },
        {
          id: "mobile",
          screenshotId: "mobile-showcase",
          title: "Mobile Touch PWA",
          summary: "Zero-install mobile web interface for clearing urgent HITL approvals on the move.",
        },
      ],
    },
    architectureSection: {
      title: "Four-layer freedom boundaries · Single-binary stack",
      tiers: [
        {
          label: "L4 Optional & Fit-Out",
          summary: "Independent .fdbpkg vertical packs (+ sacred L5 Tenant Overlay) · Optional Workspace suite · IM Channel sidecars",
        },
        {
          label: "L3 Core Data Engines",
          summary: "modules/ontology (Query/OSP/PSP/Action/MCP) · modules/connectors (Projection/Writeback) · tables · vfs · collab · FDBase Studio",
        },
        {
          label: "L2 Locked Protocols",
          summary: "fdb:// · fdbase.ontology/v1 · fdbase.connector/v1 · Tone IR · Cordis Scope (LIFO) · ext/wire v2 · OpenAPI 3.1 · conformance",
        },
        {
          label: "L1 Solid Microkernel",
          summary: "Standard PG17 (Dual DSN, zero hard pgvector) · Standard S3 (Default RustFS/local) · Auth/Principal.Attrs · Dual-UID · Vault · HITL · Audit",
        },
      ],
      facts: [
        {
          metric: "Apache-2.0",
          title: "Open source & free white-label",
          detail: "Server-injected brand.json with zero paywalls for commercial rebranding.",
        },
        {
          metric: "Go + PG17 + S3",
          title: "Zero heavy middleware",
          detail: "One static binary on PG17 + S3 — no Neo4j, Spark, Redis, or Kafka to operate.",
        },
        {
          metric: "Dual-UID · OSP/PSP",
          title: "Unbypassable AI guardrails",
          detail: "Control plane owns master keys; row/field policies and HITL approvals cannot be bypassed.",
        },
        {
          metric: "512 MB · Zero Fork",
          title: "Small box to HA cluster",
          detail: "Boots in 512 MB RAM and delivers identically via Docker, systemd, Helm, or OEM appliances.",
        },
      ],
    },
    deploySection: {
      title: "Deploy & Developer Toolchain",
      copyLabel: "Copy",
      copiedLabel: "Copied",
      copyFailedLabel: "Failed",
      tabs: [
        {
          id: "docker",
          label: "Docker",
          meta: "512 MB RAM minimum · Set FDBASE_PROFILE=base|fde|workspace · Open http://localhost:8080/setup",
          command: `git clone https://github.com/fdbase/fdbase.git && cd fdbase
cp .env.example .env
FDBASE_PROFILE=fde make docker-up`,
        },
        {
          id: "client",
          label: "Ontology CLI & OSDK",
          meta: "Static conformance · TS/Python/Go OSDK codegen · Sandboxed eval · Streamable HTTP MCP",
          command: `fdbase-conformance ontology ontology.yaml
fdbase ontology codegen ontology.yaml --lang ts --out ./generated/sdk
fdbase eval run evals/trade-eval.yaml --ontology ontology.yaml
# MCP Endpoint: https://box.fdbase.com/api/v1/mcp`,
        },
        {
          id: "source",
          label: "Source",
          meta: "Go 1.26+ · Node.js 22 · pnpm 12+ · Full gates + static binaries",
          command: `make env-up
make check && make build && make conformance
make dev-server`,
        },
        {
          id: "cluster",
          label: "systemd / K8s",
          meta: "Bare-metal Linux without Docker, or stateless Helm replicas",
          command: `sudo bash deploy/systemd/install.sh --dry-run
sudo bash deploy/systemd/install.sh

helm upgrade --install fdbase deploy/helm/fdbase --set ha.enabled=true --set replicaCount=2`,
        },
      ],
    },
    footer: {
      license: "Apache-2.0",
      links: {
        live: "Live Studio",
        courses: "FDE Courses",
        github: "GitHub",
      },
    },
    lightbox: {
      close: "Close preview",
      prev: "Previous",
      next: "Next",
      lightView: "Light",
      darkView: "Dark",
    },
    screenshots: {
      "devstudio-mcp": {
        id: "devstudio-mcp",
        lightSrc: "/screenshots/devstudio-mcp-light.webp",
        title: "Studio & MCP Playground",
        caption: "Invoke live Ontology MCP tools and OpenAPI 3.1 endpoints with copyable OSDK & mcp.json.",
        aspect: "desktop",
      },
      "approvals-workbench": {
        id: "approvals-workbench",
        lightSrc: "/screenshots/approvals-workbench-light.webp",
        title: "HITL Approvals Gate",
        caption: "Persistent human sign-off queue for Kinetic Actions with staging diffs and audit trails.",
        aspect: "desktop",
      },
      "tables-grid": {
        id: "tables-grid",
        lightSrc: "/screenshots/tables-grid-light.webp",
        title: "Structured Data Engine",
        caption: "Strongly typed fld_* keys, cell-level lineage, optimistic locking, and staging diff reviews.",
        aspect: "desktop",
      },
      "workflows-canvas": {
        id: "workflows-canvas",
        lightSrc: "/screenshots/workflows-canvas-light.webp",
        title: "Workflow Automation",
        caption: "Chain CloudEvents, Ontology actions, conditional branches, HITL gates, and dry-runs.",
        aspect: "desktop",
      },
      "hub-ai": {
        id: "hub-ai",
        lightSrc: "/screenshots/hub-ai-light.webp",
        darkSrc: "/screenshots/hub-ai-dark.webp",
        title: "AI Hub (Optional Workspace)",
        caption: "Queries governed enterprise objects and files with Markdown tables, Mermaid diagrams, and citations.",
        aspect: "desktop",
      },
      "dashboard-exec": {
        id: "dashboard-exec",
        lightSrc: "/screenshots/dashboard-exec-light.webp",
        title: "Executive Governance Cockpit",
        caption: "Monitors LLM spend, local offload, approval turnaround, and automation throughput.",
        aspect: "desktop",
      },
      "settings-control-plane": {
        id: "settings-control-plane",
        lightSrc: "/screenshots/settings-control-plane-light.webp",
        title: "Control Plane & White-Label",
        caption: "System health, LLM gateway routing, OIDC/RBAC roles, and free zero-FOUC white-labeling.",
        aspect: "desktop",
      },
      "tables-kanban": {
        id: "tables-kanban",
        lightSrc: "/screenshots/tables-kanban-light.webp",
        title: "Kanban Board (Optional Workspace)",
        caption: "Shares the same structured object schema with per-stage counts and monetary totals.",
        aspect: "desktop",
      },
      "projects-space": {
        id: "projects-space",
        lightSrc: "/screenshots/projects-space-light.webp",
        title: "Project Spaces & Memory",
        caption: "Organizes files, tables, milestones, and transparent .fdbase/MEMORY.md per project.",
        aspect: "desktop",
      },
      "meetings-sync": {
        id: "meetings-sync",
        lightSrc: "/screenshots/meetings-sync-light.webp",
        darkSrc: "/screenshots/meetings-sync-dark.webp",
        title: "AI Meetings (Optional Workspace)",
        caption: "Waveform-synced transcripts, silence skipping, speaker renaming, and summary templates.",
        aspect: "desktop",
      },
      "mobile-showcase": {
        id: "mobile-showcase",
        lightSrc: "/screenshots/mobile-showcase-390.webp",
        title: "Mobile Touch PWA",
        caption: "Touch-first mobile web layout for clearing urgent HITL approvals on the move.",
        aspect: "mobile",
      },
    },
  },
};
