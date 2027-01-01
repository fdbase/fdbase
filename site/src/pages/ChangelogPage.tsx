import { ArrowRight, ArrowUpRight, Radio, Rss, ShieldCheck } from "lucide-react";
import { type MouseEvent, useEffect, useState } from "react";
import type { Locale } from "../content";
import { BUILD_SOFTWARE_VERSION, CORE_PLUGINS, REGISTRY_SNAPSHOT } from "../data/registry";
import { ToneButton } from "../tone";

export interface ChangelogPageProps {
  locale: Locale;
  onNavigate: (path: string) => void;
}

const CONTAINER = "mx-auto w-full max-w-[1040px] px-5 sm:px-8";
const MANIFEST_URL = "https://fdbase.com/releases/manifest.json";
const RELEASES_ATOM_URL = "https://fdbase.com/releases/atom.xml";
const SECURITY_ATOM_URL = "https://fdbase.com/releases/security-atom.xml";
const GITHUB_RELEASES_URL = "https://github.com/fdbase/fdbase/releases";
const TOTAL_PACKAGES = REGISTRY_SNAPSHOT.entries.length;
const CORE_PLUGIN_COUNT = CORE_PLUGINS.length;
const PLUGIN_COUNT = REGISTRY_SNAPSHOT.entries.filter((entry) => entry.species === "plugin").length;
const TEMPLATE_COUNT = REGISTRY_SNAPSHOT.entries.filter((entry) => entry.species === "template").length;
const THEME_COUNT = REGISTRY_SNAPSHOT.entries.filter((entry) => entry.species === "theme").length;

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

interface ManifestResponse {
  seq?: number;
  version?: string;
  published_at?: string;
  channels?: {
    stable?: {
      latest?: string;
      version?: string;
      published_at?: string;
    };
  };
  desktop?: {
    stable?: {
      version?: string;
    };
  };
}

interface LiveFeedInfo {
  version: string;
  seq?: number;
}

interface MilestoneLink {
  label: string;
  href: string;
  external?: boolean;
}

interface ChangelogMilestone {
  version: string;
  date: string;
  tag: string;
  title: string;
  summary: string;
  highlights: ReadonlyArray<{ scope: string; detail: string }>;
  links: ReadonlyArray<MilestoneLink>;
}

interface ChangelogCopy {
  eyebrow: string;
  title: string;
  subtitle: string;
  liveFeedLabel: string;
  liveSeqPrefix: string;
  liveManifestLink: string;
  feedsLabel: string;
  feeds: {
    releasesAtom: string;
    securityAtom: string;
    githubReleases: string;
    verifySecurity: string;
  };
  milestones: ReadonlyArray<ChangelogMilestone>;
  footerCta: {
    heading: string;
    download: string;
    docs: string;
  };
}

const CHANGELOG_COPY: Record<Locale, ChangelogCopy> = {
  zh: {
    eyebrow: "工程发布日志",
    title: "更新日志",
    subtitle: "记录 FDBase 核心架构演进、多仓签名生态与原生客户端里程碑。",
    liveFeedLabel: "实时稳定通道",
    liveSeqPrefix: "seq",
    liveManifestLink: "查看 manifest.json",
    feedsLabel: "订阅发布流",
    feeds: {
      releasesAtom: "版本更新 Atom",
      securityAtom: "安全公告 Atom",
      githubReleases: "GitHub Releases",
      verifySecurity: "签名校验方式",
    },
    milestones: [
      {
        version: `v${BUILD_SOFTWARE_VERSION}`,
        date: "2026-12-31",
        tag: "Latest",
        title: `纯 Rust 安全微核、${CORE_PLUGIN_COUNT} 项精简 Obsidian 式核心插件与 ${TOTAL_PACKAGES} 款精选生态`,
        summary:
          `聚焦单二进制 Rust 微核（Axum + SQLx + Tokio + Wasmtime），将内置核心插件精简收敛至 ${CORE_PLUGIN_COUNT} 项，搭配内置本地算力节点与 MemoryHub，并发布 ${TEMPLATE_COUNT} 套零代码模板、${THEME_COUNT} 套 OKLCH 主题与纯 Rust fdbase-plugin-sdk。`,
        highlights: [
          {
            scope: "fdbase/fdbase (Rust)",
            detail:
              `单二进制 Rust 安全微核落地，收敛至 ${CORE_PLUGIN_COUNT} 项精简 Obsidian 式核心插件（core.chat 至 core.calendar），原生支持 POST SSE 流式对话、内置 ZeroClaw 默认 Agent 与 ?since=<rev> 事件同步。`,
          },
          {
            scope: "fdbase/fdbase (plugins/)",
            detail:
              `发布 ${TOTAL_PACKAGES} 款 Ed25519 签名精选包（${TEMPLATE_COUNT} 套声明式模板 + ${THEME_COUNT} 套 OKLCH 主题）与纯 Rust Wire v2 fdbase-plugin-sdk 及插件脚手架。`,
          },
          {
            scope: "fdbase/site & CI",
            detail:
              `官网边缘 Worker 全面移除硬编码版本、动态同步发布清单与 ${TOTAL_PACKAGES} 款精选生态，并落地物理密钥隔离的 Cloudflare Build/Deploy 流水线。`,
          },
        ],
        links: [
          { label: `浏览 ${TOTAL_PACKAGES} 款精选扩展`, href: "/extensions" },
          { label: "下载桌面与移动端", href: "/download" },
          { label: "独立安全核验", href: "/security" },
        ],
      },
      {
        version: "v0.8.0",
        date: "2026-12-25",
        tag: "Milestone",
        title: `六合一纯 Rust 单仓架构、${TOTAL_PACKAGES}/${TOTAL_PACKAGES} 签名生态与新一代官网`,
        summary:
          `完成六合一纯 Rust Monorepo（github.com/fdbase/fdbase）统一收敛、${TOTAL_PACKAGES} 个官方签名包全量上线，并交付纯原生 Android / iOS 与瘦壳 Electron + Rust 桌面端。`,
        highlights: [
          {
            scope: "site/",
            detail:
              "新一代官网接入 Cloudflare Edge SEO 注入与 R2 发布网关，完整保留 /releases/* 与 /registry/* 路由不变式。",
          },
          {
            scope: "plugins/registry/",
            detail:
              `${TOTAL_PACKAGES} 个签名条目全量上线（${PLUGIN_COUNT} 个纯 Rust 插件 + ${TEMPLATE_COUNT} 套模板 + ${THEME_COUNT} 套官方主题），每包均附 SHA-256 与出网白名单。`,
          },
          {
            scope: "plugins/",
            detail:
              "发布纯 Apache-2.0 官方插件生态与确定性 .fdbpkg 归档，基于 Wire v2 JSON-RPC 2.0 协议与低权限沙箱运行。",
          },
          {
            scope: "apps/ios & apps/android",
            detail:
              "交付纯原生 Android（Kotlin 2 + Jetpack Compose，API 36）与 iOS（Swift 6 + SwiftUI）客户端，原生渲染 14+9 L1 Tone IR。",
          },
          {
            scope: "apps/desktop",
            detail:
              "极简 Electron 壳（< 3,000 LOC）配合 Rust edge/ 边端引擎（9.10 MiB），实现跨平台轻量部署。",
          },
          {
            scope: "生产质量收口",
            detail: "完成 12/12 生产缺陷清零，覆盖内核同步、审批状态机与多端界面一致性。",
          },
        ],
        links: [
          { label: `浏览 ${TOTAL_PACKAGES} 个签名扩展`, href: "/extensions" },
          { label: "下载桌面与移动端", href: "/download" },
          { label: "独立安全核验", href: "/security" },
        ],
      },
      {
        version: "v0.7.0",
        date: "2026-12-24",
        tag: "Architecture",
        title: "开放企业本体 (ADR-0004) 与四物种扩展体系 (ADR-0005)",
        summary:
          "确立 Semantic / Kinetic / Dynamic 三层开放企业本体与四物种扩展边界，将动态权限与最小交集检索护栏写入运行时底座。",
        highlights: [
          {
            scope: "开放企业本体",
            detail:
              "落地语义层（Semantic）、行为层（Kinetic）与动态状态层（Dynamic）三层本体建模，面向业务对象提供物化视图与可审计写回。",
          },
          {
            scope: "HITL 与 OSP/PSP",
            detail:
              "物化投影与不可绕过的 HITL 写回审批门禁打通；OSP/PSP 对象与属性级动态策略按角色实时裁剪敏感字段。",
          },
          {
            scope: "渐进式 Profile",
            detail:
              "引入 base / fde / workspace 三档部署配置，支持从极简个人内核平滑扩展到全功能企业工作台。",
          },
          {
            scope: "公共群检索守卫",
            detail:
              "公共 #channel 强制启用最小交集检索护栏（$caller_principals = ['space:<id>']），杜绝私有上下文在群聊中泄露。",
          },
        ],
        links: [
          { label: "在线体验沙盒", href: "/playground" },
          { label: "查看行业方案", href: "/solutions" },
        ],
      },
      {
        version: "v0.6.0",
        date: "2026-12-24",
        tag: "Core",
        title: "Layer 4 精装交付标准 (ADR-0003) 与 Layer 3 内核封板",
        summary:
          "发布确定性 .fdbpkg 归档规范与 RFC 7396 三层叠加引擎，确保租户 L5 定制永不被平台升级覆盖。",
        highlights: [
          {
            scope: ".fdbpkg 归档规范",
            detail:
              "定义可复现、可校验的确定性 .fdbpkg 打包标准，统一模板、本体、工作流与品牌主题交付介质。",
          },
          {
            scope: "RFC 7396 三层叠加",
            detail:
              "实现 Base <- Fit-Out <- Tenant Overlay 合并引擎，升级行业精装包时完整保留客户自建字段、规则与配色。",
          },
          {
            scope: "Layer 3 封板",
            detail:
              "cmd/fdbased 收敛至 362 行声明式装配壳，严格执行零跨模块 SQL 与零跨模块外键约束。",
          },
        ],
        links: [
          { label: "了解 FDE 精装交付", href: "/fde" },
          { label: "快速开始指南", href: "/docs" },
        ],
      },
      {
        version: "v0.5.0",
        date: "2026-12-23",
        tag: "Supply Chain",
        title: "签名发布控制面与中立 BlobStore 存储 (ADR-0001)",
        summary:
          "构建无厂商锁定的中立对象存储抽象与双层 Ed25519 签名升级链路，支持 30 秒熔断与五模式原子回滚。",
        highlights: [
          {
            scope: "中立 BlobStore",
            detail:
              "支持 s3（默认采用 Apache-2.0 的 RustFS）与 local 内容寻址存储（CAS），摆脱专有对象存储协议绑定。",
          },
          {
            scope: "双层 Ed25519 签名",
            detail:
              "manifest.json 内置离线根签与操作签双层校验，引入单调 seq 防回滚、expires_at 防冻结与 30s Kill-Switch。",
          },
          {
            scope: "五模式原子升级",
            detail:
              "支持在线自动、灰度确认、离线导入、应急熔断与一键回滚五种运维模式，升级失败零停机回退。",
          },
        ],
        links: [
          { label: "核验发布签名", href: "/security" },
          {
            label: "GitHub Releases",
            href: GITHUB_RELEASES_URL,
            external: true,
          },
        ],
      },
    ],
    footerCta: {
      heading: `准备好在你的服务器运行 v${BUILD_SOFTWARE_VERSION}？`,
      download: "前往下载与部署",
      docs: "阅读 60 秒部署指南",
    },
  },
  en: {
    eyebrow: "Engineering Releases",
    title: "Changelog",
    subtitle:
      "Chronological record of FDBase core milestones, signed ecosystem artifacts, and native client releases.",
    liveFeedLabel: "Live Stable Feed",
    liveSeqPrefix: "seq",
    liveManifestLink: "Inspect manifest.json",
    feedsLabel: "Subscribe",
    feeds: {
      releasesAtom: "Releases Atom",
      securityAtom: "Security Advisories Atom",
      githubReleases: "GitHub Releases",
      verifySecurity: "Verify Signatures",
    },
    milestones: [
      {
        version: `v${BUILD_SOFTWARE_VERSION}`,
        date: "2026-12-31",
        tag: "Latest",
        title: `Pure-Rust Microkernel, ${CORE_PLUGIN_COUNT} Lean Obsidian-Style Core Plugins & ${TOTAL_PACKAGES} Curated Packages`,
        summary:
          `Converged on the single-binary Rust microkernel (Axum + SQLx + Tokio + Wasmtime) with ${CORE_PLUGIN_COUNT} lean toggleable built-in Core Plugins, built-in Local Harness and MemoryHub, ${TEMPLATE_COUNT} declarative templates, ${THEME_COUNT} OKLCH themes, and the pure-Rust fdbase-plugin-sdk.`,
        highlights: [
          {
            scope: "fdbase/fdbase (Rust)",
            detail:
              `Shipped the single-binary Rust security microkernel with ${CORE_PLUGIN_COUNT} lean Obsidian-style Core Plugins (core.chat through core.calendar), built-in ZeroClaw default agent, native POST SSE streaming, and ?since=<rev> event streams.`,
          },
          {
            scope: "fdbase/fdbase (plugins/)",
            detail:
              `Published ${TOTAL_PACKAGES} curated Ed25519-signed entries (${TEMPLATE_COUNT} zero-code templates, ${THEME_COUNT} OKLCH themes) alongside pure-Rust fdbase-plugin-sdk and the starter-plugin scaffold.`,
          },
          {
            scope: "fdbase/site & CI",
            detail:
              "Eliminated hardcoded versions in the edge worker, synced the curated registry catalog, and rolled out physically secret-isolated Cloudflare Build/Deploy CI.",
          },
        ],
        links: [
          { label: `Browse ${TOTAL_PACKAGES} curated extensions`, href: "/extensions" },
          { label: "Download Desktop & Mobile", href: "/download" },
          { label: "Security Review Packet", href: "/security" },
        ],
      },
      {
        version: "v0.8.0",
        date: "2026-12-25",
        tag: "Milestone",
        title: `Unified 6-in-1 Pure-Rust Monorepo, ${TOTAL_PACKAGES}/${TOTAL_PACKAGES} Signed Ecosystem & Website`,
        summary:
          `Converged all core, clients, plugins, and site into the unified 6-in-1 pure-Rust monorepo (github.com/fdbase/fdbase), shipped all ${TOTAL_PACKAGES} signed registry packages, and delivered native iOS/Android plus the thin Electron + Rust desktop client.`,
        highlights: [
          {
            scope: "site/",
            detail:
              "Shipped the official website with Cloudflare Edge SEO injection and the R2 release gateway, preserving /releases/* and /registry/* routing invariants.",
          },
          {
            scope: "plugins/registry/",
            detail:
              `${TOTAL_PACKAGES} signed entries live (${PLUGIN_COUNT} pure-Rust plugins + ${TEMPLATE_COUNT} templates + ${THEME_COUNT} themes), each with SHA-256 checksums and explicit egress allowlists.`,
          },
          {
            scope: "plugins/",
            detail:
              "Published pure Apache-2.0 official sidecar plugins and deterministic .fdbpkg bundles over Wire v2 JSON-RPC 2.0.",
          },
          {
            scope: "apps/ios & apps/android",
            detail:
              "Shipped pure-native Android (Kotlin 2 / Jetpack Compose, API 36) and iOS (Swift 6 / SwiftUI) clients with native 14+9 L1 Tone IR.",
          },
          {
            scope: "apps/desktop",
            detail:
              "Thin Electron shell (< 3,000 LOC) paired with the 9.10 MiB Rust edge/ runtime for fast cross-platform delivery.",
          },
          {
            scope: "Production hardening",
            detail:
              "Closed 12/12 production bugs across core sync, approval state transitions, and desktop/mobile UI parity.",
          },
        ],
        links: [
          { label: `Browse ${TOTAL_PACKAGES} signed extensions`, href: "/extensions" },
          { label: "Download Desktop & Mobile", href: "/download" },
          { label: "Security Review Packet", href: "/security" },
        ],
      },
      {
        version: "v0.7.0",
        date: "2026-12-24",
        tag: "Architecture",
        title: "Open Enterprise Ontology (ADR-0004) & Four-Species Extensibility (ADR-0005)",
        summary:
          "Established the Semantic/Kinetic/Dynamic enterprise ontology, dynamic field policies, progressive profiles, and public-channel retrieval isolation.",
        highlights: [
          {
            scope: "Enterprise Ontology",
            detail:
              "Introduced Semantic, Kinetic, and Dynamic ontology layers with materialized projections and auditable action execution.",
          },
          {
            scope: "HITL & OSP/PSP",
            detail:
              "Wired materialized projections to the non-bypassable HITL writeback gate and role-evaluated OSP/PSP row and field security policies.",
          },
          {
            scope: "Progressive Profiles",
            detail:
              "Added base, fde, and workspace profiles so teams scale cleanly from a minimal server to a full enterprise workbench.",
          },
          {
            scope: "Public #channel Guard",
            detail:
              "Enforced minimal-intersection retrieval filtering ($caller_principals = ['space:<id>']) in shared channels to stop private data leakage.",
          },
        ],
        links: [
          { label: "Try Interactive Playground", href: "/playground" },
          { label: "Explore Solutions", href: "/solutions" },
        ],
      },
      {
        version: "v0.6.0",
        date: "2026-12-24",
        tag: "Core",
        title: "Layer 4 Turnkey Fit-Out Standard (ADR-0003) & Layer 3 Sealing",
        summary:
          "Standardized deterministic .fdbpkg Fit-Out archives and the RFC 7396 three-layer merge engine while sealing the Layer 3 core.",
        highlights: [
          {
            scope: ".fdbpkg Archive Spec",
            detail:
              "Defined deterministic .fdbpkg archive packaging for reproducible templates, ontologies, workflows, and white-label themes.",
          },
          {
            scope: "RFC 7396 Overlay Engine",
            detail:
              "Built the Base <- Fit-Out <- Tenant Overlay merge engine so tenant L5 custom fields and rules survive every upstream upgrade.",
          },
          {
            scope: "Layer 3 Sealing",
            detail:
              "Distilled cmd/fdbased into a 362-LOC declarative assembly shell with strict zero cross-module SQL and zero cross-module foreign keys.",
          },
        ],
        links: [
          { label: "FDE Delivery Hub", href: "/fde" },
          { label: "Quickstart Docs", href: "/docs" },
        ],
      },
      {
        version: "v0.5.0",
        date: "2026-12-23",
        tag: "Supply Chain",
        title: "100x Signed Release Control Plane & Neutral BlobStore (ADR-0001)",
        summary:
          "Delivered vendor-neutral object storage and a cryptographically signed release pipeline with 30-second Kill-Switch and atomic rollback.",
        highlights: [
          {
            scope: "Neutral BlobStore",
            detail:
              "Added s3 (Apache-2.0 RustFS default) and local content-addressed storage (CAS) backends with zero proprietary storage lock-in.",
          },
          {
            scope: "Dual-Layer Ed25519",
            detail:
              "Signed manifest.json with monotonic seq anti-rollback, expires_at anti-freeze, and a 30-second Kill-Switch.",
          },
          {
            scope: "5-Mode Atomic Upgrade",
            detail:
              "Shipped online, staged, air-gapped offline, emergency halt, and instant atomic rollback upgrade workflows.",
          },
        ],
        links: [
          { label: "Verify Release Signatures", href: "/security" },
          {
            label: "GitHub Releases",
            href: GITHUB_RELEASES_URL,
            external: true,
          },
        ],
      },
    ],
    footerCta: {
      heading: `Ready to run v${BUILD_SOFTWARE_VERSION} on your own infrastructure?`,
      download: "Download & Deploy",
      docs: "Read 60-Second Guide",
    },
  },
};

export function ChangelogPage({ locale, onNavigate }: ChangelogPageProps) {
  const t = CHANGELOG_COPY[locale];
  const [liveFeed, setLiveFeed] = useState<LiveFeedInfo | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;

    fetch(MANIFEST_URL, {
      signal: controller.signal,
      headers: { Accept: "application/json" },
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: ManifestResponse | null) => {
        if (!active || !data || typeof data !== "object") return;
        const rawVersion =
          data.channels?.stable?.latest ??
          data.channels?.stable?.version ??
          data.desktop?.stable?.version ??
          data.version;
        if (
          typeof rawVersion === "string" &&
          /^\d+\.\d+\.\d+/.test(rawVersion.replace(/^v/, ""))
        ) {
          const cleanVersion = rawVersion.startsWith("v") ? rawVersion : `v${rawVersion}`;
          setLiveFeed({
            version: cleanVersion,
            seq: typeof data.seq === "number" && Number.isFinite(data.seq) ? data.seq : undefined,
          });
        }
      })
      .catch(() => {
        // Non-blocking optional fetch: stay completely silent on error
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, []);

  return (
    <div className="pb-20 sm:pb-24">
      {/* Optional Live Stable Feed Bar (only renders when manifest responds cleanly) */}
      {liveFeed && (
        <div className="border-b border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)]">
          <div
            className={`${CONTAINER} flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-2.5 text-[12.5px]`}
          >
            <div className="flex flex-wrap items-center gap-2.5">
              <Radio
                aria-hidden="true"
                className="h-3.5 w-3.5 text-[var(--tone-success)]"
                strokeWidth={1.8}
              />
              <span className="font-medium text-[var(--tone-ink)]">{t.liveFeedLabel}</span>
              <span className="tone-tabular font-mono font-semibold text-[var(--tone-ink)]">
                {liveFeed.version}
              </span>
              {liveFeed.seq !== undefined && (
                <span className="tone-tabular font-mono text-[12px] text-[var(--tone-ink-muted)]">
                  · {t.liveSeqPrefix} {liveFeed.seq}
                </span>
              )}
            </div>

            <a
              href={MANIFEST_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="tone-focus tone-link-transition inline-flex items-center gap-1 rounded-[var(--tone-radius-sm)] font-mono text-[12px] text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
            >
              <span>{t.liveManifestLink}</span>
              <ArrowUpRight className="h-3.5 w-3.5" strokeWidth={1.6} />
            </a>
          </div>
        </div>
      )}

      {/* Header & Feed Subscriptions */}
      <section className={`${CONTAINER} pt-10 pb-8 sm:pt-14 sm:pb-10`}>
        <p className="text-[12.5px] font-medium tracking-[0.02em] text-[var(--tone-ink-muted)]">
          {t.eyebrow}
        </p>
        <h1 className="mt-2.5 text-[clamp(1.9rem,3.6vw,2.75rem)] leading-[1.15] font-semibold text-[var(--tone-ink)]">
          {t.title}
        </h1>
        <p className="mt-3 max-w-[64ch] text-[15.5px] leading-[1.7] text-[var(--tone-ink-secondary)]">
          {t.subtitle}
        </p>

        {/* Atom / RSS & Releases Subscription Bar */}
        <div className="mt-6 flex flex-wrap items-center gap-x-5 gap-y-2.5 border-y border-[var(--tone-border-subtle)] py-3.5 text-[13.5px]">
          <span className="inline-flex items-center gap-1.5 font-medium text-[var(--tone-ink-muted)]">
            <Rss aria-hidden="true" className="h-3.5 w-3.5" strokeWidth={1.7} />
            <span>{t.feedsLabel}</span>
          </span>

          <a
            href={RELEASES_ATOM_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="tone-focus tone-link-transition inline-flex items-center gap-1 rounded-[var(--tone-radius-sm)] font-medium text-[var(--tone-ink)] hover:text-[var(--tone-accent-ink)]"
          >
            <span>{t.feeds.releasesAtom}</span>
            <ArrowUpRight className="h-3.5 w-3.5" strokeWidth={1.6} />
          </a>

          <a
            href={SECURITY_ATOM_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="tone-focus tone-link-transition inline-flex items-center gap-1 rounded-[var(--tone-radius-sm)] font-medium text-[var(--tone-ink)] hover:text-[var(--tone-accent-ink)]"
          >
            <span>{t.feeds.securityAtom}</span>
            <ArrowUpRight className="h-3.5 w-3.5" strokeWidth={1.6} />
          </a>

          <a
            href={GITHUB_RELEASES_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="tone-focus tone-link-transition inline-flex items-center gap-1 rounded-[var(--tone-radius-sm)] font-medium text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]"
          >
            <span>{t.feeds.githubReleases}</span>
            <ArrowUpRight className="h-3.5 w-3.5" strokeWidth={1.6} />
          </a>

          <a
            href="/security"
            onClick={(e) => handleInternalLinkClick(e, "/security", onNavigate)}
            className="tone-focus tone-link-transition inline-flex items-center gap-1 rounded-[var(--tone-radius-sm)] font-medium text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]"
          >
            <ShieldCheck aria-hidden="true" className="h-3.5 w-3.5" strokeWidth={1.6} />
            <span>{t.feeds.verifySecurity}</span>
          </a>
        </div>
      </section>

      {/* Linear-style Chronological Engineering Timeline */}
      <section className={`${CONTAINER} pb-12 sm:pb-16`}>
        <ol className="divide-y divide-[var(--tone-border-subtle)]">
          {t.milestones.map((milestone, index) => (
            <li
              key={milestone.version}
              className="grid gap-5 py-9 first:pt-2 md:grid-cols-[200px_minmax(0,1fr)] md:gap-10 md:py-11"
            >
              {/* Left Sticky Meta Column */}
              <div className="md:sticky md:top-20 md:self-start">
                <div className="flex items-center gap-2.5">
                  <span
                    className={`tone-tabular font-mono text-[15px] font-semibold ${
                      index === 0 ? "text-[var(--tone-ink)]" : "text-[var(--tone-ink-secondary)]"
                    }`}
                  >
                    {milestone.version}
                  </span>
                  <span className="rounded-[var(--tone-radius-pill)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-2.5 py-0.5 text-[12px] font-medium text-[var(--tone-ink-secondary)]">
                    {milestone.tag}
                  </span>
                </div>
                <time
                  dateTime={milestone.date}
                  className="tone-tabular mt-1.5 block font-mono text-[13px] text-[var(--tone-ink-muted)]"
                >
                  {milestone.date}
                </time>
              </div>

              {/* Right Release Notes Body */}
              <div className="min-w-0 md:border-l md:border-[var(--tone-border-subtle)] md:pl-8">
                <h2 className="text-[20px] leading-[1.3] font-semibold text-[var(--tone-ink)] sm:text-[22px]">
                  {milestone.title}
                </h2>
                <p className="mt-2.5 text-[14.5px] leading-[1.7] text-[var(--tone-ink-secondary)]">
                  {milestone.summary}
                </p>

                <ul className="mt-5 space-y-3">
                  {milestone.highlights.map((item) => (
                    <li
                      key={item.scope}
                      className="flex flex-col gap-1 border-t border-[var(--tone-border-subtle)] pt-3 text-[14px] leading-[1.68] sm:flex-row sm:items-baseline sm:gap-4"
                    >
                      <span className="shrink-0 font-mono text-[12.5px] font-medium text-[var(--tone-ink)] sm:w-[190px]">
                        {item.scope}
                      </span>
                      <span className="text-[var(--tone-ink-secondary)]">{item.detail}</span>
                    </li>
                  ))}
                </ul>

                <div className="mt-5 flex flex-wrap items-center gap-x-5 gap-y-2 pt-1">
                  {milestone.links.map((link) =>
                    link.external ? (
                      <a
                        key={link.href}
                        href={link.href}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="tone-focus tone-link-transition inline-flex items-center gap-1 rounded-[var(--tone-radius-sm)] text-[13.5px] font-medium text-[var(--tone-ink)] hover:text-[var(--tone-accent-ink)]"
                      >
                        <span>{link.label}</span>
                        <ArrowUpRight className="h-3.5 w-3.5" strokeWidth={1.6} />
                      </a>
                    ) : (
                      <a
                        key={link.href}
                        href={link.href}
                        onClick={(e) => handleInternalLinkClick(e, link.href, onNavigate)}
                        className="tone-focus tone-link-transition inline-flex items-center gap-1 rounded-[var(--tone-radius-sm)] text-[13.5px] font-medium text-[var(--tone-ink)] hover:text-[var(--tone-accent-ink)]"
                      >
                        <span>{link.label}</span>
                        <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.6} />
                      </a>
                    ),
                  )}
                </div>
              </div>
            </li>
          ))}
        </ol>
      </section>

      {/* Bottom Action Strip */}
      <section className={`${CONTAINER}`}>
        <div className="flex flex-col justify-between gap-4 border-t border-[var(--tone-border)] pt-8 sm:flex-row sm:items-center">
          <p className="text-[16px] font-semibold text-[var(--tone-ink)]">{t.footerCta.heading}</p>
          <div className="flex flex-wrap items-center gap-3">
            <ToneButton
              variant="primary"
              size="md"
              render={
                <a
                  href="/download"
                  onClick={(e) => handleInternalLinkClick(e, "/download", onNavigate)}
                />
              }
            >
              <span>{t.footerCta.download}</span>
              <ArrowRight className="h-4 w-4" strokeWidth={1.6} />
            </ToneButton>

            <ToneButton
              variant="secondary"
              size="md"
              render={
                <a
                  href="/docs"
                  onClick={(e) => handleInternalLinkClick(e, "/docs", onNavigate)}
                />
              }
            >
              <span>{t.footerCta.docs}</span>
            </ToneButton>
          </div>
        </div>
      </section>
    </div>
  );
}
