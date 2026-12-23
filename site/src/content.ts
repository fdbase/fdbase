export type Locale = "zh" | "en";

export interface ScreenshotAsset {
  id: string;
  lightSrc: string;
  darkSrc?: string;
  urlPath: string;
  title: string;
  caption: string;
  aspect?: "desktop" | "mobile";
}

export interface HeroStageTab {
  id: string;
  label: string;
  screenshotId: string;
  summary: string;
}

export interface SpotlightFeature {
  id: "agents" | "tables" | "meetings";
  tag: string;
  title: string;
  description: string;
  highlights: {
    label: string;
    detail: string;
  }[];
  views: {
    id: string;
    label: string;
    screenshotId: string;
  }[];
}

export interface BentoItem {
  id: string;
  screenshotId: string;
  title: string;
  description: string;
  span: "wide" | "medium" | "half" | "third" | "mobile";
}

export interface DeployTab {
  id: "docker" | "source" | "client" | "cluster";
  label: string;
  target: string;
  summary: string;
  command: string;
  notes: string[];
}

export interface EcosystemCard {
  id: "box" | "learn" | "github";
  title: string;
  host: string;
  description: string;
  actionLabel: string;
  href: string;
}

export interface SiteCopy {
  metaTitle: string;
  nav: {
    capabilities: string;
    modules: string;
    architecture: string;
    deploy: string;
    github: string;
    liveDemo: string;
    menuOpen: string;
    menuClose: string;
  };
  hero: {
    title: string;
    subtitle: string;
    metrics: {
      value: string;
      label: string;
    }[];
    primaryCta: string;
    copyDockerCta: string;
    copiedDockerCta: string;
    githubCta: string;
    stageTabs: HeroStageTab[];
    zoomHint: string;
    darkAvailable: string;
  };
  spotlightsSection: {
    title: string;
    subtitle: string;
    items: SpotlightFeature[];
  };
  bentoSection: {
    title: string;
    subtitle: string;
    items: BentoItem[];
  };
  architectureSection: {
    title: string;
    subtitle: string;
    invariantsTitle: string;
    invariants: {
      metric: string;
      title: string;
      detail: string;
    }[];
    diagram: {
      topLayerTitle: string;
      topNodes: { title: string; meta: string }[];
      midLayerTitle: string;
      midSubtitle: string;
      midBadges: string[];
      midCoreNodes: { title: string; meta: string }[];
      bottomLayerTitle: string;
      bottomSubtitle: string;
      bottomNodes: { title: string; meta: string }[];
      protocolTop: string;
      protocolBottom: string;
    };
  };
  deploySection: {
    title: string;
    subtitle: string;
    copyLabel: string;
    copiedLabel: string;
    tabs: DeployTab[];
    ecosystemTitle: string;
    ecosystemCards: EcosystemCard[];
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
  lightbox: {
    close: string;
    prev: string;
    next: string;
    lightView: string;
    darkView: string;
    keyboardHint: string;
  };
  screenshots: Record<string, ScreenshotAsset>;
}

export const LINKS = {
  github: "https://github.com/realchendahuang/fdbase",
  liveDemo: "https://box.fdbase.com",
  courses: "https://learn.fdbase.com",
  author: "https://chendahuang.com",
};

export const QUICK_DOCKER_CMD =
  "git clone https://github.com/realchendahuang/fdbase.git && cd fdbase && cp .env.example .env && make docker-up";

export const GALLERY_ORDER: string[] = [
  "hub-ai",
  "tables-grid",
  "tables-kanban",
  "meetings-sync",
  "approvals-workbench",
  "workflows-canvas",
  "devstudio-mcp",
  "dashboard-exec",
  "settings-control-plane",
  "projects-space",
  "mobile-showcase",
];

export const COPY: Record<Locale, SiteCopy> = {
  zh: {
    metaTitle: "FDBase — 100% 开源企业级私有 AI 工作台",
    nav: {
      capabilities: "产品能力",
      modules: "核心模块",
      architecture: "架构与安全",
      deploy: "快速部署",
      github: "GitHub",
      liveDemo: "在线体验",
      menuOpen: "打开导航菜单",
      menuClose: "关闭导航菜单",
    },
    hero: {
      title: "把 AI 员工、业务表与企业知识，装进自己的私有基座",
      subtitle:
        "FDBase 是 100% Apache-2.0 开源的企业级私有 AI 工作台。单一 Go 微核控制面配合 PostgreSQL 17，在一个可审计内核里打通 AI 员工、100× AI 业务表、AI 会议中心与待我拍板审批。",
      metrics: [
        { value: "Apache-2.0", label: "100% 开源 · 免费白标" },
        { value: "Go + PG17", label: "单二进制 · 55 张标准表" },
        { value: "82 KB", label: "Tone UI 极速 Web OS" },
        { value: "512 MB", label: "私有部署 · 零数据外流" },
      ],
      primaryCta: "在线体验 box.fdbase.com",
      copyDockerCta: "复制 Docker 启动命令",
      copiedDockerCta: "已复制启动命令",
      githubCta: "GitHub 源码",
      zoomHint: "点击全屏细看",
      darkAvailable: "跟随浅/深色自动切换",
      stageTabs: [
        {
          id: "hub-ai",
          label: "AI 员工",
          screenshotId: "hub-ai",
          summary: "原生 Agent 会话流：Markdown 对比表、Mermaid 流程图、Diff 审查、Skills 与定时任务直连业务数据。",
        },
        {
          id: "tables-grid",
          label: "AI 业务表",
          screenshotId: "tables-grid",
          summary: "14 类强类型字段、电子表格粘贴、多币种锁价、看板金额汇总与文档抽表 Diff 溯源。",
        },
        {
          id: "meetings-sync",
          label: "AI 会议中心",
          screenshotId: "meetings-sync",
          summary: "Range 206 音频波形同步、静音跳过、说话人改名、DOCX/PDF/SRT 附件融合与 5 套纪要模板。",
        },
        {
          id: "approvals-workbench",
          label: "待我拍板",
          screenshotId: "approvals-workbench",
          summary: "高风险动作落盘挂起的 0 内存 HITL 审批台，左右双栏呈现风险等级、金额与完整流转时间线。",
        },
        {
          id: "workflows-canvas",
          label: "自动流程",
          screenshotId: "workflows-canvas",
          summary: "事件触发、规则分支、节假日日历与 AI 节点联动，将重复业务动作收敛为可回放流水线。",
        },
        {
          id: "devstudio-mcp",
          label: "MCP 调试台",
          screenshotId: "devstudio-mcp",
          summary: "内置 Streamable HTTP MCP 与 OpenAPI 3.1 在线调试台，一键验证工具调用与多语言代码片段。",
        },
      ],
    },
    spotlightsSection: {
      title: "三个高频工作台，直连企业真实业务脊椎",
      subtitle:
        "不是拼凑出来的聊天框，而是把会话执行、结构化台账与会议语音全部沉淀到同一套可权限隔离、可追溯的 PostgreSQL 17 底座。",
      items: [
        {
          id: "agents",
          tag: "原生执行引擎",
          title: "满血原生 AI 员工",
          description:
            "直接运行在双 UID 隔离沙盒中的原生 Agent 工作台。告别受限的问答套壳，让 AI 员工读取空间文档、操作多维表、渲染流程图并按计划执行巡检。",
          highlights: [
            {
              label: "富媒体工程输出",
              detail: "原生渲染 Markdown 对比表、Mermaid 架构图与结构化 Diff，回答自带文档位置锚点。",
            },
            {
              label: "Skills × MCP × 定时任务",
              detail: "静态安检通过的技能包、Streamable HTTP MCP 工具与定时触发器统一纳管，支持高危动作审批拦截。",
            },
            {
              label: "双 UID 最小权限隔离",
              detail: "控制面 (10001) 独占主密钥，Agent 子进程降权至 (10002)，凭据物理不可见。",
            },
          ],
          views: [
            { id: "light", label: "浅色画布", screenshotId: "hub-ai" },
            { id: "dark", label: "深色画布", screenshotId: "hub-ai" },
          ],
        },
        {
          id: "tables",
          tag: "结构化业务底座",
          title: "100× AI 业务表",
          description:
            "面向真实订单、报价、研发与客户交付的多维业务表。既有电子表格的键鼠直觉，也有数据库级别的不可变列键、汇率锁价与来源溯源。",
          highlights: [
            {
              label: "电子表格键鼠直觉",
              detail: "原生支持 ⌘C / ⌘V 批量粘贴、多选填充、冻结列与底栏实时汇总，千分位金额等宽对齐。",
            },
            {
              label: "看板金额汇总与分组流转",
              detail: "一键切换看板视图，按交付阶段分组卡片并自动汇总各阶段金额与数量。",
            },
            {
              label: "文档抽表 Diff 核对",
              detail: "把 PDF、合同或脏表自动提取为待确认变更集，逐单元格核对来源后再入库并支持批次撤销。",
            },
          ],
          views: [
            { id: "grid", label: "电子表格视图", screenshotId: "tables-grid" },
            { id: "kanban", label: "看板汇总视图", screenshotId: "tables-kanban" },
          ],
        },
        {
          id: "meetings",
          tag: "全链路会议记忆",
          title: "飞书妙记级 AI 会议中心",
          description:
            "把录音、逐字稿、参会资料与会后行动项融为一体。纯 Go 实现的文档解析与音频流服务，不依赖臃肿外部组件即可私有部署。",
          highlights: [
            {
              label: "Range 206 音字同步与静音跳过",
              detail: "点击任意逐字稿即刻精准定位波形进度，自动跳过冗长空白静音，支持发言占比统计与一键改名。",
            },
            {
              label: "纯 Go DOCX / PDF / SRT 融合",
              detail: "上传会前议程或字幕文件，与转写内容自动对齐合并，生成带溯源引用的结构化会议资产。",
            },
            {
              label: "5 套开箱场景模板",
              detail: "覆盖项目评审、销售拜访、周会复盘、技术方案与面试评估，一键输出章节摘要与责任人行动项。",
            },
          ],
          views: [
            { id: "light", label: "浅色视图", screenshotId: "meetings-sync" },
            { id: "dark", label: "深色视图", screenshotId: "meetings-sync" },
          ],
        },
      ],
    },
    bentoSection: {
      title: "企业协同、治理与多端体验全景",
      subtitle:
        "从需要负责人拍板的高危动作，到自动流程、MCP 开放调试、经营驾驶舱、系统控制面与 390px 移动端，全部基于同一份前端代码与权限模型交付。",
      items: [
        {
          id: "approvals",
          screenshotId: "approvals-workbench",
          title: "待我拍板双栏工作台",
          description:
            "AI 触发外发邮件、调价或变更台账前自动挂起落盘，按风险等级排队，双栏展示结构化变更摘要、金额与完整流转时间线。",
          span: "wide",
        },
        {
          id: "workflows",
          screenshotId: "workflows-canvas",
          title: "自动流程可视化编排",
          description:
            "组合表变更触发、条件分支、多国节假日日历与 AI 节点，每次运行均留存可回放审计轨迹。",
          span: "medium",
        },
        {
          id: "devstudio",
          screenshotId: "devstudio-mcp",
          title: "开发与生态：API & MCP 调试台",
          description:
            "内置 OpenAPI 3.1 与 Streamable HTTP MCP 调试沙盒，在线试跑工具返回真实响应，并导出 curl / TypeScript / Go 代码片段。",
          span: "half",
        },
        {
          id: "dashboard",
          screenshotId: "dashboard-exec",
          title: "老板看板经营驾驶舱",
          description:
            "聚合全员 Token 成本、审批效率、自动化运行量与空间活跃度，让 AI 投入产出与治理健康度一眼可查。",
          span: "half",
        },
        {
          id: "settings",
          screenshotId: "settings-control-plane",
          title: "企业级系统控制面",
          description:
            "四大域清晰分组：实时健康状态条、多模型网关路由、ASR 语音诊断、免费双语白标与成员权限管理。",
          span: "third",
        },
        {
          id: "projects",
          screenshotId: "projects-space",
          title: "项目空间与白盒记忆",
          description:
            "以项目为边界聚合文档、业务表、会议纪要与人工采纳的白盒记忆，避免上下文跨项目污染。",
          span: "third",
        },
        {
          id: "mobile",
          screenshotId: "mobile-showcase",
          title: "移动端原生适配（390px PWA）",
          description:
            "无需安装即可添加到主屏，随时随地回听会议音字同步、查阅待审工单并完成一键拍板。",
          span: "mobile",
        },
      ],
    },
    architectureSection: {
      title: "极简微核架构，每条安全边界都由自动化测试守护",
      subtitle:
        "彻底解耦 Docker，不造封闭黑盒。单一静态 Go 二进制配合 PostgreSQL 17，把复杂度压在内核边界之内，把数据主权完整留在你自己的机房。",
      invariantsTitle: "CI 强制守卫的工程红线",
      invariants: [
        {
          metric: "7 条 AST 边界",
          title: "8 大官方模块零跨模块耦合",
          detail: "全部可选模块经由 internal/ext 注册，Go AST 架构测试拦截任何跨模块直接 import。",
        },
        {
          metric: "双 UID 隔离",
          title: "控制面与 Agent 进程严格降权",
          detail: "fdbased (10001) 独占 0600 主密钥，fdbase-agent (10002) 无法触达控制面加密凭据。",
        },
        {
          metric: "双 DSN 单真源",
          title: "零 Redis / etcd 的多机高可用",
          detail: "常规查询走连接池，集群信令直连 PG17 LISTEN/NOTIFY，配合 HMAC 鉴权与防环反代。",
        },
        {
          metric: "82 KB Web OS",
          title: "零闪烁双语免费白标",
          detail: "服务端 HTML 直注 brand.json 令牌，桌面安全壳零内嵌 PG17，Apache-2.0 永久免费白标。",
        },
      ],
      diagram: {
        topLayerTitle: "多端界面与开放通道层",
        topNodes: [
          { title: "Web OS", meta: "82 KB gzip · Tone UI" },
          { title: "Electron 桌面壳", meta: "防 RCE · 本地算力节点" },
          { title: "Mobile PWA", meta: "390px 触控 · 随时拍板" },
          { title: "3 内置 + 7 通道插件", meta: "飞书 / 企微 / 邮箱 / Sidecar" },
        ],
        protocolTop: "HTTP/2 · OpenAPI 3.1 (196 Paths) · Leader Tab SSE · Streamable HTTP MCP",
        midLayerTitle: "Go 1.26 微核控制面（fdbased · CGO_ENABLED=0）",
        midSubtitle: "单一零依赖静态二进制 · 7 条 Go AST 单向依赖守卫 · 10001 / 10002 双 UID 隔离",
        midBadges: ["platform 驱动与 HA", "ext 扩展与安检", "core 29 微核表", "8 独立模块 26 表"],
        midCoreNodes: [
          { title: "原生 Agent 调度", meta: "pi / ACP / Codex · 0 内存 HITL" },
          { title: "空间网盘与文档引擎", meta: "宿主机透明树 · 纯 Go 解析" },
          { title: "多维业务表内核", meta: "14 类字段 · LZ4 JSONB 溯源" },
          { title: "统一扩展与认证", meta: "fdbase-extension.json · Gold 认证" },
        ],
        protocolBottom: "Pooled DSN（PgBouncer 常规读写） · Direct DSN（迁移与 PG17 LISTEN/NOTIFY 集群信令）",
        bottomLayerTitle: "PostgreSQL 17 + pgvector 单一真源数据层",
        bottomSubtitle: "55 张标准业务表 · halfvec RRF 混合检索 · 月度声明式分区审计与用量日志",
        bottomNodes: [
          { title: "单机 512 MB", meta: "个人与中小团队" },
          { title: "Pigsty PG17 HA", meta: "政企内网高可用" },
          { title: "K8s / 云托管 PG", meta: "无状态水平扩容" },
        ],
      },
    },
    deploySection: {
      title: "一分钟启动，按你的基础设施形态自由交付",
      subtitle:
        "同一份源码产出 Docker Compose、源码编译、Linux systemd 与 Kubernetes Helm，不绑死容器，不锁定云厂商。",
      copyLabel: "复制命令",
      copiedLabel: "已复制",
      tabs: [
        {
          id: "docker",
          label: "Docker Compose 一键部署",
          target: "推荐最快体验 · 512 MB 内存起步 · 含零 API Key 样板工作台",
          summary:
            "拉取代码后两条命令即可启动 PG17 + fdbased，浏览器打开 http://localhost:8080/setup 即可体验完整功能。",
          command: `# 1. 克隆仓库并初始化环境配置
git clone https://github.com/realchendahuang/fdbase.git && cd fdbase
cp .env.example .env

# 2. 启动 PostgreSQL 17 (pgvector) 与 fdbased 控制面
make docker-up

# 生产编排（按需开启双机 HA / 文档解析 / 可观测性）
docker compose -f deploy/compose/docker-compose.prod.yml --env-file .env.prod up -d`,
          notes: [
            "默认开启 no-new-privileges 与 cap_drop: ALL 容器安全加固",
            "内置 1Panel 与 CasaOS 应用商店一键模板（deploy/stores/）",
          ],
        },
        {
          id: "source",
          label: "源码构建",
          target: "Go 1.26+ · Node.js 22 LTS · pnpm 12+ · 静态单二进制",
          summary:
            "完整构建前端生产包与 4 个独立 Go 静态二进制（fdbased / fdbase CLI / fdbase-conformance / fdbase-channel-plugin）。",
          command: `# 1. 启动本地 PostgreSQL 17 并初始化环境变量
make env-up

# 2. 全链路静态检查、AST 架构守卫与单测
make check

# 3. 编译前端 82 KB Web OS 与全部 4 个静态 Go 二进制
make build

# 4. 本地开发模式分别启动控制面 (:8080) 与前端
make dev-server`,
          notes: [
            "CGO_ENABLED=0 纯静态构建，直接部署至 Linux systemd 裸机无额外运行时依赖",
            "附带 fdbase-conformance 开源一致性认证 CLI，一键核验宿主与插件合规性",
          ],
        },
        {
          id: "client",
          label: "客户端连接",
          target: "纯 HTTP 零 DB CLI · Streamable HTTP MCP · Electron 防 RCE 桌面壳",
          summary:
            "在本地终端、AI 编程工具或轻桌面壳中直连你的私有 FDBase 实例，凭据由系统钥匙串加密托管。",
          command: `# 1. 使用零 DB 静态 CLI 登录私有工作台
fdbase auth login --server https://box.fdbase.com

# 2. 检索空间文档与业务表（输出超 12 KB 自动落盘，退出码 10 表示挂起审批）
fdbase space list
fdbase table query --space ops --table orders --limit 20

# 3. 接入任意 MCP 客户端（Streamable HTTP）
# Endpoint: https://box.fdbase.com/api/v1/mcp`,
          notes: [
            "FDBase Desktop 零内嵌 PG17，支持 fdb:// 深度链接配对与可选本地算力节点",
            "全部 API 自动生成 OpenAPI 3.1.0 规范，访问 /docs 即可交互调试",
          ],
        },
        {
          id: "cluster",
          label: "systemd · K8s 生产集群",
          target: "政企内网裸机（Pigsty PG17 HA）与 Kubernetes 无状态多副本",
          summary:
            "彻底解耦 Docker：裸机使用加固 systemd 单元与双 UID 隔离，云原生集群直接使用官方 Helm Chart。",
          command: `# 方式 A：Linux 裸机 systemd 预演并安装
sudo bash deploy/systemd/install.sh --dry-run
sudo bash deploy/systemd/install.sh

# 方式 B：Kubernetes Helm 多副本高可用 + HPA 弹性伸缩
helm upgrade --install fdbase deploy/helm/fdbase \\
  --set ha.enabled=true --set replicaCount=2 --set autoscaling.enabled=true`,
          notes: [
            "所有部署清单受 make verify-deploy 持续校验",
            "另提供 OEM 软硬一体机 cloud-init 首次开机自动生成独立主密钥套件",
          ],
        },
      ],
      ecosystemTitle: "直达 FDBase 开源生态",
      ecosystemCards: [
        {
          id: "box",
          title: "在线体验工作台",
          host: "box.fdbase.com",
          description: "零部署打开实时 FDBase 实例，亲自试用 AI 员工、100× 业务表、会议音字同步与 MCP 调试台。",
          actionLabel: "进入工作台",
          href: LINKS.liveDemo,
        },
        {
          id: "learn",
          title: "FDE 实战课程中心",
          host: "learn.fdbase.com",
          description: "面向前置部署工程师（FDE）的企业级 AI 落地课程、架构手册与真实交付沙盒模板。",
          actionLabel: "浏览课程",
          href: LINKS.courses,
        },
        {
          id: "github",
          title: "Apache-2.0 开源仓库",
          host: "github.com/realchendahuang/fdbase",
          description: "查看全部 Go 微核、React 19 Web OS、7 大官方通道插件、SQPKG 套件与部署编排源码。",
          actionLabel: "查看源码",
          href: LINKS.github,
        },
      ],
    },
    cta: {
      title: "让企业 AI 工作台真正运行在自己的基础设施上",
      subtitle: "Apache-2.0 100% 开源、零白标付费墙、数据留在你自己的 PostgreSQL 17 中。",
      primary: "在线体验 box.fdbase.com",
      secondary: "查看 GitHub 源码",
    },
    footer: {
      tagline: "FDBase — 100% Apache-2.0 开源企业级私有 AI 工作台。",
      license: "Apache License 2.0 · 由陈大黄（realchendahuang）发起与维护",
      links: {
        live: "在线工作台",
        courses: "FDE 课程中心",
        github: "GitHub 源码",
        author: "陈大黄个人站",
      },
    },
    lightbox: {
      close: "关闭预览",
      prev: "上一张",
      next: "下一张",
      lightView: "浅色",
      darkView: "深色",
      keyboardHint: "← / → 切换 · Esc 关闭",
    },
    screenshots: {
      "hub-ai": {
        id: "hub-ai",
        lightSrc: "/screenshots/hub-ai-light.webp",
        darkSrc: "/screenshots/hub-ai-dark.webp",
        urlPath: "box.fdbase.com/hub",
        title: "满血原生 AI 员工",
        caption: "支持 Markdown 表格、Mermaid 架构图、结构化 Diff、Skills 与定时任务的企业级 Agent 工作台。",
        aspect: "desktop",
      },
      "tables-grid": {
        id: "tables-grid",
        lightSrc: "/screenshots/tables-grid-light.webp",
        urlPath: "box.fdbase.com/tables/orders",
        title: "100× AI 业务表 · 电子表格视图",
        caption: "14 类强类型字段、⌘C/⌘V 批量粘贴、多币种锁价、底栏实时汇总与单元格来源溯源。",
        aspect: "desktop",
      },
      "tables-kanban": {
        id: "tables-kanban",
        lightSrc: "/screenshots/tables-kanban-light.webp",
        urlPath: "box.fdbase.com/tables/orders?view=kanban",
        title: "100× AI 业务表 · 看板汇总视图",
        caption: "按阶段拖拽流转的业务看板，列头自动汇总金额与记录数，与电子表格共享同一底层 Schema。",
        aspect: "desktop",
      },
      "meetings-sync": {
        id: "meetings-sync",
        lightSrc: "/screenshots/meetings-sync-light.webp",
        darkSrc: "/screenshots/meetings-sync-dark.webp",
        urlPath: "box.fdbase.com/meetings/q4-review",
        title: "飞书妙记级 AI 会议中心",
        caption: "Range 206 音频波形同步、静音跳过、发言占比统计、说话人改名与 5 套结构化纪要模板。",
        aspect: "desktop",
      },
      "approvals-workbench": {
        id: "approvals-workbench",
        lightSrc: "/screenshots/approvals-workbench-light.webp",
        urlPath: "box.fdbase.com/approvals",
        title: "待我拍板双栏工作台",
        caption: "0 内存持久化 HITL 审批队列，清晰标识风险等级、涉及金额、上下游影响与完整审计时间线。",
        aspect: "desktop",
      },
      "workflows-canvas": {
        id: "workflows-canvas",
        lightSrc: "/screenshots/workflows-canvas-light.webp",
        urlPath: "box.fdbase.com/workflows",
        title: "自动流程可视化编排",
        caption: "将表记录变化、规则分支、节假日日历与 AI 处理步骤编排为可观测的自动流水线。",
        aspect: "desktop",
      },
      "devstudio-mcp": {
        id: "devstudio-mcp",
        lightSrc: "/screenshots/devstudio-mcp-light.webp",
        urlPath: "box.fdbase.com/devstudio",
        title: "开发与生态 · API & MCP 调试台",
        caption: "在线调试 Streamable HTTP MCP 工具与 OpenAPI 3.1 接口，实时查看 JSON 响应与多语言调用代码。",
        aspect: "desktop",
      },
      "dashboard-exec": {
        id: "dashboard-exec",
        lightSrc: "/screenshots/dashboard-exec-light.webp",
        urlPath: "box.fdbase.com/dashboard",
        title: "老板看板经营驾驶舱",
        caption: "一站式洞察全员 Token 消耗、审批响应耗时、自动流程执行与企业 AI 治理健康度。",
        aspect: "desktop",
      },
      "settings-control-plane": {
        id: "settings-control-plane",
        lightSrc: "/screenshots/settings-control-plane-light.webp",
        urlPath: "box.fdbase.com/settings",
        title: "企业级系统控制面",
        caption: "实时健康监测条、模型网关与 ASR 诊断、成员 RBAC 权限与零闪烁双语白标配置。",
        aspect: "desktop",
      },
      "projects-space": {
        id: "projects-space",
        lightSrc: "/screenshots/projects-space-light.webp",
        urlPath: "box.fdbase.com/projects",
        title: "项目空间",
        caption: "按项目边界组织文档、业务表、里程碑与白盒记忆，让每次 AI 协作都基于精确上下文。",
        aspect: "desktop",
      },
      "mobile-showcase": {
        id: "mobile-showcase",
        lightSrc: "/screenshots/mobile-showcase-390.webp",
        urlPath: "box.fdbase.com",
        title: "移动端原生体验（390px PWA）",
        caption: "面向触屏重新打磨的移动视图，外出时亦可查看会议摘要、回听录音并处理紧急审批。",
        aspect: "mobile",
      },
    },
  },

  en: {
    metaTitle: "FDBase — 100% Open-Source Self-Hosted AI Workspace",
    nav: {
      capabilities: "Capabilities",
      modules: "Modules",
      architecture: "Architecture",
      deploy: "Deploy",
      github: "GitHub",
      liveDemo: "Try Live",
      menuOpen: "Open navigation menu",
      menuClose: "Close navigation menu",
    },
    hero: {
      title: "Own your AI agents, business tables, and enterprise knowledge",
      subtitle:
        "FDBase is a 100% Apache-2.0 open-source, self-hosted AI workspace. One static Go microkernel and PostgreSQL 17 unify native AI agents, 100× AI tables, an audio-synced meeting center, and persistent human approvals.",
      metrics: [
        { value: "Apache-2.0", label: "100% Open · Free White-Label" },
        { value: "Go + PG17", label: "Single Binary · 55 Tables" },
        { value: "82 KB", label: "Tone UI Web OS" },
        { value: "512 MB", label: "Self-Hosted · Zero Data Leak" },
      ],
      primaryCta: "Try box.fdbase.com",
      copyDockerCta: "Copy Docker Command",
      copiedDockerCta: "Command Copied",
      githubCta: "GitHub",
      zoomHint: "Inspect full screen",
      darkAvailable: "Auto-matches Light & Dark theme",
      stageTabs: [
        {
          id: "hub-ai",
          label: "AI Agents",
          screenshotId: "hub-ai",
          summary: "Native agent threads with Markdown tables, Mermaid diagrams, structured diffs, Skills, MCP tools, and scheduled runs.",
        },
        {
          id: "tables-grid",
          label: "AI Tables",
          screenshotId: "tables-grid",
          summary: "14 typed field kinds, spreadsheet copy/paste, locked FX formulas, Kanban rollups, and document-to-table diffing.",
        },
        {
          id: "meetings-sync",
          label: "AI Meetings",
          screenshotId: "meetings-sync",
          summary: "Range 206 audio-text sync, silence skipping, speaker renaming, pure-Go DOCX/PDF/SRT fusion, and 5 templates.",
        },
        {
          id: "approvals-workbench",
          label: "Approvals",
          screenshotId: "approvals-workbench",
          summary: "Zero-RAM persistent HITL workbench ranking pending actions by risk with structured diffs and audit timelines.",
        },
        {
          id: "workflows-canvas",
          label: "Workflows",
          screenshotId: "workflows-canvas",
          summary: "Visual automation connecting table triggers, conditional branches, regional holidays, and AI steps with full logs.",
        },
        {
          id: "devstudio-mcp",
          label: "MCP Studio",
          screenshotId: "devstudio-mcp",
          summary: "Built-in Streamable HTTP MCP & OpenAPI 3.1 playground with live tool execution and copyable SDK snippets.",
        },
      ],
    },
    spotlightsSection: {
      title: "Three high-frequency workbenches on one auditable spine",
      subtitle:
        "Not a stitched-together chat wrapper — conversations, structured operational records, and meeting recordings share one permissioned PostgreSQL 17 core.",
      items: [
        {
          id: "agents",
          tag: "Native Agent Harness",
          title: "Full-Power Native AI Agents",
          description:
            "Run real agents inside a dual-UID isolated sandbox. Read space files, update structured records, render diagrams, and execute scheduled tasks with verifiable citations.",
          highlights: [
            {
              label: "Rich Engineering Artifacts",
              detail: "Native Markdown comparison tables, Mermaid flowcharts, and inspectable diffs with file-level provenance anchors.",
            },
            {
              label: "Skills × MCP × Schedules",
              detail: "Statically scanned skill packs, Streamable HTTP MCP tools, and cron jobs governed by human approval gates.",
            },
            {
              label: "Dual-UID Privilege Split",
              detail: "Control plane (10001) exclusively holds master keys while agent processes drop to (10002) with zero secret access.",
            },
          ],
          views: [
            { id: "light", label: "Light Canvas", screenshotId: "hub-ai" },
            { id: "dark", label: "Dark Canvas", screenshotId: "hub-ai" },
          ],
        },
        {
          id: "tables",
          tag: "Structured Data Core",
          title: "100× AI Business Tables",
          description:
            "Purpose-built for orders, quotations, projects, and CRM operations. Combines spreadsheet speed with immutable column keys, multi-currency locks, and per-cell provenance.",
          highlights: [
            {
              label: "Spreadsheet Ergonomics",
              detail: "Native ⌘C / ⌘V multi-cell paste, pinned columns, tabular-nums currency alignment, and live summary footers.",
            },
            {
              label: "Kanban Rollups",
              detail: "Switch seamlessly to Kanban boards with automatic per-column monetary totals and record counts.",
            },
            {
              label: "Document Extraction Diff",
              detail: "Extract dirty spreadsheets or PDFs into reviewable cell diffs before committing, with full batch undo.",
            },
          ],
          views: [
            { id: "grid", label: "Spreadsheet Grid", screenshotId: "tables-grid" },
            { id: "kanban", label: "Kanban Rollup", screenshotId: "tables-kanban" },
          ],
        },
        {
          id: "meetings",
          tag: "Audio & Context Memory",
          title: "Audio-Synced AI Meeting Center",
          description:
            "Unify recordings, speaker transcripts, pre-read documents, and action items. Powered by pure-Go document parsing and HTTP Range audio streaming with zero heavy sidecars.",
          highlights: [
            {
              label: "Range 206 Sync & Silence Skip",
              detail: "Click any transcript line to jump straight to the waveform position, skip dead air, and rename speakers in one click.",
            },
            {
              label: "Pure-Go DOCX / PDF / SRT Fusion",
              detail: "Merge attached agendas, slides, or subtitle tracks directly into the meeting context for grounded summaries.",
            },
            {
              label: "Five Scenario Templates",
              detail: "Instant structured chapters, keywords, and owner-assigned action items for reviews, sales calls, and standups.",
            },
          ],
          views: [
            { id: "light", label: "Light View", screenshotId: "meetings-sync" },
            { id: "dark", label: "Dark View", screenshotId: "meetings-sync" },
          ],
        },
      ],
    },
    bentoSection: {
      title: "Enterprise collaboration, governance, and mobile in one suite",
      subtitle:
        "From high-risk human sign-offs to visual workflows, MCP debugging, executive metrics, control-plane diagnostics, and a 390px mobile PWA — all from one codebase.",
      items: [
        {
          id: "approvals",
          screenshotId: "approvals-workbench",
          title: "Split-Pane Approvals Workbench",
          description:
            "High-impact agent actions persist to disk and pause for review, organized by risk tier with structured amounts and audit timelines.",
          span: "wide",
        },
        {
          id: "workflows",
          screenshotId: "workflows-canvas",
          title: "Visual Workflow Orchestration",
          description:
            "Chain table triggers, conditional branches, holiday calendars, and AI steps into replayable enterprise pipelines.",
          span: "medium",
        },
        {
          id: "devstudio",
          screenshotId: "devstudio-mcp",
          title: "DevStudio: API & MCP Playground",
          description:
            "Invoke live Streamable HTTP MCP tools and OpenAPI 3.1 endpoints, inspect real JSON responses, and copy client snippets.",
          span: "half",
        },
        {
          id: "dashboard",
          screenshotId: "dashboard-exec",
          title: "Executive Cockpit",
          description:
            "Monitor organization-wide token spend, approval latency, workflow throughput, and governance health at a glance.",
          span: "half",
        },
        {
          id: "settings",
          screenshotId: "settings-control-plane",
          title: "Enterprise Control Plane",
          description:
            "Four clear admin domains with a live health strip, multi-model gateway routing, ASR checks, and zero-FOUC white-labeling.",
          span: "third",
        },
        {
          id: "projects",
          screenshotId: "projects-space",
          title: "Project Spaces & Memory",
          description:
            "Scope documents, tables, milestones, and human-curated white-box memory per project so context stays sharp.",
          span: "third",
        },
        {
          id: "mobile",
          screenshotId: "mobile-showcase",
          title: "Mobile-First PWA (390px)",
          description:
            "Install straight to home screen to review synced meeting transcripts and approve urgent requests on the move.",
          span: "mobile",
        },
      ],
    },
    architectureSection: {
      title: "Microkernel architecture guarded by automated boundary tests",
      subtitle:
        "Docker-decoupled by design. A single static Go binary on PostgreSQL 17 keeps operational complexity inside strict kernel boundaries while keeping 100% of your data on your hardware.",
      invariantsTitle: "CI-Enforced Engineering Invariants",
      invariants: [
        {
          metric: "7 AST Rules",
          title: "Zero Cross-Module Coupling",
          detail: "All 8 optional modules register strictly through internal/ext; Go AST tests reject direct cross-imports.",
        },
        {
          metric: "Dual-UID Split",
          title: "Least-Privilege Agent Sandbox",
          detail: "fdbased (10001) owns 0600 master keys; fdbase-agent (10002) cannot read control-plane credentials.",
        },
        {
          metric: "Dual-DSN HA",
          title: "Zero Redis or etcd Required",
          detail: "Pooled queries pair with direct PG17 LISTEN/NOTIFY cluster signaling, HMAC auth, and loop-safe SSE proxying.",
        },
        {
          metric: "82 KB Web OS",
          title: "Zero-FOUC Free White-Label",
          detail: "Server-injected brand.json tokens and a zero-embedded-DB Electron shell — free commercial white-labeling under Apache-2.0.",
        },
      ],
      diagram: {
        topLayerTitle: "Clients, Surfaces & Channel Ecosystem",
        topNodes: [
          { title: "Web OS", meta: "82 KB gzip · Tone UI" },
          { title: "Electron Shell", meta: "Hardened · Local Compute" },
          { title: "Mobile PWA", meta: "390px Touch · Approvals" },
          { title: "3 Built-in + 7 Plugins", meta: "Feishu / WeCom / Email / Sidecars" },
        ],
        protocolTop: "HTTP/2 · OpenAPI 3.1 (196 Paths) · Leader Tab SSE · Streamable HTTP MCP",
        midLayerTitle: "Go 1.26 Microkernel Control Plane (fdbased · CGO_ENABLED=0)",
        midSubtitle: "Single static binary · 7 Go AST boundary guards · 10001 / 10002 Dual-UID isolation",
        midBadges: ["platform Drivers & HA", "ext Registry & Policy", "core 29 Tables", "8 Modules · 26 Tables"],
        midCoreNodes: [
          { title: "Native Agent Harness", meta: "pi / ACP / Codex · 0-RAM HITL" },
          { title: "Space VFS & Parsers", meta: "Transparent Host Tree · Pure Go" },
          { title: "AI Business Table Engine", meta: "14 Field Types · LZ4 JSONB" },
          { title: "Unified Extension Plane", meta: "fdbase-extension.json · Gold" },
        ],
        protocolBottom: "Pooled DSN (PgBouncer Queries) · Direct DSN (Migrations & PG17 LISTEN/NOTIFY)",
        bottomLayerTitle: "PostgreSQL 17 + pgvector Single Source of Truth",
        bottomSubtitle: "55 standard tables · halfvec RRF hybrid search · monthly partitioned audit & usage logs",
        bottomNodes: [
          { title: "512 MB Box", meta: "Solo & Small Teams" },
          { title: "Pigsty PG17 HA", meta: "Bare-Metal Enterprise" },
          { title: "K8s / Managed PG", meta: "Stateless Scale-Out" },
        ],
      },
    },
    deploySection: {
      title: "Boot in one minute, deploy the way your infrastructure runs",
      subtitle:
        "One codebase ships Docker Compose, static source builds, Linux systemd units, and Kubernetes Helm charts with zero vendor lock-in.",
      copyLabel: "Copy command",
      copiedLabel: "Copied",
      tabs: [
        {
          id: "docker",
          label: "Docker Compose",
          target: "Fastest start · 512 MB RAM · Zero-API-key starter sandbox",
          summary:
            "Clone and launch PG17 + fdbased in two commands, then open http://localhost:8080/setup to explore immediately.",
          command: `# 1. Clone repository and initialize environment
git clone https://github.com/realchendahuang/fdbase.git && cd fdbase
cp .env.example .env

# 2. Boot PostgreSQL 17 (pgvector) and fdbased control plane
make docker-up

# Production compose (optional HA, refinery, observability profiles)
docker compose -f deploy/compose/docker-compose.prod.yml --env-file .env.prod up -d`,
          notes: [
            "Hardened with no-new-privileges and cap_drop: ALL out of the box",
            "Includes ready-to-import templates for 1Panel and CasaOS (deploy/stores/)",
          ],
        },
        {
          id: "source",
          label: "Build from Source",
          target: "Go 1.26+ · Node.js 22 LTS · pnpm 12+ · Static binaries",
          summary:
            "Compile the 82 KB Web OS alongside all four zero-dependency Go binaries (fdbased, fdbase CLI, fdbase-conformance, fdbase-channel-plugin).",
          command: `# 1. Start local PostgreSQL 17 and initialize env
make env-up

# 2. Run static checks, Go AST boundary tests, and unit suites
make check

# 3. Build Web OS and all 4 static Go binaries
make build

# 4. Run control plane locally on :8080
make dev-server`,
          notes: [
            "Pure CGO_ENABLED=0 static build runs directly on Linux systemd hosts",
            "Ships with fdbase-conformance CLI for host and extension verification",
          ],
        },
        {
          id: "client",
          label: "Connect Clients",
          target: "Zero-DB Static CLI · Streamable HTTP MCP · Electron Shell",
          summary:
            "Connect terminal workflows, coding agents, or the hardened desktop shell directly to your private FDBase server.",
          command: `# 1. Authenticate with the zero-DB static CLI
fdbase auth login --server https://box.fdbase.com

# 2. Query spaces and business tables (12 KB auto-spill, exit code 10 = HITL)
fdbase space list
fdbase table query --space ops --table orders --limit 20

# 3. Connect any MCP client via Streamable HTTP
# Endpoint: https://box.fdbase.com/api/v1/mcp`,
          notes: [
            "FDBase Desktop embeds zero PG17, uses OS keychain storage, and supports local compute nodes",
            "Full interactive OpenAPI 3.1.0 docs served automatically at /docs",
          ],
        },
        {
          id: "cluster",
          label: "systemd · K8s HA",
          target: "Air-gapped bare metal (Pigsty PG17) & Kubernetes HPA clusters",
          summary:
            "Deploy without Docker on bare-metal Linux using dual-UID systemd units, or scale stateless replicas on Kubernetes.",
          command: `# Option A: Linux bare-metal systemd dry-run & install
sudo bash deploy/systemd/install.sh --dry-run
sudo bash deploy/systemd/install.sh

# Option B: Kubernetes Helm HA replicas with autoscaling
helm upgrade --install fdbase deploy/helm/fdbase \\
  --set ha.enabled=true --set replicaCount=2 --set autoscaling.enabled=true`,
          notes: [
            "Every manifest is continuously validated by make verify-deploy",
            "Also ships OEM cloud-init first-boot scripts for hardware appliances",
          ],
        },
      ],
      ecosystemTitle: "Explore the FDBase Ecosystem",
      ecosystemCards: [
        {
          id: "box",
          title: "Live Workspace",
          host: "box.fdbase.com",
          description: "Open a running FDBase instance right in your browser — explore AI Agents, 100× Tables, Meetings, and MCP Studio.",
          actionLabel: "Open Workspace",
          href: LINKS.liveDemo,
        },
        {
          id: "learn",
          title: "FDE Training Hub",
          host: "learn.fdbase.com",
          description: "Hands-on Forward Deployed Engineer curriculum, architecture playbooks, and real-world delivery sandboxes.",
          actionLabel: "Explore Courses",
          href: LINKS.courses,
        },
        {
          id: "github",
          title: "Apache-2.0 Source",
          host: "github.com/realchendahuang/fdbase",
          description: "Inspect the Go microkernel, React 19 Web OS, 7 official channel plugins, SQPKG kits, and deployment manifests.",
          actionLabel: "Browse GitHub",
          href: LINKS.github,
        },
      ],
    },
    cta: {
      title: "Put your enterprise AI workspace back on your own hardware",
      subtitle: "100% Apache-2.0 open source, zero white-label paywall, with every record stored in your own PostgreSQL 17.",
      primary: "Try box.fdbase.com",
      secondary: "View on GitHub",
    },
    footer: {
      tagline: "FDBase — The 100% Apache-2.0 Open-Source Self-Hosted AI Workspace.",
      license: "Apache License 2.0 · Created & maintained by realchendahuang",
      links: {
        live: "Live Workspace",
        courses: "FDE Courses",
        github: "GitHub",
        author: "chendahuang.com",
      },
    },
    lightbox: {
      close: "Close preview",
      prev: "Previous screenshot",
      next: "Next screenshot",
      lightView: "Light",
      darkView: "Dark",
      keyboardHint: "← / → Navigate · Esc Close",
    },
    screenshots: {
      "hub-ai": {
        id: "hub-ai",
        lightSrc: "/screenshots/hub-ai-light.webp",
        darkSrc: "/screenshots/hub-ai-dark.webp",
        urlPath: "box.fdbase.com/hub",
        title: "Full-Power Native AI Agents",
        caption: "Enterprise agent workspace with Markdown tables, Mermaid diagrams, structured diffs, Skills, and scheduled runs.",
        aspect: "desktop",
      },
      "tables-grid": {
        id: "tables-grid",
        lightSrc: "/screenshots/tables-grid-light.webp",
        urlPath: "box.fdbase.com/tables/orders",
        title: "100× AI Business Tables · Spreadsheet Grid",
        caption: "14 typed field kinds, ⌘C/⌘V batch paste, locked multi-currency FX, footer rollups, and per-cell provenance.",
        aspect: "desktop",
      },
      "tables-kanban": {
        id: "tables-kanban",
        lightSrc: "/screenshots/tables-kanban-light.webp",
        urlPath: "box.fdbase.com/tables/orders?view=kanban",
        title: "100× AI Business Tables · Kanban Board",
        caption: "Stage-grouped Kanban cards with automatic column totals backed by the exact same structured schema.",
        aspect: "desktop",
      },
      "meetings-sync": {
        id: "meetings-sync",
        lightSrc: "/screenshots/meetings-sync-light.webp",
        darkSrc: "/screenshots/meetings-sync-dark.webp",
        urlPath: "box.fdbase.com/meetings/q4-review",
        title: "Audio-Synced AI Meeting Center",
        caption: "Range 206 waveform sync, silence skipping, speaker talk-time analytics, renaming, and 5 structured templates.",
        aspect: "desktop",
      },
      "approvals-workbench": {
        id: "approvals-workbench",
        lightSrc: "/screenshots/approvals-workbench-light.webp",
        urlPath: "box.fdbase.com/approvals",
        title: "Split-Pane Approvals Workbench",
        caption: "Zero-RAM persistent HITL approval queue highlighting risk tiers, amounts, impact summaries, and timelines.",
        aspect: "desktop",
      },
      "workflows-canvas": {
        id: "workflows-canvas",
        lightSrc: "/screenshots/workflows-canvas-light.webp",
        urlPath: "box.fdbase.com/workflows",
        title: "Visual Workflow Orchestration",
        caption: "Compose table triggers, conditional branches, holiday rules, and AI steps with full run telemetry.",
        aspect: "desktop",
      },
      "devstudio-mcp": {
        id: "devstudio-mcp",
        lightSrc: "/screenshots/devstudio-mcp-light.webp",
        urlPath: "box.fdbase.com/devstudio",
        title: "DevStudio · API & MCP Playground",
        caption: "Execute live Streamable HTTP MCP tools and OpenAPI 3.1 calls with real responses and copyable SDK code.",
        aspect: "desktop",
      },
      "dashboard-exec": {
        id: "dashboard-exec",
        lightSrc: "/screenshots/dashboard-exec-light.webp",
        urlPath: "box.fdbase.com/dashboard",
        title: "Executive Cockpit",
        caption: "Track organization token spend, approval turnaround, workflow runs, and governance health in one view.",
        aspect: "desktop",
      },
      "settings-control-plane": {
        id: "settings-control-plane",
        lightSrc: "/screenshots/settings-control-plane-light.webp",
        urlPath: "box.fdbase.com/settings",
        title: "Enterprise Control Plane",
        caption: "Live health strip, model gateway routing, ASR diagnostics, RBAC permissions, and zero-FOUC white-labeling.",
        aspect: "desktop",
      },
      "projects-space": {
        id: "projects-space",
        lightSrc: "/screenshots/projects-space-light.webp",
        urlPath: "box.fdbase.com/projects",
        title: "Project Spaces",
        caption: "Organize files, tables, milestones, and white-box memory per project for sharp, scoped AI collaboration.",
        aspect: "desktop",
      },
      "mobile-showcase": {
        id: "mobile-showcase",
        lightSrc: "/screenshots/mobile-showcase-390.webp",
        urlPath: "box.fdbase.com",
        title: "Mobile-First PWA (390px)",
        caption: "Touch-first mobile layout for reviewing synced meetings and handling urgent approvals anywhere.",
        aspect: "mobile",
      },
    },
  },
};
