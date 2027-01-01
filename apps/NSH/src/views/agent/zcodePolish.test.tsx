/**
 * Regression test suite for ZCode Desktop Polish deliverables (`ZC-01`–`ZC-33`):
 * - Scroll-Aware adaptive delta coalescer (`16–20ms` following vs `80ms` scrolled-up + immediate flush)
 * - `resolveStreamScrollFollowState` (48px epsilon + 1200ms upward scroll intent guard)
 * - `chatFileLinks` (`path:line`, `path:line:col`, `path:start-end`, `#L30-L35`, strict `../` block)
 * - `composerDraftStore` (`↑`/`↓` prompt history + `stashedDraft` restore + 3-state auto-focus)
 * - `composerAttachments` (`.ts` -> `text/typescript`, HTML `<table>` plain-text preference, `>=15KB` chip)
 * - `chatWorkspaceRefs` (CJK `@` without space, email blocking, leading `、` -> `/`)
 * - `AskUserQuestionCard` 5-minute auto-continue phase transitions + snooze on first interaction
 * - `conversationFind` partitioned history/tail cache (100% history hit rate) & drift-proof re-anchor
 * - `TurnFileSummaryCard` hash-conflict preflight classification (`safeFiles`/`unsafeFiles`/`ignoredFiles`)
 * - `EscapeDismissStack` 5-layer priority arbitration (innermost-only consumption per Escape press)
 * - `TerminalPane.sanitizeInsertedCommandText` (never appends `\r`/`\n`), `WorktreeAndLimitsPane`
 *   `formatDiskBytes` & `hasRenderableUsageLimit` (ZC-22/ZC-24)
 * - `{ locale: "en", uiFontSize: 16, width: 760 }` narrow layout & toolbar breakpoint regression
 */
import { describe, expect, open, test } from "nsh/test";
import {
  dispatchEscapeDismiss,
  registerEscapeDismiss,
  resetEscapeDismissStackForTest,
} from "../../lib/shortcuts";
import { commandPaletteOpen, quickCaptureOpen, zenMode } from "../../lib/store";
import {
  ASK_USER_AUTO_CONTINUE_FINAL_MINUTE_START_MS,
  ASK_USER_AUTO_CONTINUE_SILENT_MS,
  ASK_USER_AUTO_CONTINUE_TOTAL_MS,
  resolveAutoContinuePhase,
} from "./AskUserQuestionCard";
import {
  extractChatFileLinks,
  formatChatFileLinkLabel,
  isSafeWorkspaceRelPath,
  parseChatFileLink,
} from "./chatFileLinks";
import {
  buildLocalFileMentionCandidates,
  extractAtMentionMatch,
  extractSlashQuery,
  filterGroupedSlashCommands,
  getChatSlashCommands,
  normalizeLeadingSlashAlias,
  skillsToSlashCommands,
} from "./chatWorkspaceRefs";
import {
  evaluateComposerSendReadiness,
  LARGE_PASTE_TEXT_THRESHOLD_BYTES,
  normalizeAttachmentMimeType,
  processComposerPasteEvent,
} from "./composerAttachments";
import {
  createPromptHistoryNavState,
  getPromptHistory,
  pushPromptHistory,
  resetComposerDraftStoreForTest,
  resolveComposerAutoFocus,
  shouldRecallHistoryOnArrow,
  stepPromptHistory,
} from "./composerDraftStore";
import {
  createConversationFindEngine,
  type FindableMessage,
} from "./conversationFind";
import { sanitizeInsertedCommandText } from "./TerminalPane";
import { classifyRewindPreflight, type TurnChangedFile } from "./TurnFileSummaryCard";
import { formatDiskBytes, hasRenderableUsageLimit } from "./WorktreeAndLimitsPane";
import { resolveComposerNarrowTier } from "./ZCodeComposer";
import {
  BOTTOM_ANCHOR_EPSILON_PX,
  createDeltaCoalescer,
  DEFAULT_FOLLOWING_COALESCE_MS,
  resolveStreamScrollFollowState,
  SCROLLED_UP_COALESCE_MS,
} from "./zcodeChatModel";

const waitMs = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

describe("ZC-02: Adaptive Scroll-Aware delta coalescer & scroll follow reconciler", () => {
  test("batches bursts at 16-20ms while following bottom, drops to 80ms scrolled-up, and flushes on return", async () => {
    const flushes: { text: string; thinking: string }[] = [];
    const coalescer = createDeltaCoalescer(
      (chunk) => flushes.push(chunk),
      { followingWindowMs: 16, scrolledUpWindowMs: 80 },
    );

    expect(coalescer.getActiveWindowMs()).toBe(16);
    for (let i = 0; i < 40; i += 1) {
      coalescer.pushText(`c${i},`);
    }
    expect(flushes.length).toBe(0);
    await waitMs(30);
    expect(flushes.length).toBe(1);
    expect(flushes[0].text.startsWith("c0,")).toBe(true);
    expect(flushes[0].text.endsWith("c39,")).toBe(true);

    // User scrolls up away from bottom -> relaxed 80ms batching
    coalescer.setFollowingBottom(false);
    expect(coalescer.getActiveWindowMs()).toBe(SCROLLED_UP_COALESCE_MS);
    coalescer.pushText("off-bottom-1 ");
    coalescer.pushThinking("thought-1 ");
    await waitMs(25);
    expect(flushes.length).toBe(1);
    expect(coalescer.hasPending()).toBe(true);

    // Returning to bottom flushes immediately with zero dropped chars
    coalescer.setFollowingBottom(true);
    expect(flushes.length).toBe(2);
    expect(flushes[1].text).toBe("off-bottom-1 ");
    expect(flushes[1].thinking).toBe("thought-1 ");
    expect(coalescer.hasPending()).toBe(false);

    coalescer.dispose();
  });

  test("defaults to 20ms following / 80ms scrolled-up windows", () => {
    const coalescer = createDeltaCoalescer(() => {});
    expect(coalescer.getActiveWindowMs()).toBe(DEFAULT_FOLLOWING_COALESCE_MS);
    coalescer.setFollowingBottom(false);
    expect(coalescer.getActiveWindowMs()).toBe(SCROLLED_UP_COALESCE_MS);
    coalescer.dispose();
  });

  test("resolveStreamScrollFollowState protects user scroll ownership beyond 48px and during upward intent", () => {
    const anchored = resolveStreamScrollFollowState({
      distanceFromBottomPx: BOTTOM_ANCHOR_EPSILON_PX,
      isUserDragging: false,
      lastUserScrollUpAtMs: null,
      nowMs: 5000,
    });
    expect(anchored.atBottom).toBe(true);
    expect(anchored.shouldAutoFollow).toBe(true);
    expect(anchored.showScrollToBottomPill).toBe(false);

    const scrolledUp = resolveStreamScrollFollowState({
      distanceFromBottomPx: BOTTOM_ANCHOR_EPSILON_PX + 20,
      isUserDragging: false,
      lastUserScrollUpAtMs: null,
      nowMs: 5000,
    });
    expect(scrolledUp.atBottom).toBe(false);
    expect(scrolledUp.shouldAutoFollow).toBe(false);
    expect(scrolledUp.showScrollToBottomPill).toBe(true);

    // Explicit upward scroll intent within 1200ms suppresses auto-follow even near bottom
    const intentRecent = resolveStreamScrollFollowState({
      distanceFromBottomPx: 12,
      isUserDragging: false,
      lastUserScrollUpAtMs: 4500,
      nowMs: 5000,
    });
    expect(intentRecent.intentActive).toBe(true);
    expect(intentRecent.shouldAutoFollow).toBe(false);
  });
});

describe("ZC-19: chatFileLinks parser & traversal security guard", () => {
  test("parses path:line, path:line:col, path:start-end, and #L30-L35 while blocking ../ traversal", () => {
    expect(parseChatFileLink("apps/NSH/src/main.tsx:42")).toEqual({
      raw: "apps/NSH/src/main.tsx:42",
      path: "apps/NSH/src/main.tsx",
      startLine: 42,
    });
    expect(parseChatFileLink("src/lib/native.ts:128:9")).toEqual({
      raw: "src/lib/native.ts:128:9",
      path: "src/lib/native.ts",
      startLine: 128,
      column: 9,
    });
    expect(parseChatFileLink("src/app.rs#L30-L35")).toEqual({
      raw: "src/app.rs#L30-L35",
      path: "src/app.rs",
      startLine: 30,
      endLine: 35,
    });

    const formatted = formatChatFileLinkLabel({
      raw: "src/app.rs#L30-L35",
      path: "src/app.rs",
      startLine: 30,
      endLine: 35,
    });
    expect(formatted).toBe("src/app.rs:30-35");

    // Security guardrails: strictly block traversal, absolute paths, URL schemes, encoded ..
    expect(isSafeWorkspaceRelPath("../etc/passwd")).toBe(false);
    expect(isSafeWorkspaceRelPath("src/../../secret.env")).toBe(false);
    expect(isSafeWorkspaceRelPath("%2e%2e/secret.txt")).toBe(false);
    expect(isSafeWorkspaceRelPath("/etc/hosts")).toBe(false);
    expect(parseChatFileLink("../outside.ts:12")).toBeNull();
    expect(parseChatFileLink("https://example.com/a.ts:10")).toBeNull();

    const extracted = extractChatFileLinks(
      "Inspect `src/lib/native.ts:12` and [diff](src/views/Diff.tsx#L30-L35), ignore ../leak.ts:1.",
    );
    expect(extracted.map((l) => `${l.path}:${l.startLine}-${l.endLine ?? ""}`)).toEqual([
      "src/views/Diff.tsx:30-35",
      "src/lib/native.ts:12-",
    ]);
  });
});

describe("ZC-06: composerDraftStore history, stashedDraft & 3-state auto-focus", () => {
  test("steps up/down through deduplicated prompt history and restores stashedDraft cleanly", () => {
    resetComposerDraftStoreForTest();
    pushPromptHistory("first prompt");
    pushPromptHistory("second prompt");
    pushPromptHistory("first prompt");
    expect(getPromptHistory()).toEqual(["second prompt", "first prompt"]);

    let nav = createPromptHistoryNavState();
    const history = getPromptHistory();

    expect(
      shouldRecallHistoryOnArrow("up", "unsent draft", { start: 0, end: 0 }, nav, history.length),
    ).toBe(true);
    expect(
      shouldRecallHistoryOnArrow("up", "line1\nline2", { start: 8, end: 8 }, nav, history.length),
    ).toBe(false);

    // Step up saves current unsent draft into stashedDraft
    const step1 = stepPromptHistory("up", "unsent draft", history, nav);
    expect(step1.changed).toBe(true);
    expect(step1.nextText).toBe("first prompt");
    expect(step1.nextNav.stashedDraft).toBe("unsent draft");
    nav = step1.nextNav;

    const step2 = stepPromptHistory("up", step1.nextText, history, nav);
    expect(step2.nextText).toBe("second prompt");
    nav = step2.nextNav;

    // Step back down restores newest prompt, then original stashedDraft
    const down1 = stepPromptHistory("down", step2.nextText, history, nav);
    expect(down1.nextText).toBe("first prompt");
    nav = down1.nextNav;

    const down2 = stepPromptHistory("down", down1.nextText, history, nav);
    expect(down2.nextText).toBe("unsent draft");
    expect(down2.nextNav.cursor).toBe(-1);
    expect(down2.nextNav.stashedDraft).toBeNull();

    // 3-state auto-focus decisions
    expect(
      resolveComposerAutoFocus({
        hasBlockingModal: false,
        hasActivePopover: false,
        inputMounted: true,
        windowFocused: true,
      }),
    ).toBe("focus-now");
    expect(
      resolveComposerAutoFocus({
        hasBlockingModal: false,
        hasActivePopover: false,
        inputMounted: false,
        windowFocused: true,
      }),
    ).toBe("defer");
    expect(
      resolveComposerAutoFocus({
        hasBlockingModal: true,
        hasActivePopover: false,
        inputMounted: true,
        windowFocused: true,
      }),
    ).toBe("skip");
  });
});

describe("ZC-07: composerAttachments MIME fix, HTML table paste & >=15KB text chip", () => {
  test("fixes .ts video/mp2t MIME, prefers plain text for HTML tables, and turns >=15KB text into a chip", () => {
    expect(normalizeAttachmentMimeType("agentState.ts", "video/mp2t")).toBe("text/typescript");
    expect(normalizeAttachmentMimeType("App.tsx", "application/octet-stream")).toBe(
      "text/typescript",
    );

    // Spreadsheet paste: HTML <table> + text + screenshot file -> prefers plain text, ignores screenshot
    const tablePaste = processComposerPasteEvent({
      text: "Metric\tValue\nLatency\t42ms",
      html: "<table><tr><td>Metric</td><td>Value</td></tr></table>",
      files: [
        { name: "table.png", type: "image/png", size: 8192 } as unknown as File,
      ],
      tooLarge: [],
      uris: [],
    });
    expect(tablePaste.tablePreferredPlainText).toBe(true);
    expect(tablePaste.insertPlainText).toBe("Metric\tValue\nLatency\t42ms");
    expect(tablePaste.attachments.length).toBe(0);

    // Large text >= 15KB -> clipboard-text chip
    const bigText = "A".repeat(LARGE_PASTE_TEXT_THRESHOLD_BYTES + 256);
    const bigPaste = processComposerPasteEvent({
      text: bigText,
      html: "",
      files: [],
      tooLarge: [],
      uris: [],
    });
    expect(bigPaste.convertedLargeText).toBe(true);
    expect(bigPaste.insertPlainText).toBeNull();
    expect(bigPaste.attachments.length).toBe(1);
    expect(bigPaste.attachments[0].source).toBe("clipboard-text");

    // Empty body with ready attachment is allowed; uploading/failed blocks send
    expect(evaluateComposerSendReadiness("", bigPaste.attachments).allowed).toBe(true);
    expect(
      evaluateComposerSendReadiness("hi", [{ id: "u1", name: "a.png", status: "uploading" }])
        .allowed,
    ).toBe(false);
    expect(
      evaluateComposerSendReadiness("hi", [{ id: "f1", name: "b.png", status: "failed" }]).allowed,
    ).toBe(false);
  });
});

describe("ZC-07 & ZC-16: CJK @mention without space, local_file priority, and leading 、 -> /", () => {
  test("triggers @mention directly after CJK characters while blocking emails", () => {
    const match = extractAtMentionMatch("请总结@周报");
    expect(match).toEqual({ query: "周报", start: 3, end: 6 });

    expect(extractAtMentionMatch("contact foo@bar.com")).toBeNull();
    expect(extractAtMentionMatch("user_1@domain.io")).toBeNull();

    const localFiles = buildLocalFileMentionCandidates([
      { path: "src/b.ts", gitChanged: false },
      { path: "src/a.ts", gitChanged: true },
    ]);
    expect(localFiles[0].path).toBe("src/a.ts");
    expect(localFiles[0].group).toBe("local_file");
  });

  test("normalizes leading non-composing 、 to / and ranks Space Skills across groups", () => {
    expect(normalizeLeadingSlashAlias("、compact", false)).toBe("/compact");
    expect(normalizeLeadingSlashAlias("、compact", true)).toBe("、compact");
    expect(normalizeLeadingSlashAlias("苹果、香蕉", false)).toBe("苹果、香蕉");
    expect(extractSlashQuery("、diff", false)).toBe("diff");
    expect(extractSlashQuery("docs/README.md", false)).toBeNull();

    const builtins = getChatSlashCommands("en");
    const skills = skillsToSlashCommands(
      [
        {
          id: "sk-1",
          slug: "release-notes",
          name: "Release Notes",
          description: "Generate release notes",
          enabled: true,
        },
      ],
      "en",
    );
    const grouped = filterGroupedSlashCommands([...builtins, ...skills], "release-notes");
    expect(grouped.skills.length).toBe(1);
    expect(grouped.ordered[grouped.bestMatchIndex].skillSlug).toBe("release-notes");
  });
});

describe("ZC-26: AskUserQuestion 5-minute auto-continue phase transitions", () => {
  test("transitions silent -> countdown_minutes -> countdown_seconds -> triggered and snoozes on user action", () => {
    expect(resolveAutoContinuePhase(0, false, true).phase).toBe("silent");
    expect(resolveAutoContinuePhase(ASK_USER_AUTO_CONTINUE_SILENT_MS - 1, false, true).phase).toBe(
      "silent",
    );
    expect(resolveAutoContinuePhase(ASK_USER_AUTO_CONTINUE_SILENT_MS, false, true).phase).toBe(
      "countdown_minutes",
    );
    expect(
      resolveAutoContinuePhase(ASK_USER_AUTO_CONTINUE_FINAL_MINUTE_START_MS, false, true).phase,
    ).toBe("countdown_seconds");
    expect(resolveAutoContinuePhase(ASK_USER_AUTO_CONTINUE_TOTAL_MS, false, true).phase).toBe(
      "triggered",
    );

    // First valid interaction immediately snoozes regardless of elapsed time
    expect(
      resolveAutoContinuePhase(ASK_USER_AUTO_CONTINUE_FINAL_MINUTE_START_MS + 10_000, true, true)
        .phase,
    ).toBe("snoozed");
    expect(resolveAutoContinuePhase(120_000, false, false).phase).toBe("disabled");
  });
});

describe("ZC-33: conversationFind partitioned history/tail cache & drift-proof re-anchor", () => {
  test("hits 100% history cache across 50 streaming tail delta updates without drifting active anchor", () => {
    const engine = createConversationFindEngine();
    const history: FindableMessage[] = Array.from({ length: 60 }, (_, idx) => ({
      id: `hist-${idx}`,
      content: idx % 10 === 0 ? `Message ${idx} mentions gateway retry policy.` : `Plain turn ${idx}.`,
      streaming: false,
    }));

    const first = engine.search([...history, { id: "tail", content: "Streaming", streaming: true }], "gateway");
    expect(first.totalMatches).toBe(6);
    const anchor = {
      messageId: first.matches[2].messageId,
      matchIndexInMessage: first.matches[2].matchIndexInMessage,
    };
    const missesAfterWarm = engine.getStats().historyCacheMisses;

    let lastSnap = first;
    for (let step = 1; step <= 50; step += 1) {
      lastSnap = engine.search(
        [
          ...history,
          { id: "tail", content: `Streaming chunk ${step} with gateway token`, streaming: true },
        ],
        "gateway",
        anchor,
      );
    }

    expect(engine.getStats().historyCacheMisses).toBe(missesAfterWarm);
    expect(engine.getStats().historyCacheHits).toBeGreaterThanOrEqual(60 * 50);
    expect(lastSnap.activeMatch?.messageId).toBe(anchor.messageId);
    expect(lastSnap.activeMatch?.matchIndexInMessage).toBe(anchor.matchIndexInMessage);
  });
});

describe("ZC-18: TurnFileSummaryCard conflict preflight", () => {
  test("partitions safeFiles, externally-edited unsafeFiles, and ignoredFiles accurately", () => {
    const files: TurnChangedFile[] = [
      {
        path: "src/safe.ts",
        status: "modified",
        addedLines: 4,
        deletedLines: 1,
        expectedHash: "aaa",
        currentHash: "aaa",
      },
      {
        path: "src/conflicted.ts",
        status: "modified",
        addedLines: 10,
        deletedLines: 2,
        expectedHash: "bbb",
        currentHash: "user-manual-edit-ccc",
      },
      {
        path: "src/ignored.ts",
        status: "added",
        addedLines: 2,
        deletedLines: 0,
        ignored: true,
      },
    ];

    const res = classifyRewindPreflight(files);
    expect(res.hasConflicts).toBe(true);
    expect(res.safeFiles.map((f) => f.path)).toEqual(["src/safe.ts"]);
    expect(res.unsafeFiles.map((f) => f.path)).toEqual(["src/conflicted.ts"]);
    expect(res.ignoredFiles.map((f) => f.path)).toEqual(["src/ignored.ts"]);
  });
});

describe("ZC-08: EscapeDismissStack 5-layer priority arbitration", () => {
  test("consumes strictly one innermost layer per Escape press (P1 -> P2 -> P3 -> P4 -> P5)", () => {
    resetEscapeDismissStackForTest();
    commandPaletteOpen.set(false);
    quickCaptureOpen.set(false);
    zenMode.set(true);

    const log: string[] = [];
    let modalOpen = true;
    let popoverOpen = true;
    let editing = true;
    let streaming = true;

    const cleanups = [
      registerEscapeDismiss(1, () => {
        if (!modalOpen) return false;
        modalOpen = false;
        log.push("P1:modal");
        return true;
      }),
      registerEscapeDismiss(2, () => {
        if (!popoverOpen) return false;
        popoverOpen = false;
        log.push("P2:popover");
        return true;
      }),
      registerEscapeDismiss(3, () => {
        if (!editing) return false;
        editing = false;
        log.push("P3:edit");
        return true;
      }),
      registerEscapeDismiss(4, () => {
        if (!streaming) return false;
        streaming = false;
        log.push("P4:stream");
        return true;
      }),
    ];

    expect(dispatchEscapeDismiss()).toBe(true);
    expect(log).toEqual(["P1:modal"]);
    expect(zenMode()).toBe(true);

    expect(dispatchEscapeDismiss()).toBe(true);
    expect(log).toEqual(["P1:modal", "P2:popover"]);

    expect(dispatchEscapeDismiss()).toBe(true);
    expect(log).toEqual(["P1:modal", "P2:popover", "P3:edit"]);

    expect(dispatchEscapeDismiss()).toBe(true);
    expect(log).toEqual(["P1:modal", "P2:popover", "P3:edit", "P4:stream"]);
    expect(zenMode()).toBe(true);

    // 5th Escape exits Zen Mode (P5)
    expect(dispatchEscapeDismiss()).toBe(true);
    expect(zenMode()).toBe(false);

    for (const stop of cleanups) stop();
    resetEscapeDismissStackForTest();
  });
});

describe("ZC-03, ZC-22 & ZC-24: Terminal safe insert, Worktree disk bytes & quota omission", () => {
  test("sanitizeInsertedCommandText strips trailing CR/LF and never auto-appends Enter", () => {
    expect(sanitizeInsertedCommandText("cargo test --lib\r\n")).toBe("cargo test --lib");
    expect(sanitizeInsertedCommandText("git status\n\n")).toBe("git status");
    expect(sanitizeInsertedCommandText("ls -la")).toBe("ls -la");
    expect(sanitizeInsertedCommandText("\r\n")).toBe("");
  });

  test("formatDiskBytes formats tabular sizes and hasRenderableUsageLimit hides empty quotas", () => {
    expect(formatDiskBytes(0)).toBe("0 B");
    expect(formatDiskBytes(1536)).toBe("1.5 KB");
    expect(formatDiskBytes(10 * 1024 * 1024)).toBe("10.0 MB");

    expect(
      hasRenderableUsageLimit({
        provider: "claude",
        usedTokens: 42000,
        limitTokens: 100000,
        utilizationPct: 42,
      }),
    ).toBe(true);
    expect(
      hasRenderableUsageLimit({
        provider: "gemini",
        available: false,
        usedTokens: 0,
        limitTokens: null,
      }),
    ).toBe(false);
    expect(
      hasRenderableUsageLimit({
        provider: "ollama",
        usedTokens: 0,
        limitTokens: null,
      }),
    ).toBe(false);
  });
});

describe("ZC-25: Narrow layout regression ({ locale: en, uiFontSize: 16, width: 760 })", () => {
  test("computes composer narrow collapse tiers across 620/520/440px breakpoints", () => {
    expect(resolveComposerNarrowTier(760)).toBe(0);
    expect(resolveComposerNarrowTier(600)).toBe(1);
    expect(resolveComposerNarrowTier(500)).toBe(2);
    expect(resolveComposerNarrowTier(400)).toBe(3);
  });

  test("renders English preview & diff inspector cleanly at 760px width without crashes", async () => {
    const app = await open("./ChatRichUiTestHarness.tsx", {
      width: 760,
      height: 640,
      locale: "en-US",
    });
    await app.waitFor("id:rich-ui-harness");
    expect(app.texts().join(" ")).toContain("Approve");
    expect(app.texts().join(" ")).toContain("Reject");

    await app.press("id:harness-tab-preview");
    await app.waitFor("id:preview-pane-empty");
    await app.press("id:preview-mode-code");
    await app.waitFor("id:preview-pane-code-card");
    expect(app.texts().join(" ")).toContain("3 lines");

    await app.press("id:harness-tab-diff");
    await app.waitFor("id:diff-copy-patch-btn");
    const diffTexts = app.texts().join(" ");
    expect(diffTexts).toContain("Copy Patch");
    expect(diffTexts).toContain("Working");
    expect(diffTexts).toContain("Staged");
  });
});
