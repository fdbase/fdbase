/**
 * Shared chat & approval wire normalizers and SSE stream helpers for `api.ts` and `agentStreamOps.ts`.
 * Ensures 1:1 contract parity with FDBase Rust server endpoints:
 * - `POST /api/v1/approvals/{id}/decide` (`"approve" | "reject"`)
 * - `POST /api/v1/spaces/{space_id}/memory/dream-runs/{run_id}/proposals/decide`
 * - `POST /api/v1/conversations/{id}/messages/{stream | {msg_id}/edit | {msg_id}/regenerate}` SSE
 */
import { t } from "./i18n";
import type {
  ApprovalItem,
  ChatAttachmentInput,
  ChatMessage,
  ChatMessageAttachment,
  ChatStreamEvent,
  ChatToolCall,
  DreamBatchApprovalPayload,
  MemoryAttributionItem,
} from "./types";

export type WireApprovalDecision = "approve" | "reject";
export type InputApprovalDecision = "approve" | "reject" | "approved" | "rejected";

/** Normalizes any internal approval decision into the strict server enum `"approve" | "reject"`. */
export function normalizeApprovalDecisionWire(
  decision: InputApprovalDecision,
): WireApprovalDecision {
  return decision === "reject" || decision === "rejected" ? "reject" : "approve";
}

/** Normalizes a server approval object (from REST `listApprovals`, `decideApproval`, or SSE `approval_required`). */
export function normalizeServerApproval(
  raw: Record<string, unknown>,
  fallbackConvId?: string,
): ApprovalItem {
  const payloadObj =
    raw.payload_json && typeof raw.payload_json === "object"
      ? (raw.payload_json as Record<string, unknown>)
      : null;
  const hasDreamProposals = Boolean(payloadObj && Array.isArray(payloadObj.proposals));
  const payloadPreview =
    typeof raw.payload_preview === "string" && raw.payload_preview.trim().length > 0
      ? raw.payload_preview
      : hasDreamProposals
        ? JSON.stringify(payloadObj)
        : typeof raw.summary === "string" && raw.summary.trim().length > 0
          ? raw.summary
          : raw.payload_json !== undefined && raw.payload_json !== null
            ? typeof raw.payload_json === "string"
              ? raw.payload_json
              : JSON.stringify(raw.payload_json)
            : "";

  const runIdRaw = raw.run_id ?? payloadObj?.run_id;
  const convIdRaw = raw.conversation_id ?? fallbackConvId;
  const statusRaw = String(raw.status ?? "pending").toLowerCase();
  const status: ApprovalItem["status"] =
    statusRaw === "approved" || statusRaw === "approve"
      ? "approved"
      : statusRaw === "rejected" || statusRaw === "reject"
        ? "rejected"
        : "pending";
  const riskRaw = String(raw.risk_level ?? "medium").toLowerCase();
  const risk_level: ApprovalItem["risk_level"] =
    riskRaw === "low" || riskRaw === "high" ? riskRaw : "medium";

  return {
    id: String(raw.id ?? ""),
    conversation_id: convIdRaw ? String(convIdRaw) : undefined,
    run_id: runIdRaw ? String(runIdRaw) : undefined,
    title: String(raw.title ?? raw.summary ?? raw.action_kind ?? raw.tool_name ?? t("common.actionApproval")),
    tool_name: String(raw.action_kind ?? raw.tool_name ?? ""),
    payload_preview: payloadPreview,
    risk_level,
    status,
    created_at: String(raw.created_at ?? ""),
  };
}

/** Normalizes a server `MessageView` (including `metadata_json` tool_trace errors, approvals, and memory metadata). */
export function normalizeServerChatMessage(
  m: Record<string, unknown>,
  conversationId: string,
): ChatMessage {
  const meta =
    m.metadata_json && typeof m.metadata_json === "object"
      ? (m.metadata_json as Record<string, unknown>)
      : m.metadata && typeof m.metadata === "object"
        ? (m.metadata as Record<string, unknown>)
        : undefined;
  const thinkingText =
    typeof meta?.thinking === "string" && meta.thinking.trim().length > 0
      ? meta.thinking
      : undefined;
  const thinkingElapsed =
    typeof meta?.thinking_elapsed_ms === "number" && Number.isFinite(meta.thinking_elapsed_ms)
      ? meta.thinking_elapsed_ms
      : undefined;
  const rawTrace = Array.isArray(meta?.tool_trace) ? meta.tool_trace : [];
  const toolCalls: ChatToolCall[] | undefined =
    rawTrace.length > 0
      ? rawTrace.map((entry, idx) => {
          const rec = (entry && typeof entry === "object" ? entry : {}) as Record<string, unknown>;
          const ok = typeof rec.ok === "boolean" ? rec.ok : rec.status !== "failed";
          const outputStr =
            typeof rec.output === "string"
              ? rec.output
              : typeof rec.summary === "string"
                ? rec.summary
                : undefined;
          const errorStr =
            typeof rec.error === "string" && rec.error.trim()
              ? rec.error
              : !ok && outputStr
                ? outputStr
                : undefined;
          return {
            id:
              typeof rec.id === "string" && rec.id
                ? rec.id
                : `${String(m.id ?? "msg")}-tool-${idx}`,
            name: String(rec.tool_name ?? rec.name ?? "tool"),
            status: ok ? "completed" : "failed",
            summary: typeof rec.summary === "string" ? rec.summary : undefined,
            args:
              typeof rec.arguments === "string" ||
              (rec.arguments !== null &&
                typeof rec.arguments === "object" &&
                !Array.isArray(rec.arguments))
                ? (rec.arguments as string | Record<string, unknown>)
                : undefined,
            output: outputStr,
            error: errorStr,
            duration_ms:
              typeof rec.duration_ms === "number" && Number.isFinite(rec.duration_ms)
                ? rec.duration_ms
                : undefined,
          };
        })
      : undefined;

  const rawApproval =
    m.approval && typeof m.approval === "object"
      ? (m.approval as Record<string, unknown>)
      : meta?.approval && typeof meta.approval === "object"
        ? (meta.approval as Record<string, unknown>)
        : null;
  const approval = rawApproval ? normalizeServerApproval(rawApproval, conversationId) : undefined;

  const memoryAttributions = Array.isArray(m.memory_attributions)
    ? (m.memory_attributions as MemoryAttributionItem[])
    : Array.isArray(meta?.memory_attributions)
      ? (meta.memory_attributions as MemoryAttributionItem[])
      : undefined;

  const dreamBatchApproval =
    m.dream_batch_approval && typeof m.dream_batch_approval === "object"
      ? (m.dream_batch_approval as DreamBatchApprovalPayload)
      : meta?.dream_batch_approval && typeof meta.dream_batch_approval === "object"
        ? (meta.dream_batch_approval as DreamBatchApprovalPayload)
        : undefined;

  return {
    id: String(m.id ?? ""),
    conversation_id: String(m.conversation_id ?? conversationId),
    role: (m.role as ChatMessage["role"]) ?? "assistant",
    content: String(m.content ?? ""),
    bot_name: m.author_name ? String(m.author_name) : undefined,
    thinking: thinkingText,
    thinking_elapsed_ms: thinkingElapsed,
    thinking_done: thinkingText ? true : undefined,
    tool_calls: toolCalls,
    approval,
    memory_attributions: memoryAttributions,
    dream_batch_approval: dreamBatchApproval,
    metadata: meta,
    attachments: Array.isArray(m.attachments)
      ? (m.attachments as ChatMessageAttachment[])
      : Array.isArray(meta?.attachments)
        ? (meta.attachments as ChatMessageAttachment[])
        : undefined,
    workspace_refs: Array.isArray(m.workspace_refs)
      ? (m.workspace_refs as string[])
      : Array.isArray(meta?.workspace_refs)
        ? (meta.workspace_refs as string[])
        : undefined,
    created_at: String(m.created_at ?? ""),
  };
}

/**
 * Robust SSE parser:
 * - Flushes trailing UTF-8 bytes via `decoder.decode()` on stream EOF.
 * - Processes any trailing buffer line even when the final frame omits a trailing `\n`.
 */
export async function consumeSseStream(
  response: Response,
  onData: (eventType: string, data: string, id?: string) => void,
  signal?: AbortSignal,
): Promise<void> {
  const reader = response.body?.getReader();
  if (!reader) return;
  const decoder = new TextDecoder();
  let buffer = "";
  let currentEvent = "message";
  let currentId: string | undefined;
  let dataLines: string[] = [];

  const flush = () => {
    if (dataLines.length > 0) {
      onData(currentEvent, dataLines.join("\n"), currentId);
      dataLines = [];
      currentEvent = "message";
    }
  };

  const processLine = (line: string) => {
    if (line === "") {
      flush();
    } else if (line.startsWith("event:")) {
      currentEvent = line.slice(6).trim();
    } else if (line.startsWith("id:")) {
      currentId = line.slice(3).trim();
    } else if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).trimStart());
    }
  };

  try {
    while (!signal?.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        processLine(line);
      }
    }
    if (!signal?.aborted) {
      buffer += decoder.decode();
      if (buffer.length > 0) {
        for (const line of buffer.split(/\r?\n/)) {
          processLine(line);
        }
        buffer = "";
      }
      flush();
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore release error when stream already closed
    }
  }
}

/** Shared SSE POST error extractor + frame dispatcher for chat stream/edit/regenerate endpoints. */
export async function executeChatSsePost(opts: {
  url: string;
  token: string | null;
  body: unknown;
  onEvent?: (ev: ChatStreamEvent) => void;
  signal?: AbortSignal;
  onUnauthorized?: () => void;
  errorLabel: string;
  makeApiError: (status: number, msg: string, code?: string, data?: unknown) => Error;
}): Promise<void> {
  const res = await fetch(opts.url, {
    method: "POST",
    headers: {
      Accept: "text/event-stream",
      "Content-Type": "application/json",
      ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
    },
    body: JSON.stringify(opts.body),
    signal: opts.signal,
  });
  if (res.status === 401) {
    opts.onUnauthorized?.();
    throw opts.makeApiError(401, t("common.sessionExpired"), "UNAUTHORIZED");
  }
  if (!res.ok) {
    let msg = `${opts.errorLabel} (HTTP ${res.status})`;
    let code: string | undefined;
    let errData: Record<string, unknown> = {};
    try {
      const errJson = (await res.json()) as Record<string, unknown>;
      errData = errJson;
      if (typeof errJson.message === "string") msg = errJson.message;
      else if (typeof errJson.error === "string") msg = errJson.error;
      if (typeof errJson.code === "string") code = errJson.code;
    } catch {
      // keep HTTP status fallback message
    }
    const retryAfterHeader = res.headers.get("retry-after");
    if (retryAfterHeader) {
      const parsedRetry = Number(retryAfterHeader);
      if (Number.isFinite(parsedRetry) && parsedRetry > 0) {
        errData = { ...errData, retry_after_secs: parsedRetry };
      }
    }
    throw opts.makeApiError(res.status, msg, code, errData);
  }
  await consumeSseStream(
    res,
    (eventType, data) => {
      if (!opts.onEvent) return;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(data) as Record<string, unknown>;
      } catch {
        // ignore malformed keepalive frame
        return;
      }
      opts.onEvent({ type: (parsed.type as string) ?? eventType, ...parsed } as ChatStreamEvent);
    },
    opts.signal,
  );
}

/** Converts an internal attachment kind into the server `ChatAttachmentKindDto` enum. */
export function toServerAttachmentKind(
  kind?: string,
): ChatAttachmentInput["kind"] {
  if (kind === "image" || kind === "pdf" || kind === "code") return kind;
  return "document";
}
