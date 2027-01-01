/**
 * Unit tests for `engineSelection.ts`, `edgeEventReducer.ts`, and `chatWorkspaceRefs.ts`.
 * Covers engine/mention helpers, 40-entry LRU draft & pinned thread persistence,
 * EdgeEvent reduction, compaction records, edit-resend/regenerate reducers,
 * `fdb://` resource extraction, mention & slash command filtering, auto-title derivation,
 * time bucketing, relative timestamps, and Markdown export.
 */
import { Storage } from "nsh";
import { describe, expect, test } from "nsh/test";
import type { ChatMessage, ConversationItem, HarnessAgentInfo } from "../../lib/types";
import {
  deriveAutoConversationTitle,
  extractFdbResourceRefs,
  extractSlashQuery,
  filterMentionCandidates,
  filterSlashCommands,
  formatConversationAsMarkdown,
  formatRelativeThreadTime,
  getChatSlashCommands,
  groupConversationsByTime,
  isDefaultConversationTitle,
  type MentionCandidate,
  parseSlashInvocation,
} from "./chatWorkspaceRefs";
import {
  appendCompactionRecord,
  applyEdgeEventToMessages,
  clearPersistedTranscript,
  extractCompactionRecords,
  isCompactionMessage,
  LOCAL_TRANSCRIPT_PREFIX,
  MAX_PERSISTED_LOCAL_MESSAGES,
  mergeConversationMessages,
  prepareMessagesForRegenerate,
  readPersistedTranscript,
  truncateMessagesForEdit,
  writePersistedTranscript,
} from "./edgeEventReducer";
import {
  appendMentionToken,
  BUILTIN_ZEROCLAW_ENGINE_ID,
  BUILTIN_ZEROCLAW_ID,
  clearThreadDraft,
  extractMentions,
  formatHarnessAgentName,
  isBuiltinZeroClawHarness,
  MAX_PERSISTED_THREAD_DRAFTS,
  PINNED_THREADS_STORAGE_KEY,
  PREFERRED_ENGINE_STORAGE_KEY,
  readPinnedThreadIds,
  readPreferredEngine,
  readThreadDraft,
  resolveAgentEngineIconId,
  resolveDefaultEngineSelection,
  sortAvailableHarnesses,
  THREAD_DRAFTS_STORAGE_KEY,
  togglePinnedThreadId,
  writePinnedThreadIds,
  writePreferredEngine,
  writeThreadDraft,
} from "./engineSelection";

function makeMessage(
  overrides: Partial<ChatMessage> & Pick<ChatMessage, "id" | "role" | "content">,
): ChatMessage {
  return {
    conversation_id: "conv-1",
    created_at: "2026-04-10T10:00:00Z",
    ...overrides,
  };
}

function makeConversation(id: string, updatedAt: string, title = `对话 ${id}`): ConversationItem {
  return {
    id,
    space_id: "space-1",
    title,
    updated_at: updatedAt,
  };
}

describe("engineSelection: harnesses, mentions, drafts LRU & pinned threads", () => {
  test("extracts deduplicated mentions and appends mention tokens cleanly", () => {
    expect(extractMentions("请 @Architect 和 @dev_1 与 @architect 检查 @all")).toEqual([
      "architect",
      "dev_1",
      "all",
    ]);
    expect(extractMentions("无提及")).toEqual([]);
    expect(appendMentionToken("", "all")).toBe("@all ");
    expect(appendMentionToken("   ", "bot-1")).toBe("@bot-1 ");
    expect(appendMentionToken("hello @", "dev")).toBe("hello @dev ");
    expect(appendMentionToken("hello ", "dev")).toBe("hello @dev ");
    expect(appendMentionToken("hello", "dev")).toBe("hello @dev ");
  });

  test("formats built-in ZeroClaw, resolves engine icons, sorts harnesses & resolves default engine", () => {
    expect(BUILTIN_ZEROCLAW_ID).toBe("zeroclaw");
    expect(BUILTIN_ZEROCLAW_ENGINE_ID).toBe("harness:zeroclaw");
    expect(isBuiltinZeroClawHarness({ id: " ZeroClaw " })).toBe(true);
    expect(isBuiltinZeroClawHarness({ id: "claude" })).toBe(false);
    expect(formatHarnessAgentName({ id: "zeroclaw", name: "ZeroClaw" })).toBe("FDBase 内置");
    expect(formatHarnessAgentName({ id: "claude", name: "  Claude Code  " })).toBe("Claude Code");
    expect(formatHarnessAgentName({ id: "custom", name: "" })).toBe("custom");

    expect(resolveAgentEngineIconId(null)).toBe("space:default");
    expect(resolveAgentEngineIconId("   ")).toBe("space:default");
    expect(resolveAgentEngineIconId("zeroclaw")).toBe("fdbase");
    expect(resolveAgentEngineIconId("harness:zeroclaw-local")).toBe("fdbase");
    expect(resolveAgentEngineIconId("builtin")).toBe("fdbase");
    expect(resolveAgentEngineIconId("harness:claude")).toBe("harness:claude");

    const harnesses: HarnessAgentInfo[] = [
      { id: "custom", name: "Custom", tier: "L3", command: "custom", available: true },
      { id: "claude", name: "Claude", tier: "L1", command: "claude", available: true },
      { id: "codex", name: "Codex", tier: "L1", command: "codex", available: false },
      { id: "zeroclaw", name: "ZeroClaw", tier: "L1", command: "zeroclaw", available: true },
    ];
    const sorted = sortAvailableHarnesses(harnesses, "harness:custom");
    expect(sorted.map((h) => h.id)).toEqual(["custom", "claude", "zeroclaw"]);
    expect(sorted[2].name).toBe("FDBase 内置");

    // Only builtin available -> selects zeroclaw in local workspace
    const onlyBuiltin: HarnessAgentInfo[] = [
      { id: "zeroclaw", name: "ZeroClaw", tier: "L1", command: "zeroclaw", available: true },
    ];
    expect(
      resolveDefaultEngineSelection({
        harnesses: onlyBuiltin,
        hasLocalWorkspace: true,
        preferredEngineId: null,
        currentEngineId: "space:default",
        userTouched: false,
      }),
    ).toBe(BUILTIN_ZEROCLAW_ENGINE_ID);

    // User touched valid selection is preserved over preferred
    expect(
      resolveDefaultEngineSelection({
        harnesses,
        hasLocalWorkspace: true,
        preferredEngineId: "harness:claude",
        currentEngineId: "harness:custom",
        userTouched: true,
      }),
    ).toBe("harness:custom");

    // Unavailable current harness falls back cleanly
    expect(
      resolveDefaultEngineSelection({
        harnesses: onlyBuiltin,
        hasLocalWorkspace: false,
        preferredEngineId: null,
        currentEngineId: "harness:codex",
        userTouched: false,
      }),
    ).toBe("space:default");
  });

  test("persists preferred engine and per-conversation drafts with 40-entry LRU eviction", async () => {
    await Storage.setItem(PREFERRED_ENGINE_STORAGE_KEY, "");
    expect(await readPreferredEngine()).toBeNull();
    writePreferredEngine("  harness:claude  ");
    await Promise.resolve();
    expect(await readPreferredEngine()).toBe("harness:claude");

    // Reset drafts storage and verify write/read/clear
    await Storage.setItem(THREAD_DRAFTS_STORAGE_KEY, "[]");
    expect(await readThreadDraft("")).toBe("");
    await writeThreadDraft("conv-a", "保留尾部空格 ");
    expect(await readThreadDraft("conv-a")).toBe("保留尾部空格 ");
    await writeThreadDraft("conv-a", "   ");
    expect(await readThreadDraft("conv-a")).toBe("");

    // Fill 40 drafts (t-1..t-40), refresh t-1 so t-2 becomes LRU, then insert t-41
    for (let i = 1; i <= MAX_PERSISTED_THREAD_DRAFTS; i += 1) {
      await writeThreadDraft(`t-${i}`, `draft-${i}`);
    }
    await writeThreadDraft("t-1", "draft-1-refreshed");
    await writeThreadDraft("t-41", "draft-41");

    expect(await readThreadDraft("t-1")).toBe("draft-1-refreshed");
    expect(await readThreadDraft("t-2")).toBe("");
    expect(await readThreadDraft("t-3")).toBe("draft-3");
    expect(await readThreadDraft("t-41")).toBe("draft-41");

    await clearThreadDraft("t-41");
    expect(await readThreadDraft("t-41")).toBe("");

    // Tolerates corrupted JSON gracefully
    await Storage.setItem(THREAD_DRAFTS_STORAGE_KEY, "{broken-json");
    expect(await readThreadDraft("t-1")).toBe("");
  });

  test("persists and toggles pinned thread IDs cleanly", async () => {
    await Storage.setItem(PINNED_THREADS_STORAGE_KEY, "[]");
    expect(await readPinnedThreadIds()).toEqual([]);

    const step1 = togglePinnedThreadId([], "c-1");
    expect(step1).toEqual(["c-1"]);
    const step2 = togglePinnedThreadId(step1, "c-2");
    expect(step2).toEqual(["c-2", "c-1"]);
    const step3 = togglePinnedThreadId(step2, "c-1");
    expect(step3).toEqual(["c-2"]);
    expect(togglePinnedThreadId(step3, "   ")).toEqual(["c-2"]);

    await writePinnedThreadIds([" c-2 ", "c-3", "c-2", ""]);
    expect(await readPinnedThreadIds()).toEqual(["c-2", "c-3"]);
  });
});

describe("edgeEventReducer: events, transcript, compaction & edit/regenerate", () => {
  test("reduces EdgeEvent envelopes including fallback, recoverable error, tool error & done", () => {
    const fb = applyEdgeEventToMessages(
      [],
      [],
      {
        seq: 1,
        event_type: "local_run_fallback",
        ts_ms: 100,
        payload: { fromProfileId: "p1", toProfileId: "p2", reason: "rate_limit" },
      },
      "conv-e",
    );
    expect(fb.fallbackNotice).toEqual({ fromEngine: "p1", toEngine: "p2", reason: "rate_limit" });

    const s1 = applyEdgeEventToMessages(
      [],
      [],
      {
        seq: 2,
        event_type: "local_run_event",
        ts_ms: 1000,
        payload: { runId: "r1", type: "tool_call", toolCallId: "tc1", toolName: "shell", summary: "运行测试" },
      },
      "conv-e",
    );
    const s2 = applyEdgeEventToMessages(
      s1.messages,
      s1.permissions,
      {
        seq: 3,
        event_type: "local_run_event",
        ts_ms: 1350,
        payload: { runId: "r1", type: "tool_result", toolCallId: "tc1", isError: true, output: "exit 1" },
      },
      "conv-e",
    );
    expect(s2.messages[0].tool_calls?.[0].status).toBe("failed");
    expect(s2.messages[0].tool_calls?.[0].duration_ms).toBe(350);
    expect(s2.messages[0].tool_calls?.[0].summary).toBe("运行测试");

    // Duplicate permission request is ignored
    const p1 = applyEdgeEventToMessages(
      s2.messages,
      s2.permissions,
      {
        seq: 4,
        event_type: "permission.requested",
        ts_ms: 1400,
        payload: { runId: "r1", requestId: "req-9", riskLevel: "high", command: "rm -rf build" },
      },
      "conv-e",
    );
    const p2 = applyEdgeEventToMessages(
      p1.messages,
      p1.permissions,
      {
        seq: 5,
        event_type: "permission.requested",
        ts_ms: 1401,
        payload: { runId: "r1", requestId: "req-9", riskLevel: "low" },
      },
      "conv-e",
    );
    expect(p2.permissions.length).toBe(1);
    expect(p2.permissions[0].riskLevel).toBe("high");

    // Recoverable error keeps streaming=true, finished=false, and stores structured streamError (ZC-29: never pollutes content)
    const recErr = applyEdgeEventToMessages(
      p2.messages,
      p2.permissions,
      {
        seq: 6,
        event_type: "local_run_event",
        ts_ms: 1500,
        payload: { runId: "r1", type: "error", message: "retrying", recoverable: true },
      },
      "conv-e",
    );
    expect(recErr.finished).toBe(false);
    expect(recErr.messages[0].streaming).toBe(true);
    expect(recErr.messages[0].content).toBe("");
    expect(recErr.streamError?.message).toBe("retrying");
    expect(
      (recErr.messages[0].metadata as { streamError?: { message?: string } } | undefined)
        ?.streamError?.message,
    ).toBe("retrying");
  });

  test("merges messages without duplicates and persists/clears transcripts with 200 cap", async () => {
    const merged = mergeConversationMessages(
      [makeMessage({ id: "m2", role: "assistant", content: "two", created_at: "2026-04-10T10:00:02Z" })],
      [
        makeMessage({ id: "m1", role: "user", content: "one", created_at: "2026-04-10T10:00:01Z" }),
        makeMessage({ id: "m2", role: "assistant", content: "dup", created_at: "2026-04-10T10:00:02Z" }),
      ],
    );
    expect(merged.map((m) => m.id)).toEqual(["m1", "m2"]);

    const bulk = Array.from({ length: MAX_PERSISTED_LOCAL_MESSAGES + 15 }, (_, idx) =>
      makeMessage({ id: `b-${idx}`, role: "user", content: `msg ${idx}`, streaming: true }),
    );
    writePersistedTranscript("conv-cap", bulk);
    await Promise.resolve();
    const restored = await readPersistedTranscript("conv-cap");
    expect(restored.length).toBe(MAX_PERSISTED_LOCAL_MESSAGES);
    expect(restored[0].id).toBe("b-15");
    expect(restored[0].streaming).toBe(false);

    clearPersistedTranscript("conv-cap");
    await Promise.resolve();
    expect(await readPersistedTranscript("conv-cap")).toEqual([]);
    await Storage.setItem(`${LOCAL_TRANSCRIPT_PREFIX}conv-bad`, "not-json");
    expect(await readPersistedTranscript("conv-bad")).toEqual([]);
  });

  test("appends and extracts compaction records across canonical, JSON, and tag formats", () => {
    const base: ChatMessage[] = [
      makeMessage({ id: "u1", role: "user", content: "需求背景" }),
      makeMessage({ id: "a1", role: "assistant", content: "初始方案" }),
    ];
    const { messages: withCompaction, record } = appendCompactionRecord(base, {
      conversationId: "conv-1",
      summary: "已完成架构讨论并确认 3 项接口契约",
      compactedCount: 6,
      id: "cmp-1",
      createdAt: "2026-04-10T10:05:00Z",
    });
    expect(record).toEqual({
      id: "cmp-1",
      afterMessageId: "a1",
      summary: "已完成架构讨论并确认 3 项接口契约",
      compactedCount: 6,
      createdAt: "2026-04-10T10:05:00Z",
    });
    expect(isCompactionMessage(withCompaction[2])).toBe(true);
    expect(isCompactionMessage(withCompaction[0])).toBe(false);

    const mixed: ChatMessage[] = [
      ...withCompaction,
      makeMessage({ id: "u2", role: "user", content: "继续" }),
      makeMessage({
        id: "cmp-json",
        role: "system",
        content: JSON.stringify({ type: "compaction", compacted_count: 3, summary: "JSON 压缩摘要" }),
      }),
      makeMessage({
        id: "cmp-tag",
        role: "system",
        content: "[compaction:4] 纯文本标签摘要",
      }),
    ];
    const extracted = extractCompactionRecords(mixed);
    expect(extracted.length).toBe(3);
    expect(extracted[0]).toEqual(record);
    expect(extracted[1].afterMessageId).toBe("u2");
    expect(extracted[1].compactedCount).toBe(3);
    expect(extracted[1].summary).toBe("JSON 压缩摘要");
    expect(extracted[2].afterMessageId).toBe("u2");
    expect(extracted[2].compactedCount).toBe(4);
    expect(extracted[2].summary).toBe("纯文本标签摘要");
  });

  test("truncates messages for edit-resend and prepares messages for regenerate cleanly", () => {
    const history: ChatMessage[] = [
      makeMessage({ id: "u1", role: "user", content: "第一个问题" }),
      makeMessage({ id: "a1", role: "assistant", content: "第一个回答" }),
      makeMessage({ id: "u2", role: "user", content: "第二个问题" }),
      makeMessage({ id: "a2", role: "assistant", content: "第二个回答" }),
    ];

    // Edit u1 -> updates u1 and drops a1, u2, a2 without mutating input
    const edited = truncateMessagesForEdit(history, "u1", "  改写后的第一个问题  ");
    expect(edited.found).toBe(true);
    expect(edited.removedCount).toBe(3);
    expect(edited.prefixMessages).toEqual([]);
    expect(edited.messages.map((m) => m.id)).toEqual(["u1"]);
    expect(edited.editedMessage?.content).toBe("改写后的第一个问题");
    expect(history[0].content).toBe("第一个问题");

    // Rejects editing assistant message, missing id, or blank content
    expect(truncateMessagesForEdit(history, "a1", "illegal").found).toBe(false);
    expect(truncateMessagesForEdit(history, "u1", "   ").found).toBe(false);
    expect(truncateMessagesForEdit(history, "missing", "ok").found).toBe(false);

    // Regenerate default (latest assistant a2)
    const regenLatest = prepareMessagesForRegenerate(history);
    expect(regenLatest.ok).toBe(true);
    expect(regenLatest.prompt).toBe("第二个问题");
    expect(regenLatest.removedCount).toBe(1);
    expect(regenLatest.messages.map((m) => m.id)).toEqual(["u1", "a1", "u2"]);
    expect(regenLatest.prefixMessages.map((m) => m.id)).toEqual(["u1", "a1"]);

    // Regenerate earlier assistant a1 -> drops a1, u2, a2
    const regenEarlier = prepareMessagesForRegenerate(history, "a1");
    expect(regenEarlier.ok).toBe(true);
    expect(regenEarlier.prompt).toBe("第一个问题");
    expect(regenEarlier.removedCount).toBe(3);
    expect(regenEarlier.messages.map((m) => m.id)).toEqual(["u1"]);
    expect(regenEarlier.prefixMessages).toEqual([]);

    // Fails when targeting user message, empty history, or assistant without preceding user
    expect(prepareMessagesForRegenerate(history, "u2").ok).toBe(false);
    expect(prepareMessagesForRegenerate([]).ok).toBe(false);
    expect(prepareMessagesForRegenerate([makeMessage({ id: "a0", role: "assistant", content: "hi" })]).ok).toBe(
      false,
    );
  });
});

describe("chatWorkspaceRefs: fdb:// refs, mentions, slash commands, titles, time & markdown", () => {
  test("extracts fdb://page|table|file references deduplicated without swallowing punctuation", () => {
    const text =
      "请参考 fdb://page/pg-01，以及 (fdb://table/tb_2.v1)、`fdb://file/reports/q1.pdf`。" +
      "重复引用 [文档](fdb://page/pg-01) 和 fdb://page/pg-01. 无效 fdb://unknown/9 myfdb://page/bad fdb://file/.";
    expect(extractFdbResourceRefs(text)).toEqual([
      { uri: "fdb://page/pg-01", kind: "page", id: "pg-01" },
      { uri: "fdb://table/tb_2.v1", kind: "table", id: "tb_2.v1" },
      { uri: "fdb://file/reports/q1.pdf", kind: "file", id: "reports/q1.pdf" },
    ]);
    expect(extractFdbResourceRefs("")).toEqual([]);
  });

  test("filters and ranks mention candidates across bots and workspace resources", () => {
    const candidates: MentionCandidate[] = [
      { id: "1", group: "bot", slug: "reviewer", label: "代码审查", subtitle: "PR review", insertText: "@reviewer " },
      { id: "2", group: "workspace", slug: "rev-spec", label: "评审清单", subtitle: "page", resourceKind: "page", insertText: "fdb://page/rev-spec " },
      { id: "3", group: "workspace", slug: "metrics", label: "季度台账", subtitle: "revenue table", resourceKind: "table", insertText: "fdb://table/metrics " },
    ];
    expect(filterMentionCandidates(candidates, "").length).toBe(3);
    expect(filterMentionCandidates(candidates, "", 2).length).toBe(2);
    expect(filterMentionCandidates(candidates, "@rev").map((c) => c.id)).toEqual(["1", "2", "3"]);
    expect(filterMentionCandidates(candidates, "table").map((c) => c.id)).toEqual(["3"]);
    expect(filterMentionCandidates(candidates, "rev", 0)).toEqual([]);
  });

  test("provides all 8 slash commands, extracts queries, filters, and parses invocations with aliases", () => {
    const zhCmds = getChatSlashCommands("zh-CN");
    const enCmds = getChatSlashCommands("en-US");
    expect(zhCmds.map((c) => c.id)).toEqual([
      "new",
      "compact",
      "summarize",
      "search",
      "diff",
      "terminal",
      "preview",
      "clear",
    ]);
    expect(enCmds[0].title).toBe("New conversation");
    expect(zhCmds[0].title).toBe("新建对话");

    expect(extractSlashQuery("/")).toBe("");
    expect(extractSlashQuery("  /comp")).toBe("comp");
    expect(extractSlashQuery("/search 关键字")).toBeNull();
    expect(extractSlashQuery("/Users/demo/file.ts")).toBeNull();
    expect(extractSlashQuery("普通消息 /compact")).toBeNull();

    expect(filterSlashCommands(zhCmds, "com").map((c) => c.id)).toEqual(["compact"]);
    expect(filterSlashCommands(zhCmds, "term").map((c) => c.id)).toEqual(["terminal"]);
    expect(filterSlashCommands(zhCmds, "终端").map((c) => c.id)).toEqual(["terminal"]);

    const parsed = parseSlashInvocation("/search 鉴权 401", zhCmds);
    expect(parsed?.id).toBe("search");
    expect(parsed?.rawCommand).toBe("/search");
    expect(parsed?.args).toBe("鉴权 401");

    const byAlias = parseSlashInvocation("/tldr 重点结论", zhCmds);
    expect(byAlias?.id).toBe("summarize");
    expect(byAlias?.args).toBe("重点结论");

    expect(parseSlashInvocation("/unknown foo", zhCmds)).toBeNull();
    expect(parseSlashInvocation("hello", zhCmds)).toBeNull();
  });

  test("identifies default titles and derives concise auto conversation titles", () => {
    expect(isDefaultConversationTitle("")).toBe(true);
    expect(isDefaultConversationTitle(null)).toBe(true);
    expect(isDefaultConversationTitle("新对话")).toBe(true);
    expect(isDefaultConversationTitle("New Conversation")).toBe(true);
    expect(isDefaultConversationTitle("Untitled")).toBe(true);
    expect(isDefaultConversationTitle("重构登录模块")).toBe(false);

    expect(deriveAutoConversationTitle("")).toBe("");
    expect(deriveAutoConversationTitle("  # **修复** `auth.ts` [401 报错](https://x.io)\n第二行日志")).toBe(
      "修复 auth.ts 401 报错",
    );
    expect(deriveAutoConversationTitle("@architect @dev 梳理多端同步协议")).toBe("梳理多端同步协议");
    expect(deriveAutoConversationTitle("/summarize 总结本次发布风险")).toBe("总结本次发布风险");
    const longTitle = deriveAutoConversationTitle("这是一个非常长的对话标题用于验证自动截断逻辑是否生效", 12);
    expect(Array.from(longTitle).length).toBeLessThanOrEqual(12);
    expect(longTitle.endsWith("…")).toBe(true);
  });

  test("buckets conversations by time with pinned priority and formats relative thread times", () => {
    const now = new Date(2026, 3, 15, 14, 30, 0); // 2026-04-15 14:30 local
    const iso = (y: number, m: number, d: number, hh: number, mm: number, ss = 0) =>
      new Date(y, m - 1, d, hh, mm, ss).toISOString();

    const list: ConversationItem[] = [
      makeConversation("c-earlier", iso(2025, 11, 2, 9, 0)),
      makeConversation("c-7d", iso(2026, 4, 11, 18, 0)),
      makeConversation("c-yest", iso(2026, 4, 14, 20, 15)),
      makeConversation("c-today-old", iso(2026, 4, 15, 9, 5)),
      makeConversation("c-today-new", iso(2026, 4, 15, 14, 25)),
      makeConversation("c-pinned-earlier", iso(2025, 10, 1, 8, 0)),
    ];

    const groups = groupConversationsByTime(list, {
      pinnedIds: ["c-pinned-earlier", "c-yest"],
      now,
      locale: "zh-CN",
    });
    expect(groups.map((g) => g.bucket)).toEqual(["pinned", "today", "last7Days", "earlier"]);
    expect(groups[0].label).toBe("置顶");
    expect(groups[0].conversations.map((c) => c.id)).toEqual(["c-pinned-earlier", "c-yest"]);
    expect(groups[1].conversations.map((c) => c.id)).toEqual(["c-today-new", "c-today-old"]);

    expect(formatRelativeThreadTime(iso(2026, 4, 15, 14, 29, 30), { now, locale: "zh-CN" })).toBe("刚刚");
    expect(formatRelativeThreadTime(iso(2026, 4, 15, 14, 29, 30), { now, locale: "en" })).toBe("Just now");
    expect(formatRelativeThreadTime(iso(2026, 4, 15, 14, 18), { now, locale: "zh-CN" })).toBe("12 分钟前");
    expect(formatRelativeThreadTime(iso(2026, 4, 15, 14, 18), { now, locale: "en" })).toBe("12m");
    expect(formatRelativeThreadTime(iso(2026, 4, 15, 9, 5), { now, locale: "zh-CN" })).toBe("09:05");
    expect(formatRelativeThreadTime(iso(2026, 4, 14, 20, 0), { now, locale: "zh-CN" })).toBe("昨天");
    expect(formatRelativeThreadTime(iso(2026, 4, 14, 20, 0), { now, locale: "en" })).toBe("Yesterday");
    expect(formatRelativeThreadTime(iso(2026, 4, 11, 18, 0), { now, locale: "zh-CN" })).toBe("4 天前");
    expect(formatRelativeThreadTime(iso(2026, 3, 2, 10, 0), { now, locale: "zh-CN" })).toBe("03-02");
    expect(formatRelativeThreadTime(iso(2025, 11, 2, 9, 0), { now, locale: "zh-CN" })).toBe("2025-11-02");
    expect(formatRelativeThreadTime("invalid", { now })).toBe("");
  });

  test("exports conversation transcript as Markdown with compaction dividers, tools, and optional thinking", () => {
    const baseMsgs: ChatMessage[] = [
      makeMessage({ id: "u1", role: "user", content: "请检查 fdb://page/spec-1" }),
      makeMessage({
        id: "a1",
        role: "assistant",
        bot_name: "FDBase 内置",
        thinking: "先读取文档再总结",
        tool_calls: [{ id: "tc1", name: "kb.read", status: "completed", summary: "读取 spec-1" }],
        content: "已核对完毕。",
      }),
    ];
    const { messages } = appendCompactionRecord(baseMsgs, {
      conversationId: "conv-1",
      summary: "压缩了 4 条早期讨论",
      compactedCount: 4,
      id: "cmp-md",
    });

    const mdZh = formatConversationAsMarkdown(
      { title: "架构评审", updated_at: "2026-04-15T14:30:00Z" },
      messages,
      { includeThinking: true, locale: "zh-CN" },
    );
    expect(mdZh).toContain("# 架构评审");
    expect(mdZh).toContain("## 用户");
    expect(mdZh).toContain("## FDBase 内置");
    expect(mdZh).toContain("<summary>思考过程</summary>");
    expect(mdZh).toContain("- `kb.read` [completed] — 读取 spec-1");
    expect(mdZh).toContain("> **已压缩 4 条历史消息**：压缩了 4 条早期讨论");
    expect(mdZh).not.toContain("<!-- fdb:compaction");

    const mdEn = formatConversationAsMarkdown({ title: "" }, baseMsgs, {
      includeThinking: false,
      includeToolCalls: false,
      locale: "en",
    });
    expect(mdEn).toContain("# Untitled Conversation");
    expect(mdEn).not.toContain("<details>");
    expect(mdEn).not.toContain("kb.read");
  });
});
