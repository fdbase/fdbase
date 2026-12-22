export type Locale = "zh" | "en";

export interface DeployMode {
  id: string;
  label: string;
  summary: string;
  target: string;
  command: string;
  notes: string[];
}

export interface PillarItem {
  id: string;
  title: string;
  summary: string;
  detail: string;
}

export interface StatItem {
  value: string;
  label: string;
  note: string;
}

export interface ArchLayer {
  layer: string;
  name: string;
  spec: string;
}

export interface SiteCopy {
  metaTitle: string;
  nav: {
    capabilities: string;
    architecture: string;
    deploy: string;
    ecosystem: string;
    courses: string;
    liveDemo: string;
  };
  hero: {
    badge: string;
    title: string;
    subtitle: string;
    primaryCta: string;
    secondaryCta: string;
    githubCta: string;
    terminalTitle: string;
    terminalCommand: string;
    terminalOutput: string[];
    copied: string;
    copy: string;
  };
  stats: StatItem[];
  capabilities: {
    title: string;
    subtitle: string;
    items: PillarItem[];
  };
  architecture: {
    title: string;
    subtitle: string;
    layers: ArchLayer[];
    invariantsTitle: string;
    invariants: string[];
  };
  deploy: {
    title: string;
    subtitle: string;
    modes: DeployMode[];
    copyCommand: string;
    copied: string;
    sourceHint: string;
  };
  ecosystem: {
    title: string;
    subtitle: string;
    builtinTitle: string;
    builtinDesc: string;
    builtinItems: string[];
    pluginsTitle: string;
    pluginsDesc: string;
    pluginItems: string[];
    packsTitle: string;
    packsDesc: string;
    packItems: { name: string; desc: string }[];
    conformanceTitle: string;
    conformanceDesc: string;
    conformanceCmd: string;
  };
  cta: {
    title: string;
    subtitle: string;
    primary: string;
    secondary: string;
  };
  footer: {
    tagline: string;
    license: string;
    links: {
      live: string;
      courses: string;
      github: string;
      author: string;
    };
  };
}

export const LINKS = {
  github: "https://github.com/realchendahuang/fdbase",
  liveDemo: "https://box.fdbase.com",
  courses: "https://learn.fdbase.com",
  author: "https://chendahuang.com",
};

export const COPY: Record<Locale, SiteCopy> = {
  zh: {
    metaTitle: "FDBase — 100% 开源企业级私有 AI 工作台与全栈开发基座",
    nav: {
      capabilities: "核心能力",
      architecture: "系统架构",
      deploy: "部署形态",
      ecosystem: "开放生态",
      courses: "课程中心",
      liveDemo: "体验在线实例",
    },
    hero: {
      badge: "Apache-2.0 永久免费开源 · 双端双语免费白标",
      title: "企业级私有 AI 工作台与全栈开发基座",
      subtitle:
        "空间网盘 × AI 多维表格 × 满血原生 AI 员工。单一 Go 微核控制面配合 PostgreSQL 17，512 MB 即可私有部署，彻底解耦 Docker，不设商业白标付费墙。",
      primaryCta: "查看部署方式",
      secondaryCta: "体验在线实例",
      githubCta: "GitHub 仓库",
      terminalTitle: "一分钟本地启动",
      terminalCommand:
        "git clone https://github.com/realchendahuang/fdbase.git && cd fdbase && cp .env.example .env && make docker-up",
      terminalOutput: [
        "fdbased  listening on :8080 · 55 PG17 tables migrated (29 kernel + 8 modules)",
        "web-os   Zero-FOUC bilingual brand.json injected · gzip 82.5 KB",
        "sandbox  zero-API-key starter workspace ready at http://localhost:8080/setup",
      ],
      copy: "复制命令",
      copied: "已复制",
    },
    stats: [
      {
        value: "55",
        label: "PostgreSQL 17 业务表",
        note: "29 张微核表 + 8 大独立可选模块 26 表，单库双 DSN 兼容 Pigsty HA",
      },
      {
        value: "4",
        label: "零依赖 Go 静态二进制",
        note: "fdbased · fdbase CLI · fdbase-conformance · fdbase-channel-plugin",
      },
      {
        value: "4 + 1",
        label: "同源生产交付形态",
        note: "Compose/商店 · Linux systemd · K8s Helm · OEM 一体机 + 轻桌面安全壳",
      },
      {
        value: "9 / 9",
        label: "Gold 级官方扩展清单",
        note: "7 大合规 IM 通道 Sidecar + 2 套纯声明式 SQPKG 行业套件",
      },
    ],
    capabilities: {
      title: "围绕真实业务脊椎，把零散工具收拢为一座可控基座",
      subtitle:
        "不是拼凑出来的聊天套壳，而是将文件溯源、结构化台账、原生 Agent 执行与人机审批打通在同一套可审计内核之上。",
      items: [
        {
          id: "vault",
          title: "空间网盘与双轨混合检索",
          summary: "宿主机透明目录树 + PG17 pgvector RRF 混合检索。",
          detail:
            "文档按空间与权限隔离存储，多态 document_chunks 支持新数据源零改表接入，AI 回答直接携带文件与位置溯源锚点。",
        },
        {
          id: "tables",
          title: "AI 原生多维表格",
          summary: "14 类字段、多币种汇率锁价、批次撤销与套打导出。",
          detail:
            "不可变 fld_* 列键配合 JSONB LZ4 压缩，支持单元格来源溯源与敏感列动态裁剪，业务表改列不破坏上层应用。",
        },
        {
          id: "agents",
          title: "满血原生 Agent 与 0 内存审批",
          summary: "Tier 1 原生 pi 运行时 + ACP / Codex 插槽，双 UID 权限隔离。",
          detail:
            "控制面以 fdbased (10001) 独占主密钥，Agent 子进程降权至 fdbase-agent (10002)；高风险动作落盘挂起等待审批，重启不丢状态。",
        },
        {
          id: "ext",
          title: "统一扩展平面与 L1–L3 造物",
          summary: "一份 fdbase-extension.json 贯通 8 大扩展槽与 4 档运行态。",
          detail:
            "支持声明式 Tone Blocks IR、独立受限数据库角色（ROLE fdbase_app_<slug>）与容器化蓝绿发布，Go AST 守卫强制零跨模块耦合。",
        },
        {
          id: "whitelabel",
          title: "双端双语 0 ms 免费白标",
          summary: "改一份 brand.json，Web OS 与桌面端同步换标零闪烁。",
          detail:
            "服务端 HTML 直注品牌与主题令牌，原生支持中英文双语与 OEM 自助出包，Apache-2.0 永久免收白标授权费。",
        },
        {
          id: "ha",
          title: "三阶零额外协调器高可用",
          summary: "单机零负担，多机复用 PG17 LISTEN/NOTIFY 控制信令总线。",
          detail:
            "无需额外引入 Redis 或 etcd；支持节点 HMAC 鉴权与 owner_node SSE 内网反代防环，搭配轻桌面端可接入本地算力节点。",
        },
      ],
    },
    architecture: {
      title: "微核分层架构与不可越界工程红线",
      subtitle:
        "从数据库双 DSN、Go AST 单向依赖扫描到 Electron 防 RCE 安全壳，每一条架构边界均由自动化测试与 CI 硬门禁守护。",
      layers: [
        {
          layer: "L3",
          name: "客户端与接入层",
          spec: "React 19 Tone UI Web OS / Mobile-First PWA（主包 ~83 KB gzip）+ 轻量 Electron 安全壳与本地算力节点（零内嵌 PG17）",
        },
        {
          layer: "L2",
          name: "原生 Agent 与开放生态层",
          spec: "pi / ACP / Codex 满血 Harness + 12 KB 自动落盘 fdbase CLI / Streamable HTTP MCP + 7 官方通道插件与 SQPKG",
        },
        {
          layer: "L1",
          name: "Go 1.26 微核控制面 (fdbased)",
          spec: "platform（双 DSN / Argon2id+HKDF / 6 驱动 / HA）→ ext（清单 / 策略 / 隔离）→ core（29 表）→ 8 大独立可选模块（26 表）",
        },
        {
          layer: "L0",
          name: "单一真源数据层",
          spec: "PostgreSQL 17 + pgvector（halfvec）· 月度声明式分区审计/用量日志 · 单机或外置 Pigsty 高可用集群",
        },
      ],
      invariantsTitle: "CI 强制守护的 5 条底层红线",
      invariants: [
        "彻底解耦 Docker：静态 CGO_ENABLED=0 Go 二进制同源适配 4 种服务端生产交付形态。",
        "桌面端零内嵌数据库：CI 硬门禁禁止 desktop/ 引入任何嵌入式 Postgres 或内置 Docker 运行时。",
        "双 UID 最小权限：fdbased (10001) 独占 0600 .master.key，fdbase-agent (10002) 禁止读取控制面凭据。",
        "Go AST 单向依赖边界：8 大官方模块全部经 internal/ext 注册，零跨模块直接 import。",
        "完整接口契约：Huma + Chi 自动导出 OpenAPI 3.1.0，提供 fdbase-conformance 宿主与扩展一致性认证。",
      ],
    },
    deploy: {
      title: "同一套二进制，4 种服务端生产交付 + 轻桌面端",
      subtitle: "按你的基础设施现状选择部署形态，不绑定云厂商，不强迫容器化。",
      copyCommand: "复制命令",
      copied: "已复制",
      sourceHint: "完整清单与生产校验命令见仓库 deploy/ 与 make verify-deploy。",
      modes: [
        {
          id: "compose",
          label: "Docker Compose",
          target: "个人 / 团队快速上线 · 1Panel / CasaOS 一键模板",
          summary: "默认双容器 512 MB 起步，按需组合 refinery 文档解析、observability 监控与双机 ha Profile。",
          command: `# 单机生产编排
docker compose -f deploy/compose/docker-compose.prod.yml --env-file .env.prod up -d

# 按需启用双机 HA + 文档解析 + 监控
docker compose -f deploy/compose/docker-compose.prod.yml \\
  --profile ha --profile refinery --profile observability \\
  --env-file .env.prod up -d`,
          notes: [
            "内置 no-new-privileges 与 cap_drop: ALL 安全加固",
            "提供 deploy/stores/1panel 与 deploy/stores/casaos 官方商店模板",
          ],
        },
        {
          id: "systemd",
          label: "Linux systemd",
          target: "裸机 / 政企内网 / Pigsty PG17 HA 黄金搭档",
          summary: "无 Docker 依赖，自动创建双 UID 系统账号、0600 主密钥与双 DSN（PgBouncer Pooled + Direct）。",
          command: `# 先预演检查，再正式安装 systemd 守护服务
sudo bash deploy/systemd/install.sh --dry-run
sudo bash deploy/systemd/install.sh

# 对接外置 Pigsty PostgreSQL 17 高可用集群
sudo cp deploy/systemd/pigsty-pg17.env.example /etc/fdbase/fdbase.env`,
          notes: [
            "控制面原生 systemd 托管（deploy/systemd/fdbased.service）",
            "Pooled + Direct 双 DSN 完整支持自动迁移与 PG17 NOTIFY 信令",
          ],
        },
        {
          id: "helm",
          label: "Kubernetes Helm",
          target: "云原生集群 · 无状态多副本与 HPA 自动伸缩",
          summary: "标准 Helm Chart，内置 Deployment、Service、Ingress、HPA、PVC 与外置密钥挂载。",
          command: `# 校验并渲染多副本 HA + HPA 部署清单
helm lint deploy/helm/fdbase
helm upgrade --install fdbase deploy/helm/fdbase \\
  --set ha.enabled=true \\
  --set replicaCount=2 \\
  --set ingress.enabled=true \\
  --set autoscaling.enabled=true`,
          notes: [
            "无状态控制面可水平扩展，共享外置 PG17 与只读/对象存储",
            "所有模板通过 make verify-deploy 持续校验",
          ],
        },
        {
          id: "oem",
          label: "OEM 一体机 & 桌面端",
          target: "软硬一体机预装镜像 · macOS / Windows / Linux 轻桌面端",
          summary: "Cloud-init 首次开机为每台设备独立生成唯一 .master.key 与 OEM brand.json；桌面端作为防 RCE 多服安全壳与可选本地算力节点。",
          command: `# OEM 一体机首次启动脚本预演
bash deploy/oem/first-boot.sh --dry-run

# 本地验证 FDBase Desktop（零内嵌 PG17）
cd desktop && pnpm install && pnpm run typecheck && pnpm test`,
          notes: [
            "桌面端使用 OS 钥匙串加密多服凭据，支持 fdb:// 深度链接与一键配对",
            "可选开启本地 ComputeNodeDaemon，把本机模型与 CLI 工具安全接入工作台",
          ],
        },
      ],
    },
    ecosystem: {
      title: "三层消息通道架构与开放标准认证",
      subtitle:
        "内核只保留最高频的 3 个企业入口，其余合规通道全部以独立进程 Sidecar 外置，把协议差异与风控边界彻底隔离在内核之外。",
      builtinTitle: "3 大内核内置高频入口",
      builtinDesc: "零额外进程，开箱即用，支持交互式审批与企业身份同步。",
      builtinItems: ["飞书（Lark 长连接）", "企业微信（OpenWS / 自建应用）", "全球企业邮箱（IMAP/SMTP · Gmail & M365 XOAUTH2）"],
      pluginsTitle: "7 大官方合规通道插件（Tier C Sidecar）",
      pluginsDesc: "基于 FDBase Channel Protocol v1.0（Reverse WS / JSON-RPC），全部通过 Gold 清单认证。",
      pluginItems: [
        "Slack (Block Kit)",
        "Telegram (Inline Keyboard)",
        "钉钉 (ActionCard)",
        "微信 ClawBot (官方 1v1 合规降级)",
        "Discord (Embed + ActionRow)",
        "WhatsApp Business Cloud",
        "Microsoft Teams (Adaptive Cards)",
      ],
      packsTitle: "纯声明式 SQPKG 行业套件（Tier A）",
      packsDesc: "仅包含多维表 Schema、Tone Blocks IR 与静态安检通过的 Skills，严禁携带可执行二进制。",
      packItems: [
        {
          name: "trade-quote-starter",
          desc: "中英双语外贸全链路报价与单证套件（含多币种核价、汇率锁价与套打模板）",
        },
        {
          name: "sales-crm-starter",
          desc: "中小企业销售线索跟进与商机漏斗套件（含分级审批与复盘视图）",
        },
      ],
      conformanceTitle: "防分裂一致性认证（fdbase-conformance）",
      conformanceDesc:
        "零数据库、零内部依赖的开源自动化测试器，同时校验宿主发行版（FDBase Compatible）与第三方插件/套件（Works with FDBase · Bronze → Gold）。",
      conformanceCmd: "fdbase-conformance host --url http://127.0.0.1:8080 --min-extensions 8",
    },
    cta: {
      title: "把 AI 工作台真正装进自己的基础设施里",
      subtitle: "100% Apache-2.0 源码可控、数据留在你自己的 PostgreSQL 17 中，在线体验或直接私有化部署。",
      primary: "体验在线实例",
      secondary: "查看 GitHub 源码",
    },
    footer: {
      tagline: "FDBase — 100% 免费开源的全球企业级私有 AI 工作台与全栈开发基座。",
      license: "Apache License 2.0 · 由陈大黄（realchendahuang）发起与维护",
      links: {
        live: "在线实例 (box.fdbase.com)",
        courses: "课程中心 (learn.fdbase.com)",
        github: "GitHub",
        author: "陈大黄个人站",
      },
    },
  },

  en: {
    metaTitle: "FDBase — 100% Open-Source Self-Hosted AI Workspace & Full-Stack Base",
    nav: {
      capabilities: "Capabilities",
      architecture: "Architecture",
      deploy: "Deploy",
      ecosystem: "Ecosystem",
      courses: "Courses",
      liveDemo: "Open live instance",
    },
    hero: {
      badge: "Apache-2.0 Open Source · Free Dual-End White-Label",
      title: "The self-hosted AI workspace and full-stack base",
      subtitle:
        "File Vault × AI Base × Full-Power Agent. Powered by a single Go microkernel and PostgreSQL 17 — runs in 512 MB, Docker-decoupled, with zero white-label paywalls.",
      primaryCta: "Deploy FDBase",
      secondaryCta: "Open live instance",
      githubCta: "View on GitHub",
      terminalTitle: "Boot locally in one minute",
      terminalCommand:
        "git clone https://github.com/realchendahuang/fdbase.git && cd fdbase && cp .env.example .env && make docker-up",
      terminalOutput: [
        "fdbased  listening on :8080 · 55 PG17 tables migrated (29 kernel + 8 modules)",
        "web-os   Zero-FOUC bilingual brand.json injected · gzip 82.5 KB",
        "sandbox  zero-API-key starter workspace ready at http://localhost:8080/setup",
      ],
      copy: "Copy command",
      copied: "Copied",
    },
    stats: [
      {
        value: "55",
        label: "PostgreSQL 17 tables",
        note: "29 kernel tables + 26 across 8 optional modules, Pooled & Direct dual DSN",
      },
      {
        value: "4",
        label: "Static Go binaries",
        note: "fdbased · fdbase CLI · fdbase-conformance · fdbase-channel-plugin",
      },
      {
        value: "4 + 1",
        label: "Same-source delivery modes",
        note: "Compose/Stores · Linux systemd · K8s Helm · OEM Appliance + Electron shell",
      },
      {
        value: "9 / 9",
        label: "Gold extension manifests",
        note: "7 compliant IM sidecar plugins + 2 pure-declarative SQPKG starter kits",
      },
    ],
    capabilities: {
      title: "One auditable kernel for files, structured bases, and native agents",
      subtitle:
        "Built from the ground up around real operational workflows — grounding every agent run in traceable documents, typed records, and persistent human approvals.",
      items: [
        {
          id: "vault",
          title: "File Vault & Hybrid Retrieval",
          summary: "Transparent host directory tree with PG17 pgvector RRF hybrid search.",
          detail:
            "Space-scoped permissions with polymorphic document_chunks so new data sources plug in with zero schema migrations and full source citations.",
        },
        {
          id: "tables",
          title: "AI-Native Multidimensional Base",
          summary: "14 field types, locked multi-currency FX formulas, batch undo, and print templates.",
          detail:
            "Immutable fld_* keys with LZ4-compressed JSONB, per-cell provenance tracking, and dynamic sensitive-column redaction.",
        },
        {
          id: "agents",
          title: "Full-Power Agents & 0-RAM HITL",
          summary: "Native pi Tier-1 harness + ACP / Codex slots under dual-UID isolation.",
          detail:
            "Control plane runs as fdbased (10001) owning the master key while agent processes drop to fdbase-agent (10002); approvals persist across restarts.",
        },
        {
          id: "ext",
          title: "Unified Extension Plane (L1–L3)",
          summary: "One fdbase-extension.json across 8 orthogonal slots and 4 progressive tiers.",
          detail:
            "Declarative Tone Blocks IR, least-privilege Postgres roles (ROLE fdbase_app_<slug>), and blue-green releases guarded by Go AST rules.",
        },
        {
          id: "whitelabel",
          title: "Zero-FOUC Free White-Labeling",
          summary: "Swap one brand.json to rebrand Web OS and Desktop with zero flicker.",
          detail:
            "Server-side HTML injection with native English and Simplified Chinese locales, self-service OEM packaging, and zero commercial licensing fees.",
        },
        {
          id: "ha",
          title: "Zero-Overhead Multi-Node HA",
          summary: "No Redis or etcd required; multi-node control runs over PG17 LISTEN/NOTIFY.",
          detail:
            "HMAC peer verification and owner_node SSE reverse proxying with loop protection, paired with optional local desktop compute nodes.",
        },
      ],
    },
    architecture: {
      title: "Microkernel layering with automated boundary guards",
      subtitle:
        "Every architectural invariant — from unidirectional Go AST imports to zero embedded databases in Desktop — is verified on every CI run.",
      layers: [
        {
          layer: "L3",
          name: "Clients & Surfaces",
          spec: "React 19 Tone UI Web OS & Mobile PWA (~83 KB gzip) + hardened Electron shell & local compute node (zero embedded PG17)",
        },
        {
          layer: "L2",
          name: "Agent Harnesses & Open Ecosystem",
          spec: "pi / ACP / Codex native runners + zero-DB fdbase CLI (12 KB auto-spill) / Streamable HTTP MCP + 7 channel plugins & SQPKG",
        },
        {
          layer: "L1",
          name: "Go 1.26 Microkernel (fdbased)",
          spec: "platform (dual DSN / Argon2id+HKDF / 6 drivers / HA) → ext (manifest / policy / isolation) → core (29 tables) → 8 modules (26 tables)",
        },
        {
          layer: "L0",
          name: "Single-Source Data Layer",
          spec: "PostgreSQL 17 + pgvector (halfvec) · monthly partitioned usage & audit logs · standalone or Pigsty HA cluster",
        },
      ],
      invariantsTitle: "Five CI-enforced engineering invariants",
      invariants: [
        "Docker-decoupled core: static CGO_ENABLED=0 Go binaries power all four server delivery modes from one codebase.",
        "Zero embedded DB in Desktop: CI rejects pg-embed, embedded-postgres, pgvector, or bundled Docker runtimes in desktop/.",
        "Dual-UID isolation: fdbased (10001) exclusively owns 0600 .master.key; fdbase-agent (10002) cannot read secrets.",
        "Go AST boundary tests: all 8 official modules register via internal/ext with zero cross-module imports.",
        "Machine-verified contracts: OpenAPI 3.1.0 generated from Huma + Chi, verified by fdbase-conformance.",
      ],
    },
    deploy: {
      title: "Four server delivery modes + hardened desktop shell",
      subtitle: "Deploy on your own terms — from a 512 MB box to Pigsty HA or Kubernetes.",
      copyCommand: "Copy command",
      copied: "Copied",
      sourceHint: "All manifests live under deploy/ and are verified via make verify-deploy.",
      modes: [
        {
          id: "compose",
          label: "Docker Compose",
          target: "Fast self-hosting · 1Panel & CasaOS app store templates",
          summary: "Starts in 512 MB with two containers; compose optional refinery, observability, and 2-node HA profiles.",
          command: `# Standalone production stack
docker compose -f deploy/compose/docker-compose.prod.yml --env-file .env.prod up -d

# Add 2-node HA, document refinery, and Prometheus + OTel
docker compose -f deploy/compose/docker-compose.prod.yml \\
  --profile ha --profile refinery --profile observability \\
  --env-file .env.prod up -d`,
          notes: [
            "Enforces no-new-privileges and cap_drop: ALL out of the box",
            "Includes ready-to-import templates for 1Panel and CasaOS",
          ],
        },
        {
          id: "systemd",
          label: "Linux systemd",
          target: "Bare metal · air-gapped networks · Pigsty PG17 HA",
          summary: "Zero Docker dependency. Provisions dual-UID users, 0600 master key, and Pooled/Direct dual DSNs.",
          command: `# Dry-run first, then install hardened systemd unit
sudo bash deploy/systemd/install.sh --dry-run
sudo bash deploy/systemd/install.sh

# Connect to an external Pigsty PG17 HA cluster
sudo cp deploy/systemd/pigsty-pg17.env.example /etc/fdbase/fdbase.env`,
          notes: [
            "Managed natively by systemd (deploy/systemd/fdbased.service)",
            "Dual DSN routes pooled queries to PgBouncer and LISTEN/NOTIFY directly to PG17",
          ],
        },
        {
          id: "helm",
          label: "Kubernetes Helm",
          target: "Cloud-native clusters · stateless replicas & HPA",
          summary: "Production Helm chart with Deployment, Service, Ingress, HPA, PVC, and external secrets.",
          command: `# Lint and deploy stateless HA replicas with autoscaling
helm lint deploy/helm/fdbase
helm upgrade --install fdbase deploy/helm/fdbase \\
  --set ha.enabled=true \\
  --set replicaCount=2 \\
  --set ingress.enabled=true \\
  --set autoscaling.enabled=true`,
          notes: [
            "Horizontally scales stateless fdbased replicas behind Ingress",
            "Validated continuously by make verify-deploy",
          ],
        },
        {
          id: "oem",
          label: "OEM & Desktop",
          target: "Hardware appliances · macOS / Windows / Linux companion app",
          summary: "Cloud-init generates per-device .master.key and OEM brand.json on first boot; Desktop pairs securely via fdb://.",
          command: `# Dry-run OEM first-boot provisioning
bash deploy/oem/first-boot.sh --dry-run

# Verify FDBase Desktop (zero embedded PG17)
cd desktop && pnpm install && pnpm run typecheck && pnpm test`,
          notes: [
            "OS keychain-backed multi-server profiles with zero plaintext tokens on disk",
            "Optional ComputeNodeDaemon bridges local models and CLI harnesses safely",
          ],
        },
      ],
    },
    ecosystem: {
      title: "Three-tier channel protocol & conformance testing",
      subtitle:
        "Keep the microkernel lean with 3 built-in enterprise channels and isolate every additional IM platform behind out-of-process sidecars.",
      builtinTitle: "3 built-in core channels",
      builtinDesc: "Zero extra processes, interactive approval cards, and enterprise identity sync.",
      builtinItems: ["Feishu / Lark (WebSocket)", "WeCom (OpenWS / App)", "Enterprise Email (IMAP/SMTP · Gmail & M365 XOAUTH2)"],
      pluginsTitle: "7 official channel plugins (Tier C Sidecars)",
      pluginsDesc: "Built on FDBase Channel Protocol v1.0 (Reverse WS / JSON-RPC), all certified Gold.",
      pluginItems: [
        "Slack (Block Kit)",
        "Telegram (Inline Keyboard)",
        "DingTalk (ActionCard)",
        "WeChat ClawBot (official 1v1 compliant)",
        "Discord (Embed + ActionRow)",
        "WhatsApp Business Cloud",
        "Microsoft Teams (Adaptive Cards)",
      ],
      packsTitle: "Pure-declarative SQPKG starter kits (Tier A)",
      packsDesc: "Bundle table schemas, Tone Blocks IR, and statically scanned skills — zero executable binaries.",
      packItems: [
        {
          name: "trade-quote-starter",
          desc: "Bilingual foreign-trade quotation and export document workflow kit",
        },
        {
          name: "sales-crm-starter",
          desc: "SMB lead tracking, deal pipeline, and approval workflow starter kit",
        },
      ],
      conformanceTitle: "Anti-fragmentation conformance CLI (fdbase-conformance)",
      conformanceDesc:
        "Zero-DB, stdlib-only verifier certifying FDBase Compatible host distributions and Works with FDBase extensions (Bronze → Gold).",
      conformanceCmd: "fdbase-conformance host --url http://127.0.0.1:8080 --min-extensions 8",
    },
    cta: {
      title: "Own your AI workspace from kernel to database",
      subtitle: "100% Apache-2.0 source code, data in your own PostgreSQL 17, ready to try live or deploy on your own hardware.",
      primary: "Open live instance",
      secondary: "Browse GitHub repository",
    },
    footer: {
      tagline: "FDBase — The 100% Apache-2.0 Open-Source AI Workspace & Full-Stack Base.",
      license: "Apache License 2.0 · Created & maintained by realchendahuang",
      links: {
        live: "Live instance (box.fdbase.com)",
        courses: "Courses (learn.fdbase.com)",
        github: "GitHub",
        author: "chendahuang.com",
      },
    },
  },
};
