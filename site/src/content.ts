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
  layer: string;
  label: string;
  summary: string;
}

export interface CustomizationSpecies {
  index: string;
  kind: string;
  title: string;
  detail: string;
}

export interface PackagingTier {
  id: string;
  badge: string;
  title: string;
  summary: string;
}

export interface ArchitectureFact {
  metric: string;
  title: string;
  detail: string;
}

export interface EcosystemRepo {
  slug: string;
  name: string;
  badge: string;
  href: string;
  summary: string;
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
    ecosystem: string;
    deploy: string;
    menuOpen: string;
    menuClose: string;
  };
  hero: {
    eyebrowPrefix: string;
    eyebrowLicense: string;
    eyebrowSuffix: string;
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
    subtitle: string;
    tiers: ArchitectureTier[];
    speciesTitle: string;
    speciesSubtitle: string;
    species: CustomizationSpecies[];
    packagingTitle: string;
    packagingTiers: PackagingTier[];
    facts: ArchitectureFact[];
  };
  ecosystemSection: {
    title: string;
    subtitle: string;
    meta: string;
    repos: EcosystemRepo[];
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
      registry: string;
      desktop: string;
      mobile: string;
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
  githubOrg: "https://github.com/fdbase",
  github: "https://github.com/fdbase/fdbase",
  desktop: "https://github.com/fdbase/desktop",
  mobile: "https://github.com/fdbase/mobile",
  plugins: "https://github.com/fdbase/plugins",
  templates: "https://github.com/fdbase/templates",
  registry: "https://github.com/fdbase/registry",
  registryFeed: "https://fdbase.com/registry/index.json",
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
      architecture: "架构与定制",
      ecosystem: "开源生态",
      deploy: "部署",
      menuOpen: "打开菜单",
      menuClose: "关闭菜单",
    },
    hero: {
      eyebrowPrefix: "v0.8.0 六仓开源矩阵 · ",
      eyebrowLicense: "Apache-2.0",
      eyebrowSuffix: " · 单二进制 + PostgreSQL 17",
      title: "开源企业级数据本体与行动基座，跑在自己的 PostgreSQL 17 上",
      lead: "一份 ontology.yaml 收敛 SQL、ERP 与合同 PDF，自动生成 REST API、MCP 工具、强类型 OSDK 与受 HITL 审批保护的业务写回。",
      primaryCta: "体验在线 Studio",
      secondaryCta: "部署 FDBase",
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
        "以标准 PostgreSQL 17 落地语义本体与动力层写回——零图数据库、零大数据集群。",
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
            "增量游标物化投影进本地 PG17 并保留 source_pk / synced_at 血缘；内置 PG / REST / Mock 驱动，经 ext/wire v2 接入金蝶、用友、SAP 写回。",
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
            "在 base 之上加入 Workflows、可选 Refinery / RAG、.fdbpkg 签名精装引擎、fdbase-node 边缘桥接与 L1 Tone IR 声明式作战面板。",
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
          summary: "统一管理模型网关路由、OIDC / RBAC 权限、健康检查与零闪烁双语商业换标。",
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
          title: "移动触屏 PWA & 纯原生双端",
          summary: "浏览器免装 PWA 随时拍板 HITL 审批；另有 fdbase/mobile 纯原生 Kotlin / Compose 与 Swift 6 / SwiftUI 客户端。",
        },
      ],
    },
    architectureSection: {
      title: "五层自由度架构 · ADR\u20110005 四大定制物种",
      subtitle:
        "从不可绕过的安全微核到永不覆盖的租户软装，插件、模板、主题与客户端彻底正交。",
      tiers: [
        {
          layer: "L5",
          label: "租户软装覆写",
          summary: "RFC 7396 顶层合并 · 客户字段扩展、审批阈值与界面偏好在升版与回滚时永不被覆盖、绝不 DROP TABLE",
        },
        {
          layer: "L4",
          label: "签名精装与套件",
          summary: "独立仓 Ed25519 签名 .fdbpkg 行业精装包 · 可选 Workspace 套件 · 官方 10 款 Gold 插件与 3 套零代码模板",
        },
        {
          layer: "L3",
          label: "17 块内置积木",
          summary: "ontology · connectors · tables · vfs · collab · workflows · devstudio 等 17 个内聚积木（零跨模块 SQL）与 Studio 控制面",
        },
        {
          layer: "L2",
          label: "锁死开放协议",
          summary: "extsdk@v0.8.0 · fdb:// · ManifestV2 · fdbase.ontology/v1 · fdbase.connector/v1 · Tone IR · Cordis Scope (LIFO) · ext/wire v2 · OpenAPI 3.1",
        },
        {
          layer: "L1",
          label: "锁死安全微核",
          summary: "标准 PG17（双 DSN，零 pgvector 硬依赖）· 标准 S3（RustFS / local）· Auth / Principal.Attrs · 双 UID 10001/10002 · Vault · HITL · Audit",
        },
      ],
      speciesTitle: "ADR-0005 四大正交定制物种",
      speciesSubtitle: "按信任边界与分发方式严格拆解，避免插件、模板、换肤与客户端混为一谈。",
      species: [
        {
          index: "Plugins · 可执行代码",
          kind: "可执行代码",
          title: "代码插件",
          detail:
            "仅管理员安装；强制 Ed25519 验签、双 UID 10002 或 OCI 沙箱、egressDomains 出网白名单与 Cordis LIFO 零残留卸载。",
        },
        {
          index: "Templates · 零代码声明",
          kind: "零代码声明",
          title: "零代码业务模板",
          detail:
            "纯声明式 fld_* 数据表、流程、SKILL.md 与 L1 Tone IR 视图；支持自由克隆与导出，经 requiresPlugins 声明前置插件。",
        },
        {
          index: "Themes · 纯 JSON 令牌",
          kind: "纯 JSON 令牌",
          title: "主题与商业白标",
          detail:
            "纯 JSON 声明 Tone UI v1.3 --tone-* OKLCH 色彩与品牌令牌，区分企业默认与个人偏好双层作用域，零 JS 注入。",
        },
        {
          index: "Clients · 无头消费端",
          kind: "无头消费端",
          title: "独立无头客户端",
          detail:
            "严格消费 L2 OpenAPI 3.1、SSE 与 Streamable HTTP MCP；桌面安全壳与纯原生移动客户端独立演进，零后端耦合。",
        },
      ],
      packagingTitle: "三级 .fdbpkg 签名打包规范",
      packagingTiers: [
        {
          id: "tier-1",
          badge: "Tier 1 · ≤ 16 MiB",
          title: "跨平台零代码声明包",
          summary:
            "封装业务模板、OKLCH 主题、本体与评测套件，无平台架构差异，一键离线验签安装。",
        },
        {
          id: "tier-2",
          badge: "Tier 2 · ≤ 50 MiB",
          title: "原生静态二进制插件",
          summary:
            "按 linux-amd64 / linux-arm64 / darwin-arm64 独立构建 Go / Rust 二进制，由主控降权 UID 10002 直接托管，无需 Docker。",
        },
        {
          id: "tier-3",
          badge: "Tier 3 · OCI @sha256",
          title: "重型运行时容器契约",
          summary:
            "轻量化契约 .fdbpkg 配合固定 @sha256 摘要的 ghcr.io/fdbase 镜像，承载 ONLYOFFICE / Collabora WOPI 或 OCR 引擎。",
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
    ecosystemSection: {
      title: "六仓开源生态矩阵",
      subtitle: "全部以 Apache\u20112.0 托管于 github.com/fdbase，共享 L2 协议与签名供应链。",
      meta: "6 公开仓库 · v0.8.0 正式签发 · 17/17 Registry 已发布",
      repos: [
        {
          slug: "fdbase",
          name: "fdbase/fdbase",
          badge: "extsdk@v0.8.0",
          href: LINKS.github,
          summary:
            "核心服务端、L1/L2 协议、17 块内置积木、Web Studio、零依赖 Go extsdk（含 TS / Python SDK）与 fdbase-conformance 认证器。",
        },
        {
          slug: "desktop",
          name: "fdbase/desktop",
          badge: "< 3,000 LOC",
          href: LINKS.desktop,
          summary:
            "跨平台桌面端（macOS、Windows、Linux）：防 RCE 轻量 Electron 安全壳 + 原生 Rust edge 守护进程，双轨录音、目录同步且零内嵌 PG。",
        },
        {
          slug: "mobile",
          name: "fdbase/mobile",
          badge: "Kotlin 2 · Swift 6",
          href: LINKS.mobile,
          summary:
            "纯原生 Android（Jetpack Compose）与 iOS（SwiftUI）双端，共享 Tone UI v1.3 令牌与 14 块 / 9 图表原生 L1 Tone IR，零 WebView 套壳。",
        },
        {
          slug: "plugins",
          name: "fdbase/plugins",
          badge: "v0.8.0 · 10 Gold",
          href: LINKS.plugins,
          summary:
            "10 款 Gold 认证云端插件：7 条全渠道 IM 通道（Slack、Telegram、钉钉、企微、Discord、WhatsApp、Teams）与 3 款知识库连接器（飞书、Notion、Confluence）。",
        },
        {
          slug: "templates",
          name: "fdbase/templates",
          badge: "v0.8.0 · 3 + 3",
          href: LINKS.templates,
          summary:
            "3 套 Gold 零代码业务模板（trade-quote、sales-crm、ontology-trade）与 3 套纯 JSON OKLCH 主题（tone-light、tone-dark、enterprise-slate）。",
        },
        {
          slug: "registry",
          name: "fdbase/registry",
          badge: "17/17 Signed",
          href: LINKS.registry,
          summary:
            "17/17 已签发目录（11 插件项 + 3 模板 + 3 主题），发布 Ed25519 签名 fdbase.com/registry/index.json 与 .sig，支持私有镜像与气隙离线。",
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
FDBASE_PROFILE=fde make docker-up
# 可选启用 IM 通道 Sidecar：docker compose --profile channels up -d`,
        },
        {
          id: "client",
          label: "SDK & Registry",
          meta: "引入零依赖 Go extsdk@v0.8.0 · 静态本体认证 · 生成 OSDK · 读取 Ed25519 签名 Registry",
          command: `go get github.com/fdbase/fdbase/server/pkg/extsdk@v0.8.0
fdbase-conformance ontology ontology.yaml
fdbase ontology codegen ontology.yaml --lang ts --out ./generated/sdk
curl -fsSL https://fdbase.com/registry/index.json`,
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
        github: "GitHub 组织",
        registry: "签名 Registry",
        desktop: "桌面端",
        mobile: "移动端",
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
        caption: "健康遥测、多模型网关路由、OIDC / RBAC 权限与免费双语零闪烁白标。",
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
        title: "移动触屏 PWA & 纯原生双端",
        caption: "免装 PWA 随时处理 HITL 审批，另有 fdbase/mobile 原生 Android / iOS 客户端。",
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
      ecosystem: "Ecosystem",
      deploy: "Deploy",
      menuOpen: "Open menu",
      menuClose: "Close menu",
    },
    hero: {
      eyebrowPrefix: "v0.8.0 6-Repo Ecosystem · ",
      eyebrowLicense: "Apache-2.0",
      eyebrowSuffix: " · Single Go Binary + PostgreSQL 17",
      title: "Open enterprise data & action foundation on standard PostgreSQL 17",
      lead: "One ontology.yaml unifies SQL tables, ERPs, and contract PDFs into REST APIs, MCP tools, typed OSDKs, and HITL-governed writebacks.",
      primaryCta: "Open Live Studio",
      secondaryCta: "Deploy FDBase",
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
        "Semantic ontology and kinetic writebacks built on standard PostgreSQL 17 — zero graph DB, zero Spark/Kafka.",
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
            "Incremental cursor materialized projections into PG17 with mandatory source_pk / synced_at lineage — built-in PG / REST / Mock drivers + ext/wire v2 ERP sidecars.",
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
            "Everything in base + Workflows, optional Refinery / RAG, signed .fdbpkg Fit-Out engine, fdbase-node edge bridge & L1 Tone IR Workshop panels.",
        },
        {
          id: "workspace",
          badge: "FDBASE_PROFILE=workspace",
          title: "Optional Workspace Suite",
          summary:
            "Adds optional batteries-included office apps (AI Hub Chat, Meetings, Projects, Kanban / Form views & IM Channels) for turnkey teams.",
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
          summary: "Manage LLM gateway routing, OIDC / RBAC policies, telemetry, and zero-FOUC branding.",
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
          title: "Touch PWA & Native Mobile",
          summary: "Zero-install Touch PWA for clearing HITL approvals, plus pure-native Android (Kotlin / Compose) & iOS (Swift 6 / SwiftUI) in fdbase/mobile.",
        },
      ],
    },
    architectureSection: {
      title: "Five-layer architecture · ADR\u20110005 four-species customization",
      subtitle:
        "From an unbypassable microkernel to sacred tenant overlays — plugins, templates, themes, and clients stay strictly orthogonal.",
      tiers: [
        {
          layer: "L5",
          label: "Tenant Overlay",
          summary: "RFC 7396 top-layer merge · customer field extensions, approval thresholds & views never overwritten on upgrade or rollback",
        },
        {
          layer: "L4",
          label: "Turnkey .fdbpkg Fit-Out",
          summary: "Independent Ed25519-signed .fdbpkg vertical packs · optional Workspace suite · 10 Gold plugins & 3 zero-code starters",
        },
        {
          layer: "L3",
          label: "17 Built-in Bricks",
          summary: "17 cohesive built-in bricks (ontology, connectors, tables, vfs, collab, workflows, devstudio — zero cross-module SQL) & FDBase Studio",
        },
        {
          layer: "L2",
          label: "Locked Open Protocols",
          summary: "extsdk@v0.8.0 · fdb:// · ManifestV2 · fdbase.ontology/v1 · fdbase.connector/v1 · Tone IR · Cordis Scope (LIFO) · ext/wire v2 · OpenAPI 3.1",
        },
        {
          layer: "L1",
          label: "Immutable Microkernel",
          summary: "Standard PG17 (Dual DSN, zero hard pgvector) · Standard S3 (RustFS / local) · Auth / Principal.Attrs · Dual-UID 10001/10002 · Vault · HITL · Audit",
        },
      ],
      speciesTitle: "ADR-0005 four-species customization taxonomy",
      speciesSubtitle: "Strict separation by trust boundary and distribution model — zero conflation between executable code and declarative assets.",
      species: [
        {
          index: "Plugins · Executable Code",
          kind: "Executable Code",
          title: "Code Plugins",
          detail:
            "Admin-only installation with mandatory Ed25519 signatures, Dual-UID 10002 or OCI isolation, egressDomains allowlists, and Cordis LIFO teardown.",
        },
        {
          index: "Templates · Zero-Code",
          kind: "Zero-Code Declarative",
          title: "Business Templates",
          detail:
            "Declarative fld_* schemas, workflows, SKILL.md, and L1 Tone IR views — freely cloneable and exportable with explicit requiresPlugins checks.",
        },
        {
          index: "Themes · Pure-JSON Tokens",
          kind: "Pure-JSON Tokens",
          title: "Themes & White-Label",
          detail:
            "Pure JSON Tone UI v1.3 --tone-* OKLCH palettes with enterprise default and personal preference scopes — server-injected with zero JS execution.",
        },
        {
          index: "Clients · Headless",
          kind: "Headless Consumers",
          title: "Headless Clients",
          detail:
            "External consumers of L2 OpenAPI 3.1, SSE, and Streamable HTTP MCP — desktop and pure-native mobile ship independently from the server core.",
        },
      ],
      packagingTitle: "Three-tier .fdbpkg packaging specification",
      packagingTiers: [
        {
          id: "tier-1",
          badge: "Tier 1 · ≤ 16 MiB",
          title: "Cross-Platform Declarative",
          summary:
            "Zero-code templates, OKLCH themes, ontologies, and eval packs — architecture-independent and verified offline.",
        },
        {
          id: "tier-2",
          badge: "Tier 2 · ≤ 50 MiB",
          title: "Static Go / Rust Binaries",
          summary:
            "Per-OS/Arch binaries (linux-amd64, linux-arm64, darwin-arm64) supervised under lowered UID 10002 without Docker.",
        },
        {
          id: "tier-3",
          badge: "Tier 3 · OCI @sha256",
          title: "Heavy Runtime OCI Contract",
          summary:
            "Lightweight .fdbpkg contract paired with @sha256-pinned ghcr.io/fdbase images for ONLYOFFICE / Collabora WOPI or OCR.",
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
    ecosystemSection: {
      title: "Six-repository open-source matrix",
      subtitle:
        "All six Apache\u20112.0 repos at github.com/fdbase, sharing L2 open protocols and Ed25519 signing.",
      meta: "6 Public Repos · v0.8.0 Live · 17/17 Registry Published",
      repos: [
        {
          slug: "fdbase",
          name: "fdbase/fdbase",
          badge: "extsdk@v0.8.0",
          href: LINKS.github,
          summary:
            "Core server, L1/L2 protocols, 17 built-in bricks, Web Studio, zero-dep Go extsdk (plus TS/Python SDKs), and fdbase-conformance.",
        },
        {
          slug: "desktop",
          name: "fdbase/desktop",
          badge: "< 3,000 LOC",
          href: LINKS.desktop,
          summary:
            "Cross-platform Desktop (macOS, Windows, Linux): hardened thin Electron shell + native Rust edge daemon (CoreAudio dual-track, VFS sync, zero embedded DB).",
        },
        {
          slug: "mobile",
          name: "fdbase/mobile",
          badge: "Kotlin 2 · Swift 6",
          href: LINKS.mobile,
          summary:
            "Pure-native Android (Jetpack Compose) and iOS (SwiftUI) sharing Tone UI v1.3 SSOT tokens and 14-block / 9-chart native L1 Tone IR — zero WebView.",
        },
        {
          slug: "plugins",
          name: "fdbase/plugins",
          badge: "v0.8.0 · 10 Gold",
          href: LINKS.plugins,
          summary:
            "10 Gold-certified cloud plugins: 7 IM channels (Slack, Telegram, DingTalk, WeChat, Discord, WhatsApp, Teams) + 3 KB connectors (Feishu Docs, Notion, Confluence).",
        },
        {
          slug: "templates",
          name: "fdbase/templates",
          badge: "v0.8.0 · 3 + 3",
          href: LINKS.templates,
          summary:
            "3 Gold zero-code starters (trade-quote, sales-crm, ontology-trade) + 3 pure-JSON OKLCH themes (tone-light, tone-dark, enterprise-slate).",
        },
        {
          slug: "registry",
          name: "fdbase/registry",
          badge: "17/17 Signed",
          href: LINKS.registry,
          summary:
            "17/17 published catalog entries (11 plugins + 3 templates + 3 themes), Ed25519-signed fdbase.com/registry/index.json & .sig, private mirror & air-gap support.",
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
FDBASE_PROFILE=fde make docker-up
# Optional IM channel sidecars: docker compose --profile channels up -d`,
        },
        {
          id: "client",
          label: "SDK & Registry",
          meta: "Zero-dep Go extsdk@v0.8.0 · Static ontology conformance · OSDK codegen · Signed Registry feed",
          command: `go get github.com/fdbase/fdbase/server/pkg/extsdk@v0.8.0
fdbase-conformance ontology ontology.yaml
fdbase ontology codegen ontology.yaml --lang ts --out ./generated/sdk
curl -fsSL https://fdbase.com/registry/index.json`,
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
        github: "GitHub Org",
        registry: "Signed Registry",
        desktop: "Desktop",
        mobile: "Mobile",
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
        caption: "System health, LLM gateway routing, OIDC / RBAC roles, and free zero-FOUC white-labeling.",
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
        title: "Touch PWA & Native Mobile",
        caption: "Zero-install Touch PWA plus pure-native Android & iOS clients in fdbase/mobile.",
        aspect: "mobile",
      },
    },
  },
};
