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

import { api, agentroomsApi, channelsApi, cloudassetsApi } from "../api.ts";
import { hubApi } from "../api/hub.ts";
import { kbApi } from "../api/kb.ts";
import { settingsApi } from "../api/settings.ts";
import { formatMsToTimecode as meetingFormatMsToTimecode } from "../components/meetings/meeting-utils.ts";
import { formatMsToTimecode } from "../lib/human-format.ts";
import {
  BUILTIN_SHELL_PLUGINS,
  isWorkspaceSuiteCompiledForProfile,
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

function readWebFile(rel: string): string {
  return fs.readFileSync(path.join(WEB_ROOT, rel), "utf8");
}

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/[^\n]*/g, (_match, prefix: string) => prefix);
}

const FORBIDDEN_OFFICE_CHUNK_PATTERNS: ReadonlyArray<RegExp> = [
  /^HubView-.*\.js$/i,
  /^HubInspectorPane-.*\.js$/i,
  /^MeetingsView-.*\.js$/i,
  /^MeetingLiveRecorderDialog-.*\.js$/i,
  /^MeetingModals-.*\.js$/i,
  /^meeting-utils-.*\.js$/i,
  /^CalendarView-.*\.js$/i,
  /^CalendarDialogs-.*\.js$/i,
  /^ext-calendar-grid-.*\.js$/i,
  /^ProjectsView-.*\.js$/i,
  /^AgentRoomWorkbench-.*\.js$/i,
];

describe("ADR-0006 P5: Static decoupling ratchets across cross-view boundaries & API modules", () => {
  it("enforces zero direct office-suite imports in MobileCaptureSheet, SettingsView, SpacesRightCanvas, and lib/calendar-grid", () => {
    const mobileCaptureSrc = readSrc("components/MobileCaptureSheet.tsx");
    assert.equal(
      /components\/meetings|meeting-utils/.test(mobileCaptureSrc),
      false,
      "MobileCaptureSheet.tsx must not import from components/meetings/*",
    );
    assert.match(
      mobileCaptureSrc,
      /import\s*\{[^}]*\bformatMsToTimecode\b[^}]*\}\s*from\s*["']@\/lib\/human-format["']/,
      "MobileCaptureSheet.tsx must import formatMsToTimecode from @/lib/human-format",
    );

    const settingsViewSrc = readSrc("components/SettingsView.tsx");
    assert.equal(
      /SettingsChannelsTab/.test(settingsViewSrc),
      false,
      "SettingsView.tsx must have zero direct/lazy imports or references to SettingsChannelsTab",
    );
    assert.match(
      settingsViewSrc,
      /useVisibleShellSlots<[^>]+>\(\s*["']settings\.tab["']\s*\)/,
      "SettingsView.tsx must render settings tabs declaratively via useVisibleShellSlots('settings.tab')",
    );

    const rightCanvasSrc = readSrc("components/spaces/SpacesRightCanvas.tsx");
    assert.equal(
      /SpacesCloudTab|SpacesConnectorsTab/.test(rightCanvasSrc),
      false,
      "SpacesRightCanvas.tsx must have zero direct/lazy imports of SpacesCloudTab or SpacesConnectorsTab",
    );
    assert.match(
      rightCanvasSrc,
      /useVisibleShellSlots<SpaceRightPanelPayload>\(\s*["']space\.rightPanel["']\s*\)/,
      "SpacesRightCanvas.tsx must render right panels declaratively via space.rightPanel slot",
    );
    assert.match(rightCanvasSrc, /"space\.panel\.cloud"/);
    assert.match(rightCanvasSrc, /"spaces\.kb-connectors"/);

    const calendarGridSrc = readSrc("lib/calendar-grid.ts");
    assert.equal(
      /components\/calendar|ext-calendar-grid/.test(calendarGridSrc),
      false,
      "lib/calendar-grid.ts must remain pure shared utility with zero reverse imports to components/calendar/*",
    );
    assert.equal(
      /^\s*import\s+/m.test(calendarGridSrc),
      false,
      "lib/calendar-grid.ts must remain zero-dependency so TablesCalendarView stays decoupled",
    );
  });

  it("enforces compile-time workspace plugin separation in builtin-plugins.ts, builtin-plugins-workspace.ts, and vite.config.ts", () => {
    const builtinSrc = readSrc("shell/builtin-plugins.ts");
    const workspaceSrc = readSrc("shell/builtin-plugins-workspace.ts");
    const viteConfigSrc = readWebFile("vite.config.ts");

    for (const officeView of [
      "HubView",
      "ProjectsView",
      "MeetingsView",
      "CalendarView",
      "AgentRoomWorkbench",
    ]) {
      assert.equal(
        new RegExp(`\\b${officeView}\\b`).test(builtinSrc),
        false,
        `shell/builtin-plugins.ts must not directly reference ${officeView} (belongs in builtin-plugins-workspace.ts)`,
      );
    }

    assert.match(builtinSrc, /import\.meta\.env\.VITE_FDBASE_PROFILE/);
    assert.match(builtinSrc, /builtin-plugins-workspace\.ts/);
    assert.match(builtinSrc, /id:\s*"settings\.tab\.channels"/);
    assert.match(builtinSrc, /slot:\s*"settings\.tab"/);
    assert.match(builtinSrc, /id:\s*"space\.panel\.cloud"/);
    assert.match(builtinSrc, /id:\s*"spaces\.kb-connectors"/);

    assert.match(workspaceSrc, /export function createWorkspaceShellPlugins/);
    assert.match(workspaceSrc, /HubView/);
    assert.match(workspaceSrc, /ProjectsView/);
    assert.match(workspaceSrc, /MeetingsView/);
    assert.match(workspaceSrc, /CalendarView/);
    // Ensure all lazy(() => import(...)) live inside the pure factory (zero top-level lazy calls)
    const beforeFactory = stripComments(
      workspaceSrc.split("export function createWorkspaceShellPlugins")[0] ?? "",
    );
    assert.equal(
      /\blazy\s*\(/.test(beforeFactory),
      false,
      "builtin-plugins-workspace.ts must keep all React.lazy() calls inside createWorkspaceShellPlugins()",
    );

    assert.match(viteConfigSrc, /VITE_FDBASE_PROFILE/);
    assert.match(viteConfigSrc, /builtin-plugins-workspace/);

    // Dockerfile runtime-slim must build Web assets with VITE_FDBASE_PROFILE=fde
    const dockerfileSrc = fs.readFileSync(path.resolve(WEB_ROOT, "../Dockerfile"), "utf8");
    assert.match(dockerfileSrc, /AS web-builder-slim/);
    assert.match(dockerfileSrc, /ARG VITE_FDBASE_PROFILE=fde/);
    assert.match(dockerfileSrc, /COPY --from=web-builder-slim \/app\/web\/dist \/app\/web\/dist/);

    // Pure compile-time profile classifier matches minimal/base/fde vs workspace/enterprise/unset
    assert.equal(isWorkspaceSuiteCompiledForProfile("minimal"), false);
    assert.equal(isWorkspaceSuiteCompiledForProfile("base"), false);
    assert.equal(isWorkspaceSuiteCompiledForProfile(" FDE "), false);
    assert.equal(isWorkspaceSuiteCompiledForProfile("workspace"), true);
    assert.equal(isWorkspaceSuiteCompiledForProfile("enterprise"), true);
    assert.equal(isWorkspaceSuiteCompiledForProfile(undefined), true);
    assert.equal(isWorkspaceSuiteCompiledForProfile(""), true);
  });

  it("verifies modular API extraction for agentrooms, channels, and cloudassets with full re-export compatibility", () => {
    const hubApiSrc = readSrc("api/hub.ts");
    const settingsApiSrc = readSrc("api/settings.ts");
    const kbApiSrc = readSrc("api/kb.ts");
    const apiDataSrc = readSrc("lib/api-data.ts");

    assert.equal(
      /\/api\/v1\/agent-profiles|\/room-turn|\/room-stop/.test(hubApiSrc),
      false,
      "api/hub.ts must delegate agentrooms endpoints to api/agentrooms.ts",
    );
    assert.equal(
      /\/api\/v1\/channels/.test(settingsApiSrc),
      false,
      "api/settings.ts must delegate channels endpoints to api/channels.ts",
    );
    assert.equal(
      /\/asset-stores|\/asset-conflicts/.test(kbApiSrc),
      false,
      "api/kb.ts must delegate cloudassets endpoints to api/cloudassets.ts",
    );
    assert.equal(
      /\/asset-stores|\/asset-conflicts/.test(apiDataSrc),
      false,
      "lib/api-data.ts must delegate cloudassets endpoints to api/cloudassets.ts",
    );

    // Function reference parity across modular exports and backward-compatible facades
    assert.equal(hubApi.listAgentProfiles, agentroomsApi.listAgentProfiles);
    assert.equal(hubApi.createAgentProfile, agentroomsApi.createAgentProfile);
    assert.equal(hubApi.updateAgentProfile, agentroomsApi.updateAgentProfile);
    assert.equal(hubApi.deleteAgentProfile, agentroomsApi.deleteAgentProfile);
    assert.equal(hubApi.runConversationRoomTurn, agentroomsApi.runConversationRoomTurn);
    assert.equal(hubApi.stopRoomTurn, agentroomsApi.stopRoomTurn);
    assert.equal(api.listAgentProfiles, agentroomsApi.listAgentProfiles);

    assert.equal(settingsApi.listChannels, channelsApi.listChannels);
    assert.equal(settingsApi.createChannel, channelsApi.createChannel);
    assert.equal(settingsApi.updateChannel, channelsApi.updateChannel);
    assert.equal(settingsApi.testChannel, channelsApi.testChannel);
    assert.equal(settingsApi.deleteChannel, channelsApi.deleteChannel);
    assert.equal(api.listChannels, channelsApi.listChannels);

    assert.equal(kbApi.listAssetStores, cloudassetsApi.listAssetStores);
    assert.equal(kbApi.createAssetStore, cloudassetsApi.createAssetStore);
    assert.equal(kbApi.testAssetStoreConnection, cloudassetsApi.testAssetStoreConnection);
    assert.equal(kbApi.syncAssetStore, cloudassetsApi.syncAssetStore);
    assert.equal(kbApi.listAssetConflicts, cloudassetsApi.listAssetConflicts);
    assert.equal(api.listAssetStores, cloudassetsApi.listAssetStores);

    assert.equal(
      typeof cloudassetsApi.deleteAssetStore,
      "function",
      "cloudassetsApi must expose deleteAssetStore",
    );
    assert.equal(
      typeof cloudassetsApi.listAssetSyncRuns,
      "function",
      "cloudassetsApi must expose listAssetSyncRuns",
    );
    assert.equal(
      typeof cloudassetsApi.resolveAssetConflict,
      "function",
      "cloudassetsApi must expose resolveAssetConflict",
    );
  });
});

describe("ADR-0006 P5: Runtime slot contracts, human-format timecode parity & SSR rendering", () => {
  let vite: ViteDevServer;

  before(async () => {
    vite = await createTestViteServer(WEB_ROOT, { logLevel: "error" });
  });

  after(async () => {
    await vite?.close();
  });

  it("shares the exact formatMsToTimecode implementation between lib/human-format.ts and meeting-utils.ts", () => {
    assert.equal(meetingFormatMsToTimecode, formatMsToTimecode);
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

  it("registers settings.tab.channels, space.panel.cloud, and spaces.kb-connectors declaratively and honors manifest gating", () => {
    assert.equal(WORKSPACE_SUITE_COMPILED_IN, true, "Default test runtime keeps workspace enabled");

    const registry = new ShellPluginRegistry();
    const dispose = registerBuiltinShellPlugins(registry, { connectNavigation: false });
    try {
      const settingsTabs = registry.getVisibleSlots("settings.tab");
      const channelsSlot = settingsTabs.find((s) => s.id === "settings.tab.channels");
      assert.ok(channelsSlot, "settings.tab.channels must be registered");
      assert.equal(typeof channelsSlot.render, "function");
      assert.ok(channelsSlot.lazyComponent, "settings.tab.channels must expose lazyComponent");

      const spacePanels = registry.getVisibleSlots("space.rightPanel");
      const cloudSlot = spacePanels.find((s) => s.id === "space.panel.cloud");
      const connectorsSlot = spacePanels.find((s) => s.id === "spaces.kb-connectors");
      assert.ok(cloudSlot, "space.panel.cloud must be registered");
      assert.ok(connectorsSlot, "spaces.kb-connectors must be registered");
      assert.equal(typeof cloudSlot.render, "function");
      assert.equal(typeof connectorsSlot.render, "function");

      // Disabling extensions via ui-manifest hides their declarative slots automatically
      registry.applyUIManifest({
        profile: "fde",
        extensions: [
          { slug: "ext-channels", enabled: false },
          { slug: "mod-cloud-assets", enabled: false },
          { slug: "kb-connectors", enabled: false },
        ],
        slots: [],
      });
      assert.equal(
        registry.getVisibleSlots("settings.tab").some((s) => s.id === "settings.tab.channels"),
        false,
      );
      assert.equal(
        registry.getVisibleSlots("space.rightPanel").some((s) => s.id === "space.panel.cloud"),
        false,
      );
      assert.equal(
        registry.getVisibleSlots("space.rightPanel").some((s) => s.id === "spaces.kb-connectors"),
        false,
      );
    } finally {
      dispose();
    }

    // Core-only registry (simulating VITE_FDBASE_PROFILE=fde) resolves defaultNav to ontology
    const coreOnlyRegistry = new ShellPluginRegistry();
    const corePlugins = BUILTIN_SHELL_PLUGINS.filter(
      (p) =>
        p.id !== "builtin:hub" &&
        p.id !== "builtin:projects" &&
        p.id !== "builtin:meetings" &&
        p.id !== "builtin:calendar",
    );
    const disposers = corePlugins.map((p) => coreOnlyRegistry.registerPlugin(p));
    try {
      const snap = coreOnlyRegistry.getCapabilitiesSnapshot();
      assert.equal(snap.isNavEnabled("hub"), false);
      assert.equal(snap.isNavEnabled("projects"), false);
      assert.equal(snap.isNavEnabled("meetings"), false);
      assert.equal(snap.isNavEnabled("calendar"), false);
      assert.equal(snap.isNavEnabled("ontology"), true);
      assert.equal(snap.defaultNav, "ontology");
    } finally {
      for (const d of disposers) d();
    }
  });

  it("renders SettingsView channels tab and SpacesRightCanvas cloud/connectors panels strictly through registered slots on SSR", async () => {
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
      id: "space.panel.cloud",
      slot: "space.rightPanel",
      order: 20,
      title: "Cloud Drives",
      extensionSlug: "mod-cloud-assets",
      render: ({ space }: { space: { slug: string } }) =>
        React.createElement(
          "div",
          { "data-testid": "slot-cloud-body" },
          `CLOUD_SLOT:${space.slug}`,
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
      const baseCanvasProps = {
        space: sampleSpace,
        isZh: false,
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
      };

      const cloudHtml = wrap(
        React.createElement(SpacesRightCanvas, {
          ...baseCanvasProps,
          effectiveRightPanel: "cloud",
        }),
      );
      assert.match(cloudHtml, /CLOUD_SLOT:finance/);

      const connectorsHtml = wrap(
        React.createElement(SpacesRightCanvas, {
          ...baseCanvasProps,
          effectiveRightPanel: "connectors",
        }),
      );
      assert.match(connectorsHtml, /CONNECTORS_SLOT:finance/);
    } finally {
      ctx.dispose();
    }
  });
});

describe("ADR-0006 P5: Compile-time VITE_FDBASE_PROFILE=fde zero-office-suite Vite build verification", () => {
  it("emits ZERO office-suite chunks (HubView, MeetingsView, CalendarView, ProjectsView, AgentRoomWorkbench) and keeps main entry gzip <= 200 KB under VITE_FDBASE_PROFILE=fde", async () => {
    const tmpOutDir = fs.mkdtempSync(path.join(os.tmpdir(), "fdbase-web-fde-build-"));
    const prevProfile = process.env.VITE_FDBASE_PROFILE;
    process.env.VITE_FDBASE_PROFILE = "fde";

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
        `VITE_FDBASE_PROFILE=fde must emit ZERO office-suite chunks, but found: ${leakedChunks.join(", ")}`,
      );

      // Core data-foundation chunks must still be present and main entry gzip <= 200 KB
      const indexChunk = assetFiles.find((f) => /^index-.*\.js$/.test(f));
      assert.ok(indexChunk, "Expected main entry index-*.js chunk in fde build");
      assert.ok(
        assetFiles.some((f) => /^SpacesView-.*\.js$/.test(f)),
        "Expected SpacesView chunk in fde build",
      );
      assert.ok(
        assetFiles.some((f) => /^TablesView-.*\.js$/.test(f)),
        "Expected TablesView chunk in fde build",
      );
      assert.ok(
        assetFiles.some((f) => /^OntologyStudioView-.*\.js$/.test(f)),
        "Expected OntologyStudioView chunk in fde build",
      );

      const indexGzipBytes = zlib.gzipSync(fs.readFileSync(path.join(assetsDir, indexChunk)), {
        level: 9,
      }).length;
      assert.ok(
        indexGzipBytes <= 200 * 1024,
        `Main entry ${indexChunk} gzip (${(indexGzipBytes / 1024).toFixed(1)} KB) must stay <= 200 KB`,
      );
    } finally {
      if (prevProfile === undefined) {
        delete process.env.VITE_FDBASE_PROFILE;
      } else {
        process.env.VITE_FDBASE_PROFILE = prevProfile;
      }
      fs.rmSync(tmpOutDir, { recursive: true, force: true });
    }
  });
});
