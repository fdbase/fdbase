export type Locale = "zh" | "en";

export interface ScreenshotAsset {
  id: string;
  lightSrc: string;
  darkSrc?: string;
  title: string;
  caption?: string;
  aspect?: "desktop" | "mobile";
}

export interface StageTab {
  id: string;
  label: string;
  screenshotId: string;
}

export interface ValueCard {
  id: "unify" | "guard" | "own";
  title: string;
  detail: string;
}

export interface DeployTab {
  id: "docker" | "systemd" | "helm" | "source";
  label: string;
  command: string;
}

export interface SolutionBridgeCard {
  slug:
    | "trade"
    | "law-firm"
    | "interior-renovation"
    | "oem-manufacturing"
    | "sales-crm"
    | "enterprise-kb";
  href: string;
  tag: string;
  title: string;
  detail: string;
  cta: string;
}

export interface SiteCopy {
  metaTitle: string;
  routeTitles: {
    home: string;
    extensions: string;
    solutions: string;
    solutionSlugs: Record<
      | "trade"
      | "law-firm"
      | "interior-renovation"
      | "oem-manufacturing"
      | "sales-crm"
      | "enterprise-kb",
      string
    >;
    playground: string;
    compare: string;
    compareSlugs: Record<"foundry" | "workflow" | "im", string>;
    download: string;
    architecture: string;
    security: string;
    changelog: string;
    fde: string;
    docs: string;
  };
  nav: {
    extensions: string;
    solutions: string;
    playground: string;
    compare: string;
    download: string;
    docs: string;
    architecture: string;
    security: string;
    changelog: string;
    fde: string;
    courses: string;
    mobileCoreGroup: string;
    mobileDeepDiveGroup: string;
    menuOpen: string;
    menuClose: string;
  };
  hero: {
    title: string;
    subtitle: string;
    primaryCta: string;
    downloadCta: string;
    secondaryCtaPrefix: string;
    secondaryCtaSuffix: string;
    secondaryCta: string;
    inspectLabel: string;
    stageTabs: StageTab[];
  };
  valueCards: ValueCard[];
  solutionsStrip: {
    heading: string;
    viewAll: string;
    cards: SolutionBridgeCard[];
    playgroundBadge: string;
    playgroundTitle: string;
    playgroundDetail: string;
    playgroundCta: string;
    fdeBadge: string;
    fdeTitle: string;
    fdeDetail: string;
    fdeCta: string;
    academyCta: string;
  };
  surfacesSection: {
    execTitle: string;
    mobileTitle: string;
  };
  closingSection: {
    title: string;
    primaryCta: string;
    secondaryCta: string;
    securityCta: string;
  };
  deploySection: {
    copyLabel: string;
    copiedLabel: string;
    copyFailedLabel: string;
    tabs: DeployTab[];
  };
  footer: {
    taglinePrefix: string;
    taglineSuffix: string;
    license: string;
    copyright: string;
    columns: {
      product: string;
      engineering: string;
      ecosystem: string;
    };
    links: {
      extensions: string;
      solutions: string;
      playground: string;
      download: string;
      changelog: string;
      docs: string;
      architecture: string;
      security: string;
      compare: string;
      fde: string;
      courses: string;
      github: string;
      registryFeed: string;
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
  desktopReleases: "https://github.com/fdbase/desktop/releases",
  ios: "https://github.com/fdbase/ios",
  android: "https://github.com/fdbase/android",
  registry: "https://github.com/fdbase/fdbase-plugins/tree/main/registry",
  registryFeed: "https://fdbase.com/registry/index.json",
  courses: "https://learn.fdbase.com",
  businessEmail: "mailto:business@fdbase.com",
  author: "https://chendahuang.com",
} as const;

export const GALLERY_ORDER: readonly string[] = [
  "hub-ai",
  "tables-grid",
  "approvals-workbench",
  "workflows-canvas",
  "meetings-sync",
  "dashboard-exec",
  "mobile-showcase",
];

export const COPY: Record<Locale, SiteCopy> = {
  zh: {
    metaTitle: "FDBase — 开源、可自由拼装的个人与企业 AI 数字化底座",
    routeTitles: {
      home: "FDBase — 开源、可自由拼装的个人与企业 AI 数字化底座",
      extensions: "生态目录 — FDBase",
      solutions: "行业精装样板 — FDBase",
      solutionSlugs: {
        trade: "B2B 外贸中后端经营与防飞单商业精装 — FDBase 行业样板房",
        "law-firm": "律所零信任智能办案与防串权商业精装 — FDBase 行业样板房",
        "interior-renovation": "全案装修与工装多工地管控商业精装 — FDBase 行业样板房",
        "oem-manufacturing": "离散制造与定制 OEM 工厂商业精装 — FDBase 行业样板房",
        "sales-crm": "全渠道 B2B 销售与 AI 售前 CRM — FDBase 行业样板",
        "enterprise-kb": "零泄密企业私有知识库与会议沉淀 — FDBase 行业样板",
      },
      playground: "30 秒免登录交互演练 — FDBase",
      compare: "架构与产品选型对比 — FDBase",
      compareSlugs: {
        foundry: "FDBase vs Palantir Foundry — 选型对比",
        workflow: "FDBase vs Dify / n8n / Coze — 选型对比",
        im: "FDBase vs 飞书 / 钉钉 / Slack — 选型对比",
      },
      download: "客户端与私有化部署 — FDBase",
      architecture: "五层底座架构 — FDBase",
      security: "企业安全审计包 — FDBase",
      changelog: "工程发布日志 — FDBase",
      fde: "FDE 驻场交付与生态实战营 — FDBase",
      docs: "快速上手文档 — FDBase",
    },
    nav: {
      extensions: "生态目录",
      solutions: "行业样板",
      playground: "交互演练",
      compare: "选型对比",
      download: "客户端",
      docs: "文档",
      architecture: "五层架构",
      security: "安全审计包",
      changelog: "更新日志",
      fde: "FDE 交付生态",
      courses: "FDE 实战营",
      mobileCoreGroup: "核心导航",
      mobileDeepDiveGroup: "深度探索",
      menuOpen: "打开菜单",
      menuClose: "关闭菜单",
    },
    hero: {
      title: "开源、可自由拼装的个人与企业 AI 数字化底座",
      subtitle:
        "1 个 512MB 不可变 Rust 安全微核（Rust + PG17 + S3），内置 15 项 Obsidian 式核心插件与纯 Rust 扩展生态，开箱自选「个人使用」或「团队与企业」，卸载绝不删数据。",
      primaryCta: "1 分钟快速启动",
      downloadCta: "30 秒交互演练",
      secondaryCtaPrefix: "探索 ",
      secondaryCtaSuffix: " 款扩展与 4 套预制",
      secondaryCta: "探索生态目录",
      inspectLabel: "全屏查看",
      stageTabs: [
        { id: "hub-ai", label: "AI 助手", screenshotId: "hub-ai" },
        { id: "tables-grid", label: "业务表", screenshotId: "tables-grid" },
        { id: "approvals-workbench", label: "人工审批", screenshotId: "approvals-workbench" },
        { id: "workflows-canvas", label: "自动化", screenshotId: "workflows-canvas" },
        { id: "meetings-sync", label: "AI 会议", screenshotId: "meetings-sync" },
      ],
    },
    valueCards: [
      {
        id: "unify",
        title: "512MB Rust 微核，自由拼装",
        detail: "单二进制 Rust 加标准 PG17 即可运行，内置 15 项可独立开关的核心插件。个人 1 分钟起步，随时零迁移原地升级团队版，卸载绝不删数据。",
      },
      {
        id: "guard",
        title: "个人安静用，企业严审批",
        detail: "个人模式安静顺手、单人确认即执行；团队模式自动启用岗位权限、底价脱敏与关键动作双人审批。",
      },
      {
        id: "own",
        title: "留在自己家，换成自己牌",
        detail: "部署在个人电脑、NAS 或私有服务器，数据完全归你掌控，支持按需换肤与自由定制品牌。",
      },
    ],
    solutionsStrip: {
      heading: "行业精装样板，按需组合即装即跑",
      viewAll: "全部行业样板",
      cards: [
        {
          slug: "trade",
          href: "/solutions/trade",
          tag: "商业精装 01 · B2B 外贸",
          title: "外贸中后端经营与防飞单样板房",
          detail: "底价物理剥敏、超 10% 折扣审批、三单矩阵审单、买家免登录对账与老板 60 秒真实毛利晨报。",
          cta: "查看 6 张实机截图",
        },
        {
          slug: "law-firm",
          href: "/solutions/law-firm",
          tag: "商业精装 02 · 零信任律所",
          title: "律所零信任智能办案与合规律所",
          detail: "案件组物理防串权、直接利冲硬拦截、并购尽调逐页溯源、P0 审限红灯与律师离职零漏庭交接。",
          cta: "查看 6 张实机截图",
        },
        {
          slug: "interior-renovation",
          href: "/solutions/interior-renovation",
          tag: "商业精装 03 · 装修/工装",
          title: "全案装修与工装多工地管控样板房",
          detail: "现场增项免登录签认、主材工厂底价剥敏、多工地施工甘特防窝工与单工地动态真实毛利穿透。",
          cta: "查看 6 张实机截图",
        },
        {
          slug: "oem-manufacturing",
          href: "/solutions/oem-manufacturing",
          tag: "商业精装 04 · 离散制造 / OEM",
          title: "离散制造与定制 OEM 工厂样板房",
          detail: "图纸 BOM 不出厂、旧版核价防漏算、供应商免登录防回扣比价、多产线甘特与呆滞料资金穿透。",
          cta: "查看 6 张实机截图",
        },
      ],
      playgroundBadge: "免登录 · 30 秒体验",
      playgroundTitle: "交互演练：亲手试一遍本体权限、HITL 审批与 L5 升级保真",
      playgroundDetail: "在浏览器直接触发公共群防越权、15% 折扣人工审批闭环，以及 L4 精装包升级零覆盖 L5 租户定制。",
      playgroundCta: "启动 30 秒交互演练",
      fdeBadge: "FDE 交付与生态",
      fdeTitle: "FDE 驻场交付与实战营",
      fdeDetail: "一次打磨可复用的行业 .fdbpkg 精装包，跨客户零分叉升级；或连接认证 FDE 落地企业私有部署。",
      fdeCta: "了解 FDE 交付生态",
      academyCta: "FDE 实战营",
    },
    surfacesSection: {
      execTitle: "全局进度与 AI 花费，一目了然",
      mobileTitle: "出门在外，手机也能批单",
    },
    closingSection: {
      title: "1 分钟个人起步，随时零迁移升级企业底座",
      primaryCta: "下载与快速启动",
      secondaryCta: "30 秒交互演练",
      securityCta: "查看安全审计包",
    },
    deploySection: {
      copyLabel: "复制",
      copiedLabel: "已复制",
      copyFailedLabel: "失败",
      tabs: [
        {
          id: "docker",
          label: "Docker",
          command: `git clone https://github.com/fdbase/fdbase.git && cd fdbase
cp .env.example .env
make docker-up`,
        },
        {
          id: "systemd",
          label: "Linux",
          command: `git clone https://github.com/fdbase/fdbase.git && cd fdbase
sudo bash deploy/systemd/install.sh --dry-run
sudo bash deploy/systemd/install.sh`,
        },
        {
          id: "helm",
          label: "Kubernetes",
          command: `helm upgrade --install fdbase oci://ghcr.io/fdbase/charts/fdbase \\
  --namespace fdbase --create-namespace \\
  --set ha.enabled=true --set replicaCount=2`,
        },
        {
          id: "source",
          label: "源码",
          command: `git clone https://github.com/fdbase/fdbase.git && cd fdbase
make env-up
make dev-server`,
        },
      ],
    },
    footer: {
      taglinePrefix: "开源个人与企业 AI 数字化底座 · 4 套预制 · ",
      taglineSuffix: " 项签名生态",
      license: "FDBase 开源协议",
      copyright: "© 2026 宁波星核创智科技有限公司 · All Rights Reserved",
      columns: {
        product: "产品",
        engineering: "工程与信任",
        ecosystem: "生态与社区",
      },
      links: {
        extensions: "生态目录",
        solutions: "行业样板",
        playground: "30 秒交互演练",
        download: "客户端下载",
        changelog: "工程更新日志",
        docs: "快速上手文档",
        architecture: "五层底座架构",
        security: "安全审计包",
        compare: "架构选型对比",
        fde: "FDE 交付生态",
        courses: "FDE 实战营（learn.fdbase.com）",
        github: "GitHub（fdbase/fdbase）",
        registryFeed: "签名扩展源（index.json）",
      },
    },
    lightbox: {
      close: "关闭",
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
        title: "AI 助手",
        aspect: "desktop",
      },
      "tables-grid": {
        id: "tables-grid",
        lightSrc: "/screenshots/tables-grid-light.webp",
        title: "业务表",
        aspect: "desktop",
      },
      "approvals-workbench": {
        id: "approvals-workbench",
        lightSrc: "/screenshots/approvals-workbench-light.webp",
        title: "人工审批",
        aspect: "desktop",
      },
      "workflows-canvas": {
        id: "workflows-canvas",
        lightSrc: "/screenshots/workflows-canvas-light.webp",
        title: "自动化",
        aspect: "desktop",
      },
      "meetings-sync": {
        id: "meetings-sync",
        lightSrc: "/screenshots/meetings-sync-light.webp",
        darkSrc: "/screenshots/meetings-sync-dark.webp",
        title: "AI 会议",
        aspect: "desktop",
      },
      "dashboard-exec": {
        id: "dashboard-exec",
        lightSrc: "/screenshots/dashboard-exec-light.webp",
        title: "经营看板",
        aspect: "desktop",
      },
      "mobile-showcase": {
        id: "mobile-showcase",
        lightSrc: "/screenshots/mobile-showcase-390.webp",
        title: "手机端",
        aspect: "mobile",
      },
    },
  },

  en: {
    metaTitle: "FDBase — Open-Source Modular AI Base for Personal & Enterprise",
    routeTitles: {
      home: "FDBase — Open-Source Modular AI Base for Personal & Enterprise",
      extensions: "Extensions Directory — FDBase",
      solutions: "Industry Solutions — FDBase",
      solutionSlugs: {
        trade: "B2B Foreign Trade Operations & Anti-Leakage Fit-Out — FDBase",
        "law-firm": "Zero-Trust Law Firm Legal Operations Fit-Out — FDBase",
        "interior-renovation": "Interior Design & Build Multi-Site Operations Fit-Out — FDBase",
        "oem-manufacturing": "Discrete Manufacturing & OEM Factory Operations Fit-Out — FDBase",
        "sales-crm": "Omnichannel B2B Sales & AI Pre-Sales CRM — FDBase Solutions",
        "enterprise-kb": "Zero-Leak Enterprise Knowledge Base & Meetings — FDBase Solutions",
      },
      playground: "30-Second Interactive Playground — FDBase",
      compare: "Honest Comparisons — FDBase",
      compareSlugs: {
        foundry: "FDBase vs Palantir Foundry — Honest Comparison",
        workflow: "FDBase vs Dify / n8n / Coze — Honest Comparison",
        im: "FDBase vs Feishu / DingTalk / Slack — Honest Comparison",
      },
      download: "Download Clients & Self-Host — FDBase",
      architecture: "5-Layer Architecture — FDBase",
      security: "Enterprise Security Review Packet — FDBase",
      changelog: "Engineering Changelog — FDBase",
      fde: "FDE Delivery & Academy — FDBase",
      docs: "Quickstart Docs — FDBase",
    },
    nav: {
      extensions: "Extensions",
      solutions: "Solutions",
      playground: "Playground",
      compare: "Compare",
      download: "Download",
      docs: "Docs",
      architecture: "Architecture",
      security: "Security Packet",
      changelog: "Changelog",
      fde: "FDE & Academy",
      courses: "FDE Academy",
      mobileCoreGroup: "Core",
      mobileDeepDiveGroup: "Deep Dive",
      menuOpen: "Open menu",
      menuClose: "Close menu",
    },
    hero: {
      title: "The open-source, modular AI base for individuals and enterprises",
      subtitle:
        "One 512 MB immutable Rust security microkernel (Rust + PG17 + S3) with 15 Obsidian-style Core Plugins and pure-Rust sidecars. Start in Personal or Enterprise mode—uninstalling never deletes your data.",
      primaryCta: "Start in 1 Minute",
      downloadCta: "Try 30s Playground",
      secondaryCtaPrefix: "Explore ",
      secondaryCtaSuffix: " Extensions & 4 Presets",
      secondaryCta: "Explore Extensions",
      inspectLabel: "View full screen",
      stageTabs: [
        { id: "hub-ai", label: "AI Assistant", screenshotId: "hub-ai" },
        { id: "tables-grid", label: "Tables", screenshotId: "tables-grid" },
        { id: "approvals-workbench", label: "Approvals", screenshotId: "approvals-workbench" },
        { id: "workflows-canvas", label: "Automation", screenshotId: "workflows-canvas" },
        { id: "meetings-sync", label: "AI Meetings", screenshotId: "meetings-sync" },
      ],
    },
    valueCards: [
      {
        id: "unify",
        title: "One 512 MB Rust microkernel, modular by design",
        detail:
          "Single Rust binary on standard PostgreSQL 17 with 15 toggleable Core Plugins. Start solo in a minute, upgrade to Enterprise in place, and uninstall modules without dropping tables.",
      },
      {
        id: "guard",
        title: "Quiet for solo, governed for teams",
        detail:
          "Distraction-free single-owner confirmation in Personal mode; automatic role permissions, cost masking, and dual-person approvals for teams.",
      },
      {
        id: "own",
        title: "Owned by you, under your brand",
        detail:
          "Run on your laptop, NAS, or private servers with full data ownership, switchable themes, and white-label flexibility.",
      },
    ],
    solutionsStrip: {
      heading: "Turnkey industry fit-outs, ready to run",
      viewAll: "All solutions",
      cards: [
        {
          slug: "trade",
          href: "/solutions/trade",
          tag: "Commercial Fit-Out 01 · Trade",
          title: "B2B Foreign Trade Operations",
          detail: "Physical factory cost masking, >10% discount HITL, 3-doc audit, passwordless buyer portal, and true margin cockpit.",
          cta: "Inspect 6 live screens",
        },
        {
          slug: "law-firm",
          href: "/solutions/law-firm",
          tag: "Commercial Fit-Out 02 · Law Firm",
          title: "Zero-Trust Law Firm Ops",
          detail: "Chinese-wall group isolation, conflict hard blocks, page-cited DD matrix, P0 deadlines, and zero-miss handovers.",
          cta: "Inspect 6 live screens",
        },
        {
          slug: "interior-renovation",
          href: "/solutions/interior-renovation",
          tag: "Commercial Fit-Out 03 · Renovation",
          title: "Interior Design & Build Ops",
          detail: "Signed change-order portals, factory supplier cost masking, multi-site Gantt alerts, and per-site net profit.",
          cta: "Inspect 6 live screens",
        },
        {
          slug: "oem-manufacturing",
          href: "/solutions/oem-manufacturing",
          tag: "Commercial Fit-Out 04 · OEM Factory",
          title: "Discrete Manufacturing & OEM Ops",
          detail: "On-premise BOM revision auditing, raw-material cost masking, anti-kickback supplier portals, and multi-line Gantt.",
          cta: "Inspect 6 live screens",
        },
      ],
      playgroundBadge: "Zero-Login · 30s",
      playgroundTitle: "30-Second Interactive Ontology & HITL Playground",
      playgroundDetail: "Trigger public-channel RAG guards, 15% VIP discount HITL approvals, and non-destructive L4 upgrades over L5 overlays.",
      playgroundCta: "Launch 30s Playground",
      fdeBadge: "FDE Delivery & Academy",
      fdeTitle: "FDE Delivery & Academy",
      fdeDetail: "Author reusable vertical .fdbpkg fit-outs with zero core forks, or work with certified FDEs on private deployments.",
      fdeCta: "Explore FDE Hub",
      academyCta: "FDE Academy",
    },
    surfacesSection: {
      execTitle: "Track progress and AI spend at a glance",
      mobileTitle: "Approve requests from your phone anywhere",
    },
    closingSection: {
      title: "Start solo in a minute, grow into an enterprise base",
      primaryCta: "Download & Quickstart",
      secondaryCta: "30s Playground",
      securityCta: "Security Review Packet",
    },
    deploySection: {
      copyLabel: "Copy",
      copiedLabel: "Copied",
      copyFailedLabel: "Failed",
      tabs: [
        {
          id: "docker",
          label: "Docker",
          command: `git clone https://github.com/fdbase/fdbase.git && cd fdbase
cp .env.example .env
make docker-up`,
        },
        {
          id: "systemd",
          label: "Linux",
          command: `git clone https://github.com/fdbase/fdbase.git && cd fdbase
sudo bash deploy/systemd/install.sh --dry-run
sudo bash deploy/systemd/install.sh`,
        },
        {
          id: "helm",
          label: "Kubernetes",
          command: `helm upgrade --install fdbase oci://ghcr.io/fdbase/charts/fdbase \\
  --namespace fdbase --create-namespace \\
  --set ha.enabled=true --set replicaCount=2`,
        },
        {
          id: "source",
          label: "Source",
          command: `git clone https://github.com/fdbase/fdbase.git && cd fdbase
make env-up
make dev-server`,
        },
      ],
    },
    footer: {
      taglinePrefix: "Open-source modular AI digital base · 4 presets · ",
      taglineSuffix: " signed entries",
      license: "FDBase Open Source License",
      copyright: "© 2026 Ningbo Xinghe Chuangzhi Technology Co., Ltd. · All Rights Reserved",
      columns: {
        product: "Product",
        engineering: "Engineering & Trust",
        ecosystem: "Ecosystem",
      },
      links: {
        extensions: "Extensions",
        solutions: "Industry Solutions",
        playground: "30s Playground",
        download: "Download Clients",
        changelog: "Changelog",
        docs: "Quickstart Docs",
        architecture: "5-Layer Architecture",
        security: "Security Review Packet",
        compare: "Honest Comparisons",
        fde: "FDE Partner Hub",
        courses: "FDE Academy (learn.fdbase.com)",
        github: "GitHub (fdbase/fdbase)",
        registryFeed: "Signed Registry Feed",
      },
    },
    lightbox: {
      close: "Close",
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
        title: "AI Assistant",
        aspect: "desktop",
      },
      "tables-grid": {
        id: "tables-grid",
        lightSrc: "/screenshots/tables-grid-light.webp",
        title: "Tables",
        aspect: "desktop",
      },
      "approvals-workbench": {
        id: "approvals-workbench",
        lightSrc: "/screenshots/approvals-workbench-light.webp",
        title: "Approvals",
        aspect: "desktop",
      },
      "workflows-canvas": {
        id: "workflows-canvas",
        lightSrc: "/screenshots/workflows-canvas-light.webp",
        title: "Automation",
        aspect: "desktop",
      },
      "meetings-sync": {
        id: "meetings-sync",
        lightSrc: "/screenshots/meetings-sync-light.webp",
        darkSrc: "/screenshots/meetings-sync-dark.webp",
        title: "AI Meetings",
        aspect: "desktop",
      },
      "dashboard-exec": {
        id: "dashboard-exec",
        lightSrc: "/screenshots/dashboard-exec-light.webp",
        title: "Overview",
        aspect: "desktop",
      },
      "mobile-showcase": {
        id: "mobile-showcase",
        lightSrc: "/screenshots/mobile-showcase-390.webp",
        title: "Mobile",
        aspect: "mobile",
      },
    },
  },
};
