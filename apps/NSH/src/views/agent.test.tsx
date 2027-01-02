/**
 * Headless `nsh/test` suite for AgentWorkbenchView & SettingsView.
 * Covers `local_run_event` unpacking, `local_run_fallback`, no fake thread ID on failure,
 * keyboard listener cleanup, voice dictation closure, Worktree/UsageLimits/Fallback rendering,
 * PIPL compliance hard-locks, CJK git file diff selection, and worktree-to-terminal handoff.
 */
import { Storage } from "nsh";
import { describe, expect, open, type StubRequest, type StubResponse, test } from "nsh/test";
import { apiClient, configureApiClient } from "../lib/api";
import { setNativeBridgeForTest } from "../lib/native";
import type { GatewayModelItem, HarnessAgentInfo } from "../lib/types";
import { resolveEngineIconKey } from "../ui/EngineIcon";
import {
  inferAttachmentKind,
  normalizeLocalAttachmentPath,
  runAgentThreadAndMessageSearch,
} from "./agent/agentAssetOps";
import {
  appendCompactionRecord,
  appendMentionToken,
  applyEdgeEventToMessages,
  BUILTIN_ZEROCLAW_ENGINE_ID,
  createAgentWorkbenchStore,
  extractCompactionRecords,
  extractMentions,
  formatHarnessAgentName,
  mergeConversationMessages,
  PREFERRED_ENGINE_STORAGE_KEY,
  prepareMessagesForRegenerate,
  resolveAgentEngineIconId,
  resolveDefaultEngineSelection,
  sortAvailableHarnesses,
  truncateMessagesForEdit,
} from "./agent/agentState";
import {
  createAutoContinueState,
  formatAutoContinueRemaining,
  reduceAutoContinueState,
} from "./agent/AskUserQuestionCard";
import { extractFileLinksFromText, parseFileLinkTarget } from "./agent/chatFileLinks";
import {
  deriveAutoConversationTitle,
  extractFdbResourceRefs,
  getChatSlashCommands,
  isDefaultConversationTitle,
} from "./agent/chatWorkspaceRefs";
import {
  extractComposerMentionQuery,
  extractComposerSlashQuery,
  filterComposerSlashCommands,
  formatAttachmentSize,
  insertMentionOption,
  matchSlashSubmission,
} from "./agent/composerHelpers";
import { extractFdbUriRefs, parseFdbUri } from "./bots/MessageRichBlocks";
import { createConversationFindIndex, reanchorFindCursor } from "./agent/conversationFind";
import { createMessageEnterMotion } from "./agent/motionPresets";
import {
  classifyStreamError,
  classifyToolStep,
  computeContextUsageDisplay,
  computeTurnWorkSummary,
  createBoundedSummaryScroller,
  createDeltaCoalescer,
  createInitialReasoningCollapseState,
  createInitialStreamScrollFollowState,
  cycleNextEffort,
  dequeueFollowUp,
  enqueueFollowUp,
  formatApprovalPresentation,
  formatReasoningElapsed,
  formatToolDuration,
  groupConsecutiveToolSteps,
  groupGatewayModels,
  nestSubagentToolSteps,
  reduceReasoningCollapseState,
  removeQueuedFollowUp,
  resolveReasoningLiveSummary,
  resolveStreamScrollFollowState,
  resolveWriteToolChineseAction,
  stripSpaceUuidArtifacts,
  syncEffortForModel,
} from "./agent/zcodeChatModel";
import { buildPiplAudioStartRequest } from "./settings/AudioSettingsPane";

function jsonResp(body: unknown, status = 200): StubResponse {
  return {
    status,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

function sseResp(events: Array<{ event: string; data: unknown }>): StubResponse {
  return {
    status: 200,
    headers: { "content-type": "text/event-stream" },
    body: events
      .map((item) => `event: ${item.event}\ndata: ${JSON.stringify(item.data)}\n\n`)
      .join(""),
  };
}

const SAMPLE_GATEWAY_MODELS: GatewayModelItem[] = [
  {
    id: "claude-sonnet-4-5",
    display_name: "Claude Sonnet 4.5",
    provider_id: "prov-anthropic",
    provider_name: "Anthropic",
    provider_kind: "anthropic",
    capabilities: { thinking: true, vision: true, tool_use: true },
    context_window: 200_000,
    supported_effort_levels: ["off", "low", "medium", "high"],
    default_effort: "medium",
    is_default: true,
  },
  {
    id: "claude-haiku-4",
    display_name: "Claude Haiku 4",
    provider_id: "prov-anthropic",
    provider_name: "Anthropic",
    provider_kind: "anthropic",
    capabilities: { thinking: false, vision: true, tool_use: true },
    context_window: 200_000,
    supported_effort_levels: [],
    default_effort: null,
    is_default: false,
  },
  {
    id: "gpt-5",
    display_name: "GPT-5",
    provider_id: "prov-openai",
    provider_name: "OpenAI",
    provider_kind: "openai",
    capabilities: { thinking: true, vision: true, tool_use: true },
    context_window: 400_000,
    supported_effort_levels: ["low", "high"],
    default_effort: "high",
    is_default: false,
  },
];

describe("Agent Workbench pure reducers & store invariants", () => {
  test("extracts @mention and @all handles cleanly", () => {
    const prompt = appendMentionToken(appendMentionToken("请协作检查", "architect"), "all");
    expect(prompt).toContain("@architect");
    expect(prompt).toContain("@all");
    expect(extractMentions(prompt)).toEqual(["architect", "all"]);
  });

  test("unpacks local_run_event (text_delta, thinking_delta, tool_call, tool_result, permission_request, diff_patch, usage, done)", () => {
    const s1 = applyEdgeEventToMessages(
      [],
      [],
      {
        seq: 1,
        event_type: "local_run_event",
        ts_ms: 1000,
        payload: {
          runId: "r-local-1",
          type: "thinking_delta",
          text: "先检查文件结构",
        },
      },
      "conv-1",
    );
    expect(s1.messages.length).toBe(1);
    expect(s1.messages[0].thinking).toBe("先检查文件结构");
    expect(s1.finished).toBe(false);

    const s2 = applyEdgeEventToMessages(
      s1.messages,
      s1.permissions,
      {
        seq: 2,
        event_type: "local_run_event",
        ts_ms: 1001,
        payload: {
          runId: "r-local-1",
          type: "text_delta",
          text: "你好，正在分析代码…",
        },
      },
      "conv-1",
    );
    expect(s2.messages[0].content).toBe("你好，正在分析代码…");

    const s3 = applyEdgeEventToMessages(
      s2.messages,
      s2.permissions,
      {
        seq: 3,
        event_type: "local_run_event",
        ts_ms: 1002,
        payload: {
          runId: "r-local-1",
          type: "tool_call",
          toolCallId: "tc-1",
          toolName: "workspace.read_file",
        },
      },
      "conv-1",
    );
    expect(s3.messages[0].tool_calls?.length).toBe(1);
    expect(s3.messages[0].tool_calls?.[0].status).toBe("running");

    // tool_result must NOT crash (tItem/t shadowing fixed) and must format structured output
    const s4 = applyEdgeEventToMessages(
      s3.messages,
      s3.permissions,
      {
        seq: 4,
        event_type: "local_run_event",
        ts_ms: 1003,
        payload: {
          runId: "r-local-1",
          type: "tool_result",
          toolCallId: "tc-1",
          toolName: "workspace.read_file",
          output: { ok: true, lines: 42 },
          isError: false,
        },
      },
      "conv-1",
    );
    expect(s4.messages[0].tool_calls?.[0].status).toBe("completed");
    expect(s4.messages[0].tool_calls?.[0].output).toContain('"lines": 42');

    const s5 = applyEdgeEventToMessages(
      s4.messages,
      s4.permissions,
      {
        seq: 5,
        event_type: "local_run_event",
        ts_ms: 1004,
        payload: {
          runId: "r-local-1",
          type: "permission_request",
          requestId: "req-1",
          toolName: "workspace.write",
          title: "允许写入 README.md",
          input: { path: "README.md" },
        },
      },
      "conv-1",
    );
    expect(s5.permissions.length).toBe(1);
    expect(s5.permissions[0].requestId).toBe("req-1");
    expect(s5.permissions[0].payloadPreview).toContain("README.md");

    const s6 = applyEdgeEventToMessages(
      s5.messages,
      s5.permissions,
      {
        seq: 6,
        event_type: "local_run_event",
        ts_ms: 1005,
        payload: {
          runId: "r-local-1",
          type: "diff_patch",
          path: "README.md",
          diff: "+hello",
        },
      },
      "conv-1",
    );
    expect(s6.diffPatch).toBe("+hello");

    const s7 = applyEdgeEventToMessages(
      s6.messages,
      s6.permissions,
      {
        seq: 7,
        event_type: "local_run_event",
        ts_ms: 1006,
        payload: {
          runId: "r-local-1",
          type: "usage",
          usage: { inputTokens: 100, outputTokens: 50 },
        },
      },
      "conv-1",
    );
    expect(s7.usageUpdated).toBe(true);
    expect(s7.finished).toBe(false);

    const s8 = applyEdgeEventToMessages(
      s7.messages,
      s7.permissions,
      {
        seq: 8,
        event_type: "local_run_event",
        ts_ms: 1007,
        payload: {
          runId: "r-local-1",
          type: "done",
          stopReason: "end_turn",
        },
      },
      "conv-1",
    );
    expect(s8.finished).toBe(true);
    expect(s8.messages[0].streaming).toBe(false);
  });

  test("handles local_run_event error and local_run_fallback cleanly", () => {
    const fb = applyEdgeEventToMessages(
      [],
      [],
      {
        seq: 10,
        event_type: "local_run_fallback",
        ts_ms: 2000,
        payload: {
          runId: "r-2",
          fromEngine: "claude",
          toEngine: "codex",
          reason: "quota_exceeded",
        },
      },
      "conv-1",
    );
    expect(fb.fallbackNotice?.fromEngine).toBe("claude");
    expect(fb.fallbackNotice?.toEngine).toBe("codex");
    expect(fb.finished).toBe(false);

    const errRes = applyEdgeEventToMessages(
      [],
      [],
      {
        seq: 11,
        event_type: "local_run_event",
        ts_ms: 2001,
        payload: {
          runId: "r-2",
          type: "error",
          code: "CLI_FAILED",
          message: "process exited with code 1",
        },
      },
      "conv-1",
    );
    expect(errRes.finished).toBe(true);
    expect(errRes.messages[0].streaming).toBe(false);
    expect(errRes.messages[0].content).toContain("process exited with code 1");
  });

  test("merges server and persisted local harness messages without duplicates", () => {
    const merged = mergeConversationMessages(
      [
        {
          id: "m-1",
          conversation_id: "c-1",
          role: "user",
          content: "server msg",
          created_at: "2026-01-01T00:00:01Z",
        },
      ],
      [
        {
          id: "m-1",
          conversation_id: "c-1",
          role: "user",
          content: "server msg",
          created_at: "2026-01-01T00:00:01Z",
        },
        {
          id: "local-2",
          conversation_id: "c-1",
          role: "assistant",
          content: "local harness reply",
          created_at: "2026-01-01T00:00:02Z",
        },
      ],
    );
    expect(merged.length).toBe(2);
    expect(merged[1].id).toBe("local-2");
  });

  test("createNewThread surfaces error instead of creating fake thread-${Date.now()} ID", async () => {
    configureApiClient({
      getOrigin: () => "http://127.0.0.1:1",
      getToken: () => "test-token",
    });
    const store = createAgentWorkbenchStore();
    const created = await store.createNewThread("不应该创建假线程");
    expect(created).toBeNull();
    expect(store.conversations().some((c) => c.id.startsWith("thread-"))).toBe(false);
    expect(store.activeConversationId().startsWith("thread-")).toBe(false);
    expect(Boolean(store.threadError())).toBe(true);
    store.dispose();
  });

  test("viewing worktree diff does not overwrite activeWorktreeThreadId used by runStart", async () => {
    const capturedRunReqs: Record<string, unknown>[] = [];
    const capturedCreateReqs: Record<string, unknown>[] = [];
    setNativeBridgeForTest({
      worktreeCreate: async (req) => {
        capturedCreateReqs.push(req as unknown as Record<string, unknown>);
        return {
          threadId: req.threadId,
          repoRoot: req.repoRoot,
          worktreePath: `${req.repoRoot}/.worktrees/${req.threadId}`,
          branch: `agent/${req.threadId}`,
          baseRef: req.baseRef ?? null,
          dirty: false,
        };
      },
      worktreeDiff: async () => ({
        patch: "+diff",
        stats: { filesChanged: 1, added: 1, deleted: 0 },
      }),
      runStart: async (req) => {
        capturedRunReqs.push(req as unknown as Record<string, unknown>);
        return { runId: "run-wt-1" };
      },
    });
    const store = createAgentWorkbenchStore();
    store.repoRoot.set("/workspace/demo");
    store.activeConversationId.set("conv-real-1");
    store.selectedEngineId.set("harness:claude");

    await store.createWorktree("wt-primary", "main");
    expect(capturedCreateReqs[0]?.baseRef).toBe("main");
    expect(store.activeWorktreeThreadId()).toBe("wt-primary");

    // Inspecting another worktree's diff must NOT clobber activeWorktreeThreadId
    await store.loadDiff("wt-other", null);
    expect(store.diffThreadId()).toBe("wt-other");
    expect(store.activeWorktreeThreadId()).toBe("wt-primary");

    await store.sendPrompt("检查代码");
    expect(capturedRunReqs[0]?.threadId).toBe("wt-primary");
    expect(capturedRunReqs[0]?.serverId).toBe("local");
    store.dispose();
    setNativeBridgeForTest(null);
  });

  test("persists local harness transcript across conversation switches", async () => {
    configureApiClient({
      getOrigin: () => "http://127.0.0.1:1",
      getToken: () => "test-token",
    });
    setNativeBridgeForTest({
      runStart: async () => ({ runId: "run-persist-1" }),
    });
    const store = createAgentWorkbenchStore();
    store.repoRoot.set("/workspace/demo");
    store.activeConversationId.set("conv-local-a");
    store.selectedEngineId.set("harness:claude");

    await store.sendPrompt("hello local harness");
    store.handleEdgeEvent({
      seq: 1,
      event_type: "local_run_event",
      ts_ms: 1000,
      payload: { runId: "run-persist-1", type: "text_delta", text: "persisted answer" },
    });
    store.handleEdgeEvent({
      seq: 2,
      event_type: "local_run_event",
      ts_ms: 1001,
      payload: { runId: "run-persist-1", type: "done" },
    });
    expect(store.messages().some((m) => m.content.includes("persisted answer"))).toBe(true);

    // Switch away to another thread, then switch back -> local transcript must remain intact
    await store.selectConversation("conv-local-b");
    expect(store.messages().length).toBe(0);
    await store.selectConversation("conv-local-a");
    expect(store.messages().some((m) => m.content.includes("persisted answer"))).toBe(true);

    store.dispose();
    setNativeBridgeForTest(null);
  });

  test("enforces PIPL compliance hard-lock on audioStart payload", () => {
    const req = buildPiplAudioStartRequest({
      mode: "system_and_mic",
      consentMode: "explicit_banner",
      deviceId: "mic-1",
    });
    expect(req.enableCrossMeetingVoiceprint).toBe(false);
    expect(req.consentMode).toBe("explicit_banner");
  });

  test("zcodeChatModel: delta coalescing, reasoning auto-collapse, tool grouping, model-effort sync & queue", () => {
    // 1. Delta coalescer batches text & thinking cleanly
    const flushed: { text: string; thinking: string }[] = [];
    const coalescer = createDeltaCoalescer((chunk) => flushed.push(chunk), 50);
    coalescer.pushThinking("步骤一");
    coalescer.pushThinking("，步骤二");
    coalescer.pushText("答案");
    expect(coalescer.hasPending()).toBe(true);
    coalescer.flush();
    expect(flushed).toEqual([{ text: "答案", thinking: "步骤一，步骤二" }]);
    expect(coalescer.hasPending()).toBe(false);
    coalescer.dispose();

    // 2. Reasoning defaults collapsed even while streaming, and strictly preserves manual override
    const r0 = createInitialReasoningCollapseState(true);
    expect(r0.expanded).toBe(false);
    const r1 = reduceReasoningCollapseState(r0, { type: "sync_streaming", streaming: false });
    expect(r1.expanded).toBe(false);
    const r2 = reduceReasoningCollapseState(r1, { type: "toggle" });
    expect(r2.expanded).toBe(true);
    expect(r2.userToggled).toBe(true);
    const r3 = reduceReasoningCollapseState(r2, { type: "sync_streaming", streaming: true });
    const r4 = reduceReasoningCollapseState(r3, { type: "sync_streaming", streaming: false });
    expect(r4.expanded).toBe(true);

    expect(formatReasoningElapsed(3400)).toBe("3.4s");
    expect(formatReasoningElapsed(72000)).toBe("1m 12s");
    expect(formatToolDuration(140)).toBe("140ms");
    expect(formatToolDuration(2350)).toBe("2.4s");
    expect(resolveReasoningLiveSummary("第一行\n\n最新思考行  \n")).toBe("最新思考行");

    // 3. Consecutive read/search tool grouping leaves mutating & approval steps standalone
    const blocks = groupConsecutiveToolSteps([
      { id: "t1", name: "workspace.read_file", status: "completed", durationMs: 100 },
      { id: "t2", name: "core.workspace.search", status: "completed", durationMs: 250 },
      { id: "t3", name: "workspace.write_file", status: "completed", durationMs: 80 },
      { id: "t4", name: "grep_search", status: "running" },
    ]);
    expect(blocks.length).toBe(3);
    expect(blocks[0].kind).toBe("group");
    if (blocks[0].kind === "group") {
      expect(blocks[0].steps.length).toBe(2);
      expect(blocks[0].totalDurationMs).toBe(350);
    }
    expect(blocks[1].kind).toBe("single");
    expect(blocks[2].kind).toBe("single");

    // 4. Model grouping, effort synchronization & context usage formatting
    const grouped = groupGatewayModels(SAMPLE_GATEWAY_MODELS, "", ["gpt-5"]);
    expect(grouped.recent.map((m) => m.id)).toEqual(["gpt-5"]);
    expect(grouped.groups.map((g) => g.providerName)).toEqual(["Anthropic", "OpenAI"]);

    const searchFiltered = groupGatewayModels(SAMPLE_GATEWAY_MODELS, "openai");
    expect(searchFiltered.totalMatches).toBe(1);
    expect(searchFiltered.groups[0].models[0].id).toBe("gpt-5");

    expect(syncEffortForModel(SAMPLE_GATEWAY_MODELS[2], "medium")).toBe("high");
    expect(syncEffortForModel(SAMPLE_GATEWAY_MODELS[1], "high")).toBe("off");
    expect(cycleNextEffort(["off", "low", "medium", "high"], "medium")).toBe("high");
    expect(cycleNextEffort(["off", "low", "medium", "high"], "high")).toBe("off");

    const ctx = computeContextUsageDisplay(40_000, 200_000);
    expect(ctx?.label).toBe("40K / 200K (20%)");
    expect(ctx?.tone).toBe("neutral");

    // 5. Queued follow-up message FIFO state
    const q1 = enqueueFollowUp([], "先跑测试", 1000);
    const q2 = enqueueFollowUp(q1, "再检查样式", 1001);
    expect(q2.length).toBe(2);
    const { next, rest } = dequeueFollowUp(q2);
    expect(next?.text).toBe("先跑测试");
    expect(rest.length).toBe(1);
    expect(removeQueuedFollowUp(rest, rest[0].id).length).toBe(0);
  });

  test("sendPrompt forwards provider_id, model_override, and reasoning_effort to streamChat and handles thinking_delta SSE", async () => {
    const capturedPayloads: Record<string, unknown>[] = [];
    const origStreamChat = apiClient.streamChat;
    apiClient.streamChat = async (_convId, payload, onEvent) => {
      capturedPayloads.push(payload as Record<string, unknown>);
      onEvent({ type: "thinking_delta", delta: "正在推演方案", elapsed_ms: 1200 });
      onEvent({ type: "delta", text: "最终答复" });
      onEvent({ type: "completed", usage: { total_tokens: 3200 } });
    };
    try {
      const store = createAgentWorkbenchStore();
      store.activeConversationId.set("conv-stream-1");
      store.gatewayModels.set(SAMPLE_GATEWAY_MODELS);
      store.selectGatewayModel(SAMPLE_GATEWAY_MODELS[2]); // GPT-5 (prov-openai, default_effort: high)

      await store.sendPrompt("请核对契约字段");
      expect(capturedPayloads.length).toBe(1);
      expect(capturedPayloads[0].provider_id).toBe("prov-openai");
      expect(capturedPayloads[0].model_override).toBe("gpt-5");
      expect(capturedPayloads[0].reasoning_effort).toBe("high");
      expect("model" in capturedPayloads[0]).toBe(false);

      const assistantMsg = store.messages().find((m) => m.role === "assistant");
      expect(assistantMsg?.thinking).toBe("正在推演方案");
      expect(assistantMsg?.thinking_done).toBe(true);
      expect(assistantMsg?.content).toBe("最终答复");
      expect(store.contextUsedTokens()).toBe(3200);
      store.dispose();
    } finally {
      apiClient.streamChat = origStreamChat;
    }
  });

  test("sendPrompt handles server wire tool_started/tool_completed events without throwing", async () => {
    const origStreamChat = apiClient.streamChat;
    apiClient.streamChat = async (_convId, _payload, onEvent) => {
      onEvent({
        type: "tool_started",
        tool_name: "kb_search",
        arguments: { query: "roadmap" },
      });
      onEvent({
        type: "tool_completed",
        output: {
          tool_name: "kb_search",
          ok: true,
          summary: "Found 3 matching pages",
          data: { duration_ms: 42 },
        },
      });
      onEvent({ type: "delta", text: "已查阅文档并整理结论。" });
      onEvent({
        type: "completed",
        message: {
          id: "msg-server-1",
          conversation_id: "conv-wire-1",
          role: "assistant",
          content: "已查阅文档并整理结论。",
          created_at: new Date().toISOString(),
          metadata_json: {
            thinking: "检索知识库确认条目",
            thinking_elapsed_ms: 350,
          },
        },
        usage: { total_tokens: 512 },
      });
    };
    try {
      const store = createAgentWorkbenchStore();
      store.activeConversationId.set("conv-wire-1");
      await store.sendPrompt("查一下 roadmap");

      const assistantMsg = store.messages().find((m) => m.role === "assistant");
      expect(assistantMsg?.tool_calls?.length).toBe(1);
      expect(assistantMsg?.tool_calls?.[0].name).toBe("kb_search");
      expect(assistantMsg?.tool_calls?.[0].status).toBe("completed");
      expect(assistantMsg?.tool_calls?.[0].summary).toBe("Found 3 matching pages");
      expect(assistantMsg?.tool_calls?.[0].duration_ms).toBe(42);
      expect(assistantMsg?.thinking).toBe("检索知识库确认条目");
      expect(assistantMsg?.thinking_elapsed_ms).toBe(350);
      expect(assistantMsg?.thinking_done).toBe(true);
      store.dispose();
    } finally {
      apiClient.streamChat = origStreamChat;
    }
  });

  test("Z-03: resolves zeroclaw icon to fdbase.svg, defaults & pins zeroclaw on empty PATH, and persists external CLI switch", async () => {
    // 1. Icon resolution reuses fdbase.svg without extra wrappers
    expect(resolveAgentEngineIconId("zeroclaw")).toBe("fdbase");
    expect(resolveAgentEngineIconId("harness:zeroclaw")).toBe("fdbase");
    expect(resolveAgentEngineIconId("builtin")).toBe("fdbase");
    expect(resolveEngineIconKey(resolveAgentEngineIconId("harness:zeroclaw"))).toBe("fdbase");
    expect(resolveEngineIconKey(resolveAgentEngineIconId("zeroclaw"))).toBe("fdbase");
    expect(resolveEngineIconKey(resolveAgentEngineIconId("harness:claude"))).toBe("claude");
    expect(resolveEngineIconKey(resolveAgentEngineIconId("harness:codex"))).toBe("codex");

    // 2. Empty PATH (only built-in zeroclaw available) -> pinned at top & selected by default in local workspace mode
    const emptyPathHarnesses: HarnessAgentInfo[] = [
      { id: "claude", name: "Claude Code", tier: "L1", command: "claude", available: false },
      { id: "codex", name: "Codex", tier: "L1", command: "codex", available: false },
      { id: "zeroclaw", name: "ZeroClaw", tier: "L1", command: "zeroclaw", available: true },
    ];
    expect(formatHarnessAgentName(emptyPathHarnesses[2])).toBe("FDBase 内置");

    const sortedEmpty = sortAvailableHarnesses(emptyPathHarnesses, null);
    expect(sortedEmpty.map((h) => h.id)).toEqual(["zeroclaw"]);
    expect(sortedEmpty[0].name).toBe("FDBase 内置");
    expect(
      resolveDefaultEngineSelection({
        harnesses: emptyPathHarnesses,
        hasLocalWorkspace: true,
        preferredEngineId: null,
        currentEngineId: "space:default",
        userTouched: false,
      }),
    ).toBe(BUILTIN_ZEROCLAW_ENGINE_ID);

    // End-to-end store test with empty PATH + local trusted folder
    await Storage.setItem(PREFERRED_ENGINE_STORAGE_KEY, "");
    configureApiClient({
      getOrigin: () => "http://127.0.0.1:1",
      getToken: () => "test-token",
    });
    setNativeBridgeForTest({
      harnessRegistry: async () => emptyPathHarnesses,
      trustList: async () => [{ path: "/workspace/empty-path", level: "standard", label: "Local" }],
    });
    const emptyStore = createAgentWorkbenchStore();
    await emptyStore.loadThreads();
    expect(emptyStore.selectedEngineId()).toBe(BUILTIN_ZEROCLAW_ENGINE_ID);
    expect(emptyStore.selectedEngineLabel()).toBe("FDBase 内置");
    expect(emptyStore.availableHarnesses()[0]?.id).toBe("zeroclaw");
    emptyStore.dispose();

    // 3. External CLIs installed -> one-click switch & preference remembered across reloads
    const withExternalHarnesses: HarnessAgentInfo[] = [
      { id: "zeroclaw", name: "ZeroClaw", tier: "L1", command: "zeroclaw", available: true },
      { id: "claude", name: "Claude Code", tier: "L1", command: "claude", available: true },
      { id: "codex", name: "Codex", tier: "L1", command: "codex", available: true },
    ];
    setNativeBridgeForTest({
      harnessRegistry: async () => withExternalHarnesses,
      trustList: async () => [{ path: "/workspace/with-cli", level: "standard", label: "Local" }],
    });
    const switchStore = createAgentWorkbenchStore();
    await switchStore.loadThreads();
    switchStore.selectEngine("harness:claude");
    expect(switchStore.selectedEngineId()).toBe("harness:claude");
    expect(switchStore.availableHarnesses()[0]?.id).toBe("claude");
    switchStore.dispose();

    // Fresh store instance reloads remembered preference from Storage
    const reloadedStore = createAgentWorkbenchStore();
    await reloadedStore.loadThreads();
    expect(reloadedStore.selectedEngineId()).toBe("harness:claude");
    expect(reloadedStore.selectedEngineLabel()).toBe("Claude Code");
    expect(reloadedStore.availableHarnesses()[0]?.id).toBe("claude");
    reloadedStore.selectEngine("harness:codex");
    reloadedStore.dispose();

    const reloadedCodex = createAgentWorkbenchStore();
    await reloadedCodex.loadThreads();
    expect(reloadedCodex.selectedEngineId()).toBe("harness:codex");
    expect(reloadedCodex.availableHarnesses()[0]?.id).toBe("codex");
    reloadedCodex.dispose();

    // 4. External CLIs removed again -> gracefully falls back to built-in zeroclaw
    setNativeBridgeForTest({
      harnessRegistry: async () => emptyPathHarnesses,
      trustList: async () => [{ path: "/workspace/empty-path", level: "standard", label: "Local" }],
    });
    const fallbackStore = createAgentWorkbenchStore();
    await fallbackStore.loadThreads();
    expect(fallbackStore.selectedEngineId()).toBe(BUILTIN_ZEROCLAW_ENGINE_ID);
    fallbackStore.dispose();

    // Clean up storage & bridge
    await Storage.setItem(PREFERRED_ENGINE_STORAGE_KEY, "");
    setNativeBridgeForTest(null);
  });

  test("formats server write-tool approvals into Chinese actions with concise tool code and strips bare UUIDs", () => {
    const uuid = "550e8400-e29b-41d4-a716-446655440000";
    const cal = formatApprovalPresentation({
      title: "Execute tool: calendar_create_event",
      toolName: "tool.calendar_create_event",
      payloadPreview: `Agent requested write tool 'calendar_create_event' (Create a calendar event) in space ${uuid}`,
    });
    expect(cal.title).toBe("创建日程");
    expect(cal.toolCode).toBe("calendar_create_event");
    expect(cal.payloadPreview).toBe("请求执行「创建日程」，等待人工确认");
    expect(cal.payloadPreview).not.toContain(uuid);
    expect(cal.title).not.toContain("Execute tool");

    const mem = formatApprovalPresentation({
      title: "Execute tool: memory_ingest",
      payloadPreview: `Agent requested write tool 'memory_ingest' (写入项目关键决策记忆) in space ${uuid}`,
    });
    expect(mem.title).toBe("写入空间记忆");
    expect(mem.toolCode).toBe("memory_ingest");
    expect(mem.payloadPreview).toBe("写入项目关键决策记忆");

    const node = formatApprovalPresentation({
      title: "Execute tool: node_run_task",
      toolName: "node_run_task",
      payloadPreview: `在节点 mac-studio 上运行测试 in space ${uuid}`,
    });
    expect(node.title).toBe("委托本机节点执行任务");
    expect(node.toolCode).toBe("node_run_task");
    expect(node.payloadPreview).toBe("在节点 mac-studio 上运行测试");
    expect(node.payloadPreview).not.toContain(uuid);

    expect(resolveWriteToolChineseAction("tool.table_create_record")).toBe("写入数据表记录");
    expect(stripSpaceUuidArtifacts(`更新记录 in space ${uuid}`)).toBe("更新记录");
  });
});

describe("AgentWorkbenchView & SettingsView headless UI", () => {
  test("renders AgentWorkbenchView, Worktree usageLimits & fallbackProfiles, cleans up keymap bindings, handles voice & HITL", async () => {
    const app = await open("./agent/AgentTestHarness.tsx", {
      width: 1360,
      height: 860,
      locale: "zh-Hans-CN",
    });
    await app.waitFor("id:agent-workbench-view");

    // Global Side Pane starts CLOSED by default (shared store.inspectorOpen)
    expect(app.shows("id:sidepane-tab-bar")).toBe(false);
    // Single unified composer: duplicate agent-steer-input is permanently removed (ZC-06)
    expect(app.shows("id:agent-steer-input")).toBe(false);
    // Single global TitleBar toggle: duplicate ChatStreamHeader inspector toggle is permanently removed
    expect(app.shows("id:agent-inspector-toggle-btn")).toBe(false);

    // Track keymap.bind() count before/after opening & closing pickers and search (proving 0 leaked listeners)
    const readKeybinds = () => {
      const entry = app.texts().find((s) => s.startsWith("keybinds:"));
      return entry ? Number(entry.slice("keybinds:".length)) : -1;
    };
    const baseKeybinds = readKeybinds();
    expect(baseKeybinds).toBe(2); // ChatStreamPane ⌘F + single shared EscapeDismissStack root listener

    await app.press("id:agent-mention-trigger");
    await app.waitFor("id:agent-mention-picker");
    await app.waitUntil(() => readKeybinds() > baseKeybinds);
    await app.keyboard.press("Escape");
    await app.waitUntil(() => !app.shows("id:agent-mention-picker"));
    // Closing the popover restores focus to ZCodeComposer (ZC-06), binding focused-composer shortcuts
    const steadyKeybinds = readKeybinds();

    // Opening & closing mention picker repeatedly must return strictly to steadyKeybinds (0 leaks)
    await app.press("id:agent-mention-trigger");
    await app.waitFor("id:agent-mention-picker");
    await app.keyboard.press("Escape");
    await app.waitUntil(() => !app.shows("id:agent-mention-picker"));
    await app.waitUntil(() => readKeybinds() === steadyKeybinds);

    await app.press("id:agent-engine-trigger");
    await app.waitFor("id:agent-engine-picker");
    await app.press("id:engine-opt-claude");
    expect(app.shows("id:agent-engine-picker")).toBe(false);
    await app.waitUntil(() => readKeybinds() === steadyKeybinds);

    // Open @mention picker and insert @all
    await app.press("id:agent-mention-trigger");
    await app.waitFor("id:agent-mention-picker");
    await app.press("id:mention-all-btn");
    expect(app.shows("id:agent-mention-picker")).toBe(false);
    await app.waitUntil(() => readKeybinds() === steadyKeybinds);

    // Always-visible WeChat top search bar: typing registers inline-edit Escape, pressing Escape clears query cleanly with 0 leaked keybinds
    await app.waitFor("id:agent-thread-search");
    await app.type("id:agent-thread-search", "测试过滤");
    await app.waitUntil(() => app.value("id:agent-thread-search") === "测试过滤");
    await app.keyboard.press("Escape");
    await app.waitUntil(() => app.value("id:agent-thread-search") === "");
    await app.waitUntil(() => readKeybinds() === baseKeybinds);

    // Voice dictation when unavailable surfaces warning notice instead of silently recording
    await app.press("id:agent-voice-toggle");
    await app.waitFor("text:未检测到本机语音转写引擎，请先安装本地 ASR CLI");

    // When ASR becomes available & transcript arrives, voiceDictationDispatch inserts prompt
    await app.press("id:harness-toggle-voice-avail");
    await app.press("id:harness-emit-voice");
    await app.waitUntil(() => app.texts().includes("log:voiceDispatch:请检查工作树差异"));

    // Open global Side Pane via shared toggle -> opens New Tab, launch Changes (Diff) -> shows CJK filename chip
    await app.press("id:harness-toggle-inspector");
    await app.waitFor("id:sidepane-new-tab-launcher");
    await app.press("id:sidepane-launcher-card-primary:changes");
    await app.waitFor("text:中文说明.md");
    await app.press("text:中文说明.md");
    await app.waitUntil(() => app.texts().includes("log:gitDiff:中文说明.md"));

    // Open New Tab -> `...` overflow -> Worktrees -> verifies usageLimits & fallbackProfiles rendering
    await app.press("id:sidepane-new-tab-btn");
    await app.waitFor("id:sidepane-newtab-overflow-trigger");
    await app.press("id:sidepane-newtab-overflow-trigger");
    await app.waitFor("id:sidepane-overflow-item-overflow:worktrees");
    await app.press("id:sidepane-overflow-item-overflow:worktrees");
    await app.waitFor("id:worktree-usage-limits-card");
    await app.waitFor("id:worktree-fallback-card");
    const wtTexts = app.texts().join(" ");
    expect(wtTexts).toContain("42000 / 100000");
    expect(wtTexts).toContain("12000");
    expect(wtTexts).not.toContain("undefined");
    expect(wtTexts).toContain("Primary Neon");
    expect(wtTexts).toContain("可用");
    expect(wtTexts).toContain("Backup Claude");
    expect(wtTexts).toContain("冷却中 45s");

    // Open worktree directly in Terminal -> auto-spawns PTY in worktree cwd
    await app.waitFor("id:worktree-open-term-feat-ui");
    await app.press("id:worktree-open-term-feat-ui");
    await app.waitUntil(() =>
      app.texts().includes("log:ptySpawn:/workspace/demo/.worktrees/feat-ui"),
    );

    // Collapse Side Pane via global toggle
    await app.press("id:harness-toggle-inspector");
    expect(app.shows("id:sidepane-tab-bar")).toBe(false);

    // Trigger simulated local_run_event permission_request and approve once
    await app.press("id:harness-emit-perm");
    await app.waitFor("id:hitl-card-req-42");
    await app.press("id:hitl-once-req-42");
    await app.waitUntil(() => app.texts().includes("log:perm:req-42:approve_once"));
    expect(app.texts()).toContain("log:perm:req-42:approve_once");
  });

  test("navigates Codync SettingsView Appearance, Trust Finder reveal, PIPL audio, and Diagnostics copy", async () => {
    const app = await open("./agent/AgentTestHarness.tsx", {
      width: 1360,
      height: 860,
      locale: "zh-Hans-CN",
    });
    await app.press("id:harness-tab-settings");
    await app.waitFor("id:settings-view");
    await app.waitFor("id:settings-back-btn");
    await app.waitFor("id:settings-group-basic");
    await app.waitFor("id:settings-group-agent");
    await app.waitFor("id:settings-group-device");
    await app.waitFor("id:settings-group-system");
    // Default landing section is General (language, proxy/CA, updater)
    await app.waitFor("id:general-settings-pane");
    await app.waitFor("id:servers-network-proxy-card");
    await app.waitFor("id:updater-section");

    // Navigate to 外观 section in redesigned SettingsView (default section is General)
    await app.press("id:settings-nav-appearance");
    await app.waitFor("id:appearance-mode-dark");
    await app.press("id:appearance-mode-dark");
    await app.press("id:appearance-mode-system");

    // Permissions & trusted folders -> reveal in Finder
    await app.press("id:settings-nav-permissions");
    await app.waitFor("id:trust-reveal-/workspace/demo");
    await app.press("id:trust-reveal-/workspace/demo");
    await app.waitUntil(() => app.texts().includes("log:reveal:/workspace/demo"));

    // Open 会议录音 & verify PIPL hard-lock
    await app.press("id:settings-nav-audio");
    await app.waitFor("id:pipl-compliance-notice");
    expect(app.texts().join(" ")).toContain("跨会议声纹已关闭");

    // Acknowledge PIPL consent and start recording -> verifies enableCrossMeetingVoiceprint=false
    await app.press("id:pipl-consent-switch");
    await app.press("id:audio-start-btn");
    await app.waitUntil(() =>
      app.texts().includes("log:audioStart:mic:explicit_banner:vp=false"),
    );

    // Add Tencent Meeting watch folder preset
    await app.press("id:watch-tencent-preset-btn");
    await app.waitUntil(() =>
      app.texts().some((line) => line.startsWith("log:watchAdd:")),
    );

    // Diagnostics -> copy redacted snapshot with `已复制` feedback
    await app.press("id:settings-nav-diagnostics");
    await app.waitFor("id:diag-copy-btn");
    await app.press("id:diag-copy-btn");
    await app.waitFor("text:已复制");
  });

  test("ZCode UX: ReasoningBlock streaming & auto-collapse, ToolGroupBlock grouping, ModelSelector + ThoughtLevel sync, and queued follow-up", async () => {
    const app = await open("./agent/AgentTestHarness.tsx", {
      width: 1360,
      height: 860,
      platform: "macos",
      locale: "zh-Hans-CN",
      network: {
        "GET */api/v1/gateway/models": jsonResp({ models: SAMPLE_GATEWAY_MODELS }),
        "GET */api/v1/conversations*": jsonResp([
          {
            id: "conv-zcode-1",
            space_id: "default",
            title: "ZCode 联调会话",
            updated_at: "2026-04-02T10:00:00Z",
          },
        ]),
        "GET */api/v1/conversations/conv-zcode-1/messages": jsonResp([]),
        "GET */api/v1/spaces/default/bots": jsonResp([]),
        "GET */api/v1/approvals*": jsonResp([
          {
            id: "apr-srv-cal",
            title: "Execute tool: calendar_create_event",
            tool_name: "tool.calendar_create_event",
            payload_preview:
              "Agent requested write tool 'calendar_create_event' (Create a calendar event) in space 550e8400-e29b-41d4-a716-446655440000",
            status: "pending",
            created_at: "2026-04-02T10:00:00Z",
          },
        ]),
      },
    });
    await app.waitFor("id:agent-workbench-view");

    // 0. Server write-tool approval card renders humanized Chinese action + concise tool code without bare UUID
    await app.waitFor("id:server-approval-apr-srv-cal");
    const approvalTexts = app.texts().join(" ");
    expect(approvalTexts).toContain("创建日程");
    expect(approvalTexts).toContain("calendar_create_event");
    expect(approvalTexts).not.toContain("Execute tool:");
    expect(approvalTexts).not.toContain("550e8400-e29b-41d4-a716-446655440000");

    // 1. Default gateway model loaded -> shows display_name, effort level (中), and context window (200K)
    await app.waitUntil(() => app.texts().includes("Claude Sonnet 4.5"));
    expect(app.texts()).toContain("中");
    await app.waitFor("id:agent-context-usage");
    expect(app.texts()).toContain("200K");

    // 2. Open ModelSelectorPopover -> provider groups, capability badges, search, and ThoughtLevel sync
    await app.press("id:agent-engine-trigger");
    await app.waitFor("id:agent-engine-picker");
    expect(app.texts()).toContain("Anthropic");
    expect(app.texts()).toContain("OpenAI");
    expect(app.texts()).toContain("思考");
    expect(app.texts()).toContain("视觉");
    expect(app.texts()).toContain("工具");

    await app.type("id:agent-model-search", "GPT");
    await app.waitFor("id:agent-model-opt-gpt-5");
    await app.press("id:agent-model-opt-gpt-5");
    expect(app.shows("id:agent-engine-picker")).toBe(false);

    // Switching to GPT-5 syncs effort to its default (`高`) and updates context window (`400K`)
    await app.waitUntil(() => app.texts().includes("GPT-5"));
    expect(app.texts()).toContain("高");
    expect(app.texts()).toContain("400K");

    // Cycle ThoughtLevel (`高` -> `低` -> `高`)
    await app.press("id:agent-effort-cycle");
    await app.waitUntil(() => app.texts().includes("低"));

    // 3. ReasoningBlock defaults collapsed while streaming with live tail excerpt capsule
    await app.press("id:harness-emit-thinking-start");
    await app.waitFor("id:agent-msg-run-zcode-1-reasoning");
    expect(app.shows("id:agent-msg-run-zcode-1-reasoning-content")).toBe(false);
    await app.waitFor("id:agent-msg-run-zcode-1-reasoning-preview");
    expect(app.texts().join(" ")).toContain("第二步：核对工具调用分组规则");

    // 4. Consecutive read/search tools group into collapsible ToolGroupBlock
    await app.press("id:harness-emit-tool-group");
    await app.waitFor("id:agent-msg-run-zcode-1-group-toggle");
    expect(app.texts().join(" ")).toContain("已读取 2 项资源");
    await app.press("id:agent-msg-run-zcode-1-group-toggle");
    await app.waitFor("id:agent-msg-run-zcode-1-group-list");
    expect(app.texts()).toContain("读取 ChatStreamPane.tsx");
    expect(app.texts()).toContain("检索 Tone UI 规范");

    // Finish turn -> completed turn rolls up cleanly into compact 「已工作 Ns」 collapsible
    await app.press("id:harness-emit-thinking-done");
    await app.waitFor("id:agent-msg-run-zcode-1-turn-work-toggle");
    expect(app.shows("id:agent-msg-run-zcode-1-turn-work-content")).toBe(false);
    expect(app.texts().join(" ")).toContain("已工作");

    // Expand outer rollup, then manually expand ReasoningBlock inside
    await app.press("id:agent-msg-run-zcode-1-turn-work-toggle");
    await app.waitFor("id:agent-msg-run-zcode-1-turn-work-content");
    expect(app.texts().join(" ")).toContain("已思考 1.4s");
    await app.press("id:agent-msg-run-zcode-1-reasoning-toggle");
    await app.waitFor("id:agent-msg-run-zcode-1-reasoning-content");

    // 5. Queued follow-up message while actively streaming a local harness run
    await app.press("id:agent-engine-trigger");
    await app.waitFor("id:engine-opt-claude");
    await app.press("id:engine-opt-claude");
    await app.type("id:agent-composer-input", "第一条实时任务");
    await app.press("id:agent-send-btn");
    await app.waitFor("id:agent-cancel-btn");

    await app.type("id:agent-composer-input", "第二条排队跟进");
    await app.waitFor("id:agent-enqueue-btn");
    await app.press("id:agent-enqueue-btn");
    await app.waitFor("id:agent-queue-bar");
    expect(app.texts()).toContain("第二条排队跟进");

    // Cancel active stream cleanly
    await app.press("id:agent-cancel-btn");
    await app.waitFor("id:agent-send-btn");
  });

  test("Wave C unit contracts: scroll-aware coalescing, Live-Only motion, subagent nesting, AskUserQuestion 5m auto-continue, path:line guard, find cache, error recovery, ZeroClaw pinning, Git/Worktree & Runtime epoch", async () => {
    // 1. ZC-02: Scroll-aware delta coalescer (16ms at bottom -> 80ms away -> immediate flush on return)
    const chunks: { text: string; thinking: string }[] = [];
    const coalescer = createDeltaCoalescer((c) => chunks.push(c), { windowMs: 16, awayWindowMs: 80 });
    expect(coalescer.getWindowMs()).toBe(16);
    coalescer.setAwayFromBottom(true);
    expect(coalescer.getWindowMs()).toBe(80);
    coalescer.pushText("hello ");
    coalescer.pushText("world");
    expect(chunks.length).toBe(0);
    // Returning to bottom flushes immediately without dropping a single character
    coalescer.setAwayFromBottom(false);
    expect(chunks).toEqual([{ text: "hello world", thinking: "" }]);
    coalescer.dispose();

    // Scroll-follow ownership state machine: >48px away accumulates unread without hijacking
    let sf = createInitialStreamScrollFollowState();
    sf = resolveStreamScrollFollowState(sf, { type: "scroll", offsetY: 120, now: 1000 });
    expect(sf.following).toBe(false);
    for (let i = 0; i < 50; i += 1) {
      sf = resolveStreamScrollFollowState(sf, { type: "new_content", count: 1 });
    }
    expect(sf.following).toBe(false);
    expect(sf.unreadCount).toBe(50);
    sf = resolveStreamScrollFollowState(sf, { type: "jump_to_bottom" });
    expect(sf.following).toBe(true);
    expect(sf.unreadCount).toBe(0);

    // 2. ZC-14: Live-Only motion guard returns static style when isLive=false
    const histMotion = createMessageEnterMotion(false);
    expect(histMotion.style).toEqual({});

    // 3. ZC-04 & ZC-26: Tool classification, subagent child nesting & turn work summary
    expect(classifyToolStep({ name: "workspace.write_file" })).toBe("edit");
    expect(classifyToolStep({ name: "shell.exec" })).toBe("execute");
    expect(classifyToolStep({ name: "mcp.github__list_prs" })).toBe("mcp");
    expect(classifyToolStep({ name: "invoke_subagent", subagentType: "reviewer" })).toBe("subagent");

    const nested = nestSubagentToolSteps([
      { id: "sub-1", name: "invoke_subagent", subagentType: "auditor", status: "completed", durationMs: 400 },
      { id: "child-1", name: "workspace.read_file", parentToolCallId: "sub-1", status: "completed", durationMs: 80 },
      { id: "child-2", name: "grep_search", parentToolCallId: "sub-1", status: "completed", durationMs: 90 },
      { id: "top-1", name: "workspace.write_file", status: "completed", durationMs: 50 },
    ]);
    expect(nested.length).toBe(2);
    expect(nested[0].id).toBe("sub-1");
    expect(nested[0].childSteps?.length).toBe(2);
    const work = computeTurnWorkSummary(nested);
    expect(work.totalSteps).toBe(2);
    expect(work.subagentCount).toBe(1);
    expect(work.editCount).toBe(1);

    const displayed: string[] = [];
    const scroller = createBoundedSummaryScroller<string>((v) => displayed.push(v), {
      stepIntervalMs: 180,
      maxPending: 2,
    });
    scroller.push("step-1");
    scroller.push("step-2");
    scroller.push("step-3");
    scroller.push("step-4");
    expect(displayed).toEqual(["step-1"]);
    scroller.dispose();

    // 4. ZC-05 & ZC-26: AskUserQuestion 5-minute auto-continue state machine
    let auto = createAutoContinueState(300);
    expect(auto.phase).toBe("silent");
    auto = reduceAutoContinueState(auto, { type: "tick", deltaSec: 60 });
    expect(auto.phase).toBe("countdown");
    expect(formatAutoContinueRemaining(auto)).toBe("4:00");
    auto = reduceAutoContinueState(auto, { type: "tick", deltaSec: 185 });
    expect(auto.phase).toBe("final_minute");
    expect(formatAutoContinueRemaining(auto)).toBe("55s");
    // First user interaction snoozes permanently
    const snoozed = reduceAutoContinueState(auto, { type: "user_interact" });
    expect(snoozed.phase).toBe("snoozed");
    expect(reduceAutoContinueState(snoozed, { type: "tick", deltaSec: 500 }).triggered).toBe(false);
    // Without interaction, hitting 300s triggers auto-continue
    const triggered = reduceAutoContinueState(auto, { type: "tick", deltaSec: 55 });
    expect(triggered.triggered).toBe(true);
    expect(triggered.phase).toBe("triggered");

    // 5. ZC-19: File link parser + path traversal guard
    expect(parseFileLinkTarget("src/views/AgentWorkbenchView.tsx:42")).toMatchObject({
      relPath: "src/views/AgentWorkbenchView.tsx",
      line: 42,
      endLine: 42,
    });
    expect(parseFileLinkTarget("apps/NSH/src/main.tsx#L30-L35")).toMatchObject({
      relPath: "apps/NSH/src/main.tsx",
      line: 30,
      endLine: 35,
    });
    expect(parseFileLinkTarget("../../etc/passwd:1")).toBeNull();
    expect(parseFileLinkTarget("/etc/passwd:1")).toBeNull();
    const extracted = extractFileLinksFromText("请查看 src/a.ts:12 和 apps/b.tsx#L5-L9 以及 ../evil.ts:1");
    expect(extracted.map((x) => `${x.relPath}:${x.line}`)).toEqual(["src/a.ts:12", "apps/b.tsx:5"]);

    // 6. ZC-29: Stream error classification (429/401/quota/404) & partial reply preservation
    expect(classifyStreamError({ status: 429, retryAfterSecs: 15, message: "rate limit" })).toMatchObject({
      kind: "rate_limited",
      retryAfterSecs: 15,
    });
    expect(classifyStreamError({ status: 401, message: "invalid api key" }).kind).toBe("auth_failed");
    expect(classifyStreamError({ status: 429, message: "insufficient_quota" }).kind).toBe("quota_exhausted");
    expect(classifyStreamError({ status: 404, message: "model_not_found" }).kind).toBe("model_not_found");

    const partialRes = applyEdgeEventToMessages(
      [
        {
          id: "run-p1",
          conversation_id: "c-1",
          role: "assistant",
          content: "已生成的半截重要正文",
          streaming: true,
          created_at: "2026-01-01T00:00:00Z",
        },
      ],
      [],
      {
        seq: 50,
        event_type: "local_run_event",
        ts_ms: 5000,
        payload: { runId: "p1", type: "error", message: "HTTP 429 rate limit", retry_after_secs: 10 },
      },
      "c-1",
    );
    expect(partialRes.messages[0].content).toBe("已生成的半截重要正文");
    expect(partialRes.streamError?.kind).toBe("rate_limited");
    expect(partialRes.streamError?.partialPreserved).toBe(true);

    // 7. ZC-33: Partitioned conversation find index (100% cache hit on settled history)
    const findIdx = createConversationFindIndex();
    const settledMsgs = Array.from({ length: 20 }, (_, i) => ({
      id: `m-${i}`,
      conversation_id: "c-find",
      role: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
      content: i % 5 === 0 ? `Turn ${i} contains needle token` : `Turn ${i} plain text`,
      streaming: false,
      created_at: `2026-01-01T00:00:${String(i).padStart(2, "0")}Z`,
    }));
    const liveTail = {
      id: "m-tail",
      conversation_id: "c-find",
      role: "assistant" as const,
      content: "streaming",
      streaming: true,
      created_at: "2026-01-01T00:01:00Z",
    };
    const snap1 = findIdx.query([...settledMsgs, liveTail], "needle");
    expect(snap1.matches.length).toBe(4);
    expect(snap1.cacheHits).toBe(0);

    // Append 50 streaming deltas to tail -> all 20 historical messages hit cache 100%
    for (let d = 0; d < 50; d += 1) {
      liveTail.content += d === 10 ? " needle" : " x";
      const snap = findIdx.query([...settledMsgs, liveTail], "needle");
      expect(snap.cacheHits).toBe(20);
      expect(snap.cacheMisses).toBe(1);
    }
    const finalSnap = findIdx.query([...settledMsgs, liveTail], "needle");
    expect(reanchorFindCursor(finalSnap.matches, { messageId: "m-5", matchIdx: 0 }, 0)).toBe(1);

    // 8. ZC-11, ZC-19, ZC-24, ZC-32, ZC-33 store integration:
    // ZeroClaw always pinned first even with external CLIs, space:default keeps model,
    // runStart forwards full parameters, Git stage/commit, Worktree audit/orphans, Runtime epoch, Batch delete skips running
    const capturedRunStart: Record<string, unknown>[] = [];
    const capturedPermResp: Record<string, unknown>[] = [];
    const capturedGitCalls: string[] = [];
    const capturedWtCreate: Record<string, unknown>[] = [];
    setNativeBridgeForTest({
      harnessRegistry: async () => [
        { id: "claude", name: "Claude Code", tier: "L1", command: "claude", available: true },
        { id: "zeroclaw", name: "ZeroClaw", tier: "L1", command: "zeroclaw", available: true },
      ],
      runStart: async (req) => {
        capturedRunStart.push(req as unknown as Record<string, unknown>);
        return { runId: "run-wc-1" };
      },
      runRespondPermission: async (req) => {
        capturedPermResp.push(req as unknown as Record<string, unknown>);
      },
      gitStage: async (root, paths) => {
        capturedGitCalls.push(`stage:${paths?.join(",") ?? "all"}`);
        return { ok: true, repoRoot: root, affectedPaths: paths ?? [], all: !paths };
      },
      gitUnstage: async (root, paths) => {
        capturedGitCalls.push(`unstage:${paths?.join(",") ?? "all"}`);
        return { ok: true, repoRoot: root, affectedPaths: paths ?? [], all: !paths };
      },
      gitDiscard: async (root, opts) => {
        capturedGitCalls.push(`discard:${opts?.paths?.join(",") ?? "all"}`);
        return { ok: true, repoRoot: root, affectedPaths: opts?.paths ?? [], all: !opts?.paths };
      },
      gitCommit: async (root, message) => {
        capturedGitCalls.push(`commit:${message}`);
        return { repoRoot: root, sha: "deadbeef1234", shortSha: "deadbee", message };
      },
      worktreeCreate: async (req) => {
        capturedWtCreate.push(req as unknown as Record<string, unknown>);
        return {
          threadId: req.threadId,
          repoRoot: req.repoRoot,
          worktreePath: `${req.repoRoot}/.wt/${req.threadId}`,
          branch: `agent/${req.threadId}`,
        };
      },
      worktreeAudit: async (repoRoot) => ({
        repoRoot,
        entries: [
          {
            threadId: "orphan-1",
            worktreePath: `${repoRoot}/.wt/orphan-1`,
            status: "orphan_leftover",
            diskBytes: 4096,
            locked: false,
            isMain: false,
          },
        ],
        totalDiskBytes: 4096,
        managedDiskBytes: 4096,
        orphanCount: 1,
        prunableCount: 0,
      }),
      worktreeCleanupOrphans: async () => ({
        removedThreadIds: ["orphan-1"],
        skippedOccupiedIds: [],
        pruned: true,
        freedBytes: 4096,
      }),
    });

    const store = createAgentWorkbenchStore();
    store.repoRoot.set("/workspace/demo");
    store.gatewayModels.set(SAMPLE_GATEWAY_MODELS);
    store.selectGatewayModel(SAMPLE_GATEWAY_MODELS[2]); // gpt-5
    store.selectEngine("harness:zeroclaw");
    // Switching back to space:default must NOT wipe selectedModelId (ZC-11)
    store.selectEngine("space:default");
    expect(store.selectedModelId()).toBe("gpt-5");

    // ZeroClaw pinned at top when no preferred external engine
    const sortedWithExt = sortAvailableHarnesses(
      [
        { id: "claude", name: "Claude Code", tier: "L1", command: "claude", available: true },
        { id: "zeroclaw", name: "ZeroClaw", tier: "L1", command: "zeroclaw", available: true },
      ],
      null,
    );
    expect(sortedWithExt[0].id).toBe("zeroclaw");

    // runStart forwards reasoningEffort, permissionMode, planMode, memoryHubEnabled, spaceId
    store.activeConversationId.set("conv-wc-1");
    store.selectEngine("harness:zeroclaw");
    store.setPermissionMode("plan");
    await store.sendPrompt("只读分析架构");
    expect(capturedRunStart[0]).toMatchObject({
      agentId: "zeroclaw",
      permissionMode: "plan",
      planMode: true,
      memoryHubEnabled: true,
      reasoningEffort: "high",
    });

    // Runtime snapshot & stale config epoch detection (ZC-32)
    store.handleEdgeEvent({
      seq: 70,
      event_type: "local_run_runtime_snapshot",
      ts_ms: 7000,
      payload: {
        runId: "run-wc-1",
        snapshot: {
          engine: "zeroclaw",
          protocol: "local",
          cwd: "/workspace/demo",
          allowedRoots: ["/workspace/demo"],
          sandboxBackend: "seatbelt",
          permissionMode: "plan",
          planMode: true,
          appliedEnv: [],
          blockedEnv: [{ key: "HTTP_PROXY", reason: "forbidden" }],
          mcpServers: [],
          totalMcpTools: 0,
          ownMemoryMode: "fdbase_managed",
          memoryHub: {
            state: "active",
            bridged: true,
            degradedToNoop: false,
            ownMemoryMode: "fdbase_managed",
            sharedRisk: false,
          },
          trustedProxyActive: false,
          configEpoch: 1,
          effectScopes: {},
        },
      },
    });
    expect(store.effectiveRuntime()?.configEpoch).toBe(1);
    store.handleEdgeEvent({
      seq: 71,
      event_type: "runtime_config_changed",
      ts_ms: 7001,
      payload: { configEpoch: 2, effectScope: "reconnect_required", reason: "proxy", changedKeys: ["httpProxy"] },
    });
    expect(store.staleConfigEpoch()).toBe(2);

    // HITL permission denial forwards rejection note/reason
    store.handleEdgeEvent({
      seq: 72,
      event_type: "local_run_event",
      ts_ms: 7002,
      payload: { runId: "run-wc-1", type: "permission_request", requestId: "req-note-1", toolName: "bash", title: "rm -rf" },
    });
    await store.respondPermission("req-note-1", "deny", "请改为只读查看");
    expect(capturedPermResp[0]).toMatchObject({
      requestId: "req-note-1",
      decision: "deny",
      note: "请改为只读查看",
      reason: "请改为只读查看",
    });

    // Git Stage / Unstage / Discard / Commit + Send to Terminal without `\r`
    await store.stageFiles(["a.ts"]);
    await store.unstageFiles(["a.ts"]);
    await store.discardFiles({ paths: ["a.ts"] });
    expect(await store.commitStaged("feat: polish")).toBe(true);
    expect(capturedGitCalls).toEqual(["stage:a.ts", "unstage:a.ts", "discard:a.ts", "commit:feat: polish"]);
    store.sendCodeToTerminal("cargo test\r\n");
    expect(store.pendingTerminalInsert()?.command).toBe("cargo test");

    // Worktree carryChanges + audit + orphan cleanup
    await store.createWorktree("wt-carry", "main", true);
    expect(capturedWtCreate[0]?.carryChanges).toBe(true);
    await store.auditWorktrees();
    expect(store.worktreeAudit()?.orphanCount).toBe(1);
    await store.cleanupOrphanWorktrees();

    // Batch delete skips running conversations (ZC-33)
    store.conversations.set([
      { id: "conv-wc-1", space_id: "default", title: "Running Conv", updated_at: "2026-01-01T00:00:00Z" },
      { id: "conv-idle-2", space_id: "default", title: "Idle Conv", updated_at: "2026-01-01T00:00:00Z" },
    ]);
    const batchRes = store.batchDeleteThreads(["conv-wc-1", "conv-idle-2"]);
    expect(batchRes).toEqual({ deleted: 1, skippedRunning: 1 });
    expect(store.conversations().map((c) => c.id)).toEqual(["conv-wc-1"]);

    store.dispose();
    setNativeBridgeForTest(null);
  });

  test("P0-2 production models: attachments, Space @mentions, /slash commands, fdb:// assets, auto-title, full-text search, edit/regen, compaction", async () => {
    // 1. Attachments (production `agentAssetOps` + `composerHelpers`)
    expect(inferAttachmentKind("diagram.png")).toBe("image");
    expect(inferAttachmentKind("spec.pdf")).toBe("pdf");
    expect(inferAttachmentKind("agentState.ts")).toBe("code");
    expect(inferAttachmentKind("archive.bin")).toBe("file");
    expect(formatAttachmentSize(512)).toBe("512 B");
    expect(formatAttachmentSize(2048)).toBe("2.0 KB");
    expect(formatAttachmentSize(1_500_000)).toBe("1.4 MB");
    expect(formatAttachmentSize(undefined)).toBe("");
    expect(normalizeLocalAttachmentPath("file:///Users/demo/%E6%9E%B6%E6%9E%84.md")).toBe(
      "/Users/demo/架构.md",
    );

    // 2. Space @mentions (production `composerHelpers`)
    expect(extractComposerMentionQuery("请参考 @架构")).toBe("架构");
    expect(extractComposerMentionQuery("无提及")).toBeNull();
    expect(
      insertMentionOption(
        "请参考 @架构",
        {
          slug: "arch",
          label: "架构设计",
          group: "workspace",
          resourceKind: "page",
          insertText: "fdb://page/p-1",
          testID: "ws-p1",
        },
        true,
      ),
    ).toBe("请参考 fdb://page/p-1 ");

    // 3. Slash commands (production `chatWorkspaceRefs` + `composerHelpers`)
    const slashCmds = getChatSlashCommands("zh-CN");
    expect(extractComposerSlashQuery("/com")).toBe("com");
    expect(extractComposerSlashQuery("/compact now")).toBeNull();
    expect(filterComposerSlashCommands(slashCmds, "comp").map((c) => c.id)).toEqual(["compact"]);
    const matchedSlash = matchSlashSubmission("/search 量子", slashCmds);
    expect(matchedSlash?.command.id).toBe("search");
    expect(matchedSlash?.args).toBe("量子");

    // 4. fdb:// asset extraction (production `MessageRichBlocks` + `chatWorkspaceRefs`)
    expect(parseFdbUri("fdb://page/p-1")?.kind).toBe("page");
    const refs = extractFdbUriRefs("已更新 [设计稿](fdb://page/p-1) 与 fdb://table/t-1");
    expect(refs.map((r) => r.id)).toEqual(["p-1", "t-1"]);
    expect(extractFdbResourceRefs("查看 fdb://file/f-9").map((r) => r.uri)).toEqual(["fdb://file/f-9"]);

    // 5. Auto-title, full-text search, edit-resend, regenerate, compaction (production `edgeEventReducer`)
    expect(isDefaultConversationTitle("新建对话")).toBe(true);
    expect(isDefaultConversationTitle("架构评审")).toBe(false);
    expect(deriveAutoConversationTitle("请帮我梳理 NSH 对话基座第二层体验打磨的核心里程碑", 12)).toBe(
      "请帮我梳理 NSH 对…",
    );

    const sampleMsgs = [
      { id: "u1", conversation_id: "c1", role: "user" as const, content: "分析量子缓存策略", created_at: "2026-04-02T01:00:00Z" },
      { id: "a1", conversation_id: "c1", role: "assistant" as const, content: "建议使用分层 LRU 缓存", created_at: "2026-04-02T01:00:05Z" },
    ];
    const origSearchChat = apiClient.searchChatMessages;
    const origSearch = apiClient.search;
    apiClient.searchChatMessages = async () => ({ hits: [], total: 0 });
    apiClient.search = async () => ({ items: [] });
    try {
      const searchHits = await runAgentThreadAndMessageSearch({
        query: "LRU",
        conversations: [{ id: "c1", space_id: "default", title: "普通会话", updated_at: "2026-04-02T01:00:05Z" }],
        activeConversationId: "c1",
        activeMessages: sampleMsgs,
        localTranscripts: new Map(),
      });
      expect(searchHits.length).toBe(1);
      expect(searchHits[0]?.matchedIn).toBe("message");
      expect(searchHits[0]?.messageId).toBe("a1");
      expect(searchHits[0]?.snippet).toContain("LRU");
    } finally {
      apiClient.searchChatMessages = origSearchChat;
      apiClient.search = origSearch;
    }

    expect(truncateMessagesForEdit(sampleMsgs, "u1", "新的问题").found).toBe(true);
    const regen = prepareMessagesForRegenerate(sampleMsgs, "a1");
    expect(regen.ok).toBe(true);
    expect(regen.prompt).toBe("分析量子缓存策略");

    const compacted = appendCompactionRecord(sampleMsgs, {
      conversationId: "c1",
      summary: "分析量子缓存策略总结",
      compactedCount: 2,
    });
    const decoded = extractCompactionRecords(compacted.messages);
    expect(decoded.length).toBe(1);
    expect(decoded[0]?.compactedCount).toBe(2);
    expect(decoded[0]?.summary).toContain("分析量子缓存策略");
  });

  test("P0-2 server contract sync: hydrates persisted compactions and merges server FTS5 search hits", async () => {
    const origListMessages = apiClient.listMessages;
    const origListCompactions = apiClient.listCompactions;
    const origSearchChatMessages = apiClient.searchChatMessages;
    const origSearch = apiClient.search;
    apiClient.listMessages = async () => ({
      messages: [
        {
          id: "m-tail-1",
          conversation_id: "conv-sync-1",
          role: "assistant",
          content: "最新结论已归档",
          created_at: "2026-04-02T12:00:05Z",
        },
      ],
    });
    apiClient.listCompactions = async () => ({
      compactions: [
        {
          id: "cmp-9",
          summary: "已压缩早期架构讨论（共 12 条）",
          compacted_count: 12,
          tokens_before: 18000,
          tokens_after: 2400,
          created_at: "2026-04-02T12:00:00Z",
        },
      ],
    });
    apiClient.search = async () => ({ items: [] });
    apiClient.searchChatMessages = async () => ({
      hits: [
        {
          conversation_id: "conv-remote-9",
          conversation_title: "远端 FTS5 会话",
          message_id: "m-r9",
          role: "assistant",
          snippet: "命中远端全文检索关键字 ManifestV2",
          created_at: "2026-04-02T11:30:00Z",
        },
      ],
      total: 1,
    });
    try {
      const store = createAgentWorkbenchStore();
      await store.selectConversation("conv-sync-1");
      const compactionRec = store.compactions()[0];
      expect(Boolean(compactionRec)).toBe(true);
      expect(compactionRec?.compactedCount).toBe(12);
      expect(compactionRec?.summary).toContain("已压缩早期架构讨论");

      const remoteHits = await store.searchThreadsAndMessages("ManifestV2");
      expect(remoteHits.some((h) => h.conversationId === "conv-remote-9")).toBe(true);
      expect(remoteHits.find((h) => h.conversationId === "conv-remote-9")?.snippet).toContain("ManifestV2");
      store.dispose();
    } finally {
      apiClient.listMessages = origListMessages;
      apiClient.listCompactions = origListCompactions;
      apiClient.searchChatMessages = origSearchChatMessages;
      apiClient.search = origSearch;
    }
  });

  test("Wave 2 E2E: ChatEmptyHero quick prompt, Slash /compact divider, fdb:// asset preview, edit-and-resend & regenerate", async () => {
    const nowIso = new Date().toISOString();
    const streamHandler = (req: StubRequest): StubResponse => {
      let content = "";
      try {
        const parsed = JSON.parse(req.body ?? "{}") as { content?: string };
        content = parsed.content ?? "";
      } catch {
        content = "";
      }
      if (content.includes("提炼近期核心进展")) {
        return sseResp([
          { event: "delta", data: { type: "delta", text: "已提炼当前工作区进展：核心模块就绪。" } },
          {
            event: "completed",
            data: {
              type: "completed",
              message: { id: "srv-hero-a1", content: "已提炼当前工作区进展：核心模块就绪。" },
            },
          },
        ]);
      }
      if (content.includes("编辑后的新问题")) {
        return sseResp([
          { event: "delta", data: { type: "delta", text: "已基于编辑后的新问题重新作答。" } },
          {
            event: "completed",
            data: {
              type: "completed",
              message: { id: "srv-edit-a1", content: "已基于编辑后的新问题重新作答。" },
            },
          },
        ]);
      }
      if (content.includes("请给出性能优化建议")) {
        return sseResp([
          { event: "delta", data: { type: "delta", text: "第二版深度性能优化建议（已重新生成）。" } },
          {
            event: "completed",
            data: {
              type: "completed",
              message: { id: "srv-regen-a2", content: "第二版深度性能优化建议（已重新生成）。" },
            },
          },
        ]);
      }
      return sseResp([
        { event: "delta", data: { type: "delta", text: "默认流式回复" } },
        { event: "completed", data: { type: "completed", message: { id: "srv-fallback", content: "默认流式回复" } } },
      ]);
    };

    const app = await open("./agent/AgentTestHarness.tsx", {
      width: 1360,
      height: 860,
      platform: "macos",
      locale: "zh-Hans-CN",
      network: {
        "GET */api/v1/gateway/models": jsonResp({ models: SAMPLE_GATEWAY_MODELS }),
        "GET */api/v1/conversations?*": jsonResp([
          { id: "conv-empty", space_id: "default", title: "新对话", updated_at: nowIso },
          { id: "conv-chat", space_id: "default", title: "架构评审", updated_at: nowIso },
          { id: "conv-regen", space_id: "default", title: "历史复盘", updated_at: "2025-11-10T09:00:00Z" },
        ]),
        "GET */api/v1/conversations/conv-empty/messages": jsonResp([]),
        "GET */api/v1/conversations/conv-chat/messages": jsonResp([
          {
            id: "msg-u1",
            conversation_id: "conv-chat",
            role: "user",
            content: "请检查架构方案",
            created_at: nowIso,
          },
          {
            id: "msg-a1",
            conversation_id: "conv-chat",
            role: "assistant",
            content: "已整理完成，请查看 fdb://page/doc-arch 中的核心设计。",
            created_at: nowIso,
          },
        ]),
        "GET */api/v1/conversations/conv-regen/messages": jsonResp([
          {
            id: "msg-u2",
            conversation_id: "conv-regen",
            role: "user",
            content: "请给出性能优化建议",
            created_at: "2025-11-10T09:01:00Z",
          },
          {
            id: "msg-a2",
            conversation_id: "conv-regen",
            role: "assistant",
            content: "第一版性能优化建议",
            created_at: "2025-11-10T09:02:00Z",
          },
        ]),
        "PATCH */api/v1/conversations/*": jsonResp({
          id: "conv-empty",
          space_id: "default",
          title: "自动更新标题",
          updated_at: nowIso,
        }),
        "POST */api/v1/conversations/*/messages/stream": streamHandler,
        "POST */api/v1/conversations/*/messages/*/edit": streamHandler,
        "POST */api/v1/conversations/*/messages/*/regenerate": () =>
          sseResp([
            { event: "message_started", data: { type: "message_started", message_id: "srv-regen-a2" } },
            { event: "delta", data: { type: "delta", text: "第二版深度性能优化建议（已重新生成）。" } },
            {
              event: "completed",
              data: {
                type: "completed",
                message: { id: "srv-regen-a2", content: "第二版深度性能优化建议（已重新生成）。" },
              },
            },
          ]),
        "GET */api/v1/spaces/default/bots": jsonResp([]),
        "GET */api/v1/approvals*": jsonResp([]),
        "GET */api/v1/kb/folders*": jsonResp([]),
        "GET */api/v1/kb/documents?space_id=*": jsonResp([
          {
            id: "doc-arch",
            space_id: "default",
            title: "架构设计文档",
            kind: "markdown",
            updated_at: nowIso,
          },
        ]),
        "GET */api/v1/kb/documents/doc-arch": jsonResp({
          id: "doc-arch",
          space_id: "default",
          title: "架构设计文档",
          kind: "markdown",
          mime_type: "text/markdown",
          content_md: "# 架构核心原则\n\n采用单引擎与进程内融合。",
          size_bytes: 64,
          updated_at: nowIso,
        }),
        "GET */api/v1/tables?space_id=*": jsonResp([]),
      },
    });
    await app.waitFor("id:agent-workbench-view");

    // 1. Empty state renders ChatEmptyHero; clicking a quick prompt dispatches and streams reply
    await app.waitFor("id:agent-empty-hero");
    await app.press("id:agent-empty-hero-prompt-summarize");
    await app.waitUntil(() =>
      app.texts().join(" ").includes("已提炼当前工作区进展：核心模块就绪。"),
    );
    expect(app.shows("id:agent-empty-hero")).toBe(false);

    // 2. Slash `/compact` generates CompactionDivider and expands summary card on click
    await app.type("id:agent-composer-input", "/com");
    await app.waitFor("id:agent-slash-picker");
    await app.press("id:agent-slash-opt-compact");
    await app.waitUntil(() =>
      app.texts().join(" ").includes("已压缩 2 条历史消息 · 查看摘要"),
    );
    await app.press("text:已压缩 2 条历史消息 · 查看摘要");
    await app.waitUntil(() => app.texts().includes("上下文摘要"));

    // 3. Clicking fdb:// asset chip opens global Side Pane on `workspace_doc` tab with rendered page
    await app.press("label:架构评审");
    await app.waitFor("id:agent-msg-msg-a1-fdb-ref-0");
    await app.press("id:agent-msg-msg-a1-fdb-ref-0");
    await app.waitFor("id:sidepane-tab-bar");
    await app.waitFor("id:agent-asset-preview-page");
    await app.waitUntil(() => {
      const joined = app.texts().join(" ");
      return joined.includes("架构设计文档") && joined.includes("采用单引擎与进程内融合");
    });
    await app.press("id:harness-toggle-inspector");

    // 4. Inline MessageEditCard edits user message and resends
    await app.press("id:agent-msg-msg-u1-edit");
    await app.waitFor("id:agent-msg-msg-u1-edit-card");
    await app.clear("id:agent-msg-msg-u1-edit-card-input");
    await app.type("id:agent-msg-msg-u1-edit-card-input", "编辑后的新问题");
    await app.press("id:agent-msg-msg-u1-edit-card-confirm");
    await app.waitUntil(() =>
      app.texts().join(" ").includes("已基于编辑后的新问题重新作答。"),
    );
    expect(app.shows("id:agent-msg-msg-u1-edit-card")).toBe(false);
    expect(app.texts().join(" ")).toContain("编辑后的新问题");

    // 5. Regenerate replaces the latest assistant reply with a freshly streamed answer
    await app.press("label:历史复盘");
    await app.waitFor("id:agent-msg-msg-a2-regenerate");
    await app.press("id:agent-msg-msg-a2-regenerate");
    await app.waitUntil(() =>
      app.texts().join(" ").includes("第二版深度性能优化建议（已重新生成）。"),
    );
  });

  test("Wave 2 E2E: Thread pin & time groups, full-text message search jump, and per-conversation draft retention", async () => {
    const nowIso = new Date().toISOString();
    const app = await open("./agent/AgentTestHarness.tsx", {
      width: 1360,
      height: 860,
      platform: "macos",
      locale: "zh-Hans-CN",
      network: {
        "GET */api/v1/gateway/models": jsonResp({ models: SAMPLE_GATEWAY_MODELS }),
        "GET */api/v1/conversations?*": jsonResp([
          { id: "conv-today", space_id: "default", title: "今日架构讨论", updated_at: nowIso },
          { id: "conv-earlier", space_id: "default", title: "上月复盘", updated_at: "2025-11-10T09:00:00Z" },
        ]),
        "GET */api/v1/conversations/conv-today/messages": jsonResp([]),
        "GET */api/v1/conversations/conv-earlier/messages": jsonResp([
          {
            id: "msg-e1",
            conversation_id: "conv-earlier",
            role: "assistant",
            content: "多端离线同步已经收敛完毕",
            created_at: "2025-11-10T09:05:00Z",
          },
        ]),
        "GET */api/v1/search*": jsonResp({
          items: [
            {
              id: "conv-earlier",
              kind: "conversation",
              title: "上月复盘",
              subtitle: "多端离线同步已经收敛完毕",
              params: { conversationId: "conv-earlier" },
            },
          ],
        }),
        "GET */api/v1/spaces/default/bots": jsonResp([]),
        "GET */api/v1/approvals*": jsonResp([]),
        "GET */api/v1/kb/folders*": jsonResp([]),
        "GET */api/v1/kb/documents?space_id=*": jsonResp([]),
        "GET */api/v1/tables?space_id=*": jsonResp([]),
      },
    });
    await app.waitFor("id:agent-workbench-view");

    // 1. Flat WeChat active-time message list (zero time-bucket headers)
    await app.waitFor("id:agent-thread-row-conv-today");
    await app.waitFor("id:agent-thread-row-conv-earlier");
    expect(app.shows("id:agent-thread-group-today")).toBe(false);
    expect(app.shows("id:agent-thread-group-earlier")).toBe(false);

    // 2. Right-click pin places conversation softly into the `--group` pinned section
    await app.rightClick("id:agent-thread-row-conv-today");
    await app.waitFor("id:comm-ctx-pin-conv-today");
    await app.press("id:comm-ctx-pin-conv-today");
    await app.waitFor("id:comm-pinned-section");

    // 3. Per-conversation draft persists cleanly across thread switches
    await app.type("id:agent-composer-input", "今日未发送草稿A");
    await app.press("id:agent-thread-select-conv-earlier");
    await app.waitUntil(() => app.value("id:agent-composer-input") === "");

    await app.type("id:agent-composer-input", "复盘补充草稿B");
    await app.press("id:agent-thread-select-conv-today");
    await app.waitUntil(() => app.value("id:agent-composer-input") === "今日未发送草稿A");

    // 4. Full-text search in the always-visible top search bar surfaces message excerpt hit and jumps directly
    await app.waitFor("id:agent-thread-search");
    await app.type("id:agent-thread-search", "离线同步");
    await app.waitFor("id:agent-thread-search-hits");
    await app.waitUntil(() => app.texts().join(" ").includes("多端离线同步已经收敛完毕"));
    expect(app.texts()).toContain("消息");

    await app.press("text:多端离线同步已经收敛完毕");
    await app.waitFor("id:agent-msg-msg-e1");
    await app.waitUntil(() => app.value("id:agent-composer-input") === "复盘补充草稿B");
  });
});
