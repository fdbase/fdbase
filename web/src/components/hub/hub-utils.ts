import type { ToneContextItem } from "../tone/context-tray.tsx";
import type { ToneCitationSource } from "../tone/sources-bar.tsx";
import type { ToneTokenBreakdown } from "../tone/token-meter.tsx";
import type { ToneApprovalRiskLevel } from "../ui/approval-card.tsx";
import type { ToneModelOption } from "../ui/model-switcher.tsx";
import type { ToneMentionChip, TonePromptAttachment } from "../ui/prompt-composer.tsx";
import type { TranslationKey } from "../../lib/locales/zh-CN.ts";
import { formatFdbUriLabel, parseFdbUri } from "../../lib/navigation.ts";
import type {
  ConversationMessage,
  ConversationRecord,
  MessageView,
  RunContextManifest,
  SessionRecord,
  TaskMode,
  ToolCallView,
} from "../../types.ts";

import type {
  ActiveChat,
  ChatListItem,
  ConversationSourceKind,
  HubApprovalMeta,
  HubMessageView,
} from "./hub-types.ts";

export function classifyConversationSource(conv: ConversationRecord): ConversationSourceKind {
  const kind = (conv.kind ?? "").toLowerCase();
  const driver = (conv.source_driver ?? "").toLowerCase();
  const origin = (conv.origin ?? "").toLowerCase();
  const extKey = (conv.external_thread_key ?? "").toLowerCase();

  if (
    kind === "imported" ||
    origin === "import" ||
    extKey.startsWith("import:") ||
    driver.includes("import") ||
    driver.endsWith("_txt") ||
    driver.endsWith("_json")
  ) {
    return "import";
  }

  if (
    Boolean(conv.channel_id) ||
    kind === "channel" ||
    (driver.length > 0 && !["web", "internal", "fdbase", "direct", "dm", "room"].includes(driver))
  ) {
    return "channel";
  }

  return "internal";
}

export function formatCompactTimestamp(iso?: string, locale: "zh" | "en" = "en"): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const now = Date.now();
  const diffMs = Math.max(0, now - date.getTime());
  const mins = Math.floor(diffMs / 60000);
  if (locale === "zh") {
    if (mins < 1) return "刚刚";
    if (mins < 60) return `${mins} 分钟前`;
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return `${hrs} 小时前`;
    const days = Math.floor(hrs / 24);
    if (days < 7) return `${days} 天前`;
    return date.toLocaleDateString("zh-CN", {
      month: "short",
      day: "numeric",
    });
  }
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  if (days < 7) return `${days}d ago`;
  return date.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
  });
}

export function isUpstreamErrorMessage(msg: MessageView): boolean {
  if (msg.status === "error" || Boolean(msg.error)) return true;
  if (msg.role !== "assistant" || msg.status === "streaming") return false;
  if (msg.tool_calls && msg.tool_calls.length > 0) return false;
  const trimmed = msg.content.trim();
  if (!trimmed) return false;
  return (
    /^gateway:\s*upstream HTTP\s+\d{3}/i.test(trimmed) ||
    /^upstream HTTP\s+\d{3}/i.test(trimmed) ||
    /^error:\s*(gateway|upstream|provider|auth)/i.test(trimmed)
  );
}

export function getSessionStatusTone(
  status: string,
): "success" | "ai" | "warning" | "destructive" | "neutral" {
  if (status === "running") return "ai";
  if (status === "waiting_approval") return "warning";
  if (status === "error" || status === "failed") return "destructive";
  if (status === "idle" || status === "done" || status === "completed" || status === "active") {
    return "success";
  }
  return "neutral";
}

export function getStatusTranslationKey(status: string): TranslationKey | null {
  switch (status) {
    case "running":
      return "hub.status.running";
    case "waiting_approval":
      return "hub.status.waiting_approval";
    case "queued":
      return "hub.status.queued";
    case "error":
      return "hub.status.error";
    case "failed":
      return "hub.status.failed";
    case "idle":
      return "hub.status.idle";
    case "active":
      return "hub.status.active";
    case "done":
      return "hub.status.done";
    case "completed":
      return "hub.status.completed";
    case "aborted":
      return "hub.status.aborted";
    default:
      return null;
  }
}

export function normalizeToolCallEntry(raw: unknown, fallbackIdx: number): ToolCallView | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const toolName = String(r.tool_name ?? r.name ?? "tool");
  const toolCallId = String(r.tool_call_id ?? r.id ?? `tc-${fallbackIdx}`);
  const rawStatus = String(r.status ?? "").toLowerCase();
  const isError = Boolean(r.is_error) || rawStatus === "error" || rawStatus === "failed";
  const status: ToolCallView["status"] = isError
    ? "error"
    : rawStatus === "running" || rawStatus === "queued"
      ? "running"
      : "done";
  const result =
    r.result !== undefined
      ? r.result
      : r.output !== undefined
        ? r.output
        : r.summary !== undefined
          ? r.summary
          : undefined;
  const errorStr =
    typeof r.error === "string" && r.error.trim()
      ? r.error.trim()
      : isError && typeof r.summary === "string" && r.summary.trim()
        ? r.summary.trim()
        : undefined;
  const durationMs = typeof r.duration_ms === "number" ? r.duration_ms : undefined;
  const logs = typeof r.logs === "string" ? r.logs : undefined;
  let args = r.args;
  if (typeof args === "string") {
    try {
      args = JSON.parse(args);
    } catch {
      // Keep raw string
    }
  }
  return {
    tool_call_id: toolCallId,
    tool_name: toolName,
    args,
    result,
    logs,
    error: errorStr,
    status,
    duration_ms: durationMs,
  };
}

export function extractToolCallsFromMeta(
  directCalls?: ToolCallView[],
  contentJson?: Record<string, unknown>,
  toolMeta?: Record<string, unknown> | unknown,
): ToolCallView[] | undefined {
  const rawList: unknown[] = [];
  if (Array.isArray(directCalls) && directCalls.length > 0) {
    rawList.push(...directCalls);
  } else if (Array.isArray(contentJson?.tool_calls) && contentJson.tool_calls.length > 0) {
    rawList.push(...contentJson.tool_calls);
  } else if (Array.isArray(toolMeta) && toolMeta.length > 0) {
    rawList.push(...toolMeta);
  } else if (toolMeta && typeof toolMeta === "object") {
    const metaRec = toolMeta as Record<string, unknown>;
    if (Array.isArray(metaRec.tool_calls)) {
      rawList.push(...metaRec.tool_calls);
    } else if (Array.isArray(metaRec.calls)) {
      rawList.push(...metaRec.calls);
    }
  }
  if (rawList.length === 0) return undefined;
  const normalized = rawList
    .map((entry, i) => normalizeToolCallEntry(entry, i))
    .filter((entry): entry is ToolCallView => entry !== null);
  return normalized.length > 0 ? normalized : undefined;
}

export function normalizeMessageStatus(rawStatus: unknown, errMsg?: string): MessageView["status"] {
  const s = typeof rawStatus === "string" ? rawStatus.toLowerCase().trim() : "";
  const errLower = (errMsg ?? "").toLowerCase().trim();
  if (s === "aborted" || s === "cancelled") return "aborted";
  if ((s === "failed" || s === "error") && (errLower === "aborted" || errLower === "cancelled")) {
    return "aborted";
  }
  if (s === "failed" || s === "error") return "error";
  if (s === "streaming") return "streaming";
  if (s === "complete" || s === "completed" || s === "done" || s === "") return "done";
  return "done";
}

export function normalizeTaskMode(raw?: string): TaskMode {
  if (raw === "plan" || raw === "deep_plan") return raw;
  return "execute";
}

export function parseApprovalMeta(
  messageKind?: string,
  contentJson?: Record<string, unknown>,
): HubApprovalMeta | undefined {
  const approvalId =
    typeof contentJson?.approval_id === "string" && contentJson.approval_id.trim()
      ? contentJson.approval_id.trim()
      : undefined;
  if (messageKind !== "approval" && !approvalId) return undefined;
  const rawRisk = String(contentJson?.risk_level ?? contentJson?.risk ?? "").toLowerCase();
  const riskLevel: ToneApprovalRiskLevel | undefined =
    rawRisk === "low" || rawRisk === "medium" || rawRisk === "high" || rawRisk === "critical"
      ? rawRisk
      : "medium";
  const rawSt = String(
    contentJson?.approval_status ?? contentJson?.status ?? "pending",
  ).toLowerCase();
  const status: "pending" | "approved" | "rejected" =
    rawSt === "approved"
      ? "approved"
      : rawSt === "rejected" || rawSt === "declined"
        ? "rejected"
        : "pending";
  const scope = Array.isArray(contentJson?.scope)
    ? contentJson.scope.filter((x): x is string => typeof x === "string")
    : undefined;
  const title =
    typeof contentJson?.title === "string" && contentJson.title.trim()
      ? contentJson.title.trim()
      : typeof contentJson?.summary === "string" && contentJson.summary.trim()
        ? contentJson.summary.trim()
        : undefined;
  return { approvalId, title, riskLevel, scope, status };
}

export function normalizeConversationMessage(msg: ConversationMessage): HubMessageView {
  const role: "user" | "assistant" =
    msg.role === "user" || msg.sender_type === "user" || msg.sender_type === "contact"
      ? "user"
      : "assistant";
  const content =
    typeof msg.content_md === "string"
      ? msg.content_md
      : typeof msg.content === "string"
        ? msg.content
        : "";
  const contentJson =
    msg.content_json && typeof msg.content_json === "object" ? msg.content_json : undefined;
  const thinking =
    msg.thinking ?? (typeof contentJson?.thinking === "string" ? contentJson.thinking : undefined);
  const toolCalls = extractToolCallsFromMeta(msg.tool_calls, contentJson, msg.tool_meta);

  const senderName =
    msg.sender_name ??
    (typeof contentJson?.agent_name === "string"
      ? contentJson.agent_name
      : typeof contentJson?.sender_name === "string"
        ? contentJson.sender_name
        : undefined);

  const normalizedStatus = normalizeMessageStatus(msg.status, msg.error);
  const normalizedError = normalizedStatus === "aborted" ? undefined : msg.error;
  const citations =
    Array.isArray(msg.citations) && msg.citations.length > 0 ? msg.citations : undefined;
  const approval = parseApprovalMeta(msg.message_kind, contentJson);
  const contextManifest =
    contentJson?.context_manifest && typeof contentJson.context_manifest === "object"
      ? (contentJson.context_manifest as RunContextManifest)
      : undefined;
  const thinkingDurationSec =
    typeof contentJson?.thinking_duration_sec === "number"
      ? contentJson.thinking_duration_sec
      : undefined;

  return {
    id: String(msg.id),
    seq: msg.seq,
    role,
    sender_name: senderName,
    content,
    thinking,
    thinkingDurationSec,
    tool_calls: toolCalls,
    citations,
    messageKind: msg.message_kind,
    approval,
    contextManifest,
    status: normalizedStatus,
    error: normalizedError,
    created_at: msg.sent_at ?? msg.created_at ?? new Date().toISOString(),
  };
}

export function preserveStreamedMetaOnSnapshot(
  prevMessages: HubMessageView[],
  nextMessages: HubMessageView[],
): HubMessageView[] {
  if (prevMessages.length === 0) return nextMessages;
  const byId = new Map<string, HubMessageView>();
  const bySeq = new Map<number, HubMessageView>();
  for (const m of prevMessages) {
    byId.set(m.id, m);
    if (typeof m.seq === "number" && m.seq > 0) bySeq.set(m.seq, m);
  }
  const lastPrevAssistant = [...prevMessages].reverse().find((m) => m.role === "assistant");
  return nextMessages.map((m, idx) => {
    const matched =
      byId.get(m.id) ??
      (typeof m.seq === "number" && m.seq > 0 ? bySeq.get(m.seq) : undefined) ??
      (idx === nextMessages.length - 1 && m.role === "assistant" && lastPrevAssistant
        ? lastPrevAssistant
        : undefined);
    if (!matched || m.role !== "assistant") return m;
    return {
      ...m,
      thinking: m.thinking || matched.thinking,
      thinkingDurationSec: m.thinkingDurationSec ?? matched.thinkingDurationSec,
      tool_calls: m.tool_calls && m.tool_calls.length > 0 ? m.tool_calls : matched.tool_calls,
      citations: m.citations && m.citations.length > 0 ? m.citations : matched.citations,
      approval: m.approval ?? matched.approval,
      contextManifest: m.contextManifest ?? matched.contextManifest,
    };
  });
}

export function sessionToActiveChat(sess: SessionRecord): ActiveChat {
  return {
    id: sess.id,
    backend: "sessions",
    spaceSlug: sess.space_slug,
    title: sess.title,
    mode: normalizeTaskMode(sess.mode),
    status: sess.status,
    lastSeq: sess.last_seq ?? 0,
    messages: sess.messages ?? [],
  };
}

export function conversationToListItem(
  conv: ConversationRecord,
  fallbackSpaceSlug: string,
): ChatListItem {
  return {
    id: conv.id,
    backend: "conversations",
    spaceSlug: conv.space_slug || fallbackSpaceSlug,
    projectId: conv.project_id || undefined,
    title: conv.title,
    mode: normalizeTaskMode(conv.mode),
    status: conv.status || "active",
    lastSeq: conv.last_seq ?? 0,
    sourceKind: classifyConversationSource(conv),
    sourceDriver: conv.source_driver || undefined,
    isRoom: conv.kind === "room" || conv.mode === "room",
    pinned: Boolean(conv.pinned),
    updatedAt: conv.last_message_at || conv.updated_at || conv.created_at,
  };
}

export function formatByteSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

export function extractFdbCitationSources(
  content: string,
  structuredCitations: unknown[] | undefined,
  fallbackDomain: string,
): ToneCitationSource[] {
  const seen = new Map<
    string,
    { label?: string; excerpt: string; confidence?: number; domain?: string }
  >();

  if (Array.isArray(structuredCitations)) {
    for (const raw of structuredCitations) {
      if (!raw || typeof raw !== "object") continue;
      const c = raw as Record<string, unknown>;
      const uri = String(c.uri ?? c.source_uri ?? c.url ?? "").trim();
      if (!uri) continue;
      const label = typeof c.title === "string" && c.title.trim() ? c.title.trim() : undefined;
      const excerpt = String(c.excerpt ?? c.snippet ?? c.quote ?? uri).trim();
      const rawConf =
        typeof c.confidence === "number"
          ? c.confidence
          : typeof c.score === "number"
            ? c.score
            : undefined;
      const parsed = parseFdbUri(uri);
      const domain = parsed
        ? `${parsed.spaceSlug}/${parsed.kind}`
        : typeof c.kind === "string" && c.kind.trim()
          ? c.kind.trim()
          : fallbackDomain;
      if (!seen.has(uri)) {
        seen.set(uri, { label, excerpt, confidence: rawConf, domain });
      }
    }
  }

  if (content && content.includes("fdb://")) {
    const mdLinkRe = /\[([^\]]+)\]\((fdb:\/\/[^)\s]+)\)/gi;
    let match: RegExpExecArray | null;
    while ((match = mdLinkRe.exec(content)) !== null) {
      const label = match[1]?.trim();
      const uri = match[2]?.trim().replace(/[.,;:!?)]+$/, "");
      if (!uri || !parseFdbUri(uri)) continue;
      if (!seen.has(uri)) {
        const start = Math.max(0, match.index - 40);
        const end = Math.min(content.length, match.index + match[0].length + 60);
        const excerpt = content.slice(start, end).replace(/\s+/g, " ").trim();
        seen.set(uri, { label, excerpt });
      }
    }

    const bareRe = /fdb:\/\/[^\s<>"'`)\],;]+/gi;
    while ((match = bareRe.exec(content)) !== null) {
      const uri = match[0].replace(/[.,;:!?)]+$/, "");
      if (!uri || !parseFdbUri(uri) || seen.has(uri)) continue;
      const start = Math.max(0, match.index - 40);
      const end = Math.min(content.length, match.index + match[0].length + 60);
      const excerpt = content.slice(start, end).replace(/\s+/g, " ").trim();
      seen.set(uri, { excerpt });
    }
  }

  const sources: ToneCitationSource[] = [];
  let idx = 1;
  for (const [uri, meta] of seen.entries()) {
    const parsed = parseFdbUri(uri);
    const domain = meta.domain ?? (parsed ? `${parsed.spaceSlug}/${parsed.kind}` : fallbackDomain);
    sources.push({
      id: uri,
      index: idx,
      title: meta.label || formatFdbUriLabel(uri),
      domain,
      url: uri,
      excerpt: meta.excerpt || uri,
      confidence: meta.confidence,
    });
    idx += 1;
  }
  return sources;
}

export function computeHubTokenTelemetry(input: {
  activeChat: ActiveChat | null;
  modelOptions: ReadonlyArray<ToneModelOption>;
  activeModelValue: string;
  activeProjectId: string | null;
  selectedMentions: ReadonlyArray<ToneMentionChip & { uri: string }>;
  composerAttachments: ReadonlyArray<TonePromptAttachment & { uri: string }>;
  disabledContextIds: ReadonlySet<string>;
}): {
  usedTokens: number;
  maxTokens: number;
  percent: number;
  breakdown: ToneTokenBreakdown;
} {
  const manifest = input.activeChat?.latestManifest;
  const activeOpt = input.modelOptions.find((m) => m.value === input.activeModelValue);
  let maxTokens =
    manifest && typeof manifest.budget_tokens === "number" && manifest.budget_tokens > 0
      ? manifest.budget_tokens
      : 128_000;
  if (
    !(manifest && typeof manifest.budget_tokens === "number" && manifest.budget_tokens > 0) &&
    activeOpt?.contextWindow
  ) {
    const match = activeOpt.contextWindow.match(/^(\d+(?:\.\d+)?)([KM])?/i);
    if (match) {
      const val = Number.parseFloat(match[1]);
      const unit = (match[2] ?? "").toUpperCase();
      if (Number.isFinite(val) && val > 0) {
        maxTokens = unit === "M" ? val * 1_000_000 : unit === "K" ? val * 1_000 : val;
      }
    }
  }

  const messages = input.activeChat?.messages ?? [];
  const userChars = messages
    .filter((m) => m.role === "user")
    .reduce((sum, m) => sum + m.content.length, 0);
  const assistantChars = messages
    .filter((m) => m.role === "assistant")
    .reduce((sum, m) => sum + m.content.length + (m.thinking?.length ?? 0), 0);
  const activeFileMentions = input.selectedMentions.filter(
    (m) => m.kind !== "skill" && !input.disabledContextIds.has(`mention:${m.id}`),
  );
  const activeAttachments = input.composerAttachments.filter(
    (a) => !input.disabledContextIds.has(`att:${a.id}`),
  );

  const systemTokens =
    messages.length > 0 || input.activeProjectId
      ? 450 + (input.activeProjectId || manifest?.project_pack_injected ? 900 : 0)
      : 0;
  const filesTokens = activeFileMentions.length * 640 + activeAttachments.length * 820;
  const historyTokens = Math.round(userChars / 2.5);
  const outputTokens = Math.round(assistantChars / 2.5);
  const computedUsed = systemTokens + filesTokens + historyTokens + outputTokens;
  const usedTokens =
    manifest && typeof manifest.estimated_tokens === "number" && manifest.estimated_tokens > 0
      ? Math.max(manifest.estimated_tokens, computedUsed)
      : computedUsed;
  const percent = usedTokens > 0 ? Math.min(100, Math.round((usedTokens / maxTokens) * 100)) : 0;

  return {
    usedTokens,
    maxTokens,
    percent,
    breakdown: {
      system: systemTokens,
      history: historyTokens,
      files: filesTokens,
      output: outputTokens,
    },
  };
}

export function buildHubContextTrayItems(input: {
  activeChat: ActiveChat | null;
  selectedSpaceName: string;
  activeEmployeeLabel: string;
  activeProjectId: string | null;
  activeProjectName: string | null;
  selectedMentions: ReadonlyArray<ToneMentionChip & { uri: string }>;
  composerAttachments: ReadonlyArray<TonePromptAttachment & { uri: string }>;
  disabledContextIds: ReadonlySet<string>;
  historyAndOutputTokens: number;
  toneLocale: "zh" | "en";
}): ReadonlyArray<ToneContextItem> {
  const isZh = input.toneLocale === "zh";
  const items: ToneContextItem[] = [];
  const manifest = input.activeChat?.latestManifest;

  items.push({
    id: "sys:space",
    category: "system",
    label: input.selectedSpaceName,
    detail: input.activeEmployeeLabel,
    tokens: 450,
    enabled: true,
    pinned: true,
    priority: "high",
  });

  if (input.activeProjectId || manifest?.project_pack_injected) {
    items.push({
      id: "sys:project-pack",
      category: "system",
      label: input.activeProjectName || (isZh ? "项目上下文包" : "Project Context Pack"),
      detail: isZh ? "自动注入" : "Auto-injected",
      tokens: 900,
      enabled: true,
      pinned: true,
      priority: "high",
    });
  }

  for (const mention of input.selectedMentions) {
    const id = `mention:${mention.id}`;
    items.push({
      id,
      category: mention.kind === "skill" ? "tool" : "file",
      label: mention.label,
      detail: mention.uri || (mention.kind === "skill" ? "Skill" : undefined),
      tokens: mention.kind === "skill" ? 280 : 640,
      enabled: !input.disabledContextIds.has(id),
      priority: "normal",
    });
  }

  for (const att of input.composerAttachments) {
    const id = `att:${att.id}`;
    items.push({
      id,
      category: "file",
      label: att.name,
      detail: att.size,
      tokens: 820,
      enabled: !input.disabledContextIds.has(id),
      priority: "normal",
    });
  }

  for (const skillSlug of manifest?.skills_activated ?? []) {
    items.push({
      id: `manifest-skill:${skillSlug}`,
      category: "tool",
      label: `/${skillSlug}`,
      detail: isZh ? "本轮已激活技能" : "Activated skill",
      tokens: 320,
      enabled: true,
      pinned: true,
      priority: "normal",
    });
  }

  for (const mcpSlug of manifest?.mcp_servers_used ?? []) {
    items.push({
      id: `manifest-mcp:${mcpSlug}`,
      category: "tool",
      label: isZh ? `外部工具：${mcpSlug}` : `External tool: ${mcpSlug}`,
      detail: isZh ? "本轮已连接扩展" : "Connected tool",
      tokens: 420,
      enabled: true,
      pinned: true,
      priority: "normal",
    });
  }

  if (input.activeChat && input.activeChat.messages.length > 0) {
    items.push({
      id: "history:thread",
      category: "history",
      label: isZh
        ? `对话历史 (${input.activeChat.messages.length} 条)`
        : `Thread history (${input.activeChat.messages.length} msgs)`,
      detail: manifest?.compacted
        ? isZh
          ? "已压缩摘要"
          : "Compacted summary"
        : isZh
          ? "按需压缩以释放窗口"
          : "Compact to reclaim window",
      tokens: Math.max(120, input.historyAndOutputTokens),
      enabled: true,
      priority: input.activeChat.messages.length >= 8 ? "low" : "normal",
    });
  }

  return items;
}

export function applyStreamEvent(
  messages: HubMessageView[],
  type: string,
  data: Record<string, unknown>,
  thinkingStartedAt?: Map<string, number>,
): HubMessageView[] {
  const next: HubMessageView[] = messages.map((m) => ({
    ...m,
    tool_calls: m.tool_calls ? [...m.tool_calls] : [],
  }));

  const ensureAssistant = (msgId?: string): HubMessageView => {
    const last = next[next.length - 1];
    if (last && last.role === "assistant" && (!msgId || last.id === msgId)) {
      return last;
    }
    const created: HubMessageView = {
      id: msgId || crypto.randomUUID(),
      role: "assistant",
      content: "",
      thinking: "",
      tool_calls: [],
      status: "streaming",
      created_at: new Date().toISOString(),
    };
    next.push(created);
    return created;
  };

  switch (type) {
    case "user_message": {
      const msg = data as unknown as HubMessageView;
      if (!next.some((m) => m.id === msg.id)) {
        next.push(msg);
      }
      return next;
    }
    case "message.created":
    case "message_created":
    case "message_appended": {
      const normalized = normalizeConversationMessage(data as unknown as ConversationMessage);
      if (next.some((m) => m.id === normalized.id)) {
        return next;
      }
      if (normalized.role === "assistant") {
        let streamingIdx = -1;
        for (let i = next.length - 1; i >= 0; i -= 1) {
          if (next[i].role === "assistant" && next[i].status === "streaming") {
            streamingIdx = i;
            break;
          }
        }
        if (streamingIdx >= 0) {
          const prevStreaming = next[streamingIdx];
          next[streamingIdx] = {
            ...normalized,
            thinking: normalized.thinking || prevStreaming.thinking,
            tool_calls:
              normalized.tool_calls && normalized.tool_calls.length > 0
                ? normalized.tool_calls
                : prevStreaming.tool_calls,
            citations:
              normalized.citations && normalized.citations.length > 0
                ? normalized.citations
                : prevStreaming.citations,
            approval: normalized.approval ?? prevStreaming.approval,
            status: normalized.status || "done",
          };
          return next;
        }
      } else if (normalized.role === "user") {
        const localIdx = next.findIndex(
          (m) => m.role === "user" && m.id.startsWith("local-") && m.content === normalized.content,
        );
        if (localIdx >= 0) {
          next[localIdx] = normalized;
          return next;
        }
      }
      next.push(normalized);
      return next;
    }
    case "assistant_start":
    case "run.started":
    case "run_started":
      ensureAssistant(typeof data.message_id === "string" ? data.message_id : undefined);
      return next;
    case "thinking_delta": {
      const target = ensureAssistant(
        typeof data.message_id === "string" ? data.message_id : undefined,
      );
      if (thinkingStartedAt && !thinkingStartedAt.has(target.id)) {
        thinkingStartedAt.set(target.id, Date.now());
      }
      target.thinking = (target.thinking ?? "") + String(data.delta ?? "");
      return next;
    }
    case "text_delta":
    case "delta": {
      const target = ensureAssistant(
        typeof data.message_id === "string" ? data.message_id : undefined,
      );
      if (
        thinkingStartedAt &&
        target.thinkingDurationSec === undefined &&
        thinkingStartedAt.has(target.id)
      ) {
        const started = thinkingStartedAt.get(target.id)!;
        target.thinkingDurationSec = Math.max(0.1, (Date.now() - started) / 1000);
        thinkingStartedAt.delete(target.id);
      }
      target.content += String(data.delta ?? data.text ?? "");
      return next;
    }
    case "tool_start": {
      const target = ensureAssistant(
        typeof data.message_id === "string" ? data.message_id : undefined,
      );
      const tcId = String(data.tool_call_id ?? "");
      const payloadObj =
        data.payload && typeof data.payload === "object"
          ? (data.payload as Record<string, unknown>)
          : undefined;
      const argsVal =
        data.args !== undefined
          ? data.args
          : payloadObj?.args !== undefined
            ? payloadObj.args
            : data.payload;
      if (!target.tool_calls?.some((t) => t.tool_call_id === tcId)) {
        target.tool_calls = [
          ...(target.tool_calls ?? []),
          {
            tool_call_id: tcId,
            tool_name: String(data.tool_name ?? "tool"),
            args: argsVal,
            status: "running",
          },
        ];
      }
      return next;
    }
    case "tool_update": {
      const target = ensureAssistant(
        typeof data.message_id === "string" ? data.message_id : undefined,
      );
      const tcId = String(data.tool_call_id ?? "");
      const payloadObj =
        data.payload && typeof data.payload === "object"
          ? (data.payload as Record<string, unknown>)
          : undefined;
      const deltaChunk =
        typeof data.delta === "string" && data.delta
          ? data.delta
          : typeof payloadObj?.delta === "string" && payloadObj.delta
            ? payloadObj.delta
            : typeof payloadObj?.logs === "string" && payloadObj.logs
              ? payloadObj.logs
              : typeof payloadObj?.output === "string" && payloadObj.output
                ? payloadObj.output
                : "";
      const hasExisting = (target.tool_calls ?? []).some(
        (t) => t.tool_call_id === tcId || (!tcId && t.status === "running"),
      );
      if (hasExisting) {
        target.tool_calls = (target.tool_calls ?? []).map((t) =>
          t.tool_call_id === tcId || (!tcId && t.status === "running")
            ? {
                ...t,
                logs: deltaChunk ? `${t.logs ?? ""}${deltaChunk}` : t.logs,
                result: payloadObj?.result !== undefined ? payloadObj.result : t.result,
              }
            : t,
        );
      } else if (tcId) {
        target.tool_calls = [
          ...(target.tool_calls ?? []),
          {
            tool_call_id: tcId,
            tool_name: String(data.tool_name ?? "tool"),
            logs: deltaChunk || undefined,
            status: "running",
          },
        ];
      }
      return next;
    }
    case "tool_end": {
      const target = ensureAssistant(
        typeof data.message_id === "string" ? data.message_id : undefined,
      );
      const tcId = String(data.tool_call_id ?? "");
      const payload =
        data.payload && typeof data.payload === "object"
          ? (data.payload as Record<string, unknown>)
          : data;
      const isErr = Boolean(data.is_error ?? payload.is_error ?? payload.error);
      const result =
        data.result !== undefined
          ? data.result
          : payload.result !== undefined
            ? payload.result
            : payload.summary !== undefined
              ? payload.summary
              : data.payload;
      const errorText = isErr
        ? String(
            data.error ??
              payload.error ??
              (typeof payload.summary === "string" ? payload.summary : "") ??
              "",
          ).trim() || undefined
        : undefined;
      const durationMs =
        typeof data.duration_ms === "number"
          ? data.duration_ms
          : typeof payload.duration_ms === "number"
            ? payload.duration_ms
            : undefined;
      target.tool_calls = (target.tool_calls ?? []).map((t) =>
        t.tool_call_id === tcId
          ? {
              ...t,
              status: isErr ? "error" : "done",
              result,
              error: errorText ?? t.error,
              duration_ms: durationMs ?? t.duration_ms,
            }
          : t,
      );
      return next;
    }
    case "status":
    case "session_status":
    case "run_status": {
      const payloadObj =
        data.payload && typeof data.payload === "object"
          ? (data.payload as Record<string, unknown>)
          : data;
      const approvalId =
        typeof payloadObj.approval_id === "string" && payloadObj.approval_id.trim()
          ? payloadObj.approval_id.trim()
          : undefined;
      if (approvalId || payloadObj.status === "waiting_approval") {
        const target = ensureAssistant(
          typeof data.message_id === "string" ? data.message_id : undefined,
        );
        target.approval = parseApprovalMeta("approval", payloadObj);
      }
      return next;
    }
    case "assistant_end":
    case "run.completed":
    case "run_completed":
    case "run.aborted":
    case "run_aborted":
    case "kill_switch": {
      const target = ensureAssistant(
        typeof data.message_id === "string" ? data.message_id : undefined,
      );
      target.status =
        type === "run.aborted" || type === "run_aborted" || type === "kill_switch"
          ? "aborted"
          : normalizeMessageStatus(
              data.status,
              typeof data.error === "string" ? data.error : undefined,
            );
      if (typeof data.error === "string" && data.error && target.status !== "aborted") {
        target.error = data.error;
      }
      if (data.context_manifest && typeof data.context_manifest === "object") {
        target.contextManifest = data.context_manifest as RunContextManifest;
      }
      if (
        thinkingStartedAt &&
        target.thinkingDurationSec === undefined &&
        thinkingStartedAt.has(target.id)
      ) {
        const started = thinkingStartedAt.get(target.id)!;
        target.thinkingDurationSec = Math.max(0.1, (Date.now() - started) / 1000);
        thinkingStartedAt.delete(target.id);
      }
      return next;
    }
    case "error":
    case "run.failed":
    case "run_failed": {
      const target = ensureAssistant();
      target.status = "error";
      target.error = String(data.message ?? data.error ?? "Execution error");
      return next;
    }
    default:
      return next;
  }
}
