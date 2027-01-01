import { describe, expect, open, test } from "nsh/test";
import {
  clearEscapeLayersForTest,
  dispatchEscape,
  ESCAPE_PRIORITY,
  getRouteShortcutLabel,
  getWorkbenchShortcutCombo,
  getWorkbenchShortcutLabel,
  registerEscapeLayer,
} from "../lib/shortcuts";
import {
  clearPendingHighlightTarget,
  pendingHighlightTarget,
  requestThreadSwitch,
  threadSwitchRequest,
  toggleInspectorFullView,
  inspectorFullView,
  inspectorOpen,
} from "../lib/store";
import { parseCommandPaletteQuery } from "./CommandPalette";
import {
  clearDesktopNotificationStateForTest,
  dispatchDesktopNotification,
  handleDesktopNotificationPress,
  shouldDispatchOsNotification,
} from "./desktopNotifications";

const DESKTOP_VIEWPORT = { width: 1280, height: 800, locale: "zh-Hans-CN" as const };

test("navigates across sidebar routes, history back/forward, inspector, and command palette", async () => {
  const app = await open("./ShellTestHarness.tsx", DESKTOP_VIEWPORT);
  expect(app.texts()).toContain("route:home");
  const baseStyle = app.spanStyle("text:route:home");
  expect(baseStyle.fontFamily).toContain("Inter Variable");
  expect(baseStyle.fontFamily).toContain("MiSans VF");

  await app.press("id:nav-meetings");
  expect(app.texts()).toContain("route:meetings");

  // Approvals is folded out of the permanent primary rail into Settings → Approval Log & Bell Inbox
  expect(app.texts()).not.toContain("审批");

  await app.press("id:nav-plugins");
  expect(app.texts()).toContain("route:plugins");

  await app.press("id:nav-workspace");
  expect(app.texts()).toContain("route:workspace");

  await app.press("id:nav-agent");
  expect(app.texts()).toContain("route:agent");

  // Single Codync panel-right inspector toggle on Agent route
  await app.press("id:toggle-inspector");
  await app.waitFor("text:inspector:open");

  // Back & Forward history
  await app.press("id:nav-back");
  await app.waitFor("text:route:workspace");
  await app.press("id:nav-forward");
  await app.waitFor("text:route:agent");

  // Contextual ⌘N request signal
  await app.press("id:trigger-new-item");
  await app.waitFor("text:new:agent:1");

  await app.press("id:title-pill-command");
  await app.waitFor("text:导航");
});

test("creates and switches to a new space from Account popover workspace switcher", async () => {
  const app = await open("./ShellTestHarness.tsx", {
    ...DESKTOP_VIEWPORT,
    network: {
      "POST */api/v1/spaces": {
        status: 201,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: "sp-new-1",
          name: "研发空间",
          slug: "dev",
        }),
      },
    },
  });
  await app.press("id:nav-user-menu");
  await app.waitFor("id:workspace-switcher");
  await app.press("id:workspace-switcher");
  await app.waitFor("id:toggle-create-space");
  await app.press("id:toggle-create-space");
  await app.type("id:new-space-input", "研发空间");
  await app.press("id:confirm-create-space");
  await app.waitFor("text:space:研发空间");
});

test("opens quick capture dialog from user popover menu", async () => {
  const app = await open("./ShellTestHarness.tsx", DESKTOP_VIEWPORT);
  await app.press("id:nav-user-menu");
  await app.waitFor("text:快速捕获");
  await app.press("id:open-quick-capture");
  await app.waitFor("text:随手记");
});

test("commits input text cleanly through ToneInput", async () => {
  const app = await open("./ShellTestHarness.tsx", DESKTOP_VIEWPORT);
  await app.type("id:ime-test-input", "FDBase");
  await app.waitFor("text:committed:FDBase");
});

test("cycles sidebar through expanded (icon+label), rail (icon-only), and hidden states", async () => {
  const app = await open("./ShellTestHarness.tsx", DESKTOP_VIEWPORT);
  // Default expanded: consolidated Knowledge Workspace label visible, legacy split labels absent
  expect(app.texts()).toContain("知识库");
  expect(app.texts()).toContain("记忆");
  expect(app.texts()).toContain("会议");
  expect(app.texts()).toContain("插件市场");
  expect(app.texts()).not.toContain("审批");
  expect(app.texts()).not.toContain("数据表");

  // Frameless 3-column invariants: fixed-anchor toggles + bottom-left utility buttons + no standalone Settings in Sidebar
  expect(app.shows("id:fixed-left-toggle-anchor")).toBe(true);
  expect(app.shows("id:fixed-right-toggle-anchor")).toBe(true);
  expect(app.shows("id:title-pill-command")).toBe(true);
  expect(app.shows("id:title-notifications-btn")).toBe(true);
  expect(app.shows("id:nav-settings")).toBe(false);

  // 1st click -> rail (icon-only); fixed anchors stay mounted & rail top has no history arrows
  await app.press("id:toggle-sidebar");
  expect(app.texts()).not.toContain("知识库");
  expect(app.shows("id:fixed-left-toggle-anchor")).toBe(true);
  expect(app.shows("id:fixed-right-toggle-anchor")).toBe(true);
  expect(app.shows("id:nav-back")).toBe(false);
  await app.press("id:nav-workspace");
  await app.waitFor("text:route:workspace");

  // 2nd click -> hidden; fixed anchors still mounted
  await app.press("id:toggle-sidebar");
  expect(app.texts()).not.toContain("知识库");
  expect(app.shows("id:fixed-left-toggle-anchor")).toBe(true);
  expect(app.shows("id:fixed-right-toggle-anchor")).toBe(true);

  // 3rd click -> back to expanded
  await app.press("id:toggle-sidebar");
  await app.waitFor("text:知识库");
});

test("renders Undo toast button via JS action map and triggers callback", async () => {
  const app = await open("./ShellTestHarness.tsx", DESKTOP_VIEWPORT);
  await app.press("id:trigger-undo-toast");
  await app.waitFor("text:撤销");
  await app.press("text:撤销");
  await app.waitFor("text:undone:1");
});

test("updates default server, space, and user labels reactively on locale switch", async () => {
  const app = await open("./ShellTestHarness.tsx", DESKTOP_VIEWPORT);
  expect(app.texts()).toContain("space:个人空间");
  expect(app.texts()).toContain("user:我的本机");

  await app.press("id:switch-locale-en");
  await app.waitFor("text:space:Personal Space");
  expect(app.texts().some((t) => t.startsWith("user:") && t !== "user:我的本机")).toBe(true);
});

test("handles fdb:// resource deep links, legacy route mapping, pair links, and OIDC auth-callback via native validator", async () => {
  const app = await open("./ShellTestHarness.tsx", DESKTOP_VIEWPORT);

  await app.press("id:test-deeplinks");
  await app.waitFor("text:route:workspace");
  expect(app.texts().some((t) => t.includes('"workspaceKind":"table"'))).toBe(true);
  expect(app.texts().some((t) => t.includes('"tableId":"tbl-99"'))).toBe(true);
  expect(app.texts().some((t) => t.includes('"anchor":"row1"'))).toBe(true);

  await app.press("id:test-pair-deeplink");
  await app.waitFor("text:route:settings");
  await app.waitFor("text:pair:https://remote.fdbase.test|PAIR-888");

  await app.press("id:test-oidc-callback");
  await app.waitFor("text:log:oidcCb:https://remote.fdbase.test:cb_code_777");
});

test("handles meeting_detected (PIPL non-auto-record), compute_node_state, local_server_state, approval cleanup, and clean shutdown", async () => {
  const app = await open("./ShellTestHarness.tsx", DESKTOP_VIEWPORT);

  await app.press("id:test-edge-events");
  await app.waitFor("text:compute:on:2");
  await app.waitFor("text:local:running");
  // PIPL invariant: meeting_detected MUST NEVER auto-start recording
  expect(app.texts()).toContain("rec:off");
  expect(app.texts()).toContain("notifs:1|approvals:0");

  await app.press("id:test-approval-lifecycle");
  await app.waitFor("text:notifs:1|approvals:0");

  await app.press("id:test-shutdown");
  await app.waitFor("text:log:shutdown|localStop|nativeShutdown");
});

test("ServerOnboardingView blocks empty credentials, renders OIDC providers, updates remote server before auth, and surfaces local_failed", async () => {
  const app = await open("./ShellTestHarness.tsx", {
    ...DESKTOP_VIEWPORT,
    network: {
      "POST https://remote.fdbase.test/api/v1/auth/pair-codes/redeem": {
        status: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: "tok_remote_pair_1", user: { id: "u1" } }),
      },
      "GET https://remote.fdbase.test/api/v1/shell/bootstrap": {
        status: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          user: { id: "u1", email: "dev@remote.test", name: "Remote Dev" },
          spaces: [{ id: "sp-remote", name: "Remote Space" }],
          default_space_id: "sp-remote",
        }),
      },
      "GET https://remote.fdbase.test/api/v1/approvals*": {
        status: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify([]),
      },
    },
  });

  // 1. local_failed state renders real error instead of forcing ready
  await app.press("id:enter-local-failed");
  await app.waitFor("id:boot-local-failed-state");
  expect(app.texts()).toContain("PG17 port bind failed");

  // 2. Switch to onboarding, block empty credentials
  await app.press("id:local-failed-connect-remote-btn");
  await app.waitFor("id:onboarding-origin-input");
  await app.type("id:onboarding-origin-input", "https://remote.fdbase.test");
  await app.press("id:onboarding-connect-btn");
  await app.waitFor("id:onboarding-error");
  // Must stay in onboarding (NOT ready)
  expect(app.texts()).not.toContain("route:home");

  // 3. Probe renders OIDC provider button
  await app.press("id:onboarding-probe-btn");
  await app.waitFor("id:onboarding-oidc-okta");

  // 4. Redeem pair code hits https://remote.fdbase.test (NOT 127.0.0.1!) and enters ready
  await app.type("id:onboarding-pair-code-input", "PAIR-OK");
  await app.press("id:onboarding-connect-btn");
  await app.waitFor("text:boot:ready");
  await app.waitFor("text:space:Remote Space");
});

test("apiClient serializes updateMemory pinned, exports Obsidian markdown, and fetches authenticated KB data URLs", async () => {
  const app = await open("./ShellTestHarness.tsx", {
    ...DESKTOP_VIEWPORT,
    network: {
      "PATCH */api/v1/spaces/sp-1/memory/mem-1": {
        status: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: "mem-1",
          space_id: "sp-1",
          kind: "fact",
          content: "Pinned fact",
          tags: ["important", "pinned"],
          pinned: true,
          updated_at: "2026-04-01T00:00:00Z",
        }),
      },
      "GET */api/v1/tables/tbl-1/export/obsidian": {
        status: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          table_id: "tbl-1",
          table_slug: "tasks",
          table_name: "Tasks",
          files: [
            {
              record_id: "rec-1",
              filename: "rec-1.md",
              source_uri: "fdb://sp-1/tables/record/rec-1",
              markdown: "---\ntitle: One\n---\nBody",
            },
          ],
        }),
      },
      "GET */api/v1/kb/documents/doc-img-1/download": {
        status: 200,
        headers: { "content-type": "image/png" },
        body: "PNGDATA",
      },
    },
  });

  await app.press("id:test-api-methods");
  await app.waitFor("text:log:api:pinned=true|files=1|img=true");
});

describe("ZC-08 / ZC-17 / ZC-27 / ZC-33 Shell Unit & Integration Tests", () => {
  test("EscapeDismissStack enforces strict 5->4->3->2->1 priority order and consumes one layer per press", () => {
    clearEscapeLayersForTest();
    const order: string[] = [];

    const unregStream = registerEscapeLayer(ESCAPE_PRIORITY.STREAM_ABORT, () => {
      order.push("p1:stream");
      return true;
    });
    const unregZen = registerEscapeLayer(ESCAPE_PRIORITY.ZEN_OR_PREVIEW, () => {
      order.push("p2:zen");
      return true;
    });
    const unregEdit = registerEscapeLayer(ESCAPE_PRIORITY.INLINE_EDIT, () => {
      order.push("p3:edit");
      return true;
    });
    const unregDialog = registerEscapeLayer(ESCAPE_PRIORITY.DIALOG, () => {
      order.push("p4:dialog");
      return true;
    });
    let popoverOpen = true;
    const unregPopover = registerEscapeLayer(ESCAPE_PRIORITY.POPOVER, () => {
      if (!popoverOpen) return false;
      popoverOpen = false;
      order.push("p5:popover");
      return true;
    });

    // 1st Esc consumes ONLY priority 5 popover
    expect(dispatchEscape()).toBe(true);
    expect(order).toEqual(["p5:popover"]);

    // 2nd Esc falls through inactive p5 and consumes p4 dialog
    expect(dispatchEscape()).toBe(true);
    expect(order).toEqual(["p5:popover", "p4:dialog"]);
    unregDialog();

    // 3rd Esc consumes p3 inline edit
    expect(dispatchEscape()).toBe(true);
    expect(order).toEqual(["p5:popover", "p4:dialog", "p3:edit"]);
    unregEdit();

    // 4th Esc consumes p2 zen
    expect(dispatchEscape()).toBe(true);
    expect(order).toEqual(["p5:popover", "p4:dialog", "p3:edit", "p2:zen"]);
    unregZen();

    // 5th Esc consumes p1 stream abort
    expect(dispatchEscape()).toBe(true);
    expect(order).toEqual(["p5:popover", "p4:dialog", "p3:edit", "p2:zen", "p1:stream"]);
    unregStream();
    unregPopover();

    // Empty stack returns false
    expect(dispatchEscape()).toBe(false);
  });

  test("shortcuts registry exposes unified commands for thread switching and inspector full view", () => {
    expect(getWorkbenchShortcutCombo("thread.prev")).toBe("mod+shift+[");
    expect(getWorkbenchShortcutCombo("thread.next")).toBe("mod+shift+]");
    expect(getWorkbenchShortcutCombo("inspector.full_view")).toBe("mod+shift+f");
    expect(getWorkbenchShortcutLabel("command_palette.toggle").length > 0).toBe(true);
    expect(getRouteShortcutLabel("agent")).toBeTruthy();

    const prevSeq = threadSwitchRequest().seq;
    requestThreadSwitch("prev");
    expect(threadSwitchRequest()).toEqual({ direction: "prev", seq: prevSeq + 1 });

    inspectorOpen.set(false);
    inspectorFullView.set(false);
    toggleInspectorFullView();
    expect(inspectorOpen()).toBe(true);
    expect(inspectorFullView()).toBe(true);
    toggleInspectorFullView();
    expect(inspectorFullView()).toBe(false);
  });

  test("CommandPalette query parser scopes >, #, and @ prefixes cleanly", () => {
    expect(parseCommandPaletteQuery(">zen")).toEqual({ scope: "commands", term: "zen" });
    expect(parseCommandPaletteQuery("#研发")).toEqual({ scope: "spaces", term: "研发" });
    expect(parseCommandPaletteQuery("@remote")).toEqual({ scope: "servers", term: "remote" });
    expect(parseCommandPaletteQuery("  hello  ")).toEqual({ scope: "all", term: "hello" });
  });

  test("OS notification dedup keeps distinct requestIds in same conversation and enforces 3000ms completion cooldown", async () => {
    clearDesktopNotificationStateForTest();
    clearPendingHighlightTarget();

    // Window focused -> suppressed
    const focusedRes = shouldDispatchOsNotification(
      { kind: "approval", requestId: "req-1", conversationId: "conv-1", title: "Approve" },
      1000,
      true,
    );
    expect(focusedRes.emit).toBe(false);
    expect(focusedRes.reason).toBe("window_active");

    // Two approvals in the SAME conversation with different requestIds -> BOTH emitted!
    const a1 = shouldDispatchOsNotification(
      { kind: "approval", requestId: "req-1", conversationId: "conv-1", title: "Approve 1" },
      1000,
      false,
    );
    const a2 = shouldDispatchOsNotification(
      { kind: "approval", requestId: "req-2", conversationId: "conv-1", title: "Approve 2" },
      1200,
      false,
    );
    const a1Dup = shouldDispatchOsNotification(
      { kind: "approval", requestId: "req-1", conversationId: "conv-1", title: "Approve 1 dup" },
      1300,
      false,
    );
    expect(a1.emit).toBe(true);
    expect(a2.emit).toBe(true);
    expect(a1Dup.emit).toBe(false);
    expect(a1Dup.reason).toBe("duplicate_request_id");

    // Completion dedup within 3000ms window
    const c1 = shouldDispatchOsNotification(
      { kind: "completed", conversationId: "conv-9", title: "Done" },
      5000,
      false,
    );
    const c2 = shouldDispatchOsNotification(
      { kind: "completed", conversationId: "conv-9", title: "Done again" },
      6500,
      false,
    );
    const c3 = shouldDispatchOsNotification(
      { kind: "completed", conversationId: "conv-9", title: "Done later" },
      8500,
      false,
    );
    expect(c1.emit).toBe(true);
    expect(c2.emit).toBe(false);
    expect(c3.emit).toBe(true);

    // Press handler sets pendingHighlightTarget cleanly
    clearDesktopNotificationStateForTest();
    await dispatchDesktopNotification(
      {
        kind: "approval",
        requestId: "req-press-1",
        approvalId: "appr-press-1",
        conversationId: "conv-press-1",
        title: "Need Approval",
        route: "agent",
        forceWhileFocused: true,
      },
      10000,
    );
    const handled = handleDesktopNotificationPress({ id: "approval:req-press-1", action: null });
    expect(handled).toBe(true);
    expect(pendingHighlightTarget()?.approvalId).toBe("appr-press-1");
    expect(pendingHighlightTarget()?.conversationId).toBe("conv-press-1");
  });

  test("Zen mode renders 28px draggable TitleBar with exit pill, and narrow window collapses sidebar/inspector non-destructively", async () => {
    const app = await open("./ShellTestHarness.tsx", DESKTOP_VIEWPORT);

    // Enter Zen mode -> 28px bar + exit pill visible
    await app.press("id:enter-zen-mode");
    await app.waitFor("id:zen-title-bar");
    await app.waitFor("id:zen-exit-pill");
    await app.press("id:zen-exit-pill");
    await app.waitFor("text:zen:off");
    await app.waitFor("id:title-pill-command");

    // Open inspector on agent route, then shrink window < 920px -> both sidebar & inspector collapse non-destructively
    await app.press("id:nav-agent");
    await app.press("id:toggle-inspector");
    await app.waitFor("text:inspector:open");
    await app.press("id:shrink-window-narrow");
    await app.waitFor("text:narrowSidebar:collapsed|persisted:expanded");
    await app.waitFor("text:inspector:closed");

    // Expand window >= 920px -> restores expanded sidebar & previously open inspector
    await app.press("id:expand-window-wide");
    await app.waitFor("text:narrowSidebar:shown|persisted:expanded");
    await app.waitFor("text:inspector:open");
  });

  test("Sidebar isolates meeting_detected to settings (never agent) and converges botAttentionDots into unified agent hub", async () => {
    const app = await open("./ShellTestHarness.tsx", DESKTOP_VIEWPORT);

    // Trigger meeting_detected edge event -> settings dot lives inside Account popover (never agent)
    await app.press("id:test-edge-events");
    await app.waitFor("id:title-notifications-dot");
    await app.press("id:nav-user-menu");
    await app.waitFor("id:nav-dot-settings");
    await app.keyboard.press("escape");
    expect(app.shows("id:nav-dot-agent")).toBe(false);
    expect(app.shows("id:nav-bots")).toBe(false);

    // Trigger bot attention dot -> converges into unified nav-dot-agent (ADR-0008)
    await app.press("id:trigger-bot-dot");
    await app.waitFor("id:nav-dot-agent");
    expect(app.shows("id:nav-bots")).toBe(false);
  });

  test("CommandPalette keeps filterable=false so remote body-text search hits are never dropped", async () => {
    const app = await open("./ShellTestHarness.tsx", {
      ...DESKTOP_VIEWPORT,
      network: {
        "GET */api/v1/search*": {
          status: 200,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            items: [
              {
                id: "page-body-hit-1",
                title: "Q4 Architecture Review",
                subtitle: "Contains secret keyword in body",
                kind: "page",
                route: "pages",
                params: { pageId: "page-body-hit-1" },
              },
            ],
          }),
        },
      },
    });

    await app.press("id:title-pill-command");
    await app.waitFor("id:command-palette-dialog");
    // Query "xyzbody" does NOT match title "Q4 Architecture Review" -> must still render!
    await app.type("id:command-palette-dialog", "xyzbody");
    await app.waitFor("text:Q4 Architecture Review · Contains secret keyword in body");
  });

  test("QuickCapture preserves draft across Escape close and reopen", async () => {
    const app = await open("./ShellTestHarness.tsx", DESKTOP_VIEWPORT);

    await app.press("id:open-quick-capture-direct");
    await app.waitFor("id:quick-capture-input");
    await app.type("id:quick-capture-input", "Keep this draft safe");
    await app.keyboard.press("escape");
    await app.waitFor("id:quick-capture-dialog", { state: "gone" });

    // Reopen -> draft is preserved & submit button remains enabled!
    await app.press("id:open-quick-capture-direct");
    await app.waitFor("id:quick-capture-input");
    await app.waitFor("text:draft:note:Keep this draft safe");
    expect(app.enabled("id:quick-capture-submit")).toBe(true);

    // Switch mode via ⌘2 (agent) while dialog is open -> preserves draft body across mode switch
    await app.keyboard.press("mod+2");
    await app.waitFor("text:draft:agent:Keep this draft safe");
  });

  test("ServerOnboardingView displays 3-stage boot progress and reacts to async bootError updates", async () => {
    const appBoot = await open("./ShellTestHarness.tsx", DESKTOP_VIEWPORT);

    // Booting state renders 3 stages: PG17 -> Local Runtime -> Ready
    await appBoot.press("id:enter-booting");
    await appBoot.waitFor("id:boot-stage-pg17");
    await appBoot.waitFor("id:boot-stage-runtime");
    await appBoot.waitFor("id:boot-stage-ready");

    // Onboarding mounts with bootError=null, then receives async bootError -> renders live!
    const appErr = await open("./ShellTestHarness.tsx", DESKTOP_VIEWPORT);
    await appErr.press("id:enter-onboarding-async-error");
    await appErr.waitFor("id:onboarding-origin-input");
    await appErr.waitFor("text:OIDC state mismatch (async)");
  });

  test("Cold-start deep links queue until ready and drop stale links when user navigates manually", async () => {
    const app = await open("./ShellTestHarness.tsx", DESKTOP_VIEWPORT);

    // Cold-start queue -> flush on ready -> navigates to target table & sets highlight
    await app.press("id:test-cold-deeplink-queue");
    await app.waitFor("text:log:coldDl:queued=true|flushed=true");
    await app.waitFor("text:route:workspace");
    expect(app.texts().some((line) => line.includes('"tableId":"tbl-cold"'))).toBe(true);

    // Stale link: user navigates manually to memory before ready -> flush does NOT hijack route
    await app.press("id:test-cold-deeplink-stale");
    await app.waitFor("text:log:staleDl:flushed=false");
    await app.waitFor("text:route:memory");
    expect(app.texts()).not.toContain("route:workspace");
  });

  test("Window focus unread state machine clears normal unread on refocus while keeping needs-you approvals, and active local run triggers quit guard dialog", async () => {
    const app = await open("./ShellTestHarness.tsx", DESKTOP_VIEWPORT);

    // Unfocus + incoming reply + pending approval
    await app.press("id:test-focus-unread");
    await app.waitFor("text:focused:no|unreadConvs:conv-focus-1");
    await app.waitFor("text:notifs:2|approvals:1");

    // Refocus clears normal unread conversation, NEVER clears needs-you approval
    await app.press("id:test-focus-regain");
    await app.waitFor("text:focused:yes|unreadConvs:");
    expect(app.texts()).toContain("notifs:2|approvals:1");

    // Active local run triggers non-native ToneDialog quit guard
    await app.press("id:trigger-active-run-quit");
    await app.waitFor("id:quit-confirm-dialog");
    expect(app.texts().some((line) => line.includes("1 个本地 Agent 任务"))).toBe(true);
    await app.press("id:quit-keep-btn");
    await app.waitFor("id:quit-confirm-dialog", { state: "gone" });

    // Completing the run clears quit guard
    await app.press("id:finish-active-run");
    await app.waitFor("text:runs:0|guard:no");
  });

  test("NotificationPopover approves pending items inline and navigates to Settings Approval Log", async () => {
    const app = await open("./ShellTestHarness.tsx", {
      ...DESKTOP_VIEWPORT,
      network: {
        "POST */api/v1/approvals/appr-keep-1/decide*": {
          status: 200,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ok: true }),
        },
      },
    });

    await app.press("id:test-focus-unread");
    await app.waitFor("text:notifs:2|approvals:1");

    // Open top-right bell inbox and approve inline without leaving current route
    await app.press("id:title-notifications-btn");
    await app.waitFor("id:notif-approve-appr-keep-1");
    await app.press("id:notif-approve-appr-keep-1");
    await app.waitFor("text:notifs:1|approvals:0");

    // Open Approval Log inside Settings from bell inbox header
    await app.press("id:notif-open-approval-log");
    await app.waitFor("text:route:settings");
    expect(app.texts().some((line) => line.includes('"settingsSection":"approvals"'))).toBe(true);
  });

  test("reordering sidebar keeps all nav items visible and clickable without blanking out", async () => {
    const app = await open("./ShellTestHarness.tsx", { ...DESKTOP_VIEWPORT, platform: "macos" });
    expect(app.texts()).toContain("对话");
    expect(app.texts()).toContain("记忆");
    expect(app.texts()).toContain("查找");
    expect(app.texts()).toContain("通知");
    expect(app.shows("id:nav-settings")).toBe(false);

    // Drag "记忆" directly onto "对话" via real pointer drag gesture
    await app.drag("id:nav-memory", "id:nav-agent");
    await app.waitFor("text:navOrder:memory,agent,home,workspace,calendar,meetings,plugins|custom:yes");
    // Dragging must not accidentally navigate to the dragged route
    expect(app.texts()).toContain("route:home");

    // All nav items + bottom-left utility buttons must stay rendered and interactive after switching to custom order
    for (const label of ["对话", "主页", "知识库", "记忆", "日历", "会议", "插件市场", "查找", "通知"]) {
      expect(app.texts()).toContain(label);
    }
    await app.wait(80);
    await app.press("id:nav-memory");
    await app.waitFor("text:route:memory");

    // Right-click a customized nav item to reset back to default order via ContextMenu
    await app.rightClick("id:nav-memory");
    await app.waitFor("id:nav-reset-order-memory");
    await app.press("id:nav-reset-order-memory");
    await app.waitFor("text:navOrder:agent,home,workspace,memory,calendar,meetings,plugins|custom:no");

    for (const label of ["对话", "主页", "知识库", "记忆", "日历", "会议", "插件市场", "查找", "通知"]) {
      expect(app.texts()).toContain(label);
    }
    await app.press("id:nav-agent");
    await app.waitFor("text:route:agent");
  });

  test("clicking outside CommandPalette, QuickCapture, and ToneDialog dismisses each modal cleanly", async () => {
    const app = await open("./ShellTestHarness.tsx", { ...DESKTOP_VIEWPORT, platform: "macos" });

    // 1. CommandPalette dismisses when clicking blank backdrop areas (top, left, right, bottom)
    for (const point of [
      { x: 40, y: 40 },
      { x: 80, y: 300 },
      { x: 1180, y: 300 },
      { x: 640, y: 760 },
    ]) {
      await app.press("id:title-pill-command");
      await app.waitFor("id:command-palette-dialog");
      await app.press("id:command-palette-backdrop", { position: point });
      await app.waitFor("id:command-palette-dialog", { state: "gone" });
    }

    // 2. CommandPalette also dismisses on Escape (empty query, after clearing query) and footer Esc button
    await app.press("id:title-pill-command");
    await app.waitFor("id:command-palette-dialog");
    await app.keyboard.press("escape");
    await app.waitFor("id:command-palette-dialog", { state: "gone" });

    await app.press("id:title-pill-command");
    await app.waitFor("id:command-palette-dialog");
    await app.type("id:command-palette-dialog", "主页");
    await app.keyboard.press("escape");
    expect(app.shows("id:command-palette-dialog")).toBe(true);
    await app.keyboard.press("escape");
    await app.waitFor("id:command-palette-dialog", { state: "gone" });

    await app.press("id:title-pill-command");
    await app.waitFor("id:command-palette-dialog");
    await app.press("id:command-palette-close-esc");
    await app.waitFor("id:command-palette-dialog", { state: "gone" });

    // 3. QuickCapture dismisses when clicking blank backdrop beside its card
    await app.press("id:open-quick-capture-direct");
    await app.waitFor("id:quick-capture-dialog");
    await app.press("id:quick-capture-backdrop", { position: { x: 80, y: 300 } });
    await app.waitFor("id:quick-capture-dialog", { state: "gone" });

    // 4. ToneDialog dismisses when clicking blank backdrop beside its card
    await app.press("id:trigger-active-run-quit");
    await app.waitFor("id:quit-confirm-dialog");
    await app.press("id:quit-confirm-dialog-backdrop", { position: { x: 80, y: 300 } });
    await app.waitFor("id:quit-confirm-dialog", { state: "gone" });
  });

  test("Dedicated Settings shell hides main Sidebar on settings route and returns to previous workspace route", async () => {
    const app = await open("./ShellTestHarness.tsx", DESKTOP_VIEWPORT);
    await app.waitFor("id:nav-rail");

    // Navigate to Memory first, then enter Settings via Account popover menu
    await app.press("id:test-go-memory");
    await app.waitFor("text:route:memory");
    await app.press("id:nav-user-menu");
    await app.waitFor("id:nav-settings");
    await app.press("id:nav-settings");
    await app.waitFor("text:route:settings");

    // Main workspace Sidebar is hidden while in dedicated Settings shell
    await app.waitFor("id:nav-rail", { state: "gone" });

    // Exiting Settings returns to the remembered non-settings workspace route & restores Sidebar
    await app.press("id:test-exit-settings");
    await app.waitFor("text:route:memory");
    await app.waitFor("id:nav-rail");
  });
});
