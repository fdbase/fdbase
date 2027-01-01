/**
 * Unit & interaction verification for Wave C Unified Composer polish
 * (ZC-06, ZC-07, ZC-12, ZC-15, ZC-16, ZC-25):
 * - Draft persistence per `draftKey`, 30-entry prompt history (`↑`/`↓` + `stashedDraft`),
 *   5-layer `EscapeDismissStack` composer arbitration, and auto-focus policy
 * - CJK no-space `@` trigger (email-safe), multi-source workspace ref grouping & Git priority,
 *   rich paste routing (`tooLarge`, HTML table plain-text preference, >=15 KiB text-to-chip,
 *   `.ts` MIME fix), native `onFileDrop` classification, pure-attachment submit & error lock
 * - Leading `/` & Chinese `、` alias Slash + Space Skills cross-group ranking & dispatch
 * - Context window segmented breakdown & cache-hit logic
 * - Execution permission mode safe cycling (`plan`/`ask`/`guarded`/`auto`)
 * - Model pin/recent persistence & English-locale zero-CJK verification
 */
import { describe, expect, test } from "nsh/test";
import { setLocalePreference } from "../../lib/i18n";
import {
  clearEscapeLayersForTest,
  dispatchEscape,
  ESCAPE_PRIORITY,
  registerEscapeLayer,
} from "../../lib/shortcuts";
import {
  applyWorkspaceRefSelection,
  dispatchBuiltinSlashCommand,
  extractMentionTriggerAtCaret,
  extractSlashTrigger,
  filterAndSortWorkspaceRefs,
  filterSlashCommandsAndSkills,
  getBuiltinSlashCommands,
  groupWorkspaceRefs,
  normalizeLeadingSlashAlias,
  type SlashCommandItem,
  workspaceRefGroupLabel,
  type WorkspaceRefItem,
} from "./chatWorkspaceRefs";
import {
  canSubmitComposerPayload,
  classifyFileDropEvent,
  classifyPasteEvent,
  type ComposerAttachment,
  createFileDragCounter,
  LARGE_PASTE_TEXT_THRESHOLD_BYTES,
  MAX_CHAT_ATTACHMENTS,
  mergeAttachments,
  normalizeAttachmentMime,
  utf8ByteLength,
} from "./composerAttachments";
import {
  bindComposerEscapeLayers,
  clearComposerDraft,
  clearComposerDraftStoreForTest,
  composerLocaleText,
  getCachedComposerDraft,
  isCaretOnFirstLine,
  isCaretOnLastLine,
  loadComposerDraft,
  MAX_PROMPT_HISTORY,
  navigatePromptHistory,
  pushPromptHistory,
  recordRecentModelId,
  recordSentPrompt,
  resolveComposerAutoFocus,
  saveComposerDraftNow,
  togglePinnedModelId,
} from "./composerDraftStore";
import { computeContextSegments } from "./ContextUsagePopover";
import {
  cycleSafePermissionMode,
  EXECUTION_PERMISSION_MODES,
  getPermissionModeShortLabel,
} from "./ModeSwitchPopover";

const CJK_RE = /[\u4e00-\u9fff]/;

describe("ZC-06: Draft persistence, prompt history recall & EscapeDismissStack", () => {
  test("persists isolated drafts per draftKey and clears cleanly", async () => {
    clearComposerDraftStoreForTest();
    await saveComposerDraftNow("chat:conv-1", "草稿一：排查网关超时");
    await saveComposerDraftNow("chat:conv-2", "Draft two: refactor composer");

    expect(getCachedComposerDraft("chat:conv-1")).toBe("草稿一：排查网关超时");
    expect(await loadComposerDraft("chat:conv-2")).toBe("Draft two: refactor composer");

    await clearComposerDraft("chat:conv-1");
    expect(getCachedComposerDraft("chat:conv-1")).toBe("");
    expect(getCachedComposerDraft("chat:conv-2")).toBe("Draft two: refactor composer");
  });

  test("dedupes adjacent prompt history, caps at 30, and restores stashed draft on Down", async () => {
    clearComposerDraftStoreForTest();
    let hist: string[] = [];
    for (let i = 1; i <= 35; i += 1) {
      hist = pushPromptHistory(hist, `prompt-${i}`);
    }
    expect(hist.length).toBe(MAX_PROMPT_HISTORY);
    expect(hist[0]).toBe("prompt-6");
    expect(hist[hist.length - 1]).toBe("prompt-35");

    // Adjacent duplicate ignored
    hist = pushPromptHistory(hist, "prompt-35");
    expect(hist.length).toBe(MAX_PROMPT_HISTORY);

    // Record persisted history and navigate Up -> Up -> Down -> Down (restores draft)
    const recorded = await recordSentPrompt("first msg", "test-scope");
    const recorded2 = await recordSentPrompt("second msg", "test-scope");
    expect(recorded).toEqual(["first msg"]);
    expect(recorded2).toEqual(["first msg", "second msg"]);

    const step1 = navigatePromptHistory(
      { history: recorded2, cursor: -1, stashedDraft: "", currentText: "wip draft" },
      "up",
    );
    expect(step1).toEqual({
      nextText: "second msg",
      cursor: 1,
      stashedDraft: "wip draft",
      changed: true,
    });

    const step2 = navigatePromptHistory(
      {
        history: recorded2,
        cursor: step1.cursor,
        stashedDraft: step1.stashedDraft,
        currentText: step1.nextText,
      },
      "up",
    );
    expect(step2.nextText).toBe("first msg");
    expect(step2.cursor).toBe(0);

    const step3 = navigatePromptHistory(
      {
        history: recorded2,
        cursor: step2.cursor,
        stashedDraft: step2.stashedDraft,
        currentText: step2.nextText,
      },
      "down",
    );
    expect(step3.nextText).toBe("second msg");

    const step4 = navigatePromptHistory(
      {
        history: recorded2,
        cursor: step3.cursor,
        stashedDraft: step3.stashedDraft,
        currentText: step3.nextText,
      },
      "down",
    );
    expect(step4.nextText).toBe("wip draft");
    expect(step4.cursor).toBe(-1);

    // First-line / last-line caret checks
    expect(isCaretOnFirstLine("line1\nline2", 3, 3)).toBe(true);
    expect(isCaretOnFirstLine("line1\nline2", 7, 7)).toBe(false);
    expect(isCaretOnFirstLine("line1\nline2", 0, 3)).toBe(false); // non-collapsed selection
    expect(isCaretOnLastLine("line1\nline2", 8, 8)).toBe(true);
    expect(isCaretOnLastLine("line1\nline2", 2, 2)).toBe(false);
  });

  test("EscapeDismissStack consumes strictly one layer per press: Popover -> InlineEdit -> StreamAbort", () => {
    clearEscapeLayersForTest();
    let popoverOpen = true;
    let editing = true;
    let streaming = true;
    const events: string[] = [];

    const unreg = bindComposerEscapeLayers({
      register: registerEscapeLayer,
      priorities: ESCAPE_PRIORITY,
      closePopovers: () => {
        if (!popoverOpen) return false;
        popoverOpen = false;
        events.push("popover");
        return true;
      },
      cancelInlineEdit: () => {
        if (!editing) return false;
        editing = false;
        events.push("edit");
        return true;
      },
      abortStream: () => {
        if (!streaming) return false;
        streaming = false;
        events.push("abort");
        return true;
      },
    });

    expect(dispatchEscape()).toBe(true);
    expect(events).toEqual(["popover"]);
    expect(editing).toBe(true);
    expect(streaming).toBe(true);

    expect(dispatchEscape()).toBe(true);
    expect(events).toEqual(["popover", "edit"]);
    expect(streaming).toBe(true);

    expect(dispatchEscape()).toBe(true);
    expect(events).toEqual(["popover", "edit", "abort"]);

    expect(dispatchEscape()).toBe(false);
    unreg();
  });

  test("resolves three-state auto-focus policy accurately", () => {
    expect(resolveComposerAutoFocus({})).toBe("focus-now");
    expect(resolveComposerAutoFocus({ hasOpenPopover: true })).toBe("defer");
    expect(resolveComposerAutoFocus({ hasOpenDialog: true })).toBe("skip");
    expect(resolveComposerAutoFocus({ focusInsideOtherEditable: true })).toBe("skip");
  });
});

describe("ZC-07: CJK no-space @ trigger, multi-source refs, paste & file drop", () => {
  test("triggers @ directly after Chinese characters while blocking emails", () => {
    expect(extractMentionTriggerAtCaret("请总结@周报")).toEqual({
      query: "周报",
      start: 3,
      end: 6,
    });
    expect(extractMentionTriggerAtCaret("请看@ZCodeComposer.tsx")).toEqual({
      query: "ZCodeComposer.tsx",
      start: 2,
      end: 20,
    });
    expect(extractMentionTriggerAtCaret("@dev")).toEqual({
      query: "dev",
      start: 0,
      end: 4,
    });

    // Emails must NOT trigger
    expect(extractMentionTriggerAtCaret("alice@example.com")).toBeNull();
    expect(extractMentionTriggerAtCaret("联系a@b.com")).toBeNull();
    expect(extractMentionTriggerAtCaret("发到@gmail.com")).toBeNull();
  });

  test("prioritizes dirty local files and splits bots inline vs heavy refs into chips", () => {
    const refs: WorkspaceRefItem[] = [
      { id: "p1", group: "page", label: "周报汇总", uri: "fdb://page/p1" },
      { id: "f1", group: "local_file", label: "clean.ts", uri: "file://src/clean.ts" },
      {
        id: "f2",
        group: "local_file",
        label: "dirty.ts",
        uri: "file://src/dirty.ts",
        gitDirty: true,
      },
      { id: "b1", group: "bot", label: "@dev-buddy", slug: "dev-buddy", uri: "bot:dev-buddy" },
    ];

    const sorted = filterAndSortWorkspaceRefs(refs, "");
    expect(sorted[0]?.id).toBe("f2");
    const grouped = groupWorkspaceRefs(sorted);
    expect(grouped.map((g) => g.group)).toEqual(["local_file", "bot", "page"]);

    // Selecting bot keeps inline `@slug `
    const botTrigger = extractMentionTriggerAtCaret("请帮看@dev");
    const botRes = applyWorkspaceRefSelection({
      text: "请帮看@dev",
      trigger: botTrigger,
      item: refs[3],
      existingRefs: [],
      appendBotToken: (cur, slug) => `${cur} @${slug} `,
    });
    expect(botRes.nextText).toBe("请帮看@dev-buddy ");
    expect(botRes.nextRefs).toEqual([]);

    // Selecting page removes `@query` and promotes to ContextRefChips
    const pageTrigger = extractMentionTriggerAtCaret("请总结@周报");
    const pageRes = applyWorkspaceRefSelection({
      text: "请总结@周报",
      trigger: pageTrigger,
      item: refs[0],
      existingRefs: [],
      appendBotToken: (cur, slug) => `${cur} @${slug} `,
    });
    expect(pageRes.nextText).toBe("请总结");
    expect(pageRes.nextRefs.map((r) => r.uri)).toEqual(["fdb://page/p1"]);
  });

  test("normalizes .ts MIME, prefers plain text for HTML tables, converts >=15KiB text to chip, and blocks bad attachments", () => {
    expect(normalizeAttachmentMime("index.ts", "video/mp2t")).toBe("text/typescript");
    expect(normalizeAttachmentMime("App.tsx", "")).toBe("text/typescript");

    // Spreadsheet HTML table with image + plain text -> prefers plain text, ignores bitmap
    const fakePng = { name: "sheet.png", type: "image/png", size: 4096 } as unknown as File;
    const tablePaste = classifyPasteEvent(
      {
        text: "ColA\tColB\n1\t2",
        html: "<table><tr><td>ColA</td><td>ColB</td></tr></table>",
        files: [fakePng],
        tooLarge: [{ name: "huge.mov", type: "video/quicktime", size: 50 * 1024 * 1024 }],
        uris: [],
      },
      0,
    );
    expect(tablePaste.preferredPlainTextForTable).toBe(true);
    expect(tablePaste.attachments.length).toBe(0);
    expect(tablePaste.warnings.length).toBe(1);

    // >= 15 KiB text -> clipboard-text attachment chip
    const bigText = "A".repeat(LARGE_PASTE_TEXT_THRESHOLD_BYTES + 128);
    expect(utf8ByteLength(bigText)).toBeGreaterThan(LARGE_PASTE_TEXT_THRESHOLD_BYTES);
    const largePaste = classifyPasteEvent(
      { text: bigText, html: "", files: [], tooLarge: [], uris: [] },
      0,
    );
    expect(largePaste.convertedLargeText).toBe(true);
    expect(largePaste.attachments.length).toBe(1);
    expect(largePaste.attachments[0]?.kind).toBe("clipboard-text");
    expect(largePaste.attachments[0]?.textContent).toBe(bigText);

    // File drop classification: file, directory (relative to repoRoot), web link, and max cap
    const drop = classifyFileDropEvent(
      {
        uris: ["file:///repo/src/app.ts", "file:///repo/packages/ui/"],
        mimeTypes: ["video/mp2t", "inode/directory"],
        files: [],
        links: ["https://fdbase.dev/docs"],
      },
      0,
      { repoRoot: "/repo" },
    );
    expect(drop.attachments.map((a) => a.kind)).toEqual(["file", "directory", "link"]);
    expect(drop.attachments[0]?.mimeType).toBe("text/typescript");
    expect(drop.directoryPaths).toEqual(["packages/ui"]);

    // Pure attachment submit allowed when ready, blocked when uploading/error
    const readyAtt: ComposerAttachment = {
      id: "a1",
      name: "spec.md",
      kind: "file",
      status: "ready",
    };
    const errorAtt: ComposerAttachment = {
      id: "a2",
      name: "broken.png",
      kind: "image",
      status: "error",
    };
    expect(canSubmitComposerPayload("", [readyAtt])).toBe(true);
    expect(canSubmitComposerPayload("hello", [readyAtt, errorAtt])).toBe(false);
    expect(canSubmitComposerPayload("", [])).toBe(false);

    // Max attachment cap
    const many: ComposerAttachment[] = Array.from({ length: 12 }, (_, i) => ({
      id: `m-${i}`,
      name: `f-${i}.txt`,
      kind: "file",
      uri: `file:///f-${i}.txt`,
      status: "ready",
    }));
    const merged = mergeAttachments([], many, MAX_CHAT_ATTACHMENTS);
    expect(merged.next.length).toBe(MAX_CHAT_ATTACHMENTS);
    expect(merged.droppedCount).toBe(2);

    // Single-owner drag counter
    const counter = createFileDragCounter();
    expect(counter.enter()).toBe(true);
    expect(counter.enter()).toBe(true);
    expect(counter.leave()).toBe(true);
    expect(counter.leave()).toBe(false);
  });
});

describe("ZC-12 / ZC-15 / ZC-16 / ZC-25: Modes, Model prefs, Slash, Context & i18n", () => {
  test("permission modes cover all 4 levels and safe cycling never skips Auto confirmation", () => {
    expect(EXECUTION_PERMISSION_MODES).toEqual(["plan", "ask", "guarded", "auto"]);
    expect(getPermissionModeShortLabel("plan")).toBe("Plan");
    expect(cycleSafePermissionMode("plan")).toBe("ask");
    expect(cycleSafePermissionMode("ask")).toBe("guarded");
    expect(cycleSafePermissionMode("guarded")).toBe("plan");
    expect(cycleSafePermissionMode("auto")).toBe("guarded");
  });

  test("persists pinned favorite models and recent models cleanly", async () => {
    clearComposerDraftStoreForTest();
    expect(await togglePinnedModelId("claude-sonnet-4-5")).toEqual(["claude-sonnet-4-5"]);
    expect(await togglePinnedModelId("gpt-5")).toEqual(["gpt-5", "claude-sonnet-4-5"]);
    expect(await togglePinnedModelId("claude-sonnet-4-5")).toEqual(["gpt-5"]);

    expect(await recordRecentModelId("gpt-5")).toEqual(["gpt-5"]);
    expect(await recordRecentModelId("claude-sonnet-4-5")).toEqual([
      "claude-sonnet-4-5",
      "gpt-5",
    ]);
    expect(await recordRecentModelId("gpt-5")).toEqual(["gpt-5", "claude-sonnet-4-5"]);
  });

  test("normalizes leading Chinese `、` alias to `/`, ignores file paths, and ranks commands + skills", () => {
    expect(normalizeLeadingSlashAlias("、compact", false)).toBe("/compact");
    expect(normalizeLeadingSlashAlias("、compact", true)).toBe("、compact");

    expect(extractSlashTrigger("/comp")).toEqual({ query: "comp", rawPrefix: "/" });
    expect(extractSlashTrigger("、plan")).toEqual({ query: "plan", rawPrefix: "、" });
    expect(extractSlashTrigger("/Users/chendahuang/doc.md")).toBeNull();
    expect(extractSlashTrigger("hello /compact")).toBeNull();

    const skills: SlashCommandItem[] = [
      {
        id: "skill-release",
        command: "/release-notes",
        label: "/release-notes",
        description: "Draft structured release changelog",
        group: "skill",
        skillSlug: "release-notes",
      },
    ];
    const res = filterSlashCommandsAndSkills(getBuiltinSlashCommands(), skills, "release");
    expect(res.commands.length).toBe(0);
    expect(res.skills.length).toBe(1);
    expect(res.bestMatchIndex).toBe(0);

    const called: string[] = [];
    expect(
      dispatchBuiltinSlashCommand("/compact", {
        onCompactContext: () => called.push("compact"),
      }),
    ).toBe(true);
    expect(
      dispatchBuiltinSlashCommand("/plan", {
        onPermissionModeChange: (m) => called.push(`mode:${m}`),
      }),
    ).toBe(true);
    expect(
      dispatchBuiltinSlashCommand("/models", {
        onOpenModelPicker: () => called.push("models"),
      }),
    ).toBe(false);
    expect(called).toEqual(["compact", "mode:plan", "models"]);
  });

  test("computes normalized context window segments and enforces zero CJK in English locale", () => {
    const segs = computeContextSegments(120_000, 200_000, {
      systemTokens: 20_000,
      historyTokens: 70_000,
      toolsTokens: 30_000,
    });
    expect(segs.map((s) => s.pct)).toEqual([10, 35, 15, 40]);

    const est = computeContextSegments(100_000, 200_000);
    const totalPct = est.reduce((acc, s) => acc + s.pct, 0);
    expect(totalPct).toBe(100);

    // Zero CJK leakage in English mode
    setLocalePreference("en", false);
    try {
      const enStrings = [
        workspaceRefGroupLabel("local_file"),
        workspaceRefGroupLabel("bot"),
        workspaceRefGroupLabel("page"),
        workspaceRefGroupLabel("table"),
        workspaceRefGroupLabel("file"),
        composerLocaleText("暂停队列", "Pause"),
        ...computeContextSegments(50_000, 200_000).map((s) => s.label),
        ...getBuiltinSlashCommands().flatMap((c) => [c.label, c.description]),
      ];
      for (const s of enStrings) {
        expect(CJK_RE.test(s)).toBe(false);
      }
    } finally {
      setLocalePreference("zh-CN", false);
    }
  });
});
