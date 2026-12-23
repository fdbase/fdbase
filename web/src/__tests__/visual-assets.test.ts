import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";

import type * as BrandVisualsModule from "../components/BrandVisuals.tsx";
import type * as FdbaseMarkModule from "../components/FdbaseMark.tsx";
import type * as ProviderLogoModule from "../components/ProviderLogo.tsx";
import type * as WorkspaceIllustrationsModule from "../components/visuals/WorkspaceIllustrations.tsx";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "../..");

const REQUIRED_LLM_ALIASES = [
  ["openai", "openai"],
  ["anthropic", "anthropic"],
  ["google", "google"],
  ["gemini", "google"],
  ["deepseek", "deepseek"],
  ["qwen", "qwen"],
  ["dashscope", "qwen"],
  ["mistral", "mistral"],
  ["xai", "xai"],
  ["grok", "xai"],
  ["groq", "groq"],
  ["openrouter", "openrouter"],
  ["bedrock", "bedrock"],
  ["aws", "bedrock"],
  ["azure", "azure"],
  ["moonshot", "moonshot"],
  ["kimi", "moonshot"],
  ["zhipu", "zhipu"],
  ["glm", "zhipu"],
  ["minimax", "minimax"],
  ["ollama", "ollama"],
  ["lmstudio", "lmstudio"],
  ["vllm", "vllm"],
  ["mlx", "mlx"],
  ["custom", "custom"],
] as const;

const REQUIRED_CHANNEL_ALIASES = [
  ["dingtalk", "dingtalk"],
  ["discord", "discord"],
  ["slack", "slack"],
  ["teams", "teams"],
  ["ms_teams", "teams"],
  ["telegram", "telegram"],
  ["wechat", "wechat"],
  ["wechat-clawbot", "wechat"],
  ["wechat_clawbot", "wechat"],
  ["whatsapp", "whatsapp"],
  ["whatsapp-cloud", "whatsapp"],
  ["whatsapp_cloud", "whatsapp"],
  ["feishu", "feishu"],
  ["lark", "feishu"],
  ["wecom", "wecom"],
  ["email", "email"],
] as const;

const REQUIRED_ECOSYSTEM_ALIASES = [
  ["github", "github"],
  ["gitlab", "gitlab"],
  ["gitea", "gitea"],
  ["s3", "s3"],
  ["r2", "r2"],
  ["cloudflare", "r2"],
  ["webdav", "webdav"],
  ["postgres", "postgres"],
  ["kreuzberg", "kreuzberg"],
  ["docling", "docling"],
  ["mcp", "mcp"],
  ["pi", "pi"],
  ["codex", "codex"],
  ["claude-code", "claude-code"],
  ["claude", "claude-code"],
  ["acp", "acp"],
  ["rust", "rust"],
  ["fdbase-edge", "rust"],
] as const;

describe("Brand Logos, FdbaseMark & 12 Architectural Workspace Illustrations", () => {
  let server: ViteDevServer;
  let providerMod: typeof ProviderLogoModule;
  let markMod: typeof FdbaseMarkModule;
  let brandMod: typeof BrandVisualsModule;
  let illusMod: typeof WorkspaceIllustrationsModule;

  before(async () => {
    server = await createServer({
      root: WEB_ROOT,
      appType: "custom",
      logLevel: "silent",
      server: {
        middlewareMode: true,
        ws: false,
        watch: null,
      },
      optimizeDeps: {
        noDiscovery: true,
      },
    });

    const [pMod, mMod, bMod, iMod] = await Promise.all([
      server.ssrLoadModule("/src/components/ProviderLogo.tsx"),
      server.ssrLoadModule("/src/components/FdbaseMark.tsx"),
      server.ssrLoadModule("/src/components/BrandVisuals.tsx"),
      server.ssrLoadModule("/src/components/visuals/WorkspaceIllustrations.tsx"),
    ]);

    providerMod = pMod as typeof ProviderLogoModule;
    markMod = mMod as typeof FdbaseMarkModule;
    brandMod = bMod as typeof BrandVisualsModule;
    illusMod = iMod as typeof WorkspaceIllustrationsModule;
  });

  after(async () => {
    await server?.close();
  });

  it("renders all 44 built-in LLM, IM channel, and ecosystem brand logos with viewBox 0 0 24 24 and aria-hidden", () => {
    assert.equal(providerMod.BUILTIN_LLM_LOGO_KEYS.length, 19);
    assert.equal(providerMod.BUILTIN_CHANNEL_LOGO_KEYS.length, 10);
    assert.equal(providerMod.BUILTIN_ECOSYSTEM_LOGO_KEYS.length, 15);
    assert.equal(providerMod.ALL_BUILTIN_LOGO_KEYS.length, 44);

    for (const [alias, expected] of [
      ...REQUIRED_LLM_ALIASES,
      ...REQUIRED_CHANNEL_ALIASES,
      ...REQUIRED_ECOSYSTEM_ALIASES,
    ]) {
      assert.equal(
        providerMod.resolveBuiltinLogoKey(alias),
        expected,
        `Expected alias "${alias}" to resolve to "${expected}"`,
      );
      assert.equal(providerMod.hasBuiltinLogo(alias), true);
    }

    for (const key of providerMod.ALL_BUILTIN_LOGO_KEYS) {
      for (const variant of ["mono", "duotone"] as const) {
        const html = renderToStaticMarkup(
          React.createElement(providerMod.ProviderLogo, {
            name: key,
            size: 20,
            variant,
          }),
        );
        assert.match(html, new RegExp(`data-provider-logo="${key}"`));
        assert.match(html, /<svg\b/);
        assert.match(html, /viewBox="0 0 24 24"/);
        assert.match(html, /aria-hidden="true"/);
        assert.equal(
          /#[0-9a-fA-F]{3,8}\b/.test(html),
          false,
          `Logo ${key} must not emit hardcoded hex`,
        );
      }
    }

    // Convenience wrappers ChannelLogo and EcosystemLogo
    const chHtml = renderToStaticMarkup(
      React.createElement(providerMod.ChannelLogo, { channel: "wechat_clawbot", size: 22 }),
    );
    assert.match(chHtml, /data-provider-logo="wechat"/);
    assert.match(chHtml, /aria-hidden="true"/);

    const ecoHtml = renderToStaticMarkup(
      React.createElement(providerMod.EcosystemLogo, { tool: "fdbase-edge", size: 22 }),
    );
    assert.match(ecoHtml, /data-provider-logo="rust"/);
    assert.match(ecoHtml, /aria-hidden="true"/);
  });

  it("preserves backward compatibility for external iconPath modes and unknown initial fallback", () => {
    const monoMaskHtml = renderToStaticMarkup(
      React.createElement(providerMod.ProviderLogo, {
        name: "OpenAI",
        iconPath: "/provider-icons/openai.svg",
        iconTone: "mono",
        size: 20,
      }),
    );
    assert.match(monoMaskHtml, /mask-image:url\(&quot;\/provider-icons\/openai\.svg&quot;\)/);

    const colorImgHtml = renderToStaticMarkup(
      React.createElement(providerMod.ProviderLogo, {
        name: "DeepSeek",
        iconPath: "/provider-icons/deepseek.webp",
        iconTone: "color",
        size: 20,
      }),
    );
    assert.match(colorImgHtml, /<img\b/);
    assert.match(colorImgHtml, /loading="lazy"/);
    assert.match(colorImgHtml, /decoding="async"/);

    const unknownHtml = renderToStaticMarkup(
      React.createElement(providerMod.ProviderLogo, { name: "Acme Sovereign Model", size: 20 }),
    );
    assert.match(unknownHtml, /data-provider-logo="initial"/);
    assert.match(unknownHtml, />A<\/span>/);
  });

  it("renders FdbaseMark across static and animated idle/thinking/success states", () => {
    const staticHtml = renderToStaticMarkup(
      React.createElement(markMod.FdbaseMark, { size: 24, tone: "ink" }),
    );
    assert.match(staticHtml, /data-fdbase-mark="true"/);
    assert.match(staticHtml, /data-animated="false"/);
    assert.match(staticHtml, /data-state="idle"/);
    assert.match(staticHtml, /aria-hidden="true"/);
    assert.match(staticHtml, /var\(--tone-accent-solid\)/);

    const idleAnimHtml = renderToStaticMarkup(
      React.createElement(markMod.FdbaseMark, { size: 28, animated: true, state: "idle" }),
    );
    assert.match(idleAnimHtml, /fdb-mark-core-breathe/);
    assert.match(idleAnimHtml, /fdb-mark-outline-draw/);

    const thinkingHtml = renderToStaticMarkup(
      React.createElement(markMod.FdbaseMark, { size: 28, animated: true, state: "thinking" }),
    );
    assert.match(thinkingHtml, /data-state="thinking"/);
    assert.match(thinkingHtml, /fdb-mark-thinking-orbit/);

    const successHtml = renderToStaticMarkup(
      React.createElement(markMod.FdbaseMark, { size: 28, animated: true, state: "success" }),
    );
    assert.match(successHtml, /data-state="success"/);
    assert.match(successHtml, /fdb-mark-success-settle/);
    assert.match(successHtml, /var\(--tone-success\)/);
  });

  it("renders all 12 architectural WorkspaceIllustrations via unified dispatcher and individual exports", () => {
    assert.equal(illusMod.WORKSPACE_ILLUSTRATION_SCENES.length, 12);

    const individualComponents = [
      ["hub-welcome", illusMod.HubWelcomeIllustration],
      ["agent-room", illusMod.AgentRoomIllustration],
      ["spaces-vault", illusMod.SpacesVaultIllustration],
      ["tables-matrix", illusMod.TablesMatrixIllustration],
      ["meetings-wave", illusMod.MeetingsWaveIllustration],
      ["projects-blueprint", illusMod.ProjectsBlueprintIllustration],
      ["workflows-flow", illusMod.WorkflowsFlowIllustration],
      ["approvals-shield", illusMod.ApprovalsShieldIllustration],
      ["devstudio-blocks", illusMod.DevstudioBlocksIllustration],
      ["channels-bridge", illusMod.ChannelsBridgeIllustration],
      ["search-radar", illusMod.SearchRadarIllustration],
      ["setup-hero", illusMod.SetupHeroIllustration],
    ] as const;

    const sizeDims = {
      sm: { w: 120, h: 80 },
      md: { w: 180, h: 120 },
      lg: { w: 240, h: 160 },
    } as const;

    for (const [scene, Comp] of individualComponents) {
      assert.equal(typeof Comp, "function", `Expected individual export for ${scene}`);

      for (const size of ["sm", "md", "lg"] as const) {
        const html = renderToStaticMarkup(
          React.createElement(illusMod.WorkspaceIllustration, { scene, size, animated: true }),
        );
        assert.match(html, new RegExp(`data-workspace-illustration="${scene}"`));
        assert.match(html, new RegExp(`width="${sizeDims[size].w}"`));
        assert.match(html, new RegExp(`height="${sizeDims[size].h}"`));
        assert.match(html, /viewBox="0 0 240 160"/);
        assert.match(html, /aria-hidden="true"/);
        assert.equal(
          /#[0-9a-fA-F]{3,8}\b/.test(html),
          false,
          `Illustration ${scene} must not emit hardcoded hex`,
        );
      }

      const staticHtml = renderToStaticMarkup(
        React.createElement(Comp, { size: "md", animated: false }),
      );
      assert.match(staticHtml, /data-animated="false"/);
      assert.equal(/fdb-illus-/.test(staticHtml), false);
    }
  });

  it("renders BrandVisuals editorial and vector panels cleanly", () => {
    const editorialHtml = renderToStaticMarkup(
      React.createElement(brandMod.LoginBrandPanel, { brandName: "FDBase" }),
    );
    assert.match(editorialHtml, /data-brand-panel="editorial"/);
    assert.match(editorialHtml, /data-fdbase-mark="true"/);
    assert.match(editorialHtml, /FDBase/);

    const vectorHtml = renderToStaticMarkup(
      React.createElement(brandMod.LoginBrandPanel, { brandName: "FDBase", variant: "vector" }),
    );
    assert.match(vectorHtml, /data-brand-panel="vector"/);
    assert.match(vectorHtml, /data-workspace-illustration="setup-hero"/);

    const launchHtml = renderToStaticMarkup(
      React.createElement(brandMod.BrandLaunchHero, { size: "lg" }),
    );
    assert.match(launchHtml, /data-brand-launch-hero="true"/);
    assert.match(launchHtml, /data-workspace-illustration="setup-hero"/);
  });

  it("enforces zero hardcoded hex, zero forbidden utilities, and complete reduced-motion fallbacks across visual assets", () => {
    const ownedFiles = [
      "src/components/ProviderLogo.tsx",
      "src/components/FdbaseMark.tsx",
      "src/components/BrandVisuals.tsx",
      "src/components/visuals/WorkspaceIllustrations.tsx",
      "src/components/fabric-visuals/fabric-motion.css",
    ];

    const forbiddenTransition = ["transition", "all"].join("-");
    const forbiddenPalette =
      /\b(?:emerald|zinc|slate|gray|neutral|stone|red|amber|green|blue|purple|pink|indigo|violet|cyan|teal)-\d{2,3}\b/;
    const hexPattern = /#[0-9a-fA-F]{3,8}\b/;

    for (const rel of ownedFiles) {
      const content = fs.readFileSync(path.join(WEB_ROOT, rel), "utf8");
      assert.equal(content.includes("@radix-ui"), false, `${rel} must not use @radix-ui`);
      assert.equal(
        content.includes(forbiddenTransition),
        false,
        `${rel} must not use ${forbiddenTransition}`,
      );
      assert.equal(
        forbiddenPalette.test(content),
        false,
        `${rel} must use --tone-* tokens instead of hardcoded Tailwind palette colors`,
      );
      assert.equal(
        hexPattern.test(content),
        false,
        `${rel} must not contain hardcoded #hex color values`,
      );
    }

    const motionCss = fs.readFileSync(
      path.join(WEB_ROOT, "src/components/fabric-visuals/fabric-motion.css"),
      "utf8",
    );
    for (const cls of [
      "fdb-mark-core-breathe",
      "fdb-mark-outline-draw",
      "fdb-mark-thinking-orbit",
      "fdb-mark-success-settle",
      "fdb-illus-draw",
      "fdb-illus-float",
      "fdb-illus-breathe",
      "fdb-illus-dash-flow",
      "fdb-illus-wave-bar",
      "fdb-illus-orbit-slow",
    ]) {
      const reducedBlock = motionCss.slice(
        motionCss.indexOf("@media (prefers-reduced-motion: reduce)"),
      );
      assert.ok(
        reducedBlock.includes(`.${cls}`),
        `Missing prefers-reduced-motion fallback for .${cls}`,
      );
    }
  });
});
