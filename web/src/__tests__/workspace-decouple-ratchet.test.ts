import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { build as viteBuild, type ViteDevServer } from "vite";

import { api, channelsApi } from "../api.ts";
import { settingsApi } from "../api/settings.ts";
import { formatMsToTimecode } from "../lib/human-format.ts";
import {
  BUILTIN_SHELL_PLUGIN_IDS,
  BUILTIN_SHELL_PLUGINS,
  CORE_SHELL_PLUGIN_IDS,
  registerBuiltinShellPlugins,
  WORKSPACE_SUITE_COMPILED_IN,
} from "../shell/builtin-plugins.ts";
import { ShellPluginRegistry } from "../shell/plugin-registry.ts";
import { createTestViteServer } from "./helpers/vite-test-server.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "../..");
const SRC_DIR = path.join(WEB_ROOT, "src");

function readSrc(rel: string): string {
  return fs.readFileSync(path.join(SRC_DIR, rel), "utf8");
}

function collectNonTestSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "__tests__" || entry.name === "node_modules" || entry.name === "dist") {
        continue;
      }
      out.push(...collectNonTestSourceFiles(full));
    } else if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) {
      out.push(full);
    }
  }
  return out;
}

/**
 * ADR-0006 Stage 3A + Stage 3B permanently excised paths (all 6 office/cloud-drive domains:
 * hub/conversations, projects, calendar, meetings, agent-rooms, cloud-assets).
 */
const EXCISED_STAGE3_PATHS: ReadonlyArray<string> = [
  // Excised views & component directories
  "components/CalendarView.tsx",
  "components/HubView.tsx",
  "components/MeetingsView.tsx",
  "components/ProjectsView.tsx",
  "components/calendar",
  "components/hub",
  "components/meetings",
  "components/projects",
  "components/spaces/SpacesCloudTab.tsx",
  // Excised API clients
  "api/agentrooms.ts",
  "api/calendar.ts",
  "api/cloudassets.ts",
  "api/hub.ts",
  "api/meetings.ts",
  "api/projects.ts",
  // Excised domain types
  "types/calendar.ts",
  "types/hub.ts",
  "types/meetings.ts",
  "types/projects.ts",
  // Excised shell workspace stub, calendar grid engine & calendar locales
  "shell/builtin-plugins-workspace.ts",
  "lib/ext-calendar-grid.ts",
  "lib/locales/en/extra-calendar.ts",
  "lib/locales/zh-CN/extra-calendar.ts",
];

const FORBIDDEN_OFFICE_CHUNK_PATTERNS: ReadonlyArray<RegExp> = [
  /^HubView-.*\.js$/i,
  /^HubInspectorPane-.*\.js$/i,
  /^MeetingsView-.*\.js$/i,
  /^MeetingLiveRecorderDialog-.*\.js$/i,
  /^MeetingModals-.*\.js$/i,
  /^MeetingAnalysisTabs-.*\.js$/i,
  /^MeetingTranscriptPane-.*\.js$/i,
  /^meeting-utils-.*\.js$/i,
  /^CalendarView-.*\.js$/i,
  /^CalendarDialogs-.*\.js$/i,
  /^ext-calendar-grid-.*\.js$/i,
  /^ProjectsView-.*\.js$/i,
  /^AgentRoomWorkbench-.*\.js$/i,
  /^SpacesCloudTab-.*\.js$/i,
];

async function verifyZeroOfficeBuild(profileEnv: string | undefined): Promise<{
  indexChunk: string;
  indexGzipBytes: number;
}> {
  const label = profileEnv ? `profile-${profileEnv}` : "default";
  const tmpOutDir = fs.mkdtempSync(path.join(os.tmpdir(), `fdbase-web-s3b-${label}-`));
  const prevProfile = process.env.VITE_FDBASE_PROFILE;
  if (profileEnv === undefined) {
    delete process.env.VITE_FDBASE_PROFILE;
  } else {
    process.env.VITE_FDBASE_PROFILE = profileEnv;
  }

  try {
    await viteBuild({
      root: WEB_ROOT,
      configFile: path.join(WEB_ROOT, "vite.config.ts"),
      logLevel: "silent",
      build: {
        outDir: tmpOutDir,
        emptyOutDir: true,
      },
    });

    const assetsDir = path.join(tmpOutDir, "assets");
    const assetFiles = fs.readdirSync(assetsDir);

    const leakedChunks: string[] = [];
    for (const fileName of assetFiles) {
      if (FORBIDDEN_OFFICE_CHUNK_PATTERNS.some((re) => re.test(fileName))) {
        leakedChunks.push(fileName);
      }
    }
    assert.deepEqual(
      leakedChunks,
      [],
      `${label} build must emit ZERO office/cloud-drive chunks, but found: ${leakedChunks.join(", ")}`,
    );

    // Core data-foundation chunks must still be present and main entry gzip <= 200 KB
    const indexChunk = assetFiles.find((f) => /^index-.*\.js$/.test(f));
    assert.ok(indexChunk, `Expected main entry index-*.js chunk in ${label} build`);
    assert.ok(
      assetFiles.some((f) => /^SpacesView-.*\.js$/.test(f)),
      `Expected SpacesView chunk in ${label} build`,
    );
    assert.ok(
      assetFiles.some((f) => /^TablesView-.*\.js$/.test(f)),
      `Expected TablesView chunk in ${label} build`,
    );
    assert.ok(
      assetFiles.some((f) => /^OntologyStudioView-.*\.js$/.test(f)),
      `Expected OntologyStudioView chunk in ${label} build`,
    );

    const indexGzipBytes = zlib.gzipSync(fs.readFileSync(path.join(assetsDir, indexChunk)), {
      level: 9,
    }).length;
    assert.ok(
      indexGzipBytes <= 200 * 1024,
      `Main entry ${indexChunk} (${label}) gzip (${(indexGzipBytes / 1024).toFixed(1)} KB) must stay <= 200 KB`,
    );

    return { indexChunk, indexGzipBytes };
  } finally {
    if (prevProfile === undefined) {
      delete process.env.VITE_FDBASE_PROFILE;
    } else {
      process.env.VITE_FDBASE_PROFILE = prevProfile;
    }
    fs.rmSync(tmpOutDir, { recursive: true, force: true });
  }
}

describe("ADR-0006 Stage 3B: Permanent physical-excision anti-regression ratchets (all 6 office/cloud-drive domains)", () => {
  it("enforces physical absence of all 6 excised office/cloud-drive domains (including MeetingsView/components/meetings/api/meetings/types/meetings)", () => {
    const resurrected: string[] = [];
    for (const rel of EXCISED_STAGE3_PATHS) {
      if (fs.existsSync(path.join(SRC_DIR, rel))) {
        resurrected.push(`web/src/${rel}`);
      }
    }
    assert.deepEqual(
      resurrected,
      [],
      `Physically excised Stage 3A/3B office/cloud-drive files must never return to main repo:\n${resurrected.join("\n")}`,
    );
  });

  it("enforces zero imports of excised Stage 3A/3B modules and zero excised API endpoints across web/src/**", () => {
    const forbiddenImportRe =
      /from\s+["'][^"']*(?:components\/(?:calendar|hub|meetings|projects)|CalendarView|HubView|MeetingsView|ProjectsView|SpacesCloudTab|api\/(?:agentrooms|calendar|cloudassets|hub|meetings|projects)|types\/(?:calendar|hub|meetings|projects)|ext-calendar-grid|extra-calendar|builtin-plugins-workspace)["']/;
    const forbiddenEndpointRe =
      /\/api\/v1\/(?:meetings|spaces\/[^"'\s]+\/meetings|spaces\/[^"'\s]+\/meeting-rules|asset-stores|asset-conflicts|calendar|agent-rooms|conversations|projects)/;

    const importViolations: string[] = [];
    const endpointViolations: string[] = [];
    for (const file of collectNonTestSourceFiles(SRC_DIR)) {
      const rel = path.relative(SRC_DIR, file).replace(/\\/g, "/");
      const src = fs.readFileSync(file, "utf8");
      const importMatch = src.match(forbiddenImportRe);
      if (importMatch) {
        importViolations.push(`src/${rel}: ${importMatch[0]}`);
      }
      const endpointMatch = src.match(forbiddenEndpointRe);
      if (endpointMatch) {
        endpointViolations.push(`src/${rel}: ${endpointMatch[0]}`);
      }
    }
    assert.deepEqual(
      importViolations,
      [],
      `Forbidden imports of physically excised Stage 3A/3B modules:\n${importViolations.join("\n")}`,
    );
    assert.deepEqual(
      endpointViolations,
      [],
      `Forbidden HTTP endpoints of physically excised Stage 3A/3B domains:\n${endpointViolations.join("\n")}`,
    );

    const apiBarrelSrc = readSrc("api.ts");
    const kbApiSrc = readSrc("api/kb.ts");
    const apiDataSrc = readSrc("lib/api-data.ts");
    const settingsApiSrc = readSrc("api/settings.ts");
    const settingsOpsSrc = readSrc("lib/api-settings-ops.ts");
    const gatewaySettingsSrc = readSrc("components/SettingsIntelligenceGateway.tsx");

    assert.equal(
      /agentroomsApi|calendarApi|cloudassetsApi|hubApi|meetingsApi|projectsApi/.test(apiBarrelSrc),
      false,
      "api.ts must not re-export excised Stage 3A/3B office/cloud-drive API clients",
    );
    assert.equal(
      /\/asset-stores|\/asset-conflicts/.test(kbApiSrc),
      false,
      "api/kb.ts must contain zero cloudassets endpoints",
    );
    assert.equal(
      /\/asset-stores|\/asset-conflicts|meetingsApi|runMeetingRecipe|\/api\/v1\/meetings/.test(
        apiDataSrc,
      ),
      false,
      "lib/api-data.ts must contain zero cloudassets or meetings endpoints",
    );
    assert.equal(
      /\/api\/v1\/channels/.test(settingsApiSrc),
      false,
      "api/settings.ts must delegate external channel endpoints to api/channels.ts",
    );
    assert.equal(
      /\/api\/v1\/meetings\/asr|testMeetingASR/.test(settingsOpsSrc),
      false,
      "lib/api-settings-ops.ts must contain zero excised meetings ASR endpoints",
    );
    assert.equal(
      /getMeetingASRStatus|testMeetingASR|meeting-utils/.test(gatewaySettingsSrc),
      false,
      "SettingsIntelligenceGateway.tsx must contain zero excised meetings ASR calls or imports",
    );

    assert.equal(settingsApi.listChannels, channelsApi.listChannels);
    assert.equal(settingsApi.createChannel, channelsApi.createChannel);
    assert.equal(settingsApi.updateChannel, channelsApi.updateChannel);
    assert.equal(settingsApi.testChannel, channelsApi.testChannel);
    assert.equal(settingsApi.deleteChannel, channelsApi.deleteChannel);
    assert.equal(api.listChannels, channelsApi.listChannels);
  });

  it("preserves all 5 mandatory retained capabilities (calendar-grid, SpacesConnectorsTab, external SettingsChannelsTab shell, L2 /apps/<slug>/ iframe host, space.previewTab host)", () => {
    // 1. Shared zero-dependency calendar-grid.ts (used by TablesCalendarView)
    assert.equal(
      fs.existsSync(path.join(SRC_DIR, "lib/calendar-grid.ts")),
      true,
      "web/src/lib/calendar-grid.ts must be retained for TablesCalendarView",
    );
    const calendarGridSrc = readSrc("lib/calendar-grid.ts");
    assert.equal(
      /components\/calendar|ext-calendar-grid/.test(calendarGridSrc),
      false,
      "lib/calendar-grid.ts must remain pure shared utility with zero reverse imports",
    );
    assert.equal(
      /^\s*import\s+/m.test(calendarGridSrc),
      false,
      "lib/calendar-grid.ts must remain zero-dependency",
    );

    // 2. SpacesConnectorsTab retained declaratively via space.rightPanel (zero SpacesCloudTab)
    assert.equal(
      fs.existsSync(path.join(SRC_DIR, "components/spaces/SpacesConnectorsTab.tsx")),
      true,
      "SpacesConnectorsTab.tsx must be retained",
    );
    const rightCanvasSrc = readSrc("components/spaces/SpacesRightCanvas.tsx");
    assert.equal(
      /SpacesCloudTab|SpacesConnectorsTab|space\.panel\.cloud/.test(rightCanvasSrc),
      false,
      "SpacesRightCanvas.tsx must render right panels via space.rightPanel slot with zero cloud tab references",
    );
    assert.match(
      rightCanvasSrc,
      /useVisibleShellSlots<SpaceRightPanelPayload>\(\s*["']space\.rightPanel["']\s*\)/,
    );
    assert.match(rightCanvasSrc, /"spaces\.kb-connectors"/);

    // 3. SettingsChannelsTab retained as external channel config shell (zero hardcoded builtin driver presets)
    assert.equal(
      fs.existsSync(path.join(SRC_DIR, "components/SettingsChannelsTab.tsx")),
      true,
      "SettingsChannelsTab.tsx must be retained as external channel plugin config shell",
    );
    const settingsViewSrc = readSrc("components/SettingsView.tsx");
    assert.equal(
      /SettingsChannelsTab/.test(settingsViewSrc),
      false,
      "SettingsView.tsx must render settings tabs declaratively via useVisibleShellSlots('settings.tab')",
    );
    assert.match(settingsViewSrc, /useVisibleShellSlots<[^>]+>\(\s*["']settings\.tab["']\s*\)/);

    const channelsUtilsSrc = readSrc("components/settings/channels/channels-utils.ts");
    assert.equal(
      /\bBUILTIN_PRESETS\b|\bresolveEmailPresetHosts\b/.test(channelsUtilsSrc),
      false,
      "channels-utils.ts must not retain hardcoded builtin driver presets",
    );
    assert.match(channelsUtilsSrc, /export const OFFICIAL_PLUGIN_PRESETS/);

    // 4. L2 /apps/<slug>/ static proxy & Sandboxed iframe hosting intact (zero allow-same-origin)
    const sandboxIframeSrc = readSrc("shell/SandboxedSlotIframe.tsx");
    const iframeSecSrc = readSrc("shell/iframe-security.ts");
    const viewHostSrc = readSrc("shell/ShellViewHost.tsx");
    const registrySrc = readSrc("shell/plugin-registry.ts");
    assert.match(iframeSecSrc, /pathname\.startsWith\("\/apps\/"\)/);
    assert.match(iframeSecSrc, /IFRAME_RPC_INIT_TYPE\s*=\s*"fdbase:rpc-init"/);
    assert.match(sandboxIframeSrc, /NEVER `allow-same-origin`/);
    assert.match(viewHostSrc, /isRemoteIframeView/);
    assert.match(registrySrc, /l2_iframe/);

    // 5. space.previewTab Office preview host intact
    const filePreviewSrc = readSrc("components/spaces/SpacesFilePreview.tsx");
    assert.match(filePreviewSrc, /useVisibleShellSlots\(["']space\.previewTab["']\)/);
    assert.match(iframeSecSrc, /session_endpoint/);

    // 6. MobileCaptureSheet stays decoupled from meetings (uses lib/human-format.ts and direct vault upload)
    const mobileCaptureSrc = readSrc("components/MobileCaptureSheet.tsx");
    assert.equal(
      /components\/meetings|meeting-utils|transcribeMeetingAudio/.test(mobileCaptureSrc),
      false,
    );
    assert.match(
      mobileCaptureSrc,
      /import\s*\{[^}]*\bformatMsToTimecode\b[^}]*\}\s*from\s*["']@\/lib\/human-format["']/,
    );
  });

  it("enforces Stage 3B zero-workspace-plugin core shell contract (8 core plugins only)", () => {
    const builtinSrc = readSrc("shell/builtin-plugins.ts");
    const profileGatingSrc = readSrc("shell/profile-gating.ts");

    for (const forbidden of [
      "HubView",
      "ProjectsView",
      "CalendarView",
      "MeetingsView",
      "AgentRoomWorkbench",
      "SpacesCloudTab",
      "space.panel.cloud",
      "builtin:meetings",
      "builtin-plugins-workspace",
    ]) {
      assert.equal(
        builtinSrc.includes(forbidden),
        false,
        `shell/builtin-plugins.ts must not reference excised symbol ${forbidden}`,
      );
    }

    for (const forbiddenBuiltin of [
      "builtin:hub",
      "builtin:projects",
      "builtin:calendar",
      "builtin:meetings",
    ]) {
      assert.equal(
        profileGatingSrc.includes(forbiddenBuiltin),
        false,
        `shell/profile-gating.ts must not retain excised builtin id ${forbiddenBuiltin}`,
      );
    }

    assert.match(builtinSrc, /id:\s*"settings\.tab\.channels"/);
    assert.match(builtinSrc, /slot:\s*"settings\.tab"/);
    assert.match(builtinSrc, /id:\s*"spaces\.kb-connectors"/);

    assert.equal(WORKSPACE_SUITE_COMPILED_IN, false);
    assert.deepEqual(BUILTIN_SHELL_PLUGIN_IDS, [...CORE_SHELL_PLUGIN_IDS]);
    assert.equal(BUILTIN_SHELL_PLUGINS.length, 8);
  });
});

describe("ADR-0006 Stage 3B: Runtime slot contracts, human-format timecode parity & SSR rendering", () => {
  let vite: ViteDevServer;

  before(async () => {
    vite = await createTestViteServer(WEB_ROOT, { logLevel: "error" });
  });

  after(async () => {
    await vite?.close();
  });

  it("retains pure formatMsToTimecode formatting in lib/human-format.ts", () => {
    assert.equal(formatMsToTimecode(0), "00:00");
    assert.equal(formatMsToTimecode(62_000), "01:02");
    assert.equal(formatMsToTimecode(3_662_000), "01:01:02");
    assert.equal(
      formatMsToTimecode(62_350, { alwaysHours: true, msSeparator: "," }),
      "00:01:02,350",
    );
    assert.equal(
      formatMsToTimecode(62_350, { alwaysHours: true, msSeparator: "." }),
      "00:01:02.350",
    );
  });

  it("registers settings.tab.channels and spaces.kb-connectors declaratively with all 4 excised office navs absent", () => {
    assert.equal(
      WORKSPACE_SUITE_COMPILED_IN,
      false,
      "Stage 3B compiles ZERO workspace office plugins into the main repo",
    );

    const registry = new ShellPluginRegistry();
    const dispose = registerBuiltinShellPlugins(registry, { connectNavigation: false });
    try {
      const snap = registry.getCapabilitiesSnapshot();
      assert.equal(snap.isNavEnabled("hub"), false);
      assert.equal(snap.isNavEnabled("projects"), false);
      assert.equal(snap.isNavEnabled("calendar"), false);
      assert.equal(snap.isNavEnabled("meetings"), false);
      assert.equal(snap.isNavEnabled("spaces"), true);
      assert.equal(snap.isNavEnabled("tables"), true);
      assert.equal(snap.isNavEnabled("ontology"), true);
      assert.equal(snap.defaultNav, "ontology");

      const settingsTabs = registry.getVisibleSlots("settings.tab");
      const channelsSlot = settingsTabs.find((s) => s.id === "settings.tab.channels");
      assert.ok(channelsSlot, "settings.tab.channels must be registered");
      assert.equal(typeof channelsSlot.render, "function");
      assert.ok(channelsSlot.lazyComponent, "settings.tab.channels must expose lazyComponent");

      const spacePanels = registry.getVisibleSlots("space.rightPanel");
      assert.equal(
        spacePanels.some((s) => s.id === "space.panel.cloud"),
        false,
        "space.panel.cloud must be physically excised",
      );
      const connectorsSlot = spacePanels.find((s) => s.id === "spaces.kb-connectors");
      assert.ok(connectorsSlot, "spaces.kb-connectors must be registered");
      assert.equal(typeof connectorsSlot.render, "function");

      // Disabling extensions via ui-manifest hides their declarative slots automatically
      registry.applyUIManifest({
        profile: "fde",
        extensions: [
          { slug: "ext-channels", enabled: false },
          { slug: "kb-connectors", enabled: false },
        ],
        slots: [],
      });
      assert.equal(
        registry.getVisibleSlots("settings.tab").some((s) => s.id === "settings.tab.channels"),
        false,
      );
      assert.equal(
        registry.getVisibleSlots("space.rightPanel").some((s) => s.id === "spaces.kb-connectors"),
        false,
      );
      assert.equal(registry.getCapabilitiesSnapshot().isNavEnabled("meetings"), false);
      assert.equal(registry.getCapabilitiesSnapshot().defaultNav, "ontology");
    } finally {
      dispose();
    }
  });

  it("renders SettingsView channels tab and SpacesRightCanvas connectors panel strictly through registered slots on SSR", async () => {
    const [
      { I18nProvider },
      { SettingsView },
      { SpacesRightCanvas },
      { ShellRegistryContext, ShellPluginRegistry: SsrRegistry },
    ] = await Promise.all([
      vite.ssrLoadModule("/src/lib/i18n.tsx") as Promise<typeof import("../lib/i18n.tsx")>,
      vite.ssrLoadModule("/src/components/SettingsView.tsx") as Promise<
        typeof import("../components/SettingsView.tsx")
      >,
      vite.ssrLoadModule("/src/components/spaces/SpacesRightCanvas.tsx") as Promise<
        typeof import("../components/spaces/SpacesRightCanvas.tsx")
      >,
      vite.ssrLoadModule("/src/shell/plugin-registry.ts") as Promise<
        typeof import("../shell/plugin-registry.ts")
      >,
    ]);

    const reg = new SsrRegistry();
    const ctx = reg.createPluginContext("test:decoupled-slots");
    ctx.registerSlot({
      id: "settings.tab.channels",
      slot: "settings.tab",
      order: 35,
      title: "Channels",
      extensionSlug: "ext-channels",
      meta: { tabKey: "channels" },
      render: ({ refreshTick }: { refreshTick: number }) =>
        React.createElement(
          "div",
          { "data-testid": "slot-channels-body" },
          `CHANNELS_SLOT:${refreshTick}`,
        ),
    });
    ctx.registerSlot({
      id: "spaces.kb-connectors",
      slot: "space.rightPanel",
      order: 30,
      title: "KB Connectors",
      extensionSlug: "kb-connectors",
      render: ({ space }: { space: { slug: string } }) =>
        React.createElement(
          "div",
          { "data-testid": "slot-connectors-body" },
          `CONNECTORS_SLOT:${space.slug}`,
        ),
    });

    const wrap = (el: React.ReactElement) =>
      renderToStaticMarkup(
        React.createElement(
          ShellRegistryContext.Provider,
          { value: reg },
          React.createElement(I18nProvider, null, el),
        ),
      );

    try {
      const settingsHtml = wrap(
        React.createElement(SettingsView, {
          auth: null,
          authDisabled: true,
          onSignOut: () => {},
          initialTabQuery: "channels",
        }),
      );
      assert.match(settingsHtml, /CHANNELS_SLOT:0/);

      const sampleSpace = {
        id: "sp-1",
        slug: "finance",
        name: "Finance",
        kind: "department" as const,
        description: "",
        mount_path: "/finance",
        model_policy: "default",
        created_at: "2026-01-01T00:00:00Z",
      };
      const noopAsync = async () => {};
      const connectorsHtml = wrap(
        React.createElement(SpacesRightCanvas, {
          space: sampleSpace,
          isZh: false,
          effectiveRightPanel: "connectors",
          preview: null,
          loadingPreview: false,
          draftContent: "",
          saving: false,
          autoEditPath: null,
          onSetRightPanel: () => {},
          onSourcesCountChange: () => {},
          onChangeDraft: () => {},
          onSaveTextFile: noopAsync,
          onLoadSheetPage: noopAsync,
          onOpenByRelPath: noopAsync,
          onOpenRenameMove: () => {},
          onOpenVersions: () => {},
          onReindexFile: () => {},
          onAskAiAboutFile: () => {},
          onRevealPath: () => {},
        }),
      );
      assert.match(connectorsHtml, /CONNECTORS_SLOT:finance/);
    } finally {
      ctx.dispose();
    }
  });
});

describe("ADR-0006 Stage 3B: Default & FDE production builds emit ZERO office/cloud-drive chunks", () => {
  it("emits ZERO office/cloud-drive chunks and keeps main entry gzip <= 200 KB in default production build", async () => {
    await verifyZeroOfficeBuild(undefined);
  });

  it("emits ZERO office/cloud-drive chunks and keeps main entry gzip <= 200 KB when VITE_FDBASE_PROFILE=fde", async () => {
    await verifyZeroOfficeBuild("fde");
  });
});
