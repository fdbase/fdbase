import {
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  BookMarked,
  FileCode2,
  Layers,
  Package,
  Plug,
  Server,
  Smartphone,
} from "lucide-react";
import { type KeyboardEvent, type MouseEvent, useMemo, useState } from "react";
import type { Locale } from "../content";
import { formatBytes, type RegistryEntry } from "../data/registry";
import { ToneButton, ToneCopyButton, ToneTransitionPanel } from "../tone";

export interface DocsPageProps {
  locale: Locale;
  entries: RegistryEntry[];
  onNavigate: (path: string) => void;
}

type GuideId = "self-host" | "connector" | "fitout" | "clients" | "build-pkg";

const CONTAINER = "mx-auto w-full max-w-[1040px] px-5 sm:px-8";
const GITHUB_DOCS_BASE = "https://github.com/fdbase/fdbase/blob/main";

function handleInternalLinkClick(
  e: MouseEvent<HTMLAnchorElement>,
  path: string,
  onNavigate: (nextPath: string) => void,
) {
  if (
    e.defaultPrevented ||
    e.button !== 0 ||
    e.metaKey ||
    e.ctrlKey ||
    e.shiftKey ||
    e.altKey
  ) {
    return;
  }
  e.preventDefault();
  onNavigate(path);
}

interface GuideCodeBlock {
  title: string;
  code: string;
}

interface GuideStep {
  title: string;
  body: string;
  codeBlock?: GuideCodeBlock;
}

interface GuideItem {
  id: GuideId;
  num: string;
  duration: string;
  navTitle: string;
  title: string;
  summary: string;
  steps: ReadonlyArray<GuideStep>;
  cta?: { label: string; href: string; external?: boolean };
}

interface ReferenceDoc {
  file: string;
  href: string;
  title: string;
  detail: string;
}

interface DocsCopy {
  eyebrow: string;
  title: string;
  subtitle: string;
  registryCountSuffix: string;
  guideListAriaLabel: string;
  copyLabel: string;
  copiedLabel: string;
  copyFailedLabel: string;
  prevGuide: string;
  nextGuide: string;
  profilesTitle: string;
  profiles: ReadonlyArray<{ name: string; scope: string }>;
  connectorsBoxTitle: string;
  egressLabel: string;
  fitoutBoxTitle: string;
  inspectPackLabel: string;
  guides: ReadonlyArray<GuideItem>;
  refSection: {
    eyebrow: string;
    heading: string;
    subtitle: string;
    docs: ReadonlyArray<ReferenceDoc>;
  };
}

const DOCS_COPY: Record<Locale, DocsCopy> = {
  zh: {
    eyebrow: "快速开始文档",
    title: "5 步上手 FDBase",
    subtitle:
      "按顺序跑通私有部署、连接器安装、行业精装包、桌面与原生移动端配对，以及自研 .fdbpkg 签名发布——无需在海量原始 Markdown 中迷路。",
    registryCountSuffix: "个签名扩展可用",
    guideListAriaLabel: "快速开始指南目录",
    copyLabel: "复制",
    copiedLabel: "已复制",
    copyFailedLabel: "失败",
    prevGuide: "上一篇",
    nextGuide: "下一篇",
    profilesTitle: "三档渐进式 FDBASE_PROFILE 配置",
    profiles: [
      { name: "base", scope: "最小核心：PG17 + 核心空间 + 基础 AI 助手（低资源消耗）" },
      { name: "fde", scope: "精装交付档：含开放企业本体、OSP/PSP 策略与 HITL 审批工作台" },
      { name: "workspace", scope: "完整工作台：全部协作视图、AI 会议同步、自动化与多端扩展" },
    ],
    connectorsBoxTitle: "注册表已验证声明式模板与零出站边界",
    egressLabel: "声明出网域名",
    fitoutBoxTitle: "当前注册表精装包信息",
    inspectPackLabel: "查看包详情",
    guides: [
      {
        id: "self-host",
        num: "01",
        duration: "1 min",
        navTitle: "60 秒私有部署",
        title: "60 秒启动私有 FDBase 实例",
        summary:
          "使用 Docker Compose 拉起完整服务，通过 FDBASE_PROFILE 按需选择部署档位，并在浏览器完成 /setup 初始化。",
        steps: [
          {
            title: "克隆仓库并选择部署档位",
            body: "复制 .env.example 后填入强随机 POSTGRES_PASSWORD 与 FDBASE_PUBLIC_URL，再使用 deploy/workspace/docker-compose.yml（或 deploy/personal/docker-compose.yml）一键启动。",
            codeBlock: {
              title: "shell · Docker Compose",
              code: `git clone https://github.com/fdbase/fdbase.git && cd fdbase
cp .env.example .env
# Generate POSTGRES_PASSWORD and set FDBASE_PUBLIC_URL in .env
docker compose -f deploy/workspace/docker-compose.yml up -d`,
            },
          },
          {
            title: "验证服务健康并打开 /setup",
            body: "容器启动后确认 fdbased 处于健康状态，随后访问 http://localhost:8080/setup 创建首位管理员与默认工作空间。",
            codeBlock: {
              title: "shell · Health & First-Run Setup",
              code: `docker compose -f deploy/workspace/docker-compose.yml ps
curl -fsS http://localhost:8080/healthz
# Open http://localhost:8080/setup in your browser`,
            },
          },
        ],
        cta: { label: "查看 Linux / Kubernetes 部署命令", href: "/download" },
      },
      {
        id: "connector",
        num: "02",
        duration: "2 min",
        navTitle: "安装模板与 MCP 扩展",
        title: "安装官方零代码模板与 MCP / Wire v2 外部扩展",
        summary:
          "通过 fdbase ext install 从签名注册表一键安装官方声明式模板与主题（严格零外网出站）；外部文档源、重型文档解析以及飞书、企微、邮件等第三方 SaaS 通道按 ADR-0002 / DECISIONS #21 通过标准 MCP、SKILL.md 或社区 Wire v2 插件按需接入。",
        steps: [
          {
            title: "安装官方签名模板与主题",
            body: "命令行会自动校验 registry/index.json 的双层 Ed25519 签名及对应制品的 SHA-256 摘要。",
            codeBlock: {
              title: "shell · Install Official Declarative Templates & Themes",
              code: `# Install zero-code declarative templates & OKLCH themes
fdbase ext install crm-pipeline
fdbase ext install kb-wiki-ops
fdbase ext install tone-slate-pro`,
            },
          },
          {
            title: "按需接入外部 MCP Server 或自定义插件",
            body: "每个外部插件只能访问其 fdbase-extension.json 声明的 egressDomains，支持启用前只读核查。",
            codeBlock: {
              title: "shell · Inspect Egress Allowlist",
              code: `fdbase ext inspect kb-wiki-ops --egress
fdbase ext enable kb-wiki-ops`,
            },
          },
        ],
        cta: { label: "浏览全部签名扩展", href: "/extensions" },
      },
      {
        id: "fitout",
        num: "03",
        duration: "2 min",
        navTitle: "应用行业精装包",
        title: "安装行业精装包并保护 L5 租户定制",
        summary:
          "以 ontology-trade-starter 为例：先 dry-run 预览变更，再应用精装包；你的 L5 自建字段与审批规则在升级与回滚中始终独立保留。",
        steps: [
          {
            title: "先运行 Dry-Run 预览变更计划",
            body: "在真正写入工作空间前，通过 RFC 7396 叠加引擎预览即将新增的对象、字段与视图。",
            codeBlock: {
              title: "shell · Dry-Run Fit-Out Plan",
              code: `fdbase fitout plan ontology-trade-starter`,
            },
          },
          {
            title: "应用精装包、保留 L5 Overlay 与一键回滚",
            body: "所有租户自定义字段位于 Base <- Fit-Out <- Tenant Overlay 最顶层，后续升级或回滚精装包绝不会覆盖客户定制。",
            codeBlock: {
              title: "shell · Apply & Rollback",
              code: `# Apply verified Gold Fit-Out pack
fdbase fitout apply ontology-trade-starter

# Upgrade later — L5 custom fields & rules stay intact
fdbase fitout apply ontology-trade-starter --upgrade

# Instant atomic rollback if needed
fdbase fitout rollback ontology-trade-starter`,
            },
          },
        ],
        cta: { label: "在沙盒模拟 L5 升级与回滚", href: "/playground" },
      },
      {
        id: "clients",
        num: "04",
        duration: "2 min",
        navTitle: "连接桌面与移动端",
        title: "配对 NSH 原生桌面端与纯原生 iOS / Android 客户端",
        summary:
          "桌面端采用原生 Rust GPUI 架构（NSH，进程内零 IPC 嵌入 edge-core 与便携 PG17）；移动端为纯原生 Swift 6（iOS）与 Kotlin 2（Android），启动时自动协商 /api/v1/capabilities 与 SPKI 证书固定。",
        steps: [
          {
            title: "确认服务器能力发现端点与 TLS SPKI 指纹",
            body: "所有客户端在连接私有服务器前，都会校验 /api/v1/capabilities 返回的协议版本与证书 SPKI 摘要。",
            codeBlock: {
              title: "shell · Verify Capabilities & SPKI Pin",
              code: `# 1. Confirm server capabilities discovery endpoint
curl -fsS https://fdbase.your-company.com/api/v1/capabilities

# 2. Compute TLS SPKI SHA-256 pin for native mobile pinning
openssl s_client -servername fdbase.your-company.com \\
  -connect fdbase.your-company.com:443 </dev/null 2>/dev/null \\
  | openssl x509 -pubkey -noout \\
  | openssl pkey -pubin -outform der \\
  | openssl dgst -sha256 -binary | base64`,
            },
          },
          {
            title: "完成桌面端与移动端配对",
            body: "在 macOS / Windows / Linux 桌面客户端或 Android / iOS 原生应用中输入你的私有服务器地址，扫码或通过 SSO 登录即可接入实时审批与 AI 助手。",
          },
        ],
        cta: { label: "前往下载桌面与移动端", href: "/download" },
      },
      {
        id: "build-pkg",
        num: "05",
        duration: "3 min",
        navTitle: "开发与签名 .fdbpkg",
        title: "基于纯 Rust fdbase-plugin-sdk 构建并签名 .fdbpkg",
        summary:
          "使用官方纯 Rust Wire v2 SDK（fdbase-plugin-sdk）开发边车插件或声明式行业模板，跑通 Rust fdbase-conformance 与 Ed25519 签名，通过 PR 提交至 fdbase/fdbase（plugins/ 目录）。",
        steps: [
          {
            title: "引入 fdbase-plugin-sdk 并打包确定性归档",
            body: "在 Cargo.toml 中引入 fdbase-plugin-sdk，并在 fdbase-extension.json（fdbase.ext/v2）中显式声明 egressDomains 与权限范围。",
            codeBlock: {
              title: "shell · Scaffold & Pack (Rust Wire v2)",
              code: `cargo add fdbase-plugin-sdk
fdbase pkg build --manifest ./fdbase-extension.json --out ./dist/my-ext-0.1.0.fdbpkg`,
            },
          },
          {
            title: "运行合规测试、Ed25519 签名并提 PR",
            body: "通过 Rust fdbase-conformance 门禁与本地 Ed25519 签名后，将条目与校验和提交至 github.com/fdbase/fdbase（plugins/ 目录）。",
            codeBlock: {
              title: "shell · Conformance & Ed25519 Sign",
              code: `fdbase-conformance verify ./dist/my-ext-0.1.0.fdbpkg --strict-egress
fdbase pkg sign ./dist/my-ext-0.1.0.fdbpkg --key ./publisher-ed25519.key
# Open a Pull Request to https://github.com/fdbase/fdbase (plugins/registry/)`,
            },
          },
        ],
        cta: { label: "探索 FDE 生态与实战营", href: "/fde" },
      },
    ],
    refSection: {
      eyebrow: "GitHub 深度参考索引",
      heading: "直接阅读上游权威架构与协议文档",
      subtitle: "以下文档与代码仓库保持单一真源同步，适合架构评审与二次集成开发。",
      docs: [
        {
          file: "docs/README.md",
          href: `${GITHUB_DOCS_BASE}/docs/README.md`,
          title: "系统文档总览与架构索引",
          detail: "L0–L4 分层上下文路由、核心微核边界、部署拓扑与工程约束总纲。",
        },
        {
          file: "docs/adr/0002-unified-workspace-and-plugin-constitution.md",
          href: `${GITHUB_DOCS_BASE}/docs/adr/0002-unified-workspace-and-plugin-constitution.md`,
          title: "插件宪法与统一扩展架构 (ADR-0002)",
          detail: "5 能力槽 × 5 载体、G0–G3 自由度、出网白名单强制执行与 Wire v2 fdbase-plugin-sdk 接口。",
        },
        {
          file: "docs/adr/0005-unified-knowledge-workspace-and-resource-plugins.md",
          href: `${GITHUB_DOCS_BASE}/docs/adr/0005-unified-knowledge-workspace-and-resource-plugins.md`,
          title: "统一知识工作区与资源插件标准 (ADR-0005)",
          detail: "声明式组合包、空间级插件开关与 L5 租户主权保护规则。",
        },
        {
          file: "docs/design/visual-language.md",
          href: `${GITHUB_DOCS_BASE}/docs/design/visual-language.md`,
          title: "前端设计与 Tone UI 视觉规范",
          detail: "高克制信息层级、可访问性基线、浅深双色与微动效标准。",
        },
        {
          file: "docs/WORKFLOW_EVOLUTION.md",
          href: `${GITHUB_DOCS_BASE}/docs/WORKFLOW_EVOLUTION.md`,
          title: "工作流演进与发布门禁体系",
          detail: "Worktree 隔离开发、阶段分轨 CI、签名发布与确定性验证闭环。",
        },
        {
          file: "docs/openapi.json",
          href: `${GITHUB_DOCS_BASE}/docs/openapi.json`,
          title: "OpenAPI 3.1 机器可读契约",
          detail: "完整 REST / Capabilities 端点定义，适用于原生端与第三方集成。",
        },
      ],
    },
  },
  en: {
    eyebrow: "Quickstart Hub",
    title: "Up and running in 5 practical guides",
    subtitle:
      "Go from zero to a self-hosted server, signed connectors, industry Fit-Out packs, native desktop/mobile pairing, and custom .fdbpkg signing — without getting lost in raw GitHub Markdown.",
    registryCountSuffix: "signed packages ready",
    guideListAriaLabel: "Quickstart guide navigation",
    copyLabel: "Copy",
    copiedLabel: "Copied",
    copyFailedLabel: "Failed",
    prevGuide: "Previous",
    nextGuide: "Next",
    profilesTitle: "Three progressive FDBASE_PROFILE tiers",
    profiles: [
      { name: "base", scope: "Minimal core: PG17 + spaces + core AI assistant (low footprint)" },
      { name: "fde", scope: "Delivery tier: adds Open Enterprise Ontology, OSP/PSP & HITL approvals" },
      { name: "workspace", scope: "Full workbench: views, AI meeting sync, workflows & all clients" },
    ],
    connectorsBoxTitle: "Verified declarative templates & zero-egress boundary",
    egressLabel: "Declared egress",
    fitoutBoxTitle: "Live registry Fit-Out package metadata",
    inspectPackLabel: "Inspect package",
    guides: [
      {
        id: "self-host",
        num: "01",
        duration: "1 min",
        navTitle: "60-Second Self-Host",
        title: "Launch a private FDBase server in 60 seconds",
        summary:
          "Boot the stack with Docker Compose, pick a progressive FDBASE_PROFILE, and complete first-run setup at /setup.",
        steps: [
          {
            title: "Clone and launch with Docker Compose",
            body: "Copy .env.example, set a strong POSTGRES_PASSWORD and FDBASE_PUBLIC_URL, and start the stack with deploy/workspace/docker-compose.yml (or deploy/personal/docker-compose.yml).",
            codeBlock: {
              title: "shell · Docker Compose",
              code: `git clone https://github.com/fdbase/fdbase.git && cd fdbase
cp .env.example .env
# Generate POSTGRES_PASSWORD and set FDBASE_PUBLIC_URL in .env
docker compose -f deploy/workspace/docker-compose.yml up -d`,
            },
          },
          {
            title: "Check health and finish /setup",
            body: "Verify the container is healthy, then open http://localhost:8080/setup to create your admin account and first workspace.",
            codeBlock: {
              title: "shell · Health & First-Run Setup",
              code: `docker compose -f deploy/workspace/docker-compose.yml ps
curl -fsS http://localhost:8080/healthz
# Open http://localhost:8080/setup in your browser`,
            },
          },
        ],
        cta: { label: "See Linux systemd & Kubernetes Helm options", href: "/download" },
      },
      {
        id: "connector",
        num: "02",
        duration: "2 min",
        navTitle: "Templates & MCP",
        title: "Install Declarative Templates & MCP / Wire v2 Extensions",
        summary:
          "Install official zero-code templates and Tone UI themes via fdbase ext install (strictly zero egress by default). Per ADR-0002 & DECISIONS #21, connect external doc sources, heavy parsers, or 3rd-party SaaS channels like Feishu, WeCom, or Email via standard MCP, SKILL.md, or community Wire v2 plugins.",
        steps: [
          {
            title: "Install official signed templates and themes",
            body: "The CLI verifies dual-layer Ed25519 signatures on registry/index.json and checks each artifact SHA-256 checksum automatically.",
            codeBlock: {
              title: "shell · Install Official Declarative Templates & Themes",
              code: `# Install zero-code declarative templates & OKLCH themes
fdbase ext install crm-pipeline
fdbase ext install kb-wiki-ops
fdbase ext install tone-slate-pro`,
            },
          },
          {
            title: "Inspect egress allowlist and enable",
            body: "Every external extension is restricted at runtime to the egressDomains declared in fdbase-extension.json (all official templates & themes declare zero egress).",
            codeBlock: {
              title: "shell · Inspect Egress Allowlist",
              code: `fdbase ext inspect kb-wiki-ops --egress
fdbase ext enable kb-wiki-ops`,
            },
          },
        ],
        cta: { label: "Browse all signed extensions", href: "/extensions" },
      },
      {
        id: "fitout",
        num: "03",
        duration: "2 min",
        navTitle: "Apply Industry Fit-Out",
        title: "Plan, apply, and roll back a Fit-Out pack safely",
        summary:
          "Using ontology-trade-starter: preview changes with dry-run plan, install, and upgrade while preserving L5 tenant overlays intact.",
        steps: [
          {
            title: "Preview with dry-run plan",
            body: "Inspect every entity, field, and policy diff computed by the RFC 7396 merge engine before modifying your workspace.",
            codeBlock: {
              title: "shell · Dry-Run Fit-Out Plan",
              code: `fdbase fitout plan ontology-trade-starter`,
            },
          },
          {
            title: "Install, preserve L5 overlay, or roll back",
            body: "Custom fields and approval rules live in the top Tenant Overlay layer (Base <- Fit-Out <- Tenant Overlay), so upgrades and rollbacks never overwrite your changes.",
            codeBlock: {
              title: "shell · Apply & Rollback",
              code: `# Apply verified Gold Fit-Out pack
fdbase fitout apply ontology-trade-starter

# Upgrade later — L5 custom fields & rules stay intact
fdbase fitout apply ontology-trade-starter --upgrade

# Instant atomic rollback if needed
fdbase fitout rollback ontology-trade-starter`,
            },
          },
        ],
        cta: { label: "Simulate L5 Upgrade in Playground", href: "/playground" },
      },
      {
        id: "clients",
        num: "04",
        duration: "2 min",
        navTitle: "Desktop & Mobile",
        title: "Pair NSH Native Desktop and pure-native iOS / Android apps",
        summary:
          "Connect the native Rust GPUI desktop app (NSH, embedding edge-core and portable PG17 in-process with zero IPC) and pure-native Swift 6 (iOS) / Kotlin 2 (Android) mobile apps via /api/v1/capabilities and TLS SPKI pinning.",
        steps: [
          {
            title: "Verify /api/v1/capabilities and compute SPKI pin",
            body: "Native clients negotiate feature support from /api/v1/capabilities and optionally pin your server's TLS SPKI SHA-256 fingerprint.",
            codeBlock: {
              title: "shell · Capabilities & SPKI Pinning",
              code: `# 1. Confirm server capabilities discovery endpoint
curl -fsS https://fdbase.your-company.com/api/v1/capabilities

# 2. Compute TLS SPKI SHA-256 pin for native mobile pinning
openssl s_client -servername fdbase.your-company.com \\
  -connect fdbase.your-company.com:443 </dev/null 2>/dev/null \\
  | openssl x509 -pubkey -noout \\
  | openssl pkey -pubin -outform der \\
  | openssl dgst -sha256 -binary | base64`,
            },
          },
          {
            title: "Sign in from Desktop or Native Mobile",
            body: "Open the macOS, Windows, or Linux desktop app — or the pure-native Android/iOS client — enter your server URL, and pair via QR code or enterprise SSO.",
          },
        ],
        cta: { label: "Download Desktop & Mobile", href: "/download" },
      },
      {
        id: "build-pkg",
        num: "05",
        duration: "3 min",
        navTitle: "Build & Sign .fdbpkg",
        title: "Build, verify, and sign your own .fdbpkg (Rust Wire v2)",
        summary:
          "Build pure-Rust sidecar plugins with fdbase-plugin-sdk or declarative templates, validate via Rust fdbase-conformance, sign with Ed25519, and submit a PR to fdbase/fdbase (plugins/).",
        steps: [
          {
            title: "Add fdbase-plugin-sdk and build a deterministic archive",
            body: "Declare fdbase.ext/v2 metadata, permissions, and explicit egressDomains in fdbase-extension.json, then package into a deterministic .fdbpkg archive.",
            codeBlock: {
              title: "shell · Scaffold & Pack (Rust Wire v2)",
              code: `cargo add fdbase-plugin-sdk
fdbase pkg build --manifest ./fdbase-extension.json --out ./dist/my-ext-0.1.0.fdbpkg`,
            },
          },
          {
            title: "Run fdbase-conformance, sign, and open a registry PR",
            body: "Verify conformance gates, sign with your Ed25519 key, and submit your entry PR to github.com/fdbase/fdbase (plugins/).",
            codeBlock: {
              title: "shell · Conformance & Ed25519 Sign",
              code: `fdbase-conformance verify ./dist/my-ext-0.1.0.fdbpkg --strict-egress
fdbase pkg sign ./dist/my-ext-0.1.0.fdbpkg --key ./publisher-ed25519.key
# Open a Pull Request to https://github.com/fdbase/fdbase (plugins/registry/)`,
            },
          },
        ],
        cta: { label: "Explore FDE Ecosystem Hub", href: "/fde" },
      },
    ],
    refSection: {
      eyebrow: "Deep Reference on GitHub",
      heading: "Authoritative upstream specs & API contracts",
      subtitle:
        "Canonical architecture documents maintained directly inside github.com/fdbase/fdbase.",
      docs: [
        {
          file: "docs/README.md",
          href: `${GITHUB_DOCS_BASE}/docs/README.md`,
          title: "Documentation Index & Architecture Map",
          detail: "L0–L4 layered context routing, microkernel boundaries, and deployment topologies.",
        },
        {
          file: "docs/adr/0002-unified-workspace-and-plugin-constitution.md",
          href: `${GITHUB_DOCS_BASE}/docs/adr/0002-unified-workspace-and-plugin-constitution.md`,
          title: "Plugin Constitution & Unified Runtime (ADR-0002)",
          detail: "Five capability slots, G0–G3 tiers, enforced egressDomains, and Wire v2 fdbase-plugin-sdk.",
        },
        {
          file: "docs/adr/0005-unified-knowledge-workspace-and-resource-plugins.md",
          href: `${GITHUB_DOCS_BASE}/docs/adr/0005-unified-knowledge-workspace-and-resource-plugins.md`,
          title: "Unified Knowledge Workspace & Resource Plugins (ADR-0005)",
          detail: "Declarative presets, per-space plugin toggles, and L5 tenant overlay preservation.",
        },
        {
          file: "docs/design/visual-language.md",
          href: `${GITHUB_DOCS_BASE}/docs/design/visual-language.md`,
          title: "Frontend Design & Tone UI Visual Language",
          detail: "Visual hierarchy, accessibility guardrails, light/dark parity, and motion tokens.",
        },
        {
          file: "docs/WORKFLOW_EVOLUTION.md",
          href: `${GITHUB_DOCS_BASE}/docs/WORKFLOW_EVOLUTION.md`,
          title: "Workflow Evolution & Release Gates",
          detail: "Isolated worktree workflow, staged CI verification, and signed release governance.",
        },
        {
          file: "docs/openapi.json",
          href: `${GITHUB_DOCS_BASE}/docs/openapi.json`,
          title: "OpenAPI 3.1 Specification",
          detail: "Machine-readable REST and /api/v1/capabilities contract for clients and integrations.",
        },
      ],
    },
  },
};

function GuideIcon({ id }: { id: GuideId }) {
  const cls = "h-4 w-4 shrink-0";
  switch (id) {
    case "self-host":
      return <Server className={cls} strokeWidth={1.6} />;
    case "connector":
      return <Plug className={cls} strokeWidth={1.6} />;
    case "fitout":
      return <Layers className={cls} strokeWidth={1.6} />;
    case "clients":
      return <Smartphone className={cls} strokeWidth={1.6} />;
    case "build-pkg":
      return <Package className={cls} strokeWidth={1.6} />;
  }
}

function getEntryDisplayName(entry: RegistryEntry, locale: Locale): string {
  return locale === "zh" ? entry.name["zh-CN"] : entry.name.en;
}

function getSingleArtifactSize(entry: RegistryEntry): number | null {
  const fdbpkg = entry.artifacts?.fdbpkg;
  if (!fdbpkg) return null;
  if ("sizeBytes" in fdbpkg && typeof fdbpkg.sizeBytes === "number") {
    return fdbpkg.sizeBytes;
  }
  return null;
}

export function DocsPage({ locale, entries, onNavigate }: DocsPageProps) {
  const t = DOCS_COPY[locale];
  const [activeId, setActiveId] = useState<GuideId>("self-host");
  const [direction, setDirection] = useState<number>(1);

  const activeIndex = Math.max(
    0,
    t.guides.findIndex((g) => g.id === activeId),
  );
  const currentGuide = t.guides[activeIndex] ?? t.guides[0];
  const prevGuide = activeIndex > 0 ? t.guides[activeIndex - 1] : null;
  const nextGuide = activeIndex < t.guides.length - 1 ? t.guides[activeIndex + 1] : null;

  const featuredConnectors = useMemo(() => {
    const slugs = ["crm-pipeline", "kb-wiki-ops", "finance-approval"];
    return slugs
      .map((slug) => entries.find((e) => e.slug === slug))
      .filter((item): item is RegistryEntry => item !== undefined);
  }, [entries]);

  const tradeStarterEntry = useMemo(
    () => entries.find((e) => e.slug === "crm-pipeline"),
    [entries],
  );

  const selectGuide = (nextId: GuideId) => {
    const nextIndex = t.guides.findIndex((g) => g.id === nextId);
    if (nextIndex >= 0 && nextIndex !== activeIndex) {
      setDirection(nextIndex > activeIndex ? 1 : -1);
    }
    setActiveId(nextId);
  };

  const handleNavKeyDown = (e: KeyboardEvent<HTMLButtonElement>, idx: number) => {
    if (e.key === "ArrowDown" || e.key === "ArrowRight") {
      e.preventDefault();
      const next = t.guides[(idx + 1) % t.guides.length];
      if (next) selectGuide(next.id);
    } else if (e.key === "ArrowUp" || e.key === "ArrowLeft") {
      e.preventDefault();
      const prev = t.guides[(idx - 1 + t.guides.length) % t.guides.length];
      if (prev) selectGuide(prev.id);
    }
  };

  return (
    <div className="pb-20 sm:pb-24">
      {/* Header */}
      <section className={`${CONTAINER} pt-10 pb-8 sm:pt-14 sm:pb-10`}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-[12.5px] font-medium tracking-[0.02em] text-[var(--tone-ink-muted)]">
            {t.eyebrow}
          </p>
          <a
            href="/extensions"
            onClick={(e) => handleInternalLinkClick(e, "/extensions", onNavigate)}
            className="tone-focus tone-link-transition tone-tabular inline-flex items-center gap-1.5 rounded-[var(--tone-radius-pill)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-3 py-1 font-mono text-[12px] text-[var(--tone-ink-secondary)] hover:border-[var(--tone-border-strong)] hover:text-[var(--tone-ink)]"
          >
            <span>
              {entries.length} {t.registryCountSuffix}
            </span>
            <ArrowRight className="h-3 w-3" strokeWidth={1.7} />
          </a>
        </div>

        <h1 className="mt-2.5 text-[clamp(1.9rem,3.6vw,2.75rem)] leading-[1.15] font-semibold text-[var(--tone-ink)]">
          {t.title}
        </h1>
        <p className="mt-3 max-w-[68ch] text-[15.5px] leading-[1.7] text-[var(--tone-ink-secondary)]">
          {t.subtitle}
        </p>
      </section>

      {/* Main Sidebar + Content Pane */}
      <section className={`${CONTAINER} pb-14 sm:pb-16`}>
        <div className="grid gap-6 border-t border-[var(--tone-border-subtle)] pt-8 lg:grid-cols-[312px_minmax(0,1fr)] lg:gap-8">
          {/* Left Guide Selector (stacked on mobile -> zero horizontal overflow) */}
          <nav
            role="tablist"
            aria-label={t.guideListAriaLabel}
            aria-orientation="vertical"
            className="flex min-w-0 flex-col gap-1 lg:sticky lg:top-20 lg:self-start"
          >
            {t.guides.map((guide, idx) => {
              const active = guide.id === currentGuide.id;
              return (
                <button
                  key={guide.id}
                  id={`docs-tab-${guide.id}`}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  aria-controls="docs-panel"
                  tabIndex={active ? 0 : -1}
                  onClick={() => selectGuide(guide.id)}
                  onKeyDown={(e) => handleNavKeyDown(e, idx)}
                  className={`tone-focus tone-color-transition tone-touch-target flex w-full min-w-0 cursor-pointer items-center justify-between gap-2 rounded-[var(--tone-radius-md)] border px-3 py-2.5 text-left ${
                    active
                      ? "border-[var(--tone-border-strong)] bg-[var(--tone-bg-surface)] text-[var(--tone-ink)] shadow-[var(--tone-shadow-xs)]"
                      : "border-transparent bg-transparent text-[var(--tone-ink-secondary)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
                  }`}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <span className="tone-tabular shrink-0 font-mono text-[12px] text-[var(--tone-ink-faint)]">
                      {guide.num}
                    </span>
                    <GuideIcon id={guide.id} />
                    <span
                      className={`text-[13.5px] leading-[1.35] ${active ? "font-semibold" : "font-medium"}`}
                    >
                      {guide.navTitle}
                    </span>
                  </span>
                  <span className="tone-tabular shrink-0 font-mono text-[12px] text-[var(--tone-ink-faint)]">
                    {guide.duration}
                  </span>
                </button>
              );
            })}
          </nav>

          {/* Right Guide Content Pane */}
          <div
            id="docs-panel"
            role="tabpanel"
            aria-labelledby={`docs-tab-${currentGuide.id}`}
            className="min-w-0"
          >
            <ToneTransitionPanel activeKey={currentGuide.id} direction={direction}>
              <article className="space-y-6">
                <header className="border-b border-[var(--tone-border-subtle)] pb-5">
                  <div className="flex flex-wrap items-center gap-2.5">
                    <span className="tone-tabular rounded-[var(--tone-radius-pill)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-2.5 py-0.5 font-mono text-[12px] font-medium text-[var(--tone-ink)]">
                      {currentGuide.num} / 05
                    </span>
                    <span className="tone-tabular font-mono text-[12px] text-[var(--tone-ink-muted)]">
                      {currentGuide.duration}
                    </span>
                  </div>
                  <h2 className="mt-2.5 text-[22px] leading-[1.28] font-semibold text-[var(--tone-ink)] sm:text-[24px]">
                    {currentGuide.title}
                  </h2>
                  <p className="mt-2 text-[14.5px] leading-[1.7] text-[var(--tone-ink-secondary)]">
                    {currentGuide.summary}
                  </p>
                </header>

                {/* Numbered Guide Steps */}
                <div className="space-y-7">
                  {currentGuide.steps.map((step, stepIdx) => (
                    <div key={step.title} className="space-y-3">
                      <div className="flex items-baseline gap-2.5">
                        <span className="tone-tabular font-mono text-[12.5px] font-semibold text-[var(--tone-ink-muted)]">
                          {stepIdx + 1}.
                        </span>
                        <h3 className="text-[16px] leading-[1.35] font-semibold text-[var(--tone-ink)]">
                          {step.title}
                        </h3>
                      </div>
                      <p className="text-[14px] leading-[1.7] text-[var(--tone-ink-secondary)]">
                        {step.body}
                      </p>

                      {step.codeBlock && (
                        <div className="overflow-hidden rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)]">
                          <div className="flex items-center justify-between gap-3 border-b border-[var(--tone-border-subtle)] bg-[var(--tone-bg-surface)] px-4 py-2">
                            <span className="truncate font-mono text-[12px] text-[var(--tone-ink-muted)]">
                              {step.codeBlock.title}
                            </span>
                            <ToneCopyButton
                              value={step.codeBlock.code}
                              label={t.copyLabel}
                              copiedLabel={t.copiedLabel}
                              failedLabel={t.copyFailedLabel}
                              variant="secondary"
                              size="xs"
                              locale={locale}
                            />
                          </div>
                          <pre className="overflow-x-auto px-4 py-3.5 font-mono text-[13px] leading-[1.72] text-[var(--tone-ink)]">
                            <code>{step.codeBlock.code}</code>
                          </pre>
                        </div>
                      )}
                    </div>
                  ))}
                </div>

                {/* Contextual Enrichment per Guide (flat hairline bands, zero card-in-card) */}
                {currentGuide.id === "self-host" && (
                  <div className="border-t border-[var(--tone-border-subtle)] pt-5">
                    <h3 className="text-[14px] font-semibold text-[var(--tone-ink)]">
                      {t.profilesTitle}
                    </h3>
                    <dl className="mt-3 divide-y divide-[var(--tone-border-subtle)] border-y border-[var(--tone-border-subtle)]">
                      {t.profiles.map((prof) => (
                        <div
                          key={prof.name}
                          className="flex flex-col gap-1 py-2.5 sm:flex-row sm:items-baseline sm:gap-5"
                        >
                          <dt className="shrink-0 font-mono text-[13px] font-semibold text-[var(--tone-ink)] sm:w-[110px]">
                            {prof.name}
                          </dt>
                          <dd className="text-[13.5px] leading-[1.6] text-[var(--tone-ink-secondary)]">
                            {prof.scope}
                          </dd>
                        </div>
                      ))}
                    </dl>
                  </div>
                )}

                {currentGuide.id === "connector" && featuredConnectors.length > 0 && (
                  <div className="border-t border-[var(--tone-border-subtle)] pt-5">
                    <h3 className="text-[14px] font-semibold text-[var(--tone-ink)]">
                      {t.connectorsBoxTitle}
                    </h3>
                    <ul className="mt-3 divide-y divide-[var(--tone-border-subtle)] border-y border-[var(--tone-border-subtle)]">
                      {featuredConnectors.map((entry) => (
                        <li
                          key={entry.slug}
                          className="flex flex-col justify-between gap-2 py-3 sm:flex-row sm:items-center"
                        >
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-2">
                              <a
                                href={`/extensions/${entry.slug}`}
                                onClick={(e) =>
                                  handleInternalLinkClick(
                                    e,
                                    `/extensions/${entry.slug}`,
                                    onNavigate,
                                  )
                                }
                                className="tone-focus tone-link-transition rounded-[var(--tone-radius-sm)] text-[14px] font-semibold text-[var(--tone-ink)] hover:text-[var(--tone-accent-ink)]"
                              >
                                {getEntryDisplayName(entry, locale)}
                              </a>
                              <span className="tone-tabular font-mono text-[12px] text-[var(--tone-ink-muted)]">
                                v{entry.version}
                              </span>
                            </div>
                            {entry.egressDomains && entry.egressDomains.length > 0 && (
                              <p className="mt-0.5 font-mono text-[12px] text-[var(--tone-ink-muted)]">
                                {t.egressLabel}: {entry.egressDomains.join(", ")}
                              </p>
                            )}
                          </div>
                          <a
                            href={`/extensions/${entry.slug}`}
                            onClick={(e) =>
                              handleInternalLinkClick(e, `/extensions/${entry.slug}`, onNavigate)
                            }
                            className="tone-focus tone-link-transition inline-flex shrink-0 items-center gap-1 rounded-[var(--tone-radius-sm)] text-[13px] font-medium text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]"
                          >
                            <span>{t.inspectPackLabel}</span>
                            <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.6} />
                          </a>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {currentGuide.id === "fitout" && tradeStarterEntry && (
                  <div className="border-t border-[var(--tone-border-subtle)] pt-5">
                    <h3 className="text-[14px] font-semibold text-[var(--tone-ink)]">
                      {t.fitoutBoxTitle}
                    </h3>
                    <div className="mt-3 flex flex-wrap items-center justify-between gap-3 border-y border-[var(--tone-border-subtle)] py-3">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-[14px] font-semibold text-[var(--tone-ink)]">
                            {getEntryDisplayName(tradeStarterEntry, locale)}
                          </span>
                          <span className="tone-tabular font-mono text-[12px] text-[var(--tone-ink-muted)]">
                            {tradeStarterEntry.slug} · v{tradeStarterEntry.version}
                            {getSingleArtifactSize(tradeStarterEntry) !== null
                              ? ` · ${formatBytes(getSingleArtifactSize(tradeStarterEntry) as number)}`
                              : ""}
                          </span>
                        </div>
                      </div>
                      <a
                        href={`/extensions/${tradeStarterEntry.slug}`}
                        onClick={(e) =>
                          handleInternalLinkClick(
                            e,
                            `/extensions/${tradeStarterEntry.slug}`,
                            onNavigate,
                          )
                        }
                        className="tone-focus tone-link-transition inline-flex shrink-0 items-center gap-1 rounded-[var(--tone-radius-sm)] text-[13.5px] font-medium text-[var(--tone-ink)] hover:text-[var(--tone-accent-ink)]"
                      >
                        <span>{t.inspectPackLabel}</span>
                        <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.6} />
                      </a>
                    </div>
                  </div>
                )}

                {/* Guide Footer Actions & Sequential Stepper */}
                <footer className="flex flex-wrap items-center justify-between gap-4 border-t border-[var(--tone-border-subtle)] pt-5">
                  <div>
                    {currentGuide.cta &&
                      (currentGuide.cta.external ? (
                        <ToneButton
                          variant="secondary"
                          size="sm"
                          render={
                            <a href={currentGuide.cta.href} target="_blank" rel="noopener noreferrer" />
                          }
                        >
                          <span>{currentGuide.cta.label}</span>
                          <ArrowUpRight className="h-3.5 w-3.5" strokeWidth={1.6} />
                        </ToneButton>
                      ) : (
                        <ToneButton
                          variant="secondary"
                          size="sm"
                          render={
                            <a
                              href={currentGuide.cta.href}
                              onClick={(e) =>
                                handleInternalLinkClick(e, currentGuide.cta!.href, onNavigate)
                              }
                            />
                          }
                        >
                          <span>{currentGuide.cta.label}</span>
                          <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.6} />
                        </ToneButton>
                      ))}
                  </div>

                  <div className="flex items-center gap-2">
                    {prevGuide && (
                      <ToneButton
                        variant="ghost"
                        size="sm"
                        onClick={() => selectGuide(prevGuide.id)}
                      >
                        <ArrowLeft className="h-3.5 w-3.5" strokeWidth={1.6} />
                        <span>{t.prevGuide}</span>
                      </ToneButton>
                    )}
                    {nextGuide && (
                      <ToneButton
                        variant="primary"
                        size="sm"
                        onClick={() => selectGuide(nextGuide.id)}
                      >
                        <span>
                          {t.nextGuide}: {nextGuide.navTitle}
                        </span>
                        <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.6} />
                      </ToneButton>
                    )}
                  </div>
                </footer>
              </article>
            </ToneTransitionPanel>
          </div>
        </div>
      </section>

      {/* Deep Reference Index on GitHub */}
      <section className={`${CONTAINER}`}>
        <div className="border-t border-[var(--tone-border)] pt-10 sm:pt-12">
          <div className="flex items-center gap-2 text-[12.5px] font-medium text-[var(--tone-ink-muted)]">
            <BookMarked aria-hidden="true" className="h-4 w-4" strokeWidth={1.6} />
            <span>{t.refSection.eyebrow}</span>
          </div>
          <h2 className="mt-1.5 text-[21px] leading-[1.28] font-semibold text-[var(--tone-ink)]">
            {t.refSection.heading}
          </h2>
          <p className="mt-2 max-w-[66ch] text-[14.5px] leading-[1.68] text-[var(--tone-ink-secondary)]">
            {t.refSection.subtitle}
          </p>

          <div className="mt-6 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {t.refSection.docs.map((doc) => (
              <a
                key={doc.file}
                href={doc.href}
                target="_blank"
                rel="noopener noreferrer"
                className="tone-card tone-pressable tone-press-card tone-focus group flex min-w-0 flex-col justify-between gap-3 p-5 hover:border-[var(--tone-border-strong)]"
              >
                <div className="min-w-0">
                  <div className="flex min-w-0 items-center justify-between gap-2">
                    <span className="inline-flex min-w-0 flex-1 items-center gap-1.5 font-mono text-[12px] text-[var(--tone-ink-muted)]">
                      <FileCode2 aria-hidden="true" className="h-3.5 w-3.5 shrink-0" strokeWidth={1.6} />
                      <span className="min-w-0 truncate">{doc.file}</span>
                    </span>
                    <ArrowUpRight
                      aria-hidden="true"
                      className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)] group-hover:text-[var(--tone-ink)]"
                      strokeWidth={1.6}
                    />
                  </div>
                  <h3 className="mt-2.5 text-[15.5px] leading-[1.32] font-semibold text-[var(--tone-ink)]">
                    {doc.title}
                  </h3>
                  <p className="mt-1.5 text-[13.5px] leading-[1.62] text-[var(--tone-ink-secondary)]">
                    {doc.detail}
                  </p>
                </div>
              </a>
            ))}
          </div>
        </div>
      </section>
    </div>
  );
}
