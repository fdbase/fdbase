/**
 * Unit & headless UI tests for ExtensionSlotHost (ManifestV2 Declarative UI JSON Renderer).
 */
import { describe, expect, open, test } from "nsh/test";
import {
  EXTENSION_UI_SLOTS,
  sanitizeExtensionContributions,
  validateDeclarativeUiNode,
} from "./ExtensionSlotHost";

describe("ExtensionSlotHost declarative JSON validation & security", () => {
  test("covers all 6 fixed ManifestV2 UI slots", () => {
    expect(EXTENSION_UI_SLOTS).toEqual([
      "home_widget",
      "sidebar_panel",
      "chat_toolbar",
      "detail_inspector",
      "settings_section",
      "command_palette",
    ]);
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
