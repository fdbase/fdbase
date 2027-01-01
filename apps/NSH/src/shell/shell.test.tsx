import { expect, open, test } from "nsh/test";

const DESKTOP_VIEWPORT = { width: 1280, height: 800, locale: "zh-Hans-CN" as const };

test("navigates across sidebar routes, history back/forward, inspector, and command palette", async () => {
  const app = await open("./ShellTestHarness.tsx", DESKTOP_VIEWPORT);
  expect(app.texts()).toContain("route:home");
  const baseStyle = app.spanStyle("text:route:home");
  expect(baseStyle.fontFamily).toContain("Inter Variable");
  expect(baseStyle.fontFamily).toContain("MiSans VF");

  await app.press("id:nav-meetings");
  expect(app.texts()).toContain("route:meetings");

  await app.press("id:nav-approvals");
  expect(app.texts()).toContain("route:approvals");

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

test("creates and switches to a new space from TitleBar workspace popover", async () => {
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
  await app.press("id:workspace-switcher");
  await app.waitFor("id:toggle-create-space");
  await app.press("id:toggle-create-space");
  await app.type("id:new-space-input", "研发空间");
  await app.press("id:confirm-create-space");
  await app.waitFor("text:space:研发空间");
});

test("opens quick capture dialog from user popover menu and preserves draft across cancel", async () => {
  const app = await open("./ShellTestHarness.tsx", DESKTOP_VIEWPORT);
  await app.press("id:nav-user-menu");
  await app.waitFor("text:快速捕获");
  await app.press("id:open-quick-capture");
  await app.waitFor("text:随手记");

  // Type draft, cancel without submitting -> draft preserved
  await app.type("id:quick-capture-input", "未提交的草稿");
  await app.press("id:quick-capture-cancel");
  await app.waitFor("text:qcDraft:未提交的草稿");

  // Reopen -> draft still present
  await app.press("id:direct-open-qc");
  await app.waitFor("id:quick-capture-clear");
  expect(app.texts()).toContain("qcDraft:未提交的草稿");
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
  expect(app.texts()).toContain("审批");
  expect(app.texts()).not.toContain("数据表");

  // 1st click -> rail (icon-only)
  await app.press("id:toggle-sidebar");
  expect(app.texts()).not.toContain("知识库");
  await app.press("id:nav-workspace");
  await app.waitFor("text:route:workspace");

  // 2nd click -> hidden
  await app.press("id:toggle-sidebar");
  expect(app.texts()).not.toContain("知识库");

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

test("ZC-08: 5-layer EscapeDismissStack consumes only one innermost layer per Escape", async () => {
  const app = await open("./ShellTestHarness.tsx", DESKTOP_VIEWPORT);
  await app.press("id:test-escape-stack");
  await app.waitFor("text:log:esc:popover>stream>zen|true,true,true");
  expect(app.texts()).toContain("zen:off");
});

test("ZC-08: Sidebar attention dots are domain-isolated across Agent, Bots, and Settings", async () => {
  const app = await open("./ShellTestHarness.tsx", DESKTOP_VIEWPORT);
  expect(app.texts()).toContain("dots:agent=none|bots=none|settings=none");

  await app.press("id:test-domain-dots");
  await app.waitFor("text:dots:agent=needs-you|bots=unread|settings=unread");
  await app.waitFor("id:nav-dot-agent");
  await app.waitFor("id:nav-dot-bots");
  await app.waitFor("id:nav-dot-settings");
});

test("ZC-17/ZC-31: narrow-screen yielding is non-destructive, Zen mode has exit chrome, and active runs trigger Quit Guard", async () => {
  const app = await open("./ShellTestHarness.tsx", DESKTOP_VIEWPORT);
  expect(app.texts()).toContain("sidebar:expanded|effective:expanded");

  // <960px yields expanded -> rail without mutating persisted sidebarMode
  await app.press("id:test-narrow-screen");
  await app.waitFor("text:sidebar:expanded|effective:rail");

  // Restoring wide screen automatically returns to expanded
  await app.press("id:test-wide-screen");
  await app.waitFor("text:sidebar:expanded|effective:expanded");

  // Zen mode displays dedicated transparent titlebar with exit button
  await app.press("id:test-enter-zen");
  await app.waitFor("id:zen-titlebar");
  await app.waitFor("id:zen-exit-btn");
  await app.press("id:zen-exit-btn");
  await app.waitFor("text:zen:off");

  // Active run triggers Quit Guard
  await app.press("id:test-active-run-quit");
  await app.waitFor("text:quitGuard:active|runs:2");
  await app.waitFor("id:quit-guard-keep-btn");
  await app.press("id:quit-guard-keep-btn");
});

test("ZC-29: TitleBar renders connectionState reconnect micro-bar on failure and hides on recovery", async () => {
  const app = await open("./ShellTestHarness.tsx", DESKTOP_VIEWPORT);
  expect(app.texts()).toContain("reconnect:hidden");

  await app.press("id:test-reconnect-bar");
  await app.waitFor("text:reconnect:shown");
  await app.waitFor("id:connection-reconnect-bar");
  await app.waitFor("id:connection-reconnect-btn");

  await app.press("id:test-reconnect-recover");
  await app.waitFor("text:reconnect:hidden");
});

test("ZC-27: cold-start pendingDeepLink queue respects generation and 15s TTL, and ServerOnboardingView syncs phase & async bootError", async () => {
  const app = await open("./ShellTestHarness.tsx", DESKTOP_VIEWPORT);

  await app.press("id:test-cold-deeplink");
  await app.waitFor("text:log:cold:true|true:workspace:tbl-cold-1|false:plugins|false");

  // Booting phase rendered in ServerOnboardingView
  await app.press("id:test-boot-phase-sync");
  await app.waitFor("id:boot-phase-label");

  // Async bootError synced reactively into onboarding-error via computed displayedError
  const app2 = await open("./ShellTestHarness.tsx", DESKTOP_VIEWPORT);
  await app2.press("id:test-async-boot-error");
  await app2.waitFor("id:onboarding-error");
  expect(app2.texts()).toContain("OIDC state mismatch");
});

test("ZC-32 & ZC-33: configEffectScope classifies settings and desktopNotifications enforces gating, dedupe, press navigation, tray cap, and progress", async () => {
  const app = await open("./ShellTestHarness.tsx", DESKTOP_VIEWPORT);

  await app.press("id:test-config-scope");
  await app.waitFor("text:log:scope:immediate|next_turn|reconnect_required|reconnect_required|true");

  await app.press("id:test-desktop-notifs");
  await app.waitFor(
    'text:log:notif:false,true,false,true,false,true|sent=3|restored=1|tray=4|prog={"state":"indeterminate"}:{"value":0.6}',
  );
  await app.waitFor("text:route:agent");
  await app.waitFor("text:highlight:req-1");
});
