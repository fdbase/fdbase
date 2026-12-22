import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

import { ApiError } from "../api.ts";
import {
  FALLBACK_GATEWAY_PRESETS,
  GATEWAY_FROZEN_ERROR_CODES,
  buildGatewayEndpointPreview,
  extractLocalApiKeyFromPaste,
  extractProviderInitial,
  resolveGatewayErrorMessage,
  resolveProviderLogoMode,
  sanitizeCompatFlags,
  shouldCallParsePaste,
} from "../lib/gateway-presets.ts";
import { en } from "../lib/locales/en.ts";
import { zhCN } from "../lib/locales/zh-CN.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "../..");

describe("Unified Intelligence Fabric — ProviderLogo, Smart Paste, 29 Error Codes & Bundle Budget", () => {
  it("selects mono CSS mask, color img, and initial-letter fallback accurately for ProviderLogo", () => {
    assert.equal(
      resolveProviderLogoMode({ iconPath: "/provider-icons/openai.svg", iconTone: "mono" }),
      "mono-mask",
    );
    assert.equal(
      resolveProviderLogoMode({ iconPath: "/provider-icons/deepseek.webp", iconTone: "color" }),
      "color-img",
    );
    assert.equal(
      resolveProviderLogoMode({
        iconPath: "/provider-icons/deepseek.webp",
        iconTone: "color",
        failed: true,
      }),
      "initial",
    );
    assert.equal(resolveProviderLogoMode({ iconPath: "", iconTone: "mono" }), "initial");
    assert.equal(resolveProviderLogoMode({ iconPath: null }), "initial");

    assert.equal(extractProviderInitial("DeepSeek"), "D");
    assert.equal(extractProviderInitial(" 智谱 GLM "), "智");
    assert.equal(extractProviderInitial(""), "?");

    const logoSrc = fs.readFileSync(path.join(WEB_ROOT, "src/components/ProviderLogo.tsx"), "utf8");
    assert.match(logoSrc, /maskImage:/);
    assert.match(logoSrc, /bg-\[var\(--tone-ink\)\]/);
    assert.match(logoSrc, /loading="lazy"/);
    assert.match(logoSrc, /decoding="async"/);
  });

  it("maps all 29 frozen gateway error codes in both zh-CN and en dictionaries and resolves ApiError.code", () => {
    assert.equal(GATEWAY_FROZEN_ERROR_CODES.length, 29);

    for (const code of GATEWAY_FROZEN_ERROR_CODES) {
      const key = `gateway.err.${code}` as keyof typeof zhCN;
      assert.ok(
        typeof zhCN[key] === "string" && zhCN[key].trim().length > 0,
        `Missing zh-CN ${key}`,
      );
      assert.ok(typeof en[key] === "string" && en[key].trim().length > 0, `Missing en ${key}`);
    }

    const err = new ApiError(403, "raw fallback", "detail", "SSRF_BLOCKED");
    const zhMsg = resolveGatewayErrorMessage(
      err,
      (k) => zhCN[k as keyof typeof zhCN] ?? k,
      "fallback",
    );
    const enMsg = resolveGatewayErrorMessage(err, (k) => en[k as keyof typeof en] ?? k, "fallback");
    assert.equal(zhMsg, zhCN["gateway.err.SSRF_BLOCKED"]);
    assert.equal(enMsg, en["gateway.err.SSRF_BLOCKED"]);
  });

  it("computes live endpoint previews across all 4 protocols, # literal override, and Anthropic /v1 warning", () => {
    const openai = buildGatewayEndpointPreview("openai", "https://api.openai.com/v1/");
    assert.equal(openai.url, "https://api.openai.com/v1/chat/completions");
    assert.equal(openai.isLiteral, false);

    const responses = buildGatewayEndpointPreview("openai_responses", "https://api.openai.com/v1");
    assert.equal(responses.url, "https://api.openai.com/v1/responses");

    const anthropicClean = buildGatewayEndpointPreview("anthropic", "https://api.anthropic.com");
    assert.equal(anthropicClean.url, "https://api.anthropic.com/v1/messages");
    assert.equal(anthropicClean.anthropicTrailingV1Warning, false);

    const anthropicV1 = buildGatewayEndpointPreview("anthropic", "https://api.anthropic.com/v1");
    assert.equal(anthropicV1.url, "https://api.anthropic.com/v1/messages");
    assert.equal(anthropicV1.anthropicTrailingV1Warning, true);

    const gemini = buildGatewayEndpointPreview(
      "gemini",
      "https://generativelanguage.googleapis.com",
      "gemini-2.5-pro",
    );
    assert.equal(
      gemini.url,
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent",
    );

    const literal = buildGatewayEndpointPreview("openai", "https://proxy.corp/custom/chat#");
    assert.equal(literal.url, "https://proxy.corp/custom/chat");
    assert.equal(literal.isLiteral, true);
  });

  it("detects structured smart-paste inputs and extracts clean local API keys without leaking curl syntax", () => {
    assert.equal(shouldCallParsePaste("short"), false);
    assert.equal(shouldCallParsePaste("sk-ant-api03-1234567890abcdef"), true);
    assert.equal(
      shouldCallParsePaste(
        'curl https://api.deepseek.com/v1/chat/completions -H "Authorization: Bearer sk-ds-secret123456"',
      ),
      true,
    );
    assert.equal(
      shouldCallParsePaste(
        "OPENAI_API_KEY=sk-proj-abcdef1234567890\nOPENAI_BASE_URL=https://api.openai.com/v1",
      ),
      true,
    );

    assert.equal(
      extractLocalApiKeyFromPaste(
        'curl https://api.deepseek.com/v1/chat/completions -H "Authorization: Bearer sk-ds-secret123456"',
        "curl",
      ),
      "sk-ds-secret123456",
    );
    assert.equal(
      extractLocalApiKeyFromPaste("OPENAI_API_KEY=sk-proj-abcdef1234567890\nMODEL=gpt-5.4", "env"),
      "sk-proj-abcdef1234567890",
    );
    assert.equal(
      extractLocalApiKeyFromPaste('{"api_key":"sk-or-v1-9999999999"}', "json"),
      "sk-or-v1-9999999999",
    );
  });

  it("isolates compat_flags strictly by protocol when switching providers", () => {
    const cleaned = sanitizeCompatFlags("anthropic", {
      supportsStore: true,
      maxTokensField: "max_tokens",
      supportsPromptCaching: true,
      cacheControlFormat: "ephemeral",
    });
    assert.deepEqual(cleaned, {
      supportsPromptCaching: true,
      cacheControlFormat: "ephemeral",
    });
  });

  it("keeps offline fallback preset names concise without parenthetical bloat and enforces minimalist UI guards", () => {
    for (const preset of FALLBACK_GATEWAY_PRESETS) {
      assert.equal(
        /[()（）]/.test(preset.name),
        false,
        `Preset ${preset.slug} name has parentheses`,
      );
      if (preset.name_zh) {
        assert.equal(
          /[()（）]/.test(preset.name_zh),
          false,
          `Preset ${preset.slug} name_zh has parentheses`,
        );
      }
    }

    const catalogSrc = fs.readFileSync(
      path.join(WEB_ROOT, "src/components/CatalogPickerDialog.tsx"),
      "utf8",
    );
    assert.equal(/formatDomain\(/.test(catalogSrc), false);
    assert.equal(/common\.close/.test(catalogSrc), false);

    const gatewaySrc = fs.readFileSync(
      path.join(WEB_ROOT, "src/components/SettingsIntelligenceGateway.tsx"),
      "utf8",
    );
    assert.equal(/gw-slug/.test(gatewaySrc), false);
    assert.equal(/fabric\.gw\.noModels/.test(gatewaySrc), false);
    assert.equal(/rev \$\{activeProvider\.revision\}/.test(gatewaySrc), false);

    const runtimesSrc = fs.readFileSync(
      path.join(WEB_ROOT, "src/components/SettingsIntelligenceRuntimes.tsx"),
      "utf8",
    );
    assert.equal(/fabric\.engines\.title/.test(runtimesSrc), false);
    assert.equal(/fabric\.engines\.cap\./.test(runtimesSrc), false);
    assert.match(runtimesSrc, /fabric\.engines\.uninstalledCount/);

    const routingSrc = fs.readFileSync(
      path.join(WEB_ROOT, "src/components/SettingsIntelligenceRouting.tsx"),
      "utf8",
    );
    assert.match(routingSrc, /const hasFallback = draft\.fallback_chain\.length > 0/);
  });

  it("integrates all 5 precision fabric-visuals components across Setup, Gateway, Runtimes, Routing, and Catalog Picker", () => {
    const setupSrc = fs.readFileSync(path.join(WEB_ROOT, "src/components/SetupView.tsx"), "utf8");
    assert.match(setupSrc, /<FabricLinkPulse\b/);
    assert.match(setupSrc, /status=\{linkPulseStatus\}/);
    assert.match(setupSrc, /discoveredCount=\{linkPulseDiscoveredCount\}/);

    const gatewaySrc = fs.readFileSync(
      path.join(WEB_ROOT, "src/components/SettingsIntelligenceGateway.tsx"),
      "utf8",
    );
    assert.match(gatewaySrc, /<ModelMatrixStrip\b/);
    assert.match(gatewaySrc, /<ProbePulseIndicator\b/);
    assert.equal(/ToneBadge/.test(gatewaySrc), false);
    // Regression guard: editorKey must key on id + revision only, never updated_at
    // (discover/probe mutate updated_at without changing revision and must not remount the editor).
    assert.match(
      gatewaySrc,
      /const editorKey =[\s\S]*?\$\{activeProvider\.id\}-\$\{activeProvider\.revision \?\? 0\}`/,
    );
    assert.equal(/activeProvider\.updated_at/.test(gatewaySrc), false);

    const runtimesSrc = fs.readFileSync(
      path.join(WEB_ROOT, "src/components/SettingsIntelligenceRuntimes.tsx"),
      "utf8",
    );
    assert.match(runtimesSrc, /<EngineTurbineIcon\b/);
    assert.match(runtimesSrc, /<SignalBarsIcon\b/);
    assert.match(runtimesSrc, /<NodeTunnelStrip\b/);

    const routingSrc = fs.readFileSync(
      path.join(WEB_ROOT, "src/components/SettingsIntelligenceRouting.tsx"),
      "utf8",
    );
    assert.match(routingSrc, /<RoutingCircuitSvg\b/);
    assert.match(routingSrc, /primaryCircuitNode &&/);

    const catalogSrc = fs.readFileSync(
      path.join(WEB_ROOT, "src/components/CatalogPickerDialog.tsx"),
      "utf8",
    );
    assert.match(catalogSrc, /<CatalogRadarEmptySvg\b/);
  });

  it("enforces master-detail single-focus separation of concerns in SettingsIntelligenceRouting", () => {
    const routingSrc = fs.readFileSync(
      path.join(WEB_ROOT, "src/components/SettingsIntelligenceRouting.tsx"),
      "utf8",
    );

    // Master-detail 260px split layout matching Gateway rhythm
    assert.match(routingSrc, /lg:grid-cols-\[260px_minmax\(0,1fr\)\]/);

    // Hard guardrails: 0 @radix-ui, 0 catch-all transition utility, full backend API & error resolution intact
    const forbiddenCatchAllTransition = new RegExp(["transition", "all"].join("-"));
    assert.equal(/@radix-ui/.test(routingSrc), false);
    assert.equal(forbiddenCatchAllTransition.test(routingSrc), false);
    assert.match(routingSrc, /api\.upsertGatewayAlias\(/);
    assert.match(routingSrc, /api\.deleteGatewayAlias\(/);
    assert.match(routingSrc, /resolveGatewayErrorMessage\(/);

    // Master list component must contain zero form inputs, selects, or save buttons
    const masterListMatch = routingSrc.match(
      /function RoutingSlotMasterList\([\s\S]*?\n\}\n\ninterface RoutingSlotFocusEditorProps/,
    );
    assert.ok(masterListMatch, "RoutingSlotMasterList component not found");
    const masterListSrc = masterListMatch[0];
    assert.equal(/<ToneInput\b/.test(masterListSrc), false, "Master list must not render inputs");
    assert.equal(/<ToneSelect\b/.test(masterListSrc), false, "Master list must not render selects");
    assert.equal(/<Save\b/.test(masterListSrc), false, "Master list must not render save buttons");
    assert.match(masterListSrc, /fabric\.routing\.customAliasButton/);

    // Status dot semantic tokens: configured (success), unsaved draft (warning), unconfigured (subtle)
    assert.match(routingSrc, /bg-\[var\(--tone-success\)\]/);
    assert.match(routingSrc, /bg-\[var\(--tone-warning\)\]/);
    assert.match(routingSrc, /bg-\[var\(--tone-border-strong\)\]/);

    // Focus editor renders exactly 1 primary save button gated by dirty state + valid primary mapping
    const focusEditorMatch = routingSrc.match(
      /function RoutingSlotFocusEditor\([\s\S]*?\n\}\n\nexport function SettingsIntelligenceRouting/,
    );
    assert.ok(focusEditorMatch, "RoutingSlotFocusEditor component not found");
    const focusEditorSrc = focusEditorMatch[0];
    const saveIconMatches = focusEditorSrc.match(/<Save\b/g) ?? [];
    assert.equal(
      saveIconMatches.length,
      1,
      "Focus editor must render exactly 1 primary Save button",
    );
    assert.match(focusEditorSrc, /const canSave = dirty && Boolean\(/);
    assert.match(focusEditorSrc, /disabled=\{!canSave\}/);
    assert.match(focusEditorSrc, /fabric\.routing\.limitsToggleCount/);

    // Routing strategy selector must be strictly gated inside the fallback branch (not in core 2-field row)
    const fallbackBranchIdx = focusEditorSrc.indexOf("{!hasFallback ?");
    const strategySelectIdx = focusEditorSrc.indexOf("route-strategy-");
    assert.ok(fallbackBranchIdx > 0 && strategySelectIdx > fallbackBranchIdx);

    // Root component JSX renders exactly 1 master list and 1 focus editor (never maps forms per slot)
    const rootMatch = routingSrc.match(/export function SettingsIntelligenceRouting\([\s\S]*$/);
    assert.ok(rootMatch, "SettingsIntelligenceRouting root component not found");
    const rootSrc = rootMatch[0];
    const rootReturnIdx = rootSrc.lastIndexOf("\n  return (");
    assert.ok(rootReturnIdx > 0, "Root JSX return block not found");
    const rootJsx = rootSrc.slice(rootReturnIdx);
    assert.equal((rootJsx.match(/<RoutingSlotMasterList\b/g) ?? []).length, 1);
    assert.equal((rootJsx.match(/<RoutingSlotFocusEditor\b/g) ?? []).length, 1);
    assert.equal(/slotKeys\.map\(/.test(rootJsx), false);

    // New routing focus locale keys exist in both zh-CN and en
    const newKeys = [
      "fabric.routing.addFallbackAction",
      "fabric.routing.customAliasButton",
      "fabric.routing.customAliasLabel",
      "fabric.routing.limitsToggleCount",
      "fabric.routing.statusConfigured",
      "fabric.routing.statusUnconfigured",
      "fabric.routing.statusUnsaved",
    ] as const;
    for (const key of newKeys) {
      assert.ok(
        typeof zhCN[key] === "string" && zhCN[key].trim().length > 0,
        `Missing zh-CN ${key}`,
      );
      assert.ok(typeof en[key] === "string" && en[key].trim().length > 0, `Missing en ${key}`);
    }
  });

  it("keeps production main index-*.js bundle well below the 200 KB gzip CI ceiling when dist exists", () => {
    const assetsDir = path.join(WEB_ROOT, "dist/assets");
    if (!fs.existsSync(assetsDir)) return;
    const mainEntry = fs
      .readdirSync(assetsDir, { withFileTypes: true })
      .find((entry) => entry.isFile() && /^index-[^.]+\.js$/.test(entry.name));
    if (!mainEntry) return;
    const raw = fs.readFileSync(path.join(assetsDir, mainEntry.name));
    const gz = zlib.gzipSync(raw, { level: 9 });
    assert.ok(
      gz.byteLength <= 130 * 1024,
      `Expected ${mainEntry.name} gzip (${gz.byteLength} B) to stay <= 130 KiB (CI ceiling 200 KiB)`,
    );
  });

  it("verifies every non-empty FALLBACK_GATEWAY_PRESETS icon_path resolves to a real public asset", () => {
    for (const preset of FALLBACK_GATEWAY_PRESETS) {
      if (!preset.icon_path) continue;
      const rel = preset.icon_path.replace(/^\/+/, "");
      const fullPath = path.join(WEB_ROOT, "public", rel);
      assert.equal(
        fs.existsSync(fullPath),
        true,
        `Missing icon asset for preset ${preset.slug}: ${preset.icon_path}`,
      );
    }
  });
});
