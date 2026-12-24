import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  IFRAME_RPC_CHANNEL,
  dispatchIframeRpcMessage,
  dispatchIframeRpcPortMessage,
  isSafeFdbNavigateUri,
  validateIframeEntryUrl,
} from "../shell/iframe-security.ts";
import { STANDARD_UI_SLOTS, ShellPluginRegistry } from "../shell/plugin-registry.ts";
import {
  MAX_TONE_BLOCK_COUNT,
  STANDARD_TONE_BLOCK_TYPES,
  STANDARD_TONE_CHART_TYPES,
  isAllowedToneBlockType,
  isValidActionUri,
  isValidOntologyUri,
  isValidToneChartType,
  validateToneIRProps,
} from "../shell/tone-ir.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");
const VECTORS_PATH = path.join(REPO_ROOT, "server/pkg/extsdk/testdata_parity_vectors.json");

interface ParityVectorSuite {
  standard_ui_slots: string[];
  non_standard_ui_slots: string[];
  standard_tone_block_types: string[];
  disallowed_tone_block_types: string[];
  standard_tone_chart_types: string[];
  allowed_entry_origins: string[];
  entry_url_cases: Array<{ url: string; valid: boolean }>;
  fdb_uri_cases: Array<{ uri: string; valid: boolean }>;
  ontology_uri_cases: Array<{ uri: string; valid: boolean }>;
  action_uri_cases: Array<{ uri: string; valid: boolean }>;
  tone_ir_cases: Array<{ name: string; doc: Record<string, unknown>; valid: boolean }>;
}

const vectors: ParityVectorSuite = JSON.parse(fs.readFileSync(VECTORS_PATH, "utf8"));

describe("Issue #36: 100% Go<->TS Protocol Parity (12 Slots, 14 Tone IR Blocks, EntryURL, fdb:// URI)", () => {
  it("matches exact 12 standard UI slots SSOT between Go extsdk and TS plugin-registry", () => {
    assert.deepEqual([...STANDARD_UI_SLOTS], vectors.standard_ui_slots);
    const slotSet = new Set<string>(STANDARD_UI_SLOTS);
    for (const bad of vectors.non_standard_ui_slots) {
      assert.equal(slotSet.has(bad), false, `non-standard slot must be excluded: ${bad}`);
    }
  });

  it("matches exact 14 canonical Tone IR block types & 9 chart types between Go and TS", () => {
    assert.deepEqual([...STANDARD_TONE_BLOCK_TYPES], vectors.standard_tone_block_types);
    assert.deepEqual([...STANDARD_TONE_CHART_TYPES], vectors.standard_tone_chart_types);
    for (const good of vectors.standard_tone_block_types) {
      assert.equal(isAllowedToneBlockType(good), true, `expected canonical block ${good}`);
    }
    for (const bad of vectors.disallowed_tone_block_types) {
      assert.equal(isAllowedToneBlockType(bad), false, `expected disallowed block ${bad}`);
    }
    for (const ct of vectors.standard_tone_chart_types) {
      assert.equal(isValidToneChartType(ct), true, `expected canonical chart type ${ct}`);
    }
    assert.equal(isValidToneChartType("EvilChart"), false);
  });

  it("matches Go extsdk.ValidateUIEntryURL on every shared EntryURL vector", () => {
    for (const tc of vectors.entry_url_cases) {
      const res = validateIframeEntryUrl(tc.url, vectors.allowed_entry_origins);
      assert.equal(
        res !== null,
        tc.valid,
        `validateIframeEntryUrl(${JSON.stringify(tc.url)}) = ${JSON.stringify(res)}, want valid=${tc.valid}`,
      );
    }
    // Reverse :443 normalization when allowlist explicitly includes :443
    assert.equal(
      validateIframeEntryUrl("https://plugins.corp.example/app", [
        "https://plugins.corp.example:443",
      ]),
      "https://plugins.corp.example/app",
    );
  });

  it("matches Go extsdk.ParseURI on every shared fdb:// URI vector and blocks traversal in navigate_uri RPC", () => {
    const iframeWindow = { postMessage() {} } as unknown as Window;
    const mockPort = { postMessage() {} };
    for (const tc of vectors.fdb_uri_cases) {
      assert.equal(
        isSafeFdbNavigateUri(tc.uri),
        tc.valid,
        `isSafeFdbNavigateUri(${JSON.stringify(tc.uri)}) want ${tc.valid}`,
      );
      const envelope = {
        channel: IFRAME_RPC_CHANNEL,
        version: 1,
        id: "parity-1",
        method: "navigate_uri",
        params: { uri: tc.uri },
      };

      // 1. Bound MessageChannel port transport (opaque sandboxed iframes)
      const portNavigated: string[] = [];
      const portRes = dispatchIframeRpcPortMessage(envelope, mockPort, {
        onNavigateUri: (u) => portNavigated.push(u),
      });
      assert.equal(
        portRes.accepted,
        tc.valid,
        `navigate_uri port RPC for ${JSON.stringify(tc.uri)} accepted=${portRes.accepted}, want ${tc.valid}`,
      );
      assert.equal(portNavigated.length, tc.valid ? 1 : 0);

      // 2. Origin-pinned HTTPS window transport (explicit allowlisted HTTPS origins)
      const winNavigated: string[] = [];
      const rpcRes = dispatchIframeRpcMessage(
        {
          origin: "https://app.fdbase.example",
          source: iframeWindow,
          data: envelope,
        },
        {
          iframeWindow,
          expectedOrigin: "https://app.fdbase.example",
          onNavigateUri: (u) => winNavigated.push(u),
        },
      );
      assert.equal(
        rpcRes.accepted,
        tc.valid,
        `navigate_uri window RPC for ${JSON.stringify(tc.uri)} accepted=${rpcRes.accepted}, want ${tc.valid}`,
      );
      assert.equal(winNavigated.length, tc.valid ? 1 : 0);
    }
  });

  it("matches Go extsdk.ParseOntologyURI & ParseActionURI on every shared ontology/action URI vector", () => {
    for (const tc of vectors.ontology_uri_cases) {
      assert.equal(
        isValidOntologyUri(tc.uri),
        tc.valid,
        `isValidOntologyUri(${JSON.stringify(tc.uri)}) want ${tc.valid}`,
      );
    }
    for (const tc of vectors.action_uri_cases) {
      assert.equal(
        isValidActionUri(tc.uri),
        tc.valid,
        `isValidActionUri(${JSON.stringify(tc.uri)}) want ${tc.valid}`,
      );
    }
  });

  it("matches Go extsdk.ValidateToneIRProps on every shared Tone IR vector and enforces MaxToneBlockCount", () => {
    for (const tc of vectors.tone_ir_cases) {
      const res = validateToneIRProps(tc.doc);
      assert.equal(
        res.ok,
        tc.valid,
        `validateToneIRProps(${tc.name}) ok=${res.ok} err=${res.error}, want valid=${tc.valid}`,
      );
    }

    const tooMany = Array.from({ length: MAX_TONE_BLOCK_COUNT + 1 }, (_, i) => ({
      id: `b-${i}`,
      type: "MetricStrip",
    }));
    assert.equal(validateToneIRProps({ blocks: tooMany }).ok, false);
  });

  it("propagates allowed_entry_origins, path, uri_pattern, and view.route navKey fallback in ShellPluginRegistry", () => {
    const registry = new ShellPluginRegistry();
    registry.applyUIManifest({
      profile: "workspace",
      allowed_entry_origins: ["https://plugins.corp.example"],
      capabilities: { fts: true },
      extensions: [{ slug: "ext-quote", enabled: true }],
      slots: [
        {
          id: "quote_l1_route",
          slot: "view.route",
          extension: "ext-quote",
          title: "Quote L1",
          path: "/quote",
          uri_pattern: "fdb://*/ext:quote/doc/*",
          render_tier: "l1_block",
          meta: {
            tone_ir: {
              schema_version: "tone.blocks/v1",
              root: { id: "r1", type: "AppPage", children: [{ id: "p1", type: "PropertyDrawer" }] },
            },
          },
        },
      ],
    });

    const snap = registry.getCapabilitiesSnapshot();
    assert.deepEqual([...snap.allowedEntryOrigins], ["https://plugins.corp.example"]);

    const route = registry.getRouteEntry("quote_l1_route");
    assert.ok(route, "view.route slot without nav_key must fall back to s.id");
    assert.equal(route.path, "/quote");
    assert.equal(route.uriPattern, "fdb://*/ext:quote/doc/*");
    assert.equal(route.renderTier, "l1_block");
  });

  it("wires ShellViewHost to render render_tier l1_block and pass allowedEntryOrigins to validateIframeEntryUrl", () => {
    const hostSrc = fs.readFileSync(
      path.join(REPO_ROOT, "web/src/shell/ShellViewHost.tsx"),
      "utf8",
    );
    assert.ok(
      hostSrc.includes("LazyL1ToneBlockView") && hostSrc.includes("validateToneIRProps"),
      "ShellViewHost.tsx must validate and render l1_block Tone IR views",
    );
    assert.ok(
      hostSrc.includes("shellCapabilities.allowedEntryOrigins"),
      "ShellViewHost.tsx must pass shellCapabilities.allowedEntryOrigins to validateIframeEntryUrl",
    );
  });
});
