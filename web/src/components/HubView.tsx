import {
  AtSign,
  BookmarkPlus,
  Bot,
  Briefcase,
  Check,
  ChevronDown,
  ChevronLeft,
  Cloud,
  Cpu,
  Download,
  FileText,
  Folder,
  FolderPlus,
  Globe,
  Laptop,
  Minimize2,
  PanelLeft,
  Pencil,
  Pin,
  Plus,
  Search,
  Settings,
  ShieldCheck,
  Terminal,
  Trash2,
  Upload,
  Users,
  X,
} from "lucide-react";
import {
  Fragment,
  Suspense,
  lazy,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { tinykeys } from "tinykeys";

import { ApiError, api, isAbortError } from "@/api";
import {
  ChannelLogo,
  EcosystemLogo,
  ProviderLogo,
  hasBuiltinLogo,
} from "@/components/ProviderLogo";
import {
  buildExportFilename,
  downloadConversationMarkdown,
  formatConversationToMarkdown,
} from "@/components/hub/HubExport";
import type { HubInspectorTarget } from "@/components/hub/HubInspectorPane";
import { HubStreamingTail, HubTokenMeterWithStream } from "@/components/hub/HubStreamingTail";
import { hubStreamingStore } from "@/components/hub/streaming-store";
import {
  RunManifestChip,
  ToolCallTimeline,
  type ToolDiffInspectPayload,
} from "@/components/hub/ToolCallTimeline";
import { ToneChatThread, type ToneChatThreadMessage } from "@/components/tone/chat-thread";
import { ToneCitationChip } from "@/components/tone/citation-chip";
import type { ToneContextItem } from "@/components/tone/context-tray";
import { ToneReasoningPanel } from "@/components/tone/reasoning-panel";
import { ToneSourcesBar, type ToneCitationSource } from "@/components/tone/sources-bar";
import {
  ToneStreamMarkdown,
  type ToneStreamMarkdownArtifactPayload,
} from "@/components/tone/stream-markdown";
import type { ToneTokenBreakdown } from "@/components/tone/token-meter";
import { ToneAccordion, type ToneAccordionItem } from "@/components/ui/accordion";
import { ToneAlert } from "@/components/ui/alert";
import { ToneAnimatedItem, ToneAnimatedList } from "@/components/ui/animated-list";
import { ToneApprovalCard, type ToneApprovalRiskLevel } from "@/components/ui/approval-card";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneConfirmDialog } from "@/components/ui/confirm-dialog";
import { ToneDialog } from "@/components/ui/dialog";
import { ToneDropdownMenu } from "@/components/ui/dropdown-menu";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { ToneField } from "@/components/ui/field";
import { ToneFileDropzone, type ToneUploadFile } from "@/components/ui/file-dropzone";
import { TONE_ICON_STROKE } from "@/components/ui/icon-constants";
import { ToneInlineEdit } from "@/components/ui/inline-edit";
import { ToneInput } from "@/components/ui/input";
import { ToneL2Disclosure } from "@/components/ui/l2-disclosure";
import type { ToneModelOption, ToneModelParams } from "@/components/ui/model-switcher";
import { TonePopover } from "@/components/ui/popover";
import {
  TonePromptComposer,
  type ToneMentionChip,
  type TonePromptAttachment,
  type ToneSlashCommand,
} from "@/components/ui/prompt-composer";
import { ToneScrollArea } from "@/components/ui/scroll-area";
import { ToneSegmentedControl, type ToneSegmentedOption } from "@/components/ui/segmented-control";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneSheet } from "@/components/ui/sheet";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { ToneSpinner } from "@/components/ui/spinner";
import { ToneTextarea } from "@/components/ui/textarea";
import { ToneThinkingShimmer } from "@/components/ui/thinking-shimmer";
import { toneToast } from "@/components/ui/toaster";
import { ToneToolbar, ToneToolbarButton, ToneToolbarSeparator } from "@/components/ui/toolbar";
import {
  HubWelcomeIllustration,
  SearchRadarIllustration,
} from "@/components/visuals/WorkspaceIllustrations";
import { useDataT } from "@/lib/api-data";
import { deriveSafeSlug, formatHumanError, isConflictError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import {
  type DesktopDiscoveredCliAgent,
  type DesktopLocalRunEvent,
  type DesktopLocalRunSyncStatus,
  type DesktopPermissionDecision,
  formatDesktopPathTail,
  getDesktopBridge,
  hasDesktopMethod,
  isFDBaseDesktop,
  shouldSkipMirroredLocalSseEvent,
} from "@/lib/desktop-bridge";
import type { TranslationKey } from "@/lib/locales/zh-CN";
import { type MarkdownArtifactOpenPayload, SafeMarkdown } from "@/lib/markdown";
import {
  type FdbNavigateHandler,
  buildFdbUri,
  formatFdbUriLabel,
  parseFdbUri,
} from "@/lib/navigation";
import { type LeaderStreamState, openLeaderEventStream } from "@/lib/sse-leader";
import { toneCn } from "@/lib/tone-cn";
import { isImeComposing } from "@/lib/tone-runtime";
import { shellPluginRegistry } from "@/shell/plugin-registry";
import type {
  AgentApprovalMode,
  AgentProfile,
  AgentProfileKind,
  ChatImportFormat,
  ConversationMessage,
  ConversationRecord,
  FileEntry,
  MessageView,
  ModelAlias,
  ModelProvider,
  ProjectItem,
  RoomOrchestrationMode,
  RunContextManifest,
  SessionRecord,
  SkillItem,
  SpaceSummary,
  SystemInfo,
  TaskMode,
  ToolCallView,
} from "@/types";

const LazyToneSplitPane = lazy(() =>
  import("@/components/tone/split-pane").then((m) => ({ default: m.ToneSplitPane })),
);
const LazyHubInspectorPane = lazy(() =>
  import("@/components/hub/HubInspectorPane").then((m) => ({ default: m.HubInspectorPane })),
);
const LazyAgentRoomWorkbench = lazy(() =>
  import("@/components/hub/AgentRoomWorkbench").then((m) => ({ default: m.AgentRoomWorkbench })),
);
const LazyToneContextTray = lazy(() =>
  import("@/components/tone/context-tray").then((m) => ({ default: m.ToneContextTray })),
);

const BUILTIN_AGENT_TOOLS = [
  "kb_search",
  "space_read_file",
  "table_list",
  "table_query",
  "project_context_pack",
  "meeting_list",
  "approval_request",
  "workflow_trigger",
  "resource_resolve",
] as const;

export interface HubViewProps {
  spaces: SpaceSummary[];
  selectedSpaceSlug: string;
  onSelectSpace: (slug: string) => void;
  sysInfo?: SystemInfo | null;
  demoMode?: boolean;
  onOpenSettings?: () => void;
  onAuthRevoked?: () => void;
  onNavigateUri?: FdbNavigateHandler;
  initialConversationId?: string | null;
  onInitialConversationHandled?: () => void;
  onActiveConversationChange?: (convId: string | null) => void;
  initialPrompt?: string | null;
  initialProjectId?: string | null;
  onInitialRouteQueryHandled?: () => void;
  newChatTrigger?: number;
}

type BackendKind = "conversations" | "sessions";
type InboxSourceFilter = "all" | "internal" | "channel" | "import";
type ConversationSourceKind = "internal" | "channel" | "import";
type PrimaryRoomMode = "mention" | "parallel_synthesis" | "debate" | "relay";

interface HubApprovalMeta {
  approvalId?: string;
  title?: string;
  riskLevel?: ToneApprovalRiskLevel;
  scope?: string[];
  status?: "pending" | "approved" | "rejected";
}

interface HubMessageView extends MessageView {
  approval?: HubApprovalMeta;
  contextManifest?: RunContextManifest;
  thinkingDurationSec?: number;
}

interface ActiveChat {
  id: string;
  backend: BackendKind;
  spaceSlug: string;
  projectId?: string;
  title: string;
  mode: TaskMode;
  status: string;
  lastSeq: number;
  messages: HubMessageView[];
  isRoom?: boolean;
  pinned?: boolean;
  latestManifest?: RunContextManifest;
}

interface ActiveLocalRunState {
  runId: string;
  conversationId: string;
  engine: string;
  billingMode: string;
  leaseEpoch: number;
  externalMessageId: string;
  externalSessionId?: string;
  contentMd: string;
  thinking: string;
  toolCalls: ToolCallView[];
  lastCheckpointAt: number;
  lastCheckpointLen: number;
  settled: boolean;
}

interface ChatListItem {
  id: string;
  backend: BackendKind;
  spaceSlug: string;
  projectId?: string;
  title: string;
  mode: TaskMode;
  status: string;
  lastSeq: number;
  sourceKind: ConversationSourceKind;
  sourceDriver?: string;
  isRoom: boolean;
  pinned?: boolean;
  updatedAt?: string;
}

type HubRetryIntent =
  | { kind: "list" }
  | { kind: "select"; item: ChatListItem }
  | { kind: "submit"; text: string }
  | { kind: "promote"; seq?: number }
  | { kind: "deleteConv"; item: ChatListItem }
  | { kind: "deleteProfile"; profile: AgentProfile };

function classifyConversationSource(conv: ConversationRecord): ConversationSourceKind {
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

function formatCompactTimestamp(iso?: string, locale: "zh" | "en" = "en"): string {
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

function isUpstreamErrorMessage(msg: MessageView): boolean {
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

function renderUserTextWithFdbLinks(
  content: string,
  locale: "zh" | "en",
  onNavigateUri?: FdbNavigateHandler,
): ReactNode {
  if (!content || !content.includes("fdb://")) {
    return content;
  }
  const uriRe = /fdb:\/\/[^\s<>"'`)\],;]+/gi;
  const nodes: ReactNode[] = [];
  let lastIdx = 0;
  let idx = 0;
  let match: RegExpExecArray | null;
  while ((match = uriRe.exec(content)) !== null) {
    if (match.index > lastIdx) {
      nodes.push(<Fragment key={`t-${idx}`}>{content.slice(lastIdx, match.index)}</Fragment>);
    }
    const rawUri = match[0].replace(/[.,;:!?)]+$/, "");
    const trailing = match[0].slice(rawUri.length);
    const parsed = parseFdbUri(rawUri);
    if (parsed && onNavigateUri) {
      const source: ToneCitationSource = {
        id: rawUri,
        index: idx + 1,
        title: formatFdbUriLabel(rawUri),
        domain: `${parsed.spaceSlug}/${parsed.kind}`,
        url: rawUri,
        excerpt: rawUri,
      };
      nodes.push(
        <ToneCitationChip
          key={`u-${idx}`}
          source={source}
          showDomain
          onSelect={() => onNavigateUri(rawUri)}
          locale={locale}
        />,
      );
    } else {
      nodes.push(<Fragment key={`raw-${idx}`}>{rawUri}</Fragment>);
    }
    if (trailing) {
      nodes.push(<Fragment key={`tr-${idx}`}>{trailing}</Fragment>);
    }
    lastIdx = uriRe.lastIndex;
    idx += 1;
  }
  if (lastIdx < content.length) {
    nodes.push(<Fragment key="t-end">{content.slice(lastIdx)}</Fragment>);
  }
  return nodes;
}

const STREAM_EVENTS = [
  "session_status",
  "status",
  "user_message",
  "assistant_start",
  "thinking_delta",
  "text_delta",
  "delta",
  "tool_start",
  "tool_update",
  "tool_end",
  "assistant_end",
  "agent_settled",
  "message.created",
  "message_created",
  "message_appended",
  "run.started",
  "run_started",
  "run_status",
  "run.completed",
  "run_completed",
  "run.aborted",
  "run_aborted",
  "run.failed",
  "run_failed",
  "context_compacted",
  "kill_switch",
  "error",
] as const;

function getSessionStatusTone(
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

function getStatusTranslationKey(status: string): TranslationKey | null {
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

function normalizeToolCallEntry(raw: unknown, fallbackIdx: number): ToolCallView | null {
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

function extractToolCallsFromMeta(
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

function normalizeMessageStatus(rawStatus: unknown, errMsg?: string): MessageView["status"] {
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

function normalizeTaskMode(raw?: string): TaskMode {
  if (raw === "plan" || raw === "deep_plan") return raw;
  return "execute";
}

function parseApprovalMeta(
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

function normalizeConversationMessage(msg: ConversationMessage): HubMessageView {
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

function preserveStreamedMetaOnSnapshot(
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

function sessionToActiveChat(sess: SessionRecord): ActiveChat {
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

function formatByteSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function extractFdbCitationSources(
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

const InlineApprovalWidget = memo(function InlineApprovalWidget({
  approval,
  fallbackTitle,
  locale,
  onNavigateUri,
  openCenterLabel,
  approvedToast,
  rejectedToast,
  failFallback,
}: {
  approval: HubApprovalMeta;
  fallbackTitle: string;
  locale: "zh" | "en";
  onNavigateUri?: FdbNavigateHandler;
  openCenterLabel: string;
  approvedToast: string;
  rejectedToast: string;
  failFallback: string;
}) {
  const [status, setStatus] = useState<"pending" | "approved" | "rejected">(
    approval.status ?? "pending",
  );
  const [submitting, setSubmitting] = useState(false);
  const [note, setNote] = useState("");

  const handleDecide = async (decision: "approved" | "rejected", reason?: string) => {
    if (!approval.approvalId || submitting) return;
    setSubmitting(true);
    try {
      await api.decideApproval(approval.approvalId, {
        decision,
        note: (reason ?? note).trim() || undefined,
      });
      setStatus(decision);
      toneToast.success(decision === "approved" ? approvedToast : rejectedToast);
    } catch {
      toneToast.error(failFallback);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="mt-2.5 space-y-2">
      <ToneApprovalCard
        title={approval.title || fallbackTitle}
        riskLevel={approval.riskLevel ?? "medium"}
        scope={approval.scope}
        status={status}
        submitting={submitting}
        noteValue={note}
        onNoteChange={approval.approvalId ? setNote : undefined}
        onApprove={approval.approvalId ? () => void handleDecide("approved") : undefined}
        onReject={approval.approvalId ? (r) => void handleDecide("rejected", r) : undefined}
        locale={locale}
      />
      {!approval.approvalId && onNavigateUri && (
        <ToneButton
          variant="secondary"
          size="xs"
          onClick={() => onNavigateUri("fdb://org-all/approvals")}
        >
          {openCenterLabel}
        </ToneButton>
      )}
    </div>
  );
});

const AssistantMessageBody = memo(function AssistantMessageBody({
  content,
  citations,
  approval,
  contextManifest,
  isStreaming,
  waitingText,
  fallbackDomain,
  approvalFallbackTitle,
  openCenterLabel,
  approvedToast,
  rejectedToast,
  failFallback,
  locale,
  onNavigateUri,
  onOpenSource,
  onOpenArtifact,
}: {
  content: string;
  citations?: unknown[];
  approval?: HubApprovalMeta;
  contextManifest?: RunContextManifest;
  isStreaming: boolean;
  waitingText: string;
  fallbackDomain: string;
  approvalFallbackTitle: string;
  openCenterLabel: string;
  approvedToast: string;
  rejectedToast: string;
  failFallback: string;
  locale: "zh" | "en";
  onNavigateUri?: FdbNavigateHandler;
  onOpenSource?: (source: ToneCitationSource) => void;
  onOpenArtifact?: (payload: MarkdownArtifactOpenPayload) => void;
}) {
  const [highlightedSourceId, setHighlightedSourceId] = useState<string | null>(null);
  const [sourcesExpanded, setSourcesExpanded] = useState(false);

  const sources = useMemo(
    () => extractFdbCitationSources(content, citations, fallbackDomain),
    [citations, content, fallbackDomain],
  );

  const handleCitationClick = useCallback(
    (src: ToneCitationSource) => {
      setHighlightedSourceId(src.id);
      setSourcesExpanded(true);
      if (onOpenSource) {
        onOpenSource(src);
      } else if (src.url) {
        onNavigateUri?.(src.url);
      }
    },
    [onNavigateUri, onOpenSource],
  );

  const handleStreamArtifactOpen = useCallback(
    (payload: ToneStreamMarkdownArtifactPayload) => {
      onOpenArtifact?.({
        kind: payload.kind,
        title: payload.title || (payload.language ? `${payload.language} snippet` : "Artifact"),
        lang: payload.language,
        code: payload.content,
      });
    },
    [onOpenArtifact],
  );

  if (!content && !approval) {
    return isStreaming ? <ToneThinkingShimmer text={waitingText} /> : null;
  }

  const hasMathSyntax = !isStreaming && /\$\$[\s\S]+?\$\$/.test(content);

  return (
    <div className="min-w-0 max-w-full">
      {content && (
        <div className="min-w-0 max-w-full [&_table]:block [&_table]:max-w-full [&_table]:overflow-x-auto">
          {hasMathSyntax ? (
            <SafeMarkdown
              content={content}
              onNavigateUri={onNavigateUri}
              locale={locale}
              streaming={false}
              sources={sources}
              onCitationClick={handleCitationClick}
              onOpenArtifact={onOpenArtifact}
            />
          ) : (
            <ToneStreamMarkdown
              content={content}
              mode={isStreaming ? "streaming" : "static"}
              isAnimating={isStreaming}
              caret="circle"
              size="sm"
              citations={sources}
              onSelectCitation={handleCitationClick}
              onNavigateUri={onNavigateUri}
              onOpenArtifact={onOpenArtifact ? handleStreamArtifactOpen : undefined}
              locale={locale}
            />
          )}
        </div>
      )}
      {approval && (
        <InlineApprovalWidget
          approval={approval}
          fallbackTitle={approvalFallbackTitle}
          locale={locale}
          onNavigateUri={onNavigateUri}
          openCenterLabel={openCenterLabel}
          approvedToast={approvedToast}
          rejectedToast={rejectedToast}
          failFallback={failFallback}
        />
      )}
      {sources.length > 0 && (
        <ToneSourcesBar
          sources={sources}
          locale={locale}
          expanded={sourcesExpanded}
          onExpandedChange={setSourcesExpanded}
          highlightedSourceId={highlightedSourceId}
          onSelectSource={(src) => {
            setHighlightedSourceId(src.id);
            if (onOpenSource) onOpenSource(src);
            else if (src.url) onNavigateUri?.(src.url);
          }}
          className="mt-2.5"
        />
      )}
      {!isStreaming && contextManifest && (
        <RunManifestChip manifest={contextManifest} locale={locale} />
      )}
    </div>
  );
});

const AssistantMessageMeta = memo(function AssistantMessageMeta({
  thinking,
  thinkingDurationSec,
  hasContent,
  isStreaming,
  toolCalls,
  locale,
  onInspectDiff,
}: {
  thinking?: string;
  thinkingDurationSec?: number;
  hasContent: boolean;
  isStreaming: boolean;
  toolCalls?: ToolCallView[];
  locale: "zh" | "en";
  onInspectDiff?: (payload: ToolDiffInspectPayload) => void;
}) {
  if (!thinking && (!toolCalls || toolCalls.length === 0)) return null;
  return (
    <>
      {thinking && (
        <ToneReasoningPanel
          status={isStreaming && !hasContent ? "thinking" : "done"}
          durationSec={thinkingDurationSec}
          content={
            <ToneStreamMarkdown
              content={thinking}
              mode={isStreaming && !hasContent ? "streaming" : "static"}
              isAnimating={isStreaming && !hasContent}
              size="sm"
              controls={false}
              locale={locale}
              className="text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]"
            />
          }
          locale={locale}
        />
      )}
      {toolCalls && toolCalls.length > 0 && (
        <ToolCallTimeline toolCalls={toolCalls} locale={locale} onInspectDiff={onInspectDiff} />
      )}
    </>
  );
});

function conversationToListItem(conv: ConversationRecord, fallbackSpaceSlug: string): ChatListItem {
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

export function HubView({
  spaces,
  selectedSpaceSlug,
  onSelectSpace,
  sysInfo,
  demoMode = false,
  onOpenSettings,
  onAuthRevoked,
  onNavigateUri,
  initialConversationId,
  onInitialConversationHandled,
  onActiveConversationChange,
  initialPrompt,
  initialProjectId,
  onInitialRouteQueryHandled,
  newChatTrigger,
}: HubViewProps) {
  const { toneLocale, t } = useI18n();
  const td = useDataT();
  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  }, [t]);
  const filesReqSeqRef = useRef(0);
  const filesAbortRef = useRef<AbortController | null>(null);
  const [taskMode, setTaskMode] = useState<TaskMode>("execute");
  const [prompt, setPrompt] = useState(() => initialPrompt ?? "");
  const [activeProjectId, setActiveProjectId] = useState<string | null>(
    () => initialProjectId ?? null,
  );
  const [spaceProjectsState, setSpaceProjectsState] = useState<{
    spaceSlug: string;
    items: ProjectItem[];
  }>({ spaceSlug: "", items: [] });
  const spaceProjects = useMemo(
    () =>
      selectedSpaceSlug && spaceProjectsState.spaceSlug === selectedSpaceSlug
        ? spaceProjectsState.items
        : [],
    [selectedSpaceSlug, spaceProjectsState],
  );
  const [resolvedProject, setResolvedProject] = useState<{ id: string; name: string } | null>(null);
  const activeProjectName = useMemo(() => {
    if (!activeProjectId) return null;
    const fromSpace = spaceProjects.find((p) => p.id === activeProjectId);
    if (fromSpace?.name) return fromSpace.name;
    return resolvedProject?.id === activeProjectId ? resolvedProject.name : null;
  }, [activeProjectId, resolvedProject, spaceProjects]);
  const lastNewChatTriggerRef = useRef(newChatTrigger ?? 0);
  const [consumedInitialPrompt, setConsumedInitialPrompt] = useState<string | null>(
    () => initialPrompt ?? null,
  );
  const [consumedInitialProject, setConsumedInitialProject] = useState<string | null>(
    () => initialProjectId ?? null,
  );

  const [backendKind, setBackendKind] = useState<BackendKind>("conversations");
  const [chatList, setChatList] = useState<ChatListItem[]>([]);
  const [loadedSpaceKey, setLoadedSpaceKey] = useState<string | null>(null);
  const [activeChat, setActiveChat] = useState<ActiveChat | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retryIntent, setRetryIntent] = useState<HubRetryIntent | null>(null);
  const [streamState, setStreamState] = useState<LeaderStreamState>("open");
  const [mobileInboxOpen, setMobileInboxOpen] = useState(false);
  const [mobileStage, setMobileStage] = useState<"list" | "chat">(() =>
    initialConversationId || initialPrompt || initialProjectId ? "chat" : "list",
  );
  const [isDesktopWide, setIsDesktopWide] = useState<boolean>(() =>
    typeof window !== "undefined" ? window.matchMedia("(min-width: 1024px)").matches : true,
  );
  useEffect(() => {
    if (typeof window === "undefined") return;
    const mql = window.matchMedia("(min-width: 1024px)");
    const onChange = () => setIsDesktopWide(mql.matches);
    onChange();
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, []);
  const closeStreamRef = useRef<(() => void) | null>(null);
  const composerWrapperRef = useRef<HTMLDivElement | null>(null);
  const renameSkipBlurRef = useRef(false);
  const streamingTailPlaceholderChatRef = useRef<string | null>(null);

  // Sync incoming cross-module ?prompt= / ?project= params during render without cascading effects
  if (initialPrompt && initialPrompt !== consumedInitialPrompt) {
    setConsumedInitialPrompt(initialPrompt);
    setPrompt(initialPrompt);
    setMobileStage("chat");
  }
  if (initialProjectId && initialProjectId !== consumedInitialProject) {
    setConsumedInitialProject(initialProjectId);
    setActiveProjectId(initialProjectId);
    setActiveChat(null);
    setMobileStage("chat");
  }

  useEffect(() => {
    if (initialPrompt || initialProjectId) {
      onInitialRouteQueryHandled?.();
    }
  }, [initialProjectId, initialPrompt, onInitialRouteQueryHandled]);

  // Inbox search, inline rename & delete confirm
  const [inboxQuery, setInboxQuery] = useState("");
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [deletingItem, setDeletingItem] = useState<ChatListItem | null>(null);
  const [deletingConv, setDeletingConv] = useState(false);

  // Composer `@` quick file context picker, mention chips & direct file attachment upload
  const [contextPickerOpen, setContextPickerOpen] = useState(false);
  const [contextSearch, setContextSearch] = useState("");
  const [contextSearchState, setContextSearchState] = useState<{
    key: string;
    hits: Array<{ uri: string; label: string; kind: string }>;
  }>({ key: "", hits: [] });
  const [rawSpaceFiles, setRawSpaceFiles] = useState<FileEntry[]>([]);
  const [filesLoadedForSpace, setFilesLoadedForSpace] = useState<string | null>(null);
  const [loadingFilesForSpace, setLoadingFilesForSpace] = useState<string | null>(null);
  const spaceFiles = useMemo(
    () => (filesLoadedForSpace === selectedSpaceSlug ? rawSpaceFiles : []),
    [filesLoadedForSpace, rawSpaceFiles, selectedSpaceSlug],
  );
  const loadingFiles = loadingFilesForSpace === selectedSpaceSlug;
  const [selectedMentions, setSelectedMentions] = useState<
    Array<ToneMentionChip & { uri: string }>
  >([]);
  const [composerAttachments, setComposerAttachments] = useState<
    Array<TonePromptAttachment & { uri: string }>
  >([]);
  const [uploadingAttachment, setUploadingAttachment] = useState(false);
  const attachmentInputRef = useRef<HTMLInputElement | null>(null);

  // Model switcher options backed by Gateway aliases & discovered provider models
  const [gatewayAliases, setGatewayAliases] = useState<ModelAlias[]>([]);
  const [gatewayProviders, setGatewayProviders] = useState<ModelProvider[]>([]);
  const [selectedModel, setSelectedModel] = useState("default");
  const [modelExplicitlySelected, setModelExplicitlySelected] = useState(false);
  const [modelParams, setModelParams] = useState<ToneModelParams>({
    temperature: 0.7,
    reasoning: false,
  });

  // Enabled Skills, 1v1 AI Employee selection, Approval policy, Compaction, Thread search & Inspector
  const [enabledSkills, setEnabledSkills] = useState<SkillItem[]>([]);
  const [selectedAgentProfileId, setSelectedAgentProfileId] = useState<string>("");
  const [approvalMode, setApprovalMode] = useState<AgentApprovalMode>("confirm_write");
  const [compacting, setCompacting] = useState(false);
  const [threadSearchOpen, setThreadSearchOpen] = useState(false);
  const [threadSearchQuery, setThreadSearchQuery] = useState("");
  const [inspectorTarget, setInspectorTarget] = useState<HubInspectorTarget | null>(null);
  const [contextTrayOpen, setContextTrayOpen] = useState(false);
  const [disabledContextIds, setDisabledContextIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const thinkingStartedAtRef = useRef<Map<string, number>>(new Map());

  // Desktop local harness direct execution & cloud sync (inactive in browser mode)
  const inDesktop = isFDBaseDesktop();
  const [desktopHarnesses, setDesktopHarnesses] = useState<DesktopDiscoveredCliAgent[]>([]);
  const [desktopAllowedRoots, setDesktopAllowedRoots] = useState<string[]>([]);
  const [desktopNodeSlug, setDesktopNodeSlug] = useState<string | null>(null);
  const [execTarget, setExecTarget] = useState<string>("cloud");
  const [selectedWorkDir, setSelectedWorkDir] = useState<string>("");
  const [execPickerOpen, setExecPickerOpen] = useState(false);
  const [pendingLocalPermission, setPendingLocalPermission] = useState<DesktopLocalRunEvent | null>(
    null,
  );
  const [respondingPermission, setRespondingPermission] = useState(false);
  const [localSyncStatus, setLocalSyncStatus] = useState<DesktopLocalRunSyncStatus | null>(null);
  const activeLocalRunRef = useRef<ActiveLocalRunState | null>(null);
  const mainOwnsLocalSync = hasDesktopMethod("onLocalRunSyncStatus");

  // M5: Omnichannel inbox source filter & chat history import
  const [inboxFilter, setInboxFilter] = useState<InboxSourceFilter>("all");
  const [importUploadFiles, setImportUploadFiles] = useState<ToneUploadFile[]>([]);
  const [importOpen, setImportOpen] = useState(false);
  const [importingChat, setImportingChat] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [importFormat, setImportFormat] = useState<ChatImportFormat>("whatsapp_txt");
  const [importTitle, setImportTitle] = useState("");
  const [importRawText, setImportRawText] = useState("");

  // M5: Multi-AI Room orchestration & agent profiles
  const [roomPanelOpen, setRoomPanelOpen] = useState(false);
  const [agentProfiles, setAgentProfiles] = useState<AgentProfile[]>([]);
  const [selectedAgentSlugs, setSelectedAgentSlugs] = useState<string[]>([]);
  const [roomMode, setRoomMode] = useState<PrimaryRoomMode>("parallel_synthesis");

  // New / Edit AI profile dialog & delete confirm
  const [profileOpen, setProfileOpen] = useState(false);
  const [editingProfileId, setEditingProfileId] = useState<string | null>(null);
  const [deletingProfile, setDeletingProfile] = useState<AgentProfile | null>(null);
  const [deletingProf, setDeletingProf] = useState(false);
  const [promotingTarget, setPromotingTarget] = useState<string | null>(null);
  const [creatingProfile, setCreatingProfile] = useState(false);
  const [profileError, setProfileError] = useState<string | null>(null);
  const [profSlug, setProfSlug] = useState("");
  const [profName, setProfName] = useState("");
  const [profKind, setProfKind] = useState<AgentProfileKind>("internal");
  const [profEngine, setProfEngine] = useState("");
  const [profModelAlias, setProfModelAlias] = useState("default");
  const [profPersona, setProfPersona] = useState("");
  const [profSkillSlugs, setProfSkillSlugs] = useState<string[]>([]);
  const [profAllowedTools, setProfAllowedTools] = useState<string[]>([]);
  const [profApprovalMode, setProfApprovalMode] = useState<AgentApprovalMode>("confirm_write");
  const [profMaxTurns, setProfMaxTurns] = useState("6");

  const inboxFilterOptions = useMemo<ReadonlyArray<ToneSegmentedOption<InboxSourceFilter>>>(
    () => [
      { value: "all", label: t("hub.inbox.filter.all") },
      { value: "internal", label: t("hub.inbox.filter.internal") },
      { value: "channel", label: t("hub.inbox.filter.channel") },
      { value: "import", label: t("hub.inbox.filter.import") },
    ],
    [t],
  );

  const importFormatOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "whatsapp_txt", label: t("hub.importDialog.format.whatsapp_txt") },
      { value: "telegram_json", label: t("hub.importDialog.format.telegram_json") },
      { value: "wechat_json", label: t("hub.importDialog.format.wechat_json") },
      { value: "slack_json", label: t("hub.importDialog.format.slack_json") },
    ],
    [t],
  );

  const roomModeOptions = useMemo<ReadonlyArray<ToneSegmentedOption<PrimaryRoomMode>>>(
    () => [
      { value: "mention", label: t("hub.room.mode.mention") },
      { value: "parallel_synthesis", label: t("hub.room.mode.parallel_synthesis") },
      { value: "debate", label: t("hub.room.mode.debate") },
      { value: "relay", label: t("hub.room.mode.relay") },
    ],
    [t],
  );

  const profileKindOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "internal", label: t("hub.profileDialog.kind.internal") },
      { value: "external_acp", label: t("hub.profileDialog.kind.external_acp") },
      { value: "external_mcp", label: t("hub.profileDialog.kind.external_mcp") },
    ],
    [t],
  );

  const starterPrompts = useMemo(
    () => [t("hub.starter.1"), t("hub.starter.2"), t("hub.starter.3"), t("hub.starter.4")],
    [t],
  );

  const filteredChatList = useMemo(() => {
    const q = inboxQuery.trim().toLowerCase();
    return chatList
      .filter((item) => {
        if (inboxFilter !== "all" && item.sourceKind !== inboxFilter) return false;
        if (q && !item.title.toLowerCase().includes(q)) return false;
        return true;
      })
      .sort((a, b) => {
        if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
        return 0;
      });
  }, [chatList, inboxFilter, inboxQuery]);

  const pinnedChats = useMemo(
    () => filteredChatList.filter((item) => item.pinned),
    [filteredChatList],
  );
  const recentChats = useMemo(
    () => filteredChatList.filter((item) => !item.pinned),
    [filteredChatList],
  );

  const selectedSpace = useMemo(
    () => spaces.find((s) => s.slug === selectedSpaceSlug),
    [spaces, selectedSpaceSlug],
  );
  const selectedSpaceId = selectedSpace?.id;

  useEffect(() => {
    let active = true;
    api
      .listAgentProfiles(selectedSpaceId)
      .then((list) => {
        if (active) setAgentProfiles(list);
      })
      .catch(() => {
        if (active) setAgentProfiles([]);
      });
    return () => {
      active = false;
    };
  }, [selectedSpaceId]);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    api
      .listSkills({ spaceId: selectedSpaceId, enabledOnly: true, signal: controller.signal })
      .then((list) => {
        if (active) setEnabledSkills(list.filter((s) => s.enabled !== false));
      })
      .catch(() => {
        if (active) setEnabledSkills([]);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [selectedSpaceId]);

  useEffect(() => {
    let active = true;
    Promise.allSettled([api.listGatewayAliases(), api.listGatewayProviders()]).then(
      ([aliasRes, providerRes]) => {
        if (!active) return;
        if (aliasRes.status === "fulfilled") {
          setGatewayAliases(aliasRes.value);
        }
        if (providerRes.status === "fulfilled") {
          setGatewayProviders(providerRes.value);
        }
      },
    );
    return () => {
      active = false;
    };
  }, []);

  // Load projects in the active space so users can directly link a project in Hub
  useEffect(() => {
    if (!selectedSpaceSlug) return;
    let active = true;
    const controller = new AbortController();
    api
      .listProjects(selectedSpaceSlug, { signal: controller.signal })
      .then((list) => {
        if (!active) return;
        setSpaceProjectsState({
          spaceSlug: selectedSpaceSlug,
          items: list.filter((p) => p.status !== "archived"),
        });
      })
      .catch(() => {
        if (active) setSpaceProjectsState({ spaceSlug: selectedSpaceSlug, items: [] });
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [selectedSpaceSlug]);

  // Resolve real project name for activeProjectId badge (fallback for archived/cross-space projects)
  useEffect(() => {
    if (!activeProjectId) return;
    if (spaceProjects.some((p) => p.id === activeProjectId)) return;
    let active = true;
    const projectId = activeProjectId;
    api
      .getProject(projectId)
      .then((proj) => {
        if (active && proj?.name) {
          setResolvedProject({ id: projectId, name: proj.name });
        }
      })
      .catch(() => {
        // Ignore lookup error and fall back to generic badge label.
      });
    return () => {
      active = false;
    };
  }, [activeProjectId, spaceProjects]);

  // Reset active conversation when triggered from ⌘K "New AI Chat"
  useEffect(() => {
    if (!newChatTrigger || newChatTrigger === lastNewChatTriggerRef.current) return;
    lastNewChatTriggerRef.current = newChatTrigger;
    closeStreamRef.current?.();
    setActiveChat(null);
    setActiveProjectId(null);
    setMobileStage("chat");
    onActiveConversationChange?.(null);
  }, [newChatTrigger, onActiveConversationChange]);

  const modelOptions = useMemo<ReadonlyArray<ToneModelOption>>(() => {
    const opts: ToneModelOption[] = [];
    const seen = new Set<string>();

    for (const alias of gatewayAliases) {
      const value = alias.alias.trim();
      if (!value || seen.has(value)) continue;
      seen.add(value);
      const upstream = alias.upstream_model?.trim();
      const isDefault = value === "default";
      opts.push({
        value,
        label: isDefault ? upstream || t("hub.model.defaultRoute") : value,
        group: t("hub.model.routeSlots"),
        provider: alias.provider_name || alias.provider_slug || undefined,
        description: isDefault
          ? alias.provider_name || alias.provider_slug || undefined
          : upstream || undefined,
        badge: isDefault && upstream ? t("hub.model.defaultBadge") : undefined,
      });
    }

    for (const provider of gatewayProviders) {
      if (!provider.enabled) continue;
      const discovered = provider.discovered_models ?? [];
      for (const m of discovered) {
        const modelId = m.id?.trim();
        if (!modelId) continue;
        const value = `${provider.slug}/${modelId}`;
        if (seen.has(value)) continue;
        seen.add(value);
        opts.push({
          value,
          label: m.name || modelId,
          group: provider.name,
          provider: provider.name,
          contextWindow:
            typeof m.context_window === "number" && m.context_window > 0
              ? `${Math.round(m.context_window / 1000)}K`
              : undefined,
          badge: provider.is_local ? t("hub.model.localBadge") : undefined,
        });
      }
    }

    if (opts.length === 0) {
      opts.push({
        value: "default",
        label: t("hub.model.defaultRoute"),
        group: t("hub.model.smartRouting"),
        provider: sysInfo?.harness?.engine || "gateway",
        badge: demoMode ? t("common.demoMode") : undefined,
      });
    }

    return opts;
  }, [demoMode, gatewayAliases, gatewayProviders, sysInfo?.harness?.engine, t]);

  const profileModelAliasOptions = useMemo<ReadonlyArray<ToneSelectOption>>(() => {
    const base: ToneSelectOption[] = modelOptions.map((m) => ({
      value: m.value,
      label: m.label,
      description: m.description ?? m.provider,
    }));
    const cur = profModelAlias.trim();
    if (cur && !base.some((o) => o.value === cur)) {
      base.unshift({ value: cur, label: cur });
    }
    return base;
  }, [modelOptions, profModelAlias]);

  const activeModelValue = useMemo(() => {
    if (modelOptions.some((m) => m.value === selectedModel)) return selectedModel;
    return modelOptions[0]?.value ?? "default";
  }, [modelOptions, selectedModel]);

  const activeModelOption = useMemo(
    () => modelOptions.find((m) => m.value === activeModelValue) ?? modelOptions[0],
    [activeModelValue, modelOptions],
  );

  const activeProviderBrandKey = useMemo(() => {
    const slashPrefix = activeModelValue.includes("/") ? activeModelValue.split("/")[0] : "";
    const candidates = [
      slashPrefix,
      activeModelOption?.provider ?? "",
      activeModelOption?.label ?? "",
      sysInfo?.harness?.engine ?? "",
    ];
    for (const candidate of candidates) {
      if (candidate && hasBuiltinLogo(candidate)) return candidate;
    }
    return slashPrefix || activeModelOption?.provider || sysInfo?.harness?.engine || "";
  }, [
    activeModelOption?.label,
    activeModelOption?.provider,
    activeModelValue,
    sysInfo?.harness?.engine,
  ]);

  function toggleAgentMention(slug: string) {
    setSelectedAgentSlugs((prev) =>
      prev.includes(slug) ? prev.filter((s) => s !== slug) : [...prev, slug],
    );
  }

  const currentSpaceKey = `${selectedSpaceId ?? ""}:${selectedSpaceSlug}`;
  const loadingList = loadedSpaceKey !== currentSpaceKey;

  const modeOptions = useMemo<ReadonlyArray<{ value: TaskMode; label: string }>>(
    () => [
      { value: "execute", label: t("hub.mode.execute") },
      { value: "plan", label: t("hub.mode.plan") },
      { value: "deep_plan", label: t("hub.mode.deep_plan") },
    ],
    [t],
  );

  const activeTaskModeLabel =
    modeOptions.find((opt) => opt.value === taskMode)?.label ?? t("hub.mode.execute");

  const approvalModeOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "confirm_write", label: t("hub.policy.confirm_write") },
      { value: "auto", label: t("hub.policy.auto") },
      { value: "confirm_all", label: t("hub.policy.confirm_all") },
    ],
    [t],
  );

  const activeApprovalModeLabel =
    approvalModeOptions.find((opt) => opt.value === approvalMode)?.label ??
    t("hub.policy.confirm_write");

  const employeeOptions = useMemo<ReadonlyArray<ToneSelectOption>>(() => {
    const opts: ToneSelectOption[] = [
      { value: "__default__", label: t("hub.employee.default") },
      ...agentProfiles.map((prof) => ({
        value: prof.id,
        label: prof.name,
        description: prof.model_alias || prof.slug,
      })),
    ];
    return opts;
  }, [agentProfiles, t]);

  const activeEmployeeLabel =
    employeeOptions.find((opt) => opt.value === (selectedAgentProfileId || "__default__"))?.label ??
    t("hub.employee.default");

  const profEngineOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "__default__", label: t("hub.profileDialog.engine.default") },
      { value: "gateway", label: t("hub.profileDialog.engine.gateway") },
      { value: "pi_rpc", label: t("hub.profileDialog.engine.pi_rpc") },
      { value: "acp", label: t("hub.profileDialog.engine.acp") },
    ],
    [t],
  );

  const slashCommands = useMemo<ReadonlyArray<ToneSlashCommand>>(() => {
    const skillCmds: ToneSlashCommand[] = enabledSkills.map((sk) => ({
      id: `skill:${sk.slug}`,
      command: sk.slug,
      label: sk.name || sk.slug,
      description: sk.description || sk.frontmatter?.description || sk.name || sk.slug,
      group: t("hub.slash.group.skills"),
      icon: (
        <Cpu
          className="h-3.5 w-3.5"
          strokeWidth={TONE_ICON_STROKE}
          absoluteStrokeWidth
          aria-hidden="true"
        />
      ),
    }));
    const modeCmds: ToneSlashCommand[] = [
      {
        id: "execute",
        command: "execute",
        label: t("hub.mode.execute"),
        group: t("hub.slash.group.modes"),
        icon: (
          <Terminal
            className="h-3.5 w-3.5"
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
            aria-hidden="true"
          />
        ),
      },
      {
        id: "plan",
        command: "plan",
        label: t("hub.mode.plan"),
        group: t("hub.slash.group.modes"),
        icon: (
          <Terminal
            className="h-3.5 w-3.5"
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
            aria-hidden="true"
          />
        ),
      },
      {
        id: "deep_plan",
        command: "deep_plan",
        label: t("hub.mode.deep_plan"),
        group: t("hub.slash.group.modes"),
        icon: (
          <Terminal
            className="h-3.5 w-3.5"
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
            aria-hidden="true"
          />
        ),
      },
    ];
    const actionCmds: ToneSlashCommand[] = [
      {
        id: "action:new",
        command: "new",
        label: t("hub.newConversation"),
        description: t("hub.slash.action.new"),
        group: t("hub.slash.group.actions"),
        icon: (
          <Plus
            className="h-3.5 w-3.5"
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
            aria-hidden="true"
          />
        ),
      },
      {
        id: "action:compact",
        command: "compact",
        label: t("hub.compact.btn"),
        description: t("hub.slash.action.compact"),
        group: t("hub.slash.group.actions"),
        icon: (
          <Minimize2
            className="h-3.5 w-3.5"
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
            aria-hidden="true"
          />
        ),
      },
      {
        id: "action:export",
        command: "export",
        label: t("hub.export.btn"),
        description: t("hub.slash.action.export"),
        group: t("hub.slash.group.actions"),
        icon: (
          <Download
            className="h-3.5 w-3.5"
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
            aria-hidden="true"
          />
        ),
      },
      {
        id: "action:room",
        command: "room",
        label: t("hub.room.toggle"),
        description: t("hub.slash.action.room"),
        group: t("hub.slash.group.actions"),
        icon: (
          <Users
            className="h-3.5 w-3.5"
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
            aria-hidden="true"
          />
        ),
      },
    ];
    return [...skillCmds, ...modeCmds, ...actionCmds];
  }, [enabledSkills, t]);

  const spaceOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () =>
      spaces.map((sp) => ({
        value: sp.slug,
        label: sp.name,
        description: sp.slug,
      })),
    [spaces],
  );

  useEffect(() => {
    filesReqSeqRef.current += 1;
    filesAbortRef.current?.abort();
    filesAbortRef.current = null;
    return () => {
      filesAbortRef.current?.abort();
    };
  }, [selectedSpaceSlug]);

  const fetchSpaceFiles = useCallback(
    (force = false) => {
      const targetSlug = selectedSpaceSlug;
      if (!targetSlug) return;
      if (!force && filesLoadedForSpace === targetSlug) return;
      filesAbortRef.current?.abort();
      const controller = new AbortController();
      filesAbortRef.current = controller;
      const reqSeq = ++filesReqSeqRef.current;
      setLoadingFilesForSpace(targetSlug);
      api
        .listSpaceFiles(targetSlug, "", { signal: controller.signal })
        .then((res) => {
          if (reqSeq !== filesReqSeqRef.current) return;
          setRawSpaceFiles((res.items ?? []).filter((f) => !f.is_dir));
          setFilesLoadedForSpace(targetSlug);
        })
        .catch((err: unknown) => {
          if (reqSeq !== filesReqSeqRef.current || isAbortError(err)) return;
          setRawSpaceFiles([]);
        })
        .finally(() => {
          if (reqSeq === filesReqSeqRef.current) {
            setLoadingFilesForSpace((prev) => (prev === targetSlug ? null : prev));
          }
        });
    },
    [filesLoadedForSpace, selectedSpaceSlug],
  );

  const handlePromptChange = useCallback(
    (nextVal: string) => {
      setPrompt(nextVal);
      if (nextVal.includes("@") && filesLoadedForSpace !== selectedSpaceSlug && !loadingFiles) {
        fetchSpaceFiles(false);
      }
    },
    [fetchSpaceFiles, filesLoadedForSpace, loadingFiles, selectedSpaceSlug],
  );

  const mentionCandidates = useMemo<ReadonlyArray<ToneMentionChip>>(
    () => [
      ...agentProfiles.map((prof) => ({
        id: `agent:${prof.id}`,
        label: prof.name,
        kind: "agent" as const,
      })),
      ...spaceFiles.slice(0, 30).map((f) => ({
        id: f.rel_path,
        label: f.rel_path,
        kind: "file" as const,
      })),
    ],
    [agentProfiles, spaceFiles],
  );

  const loadChatList = useCallback(async () => {
    try {
      const convs = await api.listConversations({
        spaceId: selectedSpaceId,
        spaceSlug: selectedSpaceSlug,
      });
      setBackendKind("conversations");
      setChatList(convs.map((c) => conversationToListItem(c, selectedSpaceSlug)));
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        try {
          const res = await api.listSessions(selectedSpaceSlug);
          setBackendKind("sessions");
          setChatList(
            (res.items ?? []).map((s) => ({
              id: s.id,
              backend: "sessions",
              spaceSlug: s.space_slug,
              title: s.title,
              mode: normalizeTaskMode(s.mode),
              status: s.status,
              lastSeq: s.last_seq ?? 0,
              sourceKind: "internal",
              isRoom: false,
              updatedAt: s.updated_at || s.created_at,
            })),
          );
        } catch {
          // Offline fallback handled cleanly.
        }
      }
    }
  }, [selectedSpaceId, selectedSpaceSlug]);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    const key = `${selectedSpaceId ?? ""}:${selectedSpaceSlug}`;
    const run = async () => {
      try {
        const convs = await api.listConversations({
          spaceId: selectedSpaceId,
          spaceSlug: selectedSpaceSlug,
          signal: controller.signal,
        });
        if (!active) return;
        setBackendKind("conversations");
        setChatList(convs.map((c) => conversationToListItem(c, selectedSpaceSlug)));
      } catch (err) {
        if (!active || isAbortError(err)) return;
        if (err instanceof ApiError && err.status === 404) {
          try {
            const res = await api.listSessions(selectedSpaceSlug, { signal: controller.signal });
            if (!active) return;
            setBackendKind("sessions");
            setChatList(
              (res.items ?? []).map((s) => ({
                id: s.id,
                backend: "sessions",
                spaceSlug: s.space_slug,
                title: s.title,
                mode: normalizeTaskMode(s.mode),
                status: s.status,
                lastSeq: s.last_seq ?? 0,
                sourceKind: "internal",
                isRoom: false,
                updatedAt: s.updated_at || s.created_at,
              })),
            );
          } catch {
            // Offline fallback handled cleanly.
          }
        } else {
          setError(formatHumanError(err, tRef.current, "hub.loadConvFailed").message);
          setRetryIntent({ kind: "list" });
        }
      } finally {
        if (active) setLoadedSpaceKey(key);
      }
    };
    void run();
    return () => {
      active = false;
      controller.abort();
    };
  }, [selectedSpaceId, selectedSpaceSlug]);

  const flushPendingDeltas = useCallback((targetChatId?: string) => {
    const chatId = targetChatId || hubStreamingStore.getSnapshot().chatId;
    if (!chatId) return;
    const flushed = hubStreamingStore.flushForCommit(chatId);
    if (!flushed) return;
    setActiveChat((prev) => {
      if (!prev || prev.id !== chatId) return prev;
      let msgs = prev.messages;
      if (flushed.thinking) {
        msgs = applyStreamEvent(
          msgs,
          "thinking_delta",
          { delta: flushed.thinking },
          thinkingStartedAtRef.current,
        );
      }
      if (flushed.content) {
        msgs = applyStreamEvent(
          msgs,
          "text_delta",
          { delta: flushed.content },
          thinkingStartedAtRef.current,
        );
      }
      const nextSeq = Math.max(prev.lastSeq, flushed.lastSeq);
      if (msgs === prev.messages && nextSeq === prev.lastSeq) return prev;
      return {
        ...prev,
        lastSeq: nextSeq,
        messages: msgs,
      };
    });
  }, []);

  const attachEventStream = useCallback(
    (chatId: string, kind: BackendKind, afterSeq: number) => {
      flushPendingDeltas();
      hubStreamingStore.reset();
      streamingTailPlaceholderChatRef.current = null;
      closeStreamRef.current?.();
      setStreamState("connecting");
      const basePath =
        kind === "conversations"
          ? `/api/v1/conversations/${encodeURIComponent(chatId)}/events`
          : `/api/v1/sessions/${encodeURIComponent(chatId)}/events`;
      const buildUrl = (seq: number) => `${basePath}?after_seq=${seq}`;

      const syncSnapshot = async () => {
        try {
          if (kind === "conversations") {
            const msgs = await api.listConversationMessages(chatId);
            const normalized = msgs.map(normalizeConversationMessage);
            setActiveChat((prev) => {
              if (!prev || prev.id !== chatId) return prev;
              const merged = preserveStreamedMetaOnSnapshot(prev.messages, normalized);
              const maxSeq = merged.reduce((acc, m) => Math.max(acc, m.seq ?? 0), prev.lastSeq);
              return { ...prev, lastSeq: maxSeq, messages: merged };
            });
          } else {
            const latest = await api.getSession(chatId);
            setActiveChat(sessionToActiveChat(latest));
          }
          void loadChatList();
        } catch {
          // Ignore transient refresh error.
        }
      };

      const syncListStatus = (nextStatus: string) => {
        setChatList((prev) =>
          prev.map((item) =>
            item.id === chatId
              ? { ...item, status: nextStatus, updatedAt: new Date().toISOString() }
              : item,
          ),
        );
      };

      closeStreamRef.current = openLeaderEventStream({
        channelKey: `${kind}:${chatId}`,
        url: buildUrl(afterSeq),
        initialSeq: afterSeq,
        getUrl: buildUrl,
        events: STREAM_EVENTS,
        onAuthRevoked,
        onStateChange: (nextState) => {
          setStreamState(nextState);
        },
        onReconnect: () => {
          void syncSnapshot();
        },
        onEvent: (eventName, rawData) => {
          try {
            const parsed = JSON.parse(rawData) as Record<string, unknown>;
            const envType = typeof parsed.type === "string" ? parsed.type : eventName;
            const envData =
              parsed.data && typeof parsed.data === "object"
                ? (parsed.data as Record<string, unknown>)
                : parsed;
            const envSeq = typeof parsed.seq === "number" ? parsed.seq : 0;

            if (
              shouldSkipMirroredLocalSseEvent(activeLocalRunRef.current, chatId, envType, envData)
            ) {
              if (envSeq > 0) {
                setActiveChat((prev) =>
                  prev && prev.id === chatId
                    ? { ...prev, lastSeq: Math.max(prev.lastSeq, envSeq) }
                    : prev,
                );
              }
              return;
            }

            const isHighFreqDelta =
              envType === "text_delta" || envType === "delta" || envType === "thinking_delta";
            if (isHighFreqDelta) {
              const deltaText = String(envData.delta ?? envData.text ?? "");
              if (deltaText) {
                // O(1) streaming path: ensure a streaming tail placeholder exists once,
                // then push all subsequent deltas ONLY to hubStreamingStore (0 HubView root re-renders!).
                if (streamingTailPlaceholderChatRef.current !== chatId) {
                  streamingTailPlaceholderChatRef.current = chatId;
                  setActiveChat((prev) => {
                    if (!prev || prev.id !== chatId) return prev;
                    const last = prev.messages[prev.messages.length - 1];
                    if (last && last.role === "assistant" && last.status === "streaming") {
                      return prev;
                    }
                    const placeholder: MessageView = {
                      id: `stream-${Date.now()}`,
                      role: "assistant",
                      content: "",
                      status: "streaming",
                      created_at: new Date().toISOString(),
                    };
                    return {
                      ...prev,
                      status: "running",
                      messages: [...prev.messages, placeholder],
                    };
                  });
                }
                if (envType === "thinking_delta") {
                  hubStreamingStore.pushThinkingDelta(chatId, deltaText, envSeq);
                } else {
                  hubStreamingStore.pushTextDelta(chatId, deltaText, envSeq);
                }
              }
              return;
            }

            // Flush any buffered deltas synchronously before non-delta events to preserve exact order.
            flushPendingDeltas(chatId);
            streamingTailPlaceholderChatRef.current = null;

            let resolvedStatusForList: string | null = null;
            setActiveChat((prev) => {
              if (!prev || prev.id !== chatId) return prev;
              if (envSeq > 0 && envSeq <= prev.lastSeq) return prev;
              const nextMsgs = applyStreamEvent(
                prev.messages,
                envType,
                envData,
                thinkingStartedAtRef.current,
              );
              let nextStatus = prev.status;
              let nextLatestManifest = prev.latestManifest;
              const payloadManifest =
                envData.context_manifest && typeof envData.context_manifest === "object"
                  ? (envData.context_manifest as RunContextManifest)
                  : undefined;
              if (payloadManifest) {
                nextLatestManifest = payloadManifest;
              }
              if (
                envType === "agent_settled" ||
                envType === "run.completed" ||
                envType === "run_completed"
              ) {
                nextStatus = "idle";
              } else if (envType === "run.started" || envType === "run_started") {
                nextStatus = "running";
              } else if (
                envType === "run.aborted" ||
                envType === "run_aborted" ||
                envType === "kill_switch"
              ) {
                nextStatus = "aborted";
              } else if (
                envType === "error" ||
                envType === "run.failed" ||
                envType === "run_failed"
              ) {
                nextStatus = "error";
              } else if (
                (envType === "session_status" ||
                  envType === "run_status" ||
                  envType === "status") &&
                typeof envData.status === "string"
              ) {
                nextStatus = envData.status;
              }
              if (nextStatus !== prev.status) {
                resolvedStatusForList = nextStatus;
              }
              return {
                ...prev,
                lastSeq: Math.max(prev.lastSeq, envSeq),
                status: nextStatus,
                latestManifest: nextLatestManifest,
                messages: nextMsgs,
              };
            });

            if (envType === "context_compacted") {
              toneToast.info(
                tRef.current("hub.compact.successToast", {
                  before: Number(envData.estimated_tokens_before ?? 0),
                  after: Number(envData.estimated_tokens_after ?? 0),
                }),
              );
            }

            if (resolvedStatusForList) {
              syncListStatus(resolvedStatusForList);
            }

            if (
              envType === "agent_settled" ||
              envType === "run.completed" ||
              envType === "run_completed"
            ) {
              hubStreamingStore.complete(chatId);
            } else if (
              envType === "run.aborted" ||
              envType === "run_aborted" ||
              envType === "kill_switch"
            ) {
              hubStreamingStore.abort(chatId);
            } else if (
              envType === "run.failed" ||
              envType === "run_failed" ||
              envType === "error"
            ) {
              hubStreamingStore.fail(chatId);
            } else if (envType === "run.started" || envType === "run_started") {
              hubStreamingStore.start(chatId);
            }

            if (
              envType === "agent_settled" ||
              envType === "run.completed" ||
              envType === "run_completed" ||
              envType === "run.aborted" ||
              envType === "run_aborted" ||
              envType === "run.failed" ||
              envType === "run_failed" ||
              envType === "kill_switch" ||
              envType === "error"
            ) {
              void syncSnapshot();
            }
          } catch {
            // Ignore malformed SSE event payload.
          }
        },
      });
    },
    [flushPendingDeltas, loadChatList, onAuthRevoked],
  );

  useEffect(() => {
    return () => {
      hubStreamingStore.reset();
      closeStreamRef.current?.();
    };
  }, []);

  // Discover desktop local harnesses & authorized folders (no-op in browser mode)
  useEffect(() => {
    const bridge = getDesktopBridge();
    if (!bridge) return;
    let active = true;
    const loadDesktopExecContext = async () => {
      const [discRes, rootsRes, bindRes] = await Promise.allSettled([
        typeof bridge.discoverLocalIntelligence === "function"
          ? bridge.discoverLocalIntelligence()
          : Promise.resolve(null),
        typeof bridge.listAllowedRoots === "function"
          ? bridge.listAllowedRoots()
          : Promise.resolve(null),
        typeof bridge.getNodeBindingStatus === "function"
          ? bridge.getNodeBindingStatus()
          : Promise.resolve(null),
      ]);
      if (!active) return;
      if (discRes.status === "fulfilled" && discRes.value) {
        const available = (
          discRes.value.installed_agents?.length
            ? discRes.value.installed_agents
            : discRes.value.cli_agents
        ).filter((a) => a.available);
        available.sort((a, b) => Number(b.auth_ready) - Number(a.auth_ready));
        setDesktopHarnesses(available);
      }
      if (rootsRes.status === "fulfilled" && rootsRes.value) {
        const roots = [...rootsRes.value.allowedRoots];
        setDesktopAllowedRoots(roots);
        setSelectedWorkDir((prev) => (prev && roots.includes(prev) ? prev : (roots[0] ?? "")));
      }
      if (bindRes.status === "fulfilled" && (bindRes.value?.nodeSlug || bindRes.value?.slug)) {
        setDesktopNodeSlug(bindRes.value.nodeSlug || bindRes.value.slug || null);
      }
    };
    void loadDesktopExecContext();
    return () => {
      active = false;
    };
  }, []);

  const flushLocalRunSync = useCallback(
    async (
      run: ActiveLocalRunState,
      phase: "checkpoint" | "final",
      status: "running" | "completed" | "failed" | "aborted",
      errText?: string,
    ) => {
      run.lastCheckpointAt = Date.now();
      run.lastCheckpointLen = run.contentMd.length;
      try {
        const contentJson: Record<string, unknown> = {};
        if (run.thinking) contentJson.thinking = run.thinking;
        if (run.toolCalls.length > 0) contentJson.tool_calls = run.toolCalls;
        await api.syncExternalRun(run.conversationId, run.runId, {
          lease_epoch: run.leaseEpoch,
          phase,
          status,
          content_md: run.contentMd,
          ...(Object.keys(contentJson).length > 0 ? { content_json: contentJson } : {}),
          external_message_id: run.externalMessageId,
          external_session_id: run.externalSessionId,
          billing_mode: run.billingMode,
          ...(errText ? { error: errText } : {}),
        });
        if (phase === "final") {
          const msgs = await api.listConversationMessages(run.conversationId);
          const normalized = msgs.map(normalizeConversationMessage);
          setActiveChat((prev) => {
            if (!prev || prev.id !== run.conversationId || normalized.length === 0) return prev;
            const maxSeq = normalized.reduce((acc, m) => Math.max(acc, m.seq ?? 0), prev.lastSeq);
            return { ...prev, lastSeq: maxSeq, messages: normalized };
          });
          void loadChatList();
        }
      } catch (err) {
        if (err instanceof ApiError && err.status === 409) {
          run.settled = true;
          if (activeLocalRunRef.current?.runId === run.runId) {
            activeLocalRunRef.current = null;
          }
          setPendingLocalPermission((prev) => (prev?.runId === run.runId ? null : prev));
          const bridge = getDesktopBridge();
          if (bridge && typeof bridge.cancelLocalRun === "function") {
            void bridge.cancelLocalRun(run.runId);
          }
          setActiveChat((prev) =>
            prev && prev.id === run.conversationId ? { ...prev, status: "aborted" } : prev,
          );
          toneToast.warning(tRef.current("hub.exec.leaseStale"));
        }
      }
    },
    [loadChatList],
  );

  // Listen to Desktop Main durable sync status (Spool replay & ACK owned by Main)
  useEffect(() => {
    const bridge = getDesktopBridge();
    if (!bridge || typeof bridge.onLocalRunSyncStatus !== "function") return;
    return bridge.onLocalRunSyncStatus((status) => {
      if (status.status === "synced") {
        setLocalSyncStatus((prev) => (prev?.runId === status.runId ? null : prev));
        if (status.conversationId) {
          void api
            .listConversationMessages(status.conversationId)
            .then((msgs) => {
              const normalized = msgs.map(normalizeConversationMessage);
              setActiveChat((prev) => {
                if (!prev || prev.id !== status.conversationId || normalized.length === 0) {
                  return prev;
                }
                const maxSeq = normalized.reduce(
                  (acc, m) => Math.max(acc, m.seq ?? 0),
                  prev.lastSeq,
                );
                return { ...prev, lastSeq: maxSeq, messages: normalized };
              });
              void loadChatList();
            })
            .catch(() => {});
        }
      } else {
        setLocalSyncStatus(status);
      }
    });
  }, [loadChatList]);

  // Subscribe to 0ms desktop local harness streaming events
  useEffect(() => {
    const bridge = getDesktopBridge();
    if (!bridge || typeof bridge.onLocalRunEvent !== "function") return;
    return bridge.onLocalRunEvent((ev) => {
      const run = activeLocalRunRef.current;
      if (!run || run.runId !== ev.runId || run.settled) return;

      if (ev.externalSessionId) {
        run.externalSessionId = ev.externalSessionId;
      }

      const upsertLocalAssistant = (
        nextStatus: MessageView["status"],
        chatStatus: string,
        errText?: string,
      ) => {
        setActiveChat((prev) => {
          if (!prev || prev.id !== run.conversationId) return prev;
          const idx = prev.messages.findIndex((m) => m.id === run.externalMessageId);
          const updatedMsg: MessageView = {
            id: run.externalMessageId,
            role: "assistant",
            content: run.contentMd,
            thinking: run.thinking || undefined,
            tool_calls: run.toolCalls.length > 0 ? [...run.toolCalls] : undefined,
            status: nextStatus,
            error: errText,
            created_at: idx >= 0 ? prev.messages[idx].created_at : new Date().toISOString(),
          };
          const nextMessages =
            idx >= 0
              ? prev.messages.map((m, i) => (i === idx ? updatedMsg : m))
              : [...prev.messages, updatedMsg];
          return { ...prev, status: chatStatus, messages: nextMessages };
        });
      };

      const evKind = ev.kind ?? ev.type;
      switch (evKind) {
        case "text_delta": {
          const chunk = ev.text ?? ev.delta ?? ev.content ?? "";
          if (!chunk) return;
          const isFirstChunk = !hubStreamingStore.isActiveFor(run.conversationId);
          run.contentMd += chunk;
          if (isFirstChunk) {
            upsertLocalAssistant("streaming", "running");
            hubStreamingStore.start(run.conversationId, run.externalMessageId);
          } else {
            hubStreamingStore.pushTextDelta(run.conversationId, chunk, 0, run.externalMessageId);
          }
          if (
            !mainOwnsLocalSync &&
            (Date.now() - run.lastCheckpointAt >= 2500 ||
              run.contentMd.length - run.lastCheckpointLen >= 4096)
          ) {
            void flushLocalRunSync(run, "checkpoint", "running");
          }
          break;
        }
        case "thinking_delta": {
          const chunk = ev.text ?? ev.delta ?? ev.content ?? "";
          if (!chunk) return;
          const isFirstChunk = !hubStreamingStore.isActiveFor(run.conversationId);
          run.thinking += chunk;
          if (isFirstChunk) {
            upsertLocalAssistant("streaming", "running");
            hubStreamingStore.start(run.conversationId, run.externalMessageId);
          } else {
            hubStreamingStore.pushThinkingDelta(
              run.conversationId,
              chunk,
              0,
              run.externalMessageId,
            );
          }
          break;
        }
        case "tool_call": {
          hubStreamingStore.flushForCommit(run.conversationId);
          const tcId = ev.toolCallId || `local-tc-${run.toolCalls.length + 1}`;
          const existingIdx = run.toolCalls.findIndex((tc) => tc.tool_call_id === tcId);
          const nextCall: ToolCallView = {
            tool_call_id: tcId,
            tool_name: ev.toolName || "tool",
            args: ev.input,
            status: "running",
          };
          if (existingIdx >= 0) {
            run.toolCalls[existingIdx] = { ...run.toolCalls[existingIdx], ...nextCall };
          } else {
            run.toolCalls.push(nextCall);
          }
          upsertLocalAssistant("streaming", "running");
          if (!mainOwnsLocalSync) {
            void flushLocalRunSync(run, "checkpoint", "running");
          }
          break;
        }
        case "tool_result": {
          const tcId = ev.toolCallId || "";
          const resultVal = ev.output !== undefined ? ev.output : ev.content;
          run.toolCalls = run.toolCalls.map((tc) =>
            tc.tool_call_id === tcId || (!tcId && tc.status === "running")
              ? {
                  ...tc,
                  status: ev.isError ? "error" : "done",
                  result: resultVal,
                }
              : tc,
          );
          upsertLocalAssistant("streaming", "running");
          if (!mainOwnsLocalSync) {
            void flushLocalRunSync(run, "checkpoint", "running");
          }
          break;
        }
        case "permission_request": {
          // Only open inline HTML dialog in trusted mode when Main provides a single-use nonce;
          // in standard mode Main arbitrates natively via OS dialog and omits nonce.
          if (ev.nonce || ev.permissionNonce) {
            setPendingLocalPermission(ev);
          }
          break;
        }
        case "done": {
          run.settled = true;
          activeLocalRunRef.current = null;
          hubStreamingStore.complete(run.conversationId);
          setPendingLocalPermission((prev) => (prev?.runId === run.runId ? null : prev));
          if (typeof ev.content === "string" && ev.content && !run.contentMd) {
            run.contentMd = ev.content;
          } else if (typeof ev.text === "string" && ev.text && !run.contentMd) {
            run.contentMd = ev.text;
          }
          upsertLocalAssistant("done", "idle");
          if (!mainOwnsLocalSync) {
            void flushLocalRunSync(run, "final", "completed");
          }
          break;
        }
        case "error": {
          run.settled = true;
          activeLocalRunRef.current = null;
          setPendingLocalPermission((prev) => (prev?.runId === run.runId ? null : prev));
          const errMsg = ev.error || ev.text || ev.content || "Local execution failed";
          hubStreamingStore.fail(run.conversationId);
          upsertLocalAssistant("error", "error", errMsg);
          if (!mainOwnsLocalSync) {
            void flushLocalRunSync(run, "final", "failed", errMsg);
          }
          break;
        }
        default:
          break;
      }
    });
  }, [flushLocalRunSync, mainOwnsLocalSync]);

  const handleRespondLocalPermission = useCallback(
    async (decision: DesktopPermissionDecision) => {
      const req = pendingLocalPermission;
      const bridge = getDesktopBridge();
      if (
        !req ||
        !req.requestId ||
        !bridge ||
        typeof bridge.respondLocalPermission !== "function"
      ) {
        setPendingLocalPermission(null);
        return;
      }
      setRespondingPermission(true);
      try {
        const nonce = req.nonce || req.permissionNonce;
        await bridge.respondLocalPermission({
          runId: req.runId,
          requestId: req.requestId,
          decision,
          ...(nonce ? { nonce } : {}),
        });
        setPendingLocalPermission(null);
      } catch (err) {
        setError(formatHumanError(err, tRef.current, "hub.sendFailed").message);
      } finally {
        setRespondingPermission(false);
      }
    },
    [pendingLocalPermission],
  );

  const handleAddDesktopWorkDir = useCallback(async () => {
    const bridge = getDesktopBridge();
    if (!bridge || typeof bridge.selectAllowedRoot !== "function") return;
    try {
      const res = await bridge.selectAllowedRoot();
      if (res?.snapshot) {
        const roots = [...res.snapshot.allowedRoots];
        setDesktopAllowedRoots(roots);
        if (res.selectedPath) {
          setSelectedWorkDir(res.selectedPath);
        } else if (roots.length > 0 && !selectedWorkDir) {
          setSelectedWorkDir(roots[0]);
        }
      }
    } catch {
      // Ignore canceled picker.
    }
  }, [selectedWorkDir]);

  const selectExistingChat = useCallback(
    async (item: ChatListItem) => {
      setError(null);
      setRetryIntent(null);
      setMobileInboxOpen(false);
      setMobileStage("chat");
      try {
        if (item.backend === "conversations") {
          const [msgs, runs] = await Promise.all([
            api.listConversationMessages(item.id),
            api.listConversationRuns(item.id).catch(() => []),
          ]);
          const normalized = msgs.map(normalizeConversationMessage);
          const latestRunManifest = runs.find((r) => r.context_manifest)?.context_manifest;
          if (latestRunManifest && normalized.length > 0) {
            for (let i = normalized.length - 1; i >= 0; i -= 1) {
              if (normalized[i].role === "assistant" && !normalized[i].contextManifest) {
                normalized[i] = { ...normalized[i], contextManifest: latestRunManifest };
                break;
              }
            }
          }
          const maxSeq = normalized.reduce((acc, m) => Math.max(acc, m.seq ?? 0), item.lastSeq);
          const chat: ActiveChat = {
            id: item.id,
            backend: "conversations",
            spaceSlug: item.spaceSlug,
            projectId: item.projectId,
            title: item.title,
            mode: item.mode,
            status: item.status,
            lastSeq: maxSeq,
            messages: normalized,
            isRoom: item.isRoom,
            pinned: item.pinned,
            latestManifest: latestRunManifest,
          };
          setActiveChat(chat);
          setActiveProjectId(item.projectId ?? null);
          setThreadSearchQuery("");
          onActiveConversationChange?.(chat.id);
          attachEventStream(chat.id, "conversations", chat.lastSeq);
        } else {
          const full = await api.getSession(item.id);
          const chat = sessionToActiveChat(full);
          setActiveChat(chat);
          setActiveProjectId(null);
          onActiveConversationChange?.(chat.id);
          attachEventStream(chat.id, "sessions", chat.lastSeq);
        }
      } catch (err) {
        setError(formatHumanError(err, tRef.current, "hub.loadConvFailed").message);
        setRetryIntent({ kind: "select", item });
      }
    },
    [attachEventStream, onActiveConversationChange],
  );

  // Open conversation targeted by URL hash or `fdb://.../conversation/:id`
  useEffect(() => {
    if (!initialConversationId) return;
    let active = true;
    const match = chatList.find((c) => c.id === initialConversationId);
    const loadTarget = async () => {
      try {
        if (match && match.backend === "sessions") {
          const full = await api.getSession(match.id);
          if (!active) return;
          const chat = sessionToActiveChat(full);
          setActiveChat(chat);
          setMobileStage("chat");
          attachEventStream(chat.id, "sessions", chat.lastSeq);
        } else {
          const [convMeta, msgs] = await Promise.all([
            match
              ? Promise.resolve<ConversationRecord | null>(null)
              : api.getConversation(initialConversationId).catch(() => null),
            api.listConversationMessages(initialConversationId),
          ]);
          if (!active) return;
          const resolvedSpaceSlug = convMeta?.space_slug || match?.spaceSlug || selectedSpaceSlug;
          if (convMeta?.space_slug && convMeta.space_slug !== selectedSpaceSlug) {
            onSelectSpace(convMeta.space_slug);
          }
          const convWithProject = convMeta as (ConversationRecord & { project_id?: string }) | null;
          const resolvedProjectId = convWithProject?.project_id || match?.projectId || null;
          setActiveProjectId(resolvedProjectId);
          const normalized = msgs.map(normalizeConversationMessage);
          const maxSeq = normalized.reduce(
            (acc, m) => Math.max(acc, m.seq ?? 0),
            convMeta?.last_seq ?? match?.lastSeq ?? 0,
          );
          const resolvedTitle =
            convMeta?.title?.trim() || match?.title || initialConversationId.slice(0, 12);
          const isRoomConv =
            convMeta?.kind === "room" || convMeta?.mode === "room" || Boolean(match?.isRoom);
          const chat: ActiveChat = {
            id: initialConversationId,
            backend: "conversations",
            spaceSlug: resolvedSpaceSlug,
            projectId: resolvedProjectId ?? undefined,
            title: resolvedTitle,
            mode: normalizeTaskMode(convMeta?.mode ?? match?.mode),
            status: convMeta?.status || match?.status || "active",
            lastSeq: maxSeq,
            messages: normalized,
            isRoom: isRoomConv,
          };
          setActiveChat(chat);
          setMobileStage("chat");
          attachEventStream(chat.id, "conversations", chat.lastSeq);
        }
      } catch {
        // Ignore target load error
      } finally {
        if (active) onInitialConversationHandled?.();
      }
    };
    void loadTarget();
    return () => {
      active = false;
    };
  }, [
    attachEventStream,
    chatList,
    initialConversationId,
    onInitialConversationHandled,
    onSelectSpace,
    selectedSpaceSlug,
  ]);

  const handleContextPickerOpenChange = useCallback(
    (next: boolean) => {
      setContextPickerOpen(next);
      if (next) {
        fetchSpaceFiles(true);
      } else {
        setContextSearch("");
        setContextSearchState({ key: "", hits: [] });
      }
    },
    [fetchSpaceFiles],
  );

  const contextSearchTrimmed = contextSearch.trim();
  const contextSearchKey = contextSearchTrimmed
    ? `${selectedSpaceSlug}:${contextSearchTrimmed}`
    : "";
  const contextSearchHits =
    contextSearchKey && contextSearchState.key === contextSearchKey ? contextSearchState.hits : [];
  const searchingContext =
    contextPickerOpen && Boolean(contextSearchKey) && contextSearchState.key !== contextSearchKey;

  // Federated space search inside @File context picker so nested subdirectory files are discoverable
  useEffect(() => {
    if (!contextPickerOpen || !contextSearchKey) return;
    let active = true;
    const controller = new AbortController();
    const q = contextSearchTrimmed;
    const reqKey = contextSearchKey;
    const timer = window.setTimeout(() => {
      api
        .globalSearch(q, {
          types: ["file", "table", "meeting"],
          limit: 20,
          signal: controller.signal,
        })
        .then((res) => {
          if (!active) return;
          const hits = (res.items ?? [])
            .filter((hit) => {
              if (!hit.uri) return false;
              const parsed = parseFdbUri(hit.uri);
              if (hit.space_slug && hit.space_slug !== selectedSpaceSlug) return false;
              if (parsed?.spaceSlug && parsed.spaceSlug !== selectedSpaceSlug) return false;
              return true;
            })
            .map((hit) => ({
              uri: hit.uri,
              label: hit.title || formatFdbUriLabel(hit.uri),
              kind: hit.type || "file",
            }));
          setContextSearchState({ key: reqKey, hits });
        })
        .catch(() => {
          if (active) setContextSearchState({ key: reqKey, hits: [] });
        });
    }, 180);
    return () => {
      active = false;
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [contextPickerOpen, contextSearchKey, contextSearchTrimmed, selectedSpaceSlug]);

  const insertResourceMention = useCallback((uri: string, label: string) => {
    setSelectedMentions((prev) => {
      if (prev.some((item) => item.uri === uri || item.id === uri)) return prev;
      return [...prev, { id: uri, label, kind: "file", uri }];
    });
    setContextPickerOpen(false);
    setContextSearch("");
  }, []);

  const insertFileReferenceByPath = useCallback(
    (relPath: string) => {
      const uri = buildFdbUri({
        spaceSlug: selectedSpaceSlug,
        kind: "file",
        target: relPath,
      });
      setSelectedMentions((prev) => {
        if (prev.some((item) => item.id === relPath || item.uri === uri)) return prev;
        return [...prev, { id: relPath, label: relPath, kind: "file", uri }];
      });
      setContextPickerOpen(false);
      setContextSearch("");
    },
    [selectedSpaceSlug],
  );

  const handleUploadAttachmentFiles = useCallback(
    async (files: FileList | File[] | null) => {
      const list = files ? Array.from(files) : [];
      if (list.length === 0 || uploadingAttachment) return;
      setUploadingAttachment(true);
      try {
        for (const file of list) {
          const safeName = file.name.replace(/[\\/]+/g, "_");
          const targetPath = `uploads/${Date.now()}-${safeName}`;
          const init = await api.initUpload(selectedSpaceSlug, {
            path: targetPath,
            size_bytes: file.size,
            mime_type: file.type || "application/octet-stream",
          });
          const partSize = init.part_size > 0 ? init.part_size : 4 * 1024 * 1024;
          const totalParts = Math.max(1, Math.ceil(file.size / partSize));
          for (let part = 1; part <= totalParts; part += 1) {
            const start = (part - 1) * partSize;
            const end = Math.min(file.size, part * partSize);
            await api.uploadPart(selectedSpaceSlug, init.upload_id, part, file.slice(start, end));
          }
          const completed = await api.completeUpload(selectedSpaceSlug, init.upload_id);
          const relPath = completed.file?.rel_path || completed.rel_path || targetPath;
          const uri = buildFdbUri({
            spaceSlug: selectedSpaceSlug,
            kind: "file",
            target: relPath,
          });
          const kind: TonePromptAttachment["kind"] = file.type.startsWith("image/")
            ? "image"
            : file.type.startsWith("audio/")
              ? "audio"
              : "file";
          setComposerAttachments((prev) => [
            ...prev,
            {
              id: relPath,
              name: file.name,
              kind,
              size: formatByteSize(file.size),
              uri,
            },
          ]);
          toneToast.success(t("hub.attachmentReadyToast", { name: file.name }));
        }
        setFilesLoadedForSpace(null);
      } catch (err) {
        toneToast.error(formatHumanError(err, t, "hub.sendFailed").message);
      } finally {
        setUploadingAttachment(false);
        if (attachmentInputRef.current) {
          attachmentInputRef.current.value = "";
        }
      }
    },
    [selectedSpaceSlug, t, uploadingAttachment],
  );

  const handlePickAttachmentFiles = useCallback(() => {
    if (typeof document === "undefined") return;
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = true;
    attachmentInputRef.current = input;
    input.onchange = () => {
      void handleUploadAttachmentFiles(input.files);
    };
    input.click();
  }, [handleUploadAttachmentFiles]);

  const renameConversationById = useCallback(
    async (id: string, currentTitle: string, nextTitle: string) => {
      const trimmed = nextTitle.trim();
      if (!trimmed || trimmed === currentTitle) return;
      await api.renameConversation(id, trimmed);
      setChatList((prev) => prev.map((c) => (c.id === id ? { ...c, title: trimmed } : c)));
      setActiveChat((prev) => (prev && prev.id === id ? { ...prev, title: trimmed } : prev));
      toneToast.success(t("hub.renamedToast"));
    },
    [t],
  );

  async function handleCommitSidebarRename(item: ChatListItem) {
    const draft = renameDraft;
    setRenamingId(null);
    try {
      await renameConversationById(item.id, item.title, draft);
    } catch (err) {
      setError(formatHumanError(err, t, "hub.loadConvFailed").message);
    }
  }

  async function handleConfirmDelete() {
    if (!deletingItem || deletingConv) return;
    const target = deletingItem;
    setDeletingConv(true);
    setError(null);
    setRetryIntent(null);
    try {
      await api.deleteConversation(target.id);
      setChatList((prev) => prev.filter((c) => c.id !== target.id));
      if (activeChat?.id === target.id) {
        closeStreamRef.current?.();
        setActiveChat(null);
        setActiveProjectId(null);
        onActiveConversationChange?.(null);
      }
      setDeletingItem(null);
      toneToast.success(t("hub.deletedToast"));
    } catch (err) {
      setDeletingItem(null);
      setError(formatHumanError(err, t, "hub.loadConvFailed").message);
      setRetryIntent({ kind: "deleteConv", item: target });
    } finally {
      setDeletingConv(false);
    }
  }

  const isMultiAiRoomTurn = roomPanelOpen && selectedAgentSlugs.length > 0;
  const isMultiAiRoomMode = isMultiAiRoomTurn || Boolean(activeChat?.isRoom);

  async function handleSaveProfile() {
    if (creatingProfile) return;
    const manualSlug = profSlug.trim();
    const name = profName.trim();
    if (!name) {
      setProfileError(t("hub.profileDialog.requiredError"));
      return;
    }
    setCreatingProfile(true);
    setProfileError(null);
    try {
      const parsedTurns = Number.parseInt(profMaxTurns, 10);
      const maxToolTurns =
        Number.isFinite(parsedTurns) && parsedTurns >= 1 && parsedTurns <= 12 ? parsedTurns : 6;
      const toolScope = {
        ...(profSkillSlugs.length > 0 ? { skill_slugs: profSkillSlugs } : {}),
        ...(profAllowedTools.length > 0 ? { allowed_tools: profAllowedTools } : {}),
      };
      const defaultPolicy = {
        approval_mode: profApprovalMode,
        max_tool_turns: maxToolTurns,
      };
      const resolvedEngine = profEngine && profEngine !== "__default__" ? profEngine : undefined;

      if (editingProfileId) {
        const updated = await api.updateAgentProfile(editingProfileId, {
          name,
          kind: profKind,
          engine: resolvedEngine,
          model_alias: profModelAlias.trim() || "default",
          persona_md: profPersona.trim(),
          tool_scope: toolScope,
          default_policy: defaultPolicy,
        });
        setAgentProfiles((prev) => prev.map((p) => (p.id === updated.id ? updated : p)));
        setProfileOpen(false);
        setEditingProfileId(null);
        setProfSlug("");
        setProfName("");
        setProfEngine("");
        setProfPersona("");
        setProfSkillSlugs([]);
        setProfAllowedTools([]);
        toneToast.success(t("hub.room.profileUpdatedToast", { name: updated.name }));
      } else {
        let created: AgentProfile | null = null;
        const maxAttempts = manualSlug ? 1 : 3;
        for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
          const candidateSlug = manualSlug || deriveSafeSlug(name, "agent", attempt);
          try {
            created = await api.createAgentProfile({
              slug: candidateSlug,
              name,
              kind: profKind,
              engine: resolvedEngine,
              model_alias: profModelAlias.trim() || "default",
              persona_md: profPersona.trim() || undefined,
              tool_scope: toolScope,
              default_policy: defaultPolicy,
              space_id: selectedSpaceId,
            });
            break;
          } catch (createErr) {
            if (!manualSlug && isConflictError(createErr) && attempt < maxAttempts - 1) {
              continue;
            }
            throw createErr;
          }
        }
        if (!created) return;
        setAgentProfiles((prev) => [created, ...prev]);
        setSelectedAgentSlugs((prev) =>
          prev.includes(created.slug) ? prev : [...prev, created.slug],
        );
        setProfileOpen(false);
        setProfSlug("");
        setProfName("");
        setProfEngine("");
        setProfPersona("");
        setProfSkillSlugs([]);
        setProfAllowedTools([]);
        toneToast.success(t("hub.profileDialog.createdToast", { name: created.name }));
      }
    } catch (err) {
      setProfileError(formatHumanError(err, t, "hub.sendFailed").message);
    } finally {
      setCreatingProfile(false);
    }
  }

  function openEditProfileDialog(prof: AgentProfile) {
    setEditingProfileId(prof.id);
    setProfSlug(prof.slug);
    setProfName(prof.name);
    setProfKind(prof.kind || "internal");
    setProfEngine(prof.engine || "__default__");
    setProfModelAlias(prof.model_alias || "default");
    setProfPersona(prof.persona_md || "");
    setProfSkillSlugs(
      Array.isArray(prof.tool_scope?.skill_slugs) ? prof.tool_scope.skill_slugs : [],
    );
    setProfAllowedTools(
      Array.isArray(prof.tool_scope?.allowed_tools) ? prof.tool_scope.allowed_tools : [],
    );
    const rawPolicyMode = String(prof.default_policy?.approval_mode ?? "confirm_write");
    setProfApprovalMode(
      rawPolicyMode === "auto" || rawPolicyMode === "confirm_all" ? rawPolicyMode : "confirm_write",
    );
    setProfMaxTurns(String(prof.default_policy?.max_tool_turns ?? 6));
    setProfileError(null);
    setProfileOpen(true);
  }

  async function handleConfirmDeleteProfile() {
    if (!deletingProfile || deletingProf) return;
    const target = deletingProfile;
    setDeletingProf(true);
    setError(null);
    setRetryIntent(null);
    try {
      await api.deleteAgentProfile(target.id);
      setAgentProfiles((prev) => prev.filter((p) => p.id !== target.id));
      setSelectedAgentSlugs((prev) => prev.filter((s) => s !== target.slug));
      setDeletingProfile(null);
      toneToast.success(t("hub.room.profileDeletedToast", { name: target.name }));
    } catch (err) {
      setDeletingProfile(null);
      setError(formatHumanError(err, t, "hub.sendFailed").message);
      setRetryIntent({ kind: "deleteProfile", profile: target });
    } finally {
      setDeletingProf(false);
    }
  }

  const handlePromoteToKB = useCallback(
    async (seq?: number) => {
      if (!activeChat || activeChat.backend !== "conversations" || promotingTarget) return;
      const key = seq ? `seq:${seq}` : "all";
      setPromotingTarget(key);
      setError(null);
      setRetryIntent(null);
      try {
        const res = await api.promoteConversationToKB(activeChat.id, seq ? { seq } : {});
        const count = typeof res?.count === "number" && res.count > 0 ? res.count : 1;
        const promotedUri = res?.promoted?.[0]?.source_uri;
        toneToast.success(
          res?.count ? t("hub.savedToKbCountToast", { count }) : t("hub.savedToKbToast"),
          promotedUri && onNavigateUri
            ? {
                action: {
                  label: t("hub.viewInKb"),
                  onClick: () => onNavigateUri(promotedUri),
                },
              }
            : undefined,
        );
      } catch (err) {
        setError(formatHumanError(err, t, "hub.saveToKbFailed").message);
        setRetryIntent({ kind: "promote", seq });
      } finally {
        setPromotingTarget(null);
      }
    },
    [activeChat, onNavigateUri, promotingTarget, t],
  );

  async function handleSelectImportFiles(files: File[]) {
    const file = files[0];
    if (!file) return;
    try {
      const text = await file.text();
      setImportRawText(text);
      if (!importTitle.trim()) {
        setImportTitle(file.name.replace(/\.[^.]+$/, ""));
      }
      const lower = file.name.toLowerCase();
      if (lower.endsWith(".txt")) {
        setImportFormat("whatsapp_txt");
      } else if (lower.includes("telegram") || lower === "result.json") {
        setImportFormat("telegram_json");
      } else if (lower.includes("slack")) {
        setImportFormat("slack_json");
      } else if (lower.endsWith(".json")) {
        setImportFormat("wechat_json");
      }
      setImportUploadFiles([
        {
          id: `${file.name}-${file.size}-${file.lastModified}`,
          name: file.name,
          size: formatByteSize(file.size),
          progress: 100,
          status: "done",
        },
      ]);
      setImportError(null);
    } catch (err) {
      setImportError(formatHumanError(err, t, "hub.loadConvFailed").message);
    }
  }

  async function handleImportHistory() {
    if (importingChat) return;
    const title = importTitle.trim();
    const rawText = importRawText.trim();
    if (!title || !rawText) {
      setImportError(t("hub.importDialog.requiredError"));
      return;
    }
    setImportingChat(true);
    setImportError(null);
    try {
      const res = await api.importConversationHistory(selectedSpaceSlug, {
        format: importFormat,
        title,
        raw_text: rawText,
      });
      setImportOpen(false);
      setImportTitle("");
      setImportRawText("");
      setImportUploadFiles([]);
      toneToast.success(
        t("hub.importDialog.successToast", {
          imported: res.imported_count ?? 0,
          skipped: res.deduplicated_count ?? res.skipped_count ?? 0,
        }),
      );
      await loadChatList();
      const targetId = res.conversation?.id ?? res.conversation_id;
      if (targetId) {
        await selectExistingChat({
          id: targetId,
          backend: "conversations",
          spaceSlug: selectedSpaceSlug,
          title: res.conversation?.title || res.title || title,
          mode: "execute",
          status: "active",
          lastSeq: res.conversation?.last_seq ?? 0,
          sourceKind: "import",
          isRoom: false,
        });
      }
    } catch (err) {
      setImportError(formatHumanError(err, t, "hub.loadConvFailed").message);
    } finally {
      setImportingChat(false);
    }
  }

  const handleSubmit = useCallback(
    async (overrideText?: string) => {
      const baseText = (overrideText ?? prompt).trim();
      const skillPrefixes = overrideText
        ? []
        : selectedMentions
            .filter((m) => m.kind === "skill" && !disabledContextIds.has(`mention:${m.id}`))
            .map((m) => (m.label.startsWith("/") ? m.label : `/${m.label}`))
            .filter((cmd) => !baseText.includes(cmd));
      const attachedUris = overrideText
        ? []
        : Array.from(
            new Set([
              ...selectedMentions
                .filter((m) => m.kind !== "skill" && !disabledContextIds.has(`mention:${m.id}`))
                .map((m) => m.uri),
              ...composerAttachments
                .filter((a) => !disabledContextIds.has(`att:${a.id}`))
                .map((a) => a.uri),
            ]),
          ).filter((uri) => uri && !baseText.includes(uri));
      const text = [...skillPrefixes, baseText, ...attachedUris].filter(Boolean).join("\n").trim();
      if (!text || submitting) return;
      setSubmitting(true);
      setError(null);
      setRetryIntent(null);
      let optimisticId: string | null = null;
      let targetChatId: string | null = null;
      const effectiveModelAlias =
        activeModelValue && (activeModelValue !== "default" || modelExplicitlySelected)
          ? activeModelValue
          : undefined;
      const effectiveAgentProfileId =
        !isMultiAiRoomTurn && selectedAgentProfileId ? selectedAgentProfileId : undefined;
      const effectiveTemperature =
        typeof modelParams.temperature === "number" && modelParams.temperature !== 0.7
          ? modelParams.temperature
          : undefined;
      const effectiveReasoningEffort = modelParams.reasoning ? "high" : undefined;

      try {
        let target = activeChat;

        if (!target || target.spaceSlug !== selectedSpaceSlug) {
          if (backendKind === "conversations") {
            try {
              const created = await api.createConversation({
                space_id: selectedSpaceId,
                space_slug: selectedSpaceSlug,
                project_id: activeProjectId || undefined,
                title: text.slice(0, 48),
                kind: isMultiAiRoomTurn ? "room" : "dm",
                mode: isMultiAiRoomTurn ? roomMode : "direct",
              });
              target = {
                id: created.id,
                backend: "conversations",
                spaceSlug: created.space_slug || selectedSpaceSlug,
                projectId: created.project_id || activeProjectId || undefined,
                title: created.title || text.slice(0, 48),
                mode: taskMode,
                status: created.status || "active",
                lastSeq: created.last_seq ?? 0,
                messages: [],
                isRoom: isMultiAiRoomTurn,
              };
              setActiveChat(target);
              onActiveConversationChange?.(target.id);
              attachEventStream(target.id, "conversations", target.lastSeq);
            } catch (err) {
              if (err instanceof ApiError && err.status === 404) {
                setBackendKind("sessions");
                const created = await api.createSession({
                  space_slug: selectedSpaceSlug,
                  mode: taskMode,
                  model_pattern: effectiveModelAlias,
                });
                target = sessionToActiveChat(created);
                setActiveChat(target);
                onActiveConversationChange?.(target.id);
                attachEventStream(target.id, "sessions", 0);
              } else {
                throw err;
              }
            }
          } else {
            const created = await api.createSession({
              space_slug: selectedSpaceSlug,
              mode: taskMode,
              model_pattern: effectiveModelAlias,
            });
            target = sessionToActiveChat(created);
            setActiveChat(target);
            onActiveConversationChange?.(target.id);
            attachEventStream(target.id, "sessions", 0);
          }
        }

        targetChatId = target.id;
        if (!overrideText) {
          setPrompt("");
          setSelectedMentions([]);
          setComposerAttachments([]);
        }
        setContextPickerOpen(false);

        if (target.backend === "conversations" && isMultiAiRoomTurn) {
          optimisticId = `local-${Date.now()}`;
          const localMsgId = optimisticId;
          setActiveChat((prev) =>
            prev && prev.id === target.id
              ? {
                  ...prev,
                  status: "running",
                  messages: [
                    ...prev.messages,
                    {
                      id: localMsgId,
                      role: "user",
                      content: text,
                      status: "done",
                      created_at: new Date().toISOString(),
                    },
                  ],
                }
              : prev,
          );

          const prevSeq = target.lastSeq ?? 0;
          const turnRes = await api.runConversationRoomTurn(target.id, {
            content: text,
            mode: roomMode as RoomOrchestrationMode,
            mentions: selectedAgentSlugs,
          });

          const refreshed = await api.listConversationMessages(target.id, prevSeq).catch(() => []);
          const normalized = refreshed.map(normalizeConversationMessage);
          const inlineReplies: MessageView[] = (turnRes.replies ?? []).map((rep, idx) => ({
            id: `room-reply-${Date.now()}-${idx}`,
            role: "assistant",
            sender_name: rep.agent_name || rep.agent_slug,
            content: rep.content ?? "",
            status: rep.error ? "error" : "done",
            error: rep.error,
            created_at: new Date().toISOString(),
          }));

          setActiveChat((prev) => {
            if (!prev || prev.id !== target.id) return prev;
            const mergeIncremental = (base: MessageView[], delta: MessageView[]): MessageView[] => {
              const out = base.filter((m) => m.id !== localMsgId);
              const byId = new Map<string, number>();
              const bySeq = new Map<number, number>();
              out.forEach((m, i) => {
                byId.set(m.id, i);
                if (typeof m.seq === "number" && m.seq > 0) bySeq.set(m.seq, i);
              });
              for (const m of delta) {
                const idx =
                  byId.get(m.id) ??
                  (typeof m.seq === "number" && m.seq > 0 ? bySeq.get(m.seq) : undefined);
                if (idx !== undefined) {
                  out[idx] = m;
                } else {
                  const nextIdx = out.length;
                  out.push(m);
                  byId.set(m.id, nextIdx);
                  if (typeof m.seq === "number" && m.seq > 0) bySeq.set(m.seq, nextIdx);
                }
              }
              return out;
            };
            const nextMessages =
              normalized.length > 0
                ? mergeIncremental(prev.messages, normalized)
                : [...prev.messages, ...inlineReplies];
            const maxSeq = normalized.reduce((acc, m) => Math.max(acc, m.seq ?? 0), prev.lastSeq);
            return {
              ...prev,
              status: "idle",
              lastSeq: maxSeq,
              messages: nextMessages,
            };
          });

          if (turnRes.circuit_tripped) {
            toneToast.info(t("hub.room.circuitTripped"));
          } else {
            toneToast.success(
              t("hub.room.turnDoneToast", {
                count: turnRes.replies?.length || selectedAgentSlugs.length,
              }),
            );
          }
        } else if (
          target.backend === "conversations" &&
          inDesktop &&
          execTarget.startsWith("local:")
        ) {
          const bridge = getDesktopBridge();
          const activeLocal = activeLocalRunRef.current;
          if (
            activeLocal &&
            !activeLocal.settled &&
            activeLocal.conversationId === target.id &&
            bridge &&
            typeof bridge.steerLocalRun === "function"
          ) {
            // Persist user follow-up message to server alongside forwarding steer to local harness
            try {
              await api.sendConversationMessage(target.id, {
                content: text,
                mode: taskMode,
                streaming_behavior: "steer",
                engine: activeLocal.engine,
                execution_locality: "desktop_local",
                billing_mode: activeLocal.billingMode,
                work_dir: selectedWorkDir || undefined,
                compute_node_slug: desktopNodeSlug || undefined,
              });
            } catch {
              // Proceed with local steer even if server steer persist returns conflict/offline.
            }
            await bridge.steerLocalRun(activeLocal.runId, text);
            setActiveChat((prev) =>
              prev && prev.id === target.id
                ? {
                    ...prev,
                    messages: [
                      ...prev.messages,
                      {
                        id: `local-steer-${Date.now()}`,
                        role: "user",
                        content: text,
                        status: "done",
                        created_at: new Date().toISOString(),
                      },
                    ],
                  }
                : prev,
            );
            toneToast.info(t("hub.exec.steeredToast"));
          } else {
            const engineId = execTarget.slice("local:".length);
            const selectedHarness = desktopHarnesses.find((h) => h.id === engineId);
            const isByokOnly = Boolean(selectedHarness?.capabilities.includes("byok_api_key_only"));
            const billingMode = isByokOnly ? "byok_api" : "byos_subscription";
            const desktopBillingMode = isByokOnly ? "byok" : "byos_local";
            optimisticId = `local-${Date.now()}`;
            const localMsgId = optimisticId;
            setActiveChat((prev) =>
              prev && prev.id === target.id
                ? {
                    ...prev,
                    status: "running",
                    messages: [
                      ...prev.messages,
                      {
                        id: localMsgId,
                        role: "user",
                        content: text,
                        status: "done",
                        created_at: new Date().toISOString(),
                      },
                    ],
                  }
                : prev,
            );

            const sendRes = await api.sendConversationMessage(target.id, {
              content: text,
              mode: taskMode,
              model_alias: effectiveModelAlias,
              engine: engineId,
              execution_locality: "desktop_local",
              billing_mode: billingMode,
              work_dir: selectedWorkDir || undefined,
              compute_node_slug: desktopNodeSlug || undefined,
            });

            const runId = sendRes?.run?.id || `local-run-${Date.now()}`;
            const leaseEpoch =
              typeof sendRes?.run?.runner_meta?.lease_epoch === "number"
                ? sendRes.run.runner_meta.lease_epoch
                : 1;
            const externalMessageId = `local-msg-${runId}`;
            const localRun: ActiveLocalRunState = {
              runId,
              conversationId: target.id,
              engine: engineId,
              billingMode,
              leaseEpoch,
              externalMessageId,
              contentMd: "",
              thinking: "",
              toolCalls: [],
              lastCheckpointAt: Date.now(),
              lastCheckpointLen: 0,
              settled: false,
            };
            activeLocalRunRef.current = localRun;

            setActiveChat((prev) =>
              prev && prev.id === target.id
                ? {
                    ...prev,
                    status: "running",
                    messages: [
                      ...prev.messages,
                      {
                        id: externalMessageId,
                        role: "assistant",
                        content: "",
                        status: "streaming",
                        created_at: new Date().toISOString(),
                      },
                    ],
                  }
                : prev,
            );

            if (!bridge || typeof bridge.startLocalRun !== "function") {
              localRun.settled = true;
              activeLocalRunRef.current = null;
              throw new Error("Desktop local runner bridge unavailable");
            }
            try {
              const started = await bridge.startLocalRun({
                runId,
                conversationId: target.id,
                engine: engineId,
                prompt: text,
                cwd: selectedWorkDir || undefined,
                billingMode: desktopBillingMode,
                leaseEpoch,
                externalMessageId,
              });
              if (started?.externalSessionId) {
                localRun.externalSessionId = started.externalSessionId;
              }
            } catch (startErr) {
              localRun.settled = true;
              if (activeLocalRunRef.current?.runId === runId) {
                activeLocalRunRef.current = null;
              }
              const errMsg = formatHumanError(startErr, t, "hub.sendFailed").message;
              void flushLocalRunSync(localRun, "final", "failed", errMsg);
              throw startErr;
            }
          }
        } else if (target.backend === "conversations") {
          optimisticId = `local-${Date.now()}`;
          const localMsgId = optimisticId;
          setActiveChat((prev) =>
            prev && prev.id === target.id
              ? {
                  ...prev,
                  status: "running",
                  messages: [
                    ...prev.messages,
                    {
                      id: localMsgId,
                      role: "user",
                      content: text,
                      status: "done",
                      created_at: new Date().toISOString(),
                    },
                  ],
                }
              : prev,
          );

          const prevSeq = target.lastSeq ?? 0;
          const sendRes = await api.sendConversationMessage(target.id, {
            content: text,
            mode: taskMode,
            model_alias: effectiveModelAlias,
            agent_profile_id: effectiveAgentProfileId,
            approval_mode: approvalMode,
            temperature: effectiveTemperature,
            reasoning_effort: effectiveReasoningEffort,
            streaming_behavior: target.status === "running" ? "steer" : undefined,
          });
          const runManifest = sendRes?.run?.context_manifest;

          const refreshed = await api.listConversationMessages(target.id, prevSeq);
          const normalized = refreshed.map(normalizeConversationMessage);
          setActiveChat((prev) => {
            if (!prev || prev.id !== target.id) return prev;
            const maxSeq = normalized.reduce((acc, m) => Math.max(acc, m.seq ?? 0), prev.lastSeq);
            const lastNormalized = normalized[normalized.length - 1];
            const runStatus = (sendRes?.run?.status ?? sendRes?.status ?? "").toLowerCase();
            const alreadySettled =
              runStatus === "completed" ||
              runStatus === "done" ||
              runStatus === "idle" ||
              runStatus === "failed" ||
              runStatus === "aborted" ||
              (lastNormalized?.role === "assistant" &&
                lastNormalized.status !== "streaming" &&
                lastNormalized.content.trim().length > 0);
            const inFlightAssistant = alreadySettled
              ? undefined
              : prev.messages.find((m) => m.role === "assistant" && m.status === "streaming");
            let merged = prev.messages;
            if (normalized.length > 0) {
              const out = prev.messages.filter((m) => m.id !== localMsgId);
              const byId = new Map<string, number>();
              const bySeq = new Map<number, number>();
              out.forEach((m, i) => {
                byId.set(m.id, i);
                if (typeof m.seq === "number" && m.seq > 0) bySeq.set(m.seq, i);
              });
              for (const m of normalized) {
                const idx =
                  byId.get(m.id) ??
                  (typeof m.seq === "number" && m.seq > 0 ? bySeq.get(m.seq) : undefined);
                if (idx !== undefined) {
                  out[idx] = m;
                } else {
                  const nextIdx = out.length;
                  out.push(m);
                  byId.set(m.id, nextIdx);
                  if (typeof m.seq === "number" && m.seq > 0) bySeq.set(m.seq, nextIdx);
                }
              }
              merged =
                inFlightAssistant && !out.some((m) => m.id === inFlightAssistant.id)
                  ? [...out, inFlightAssistant]
                  : out;
            }
            if (runManifest && merged.length > 0) {
              merged = merged.map((m, idx) =>
                idx === merged.length - 1 && m.role === "assistant" && !m.contextManifest
                  ? { ...m, contextManifest: runManifest }
                  : m,
              );
            }
            return {
              ...prev,
              status: alreadySettled ? (runStatus === "failed" ? "error" : "idle") : prev.status,
              lastSeq: maxSeq,
              latestManifest: runManifest ?? prev.latestManifest,
              messages: merged,
            };
          });
        } else {
          const updated = await api.sendMessage(
            target.id,
            text,
            target.status === "running" ? "steer" : undefined,
          );
          setActiveChat(sessionToActiveChat(updated));
        }

        void loadChatList();
      } catch (err) {
        if (!overrideText) {
          setPrompt((prev) => (prev.trim() ? prev : text));
        }
        if (targetChatId) {
          setActiveChat((prev) =>
            prev && prev.id === targetChatId
              ? {
                  ...prev,
                  status: "error",
                  messages: optimisticId
                    ? prev.messages.filter((m) => m.id !== optimisticId)
                    : prev.messages,
                }
              : prev,
          );
        }
        setError(formatHumanError(err, t, "hub.sendFailed").message);
        setRetryIntent({ kind: "submit", text });
      } finally {
        setSubmitting(false);
      }
    },
    [
      activeChat,
      activeModelValue,
      activeProjectId,
      approvalMode,
      attachEventStream,
      backendKind,
      composerAttachments,
      desktopHarnesses,
      desktopNodeSlug,
      disabledContextIds,
      execTarget,
      flushLocalRunSync,
      inDesktop,
      isMultiAiRoomTurn,
      loadChatList,
      modelExplicitlySelected,
      modelParams.reasoning,
      modelParams.temperature,
      onActiveConversationChange,
      prompt,
      roomMode,
      selectedAgentProfileId,
      selectedAgentSlugs,
      selectedMentions,
      selectedSpaceId,
      selectedSpaceSlug,
      selectedWorkDir,
      submitting,
      t,
      taskMode,
    ],
  );

  const handleAbort = useCallback(async () => {
    if (!activeChat) return;
    try {
      const localRun = activeLocalRunRef.current;
      if (localRun && !localRun.settled && localRun.conversationId === activeChat.id) {
        localRun.settled = true;
        activeLocalRunRef.current = null;
        setPendingLocalPermission((prev) => (prev?.runId === localRun.runId ? null : prev));
        const bridge = getDesktopBridge();
        if (bridge && typeof bridge.cancelLocalRun === "function") {
          await bridge.cancelLocalRun(localRun.runId);
        }
        setActiveChat((prev) =>
          prev && prev.id === activeChat.id
            ? {
                ...prev,
                status: "aborted",
                messages: prev.messages.map((m) =>
                  m.id === localRun.externalMessageId ? { ...m, status: "aborted" } : m,
                ),
              }
            : prev,
        );
        if (!mainOwnsLocalSync) {
          void flushLocalRunSync(localRun, "final", "aborted");
        }
        toneToast.info(t("hub.abortedToast"));
        return;
      }
      if (activeChat.backend === "conversations" && (activeChat.isRoom || isMultiAiRoomTurn)) {
        await api.stopRoomTurn(activeChat.id);
        setActiveChat((prev) =>
          prev && prev.id === activeChat.id ? { ...prev, status: "aborted" } : prev,
        );
        toneToast.info(t("hub.room.stoppedToast"));
      } else if (activeChat.backend === "conversations") {
        await api.abortConversation(activeChat.id);
        toneToast.info(t("hub.abortedToast"));
      } else {
        await api.abortSession(activeChat.id);
        toneToast.info(t("hub.abortedToast"));
      }
    } catch (err) {
      setError(formatHumanError(err, t, "hub.abortFailed").message);
    }
  }, [activeChat, flushLocalRunSync, isMultiAiRoomTurn, mainOwnsLocalSync, t]);

  const handleRegenerateFromIndex = useCallback(
    (assistantIdx: number) => {
      if (!activeChat || submitting) return;
      for (let i = assistantIdx - 1; i >= 0; i -= 1) {
        const m = activeChat.messages[i];
        if (m.role === "user" && m.content.trim()) {
          void handleSubmit(m.content);
          return;
        }
      }
    },
    [activeChat, handleSubmit, submitting],
  );

  const handleEditUserMessage = useCallback((content: string) => {
    setPrompt(content);
    window.requestAnimationFrame(() => {
      const ta = composerWrapperRef.current?.querySelector("textarea");
      if (ta) {
        ta.focus();
        const len = ta.value.length;
        ta.setSelectionRange(len, len);
      }
    });
  }, []);

  const isRunning = activeChat?.status === "running";

  const handleStartNewChat = useCallback(() => {
    hubStreamingStore.reset();
    streamingTailPlaceholderChatRef.current = null;
    setActiveChat(null);
    setActiveProjectId(null);
    setMobileInboxOpen(false);
    setMobileStage("chat");
    setThreadSearchOpen(false);
    setThreadSearchQuery("");
    setInspectorTarget(null);
    setContextTrayOpen(false);
    setDisabledContextIds(new Set());
    onActiveConversationChange?.(null);
    closeStreamRef.current?.();
    setStreamState("open");
  }, [onActiveConversationChange]);

  const handleTogglePin = useCallback(
    async (item: ChatListItem) => {
      if (item.backend !== "conversations") return;
      const nextPinned = !item.pinned;
      setChatList((prev) => prev.map((c) => (c.id === item.id ? { ...c, pinned: nextPinned } : c)));
      setActiveChat((prev) =>
        prev && prev.id === item.id ? { ...prev, pinned: nextPinned } : prev,
      );
      try {
        await api.updateConversation(item.id, { pinned: nextPinned });
        toneToast.success(nextPinned ? t("hub.pin.pinnedToast") : t("hub.pin.unpinnedToast"));
      } catch (err) {
        setChatList((prev) =>
          prev.map((c) => (c.id === item.id ? { ...c, pinned: !nextPinned } : c)),
        );
        setActiveChat((prev) =>
          prev && prev.id === item.id ? { ...prev, pinned: !nextPinned } : prev,
        );
        toneToast.error(formatHumanError(err, t, "hub.loadConvFailed").message);
      }
    },
    [t],
  );

  const handleCompactContext = useCallback(async () => {
    if (!activeChat || activeChat.backend !== "conversations" || compacting) return;
    setCompacting(true);
    try {
      const res = await api.compactConversation(activeChat.id);
      if (res.compacted) {
        toneToast.success(
          t("hub.compact.successToast", {
            before: res.estimated_tokens_before,
            after: res.estimated_tokens_after,
          }),
        );
      } else {
        toneToast.info(t("hub.compact.noopToast"));
      }
    } catch (err) {
      toneToast.error(formatHumanError(err, t, "hub.compact.failedToast").message);
    } finally {
      setCompacting(false);
    }
  }, [activeChat, compacting, t]);

  const handleExportMarkdown = useCallback(() => {
    if (!activeChat || activeChat.messages.length === 0) return;
    downloadConversationMarkdown(activeChat, toneLocale);
    toneToast.success(t("hub.export.successToast"));
  }, [activeChat, t, toneLocale]);

  const handlePreviewExport = useCallback(() => {
    if (!activeChat || activeChat.messages.length === 0) return;
    const markdown = formatConversationToMarkdown(activeChat, toneLocale);
    setInspectorTarget({
      kind: "export",
      title: activeChat.title || (toneLocale === "zh" ? "对话导出" : "Conversation Export"),
      filename: buildExportFilename(activeChat),
      markdown,
    });
  }, [activeChat, toneLocale]);

  const handleApprovalModeChange = useCallback(
    (nextMode: AgentApprovalMode) => {
      setApprovalMode(nextMode);
      if (activeChat && activeChat.backend === "conversations") {
        void api
          .updateConversation(activeChat.id, { policy: { approval_mode: nextMode } })
          .catch(() => {});
      }
    },
    [activeChat],
  );

  const handleEmployeeChange = useCallback(
    (nextId: string) => {
      const resolvedId = nextId === "__default__" ? "" : nextId;
      setSelectedAgentProfileId(resolvedId);
      const prof = agentProfiles.find((p) => p.id === resolvedId);
      if (prof) {
        if (prof.model_alias && !modelExplicitlySelected) {
          setSelectedModel(prof.model_alias);
        }
        const rawPol = prof.default_policy?.approval_mode;
        if (rawPol === "auto" || rawPol === "confirm_write" || rawPol === "confirm_all") {
          setApprovalMode(rawPol);
        }
      }
    },
    [agentProfiles, modelExplicitlySelected],
  );

  const handleOpenSource = useCallback(
    (source: ToneCitationSource) => {
      setInspectorTarget({
        kind: "source",
        source,
        spaceSlug: activeChat?.spaceSlug || selectedSpaceSlug,
      });
    },
    [activeChat?.spaceSlug, selectedSpaceSlug],
  );

  const handleOpenArtifact = useCallback((payload: MarkdownArtifactOpenPayload) => {
    setInspectorTarget({ kind: "artifact", payload });
  }, []);

  const handleInspectDiff = useCallback((payload: ToolDiffInspectPayload) => {
    setInspectorTarget({ kind: "diff", payload });
  }, []);

  const handleSmartNavigateUri = useCallback<FdbNavigateHandler>(
    (uri) => {
      const parsed = parseFdbUri(uri);
      if (parsed?.kind === "file") {
        setInspectorTarget({
          kind: "source",
          spaceSlug: parsed.spaceSlug || activeChat?.spaceSlug || selectedSpaceSlug,
          source: {
            id: uri,
            index: 1,
            title: formatFdbUriLabel(uri),
            domain: `${parsed.spaceSlug || selectedSpaceSlug}/file`,
            url: uri,
            excerpt: "",
          },
        });
        return;
      }
      onNavigateUri?.(uri);
    },
    [activeChat?.spaceSlug, onNavigateUri, selectedSpaceSlug],
  );

  const handleEditLastUserMessage = useCallback(() => {
    if (!activeChat || isRunning || submitting) return;
    for (let i = activeChat.messages.length - 1; i >= 0; i -= 1) {
      const m = activeChat.messages[i];
      if (m.role === "user" && m.content.trim()) {
        handleEditUserMessage(m.content);
        return;
      }
    }
  }, [activeChat, handleEditUserMessage, isRunning, submitting]);

  // Keyboard shortcuts for AI Employee Hub (⌘⇧O new chat, Esc abort stream, ⌘. toggle inspector)
  useEffect(() => {
    const unsubscribe = tinykeys(window, {
      "$mod+Shift+O": (e) => {
        e.preventDefault();
        handleStartNewChat();
      },
      "$mod+.": (e) => {
        e.preventDefault();
        setInspectorTarget((prev) => (prev ? null : prev));
      },
      Escape: () => {
        if (
          isRunning &&
          !profileOpen &&
          !importOpen &&
          !pendingLocalPermission &&
          !deletingItem &&
          !deletingProfile &&
          !contextPickerOpen &&
          !execPickerOpen
        ) {
          void handleAbort();
        }
      },
    });
    return () => unsubscribe();
  }, [
    contextPickerOpen,
    deletingItem,
    deletingProfile,
    execPickerOpen,
    handleAbort,
    handleStartNewChat,
    importOpen,
    isRunning,
    pendingLocalPermission,
    profileOpen,
  ]);

  const tokenTelemetry = useMemo<{
    usedTokens: number;
    maxTokens: number;
    percent: number;
    breakdown: ToneTokenBreakdown;
  }>(() => {
    const manifest = activeChat?.latestManifest;
    const activeOpt = modelOptions.find((m) => m.value === activeModelValue);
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

    const messages = activeChat?.messages ?? [];
    const userChars = messages
      .filter((m) => m.role === "user")
      .reduce((sum, m) => sum + m.content.length, 0);
    const assistantChars = messages
      .filter((m) => m.role === "assistant")
      .reduce((sum, m) => sum + m.content.length + (m.thinking?.length ?? 0), 0);
    const activeFileMentions = selectedMentions.filter(
      (m) => m.kind !== "skill" && !disabledContextIds.has(`mention:${m.id}`),
    );
    const activeAttachments = composerAttachments.filter(
      (a) => !disabledContextIds.has(`att:${a.id}`),
    );

    const systemTokens =
      messages.length > 0 || activeProjectId
        ? 450 + (activeProjectId || manifest?.project_pack_injected ? 900 : 0)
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
  }, [
    activeChat,
    activeModelValue,
    activeProjectId,
    composerAttachments,
    disabledContextIds,
    modelOptions,
    selectedMentions,
  ]);

  const contextPercent = tokenTelemetry.percent;

  const contextTrayItems = useMemo<ReadonlyArray<ToneContextItem>>(() => {
    const isZh = toneLocale === "zh";
    const items: ToneContextItem[] = [];
    const manifest = activeChat?.latestManifest;

    items.push({
      id: "sys:space",
      category: "system",
      label: selectedSpace?.name ?? selectedSpaceSlug,
      detail: activeEmployeeLabel,
      tokens: 450,
      enabled: true,
      pinned: true,
      priority: "high",
    });

    if (activeProjectId || manifest?.project_pack_injected) {
      items.push({
        id: "sys:project-pack",
        category: "system",
        label: activeProjectName || (isZh ? "项目上下文包" : "Project Context Pack"),
        detail: isZh ? "自动注入" : "Auto-injected",
        tokens: 900,
        enabled: true,
        pinned: true,
        priority: "high",
      });
    }

    for (const mention of selectedMentions) {
      const id = `mention:${mention.id}`;
      items.push({
        id,
        category: mention.kind === "skill" ? "tool" : "file",
        label: mention.label,
        detail: mention.uri || (mention.kind === "skill" ? "Skill" : undefined),
        tokens: mention.kind === "skill" ? 280 : 640,
        enabled: !disabledContextIds.has(id),
        priority: "normal",
      });
    }

    for (const att of composerAttachments) {
      const id = `att:${att.id}`;
      items.push({
        id,
        category: "file",
        label: att.name,
        detail: att.size,
        tokens: 820,
        enabled: !disabledContextIds.has(id),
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

    if (activeChat && activeChat.messages.length > 0) {
      items.push({
        id: "history:thread",
        category: "history",
        label: isZh
          ? `对话历史 (${activeChat.messages.length} 条)`
          : `Thread history (${activeChat.messages.length} msgs)`,
        detail: manifest?.compacted
          ? isZh
            ? "已压缩摘要"
            : "Compacted summary"
          : isZh
            ? "按需压缩以释放窗口"
            : "Compact to reclaim window",
        tokens: Math.max(120, tokenTelemetry.breakdown.history + tokenTelemetry.breakdown.output),
        enabled: true,
        priority: activeChat.messages.length >= 8 ? "low" : "normal",
      });
    }

    return items;
  }, [
    activeChat,
    activeEmployeeLabel,
    activeProjectId,
    activeProjectName,
    composerAttachments,
    disabledContextIds,
    selectedMentions,
    selectedSpace?.name,
    selectedSpaceSlug,
    tokenTelemetry.breakdown.history,
    tokenTelemetry.breakdown.output,
    toneLocale,
  ]);

  const handleToggleContextItem = useCallback((id: string, enabled: boolean) => {
    setDisabledContextIds((prev) => {
      const next = new Set(prev);
      if (enabled) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const handleRemoveContextItem = useCallback((id: string) => {
    if (id.startsWith("mention:")) {
      const rawId = id.slice("mention:".length);
      setSelectedMentions((prev) => prev.filter((m) => m.id !== rawId));
    } else if (id.startsWith("att:")) {
      const rawId = id.slice("att:".length);
      setComposerAttachments((prev) => prev.filter((a) => a.id !== rawId));
    }
    setDisabledContextIds((prev) => {
      if (!prev.has(id)) return prev;
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
  }, []);

  const handlePruneContext = useCallback(() => {
    setSelectedMentions((prev) => prev.filter((m) => !disabledContextIds.has(`mention:${m.id}`)));
    setComposerAttachments((prev) => prev.filter((a) => !disabledContextIds.has(`att:${a.id}`)));
    setDisabledContextIds(new Set());
    if (activeChat && activeChat.backend === "conversations" && activeChat.messages.length >= 4) {
      void handleCompactContext();
    }
  }, [activeChat, disabledContextIds, handleCompactContext]);

  const threadSearchTrimmed = threadSearchQuery.trim().toLowerCase();

  const threadMessages = useMemo<ReadonlyArray<ToneChatThreadMessage>>(() => {
    if (!activeChat) return [];
    const indexedMessages = activeChat.messages
      .map((msg, idx) => ({ msg, idx }))
      .filter(({ msg }) => {
        if (!threadSearchTrimmed) return true;
        const haystack =
          `${msg.content}\n${msg.thinking ?? ""}\n${msg.sender_name ?? ""}`.toLowerCase();
        return haystack.includes(threadSearchTrimmed);
      });
    const items: ToneChatThreadMessage[] = indexedMessages.map(({ msg, idx }) => {
      const isUser = msg.role === "user";
      const isMsgStreaming = msg.status === "streaming";
      const timestamp = formatCompactTimestamp(msg.created_at, toneLocale) || undefined;

      if (isUser) {
        return {
          id: msg.id,
          role: "user",
          author: msg.sender_name,
          timestamp,
          copyText: msg.content || undefined,
          editLabel: t("hub.editResend"),
          onEdit: !isRunning && !submitting ? () => handleEditUserMessage(msg.content) : undefined,
          content: (
            <div className="tn-prose-cjk min-w-0 max-w-full whitespace-pre-wrap break-words">
              {renderUserTextWithFdbLinks(msg.content, toneLocale, handleSmartNavigateUri)}
            </div>
          ),
        };
      }

      const isErrorBubble = !isMsgStreaming && isUpstreamErrorMessage(msg);
      const resolvedErrorText = isErrorBubble
        ? msg.error || msg.content || t("hub.genFailedFallback")
        : undefined;
      const effectiveBodyText = isErrorBubble ? "" : msg.content;

      const hasThinking = Boolean(msg.thinking);
      const hasTools = Boolean(msg.tool_calls && msg.tool_calls.length > 0);
      const metaNode =
        (!isMsgStreaming && hasThinking) || hasTools ? (
          <AssistantMessageMeta
            thinking={isMsgStreaming ? undefined : msg.thinking}
            thinkingDurationSec={msg.thinkingDurationSec}
            hasContent={Boolean(msg.content)}
            isStreaming={isMsgStreaming}
            toolCalls={msg.tool_calls}
            locale={toneLocale}
            onInspectDiff={handleInspectDiff}
          />
        ) : undefined;

      const canSaveToKb =
        activeChat.backend === "conversations" &&
        !isMsgStreaming &&
        !isErrorBubble &&
        Boolean(effectiveBodyText);
      const savingThisToKb = Boolean(msg.seq && promotingTarget === `seq:${msg.seq}`);

      const waitingText = hasTools
        ? t("hub.waitingTools")
        : hasThinking
          ? t("hub.thinking")
          : t("hub.waitingFirstToken");

      return {
        id: msg.id,
        role: "assistant",
        author: msg.sender_name,
        timestamp,
        meta: metaNode,
        content: isErrorBubble ? null : isMsgStreaming ? (
          <HubStreamingTail
            chatId={activeChat.id}
            messageId={msg.id}
            baseContent={effectiveBodyText}
            baseThinking={msg.thinking}
            baseThinkingDurationSec={msg.thinkingDurationSec}
            waitingText={waitingText}
            locale={toneLocale}
          />
        ) : (
          <AssistantMessageBody
            content={effectiveBodyText}
            citations={msg.citations}
            approval={msg.approval}
            contextManifest={msg.contextManifest}
            isStreaming={isMsgStreaming}
            waitingText={waitingText}
            fallbackDomain={t("hub.citation.spaceRef")}
            approvalFallbackTitle={t("hub.approval.title")}
            openCenterLabel={t("hub.approval.openCenter")}
            approvedToast={t("hub.approval.approvedToast")}
            rejectedToast={t("hub.approval.rejectedToast")}
            failFallback={t("hub.sendFailed")}
            locale={toneLocale}
            onNavigateUri={handleSmartNavigateUri}
            onOpenSource={handleOpenSource}
            onOpenArtifact={handleOpenArtifact}
          />
        ),
        copyText: isErrorBubble ? undefined : effectiveBodyText || undefined,
        streaming: isMsgStreaming,
        status: isErrorBubble ? "error" : msg.status === "aborted" ? "aborted" : "normal",
        error: resolvedErrorText,
        showFeedback: !isErrorBubble,
        onRegenerate: !isMsgStreaming ? () => handleRegenerateFromIndex(idx) : undefined,
        actions: canSaveToKb ? (
          <ToneButton
            variant="ghost"
            size="xs"
            loading={savingThisToKb}
            onClick={() => void handlePromoteToKB(msg.seq)}
          >
            <BookmarkPlus
              className="h-3.5 w-3.5"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
            {t("hub.saveToKb")}
          </ToneButton>
        ) : undefined,
      };
    });

    const lastMsg = activeChat.messages[activeChat.messages.length - 1];
    if (isRunning && lastMsg?.role === "user" && !threadSearchTrimmed) {
      items.push({
        id: "__pending-first-token__",
        role: "assistant",
        streaming: true,
        content: <ToneThinkingShimmer text={t("hub.waitingFirstToken")} />,
      });
    }

    return items;
  }, [
    activeChat,
    handleEditUserMessage,
    handleInspectDiff,
    handleOpenArtifact,
    handleOpenSource,
    handlePromoteToKB,
    handleRegenerateFromIndex,
    handleSmartNavigateUri,
    isRunning,
    promotingTarget,
    submitting,
    t,
    threadSearchTrimmed,
    toneLocale,
  ]);

  const handleExecuteRetry = useCallback(() => {
    if (!retryIntent) return;
    if (retryIntent.kind === "list") {
      setError(null);
      setRetryIntent(null);
      void loadChatList();
    } else if (retryIntent.kind === "select") {
      void selectExistingChat(retryIntent.item);
    } else if (retryIntent.kind === "submit") {
      void handleSubmit(retryIntent.text);
    } else if (retryIntent.kind === "promote") {
      void handlePromoteToKB(retryIntent.seq);
    } else if (retryIntent.kind === "deleteConv") {
      setDeletingItem(retryIntent.item);
    } else {
      setDeletingProfile(retryIntent.profile);
    }
  }, [handlePromoteToKB, handleSubmit, loadChatList, retryIntent, selectExistingChat]);

  function renderStatusLabel(status: string): string {
    const key = getStatusTranslationKey(status);
    return key ? t(key) : status;
  }

  const retryLabel = t("hub.retry");
  const hasInboxFilter = inboxQuery.trim().length > 0 || inboxFilter !== "all";
  const activeRoomModeLabel =
    roomModeOptions.find((opt) => opt.value === roomMode)?.label ??
    t("hub.room.mode.parallel_synthesis");

  const roomAccordionItems: ReadonlyArray<ToneAccordionItem> = [
    {
      id: "multi-ai-room",
      icon: (
        <Users
          aria-hidden="true"
          className="h-3.5 w-3.5"
          strokeWidth={TONE_ICON_STROKE}
          absoluteStrokeWidth
        />
      ),
      title: (
        <span className="flex flex-wrap items-center gap-2">
          <span>{t("hub.room.toggle")}</span>
          <span className="text-[length:var(--tone-text-xs)] font-normal text-[var(--tone-ink-muted)]">
            · {activeRoomModeLabel}
          </span>
        </span>
      ),
      meta:
        selectedAgentSlugs.length > 0 ? (
          <ToneBadge tone="ai" className="tone-tabular">
            {selectedAgentSlugs.length}
          </ToneBadge>
        ) : undefined,
      content: (
        <div className="space-y-2.5 pt-1">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-secondary)]">
                {t("hub.room.modeLabel")}
              </span>
              <ToneSegmentedControl
                aria-label={t("hub.room.modeLabel")}
                size="sm"
                options={roomModeOptions}
                value={roomMode}
                onChange={setRoomMode}
              />
            </div>
            <div className="flex items-center gap-1.5">
              {selectedAgentSlugs.length > 0 && (
                <ToneButton variant="ghost" size="xs" onClick={() => setSelectedAgentSlugs([])}>
                  {t("hub.room.removeAll")}
                </ToneButton>
              )}
              <ToneButton
                variant="secondary"
                size="xs"
                onClick={() => {
                  setEditingProfileId(null);
                  setProfSlug("");
                  setProfName("");
                  setProfKind("internal");
                  setProfEngine("__default__");
                  setProfModelAlias(activeModelValue || "default");
                  setProfPersona("");
                  setProfSkillSlugs([]);
                  setProfAllowedTools([]);
                  setProfApprovalMode("confirm_write");
                  setProfMaxTurns("6");
                  setProfileError(null);
                  setProfileOpen(true);
                }}
              >
                <Plus
                  aria-hidden="true"
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                {t("hub.room.addProfile")}
              </ToneButton>
            </div>
          </div>

          {agentProfiles.length === 0 ? (
            <div className="text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
              {t("hub.room.noProfiles")}
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-1.5">
              {agentProfiles.map((prof) => {
                const active = selectedAgentSlugs.includes(prof.slug);
                return (
                  <div
                    key={prof.id}
                    className="group inline-flex items-center gap-0.5 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-surface)] p-0.5"
                  >
                    <ToneButton
                      variant={active ? "secondary" : "ghost"}
                      size="xs"
                      aria-pressed={active}
                      aria-label={
                        active
                          ? t("hub.room.removeFromRoom", { name: prof.name })
                          : t("hub.room.addToRoom", { name: prof.name })
                      }
                      onClick={() => toggleAgentMention(prof.slug)}
                      className={toneCn(
                        active &&
                          "border-[var(--tone-accent)] bg-[var(--tone-bg-selected)] text-[var(--tone-ink)]",
                      )}
                    >
                      {active ? (
                        <Check
                          aria-hidden="true"
                          className="h-3 w-3 shrink-0 text-[var(--tone-accent-ink)]"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                      ) : (
                        <Bot
                          aria-hidden="true"
                          className="h-3.5 w-3.5 shrink-0"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                      )}
                      <span>@{prof.name}</span>
                    </ToneButton>
                    <ToneButton
                      variant="ghost"
                      size="icon-sm"
                      onClick={() => openEditProfileDialog(prof)}
                      aria-label={`${t("hub.room.editProfile")}: ${prof.name}`}
                      className="tone-hover-reveal tone-touch-target h-6 w-6"
                    >
                      <Pencil
                        aria-hidden="true"
                        className="h-3 w-3"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                    </ToneButton>
                    <ToneButton
                      variant="ghost"
                      size="icon-sm"
                      onClick={() => setDeletingProfile(prof)}
                      aria-label={`${t("hub.room.deleteProfile")}: ${prof.name}`}
                      className="tone-hover-reveal tone-touch-target h-6 w-6 hover:bg-[var(--tone-danger-soft)] hover:text-[var(--tone-danger-ink)]"
                    >
                      <Trash2
                        aria-hidden="true"
                        className="h-3 w-3"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                    </ToneButton>
                  </div>
                );
              })}
            </div>
          )}

          {selectedAgentSlugs.length > 0 && (
            <Suspense fallback={<ToneSkeleton variant="text" lines={4} />}>
              <LazyAgentRoomWorkbench
                roomMode={roomMode}
                agentProfiles={agentProfiles}
                selectedAgentSlugs={selectedAgentSlugs}
                messages={activeChat?.messages ?? []}
                isRunning={Boolean(isRunning)}
                locale={toneLocale}
              />
            </Suspense>
          )}
        </div>
      ),
    },
  ];

  const renderInboxContent = (showHeaderBar: boolean, hideTitle = false) => (
    <>
      {showHeaderBar && (
        <div
          className={toneCn(
            "flex items-center gap-2 border-b border-[var(--tone-border-subtle)] px-3 py-2.5",
            hideTitle ? "justify-end" : "justify-between",
          )}
        >
          {!hideTitle && (
            <span className="truncate text-[length:var(--tone-text-caption)] font-medium text-[var(--tone-ink)]">
              {t("hub.recentTasks")}
            </span>
          )}
          <div className="flex shrink-0 items-center gap-1">
            <ToneButton
              variant="ghost"
              size="icon-sm"
              className="tone-touch-target"
              onClick={() => {
                setMobileInboxOpen(false);
                setImportError(null);
                setImportOpen(true);
              }}
              aria-label={t("hub.inbox.importBtn")}
            >
              <Upload
                aria-hidden="true"
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
            </ToneButton>
            <ToneButton
              variant="secondary"
              size="xs"
              className="tone-touch-target min-h-10 md:min-h-0"
              onClick={handleStartNewChat}
            >
              <Plus
                aria-hidden="true"
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              {t("hub.newConversation")}
            </ToneButton>
          </div>
        </div>
      )}

      <div className="space-y-2 border-b border-[var(--tone-border-subtle)] px-3 py-2.5">
        <div className="md:hidden">
          <ToneSelect
            size="sm"
            value={selectedSpaceSlug}
            onValueChange={(val) => {
              onSelectSpace(val);
              setActiveChat(null);
              setActiveProjectId(null);
              onActiveConversationChange?.(null);
              closeStreamRef.current?.();
              setStreamState("open");
            }}
            options={spaceOptions}
            placeholder={t("hub.selectSpace")}
            aria-label={t("hub.selectSpace")}
            disabled={spaceOptions.length === 0}
          />
        </div>
        <ToneInput
          size="sm"
          clearable
          value={inboxQuery}
          onChange={(e) => setInboxQuery(e.target.value)}
          onClear={() => setInboxQuery("")}
          onKeyDown={(e) => {
            if (isImeComposing(e)) return;
            if (e.key === "Escape" && inboxQuery) {
              e.preventDefault();
              setInboxQuery("");
            }
          }}
          placeholder={t("hub.searchInbox")}
          aria-label={t("hub.searchInbox")}
          leadingIcon={
            <Search
              aria-hidden="true"
              className="h-3.5 w-3.5"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
          }
        />
        <ToneSegmentedControl
          aria-label={t("hub.inbox.filter.all")}
          size="sm"
          options={inboxFilterOptions}
          value={inboxFilter}
          onChange={setInboxFilter}
          className="w-full"
        />
      </div>

      <ToneScrollArea className="min-h-0 flex-1" viewportClassName="p-2 pb-4 lg:pb-2">
        {loadingList && chatList.length === 0 ? (
          <div className="space-y-2.5 p-2">
            {[0, 1, 2, 3, 4].map((idx) => (
              <ToneSkeleton key={idx} className="h-9 w-full" />
            ))}
          </div>
        ) : filteredChatList.length === 0 ? (
          <div className="px-3 pt-6 pb-4">
            <ToneEmptyState
              compact
              illustration={
                hasInboxFilter ? <SearchRadarIllustration size="sm" animated /> : "inbox"
              }
              title={hasInboxFilter ? t("hub.inbox.emptyFiltered") : t("hub.inbox.empty")}
              action={
                hasInboxFilter ? (
                  <ToneButton
                    variant="secondary"
                    size="xs"
                    onClick={() => {
                      setInboxQuery("");
                      setInboxFilter("all");
                    }}
                  >
                    {t("hub.inbox.resetFilters")}
                  </ToneButton>
                ) : undefined
              }
              className="border-0 bg-transparent"
            />
          </div>
        ) : (
          <div className="w-full min-w-0 space-y-3">
            {[
              ...(pinnedChats.length > 0
                ? [{ key: "pinned", label: t("hub.pin.pinnedGroup"), items: pinnedChats }]
                : []),
              ...(recentChats.length > 0
                ? [
                    {
                      key: "recent",
                      label: pinnedChats.length > 0 ? t("hub.pin.recentGroup") : "",
                      items: recentChats,
                    },
                  ]
                : []),
            ].map((group) => (
              <div key={group.key} className="w-full min-w-0 space-y-0.5">
                {group.label && (
                  <div className="px-2.5 pt-1 pb-0.5 text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-faint)]">
                    {group.label}
                  </div>
                )}
                {group.items.map((item) => {
                  const selected = activeChat?.id === item.id;
                  const isRenaming = renamingId === item.id;
                  const timeLabel = formatCompactTimestamp(item.updatedAt, toneLocale);
                  const showStatusBadge =
                    item.status === "running" ||
                    item.status === "waiting_approval" ||
                    item.status === "error" ||
                    item.status === "failed";

                  if (isRenaming) {
                    return (
                      <div
                        key={item.id}
                        className="flex items-center gap-1 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-surface)] px-2 py-1.5"
                      >
                        <div className="min-w-0 flex-1">
                          <ToneInput
                            size="sm"
                            value={renameDraft}
                            autoFocus
                            aria-label={t("hub.renamePlaceholder")}
                            onChange={(e) => setRenameDraft(e.target.value)}
                            onBlur={() => {
                              if (renameSkipBlurRef.current) {
                                renameSkipBlurRef.current = false;
                                return;
                              }
                              void handleCommitSidebarRename(item);
                            }}
                            onKeyDown={(e) => {
                              if (isImeComposing(e)) return;
                              if (e.key === "Enter") {
                                e.preventDefault();
                                renameSkipBlurRef.current = true;
                                void handleCommitSidebarRename(item);
                              } else if (e.key === "Escape") {
                                e.preventDefault();
                                renameSkipBlurRef.current = true;
                                setRenamingId(null);
                              }
                            }}
                          />
                        </div>
                        <ToneButton
                          variant="ghost"
                          size="icon-sm"
                          className="tone-touch-target"
                          aria-label={t("common.cancel")}
                          onMouseDown={() => {
                            renameSkipBlurRef.current = true;
                          }}
                          onClick={() => setRenamingId(null)}
                        >
                          <X
                            aria-hidden="true"
                            className="h-3.5 w-3.5"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        </ToneButton>
                        <ToneButton
                          variant="ghost"
                          size="icon-sm"
                          className="tone-touch-target"
                          aria-label={t("common.save")}
                          onMouseDown={() => {
                            renameSkipBlurRef.current = true;
                          }}
                          onClick={() => void handleCommitSidebarRename(item)}
                        >
                          <Check
                            aria-hidden="true"
                            className="h-3.5 w-3.5"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        </ToneButton>
                      </div>
                    );
                  }

                  return (
                    <div
                      key={item.id}
                      className={toneCn(
                        "group relative flex w-full min-w-0 max-w-full items-center gap-1 overflow-hidden rounded-[var(--tone-radius-md)] transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)]",
                        selected
                          ? "bg-[var(--tone-bg-surface)] text-[var(--tone-ink)] shadow-[var(--tone-shadow-xs)]"
                          : "hover:bg-[var(--tone-bg-hover)]",
                      )}
                    >
                      <ToneButton
                        variant="ghost"
                        size="sm"
                        aria-pressed={selected}
                        onClick={() => void selectExistingChat(item)}
                        className="tone-pressable h-auto min-h-11 min-w-0 flex-1 justify-between gap-2 px-2.5 py-2 text-left font-normal hover:bg-transparent md:min-h-0"
                      >
                        <span className="flex min-w-0 flex-1 items-center gap-1.5">
                          {item.status === "running" ? (
                            <ToneSpinner
                              size="xs"
                              role="presentation"
                              aria-hidden="true"
                              className="shrink-0"
                            />
                          ) : item.pinned ? (
                            <Pin
                              className="h-3 w-3 shrink-0 text-[var(--tone-accent)]"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                              aria-hidden="true"
                            />
                          ) : item.isRoom ? (
                            <Users
                              className="h-3.5 w-3.5 shrink-0 text-[var(--tone-accent)]"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                              aria-hidden="true"
                            />
                          ) : item.sourceKind === "channel" ? (
                            item.sourceDriver && hasBuiltinLogo(item.sourceDriver) ? (
                              <ChannelLogo
                                channel={item.sourceDriver}
                                size={14}
                                variant="duotone"
                                className="shrink-0"
                              />
                            ) : (
                              <Globe
                                className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
                                strokeWidth={TONE_ICON_STROKE}
                                absoluteStrokeWidth
                                aria-hidden="true"
                              />
                            )
                          ) : item.sourceKind === "import" ? (
                            <Upload
                              className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                              aria-hidden="true"
                            />
                          ) : null}
                          <span className="min-w-0 flex-1 truncate text-[length:var(--tone-text-caption)] font-medium text-[var(--tone-ink)]">
                            {item.title}
                          </span>
                        </span>

                        <span className="flex shrink-0 items-center gap-1.5">
                          {showStatusBadge && (
                            <ToneBadge tone={getSessionStatusTone(item.status)}>
                              {renderStatusLabel(item.status)}
                            </ToneBadge>
                          )}
                          {timeLabel && (
                            <span className="tone-tabular shrink-0 whitespace-nowrap text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                              {timeLabel}
                            </span>
                          )}
                        </span>
                      </ToneButton>

                      {item.backend === "conversations" && (
                        <div className="tone-hover-reveal flex shrink-0 items-center gap-0.5 pr-1">
                          <ToneButton
                            variant="ghost"
                            size="icon-sm"
                            className="tone-touch-target"
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleTogglePin(item);
                            }}
                            aria-label={
                              item.pinned
                                ? `${t("hub.unpin.action")}: ${item.title}`
                                : `${t("hub.pin.action")}: ${item.title}`
                            }
                          >
                            <Pin
                              aria-hidden="true"
                              className={toneCn(
                                "h-3.5 w-3.5",
                                item.pinned && "text-[var(--tone-accent)]",
                              )}
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                          </ToneButton>
                          <ToneButton
                            variant="ghost"
                            size="icon-sm"
                            className="tone-touch-target"
                            onClick={(e) => {
                              e.stopPropagation();
                              renameSkipBlurRef.current = false;
                              setRenamingId(item.id);
                              setRenameDraft(item.title);
                            }}
                            aria-label={`${t("hub.renameConversation")}: ${item.title}`}
                          >
                            <Pencil
                              aria-hidden="true"
                              className="h-3.5 w-3.5"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                          </ToneButton>
                          <ToneButton
                            variant="ghost"
                            size="icon-sm"
                            onClick={(e) => {
                              e.stopPropagation();
                              setDeletingItem(item);
                            }}
                            aria-label={`${t("hub.deleteConversation")}: ${item.title}`}
                            className="tone-touch-target hover:bg-[var(--tone-danger-soft)] hover:text-[var(--tone-danger-ink)]"
                          >
                            <Trash2
                              aria-hidden="true"
                              className="h-3.5 w-3.5"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                          </ToneButton>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
        )}
      </ToneScrollArea>
    </>
  );

  return (
    <div className="flex h-full min-h-0 min-w-0 max-w-full flex-1 flex-col gap-2.5 lg:gap-3">
      {demoMode && (
        <ToneAlert
          tone="info"
          title={toneLocale === "zh" ? "演示模式" : "Demo Mode"}
          className="flex-wrap items-start gap-y-2 sm:flex-nowrap sm:items-center"
          action={
            onOpenSettings ? (
              <ToneButton
                variant="secondary"
                size="xs"
                onClick={onOpenSettings}
                className="shrink-0 whitespace-nowrap"
              >
                <Settings
                  aria-hidden="true"
                  className="h-3.5 w-3.5 shrink-0"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                {t("hub.goToSettings")}
              </ToneButton>
            ) : undefined
          }
        >
          {t("hub.demoBanner")}
        </ToneAlert>
      )}

      {error && (
        <ToneAlert
          tone="destructive"
          title={toneLocale === "zh" ? "对话请求失败" : "Request failed"}
          dismissible
          onDismiss={() => {
            setError(null);
            setRetryIntent(null);
          }}
          action={
            retryIntent ? (
              <ToneButton variant="secondary" size="xs" onClick={handleExecuteRetry}>
                {retryLabel}
              </ToneButton>
            ) : undefined
          }
        >
          {error}
        </ToneAlert>
      )}

      {/* Flat Surface Split Workspace (Mobile full-width list <-> chat drill-down < md; Tablet drawer md..lg; Desktop split >= lg) */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-4 lg:grid lg:grid-cols-[288px_minmax(0,1fr)] xl:grid-cols-[312px_minmax(0,1fr)]">
        {/* Left Pane: Recessed Tonal Conversation Inbox (full-width on < md when mobileStage === "list"; always visible on >= lg) */}
        <aside
          className={toneCn(
            "min-h-0 min-w-0 flex-col overflow-hidden rounded-[var(--tone-radius-lg)] bg-[var(--tone-bg-subtle)]",
            mobileStage === "list" ? "flex flex-1 md:hidden lg:flex" : "hidden lg:flex",
          )}
        >
          {renderInboxContent(true)}
        </aside>

        {/* Right Pane: Open Conversation Stage + ToneChatThread + TonePromptComposer */}
        <section
          className={toneCn(
            "relative min-h-0 min-w-0 flex-1 flex-col overflow-hidden",
            mobileStage === "chat" ? "flex" : "hidden md:flex",
          )}
        >
          {/* Context Header */}
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-1.5 border-b border-[var(--tone-border)] pb-2.5 sm:gap-2.5 sm:pb-3">
            <div className="flex min-w-0 flex-1 items-center gap-1.5 sm:flex-wrap sm:gap-2.5">
              <ToneButton
                variant="ghost"
                size="sm"
                className="tone-touch-target -ml-1 min-h-11 shrink-0 gap-1 px-2 md:hidden"
                aria-label={toneLocale === "zh" ? "返回对话列表" : "Back to conversations"}
                onClick={() => setMobileStage("list")}
              >
                <ChevronLeft
                  aria-hidden="true"
                  className="h-4 w-4 shrink-0"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                <span>{toneLocale === "zh" ? "返回" : "Back"}</span>
              </ToneButton>
              <ToneButton
                variant="ghost"
                size="icon-sm"
                className="tone-touch-target hidden min-h-11 min-w-11 shrink-0 md:inline-flex lg:hidden"
                aria-label={t("hub.inbox.openList")}
                onClick={() => setMobileInboxOpen(true)}
              >
                <PanelLeft
                  aria-hidden="true"
                  className="h-4 w-4"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              </ToneButton>
              <div
                className={toneCn(
                  "min-w-0 shrink-0",
                  activeChat ? "hidden md:block" : "max-w-[55vw] sm:max-w-[220px]",
                )}
              >
                <ToneDropdownMenu
                  side="bottom"
                  align="start"
                  mobileSheet
                  mobileTitle={t("hub.selectSpace")}
                  locale={toneLocale}
                  items={[
                    {
                      type: "radio-group",
                      id: "hub-space-select",
                      label: t("hub.selectSpace"),
                      value: selectedSpaceSlug,
                      onValueChange: (val) => {
                        onSelectSpace(val);
                        setActiveChat(null);
                        setActiveProjectId(null);
                        onActiveConversationChange?.(null);
                        closeStreamRef.current?.();
                        setStreamState("open");
                      },
                      options: spaceOptions.map((opt) => ({
                        value: opt.value,
                        label: opt.label,
                      })),
                    },
                  ]}
                  trigger={
                    <ToneButton
                      variant="ghost"
                      size="sm"
                      disabled={spaceOptions.length === 0}
                      aria-label={t("hub.selectSpace")}
                      className="tone-touch-target max-w-full gap-1.5 px-2 font-medium text-[var(--tone-ink)]"
                    >
                      <Folder
                        aria-hidden="true"
                        size={14}
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                        className="shrink-0 text-[var(--tone-ink-muted)]"
                      />
                      <span className="truncate">
                        {selectedSpace?.name ?? (selectedSpaceSlug || t("hub.selectSpace"))}
                      </span>
                      <ChevronDown
                        aria-hidden="true"
                        size={12}
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                        className="shrink-0 text-[var(--tone-ink-faint)]"
                      />
                    </ToneButton>
                  }
                />
              </div>

              {activeChat && (
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <span
                    aria-hidden="true"
                    className="hidden h-3.5 w-px shrink-0 bg-[var(--tone-border)] md:inline-block"
                  />
                  {activeChat.backend === "conversations" ? (
                    <ToneInlineEdit
                      value={activeChat.title}
                      onSave={(next) =>
                        renameConversationById(activeChat.id, activeChat.title, next)
                      }
                      size="md"
                      allowEmpty={false}
                      placeholder={t("hub.renamePlaceholder")}
                      aria-label={t("hub.renameConversation")}
                      locale={toneLocale}
                      displayClassName="font-semibold"
                    />
                  ) : (
                    <span className="truncate text-[length:var(--tone-text-caption)] font-semibold text-[var(--tone-ink)]">
                      {activeChat.title}
                    </span>
                  )}
                  {(activeChat.status === "running" ||
                    activeChat.status === "waiting_approval") && (
                    <ToneBadge tone={getSessionStatusTone(activeChat.status)}>
                      {renderStatusLabel(activeChat.status)}
                    </ToneBadge>
                  )}
                  {streamState === "reconnecting" && (
                    <ToneBadge tone="warning" className="gap-1">
                      <ToneSpinner
                        size="xs"
                        role="presentation"
                        aria-hidden="true"
                        className="h-2.5 w-2.5 shrink-0"
                      />
                      <span>{t("hub.stream.reconnecting")}</span>
                    </ToneBadge>
                  )}
                </div>
              )}

              {activeProjectId ? (
                <div className="inline-flex min-w-0 items-center gap-1">
                  {onNavigateUri ? (
                    <ToneButton
                      variant="secondary"
                      size="xs"
                      onClick={() =>
                        onNavigateUri(
                          buildFdbUri({
                            spaceSlug: selectedSpaceSlug,
                            kind: "project",
                            target: activeProjectId,
                          }),
                        )
                      }
                      aria-label={`${t("hub.openProject")}: ${activeProjectName || activeProjectId}`}
                      className="max-w-[200px] gap-1"
                    >
                      <Briefcase
                        aria-hidden="true"
                        className="h-3 w-3 shrink-0"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                      <span className="truncate">
                        {activeProjectName || t("hub.projectContextBadge")}
                      </span>
                    </ToneButton>
                  ) : (
                    <ToneBadge tone="info" className="gap-1">
                      <Briefcase
                        aria-hidden="true"
                        className="h-3 w-3"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                      <span>{activeProjectName || t("hub.projectContextBadge")}</span>
                    </ToneBadge>
                  )}
                  {!activeChat && (
                    <ToneButton
                      variant="ghost"
                      size="icon-sm"
                      className="tone-touch-target"
                      onClick={() => setActiveProjectId(null)}
                      aria-label={t("hub.removeProjectContext")}
                    >
                      <X
                        aria-hidden="true"
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                    </ToneButton>
                  )}
                </div>
              ) : (
                !activeChat &&
                spaceProjects.length > 0 && (
                  <ToneDropdownMenu
                    side="bottom"
                    align="start"
                    mobileSheet
                    mobileTitle={td("projects.ext.hubSelectProject")}
                    locale={toneLocale}
                    items={[
                      {
                        type: "radio-group",
                        id: "hub-project-select",
                        label: td("projects.ext.hubSelectProject"),
                        value: activeProjectId ?? "__none__",
                        onValueChange: (val) => setActiveProjectId(val === "__none__" ? null : val),
                        options: [
                          { value: "__none__", label: td("projects.ext.hubNoProject") },
                          ...spaceProjects.map((p) => ({
                            value: p.id,
                            label: p.name,
                          })),
                        ],
                      },
                    ]}
                    trigger={
                      <ToneButton
                        variant="ghost"
                        size="sm"
                        aria-label={td("projects.ext.hubSelectProject")}
                        className="tone-touch-target max-w-[180px] gap-1 px-2 text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]"
                      >
                        <Briefcase
                          aria-hidden="true"
                          size={13}
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                          className="shrink-0 text-[var(--tone-ink-muted)]"
                        />
                        <span className="truncate">{td("projects.ext.hubNoProject")}</span>
                        <ChevronDown
                          aria-hidden="true"
                          size={12}
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                          className="shrink-0 text-[var(--tone-ink-faint)]"
                        />
                      </ToneButton>
                    }
                  />
                )
              )}
            </div>

            {activeChat && activeChat.messages.length > 0 ? (
              <ToneToolbar
                ariaLabel={t("hub.currentConversation")}
                locale={toneLocale}
                className="max-w-full shrink-0"
              >
                <ToneToolbarButton
                  active={threadSearchOpen}
                  aria-pressed={threadSearchOpen}
                  aria-label={t("hub.threadSearch.toggle")}
                  onClick={() => {
                    setThreadSearchOpen((v) => {
                      if (v) setThreadSearchQuery("");
                      return !v;
                    });
                  }}
                >
                  <Search
                    aria-hidden="true"
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                </ToneToolbarButton>
                <ToneToolbarButton aria-label={t("hub.export.btn")} onClick={handlePreviewExport}>
                  <Download
                    aria-hidden="true"
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  <span className="hidden xl:inline">{t("hub.export.btn")}</span>
                </ToneToolbarButton>
                {activeChat.backend === "conversations" && activeChat.messages.length >= 4 && (
                  <ToneToolbarButton
                    disabled={compacting || isRunning}
                    aria-label={t("hub.compact.btn")}
                    onClick={() => void handleCompactContext()}
                  >
                    {compacting ? (
                      <ToneSpinner size="xs" role="presentation" aria-hidden="true" />
                    ) : (
                      <Minimize2
                        aria-hidden="true"
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                    )}
                    <span className="hidden xl:inline">{t("hub.compact.btn")}</span>
                  </ToneToolbarButton>
                )}
                {activeChat.backend === "conversations" && (
                  <>
                    <ToneToolbarButton
                      disabled={promotingTarget === "all"}
                      aria-label={t("hub.saveLastToKb")}
                      onClick={() => void handlePromoteToKB()}
                    >
                      {promotingTarget === "all" ? (
                        <ToneSpinner size="xs" role="presentation" aria-hidden="true" />
                      ) : (
                        <BookmarkPlus
                          aria-hidden="true"
                          className="h-3.5 w-3.5"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                      )}
                      <span className="hidden sm:inline">{t("hub.saveLastToKb")}</span>
                    </ToneToolbarButton>
                    <ToneToolbarSeparator />
                  </>
                )}
                <ToneToolbarButton
                  active={roomPanelOpen}
                  aria-pressed={roomPanelOpen}
                  aria-label={t("hub.room.toggle")}
                  onClick={() => setRoomPanelOpen((prev) => !prev)}
                >
                  <Users
                    aria-hidden="true"
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  <span className="hidden sm:inline">{t("hub.room.toggle")}</span>
                  {selectedAgentSlugs.length > 0 && (
                    <ToneBadge tone="ai" className="tone-tabular">
                      {selectedAgentSlugs.length}
                    </ToneBadge>
                  )}
                </ToneToolbarButton>
              </ToneToolbar>
            ) : (
              <ToneButton
                variant={roomPanelOpen ? "secondary" : "ghost"}
                size="sm"
                aria-pressed={roomPanelOpen}
                aria-label={t("hub.room.toggle")}
                onClick={() => setRoomPanelOpen((prev) => !prev)}
                className="tone-touch-target shrink-0 gap-1.5"
              >
                <Users
                  aria-hidden="true"
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                <span className="hidden sm:inline">{t("hub.room.toggle")}</span>
                {selectedAgentSlugs.length > 0 && (
                  <ToneBadge tone="ai" className="tone-tabular">
                    {selectedAgentSlugs.length}
                  </ToneBadge>
                )}
              </ToneButton>
            )}
          </div>

          {threadSearchOpen && activeChat && (
            <div className="flex items-center gap-2 border-b border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-3 py-1.5">
              <div className="min-w-0 flex-1">
                <ToneInput
                  size="sm"
                  clearable
                  autoFocus
                  value={threadSearchQuery}
                  onChange={(e) => setThreadSearchQuery(e.target.value)}
                  onClear={() => setThreadSearchQuery("")}
                  onKeyDown={(e) => {
                    if (isImeComposing(e)) return;
                    if (e.key === "Escape") {
                      e.preventDefault();
                      setThreadSearchQuery("");
                      setThreadSearchOpen(false);
                    }
                  }}
                  placeholder={t("hub.threadSearch.placeholder")}
                  aria-label={t("hub.threadSearch.placeholder")}
                  leadingIcon={
                    <Search
                      aria-hidden="true"
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                  }
                />
              </div>
              {threadSearchTrimmed && (
                <span className="tone-tabular shrink-0 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                  {t("hub.threadSearch.matches", { count: threadMessages.length })}
                </span>
              )}
              <ToneButton
                variant="ghost"
                size="icon-sm"
                aria-label={t("common.close")}
                onClick={() => {
                  setThreadSearchQuery("");
                  setThreadSearchOpen(false);
                }}
              >
                <X className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              </ToneButton>
            </div>
          )}

          {/* Conversation Stage (+ optional right-side collapsible Inspector via ToneSplitPane on >= lg, full-width Sheet on < lg) */}
          <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
            {inspectorTarget && isDesktopWide ? (
              <Suspense
                fallback={
                  <div className="flex min-h-0 flex-1 items-center justify-center">
                    <ToneSpinner size="sm" />
                  </div>
                }
              >
                <LazyToneSplitPane
                  defaultRatio={0.6}
                  minFirstPx={320}
                  minSecondPx={260}
                  stackBelow={640}
                  storageKey="hub-inspector"
                  locale={toneLocale}
                  className="min-h-0 flex-1 rounded-none border-0 bg-transparent"
                  firstClassName="flex min-h-0 flex-col overflow-hidden"
                  secondClassName="flex min-h-0 flex-col overflow-hidden border-l border-[var(--tone-border)]"
                  first={
                    <div
                      key={activeChat?.id ?? "__new__"}
                      className="tone-view-enter flex min-h-0 flex-1 flex-col"
                    >
                      <ToneChatThread
                        threadKey={activeChat?.id ?? "__new__"}
                        messages={threadMessages}
                        streaming={Boolean(isRunning)}
                        onStop={isRunning ? () => void handleAbort() : undefined}
                        stopLabel={
                          activeChat?.isRoom || isMultiAiRoomTurn
                            ? t("hub.room.stopRoom")
                            : t("hub.stop")
                        }
                        locale={toneLocale}
                        className="min-h-0 flex-1 rounded-none border-0 bg-transparent"
                        scrollClassName="px-1 py-3 sm:px-2 lg:py-4"
                        emptyState={
                          threadSearchTrimmed ? (
                            <div className="py-12 text-center text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
                              {t("hub.threadSearch.empty")}
                            </div>
                          ) : undefined
                        }
                      />
                    </div>
                  }
                  second={
                    <div
                      key={
                        inspectorTarget.kind === "artifact"
                          ? `art:${inspectorTarget.payload.title}`
                          : inspectorTarget.kind === "diff"
                            ? `diff:${inspectorTarget.payload.filename}`
                            : inspectorTarget.kind === "export"
                              ? `exp:${inspectorTarget.filename}`
                              : `src:${inspectorTarget.source.id}`
                      }
                      className="tone-view-enter flex min-h-0 flex-1 flex-col"
                    >
                      <LazyHubInspectorPane
                        target={inspectorTarget}
                        locale={toneLocale}
                        onClose={() => setInspectorTarget(null)}
                        onNavigateUri={onNavigateUri}
                        onOpenCollab={(uri, title) =>
                          shellPluginRegistry.openResourceDrawer({
                            spaceSlug: activeChat?.spaceSlug || selectedSpaceSlug,
                            uri,
                            title,
                            onNavigateUri,
                          })
                        }
                      />
                    </div>
                  }
                />
              </Suspense>
            ) : (
              <div
                key={activeChat?.id ?? "__new__"}
                className="tone-view-enter flex min-h-0 flex-1 flex-col"
              >
                <ToneChatThread
                  threadKey={activeChat?.id ?? "__new__"}
                  messages={threadMessages}
                  streaming={Boolean(isRunning)}
                  onStop={isRunning ? () => void handleAbort() : undefined}
                  stopLabel={
                    activeChat?.isRoom || isMultiAiRoomTurn ? t("hub.room.stopRoom") : t("hub.stop")
                  }
                  locale={toneLocale}
                  className="min-h-0 flex-1 rounded-none border-0 bg-transparent"
                  scrollClassName="px-1 py-3 sm:px-2 lg:py-4"
                  emptyState={
                    threadSearchTrimmed ? (
                      <div className="py-12 text-center text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
                        {t("hub.threadSearch.empty")}
                      </div>
                    ) : (
                      <div className="mx-auto flex max-w-xl flex-col items-center justify-center py-3 lg:min-h-[280px] lg:py-8">
                        <HubWelcomeIllustration
                          size="md"
                          animated
                          className="tone-view-enter mb-3"
                        />

                        <h2 className="mb-1.5 inline-flex items-center gap-2 text-[length:var(--tone-text-base)] font-semibold tracking-[var(--tone-tracking-heading)] text-[var(--tone-ink)]">
                          <span>{selectedSpace?.name ?? t("nav.hub")}</span>
                        </h2>

                        {activeProviderBrandKey && (
                          <div className="mb-5 inline-flex items-center gap-1.5 rounded-[var(--tone-radius-pill)] bg-[var(--tone-bg-subtle)] px-2.5 py-1 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                            <ProviderLogo
                              name={activeModelOption?.provider || activeProviderBrandKey}
                              providerKey={activeProviderBrandKey}
                              size={14}
                              variant="duotone"
                            />
                            <span className="max-w-[200px] truncate font-medium text-[var(--tone-ink-secondary)]">
                              {activeModelOption?.label ?? activeModelValue}
                            </span>
                          </div>
                        )}

                        <ToneAnimatedList
                          disableLayout
                          staggerMs={28}
                          maxTotalMs={112}
                          className="grid w-full gap-2 sm:grid-cols-2"
                        >
                          {starterPrompts.map((starter, idx) => (
                            <ToneAnimatedItem key={starter} staggerIndex={idx}>
                              <ToneButton
                                variant="ghost"
                                size="md"
                                onClick={() => void handleSubmit(starter)}
                                className="tone-card-interactive tone-pressable h-auto w-full justify-start whitespace-normal rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-3.5 py-2.5 text-left text-[length:var(--tone-text-sm)] font-normal text-[var(--tone-ink-secondary)] shadow-none hover:border-[var(--tone-border-strong)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
                              >
                                {starter}
                              </ToneButton>
                            </ToneAnimatedItem>
                          ))}
                        </ToneAnimatedList>

                        {enabledSkills.length > 0 && (
                          <div className="mt-5 w-full space-y-2">
                            <div className="flex items-center gap-1.5 text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)]">
                              <Cpu
                                className="h-3.5 w-3.5"
                                strokeWidth={TONE_ICON_STROKE}
                                absoluteStrokeWidth
                                aria-hidden="true"
                              />
                              <span>{t("hub.starter.skillsHeading")}</span>
                            </div>
                            <ToneAnimatedList
                              disableLayout
                              staggerMs={28}
                              maxTotalMs={112}
                              className="grid w-full gap-2 sm:grid-cols-2"
                            >
                              {enabledSkills.slice(0, 4).map((skill, idx) => {
                                const desc =
                                  skill.description ||
                                  skill.frontmatter?.description ||
                                  skill.name ||
                                  skill.slug;
                                return (
                                  <ToneAnimatedItem key={skill.id} staggerIndex={idx}>
                                    <ToneButton
                                      variant="ghost"
                                      size="md"
                                      onClick={() => {
                                        setPrompt(
                                          t("hub.starter.skillPrompt", {
                                            slug: skill.slug,
                                            desc,
                                          }),
                                        );
                                        window.requestAnimationFrame(() => {
                                          composerWrapperRef.current
                                            ?.querySelector("textarea")
                                            ?.focus();
                                        });
                                      }}
                                      className="tone-card-interactive tone-pressable h-auto w-full flex-col items-start gap-1 whitespace-normal rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-3.5 py-2.5 text-left font-normal shadow-none hover:border-[var(--tone-border-strong)] hover:bg-[var(--tone-bg-hover)]"
                                    >
                                      <span className="flex items-center gap-1.5 text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink)]">
                                        <Cpu
                                          className="h-3.5 w-3.5 shrink-0 text-[var(--tone-accent)]"
                                          strokeWidth={TONE_ICON_STROKE}
                                          absoluteStrokeWidth
                                          aria-hidden="true"
                                        />
                                        <span className="truncate">{skill.name || skill.slug}</span>
                                      </span>
                                      <span className="line-clamp-2 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                                        {desc}
                                      </span>
                                    </ToneButton>
                                  </ToneAnimatedItem>
                                );
                              })}
                            </ToneAnimatedList>
                          </div>
                        )}
                      </div>
                    )
                  }
                />
              </div>
            )}
          </div>

          {/* Bottom Composer Dock (ToneAccordion Room + TonePopover @File + TonePromptComposer) */}
          <div className="relative z-30 min-w-0 max-w-full shrink-0 pt-2">
            <div className="mx-auto min-w-0 max-w-[740px] space-y-2">
              {/* Conditional Multi-AI Room Orchestration Panel */}
              {(roomPanelOpen || selectedAgentSlugs.length > 0) && (
                <div className="min-w-0 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] px-3">
                  <ToneAccordion
                    type="single"
                    value={roomPanelOpen ? ["multi-ai-room"] : []}
                    onValueChange={(next) => setRoomPanelOpen(next.includes("multi-ai-room"))}
                    items={roomAccordionItems}
                  />
                </div>
              )}

              {/* Integrated TonePromptComposer (unified single-card AI composer) */}
              <div ref={composerWrapperRef} className="relative z-30 min-w-0 max-w-full">
                <TonePromptComposer
                  value={prompt}
                  onChange={handlePromptChange}
                  onSubmit={() => void handleSubmit()}
                  onStop={() => void handleAbort()}
                  streaming={submitting || (Boolean(isRunning) && prompt.trim().length === 0)}
                  placeholder={t("hub.promptPlaceholder")}
                  mentions={selectedMentions}
                  onRemoveMention={(id) =>
                    setSelectedMentions((prev) => prev.filter((item) => item.id !== id))
                  }
                  attachments={composerAttachments}
                  onAddAttachment={handlePickAttachmentFiles}
                  onRemoveAttachment={(id) =>
                    setComposerAttachments((prev) => prev.filter((item) => item.id !== id))
                  }
                  onPasteFiles={(files) => void handleUploadAttachmentFiles(files)}
                  slashCommands={slashCommands}
                  onSelectSlashCommand={(cmd) => {
                    if (cmd.id === "execute" || cmd.id === "plan" || cmd.id === "deep_plan") {
                      setTaskMode(cmd.id);
                    } else if (cmd.id === "action:new") {
                      handleStartNewChat();
                    } else if (cmd.id === "action:compact") {
                      void handleCompactContext();
                    } else if (cmd.id === "action:export") {
                      handleExportMarkdown();
                    } else if (cmd.id === "action:room") {
                      setRoomPanelOpen((prev) => !prev);
                    } else if (cmd.id.startsWith("skill:")) {
                      const slug = cmd.command;
                      setSelectedMentions((prev) => {
                        if (prev.some((m) => m.id === `skill:${slug}`)) return prev;
                        return [
                          ...prev,
                          { id: `skill:${slug}`, label: `/${slug}`, kind: "skill", uri: "" },
                        ];
                      });
                    }
                  }}
                  mentionCandidates={mentionCandidates}
                  onSelectMention={(mention) => {
                    if (mention.kind === "agent" && mention.id.startsWith("agent:")) {
                      const profileId = mention.id.slice("agent:".length);
                      const prof = agentProfiles.find((p) => p.id === profileId);
                      if (prof) {
                        if (roomPanelOpen) {
                          toggleAgentMention(prof.slug);
                        } else {
                          handleEmployeeChange(prof.id);
                        }
                      }
                      return;
                    }
                    insertFileReferenceByPath(mention.id);
                  }}
                  onEditLastMessage={handleEditLastUserMessage}
                  models={isMultiAiRoomMode ? undefined : modelOptions}
                  model={isMultiAiRoomMode ? undefined : activeModelValue}
                  onModelChange={
                    isMultiAiRoomMode
                      ? undefined
                      : (val) => {
                          setSelectedModel(val);
                          setModelExplicitlySelected(true);
                        }
                  }
                  modelParams={isMultiAiRoomMode ? undefined : modelParams}
                  onModelParamsChange={isMultiAiRoomMode ? undefined : setModelParams}
                  toolbarLeading={
                    <TonePopover
                      open={contextPickerOpen}
                      onOpenChange={handleContextPickerOpenChange}
                      side="top"
                      align="start"
                      showClose
                      title={t("hub.contextPickerTitle", {
                        space: selectedSpace?.name ?? selectedSpaceSlug,
                      })}
                      locale={toneLocale}
                      className="w-80 max-w-[calc(100vw-2rem)] p-3"
                      trigger={
                        <ToneButton
                          variant={contextPickerOpen ? "secondary" : "ghost"}
                          size="icon-sm"
                          className="tone-touch-target shrink-0"
                          aria-label={t("hub.insertContext")}
                          title={t("hub.insertContext")}
                        >
                          <AtSign
                            aria-hidden="true"
                            size={14}
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        </ToneButton>
                      }
                    >
                      <div className="space-y-2">
                        <ToneInput
                          size="sm"
                          clearable
                          value={contextSearch}
                          onChange={(e) => setContextSearch(e.target.value)}
                          onClear={() => setContextSearch("")}
                          placeholder={t("hub.contextPickerSearch")}
                          aria-label={t("hub.contextPickerSearch")}
                          leadingIcon={
                            <Search
                              aria-hidden="true"
                              className="h-3.5 w-3.5"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                          }
                        />
                        <ToneScrollArea maxHeight="13rem">
                          {loadingFiles || searchingContext ? (
                            <div className="space-y-2 py-1">
                              <ToneSkeleton className="h-7 w-full" />
                              <ToneSkeleton className="h-7 w-full" />
                              <ToneSkeleton className="h-7 w-4/5" />
                            </div>
                          ) : contextSearch.trim() ? (
                            (() => {
                              const qLower = contextSearch.trim().toLowerCase();
                              const localMatches = spaceFiles
                                .filter((f) => f.rel_path.toLowerCase().includes(qLower))
                                .map((f) => ({
                                  uri: buildFdbUri({
                                    spaceSlug: selectedSpaceSlug,
                                    kind: "file",
                                    target: f.rel_path,
                                  }),
                                  label: f.rel_path,
                                  kind: "file",
                                }));
                              const merged = [...localMatches];
                              const seenUris = new Set(localMatches.map((m) => m.uri));
                              for (const hit of contextSearchHits) {
                                if (!seenUris.has(hit.uri)) {
                                  seenUris.add(hit.uri);
                                  merged.push(hit);
                                }
                              }
                              if (merged.length === 0) {
                                return (
                                  <div className="py-2 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                                    {t("hub.contextPickerEmpty")}
                                  </div>
                                );
                              }
                              return (
                                <div className="space-y-0.5">
                                  {merged.slice(0, 25).map((item) => (
                                    <ToneButton
                                      key={item.uri}
                                      variant="ghost"
                                      size="sm"
                                      onClick={() => insertResourceMention(item.uri, item.label)}
                                      className="w-full justify-start gap-2 px-2 text-left font-mono text-[length:var(--tone-text-xs)] font-normal"
                                    >
                                      <FileText
                                        aria-hidden="true"
                                        className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
                                        strokeWidth={TONE_ICON_STROKE}
                                        absoluteStrokeWidth
                                      />
                                      <span className="truncate">{item.label}</span>
                                    </ToneButton>
                                  ))}
                                </div>
                              );
                            })()
                          ) : spaceFiles.length === 0 ? (
                            <div className="py-2 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                              {t("hub.contextPickerEmpty")}
                            </div>
                          ) : (
                            <div className="space-y-0.5">
                              {spaceFiles.slice(0, 25).map((f) => (
                                <ToneButton
                                  key={f.rel_path}
                                  variant="ghost"
                                  size="sm"
                                  onClick={() => insertFileReferenceByPath(f.rel_path)}
                                  className="w-full justify-start gap-2 px-2 text-left font-mono text-[length:var(--tone-text-xs)] font-normal"
                                >
                                  <FileText
                                    aria-hidden="true"
                                    className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
                                    strokeWidth={TONE_ICON_STROKE}
                                    absoluteStrokeWidth
                                  />
                                  <span className="truncate">{f.rel_path}</span>
                                </ToneButton>
                              ))}
                            </div>
                          )}
                        </ToneScrollArea>
                      </div>
                    </TonePopover>
                  }
                  toolbarTrailing={
                    <>
                      <span
                        aria-hidden="true"
                        className="mx-0.5 hidden h-3.5 w-px bg-[var(--tone-border)] sm:inline-block"
                      />

                      <ToneDropdownMenu
                        side="top"
                        align="start"
                        mobileSheet
                        mobileTitle={t("hub.modeAria")}
                        locale={toneLocale}
                        items={[
                          {
                            type: "radio-group",
                            id: "hub-task-mode",
                            label: t("hub.modeAria"),
                            value: taskMode,
                            onValueChange: (val) => setTaskMode(val as TaskMode),
                            options: modeOptions.map((opt) => ({
                              value: opt.value,
                              label: opt.label,
                            })),
                          },
                        ]}
                        trigger={
                          <ToneButton
                            variant="ghost"
                            size="sm"
                            aria-label={t("hub.modeAria")}
                            className="tone-touch-target gap-1 px-2 text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]"
                          >
                            <span>{activeTaskModeLabel}</span>
                            <ChevronDown
                              aria-hidden="true"
                              size={12}
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                              className="text-[var(--tone-ink-faint)]"
                            />
                          </ToneButton>
                        }
                      />

                      {!isMultiAiRoomMode && (
                        <ToneDropdownMenu
                          side="top"
                          align="start"
                          mobileSheet
                          mobileTitle={t("hub.policy.aria")}
                          locale={toneLocale}
                          items={[
                            {
                              type: "radio-group",
                              id: "hub-approval-mode",
                              label: t("hub.policy.aria"),
                              value: approvalMode,
                              onValueChange: (val) =>
                                handleApprovalModeChange(val as AgentApprovalMode),
                              options: approvalModeOptions.map((opt) => ({
                                value: opt.value,
                                label: opt.label,
                              })),
                            },
                          ]}
                          trigger={
                            <ToneButton
                              variant="ghost"
                              size="sm"
                              aria-label={t("hub.policy.aria")}
                              className="tone-touch-target gap-1 px-2 text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]"
                            >
                              <ShieldCheck
                                aria-hidden="true"
                                size={13}
                                strokeWidth={TONE_ICON_STROKE}
                                absoluteStrokeWidth
                                className="text-[var(--tone-ink-muted)]"
                              />
                              <span className="truncate">{activeApprovalModeLabel}</span>
                              <ChevronDown
                                aria-hidden="true"
                                size={12}
                                strokeWidth={TONE_ICON_STROKE}
                                absoluteStrokeWidth
                                className="text-[var(--tone-ink-faint)]"
                              />
                            </ToneButton>
                          }
                        />
                      )}

                      {!isMultiAiRoomMode && agentProfiles.length > 0 && (
                        <ToneDropdownMenu
                          side="top"
                          align="start"
                          mobileSheet
                          mobileTitle={t("hub.employee.selectAria")}
                          locale={toneLocale}
                          items={[
                            {
                              type: "radio-group",
                              id: "hub-employee-profile",
                              label: t("hub.employee.selectAria"),
                              value: selectedAgentProfileId || "__default__",
                              onValueChange: handleEmployeeChange,
                              options: employeeOptions.map((opt) => ({
                                value: opt.value,
                                label: opt.label,
                              })),
                            },
                          ]}
                          trigger={
                            <ToneButton
                              variant="ghost"
                              size="sm"
                              aria-label={t("hub.employee.selectAria")}
                              className="tone-touch-target max-w-[160px] gap-1 px-2 text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]"
                            >
                              <Bot
                                aria-hidden="true"
                                size={13}
                                strokeWidth={TONE_ICON_STROKE}
                                absoluteStrokeWidth
                                className="shrink-0 text-[var(--tone-ink-muted)]"
                              />
                              <span className="truncate">{activeEmployeeLabel}</span>
                              <ChevronDown
                                aria-hidden="true"
                                size={12}
                                strokeWidth={TONE_ICON_STROKE}
                                absoluteStrokeWidth
                                className="shrink-0 text-[var(--tone-ink-faint)]"
                              />
                            </ToneButton>
                          }
                        />
                      )}

                      {inDesktop && desktopHarnesses.length > 0 && !isMultiAiRoomMode && (
                        <TonePopover
                          open={execPickerOpen}
                          onOpenChange={setExecPickerOpen}
                          side="top"
                          align="start"
                          showClose
                          title={t("hub.exec.targetAria")}
                          locale={toneLocale}
                          className="w-72 max-w-[calc(100vw-2rem)] p-2.5"
                          trigger={
                            <ToneButton
                              variant="ghost"
                              size="sm"
                              className="tone-touch-target max-w-[200px] shrink-0 gap-1 px-2 whitespace-nowrap text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]"
                              aria-label={t("hub.exec.targetAria")}
                            >
                              {execTarget === "cloud" ? (
                                <>
                                  <Cloud
                                    aria-hidden="true"
                                    size={13}
                                    strokeWidth={TONE_ICON_STROKE}
                                    absoluteStrokeWidth
                                    className="shrink-0 text-[var(--tone-ink-muted)]"
                                  />
                                  <span>{t("hub.exec.cloud")}</span>
                                </>
                              ) : (
                                <>
                                  {hasBuiltinLogo(execTarget.slice("local:".length)) ? (
                                    <EcosystemLogo
                                      tool={execTarget.slice("local:".length)}
                                      size={14}
                                      variant="duotone"
                                      className="shrink-0"
                                    />
                                  ) : (
                                    <Laptop
                                      aria-hidden="true"
                                      size={13}
                                      strokeWidth={TONE_ICON_STROKE}
                                      absoluteStrokeWidth
                                      className="shrink-0 text-[var(--tone-ink-muted)]"
                                    />
                                  )}
                                  <span className="truncate">
                                    {desktopHarnesses.find(
                                      (h) => h.id === execTarget.slice("local:".length),
                                    )?.display_name || execTarget.slice("local:".length)}
                                    {selectedWorkDir
                                      ? ` (${formatDesktopPathTail(selectedWorkDir)})`
                                      : ""}
                                  </span>
                                </>
                              )}
                              <ChevronDown
                                aria-hidden="true"
                                size={12}
                                strokeWidth={TONE_ICON_STROKE}
                                absoluteStrokeWidth
                                className="shrink-0 text-[var(--tone-ink-faint)]"
                              />
                            </ToneButton>
                          }
                        >
                          <div className="space-y-2">
                            <div className="space-y-0.5">
                              <ToneButton
                                variant={execTarget === "cloud" ? "secondary" : "ghost"}
                                size="sm"
                                onClick={() => {
                                  setExecTarget("cloud");
                                  setExecPickerOpen(false);
                                }}
                                className="w-full justify-between px-2 font-normal"
                              >
                                <span className="inline-flex items-center gap-2">
                                  <Cloud
                                    aria-hidden="true"
                                    className="h-3.5 w-3.5 text-[var(--tone-ink-muted)]"
                                    strokeWidth={TONE_ICON_STROKE}
                                    absoluteStrokeWidth
                                  />
                                  <span>{t("hub.exec.cloud")}</span>
                                </span>
                                {execTarget === "cloud" && (
                                  <Check
                                    aria-hidden="true"
                                    className="h-3.5 w-3.5 text-[var(--tone-accent)]"
                                    strokeWidth={TONE_ICON_STROKE}
                                    absoluteStrokeWidth
                                  />
                                )}
                              </ToneButton>
                              {desktopHarnesses.map((agent) => {
                                const val = `local:${agent.id}`;
                                const active = execTarget === val;
                                return (
                                  <ToneButton
                                    key={agent.id}
                                    variant={active ? "secondary" : "ghost"}
                                    size="sm"
                                    onClick={() => setExecTarget(val)}
                                    className="w-full justify-between px-2 font-normal"
                                  >
                                    <span className="inline-flex min-w-0 items-center gap-2">
                                      {hasBuiltinLogo(agent.id) ? (
                                        <EcosystemLogo
                                          tool={agent.id}
                                          size={14}
                                          variant="duotone"
                                          className="shrink-0"
                                        />
                                      ) : (
                                        <Laptop
                                          aria-hidden="true"
                                          className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
                                          strokeWidth={TONE_ICON_STROKE}
                                          absoluteStrokeWidth
                                        />
                                      )}
                                      <span className="truncate">
                                        {agent.display_name || agent.id}
                                      </span>
                                    </span>
                                    {active && (
                                      <Check
                                        aria-hidden="true"
                                        className="h-3.5 w-3.5 shrink-0 text-[var(--tone-accent)]"
                                        strokeWidth={TONE_ICON_STROKE}
                                        absoluteStrokeWidth
                                      />
                                    )}
                                  </ToneButton>
                                );
                              })}
                            </div>

                            {execTarget.startsWith("local:") && (
                              <div className="space-y-1 border-t border-[var(--tone-border-subtle)] pt-2">
                                <div className="flex items-center justify-between px-1">
                                  <span className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)]">
                                    {t("hub.exec.workDir")}
                                  </span>
                                  <ToneButton
                                    variant="ghost"
                                    size="xs"
                                    onClick={() => void handleAddDesktopWorkDir()}
                                  >
                                    <FolderPlus
                                      aria-hidden="true"
                                      className="h-3.5 w-3.5"
                                      strokeWidth={TONE_ICON_STROKE}
                                      absoluteStrokeWidth
                                    />
                                    {t("hub.exec.pickFolder")}
                                  </ToneButton>
                                </div>
                                <ToneScrollArea maxHeight="8rem" viewportClassName="space-y-0.5">
                                  {desktopAllowedRoots.map((root) => (
                                    <ToneButton
                                      key={root}
                                      variant={selectedWorkDir === root ? "secondary" : "ghost"}
                                      size="xs"
                                      onClick={() => {
                                        setSelectedWorkDir(root);
                                        setExecPickerOpen(false);
                                      }}
                                      title={root}
                                      className="w-full justify-between gap-2 px-2 font-mono font-normal"
                                    >
                                      <span className="inline-flex min-w-0 items-center gap-1.5">
                                        <Folder
                                          aria-hidden="true"
                                          className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
                                          strokeWidth={TONE_ICON_STROKE}
                                          absoluteStrokeWidth
                                        />
                                        <span className="truncate">
                                          {formatDesktopPathTail(root)}
                                        </span>
                                      </span>
                                      {selectedWorkDir === root && (
                                        <Check
                                          aria-hidden="true"
                                          className="h-3 w-3 shrink-0 text-[var(--tone-accent)]"
                                          strokeWidth={TONE_ICON_STROKE}
                                          absoluteStrokeWidth
                                        />
                                      )}
                                    </ToneButton>
                                  ))}
                                </ToneScrollArea>
                              </div>
                            )}
                          </div>
                        </TonePopover>
                      )}
                    </>
                  }
                  statusSlot={
                    <>
                      {(tokenTelemetry.usedTokens > 0 ||
                        selectedMentions.length > 0 ||
                        composerAttachments.length > 0) && (
                        <HubTokenMeterWithStream
                          chatId={activeChat?.id}
                          usedTokens={tokenTelemetry.usedTokens}
                          maxTokens={tokenTelemetry.maxTokens}
                          breakdown={tokenTelemetry.breakdown}
                          model={activeModelValue}
                          onOpenTray={() => setContextTrayOpen(true)}
                          locale={toneLocale}
                        />
                      )}
                      {inDesktop &&
                        localSyncStatus &&
                        (!localSyncStatus.conversationId ||
                          localSyncStatus.conversationId === activeChat?.id) && (
                          <ToneBadge
                            tone={
                              localSyncStatus.status === "failed"
                                ? "destructive"
                                : localSyncStatus.status === "pending_retry"
                                  ? "warning"
                                  : "neutral"
                            }
                          >
                            {localSyncStatus.status === "pending_retry"
                              ? t("hub.sync.pendingRetry")
                              : localSyncStatus.status === "failed"
                                ? t("hub.sync.failed")
                                : t("hub.sync.syncing")}
                          </ToneBadge>
                        )}
                      {isMultiAiRoomMode && (
                        <span className="hidden text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)] sm:inline">
                          {t("hub.room.modelDrivenHint")}
                        </span>
                      )}
                      {uploadingAttachment && (
                        <span className="inline-flex items-center gap-1 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                          <ToneSpinner size="xs" role="presentation" aria-hidden="true" />
                          <span>{t("hub.uploadingAttachment")}</span>
                        </span>
                      )}
                      {(isMultiAiRoomTurn || isRunning) && (
                        <span className="hidden text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)] xl:inline">
                          {isMultiAiRoomTurn ? t("hub.room.sendTurn") : t("hub.steer")}
                        </span>
                      )}
                    </>
                  }
                  contextPercent={contextPercent}
                  contextLabel={t("hub.contextPrefix")}
                  showContext={Boolean(activeChat && activeChat.messages.length > 0)}
                  locale={toneLocale}
                />
              </div>
            </div>
          </div>
        </section>
      </div>

      {/* Mobile/Tablet Inspector Sheet (< lg) */}
      <ToneSheet
        open={Boolean(inspectorTarget && !isDesktopWide)}
        onClose={() => setInspectorTarget(null)}
        side="right"
        title={
          inspectorTarget
            ? inspectorTarget.kind === "artifact"
              ? inspectorTarget.payload.title
              : inspectorTarget.kind === "diff"
                ? inspectorTarget.payload.filename
                : inspectorTarget.kind === "export"
                  ? inspectorTarget.title
                  : inspectorTarget.source.title
            : toneLocale === "zh"
              ? "速览"
              : "Inspector"
        }
        locale={toneLocale}
        className="w-full max-w-full sm:max-w-lg"
      >
        {inspectorTarget && !isDesktopWide && (
          <div className="-mx-5 -my-4 flex h-full min-h-[60dvh] flex-col">
            <Suspense
              fallback={
                <div className="flex min-h-[200px] items-center justify-center">
                  <ToneSpinner size="sm" />
                </div>
              }
            >
              <LazyHubInspectorPane
                target={inspectorTarget}
                locale={toneLocale}
                hideHeader
                onClose={() => setInspectorTarget(null)}
                onNavigateUri={onNavigateUri}
                onOpenCollab={(uri, title) =>
                  shellPluginRegistry.openResourceDrawer({
                    spaceSlug: activeChat?.spaceSlug || selectedSpaceSlug,
                    uri,
                    title,
                    onNavigateUri,
                  })
                }
              />
            </Suspense>
          </div>
        )}
      </ToneSheet>

      {/* Tablet Conversation Inbox Drawer (md..lg) */}
      <ToneSheet
        open={mobileInboxOpen}
        onClose={() => setMobileInboxOpen(false)}
        side="left"
        title={t("hub.recentTasks")}
        locale={toneLocale}
        className="max-w-xs"
      >
        <div className="-mx-5 -my-4 flex h-full min-h-[60vh] flex-col">
          {renderInboxContent(true, true)}
        </div>
      </ToneSheet>

      {/* Delete Conversation Confirm (Irreversible with clear consequence) */}
      <ToneConfirmDialog
        open={Boolean(deletingItem)}
        onClose={() => {
          if (!deletingConv) setDeletingItem(null);
        }}
        onConfirm={() => void handleConfirmDelete()}
        loading={deletingConv}
        destructive
        title={t("hub.deleteConversation")}
        message={
          deletingItem
            ? `${t("hub.deleteConfirm", { title: deletingItem.title })} ${t("hub.deleteConfirmDetail")}`
            : ""
        }
        confirmLabel={t("hub.deleteConversation")}
        cancelLabel={t("common.cancel")}
        locale={toneLocale}
      />

      {/* Import Historical Chat Dialog */}
      <ToneDialog
        open={importOpen}
        onClose={() => {
          if (!importingChat) setImportOpen(false);
        }}
        closeDisabled={importingChat}
        title={t("hub.importDialog.title")}
        maxWidth="lg"
        locale={toneLocale}
        footer={
          <>
            <ToneButton
              variant="secondary"
              size="sm"
              disabled={importingChat}
              onClick={() => setImportOpen(false)}
            >
              {t("common.cancel")}
            </ToneButton>
            <ToneButton
              variant="primary"
              size="sm"
              loading={importingChat}
              onClick={() => void handleImportHistory()}
            >
              {t("hub.importDialog.submit")}
            </ToneButton>
          </>
        }
      >
        <div className="space-y-4">
          {importError && (
            <ToneAlert
              tone="destructive"
              title={toneLocale === "zh" ? "导入对话失败" : "Import failed"}
              dismissible
              onDismiss={() => setImportError(null)}
            >
              {importError}
            </ToneAlert>
          )}

          <div className="grid gap-4 sm:grid-cols-2">
            <ToneField htmlFor="import-format" label={t("hub.importDialog.format")}>
              <ToneSelect
                id="import-format"
                value={importFormat}
                onValueChange={(v) => setImportFormat(v as ChatImportFormat)}
                options={importFormatOptions}
                aria-label={t("hub.importDialog.format")}
              />
            </ToneField>

            <ToneField htmlFor="import-title" label={t("hub.importDialog.convTitle")} required>
              <ToneInput
                id="import-title"
                value={importTitle}
                onChange={(e) => {
                  setImportTitle(e.target.value);
                  if (importError) setImportError(null);
                }}
                onKeyDown={(e) => {
                  if (isImeComposing(e)) return;
                  if (
                    e.key === "Enter" &&
                    importTitle.trim() &&
                    importRawText.trim() &&
                    !importingChat
                  ) {
                    e.preventDefault();
                    void handleImportHistory();
                  }
                }}
                placeholder={t("hub.importDialog.convTitlePlaceholder")}
              />
            </ToneField>
          </div>

          <ToneFileDropzone
            files={importUploadFiles}
            multiple={false}
            accept=".txt,.json,text/plain,application/json"
            disabled={importingChat}
            locale={toneLocale}
            hint="TXT · JSON"
            onFilesSelected={(selected) => void handleSelectImportFiles(selected)}
            onRemoveFile={(id) => {
              setImportUploadFiles((prev) => prev.filter((f) => f.id !== id));
            }}
          />

          <ToneField htmlFor="import-raw" label={t("hub.importDialog.rawText")} required>
            <ToneTextarea
              id="import-raw"
              rows={7}
              value={importRawText}
              onChange={(e) => {
                setImportRawText(e.target.value);
                if (importError) setImportError(null);
              }}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                  e.preventDefault();
                  void handleImportHistory();
                }
              }}
              placeholder={t("hub.importDialog.rawTextPlaceholder")}
              className="font-mono"
            />
          </ToneField>
        </div>
      </ToneDialog>

      {/* Delete Agent Profile Confirm (Irreversible with clear consequence) */}
      <ToneConfirmDialog
        open={Boolean(deletingProfile)}
        onClose={() => {
          if (!deletingProf) setDeletingProfile(null);
        }}
        onConfirm={() => void handleConfirmDeleteProfile()}
        loading={deletingProf}
        destructive
        title={t("hub.room.deleteProfile")}
        message={
          deletingProfile
            ? `${t("hub.room.deleteProfileConfirm", { name: deletingProfile.name })} ${t("hub.room.deleteProfileDetail")}`
            : ""
        }
        confirmLabel={t("common.delete")}
        cancelLabel={t("common.cancel")}
        locale={toneLocale}
      />

      {/* New / Edit AI Employee Profile Dialog */}
      <ToneDialog
        open={profileOpen}
        onClose={() => {
          if (!creatingProfile) {
            setProfileOpen(false);
            setEditingProfileId(null);
          }
        }}
        closeDisabled={creatingProfile}
        title={editingProfileId ? t("hub.room.editProfile") : t("hub.profileDialog.title")}
        maxWidth="md"
        locale={toneLocale}
        footer={
          <>
            <ToneButton
              variant="secondary"
              size="sm"
              disabled={creatingProfile}
              onClick={() => {
                setProfileOpen(false);
                setEditingProfileId(null);
              }}
            >
              {t("common.cancel")}
            </ToneButton>
            <ToneButton
              variant="primary"
              size="sm"
              loading={creatingProfile}
              onClick={() => void handleSaveProfile()}
            >
              {editingProfileId ? t("common.save") : t("common.create")}
            </ToneButton>
          </>
        }
      >
        <div className="space-y-4">
          {profileError && (
            <ToneAlert
              tone="destructive"
              title={toneLocale === "zh" ? "保存 AI 员工失败" : "Could not save AI employee"}
              dismissible
              onDismiss={() => setProfileError(null)}
            >
              {profileError}
            </ToneAlert>
          )}

          <ToneField htmlFor="prof-name" label={t("hub.profileDialog.name")} required>
            <ToneInput
              id="prof-name"
              value={profName}
              autoFocus
              onChange={(e) => {
                setProfName(e.target.value);
                if (profileError) setProfileError(null);
              }}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
                if (e.key === "Enter" && !creatingProfile) {
                  e.preventDefault();
                  void handleSaveProfile();
                }
              }}
              placeholder={t("hub.profileDialog.namePlaceholder")}
            />
          </ToneField>

          <ToneField
            htmlFor="prof-persona"
            label={t("hub.profileDialog.persona")}
            optionalLabel={t("common.optional")}
          >
            <ToneTextarea
              id="prof-persona"
              rows={3}
              value={profPersona}
              onChange={(e) => setProfPersona(e.target.value)}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !creatingProfile) {
                  e.preventDefault();
                  void handleSaveProfile();
                }
              }}
              placeholder={t("hub.profileDialog.personaPlaceholder")}
            />
          </ToneField>

          <ToneL2Disclosure
            label={t("l2.advancedConfig")}
            count={
              (profSlug.trim() && !editingProfileId ? 1 : 0) +
              (profKind !== "internal" ? 1 : 0) +
              (profEngine && profEngine !== "__default__" ? 1 : 0) +
              (profModelAlias && profModelAlias !== "default" ? 1 : 0) +
              profSkillSlugs.length +
              profAllowedTools.length
            }
            locale={toneLocale}
          >
            <div className="space-y-4 pt-1">
              <ToneField
                htmlFor="prof-slug"
                label={t("hub.profileDialog.slug")}
                optionalLabel={t("common.optional")}
              >
                <ToneInput
                  id="prof-slug"
                  value={profSlug}
                  disabled={Boolean(editingProfileId)}
                  onChange={(e) => {
                    setProfSlug(e.target.value);
                    if (profileError) setProfileError(null);
                  }}
                  onKeyDown={(e) => {
                    if (isImeComposing(e)) return;
                    if (e.key === "Enter" && !creatingProfile) {
                      e.preventDefault();
                      void handleSaveProfile();
                    }
                  }}
                  placeholder={
                    profName.trim()
                      ? deriveSafeSlug(profName, "agent")
                      : t("hub.profileDialog.slugPlaceholder")
                  }
                  className="font-mono"
                />
              </ToneField>

              <div className="grid gap-4 sm:grid-cols-2">
                <ToneField htmlFor="prof-kind" label={t("hub.profileDialog.kind")}>
                  <ToneSelect
                    id="prof-kind"
                    value={profKind}
                    onValueChange={(v) => setProfKind(v as AgentProfileKind)}
                    options={profileKindOptions}
                    aria-label={t("hub.profileDialog.kind")}
                  />
                </ToneField>

                <ToneField htmlFor="prof-alias" label={t("hub.profileDialog.modelAlias")}>
                  <ToneSelect
                    id="prof-alias"
                    value={profModelAlias || "default"}
                    onValueChange={setProfModelAlias}
                    options={profileModelAliasOptions}
                    aria-label={t("hub.profileDialog.modelAlias")}
                  />
                </ToneField>
              </div>

              <div className="grid gap-4 sm:grid-cols-3">
                <ToneField htmlFor="prof-engine" label={t("hub.profileDialog.engine")}>
                  <ToneSelect
                    id="prof-engine"
                    value={profEngine || "__default__"}
                    onValueChange={setProfEngine}
                    options={profEngineOptions}
                    aria-label={t("hub.profileDialog.engine")}
                  />
                </ToneField>

                <ToneField htmlFor="prof-approval" label={t("hub.profileDialog.approvalMode")}>
                  <ToneSelect
                    id="prof-approval"
                    value={profApprovalMode}
                    onValueChange={(v) => setProfApprovalMode(v as AgentApprovalMode)}
                    options={approvalModeOptions}
                    aria-label={t("hub.profileDialog.approvalMode")}
                  />
                </ToneField>

                <ToneField htmlFor="prof-turns" label={t("hub.profileDialog.maxTurns")}>
                  <ToneInput
                    id="prof-turns"
                    type="number"
                    min={1}
                    max={12}
                    value={profMaxTurns}
                    onChange={(e) => setProfMaxTurns(e.target.value)}
                    className="tone-tabular"
                  />
                </ToneField>
              </div>

              <div className="space-y-1.5">
                <div className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-secondary)]">
                  {t("hub.profileDialog.skills")}
                </div>
                {enabledSkills.length === 0 ? (
                  <div className="text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                    {t("hub.profileDialog.skillsEmpty")}
                  </div>
                ) : (
                  <div className="flex flex-wrap gap-1.5">
                    {enabledSkills.map((sk) => {
                      const selected = profSkillSlugs.includes(sk.slug);
                      return (
                        <ToneButton
                          key={sk.id}
                          type="button"
                          variant={selected ? "secondary" : "ghost"}
                          size="xs"
                          aria-pressed={selected}
                          onClick={() =>
                            setProfSkillSlugs((prev) =>
                              prev.includes(sk.slug)
                                ? prev.filter((s) => s !== sk.slug)
                                : [...prev, sk.slug],
                            )
                          }
                          className={toneCn(
                            selected && "border-[var(--tone-accent)] bg-[var(--tone-bg-selected)]",
                          )}
                        >
                          {selected && (
                            <Check
                              className="h-3 w-3 text-[var(--tone-accent-ink)]"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                              aria-hidden="true"
                            />
                          )}
                          <span>{sk.name || sk.slug}</span>
                        </ToneButton>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="space-y-1.5">
                <div className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-secondary)]">
                  {t("hub.profileDialog.tools")}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {BUILTIN_AGENT_TOOLS.map((toolName) => {
                    const selected = profAllowedTools.includes(toolName);
                    return (
                      <ToneButton
                        key={toolName}
                        type="button"
                        variant={selected ? "secondary" : "ghost"}
                        size="xs"
                        aria-pressed={selected}
                        onClick={() =>
                          setProfAllowedTools((prev) =>
                            prev.includes(toolName)
                              ? prev.filter((item) => item !== toolName)
                              : [...prev, toolName],
                          )
                        }
                        className={toneCn(
                          "font-mono",
                          selected && "border-[var(--tone-accent)] bg-[var(--tone-bg-selected)]",
                        )}
                      >
                        {selected && (
                          <Check
                            className="h-3 w-3 text-[var(--tone-accent-ink)]"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                            aria-hidden="true"
                          />
                        )}
                        <span>{toolName}</span>
                      </ToneButton>
                    );
                  })}
                </div>
              </div>
            </div>
          </ToneL2Disclosure>
        </div>
      </ToneDialog>

      {/* Desktop Local Harness Permission Request Dialog (powered by ToneApprovalCard) */}
      <ToneDialog
        open={Boolean(pendingLocalPermission)}
        onClose={() => {
          if (!respondingPermission) void handleRespondLocalPermission("deny");
        }}
        closeDisabled={respondingPermission}
        title={pendingLocalPermission?.permissionTitle || t("hub.exec.permissionTitle")}
        maxWidth="md"
        locale={toneLocale}
      >
        {pendingLocalPermission && (
          <ToneApprovalCard
            title={pendingLocalPermission.permissionTitle || t("hub.exec.permissionTitle")}
            riskLevel="high"
            scope={[
              ...(pendingLocalPermission.permissionDetail
                ? [pendingLocalPermission.permissionDetail]
                : []),
              ...(pendingLocalPermission.payload !== undefined
                ? [
                    typeof pendingLocalPermission.payload === "string"
                      ? pendingLocalPermission.payload
                      : JSON.stringify(pendingLocalPermission.payload),
                  ]
                : []),
            ]}
            allowSessionToggle
            alwaysApproveLabel={t("hub.exec.permissionAllowSession")}
            approveLabel={t("hub.exec.permissionAllowOnce")}
            rejectLabel={t("hub.exec.permissionDeny")}
            submitting={respondingPermission}
            onApprove={() => void handleRespondLocalPermission("allow_once")}
            onApproveAlways={() => void handleRespondLocalPermission("allow_always")}
            onReject={() => void handleRespondLocalPermission("deny")}
            locale={toneLocale}
          />
        )}
      </ToneDialog>

      {/* Context Window Tray Sheet (ToneContextTray) */}
      <ToneSheet
        open={contextTrayOpen}
        onClose={() => setContextTrayOpen(false)}
        side="right"
        title={toneLocale === "zh" ? "上下文管理" : "Context Window"}
        locale={toneLocale}
        className="w-full max-w-full sm:max-w-md"
      >
        {contextTrayOpen && (
          <Suspense fallback={<ToneSkeleton variant="text" lines={6} />}>
            <LazyToneContextTray
              items={contextTrayItems}
              maxTokens={tokenTelemetry.maxTokens}
              onToggleItem={handleToggleContextItem}
              onRemoveItem={handleRemoveContextItem}
              onCompact={
                activeChat && activeChat.backend === "conversations"
                  ? () => void handleCompactContext()
                  : undefined
              }
              onPrune={handlePruneContext}
              compacting={compacting}
              locale={toneLocale}
            />
          </Suspense>
        )}
      </ToneSheet>
    </div>
  );
}

function applyStreamEvent(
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
        // Replace trailing optimistic streaming assistant bubble in place (zero duplicate flash!)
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
        // Deduplicate optimistic local-* user message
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
