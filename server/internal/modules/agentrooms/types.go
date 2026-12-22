package agentrooms

import (
	"encoding/json"
	"errors"
	"time"
)

// AgentProfile kinds matching 0001_mod_agent_rooms.sql CHECK constraints.
const (
	AgentKindInternal    = "internal"
	AgentKindExternalACP = "external_acp"
	AgentKindExternalMCP = "external_mcp"
	AgentKindWebhookBot  = "webhook_bot"
	AgentKindService     = "service"
)

// AgentProfile engines matching 0002_mod_agent_rooms_fabric.sql CHECK constraints.
const (
	EnginePi          = "pi"
	EngineACPOpenCode = "acp:opencode"
	EngineACPCodex    = "acp:codex"
	EngineACPOmp      = "acp:omp"
	EngineACPClaude   = "acp:claude"
	EngineACPDSH      = "acp:dsh"
	EngineACPGoose    = "acp:goose"
	EngineACPGemini   = "acp:gemini"
	EngineACPQwen     = "acp:qwen"
	EngineACPAgy      = "acp:agy"
	EngineMCP         = "mcp"
	EngineWebhook     = "webhook"
)

// AgentProfile billing modes matching 0002_mod_agent_rooms_fabric.sql CHECK constraints.
const (
	BillingModeBYOK      = "byok_api"
	BillingModeBYOS      = "byos_subscription"
	BillingModeLocalFree = "local_free"
)

// AgentProfile lifecycle statuses.
const (
	ProfileStatusActive   = "active"
	ProfileStatusDisabled = "disabled"
)

// Space model policies matching microkernel spaces.model_policy CHECK constraint.
const (
	SpaceModelPolicyAny       = "any"
	SpaceModelPolicyLocalOnly = "local_only"
)

// Multi-agent orchestration modes matching microkernel conversations.mode CHECK constraint.
const (
	ModeDirect            = "direct"
	ModeMention           = "mention"
	ModeRoundRobin        = "round_robin"
	ModeModerator         = "moderator"
	ModeParallelSynthesis = "parallel_synthesis"
	ModeDebate            = "debate"
	ModeRelay             = "relay"
)

// Supported user-exported chat history import formats (0 lines of unofficial reverse-engineering).
const (
	FormatWeChatJSON   = "wechat_json"
	FormatWhatsAppTXT  = "whatsapp_txt"
	FormatTelegramJSON = "telegram_json"
	FormatSlackJSON    = "slack_json"
)

// Safe orchestration & import defaults.
const (
	DefaultMaxAgentsPerTurn         = 4
	DefaultMaxRounds                = 3
	DefaultDailyBudgetCents         = 500
	DefaultMaxConsecutiveAgentTurns = 6
	DefaultMaxImportBytes           = 20 * 1024 * 1024 // 20 MiB
	DefaultKillSwitchTimeout        = 3 * time.Second
)

// Polymorphic document_chunks metadata for promoted chat messages.
const (
	PromotedSourceProvider = "conv"
	PromotedSourceKind     = "chat"
)

// Sentinel errors returned by mod-agent-rooms.
var (
	ErrInvalidInput         = errors.New("agentrooms: invalid input")
	ErrNotFound             = errors.New("agentrooms: not found")
	ErrConflict             = errors.New("agentrooms: conflict")
	ErrExternalAgentBlocked = errors.New("agentrooms: external agent blocked in local_only space")
	ErrLoopCircuitTripped   = errors.New("agentrooms: agent-to-agent loop circuit breaker tripped")
	ErrBudgetExceeded       = errors.New("agentrooms: room daily budget exceeded")
	ErrRoomStopped          = errors.New("agentrooms: room stopped by kill switch")
	ErrImportTooLarge       = errors.New("agentrooms: import payload exceeds maximum size limit")
	ErrUnsupportedFormat    = errors.New("agentrooms: unsupported chat export format")
)

// AgentProfile represents a reusable internal or external AI agent roster entry in `agent_profiles`.
type AgentProfile struct {
	ID            string          `json:"id"`
	OrgID         string          `json:"org_id"`
	SpaceID       string          `json:"space_id,omitempty"`
	Slug          string          `json:"slug"`
	Name          string          `json:"name"`
	Kind          string          `json:"kind"`
	Engine        string          `json:"engine"`
	BillingMode   string          `json:"billing_mode"`
	NodeSelector  json.RawMessage `json:"node_selector"`
	ModelAlias    string          `json:"model_alias,omitempty"`
	PersonaMD     string          `json:"persona_md"`
	AvatarRef     string          `json:"avatar_ref,omitempty"`
	Capabilities  json.RawMessage `json:"capabilities"`
	ToolScope     json.RawMessage `json:"tool_scope"`
	DefaultPolicy json.RawMessage `json:"default_policy"`
	Status        string          `json:"status"`
	CreatedBy     string          `json:"created_by,omitempty"`
	CreatedAt     time.Time       `json:"created_at"`
	UpdatedAt     time.Time       `json:"updated_at"`
}

// CreateProfileInput defines parameters for creating an agent_profiles record.
type CreateProfileInput struct {
	OrgID         string          `json:"org_id"`
	SpaceID       string          `json:"space_id,omitempty"`
	Slug          string          `json:"slug"`
	Name          string          `json:"name"`
	Kind          string          `json:"kind"`
	Engine        string          `json:"engine"`
	BillingMode   string          `json:"billing_mode,omitempty"`
	NodeSelector  json.RawMessage `json:"node_selector,omitempty"`
	ModelAlias    string          `json:"model_alias,omitempty"`
	PersonaMD     string          `json:"persona_md,omitempty"`
	AvatarRef     string          `json:"avatar_ref,omitempty"`
	Capabilities  json.RawMessage `json:"capabilities,omitempty"`
	ToolScope     json.RawMessage `json:"tool_scope,omitempty"`
	DefaultPolicy json.RawMessage `json:"default_policy,omitempty"`
	CreatedBy     string          `json:"created_by,omitempty"`
}

// UpdateProfileInput defines partial update fields for an existing agent_profiles record.
type UpdateProfileInput struct {
	Name          *string         `json:"name,omitempty"`
	Kind          *string         `json:"kind,omitempty"`
	Engine        *string         `json:"engine,omitempty"`
	BillingMode   *string         `json:"billing_mode,omitempty"`
	NodeSelector  json.RawMessage `json:"node_selector,omitempty"`
	ModelAlias    *string         `json:"model_alias,omitempty"`
	PersonaMD     *string         `json:"persona_md,omitempty"`
	AvatarRef     *string         `json:"avatar_ref,omitempty"`
	Capabilities  json.RawMessage `json:"capabilities,omitempty"`
	ToolScope     json.RawMessage `json:"tool_scope,omitempty"`
	DefaultPolicy json.RawMessage `json:"default_policy,omitempty"`
	Status        *string         `json:"status,omitempty"`
}

// ListProfilesFilter filters agent_profiles returned by ListProfiles.
type ListProfilesFilter struct {
	OrgID          string
	SpaceID        string
	IncludeOrgWide bool
	Kind           string
	Status         string
}

// RoomPolicy holds per-room governance limits enforced by the orchestrator.
type RoomPolicy struct {
	MaxAgentsPerTurn         int   `json:"max_agents_per_turn"`
	MaxRounds                int   `json:"max_rounds"`
	DailyBudgetCents         int64 `json:"daily_budget_cents"`
	MaxConsecutiveAgentTurns int   `json:"max_consecutive_agent_turns"`
	AllowExternalAgents      bool  `json:"allow_external_agents"`
	ContextBudgetTokens      int   `json:"context_budget_tokens,omitempty"`
}

// Normalize returns a copy of RoomPolicy with safe defaults populated for non-positive limits.
func (p RoomPolicy) Normalize() RoomPolicy {
	out := p
	if out.MaxAgentsPerTurn <= 0 {
		out.MaxAgentsPerTurn = DefaultMaxAgentsPerTurn
	}
	if out.MaxRounds <= 0 {
		out.MaxRounds = DefaultMaxRounds
	}
	if out.DailyBudgetCents <= 0 {
		out.DailyBudgetCents = DefaultDailyBudgetCents
	}
	if out.MaxConsecutiveAgentTurns <= 0 {
		out.MaxConsecutiveAgentTurns = DefaultMaxConsecutiveAgentTurns
	}
	return out
}
