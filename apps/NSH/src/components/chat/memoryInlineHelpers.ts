/**
 * Pure helpers for M6 inline memory闭环 in ChatStreamPane:
 * - Bookkeeping memory tool detection (silent single-line collapse)
 * - Smart tier/category/topic_path/fdb:// suggestion when distilling a chat message into memory
 * - Dreaming batch HITL approval payload extraction
 */
import type {
  ApprovalItem,
  ChatToolCall,
  DreamBatchApprovalPayload,
  MemoryDreamProposal,
  MemoryKind,
  MemoryTier,
} from "../../lib/types";

const BOOKKEEPING_TOOL_PATTERNS: readonly RegExp[] = [
  /bookkeeping/i,
  /^memory[._-](?:touch|access|access_log|warm_patch|index|sync|stats|prune|heartbeat|snapshot|record_hit)$/i,
  /^core\.memory[._-](?:bookkeeping|touch|access|warm_patch|index|sync)$/i,
];

/** Returns true when a tool call is a background memory bookkeeping step that should silently collapse. */
export function isMemoryBookkeepingTool(toolName: string): boolean {
  const clean = toolName.trim();
  if (!clean) return false;
  return BOOKKEEPING_TOOL_PATTERNS.some((re) => re.test(clean));
}

export function splitBookkeepingToolCalls(calls: readonly ChatToolCall[]): {
  bookkeeping: ChatToolCall[];
  regular: ChatToolCall[];
} {
  const bookkeeping: ChatToolCall[] = [];
  const regular: ChatToolCall[] = [];
  for (const call of calls) {
    if (isMemoryBookkeepingTool(call.name)) {
      bookkeeping.push(call);
    } else {
      regular.push(call);
    }
  }
  return { bookkeeping, regular };
}

export interface DistillMemorySuggestion {
  content: string;
  category: MemoryKind;
  tier: MemoryTier;
  topicPath: string;
  sourceUri: string;
}

/** Strips bare Markdown syntax (`**`, `` ` ``, `[label](uri)`, headings) for clean memory text. */
function stripInlineMarkdown(raw: string): string {
  return raw
    .replace(/```tool_trace[\s\S]*?```/g, "")
    .replace(/\[([^\]]+)\]\((?:fdb|https?|mcp|external):\/\/[^)]+\)/gi, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Suggests memory metadata (`tier`, `category`, `topic_path`, `fdb://` source) from a chat message. */
export function suggestMemoryFromMessage(params: {
  content: string;
  spaceId: string;
  conversationId: string;
  messageId: string;
}): DistillMemorySuggestion {
  const clean = stripInlineMarkdown(params.content);
  const lower = clean.toLowerCase();

  let category: MemoryKind = "fact";
  let topicPath = "notes/general";

  if (/(偏好|习惯|喜欢|风格|称呼|不要用|prefer|style|tone)/i.test(lower)) {
    category = "preference";
    topicPath = "preferences/workflow";
  } else if (/(决定|决策|方案|架构|选型|采用|adr|decision|architecture)/i.test(lower)) {
    category = "decision";
    topicPath = "decisions/architecture";
  } else if (/(步骤|流程|sop|发布|部署|检查清单|runbook|procedure|workflow)/i.test(lower)) {
    category = "procedure";
    topicPath = "procedures/ops";
  }

  // Short high-density preferences/decisions default to hot_index; longer content goes to cold_note
  const tier: MemoryTier =
    clean.length <= 160 && (category === "preference" || category === "decision")
      ? "hot_index"
      : "cold_note";

  const space = params.spaceId.trim() || "default";
  const conv = params.conversationId.trim() || "chat";
  const msg = params.messageId.trim() || String(Date.now());
  const sourceUri = `fdb://${space}/conversations/${conv}#${msg}`;

  return {
    content: clean,
    category,
    tier,
    topicPath,
    sourceUri,
  };
}

/**
 * Extracts a structured `DreamBatchApprovalPayload` from a generic `ApprovalItem`
 * when `tool_name` / `payload_preview` represents an M3 Dreaming batch HITL card.
 */
export function extractDreamBatchFromApproval(
  approval: ApprovalItem,
): DreamBatchApprovalPayload | null {
  const tool = (approval.tool_name ?? "").toLowerCase();
  const isDreamTool =
    tool.includes("memory_dream") ||
    tool.includes("dream_batch") ||
    tool.includes("memory.dream") ||
    tool.includes("dreamer");

  let parsed: Record<string, unknown> | null = null;
  if (approval.payload_preview?.trim().startsWith("{")) {
    try {
      const obj = JSON.parse(approval.payload_preview) as unknown;
      if (obj && typeof obj === "object") {
        parsed = obj as Record<string, unknown>;
      }
    } catch {
      parsed = null;
    }
  }

  const rawProposals = Array.isArray(parsed?.proposals)
    ? (parsed!.proposals as Record<string, unknown>[])
    : null;

  if (!isDreamTool && !rawProposals) return null;

  const proposals: MemoryDreamProposal[] = (rawProposals ?? []).map((p, idx) => {
    const rawAction = String(p.action ?? "add").toLowerCase();
    const action: MemoryDreamProposal["action"] =
      rawAction === "update" || rawAction === "move_cold" || rawAction === "retire"
        ? rawAction
        : "add";
    return {
      id: String(p.id ?? `prop-${idx + 1}`),
      action,
      target_entry_id: p.target_entry_id ? String(p.target_entry_id) : null,
      tier: p.tier === "hot_index" ? "hot_index" : "cold_note",
      topic_path: String(p.topic_path ?? "notes/general"),
      content: String(p.content ?? p.summary ?? ""),
      verbatim_quote: String(p.verbatim_quote ?? ""),
      source_uri: p.source_uri ? String(p.source_uri) : null,
      status:
        p.status === "approved" || p.status === "rejected" ? p.status : "pending",
    };
  });

  if (proposals.length === 0) return null;

  return {
    approval_id: approval.id,
    run_id: String(parsed?.run_id ?? approval.run_id ?? approval.id),
    title: approval.title || "后台记忆整理批量审批",
    status: approval.status,
    proposals,
  };
}
