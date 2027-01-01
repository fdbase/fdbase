/**
 * Behavior-named regression suite for `core.chat` NSH desktop polish:
 * - P0-1: Approval wire enum `"approve"/"reject"`, Dream partial `/proposals/decide`, SSE `approval_required` normalization, post-approval message reload
 * - P0-2: Structured `attachments` & canonical 2/3-segment `workspace_refs`, upload failure guard (zero `/Users/...` or `att-*` leak)
 * - P0-3: Edit-resend & regenerate SSE consumption, pre-token error rollback, `message_started` (`user_message_id`/`message_id`) & `completed` UUID sync
 * - P0-4: Single-source unified reducer/engine exports & strict `runId` isolation
 * - P0-5: Per-conversation state isolation on switch, `flushPendingDeletes` on dispose, `renameThread` rollback
 * - P1: `consumeSseStream` EOF flush & no-trailing-newline frame, `BARE_FILE_LINK_RE` domain/IP exclusion, 15 KiB paste chip + 10-cap partitioning, global `sseConnectionState` sync, `listMessages` metadata backfill
 */
import { describe, expect, test } from "nsh/test";
import { apiClient, configureApiClient } from "../../lib/api";
import {
  consumeSseStream,
  normalizeApprovalDecisionWire,
  normalizeServerApproval,
  normalizeServerChatMessage,
} from "../../lib/chatApiHelpers";
import { setNativeBridgeForTest } from "../../lib/native";
import { activeSpaceId, sseConnectionState as globalSseConnectionState } from "../../lib/store";
import type { ChatMessage } from "../../lib/types";
import { linkifyFileLineRefs, parseFileLineLink } from "../bots/messageRichParser";
import {
  buildCloudTurnPayload,
  encodeServerCompactionMessage,
  shouldIgnoreEdgeEventForRun,
} from "./agentConvIsolation";
import * as agentEdgeReducer from "./agentEdgeReducer";
import { createAgentWorkbenchStore } from "./agentState";
import { extractFdbResourceRefs } from "./chatWorkspaceRefs";
import {
  classifyPasteEvent,
  LARGE_PASTE_TEXT_THRESHOLD_BYTES,
  MAX_CHAT_ATTACHMENTS,
  partitionClassifiedAttachments,
} from "./composerAttachments";
import * as edgeEventReducer from "./edgeEventReducer";
import * as engineSelection from "./engineSelection";

function makeMessage(
  overrides: Partial<ChatMessage> & Pick<ChatMessage, "id" | "role" | "content">,
): ChatMessage {
  return {
    conversation_id: "conv-1",
    created_at: "2026-04-12T10:00:00Z",
    ...overrides,
  };
}

describe("P0-1: Approval wire enum, Dream partial route, SSE normalization & post-approval reload", () => {
  test("normalizes internal decisions strictly to wire enum approve/reject and routes Dream partial selection to /proposals/decide", async () => {
    expect(normalizeApprovalDecisionWire("approved")).toBe("approve");
    expect(normalizeApprovalDecisionWire("approve")).toBe("approve");
    expect(normalizeApprovalDecisionWire("rejected")).toBe("reject");
    expect(normalizeApprovalDecisionWire("reject")).toBe("reject");

    const origFetch = globalThis.fetch;
    const requests: Array<{ url: string; method: string; body: Record<string, unknown> }> = [];
    configureApiClient({ getOrigin: () => "http://127.0.0.1:8787", getToken: () => "tok-test" });
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      requests.push({
        url,
        method: init?.method ?? "GET",
        body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {},
      });
      return new Response(
        JSON.stringify({ id: "apr-1", status: "approved", action_kind: "tool.kb_write", summary: "ok" }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    try {
      await apiClient.decideApproval("apr-1", "approved", "looks good");
      await apiClient.decideApproval("apr-2", "rejected", "too risky");
      await apiClient.decideDreamBatchApproval("apr-dream-1", "approved", ["p-1", "p-2"], {
        spaceId: "space-alpha",
        runId: "run-dream-9",
        totalProposalCount: 3,
        note: "partial ok",
      });

      expect(requests[0].url).toContain("/api/v1/approvals/apr-1/decide");
      expect(requests[0].body).toEqual({ decision: "approve", note: "looks good" });

      expect(requests[1].url).toContain("/api/v1/approvals/apr-2/decide");
      expect(requests[1].body).toEqual({ decision: "reject", note: "too risky" });

      expect(requests[2].url).toContain(
        "/api/v1/spaces/space-alpha/memory/dream-runs/run-dream-9/proposals/decide",
      );
      expect(requests[2].body).toEqual({
        approved_proposal_ids: ["p-1", "p-2"],
        select_all: false,
        decision_note: "partial ok",
      });
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("normalizes SSE approval_required payloads identically to listApprovals and reloads messages after approval decision", async () => {
    const normalized = normalizeServerApproval(
      {
        id: "apr-sse-1",
        action_kind: "tool.table_write",
        summary: "Insert 2 rows into Q2 Roadmap",
        payload_json: { table_id: "tbl-1", rows: 2 },
        risk_level: "high",
        status: "pending",
      },
      "conv-appr",
    );
    expect(normalized.tool_name).toBe("tool.table_write");
    expect(normalized.payload_preview).toBe("Insert 2 rows into Q2 Roadmap");
    expect(normalized.conversation_id).toBe("conv-appr");
    expect(normalized.risk_level).toBe("high");

    const origDecide = apiClient.decideApproval;
    const origListMessages = apiClient.listMessages;
    let reloadedConvId = "";
    apiClient.decideApproval = async (id) => ({
      id,
      conversation_id: "conv-appr",
      title: "Insert rows",
      tool_name: "tool.table_write",
      payload_preview: "ok",
      status: "approved",
      created_at: "2026-04-12T10:00:00Z",
    });
    apiClient.listMessages = async (convId) => {
      reloadedConvId = convId;
      return {
        messages: [
          makeMessage({ id: "u-1", conversation_id: convId, role: "user", content: "写入数据" }),
          makeMessage({
            id: "a-resumed",
            conversation_id: convId,
            role: "assistant",
            content: "审批已通过并完成写入！",
            created_at: "2026-04-12T10:01:00Z",
          }),
        ],
      };
    };

    const store = createAgentWorkbenchStore();
    try {
      store.activeConversationId.set("conv-appr");
      store.messages.set([
        makeMessage({ id: "u-1", conversation_id: "conv-appr", role: "user", content: "写入数据" }),
        makeMessage({
          id: "a-1",
          conversation_id: "conv-appr",
          role: "assistant",
          content: "等待审批",
          approval: normalized,
        }),
      ]);

      await store.decideServerApproval(normalized, "approved");
      expect(reloadedConvId).toBe("conv-appr");
      expect(store.messages().some((m) => m.id === "a-resumed")).toBe(true);
    } finally {
      store.dispose();
      apiClient.decideApproval = origDecide;
      apiClient.listMessages = origListMessages;
    }
  });
});

describe("P0-2: Structured cloud attachments, canonical workspace_refs & upload failure guard", () => {
  test("extracts both 3-segment and 2-segment fdb:// workspace_refs and blocks failed/uploading attachments without leaking local paths", () => {
    const refs = extractFdbResourceRefs(
      "请对比 fdb://space-1/page/doc-101 与 fdb://table/tbl-202 和 fdb://space-1/file/f-303。",
    );
    expect(refs.map((r) => r.uri)).toEqual([
      "fdb://space-1/page/doc-101",
      "fdb://table/tbl-202",
      "fdb://space-1/file/f-303",
    ]);

    const failed = buildCloudTurnPayload({
      promptText: "请看这个文件",
      attachments: [
        {
          id: "att-temp-99",
          name: "secret.pdf",
          localPath: "/Users/alice/Desktop/secret.pdf",
          uploadError: "HTTP 500",
        },
      ],
      isEn: false,
    });
    expect(failed.ok).toBe(false);
    if (!failed.ok) expect(failed.reason).toBe("upload_failed");

    const ok = buildCloudTurnPayload({
      promptText: "请分析 fdb://space-1/page/doc-101",
      attachments: [
        {
          id: "doc-file-1",
          name: "report.pdf",
          kind: "pdf",
          sizeBytes: 2048,
          uri: "fdb://space-1/file/doc-file-1",
          localPath: "/Users/alice/report.pdf",
        },
        {
          id: "clip-1",
          name: "pasted-log.txt",
          kind: "clipboard-text",
          sizeBytes: 16000,
          textContent: "ERROR: connection reset",
        },
      ],
      isEn: false,
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.content).not.toContain("/Users/");
      expect(ok.content).not.toContain("att-");
      expect(ok.workspaceRefs).toEqual([
        "fdb://space-1/page/doc-101",
        "fdb://space-1/file/doc-file-1",
      ]);
      expect(ok.attachments).toEqual([
        {
          kind: "pdf",
          name: "report.pdf",
          mime_type: "application/pdf",
          size_bytes: 2048,
          blob_key: null,
          extracted_text: null,
        },
        {
          kind: "code",
          name: "pasted-log.txt",
          mime_type: "application/octet-stream",
          size_bytes: 16000,
          blob_key: null,
          extracted_text: "ERROR: connection reset",
        },
      ]);
    }
  });
});

describe("P0-3: Edit/Regenerate SSE, rollback on failure & message_started UUID synchronization", () => {
  test("syncs real user_message_id and message_id from SSE message_started and completed frames", async () => {
    const origStreamChat = apiClient.streamChat;
    const capturedPayloads: Array<Record<string, unknown>> = [];
    apiClient.streamChat = async (_convId, payload, onEvent) => {
      capturedPayloads.push(payload as Record<string, unknown>);
      onEvent({
        type: "message_started",
        user_message_id: "uuid-user-real",
        message_id: "uuid-asst-real",
      });
      onEvent({ type: "delta", text: "实时回复" });
      onEvent({
        type: "completed",
        message: makeMessage({ id: "uuid-asst-real", role: "assistant", content: "实时回复" }),
        usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 },
      });
    };

    const store = createAgentWorkbenchStore();
    try {
      activeSpaceId.set("space-1");
      store.activeConversationId.set("conv-uuid");
      store.selectedEngineId.set("space:default");
      await store.sendPrompt("查看 fdb://space-1/page/doc-9");

      expect(capturedPayloads[0]?.workspace_refs).toEqual(["fdb://space-1/page/doc-9"]);
      expect(store.messages().map((m) => m.id)).toEqual(["uuid-user-real", "uuid-asst-real"]);
      expect(store.contextUsedTokens()).toBe(150);
    } finally {
      store.dispose();
      apiClient.streamChat = origStreamChat;
    }
  });

  test("editMessageAndResend and regenerateLastReply roll back messages when backend SSE fails before streaming", async () => {
    const origEdit = apiClient.editMessageAndResend;
    const origRegen = apiClient.regenerateMessage;
    apiClient.editMessageAndResend = async () => {
      throw new Error("edit endpoint 500");
    };
    apiClient.regenerateMessage = async () => {
      throw new Error("regenerate endpoint 503");
    };

    const store = createAgentWorkbenchStore();
    try {
      store.activeConversationId.set("conv-rb");
      store.selectedEngineId.set("space:default");
      const initial = [
        makeMessage({ id: "u-1", conversation_id: "conv-rb", role: "user", content: "原始问题" }),
        makeMessage({ id: "a-1", conversation_id: "conv-rb", role: "assistant", content: "原始回答" }),
      ];
      store.messages.set(initial);

      await store.editMessageAndResend("u-1", "新问题");
      expect(store.messages().map((m) => `${m.id}:${m.content}`)).toEqual([
        "u-1:原始问题",
        "a-1:原始回答",
      ]);

      await store.regenerateLastReply("a-1");
      expect(store.messages().map((m) => `${m.id}:${m.content}`)).toEqual([
        "u-1:原始问题",
        "a-1:原始回答",
      ]);
    } finally {
      store.dispose();
      apiClient.editMessageAndResend = origEdit;
      apiClient.regenerateMessage = origRegen;
    }
  });

  test("rolls back edit/regenerate on HTTP 200 SSE error frame and settles bubble/tools cleanly on early EOF without terminal event", async () => {
    const origEdit = apiClient.editMessageAndResend;
    const origRegen = apiClient.regenerateMessage;
    const origStreamChat = apiClient.streamChat;

    apiClient.editMessageAndResend = async (_convId, _msgId, _body, onEvent) => {
      onEvent?.({ type: "error", message: "provider rejected prompt", code: "BAD_REQUEST" });
    };
    apiClient.regenerateMessage = async (_convId, _msgId, _body, onEvent) => {
      // Simulates early EOF without sending completed/cancelled/error
      onEvent?.({ type: "message_started", message_id: "regen-eof-1" });
    };
    apiClient.streamChat = async (_convId, _payload, onEvent) => {
      onEvent({ type: "message_started", user_message_id: "u-eof", message_id: "a-eof" });
      onEvent({ type: "delta", text: "部分正文" });
      onEvent({ type: "tool_started", call_id: "tc-eof", tool_name: "kb_search" });
      // Stream drops cleanly at EOF without completed/error/cancelled
    };

    const store = createAgentWorkbenchStore();
    try {
      store.activeConversationId.set("conv-sse-edge");
      store.selectedEngineId.set("space:default");
      store.messages.set([
        makeMessage({ id: "u-orig", conversation_id: "conv-sse-edge", role: "user", content: "原问题" }),
        makeMessage({ id: "a-orig", conversation_id: "conv-sse-edge", role: "assistant", content: "原回答" }),
      ]);

      // 1. SSE error frame before any output rolls back truncated history
      await store.editMessageAndResend("u-orig", "改写问题");
      expect(store.messages().map((m) => `${m.id}:${m.content}`)).toEqual([
        "u-orig:原问题",
        "a-orig:原回答",
      ]);
      expect(store.streaming()).toBe(false);

      // 2. Early EOF without output on regenerate also rolls back instead of leaving empty bubble
      await store.regenerateLastReply("a-orig");
      expect(store.messages().map((m) => `${m.id}:${m.content}`)).toEqual([
        "u-orig:原问题",
        "a-orig:原回答",
      ]);
      expect(store.streaming()).toBe(false);

      // 3. Early EOF after partial output settles assistant streaming=false and running tools=failed
      await store.sendPrompt("触发早断流");
      const tail = store.messages().find((m) => m.id === "a-eof");
      expect(tail?.content).toBe("部分正文");
      expect(tail?.streaming).toBe(false);
      expect(tail?.tool_calls?.[0].status).toBe("failed");
      expect(store.streaming()).toBe(false);
    } finally {
      store.dispose();
      apiClient.editMessageAndResend = origEdit;
      apiClient.regenerateMessage = origRegen;
      apiClient.streamChat = origStreamChat;
    }
  });

  test("generates deterministic compaction IDs from anchor_message_id so live SSE + listCompactions reload never duplicate dividers", async () => {
    const m1 = encodeServerCompactionMessage("conv-cmp", {
      anchor_message_id: "msg-anchor-42",
      summary: "压缩前 12 条消息",
      compacted_count: 12,
      created_at: "2026-04-12T10:05:00Z",
    });
    const m2 = encodeServerCompactionMessage("conv-cmp", {
      anchor_message_id: "msg-anchor-42",
      summary: "压缩前 12 条消息",
      compacted_count: 12,
      created_at: "2026-04-12T10:05:00Z",
    });
    expect(m1.id).toBe("compaction-anchor-msg-anchor-42");
    expect(m2.id).toBe(m1.id);
    expect(m1.content).toContain('"afterMessageId":"msg-anchor-42"');

    // Without id or anchor_message_id, fallback ID is still deterministic (no Date.now() drift)
    const f1 = encodeServerCompactionMessage("conv-cmp", {
      summary: "无锚点摘要",
      compacted_count: 4,
      created_at: "2026-04-12T10:06:00Z",
    });
    const f2 = encodeServerCompactionMessage("conv-cmp", {
      summary: "无锚点摘要",
      compacted_count: 4,
      created_at: "2026-04-12T10:06:00Z",
    });
    expect(f1.id).toBe(f2.id);

    // Live SSE event: compaction followed by selectConversation + listCompactions keeps exactly 1 divider
    const origStreamChat = apiClient.streamChat;
    const origListMessages = apiClient.listMessages;
    const origListCompactions = apiClient.listCompactions;
    const compactionRecord = {
      anchor_message_id: "msg-anchor-99",
      summary: "实时上下文压缩摘要",
      compacted_count: 8,
      created_at: "2026-04-12T10:10:00Z",
    };
    apiClient.streamChat = async (_convId, _payload, onEvent) => {
      onEvent({ type: "message_started", user_message_id: "u-99", message_id: "msg-anchor-99" });
      onEvent({ type: "compaction", ...compactionRecord });
      onEvent({ type: "delta", text: "压缩后的回答" });
      onEvent({
        type: "completed",
        message: makeMessage({ id: "msg-anchor-99", conversation_id: "conv-cmp", role: "assistant", content: "压缩后的回答" }),
      });
    };
    apiClient.listMessages = async () => ({
      messages: [
        makeMessage({ id: "u-99", conversation_id: "conv-cmp", role: "user", content: "问题" }),
        makeMessage({ id: "msg-anchor-99", conversation_id: "conv-cmp", role: "assistant", content: "压缩后的回答" }),
      ],
    });
    apiClient.listCompactions = async () => ({ compactions: [compactionRecord] });

    const store = createAgentWorkbenchStore();
    try {
      store.activeConversationId.set("conv-cmp");
      store.selectedEngineId.set("space:default");
      await store.sendPrompt("问题");
      expect(store.compactions().length).toBe(1);

      await store.selectConversation("conv-cmp");
      await store.selectConversation("conv-cmp");
      expect(store.compactions().length).toBe(1);
      expect(store.compactions()[0].afterMessageId).toBe("msg-anchor-99");
    } finally {
      store.dispose();
      apiClient.streamChat = origStreamChat;
      apiClient.listMessages = origListMessages;
      apiClient.listCompactions = origListCompactions;
    }
  });
});

describe("P0-4 & P0-5: Single-source reducer, runId isolation, conversation isolation & delete flush", () => {
  test("unifies reducer and engineSelection exports as a single source of truth and enforces strict runId isolation", async () => {
    expect(edgeEventReducer.applyEdgeEventToMessages).toBe(agentEdgeReducer.applyEdgeEventToMessages);
    expect(agentEdgeReducer.sortAvailableHarnesses).toBe(engineSelection.sortAvailableHarnesses);
    expect(agentEdgeReducer.resolveDefaultEngineSelection).toBe(
      engineSelection.resolveDefaultEngineSelection,
    );

    const staleDone = {
      seq: 10,
      event_type: "local_run_event",
      ts_ms: 2000,
      payload: { runId: "run-old", type: "done" },
    };
    expect(shouldIgnoreEdgeEventForRun(staleDone, "run-new")).toBe(true);
    expect(shouldIgnoreEdgeEventForRun(staleDone, "run-old")).toBe(false);
    expect(shouldIgnoreEdgeEventForRun(staleDone, null, new Set(["run-old"]))).toBe(true);

    setNativeBridgeForTest({
      runStart: async () => ({ runId: "run-active-2" }),
    });
    const store = createAgentWorkbenchStore();
    try {
      store.activeConversationId.set("conv-run");
      store.selectedEngineId.set("harness:claude");
      await store.sendPrompt("执行分析");
      expect(store.activeRunId()).toBe("run-active-2");
      expect(store.streaming()).toBe(true);

      // Delayed done event from an older run must NOT clear streaming or activeRunId
      store.handleEdgeEvent(staleDone);
      expect(store.activeRunId()).toBe("run-active-2");
      expect(store.streaming()).toBe(true);
    } finally {
      store.dispose();
      setNativeBridgeForTest(null);
    }
  });

  test("isolates per-conversation UI state across switches, flushes pending deletes on dispose, and rolls back failed rename", async () => {
    const origListMessages = apiClient.listMessages;
    const origListCompactions = apiClient.listCompactions;
    const origDeleteConv = apiClient.deleteConversation;
    const origUpdateConv = apiClient.updateConversation;
    const deletedIds: string[] = [];

    apiClient.listMessages = async () => ({ messages: [] });
    apiClient.listCompactions = async () => ({ compactions: [] });
    apiClient.deleteConversation = async (id) => {
      deletedIds.push(id);
    };
    apiClient.updateConversation = async () => {
      throw new Error("rename rejected");
    };

    const store = createAgentWorkbenchStore();
    try {
      store.conversations.set([
        { id: "c-a", space_id: "default", title: "会话 A", updated_at: "2026-04-12T10:00:00Z" },
        { id: "c-b", space_id: "default", title: "会话 B", updated_at: "2026-04-12T10:01:00Z" },
      ]);
      store.activeConversationId.set("c-a");
      store.contextUsedTokens.set(4200);
      store.enqueueMessage("稍后追问 A");

      // Switch to c-b -> c-a's queue and token usage do not leak into c-b
      await store.selectConversation("c-b");
      expect(store.contextUsedTokens()).toBe(0);
      expect(store.queuedMessages().length).toBe(0);

      // Switch back to c-a -> restored cleanly
      await store.selectConversation("c-a");
      expect(store.contextUsedTokens()).toBe(4200);
      expect(store.queuedMessages().length).toBe(1);

      // Rename failure rolls back title even when conversations list is non-empty
      await store.renameThread("c-a", "失败标题");
      expect(store.conversations().find((c) => c.id === "c-a")?.title).toBe("会话 A");

      // Deleting c-b then immediately disposing must flush pending delete instead of resurrecting it
      store.deleteThread("c-b");
      expect(deletedIds).toEqual([]);
      store.dispose();
      expect(deletedIds).toEqual(["c-b"]);
    } finally {
      apiClient.listMessages = origListMessages;
      apiClient.listCompactions = origListCompactions;
      apiClient.deleteConversation = origDeleteConv;
      apiClient.updateConversation = origUpdateConv;
    }
  });
});

describe("P1: SSE EOF flush, BARE_FILE_LINK_RE domain/IP guard, paste cap, metadata backfill & global SSE sync", () => {
  test("BARE_FILE_LINK_RE does not linkify domains or IPv4 addresses while preserving real source file links", () => {
    expect(parseFileLineLink("api.example.com:443")).toBeNull();
    expect(parseFileLineLink("127.0.0.1:3000")).toBeNull();
    expect(parseFileLineLink("db.internal:5432")).toBeNull();
    expect(parseFileLineLink("portal.io:8080")).toBeNull();
    expect(parseFileLineLink("v1.2.3:443")).toBeNull();

    const text = "连接 api.example.com:443 和 127.0.0.1:3000 失败，请排查 src/views/Chat.tsx:42 与 README.md:10。";
    const linked = linkifyFileLineRefs(text);
    expect(linked).not.toContain("fdb-file://api.example.com");
    expect(linked).not.toContain("fdb-file://127.0.0.1");
    expect(linked).toContain("[src/views/Chat.tsx:42](fdb-file://src%2Fviews%2FChat.tsx#L42)");
    expect(linked).toContain("[README.md:10](fdb-file://README.md#L10)");
  });

  test("consumeSseStream flushes trailing multi-byte UTF-8 and final SSE frame without trailing newline", async () => {
    const encoder = new TextEncoder();
    const frameBytes = encoder.encode('event: compaction\ndata: {"summary":"中文摘要","compacted_count":5}');
    const splitAt = frameBytes.length - 4;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(frameBytes.slice(0, splitAt));
        controller.enqueue(frameBytes.slice(splitAt));
        controller.close();
      },
    });
    const received: Array<{ eventType: string; data: string }> = [];
    await consumeSseStream(new Response(stream), (eventType, data) => {
      received.push({ eventType, data });
    });
    expect(received).toEqual([
      { eventType: "compaction", data: '{"summary":"中文摘要","compacted_count":5}' },
    ]);
  });

  test("partitionClassifiedAttachments enforces 10-attachment cap and preserves >=15KiB clipboard chips", () => {
    const bigText = "A".repeat(LARGE_PASTE_TEXT_THRESHOLD_BYTES + 64);
    const pasteRes = classifyPasteEvent(
      { text: bigText, html: null, uris: [], files: [], mimeTypes: ["text/plain"] } as never,
      0,
    );
    expect(pasteRes.convertedLargeText).toBe(true);
    const partitioned = partitionClassifiedAttachments([], pasteRes.attachments);
    expect(partitioned.fileItems.length).toBe(1);
    expect(partitioned.fileItems[0].kind).toBe("clipboard-text");
    expect(partitioned.fileItems[0].textContent).toBe(bigText);

    const existing = Array.from({ length: MAX_CHAT_ATTACHMENTS }, (_, i) => ({
      id: `a-${i}`,
      name: `f-${i}.txt`,
      kind: "file" as const,
      status: "ready" as const,
    }));
    const capped = partitionClassifiedAttachments(existing, pasteRes.attachments);
    expect(capped.fileItems.length).toBe(0);
    expect(capped.localPaths.length).toBe(0);
  });

  test("normalizeServerChatMessage backfills tool_trace.error & approval and store syncs global sseConnectionState", () => {
    const msg = normalizeServerChatMessage(
      {
        id: "m-hist-1",
        role: "assistant",
        content: "执行失败",
        metadata_json: {
          tool_trace: [
            { id: "t-1", tool_name: "shell", ok: false, summary: "exit 1", error: "permission denied" },
          ],
          approval: {
            id: "apr-hist-1",
            action_kind: "tool.shell",
            summary: "Run deploy script",
            status: "pending",
          },
        },
      },
      "conv-hist",
    );
    expect(msg.tool_calls?.[0].status).toBe("failed");
    expect(msg.tool_calls?.[0].error).toBe("permission denied");
    expect(msg.approval?.id).toBe("apr-hist-1");
    expect(msg.approval?.tool_name).toBe("tool.shell");

    const store = createAgentWorkbenchStore();
    try {
      globalSseConnectionState.set("reconnecting");
      expect(store.sseConnectionState()).toBe("reconnecting");
      expect(store.sseReconnectAttempt()).toBeGreaterThanOrEqual(1);
      globalSseConnectionState.set("offline");
      expect(store.sseConnectionState()).toBe("offline");
      globalSseConnectionState.set("connected");
      expect(store.sseConnectionState()).toBe("connected");
      expect(store.sseReconnectAttempt()).toBe(0);
    } finally {
      store.dispose();
    }
  });
});
