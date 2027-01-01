/* ==========================================================================
   FDBase Web API Type Definitions
   OpenAPI 3.1 DTOs re-exported from @fdbase/api-client (docs/openapi.json).
   Only client-only / narrowed UI types remain defined locally below.
   ========================================================================== */

import type {
  ApiTokenSummary, ApprovalSummary, AttentionDot, CalendarFreeSlot,
  ConversationId, ConversationSummary, MemoryConflictBody, MemoryEntryView,
  MessageId, MessageRole, MessageView, ModelRoleTarget,
  PublicSharedDocument, ShareLinkSummary, SpaceId, TokenUsage,
  ToolExecutionOutput,
} from '@fdbase/api-client';

export type {
  ApiTokenSummary, ApplyUpdateOutcome, ApplyUpdateRequest, ApplyUpdateResponse,
  ApprovalDecision, ApprovalId, ApprovalRiskLevel, ApprovalStatus,
  ApprovalSummary, AttentionDot, AuditLogEntry, AuthResponse,
  AutoTitleRequest, BackupBlobEntry, BackupRestoreMode, BootstrapSetupTemplatesRequest,
  BootstrapSetupTemplatesResponse, BootstrappedPresetBot, CalendarConflict, CalendarEventId,
  CalendarEventOccurrence, CalendarEventStatus, CalendarEventSummary, CalendarEventTransparency,
  CalendarFreeSlot, CalendarId, CalendarSummary, ChatAttachmentInput,
  ConversationId, ConversationSummary, CreateApiTokenRequest, CreateApprovalRequest,
  CreateCalendarEventRequest, CreateCalendarRequest, CreateConversationRequest, CreateDocumentRequest,
  CreateEncryptedBackupRequest, CreateEncryptedBackupResponse, CreateFolderRequest, CreateMcpServerRequest,
  CreateMemberRequest, CreateOidcProviderRequest, CreateProviderRequest, CreateShareLinkRequest,
  CreateSkillRequest, CreateSpaceRequest, DailyUsageBreakdown, DecideApprovalRequest,
  DetectedLocalProviderInput, DocumentCitation, DocumentDetail, DocumentId,
  DocumentKind, DocumentSummary, EditMessageAndResendRequest, EncryptedBackupManifest,
  EnsureDefaultCalendarRequest, ErrorBody, FieldId, FolderId,
  FolderSummary, FreeBusyResponse, GatewayModelEntry, GatewayModelsResponse,
  GlobalSearchHit, GlobalSearchResponse, HealthResponse, ImportIcsRequest,
  ImportIcsResponse, ImportLocalProvidersRequest, ImportLocalProvidersResponse, ImportedProviderResult,
  KbSearchHit, LoginRequest, McpDiscoveredTool, McpServerSummary,
  McpSyncResponse, McpToolStats, McpTransport, MeResponse,
  MemoryAuthorKind, MemoryConflictBody, MemoryDriverKind, MemoryEntryView,
  MemoryForgetResponse, MemoryIngestRequest, MemoryKind, MemoryProviderConfigView,
  MemoryRecallHit, MemoryRecallRequest, MemoryRecallResponse, MemoryTier,
  MemoryUpdateRequest, MemoryVersionView, MessageId, MessageRole,
  MessageStatus, MessageView, ModelRoleTarget, ModelUsageBreakdown,
  ModuleMeta, OidcCallbackRequest, OidcProviderSummary, OidcStartRequest,
  OidcStartResponse, OrgId, OrgSummary, PluginListResponse,
  PluginSummary, PresetBotPermissionBinding, PresetBotTemplate, PresetBotTriggerTemplate,
  Principal, ProviderId, ProviderKind, ProviderProbeMode,
  ProviderSummary, ProviderTestResponse, ProviderUsageBreakdown, PublicOidcProvider,
  PublicSharedDocument, RecordId, RegenerateMessageRequest, ReleaseArtifact,
  RemoteSyncReceipt, RestoreBackupReceipt, RestoreMemoryVersionRequest, Role,
  SecretId, SecretScopeType, SendMessageRequest, SessionId,
  SessionSummary, SetupInitRequest, SetupInitResponse, SetupStatusResponse,
  SetupTemplatesResponse, ShareLinkSummary, ShareResourceKind, SignedReleaseManifest,
  SkillFindingSeverity, SkillScanReport, SkillSecurityFinding, SkillSummary,
  SpaceId, SpaceMemberSummary, SpaceRole, SpaceSummary,
  StopStreamResponse, StreamMessageRequest, SyncBackupToRemoteRequest, TableId,
  TokenUsage, ToolDescriptor, ToolExecutionOutput, ToolRiskLevel,
  TriggerUpdateRequest, UpdateCalendarEventRequest, UpdateCalendarRequest, UpdateCheckResponse,
  UpdateConversationRequest, UpdateDocumentRequest, UpdateFolderRequest, UpdateJobId,
  UpdateJobStatus, UpdateJobSummary, UpdateMcpServerRequest, UpdateMemberRequest,
  UpdateMemoryProviderConfigRequest, UpdateMode, UpdatePhase, UpdatePluginStateRequest,
  UpdateProgressSnapshot, UpdateProviderRequest, UpdateSkillRequest, UpdateSpaceRequest,
  UpsertSpaceMemberRequest, UsageSummary, UserId, UserStatus,
  UserSummary, VerifyManifestRequest, VerifyManifestResponse, VerifyOrRestoreBackupRequest,
  VerifyOrRestoreBackupResponse, VersionInfo, WirePluginInfo,
} from '@fdbase/api-client';

export type OidcProviderId = string;
export type ApiTokenId = string;
export type ShareLinkId = string;
export type ReasoningEffort = 'off' | 'low' | 'medium' | 'high' | 'auto';
export interface FetchProviderModelsResponse {
  ok: boolean;
  models: string[];
  resolved_url?: string | null;
  latency_ms?: number | null;
  error_code?: string | null;
  message?: string | null;
}

export interface GatewayModelCapabilities {
  thinking: boolean;
  vision: boolean;
  tool_use: boolean;
}

export type ModelRoleValue = ModelRoleTarget | string | null;

export interface ModelRoleAssignments {
  default?: ModelRoleValue;
  title?: ModelRoleValue;
  compact?: ModelRoleValue;
  subagent?: ModelRoleValue;
}

export interface SystemSettingsView {
  site_name: string;
  default_theme: string;
  update_channel: string;
  update_manifest_url?: string | null;
  model_roles?: ModelRoleAssignments | null;
}

export interface UpdateSystemSettingsRequest {
  site_name?: string | null;
  default_theme?: string | null;
  update_channel?: string | null;
  update_manifest_url?: string | null;
  model_roles?: ModelRoleAssignments | null;
}

export type ChatAttachmentKind = 'image' | 'pdf' | 'code' | 'document';

/**
 * Streaming send request matching `server/crates/fdbase-server/src/routes/chat.rs::StreamMessageRequest`
 * (`#[serde(flatten)] base: SendMessageRequest` + `attachments` + `workspace_refs`).
 */
export interface ChatMessageSearchHit {
  message_id: MessageId;
  conversation_id: ConversationId;
  conversation_title: string;
  space_id: SpaceId;
  role: MessageRole;
  snippet: string;
  rank: number;
  created_at: string;
}

export interface SearchChatMessagesResponse {
  hits: ChatMessageSearchHit[];
  total: number;
}

export interface CompactionRecord {
  summary: string;
  compacted_count: number;
  created_at: string;
  tokens_before?: number | null;
  tokens_after?: number | null;
  redaction_count?: number | null;
  anchor_message_id?: MessageId | null;
}

export type ChatStreamEvent =
  | {
      type: 'message_started';
      message_id: MessageId;
      user_message_id?: MessageId;
      conversation_id: ConversationId;
    }
  | {
      type: 'delta';
      text: string;
    }
  | {
      type: 'thinking_delta';
      delta: string;
      elapsed_ms?: number;
    }
  | {
      type: 'tool_started';
      tool_name: string;
      arguments: unknown;
    }
  | {
      type: 'tool_completed';
      output: ToolExecutionOutput;
    }
  | {
      type: 'approval_required';
      approval: ApprovalSummary;
    }
  | ({
      type: 'compaction';
    } & CompactionRecord)
  | {
      type: 'completed';
      message: MessageView;
      usage?: TokenUsage | null;
    }
  | {
      type: 'done';
      usage?: TokenUsage | null;
    }
  | {
      type: 'cancelled';
    }
  | {
      type: 'error';
      code: string;
      message: string;
    };

export interface BotReplyDeltaEvent {
  type: 'bot_reply_delta';
  rev?: number;
  space_id: SpaceId;
  thread_id: string;
  bot_id: string;
  bot_slug: string;
  bot_name: string;
  delta: string;
  done: boolean;
}

export interface BotThinkingDeltaEvent {
  type: 'bot_thinking_delta';
  rev?: number;
  space_id: SpaceId;
  room_id?: string;
  thread_id?: string;
  bot_id: string;
  bot_slug?: string;
  bot_name?: string;
  message_id?: string;
  delta: string;
  done: boolean;
}

export interface BotToolStepEvent {
  type: 'bot_tool_step';
  rev?: number;
  space_id: SpaceId;
  thread_id: string;
  bot_id: string;
  bot_slug: string;
  tool_name: string;
  summary: string;
  status: 'running' | 'completed' | 'failed' | 'pending_approval' | string;
  approval_id?: string | null;
}

export interface BotActivityEvent {
  type: 'bot_activity';
  rev?: number;
  space_id: SpaceId;
  thread_id?: string | null;
  bot_id?: string | null;
  action: string;
  summary: string;
  attention_dot?: AttentionDot;
}

export type SystemEvent =
  | {
      type: 'approval_created';
      rev?: number;
      approval: ApprovalSummary;
      attention_dot?: AttentionDot;
    }
  | {
      type: 'approval_decided';
      rev?: number;
      approval: ApprovalSummary;
      attention_dot?: AttentionDot;
    }
  | {
      type: 'conversation_updated';
      rev?: number;
      conversation: ConversationSummary;
      attention_dot?: AttentionDot;
    }
  | BotReplyDeltaEvent
  | BotThinkingDeltaEvent
  | BotToolStepEvent
  | BotActivityEvent
  | {
      type: 'removed';
      rev?: number;
      org_id: string;
      space_id?: string | null;
      resource_kind: string;
      resource_id: string;
    }
  | {
      type: 'resync_required';
      rev?: number;
      requested_since: number;
      oldest_available_rev: number;
      current_rev: number;
    }
  | {
      type: 'update_available';
      rev?: number;
      version: string;
    }
  | {
      type: 'heartbeat';
      rev?: number;
      timestamp: string;
    };

/* ==========================================================================
   Knowledge Base & Files (v0.2.0)
   ========================================================================== */

/* ==========================================================================
   Structured Multi-Dimensional Tables (v0.3.0 — split to tablesApiTypes.ts)
   ========================================================================== */

import type {
  TableFieldView,
  TableRecordView,
} from '../hooks/tables/tablesApiTypes';
export * from '../hooks/tables/tablesApiTypes';

/* ==========================================================================
   Extensions: Agent Tool Registry & Unified Global Search (v0.4.0)
   ========================================================================== */

/* ==========================================================================
   Core Plugins (v0.5.0)
   ========================================================================== */

/* ==========================================================================
   Enterprise OIDC SSO, Sessions, Scoped API Tokens & Share Links (T15)
   ========================================================================== */

export type ApiTokenScope = 'read' | 'write';

export interface CreateApiTokenResponse {
  token: string;
  summary: ApiTokenSummary;
}

export interface CreateShareLinkResponse {
  share_token: string;
  share_path: string;
  summary: ShareLinkSummary;
}

export interface PublicShareAccessRequest {
  passcode?: string | null;
}

export interface PublicSharedTable {
  id: string;
  name: string;
  description: string;
  fields: TableFieldView[];
  records: TableRecordView[];
}

export type PublicShareContent =
  | {
      resource_kind: 'kb_document';
      title: string;
      document: PublicSharedDocument;
      expires_at: string | null;
    }
  | {
      resource_kind: 'table';
      title: string;
      table: PublicSharedTable;
      expires_at: string | null;
    };

/* ==========================================================================
   Extensions Center: MCP Connectors, Space SKILL.md & Wire v2 Plugins (T19)
   ========================================================================== */

/* ==========================================================================
   Calendar & Scheduling (T29)
   ========================================================================== */

export interface FreeSlotsResponse {
  space_id: SpaceId;
  timezone: string;
  duration_minutes: number;
  slots: CalendarFreeSlot[];
}

/* ==========================================================================
   Meetings & Action Items (T29 / V2)
   ========================================================================== */

export * from './meetingsTypes';

/* ==========================================================================
   MemoryHub: Pluggable Space Memory & Provenance (ADR-0002 Step 3 & ADR-0006 P1)
   ========================================================================== */

export type UpdateSpaceMemoryResult =
  | { ok: true; entry: MemoryEntryView }
  | { ok: false; conflict: MemoryConflictBody };

/* ==========================================================================
   60s Onboarding: Preset Bot Templates & Batch Local Provider Import (P2-1)
   ========================================================================== */

/* ==========================================================================
   Auto-Incremental Updater & Encrypted Backup/Restore/Sync (P2-2)
   ========================================================================== */

export * from './workflows';
export type {
  PluginCapabilitySlot,
  PluginDriver,
  PluginGrade,
  UiSlot,
  UnifiedExtensionCatalogResponse,
  UnifiedExtensionEntry,
} from '../plugins/types';
