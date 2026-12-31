import {
  BUILD_SOFTWARE_VERSION,
  CORE_PLUGINS,
  REGISTRY_SNAPSHOT,
  type RegistryArtifact,
  type RegistryEntry,
} from "../src/data/registry.ts";

export interface Fetcher {
  fetch(request: Request): Promise<Response>;
}

export interface Env {
  ASSETS: Fetcher;
  RELEASES_WORKER: Fetcher;
  SOFTWARE_VERSION?: string;
}

export interface RouteSeoMetadata {
  title: string;
  description: string;
  canonicalUrl: string;
  ogTitle: string;
  ogDescription: string;
  ogUrl: string;
  ogImage?: string;
  twitterTitle: string;
  twitterDescription: string;
  twitterImage?: string;
  robots?: string;
  status?: 200 | 404;
  jsonLd: Record<string, unknown>;
}

const SITE_ORIGIN = "https://fdbase.com";
const LICENSE_URL = "https://github.com/fdbase/fdbase/blob/main/LICENSE";
const SEMVER_RE = /^v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/;
const VERSION_CACHE_TTL_MS = 5 * 60 * 1000;

interface CachedVersion {
  version: string;
  expiresAt: number;
}

let cachedManifestVersion: CachedVersion | null = null;

export function clearSoftwareVersionCache(): void {
  cachedManifestVersion = null;
}

function normalizeSemver(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const match = raw.trim().match(SEMVER_RE);
  return match ? match[1] : null;
}

interface ReleaseManifestShape {
  version?: unknown;
  channels?: {
    stable?: {
      latest?: unknown;
      version?: unknown;
    };
  };
  desktop?: {
    stable?: {
      version?: unknown;
    };
  };
}

function extractManifestVersion(doc: unknown): string | null {
  if (!doc || typeof doc !== "object") return null;
  const manifest = doc as ReleaseManifestShape;
  const candidates = [
    manifest.channels?.stable?.latest,
    manifest.channels?.stable?.version,
    manifest.desktop?.stable?.version,
    manifest.version,
  ];
  for (const candidate of candidates) {
    const parsed = normalizeSemver(candidate);
    if (parsed) return parsed;
  }
  return null;
}

export async function resolveSoftwareVersion(
  env?: Partial<Pick<Env, "RELEASES_WORKER" | "SOFTWARE_VERSION">>,
  options?: { nowMs?: number; bypassCache?: boolean },
): Promise<string> {
  const now = options?.nowMs ?? Date.now();
  if (!options?.bypassCache && cachedManifestVersion && now < cachedManifestVersion.expiresAt) {
    return cachedManifestVersion.version;
  }

  if (env?.RELEASES_WORKER) {
    try {
      const res = await env.RELEASES_WORKER.fetch(
        new Request(`${SITE_ORIGIN}/releases/manifest.json`, {
          headers: { Accept: "application/json" },
        }),
      );
      if (res.ok) {
        const parsed = extractManifestVersion(await res.json());
        if (parsed) {
          cachedManifestVersion = {
            version: parsed,
            expiresAt: now + VERSION_CACHE_TTL_MS,
          };
          return parsed;
        }
      }
    } catch {
      // Graceful fallback to env/build metadata below.
    }
  }

  const fromEnv = normalizeSemver(env?.SOFTWARE_VERSION);
  if (fromEnv) {
    return fromEnv;
  }

  return normalizeSemver(BUILD_SOFTWARE_VERSION) ?? "1.0.0";
}

export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains; preload",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; font-src 'self' data:; connect-src 'self' https://fdbase.com https://api.github.com; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'",
};

const STATIC_ASSET_EXT_RE =
  /\.(?:js|mjs|css|map|png|jpe?g|webp|gif|svg|ico|woff2?|ttf|otf|json|xml|txt|webmanifest)$/i;

const ENTRIES_BY_SLUG = new Map<string, RegistryEntry>(
  REGISTRY_SNAPSHOT.entries.map((entry) => [entry.slug, entry]),
);

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function serializeJsonLd(data: Record<string, unknown>): string {
  return JSON.stringify(data)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function normalizePathname(pathname: string): string {
  if (!pathname || pathname === "/") {
    return "/";
  }
  const trimmed = pathname.replace(/\/+$/, "");
  return trimmed || "/";
}

function isSingleArtifact(
  fdbpkg: RegistryArtifact | Record<string, RegistryArtifact> | undefined,
): fdbpkg is RegistryArtifact {
  return Boolean(fdbpkg && typeof (fdbpkg as RegistryArtifact).url === "string");
}

function getPrimaryDownloadUrl(entry: RegistryEntry): string | undefined {
  const fdbpkg = entry.artifacts?.fdbpkg;
  if (!fdbpkg) return undefined;
  if (isSingleArtifact(fdbpkg)) {
    return fdbpkg.url;
  }
  const firstArch = Object.keys(fdbpkg).sort()[0];
  return firstArch ? fdbpkg[firstArch]?.url : undefined;
}

function buildExtensionSeo(entry: RegistryEntry): RouteSeoMetadata {
  const canonicalUrl = `${SITE_ORIGIN}/extensions/${entry.slug}`;
  const speciesLabel =
    entry.species === "plugin"
      ? "Plugin"
      : entry.species === "template"
        ? "Template"
        : "Theme";
  const egressNote =
    entry.egressDomains && entry.egressDomains.length > 0
      ? `Egress allowlist: ${entry.egressDomains.join(", ")}.`
      : "Zero external network egress.";
  const title = `${entry.name["zh-CN"]} (${entry.name.en}) — FDBase Extensions`;
  const description = `${entry.description["zh-CN"]} ${entry.description.en} (${entry.tier.toUpperCase()}, v${entry.version}, ${entry.license}. ${egressNote})`;
  const twitterTitle = `${entry.name.en} — FDBase ${speciesLabel} (v${entry.version})`;
  const twitterDescription = `${entry.description.en} ${egressNote}`;
  const downloadUrl = getPrimaryDownloadUrl(entry);

  const jsonLd: Record<string, unknown> = {
    "@context": "https://schema.org",
    "@type": "SoftwareApplication",
    name: entry.name.en,
    alternateName: entry.name["zh-CN"],
    identifier: entry.id,
    applicationCategory:
      entry.species === "plugin" ? "DeveloperApplication" : "BusinessApplication",
    applicationSubCategory: `FDBase ${speciesLabel} (${entry.tier})`,
    operatingSystem: entry.platforms.join(", "),
    softwareVersion: entry.version,
    softwareRequirements: `FDBase >= ${entry.minHostVersion}`,
    license: `https://spdx.org/licenses/${entry.license}`,
    url: canonicalUrl,
    codeRepository: entry.repository,
    description: entry.description.en,
    offers: {
      "@type": "Offer",
      price: "0",
      priceCurrency: "USD",
    },
  };
  if (downloadUrl) {
    jsonLd.downloadUrl = downloadUrl;
  }

  return {
    title,
    description,
    canonicalUrl,
    ogTitle: title,
    ogDescription: description,
    ogUrl: canonicalUrl,
    twitterTitle,
    twitterDescription,
    status: 200,
    jsonLd,
  };
}

function parseSingleSubSlug(pathname: string, prefix: string): string {
  const rawSlug = pathname.slice(prefix.length);
  if (!rawSlug || rawSlug.includes("/")) {
    return "";
  }
  try {
    return decodeURIComponent(rawSlug).trim();
  } catch {
    return "";
  }
}

interface StaticRouteSeoConfig {
  canonicalPath: string;
  title: string;
  description: string;
  twitterTitle: string;
  twitterDescription: string;
  ogImage?: string;
  jsonLd: Record<string, unknown>;
}

function toRouteSeo(
  cfg: StaticRouteSeoConfig,
  overrides?: { status?: 200 | 404; robots?: string; softwareVersion?: string },
): RouteSeoMetadata {
  const canonicalUrl = `${SITE_ORIGIN}${cfg.canonicalPath}`;
  const jsonLd: Record<string, unknown> = {
    "@context": "https://schema.org",
    ...cfg.jsonLd,
    url: canonicalUrl,
  };
  if (overrides?.softwareVersion) {
    if ("softwareVersion" in jsonLd) {
      jsonLd.softwareVersion = overrides.softwareVersion;
    }
    if (
      jsonLd.mainEntity &&
      typeof jsonLd.mainEntity === "object" &&
      "softwareVersion" in (jsonLd.mainEntity as Record<string, unknown>)
    ) {
      jsonLd.mainEntity = {
        ...(jsonLd.mainEntity as Record<string, unknown>),
        softwareVersion: overrides.softwareVersion,
      };
    }
  }
  return {
    title: cfg.title,
    description: cfg.description,
    canonicalUrl,
    ogTitle: cfg.title,
    ogDescription: cfg.description,
    ogUrl: canonicalUrl,
    ogImage: cfg.ogImage,
    twitterTitle: cfg.twitterTitle,
    twitterDescription: cfg.twitterDescription,
    twitterImage: cfg.ogImage,
    status: overrides?.status ?? 200,
    robots: overrides?.robots,
    jsonLd,
  };
}

const SOLUTIONS_OVERVIEW_SEO: StaticRouteSeoConfig = {
  canonicalPath: "/solutions",
  title: "行业样板与解决方案 — FDBase",
  description:
    "FDBase 四大商业行业精装样板房（1 号外贸中后端防飞单、2 号零信任律所办案、3 号全案装修与工装、4 号离散制造与定制 OEM 工厂，24 张 1440×900 实机界面可验）与开源起步蓝图。",
  twitterTitle: "FDBase Industry Solutions — Commercial Fit-Out Showrooms & Starters",
  twitterDescription:
    "Inspect 4 live commercial Fit-Out showrooms for B2B Foreign Trade, Zero-Trust Law Firms, Interior Design & Build, and Discrete OEM Manufacturing (signed .fdbpkg).",
  jsonLd: {
    "@type": "CollectionPage",
    name: "FDBase Industry Solutions",
    description:
      "Commercial vertical Fit-Out showrooms (B2B Foreign Trade, Zero-Trust Law Firm, Interior Design & Build, Discrete OEM Manufacturing) and open-source starter blueprints built on FDBase.",
    hasPart: [
      {
        "@type": "SoftwareApplication",
        name: "B2B Foreign Trade Mid/Back-Office & Anti-Leakage Fit-Out",
        url: `${SITE_ORIGIN}/solutions/trade`,
      },
      {
        "@type": "SoftwareApplication",
        name: "Zero-Trust Law Firm Matter Governance & DD Audit Fit-Out",
        url: `${SITE_ORIGIN}/solutions/law-firm`,
      },
      {
        "@type": "SoftwareApplication",
        name: "Interior Design & Build Multi-Site Gantt & Margin Control Fit-Out",
        url: `${SITE_ORIGIN}/solutions/interior-renovation`,
      },
      {
        "@type": "SoftwareApplication",
        name: "Discrete Manufacturing & OEM Factory BOM Costing & Gantt Fit-Out",
        url: `${SITE_ORIGIN}/solutions/oem-manufacturing`,
      },
      {
        "@type": "SoftwareApplication",
        name: "Omnichannel B2B Sales & AI Pre-Sales CRM",
        url: `${SITE_ORIGIN}/solutions/sales-crm`,
      },
      {
        "@type": "SoftwareApplication",
        name: "Zero-Leak Enterprise Private Knowledge Base",
        url: `${SITE_ORIGIN}/solutions/enterprise-kb`,
      },
    ],
  },
};

const TRADE_SOLUTION_SEO: StaticRouteSeoConfig = {
  canonicalPath: "/solutions/trade",
  title: "B2B 外贸中后端经营与防飞单商业精装 — FDBase 行业样板房",
  description:
    "与前端获客解耦的 B2B 外贸商业精装样板房（签名 .fdbpkg 交付）：6 张 1440×900 实机画面展示底价物理剥敏、超 10% 折扣 L1 审批、三单一致性审单、买家免登录对账、离职一键交接与老板真实毛利驾驶舱。",
  twitterTitle: "B2B Foreign Trade Operations & Anti-Leakage Fit-Out — FDBase",
  twitterDescription:
    "Commercial B2B export Fit-Out (.fdbpkg): factory cost masking, >10% discount HITL, 3-doc matrix audit, passwordless buyer portal, atomic handover, and executive margin cockpit.",
  ogImage: `${SITE_ORIGIN}/screenshots/fitouts/foreign-trade/06-trade-ceo-cockpit.webp`,
  jsonLd: {
    "@type": "SoftwareApplication",
    name: "FDBase B2B Foreign Trade Commercial Fit-Out",
    applicationCategory: "BusinessApplication",
    operatingSystem: "Linux, macOS, Windows, Android, iOS, Web",
    softwareVersion: "1.1.0",
    description:
      "Commercial Layer-4 Fit-Out (.fdbpkg) for B2B export mid/back-office operations on the open-source FDBase core: regional OSP isolation, factory cost PSP masking, HITL discount gates, cross-doc matrix audit, passwordless buyer reconciliation, and CEO margin cockpit.",
  },
};

const LAW_FIRM_SOLUTION_SEO: StaticRouteSeoConfig = {
  canonicalPath: "/solutions/law-firm",
  title: "律所零信任智能办案与防串权商业精装 — FDBase 行业样板房",
  description:
    "部署在律所自有服务器机房的零信任商业精装样板房（签名 .fdbpkg 交付）：6 张 1440×900 实机画面展示 LIT/CORP/IP 案件组物理防串权、直接利冲硬拦截、批量合同尽调逐页溯源、P0 审限红灯、委托人免登录门户与律师离职零漏庭交接。",
  twitterTitle: "Zero-Trust Law Firm Legal Operations Fit-Out — FDBase",
  twitterDescription:
    "On-premise commercial Law Firm Fit-Out (.fdbpkg): Chinese-wall matter isolation, conflict hard blocks, page-cited M&A DD matrix, P0 deadlines, client portal, and zero-miss handovers.",
  ogImage: `${SITE_ORIGIN}/screenshots/fitouts/law-firm/06-law-ceo-cockpit.webp`,
  jsonLd: {
    "@type": "SoftwareApplication",
    name: "FDBase Zero-Trust Law Firm Commercial Fit-Out",
    applicationCategory: "BusinessApplication",
    operatingSystem: "Linux, macOS, Windows, Android, iOS, Web",
    softwareVersion: "1.1.0",
    description:
      "Commercial Layer-4 Fit-Out (.fdbpkg) for commercial law firms on the open-source FDBase core: mutual LIT/CORP/IP_INTL Chinese-wall isolation, conflict-of-interest HITL blocks, page-cited batch contract auditing, P0 statutory deadlines, passwordless client portal, and atomic departure handovers.",
  },
};

const INTERIOR_RENOVATION_SOLUTION_SEO: StaticRouteSeoConfig = {
  canonicalPath: "/solutions/interior-renovation",
  title: "全案装修与工装多工地管控商业精装 — FDBase 行业样板房",
  description:
    "面向 20–300 人全案家装与商业工装企业的私有化商业精装样板房（签名 .fdbpkg 交付）：6 张 1440×900 实机画面展示多工地施工甘特、片区隔离与主材底价物理剥敏、≥¥2 万增项 L1 审批、图纸 vs 预算防漏项、业主免登录签认与单工地动态真实毛利驾驶舱。",
  twitterTitle: "Interior Design & Build Multi-Site Operations Fit-Out — FDBase",
  twitterDescription:
    "Commercial Interior Renovation & Commercial Fit-Out (.fdbpkg): multi-site Gantt, supplier floor-cost masking, >=CNY 20K change-order HITL, BOQ omission checks, passwordless owner sign-off, and per-site net profit cockpit.",
  ogImage: `${SITE_ORIGIN}/screenshots/fitouts/interior-renovation/06-reno-ceo-cockpit.webp`,
  jsonLd: {
    "@type": "SoftwareApplication",
    name: "FDBase Interior Design & Build Commercial Fit-Out",
    applicationCategory: "BusinessApplication",
    operatingSystem: "Linux, macOS, Windows, Android, iOS, Web",
    softwareVersion: "1.1.0",
    description:
      "Commercial Layer-4 Fit-Out (.fdbpkg) for interior design and build contractors on the open-source FDBase core: multi-site ext-pm Gantt scheduling, regional OSP isolation, supplier-cost and net-margin PSP masking, change-order and procurement HITL gates, passwordless owner e-sign portals, and executive true-margin cockpit.",
  },
};

const OEM_MANUFACTURING_SOLUTION_SEO: StaticRouteSeoConfig = {
  canonicalPath: "/solutions/oem-manufacturing",
  title: "离散制造与定制 OEM 工厂商业精装 — FDBase 行业样板房",
  description:
    "512MB 起步部署在工厂纯内网的离散制造与定制 OEM 商业精装样板房（签名 .fdbpkg 交付）：6 张 1440×900 实机画面展示多产线排产甘特、事业部与原料底价物理剥敏、超目标价采购 L1 审批、图纸 BOM 防漏算、供应商免登录比价与单产线毛利呆滞料驾驶舱。",
  twitterTitle: "Discrete Manufacturing & OEM Factory Operations Fit-Out — FDBase",
  twitterDescription:
    "Plant-intranet OEM Manufacturing Fit-Out (.fdbpkg): CAD BOM revision audit, raw-material cost masking, anti-kickback supplier portal, multi-line Gantt, and per-line net profit & stagnant stock cockpit.",
  ogImage: `${SITE_ORIGIN}/screenshots/fitouts/oem-manufacturing/06-mfg-ceo-cockpit.webp`,
  jsonLd: {
    "@type": "SoftwareApplication",
    name: "FDBase Discrete Manufacturing & OEM Factory Commercial Fit-Out",
    applicationCategory: "BusinessApplication",
    operatingSystem: "Linux, macOS, Windows, Android, iOS, Web",
    softwareVersion: "1.1.0",
    description:
      "Commercial Layer-4 Fit-Out (.fdbpkg) for discrete OEM/ODM factories on the open-source FDBase core: multi-line ext-pm Gantt scheduling, plant-unit OSP isolation, raw-material and target-cost PSP masking, OEM quote and supplier PO HITL gates, passwordless anti-kickback supplier bidding portals, and per-line true-margin & stagnant-stock cockpit.",
  },
};

const SOLUTIONS_BY_SLUG = new Map<string, StaticRouteSeoConfig>([
  ["trade", TRADE_SOLUTION_SEO],
  ["foreign-trade", TRADE_SOLUTION_SEO],
  ["law-firm", LAW_FIRM_SOLUTION_SEO],
  ["interior-renovation", INTERIOR_RENOVATION_SOLUTION_SEO],
  ["renovation", INTERIOR_RENOVATION_SOLUTION_SEO],
  ["oem-manufacturing", OEM_MANUFACTURING_SOLUTION_SEO],
  ["manufacturing", OEM_MANUFACTURING_SOLUTION_SEO],
  [
    "sales-crm",
    {
      canonicalPath: "/solutions/sales-crm",
      title: "全渠道 B2B 销售与 AI 售前 CRM — FDBase 行业样板",
      description:
        "把微信、钉钉、Slack 与 WhatsApp 客户线索沉淀到统一商机看板，由 AI 协助售前跟进并在特批折扣与合同回写前强制走人工审批。",
      twitterTitle: "Omnichannel B2B Sales & AI Pre-Sales CRM — FDBase Solution",
      twitterDescription:
        "Capture WeChat, DingTalk, Slack, and WhatsApp leads into a unified deal pipeline with AI qualification and HITL discount approvals.",
      jsonLd: {
        "@type": "SoftwareApplication",
        name: "FDBase Omnichannel B2B Sales & AI Pre-Sales CRM Solution",
        applicationCategory: "BusinessApplication",
        operatingSystem: "Linux, macOS, Windows, Android, iOS, Web",
        softwareVersion: BUILD_SOFTWARE_VERSION,
        license: LICENSE_URL,
        codeRepository: "https://github.com/fdbase/fdbase-plugins",
        description:
          "Omnichannel B2B sales pipeline combining crm-pipeline with pure-Rust Feishu, WeCom, Email, and Webhook Ingest sidecar plugins.",
        offers: {
          "@type": "Offer",
          price: "0",
          priceCurrency: "USD",
        },
      },
    },
  ],
  [
    "enterprise-kb",
    {
      canonicalPath: "/solutions/enterprise-kb",
      title: "零泄密企业私有知识库与会议沉淀 — FDBase 行业样板",
      description:
        "原样镜像飞书云文档、Notion 与 Confluence 权限，结合公开群聊最小交集 RAG 护栏与桌面端双轨会议纪要，确保 AI 检索永不越权。",
      twitterTitle: "Zero-Leak Enterprise Private Knowledge Base — FDBase Solution",
      twitterDescription:
        "Mirror Feishu Docs, Notion, and Confluence ACLs with public #channel minimal-intersection RAG guardrails and local meeting capture.",
      jsonLd: {
        "@type": "SoftwareApplication",
        name: "FDBase Zero-Leak Enterprise Private Knowledge Base Solution",
        applicationCategory: "BusinessApplication",
        operatingSystem: "Linux, macOS, Windows, Android, iOS, Web",
        softwareVersion: BUILD_SOFTWARE_VERSION,
        license: LICENSE_URL,
        codeRepository: "https://github.com/fdbase/fdbase-plugins",
        description:
          "ACL-mirrored enterprise knowledge base combining kb-wiki-ops, pure-Rust Feishu Workspace Connector, and Office Refinery with public-channel RAG isolation.",
        offers: {
          "@type": "Offer",
          price: "0",
          priceCurrency: "USD",
        },
      },
    },
  ],
]);

const COMPARE_OVERVIEW_SEO: StaticRouteSeoConfig = {
  canonicalPath: "/compare",
  title: "选型对比 — FDBase",
  description:
    "坦诚、基于工程事实的架构选型对比：对比 Palantir Foundry、Dify / n8n / Coze 工作流工具，以及飞书 / 钉钉 / Slack 办公协同生态。",
  twitterTitle: "FDBase Honest Architecture Comparisons",
  twitterDescription:
    "Engineering-grounded comparisons of FDBase vs Palantir Foundry, Dify/n8n/Coze workflow builders, and how FDBase complements Feishu, DingTalk, and Slack.",
  jsonLd: {
    "@type": "CollectionPage",
    name: "FDBase Honest Architecture Comparisons",
    description:
      "Honest architectural comparisons covering deployment footprint, data sovereignty, HITL action governance, and best-fit scenarios.",
    hasPart: [
      {
        "@type": "TechArticle",
        name: "FDBase vs Palantir Foundry",
        url: `${SITE_ORIGIN}/compare/foundry`,
      },
      {
        "@type": "TechArticle",
        name: "FDBase vs Dify / n8n / Coze",
        url: `${SITE_ORIGIN}/compare/workflow`,
      },
      {
        "@type": "TechArticle",
        name: "FDBase with Feishu / DingTalk / Slack",
        url: `${SITE_ORIGIN}/compare/im`,
      },
    ],
  },
};

const COMPARE_BY_SLUG = new Map<string, StaticRouteSeoConfig>([
  [
    "foundry",
    {
      canonicalPath: "/compare/foundry",
      title: "FDBase vs Palantir Foundry — 坦诚架构对比",
      description:
        "何时选择 Palantir Foundry，何时选择 Apache-2.0 单二进制 Rust + 标准 PostgreSQL 17、512 MB 内存即可运行的 FDBase 开源企业数据本体基座。",
      twitterTitle: "FDBase vs Palantir Foundry — Honest Comparison",
      twitterDescription:
        "Compare enterprise ontology architecture, deployment footprint, Apache-2.0 sovereignty, and total cost between FDBase and Palantir Foundry.",
      jsonLd: {
        "@type": "TechArticle",
        name: "FDBase vs Palantir Foundry — Honest Architecture Comparison",
        headline: "FDBase vs Palantir Foundry",
        description:
          "Engineering-grounded comparison of Palantir Foundry and FDBase across ontology modeling, PostgreSQL 17 simplicity, licensing, and FDE delivery.",
        about: ["FDBase", "Palantir Foundry"],
      },
    },
  ],
  [
    "workflow",
    {
      canonicalPath: "/compare/workflow",
      title: "FDBase vs Dify / n8n / Coze — 坦诚架构对比",
      description:
        "对比 Prompt/工作流编排工具与 OS 级企业数据本体、双 UID 安全微核、原生客户端和可升级 `.fdbpkg` 行业精装包，并说明何时互补或替代。",
      twitterTitle: "FDBase vs Dify / n8n / Coze — Honest Comparison",
      twitterDescription:
        "Understand where workflow builders shine and when you need FDBase's enterprise data ontology, Dual-UID security kernel, and HITL governance.",
      jsonLd: {
        "@type": "TechArticle",
        name: "FDBase vs Dify / n8n / Coze — Honest Architecture Comparison",
        headline: "FDBase vs Dify, n8n & Coze",
        description:
          "Architectural comparison between AI workflow orchestrators (Dify, n8n, Coze) and FDBase's enterprise data ontology and action kernel.",
        about: ["FDBase", "Dify", "n8n", "Coze"],
      },
    },
  ],
  [
    "im",
    {
      canonicalPath: "/compare/im",
      title: "FDBase 与飞书 / 钉钉 / Slack — 协同架构对比",
      description:
        "FDBase 不是替代你的办公 IM，而是把飞书、钉钉、Slack 变成轻量交互前端与知识源，让企业本体、审批和 AI 行动治理留在你自己的 PostgreSQL 中。",
      twitterTitle: "FDBase with Feishu / DingTalk / Slack — Architecture Guide",
      twitterDescription:
        "FDBase complements Feishu, DingTalk, and Slack as thin chat front-ends while keeping enterprise ontology, HITL approvals, and audit trails in your PG17.",
      jsonLd: {
        "@type": "TechArticle",
        name: "FDBase with Feishu / DingTalk / Slack — Honest Architecture Comparison",
        headline: "FDBase with Feishu, DingTalk & Slack",
        description:
          "How FDBase turns existing workplace IM platforms into thin approval and query front-ends without surrendering enterprise data sovereignty.",
        about: ["FDBase", "Feishu", "DingTalk", "Slack"],
      },
    },
  ],
]);

const WAVE2_STATIC_ROUTES = new Map<string, StaticRouteSeoConfig>([
  [
    "/playground",
    {
      canonicalPath: "/playground",
      title: "30 秒零登录交互演练场 — FDBase Playground",
      description:
        "无需登录即可在浏览器亲手体验 FDBase 两大护城河：公开群聊防泄密与 HITL 人工审批回写闭环，以及 L4 行业精装升级永不覆盖 L5 租户定制。",
      twitterTitle: "FDBase 30-Second Interactive Playground (Zero Login)",
      twitterDescription:
        "Test FDBase's public #channel RAG guardrail, HITL ERP writeback approval loop, and non-destructive L4/L5 overlay upgrades right in your browser.",
      jsonLd: {
        "@type": "WebApplication",
        name: "FDBase Interactive Ontology & HITL Playground",
        applicationCategory: "DeveloperApplication",
        operatingSystem: "Web",
        softwareVersion: BUILD_SOFTWARE_VERSION,
        license: LICENSE_URL,
        description:
          "Zero-login browser playground demonstrating FDBase's public #channel minimal-intersection RAG guard, HITL approval audit loop, and RFC 7396 overlay upgrades.",
        featureList: [
          "Public #channel minimal-intersection RAG guard simulator",
          "HITL ERP writeback approval card and immutable audit ledger",
          "RFC 7396 Base <- Fit-Out <- Tenant Overlay zero-overwrite upgrade & rollback simulator",
        ],
        offers: {
          "@type": "Offer",
          price: "0",
          priceCurrency: "USD",
        },
      },
    },
  ],
  [
    "/security",
    {
      canonicalPath: "/security",
      title: "企业信息安全评审单 — FDBase Security",
      description:
        "面向企业 InfoSec 与 CTO 的单页可打印安全评审单：双 UID 10001/10002 隔离、OSP/PSP 与 HITL 门禁、双层 Ed25519 与 Cosign/SLSA/SBOM 供应链验证及零遥测承诺。",
      twitterTitle: "FDBase Enterprise Security & InfoSec Review Packet",
      twitterDescription:
        "Print-ready security dossier covering Dual-UID 10001/10002 isolation, OSP/PSP & HITL guardrails, Ed25519 + Cosign/SLSA/SBOM verification, and zero telemetry.",
      jsonLd: {
        "@type": "TechArticle",
        name: "FDBase Enterprise Security & InfoSec Review Packet",
        headline: "FDBase Enterprise Security Review Packet",
        description:
          "Verifiable enterprise security architecture covering Dual-UID process isolation, PostgreSQL 17 Space ACL, HITL approvals, Ed25519 signed updates, Cosign/SLSA/SBOM, and zero telemetry.",
      },
    },
  ],
  [
    "/changelog",
    {
      canonicalPath: "/changelog",
      title: "更新日志 — FDBase Changelog",
      description:
        "追踪 FDBase 开源矩阵、核心微核、Open Enterprise Ontology、ADR-0005 扩展生态、桌面端与原生移动端各版本的工程里程碑与签名发布动态。",
      twitterTitle: "FDBase Engineering Changelog & Releases",
      twitterDescription:
        "Chronological release milestones across the 7-repository FDBase Apache-2.0 matrix, signed registry, and live stable manifest feed.",
      jsonLd: {
        "@type": "WebPage",
        name: "FDBase Engineering Changelog",
        description:
          "Chronological engineering release log for the FDBase Rust microkernel, 15 Obsidian-style Core Plugins, and 7 pure-Rust sidecar plugins with Atom/RSS feeds.",
        mainEntity: {
          "@type": "SoftwareApplication",
          name: "FDBase",
          softwareVersion: BUILD_SOFTWARE_VERSION,
          url: `${SITE_ORIGIN}/`,
        },
      },
    },
  ],
  [
    "/fde",
    {
      canonicalPath: "/fde",
      title: "FDE 伙伴与行业交付中心 — FDBase",
      description:
        "连接前置部署工程师（FDE）、行业顾问与企业团队：一次封装行业 `.fdbpkg` 精装包即可在多家客户零分叉交付，或直达 FDE 学院学习认证。",
      twitterTitle: "FDBase FDE Partner & Turnkey Delivery Hub",
      twitterDescription:
        "Dual-track hub for Forward Deployed Engineers building reusable .fdbpkg industry Fit-Outs and enterprise teams comparing free self-hosting with FDE delivery.",
      jsonLd: {
        "@type": "WebPage",
        name: "FDBase Forward Deployed Engineer (FDE) Partner & Delivery Hub",
        description:
          "Connect Forward Deployed Engineers and enterprise teams around Apache-2.0 self-hosting, reusable .fdbpkg industry Fit-Outs, and FDE Academy training.",
      },
    },
  ],
  [
    "/docs",
    {
      canonicalPath: "/docs",
      title: "快速上手文档 — FDBase Docs",
      description:
        "5 篇高频实战指南：60 秒私有部署、安装首个知识库/IM 连接器、套用行业精装包并保留 L5 定制、配对桌面/移动端，以及构建与签名自定义 `.fdbpkg`。",
      twitterTitle: "FDBase Quickstart Documentation & Guides",
      twitterDescription:
        "Five practical quickstart guides covering 60-second Docker self-hosting, connectors, Fit-Out packs, native clients, and building signed .fdbpkg extensions.",
      jsonLd: {
        "@type": "TechArticle",
        name: "FDBase Quickstart Documentation",
        headline: "FDBase Quickstart Guides & Reference",
        description:
          "Step-by-step quickstart documentation for deploying FDBase, installing verified extensions, applying industry Fit-Outs, pairing clients, and publishing signed .fdbpkg artifacts.",
      },
    },
  ],
]);

const NOT_FOUND_SEO: StaticRouteSeoConfig = {
  canonicalPath: "/",
  title: "页面未找到 — FDBase",
  description:
    "请求的页面不存在。返回 FDBase 首页浏览开源、可自由拼装的个人与企业 AI 数字化底座。",
  twitterTitle: "Page Not Found — FDBase",
  twitterDescription:
    "The requested page does not exist. Return to FDBase to explore the open-source modular AI digital base.",
  jsonLd: {
    "@type": "WebPage",
    name: "Page Not Found — FDBase",
    description:
      "The requested page was not found on fdbase.com.",
  },
};

export function resolveRouteSeo(
  rawPathname: string,
  softwareVersion: string = BUILD_SOFTWARE_VERSION,
): RouteSeoMetadata {
  const pathname = normalizePathname(rawPathname);

  const staticWave2 = WAVE2_STATIC_ROUTES.get(pathname);
  if (staticWave2) {
    return toRouteSeo(staticWave2, { softwareVersion });
  }

  if (pathname === "/solutions") {
    return toRouteSeo(SOLUTIONS_OVERVIEW_SEO, { softwareVersion });
  }

  if (pathname.startsWith("/solutions/")) {
    const slug = parseSingleSubSlug(pathname, "/solutions/");
    const matched = slug ? SOLUTIONS_BY_SLUG.get(slug) : undefined;
    if (matched) {
      return toRouteSeo(matched, { softwareVersion });
    }
    return toRouteSeo(SOLUTIONS_OVERVIEW_SEO, { status: 404, robots: "noindex", softwareVersion });
  }

  if (pathname === "/compare") {
    return toRouteSeo(COMPARE_OVERVIEW_SEO, { softwareVersion });
  }

  if (pathname.startsWith("/compare/")) {
    const slug = parseSingleSubSlug(pathname, "/compare/");
    const matched = slug ? COMPARE_BY_SLUG.get(slug) : undefined;
    if (matched) {
      return toRouteSeo(matched, { softwareVersion });
    }
    return toRouteSeo(COMPARE_OVERVIEW_SEO, { status: 404, robots: "noindex", softwareVersion });
  }

  if (pathname === "/") {
    const title = "FDBase — 开源、可自由拼装的个人与企业 AI 数字化底座";
    const description =
      `1 个 512MB 不可变 Rust 安全微核（Rust + PG17 + S3），内置 ${CORE_PLUGINS.length} 项 Obsidian 式核心插件与纯 Rust 扩展生态，开箱自选个人或企业模式，卸载绝不删数据。`;
    const twitterTitle = "FDBase — Open-Source Modular AI Base for Personal & Enterprise";
    const twitterDescription =
      `One 512 MB immutable Rust security microkernel (Rust + PG17 + S3) with ${CORE_PLUGINS.length} Obsidian-style Core Plugins and modular presets—uninstalling never deletes your data.`;
    return {
      title,
      description,
      canonicalUrl: `${SITE_ORIGIN}/`,
      ogTitle: title,
      ogDescription: description,
      ogUrl: `${SITE_ORIGIN}/`,
      twitterTitle,
      twitterDescription,
      status: 200,
      jsonLd: {
        "@context": "https://schema.org",
        "@type": "SoftwareApplication",
        name: "FDBase",
        applicationCategory: "BusinessApplication",
        operatingSystem: "Linux, macOS, Windows, Android, iOS, Web",
        softwareVersion,
        license: LICENSE_URL,
        url: `${SITE_ORIGIN}/`,
        downloadUrl: `${SITE_ORIGIN}/download`,
        codeRepository: "https://github.com/fdbase/fdbase",
        description: twitterDescription,
        offers: {
          "@type": "Offer",
          price: "0",
          priceCurrency: "USD",
        },
      },
    };
  }

  if (pathname === "/extensions") {
    const total = REGISTRY_SNAPSHOT.entries.length;
    const presetCount = REGISTRY_SNAPSHOT.presets.length;
    const coreCount = CORE_PLUGINS.length;
    const plugins = REGISTRY_SNAPSHOT.entries.filter((e) => e.species === "plugin").length;
    const templates = REGISTRY_SNAPSHOT.entries.filter((e) => e.species === "template").length;
    const themes = REGISTRY_SNAPSHOT.entries.filter((e) => e.species === "theme").length;
    const title = `应用商店 (${total}) — FDBase`;
    const description = `内置 ${coreCount} 项 Obsidian 式核心插件与 ${presetCount} 套预制组合，并汇集 ${total} 款精选签名扩展（${plugins} 款纯 Rust 插件、${templates} 款模板、${themes} 款 OKLCH 主题），按需装卸绝不删数据。`;
    const twitterTitle = `FDBase Core Plugins (${coreCount}), Presets (${presetCount}) & Extensions (${total})`;
    const twitterDescription = `${coreCount} Obsidian-style built-in Core Plugins, ${presetCount} ready-to-run presets, and ${total} curated Ed25519-signed entries (${plugins} pure-Rust sidecars, ${templates} templates, ${themes} OKLCH themes).`;
    return {
      title,
      description,
      canonicalUrl: `${SITE_ORIGIN}/extensions`,
      ogTitle: title,
      ogDescription: description,
      ogUrl: `${SITE_ORIGIN}/extensions`,
      twitterTitle,
      twitterDescription,
      status: 200,
      jsonLd: {
        "@context": "https://schema.org",
        "@type": "SoftwareApplication",
        name: "FDBase Extensions Directory",
        applicationCategory: "DeveloperApplication",
        operatingSystem: "Web, Desktop, Mobile",
        softwareVersion,
        license: LICENSE_URL,
        url: `${SITE_ORIGIN}/extensions`,
        codeRepository: "https://github.com/fdbase/fdbase-plugins",
        description: twitterDescription,
        featureList: [
          `${coreCount} Obsidian-style built-in Core Plugins`,
          `${presetCount} official Personal & Enterprise declarative presets`,
          `${plugins} curated pure-Rust Wire v2 sidecar plugins`,
          `${templates} zero-code declarative industry templates`,
          `${themes} pure-JSON OKLCH Tone UI themes`,
          "Ed25519 signed catalog feed at https://fdbase.com/registry/index.json",
        ],
        offers: {
          "@type": "Offer",
          price: "0",
          priceCurrency: "USD",
        },
      },
    };
  }

  if (pathname.startsWith("/extensions/")) {
    const rawSlug = pathname.slice("/extensions/".length);
    let slug = "";
    if (!rawSlug.includes("/")) {
      try {
        slug = decodeURIComponent(rawSlug).trim();
      } catch {
        slug = "";
      }
    }
    const entry = slug ? ENTRIES_BY_SLUG.get(slug) : undefined;
    if (entry) {
      return buildExtensionSeo(entry);
    }

    const fallbackTitle = "未找到该扩展 — FDBase Extensions Directory";
    const fallbackDescription =
      "请求的扩展未在 FDBase 官方 Ed25519 签名目录中找到。浏览全部已认证的 Apache-2.0 纯 Rust 插件、零代码模板与 OKLCH 主题。";
    const fallbackTwitterTitle = "Extension Not Found — FDBase Extensions Directory";
    const fallbackTwitterDescription =
      "The requested extension was not found in the official Ed25519-signed FDBase Registry. Browse all curated pure-Rust plugins, templates, and OKLCH themes.";
    return {
      title: fallbackTitle,
      description: fallbackDescription,
      canonicalUrl: `${SITE_ORIGIN}/extensions`,
      ogTitle: fallbackTitle,
      ogDescription: fallbackDescription,
      ogUrl: `${SITE_ORIGIN}/extensions`,
      twitterTitle: fallbackTwitterTitle,
      twitterDescription: fallbackTwitterDescription,
      status: 404,
      robots: "noindex",
      jsonLd: {
        "@context": "https://schema.org",
        "@type": "SoftwareApplication",
        name: "FDBase Extensions Directory",
        applicationCategory: "DeveloperApplication",
        operatingSystem: "Web, Desktop, Mobile",
        softwareVersion,
        license: LICENSE_URL,
        url: `${SITE_ORIGIN}/extensions`,
        codeRepository: "https://github.com/fdbase/fdbase-plugins",
        description: fallbackTwitterDescription,
        offers: {
          "@type": "Offer",
          price: "0",
          priceCurrency: "USD",
        },
      },
    };
  }

  if (pathname === "/download") {
    const title = "下载 FDBase";
    const description =
      "个人 1 分钟极速启动（fdbase local up / docker-compose.personal.yml + 桌面端），或通过 Docker、Linux systemd、Kubernetes 与源码进行企业四态私有部署。";
    const twitterTitle = "FDBase — Download, Personal Quickstart & Enterprise Self-Host";
    const twitterDescription =
      "Launch Personal mode in 1 minute with fdbase local up or Desktop apps, or deploy Enterprise clusters via Docker, Linux systemd, or Kubernetes.";
    return {
      title,
      description,
      canonicalUrl: `${SITE_ORIGIN}/download`,
      ogTitle: title,
      ogDescription: description,
      ogUrl: `${SITE_ORIGIN}/download`,
      twitterTitle,
      twitterDescription,
      status: 200,
      jsonLd: {
        "@context": "https://schema.org",
        "@type": "SoftwareApplication",
        name: "FDBase Clients & Server Deployment",
        applicationCategory: "BusinessApplication",
        operatingSystem: "macOS, Windows, Linux, Android, iOS, Docker, Kubernetes",
        softwareVersion,
        license: LICENSE_URL,
        url: `${SITE_ORIGIN}/download`,
        downloadUrl: "https://github.com/fdbase/desktop/releases/latest",
        codeRepository: "https://github.com/fdbase/desktop",
        description: twitterDescription,
        offers: {
          "@type": "Offer",
          price: "0",
          priceCurrency: "USD",
        },
      },
    };
  }

  if (pathname === "/architecture") {
    const title = "安全与信任 — FDBase";
    const description =
      "了解 FDBase Rust 安全微核如何在标准 PostgreSQL 上轻量运行，如何在底层强制执行权限与人工审批，并保障自由定制后升级永不覆盖。";
    const twitterTitle = "FDBase — How It Works & Security";
    const twitterDescription =
      "Learn how FDBase's Rust microkernel runs lightly on standard PostgreSQL, enforces permissions and human approvals at the core, and preserves customizations across upgrades.";
    return {
      title,
      description,
      canonicalUrl: `${SITE_ORIGIN}/architecture`,
      ogTitle: title,
      ogDescription: description,
      ogUrl: `${SITE_ORIGIN}/architecture`,
      twitterTitle,
      twitterDescription,
      status: 200,
      jsonLd: {
        "@context": "https://schema.org",
        "@type": "SoftwareApplication",
        name: "FDBase Architecture & Security Whitepaper",
        applicationCategory: "DeveloperApplication",
        operatingSystem: "Linux, macOS, Windows, Android, iOS, Web",
        softwareVersion,
        license: LICENSE_URL,
        url: `${SITE_ORIGIN}/architecture`,
        codeRepository: "https://github.com/fdbase/fdbase",
        description: twitterDescription,
        offers: {
          "@type": "Offer",
          price: "0",
          priceCurrency: "USD",
        },
      },
    };
  }

  return toRouteSeo(NOT_FOUND_SEO, { status: 404, robots: "noindex", softwareVersion });
}

function replaceOrInsertMeta(
  html: string,
  attrName: "name" | "property",
  attrValue: string,
  content: string,
): string {
  const escapedContent = escapeHtml(content);
  const tag = `<meta ${attrName}="${attrValue}" content="${escapedContent}" />`;
  const escapedAttrValue = attrValue.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(
    `<meta\\b[^>]*\\b${attrName}=["']${escapedAttrValue}["'][^>]*>`,
    "i",
  );
  if (pattern.test(html)) {
    return html.replace(pattern, () => tag);
  }
  return html.replace(/<\/head>/i, () => `    ${tag}\n  </head>`);
}

function replaceOrInsertCanonical(html: string, canonicalUrl: string): string {
  const tag = `<link rel="canonical" href="${escapeHtml(canonicalUrl)}" />`;
  const pattern = /<link\b[^>]*\brel=["']canonical["'][^>]*>/i;
  if (pattern.test(html)) {
    return html.replace(pattern, () => tag);
  }
  return html.replace(/<\/head>/i, () => `    ${tag}\n  </head>`);
}

function replaceOrInsertTitle(html: string, title: string): string {
  const tag = `<title>${escapeHtml(title)}</title>`;
  const pattern = /<title\b[^>]*>[\s\S]*?<\/title>/i;
  if (pattern.test(html)) {
    return html.replace(pattern, () => tag);
  }
  return html.replace(/<\/head>/i, () => `    ${tag}\n  </head>`);
}

function replaceOrInsertJsonLd(html: string, jsonLd: Record<string, unknown>): string {
  const scriptTag = `<script id="fdbase-jsonld" type="application/ld+json">${serializeJsonLd(jsonLd)}</script>`;
  const existingPattern =
    /<script\b[^>]*type=["']application\/ld\+json["'][^>]*>[\s\S]*?<\/script>/i;
  if (existingPattern.test(html)) {
    return html.replace(existingPattern, () => scriptTag);
  }
  return html.replace(/<\/head>/i, () => `    ${scriptTag}\n  </head>`);
}

export function rewriteHtmlWithSeo(html: string, seo: RouteSeoMetadata): string {
  let out = html;
  out = replaceOrInsertTitle(out, seo.title);
  out = replaceOrInsertMeta(out, "name", "description", seo.description);
  out = replaceOrInsertCanonical(out, seo.canonicalUrl);
  out = replaceOrInsertMeta(out, "property", "og:title", seo.ogTitle);
  out = replaceOrInsertMeta(out, "property", "og:description", seo.ogDescription);
  out = replaceOrInsertMeta(out, "property", "og:url", seo.ogUrl);
  if (seo.ogImage) {
    out = replaceOrInsertMeta(out, "property", "og:image", seo.ogImage);
  }
  out = replaceOrInsertMeta(out, "name", "twitter:title", seo.twitterTitle);
  out = replaceOrInsertMeta(out, "name", "twitter:description", seo.twitterDescription);
  if (seo.twitterImage) {
    out = replaceOrInsertMeta(out, "name", "twitter:image", seo.twitterImage);
  }
  if (seo.robots) {
    out = replaceOrInsertMeta(out, "name", "robots", seo.robots);
  }
  out = replaceOrInsertJsonLd(out, seo.jsonLd);
  return out;
}

function applySecurityHeaders(headers: Headers): void {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
    headers.set(k, v);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    // CRITICAL INVARIANT (Redline #1): Always forward /releases* and /registry* directly to RELEASES_WORKER first.
    if (
      url.pathname === "/releases" ||
      url.pathname.startsWith("/releases/") ||
      url.pathname === "/registry" ||
      url.pathname.startsWith("/registry/")
    ) {
      return env.RELEASES_WORKER.fetch(request);
    }

    // Canonical host redirect: www.fdbase.com -> https://fdbase.com (preserving path + query).
    if (url.hostname.toLowerCase() === "www.fdbase.com") {
      const target = new URL(url.toString());
      target.protocol = "https:";
      target.hostname = "fdbase.com";
      const headers = new Headers({
        Location: target.toString(),
        "Cache-Control": "public, max-age=3600",
      });
      applySecurityHeaders(headers);
      return new Response(null, { status: 301, headers });
    }

    // Strip trailing slashes on non-root HTML routes with 301 redirect.
    if (url.pathname.length > 1 && url.pathname.endsWith("/")) {
      const strippedPath = url.pathname.replace(/\/+$/, "") || "/";
      const target = new URL(url.toString());
      target.pathname = strippedPath;
      const headers = new Headers({
        Location: target.toString(),
        "Cache-Control": "public, max-age=3600",
      });
      applySecurityHeaders(headers);
      return new Response(null, { status: 301, headers });
    }

    const method = request.method.toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      return env.ASSETS.fetch(request);
    }

    // Pass static asset requests straight through without stripping conditional headers.
    if (STATIC_ASSET_EXT_RE.test(url.pathname)) {
      return env.ASSETS.fetch(request);
    }

    // Strip conditional headers so env.ASSETS returns the full HTML shell for SEO rewriting
    // instead of a stale 304 Not Modified with an unmatched ETag.
    const assetHeaders = new Headers(request.headers);
    assetHeaders.delete("if-none-match");
    assetHeaders.delete("if-modified-since");
    const assetRequest = new Request(request.url, {
      method: "GET",
      headers: assetHeaders,
    });

    const assetResponse = await env.ASSETS.fetch(assetRequest);
    const contentType = assetResponse.headers.get("content-type") ?? "";
    if (!contentType.toLowerCase().includes("text/html")) {
      return assetResponse;
    }

    const softwareVersion = await resolveSoftwareVersion(env);
    const seo = resolveRouteSeo(url.pathname, softwareVersion);
    const originalHtml = await assetResponse.text();
    const rewrittenHtml = rewriteHtmlWithSeo(originalHtml, seo);

    const headers = new Headers(assetResponse.headers);
    headers.delete("content-length");
    headers.delete("etag");
    headers.set("Cache-Control", "public, max-age=0, must-revalidate");
    applySecurityHeaders(headers);

    const status = seo.status ?? assetResponse.status;
    return new Response(method === "HEAD" ? null : rewrittenHtml, {
      status,
      headers,
    });
  },
};
