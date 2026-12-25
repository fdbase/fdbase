package contracts

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/fdbase/fdbase/server/internal/platform/drivers"
)

// Execution locality, billing mode, space model policy, and HITL timeout constants
// aligned with Layer 0 drivers so Layer 2/3 callers need only import internal/ext/contracts.
const (
	LocalityServerProcess   = drivers.LocalityServerProcess
	LocalityServerContainer = drivers.LocalityServerContainer
	LocalityDesktopLocal    = drivers.LocalityDesktopLocal
	LocalityRemoteNode      = drivers.LocalityRemoteNode

	BillingModeBYOK      = drivers.BillingModeBYOK
	BillingModeBYOS      = drivers.BillingModeBYOS
	BillingModeLocalFree = drivers.BillingModeLocalFree

	SpaceModelPolicyAny       = drivers.SpaceModelPolicyAny
	SpaceModelPolicyLocalOnly = drivers.SpaceModelPolicyLocalOnly

	DefaultACPHITLTimeout = drivers.DefaultACPHITLTimeout
)

// AgentRunMode and AgentRunStatus constants shared across the Agent Execution Kernel and callers.
type AgentRunStatus = string

const (
	RunModeExecute  = "execute"
	RunModePlan     = "plan"
	RunModeDeepPlan = "deep_plan"

	RunStatusQueued          AgentRunStatus = "queued"
	RunStatusRunning         AgentRunStatus = "running"
	RunStatusWaitingApproval AgentRunStatus = "waiting_approval"
	RunStatusCompleted       AgentRunStatus = "completed"
	RunStatusAborted         AgentRunStatus = "aborted"
	RunStatusFailed          AgentRunStatus = "failed"

	ApprovalModeAuto         = "auto"
	ApprovalModeConfirmWrite = "confirm_write"
	ApprovalModeConfirmAll   = "confirm_all"

	SenderUser    = "user"
	SenderAgent   = "agent"
	SenderContact = "contact"
	SenderSystem  = "system"

	MessageStatusComplete = "complete"

	SyncPhaseCheckpoint = "checkpoint"
	SyncPhaseFinal      = "final"

	EventMessageCreated   = "message.created"
	EventStatus           = "status"
	EventContextCompacted = "context_compacted"

	// ConversationsModuleSlug is the canonical built-in module slug for optional mod-conversations.
	ConversationsModuleSlug = "conversations"
)

// Sentinel errors shared between internal/runtime/agent and internal/modules/conversations
// so errors.Is checks remain 100% identical across the kernel/module boundary.
var (
	ErrNotFound           = errors.New("conversations: not found")
	ErrConflict           = errors.New("conversations: conflict")
	ErrInvalid            = errors.New("conversations: invalid input")
	ErrAdmissionDenied    = errors.New("conversations: memory admission denied")
	ErrRunnerUnavailable  = errors.New("conversations: runner unavailable")
	ErrLocalOnlyViolation = errors.New("conversations: local_only space policy violation")
	ErrHITLTimeout        = drivers.ErrHITLTimeout
	ErrLeaseStale         = errors.New("conversations: run lease epoch is stale")
)

// Driver-aligned execution stream, HITL, runtime info, and compute-node bridge aliases.
type (
	RunEventType          = drivers.RunEventType
	RunEvent              = drivers.RunEvent
	RunResult             = drivers.RunResult
	HITLPermissionRequest = drivers.HITLPermissionRequest
	HITLPermissionDecision = drivers.HITLPermissionDecision
	HITLApprovalFunc      = drivers.HITLApprovalFunc
	RunnerCapabilities    = drivers.RunnerCapabilities
	RuntimeInfo           = drivers.RuntimeInfo
	RuntimeLister         = drivers.RuntimeLister
	RemoteInstalledAgent  = drivers.RemoteInstalledAgent
	RemoteLocalModel      = drivers.RemoteLocalModel
	OnlineComputeNode     = drivers.OnlineComputeNode
	RemoteDispatchRequest = drivers.RemoteDispatchRequest
	NodeDispatchBridge    = drivers.NodeDispatchBridge
	ComputeNodeBridge     = drivers.NodeDispatchBridge
)

// RunEventType constants re-exported from Layer 0 drivers.
const (
	RunEventThinkingDelta = drivers.RunEventThinkingDelta
	RunEventTextDelta     = drivers.RunEventTextDelta
	RunEventToolStart     = drivers.RunEventToolStart
	RunEventToolUpdate    = drivers.RunEventToolUpdate
	RunEventToolEnd       = drivers.RunEventToolEnd
	RunEventStatus        = drivers.RunEventStatus
)

// WithHITLApproval attaches a HITLApprovalFunc callback to ctx.
func WithHITLApproval(ctx context.Context, fn HITLApprovalFunc) context.Context {
	return drivers.WithHITLApproval(ctx, fn)
}

// HITLApprovalFromContext reads a HITLApprovalFunc attached to ctx, if any.
func HITLApprovalFromContext(ctx context.Context) HITLApprovalFunc {
	return drivers.HITLApprovalFromContext(ctx)
}

// FormatJSON encodes arbitrary payloads as json.RawMessage (returning nil for nil or marshal errors).
func FormatJSON(v any) json.RawMessage {
	if v == nil {
		return nil
	}
	b, err := json.Marshal(v)
	if err != nil {
		return nil
	}
	return b
}

// ToolDef describes a structured FDBase tool callable by the AI runtime.
type ToolDef struct {
	Name        string          `json:"name"`
	Description string          `json:"description"`
	Parameters  json.RawMessage `json:"parameters,omitempty"`
}

// CallerIdentity carries the authenticated caller's org, user, department, and role
// into tool executions (needed for L2 KB ACL intersection and DECISIONS #20).
type CallerIdentity struct {
	OrgID        string
	UserID       string
	DepartmentID string
	Role         string
}

// ToolInvocation carries scoped execution metadata and JSON arguments for a single tool call.
type ToolInvocation struct {
	OrgID                  string
	SpaceID                string
	SpaceSlug              string
	ProjectID              string
	ConversationID         string
	ConversationVisibility string
	UserID                 string
	UserRole               string
	CallerIdentity         CallerIdentity
	Locale                 string
	RunID                  string
	ToolCallID             string
	ToolName               string
	Arguments              json.RawMessage
}

// CitationRef links an AI answer back to a canonical fdb:// resource URI.
type CitationRef struct {
	URI     string `json:"uri"`
	Title   string `json:"title,omitempty"`
	Kind    string `json:"kind,omitempty"`
	Snippet string `json:"snippet,omitempty"`
}

// ToolResult is returned by ToolExecutor.ExecuteTool.
type ToolResult struct {
	Content   string          `json:"content"`
	Citations []CitationRef   `json:"citations,omitempty"`
	Data      json.RawMessage `json:"data,omitempty"`
	IsError   bool            `json:"is_error,omitempty"`
}

// AgentPolicy carries resolved AI Employee (AgentProfile) instructions, skill bindings,
// tool whitelist/blacklist, MCP server bindings, approval level, and context budget into
// the Agent Execution Kernel without importing internal/modules/*.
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

// SkillPrompt represents an enabled Space or Organization SKILL.md instruction.
type SkillPrompt struct {
	Slug         string   `json:"slug"`
	Name         string   `json:"name"`
	Description  string   `json:"description,omitempty"`
	PromptMD     string   `json:"prompt_md,omitempty"`
	Triggers     []string `json:"triggers,omitempty"`
	AllowedTools []string `json:"allowed_tools,omitempty"`
	Activated    bool     `json:"activated,omitempty"`
}

// Conversation represents a pure data transfer snapshot of a conversation context.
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

// Message represents a pure data transfer snapshot of a conversation message.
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

// Actor identifies the authenticated caller triggering an agent execution or conversation action.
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

// ListConversationsFilter filters conversations returned by ConversationReadStore.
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

// AgentRunRequest carries execution context passed into any Agent Execution Kernel Runner.
type AgentRunRequest struct {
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

// RunRequest aliases AgentRunRequest for concise cross-package usage.
type RunRequest = AgentRunRequest

// ToolExecutor lists and executes FDBase tools for an agent run without importing internal/modules/*.
type ToolExecutor interface {
	ListTools(ctx context.Context, req AgentRunRequest) []ToolDef
	ExecuteTool(ctx context.Context, inv ToolInvocation) (ToolResult, error)
}

// PromptContext holds contextual grounding assembled before a run begins.
type PromptContext struct {
	History          []Message     `json:"history,omitempty"`
	ProjectContextMD string        `json:"project_context_md,omitempty"`
	Skills           []SkillPrompt `json:"skills,omitempty"`
	WorkspaceSummary string        `json:"workspace_summary,omitempty"`
	SpaceMemoryMD    string        `json:"space_memory_md,omitempty"`
	ConvMemoryMD     string        `json:"conv_memory_md,omitempty"`
	SummaryText      string        `json:"summary_text,omitempty"`
	PersonaMD        string        `json:"persona_md,omitempty"`
	MCPServersUsed   []string      `json:"mcp_servers_used,omitempty"`
}

// ContextProvider assembles multi-turn history, Project Context Pack markdown,
// active Space/Org Skills prompts, and workspace summary for an AgentRunRequest.
type ContextProvider interface {
	BuildContext(ctx context.Context, req AgentRunRequest) (PromptContext, error)
}

// ContextProviderFunc adapts a plain function to ContextProvider.
type ContextProviderFunc func(ctx context.Context, req AgentRunRequest) (PromptContext, error)

// BuildContext invokes f.
func (f ContextProviderFunc) BuildContext(ctx context.Context, req AgentRunRequest) (PromptContext, error) {
	return f(ctx, req)
}

// Runner abstracts the underlying agent execution engine.
// Implementations MUST honor ctx cancellation promptly so Abort and KillSwitch terminate quickly.
type Runner interface {
	Run(ctx context.Context, req AgentRunRequest, emit func(RunEvent)) (RunResult, error)
}

// RunnerFunc adapts a plain function to the Runner interface.
type RunnerFunc func(ctx context.Context, req AgentRunRequest, emit func(RunEvent)) (RunResult, error)

// Run invokes f.
func (f RunnerFunc) Run(ctx context.Context, req AgentRunRequest, emit func(RunEvent)) (RunResult, error) {
	return f(ctx, req, emit)
}

// ProbeResult carries the live availability and capability snapshot of a runner or CLI binary.
type ProbeResult struct {
	Available bool               `json:"available"`
	AuthReady bool               `json:"auth_ready"`
	Version   string             `json:"version,omitempty"`
	Binary    string             `json:"binary,omitempty"`
	NodeSlug  string             `json:"node_slug,omitempty"`
	Error     string             `json:"error,omitempty"`
	Caps      RunnerCapabilities `json:"capabilities"`
}

// AgentRunner embeds Runner while adding engine identity, capability introspection, and probing.
type AgentRunner interface {
	Runner
	Engine() string
	Capabilities() RunnerCapabilities
	Probe(ctx context.Context) ProbeResult
}

// ConversationSummaryStore is the narrow persistence contract used by GatewayRunner when
// persisting rolled-up conversation summaries outside conversations.Service.
type ConversationSummaryStore interface {
	UpdateConversationSummary(ctx context.Context, id, summaryText string) error
}

// ConversationReadStore is the narrow read-only contract used by toolproviders, search,
// and workflowexec without importing internal/modules/conversations.
type ConversationReadStore interface {
	ListConversations(ctx context.Context, filter ListConversationsFilter) ([]Conversation, error)
	GetConversation(ctx context.Context, id string) (Conversation, error)
	ListMessages(ctx context.Context, convID string, afterSeq int64, limit int) ([]Message, error)
}

// ConversationContextStore combines ConversationReadStore and ConversationSummaryStore
// for AI wiring and GatewayRunner context assembly without importing internal/modules/conversations.
type ConversationContextStore interface {
	ConversationReadStore
	ConversationSummaryStore
}

// ConversationEventPublisher abstracts publishing live conversation SSE events without
// importing internal/modules/conversations.
type ConversationEventPublisher interface {
	PublishEvent(convID, eventType string, payload any)
}

// CreateRunInput defines parameters for creating a core `agent_runs` execution record.
type CreateRunInput struct {
	OrgID               string
	SpaceID             string
	ConversationID      string // Optional UUID for conversation-scoped runs; empty for headless runs.
	ParticipantID       string
	TriggeredByUserID   string
	OwnerNode           string
	ComputeNodeID       string
	Engine              string // Defaults to "pi"
	ModelAlias          string // Defaults to "default"
	Mode                string // Defaults to "execute"
	Status              string // Defaults to "queued"
	SessionDir          string
	ParentRunID         string
	ThreadRootMessageID *int64
	ContextManifest     json.RawMessage
	ExecutionLocality   string // Defaults to "server_process"
	BillingMode         string // Defaults to "byok_api"
	ExternalSessionID   string
	RunnerMeta          json.RawMessage // Defaults to "{}"
}

// UpdateRunSyncInput updates an `agent_runs` row during external run checkpoint or final sync.
type UpdateRunSyncInput struct {
	RunID             string
	Status            string
	Error             string
	ExternalSessionID string
	BillingMode       string
	RunnerMeta        json.RawMessage
	// OnlyIfActive guards the UPDATE with `status IN ('queued', 'running', 'waiting_approval')`
	// so concurrent aborts or duplicate final syncs cannot resurrect or double-finalize a run.
	OnlyIfActive bool
}

// ListRunsFilter filters `agent_runs` records returned by ListRunsByFilter.
type ListRunsFilter struct {
	OrgID                  string
	SpaceID                string
	AllowedSpaceIDs        []string
	ConversationID         string
	Status                 string
	PrivateConvOwnerUserID string
	Limit                  int
	Offset                 int
}

// AbortedRunRef pairs an aborted run ID with its optional conversation ID for SSE fan-out.
type AbortedRunRef struct {
	RunID          string
	ConversationID string
}

// KillSwitchResult summarizes the effect of an organization-wide agent Kill Switch.
type KillSwitchResult struct {
	OrgID         string   `json:"org_id,omitempty"`
	AbortedCount  int      `json:"aborted_count"`
	AbortedRunIDs []string `json:"aborted_run_ids"`
	ElapsedMs     int64    `json:"elapsed_ms"`
}

// ChannelInboundConversationInput carries normalized inbound channel metadata
// from mod-channels to an optional conversations provider via Layer 2 contracts.
type ChannelInboundConversationInput struct {
	OrgID             string
	SpaceSlug         string
	SourceDriver      string
	ChannelID         string
	ExternalThreadKey string
	SenderHandle      string
	SenderName        string
	ExternalMessageID string
	ContentMarkdown   string
}

// ChannelInboundConversationResult returns the persisted conversation/message metadata.
type ChannelInboundConversationResult struct {
	ConversationID string
	MessageSeq     int64
	Deduplicated   bool
}

// ChannelConversationSink decouples bootstrap/slices_foundation.go's channel inbound adapter
// from concrete internal/modules/conversations types.
type ChannelConversationSink interface {
	RecordChannelInbound(ctx context.Context, in ChannelInboundConversationInput) (ChannelInboundConversationResult, error)
}
