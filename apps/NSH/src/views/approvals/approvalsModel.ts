/**
 * Unified Approval Center domain model & classifier (ROADMAP §7 P1-2).
 * Unifies 4 approval streams:
 * - `bot_write`: Bot / Agent write operations (KB, Table, Connector)
 * - `local_exec`: Local high-risk delegation (`node_run_task`, PTY/shell, shim HITL)
 * - `memory_proposal`: MemoryHub ingest/edit/forget proposals
 * - `plugin_permission`: ManifestV2 plugin permission & capability grants
 */
import type { ApprovalItem, ShimSessionInfo } from "../../lib/types";
import {
  redactSensitiveApprovalText,
  redactSensitiveApprovalValue,
  truncateApprovalPayload,
} from "../agent/zcodeChatModel";

/** Hard UTF-8 byte ceiling for expanded approval payloads in NotificationPopover & Detail Drawer. */
export const APPROVAL_PAYLOAD_DISPLAY_MAX_BYTES = 4 * 1024;

export type ApprovalCategory =
  | "bot_write"
  | "local_exec"
  | "memory_proposal"
  | "plugin_permission";

export type ApprovalCategoryFilter = "all" | ApprovalCategory;
export type ApprovalRiskLevel = "low" | "medium" | "high";
export type ApprovalRiskFilter = "all" | ApprovalRiskLevel;
export type ApprovalStatus = "pending" | "approved" | "rejected";
export type ApprovalStatusFilter = "all" | ApprovalStatus;

export interface UnifiedApprovalRecord {
  id: string;
  source: "server" | "local_shim";
  category: ApprovalCategory;
  title: string;
  toolName: string;
  payloadPreview: string;
  formattedPayload: string;
  riskLevel: ApprovalRiskLevel;
  status: ApprovalStatus;
  createdAt: string;
  conversationId?: string;
  runId?: string;
  shimSessionId?: string;
  decisionNote?: string;
}

export interface ApprovalFilterCriteria {
  category: ApprovalCategoryFilter;
  risk: ApprovalRiskFilter;
  status: ApprovalStatusFilter;
  query: string;
}

export function classifyApprovalCategory(toolName: string, title = ""): ApprovalCategory {
  const combined = `${toolName} ${title}`.toLowerCase();
  if (
    combined.includes("node_run_task") ||
    combined.includes("local_exec") ||
    combined.includes("shim") ||
    combined.includes("pty") ||
    combined.includes("shell") ||
    combined.includes("worktree") ||
    combined.includes("cli_agent")
  ) {
    return "local_exec";
  }
  if (
    combined.includes("memory") ||
    combined.includes("memor") ||
    combined.includes("recall") ||
    combined.includes("forget")
  ) {
    return "memory_proposal";
  }
  if (
    combined.includes("plugin") ||
    combined.includes("extension") ||
    combined.includes("manifest") ||
    combined.includes("permission") ||
    combined.includes("mcp.grant")
  ) {
    return "plugin_permission";
  }
  return "bot_write";
}

export function normalizeRiskLevel(raw?: string): ApprovalRiskLevel {
  if (raw === "high" || raw === "medium" || raw === "low") return raw;
  return "medium";
}

export function normalizeStatus(raw?: string): ApprovalStatus {
  if (raw === "approved" || raw === "rejected" || raw === "pending") return raw;
  return "pending";
}

/** Redacts inline sensitive key/value pairs in raw approval payload text. */
export function redactSensitivePayloadText(text: string): string {
  return redactSensitiveApprovalText(text ?? "");
}

/** Recursively redacts sensitive fields (tokens, secrets, passwords, API keys, cookies, auth). */
export function redactSensitivePayload(value: unknown): unknown {
  return redactSensitiveApprovalValue(value);
}

export function formatApprovalPayload(
  preview: string,
  maxBytes = APPROVAL_PAYLOAD_DISPLAY_MAX_BYTES,
): string {
  const trimmed = (preview ?? "").trim();
  if (!trimmed) return "{}";
  let rendered: string;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    rendered = JSON.stringify(redactSensitivePayload(parsed), null, 2);
  } catch {
    rendered = redactSensitivePayloadText(trimmed);
  }
  return truncateApprovalPayload(rendered, maxBytes).text;
}

export function fromServerApproval(item: ApprovalItem): UnifiedApprovalRecord {
  const rawPreview = item.payload_preview ?? "";
  let safePreview = redactSensitivePayloadText(rawPreview);
  if (rawPreview.trim()) {
    try {
      const parsed: unknown = JSON.parse(rawPreview);
      safePreview = JSON.stringify(redactSensitivePayload(parsed));
    } catch {
      safePreview = redactSensitivePayloadText(rawPreview);
    }
  }
  return {
    id: item.id,
    source: "server",
    category: classifyApprovalCategory(item.tool_name, item.title),
    title: item.title || item.tool_name || "Approval Request",
    toolName: item.tool_name || "unknown_tool",
    payloadPreview: safePreview,
    formattedPayload: formatApprovalPayload(rawPreview),
    riskLevel: normalizeRiskLevel(item.risk_level),
    status: normalizeStatus(item.status),
    createdAt: item.created_at ?? "",
    conversationId: item.conversation_id,
    runId: item.run_id,
  };
}

export function fromShimSessions(
  sessions: ShimSessionInfo[],
  isZh = true,
): UnifiedApprovalRecord[] {
  const records: UnifiedApprovalRecord[] = [];
  for (const s of sessions) {
    if (s.pending_hitl_count <= 0) continue;
    const payload = JSON.stringify({
      session_id: s.session_id,
      pid: s.pid,
      state: s.state,
      socket_path: s.socket_path,
      pending_hitl_count: s.pending_hitl_count,
    });
    records.push({
      id: `shim:${s.session_id}`,
      source: "local_shim",
      category: "local_exec",
      title: isZh
        ? `本机高危委托 HITL (${s.session_id})`
        : `Local High-Risk HITL (${s.session_id})`,
      toolName: "node_run_task",
      payloadPreview: payload,
      formattedPayload: formatApprovalPayload(payload),
      riskLevel: "high",
      status: "pending",
      createdAt: new Date().toISOString(),
      shimSessionId: s.session_id,
    });
  }
  return records;
}

export function filterApprovals(
  items: UnifiedApprovalRecord[],
  criteria: ApprovalFilterCriteria,
): UnifiedApprovalRecord[] {
  const q = criteria.query.trim().toLowerCase();
  return items.filter((item) => {
    if (criteria.category !== "all" && item.category !== criteria.category) return false;
    if (criteria.risk !== "all" && item.riskLevel !== criteria.risk) return false;
    if (criteria.status !== "all" && item.status !== criteria.status) return false;
    if (q.length > 0) {
      const hay = `${item.title} ${item.toolName} ${item.payloadPreview} ${item.id}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

export function categoryLabel(cat: ApprovalCategory, isZh: boolean): string {
  switch (cat) {
    case "bot_write":
      return isZh ? "Bot 写操作" : "Bot Write";
    case "local_exec":
      return isZh ? "本机高危委托" : "Local Delegation";
    case "memory_proposal":
      return isZh ? "记忆提案" : "Memory Proposal";
    case "plugin_permission":
      return isZh ? "插件权限" : "Plugin Permission";
  }
}

export function riskLabel(risk: ApprovalRiskLevel, isZh: boolean): string {
  switch (risk) {
    case "high":
      return isZh ? "高风险" : "High Risk";
    case "medium":
      return isZh ? "中风险" : "Medium Risk";
    case "low":
      return isZh ? "低风险" : "Low Risk";
  }
}

export function statusLabel(status: ApprovalStatus, isZh: boolean): string {
  switch (status) {
    case "pending":
      return isZh ? "待审批" : "Pending";
    case "approved":
      return isZh ? "已批准" : "Approved";
    case "rejected":
      return isZh ? "已拒绝" : "Rejected";
  }
}
