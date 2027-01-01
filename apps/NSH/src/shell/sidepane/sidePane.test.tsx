/**
 * Comprehensive unit + headless UI tests for the Global Companion Side Pane
 * (`apps/NSH/src/shell/sidepane/`).
 */
import { describe, expect, open, test } from "nsh/test";
import {
  activeSpaceId,
  navigate,
  servers,
  setExtensionSlotContributions,
  spaces,
  syncSpacePluginEnabled,
  toggleInspector,
  toggleInspectorFullView,
} from "../../lib/store";
import {
  activeSidePaneTab,
  allSpaceSidePaneTabs,
  clampSidePaneWidth,
  closeAllTabs,
  closeOtherTabs,
  closeSidePaneTab,
  effectiveSidePaneVisible,
  getOverflowLauncherItems,
  getPrimaryLauncherItems,
  isSidePanePluginEffectiveEnabled,
  isSidePaneSuspended,
  isSidePaneTabKindEnabled,
  keepAliveSidePaneTabs,
  openCalendarEventInSidePane,
  openMeetingInSidePane,
  openNewTab,
  openSidePaneTab,
  openWorkflowRunInSidePane,
  recentClosedTabs,
  reopenClosedTab,
  resetSidePaneForTest,
  resetSidePaneRegistryForTest,
  setActiveSessionScope,
  setSidePaneWidth,
  SIDE_PANE_MIN_WIDTH,
  SIDE_PANE_NEW_TAB_KEY,
  sidePaneFullscreen,
  sidePaneOpen,
  sidePaneWidth,
  toggleFullscreen,
  togglePinTab,
  toggleSidePane,
  visibleSidePaneTabs,
} from "./index";

const DESKTOP_VIEWPORT = { width: 1360, height: 860, locale: "zh-Hans-CN" as const };

function seedFullSpace(): void {
  resetSidePaneForTest();
  resetSidePaneRegistryForTest();
  navigate("home");
  spaces.set([
    {
      id: "default",
      name: "",
      slug: "personal",
      enabled_plugins: [
        "core.workspace",
        "core.chat",
        "core.tables",
        "core.bots",
        "core.meetings",
        "core.workflows",
        "core.calendar",
        "core.agent.harness",
      ],
    },
  ]);
  servers.set([
    {
      id: "local",
      name: "",
      origin: "http://127.0.0.1:8787",
      isLocal: true,
      hasToken: true,
      allowLocalCli: true,
      allowLocalLlm: true,
      allowComputeNode: true,
    },
  ]);
  activeSpaceId.set("default");
  setExtensionSlotContributions([]);
}

describe("SidePane store lifecycle & scope contracts", () => {
  test("single-instance URI/key dedup activates existing tab without duplicates", () => {
    seedFullSpace();

    const t1 = openSidePaneTab({
      key: "fdb://page/p-1",
      kind: "workspace_doc",
      title: "Architecture v1",
      uri: "fdb://page/p-1",
    });
    const t2 = openSidePaneTab({
      key: "fdb://page/p-2",
      kind: "workspace_doc",
      title: "Design Spec",
      uri: "fdb://page/p-2",
    });
    expect(visibleSidePaneTabs().length).toBe(2);
    expect(activeSidePaneTab()?.id).toBe(t2.id);

    // Re-opening same key activates existing tab & refreshes title without duplicating
    const t1Again = openSidePaneTab({
      key: "fdb://page/p-1",
      kind: "workspace_doc",
      title: "Architecture v2",
      uri: "fdb://page/p-1",
    });
    expect(t1Again.id).toBe(t1.id);
    expect(visibleSidePaneTabs().length).toBe(2);
    expect(activeSidePaneTab()?.id).toBe(t1.id);
    expect(activeSidePaneTab()?.title).toBe("Architecture v2");
  });

  test("closing last tab auto-collapses, and empty toggleSidePane (⌘J) opens new_tab", () => {
    seedFullSpace();
    expect(sidePaneOpen()).toBe(false);

    // Empty ⌘J opens new_tab
    toggleSidePane();
    expect(sidePaneOpen()).toBe(true);
    expect(visibleSidePaneTabs().length).toBe(1);
    expect(activeSidePaneTab()?.kind).toBe("new_tab");
    expect(activeSidePaneTab()?.key).toBe(SIDE_PANE_NEW_TAB_KEY);
    // New tab uses neutral `file` icon instead of `plus` (zero double `+` next to `+` button)
    expect(activeSidePaneTab()?.icon).toBe("file");

    // Close the single tab -> auto-collapses side pane
    closeSidePaneTab(activeSidePaneTab()!.id);
    expect(visibleSidePaneTabs().length).toBe(0);
    expect(sidePaneOpen()).toBe(false);
    expect(sidePaneFullscreen()).toBe(false);
  });

  test("tracks recently closed tabs, restores one-click, and supports closeOtherTabs / closeAllTabs", () => {
    seedFullSpace();
    const a = openSidePaneTab({ key: "fdb://page/a", kind: "workspace_doc", title: "Doc A" });
    const b = openSidePaneTab({ key: "fdb://page/b", kind: "workspace_doc", title: "Doc B" });
    openSidePaneTab({ key: "fdb://page/c", kind: "workspace_doc", title: "Doc C" });

    closeOtherTabs(a.id);
    expect(visibleSidePaneTabs().map((t) => t.key)).toEqual(["fdb://page/a"]);
    expect(recentClosedTabs().map((e) => e.tab.key)).toContain("fdb://page/b");
    expect(recentClosedTabs().map((e) => e.tab.key)).toContain("fdb://page/c");

    const restored = reopenClosedTab(0);
    expect(restored).toBeTruthy();
    expect(visibleSidePaneTabs().length).toBe(2);
    expect(sidePaneOpen()).toBe(true);

    closeAllTabs();
    expect(visibleSidePaneTabs().length).toBe(0);
    expect(sidePaneOpen()).toBe(false);
    expect(recentClosedTabs().some((e) => e.tab.key === b.key || e.tab.key === a.key)).toBe(true);
  });

  test("soft-binds session tabs to active conversation, hides outside agent, and promotes on pin", () => {
    seedFullSpace();
    navigate("agent");
    setActiveSessionScope("conv-1");

    const wsDoc = openSidePaneTab({
      key: "fdb://page/spec",
      kind: "workspace_doc",
      title: "Spec",
      scope: "workspace",
    });
    const diffConv1 = openSidePaneTab({
      key: "git_diff:session",
      kind: "git_diff",
      title: "Diff Conv 1",
      scope: "session",
      sessionId: "conv-1",
    });
    expect(visibleSidePaneTabs().map((t) => t.id)).toEqual([wsDoc.id, diffConv1.id]);

    // Switching active conversation hides conv-1's soft-bound diff without losing workspace doc
    setActiveSessionScope("conv-2");
    expect(visibleSidePaneTabs().map((t) => t.id)).toEqual([wsDoc.id]);

    // Session tabs bound to conv-1 must NOT leak when activeSessionScopeId is null
    setActiveSessionScope(null);
    expect(visibleSidePaneTabs().map((t) => t.id)).toEqual([wsDoc.id]);

    // Switching back restores conv-1's diff
    setActiveSessionScope("conv-1");
    expect(visibleSidePaneTabs().map((t) => t.id)).toEqual([wsDoc.id, diffConv1.id]);

    // Leaving agent route hides unpinned session tab while keeping workspace doc
    navigate("calendar");
    expect(visibleSidePaneTabs().map((t) => t.id)).toEqual([wsDoc.id]);

    // Pinning promotes session tab to workspace-level persistence across routes & sessions
    navigate("agent");
    togglePinTab(diffConv1.id);
    setActiveSessionScope("conv-2");
    expect(visibleSidePaneTabs().some((t) => t.id === diffConv1.id)).toBe(true);
    navigate("home");
    expect(visibleSidePaneTabs().some((t) => t.id === diffConv1.id)).toBe(true);

    // When only hidden session-scoped tabs exist, effectiveSidePaneVisible is false and 1st ⌘J opens new_tab
    seedFullSpace();
    navigate("agent");
    setActiveSessionScope("conv-1");
    openSidePaneTab({
      key: "git_diff:session",
      kind: "git_diff",
      title: "Diff Only",
      scope: "session",
      sessionId: "conv-1",
    });
    expect(effectiveSidePaneVisible()).toBe(true);
    // toggleInspector / toggleInspectorFullView delegate to SidePane (suspended on settings; 1st ⌘J opens new_tab)
    navigate("home");
    expect(visibleSidePaneTabs().length).toBe(0);
    expect(effectiveSidePaneVisible()).toBe(false);
    toggleInspector();
    expect(effectiveSidePaneVisible()).toBe(true);
    expect(activeSidePaneTab()?.kind).toBe("new_tab");

    navigate("settings");
    toggleInspector();
    toggleInspectorFullView();
    expect(sidePaneOpen()).toBe(true);
    expect(sidePaneFullscreen()).toBe(false);
    navigate("home");

    // Cross-module typed openers create deduplicated workspace tabs
    openMeetingInSidePane("mtg-1", "Weekly Sync");
    openWorkflowRunInSidePane({ runId: "run-1", workflowId: "wf-1", workflowName: "Nightly CI" });
    openCalendarEventInSidePane({
      id: "ev-1",
      org_id: "org-1",
      calendar_id: "cal-1",
      space_id: "default",
      title: "Architecture Review",
      description: "",
      location: "",
      starts_at: "2027-01-03T10:00:00Z",
      ends_at: "2027-01-03T11:00:00Z",
      all_day: false,
      timezone: "UTC",
      status: "confirmed",
      transparency: "opaque",
      attendees: [],
      linked_uris: [],
      created_at: "2027-01-01T00:00:00Z",
      updated_at: "2027-01-01T00:00:00Z",
    });
    expect(visibleSidePaneTabs().map((t) => t.kind)).toContain("meeting");
    expect(visibleSidePaneTabs().map((t) => t.kind)).toContain("workflow_run");
    expect(visibleSidePaneTabs().map((t) => t.kind)).toContain("calendar_event");

    // Launching `变更` (git_diff) from New Tab while on a non-agent route (`home`) must stay visible
    seedFullSpace();
    navigate("home");
    toggleSidePane();
    const newTab = activeSidePaneTab()!;
    const changesLauncher = getPrimaryLauncherItems().find((i) => i.id === "primary:changes")!;
    openSidePaneTab(changesLauncher.createDescriptor(), { replaceTabId: newTab.id });
    expect(effectiveSidePaneVisible()).toBe(true);
    expect(activeSidePaneTab()?.kind).toBe("git_diff");
  });

  test("auto-suspends on settings/plugins without destroying tabs or keep-alive PTY state", () => {
    seedFullSpace();
    navigate("workspace");
    openSidePaneTab({
      key: "terminal:default",
      kind: "terminal",
      title: "终端",
      scope: "workspace",
    });
    expect(effectiveSidePaneVisible()).toBe(true);
    expect(keepAliveSidePaneTabs().length).toBe(1);

    // Entering settings suspends visibility but preserves open state & tabs
    navigate("settings");
    expect(isSidePaneSuspended()).toBe(true);
    expect(effectiveSidePaneVisible()).toBe(false);
    expect(sidePaneOpen()).toBe(true);
    expect(allSpaceSidePaneTabs().length).toBe(1);
    expect(keepAliveSidePaneTabs().length).toBe(1);

    // Entering plugins also stays suspended
    navigate("plugins");
    expect(isSidePaneSuspended()).toBe(true);
    expect(effectiveSidePaneVisible()).toBe(false);

    // Returning to business route restores immediately
    navigate("home");
    expect(isSidePaneSuspended()).toBe(false);
    expect(effectiveSidePaneVisible()).toBe(true);
    expect(activeSidePaneTab()?.key).toBe("terminal:default");
  });

  test("clamps resize width to >= 280px (never accidental auto-collapse on drag) and supports fullscreen", () => {
    seedFullSpace();
    openNewTab();
    setSidePaneWidth(120);
    expect(sidePaneWidth()).toBe(SIDE_PANE_MIN_WIDTH);
    expect(sidePaneOpen()).toBe(true);

    expect(clampSidePaneWidth(520)).toBe(520);
    toggleFullscreen();
    expect(sidePaneFullscreen()).toBe(true);
    toggleFullscreen();
    expect(sidePaneFullscreen()).toBe(false);
  });

  test("enforces ADR-0008 parent-child plugin gating and local harness capability", () => {
    seedFullSpace();
    expect(isSidePaneTabKindEnabled("workspace_doc")).toBe(true);
    expect(isSidePaneTabKindEnabled("workspace_table")).toBe(true);
    expect(isSidePaneTabKindEnabled("meeting")).toBe(true);
    expect(isSidePaneTabKindEnabled("calendar_event")).toBe(true);
    expect(isSidePaneTabKindEnabled("agent_chat")).toBe(true);
    expect(isSidePaneTabKindEnabled("git_diff")).toBe(true);
    expect(isSidePaneTabKindEnabled("terminal")).toBe(true);
    expect(getPrimaryLauncherItems().map((i) => i.id)).toEqual([
      "primary:chat",
      "primary:files",
      "primary:changes",
      "primary:terminal",
    ]);

    // Disabling core.workspace cascades off tables/meetings/calendar
    syncSpacePluginEnabled("default", "core.workspace", false);
    expect(isSidePanePluginEffectiveEnabled("core.tables")).toBe(false);
    expect(isSidePaneTabKindEnabled("workspace_table")).toBe(false);
    expect(isSidePaneTabKindEnabled("meeting")).toBe(false);
    expect(isSidePaneTabKindEnabled("calendar_event")).toBe(false);
    expect(getOverflowLauncherItems().some((i) => i.id === "overflow:tables")).toBe(false);

    // Re-enabling core.workspace restores children
    syncSpacePluginEnabled("default", "core.workspace", true);
    expect(isSidePaneTabKindEnabled("workspace_table")).toBe(true);

    // Disabling core.agent cascades off chat, inspect, workflows, and harness
    syncSpacePluginEnabled("default", "core.chat", false);
    expect(isSidePaneTabKindEnabled("agent_chat")).toBe(false);
    expect(isSidePaneTabKindEnabled("workflow_run")).toBe(false);
    expect(isSidePaneTabKindEnabled("git_diff")).toBe(false);
    expect(isSidePaneTabKindEnabled("terminal")).toBe(false);
    expect(getPrimaryLauncherItems().map((i) => i.id)).toEqual(["primary:files"]);

    // Remote server with allowLocalCli=false hides local harness tools while keeping chat
    seedFullSpace();
    servers.set([
      {
        id: "remote",
        name: "Cloud",
        origin: "https://cloud.fdbase.test",
        isLocal: false,
        hasToken: true,
        allowLocalCli: false,
      },
    ]);
    expect(isSidePaneTabKindEnabled("agent_chat")).toBe(true);
    expect(isSidePaneTabKindEnabled("git_diff")).toBe(false);
    expect(isSidePaneTabKindEnabled("terminal")).toBe(false);
    expect(getPrimaryLauncherItems().map((i) => i.id)).toEqual(["primary:chat", "primary:files"]);
  });
});

describe("SidePane headless UI integration", () => {
  test("renders minimal NewTabLauncher (zero plugin-store wall), overflow extensions, overview restore, fullscreen & keep-alive", async () => {
    const app = await open("./SidePaneTestHarness.tsx", DESKTOP_VIEWPORT);
    await app.waitFor("id:sp-harness-main");

    // Global fixed-anchor [◫右] toggle is visible on Home route and opens New Tab when empty
    await app.press("id:toggle-inspector");
    await app.waitFor("id:sidepane-new-tab-launcher");
    await app.waitFor("id:sidepane-newtab-search-input");
    // No duplicate collapse button inside SidePaneTabBar (globally unique fixed-anchor [◫右])
    expect(app.shows("id:sidepane-collapse-btn")).toBe(false);
    await app.waitFor("id:sidepane-launcher-card-primary:chat");
    await app.waitFor("id:sidepane-launcher-card-primary:files");
    await app.waitFor("id:sidepane-launcher-card-primary:changes");
    await app.waitFor("id:sidepane-launcher-card-primary:terminal");

    // Verify plain-language label is "对话" (NOT "伴随对话") and zero un-installed plugin-store ads
    const texts = app.texts();
    expect(texts).toContain("对话");
    expect(texts).toContain("文件");
    expect(texts).toContain("变更");
    expect(texts).toContain("终端");
    expect(texts.some((s) => s.includes("伴随对话"))).toBe(false);
    expect(texts.some((s) => s.includes("安装插件") || s.includes("发现插件"))).toBe(false);
    // Recommendations section is completely hidden when empty
    expect(app.shows("id:sidepane-newtab-recommendations")).toBe(false);

    // Enable live contextual recommendation -> section appears
    await app.press("id:sp-enable-recs");
    await app.waitFor("id:sidepane-newtab-recommendations");
    await app.waitFor("id:sidepane-recommend-rec-dirty-diff");

    // Installed detail_inspector extension appears inside `...` overflow and opens as `plugin_view` tab
    await app.press("id:sp-mount-ext");
    await app.press("id:sidepane-newtab-overflow-trigger");
    await app.waitFor("id:sidepane-overflow-item-ext-plugin:ext-auth-browser");
    await app.press("id:sidepane-overflow-item-ext-plugin:ext-auth-browser");
    await app.waitFor("id:sidepane-plugin-view");
    await app.waitFor("text:Auth Browser Card");

    // Open terminal & doc tabs -> `⌄` overview appears; closing doc records recent closed and restores it
    await app.press("id:sp-open-term");
    await app.waitFor("id:mock-terminal-pane");
    await app.waitFor("text:termMounts:1");
    await app.press("id:sp-open-doc");
    await app.waitFor("id:mock-doc-pane");
    await app.waitFor("id:sidepane-tab-overview-trigger");

    // Close doc tab -> switches back to terminal without remounting PTY (`termMounts:1`)
    await app.press("id:sidepane-tab-close-fdb://page/doc-1");
    await app.waitFor("id:mock-terminal-pane");
    expect(app.texts()).toContain("termMounts:1");

    // Restore closed doc tab from `⌄` overview popover
    await app.press("id:sidepane-tab-overview-trigger");
    await app.waitFor("id:sidepane-overview-restore-fdb://page/doc-1");
    await app.press("id:sidepane-overview-restore-fdb://page/doc-1");
    await app.waitFor("id:mock-doc-pane");

    // Settings auto-suspend hides side pane without destroying PTY mount
    await app.press("id:sp-go-settings");
    await app.waitFor("text:open:true|vis:false|susp:true|fs:false");
    expect(app.shows("id:sidepane-tab-bar")).toBe(false);
    await app.press("id:sp-go-home");
    await app.waitFor("text:open:true|vis:true|susp:false|fs:false");
    await app.waitFor("id:sidepane-tab-bar");
    expect(app.texts()).toContain("termMounts:1");

    // Fullscreen expands Side Pane over the main stage, then restores split on second click
    await app.press("id:sidepane-fullscreen-btn");
    await app.waitUntil(() => !app.shows("id:sp-harness-main"));
    expect(app.shows("id:sidepane-tab-bar")).toBe(true);
    await app.press("id:sidepane-fullscreen-btn");
    await app.waitFor("id:sp-harness-main");
    await app.waitFor("text:open:true|vis:true|susp:false|fs:false");
    // Collapse via the single globally unique fixed-anchor [◫右] toggle
    await app.press("id:toggle-inspector");
    await app.waitFor("text:open:false|vis:false|susp:false|fs:false");
  });
});
