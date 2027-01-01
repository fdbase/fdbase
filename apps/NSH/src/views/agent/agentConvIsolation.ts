/**
 * Per-conversation UI state isolation, cloud attachment/workspace_ref payload builder,
 * and `runId` edge-event isolation guard for `agentState.ts` and `agentStreamOps.ts`.
 */
import { toServerAttachmentKind } from "../../lib/chatApiHelpers";
import type {
  ChatAttachmentInput,
  ChatMessage,
  ChatMessageAttachment,
  EdgeEventEnvelope,
} from "../../lib/types";
import type {
  PendingPermissionRequest,
  TimelineMarkerItem,
  TurnCheckpointEntry,
} from "./agentTypes";
import type { AskUserQuestionRequest } from "./AskUserQuestionCard";
import { extractFdbResourceRefs } from "./chatWorkspaceRefs";
import { normalizeAttachmentMime } from "./composerAttachments";
import type { TurnDiagnosticMetric } from "./SessionDiagnosticsPane";
import type { QueuedMessageItem, StreamRecoveryErrorInfo } from "./zcodeChatModel";

export interface ConvIsolatedState {
  pendingPermissions: PendingPermissionRequest[];
  pendingQuestions: AskUserQuestionRequest[];
  queuedMessages: QueuedMessageItem[];
  queuePaused: boolean;
  streamError: StreamRecoveryErrorInfo | null;
  turnMetrics: TurnDiagnosticMetric[];
  contextUsedTokens: number;
  timelineMarkers: TimelineMarkerItem[];
  turnCheckpoints: Record<string, TurnCheckpointEntry>;
  editingMessage: ChatMessage | null;
}

export function createEmptyConvIsolatedState(): ConvIsolatedState {
  return {
    pendingPermissions: [],
    pendingQuestions: [],
    queuedMessages: [],
    queuePaused: false,
    streamError: null,
    turnMetrics: [],
    contextUsedTokens: 0,
    timelineMarkers: [],
    turnCheckpoints: {},
    editingMessage: null,
  };
}

export interface ConvIsolationRegistry {
  get(convId: string): ConvIsolatedState;
  save(convId: string, state: ConvIsolatedState): void;
  update(convId: string, updater: (prev: ConvIsolatedState) => ConvIsolatedState): void;
  delete(convId: string): void;
  clear(): void;
}

export function createConvIsolationRegistry(): ConvIsolationRegistry {
  const map = new Map<string, ConvIsolatedState>();
  return {
    get(convId: string): ConvIsolatedState {
      return map.get(convId) ?? createEmptyConvIsolatedState();
    },
    save(convId: string, state: ConvIsolatedState): void {
      if (!convId) return;
      map.set(convId, state);
    },
    update(convId: string, updater: (prev: ConvIsolatedState) => ConvIsolatedState): void {
      if (!convId) return;
      map.set(convId, updater(map.get(convId) ?? createEmptyConvIsolatedState()));
    },
    delete(convId: string): void {
      map.delete(convId);
    },
    clear(): void {
      map.clear();
    },
  };
}

export interface CloudAttachmentLike {
  id: string;
  name: string;
  sizeBytes?: number;
  kind?: "image" | "pdf" | "code" | "file" | "clipboard-text" | "directory" | "link";
  mimeType?: string;
  uploading?: boolean;
  uploadError?: string | null;
  uri?: string;
  localPath?: string;
  blobKey?: string | null;
  textContent?: string;
}

export type CloudTurnPayloadResult =
  | {
      ok: true;
      content: string;
      attachments: ChatAttachmentInput[];
      workspaceRefs: string[];
      displayAttachments: ChatMessageAttachment[];
    }
  | {
      ok: false;
      reason: "uploading" | "upload_failed" | "empty";
      message: string;
    };

/**
 * Builds structured cloud chat turn payload (`attachments` + `workspace_refs`).
 * Strictly blocks sending uploading/failed local attachments and NEVER leaks local absolute
 * paths (`/Users/...`) or temporary `att-*` IDs into cloud message text.
 */
export function buildCloudTurnPayload(params: {
  promptText: string;
  attachments: readonly CloudAttachmentLike[];
  isEn: boolean;
}): CloudTurnPayloadResult {
  const trimmed = params.promptText.trim();
  const list = params.attachments;

  if (!trimmed && list.length === 0) {
    return {
      ok: false,
      reason: "empty",
      message: params.isEn ? "Message cannot be empty." : "消息内容不能为空。",
    };
  }

  const stillUploading = list.find((a) => a.uploading);
  if (stillUploading) {
    return {
      ok: false,
      reason: "uploading",
      message: params.isEn
        ? `Waiting for attachment "${stillUploading.name}" to finish uploading.`
        : `附件「${stillUploading.name}」仍在上传中，请稍候再发送。`,
    };
  }

  const failed = list.find(
    (a) =>
      Boolean(a.uploadError) ||
      (!a.uri && !a.blobKey && !(a.textContent && a.textContent.trim().length > 0)),
  );
  if (failed) {
    return {
      ok: false,
      reason: "upload_failed",
      message: params.isEn
        ? `Attachment "${failed.name}" failed to upload. Please remove or retry before sending.`
        : `附件「${failed.name}」未完成云端上传${failed.uploadError ? `（${failed.uploadError}）` : ""}，请移除或重试后再发送。`,
    };
  }

  const workspaceRefSet = new Set<string>();
  for (const ref of extractFdbResourceRefs(trimmed)) {
    workspaceRefSet.add(ref.uri);
  }

  const structuredAttachments: ChatAttachmentInput[] = [];
  const displayAttachments: ChatMessageAttachment[] = [];

  for (const att of list) {
    const uri = att.uri?.trim();
    if (uri && uri.toLowerCase().startsWith("fdb://")) {
      for (const parsed of extractFdbResourceRefs(uri)) {
        workspaceRefSet.add(parsed.uri);
      }
    }
    const serverKind = toServerAttachmentKind(
      att.kind === "clipboard-text" ? "code" : att.kind,
    );
    const mimeType = att.mimeType || normalizeAttachmentMime(att.name);
    structuredAttachments.push({
      kind: serverKind,
      name: att.name,
      mime_type: mimeType,
      size_bytes: att.sizeBytes ?? null,
      blob_key: att.blobKey ?? null,
      extracted_text: att.textContent ?? null,
    });
    displayAttachments.push({
      id: att.id,
      name: att.name,
      size_bytes: att.sizeBytes,
      uri,
      kind: serverKind,
      mime_type: mimeType,
      blob_key: att.blobKey ?? null,
      extracted_text: att.textContent ?? null,
    });
  }

  const content =
    trimmed ||
    (params.isEn
      ? `Analyze attached files: ${list.map((a) => a.name).join(", ")}`
      : `请分析附件：${list.map((a) => a.name).join("、")}`);

  return {
    ok: true,
    content,
    attachments: structuredAttachments,
    workspaceRefs: Array.from(workspaceRefSet),
    displayAttachments,
  };
}

/**
 * Returns `true` when an incoming local-run EdgeEvent belongs to a different or stale `runId`
 * and must be ignored so delayed events never corrupt or terminate the current active run.
 */
export function shouldIgnoreEdgeEventForRun(
  ev: EdgeEventEnvelope,
  activeRunId: string | null,
  endedRunIds?: ReadonlySet<string>,
): boolean {
  const payload = ev.payload ?? {};
  const evRunId = String(payload.runId ?? payload.run_id ?? "").trim();
  if (!evRunId) return false;
  if (activeRunId !== null && evRunId !== activeRunId) return true;
  if (endedRunIds?.has(evRunId)) return true;
  return false;
}

/** Encodes a server compaction event/record as a deterministic persisted system compaction marker message. */
export function encodeServerCompactionMessage(
  conversationId: string,
  entry: {
    id?: string;
    anchor_message_id?: string | null;
    summary: string;
    compacted_count: number;
    created_at?: string;
  },
  _fallbackIdx = 0,
): ChatMessage {
  const explicitId = entry.id?.trim() || "";
  const anchorId = entry.anchor_message_id?.trim() || "";
  const summaryTrimmed = entry.summary.trim();
  const id = explicitId
    ? `compaction-${explicitId}`
    : anchorId
      ? `compaction-anchor-${anchorId}`
      : `compaction-det-${entry.created_at ?? ""}:${entry.compacted_count}:${summaryTrimmed.slice(0, 48)}`;
  const meta = JSON.stringify({
    afterMessageId: anchorId,
    compactedCount: entry.compacted_count,
  });
  return {
    id,
    conversation_id: conversationId,
    role: "system",
    content: `<!-- fdb:compaction ${meta} -->\n${entry.summary}`,
    created_at: entry.created_at || new Date().toISOString(),
  };
}

export function formatChatMessageTime(iso?: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(11, 16) || "";
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export function parseDiffLineStatsByFile(
  patch: string,
): Map<string, { added: number; deleted: number }> {
  const map = new Map<string, { added: number; deleted: number }>();
  if (!patch) return map;
  let currentFile: string | null = null;
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git ")) {
      const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      currentFile = match ? match[2].trim() : null;
      if (currentFile && !map.has(currentFile)) map.set(currentFile, { added: 0, deleted: 0 });
      continue;
    }
    if (!currentFile || line.startsWith("+++") || line.startsWith("---")) continue;
    const stats = map.get(currentFile);
    if (!stats) continue;
    if (line.startsWith("+")) stats.added += 1;
    else if (line.startsWith("-")) stats.deleted += 1;
  }
  return map;
}
