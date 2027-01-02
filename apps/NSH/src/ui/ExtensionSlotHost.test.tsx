/**
 * Unit & headless UI tests for ExtensionSlotHost (ManifestV2 Declarative UI JSON Renderer).
 */
import { describe, expect, open, test } from "nsh/test";
import {
  buildExtensionSlotContributions,
  type ExtensionActionEmitEvent,
  type ExtensionApprovalRequest,
  handleExtensionSlotAction,
  lastExtensionActionCopy,
  lastExtensionActionEmit,
  pendingExtensionApproval,
  registerExtensionApprovalHandler,
  resolvePendingExtensionApproval,
  setExtensionSlotContributions,
  subscribeExtensionActionEmit,
} from "../lib/store";
import {
  EXTENSION_UI_SLOTS,
  LEGACY_EXTENSION_SLOT_ALIASES,
  normalizeExtensionSlotId,
  sanitizeExtensionContributions,
  validateDeclarativeUiNode,
} from "./ExtensionSlotHost";

describe("ExtensionSlotHost declarative JSON validation & security", () => {
  test("covers all 9 canonical snake_case UI slots and maps all 5 legacy aliases", () => {
    expect(EXTENSION_UI_SLOTS).toEqual([
      "context_action",
      "file_renderer",
      "table_view",
      "chat_artifact",
      "inspector",
      "standalone_page",
      "home_widget",
      "workspace_node",
      "editor_embed",
    ]);
    expect(LEGACY_EXTENSION_SLOT_ALIASES).toEqual({
      sidebar_panel: "inspector",
      chat_toolbar: "chat_artifact",
      detail_inspector: "inspector",
      settings_section: "standalone_page",
      command_palette: "context_action",
    });
    expect(normalizeExtensionSlotId("sidebar_panel")).toBe("inspector");
    expect(normalizeExtensionSlotId("chat_toolbar")).toBe("chat_artifact");
    expect(normalizeExtensionSlotId("detail_inspector")).toBe("inspector");
    expect(normalizeExtensionSlotId("settings_section")).toBe("standalone_page");
    expect(normalizeExtensionSlotId("command_palette")).toBe("context_action");
    expect(normalizeExtensionSlotId("workspace_node")).toBe("workspace_node");
    expect(normalizeExtensionSlotId("editor_embed")).toBe("editor_embed");
    expect(normalizeExtensionSlotId("unknown_slot")).toBeNull();
  });

  test("maps enabled catalog entries into normalized canonical slot contributions and skips disabled or unknown slots", () => {
    const mapped = buildExtensionSlotContributions([
      {
        id: "ext-crm",
        name: "CRM Sync",
        description: "Syncs CRM accounts",
        grade: "G1",
        driver: "mcp",
        capabilities: ["crm.read"],
        enabled: true,
        status: "connected",
        source: "mcp",
        network_policy: "allowlist",
        ui_slots: ["home_widget", "command_palette", "workspace_node", "editor_embed", "unknown_slot"],
      },
      {
        id: "ext-disabled",
        name: "Disabled Plugin",
        description: "Should not mount",
        grade: "G2",
        driver: "sidecar",
        capabilities: [],
        enabled: false,
        status: "disabled",
        source: "wire",
        network_policy: "none",
        ui_slots: ["home_widget"],
      },
    ]);
    expect(mapped.length).toBe(4);
    expect(mapped.map((m) => m.slot)).toEqual([
      "home_widget",
      "context_action",
      "workspace_node",
      "editor_embed",
    ]);
    expect(mapped[0].pluginId).toBe("ext-crm");
    expect(mapped[1].node.type).toBe("action_bar");
    expect(mapped[2].node.type).toBe("list");
    setExtensionSlotContributions([]);
  });

  test("dispatches typed emit events and gates requiresApproval actions through HITL hook", () => {
    const emitted: ExtensionActionEmitEvent[] = [];
    const unsubEmit = subscribeExtensionActionEmit((ev) => emitted.push(ev));
    const approvalRequests: ExtensionApprovalRequest[] = [];
    const unsubApproval = registerExtensionApprovalHandler((req) => approvalRequests.push(req));

    try {
      // 1. Direct emit without HITL executes immediately with canonicalized slot
      handleExtensionSlotAction({
        pluginId: "fdbase.grill",
        slot: "chat_toolbar",
        action: {
          id: "submit-answer",
          label: "Submit",
          actionType: "emit",
          payload: { choice: "opt_a" },
        },
      });
      expect(emitted.length).toBe(1);
      expect(emitted[0].pluginId).toBe("fdbase.grill");
      expect(emitted[0].slot).toBe("chat_artifact");
      expect(emitted[0].actionId).toBe("submit-answer");
      expect(emitted[0].payload).toEqual({ choice: "opt_a" });
      expect(emitted[0].approved).toBe(false);
      expect(lastExtensionActionEmit()?.actionId).toBe("submit-answer");

      // 2. Action with requiresApproval is intercepted by HITL hook before execution
      handleExtensionSlotAction({
        pluginId: "fdbase.grill",
        slot: "inspector",
        action: {
          id: "write-summary-page",
          label: "Write to Page",
          actionType: "emit",
          payload: { target: "fdb://space/page/p1" },
          requiresApproval: true,
        },
      });
      expect(emitted.length).toBe(1);
      expect(approvalRequests.length).toBe(1);
      expect(approvalRequests[0].pluginId).toBe("fdbase.grill");
      expect(approvalRequests[0].slot).toBe("inspector");
      expect(pendingExtensionApproval()?.status).toBe("pending");

      // Approving executes the gated emit with approved=true
      expect(resolvePendingExtensionApproval(true)).toBe(true);
      expect(pendingExtensionApproval()).toBeNull();
      expect(emitted.length).toBe(2);
      expect(emitted[1].actionId).toBe("write-summary-page");
      expect(emitted[1].approved).toBe(true);

      // Rejecting clears pending approval without executing
      handleExtensionSlotAction({
        pluginId: "fdbase.grill",
        slot: "inspector",
        action: {
          id: "drop-draft",
          label: "Drop Draft",
          actionType: "emit",
          requiresApproval: true,
        },
      });
      expect(resolvePendingExtensionApproval(false)).toBe(true);
      expect(pendingExtensionApproval()).toBeNull();
      expect(emitted.length).toBe(2);

      // 3. Copy action with requiresApproval is gated until approved, then executes clipboard copy
      lastExtensionActionCopy.set(null);
      handleExtensionSlotAction({
        pluginId: "fdbase.grill",
        slot: "detail_inspector",
        action: {
          id: "copy-redacted-export",
          label: "Copy Redacted Summary",
          actionType: "copy",
          copyText: "Q3 Consensus Summary",
          requiresApproval: true,
        },
      });
      expect(lastExtensionActionCopy()).toBeNull();
      expect(pendingExtensionApproval()?.status).toBe("pending");
      expect(resolvePendingExtensionApproval(true)).toBe(true);
      expect(pendingExtensionApproval()).toBeNull();
      expect(lastExtensionActionCopy()?.actionId).toBe("copy-redacted-export");
      expect(lastExtensionActionCopy()?.slot).toBe("inspector");
      expect(lastExtensionActionCopy()?.copyText).toBe("Q3 Consensus Summary");
      expect(lastExtensionActionCopy()?.approved).toBe(true);

      // Rejecting a gated copy action does not overwrite lastExtensionActionCopy
      handleExtensionSlotAction({
        pluginId: "fdbase.grill",
        slot: "inspector",
        action: {
          id: "copy-denied",
          label: "Copy Denied",
          actionType: "copy",
          copyText: "Should not copy",
          requiresApproval: true,
        },
      });
      expect(resolvePendingExtensionApproval(false)).toBe(true);
      expect(lastExtensionActionCopy()?.actionId).toBe("copy-redacted-export");
    } finally {
      unsubEmit();
      unsubApproval();
      lastExtensionActionCopy.set(null);
      lastExtensionActionEmit.set(null);
      pendingExtensionApproval.set(null);
    }
  });

  test("rejects arbitrary JS, unknown node types, event handler keys, and javascript: URIs", () => {
    expect(validateDeclarativeUiNode({ type: "script", code: "alert(1)" })).toBeNull();
    expect(validateDeclarativeUiNode({ type: "iframe", src: "https://evil.test" })).toBeNull();
    expect(
      validateDeclarativeUiNode({
        type: "card",
        title: "Injected",
        onClick: () => undefined,
      }),
    ).toBeNull();
    expect(
      validateDeclarativeUiNode({
        type: "card",
        title: "<script>alert(1)</script>",
      }),
    ).toBeNull();

    const sanitizedBar = validateDeclarativeUiNode({
      type: "action_bar",
      actions: [
        {
          id: "bad-js",
          label: "Bad",
          actionType: "command",
          command: "javascript:alert(1)",
        },
        {
          id: "good-cmd",
          label: "Safe",
          actionType: "command",
          command: "ext.safe.run",
        },
      ],
    });
    expect(sanitizedBar?.type).toBe("action_bar");
    if (sanitizedBar?.type === "action_bar") {
      expect(sanitizedBar.actions.length).toBe(1);
      expect(sanitizedBar.actions[0].id).toBe("good-cmd");
    }

    const filtered = sanitizeExtensionContributions("home_widget", [
      {
        pluginId: "bad",
        pluginName: "Bad",
        slot: "home_widget",
        node: { type: "card", title: "<script>boom</script>" },
      },
      {
        pluginId: "wrong-slot",
        pluginName: "Wrong",
        slot: "sidebar_panel",
        node: { type: "alert", title: "Other" },
      },
      {
        pluginId: "good",
        pluginName: "Good",
        slot: "home_widget",
        node: { type: "metric", label: "Latency", value: "12", unit: "ms" },
      },
    ]);
    expect(filtered.length).toBe(1);
    expect(filtered[0].pluginId).toBe("good");
  });
});

describe("ExtensionSlotHost headless rendering across 6 slots & 6 node types", () => {
  test("renders card, metric, list, table, action_bar, alert across all 6 slots and dispatches safe actions", async () => {
    const app = await open("./ExtensionSlotHostTestHarness.tsx", {
      width: 1200,
      height: 900,
      locale: "zh-Hans-CN",
    });

    await app.waitFor("id:extension-slot-home_widget");
    await app.waitFor("id:extension-slot-sidebar_panel");
    await app.waitFor("id:extension-slot-chat_toolbar");
    await app.waitFor("id:extension-slot-detail_inspector");
    await app.waitFor("id:extension-slot-settings_section");
    await app.waitFor("id:extension-slot-command_palette");

    const allTexts = app.texts();
    expect(allTexts).toContain("运营健康度总览");
    expect(allTexts).toContain("99.94");
    expect(allTexts).toContain("星河科技 · Q1 续费");
    expect(allTexts).toContain("字段血缘映射");
    expect(allTexts).toContain("meetings.action_items");
    expect(allTexts).toContain("插件沙箱审计策略");
    expect(allTexts).toContain("导出合规审计报告");
    // Malicious script card must not render
    expect(allTexts).not.toContain("<script>alert(1)</script>");

    // Dispatch action_bar command action
    await app.press("id:ext-action-ext-chat-helper-summarize-thread");
    await app.waitFor("text:action:ext-chat-helper:chat_toolbar:summarize-thread:command");

    // Dispatch list item navigate action
    await app.press("id:ext-action-ext-crm-sync-open-acc-1");
    await app.waitFor("text:action:ext-crm-sync:sidebar_panel:open-acc-1:navigate");

    // Dispatch copy action
    await app.press("id:ext-action-ext-chat-helper-copy-prompt");
    await app.waitFor("text:action:ext-chat-helper:chat_toolbar:copy-prompt:copy");
  });
});
