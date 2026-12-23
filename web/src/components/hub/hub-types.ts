import type { ToneApprovalRiskLevel } from "@/components/ui/approval-card";
import type { FdbNavigateHandler } from "@/lib/navigation";
import type {
  AgentProfile,
  MessageView,
  RunContextManifest,
  SpaceSummary,
  SystemInfo,
  TaskMode,
  ToolCallView,
} from "@/types";

export const BUILTIN_AGENT_TOOLS = [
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

export const STREAM_EVENTS = [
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

export type BackendKind = "conversations" | "sessions";
export type InboxSourceFilter = "all" | "internal" | "channel" | "import";
export type ConversationSourceKind = "internal" | "channel" | "import";
export type PrimaryRoomMode = "mention" | "parallel_synthesis" | "debate" | "relay";

export interface HubApprovalMeta {
  approvalId?: string;
  title?: string;
  riskLevel?: ToneApprovalRiskLevel;
  scope?: string[];
  status?: "pending" | "approved" | "rejected";
}

export interface HubMessageView extends MessageView {
  approval?: HubApprovalMeta;
  contextManifest?: RunContextManifest;
  thinkingDurationSec?: number;
}

export interface ActiveChat {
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

export interface ActiveLocalRunState {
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

export interface ChatListItem {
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

export type HubRetryIntent =
  | { kind: "list" }
  | { kind: "select"; item: ChatListItem }
  | { kind: "submit"; text: string }
  | { kind: "promote"; seq?: number }
  | { kind: "deleteConv"; item: ChatListItem }
  | { kind: "deleteProfile"; profile: AgentProfile };
