/**
 * Headless `nsh/test` behavioral suite for Agent Chat Surface UI components:
 * - `ChatEmptyHero`: restrained greeting, engine/workspace subtitle, and quick prompt clicks
 * - `MessageEditCard`: non-empty validation, Chinese IME guard, `Esc` exit + keymap cleanup, ZH/EN i18n
 * - `StreamStatusStrip`: all 4 monochrome stages, `tabular-nums` elapsed time, inspector jump
 * - `ThreadSearchHitList`: loading/empty states, title vs message excerpt differentiation, click jump
 */
import { describe, expect, open, test } from "nsh/test";

const ZH_VIEWPORT = { width: 1200, height: 900, locale: "zh-Hans-CN" as const };
const EN_VIEWPORT = { width: 1200, height: 900, locale: "en-US" as const };

describe("Agent Chat Surface UI components", () => {
  test("ChatEmptyHero renders greeting, single-line status, and triggers onSelectPrompt", async () => {
    const app = await open("./ChatSurfaceUiTestHarness.tsx", ZH_VIEWPORT);
    await app.waitFor("id:hero-test");

    expect(app.texts()).toContain("今天想一起完成什么？");
    expect(app.texts()).toContain("Claude Sonnet 4.5 · fdbase · main");
    expect(app.texts()).toContain("审阅当前改动");
    expect(app.texts()).toContain("快速梳理 diff");

    await app.press("id:hero-test-prompt-review");
    await app.waitUntil(() =>
      app.texts().includes("log:prompt:review:请检查工作区中的未提交变更并指出风险"),
    );

    await app.press("id:hero-test-prompt-tests");
    await app.waitUntil(() =>
      app.texts().includes("log:prompt:tests:为最近修改的模块补充回归单元测试"),
    );
  });

  test("MessageEditCard validates empty input, guards Chinese IME composition, and cleans up Esc keymap", async () => {
    const app = await open("./ChatSurfaceUiTestHarness.tsx", ZH_VIEWPORT);
    await app.waitFor("id:surface-harness");
    expect(app.texts()).toContain("keybinds:0");

    // Mount inline editor and verify Esc keymap binding + initial value
    await app.press("id:harness-open-edit");
    await app.waitFor("id:edit-test");
    await app.waitUntil(() => app.texts().includes("keybinds:1"));
    expect(app.value("id:edit-test-input")).toBe("原始消息内容");
    expect(app.texts()).toContain("取消");
    expect(app.texts()).toContain("保存并重发");

    // Empty validation: clearing disables confirm and blocks submit with error notice
    await app.clear("id:edit-test-input");
    expect(app.enabled("id:edit-test-confirm")).toBe(false);
    await app.submit("id:edit-test-input");
    await app.waitFor("id:edit-test-error");
    expect(app.texts()).toContain("消息内容不能为空");
    expect(app.texts()).toContain("log:ready");

    // Type updated content and verify Chinese IME composition blocks submit and Esc
    await app.type("id:edit-test-input", "更新后的问题");
    expect(app.shows("id:edit-test-error")).toBe(false);
    expect(app.enabled("id:edit-test-confirm")).toBe(true);

    await app.compose("id:edit-test-input", "nihao");
    await app.keyboard.press("escape");
    expect(app.shows("id:edit-test")).toBe(true);
    expect(app.texts()).toContain("log:ready");

    await app.submit("id:edit-test-input");
    expect(app.shows("id:edit-test")).toBe(true);
    expect(app.texts()).toContain("log:ready");

    // End IME composition, set trimmed test content, and confirm -> dispatches trimmed value & releases keymap
    await app.compose("id:edit-test-input", "");
    await app.clear("id:edit-test-input");
    await app.type("id:edit-test-input", "  更新后的问题  ");
    await app.press("id:edit-test-confirm");
    await app.waitUntil(() => !app.shows("id:edit-test"));
    expect(app.texts()).toContain("log:edit:confirm:更新后的问题");
    await app.waitUntil(() => app.texts().includes("keybinds:0"));

    // Re-open -> busy mode ignores Esc -> unbusy -> Esc cancels cleanly with 0 keymap leaks
    await app.press("id:harness-open-edit");
    await app.waitFor("id:edit-test");
    await app.waitUntil(() => app.texts().includes("keybinds:1"));

    await app.press("id:harness-toggle-busy");
    await app.keyboard.press("escape");
    expect(app.shows("id:edit-test")).toBe(true);

    await app.press("id:harness-toggle-busy");
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.shows("id:edit-test"));
    expect(app.texts()).toContain("log:edit:cancel");
    await app.waitUntil(() => app.texts().includes("keybinds:0"));
  });

  test("StreamStatusStrip renders all 4 stages with tabular elapsed times and inspector callback", async () => {
    const app = await open("./ChatSurfaceUiTestHarness.tsx", ZH_VIEWPORT);
    await app.waitFor("id:stream-test");

    expect(app.texts()).toContain("思考中");
    expect(app.texts()).toContain("4.5s");
    expect(app.texts()).toContain("检查器");

    await app.press("id:stream-test-inspector");
    await app.waitUntil(() => app.texts().includes("log:inspector:open"));

    await app.press("id:harness-stage-tooling");
    await app.waitUntil(() => app.texts().includes("调用 workspace.read_file"));
    expect(app.texts()).toContain("1m 05s");
    expect(app.texts()).toContain("排队 2");

    await app.press("id:harness-stage-responding");
    await app.waitUntil(() => app.texts().includes("生成回复中"));
    expect(app.texts()).toContain("12s");
    expect(app.shows("id:stream-test-queued")).toBe(false);

    await app.press("id:harness-stage-queued");
    await app.waitUntil(() => app.texts().includes("排队等待 · 3 条"));
    expect(app.shows("id:stream-test-elapsed")).toBe(false);
  });

  test("ThreadSearchHitList differentiates title and message hits, handles loading/empty, and jumps on click", async () => {
    const app = await open("./ChatSurfaceUiTestHarness.tsx", ZH_VIEWPORT);
    await app.waitFor("id:hits-test");

    expect(app.texts()).toContain("共 2 条匹配");
    expect(app.texts()).toContain("标题");
    expect(app.texts()).toContain("消息");
    expect(app.shows("id:hits-test-snippet-hit-title")).toBe(false);
    expect(app.shows("id:hits-test-snippet-hit-msg")).toBe(true);
    expect(app.texts()).toContain("建议将架构迁移拆分为可独立验证的小切片");

    await app.press("id:hits-test-hit-hit-msg");
    await app.waitUntil(() => app.texts().includes("log:hit:conv-2:message"));

    await app.press("id:harness-search-loading");
    await app.waitFor("id:hits-test-loading");
    expect(app.texts()).toContain("正在搜索…");

    await app.press("id:harness-search-empty");
    await app.waitFor("id:hits-test-empty");
    expect(app.texts()).toContain("未找到与「不存在关键词」相关的结果");

    await app.press("id:harness-search-reset");
    await app.waitFor("id:hits-test-hit-hit-title");
  });

  test("renders English copy cleanly when locale is en-US", async () => {
    const app = await open("./ChatSurfaceUiTestHarness.tsx", EN_VIEWPORT);
    await app.waitFor("id:stream-test");

    expect(app.texts()).toContain("Thinking");
    expect(app.texts()).toContain("Inspector");
    expect(app.texts()).toContain("2 matches");
    expect(app.texts()).toContain("Title");
    expect(app.texts()).toContain("Message");

    await app.press("id:harness-open-edit");
    await app.waitFor("id:edit-test");
    expect(app.texts()).toContain("Cancel");
    expect(app.texts()).toContain("Save & resend");
  });
});
