import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";

import type * as CatalogRadarModule from "../components/fabric-visuals/CatalogRadarEmptySvg.tsx";
import type * as FabricLinkPulseModule from "../components/fabric-visuals/FabricLinkPulse.tsx";
import type * as GatewayTelemetryModule from "../components/fabric-visuals/GatewayTelemetryVisual.tsx";
import type * as RoutingCircuitModule from "../components/fabric-visuals/RoutingCircuitSvg.tsx";
import type * as RuntimeEngineModule from "../components/fabric-visuals/RuntimeEngineVisuals.tsx";

type FabricVisualsModule = typeof CatalogRadarModule &
  typeof FabricLinkPulseModule &
  typeof GatewayTelemetryModule &
  typeof RoutingCircuitModule &
  typeof RuntimeEngineModule;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "../..");
const VISUALS_DIR = path.join(WEB_ROOT, "src/components/fabric-visuals");

const EXPECTED_FILES = [
  "fabric-motion.css",
  "FabricLinkPulse.tsx",
  "GatewayTelemetryVisual.tsx",
  "RuntimeEngineVisuals.tsx",
  "RoutingCircuitSvg.tsx",
  "CatalogRadarEmptySvg.tsx",
] as const;

describe("Intelligence Fabric Precision SVG & GPU Motion Library", () => {
  let server: ViteDevServer;
  let mod: FabricVisualsModule;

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
    const [catalogMod, linkPulseMod, telemetryMod, routingMod, runtimeMod] = await Promise.all([
      server.ssrLoadModule("/src/components/fabric-visuals/CatalogRadarEmptySvg.tsx"),
      server.ssrLoadModule("/src/components/fabric-visuals/FabricLinkPulse.tsx"),
      server.ssrLoadModule("/src/components/fabric-visuals/GatewayTelemetryVisual.tsx"),
      server.ssrLoadModule("/src/components/fabric-visuals/RoutingCircuitSvg.tsx"),
      server.ssrLoadModule("/src/components/fabric-visuals/RuntimeEngineVisuals.tsx"),
    ]);
    mod = {
      ...catalogMod,
      ...linkPulseMod,
      ...telemetryMod,
      ...routingMod,
      ...runtimeMod,
    } as FabricVisualsModule;
  });

  after(async () => {
    await server?.close();
  });

  it("delivers all 6 precision visual files and exposes every component", () => {
    for (const file of EXPECTED_FILES) {
      assert.ok(
        fs.existsSync(path.join(VISUALS_DIR, file)),
        `Expected fabric-visuals/${file} to exist`,
      );
    }

    assert.equal(typeof mod.FabricLinkPulse, "function");
    assert.equal(typeof mod.ModelMatrixStrip, "function");
    assert.equal(typeof mod.LatencySparkline, "function");
    assert.equal(typeof mod.ProbePulseIndicator, "function");
    assert.equal(typeof mod.resolveLatencyBars, "function");
    assert.equal(typeof mod.EngineTurbineIcon, "function");
    assert.equal(typeof mod.SignalBarsIcon, "function");
    assert.equal(typeof mod.NodeTunnelStrip, "function");
    assert.equal(typeof mod.RoutingCircuitSvg, "function");
    assert.equal(typeof mod.CatalogRadarEmptySvg, "function");
  });

  it("renders FabricLinkPulse across all 4 physical states (idle, probing, connected, error)", () => {
    const provider = {
      name: "DeepSeek",
      iconPath: "/provider-icons/deepseek.svg",
      iconTone: "mono",
      iconFrame: "none",
    };

    const idleHtml = renderToStaticMarkup(
      React.createElement(mod.FabricLinkPulse, { status: "idle", provider }),
    );
    assert.match(idleHtml, /data-fabric-visual="link-pulse"/);
    assert.match(idleHtml, /data-status="idle"/);
    assert.match(idleHtml, /fabric-idle-glide/);
    assert.match(idleHtml, /<svg\b/);

    const probingHtml = renderToStaticMarkup(
      React.createElement(mod.FabricLinkPulse, { status: "probing", provider }),
    );
    assert.match(probingHtml, /data-status="probing"/);
    assert.match(probingHtml, /fabric-scan-sweep/);
    assert.match(probingHtml, /fabric-turbine-active/);

    const connectedHtml = renderToStaticMarkup(
      React.createElement(mod.FabricLinkPulse, {
        status: "connected",
        provider,
        latencyMs: 218,
        discoveredCount: 12,
      }),
    );
    assert.match(connectedHtml, /data-status="connected"/);
    assert.match(connectedHtml, /fabric-beam-flow-reverse/);
    assert.match(connectedHtml, /fabric-pulse-ring/);
    assert.match(connectedHtml, /218 ms/);
    assert.match(connectedHtml, /· 12/);

    const errorHtml = renderToStaticMarkup(
      React.createElement(mod.FabricLinkPulse, { status: "error", provider }),
    );
    assert.match(errorHtml, /data-status="error"/);
    assert.match(errorHtml, /fabric-fault-pulse/);
    assert.match(errorHtml, /var\(--tone-danger\)/);
  });

  it("renders ModelMatrixStrip, LatencySparkline, and ProbePulseIndicator with accurate 4-bar thresholds", () => {
    assert.equal(mod.resolveLatencyBars(186), 4);
    assert.equal(mod.resolveLatencyBars(299), 4);
    assert.equal(mod.resolveLatencyBars(300), 3);
    assert.equal(mod.resolveLatencyBars(799), 3);
    assert.equal(mod.resolveLatencyBars(800), 2);
    assert.equal(mod.resolveLatencyBars(1799), 2);
    assert.equal(mod.resolveLatencyBars(1800), 1);
    assert.equal(mod.resolveLatencyBars(null), 0);

    const models = Array.from({ length: 30 }, (_, idx) => ({
      id: `model-${idx + 1}`,
      status:
        idx === 0
          ? ("probing" as const)
          : idx < 10
            ? ("ok" as const)
            : idx === 10
              ? ("error" as const)
              : ("idle" as const),
      latencyMs: idx > 0 && idx < 10 ? 140 + idx * 45 : null,
    }));

    const matrixHtml = renderToStaticMarkup(
      React.createElement(mod.ModelMatrixStrip, { models, maxCells: 24 }),
    );
    assert.match(matrixHtml, /data-fabric-visual="model-matrix"/);
    assert.match(matrixHtml, /data-probing="true"/);
    assert.match(matrixHtml, /data-cell-status="probing"/);
    assert.match(matrixHtml, /data-cell-status="ok"/);
    assert.match(matrixHtml, /data-cell-status="error"/);
    assert.match(matrixHtml, /data-cell-status="idle"/);
    assert.match(matrixHtml, /\+6/);
    assert.match(matrixHtml, /data-fabric-visual="latency-sparkline"/);
    assert.match(matrixHtml, /title="model-2 · 185 ms"/);

    const probeProbingHtml = renderToStaticMarkup(
      React.createElement(mod.ProbePulseIndicator, { status: "probing" }),
    );
    assert.match(probeProbingHtml, /data-status="probing"/);
    assert.match(probeProbingHtml, /fabric-radar-sweep-fast/);

    const probeOkHtml = renderToStaticMarkup(
      React.createElement(mod.ProbePulseIndicator, { status: "ok", latencyMs: 186 }),
    );
    assert.match(probeOkHtml, /data-status="ok"/);
    assert.match(probeOkHtml, /data-bars="4"/);
    assert.match(probeOkHtml, /186ms/);

    const probeErrHtml = renderToStaticMarkup(
      React.createElement(mod.ProbePulseIndicator, { status: "error" }),
    );
    assert.match(probeErrHtml, /data-status="error"/);
    assert.match(probeErrHtml, /var\(--tone-danger\)/);
  });

  it("renders RuntimeEngineVisuals (7-blade EngineTurbineIcon, SignalBarsIcon, NodeTunnelStrip)", () => {
    const runningTurbine = renderToStaticMarkup(
      React.createElement(mod.EngineTurbineIcon, { state: "running", size: 24 }),
    );
    assert.match(runningTurbine, /data-fabric-visual="engine-turbine"/);
    assert.match(runningTurbine, /fabric-turbine-running/);
    const bladeMatches = runningTurbine.match(/<path\b/g) ?? [];
    assert.equal(bladeMatches.length, 7, "Expected 7 precision blades on EngineTurbineIcon");

    const activeTurbine = renderToStaticMarkup(
      React.createElement(mod.EngineTurbineIcon, { state: "active", size: 26 }),
    );
    assert.match(activeTurbine, /fabric-turbine-active/);

    const readySignal = renderToStaticMarkup(
      React.createElement(mod.SignalBarsIcon, { state: "ready" }),
    );
    assert.match(readySignal, /data-fabric-visual="signal-bars"/);
    assert.match(readySignal, /data-state="ready"/);
    assert.match(readySignal, /fabric-signal-breathe/);

    const authSignal = renderToStaticMarkup(
      React.createElement(mod.SignalBarsIcon, { state: "auth_required" }),
    );
    assert.match(authSignal, /var\(--tone-warning\)/);

    const tunnelHtml = renderToStaticMarkup(
      React.createElement(mod.NodeTunnelStrip, {
        nodeLabel: "@mac-studio",
        nodeCount: 2,
        latencyMs: 14,
      }),
    );
    assert.match(tunnelHtml, /data-fabric-visual="node-tunnel"/);
    assert.match(tunnelHtml, /fdbased/);
    assert.match(tunnelHtml, /@mac-studio/);
    assert.match(tunnelHtml, /fabric-beam-flow/);
    assert.match(tunnelHtml, /14ms/);
  });

  it("renders RoutingCircuitSvg primary + failover chain and CatalogRadarEmptySvg", () => {
    const circuitHtml = renderToStaticMarkup(
      React.createElement(mod.RoutingCircuitSvg, {
        intentLabel: "深度推理",
        primary: { id: "p1", label: "claude-sonnet-4-5", provider: "Anthropic", healthy: true },
        fallbacks: [
          { id: "f1", label: "deepseek-reasoner", provider: "DeepSeek" },
          { id: "f2", label: "gpt-5.2", provider: "OpenAI" },
          { id: "f3", label: "gemini-2.5-pro", provider: "Google" },
        ],
      }),
    );
    assert.match(circuitHtml, /data-fabric-visual="routing-circuit"/);
    assert.match(circuitHtml, /data-fallback-count="3"/);
    assert.match(circuitHtml, /深度推理/);
    assert.match(circuitHtml, /claude-sonnet-4-5/);
    assert.match(circuitHtml, /deepseek-reasoner/);
    assert.match(circuitHtml, /gpt-5\.2/);
    assert.match(circuitHtml, /\+1/);
    assert.match(circuitHtml, /fabric-beam-flow-slow/);

    const radarHtml = renderToStaticMarkup(
      React.createElement(mod.CatalogRadarEmptySvg, { size: 64, scanning: true }),
    );
    assert.match(radarHtml, /data-fabric-visual="catalog-radar"/);
    assert.match(radarHtml, /width="64"/);
    assert.match(radarHtml, /height="64"/);
    assert.match(radarHtml, /fabric-radar-sweep/);
  });

  it("strictly satisfies Tone UI token parity, GPU-only keyframes, prefers-reduced-motion, and zero forbidden APIs", () => {
    const css = fs.readFileSync(path.join(VISUALS_DIR, "fabric-motion.css"), "utf8");
    const requiredKeyframes = [
      "fabric-turbine-spin",
      "fabric-beam-flow",
      "fabric-scan-sweep",
      "fabric-pulse-ring",
      "fabric-spark-dot",
      "fabric-radar-sweep",
      "fabric-matrix-breathe",
    ];
    for (const kf of requiredKeyframes) {
      assert.match(css, new RegExp(`@keyframes\\s+${kf}\\b`), `Missing @keyframes ${kf}`);
    }
    assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);

    const forbiddenTransition = ["transition", "all"].join("-");
    const forbiddenPalette =
      /\b(?:emerald|zinc|slate|gray|neutral|stone|red|amber|green|blue)-\d{2,3}\b/;
    const forbiddenHex = /#(?:fff|ffffff|000|000000)\b/i;

    for (const file of EXPECTED_FILES) {
      const content = fs.readFileSync(path.join(VISUALS_DIR, file), "utf8");
      assert.equal(content.includes("@radix-ui"), false, `${file} must not reference @radix-ui`);
      assert.equal(
        content.includes(forbiddenTransition),
        false,
        `${file} must not use ${forbiddenTransition}`,
      );
      assert.equal(
        forbiddenPalette.test(content),
        false,
        `${file} must use --tone-* tokens instead of hardcoded Tailwind palette colors`,
      );
      assert.equal(
        forbiddenHex.test(content),
        false,
        `${file} must not hardcode #fff/#000 hex values`,
      );
    }
  });
});
