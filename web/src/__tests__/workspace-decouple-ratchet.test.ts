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

import { api, channelsApi, meetingsApi } from "../api.ts";
import { settingsApi } from "../api/settings.ts";
import { formatMsToTimecode as meetingFormatMsToTimecode } from "../components/meetings/meeting-utils.ts";
import { formatMsToTimecode } from "../lib/human-format.ts";
import {
  BUILTIN_SHELL_PLUGIN_IDS,
  BUILTIN_SHELL_PLUGINS,
  CORE_SHELL_PLUGIN_IDS,
  registerBuiltinShellPlugins,
  WORKSPACE_SUITE_COMPILED_IN,
} from "../shell/builtin-plugins.ts";
import { WORKSPACE_SHELL_PLUGIN_IDS } from "../shell/builtin-plugins-workspace.ts";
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
 * ADR-0006 Stage 3A permanently excised paths (5 office/cloud-drive domains).
 * NOTE: `meetings` (`MeetingsView.tsx`, `components/meetings/`, `api/meetings.ts`,
 * `types/meetings.ts`) is intentionally retained in Stage 3A to preserve PR #213 /
 * ADR-0011 pure-software voice & voiceprint governance and is scheduled for Stage 3B
 * extraction (while already compile-time pruned under `VITE_FDBASE_PROFILE=minimal|base|fde`).
 */
const EXCISED_STAGE3A_PATHS: ReadonlyArray<string> = [
  // Excised views & component directories
  "components/CalendarView.tsx",
  "components/HubView.tsx",
  "components/ProjectsView.tsx",
  "components/calendar",
  "components/hub",
  "components/projects",
  "components/spaces/SpacesCloudTab.tsx",
  // Excised API clients
  "api/agentrooms.ts",
  "api/calendar.ts",
  "api/cloudassets.ts",
  "api/hub.ts",
  "api/projects.ts",
  // Excised domain types
  "types/calendar.ts",
  "types/hub.ts",
  "types/projects.ts",
  // Excised calendar grid engine & calendar locales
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
  /^meeting-utils-.*\.js$/i,
  /^CalendarView-.*\.js$/i,
  /^CalendarDialogs-.*\.js$/i,
  /^ext-calendar-grid-.*\.js$/i,
  /^ProjectsView-.*\.js$/i,
  /^AgentRoomWorkbench-.*\.js$/i,
  /^SpacesCloudTab-.*\.js$/i,
];

describe("ADR-0006 Stage 3A: Permanent physical-excision anti-regression ratchets", () => {
  it("enforces physical absence of all 5 excised office/cloud-drive domains while preserving MeetingsView (Stage 3B)", () => {
    const resurrected: string[] = [];
    for (const rel of EXCISED_STAGE3A_PATHS) {
      if (fs.existsSync(path.join(SRC_DIR, rel))) {
        resurrected.push(`web/src/${rel}`);
      }
    }
    assert.deepEqual(
      resurrected,
      [],
      `Physically excised Stage 3A office/cloud-drive files must never return to main repo:\n${resurrected.join("\n")}`,
    );

    // Stage 3A intentionally retains MeetingsView & ADR-0011 voice governance until Stage 3B
    for (const retainedMeetingFile of [
      "components/MeetingsView.tsx",
      "api/meetings.ts",
      "types/meetings.ts",
    ]) {
      assert.equal(
        fs.existsSync(path.join(SRC_DIR, retainedMeetingFile)),
        true,
        `Stage 3A must retain web/src/${retainedMeetingFile} for ADR-0011 voice governance`,
      );
    }
    assert.equal(api.listMeetings, meetingsApi.listMeetings);
  });

  it("enforces zero imports of excised Stage 3A modules and zero excised API endpoints across web/src/**", () => {
    const forbiddenImportRe =
      /from\s+["'][^"']*(?:components\/(?:calendar|hub|projects)|CalendarView|HubView|ProjectsView|SpacesCloudTab|api\/(?:agentrooms|calendar|cloudassets|hub|projects)|types\/(?:calendar|hub|projects)|ext-calendar-grid|extra-calendar)["']/;

    const violations: string[] = [];
    for (const file of collectNonTestSourceFiles(SRC_DIR)) {
      const rel = path.relative(SRC_DIR, file).replace(/\\/g, "/");
      const src = fs.readFileSync(file, "utf8");
      const match = src.match(forbiddenImportRe);
      if (match) {
        violations.push(`src/${rel}: ${match[0]}`);
      }
    }
    assert.deepEqual(
      violations,
      [],
      `Forbidden imports of physically excised Stage 3A modules:\n${violations.join("\n")}`,
    );

    const apiBarrelSrc = readSrc("api.ts");
    const kbApiSrc = readSrc("api/kb.ts");
    const apiDataSrc = readSrc("lib/api-data.ts");
    const settingsApiSrc = readSrc("api/settings.ts");

    assert.equal(
      /agentroomsApi|calendarApi|cloudassetsApi|hubApi|projectsApi/.test(apiBarrelSrc),
      false,
      "api.ts must not re-export excised Stage 3A office/cloud-drive API clients",
    );
    assert.equal(
      /\/asset-stores|\/asset-conflicts/.test(kbApiSrc),
      false,
      "api/kb.ts must contain zero cloudassets endpoints",
    );
    assert.equal(
      /\/asset-stores|\/asset-conflicts/.test(apiDataSrc),
      false,
      "lib/api-data.ts must contain zero cloudassets endpoints",
    );
    assert.equal(
      /\/api\/v1\/channels/.test(settingsApiSrc),
      false,
      "api/settings.ts must delegate external channel endpoints to api/channels.ts",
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

    // 6. MobileCaptureSheet stays decoupled from meeting-utils (uses lib/human-format.ts)
    const mobileCaptureSrc = readSrc("components/MobileCaptureSheet.tsx");
    assert.equal(/components\/meetings|meeting-utils/.test(mobileCaptureSrc), false);
    assert.match(
      mobileCaptureSrc,
      /import\s*\{[^}]*\bformatMsToTimecode\b[^}]*\}\s*from\s*["']@\/lib\/human-format["']/,
    );
  });

  it("enforces Stage 3A compile-time workspace separation (only builtin:meetings pending Stage 3B)", () => {
    const builtinSrc = readSrc("shell/builtin-plugins.ts");
    const workspaceSrc = readSrc("shell/builtin-plugins-workspace.ts");
    const viteConfigSrc = readWebFile("vite.config.ts");

    for (const forbidden of [
      "HubView",
      "ProjectsView",
      "CalendarView",
      "AgentRoomWorkbench",
      "SpacesCloudTab",
      "space.panel.cloud",
    ]) {
      assert.equal(
        builtinSrc.includes(forbidden),
        false,
        `shell/builtin-plugins.ts must not reference excised symbol ${forbidden}`,
      );
      assert.equal(
        workspaceSrc.includes(forbidden),
        false,
        `shell/builtin-plugins-workspace.ts must not reference excised symbol ${forbidden}`,
      );
    }

    assert.match(builtinSrc, /VITE_FDBASE_STRIP_WORKSPACE/);
    assert.match(builtinSrc, /builtin-plugins-workspace\.ts/);
    assert.match(builtinSrc, /id:\s*"settings\.tab\.channels"/);
    assert.match(builtinSrc, /slot:\s*"settings\.tab"/);
    assert.match(builtinSrc, /id:\s*"spaces\.kb-connectors"/);

    assert.match(workspaceSrc, /export function createWorkspaceShellPlugins/);
    assert.match(workspaceSrc, /MeetingsView/);
    // Keep all React.lazy() calls inside createWorkspaceShellPlugins() for Vite FDE/base/minimal pruning
    const beforeFactory = stripComments(
      workspaceSrc.split("export function createWorkspaceShellPlugins")[0] ?? "",
    );
    assert.equal(
      /\blazy\s*\(/.test(beforeFactory),
      false,
      "builtin-plugins-workspace.ts must keep all React.lazy() calls inside createWorkspaceShellPlugins()",
    );

    assert.match(viteConfigSrc, /VITE_FDBASE_STRIP_WORKSPACE/);
    assert.match(viteConfigSrc, /builtin-plugins-workspace/);

    assert.deepEqual([...WORKSPACE_SHELL_PLUGIN_IDS], ["builtin:meetings"]);
    assert.deepEqual(BUILTIN_SHELL_PLUGIN_IDS, [
      ...WORKSPACE_SHELL_PLUGIN_IDS,
      ...CORE_SHELL_PLUGIN_IDS,
    ]);
    assert.equal(BUILTIN_SHELL_PLUGINS.length, 9);
  });
});

describe("ADR-0006 Stage 3A: Runtime slot contracts, human-format timecode parity & SSR rendering", () => {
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

  it("registers settings.tab.channels and spaces.kb-connectors declaratively with excised hub/projects/calendar absent", () => {
    assert.equal(
      WORKSPACE_SUITE_COMPILED_IN,
      true,
      "Default test runtime retains meetings (Stage 3B)",
    );

    const registry = new ShellPluginRegistry();
    const dispose = registerBuiltinShellPlugins(registry, { connectNavigation: false });
    try {
      const snap = registry.getCapabilitiesSnapshot();
      assert.equal(snap.isNavEnabled("hub"), false);
      assert.equal(snap.isNavEnabled("projects"), false);
      assert.equal(snap.isNavEnabled("calendar"), false);
      assert.equal(snap.isNavEnabled("meetings"), true);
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

describe("ADR-0006 Stage 3A + Decision 4A: Single full lazy-loaded Web bundle + explicit VITE_FDBASE_STRIP_WORKSPACE=1 opt-in", () => {
  it("emits ZERO office/cloud-drive chunks (including pruned MeetingsView) and keeps main entry gzip <= 200 KB when VITE_FDBASE_STRIP_WORKSPACE=1", async () => {
    const tmpOutDir = fs.mkdtempSync(path.join(os.tmpdir(), "fdbase-web-s3a-strip-build-"));
    const prevProfile = process.env.VITE_FDBASE_PROFILE;
    const prevStrip = process.env.VITE_FDBASE_STRIP_WORKSPACE;
    delete process.env.VITE_FDBASE_PROFILE;
    process.env.VITE_FDBASE_STRIP_WORKSPACE = "1";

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
        `VITE_FDBASE_STRIP_WORKSPACE=1 must emit ZERO office/cloud-drive chunks, but found: ${leakedChunks.join(", ")}`,
      );

      // Core data-foundation chunks must still be present and main entry gzip <= 200 KB
      const indexChunk = assetFiles.find((f) => /^index-.*\.js$/.test(f));
      assert.ok(indexChunk, "Expected main entry index-*.js chunk in stripped build");
      assert.ok(
        assetFiles.some((f) => /^SpacesView-.*\.js$/.test(f)),
        "Expected SpacesView chunk in stripped build",
      );
      assert.ok(
        assetFiles.some((f) => /^TablesView-.*\.js$/.test(f)),
        "Expected TablesView chunk in stripped build",
      );
      assert.ok(
        assetFiles.some((f) => /^OntologyStudioView-.*\.js$/.test(f)),
        "Expected OntologyStudioView chunk in stripped build",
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
      if (prevStrip === undefined) {
        delete process.env.VITE_FDBASE_STRIP_WORKSPACE;
      } else {
        process.env.VITE_FDBASE_STRIP_WORKSPACE = prevStrip;
      }
      fs.rmSync(tmpOutDir, { recursive: true, force: true });
    }
  });
});
