package contracts

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// Canonical Cordis capability token IDs and CloudEvents v1.0 types for ADR-0006 P2/P4
// workspace & optional-module decoupling (zero internal/modules/* imports, Rule 9b).
const (
	TokenIDContextPackContributor = "mod.svc.context_pack_contributor"
	TokenIDSkillCatalogReader     = "mod.svc.skill_catalog_reader"
	TokenIDCloudAssetFetcher      = "mod.svc.cloud_asset_fetcher"
	TokenIDSpaceAccessResolver    = "mod.svc.space_access_resolver"
	TokenIDIMChannelCardPoster    = "mod.svc.im_channel_card_poster"
	TokenIDAgentProfileReader     = "mod.svc.agent_profile_reader"
	TokenIDAgentRoomRunnerBridge  = "mod.svc.agent_room_runner_bridge"

	// Standard CloudEvents v1.0 event types emitted by the control plane and subscribed
	// lazily by mod-channels when active (auto-unsubscribed LIFO on deactivation).
	EventSystemUpdateNotice    = "system.update.notice"
	EventApprovalCardRequested = "approval.card.requested"
)

// ErrAgentRoomRunnerNotApplicable signals that an AgentRoomRunnerBridge tier cannot handle
// the requested engine/node so the caller should fall through to the next execution tier.
var ErrAgentRoomRunnerNotApplicable = errors.New("contracts: agent room runner not applicable")

// --- Context Pack & Progressive Skills Discovery (P2) ---

// ContextEvidenceItem is a business-neutral cited evidence entry supplied to context pack builders
// and markdown renderers without importing internal/modules/projects or internal/modules/kb.
type ContextEvidenceItem struct {
	ID        string `json:"id,omitempty"`
	Kind      string `json:"kind,omitempty"`
	Title     string `json:"title"`
	Content   string `json:"content"`
	Citation  string `json:"citation"`
	Authority string `json:"authority,omitempty"`
	Freshness string `json:"freshness,omitempty"`
	SourceRev string `json:"source_rev,omitempty"`
}

// ContextEvidenceFetcher retrieves workspace evidence items (e.g. via KB hybrid search)
// for a given org/space/query without coupling optional contributors to internal/modules/kb.
type ContextEvidenceFetcher func(ctx context.Context, orgID, spaceID, query string) ([]ContextEvidenceItem, error)

// ContextPackSection represents one ordered section in a neutral ContextPackDocument.
type ContextPackSection struct {
	Key   string
	Title string
	Items []ContextEvidenceItem
}

// ContextPackDocument is a business-neutral context pack representation for Markdown rendering.
type ContextPackDocument struct {
	L1Invariants []string
	Sections     []ContextPackSection
}

// ContextPackRequest carries prompt-context lookup parameters passed by compose/aiwiring
// to any dynamically discovered ContextPackContributor in the Cordis Container.
type ContextPackRequest struct {
	OrgID           string
	SpaceID         string
	SpaceSlug       string
	ConversationID  string
	ProjectID       string
	CallerUserID    string
	CallerRole      string
	Query           string
	BudgetTokens    int
	EvidenceFetcher ContextEvidenceFetcher
}

// ContextPackContributor is the narrow Layer 2 SPI implemented by optional modules
// (e.g. mod-projects) to contribute prompt context Markdown during AI turns.
type ContextPackContributor interface {
	BuildContextPackMarkdown(ctx context.Context, req ContextPackRequest) (string, error)
}

// ContextPackContributorFunc adapts a plain function into ContextPackContributor.
type ContextPackContributorFunc func(ctx context.Context, req ContextPackRequest) (string, error)

func (f ContextPackContributorFunc) BuildContextPackMarkdown(ctx context.Context, req ContextPackRequest) (string, error) {
	if f == nil {
		return "", nil
	}
	return f(ctx, req)
}

// SkillEntry carries minimal skill metadata for progressive disclosure without importing devstudio.
type SkillEntry struct {
	Slug        string
	Name        string
	Description string
	ContentMD   string
}

// SkillCatalogReader lists enabled workspace skills for progressive prompt disclosure.
type SkillCatalogReader interface {
	ListEnabledSkills(ctx context.Context, orgID, spaceID string, limit int) ([]SkillEntry, error)
}

// --- Agent Rooms Runner Bridge (P2) ---

// AgentRoomMessage is a business-neutral room message snapshot exchanged between
// compose/aiwiring and mod-agent-rooms without compile-time module coupling.
type AgentRoomMessage struct {
	ID                  int64           `json:"id"`
	ConversationID      string          `json:"conversation_id"`
	Seq                 int64           `json:"seq"`
	ExternalMessageID   string          `json:"external_message_id,omitempty"`
	Direction           string          `json:"direction"`
	SenderParticipantID string          `json:"sender_participant_id,omitempty"`
	SenderType          string          `json:"sender_type"`
	SenderAgentID       string          `json:"sender_agent_id,omitempty"`
	SenderSlug          string          `json:"sender_slug,omitempty"`
	MessageKind         string          `json:"message_kind"`
	ContentMD           string          `json:"content_md"`
	Mentions            []string        `json:"mentions"`
	TokenUsage          json.RawMessage `json:"token_usage,omitempty"`
	RunID               string          `json:"run_id,omitempty"`
	SentAt              time.Time       `json:"sent_at"`
}

// AgentRoomPriorOutput summarizes an earlier participant's turn in the current room round.
type AgentRoomPriorOutput struct {
	Round     int
	StepRole  string
	AgentID   string
	AgentSlug string
	AgentName string
	ContentMD string
}

// AgentRoomTurnRequest is the business-neutral turn request passed to AgentRoomRunnerBridge.
type AgentRoomTurnRequest struct {
	OrgID          string
	SpaceID        string
	ConversationID string
	Mode           string
	Round          int
	StepRole       string
	Prompt         string
	Agent          AgentProfileBridgeSnapshot
	History        []AgentRoomMessage
	PriorOutputs   []AgentRoomPriorOutput
}

// AgentRoomTurnResponse is the business-neutral turn response returned by AgentRoomRunnerBridge.
type AgentRoomTurnResponse struct {
	ContentMD        string
	PromptTokens     int64
	CompletionTokens int64
	CostCents        int64
	Mentions         []string
	AssignedAgents   []string
}

// AgentRoomMessagePublisher publishes appended room messages to live SSE subscribers.
type AgentRoomMessagePublisher func(ctx context.Context, msg AgentRoomMessage)

// AgentRoomRunnerBridge decouples compose/aiwiring from internal/modules/agentrooms while
// exposing RunnerRegistry dispatch, Gateway tool-calling completion, and grounded local fallback.
type AgentRoomRunnerBridge interface {
	RunWithRunner(ctx context.Context, req AgentRoomTurnRequest, prompt string) (AgentRoomTurnResponse, error)
	CompleteWithGateway(ctx context.Context, req AgentRoomTurnRequest, systemPrompt, userPrompt string) (AgentRoomTurnResponse, error)
	BuildGroundedFallback(ctx context.Context, req AgentRoomTurnRequest) (AgentRoomTurnResponse, error)
}

// --- Workflow Executor & Channels / AgentProfiles Decoupling (P4 ① & ③) ---

// AgentProfileReader is the narrow read-only contract consumed by compose/workflowexec to
// optionally enrich agent_prompt steps without importing internal/modules/agentrooms.
// Any contracts.AgentProfileLookupBridge satisfies AgentProfileReader automatically.
type AgentProfileReader interface {
	GetProfile(ctx context.Context, orgID, profileID string) (*AgentProfileBridgeSnapshot, error)
}

// ExternalChannelDeliveryResult reports per-channel IM card delivery status without
// importing internal/modules/channels.
type ExternalChannelDeliveryResult struct {
	Slug          string `json:"slug"`
	Transport     string `json:"transport,omitempty"`
	Tier          string `json:"tier,omitempty"`
	ExternalMsgID string `json:"external_msg_id,omitempty"`
	OK            bool   `json:"ok"`
	Error         string `json:"error,omitempty"`
}

// IMChannelCardPoster is the narrow Layer 2 SPI implemented by mod-channels for delivering
// AbstractCardIR notifications to specific IM channels or broadcasting across active channels.
type IMChannelCardPoster interface {
	SendCardToChannel(ctx context.Context, orgID, channelSlug, threadKey string, card *extsdk.AbstractCardIR) (ExternalChannelDeliveryResult, error)
	BroadcastApprovalCard(ctx context.Context, card *extsdk.AbstractCardIR) ([]ExternalChannelDeliveryResult, error)
}

// SystemUpdateNoticeEvent is the CloudEvents v1.0 payload for `system.update.notice`.
type SystemUpdateNoticeEvent struct {
	NoticeKey      string   `json:"notice_key,omitempty"`
	Kind           string   `json:"kind"`
	Severity       string   `json:"severity,omitempty"`
	Title          string   `json:"title"`
	Summary        string   `json:"summary"`
	CurrentVersion string   `json:"current_version,omitempty"`
	TargetVersion  string   `json:"target_version,omitempty"`
	DeployMode     string   `json:"deploy_mode,omitempty"`
	MigrationRisk  string   `json:"migration_risk,omitempty"`
	Highlights     []string `json:"highlights,omitempty"`
	CVEIDs         []string `json:"cve_ids,omitempty"`
	ActionURL      string   `json:"action_url,omitempty"`
	Force          bool     `json:"force,omitempty"`
}

// ApprovalCardRequestedEvent is the CloudEvents v1.0 payload for `approval.card.requested`.
type ApprovalCardRequestedEvent struct {
	ApprovalID string                 `json:"approval_id"`
	OrgID      string                 `json:"org_id,omitempty"`
	SpaceID    string                 `json:"space_id,omitempty"`
	PublicURL  string                 `json:"public_url,omitempty"`
	Card       *extsdk.AbstractCardIR `json:"card"`
}

// --- Collab Resource Access & CloudAssetFetcher Reactive Injection (P4 ② & ④) ---

// SpaceAccessResolver enforces module-owned resource ACLs (e.g. private project membership)
// for an arbitrary fdb:// resource URI without coupling callers to concrete module services.
// Returning nil allows access (or indicates the resolver does not own the URI).
type SpaceAccessResolver interface {
	CheckURIAccess(ctx context.Context, rawURI string, write bool) error
}

// SpaceAccessResolverFunc adapts a plain function into SpaceAccessResolver.
type SpaceAccessResolverFunc func(ctx context.Context, rawURI string, write bool) error

func (f SpaceAccessResolverFunc) CheckURIAccess(ctx context.Context, rawURI string, write bool) error {
	if f == nil {
		return nil
	}
	return f(ctx, rawURI, write)
}

// CloudAssetFetcher retrieves raw bytes for an externally mounted cloud asset
// (e.g. from mod-cloud-assets) via Cordis reactive token injection into kb.VFSService.
type CloudAssetFetcher interface {
	FetchAsset(ctx context.Context, storageID, externalID string) ([]byte, error)
}
