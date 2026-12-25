import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(__dirname, "..");

/**
 * Shrink-only hard ratchet for inline `isZh ?` ternaries across web/src/**.
 * Baseline before Wave 3 cleanup: 2,107 occurrences across 181 files.
 * Lower these numbers whenever more files are migrated to useI18n(); never raise them.
 */
const MAX_TOTAL_INLINE_IS_ZH = 1226;

const ZERO_LOCKED_FILES = [
  "components/dev-studio/PluginCenterTab.tsx",
  "components/dev-studio/PluginCenterDialogs.tsx",
  "components/dev-studio/plugin-center-helpers.ts",
  "components/ApprovalsView.tsx",
  "components/approvals/ApprovalsFilterBar.tsx",
  "components/approvals/ApprovalsQueueColumn.tsx",
  "components/approvals/ApprovalsDialogsAndBar.tsx",
  "components/AccountSecurityView.tsx",
  "components/account/AccountSecurityDialogs.tsx",
  "components/account/AccountSessionsAndDevicesSection.tsx",
  "components/DevStudioView.tsx",
  "components/dev-studio/DevStudioAppsSection.tsx",
  "components/dev-studio/DevStudioAppDialogs.tsx",
  "components/tables/TablesDiffSheet.tsx",
  "components/tables/TablesDiffRecordCard.tsx",
  "components/tables/TablesRevisionsTab.tsx",
  "components/WorkflowsView.tsx",
  "components/spaces/SpacesConnectorsTab.tsx",
  "components/CommandPalette.tsx",
  "components/dev-studio/WebhooksTab.tsx",
  "components/settings/SettingsAuditTab.tsx",
  "components/workflows/WorkflowStepInspector.tsx",
  "components/workflows/WorkflowTriggerConfig.tsx",
  "components/dev-studio/ApiKeysTab.tsx",
  "components/workflows/WorkflowCanvasEditor.tsx",
  "components/workflows/WorkflowRunTraceSheet.tsx",
  "components/settings/ops/OpsHealthSection.tsx",
  "components/approvals/ApprovalDetailPane.tsx",
  "components/workflows/WorkflowDryRunModal.tsx",
  "components/spaces/DocAclDialog.tsx",
  "components/hub/ToolCallTimeline.tsx",
  "components/settings/SettingsUsageTab.tsx",
  "components/dev-studio/ApiMcpPlaygroundTab.tsx",
] as const;

const PER_FILE_IS_ZH_BUDGET: Readonly<Record<string, number>> = {
  "components/CollabDrawer.tsx": 14,
  "components/DashboardView.tsx": 12,
  "components/ErrorBoundary.tsx": 6,
  "components/LoginView.tsx": 19,
  "components/SettingsIntelligenceGateway.tsx": 2,
  "components/SettingsIntelligenceRouting.tsx": 7,
  "components/SettingsOidcSection.tsx": 25,
  "components/SettingsOpsTab.tsx": 7,
  "components/SettingsView.tsx": 18,
  "components/SetupView.tsx": 2,
  "components/SpacesView.tsx": 8,
  "components/SystemVersionTab.tsx": 1,
  "components/approvals/ApprovalDiffViewer.tsx": 6,
  "components/approvals/approval-utils.ts": 11,
  "components/collab/BacklinkMiniGraph.tsx": 2,
  "components/collab/CollabBacklinksTab.tsx": 18,
  "components/collab/CollabCommentsTab.tsx": 21,
  "components/collab/CollabMentionsTab.tsx": 4,
  "components/collab/collab-utils.ts": 18,
  "components/dashboard/AuditDrilldownSheet.tsx": 22,
  "components/dashboard/DashboardBriefCard.tsx": 12,
  "components/dashboard/DashboardLedgerBands.tsx": 8,
  "components/dashboard/DashboardPinnedWidgetsSection.tsx": 6,
  "components/dashboard/GovernanceHealthStrip.tsx": 22,
  "components/dashboard/dashboard-utils.ts": 11,
  "components/dev-studio/CodeSnippetPanel.tsx": 1,
  "components/dev-studio/L1BlockComposer.tsx": 5,
  "components/hub/AgentRoomWorkbench.tsx": 27,
  "components/hub/HubExport.tsx": 7,
  "components/hub/HubInspectorPane.tsx": 21,
  "components/hub/hub-utils.ts": 8,
  "components/meetings/MeetingLiveRecorderDialog.tsx": 18,
  "components/meetings/MeetingTranscriptPane.tsx": 1,
  "components/meetings/meeting-utils.ts": 3,
  "components/ontology/ontology-helpers.ts": 1,
  "components/settings/SettingsTeamTab.tsx": 26,
  "components/settings/SettingsWorkspaceTab.tsx": 12,
  "components/settings/channels/ChannelCatalogDialog.tsx": 1,
  "components/settings/channels/ChannelListCard.tsx": 5,
  "components/settings/gateway/GatewayProviderList.tsx": 2,
  "components/settings/ops/OpsBackupsSection.tsx": 3,
  "components/settings/ops/OpsDiagnosticsSection.tsx": 3,
  "components/settings/ops/OpsJobsSection.tsx": 7,
  "components/settings/ops/ops-utils.ts": 4,
  "components/settings/routing/RoutingLimitsSection.tsx": 1,
  "components/settings/routing/RoutingProbeResultCallout.tsx": 2,
  "components/settings/runtimes/RuntimesPairedNodesSection.tsx": 3,
  "components/settings/system-version/SystemAvailabilitySection.tsx": 2,
  "components/setup/SetupStepAccount.tsx": 1,
  "components/setup/SetupStepModelBody.tsx": 4,
  "components/setup/SetupStepWorkspace.tsx": 4,
  "components/spaces/DocGovernanceHeader.tsx": 11,
  "components/spaces/SpacesActionDialogs.tsx": 4,
  "components/spaces/SpacesDrawers.tsx": 2,
  "components/spaces/SpacesFileHeader.tsx": 11,
  "components/spaces/SpacesFilePreview.tsx": 2,
  "components/spaces/SpacesMediaPreview.tsx": 3,
  "components/spaces/SpacesRefinedPane.tsx": 15,
  "components/spaces/SpacesRightCanvas.tsx": 12,
  "components/spaces/SpacesTree.tsx": 14,
  "components/spaces/SpacesTreeRow.tsx": 22,
  "components/spaces/SpacesTreeSections.tsx": 29,
  "components/spaces/spaces-view-helpers.ts": 4,
  "components/tables/table-diff-utils.ts": 1,
  "components/tables/table-format.ts": 1,
  "components/tone/agent-graph.tsx": 12,
  "components/tone/agent-plan-card.tsx": 7,
  "components/tone/agent-tree.tsx": 10,
  "components/tone/api-key-list.tsx": 18,
  "components/tone/artifact-canvas.tsx": 21,
  "components/tone/bottom-tab-bar.tsx": 1,
  "components/tone/breakdown-bar.tsx": 3,
  "components/tone/chat-thread.tsx": 19,
  "components/tone/citation-chip.tsx": 3,
  "components/tone/context-tray.tsx": 15,
  "components/tone/diff-viewer.tsx": 12,
  "components/tone/inline-review.tsx": 8,
  "components/tone/mobile-header.tsx": 1,
  "components/tone/reasoning-panel.tsx": 3,
  "components/tone/shortcut-sheet.tsx": 7,
  "components/tone/sources-bar.tsx": 1,
  "components/tone/split-pane.tsx": 12,
  "components/tone/stream-markdown.tsx": 5,
  "components/tone/token-meter.tsx": 10,
  "components/tone/tool-call-card.tsx": 25,
  "components/ui/alert.tsx": 1,
  "components/ui/approval-card.tsx": 16,
  "components/ui/audio-player.tsx": 16,
  "components/ui/badge.tsx": 1,
  "components/ui/banner.tsx": 2,
  "components/ui/breadcrumb.tsx": 2,
  "components/ui/calendar.tsx": 16,
  "components/ui/callout.tsx": 2,
  "components/ui/chat-message.tsx": 4,
  "components/ui/checkbox.tsx": 1,
  "components/ui/code-block.tsx": 7,
  "components/ui/combobox.tsx": 13,
  "components/ui/command-dialog.tsx": 11,
  "components/ui/confirm-dialog.tsx": 2,
  "components/ui/copy-button.tsx": 3,
  "components/ui/data-table.tsx": 17,
  "components/ui/date-picker.tsx": 6,
  "components/ui/density-toggle.tsx": 6,
  "components/ui/descriptions.tsx": 2,
  "components/ui/dialog.tsx": 6,
  "components/ui/dropdown-menu.tsx": 1,
  "components/ui/file-dropzone.tsx": 15,
  "components/ui/floating-bar.tsx": 2,
  "components/ui/glass.tsx": 3,
  "components/ui/inline-edit.tsx": 11,
  "components/ui/input.tsx": 3,
  "components/ui/kpi-card.tsx": 3,
  "components/ui/l2-disclosure.tsx": 2,
  "components/ui/lightbox.tsx": 18,
  "components/ui/locale-switcher.tsx": 6,
  "components/ui/meter.tsx": 1,
  "components/ui/mobile-search-bar.tsx": 7,
  "components/ui/model-switcher.tsx": 8,
  "components/ui/number-field.tsx": 4,
  "components/ui/pagination.tsx": 9,
  "components/ui/popover.tsx": 2,
  "components/ui/progress-ring.tsx": 2,
  "components/ui/progress.tsx": 1,
  "components/ui/prompt-composer.tsx": 14,
  "components/ui/radio-group.tsx": 1,
  "components/ui/segmented-control.tsx": 1,
  "components/ui/select.tsx": 5,
  "components/ui/sheet.tsx": 4,
  "components/ui/sidebar-nav.tsx": 1,
  "components/ui/slider.tsx": 5,
  "components/ui/spinner.tsx": 1,
  "components/ui/split-button.tsx": 1,
  "components/ui/stateful-button.tsx": 2,
  "components/ui/status-view.tsx": 3,
  "components/ui/stepper.tsx": 4,
  "components/ui/sticky-action-bar.tsx": 1,
  "components/ui/switch.tsx": 1,
  "components/ui/tabs.tsx": 1,
  "components/ui/tag-input.tsx": 9,
  "components/ui/toaster.tsx": 3,
  "components/ui/toggle-group.tsx": 1,
  "components/ui/tool-trace.tsx": 3,
  "components/ui/toolbar.tsx": 1,
  "components/ui/tree-view.tsx": 2,
  "components/workflows/WorkflowTemplateGallery.tsx": 14,
  "lib/api-fitout.ts": 3,
  "lib/api-kb-governance.ts": 8,
  "lib/api-settings-ops.ts": 14,
  "lib/markdown-artifact.tsx": 15,
  "lib/markdown-code.tsx": 15,
  "lib/markdown.tsx": 12,
  "shell/L1ToneBlockView.tsx": 3,
  "shell/ResourceDrawerHost.tsx": 5,
  "shell/app-shell-utils.ts": 6,
  "shell/slot-helpers.ts": 14,
  "shell/tone-blocks-charts.tsx": 2,
  "shell/tone-blocks-interactive.tsx": 24,
  "shell/tone-blocks-shared.ts": 10,
  "shell/tone-ir-ontology.ts": 7,
};

function collectSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "__tests__" || entry.name === "node_modules" || entry.name === "dist") {
        continue;
      }
      out.push(...collectSourceFiles(full));
    } else if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) {
      out.push(full);
    }
  }
  return out;
}

function countInlineIsZh(source: string): number {
  const matches = source.match(/\bisZh\s*\?/g);
  return matches ? matches.length : 0;
}

describe("i18n single-source unification & inline isZh ? shrink-only ratchet", () => {
  const allFiles = collectSourceFiles(SRC_DIR);

  it(`enforces total inline isZh ? count across web/src stays <= ${MAX_TOTAL_INLINE_IS_ZH}`, () => {
    let total = 0;
    for (const file of allFiles) {
      total += countInlineIsZh(fs.readFileSync(file, "utf8"));
    }
    assert.ok(
      total <= MAX_TOTAL_INLINE_IS_ZH,
      `Inline isZh ? total regressed: ${total} > ${MAX_TOTAL_INLINE_IS_ZH}. Migrate UI copy to useI18n() locale dictionaries.`,
    );
  });

  it(`locks all ${ZERO_LOCKED_FILES.length} migrated core views & decomposed modules strictly at 0 inline isZh ?`, () => {
    const offenders: string[] = [];
    for (const rel of ZERO_LOCKED_FILES) {
      const full = path.join(SRC_DIR, rel);
      assert.equal(fs.existsSync(full), true, `Missing zero-locked file src/${rel}`);
      const count = countInlineIsZh(fs.readFileSync(full, "utf8"));
      if (count > 0) {
        offenders.push(`src/${rel}: ${count} (locked at 0)`);
      }
    }
    assert.deepEqual(
      offenders,
      [],
      `Zero-locked files introduced inline isZh ? ternaries:\n${offenders.join("\n")}`,
    );
  });

  it("enforces per-file shrink-only ratchet across every file in web/src (zero new inline `isZh ?` anywhere, zero stale caps)", () => {
    const regressions: string[] = [];
    const seenCounts = new Map<string, number>();
    for (const file of allFiles) {
      const rel = path.relative(SRC_DIR, file).replace(/\\/g, "/");
      const count = countInlineIsZh(fs.readFileSync(file, "utf8"));
      seenCounts.set(rel, count);
      const cap = PER_FILE_IS_ZH_BUDGET[rel] ?? 0;
      if (count > cap) {
        regressions.push(`src/${rel}: ${count} > max ${cap}`);
      }
    }
    const stale: string[] = [];
    const zeroLockedSet = new Set<string>(ZERO_LOCKED_FILES);
    let budgetSum = 0;
    for (const [rel, cap] of Object.entries(PER_FILE_IS_ZH_BUDGET)) {
      budgetSum += cap;
      if (zeroLockedSet.has(rel)) {
        stale.push(`src/${rel} is in both ZERO_LOCKED_FILES and PER_FILE_IS_ZH_BUDGET`);
      }
      if (!seenCounts.has(rel)) {
        stale.push(`src/${rel} no longer exists (remove stale cap ${cap})`);
      } else if ((seenCounts.get(rel) ?? 0) === 0) {
        stale.push(`src/${rel} reached 0 inline isZh ? (remove stale cap ${cap} to lock progress)`);
      }
    }
    assert.equal(
      budgetSum,
      MAX_TOTAL_INLINE_IS_ZH,
      `PER_FILE_IS_ZH_BUDGET sum (${budgetSum}) must equal MAX_TOTAL_INLINE_IS_ZH (${MAX_TOTAL_INLINE_IS_ZH})`,
    );
    assert.deepEqual(stale, [], `Stale entries in PER_FILE_IS_ZH_BUDGET:\n${stale.join("\n")}`);
    assert.deepEqual(
      regressions,
      [],
      `Per-file inline isZh ? ratchet exceeded (never add new isZh ? ternaries; use useI18n()):\n${regressions.join("\n")}`,
    );
  });

  it("enforces complete elimination of legacy parallel i18n hooks & dictionaries (useDataT / useOpsT / formatFitoutText / fitoutDicts)", () => {
    const forbidden =
      /\b(?:useDataT|useOpsT|formatFitoutText|fitoutDicts|translateExtraData|formatOpsText)\b/g;
    const violations: string[] = [];
    for (const file of allFiles) {
      const rel = path.relative(SRC_DIR, file).replace(/\\/g, "/");
      const src = fs.readFileSync(file, "utf8");
      const matches = src.match(forbidden);
      if (matches && matches.length > 0) {
        violations.push(`src/${rel}: ${Array.from(new Set(matches)).join(", ")}`);
      }
    }
    assert.deepEqual(
      violations,
      [],
      `Legacy parallel i18n APIs found (unify onto useI18n()):\n${violations.join("\n")}`,
    );
  });

  it("protects lazy per-locale chunking: zero business files value-import locales/ and zh-CN/en never cross-value-import", () => {
    const valueImportLocales = /import\s+(?!type\b)[^;]*from\s*["'][^"']*locales\//g;
    const violations: string[] = [];
    for (const file of allFiles) {
      const rel = path.relative(SRC_DIR, file).replace(/\\/g, "/");
      if (rel.startsWith("lib/locales/")) continue;
      const src = fs.readFileSync(file, "utf8");
      if (valueImportLocales.test(src)) {
        violations.push(`src/${rel} statically value-imports locales/`);
      }
      valueImportLocales.lastIndex = 0;
    }

    const zhEntry = fs.readFileSync(path.join(SRC_DIR, "lib/locales/zh-CN.ts"), "utf8");
    const enEntry = fs.readFileSync(path.join(SRC_DIR, "lib/locales/en.ts"), "utf8");
    if (/import\s+(?!type\b)[^;]*from\s*["']\.\/en\//.test(zhEntry)) {
      violations.push("src/lib/locales/zh-CN.ts value-imports ./en/*");
    }
    if (/import\s+(?!type\b)[^;]*from\s*["']\.\/zh-CN\//.test(enEntry)) {
      violations.push("src/lib/locales/en.ts value-imports ./zh-CN/*");
    }

    assert.deepEqual(
      violations,
      [],
      `Locale lazy-chunk isolation violated:\n${violations.join("\n")}`,
    );
  });
});
