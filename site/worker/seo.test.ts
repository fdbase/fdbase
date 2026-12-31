import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  BUILD_SOFTWARE_VERSION,
  CORE_PLUGINS,
  REGISTRY_SNAPSHOT,
} from "../src/data/registry.ts";
import worker, {
  SECURITY_HEADERS,
  clearSoftwareVersionCache,
  resolveSoftwareVersion,
  type Env,
  type Fetcher,
} from "./index.ts";

const SITE_ORIGIN = "https://fdbase.com";
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const indexHtml = fs.readFileSync(path.resolve(__dirname, "..", "index.html"), "utf8");

function createMockEnv(): {
  env: Env;
  calls: { assets: string[]; assetHeaders: Headers[]; releases: string[] };
} {
  const calls = {
    assets: [] as string[],
    assetHeaders: [] as Headers[],
    releases: [] as string[],
  };

  const releasesFetcher: Fetcher = {
    async fetch(request: Request): Promise<Response> {
      const pathname = new URL(request.url).pathname;
      calls.releases.push(pathname);
      return new Response(JSON.stringify({ origin: "releases-worker", pathname }), {
        status: 200,
        headers: { "Content-Type": "application/json; charset=utf-8" },
      });
    },
  };

  const assetsFetcher: Fetcher = {
    async fetch(request: Request): Promise<Response> {
      const pathname = new URL(request.url).pathname;
      calls.assets.push(pathname);
      calls.assetHeaders.push(new Headers(request.headers));
      if (pathname.endsWith(".js")) {
        return new Response("console.log('ok');", {
          status: 200,
          headers: { "Content-Type": "application/javascript; charset=utf-8" },
        });
      }
      return new Response(indexHtml, {
        status: 200,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "public, max-age=0, must-revalidate",
          ETag: '"raw-index-etag"',
        },
      });
    },
  };

  return {
    env: {
      ASSETS: assetsFetcher,
      RELEASES_WORKER: releasesFetcher,
    },
    calls,
  };
}

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function extractJsonLd(html: string): Record<string, unknown> {
  const match = html.match(
    /<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/i,
  );
  assert.ok(match, "Expected JSON-LD script tag in HTML response");
  return JSON.parse(match[1]) as Record<string, unknown>;
}

test("strictly forwards /releases, /releases/*, /registry, and /registry/* directly to RELEASES_WORKER (including 404 JSON misses)", async () => {
  const { env, calls } = createMockEnv();
  const paths = [
    "/releases",
    "/releases/manifest.json",
    "/releases/desktop/stable/latest-mac.yml",
    "/registry",
    "/registry/index.json",
    "/registry/index.json.sig",
  ];

  for (const pathname of paths) {
    const res = await worker.fetch(new Request(`https://fdbase.com${pathname}`), env);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "application/json; charset=utf-8");
    const body = (await res.json()) as { origin: string; pathname: string };
    assert.equal(body.origin, "releases-worker");
    assert.equal(body.pathname, pathname);
  }

  assert.deepEqual(calls.releases, paths);
  assert.equal(calls.assets.length, 0, "ASSETS must never be invoked for /releases* or /registry*");

  // Missing R2 key must return strict 404 JSON from RELEASES_WORKER, never SPA index.html
  const missingEnv: Env = {
    ASSETS: env.ASSETS,
    RELEASES_WORKER: {
      async fetch(req: Request): Promise<Response> {
        const key = new URL(req.url).pathname.replace(/^\/releases\//, "");
        return new Response(JSON.stringify({ error: "not_found", key }), {
          status: 404,
          headers: { "Content-Type": "application/json; charset=utf-8" },
        });
      },
    },
  };
  const missingRes = await worker.fetch(
    new Request("https://fdbase.com/releases/v1.0.0/missing.tar.gz"),
    missingEnv,
  );
  assert.equal(missingRes.status, 404);
  assert.equal(missingRes.headers.get("content-type"), "application/json; charset=utf-8");
  const missingBody = await missingRes.text();
  assert.doesNotMatch(missingBody, /<!doctype|<html/i);
  assert.deepEqual(JSON.parse(missingBody), {
    error: "not_found",
    key: "v1.0.0/missing.tar.gz",
  });
  assert.equal(calls.assets.length, 0, "Missing /releases/* key must never fall back to ASSETS/SPA");
});

test("resolves softwareVersion dynamically from manifest, env, and build metadata with zero hardcoded 0.9.0", async () => {
  clearSoftwareVersionCache();
  const { env: baseEnv } = createMockEnv();

  // 1. Live manifest from RELEASES_WORKER wins
  const manifestEnv: Env = {
    ASSETS: baseEnv.ASSETS,
    SOFTWARE_VERSION: "1.0.5",
    RELEASES_WORKER: {
      async fetch(): Promise<Response> {
        return new Response(
          JSON.stringify({ channels: { stable: { latest: "v1.2.3" } } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    },
  };
  const resFromManifest = await worker.fetch(new Request(`${SITE_ORIGIN}/`), manifestEnv);
  const manifestJsonLd = extractJsonLd(await resFromManifest.text());
  assert.equal(manifestJsonLd.softwareVersion, "1.2.3");

  // 2. Falls back to env.SOFTWARE_VERSION when manifest is unavailable
  clearSoftwareVersionCache();
  const envOnly: Env = {
    ASSETS: baseEnv.ASSETS,
    SOFTWARE_VERSION: "1.0.9",
    RELEASES_WORKER: {
      async fetch(): Promise<Response> {
        return new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
      },
    },
  };
  const resFromEnv = await worker.fetch(new Request(`${SITE_ORIGIN}/download`), envOnly);
  const envJsonLd = extractJsonLd(await resFromEnv.text());
  assert.equal(envJsonLd.softwareVersion, "1.0.9");

  // 3. Falls back cleanly to build metadata (never hardcoded 0.9.0) when manifest throws and env is unset
  clearSoftwareVersionCache();
  const fallbackVersion = await resolveSoftwareVersion(
    {
      RELEASES_WORKER: {
        async fetch(): Promise<Response> {
          throw new Error("R2 unreachable");
        },
      },
    },
    { bypassCache: true },
  );
  assert.equal(fallbackVersion, BUILD_SOFTWARE_VERSION);
  assert.notEqual(fallbackVersion, "0.9.0");
  clearSoftwareVersionCache();
});

test("injects route-specific title, canonical URL, OG/Twitter tags, and SoftwareApplication JSON-LD for core routes", async () => {
  const { env } = createMockEnv();
  const totalEntries = REGISTRY_SNAPSHOT.entries.length;

  const cases = [
    {
      path: "/",
      expectedTitle: /<title>FDBase — All-in-One 可插拔开源 AI 基座，能力自由组装。<\/title>/,
      expectedCanonical: "https://fdbase.com/",
      expectedJsonLdName: "FDBase",
    },
    {
      path: "/extensions",
      expectedTitle: new RegExp(`<title>应用商店 \\(${totalEntries}\\) — FDBase</title>`),
      expectedCanonical: "https://fdbase.com/extensions",
      expectedJsonLdName: "FDBase Extensions Directory",
    },
    {
      path: "/extensions/ext-office-refinery",
      expectedTitle: /<title>Office 文档解析与生成引擎 \(Office Refinery\) — FDBase Extensions<\/title>/,
      expectedCanonical: `${SITE_ORIGIN}/extensions/ext-office-refinery`,
      expectedJsonLdName: "Office Refinery",
    },
    {
      path: "/download",
      expectedTitle: /<title>下载 FDBase<\/title>/,
      expectedCanonical: "https://fdbase.com/download",
      expectedJsonLdName: "FDBase Clients & Server Deployment",
    },
    {
      path: "/architecture",
      expectedTitle: /<title>安全与信任 — FDBase<\/title>/,
      expectedCanonical: "https://fdbase.com/architecture",
      expectedJsonLdName: "FDBase Architecture & Security Whitepaper",
    },
  ];

  for (const tc of cases) {
    const res = await worker.fetch(new Request(`https://fdbase.com${tc.path}`), env);
    assert.equal(res.status, 200);
    const html = await res.text();

    assert.match(html, tc.expectedTitle, `title mismatch for ${tc.path}`);
    assert.ok(
      html.includes(`<link rel="canonical" href="${tc.expectedCanonical}" />`),
      `canonical mismatch for ${tc.path}`,
    );
    assert.ok(
      html.includes(`<meta property="og:url" content="${tc.expectedCanonical}" />`),
      `og:url mismatch for ${tc.path}`,
    );

    const jsonLd = extractJsonLd(html);
    assert.equal(jsonLd["@context"], "https://schema.org");
    assert.equal(jsonLd["@type"], "SoftwareApplication");
    assert.equal(jsonLd.name, tc.expectedJsonLdName);
    assert.equal(jsonLd.url, tc.expectedCanonical);
  }

  // Verify extension-specific enrichment on /extensions/ext-office-refinery
  const officeRes = await worker.fetch(
    new Request(`${SITE_ORIGIN}/extensions/ext-office-refinery`),
    env,
  );
  const officeHtml = await officeRes.text();
  assert.ok(
    officeHtml.includes("Zero external network egress."),
    "Expected zero-egress note in extension SEO description",
  );
  const officeJsonLd = extractJsonLd(officeHtml);
  const officeEntry = REGISTRY_SNAPSHOT.entries.find((e) => e.slug === "ext-office-refinery");
  assert.ok(officeEntry, "Expected ext-office-refinery in REGISTRY_SNAPSHOT");
  assert.equal(officeJsonLd.identifier, "ext-office-refinery");
  assert.equal(officeJsonLd.softwareVersion, officeEntry.version);
  assert.equal(officeJsonLd.codeRepository, officeEntry.repository);

  // Verify the 10 curated entries (3 zero-vendor pure-Rust sidecar engines + 4 templates + 3 OKLCH themes) + 14 Core Plugins
  assert.equal(CORE_PLUGINS.length, 14, "Expected 14 Obsidian-style Core Plugins");
  assert.equal(REGISTRY_SNAPSHOT.entries.length, 10, "Expected 10 curated registry entries");
  assert.equal(
    REGISTRY_SNAPSHOT.entries.filter((e) => e.species === "plugin").length,
    3,
    "Expected 3 curated zero-vendor pure-Rust sidecar engines",
  );
  assert.equal(
    REGISTRY_SNAPSHOT.entries.filter((e) => e.species === "template").length,
    4,
    "Expected 4 curated zero-code templates",
  );
  assert.equal(
    REGISTRY_SNAPSHOT.entries.filter((e) => e.species === "theme").length,
    3,
    "Expected 3 curated OKLCH themes",
  );
  assert.deepEqual(
    REGISTRY_SNAPSHOT.presets.map((p) => p.id),
    [
      "personal-ai-starter",
      "personal-workspace",
      "enterprise-collab-suite",
      "enterprise-ontology-fde",
    ],
  );

  // Retired 3rd-party SaaS sidecars (ADR-0002) must not appear in official snapshot and must return 404
  for (const retiredSlug of ["channel-feishu", "channel-wecom", "channel-email", "ext-conn-feishu"]) {
    assert.equal(
      REGISTRY_SNAPSHOT.entries.find((e) => e.slug === retiredSlug),
      undefined,
      `Retired official slug ${retiredSlug} must not exist in REGISTRY_SNAPSHOT`,
    );
    const retiredRes = await worker.fetch(
      new Request(`${SITE_ORIGIN}/extensions/${retiredSlug}`),
      env,
    );
    assert.equal(retiredRes.status, 404, `Expected HTTP 404 for retired slug ${retiredSlug}`);
  }

  // Verify all 3 curated zero-vendor pure-Rust sidecar engines render cleanly with SEO metadata
  const pureRustPlugins = [
    { slug: "ext-office-refinery", offline: true },
    { slug: "ext-matrix-extractor", offline: true },
    { slug: "ext-webhook-ingest", offline: true },
  ];
  for (const item of pureRustPlugins) {
    const entry = REGISTRY_SNAPSHOT.entries.find((e) => e.slug === item.slug);
    assert.ok(entry, `Expected ${item.slug} in REGISTRY_SNAPSHOT`);
    assert.equal(entry.tier, "sidecar");
    assert.equal(entry.status, "published");
    assert.equal(entry.repository, "https://github.com/fdbase/fdbase");
    const res = await worker.fetch(new Request(`https://fdbase.com/extensions/${item.slug}`), env);
    assert.equal(res.status, 200);
    const html = await res.text();
    const expectedTitle = `${entry.name["zh-CN"]} (${entry.name.en}) — FDBase Extensions`.replaceAll("&", "&amp;");
    assert.ok(html.includes(`<title>${expectedTitle}</title>`), `title mismatch for ${item.slug}`);
    if (item.offline) {
      assert.ok(html.includes("Zero external network egress."), `offline egress note missing for ${item.slug}`);
    }
    const jsonLd = extractJsonLd(html);
    assert.equal(jsonLd.identifier, entry.id);
    assert.equal(jsonLd.softwareVersion, entry.version);
  }

  // Verify the 4 templates and 3 OKLCH themes
  for (const slug of [
    "crm-pipeline",
    "project-sprint",
    "kb-wiki-ops",
    "finance-approval",
    "tone-paper-light",
    "tone-obsidian-dark",
    "tone-slate-pro",
  ]) {
    const entry = REGISTRY_SNAPSHOT.entries.find((e) => e.slug === slug);
    assert.ok(entry, `Expected ${slug} in REGISTRY_SNAPSHOT`);
    assert.equal(entry.tier, "declarative");
    assert.equal(entry.version, "1.0.0");
    assert.equal(entry.status, "published");
    const res = await worker.fetch(new Request(`https://fdbase.com/extensions/${slug}`), env);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.ok(html.includes("Zero external network egress."), `offline egress note missing for ${slug}`);
  }
});

test("injects tailored title, canonical URL, OG/Twitter tags, and JSON-LD for all 13 Wave-2 routes", async () => {
  const { env } = createMockEnv();

  const wave2Cases = [
    {
      path: "/solutions",
      expectedTitle: "行业样板与解决方案 — FDBase",
      expectedCanonical: "https://fdbase.com/solutions",
      expectedTwitterTitle: "FDBase Industry Solutions — Commercial Fit-Out Showrooms & Starters",
      expectedJsonLdType: "CollectionPage",
      expectedJsonLdName: "FDBase Industry Solutions",
    },
    {
      path: "/solutions/trade",
      expectedTitle: "B2B 外贸中后端经营与防飞单商业精装 — FDBase 行业样板房",
      expectedCanonical: "https://fdbase.com/solutions/trade",
      expectedTwitterTitle: "B2B Foreign Trade Operations & Anti-Leakage Fit-Out — FDBase",
      expectedJsonLdType: "SoftwareApplication",
      expectedJsonLdName: "FDBase B2B Foreign Trade Commercial Fit-Out",
    },
    {
      path: "/solutions/foreign-trade",
      expectedTitle: "B2B 外贸中后端经营与防飞单商业精装 — FDBase 行业样板房",
      expectedCanonical: "https://fdbase.com/solutions/trade",
      expectedTwitterTitle: "B2B Foreign Trade Operations & Anti-Leakage Fit-Out — FDBase",
      expectedJsonLdType: "SoftwareApplication",
      expectedJsonLdName: "FDBase B2B Foreign Trade Commercial Fit-Out",
    },
    {
      path: "/solutions/law-firm",
      expectedTitle: "律所零信任智能办案与防串权商业精装 — FDBase 行业样板房",
      expectedCanonical: "https://fdbase.com/solutions/law-firm",
      expectedTwitterTitle: "Zero-Trust Law Firm Legal Operations Fit-Out — FDBase",
      expectedJsonLdType: "SoftwareApplication",
      expectedJsonLdName: "FDBase Zero-Trust Law Firm Commercial Fit-Out",
    },
    {
      path: "/solutions/interior-renovation",
      expectedTitle: "全案装修与工装多工地管控商业精装 — FDBase 行业样板房",
      expectedCanonical: "https://fdbase.com/solutions/interior-renovation",
      expectedTwitterTitle: "Interior Design & Build Multi-Site Operations Fit-Out — FDBase",
      expectedJsonLdType: "SoftwareApplication",
      expectedJsonLdName: "FDBase Interior Design & Build Commercial Fit-Out",
    },
    {
      path: "/solutions/renovation",
      expectedTitle: "全案装修与工装多工地管控商业精装 — FDBase 行业样板房",
      expectedCanonical: "https://fdbase.com/solutions/interior-renovation",
      expectedTwitterTitle: "Interior Design & Build Multi-Site Operations Fit-Out — FDBase",
      expectedJsonLdType: "SoftwareApplication",
      expectedJsonLdName: "FDBase Interior Design & Build Commercial Fit-Out",
    },
    {
      path: "/solutions/oem-manufacturing",
      expectedTitle: "离散制造与定制 OEM 工厂商业精装 — FDBase 行业样板房",
      expectedCanonical: "https://fdbase.com/solutions/oem-manufacturing",
      expectedTwitterTitle: "Discrete Manufacturing & OEM Factory Operations Fit-Out — FDBase",
      expectedJsonLdType: "SoftwareApplication",
      expectedJsonLdName: "FDBase Discrete Manufacturing & OEM Factory Commercial Fit-Out",
    },
    {
      path: "/solutions/manufacturing",
      expectedTitle: "离散制造与定制 OEM 工厂商业精装 — FDBase 行业样板房",
      expectedCanonical: "https://fdbase.com/solutions/oem-manufacturing",
      expectedTwitterTitle: "Discrete Manufacturing & OEM Factory Operations Fit-Out — FDBase",
      expectedJsonLdType: "SoftwareApplication",
      expectedJsonLdName: "FDBase Discrete Manufacturing & OEM Factory Commercial Fit-Out",
    },
    {
      path: "/solutions/sales-crm",
      expectedTitle: "全渠道 B2B 销售与 AI 售前 CRM — FDBase 行业样板",
      expectedCanonical: "https://fdbase.com/solutions/sales-crm",
      expectedTwitterTitle: "Omnichannel B2B Sales & AI Pre-Sales CRM — FDBase Solution",
      expectedJsonLdType: "SoftwareApplication",
      expectedJsonLdName: "FDBase Omnichannel B2B Sales & AI Pre-Sales CRM Solution",
    },
    {
      path: "/solutions/enterprise-kb",
      expectedTitle: "零泄密企业私有知识库与会议沉淀 — FDBase 行业样板",
      expectedCanonical: "https://fdbase.com/solutions/enterprise-kb",
      expectedTwitterTitle: "Zero-Leak Enterprise Private Knowledge Base — FDBase Solution",
      expectedJsonLdType: "SoftwareApplication",
      expectedJsonLdName: "FDBase Zero-Leak Enterprise Private Knowledge Base Solution",
    },
    {
      path: "/playground",
      expectedTitle: "30 秒零登录交互演练场 — FDBase Playground",
      expectedCanonical: "https://fdbase.com/playground",
      expectedTwitterTitle: "FDBase 30-Second Interactive Playground (Zero Login)",
      expectedJsonLdType: "WebApplication",
      expectedJsonLdName: "FDBase Interactive Ontology & HITL Playground",
    },
    {
      path: "/compare",
      expectedTitle: "选型对比 — FDBase",
      expectedCanonical: "https://fdbase.com/compare",
      expectedTwitterTitle: "FDBase Honest Architecture Comparisons",
      expectedJsonLdType: "CollectionPage",
      expectedJsonLdName: "FDBase Honest Architecture Comparisons",
    },
    {
      path: "/compare/foundry",
      expectedTitle: "FDBase vs Palantir Foundry — 坦诚架构对比",
      expectedCanonical: "https://fdbase.com/compare/foundry",
      expectedTwitterTitle: "FDBase vs Palantir Foundry — Honest Comparison",
      expectedJsonLdType: "TechArticle",
      expectedJsonLdName: "FDBase vs Palantir Foundry — Honest Architecture Comparison",
    },
    {
      path: "/compare/workflow",
      expectedTitle: "FDBase vs Dify / n8n / Coze — 坦诚架构对比",
      expectedCanonical: "https://fdbase.com/compare/workflow",
      expectedTwitterTitle: "FDBase vs Dify / n8n / Coze — Honest Comparison",
      expectedJsonLdType: "TechArticle",
      expectedJsonLdName: "FDBase vs Dify / n8n / Coze — Honest Architecture Comparison",
    },
    {
      path: "/compare/im",
      expectedTitle: "FDBase 与飞书 / 钉钉 / Slack — 协同架构对比",
      expectedCanonical: "https://fdbase.com/compare/im",
      expectedTwitterTitle: "FDBase with Feishu / DingTalk / Slack — Architecture Guide",
      expectedJsonLdType: "TechArticle",
      expectedJsonLdName: "FDBase with Feishu / DingTalk / Slack — Honest Architecture Comparison",
    },
    {
      path: "/security",
      expectedTitle: "企业信息安全评审单 — FDBase Security",
      expectedCanonical: "https://fdbase.com/security",
      expectedTwitterTitle: "FDBase Enterprise Security & InfoSec Review Packet",
      expectedJsonLdType: "TechArticle",
      expectedJsonLdName: "FDBase Enterprise Security & InfoSec Review Packet",
    },
    {
      path: "/changelog",
      expectedTitle: "更新日志 — FDBase Changelog",
      expectedCanonical: "https://fdbase.com/changelog",
      expectedTwitterTitle: "FDBase Engineering Changelog & Releases",
      expectedJsonLdType: "WebPage",
      expectedJsonLdName: "FDBase Engineering Changelog",
    },
    {
      path: "/fde",
      expectedTitle: "FDE 伙伴与行业交付中心 — FDBase",
      expectedCanonical: "https://fdbase.com/fde",
      expectedTwitterTitle: "FDBase FDE Partner & Turnkey Delivery Hub",
      expectedJsonLdType: "WebPage",
      expectedJsonLdName: "FDBase Forward Deployed Engineer (FDE) Partner & Delivery Hub",
    },
    {
      path: "/docs",
      expectedTitle: "快速上手文档 — FDBase Docs",
      expectedCanonical: "https://fdbase.com/docs",
      expectedTwitterTitle: "FDBase Quickstart Documentation & Guides",
      expectedJsonLdType: "TechArticle",
      expectedJsonLdName: "FDBase Quickstart Documentation",
    },
  ];

  for (const tc of wave2Cases) {
    const res = await worker.fetch(new Request(`https://fdbase.com${tc.path}`), env);
    assert.equal(res.status, 200);
    const html = await res.text();
    const expectedTitleHtml = escapeHtmlAttr(tc.expectedTitle);
    const expectedTwitterTitleHtml = escapeHtmlAttr(tc.expectedTwitterTitle);

    assert.ok(html.includes(`<title>${expectedTitleHtml}</title>`), `title mismatch for ${tc.path}`);
    assert.ok(
      html.includes(`<link rel="canonical" href="${tc.expectedCanonical}" />`),
      `canonical mismatch for ${tc.path}`,
    );
    assert.ok(
      html.includes(`<meta property="og:title" content="${expectedTitleHtml}" />`),
      `og:title mismatch for ${tc.path}`,
    );
    assert.ok(
      html.includes(`<meta property="og:url" content="${tc.expectedCanonical}" />`),
      `og:url mismatch for ${tc.path}`,
    );
    assert.ok(
      html.includes(`<meta name="twitter:title" content="${expectedTwitterTitleHtml}" />`),
      `twitter:title mismatch for ${tc.path}`,
    );
    assert.match(html, /<meta name="description" content="[^"]+" \/>/, `description missing for ${tc.path}`);
    assert.match(html, /<meta property="og:description" content="[^"]+" \/>/, `og:description missing for ${tc.path}`);
    assert.match(html, /<meta name="twitter:description" content="[^"]+" \/>/, `twitter:description missing for ${tc.path}`);

    const jsonLd = extractJsonLd(html);
    assert.equal(jsonLd["@context"], "https://schema.org", `jsonld context mismatch for ${tc.path}`);
    assert.equal(jsonLd["@type"], tc.expectedJsonLdType, `jsonld type mismatch for ${tc.path}`);
    assert.equal(jsonLd.name, tc.expectedJsonLdName, `jsonld name mismatch for ${tc.path}`);
    assert.equal(jsonLd.url, tc.expectedCanonical, `jsonld url mismatch for ${tc.path}`);
  }
});

test("unknown top-level routes and malformed sub-slugs return real HTTP 404 with noindex", async () => {
  const { env } = createMockEnv();

  const fallbackGroups = [
    {
      paths: [
        "/extensions/does-not-exist",
        "/extensions/%E0%A4%A",
        "/extensions/<script>alert(1)</script>",
      ],
      expectedTitle: "未找到该扩展 — FDBase Extensions Directory",
      expectedCanonical: `${SITE_ORIGIN}/extensions`,
      expectedJsonLdType: "SoftwareApplication",
    },
    {
      paths: [
        "/solutions/does-not-exist",
        "/solutions/trade/extra",
        "/solutions/%E0%A4%A",
        "/solutions/<script>alert(1)</script>",
      ],
      expectedTitle: "行业样板与解决方案 — FDBase",
      expectedCanonical: `${SITE_ORIGIN}/solutions`,
      expectedJsonLdType: "CollectionPage",
    },
    {
      paths: [
        "/compare/does-not-exist",
        "/compare/foundry/extra",
        "/compare/%E0%A4%A",
        "/compare/<script>alert(1)</script>",
      ],
      expectedTitle: "选型对比 — FDBase",
      expectedCanonical: `${SITE_ORIGIN}/compare`,
      expectedJsonLdType: "CollectionPage",
    },
    {
      paths: ["/nonexistent-route", "/deep/unknown/path"],
      expectedTitle: "页面未找到 — FDBase",
      expectedCanonical: `${SITE_ORIGIN}/`,
      expectedJsonLdType: "WebPage",
    },
  ];

  for (const group of fallbackGroups) {
    for (const badPath of group.paths) {
      const res = await worker.fetch(new Request(`${SITE_ORIGIN}${badPath}`), env);
      assert.equal(res.status, 404, `expected HTTP 404 for ${badPath}`);
      const html = await res.text();
      assert.ok(html.includes(`<title>${group.expectedTitle}</title>`), `fallback title mismatch for ${badPath}`);
      assert.ok(
        html.includes(`<link rel="canonical" href="${group.expectedCanonical}" />`),
        `fallback canonical mismatch for ${badPath}`,
      );
      assert.ok(
        html.includes('<meta name="robots" content="noindex" />'),
        `expected noindex meta tag for ${badPath}`,
      );
      assert.ok(!html.includes("<script>alert(1)</script>"), "Must never reflect untrusted path into HTML");
      const jsonLd = extractJsonLd(html);
      assert.equal(jsonLd["@type"], group.expectedJsonLdType);
      assert.equal(jsonLd.url, group.expectedCanonical);
    }
  }
});

test("redirects www host and trailing-slash HTML routes with 301 while bypassing /releases* and /registry*", async () => {
  const { env, calls } = createMockEnv();
  const wwwOrigin = "https://" + "www.fdbase.com";

  const wwwRes = await worker.fetch(new Request(`${wwwOrigin}/download?tab=docker`), env);
  assert.equal(wwwRes.status, 301);
  assert.equal(wwwRes.headers.get("location"), `${SITE_ORIGIN}/download?tab=docker`);

  for (const p of ["/download/", "/docs/", "/solutions/trade/", "/extensions/nope/"]) {
    const res = await worker.fetch(new Request(`${SITE_ORIGIN}${p}`), env);
    assert.equal(res.status, 301, `expected 301 for ${p}`);
    assert.equal(res.headers.get("location"), `${SITE_ORIGIN}${p.slice(0, -1)}`);
  }
  assert.equal(calls.assets.length, 0);

  const relRes = await worker.fetch(new Request(`${SITE_ORIGIN}/releases/`), env);
  assert.equal(relRes.status, 200);
  assert.equal(calls.releases[0], "/releases/");
});

test("strips conditional headers on ASSETS fetch, removes stale ETag, adds security headers, fitout og:image, and supports HEAD", async () => {
  const { env, calls } = createMockEnv();

  const res = await worker.fetch(
    new Request(`${SITE_ORIGIN}/solutions/trade`, {
      headers: {
        "If-None-Match": '"raw-index-etag"',
        "If-Modified-Since": "Wed, 21 Oct 2025 07:28:00 GMT",
      },
    }),
    env,
  );
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("etag"), null);
  assert.equal(res.headers.get("cache-control"), "public, max-age=0, must-revalidate");
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
    assert.equal(res.headers.get(k), v, `missing security header ${k}`);
  }
  assert.equal(calls.assetHeaders[0]?.get("if-none-match"), null);
  assert.equal(calls.assetHeaders[0]?.get("if-modified-since"), null);

  const html = await res.text();
  assert.ok(
    html.includes(`content="${SITE_ORIGIN}/fdbase-icon-512.png"`),
    "expected trade fitout og:image",
  );

  const headRes = await worker.fetch(new Request(`${SITE_ORIGIN}/download`, { method: "HEAD" }), env);
  assert.equal(headRes.status, 200);
  assert.equal(headRes.headers.get("etag"), null);
  assert.equal(headRes.headers.get("x-frame-options"), "DENY");
  assert.equal(await headRes.text(), "");

  const head404 = await worker.fetch(new Request(`${SITE_ORIGIN}/nonexistent-route`, { method: "HEAD" }), env);
  assert.equal(head404.status, 404);
  assert.equal(await head404.text(), "");
});

test("passes non-HTML static assets through untouched", async () => {
  const { env } = createMockEnv();
  const res = await worker.fetch(new Request("https://fdbase.com/assets/app.js"), env);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "console.log('ok');");
});
