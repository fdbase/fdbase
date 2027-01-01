/**
 * Behavioral regression suite for `core.chat` NSH Slice 4:
 * - Partial-staging diff preservation (`staged` + `modified`), real main-workspace `gitDiscard` & `gitStage`
 * - Unified context compaction without fabricated `used * 0.35` token reduction
 * - `⌘F` search offset alignment with rendered plain text (never raw Markdown offsets)
 * - Local file preview target-line scroll calculation
 * - Sidebar batch Markdown export fetching unopened server threads & search-hit `messageId` jump
 * - Global `EscapeDismissStack` single-layer arbitration across popover / edit / search / stream
 * - i18n `continuePartialReply`, theme-token chart palette & non-positive pie fallback
 */
import { describe, expect, test } from "nsh/test";
import { apiClient } from "../../lib/api";
import { setLocalePreference } from "../../lib/i18n";
import { setNativeBridgeForTest } from "../../lib/native";
import {
  clearEscapeLayersForTest,
  dispatchEscape,
  ESCAPE_PRIORITY,
  getEscapeLayerCount,
  registerEscapeLayer,
} from "../../lib/shortcuts";
import type { ChatMessage, GitDiscardOptions, GitStatusInfo } from "../../lib/types";
import {
  filterPositivePieData,
  resolveChartSemanticPalette,
} from "../bots/ChatInlineChartCard";
import { runAgentThreadAndMessageSearch } from "./agentAssetOps";
import { computeDiffFiles, createAgentWorkbenchStore } from "./agentState";
import { computePreviewTargetScrollY } from "./AssetPreviewPane";
import { bindComposerEscapeLayers } from "./composerDraftStore";
import {
  createConversationFindIndex,
  resolveSearchableMessageText,
  stripMarkdownToPlainText,
} from "./conversationFind";

describe("Slice 4: Partial-staging diff preservation & real workspace discard/stage", () => {
  test("preserves both staged and modified entries for partially staged files", () => {
    const status: GitStatusInfo = {
      isGitRepo: true,
      repoRoot: "/repo/demo",
      branch: "main",
      ahead: 0,
      behind: 0,
      dirty: true,
      staged: [{ path: "src/app.ts", status: "M" }, "src/staged-only.ts"],
      unstaged: [{ path: "src/app.ts", status: "M" }, { path: "src/unstaged-only.ts", status: "M" }],
      untracked: ["src/new-file.ts"],
    };

    const entries = computeDiffFiles(status);
    expect(entries).toEqual([
      { path: "src/app.ts", kind: "staged", status: "M" },
      { path: "src/staged-only.ts", kind: "staged", status: "S" },
      { path: "src/app.ts", kind: "modified", status: "M" },
      { path: "src/unstaged-only.ts", kind: "modified", status: "M" },
      { path: "src/new-file.ts", kind: "untracked", status: "U" },
    ]);
  });

  test("main workspace rejectCurrentDiff invokes real gitDiscard and acceptCurrentDiff invokes gitStage", async () => {
    const calls: string[] = [];
    const discardArgs: GitDiscardOptions[] = [];
    const diffOptsLog: Array<{ path?: string; staged?: boolean } | undefined> = [];

    setNativeBridgeForTest({
      gitStatus: async (repoRoot) => ({
        isGitRepo: true,
        repoRoot,
        branch: "main",
        ahead: 0,
        behind: 0,
        dirty: true,
        staged: [{ path: "src/partial.ts", status: "M" }],
        unstaged: [{ path: "src/partial.ts", status: "M" }],
        untracked: ["src/draft.ts"],
      }),
      gitDiff: async (repoRoot, opts) => {
        diffOptsLog.push(opts);
        return {
          repoRoot,
          patch: "--- a/src/partial.ts\n+++ b/src/partial.ts\n@@ -1 +1 @@\n-old\n+new\n",
          stats: { filesChanged: 1, added: 1, deleted: 1 },
        };
      },
      gitStage: async (repoRoot, paths) => {
        calls.push(`stage:${paths ? paths.join(",") : "all"}`);
        return { ok: true, repoRoot, affectedPaths: paths ?? [], all: !paths };
      },
      gitUnstage: async (repoRoot, paths) => {
        calls.push(`unstage:${paths ? paths.join(",") : "all"}`);
        return { ok: true, repoRoot, affectedPaths: paths ?? [], all: !paths };
      },
      gitDiscard: async (repoRoot, opts) => {
        calls.push(`discard:${opts?.paths ? opts.paths.join(",") : "all"}`);
        discardArgs.push(opts ?? {});
        return { ok: true, repoRoot, affectedPaths: opts?.paths ?? [], all: !opts?.paths };
      },
    });

    const store = createAgentWorkbenchStore();
    try {
      store.repoRoot.set("/repo/demo");
      await store.loadDiff(null, null, null);
      expect(store.diffFiles().filter((f) => f.path === "src/partial.ts").length).toBe(2);

      // Selecting staged vs modified passes `staged: true` only for staged view
      await store.loadDiff(null, "src/partial.ts", "staged");
      await store.loadDiff(null, "src/partial.ts", "modified");
      expect(diffOptsLog[1]).toEqual({ path: "src/partial.ts", staged: true });
      expect(diffOptsLog[2]).toEqual({ path: "src/partial.ts" });

      // Accept (Stage) selected modified file stages that file
      await store.acceptCurrentDiff();
      expect(calls).toContain("stage:src/partial.ts");

      // Reject selected untracked file discards with includeUntracked: true
      await store.loadDiff(null, "src/draft.ts", "untracked");
      await store.rejectCurrentDiff();
      expect(discardArgs[0]).toEqual({ paths: ["src/draft.ts"], includeUntracked: true });

      // Reject selected staged file unstages first then discards
      await store.loadDiff(null, "src/partial.ts", "staged");
      await store.rejectCurrentDiff();
      expect(calls).toContain("unstage:src/partial.ts");
      expect(discardArgs[1]).toEqual({ paths: ["src/partial.ts"], includeUntracked: false });

      // Reject all in main workspace calls real gitDiscard
      await store.loadDiff(null, null, null);
      await store.rejectCurrentDiff();
      expect(discardArgs[2]).toEqual({ includeUntracked: false });
    } finally {
      store.dispose();
      setNativeBridgeForTest(null);
    }
  });
});

describe("Slice 4: Unified context compaction without fake token drop", () => {
  test("compactContext and compactActiveConversation share one state machine and preserve real contextUsedTokens", async () => {
    const store = createAgentWorkbenchStore();
    try {
      store.activeConversationId.set("conv-compact-1");
      store.contextUsedTokens.set(84_000);
      store.messages.set([
        {
          id: "u1",
          conversation_id: "conv-compact-1",
          role: "user",
          content: "梳理系统架构和存储层边界",
          created_at: "2026-06-01T10:00:00Z",
        },
        {
          id: "a1",
          conversation_id: "conv-compact-1",
          role: "assistant",
          content: "PG17 作为唯一主引擎，零 SQLite 双库。",
          created_at: "2026-06-01T10:00:02Z",
        },
      ]);

      await store.compactContext();
      expect(store.compacting()).toBe(false);
      expect(store.compactions().length).toBe(1);
      expect(store.compactions()[0]?.compactedCount).toBe(2);
      // Must NOT fabricate `Math.floor(84000 * 0.35) === 29400`
      expect(store.contextUsedTokens()).toBe(84_000);
      expect(store.timelineMarkers().length).toBe(0);

      // Empty conversation produces no synthetic compaction record
      store.messages.set([]);
      const emptyRes = await store.compactActiveConversation();
      expect(emptyRes).toBeNull();
    } finally {
      store.dispose();
    }
  });
});

describe("Slice 4: ⌘F find offset alignment with rendered plain text", () => {
  test("aligns searchMatches offsets to stripped/rendered plain text instead of raw Markdown syntax", () => {
    const md = "### **重要标题**\n\n请查看 [架构规范](https://example.com/spec) 中的 `cacheKey` 字段。";
    const msg: ChatMessage = {
      id: "m-md-1",
      conversation_id: "c1",
      role: "assistant",
      content: md,
      created_at: "2026-06-01T10:00:00Z",
    };

    const plain = resolveSearchableMessageText(msg);
    expect(plain).not.toContain("###");
    expect(plain).not.toContain("**");
    expect(plain).not.toContain("https://example.com/spec");
    expect(plain).toContain("架构规范");
    expect(plain).toContain("cacheKey");

    const index = createConversationFindIndex();
    const snap = index.query([msg], "cacheKey");
    expect(snap.matches.length).toBe(1);
    const hit = snap.matches[0]!;
    expect(plain.slice(hit.start, hit.end)).toBe("cacheKey");
    // Raw markdown offset would be shifted by `### **`, `**`, `[`, `](https://...)`, and backtick
    expect(hit.start).not.toBe(md.indexOf("cacheKey"));

    // Plain user message without code fences keeps exact raw offsets
    const userMsg: ChatMessage = {
      id: "m-u-1",
      conversation_id: "c1",
      role: "user",
      content: "请核对 **raw** 关键字",
      created_at: "2026-06-01T10:00:01Z",
    };
    const userSnap = index.query([userMsg], "raw");
    expect(userSnap.matches[0]?.start).toBe(userMsg.content.indexOf("raw"));

    // Fallback Markdown stripper excludes custom tool_trace blocks
    const stripped = stripMarkdownToPlainText(
      "```tool_trace\n[{\"summary\":\"ignored\"}]\n```\n正文 **Visible**",
    );
    expect(stripped).not.toContain("ignored");
    expect(stripped).toContain("Visible");
  });
});

describe("Slice 4: Preview scroll math, sidebar batch export & message jump", () => {
  test("computes accurate vertical scroll offset for local file preview target line", () => {
    const lines = Array.from({ length: 120 }, (_, i) => ({ num: i + 1 }));
    expect(computePreviewTargetScrollY(lines, 1, 13)).toBe(0);
    expect(computePreviewTargetScrollY(lines, 4, 13)).toBe(0);
    expect(computePreviewTargetScrollY(lines, 50, 13)).toBe((49 - 4) * Math.round(13 * 1.65));
    expect(computePreviewTargetScrollY(lines, null, 13)).toBeNull();
    expect(computePreviewTargetScrollY(lines, 999, 13)).toBeNull();
  });

  test("exportThreadsMarkdown fetches messages for unopened server threads before exporting", async () => {
    const origListMessages = apiClient.listMessages;
    const fetchedIds: string[] = [];
    apiClient.listMessages = async (convId) => {
      fetchedIds.push(convId);
      if (convId === "conv-unopened") {
        return {
          messages: [
            {
              id: "m-srv-1",
              conversation_id: "conv-unopened",
              role: "user",
              content: "服务端未打开会话的提问",
              created_at: "2026-06-01T08:00:00Z",
            },
            {
              id: "m-srv-2",
              conversation_id: "conv-unopened",
              role: "assistant",
              content: "服务端未打开会话的完整回复",
              created_at: "2026-06-01T08:00:05Z",
            },
          ],
        };
      }
      return { messages: [] };
    };

    const store = createAgentWorkbenchStore();
    try {
      store.conversations.set([
        { id: "conv-active", space_id: "default", title: "当前会话", updated_at: "2026-06-01T09:00:00Z" },
        { id: "conv-unopened", space_id: "default", title: "历史远端会话", updated_at: "2026-06-01T08:00:05Z" },
      ]);
      store.activeConversationId.set("conv-active");
      store.messages.set([
        {
          id: "m-act-1",
          conversation_id: "conv-active",
          role: "user",
          content: "当前会话内容",
          created_at: "2026-06-01T09:00:00Z",
        },
      ]);

      const md = await store.exportThreadsMarkdown(["conv-active", "conv-unopened"]);
      expect(fetchedIds).toEqual(["conv-unopened"]);
      expect(md).toContain("# 当前会话");
      expect(md).toContain("当前会话内容");
      expect(md).toContain("# 历史远端会话");
      expect(md).toContain("服务端未打开会话的完整回复");
    } finally {
      store.dispose();
      apiClient.listMessages = origListMessages;
    }
  });

  test("search hits include messageId and jumpToConversationMessage switches thread and schedules highlight jump", async () => {
    const origListMessages = apiClient.listMessages;
    const origListCompactions = apiClient.listCompactions;
    const origSearchChat = apiClient.searchChatMessages;
    const origSearch = apiClient.search;
    apiClient.listMessages = async () => ({
      messages: [
        {
          id: "msg-target-42",
          conversation_id: "conv-jump-2",
          role: "assistant",
          content: "命中关键锚点 AnchorToken",
          created_at: "2026-06-01T11:00:00Z",
        },
      ],
    });
    apiClient.listCompactions = async () => ({ compactions: [] });
    apiClient.searchChatMessages = async () => ({
      hits: [
        {
          conversation_id: "conv-jump-2",
          conversation_title: "目标会话",
          message_id: "msg-target-42",
          role: "assistant",
          snippet: "命中关键锚点 AnchorToken",
          created_at: "2026-06-01T11:00:00Z",
        },
      ],
      total: 1,
    });
    apiClient.search = async () => ({ items: [] });

    const store = createAgentWorkbenchStore();
    try {
      const hits = await runAgentThreadAndMessageSearch({
        query: "AnchorToken",
        conversations: [{ id: "conv-jump-2", space_id: "default", title: "目标会话", updated_at: "2026-06-01T11:00:00Z" }],
        activeConversationId: "",
        activeMessages: [],
        localTranscripts: new Map(),
      });
      expect(hits[0]?.messageId).toBe("msg-target-42");

      await store.jumpToConversationMessage("conv-jump-2", hits[0]?.messageId);
      expect(store.activeConversationId()).toBe("conv-jump-2");
      expect(store.pendingJumpMessage()?.conversationId).toBe("conv-jump-2");
      expect(store.pendingJumpMessage()?.messageId).toBe("msg-target-42");

      store.clearPendingJumpMessage();
      expect(store.pendingJumpMessage()).toBeNull();
    } finally {
      store.dispose();
      apiClient.listMessages = origListMessages;
      apiClient.listCompactions = origListCompactions;
      apiClient.searchChatMessages = origSearchChat;
      apiClient.search = origSearch;
    }
  });
});

describe("Slice 4: Unified EscapeDismissStack, i18n continuePartialReply, & chart safety", () => {
  test("EscapeDismissStack arbitrates Popover -> InlineEdit (LIFO) -> StreamAbort strictly one layer per press", () => {
    clearEscapeLayersForTest();
    const events: string[] = [];
    let popoverOpen = true;
    let sidebarSearchOpen = true;
    let editCardOpen = true;
    let streaming = true;

    const unregComposer = bindComposerEscapeLayers({
      register: registerEscapeLayer,
      priorities: ESCAPE_PRIORITY,
      closePopovers: () => {
        if (!popoverOpen) return false;
        popoverOpen = false;
        events.push("composer-popover");
        return true;
      },
      cancelInlineEdit: () => false,
      abortStream: () => {
        if (!streaming) return false;
        streaming = false;
        events.push("stream-abort");
        return true;
      },
    });
    const unregSidebar = registerEscapeLayer(ESCAPE_PRIORITY.INLINE_EDIT, () => {
      if (!sidebarSearchOpen) return false;
      sidebarSearchOpen = false;
      events.push("sidebar-search");
      return true;
    });
    const unregEditCard = registerEscapeLayer(ESCAPE_PRIORITY.INLINE_EDIT, () => {
      if (!editCardOpen) return false;
      editCardOpen = false;
      events.push("message-edit-card");
      return true;
    });

    // 1st Escape: only closes priority-5 popover (does NOT touch edit card or search)
    expect(dispatchEscape()).toBe(true);
    expect(events).toEqual(["composer-popover"]);

    // 2nd Escape: closes most recent INLINE_EDIT layer (message-edit-card) via LIFO
    expect(dispatchEscape()).toBe(true);
    expect(events).toEqual(["composer-popover", "message-edit-card"]);

    // 3rd Escape: closes sidebar search
    expect(dispatchEscape()).toBe(true);
    expect(events).toEqual(["composer-popover", "message-edit-card", "sidebar-search"]);

    // 4th Escape: reaches priority-1 stream abort
    expect(dispatchEscape()).toBe(true);
    expect(events).toEqual([
      "composer-popover",
      "message-edit-card",
      "sidebar-search",
      "stream-abort",
    ]);

    unregEditCard();
    unregSidebar();
    unregComposer();
    expect(getEscapeLayerCount()).toBe(0);
  });

  test("continuePartialReply uses localized i18n copy in both zh-CN and en", async () => {
    const sentPrompts: string[] = [];
    const origStream = apiClient.streamChat;
    apiClient.streamChat = async (_convId, body) => {
      sentPrompts.push(body.content);
    };

    const store = createAgentWorkbenchStore();
    try {
      store.activeConversationId.set("conv-i18n-1");
      setLocalePreference("zh-CN", false);
      await store.continuePartialReply();
      expect(sentPrompts[0]).toBe("请从上次中断的位置继续回答。");

      setLocalePreference("en", false);
      await store.continuePartialReply();
      expect(sentPrompts[1]).toBe("Continue from where you stopped.");
    } finally {
      setLocalePreference("system", false);
      store.dispose();
      apiClient.streamChat = origStream;
    }
  });

  test("ChatInlineChartCard uses semantic theme tokens without legacy hardcoded hex and guards non-positive pie data", () => {
    const palette = resolveChartSemanticPalette();
    expect(palette.length).toBeGreaterThanOrEqual(5);
    for (const legacyHex of ["#2563eb", "#0ea5e9", "#10b981", "#f59e0b", "#8b5cf6", "#ec4899"]) {
      expect(palette).not.toContain(legacyHex);
    }

    expect(filterPositivePieData([])).toEqual([]);
    expect(
      filterPositivePieData([
        { label: "A", value: 0 },
        { label: "B", value: -12 },
        { label: "C", value: Number.NaN },
      ]),
    ).toEqual([]);
    expect(
      filterPositivePieData([
        { label: "Neg", value: -5 },
        { label: "Zero", value: 0 },
        { label: "Pos", value: 42 },
      ]),
    ).toEqual([{ label: "Pos", value: 42 }]);
  });
});
