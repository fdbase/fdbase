export type Locale = "zh" | "en";

export interface ScreenshotAsset {
  id: string;
  badge: string;
  surfaceTag: string;
  title: string;
  caption: string;
  highlights: string[];
  metrics: Array<{ label: string; value: string }>;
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
  desktop: "https://github.com/fdbase/fdbase",
  desktopReleases: "https://github.com/fdbase/fdbase/releases",
  ios: "https://github.com/fdbase/fdbase",
  android: "https://github.com/fdbase/fdbase",
  registry: "https://github.com/fdbase/fdbase/tree/main/plugins/registry",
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
    metaTitle: "FDBase — All-in-One 可插拔开源 AI 基座，能力自由组装。",
    routeTitles: {
      home: "FDBase — All-in-One 可插拔开源 AI 基座，能力自由组装。",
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
      title: "All-in-One 可插拔开源 AI 基座，能力自由组装。",
      subtitle:
        "1 个 512MB 不可变 Rust 安全微核（Rust + PG17 + S3），内置 7 项精简 Obsidian 式核心插件、本地算力节点与记忆中枢，开箱自选「个人使用」或「团队与企业」，卸载绝不删数据。",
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
        detail: "单二进制 Rust 加标准 PG17 即可运行，内置 7 项可独立开关的精简核心插件。个人 1 分钟起步，随时零迁移原地升级团队版，卸载绝不删数据。",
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
          cta: "查看精装方案",
        },
        {
          slug: "law-firm",
          href: "/solutions/law-firm",
          tag: "商业精装 02 · 零信任律所",
          title: "律所零信任智能办案与合规律所",
          detail: "案件组物理防串权、直接利冲硬拦截、并购尽调逐页溯源、P0 审限红灯与律师离职零漏庭交接。",
          cta: "查看精装方案",
        },
        {
          slug: "interior-renovation",
          href: "/solutions/interior-renovation",
          tag: "商业精装 03 · 装修/工装",
          title: "全案装修与工装多工地管控样板房",
          detail: "现场增项免登录签认、主材工厂底价剥敏、多工地施工甘特防窝工与单工地动态真实毛利穿透。",
          cta: "查看精装方案",
        },
        {
          slug: "oem-manufacturing",
          href: "/solutions/oem-manufacturing",
          tag: "商业精装 04 · 离散制造 / OEM",
          title: "离散制造与定制 OEM 工厂样板房",
          detail: "图纸 BOM 不出厂、旧版核价防漏算、供应商免登录防回扣比价、多产线甘特与呆滞料资金穿透。",
          cta: "查看精装方案",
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
      copyright: "© 2026 FDBase · All Rights Reserved",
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
        badge: "core.chat · 动态检索护栏",
        surfaceTag: "Web Studio · 桌面端",
        title: "AI 助手与权限隔离对话",
        caption: "直接对接工作区本体表与私有知识库，公共群自动启用最小交集检索，高危写回动作强制走 L1 审批护栏。",
        highlights: [
          "按当前成员角色与 OSP 行级策略动态过滤上下文，AI 永不越权泄密",
          "支持结构化引用溯源与多模型热切，所有工具调用落盘审计链",
          "个人模式单人即刻执行，团队模式自动升级为双人审批闭环",
        ],
        metrics: [
          { label: "微核内存基线", value: "512 MB" },
          { label: "内置核心插件", value: "7 项可开关" },
          { label: "卸载数据策略", value: "零 DROP 保真" },
        ],
        aspect: "desktop",
      },
      "tables-grid": {
        id: "tables-grid",
        badge: "core.tables · PG17 强类型多维表",
        surfaceTag: "Web Studio · 业务表",
        title: "声明式业务表与 PSP 字段剥敏",
        caption: "基于标准 PostgreSQL 17 构建强类型业务对象，底价、毛利与敏感客户电话由微核按岗位物理剥敏。",
        highlights: [
          "单表支持行级隔离（OSP）与字段级脱敏（PSP），前端与 API 同源生效",
          "关联视图、看板与甘特排程共享同一底层事实源，无需额外数据仓库",
          "L5 租户自定义字段与规则独立存放，上游版本升级永不覆盖",
        ],
        metrics: [
          { label: "事实源引擎", value: "PostgreSQL 17" },
          { label: "隔离粒度", value: "行级 + 字段级" },
          { label: "外部中间件", value: "0 依赖" },
        ],
        aspect: "desktop",
      },
      "approvals-workbench": {
        id: "approvals-workbench",
        badge: "core.approvals · L1 HITL",
        surfaceTag: "Web Studio · 审批中心",
        title: "确定性人工审批与审计回放",
        caption: "超阈值折扣、合同签约、大额采购等高危动作自动挂起并推送审批单，附带变更前后差异与签名指纹。",
        highlights: [
          "支持条件阈值触发（金额、折扣率、利冲命中、敏感导出）",
          "Web、桌面端与原生 iOS/Android 实时同步审批卡片，一键批复或驳回",
          "每次放行记录操作者、时间与上下文快照，满足合规审计复核",
        ],
        metrics: [
          { label: "拦截机制", value: "微核确定性挂起" },
          { label: "审批终端", value: "Web / iOS / Android" },
          { label: "留痕格式", value: "不可篡改审计链" },
        ],
        aspect: "desktop",
      },
      "workflows-canvas": {
        id: "workflows-canvas",
        badge: "core.workflows · Wire v2",
        surfaceTag: "Web Studio · 自动化",
        title: "事件驱动自动化与纯 Rust 边车",
        caption: "通过声明式工作流编排邮件、IM、Webhook 与纯 Rust 边车插件，严格受出网白名单与低权限沙箱约束。",
        highlights: [
          "支持 Cron 定时、表记录变更与外部签名 Webhook 触发",
          "边车插件运行在 UID 10002 只读沙箱中，出网域名显式白名单审计",
          "所有关键写回节点可插入 HITL 人工把关，避免失控批处理",
        ],
        metrics: [
          { label: "插件协议", value: "Wire v2 JSON-RPC" },
          { label: "边车权限", value: "UID 10002 最小化" },
          { label: "生态许可", value: "纯 Apache-2.0" },
        ],
        aspect: "desktop",
      },
      "meetings-sync": {
        id: "meetings-sync",
        badge: "core.meetings · 本地优先",
        surfaceTag: "桌面端 · AI 会议",
        title: "AI 会议纪要与结构化沉淀",
        caption: "配合桌面端低占用边端引擎采集双轨音频，会后自动抽取待办、风险项并回写对应业务记录。",
        highlights: [
          "音频与转写文本留在私有存储，不经过第三方 SaaS 云端留存",
          "纪要结论可一键关联项目、客户与审批待办，消除信息孤岛",
          "支持团队按权限检索历史决策脉络，新人交接零断层",
        ],
        metrics: [
          { label: "边端引擎", value: "~9.1 MiB Rust" },
          { label: "数据归属", value: "100% 私有存储" },
          { label: "多端同步", value: "实时增量" },
        ],
        aspect: "desktop",
      },
      "dashboard-exec": {
        id: "dashboard-exec",
        badge: "core.views · 经营驾驶舱",
        surfaceTag: "Web Studio · 经营看板",
        title: "经营看板与实时指标穿透",
        caption: "把多表订单、成本、审批进度与交付排期聚合为一张受权限约束的经营视图，管理层 60 秒掌握真实毛利与风险。",
        highlights: [
          "指标直接基于 PG17 物化视图计算，告别手工拼表与口径打架",
          "按角色自动展示对应事业部或全局视图，支持下钻至原始单据与审批记录",
          "可按需组合预制看板，零代码扩展行业专属 KPI",
        ],
        metrics: [
          { label: "刷新延迟", value: "实时物化" },
          { label: "数据口径", value: "单一事实源" },
          { label: "权限模型", value: "OSP / PSP 透传" },
        ],
        aspect: "desktop",
      },
      "mobile-showcase": {
        id: "mobile-showcase",
        badge: "apps/ios & apps/android · Tone IR",
        surfaceTag: "原生移动端 · 随时批复",
        title: "原生 iOS / Android 移动审批与随身助手",
        caption: "Swift 6 + SwiftUI 与 Kotlin 2 + Jetpack Compose 纯原生客户端，原生渲染 14+9 L1 Tone IR 卡片。",
        highlights: [
          "出差与现场场景随时批复 L1 高危审批，支持生物识别二次确认",
          "移动端直连私有实例，凭证存放于 Keychain / Android Keystore",
          "离线可读近期任务与通知，恢复网络后自动续传",
        ],
        metrics: [
          { label: "iOS 客户端", value: "Swift 6 + SwiftUI" },
          { label: "Android 客户端", value: "Kotlin 2 + Compose" },
          { label: "界面协议", value: "14+9 L1 Tone IR" },
        ],
        aspect: "mobile",
      },
    },
  },

  en: {
    metaTitle: "FDBase — The all-in-one, pluggable open-source AI base — compose capabilities freely.",
    routeTitles: {
      home: "FDBase — The all-in-one, pluggable open-source AI base — compose capabilities freely.",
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
      title: "The all-in-one, pluggable open-source AI base — compose capabilities freely.",
      subtitle:
        "One 512 MB immutable Rust security microkernel (Rust + PG17 + S3) with 7 lean Obsidian-style Core Plugins, built-in Local Harness, and MemoryHub. Start in Personal or Enterprise mode—uninstalling never deletes your data.",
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
          "Single Rust binary on standard PostgreSQL 17 with 7 lean toggleable Core Plugins. Start solo in a minute, upgrade to Enterprise in place, and uninstall modules without dropping tables.",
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
          cta: "Inspect Fit-Out",
        },
        {
          slug: "law-firm",
          href: "/solutions/law-firm",
          tag: "Commercial Fit-Out 02 · Law Firm",
          title: "Zero-Trust Law Firm Ops",
          detail: "Chinese-wall group isolation, conflict hard blocks, page-cited DD matrix, P0 deadlines, and zero-miss handovers.",
          cta: "Inspect Fit-Out",
        },
        {
          slug: "interior-renovation",
          href: "/solutions/interior-renovation",
          tag: "Commercial Fit-Out 03 · Renovation",
          title: "Interior Design & Build Ops",
          detail: "Signed change-order portals, factory supplier cost masking, multi-site Gantt alerts, and per-site net profit.",
          cta: "Inspect Fit-Out",
        },
        {
          slug: "oem-manufacturing",
          href: "/solutions/oem-manufacturing",
          tag: "Commercial Fit-Out 04 · OEM Factory",
          title: "Discrete Manufacturing & OEM Ops",
          detail: "On-premise BOM revision auditing, raw-material cost masking, anti-kickback supplier portals, and multi-line Gantt.",
          cta: "Inspect Fit-Out",
        },
      ],
      playgroundBadge: "Zero-Login · 30s",
      playgroundTitle: "30-Second Interactive Ontology & HITL Playground",
      playgroundDetail: "Trigger public-channel retrieval guards, 15% VIP discount HITL approvals, and non-destructive L4 upgrades over L5 overlays.",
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
      copyright: "© 2026 FDBase · All Rights Reserved",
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
        badge: "core.chat · Dynamic Retrieval Guard",
        surfaceTag: "Web Studio · Desktop",
        title: "AI Assistant with Permission-Scoped Retrieval",
        caption: "Grounded directly in workspace tables and private knowledge bases with minimal-intersection public-channel guards and L1 approval gates.",
        highlights: [
          "Filters every retrieval by caller role and row-level OSP policies automatically",
          "Supports cited answers, model hot-swap, and full audit trails on tool calls",
          "Runs quietly in Personal mode and upgrades seamlessly to dual-person Enterprise HITL",
        ],
        metrics: [
          { label: "Kernel Baseline", value: "512 MB RAM" },
          { label: "Core Plugins", value: "7 Toggleable" },
          { label: "Uninstall Safety", value: "Zero DROP" },
        ],
        aspect: "desktop",
      },
      "tables-grid": {
        id: "tables-grid",
        badge: "core.tables · PG17 Typed Tables",
        surfaceTag: "Web Studio · Tables",
        title: "Declarative Business Tables & PSP Field Masking",
        caption: "Strongly typed business objects on standard PostgreSQL 17 with physical microkernel masking for costs, margins, and sensitive contacts.",
        highlights: [
          "Enforces row-level OSP and field-level PSP consistently across UI, API, and AI",
          "Grid, kanban, and Gantt schedules share one source of truth with zero ETL sprawl",
          "L5 tenant overlays stay isolated so upstream upgrades never overwrite custom fields",
        ],
        metrics: [
          { label: "Truth Engine", value: "PostgreSQL 17" },
          { label: "Isolation", value: "Row + Field" },
          { label: "Extra Brokers", value: "0 Required" },
        ],
        aspect: "desktop",
      },
      "approvals-workbench": {
        id: "approvals-workbench",
        badge: "core.approvals · L1 HITL",
        surfaceTag: "Web Studio · Approvals",
        title: "Deterministic Human Approvals & Audit Replay",
        caption: "High-risk writebacks such as deep discounts, contracts, and large POs pause deterministically with before/after diffs and signed proof.",
        highlights: [
          "Policy triggers cover thresholds, conflict hits, margin floors, and bulk exports",
          "Approve or reject in real time across Web, Desktop, and native iOS/Android",
          "Every decision records actor, timestamp, and context snapshot for audits",
        ],
        metrics: [
          { label: "Enforcement", value: "Kernel Pause" },
          { label: "Clients", value: "Web / iOS / Android" },
          { label: "Audit Trail", value: "Tamper-Evident" },
        ],
        aspect: "desktop",
      },
      "workflows-canvas": {
        id: "workflows-canvas",
        badge: "core.workflows · Wire v2",
        surfaceTag: "Web Studio · Automation",
        title: "Event-Driven Automation & Pure-Rust Sidecars",
        caption: "Orchestrate email, IM, webhooks, and pure-Rust sidecar plugins under explicit egress allowlists and lowered-privilege sandboxes.",
        highlights: [
          "Triggered by schedules, record mutations, or signed inbound webhooks",
          "Sidecars execute as UID 10002 read-only containers with audited egress domains",
          "Insert HITL approval checkpoints before any external or financial writeback",
        ],
        metrics: [
          { label: "Plugin Wire", value: "JSON-RPC v2" },
          { label: "Sandbox UID", value: "10002 Least-Priv" },
          { label: "SDK & Plugins", value: "Pure Apache-2.0" },
        ],
        aspect: "desktop",
      },
      "meetings-sync": {
        id: "meetings-sync",
        badge: "core.meetings · Local-First",
        surfaceTag: "Desktop · AI Meetings",
        title: "AI Meeting Capture & Structured Knowledge Sync",
        caption: "Capture dual-track audio with the lightweight Rust desktop edge daemon and sync action items directly into workspace records.",
        highlights: [
          "Recordings and transcripts stay on your private storage—never third-party clouds",
          "Convert decisions into linked tasks, risks, and approval items in one click",
          "Preserve searchable team context across projects and role handovers",
        ],
        metrics: [
          { label: "Edge Daemon", value: "~9.1 MiB Rust" },
          { label: "Data Custody", value: "100% Private" },
          { label: "Sync Model", value: "Incremental" },
        ],
        aspect: "desktop",
      },
      "dashboard-exec": {
        id: "dashboard-exec",
        badge: "core.views · Exec Cockpit",
        surfaceTag: "Web Studio · Overview",
        title: "Executive Overview & Real-Time Metric Drill-Down",
        caption: "Unify orders, margins, approval queues, and delivery schedules into one permission-scoped cockpit backed by PostgreSQL 17.",
        highlights: [
          "Live metrics computed directly from PG17 materialized views—no manual spreadsheets",
          "Scoped automatically by role with one-click drill-down to source records",
          "Composable with declarative presets for zero-code vertical KPIs",
        ],
        metrics: [
          { label: "Freshness", value: "Live PG17" },
          { label: "Metric Source", value: "Single Truth" },
          { label: "Governance", value: "OSP / PSP Scoped" },
        ],
        aspect: "desktop",
      },
      "mobile-showcase": {
        id: "mobile-showcase",
        badge: "apps/ios & apps/android · Tone IR",
        surfaceTag: "Native Mobile · On-the-Go",
        title: "Native iOS & Android Approvals and Assistant",
        caption: "Pure-native Swift 6 + SwiftUI and Kotlin 2 + Jetpack Compose apps rendering 14+9 L1 Tone IR cards natively.",
        highlights: [
          "Approve L1 high-risk actions on the move with biometric confirmation",
          "Connect directly to your private server with Keychain / Keystore credentials",
          "Read recent queues offline and sync seamlessly once back online",
        ],
        metrics: [
          { label: "iOS Client", value: "Swift 6 + SwiftUI" },
          { label: "Android Client", value: "Kotlin 2 + Compose" },
          { label: "UI Protocol", value: "14+9 L1 Tone IR" },
        ],
        aspect: "mobile",
      },
    },
  },
};
