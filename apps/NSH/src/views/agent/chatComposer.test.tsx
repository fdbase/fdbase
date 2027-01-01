/**
 * Unit & headless UI tests for `SlashCommandPopover` and upgraded `ZCodeComposer`:
 * - `/` Slash command filtering, keyboard navigation (↑/↓/Enter/Esc), click trigger, 0-leak keymap
 * - Grouped `@mention` popover (Bots + Workspace resources) and `insertText` priority
 * - Attachment chips (`FileTypeIcon` + `tabular-nums` size + uploading + removal) & attach trigger
 * - Chinese IME composition guards (suppresses Slash popup, submit, and empty-input `↑`)
 * - Per-conversation `draftKey` switching & draft value synchronization
 * - Empty-input `↑` `onEditLastUserMessage` & `streamingStageLabel` restrained display
 */
import { describe, expect, open, test } from "nsh/test";
import type { ComposerSlashCommand } from "./SlashCommandPopover";
import {
  extractComposerMentionQuery,
  extractComposerSlashQuery,
  filterComposerSlashCommands,
  formatAttachmentSize,
  insertMentionOption,
  matchSlashSubmission,
  resolveAttachmentIconName,
} from "./ZCodeComposer";

const DESKTOP_VIEWPORT = {
  width: 1120,
  height: 760,
  locale: "zh-Hans-CN" as const,
};

const UNIT_SLASH_COMMANDS: ComposerSlashCommand[] = [
  {
    id: "new",
    command: "/new",
    title: "新建对话",
    description: "开启新的上下文会话",
    icon: "plus",
  },
  {
    id: "compact",
    command: "/compact",
    title: "压缩上下文",
    description: "总结历史消息并释放窗口",
    icon: "layers",
  },
  {
    id: "search",
    command: "/search",
    title: "检索会话",
    description: "按关键词查找历史消息",
    icon: "search",
  },
];

describe("ZCodeComposer pure helpers", () => {
  test("formats attachment byte sizes and maps kind fallbacks to FileTypeIcon names", () => {
    expect(formatAttachmentSize(undefined)).toBe("");
    expect(formatAttachmentSize(-5)).toBe("");
    expect(formatAttachmentSize(512)).toBe("512 B");
    expect(formatAttachmentSize(2560)).toBe("2.5 KB");
    expect(formatAttachmentSize(24 * 1024)).toBe("24 KB");
    expect(formatAttachmentSize(Math.round(1.5 * 1024 * 1024))).toBe("1.5 MB");

    expect(resolveAttachmentIconName({ id: "1", name: "main.rs", kind: "code" })).toBe("main.rs");
    expect(resolveAttachmentIconName({ id: "2", name: "Clip", kind: "image" })).toBe(
      "attachment.png",
    );
    expect(resolveAttachmentIconName({ id: "3", name: "Report", kind: "pdf" })).toBe(
      "attachment.pdf",
    );
    expect(resolveAttachmentIconName({ id: "4", name: "Snippet", kind: "code" })).toBe(
      "attachment.ts",
    );
  });

  test("extracts and filters slash queries and matches slash submissions with args", () => {
    expect(extractComposerSlashQuery("")).toBeNull();
    expect(extractComposerSlashQuery("hello /compact")).toBeNull();
    expect(extractComposerSlashQuery("/")).toBe("");
    expect(extractComposerSlashQuery("/com")).toBe("com");
    expect(extractComposerSlashQuery("/search foo")).toBeNull();
    expect(extractComposerSlashQuery("/new\nline2")).toBeNull();

    expect(filterComposerSlashCommands(UNIT_SLASH_COMMANDS, "").length).toBe(3);
    expect(filterComposerSlashCommands(UNIT_SLASH_COMMANDS, "com").map((c) => c.id)).toEqual([
      "compact",
    ]);
    expect(filterComposerSlashCommands(UNIT_SLASH_COMMANDS, "历史").map((c) => c.id)).toEqual([
      "compact",
      "search",
    ]);

    const sub = matchSlashSubmission("/search release notes", UNIT_SLASH_COMMANDS);
    expect(sub?.command.id).toBe("search");
    expect(sub?.args).toBe("release notes");
    expect(matchSlashSubmission("/unknown test", UNIT_SLASH_COMMANDS)).toBeNull();
  });

  test("extracts ASCII/CJK @mention queries and prioritizes insertText on selection", () => {
    expect(extractComposerMentionQuery("hello @arch")).toBe("arch");
    expect(extractComposerMentionQuery("查看 @架构")).toBe("架构");
    expect(extractComposerMentionQuery("user@example.com")).toBeNull();

    const wsOpt = {
      slug: "arch-doc",
      label: "系统架构说明",
      group: "workspace" as const,
      resourceKind: "page" as const,
      insertText: "fdb://page/pg-arch",
      testID: "m-ws-1",
    };
    expect(insertMentionOption("参考 @架构", wsOpt, true)).toBe("参考 fdb://page/pg-arch ");
    expect(insertMentionOption("参考", wsOpt, false)).toBe("参考 fdb://page/pg-arch ");

    const botOpt = {
      slug: "architect",
      label: "架构师助手",
      group: "bot" as const,
      testID: "m-bot-1",
    };
    expect(insertMentionOption("请 @ar", botOpt, true)).toBe("请 @architect ");
  });
});

describe("ZCodeComposer & SlashCommandPopover headless UI", () => {
  test("filters and executes Slash commands via keyboard (↑/↓/Enter/Esc) and click with 0 keymap leaks", async () => {
    const app = await open("./ChatComposerTestHarness.tsx", DESKTOP_VIEWPORT);
    await app.waitFor("id:composer-harness");
    // 1 shared EscapeDismissStack root listener (0 leaked composer-local escape bindings)
    expect(app.texts()).toContain("keybinds:1");

    // Clear initial draft and open Slash popover with `/` (adds down/up/enter = 1 + 3 = 4)
    await app.clear("id:cmp-composer-input");
    await app.type("id:cmp-composer-input", "/");
    await app.waitFor("id:cmp-slash-picker");
    await app.waitUntil(() => app.texts().includes("keybinds:4"));
    expect(app.shows("id:cmp-slash-opt-new")).toBe(true);
    expect(app.shows("id:cmp-slash-opt-compact")).toBe(true);
    expect(app.shows("id:cmp-slash-opt-search")).toBe(true);

    // Move activeIndex with ↓ and execute with Enter -> executes `/compact` and cleans keybinds
    await app.keyboard.press("down");
    await app.keyboard.press("enter");
    await app.waitUntil(() => app.texts().includes("log:slash:compact:"));
    expect(app.shows("id:cmp-slash-picker")).toBe(false);
    expect(app.value("id:cmp-composer-input")).toBe("");
    await app.waitUntil(() => app.texts().includes("keybinds:1"));

    // Filter with `/sea` and trigger via click
    await app.type("id:cmp-composer-input", "/sea");
    await app.waitFor("id:cmp-slash-picker");
    expect(app.shows("id:cmp-slash-opt-search")).toBe(true);
    expect(app.shows("id:cmp-slash-opt-new")).toBe(false);
    await app.press("id:cmp-slash-opt-search");
    await app.waitUntil(() => app.texts().includes("log:slash:search:"));
    expect(app.shows("id:cmp-slash-picker")).toBe(false);
    await app.waitUntil(() => app.texts().includes("keybinds:1"));

    // Esc closes Slash popover via EscapeDismissStack cleanly with 0 leaked keybinds
    await app.type("id:cmp-composer-input", "/");
    await app.waitFor("id:cmp-slash-picker");
    await app.waitUntil(() => app.texts().includes("keybinds:4"));
    await app.keyboard.press("escape");
    expect(app.shows("id:cmp-slash-picker")).toBe(false);
    await app.waitUntil(() => app.texts().includes("keybinds:1"));
  });

  test("renders grouped @mention (Bots + Workspace resources) and inserts insertText", async () => {
    const app = await open("./ChatComposerTestHarness.tsx", DESKTOP_VIEWPORT);
    await app.waitFor("id:composer-harness");
    await app.clear("id:cmp-composer-input");

    await app.press("id:cmp-mention-trigger");
    await app.waitFor("id:cmp-mention-picker");
    await app.waitFor("id:cmp-mention-group-bot");
    await app.waitFor("id:cmp-mention-group-workspace");
    expect(app.texts()).toContain("AI 同事");
    expect(app.texts()).toContain("工作区资源");
    await app.waitUntil(() => app.texts().includes("keybinds:4"));

    // Picking a workspace page prioritizes `insertText` (`fdb://page/pg-arch`)
    await app.press("id:mention-ws-page-1");
    expect(app.shows("id:cmp-mention-picker")).toBe(false);
    expect(app.value("id:cmp-composer-input")).toBe("fdb://page/pg-arch ");
    await app.waitUntil(() => app.texts().includes("keybinds:1"));

    // Typing `@台账` filters workspace table and Enter inserts `fdb://table/tb-kpi`
    await app.type("id:cmp-composer-input", "@台账");
    await app.waitFor("id:cmp-mention-picker");
    expect(app.shows("id:mention-ws-table-1")).toBe(true);
    expect(app.shows("id:mention-bot-architect")).toBe(false);
    await app.keyboard.press("enter");
    expect(app.shows("id:cmp-mention-picker")).toBe(false);
    expect(app.value("id:cmp-composer-input")).toBe("fdb://page/pg-arch fdb://table/tb-kpi ");
    await app.waitUntil(() => app.texts().includes("keybinds:1"));
  });

  test("renders attachment chips with tabular-nums sizes, uploading state, removal, and attach trigger", async () => {
    const app = await open("./ChatComposerTestHarness.tsx", DESKTOP_VIEWPORT);
    await app.waitFor("id:cmp-attachments-strip");
    await app.waitFor("id:cmp-attachment-att-img");
    await app.waitFor("id:cmp-attachment-att-pdf");
    await app.waitFor("id:cmp-attachment-att-code");

    const screenText = app.texts().join(" ");
    expect(screenText).toContain("design.png");
    expect(screenText).toContain("24 KB");
    expect(screenText).toContain("spec.pdf");
    expect(screenText).toContain("1.5 MB");
    expect(screenText).toContain("上传中…");
    expect(screenText).toContain("main.rs");
    expect(screenText).toContain("512 B");

    // Left toolbar restrained paperclip trigger invokes `onPickAttachment`
    await app.press("id:cmp-attach-btn");
    await app.waitUntil(() => app.texts().includes("pickAttach:1"));

    // Removing uploading PDF chip removes it cleanly
    await app.press("id:cmp-attachment-remove-att-pdf");
    await app.waitUntil(() => app.texts().includes("log:removeAttachment:att-pdf"));
    expect(app.shows("id:cmp-attachment-att-pdf")).toBe(false);
    expect(app.shows("id:cmp-attachment-att-img")).toBe(true);
  });

  test("guards Chinese IME composition across Slash popup, submit, and empty-input ↑", async () => {
    const app = await open("./ChatComposerTestHarness.tsx", DESKTOP_VIEWPORT);
    await app.waitFor("id:composer-harness");

    // Switch to empty thread-c and enable empty-input ↑ edit-last callback
    await app.press("id:harness-thread-c");
    await app.press("id:harness-toggle-edit-last");
    expect(app.value("id:cmp-composer-input")).toBe("");

    // Start Chinese IME composition on empty input -> ↑ binding stays off & submit must NOT trigger
    await app.compose("id:cmp-composer-input", "nihao");
    await app.waitUntil(() => app.texts().includes("keybinds:1"));
    await app.keyboard.press("up");
    await app.submit("id:cmp-composer-input");
    expect(app.texts()).toContain("editLast:0");
    expect(app.texts()).toContain("sent:0");

    // End IME composition and clear committed preedit text -> focused empty input binds ↑ (keybinds:2)
    await app.compose("id:cmp-composer-input", "");
    await app.clear("id:cmp-composer-input");
    await app.waitUntil(() => app.texts().includes("keybinds:2"));
    await app.keyboard.press("up");
    await app.waitUntil(() => app.texts().includes("editLast:1"));

    // Typing `/` shows Slash popover; entering IME composition hides it immediately
    await app.type("id:cmp-composer-input", "/");
    await app.waitFor("id:cmp-slash-picker");
    await app.compose("id:cmp-composer-input", "ce");
    expect(app.shows("id:cmp-slash-picker")).toBe(false);
    await app.compose("id:cmp-composer-input", "");
    await app.waitFor("id:cmp-slash-picker");

    // When input is non-empty, ↑ does not trigger `onEditLastUserMessage` and keybinds return to baseline 1
    await app.keyboard.press("escape");
    await app.clear("id:cmp-composer-input");
    await app.type("id:cmp-composer-input", "已有正文");
    await app.waitUntil(() => app.texts().includes("keybinds:1"));
    await app.keyboard.press("up");
    expect(app.texts()).toContain("editLast:1");

    // Move focus to another input and verify keybinds return to baseline 1 (shared Escape stack only)
    await app.type("id:harness-other-input", "x");
    await app.waitUntil(() => app.texts().includes("keybinds:1"));
  });

  test("synchronizes per-conversation drafts on draftKey switch and renders restrained streamingStageLabel", async () => {
    const app = await open("./ChatComposerTestHarness.tsx", DESKTOP_VIEWPORT);
    await app.waitFor("id:composer-harness");

    // Starts on thread-a with its initial draft
    expect(app.value("id:cmp-composer-input")).toBe("草稿 A 初始");
    await app.type("id:cmp-composer-input", " 补充");
    expect(app.value("id:cmp-composer-input")).toBe("草稿 A 初始 补充");

    // Switch to thread-b -> syncs thread-b draft
    await app.press("id:harness-thread-b");
    await app.waitUntil(() => app.value("id:cmp-composer-input") === "线程 B 草稿");
    await app.type("id:cmp-composer-input", "!");
    expect(app.value("id:cmp-composer-input")).toBe("线程 B 草稿!");

    // Switch back to thread-a -> restores updated thread-a draft
    await app.press("id:harness-thread-a");
    await app.waitUntil(() => app.value("id:cmp-composer-input") === "草稿 A 初始 补充");

    // Switch to thread-c -> empty draft
    await app.press("id:harness-thread-c");
    await app.waitUntil(() => app.value("id:cmp-composer-input") === "");

    // Streaming stage label renders cleanly as single-line text when active
    expect(app.shows("id:cmp-streaming-stage")).toBe(false);
    await app.press("id:harness-toggle-streaming");
    await app.waitFor("id:cmp-streaming-stage");
    expect(app.texts()).toContain("正在调用工具 · 2.4s");
  });

  test("narrow viewport (<520px) overflow menu exposes Add attachment and @mention actions", async () => {
    const app = await open("./ChatComposerTestHarness.tsx", {
      width: 480,
      height: 760,
      locale: "zh-Hans-CN",
    });
    await app.waitFor("id:composer-harness");
    await app.waitFor("id:cmp-more-trigger");

    // Open overflow menu and click "添加附件"
    await app.press("id:cmp-more-trigger");
    await app.waitFor("id:cmp-more-attach");
    await app.waitFor("id:cmp-more-mention");
    await app.press("id:cmp-more-attach");
    await app.waitUntil(() => app.texts().includes("pickAttach:1"));

    // Open overflow menu and click "@mention" -> opens grouped mention picker
    await app.clear("id:cmp-composer-input");
    await app.press("id:cmp-more-trigger");
    await app.waitFor("id:cmp-more-mention");
    await app.press("id:cmp-more-mention");
    await app.waitFor("id:cmp-mention-picker");
    await app.press("id:mention-ws-page-1");
    expect(app.value("id:cmp-composer-input")).toBe("fdb://page/pg-arch ");
  });
});
