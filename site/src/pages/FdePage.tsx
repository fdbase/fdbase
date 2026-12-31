import {
  ArrowRight,
  ArrowUpRight,
  Blocks,
  BookOpen,
  Building2,
  Check,
  Compass,
  Layers,
  ShieldCheck,
  Users,
} from "lucide-react";
import type { MouseEvent } from "react";
import { LINKS, type Locale } from "../content";
import { REGISTRY_SNAPSHOT } from "../data/registry";
import { ToneButton } from "../tone";

export interface FdePageProps {
  locale: Locale;
  onNavigate: (path: string) => void;
}

const CONTAINER = "mx-auto w-full max-w-[1040px] px-5 sm:px-8";
const DISCUSSIONS_URL = "https://github.com/fdbase/fdbase/discussions";
const TOTAL_PACKAGES = REGISTRY_SNAPSHOT.entries.length;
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

interface WorkflowStep {
  step: string;
  title: string;
  detail: string;
}

interface VerticalStarter {
  href: string;
  tag: string;
  title: string;
  packages: string;
  summary: string;
}

interface FdeCopy {
  eyebrow: string;
  title: string;
  subtitle: string;
  heroPrimaryCta: string;
  heroSecondaryCta: string;
  track1: {
    eyebrow: string;
    heading: string;
    summary: string;
    steps: ReadonlyArray<WorkflowStep>;
    academyCta: string;
    docsCta: string;
  };
  track2: {
    eyebrow: string;
    heading: string;
    summary: string;
    selfHosted: {
      badge: string;
      title: string;
      subtitle: string;
      points: ReadonlyArray<string>;
      primaryCta: string;
      secondaryCta: string;
    };
    assisted: {
      badge: string;
      title: string;
      subtitle: string;
      points: ReadonlyArray<string>;
      discussionsCta: string;
      academyCta: string;
      authorCta: string;
    };
  };
  starters: {
    eyebrow: string;
    heading: string;
    allSolutionsCta: string;
    playgroundCta: string;
    items: ReadonlyArray<VerticalStarter>;
  };
}

const FDE_COPY: Record<Locale, FdeCopy> = {
  zh: {
    eyebrow: "FDE 生态与交付网络",
    title: "做一次行业精装包，零分叉交付每一家企业",
    subtitle:
      "FDBase 将开源底座与可复用的 .fdbpkg 行业精装包彻底解耦：前置部署工程师（FDE）与行业顾问一次沉淀业务本体即可批量交付 10+ 客户；企业客户始终拥有完整数据、代码与 L5 定制主权。",
    heroPrimaryCta: "前往 FDE 实战营 (learn.fdbase.com)",
    heroSecondaryCta: "阅读快速开始文档",
    track1: {
      eyebrow: "Track 1 · 面向 FDE、咨询顾问与行业独立开发者",
      heading: "把行业经验封装成标准 .fdbpkg，告别反复魔改源码",
      summary:
        "传统定制项目每签一家客户就分叉一套代码，升级即灾难。基于 FDBase Layer 4 精装标准，你只需维护一套声明式行业精装包，即可在 10+ 客户现场重复部署并持续同步官方安全更新。",
      steps: [
        {
          step: "01",
          title: "在 FDE 实战营系统掌握方法论",
          detail:
            "通过 learn.fdbase.com 学习企业本体建模、OSP/PSP 动态权限与 RFC 7396 三层叠加实战课程。",
        },
        {
          step: "02",
          title: "声明式建模行业本体与审批",
          detail:
            "用标准化 schema 描述业务对象、关联关系、自动化动作与 HITL 审批流，无需分叉 Rust 内核源码。",
        },
        {
          step: "03",
          title: "通过 Gold 签名与合规认证",
          detail:
            "运行 fdbase-conformance 校验归档确定性与出网白名单，完成 Ed25519 签名并可发布至 fdbase/fdbase（plugins/registry/ 目录）。",
        },
        {
          step: "04",
          title: "批量交付并保留客户 L5 主权",
          detail:
            "按客户场景定制工作空间主题（完全去标白标支持商业授权），客户后续新增的 L5 字段与审批规则独立存放，上游升级永不覆盖。",
        },
      ],
      academyCta: "进入 learn.fdbase.com 实战营",
      docsCta: "查看 .fdbpkg 打包与签名指南",
    },
    track2: {
      eyebrow: "Track 2 · 面向企业团队与 CIO / IT 负责人",
      heading: "完全免费开源自部署，或对接认证 FDE 加速行业落地",
      summary:
        `单企业私有化自用与全部安全微核能力永久免费开放，官方 SDK 与 ${TOTAL_PACKAGES} 个签名扩展均采用纯 Apache-2.0 协议。你可以完全自主运行，也可以按需引入 FDE 协助梳理行业本体，或按需获取商业白标与多租户授权。`,
      selfHosted: {
        badge: "单企业自用永久免费",
        title: "免费私有化自部署",
        subtitle: "适合具备基础 IT / 研发能力的企业内部直接上线使用。",
        points: [
          "零按人头收费墙、零企业级安全功能锁（双 UID 隔离、OSP/PSP、HITL 全部开源）",
          "支持单企业自用及保留官方标识的单客户定制交付；完全去标白标与多租户 SaaS 支持商业授权",
          `全量包含 ${TOTAL_PACKAGES}/${TOTAL_PACKAGES} 官方纯 Apache-2.0 签名扩展（${PLUGIN_COUNT} 个插件 + ${TEMPLATE_COUNT} 套模板 + ${THEME_COUNT} 套主题）`,
          "支持 Docker、Linux systemd、Kubernetes Helm 及完全断网气隙部署",
        ],
        primaryCta: "立即免费部署",
        secondaryCta: "审阅企业安全简报",
      },
      assisted: {
        badge: "生态协同交付",
        title: "FDE 协同精装交付",
        subtitle: "适合希望快速建模行业流程、打通历史 ERP/IM 系统的企业。",
        points: [
          "对接经过实战训练的 FDE，针对外贸、制造、B2B 销售等场景梳理企业本体",
          "协助配置角色级 OSP/PSP 敏感字段隐藏规则与审批流写回门禁",
          "所有交付物均以开放 .fdbpkg 精装包落地，无专有闭源锁定",
          "支持内网私有部署与团队移交培训，后期可由企业 IT 独立运维升级",
        ],
        discussionsCta: "在 GitHub Discussions 对接需求",
        academyCta: "查看 FDE 实战营生态",
        authorCta: "访问架构师主页 (chendahuang.com)",
      },
    },
    starters: {
      eyebrow: "真实行业样板",
      heading: "从已验证的垂直行业精装起步",
      allSolutionsCta: "查看全部行业方案",
      playgroundCta: "在沙盒中体验安全与升级",
      items: [
        {
          href: "/solutions/trade",
          tag: "外贸与出口",
          title: "外贸业务与报价单证",
          packages: "ontology-trade-starter · trade-quote-starter",
          summary: "开箱即用的客户、SKU、阶梯报价、利润底价隐藏与合同审批工作台。",
        },
        {
          href: "/solutions/sales-crm",
          tag: "B2B 销售",
          title: "销售线索与商机管线",
          packages: "crm-pipeline · ext-webhook-ingest · MCP / SKILL.md",
          summary: "统一跟进记录、商机阶段看板、折扣审批门禁与成交复盘。",
        },
        {
          href: "/solutions/enterprise-kb",
          tag: "企业知识库",
          title: "跨平台文档与可信 AI 问答",
          packages: "kb-wiki-ops · ext-office-refinery · MCP / SKILL.md",
          summary: "结合零出站 Office 解析与外部文档 MCP/社区同步，群聊默认开启最小交集防串味。",
        },
      ],
    },
  },
  en: {
    eyebrow: "FDE Ecosystem & Delivery Hub",
    title: "Build industry fit-outs once. Deliver to every client without core forks.",
    subtitle:
      "FDBase cleanly separates the open-source core from reusable .fdbpkg Fit-Out packs. Forward-Deployed Engineers (FDEs) package vertical expertise once to serve 10+ enterprise clients, while every customer retains full data and L5 customization sovereignty.",
    heroPrimaryCta: "Visit FDE Academy (learn.fdbase.com)",
    heroSecondaryCta: "Read Quickstart Docs",
    track1: {
      eyebrow: "Track 1 · For Forward-Deployed Engineers, Consultants & Builders",
      heading: "Ship reusable .fdbpkg vertical packs with zero core forks",
      summary:
        "Forking a core platform for every client makes upgrades impossible. With FDBase's Layer 4 Fit-Out Standard, you package vertical ontology, approval workflows, and themes into one deterministic .fdbpkg archive and deploy cleanly across 10+ clients.",
      steps: [
        {
          step: "01",
          title: "Learn at FDE Academy",
          detail:
            "Master enterprise ontology design, OSP/PSP guardrails, and RFC 7396 Fit-Out composition at learn.fdbase.com.",
        },
        {
          step: "02",
          title: "Model Industry Ontology",
          detail:
            "Declare vertical entities, relationships, kinetic actions, and HITL approval policies without modifying Rust core code.",
        },
        {
          step: "03",
          title: "Certify Gold .fdbpkg",
          detail:
            "Pass fdbase-conformance determinism and egress checks, sign with Ed25519, and publish to fdbase/fdbase (plugins/registry/).",
        },
        {
          step: "04",
          title: "Deploy & Retain L5 Sovereignty",
          detail:
            "Customize workspace themes per client (commercial white-label licenses available for full brand removal); tenant-specific L5 fields and rules stay untouched across every upstream upgrade.",
        },
      ],
      academyCta: "Explore learn.fdbase.com",
      docsCta: "Build & Sign .fdbpkg Guide",
    },
    track2: {
      eyebrow: "Track 2 · For Enterprise Teams & IT Leaders",
      heading: "Free single-tenant open-source self-hosting — or FDE-assisted turnkey delivery",
      summary:
        `Zero seat paywalls on the core platform. Security controls are free for single-organization self-hosting, and official SDKs plus all ${TOTAL_PACKAGES} signed registry packages are pure Apache-2.0. Commercial licensing is available for full white-labeling and multi-tenant SaaS.`,
      selfHosted: {
        badge: "Free Single-Tenant Self-Hosting",
        title: "Free Self-Hosted Open Source",
        subtitle: "Built for teams with in-house engineering or IT ready to deploy directly.",
        points: [
          "Zero seat paywalls and zero security feature locks (Dual-UID, OSP/PSP, HITL included)",
          "Free for internal use and single-client delivery with FDBase attribution; commercial licenses available for full white-labeling & multi-tenant SaaS",
          `All ${TOTAL_PACKAGES}/${TOTAL_PACKAGES} pure Apache-2.0 signed registry packages included (${PLUGIN_COUNT} plugins + ${TEMPLATE_COUNT} templates + ${THEME_COUNT} themes)`,
          "Deploy via Docker, Linux systemd, Kubernetes Helm, or fully air-gapped bundles",
        ],
        primaryCta: "Deploy Self-Hosted",
        secondaryCta: "Review Security Packet",
      },
      assisted: {
        badge: "Ecosystem Delivery",
        title: "FDE-Assisted Turnkey Fit-Out",
        subtitle: "Ideal when you want vertical ontology modeling and private ERP/IM integration.",
        points: [
          "Connect with certified FDEs experienced in trade, manufacturing, and B2B operations",
          "Co-design role-based OSP/PSP masking rules and non-bypassable HITL writebacks",
          "Delivered strictly as open .fdbpkg Fit-Out packages you own with zero lock-in",
          "Includes private network deployment and handoff so your IT team owns ongoing upgrades",
        ],
        discussionsCta: "Connect via GitHub Discussions",
        academyCta: "Visit FDE Academy",
        authorCta: "Architect Portal (chendahuang.com)",
      },
    },
    starters: {
      eyebrow: "Vertical Starters",
      heading: "Start from verified industry Fit-Out blueprints",
      allSolutionsCta: "All Solutions",
      playgroundCta: "Test Guardrails in Playground",
      items: [
        {
          href: "/solutions/trade",
          tag: "Export & Trade",
          title: "Foreign Trade & Quoting",
          packages: "ontology-trade-starter · trade-quote-starter",
          summary:
            "Customers, SKUs, tiered quotes, role-masked cost floors, and export contract approvals.",
        },
        {
          href: "/solutions/sales-crm",
          tag: "B2B Sales",
          title: "Sales CRM & Deal Pipeline",
          packages: "crm-pipeline · ext-webhook-ingest · MCP / SKILL.md",
          summary:
            "Leads, pipeline boards, discount HITL approvals, and auditable revenue tracking.",
        },
        {
          href: "/solutions/enterprise-kb",
          tag: "Knowledge Base",
          title: "Enterprise KB & Grounded AI",
          packages: "kb-wiki-ops · ext-office-refinery · MCP / SKILL.md",
          summary:
            "Zero-egress Office document refinery paired with MCP/community doc sync and public-channel retrieval guards.",
        },
      ],
    },
  },
};

function StepIcon({ step }: { step: string }) {
  const cls = "h-4.5 w-4.5 text-[var(--tone-ink)]";
  switch (step) {
    case "01":
      return <BookOpen className={cls} strokeWidth={1.6} />;
    case "02":
      return <Blocks className={cls} strokeWidth={1.6} />;
    case "03":
      return <ShieldCheck className={cls} strokeWidth={1.6} />;
    default:
      return <Layers className={cls} strokeWidth={1.6} />;
  }
}

export function FdePage({ locale, onNavigate }: FdePageProps) {
  const t = FDE_COPY[locale];

  return (
    <div className="pb-20 sm:pb-24">
      {/* Hero */}
      <section className={`${CONTAINER} pt-10 pb-12 sm:pt-14 sm:pb-14`}>
        <p className="text-[12.5px] font-medium tracking-[0.02em] text-[var(--tone-ink-muted)]">
          {t.eyebrow}
        </p>
        <h1 className="mt-2.5 max-w-[26ch] text-[clamp(1.9rem,3.6vw,2.75rem)] leading-[1.15] font-semibold text-[var(--tone-ink)]">
          {t.title}
        </h1>
        <p className="mt-4 max-w-[68ch] text-[15.5px] leading-[1.72] text-[var(--tone-ink-secondary)]">
          {t.subtitle}
        </p>

        <div className="mt-7 flex flex-wrap items-center gap-3.5">
          <ToneButton
            variant="primary"
            size="md"
            className="h-10"
            render={<a href={LINKS.courses} target="_blank" rel="noopener noreferrer" />}
          >
            <span>{t.heroPrimaryCta}</span>
            <ArrowUpRight className="h-4 w-4" strokeWidth={1.6} />
          </ToneButton>

          <ToneButton
            variant="secondary"
            size="md"
            className="h-10"
            render={
              <a
                href="/docs"
                onClick={(e) => handleInternalLinkClick(e, "/docs", onNavigate)}
              />
            }
          >
            <span>{t.heroSecondaryCta}</span>
            <ArrowRight className="h-4 w-4" strokeWidth={1.6} />
          </ToneButton>
        </div>
      </section>

      {/* Track 1 — For FDEs, Consultants & Builders */}
      <section className={`${CONTAINER} pb-14 sm:pb-16`}>
        <div className="border-t border-[var(--tone-border-subtle)] pt-10 sm:pt-12">
          <div className="flex items-center gap-2 text-[12.5px] font-medium text-[var(--tone-ink-muted)]">
            <Compass aria-hidden="true" className="h-4 w-4" strokeWidth={1.6} />
            <span>{t.track1.eyebrow}</span>
          </div>
          <h2 className="mt-2 text-[22px] leading-[1.26] font-semibold text-[var(--tone-ink)] sm:text-[24px]">
            {t.track1.heading}
          </h2>
          <p className="mt-2.5 max-w-[70ch] text-[14.5px] leading-[1.7] text-[var(--tone-ink-secondary)]">
            {t.track1.summary}
          </p>

          <div className="mt-6 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            {t.track1.steps.map((item) => (
              <article key={item.step} className="tone-card flex flex-col gap-3 p-5">
                <div className="flex items-center justify-between">
                  <span className="tone-tabular font-mono text-[12.5px] font-semibold text-[var(--tone-ink-muted)]">
                    {item.step}
                  </span>
                  <StepIcon step={item.step} />
                </div>
                <h3 className="text-[15.5px] leading-[1.35] font-semibold text-[var(--tone-ink)]">
                  {item.title}
                </h3>
                <p className="text-[13.5px] leading-[1.65] text-[var(--tone-ink-secondary)]">
                  {item.detail}
                </p>
              </article>
            ))}
          </div>

          <div className="mt-6 flex flex-wrap items-center gap-x-6 gap-y-3">
            <a
              href={LINKS.courses}
              target="_blank"
              rel="noopener noreferrer"
              className="tone-focus tone-link-transition tone-touch-target inline-flex items-center gap-1 rounded-[var(--tone-radius-sm)] text-[14px] font-medium text-[var(--tone-ink)] hover:text-[var(--tone-accent-ink)]"
            >
              <span>{t.track1.academyCta}</span>
              <ArrowUpRight className="h-3.5 w-3.5" strokeWidth={1.6} />
            </a>

            <a
              href="/docs"
              onClick={(e) => handleInternalLinkClick(e, "/docs", onNavigate)}
              className="tone-focus tone-link-transition tone-touch-target inline-flex items-center gap-1 rounded-[var(--tone-radius-sm)] text-[14px] font-medium text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]"
            >
              <span>{t.track1.docsCta}</span>
              <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.6} />
            </a>
          </div>
        </div>
      </section>

      {/* Track 2 — For Enterprise Teams (Transparent 2-Column Comparison) */}
      <section className={`${CONTAINER} pb-14 sm:pb-16`}>
        <div className="border-t border-[var(--tone-border-subtle)] pt-10 sm:pt-12">
          <div className="flex items-center gap-2 text-[12.5px] font-medium text-[var(--tone-ink-muted)]">
            <Building2 aria-hidden="true" className="h-4 w-4" strokeWidth={1.6} />
            <span>{t.track2.eyebrow}</span>
          </div>
          <h2 className="mt-2 text-[22px] leading-[1.26] font-semibold text-[var(--tone-ink)] sm:text-[24px]">
            {t.track2.heading}
          </h2>
          <p className="mt-2.5 max-w-[70ch] text-[14.5px] leading-[1.7] text-[var(--tone-ink-secondary)]">
            {t.track2.summary}
          </p>

          <div className="mt-6 grid gap-5 md:grid-cols-2">
            {/* Column 1: 100% Free Self-Hosted */}
            <article className="tone-card flex flex-col justify-between gap-6 p-6">
              <div>
                <span className="inline-flex rounded-[var(--tone-radius-pill)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-2.5 py-0.5 font-mono text-[12px] font-medium text-[var(--tone-ink)]">
                  {t.track2.selfHosted.badge}
                </span>
                <h3 className="mt-3 text-[19px] leading-[1.28] font-semibold text-[var(--tone-ink)]">
                  {t.track2.selfHosted.title}
                </h3>
                <p className="mt-1.5 text-[14px] leading-[1.65] text-[var(--tone-ink-secondary)]">
                  {t.track2.selfHosted.subtitle}
                </p>

                <ul className="mt-5 space-y-2.5 border-t border-[var(--tone-border-subtle)] pt-4 text-[14px] leading-[1.65] text-[var(--tone-ink-secondary)]">
                  {t.track2.selfHosted.points.map((point) => (
                    <li key={point} className="flex items-start gap-2.5">
                      <Check
                        aria-hidden="true"
                        className="mt-1 h-4 w-4 shrink-0 text-[var(--tone-success)]"
                        strokeWidth={1.9}
                      />
                      <span>{point}</span>
                    </li>
                  ))}
                </ul>
              </div>

              <div className="flex flex-wrap items-center gap-3 border-t border-[var(--tone-border-subtle)] pt-4">
                <ToneButton
                  variant="primary"
                  size="sm"
                  render={
                    <a
                      href="/download"
                      onClick={(e) => handleInternalLinkClick(e, "/download", onNavigate)}
                    />
                  }
                >
                  <span>{t.track2.selfHosted.primaryCta}</span>
                  <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.6} />
                </ToneButton>

                <a
                  href="/security"
                  onClick={(e) => handleInternalLinkClick(e, "/security", onNavigate)}
                  className="tone-focus tone-link-transition tone-touch-target inline-flex items-center gap-1 rounded-[var(--tone-radius-sm)] text-[13.5px] font-medium text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]"
                >
                  <span>{t.track2.selfHosted.secondaryCta}</span>
                  <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.6} />
                </a>
              </div>
            </article>

            {/* Column 2: FDE-Assisted Turnkey Fit-Out */}
            <article className="tone-card flex flex-col justify-between gap-6 p-6">
              <div>
                <span className="inline-flex items-center gap-1.5 rounded-[var(--tone-radius-pill)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-2.5 py-0.5 font-mono text-[12px] font-medium text-[var(--tone-ink-secondary)]">
                  <Users aria-hidden="true" className="h-3 w-3" strokeWidth={1.7} />
                  <span>{t.track2.assisted.badge}</span>
                </span>
                <h3 className="mt-3 text-[19px] leading-[1.28] font-semibold text-[var(--tone-ink)]">
                  {t.track2.assisted.title}
                </h3>
                <p className="mt-1.5 text-[14px] leading-[1.65] text-[var(--tone-ink-secondary)]">
                  {t.track2.assisted.subtitle}
                </p>

                <ul className="mt-5 space-y-2.5 border-t border-[var(--tone-border-subtle)] pt-4 text-[14px] leading-[1.65] text-[var(--tone-ink-secondary)]">
                  {t.track2.assisted.points.map((point) => (
                    <li key={point} className="flex items-start gap-2.5">
                      <Check
                        aria-hidden="true"
                        className="mt-1 h-4 w-4 shrink-0 text-[var(--tone-ink)]"
                        strokeWidth={1.9}
                      />
                      <span>{point}</span>
                    </li>
                  ))}
                </ul>
              </div>

              <div className="flex flex-wrap items-center gap-x-4 gap-y-2.5 border-t border-[var(--tone-border-subtle)] pt-4">
                <ToneButton
                  variant="secondary"
                  size="sm"
                  render={<a href={DISCUSSIONS_URL} target="_blank" rel="noopener noreferrer" />}
                >
                  <span>{t.track2.assisted.discussionsCta}</span>
                  <ArrowUpRight className="h-3.5 w-3.5" strokeWidth={1.6} />
                </ToneButton>

                <a
                  href={LINKS.courses}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="tone-focus tone-link-transition inline-flex items-center gap-1 rounded-[var(--tone-radius-sm)] text-[13.5px] font-medium text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]"
                >
                  <span>{t.track2.assisted.academyCta}</span>
                  <ArrowUpRight className="h-3.5 w-3.5" strokeWidth={1.6} />
                </a>

                <a
                  href={LINKS.author}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="tone-focus tone-link-transition inline-flex items-center gap-1 rounded-[var(--tone-radius-sm)] text-[13.5px] font-medium text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]"
                >
                  <span>{t.track2.assisted.authorCta}</span>
                  <ArrowUpRight className="h-3.5 w-3.5" strokeWidth={1.6} />
                </a>
              </div>
            </article>
          </div>
        </div>
      </section>

      {/* Vertical Starter Showcase */}
      <section className={`${CONTAINER}`}>
        <div className="border-t border-[var(--tone-border-subtle)] pt-10 sm:pt-12">
          <div className="flex flex-wrap items-end justify-between gap-4">
            <div>
              <p className="text-[12.5px] font-medium text-[var(--tone-ink-muted)]">
                {t.starters.eyebrow}
              </p>
              <h2 className="mt-1.5 text-[22px] leading-[1.26] font-semibold text-[var(--tone-ink)]">
                {t.starters.heading}
              </h2>
            </div>

            <div className="flex flex-wrap items-center gap-5">
              <a
                href="/solutions"
                onClick={(e) => handleInternalLinkClick(e, "/solutions", onNavigate)}
                className="tone-focus tone-link-transition inline-flex items-center gap-1 rounded-[var(--tone-radius-sm)] text-[13.5px] font-medium text-[var(--tone-ink)] hover:text-[var(--tone-accent-ink)]"
              >
                <span>{t.starters.allSolutionsCta}</span>
                <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.6} />
              </a>

              <a
                href="/playground"
                onClick={(e) => handleInternalLinkClick(e, "/playground", onNavigate)}
                className="tone-focus tone-link-transition inline-flex items-center gap-1 rounded-[var(--tone-radius-sm)] text-[13.5px] font-medium text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]"
              >
                <span>{t.starters.playgroundCta}</span>
                <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.6} />
              </a>
            </div>
          </div>

          <div className="mt-6 grid gap-4 md:grid-cols-3">
            {t.starters.items.map((starter) => (
              <a
                key={starter.href}
                href={starter.href}
                onClick={(e) => handleInternalLinkClick(e, starter.href, onNavigate)}
                className="tone-card tone-pressable tone-press-card tone-focus group flex min-w-0 flex-col justify-between gap-4 p-5 hover:border-[var(--tone-border-strong)]"
              >
                <div className="min-w-0">
                  <span className="text-[12px] font-medium text-[var(--tone-ink-muted)]">
                    {starter.tag}
                  </span>
                  <h3 className="mt-1 text-[16.5px] leading-[1.3] font-semibold text-[var(--tone-ink)]">
                    {starter.title}
                  </h3>
                  <p className="mt-2 text-[13.5px] leading-[1.65] text-[var(--tone-ink-secondary)]">
                    {starter.summary}
                  </p>
                </div>

                <div className="flex min-w-0 items-center justify-between gap-2 border-t border-[var(--tone-border-subtle)] pt-3">
                  <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-[var(--tone-ink-muted)]">
                    {starter.packages}
                  </span>
                  <ArrowRight
                    aria-hidden="true"
                    className="h-4 w-4 shrink-0 text-[var(--tone-ink-muted)] group-hover:text-[var(--tone-ink)]"
                    strokeWidth={1.6}
                  />
                </div>
              </a>
            ))}
          </div>
        </div>
      </section>
    </div>
  );
}
