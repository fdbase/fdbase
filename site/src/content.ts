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
    modules: string;
    architecture: string;
    deploy: string;
    menuOpen: string;
    menuClose: string;
  };
  hero: {
    title: string;
    lead: string;
    primaryCta: string;
    secondaryCta: string;
    inspectLabel: string;
    stageTabs: StageTab[];
  };
  modulesSection: {
    title: string;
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
  github: "https://github.com/realchendahuang/fdbase",
  liveDemo: "https://box.fdbase.com",
  courses: "https://learn.fdbase.com",
  author: "https://chendahuang.com",
} as const;

export const GALLERY_ORDER: readonly string[] = [
  "hub-ai",
  "tables-grid",
  "meetings-sync",
  "approvals-workbench",
  "workflows-canvas",
  "tables-kanban",
  "projects-space",
  "devstudio-mcp",
  "dashboard-exec",
  "settings-control-plane",
  "mobile-showcase",
];

export const COPY: Record<Locale, SiteCopy> = {
  zh: {
    metaTitle: "FDBase — 开源私有 AI 工作台",
    nav: {
      modules: "工作台",
      architecture: "架构",
      deploy: "部署",
      menuOpen: "打开菜单",
      menuClose: "关闭菜单",
    },
    hero: {
      title: "开源私有 AI 工作台，跑在自己的服务器上。",
      lead: "AI 员工、业务表、会议中心与审批一站式协作。Apache-2.0 开源，数据完全自主可控。",
      primaryCta: "在线体验",
      secondaryCta: "部署指南",
      inspectLabel: "全屏查看",
      stageTabs: [
        { id: "hub-ai", label: "AI 员工", screenshotId: "hub-ai" },
        { id: "tables-grid", label: "业务表", screenshotId: "tables-grid" },
        { id: "meetings-sync", label: "会议中心", screenshotId: "meetings-sync" },
        { id: "approvals-workbench", label: "待我拍板", screenshotId: "approvals-workbench" },
        { id: "workflows-canvas", label: "自动流程", screenshotId: "workflows-canvas" },
      ],
    },
    modulesSection: {
      title: "开箱即用的完整模块",
      items: [
        {
          id: "kanban",
          screenshotId: "tables-kanban",
          title: "看板视图",
          summary: "按阶段拖拽流转业务记录，列头自动汇总金额与数量。",
        },
        {
          id: "projects",
          screenshotId: "projects-space",
          title: "项目空间",
          summary: "按项目隔离文档、业务表、会议与可追溯的项目记忆，上下文互不串扰。",
        },
        {
          id: "devstudio",
          screenshotId: "devstudio-mcp",
          title: "开发与生态",
          summary: "内置开放接口与 MCP 工具调试台，随时验证并导出调用代码。",
        },
        {
          id: "dashboard",
          screenshotId: "dashboard-exec",
          title: "老板看板",
          summary: "集中查看全员 AI 用量与成本、审批耗时与自动化执行情况。",
        },
        {
          id: "settings",
          screenshotId: "settings-control-plane",
          title: "系统设置",
          summary: "统一管理 AI 模型配置、语音转写、成员权限与免费双语白标。",
        },
        {
          id: "mobile",
          screenshotId: "mobile-showcase",
          title: "移动触屏版",
          summary: "专为手机触屏优化，外出随时回听会议录音并完成一键审批。",
        },
      ],
    },
    architectureSection: {
      title: "克制的自托管架构",
      tiers: [
        {
          label: "入口层",
          summary: "< 100 KB gzip 轻前端 · Electron 轻桌面壳 · 移动触屏版 · 飞书 / 企微 / 邮箱插件 · MCP",
        },
        {
          label: "控制面",
          summary: "单静态 Go 二进制（fdbased）· 微核与 8 独立模块 · 双 UID 权限隔离",
        },
        {
          label: "数据层",
          summary: "PostgreSQL 17 + pgvector 单一真源 · 业务表、向量检索、审计日志与集群信令",
        },
      ],
      facts: [
        {
          metric: "Apache-2.0",
          title: "开源且免费白标",
          detail: "服务端直注品牌配置，商用改名与换 Logo 无付费墙。",
        },
        {
          metric: "Go + PG17",
          title: "无外部中间件依赖",
          detail: "单二进制配合单数据库，不需要额外维护 Redis 或 etcd。",
        },
        {
          metric: "双 UID 隔离",
          title: "控制面与 Agent 分权",
          detail: "主密钥由控制面进程独占，Agent 子进程降权运行无法读取凭据。",
        },
        {
          metric: "512 MB · < 100 KB",
          title: "单机可跑，集群可扩",
          detail: "512 MB 内存即可启动，同一源码支持 Docker、裸机 systemd 与 K8s。",
        },
      ],
    },
    deploySection: {
      title: "部署",
      copyLabel: "复制",
      copiedLabel: "已复制",
      copyFailedLabel: "复制失败",
      tabs: [
        {
          id: "docker",
          label: "Docker",
          meta: "512 MB 内存起步 · 启动后访问 http://localhost:8080/setup",
          command: `git clone https://github.com/realchendahuang/fdbase.git && cd fdbase
cp .env.example .env
make docker-up`,
        },
        {
          id: "source",
          label: "源码构建",
          meta: "Go 1.26+ · Node.js 22 · pnpm 12+ · 编译前端与 4 个静态二进制",
          command: `make env-up
make check && make build
make dev-server`,
        },
        {
          id: "client",
          label: "CLI & MCP",
          meta: "纯 HTTP 零数据库 CLI · Streamable HTTP MCP 端点",
          command: `fdbase auth login --server https://box.fdbase.com
fdbase table query --space ops --table orders --limit 20
# MCP Endpoint: https://box.fdbase.com/api/v1/mcp`,
        },
        {
          id: "cluster",
          label: "systemd / K8s",
          meta: "脱离容器部署至 Linux 裸机，或通过 Helm 水平扩容",
          command: `sudo bash deploy/systemd/install.sh --dry-run
sudo bash deploy/systemd/install.sh

helm upgrade --install fdbase deploy/helm/fdbase --set ha.enabled=true --set replicaCount=2`,
        },
      ],
    },
    footer: {
      license: "Apache-2.0",
      links: {
        live: "在线体验",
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
      "hub-ai": {
        id: "hub-ai",
        lightSrc: "/screenshots/hub-ai-light.webp",
        darkSrc: "/screenshots/hub-ai-dark.webp",
        title: "AI 员工",
        caption: "直连空间文档与业务表，原生输出 Markdown 表格、Mermaid 流程图与来源锚点。",
        aspect: "desktop",
      },
      "tables-grid": {
        id: "tables-grid",
        lightSrc: "/screenshots/tables-grid-light.webp",
        title: "业务表",
        caption: "14 类强类型字段、⌘C/⌘V 粘贴、底栏实时汇总与文档智能抽表核对。",
        aspect: "desktop",
      },
      "meetings-sync": {
        id: "meetings-sync",
        lightSrc: "/screenshots/meetings-sync-light.webp",
        darkSrc: "/screenshots/meetings-sync-dark.webp",
        title: "会议中心",
        caption: "音字波形同步、跳过静音、说话人改名，以及 5 套结构化纪要模板。",
        aspect: "desktop",
      },
      "approvals-workbench": {
        id: "approvals-workbench",
        lightSrc: "/screenshots/approvals-workbench-light.webp",
        title: "待我拍板",
        caption: "高风险动作落盘挂起，按风险等级排队展示变更明细、金额与审批时间线。",
        aspect: "desktop",
      },
      "workflows-canvas": {
        id: "workflows-canvas",
        lightSrc: "/screenshots/workflows-canvas-light.webp",
        title: "自动流程",
        caption: "串联表变更触发、条件分支、节假日规则与 AI 节点，每次运行留存审计记录。",
        aspect: "desktop",
      },
      "tables-kanban": {
        id: "tables-kanban",
        lightSrc: "/screenshots/tables-kanban-light.webp",
        title: "看板视图",
        caption: "与电子表格共享同一套数据结构，按阶段分组并自动汇总金额与记录数。",
        aspect: "desktop",
      },
      "projects-space": {
        id: "projects-space",
        lightSrc: "/screenshots/projects-space-light.webp",
        title: "项目空间",
        caption: "按项目聚合文档、业务表、里程碑与可追溯的项目记忆，上下文边界清晰。",
        aspect: "desktop",
      },
      "devstudio-mcp": {
        id: "devstudio-mcp",
        lightSrc: "/screenshots/devstudio-mcp-light.webp",
        title: "开发与生态",
        caption: "在线试跑 MCP 工具与 OpenAPI 3.1 接口，查看真实响应并复制调用代码。",
        aspect: "desktop",
      },
      "dashboard-exec": {
        id: "dashboard-exec",
        lightSrc: "/screenshots/dashboard-exec-light.webp",
        title: "老板看板",
        caption: "聚合全员 AI 用量与成本、审批响应耗时与自动化执行量。",
        aspect: "desktop",
      },
      "settings-control-plane": {
        id: "settings-control-plane",
        lightSrc: "/screenshots/settings-control-plane-light.webp",
        title: "系统设置",
        caption: "实时健康状态、多模型配置、语音转写检测、成员权限与免费双语白标。",
        aspect: "desktop",
      },
      "mobile-showcase": {
        id: "mobile-showcase",
        lightSrc: "/screenshots/mobile-showcase-390.webp",
        title: "移动触屏版",
        caption: "专为手机触屏优化，外出时随时回听会议录音并处理紧急审批。",
        aspect: "mobile",
      },
    },
  },

  en: {
    metaTitle: "FDBase — Open-Source Self-Hosted AI Workspace",
    nav: {
      modules: "Workspace",
      architecture: "Architecture",
      deploy: "Deploy",
      menuOpen: "Open menu",
      menuClose: "Close menu",
    },
    hero: {
      title: "Self-hosted AI workspace on your own infrastructure.",
      lead: "AI agents, business tables, meetings, and approvals in one Apache-2.0 open-source workspace you fully own.",
      primaryCta: "Try Live",
      secondaryCta: "Deploy",
      inspectLabel: "Inspect full screen",
      stageTabs: [
        { id: "hub-ai", label: "AI Agents", screenshotId: "hub-ai" },
        { id: "tables-grid", label: "Tables", screenshotId: "tables-grid" },
        { id: "meetings-sync", label: "Meetings", screenshotId: "meetings-sync" },
        { id: "approvals-workbench", label: "Approvals", screenshotId: "approvals-workbench" },
        { id: "workflows-canvas", label: "Workflows", screenshotId: "workflows-canvas" },
      ],
    },
    modulesSection: {
      title: "Everything included",
      items: [
        {
          id: "kanban",
          screenshotId: "tables-kanban",
          title: "Kanban Board",
          summary: "Drag records across stages with automatic column totals and counts.",
        },
        {
          id: "projects",
          screenshotId: "projects-space",
          title: "Project Spaces",
          summary: "Scope files, tables, meetings, and curated memory to each project.",
        },
        {
          id: "devstudio",
          screenshotId: "devstudio-mcp",
          title: "DevStudio & MCP",
          summary: "Test OpenAPI 3.1 endpoints and Streamable HTTP MCP tools live.",
        },
        {
          id: "dashboard",
          screenshotId: "dashboard-exec",
          title: "Executive Cockpit",
          summary: "Track AI usage and spend, approval turnaround, and workflow throughput.",
        },
        {
          id: "settings",
          screenshotId: "settings-control-plane",
          title: "System Settings",
          summary: "Manage AI models, voice transcription, team permissions, and free white-labeling.",
        },
        {
          id: "mobile",
          screenshotId: "mobile-showcase",
          title: "Mobile Web",
          summary: "Touch-first mobile layout for meeting playback and quick approvals.",
        },
      ],
    },
    architectureSection: {
      title: "Built to self-host",
      tiers: [
        {
          label: "Surfaces",
          summary: "< 100 KB gzip Web App · Electron Shell · Mobile Web · Feishu / WeCom / Email Plugins · MCP",
        },
        {
          label: "Control Plane",
          summary: "Single static Go binary (fdbased) · Microkernel + 8 modules · Dual-UID isolation",
        },
        {
          label: "Data Layer",
          summary: "PostgreSQL 17 + pgvector · Tables, hybrid search, audit logs, and HA signaling",
        },
      ],
      facts: [
        {
          metric: "Apache-2.0",
          title: "Open source & free white-label",
          detail: "Server-injected branding with zero paywalls for commercial rebranding.",
        },
        {
          metric: "Go + PG17",
          title: "No extra middleware",
          detail: "One static binary and one database — no Redis or etcd to operate.",
        },
        {
          metric: "Dual-UID",
          title: "Isolated agent execution",
          detail: "Control plane owns master keys while agent processes run unprivileged.",
        },
        {
          metric: "512 MB · < 100 KB",
          title: "Small box to cluster",
          detail: "Boots in 512 MB RAM and ships for Docker, Linux systemd, and Kubernetes.",
        },
      ],
    },
    deploySection: {
      title: "Deploy",
      copyLabel: "Copy",
      copiedLabel: "Copied",
      copyFailedLabel: "Failed",
      tabs: [
        {
          id: "docker",
          label: "Docker",
          meta: "512 MB RAM minimum · Open http://localhost:8080/setup after boot",
          command: `git clone https://github.com/realchendahuang/fdbase.git && cd fdbase
cp .env.example .env
make docker-up`,
        },
        {
          id: "source",
          label: "Source",
          meta: "Go 1.26+ · Node.js 22 · pnpm 12+ · Builds Web OS and 4 static binaries",
          command: `make env-up
make check && make build
make dev-server`,
        },
        {
          id: "client",
          label: "CLI & MCP",
          meta: "Zero-DB HTTP CLI · Streamable HTTP MCP endpoint",
          command: `fdbase auth login --server https://box.fdbase.com
fdbase table query --space ops --table orders --limit 20
# MCP Endpoint: https://box.fdbase.com/api/v1/mcp`,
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
        live: "Live Demo",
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
      "hub-ai": {
        id: "hub-ai",
        lightSrc: "/screenshots/hub-ai-light.webp",
        darkSrc: "/screenshots/hub-ai-dark.webp",
        title: "AI Agents",
        caption: "Reads space files and tables, rendering Markdown tables, Mermaid diagrams, and source anchors.",
        aspect: "desktop",
      },
      "tables-grid": {
        id: "tables-grid",
        lightSrc: "/screenshots/tables-grid-light.webp",
        title: "Tables",
        caption: "14 typed fields, ⌘C/⌘V batch paste, live footer rollups, and document extraction diffs.",
        aspect: "desktop",
      },
      "meetings-sync": {
        id: "meetings-sync",
        lightSrc: "/screenshots/meetings-sync-light.webp",
        darkSrc: "/screenshots/meetings-sync-dark.webp",
        title: "Meetings",
        caption: "Audio-transcript waveform sync, silence skipping, speaker renaming, and 5 summary templates.",
        aspect: "desktop",
      },
      "approvals-workbench": {
        id: "approvals-workbench",
        lightSrc: "/screenshots/approvals-workbench-light.webp",
        title: "Approvals",
        caption: "Persistent human sign-off queue ranked by risk with structured diffs and audit timelines.",
        aspect: "desktop",
      },
      "workflows-canvas": {
        id: "workflows-canvas",
        lightSrc: "/screenshots/workflows-canvas-light.webp",
        title: "Workflows",
        caption: "Chain table triggers, conditional branches, holiday rules, and AI steps with run logs.",
        aspect: "desktop",
      },
      "tables-kanban": {
        id: "tables-kanban",
        lightSrc: "/screenshots/tables-kanban-light.webp",
        title: "Kanban Board",
        caption: "Shares the same structured data model with per-stage monetary totals and record counts.",
        aspect: "desktop",
      },
      "projects-space": {
        id: "projects-space",
        lightSrc: "/screenshots/projects-space-light.webp",
        title: "Project Spaces",
        caption: "Organizes files, tables, milestones, and transparent project memory per project.",
        aspect: "desktop",
      },
      "devstudio-mcp": {
        id: "devstudio-mcp",
        lightSrc: "/screenshots/devstudio-mcp-light.webp",
        title: "DevStudio & MCP",
        caption: "Invoke live MCP tools and OpenAPI 3.1 endpoints with copyable client snippets.",
        aspect: "desktop",
      },
      "dashboard-exec": {
        id: "dashboard-exec",
        lightSrc: "/screenshots/dashboard-exec-light.webp",
        title: "Executive Cockpit",
        caption: "Monitors AI usage and spend, approval turnaround, and workflow runs in one place.",
        aspect: "desktop",
      },
      "settings-control-plane": {
        id: "settings-control-plane",
        lightSrc: "/screenshots/settings-control-plane-light.webp",
        title: "System Settings",
        caption: "System health, AI model routing, speech-to-text checks, team roles, and free white-labeling.",
        aspect: "desktop",
      },
      "mobile-showcase": {
        id: "mobile-showcase",
        lightSrc: "/screenshots/mobile-showcase-390.webp",
        title: "Mobile Web",
        caption: "Touch-first mobile layout for reviewing meetings and handling approvals on the move.",
        aspect: "mobile",
      },
    },
  },
};
