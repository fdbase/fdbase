package conversations

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/fdbase/fdbase/server/internal/platform/drivers"
)

// DefaultInternalAgentID is the deterministic UUID used for the built-in FDBase
// assistant participant automatically added to newly created conversations.
const DefaultInternalAgentID = "00000000-0000-0000-0000-0000000000a1"

// DefaultInternalAgentName is the default display name of the built-in assistant.
const DefaultInternalAgentName = "FDBase Assistant"

// DefaultConversationPolicyJSON mirrors the PostgreSQL default policy in 0003_kernel_core.sql.
const DefaultConversationPolicyJSON = `{"max_agents_per_turn":4,"max_rounds":3,"context_budget_tokens":24000,"daily_budget_cents":500,"allow_external_agents":false,"auto_summary":true,"retention_days":180}`

// Sentinel errors returned by Store and Service methods.
var (
	ErrNotFound           = errors.New("conversations: not found")
	ErrConflict           = errors.New("conversations: conflict")
	ErrInvalid            = errors.New("conversations: invalid input")
	ErrForbidden          = errors.New("conversations: forbidden")
	ErrArchived           = errors.New("conversations: conversation is archived")
	ErrAdmissionDenied    = errors.New("conversations: memory admission denied")
	ErrRunnerUnavailable  = errors.New("conversations: runner unavailable")
	ErrLocalOnlyViolation = errors.New("conversations: local_only space policy violation")
	ErrHITLTimeout        = drivers.ErrHITLTimeout
	ErrLeaseStale         = errors.New("conversations: run lease epoch is stale")
)

// Conversation kinds, modes, origins, and statuses matching 0003_kernel_core.sql CHECK constraints.
const (
	KindDM      = "dm"
	KindGroup   = "group"
	KindPanel   = "panel"
	KindWarRoom = "war_room"
	KindChannel = "channel"

	ModeDirect            = "direct"
	ModeMention           = "mention"
	ModeRoundRobin        = "round_robin"
	ModeModerator         = "moderator"
	ModeParallelSynthesis = "parallel_synthesis"
	ModeDebate            = "debate"
	ModeRelay             = "relay"

	OriginNative  = "native"
	OriginChannel = "channel"
	OriginImport  = "import"

	VisibilityPrivate = "private"
	VisibilitySpace   = "space"

	StatusActive   = "active"
	StatusPaused   = "paused"
	StatusArchived = "archived"

	PostingPolicyEveryone       = "everyone"
	PostingPolicyModeratorsOnly = "moderators_only"

	SourceDriverFDBase = "fdbase"
)

// Participant subject types, roles, statuses, and notification levels.
const (
	SubjectUser    = "user"
	SubjectAgent   = "agent"
	SubjectContact = "contact"

	ParticipantRoleOwner     = "owner"
	ParticipantRoleModerator = "moderator"
	ParticipantRoleMember    = "member"
	ParticipantRoleObserver  = "observer"

	ParticipantStatusActive = "active"
	ParticipantStatusMuted  = "muted"
	ParticipantStatusLeft   = "left"

	NotificationLevelAll      = "all"
	NotificationLevelMentions = "mentions"
	NotificationLevelMuted    = "muted"
)

// Thread lifecycle statuses matching chk_conv_messages_thread_status.
const (
	ThreadStatusOpen     = "open"
	ThreadStatusResolved = "resolved"
	ThreadStatusArchived = "archived"
)

// Message sender types, kinds, directions, and statuses.
const (
	SenderUser    = "user"
	SenderAgent   = "agent"
	SenderContact = "contact"
	SenderSystem  = "system"

	DirectionInbound  = "inbound"
	DirectionOutbound = "outbound"
	DirectionInternal = "internal"

	MessageKindText       = "text"
	MessageKindMedia      = "media"
	MessageKindPlan       = "plan"
	MessageKindToolCall   = "tool_call"
	MessageKindToolResult = "tool_result"
	MessageKindArtifact   = "artifact"
	MessageKindApproval   = "approval"
	MessageKindSummary    = "summary"
	MessageKindHandoff    = "handoff"
	MessageKindSystem     = "system"

	MessageStatusStreaming = "streaming"
	MessageStatusComplete  = "complete"
	MessageStatusFailed    = "failed"
	MessageStatusRedacted  = "redacted"
)

// AgentRun modes and statuses.
const (
	RunModeExecute  = "execute"
	RunModePlan     = "plan"
	RunModeDeepPlan = "deep_plan"

	RunStatusQueued          = "queued"
	RunStatusRunning         = "running"
	RunStatusWaitingApproval = "waiting_approval"
	RunStatusCompleted       = "completed"
	RunStatusAborted         = "aborted"
	RunStatusFailed          = "failed"

	SyncPhaseCheckpoint = "checkpoint"
	SyncPhaseFinal      = "final"
)

// SSE event types emitted by Hub and Service.
const (
	EventMessageCreated   = "message.created"
	EventRunStarted       = "run.started"
	EventRunCompleted     = "run.completed"
	EventRunAborted       = "run.aborted"
	EventRunFailed        = "run.failed"
	EventThinkingDelta    = "thinking_delta"
	EventTextDelta        = "text_delta"
	EventToolStart        = "tool_start"
	EventToolUpdate       = "tool_update"
	EventToolEnd          = "tool_end"
	EventStatus           = "status"
	EventContextCompacted = "context_compacted"
	EventAuthRevoked      = "auth_revoked"
	EventKillSwitch       = "kill_switch"

	// EventDomainChannelCreated is the unified domain event emitted when a channel is created.
	EventDomainChannelCreated = "conv.channel.created"
)

// DomainEventEmitter delivers domain events emitted by the conversations service to an
// external event bus (such as Cordis EventBus) without coupling Service to internal/ext.
type DomainEventEmitter func(ctx context.Context, eventType, orgID, spaceID, subjectURI string, data any)

// Approval modes enforced by GatewayRunner and AgentPolicy.
const (
	ApprovalModeAuto         = "auto"
	ApprovalModeConfirmWrite = "confirm_write"
	ApprovalModeConfirmAll   = "confirm_all"
)

// AgentPolicy carries resolved AI Employee (AgentProfile) instructions, skill bindings,
// tool whitelist/blacklist, MCP server bindings, approval level, and context budget into
// the microkernel conversation runner without importing internal/modules/*.
type AgentPolicy struct {
	ProfileID           string   `json:"profile_id,omitempty"`
	ProfileSlug         string   `json:"profile_slug,omitempty"`
	ProfileName         string   `json:"profile_name,omitempty"`
	PersonaMD           string   `json:"persona_md,omitempty"`
	SkillSlugs          []string `json:"skill_slugs,omitempty"`
	AllowedTools        []string `json:"allowed_tools,omitempty"`
	DeniedTools         []string `json:"denied_tools,omitempty"`
	MCPServerSlugs      []string `json:"mcp_servers,omitempty"`
	ApprovalPolicy      string   `json:"approval_mode,omitempty"`
	MaxToolTurns        int      `json:"max_tool_turns,omitempty"`
	ContextBudgetTokens int      `json:"context_budget_tokens,omitempty"`
	AutoCompact         *bool    `json:"auto_compact,omitempty"`
}

// ContextManifest records the concrete runtime assembly for a single AgentRun
// (which profile, skills, MCP servers, tools, memory, and compaction state were active).
type ContextManifest struct {
	AgentProfileID      string   `json:"agent_profile_id,omitempty"`
	AgentProfileSlug    string   `json:"agent_profile_slug,omitempty"`
	AgentProfileName    string   `json:"agent_profile_name,omitempty"`
	Engine              string   `json:"engine,omitempty"`
	ModelAlias          string   `json:"model_alias,omitempty"`
	ApprovalMode        string   `json:"approval_mode,omitempty"`
	SkillsCatalogCount  int      `json:"skills_catalog_count,omitempty"`
	SkillsActivated     []string `json:"skills_activated,omitempty"`
	MCPServersUsed      []string `json:"mcp_servers_used,omitempty"`
	ToolsCount          int      `json:"tools_count,omitempty"`
	MemoryInjected      bool     `json:"memory_injected,omitempty"`
	SummaryInjected     bool     `json:"summary_injected,omitempty"`
	ProjectPackInjected bool     `json:"project_pack_injected,omitempty"`
	Compacted           bool     `json:"compacted,omitempty"`
	CompactedMessages   int      `json:"compacted_messages,omitempty"`
	EstimatedTokens     int      `json:"estimated_tokens,omitempty"`
	BudgetTokens        int      `json:"budget_tokens,omitempty"`
}

// UpdateConversationInput defines mutable fields for PATCH /api/v1/conversations/{id}.
type UpdateConversationInput struct {
	Title         *string         `json:"title,omitempty"`
	Pinned        *bool           `json:"pinned,omitempty"`
	Policy        json.RawMessage `json:"policy,omitempty"`
	GroupID       *string         `json:"group_id,omitempty"`
	Topic         *string         `json:"topic,omitempty"`
	DescriptionMD *string         `json:"description_md,omitempty"`
	Icon          *string         `json:"icon,omitempty"`
	PostingPolicy *string         `json:"posting_policy,omitempty"`
	Status        *string         `json:"status,omitempty"`
}

// ConversationGroup represents a space-scoped sidebar channel group in `conversation_groups`.
type ConversationGroup struct {
	ID               string    `json:"id"`
	OrgID            string    `json:"org_id"`
	SpaceID          string    `json:"space_id"`
	Slug             string    `json:"slug"`
	Name             string    `json:"name"`
	SortOrder        int       `json:"sort_order"`
	CollapsedDefault bool      `json:"collapsed_default"`
	CreatedAt        time.Time `json:"created_at"`
	UpdatedAt        time.Time `json:"updated_at"`
}

// CreateConversationGroupInput defines parameters for creating a sidebar channel group.
type CreateConversationGroupInput struct {
	OrgID            string
	SpaceID          string
	Slug             string
	Name             string
	SortOrder        int
	CollapsedDefault bool
}

// UpdateConversationGroupInput defines mutable fields for PATCH channel group.
type UpdateConversationGroupInput struct {
	Slug             *string `json:"slug,omitempty"`
	Name             *string `json:"name,omitempty"`
	SortOrder        *int    `json:"sort_order,omitempty"`
	CollapsedDefault *bool   `json:"collapsed_default,omitempty"`
}

// UpsertParticipantInput defines parameters for adding or reactivating a conversation participant.
type UpsertParticipantInput struct {
	ConversationID        string
	SubjectType           string // user | agent | contact
	SubjectID             string
	Role                  string // owner | moderator | member | observer
	Status                string // active | muted | left (defaults to active)
	ExternalHandle        string
	DisplayName           string
	AvatarRef             string
	NotificationLevel     string // all | mentions | muted (defaults to all)
	Meta                  json.RawMessage
	PreserveElevatedRole  bool // When true (self-join), preserves existing owner/moderator role
}

// UpdateParticipantInput defines mutable fields for PATCH participant.
type UpdateParticipantInput struct {
	Role              *string `json:"role,omitempty"`
	Status            *string `json:"status,omitempty"`
	NotificationLevel *string `json:"notification_level,omitempty"`
}

// MarkReadResult is returned by POST /api/v1/conversations/{id}/read.
type MarkReadResult struct {
	ConversationID string    `json:"conversation_id"`
	UserID         string    `json:"user_id"`
	LastReadSeq    int64     `json:"last_read_seq"`
	LastReadAt     time.Time `json:"last_read_at"`
}

// ConversationUnreadItem summarizes unread state for a single accessible conversation.
type ConversationUnreadItem struct {
	ConversationID      string `json:"conversation_id"`
	SpaceID             string `json:"space_id"`
	ProjectID           string `json:"-"`
	Kind                string `json:"kind"`
	Visibility          string `json:"visibility"`
	LastSeq             int64  `json:"last_seq"`
	LastReadSeq         int64  `json:"last_read_seq"`
	UnreadCount         int64  `json:"unread_count"`
	UnreadMentionsCount int64  `json:"unread_mentions_count"`
	NotificationLevel   string `json:"notification_level"`
}

// UnreadSummary aggregates unread counts across accessible conversations.
type UnreadSummary struct {
	TotalUnread         int64                    `json:"total_unread"`
	TotalUnreadMentions int64                    `json:"total_unread_mentions"`
	Items               []ConversationUnreadItem `json:"items"`
}

// UnreadSummaryFilter scopes GetUnreadSummary queries with ACL boundaries.
type UnreadSummaryFilter struct {
	OrgID             string
	SpaceID           string
	SpaceSlug         string
	AllowedSpaceIDs   []string
	ViewerUserID      string
	EnforcePrivateACL bool
}

// CompactConversationResult is returned by POST /api/v1/conversations/{id}/compact.
type CompactConversationResult struct {
	ConversationID        string `json:"conversation_id"`
	Compacted             bool   `json:"compacted"`
	CompactedMessages     int    `json:"compacted_messages"`
	KeptMessages          int    `json:"kept_messages"`
	EstimatedTokensBefore int    `json:"estimated_tokens_before"`
	EstimatedTokensAfter  int    `json:"estimated_tokens_after"`
	SummaryText           string `json:"summary_text"`
}

// Conversation represents a row in the unified `conversations` table.
type Conversation struct {
	ID                  string          `json:"id"`
	OrgID               string          `json:"org_id"`
	SpaceID             string          `json:"space_id"`
	SpaceSlug           string          `json:"space_slug,omitempty"`
	ProjectID           string          `json:"project_id,omitempty"`
	GroupID             string          `json:"group_id,omitempty"`
	Origin              string          `json:"origin"`
	SourceDriver        string          `json:"source_driver"`
	ChannelID           string          `json:"channel_id,omitempty"`
	ExternalThreadKey   string          `json:"external_thread_key,omitempty"`
	ContactKey          string          `json:"contact_key,omitempty"`
	Slug                string          `json:"slug"`
	Title               string          `json:"title"`
	Topic               string          `json:"topic,omitempty"`
	DescriptionMD       string          `json:"description_md,omitempty"`
	Icon                string          `json:"icon,omitempty"`
	Kind                string          `json:"kind"`
	Mode                string          `json:"mode"`
	Visibility          string          `json:"visibility"`
	Status              string          `json:"status"`
	PostingPolicy       string          `json:"posting_policy"`
	OwnerID             string          `json:"owner_id,omitempty"`
	Pinned              bool            `json:"pinned"`
	Policy              json.RawMessage `json:"policy"`
	MemoryMD            string          `json:"memory_md"`
	MemoryVersion       int             `json:"memory_version"`
	SummaryText         string          `json:"summary_text,omitempty"`
	PinnedMessageIDs    []int64         `json:"pinned_message_ids"`
	IngestState         json.RawMessage `json:"ingest_state"`
	ArchivedAt          *time.Time      `json:"archived_at,omitempty"`
	LastMessageAt       *time.Time      `json:"last_message_at,omitempty"`
	LastSeq             int64           `json:"last_seq"`
	CreatedAt           time.Time       `json:"created_at"`
	UpdatedAt           time.Time       `json:"updated_at"`
	UnreadCount         int64           `json:"unread_count"`
	UnreadMentionsCount int64           `json:"unread_mentions_count"`
	MyRole              string          `json:"my_role,omitempty"`
	NotificationLevel   string          `json:"notification_level,omitempty"`
	MemberCount         int             `json:"member_count"`
}

// Participant represents a row in `conversation_participants`.
type Participant struct {
	ID                string          `json:"id"`
	ConversationID    string          `json:"conversation_id"`
	SubjectType       string          `json:"subject_type"`
	SubjectID         string          `json:"subject_id"`
	Role              string          `json:"role"`
	Status            string          `json:"status"`
	ExternalHandle    string          `json:"external_handle,omitempty"`
	DisplayName       string          `json:"display_name,omitempty"`
	AvatarRef         string          `json:"avatar_ref,omitempty"`
	LastReadSeq       int64           `json:"last_read_seq"`
	NotificationLevel string          `json:"notification_level"`
	LastReadAt        *time.Time      `json:"last_read_at,omitempty"`
	Meta              json.RawMessage `json:"meta"`
	JoinedAt          time.Time       `json:"joined_at"`
	LeftAt            *time.Time      `json:"left_at,omitempty"`
}

// Message represents an append-only row in `conversation_messages`.
type Message struct {
	ID                   int64           `json:"id"`
	ConversationID       string          `json:"conversation_id"`
	Seq                  int64           `json:"seq"`
	ExternalMessageID    string          `json:"external_message_id,omitempty"`
	ExternalParentID     string          `json:"external_parent_id,omitempty"`
	Direction            string          `json:"direction"`
	SentAt               time.Time       `json:"sent_at"`
	EditedAt             *time.Time      `json:"edited_at,omitempty"`
	DeletedAt            *time.Time      `json:"deleted_at,omitempty"`
	SenderParticipantID  string          `json:"sender_participant_id,omitempty"`
	SenderType           string          `json:"sender_type"`
	MessageKind          string          `json:"message_kind"`
	ContentMD            string          `json:"content_md"`
	ContentJSON          json.RawMessage `json:"content_json,omitempty"`
	Mentions             []string        `json:"mentions"`
	Refs                 json.RawMessage `json:"refs"`
	Citations            json.RawMessage `json:"citations"`
	Reactions            json.RawMessage `json:"reactions"`
	ToolMeta             json.RawMessage `json:"tool_meta"`
	RunID                string          `json:"run_id,omitempty"`
	Status               string          `json:"status"`
	TokenUsage           json.RawMessage `json:"token_usage"`
	Error                string          `json:"error,omitempty"`
	Pinned               bool            `json:"pinned"`
	ParentMessageID      *int64          `json:"parent_message_id,omitempty"`
	BroadcastToChannel   bool            `json:"broadcast_to_channel,omitempty"`
	ReplyCount           int             `json:"reply_count,omitempty"`
	LastReplyAt          *time.Time      `json:"last_reply_at,omitempty"`
	LastReplySeq         int64           `json:"last_reply_seq,omitempty"`
	ThreadParticipantIDs []string        `json:"thread_participant_ids,omitempty"`
	ThreadStatus         string          `json:"thread_status,omitempty"`
	ThreadTitle          string          `json:"thread_title,omitempty"`
	ThreadSummary        string          `json:"thread_summary,omitempty"`
	CreatedAt            time.Time       `json:"created_at"`
	CompletedAt          *time.Time      `json:"completed_at,omitempty"`
	RedactedAt           *time.Time      `json:"redacted_at,omitempty"`
	// Deduplicated is true when AppendMessage matched an existing external_message_id.
	Deduplicated bool `json:"-"`
}

// AgentRun represents an execution record in `agent_runs`.
type AgentRun struct {
	ID                  string          `json:"id"`
	OrgID               string          `json:"org_id"`
	SpaceID             string          `json:"space_id"`
	ConversationID      string          `json:"conversation_id"`
	ParticipantID       string          `json:"participant_id,omitempty"`
	TriggeredByUserID   string          `json:"triggered_by_user_id,omitempty"`
	OwnerNode           string          `json:"owner_node"`
	ComputeNodeID       string          `json:"compute_node_id,omitempty"`
	Engine              string          `json:"engine"`
	ModelAlias          string          `json:"model_alias"`
	Mode                string          `json:"mode"`
	Status              string          `json:"status"`
	SessionDir          string          `json:"session_dir"`
	ParentRunID         string          `json:"parent_run_id,omitempty"`
	ThreadRootMessageID *int64          `json:"thread_root_message_id,omitempty"`
	ContextManifest     json.RawMessage `json:"context_manifest,omitempty"`
	ExecutionLocality   string          `json:"execution_locality"`
	BillingMode         string          `json:"billing_mode"`
	ExternalSessionID   string          `json:"external_session_id,omitempty"`
	RunnerMeta          json.RawMessage `json:"runner_meta,omitempty"`
	StartedAt           time.Time       `json:"started_at"`
	FinishedAt          *time.Time      `json:"finished_at,omitempty"`
	Error               string          `json:"error,omitempty"`
}

// CreateConversationInput defines parameters for creating a unified conversation.
type CreateConversationInput struct {
	OrgID               string
	SpaceID             string
	SpaceSlug           string // Optional alternative to SpaceID; resolved against spaces.slug
	ProjectID           string
	GroupID             string
	Origin              string // Defaults to "native"
	SourceDriver        string // Defaults to "fdbase"
	ChannelID           string
	ExternalThreadKey   string
	ContactKey          string
	Slug                string // Auto-generated if empty
	Title               string // Defaults to "New Conversation"
	Topic               string
	DescriptionMD       string
	Icon                string
	Kind                string // Defaults to "dm"
	Mode                string // Defaults to "mention" for channel, "direct" otherwise
	Visibility          string // Defaults to "private"
	Status              string // Defaults to "active"
	PostingPolicy       string // Defaults to "everyone"
	OwnerID             string
	OwnerDisplayName    string
	Pinned              bool
	Policy              json.RawMessage
	AgentID             string // Defaults to DefaultInternalAgentID (skipped for channel by default)
	AgentDisplayName    string // Defaults to DefaultInternalAgentName
	SkipDefaultAgent    bool   // Set true only when caller manages agent participants manually
	IncludeDefaultAgent bool   // Explicit opt-in to attach DefaultInternalAgentID when Kind == KindChannel
	ResidentAgentIDs    []string
	InitialMemberIDs    []string
	InitialParticipants []UpsertParticipantInput
}

// ListConversationsFilter filters conversations returned by ListConversations.
type ListConversationsFilter struct {
	OrgID             string
	SpaceID           string
	SpaceSlug         string
	AllowedSpaceIDs   []string
	ProjectID         string
	GroupID           string
	Kind              string
	Origin            string
	Visibility        string
	OwnerID           string
	Status            string
	ViewerUserID      string
	EnforcePrivateACL bool
	Limit             int
	Offset            int
}

// AppendMessageInput defines parameters for appending an immutable conversation message.
type AppendMessageInput struct {
	ConversationID      string
	ExternalMessageID   string
	ExternalParentID    string
	Direction           string // Defaults to "internal"
	SentAt              *time.Time
	SenderParticipantID string
	SenderType          string // Required: user | agent | contact | system
	MessageKind         string // Defaults to "text"
	ContentMD           string
	ContentJSON         json.RawMessage
	Mentions            []string
	Refs                json.RawMessage
	Citations           json.RawMessage
	Reactions           json.RawMessage
	ToolMeta            json.RawMessage
	RunID               string
	Status              string // Defaults to "complete"
	TokenUsage          json.RawMessage
	Error               string
	Pinned              bool
	ParentMessageID     *int64
}

// CreateRunInput defines parameters for creating an agent_runs execution record.
type CreateRunInput struct {
	OrgID             string
	SpaceID           string
	ConversationID    string
	ParticipantID     string
	TriggeredByUserID string
	OwnerNode         string
	ComputeNodeID     string
	Engine            string // Defaults to "pi"
	ModelAlias        string // Defaults to "default"
	Mode              string // Defaults to "execute"
	Status            string // Defaults to "queued"
	SessionDir          string
	ParentRunID         string
	ThreadRootMessageID *int64
	ContextManifest     json.RawMessage
	ExecutionLocality string // Defaults to "server_process"
	BillingMode       string // Defaults to "byok_api"
	ExternalSessionID string
	RunnerMeta        json.RawMessage // Defaults to "{}"
}

// UpdateRunSyncInput updates an agent_runs row during external run checkpoint or final sync.
type UpdateRunSyncInput struct {
	RunID             string
	Status            string
	Error             string
	ExternalSessionID string
	BillingMode       string
	RunnerMeta        json.RawMessage
}

// CompleteExternalRunInput carries checkpoint or final state from an externally executed
// run (e.g. desktop_local sidecar).
type CompleteExternalRunInput struct {
	ConversationID    string
	RunID             string
	LeaseEpoch        int64
	Phase             string // "checkpoint" | "final"
	Status            string // "running" for checkpoint; "completed" | "failed" | "aborted" for final
	ContentMD         string
	ContentJSON       json.RawMessage
	ToolMeta          json.RawMessage
	Citations         json.RawMessage
	TokenUsage        json.RawMessage
	ExternalMessageID string
	ExternalSessionID string
	RunnerMeta        json.RawMessage
	Error             string
	BillingMode       string
}

// CompleteExternalRunResult is returned by Service.CompleteExternalRun.
type CompleteExternalRunResult struct {
	Run          AgentRun `json:"run"`
	Message      *Message `json:"message,omitempty"`
	Deduplicated bool     `json:"deduplicated"`
}

// Actor identifies the authenticated caller triggering a conversation action.
type Actor struct {
	UserID            string
	OrgID             string
	DepartmentID      string
	DisplayName       string
	Role              string
	Locale            string
	Engine            string
	ModelAlias        string
	ComputeNodeID     string
	ComputeNodeSlug   string
	ExecutionLocality string
	BillingMode       string
	WorkDir           string
	SpaceModelPolicy  string
	ExternalMessageID string
	StreamingMode     string
	ContextManifest   json.RawMessage
	ParentRunID       string
	AgentProfileID    string
	AgentPolicy       *AgentPolicy
	Mentions          []string
	Temperature       *float64
	ReasoningEffort   string
}

// SendUserMessageResult is returned immediately by Service.SendUserMessage after
// persisting the user message and launching any asynchronous agent run.
type SendUserMessageResult struct {
	Conversation Conversation `json:"conversation"`
	UserMessage  Message      `json:"user_message"`
	Run          *AgentRun    `json:"run,omitempty"`
}

// KillSwitchResult summarizes the effect of KillSwitchAll.
type KillSwitchResult struct {
	OrgID         string   `json:"org_id,omitempty"`
	AbortedCount  int      `json:"aborted_count"`
	AbortedRunIDs []string `json:"aborted_run_ids"`
	ElapsedMs     int64    `json:"elapsed_ms"`
}

// StreamEvent is emitted over SSE with monotonically increasing Seq per conversation.
type StreamEvent struct {
	Seq            int64           `json:"seq"`
	ConversationID string          `json:"conversation_id,omitempty"`
	Type           string          `json:"type"`
	Timestamp      time.Time       `json:"timestamp"`
	Data           json.RawMessage `json:"data"`
	// preencoded caches the pre-serialized SSE wire frame shared across all subscribers in Publish.
	preencoded []byte `json:"-"`
}

// RunRequest carries execution context passed from Service to a Runner implementation.
type RunRequest struct {
	OrgID            string
	SpaceID          string
	SpaceModelPolicy string
	ComputeNodeSlug  string
	WorkDir          string
	Conversation     Conversation
	Run              AgentRun
	UserMessage      Message
	Actor            Actor
	Locale           string
	Mode             string
	ModelAlias       string
	StreamingMode    string
	AgentProfileID   string
	AgentPolicy      *AgentPolicy
	Temperature      *float64
	ReasoningEffort  string
	HITLApproval     HITLApprovalFunc
}

// RunEventType enumerates incremental events emitted by a Runner.
type RunEventType = drivers.RunEventType

const (
	RunEventThinkingDelta = drivers.RunEventThinkingDelta
	RunEventTextDelta     = drivers.RunEventTextDelta
	RunEventToolStart     = drivers.RunEventToolStart
	RunEventToolUpdate    = drivers.RunEventToolUpdate
	RunEventToolEnd       = drivers.RunEventToolEnd
	RunEventStatus        = drivers.RunEventStatus
)

// RunEvent is an incremental update emitted by Runner while executing a run.
type RunEvent = drivers.RunEvent

// RunResult is the terminal output returned by Runner.Run upon completion.
type RunResult = drivers.RunResult

// Runner abstracts the underlying agent execution engine (e.g. harness.Manager + RunTokenManager).
// Implementations MUST honor ctx cancellation promptly so AbortConversation and KillSwitchAll
// terminate within <= 3 seconds.
type Runner interface {
	Run(ctx context.Context, req RunRequest, emit func(RunEvent)) (RunResult, error)
}

// RunnerFunc adapts a plain function to the Runner interface.
type RunnerFunc func(ctx context.Context, req RunRequest, emit func(RunEvent)) (RunResult, error)

// Run invokes f.
func (f RunnerFunc) Run(ctx context.Context, req RunRequest, emit func(RunEvent)) (RunResult, error) {
	return f(ctx, req, emit)
}

// Store defines the persistence contract for the unified conversations microkernel domain.
type Store interface {
	CreateConversation(ctx context.Context, in CreateConversationInput) (Conversation, error)
	ListConversations(ctx context.Context, filter ListConversationsFilter) ([]Conversation, error)
	GetConversation(ctx context.Context, id string) (Conversation, error)
	UpdateConversationTitle(ctx context.Context, id, title string) (Conversation, error)
	UpdateConversationSummary(ctx context.Context, id, summaryText string) error
	DeleteConversation(ctx context.Context, id string) error
	ListParticipants(ctx context.Context, convID string) ([]Participant, error)
	AppendMessage(ctx context.Context, in AppendMessageInput) (Message, error)
	ListMessages(ctx context.Context, convID string, afterSeq int64, limit int) ([]Message, error)
	SearchMessages(ctx context.Context, convID, query string, limit int) ([]Message, error)
	CreateRun(ctx context.Context, in CreateRunInput) (AgentRun, error)
	GetRun(ctx context.Context, runID string) (AgentRun, error)
	UpdateRunStatus(ctx context.Context, runID, status, errMsg string) error
	UpdateRunSync(ctx context.Context, in UpdateRunSyncInput) (AgentRun, error)
	ListRuns(ctx context.Context, convID string) ([]AgentRun, error)
	AbortActiveRunsByConversation(ctx context.Context, convID, reason string) ([]string, error)
	AbortActiveRunsByOrg(ctx context.Context, orgID, reason string) ([]AbortedRunRef, error)
}

// AbortedRunRef pairs an aborted run ID with its conversation ID for SSE fan-out.
type AbortedRunRef struct {
	RunID          string
	ConversationID string
}

// ConversationMetaStore is an optional Store extension implemented by PGStore for updating
// conversation metadata (title, pinned, policy) and durable conversation memory_md.
type ConversationMetaStore interface {
	UpdateConversation(ctx context.Context, id string, in UpdateConversationInput) (Conversation, error)
	UpdateConversationMemory(ctx context.Context, id, memoryMD string) (Conversation, error)
}

// RunManifestStore is an optional Store extension implemented by PGStore for persisting
// the resolved ContextManifest JSON onto agent_runs.
type RunManifestStore interface {
	UpdateRunContextManifest(ctx context.Context, runID string, manifest json.RawMessage) error
}

// ExternalThreadStore is an optional Store extension implemented by PGStore for atomically
// finding or creating a channel conversation keyed by (space_id, source_driver, external_thread_key).
type ExternalThreadStore interface {
	EnsureExternalThreadConversation(ctx context.Context, in CreateConversationInput) (Conversation, error)
}

// ChannelGroupStore is an optional Store extension implemented by PGStore for managing
// space-scoped sidebar channel groups.
type ChannelGroupStore interface {
	CreateConversationGroup(ctx context.Context, in CreateConversationGroupInput) (ConversationGroup, error)
	ListConversationGroups(ctx context.Context, orgID, spaceID string) ([]ConversationGroup, error)
	GetConversationGroup(ctx context.Context, id string) (ConversationGroup, error)
	UpdateConversationGroup(ctx context.Context, id string, in UpdateConversationGroupInput) (ConversationGroup, error)
	DeleteConversationGroup(ctx context.Context, id string) error
}

// ParticipantStore is an optional Store extension implemented by PGStore for managing
// channel/conversation membership, roles, notification preferences, and join/leave flows.
type ParticipantStore interface {
	GetParticipantByID(ctx context.Context, id string) (Participant, error)
	GetParticipantBySubject(ctx context.Context, convID, subjectType, subjectID string) (Participant, error)
	UpsertParticipant(ctx context.Context, in UpsertParticipantInput) (Participant, error)
	UpdateParticipant(ctx context.Context, id string, in UpdateParticipantInput) (Participant, error)
	RemoveParticipant(ctx context.Context, id string) error
	LeaveConversation(ctx context.Context, convID, userID string) error
}

// ReadCursorStore is an optional Store extension implemented by PGStore for monotonic
// read cursors, unread mention summaries, and viewer-enriched conversation metadata.
type ReadCursorStore interface {
	MarkConversationRead(ctx context.Context, convID, userID string, seq int64) (MarkReadResult, error)
	GetUnreadSummary(ctx context.Context, filter UnreadSummaryFilter) (UnreadSummary, error)
	EnrichConversationForViewer(ctx context.Context, conv Conversation, viewerUserID string) (Conversation, error)
}
