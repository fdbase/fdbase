package contracts

import (
	"context"
	"encoding/json"
	"errors"
	"time"
)

// Sentinel errors returned by Layer 2 synergy SPI bridges so sibling bricks and
// compose/synergy can map domain errors without importing internal/modules/*.
var (
	ErrSynergyNotFound  = errors.New("contracts: synergy resource not found")
	ErrSynergyForbidden = errors.New("contracts: synergy access forbidden")
	ErrSynergyInvalid   = errors.New("contracts: invalid synergy input")
	ErrSynergyConflict  = errors.New("contracts: synergy resource conflict")
)

// Canonical Cordis capability token IDs & version for 4-in-1 native synergy L2 SPI bridges.
// Kept as pure string constants here (zero internal/modules/* or internal/ext/runtime import,
// respecting Rule 9b) so internal/compose/synergy, internal/bootstrap, and Layer 3 plugins
// share one authoritative ID set.
const (
	SynergyTokenVersion = "v2"

	TokenIDThreadContextReader     = "mod.svc.synergy.thread_context_reader"
	TokenIDChannelCardPoster       = "mod.svc.synergy.channel_card_poster"
	TokenIDKBDocumentGateway       = "mod.svc.synergy.kb_document_gateway"
	TokenIDAgentProfileProvisioner = "mod.svc.synergy.agent_profile_provisioner"
	TokenIDKBPathACLChecker        = "mod.svc.synergy.kb_path_acl_checker"
	TokenIDKBCollectionLookup      = "mod.svc.synergy.kb_collection_lookup"
	TokenIDKBGapLookup             = "mod.svc.synergy.kb_gap_lookup"
)

// ThreadMessage represents one normalized message inside an authorized Thread transcript.
type ThreadMessage struct {
	MessageID   int64     `json:"message_id"`
	Seq         int64     `json:"seq"`
	SenderType  string    `json:"sender_type"`
	SenderID    string    `json:"sender_id,omitempty"`
	SenderLabel string    `json:"sender_label,omitempty"`
	MessageKind string    `json:"message_kind,omitempty"`
	ContentMD   string    `json:"content_md"`
	SentAt      time.Time `json:"sent_at"`
}

// ThreadTranscript carries an authorization-checked Thread snapshot returned by
// ThreadContextReader.ReadAuthorizedThread for AI distillation or cross-brick context.
type ThreadTranscript struct {
	OrgID          string          `json:"org_id"`
	SpaceID        string          `json:"space_id"`
	SpaceSlug      string          `json:"space_slug,omitempty"`
	ConversationID string          `json:"conversation_id"`
	ChannelSlug    string          `json:"channel_slug,omitempty"`
	ChannelTitle   string          `json:"channel_title,omitempty"`
	Visibility     string          `json:"visibility,omitempty"` // "space" | "private"
	RootMessageID  int64           `json:"root_message_id"`
	ThreadURI      string          `json:"thread_uri,omitempty"`
	Messages       []ThreadMessage `json:"messages"`
	Truncated      bool            `json:"truncated,omitempty"`
}

// ChannelAudience describes the visibility & audience boundary of a Topic Channel
// used for ACL-aware notification downgrade and approval-scope ownership checks.
type ChannelAudience struct {
	OrgID             string   `json:"org_id"`
	SpaceID           string   `json:"space_id"`
	SpaceSlug         string   `json:"space_slug,omitempty"`
	ConversationID    string   `json:"conversation_id"`
	ChannelSlug       string   `json:"channel_slug,omitempty"`
	Title             string   `json:"title,omitempty"`
	Visibility        string   `json:"visibility"` // "space" | "private"
	MemberUserIDs     []string `json:"member_user_ids,omitempty"`
	DefaultAgentSlugs []string `json:"default_agent_slugs,omitempty"`
}

// ThreadContextReader is the Layer 2 SPI implemented by ext-conversations for reading
// permission-checked Thread transcripts and channel audience boundaries without cross-module imports.
type ThreadContextReader interface {
	ReadAuthorizedThread(ctx context.Context, orgID, spaceID, callerUserID, convID string, rootMsgID int64, maxMsgs int) (*ThreadTranscript, error)
	GetChannelAudience(ctx context.Context, orgID, spaceID, convIDOrSlug string) (*ChannelAudience, error)
}

// PostChannelCardInput describes a structured message/card (artifact, approval, or summary)
// posted into a channel or Thread via ChannelCardPoster.
type PostChannelCardInput struct {
	OrgID          string          `json:"org_id"`
	SpaceID        string          `json:"space_id"`
	ConversationID string          `json:"conversation_id"`
	RootMessageID  int64           `json:"root_message_id,omitempty"`
	SenderType     string          `json:"sender_type,omitempty"` // "system" | "agent" | "user"
	SenderID       string          `json:"sender_id,omitempty"`
	MessageKind    string          `json:"message_kind"` // "artifact" | "approval" | "summary" | "text"
	ContentMD      string          `json:"content_md,omitempty"`
	ContentJSON    json.RawMessage `json:"content_json,omitempty"`
	Mentions       []string        `json:"mentions,omitempty"`
	DedupeKey      string          `json:"dedupe_key,omitempty"`
	EventDepth     int             `json:"event_depth,omitempty"`
}

// PostedMessageRef identifies a structured message created or deduplicated by ChannelCardPoster.
type PostedMessageRef struct {
	ConversationID string    `json:"conversation_id"`
	MessageID      int64     `json:"message_id"`
	Seq            int64     `json:"seq"`
	RootMessageID  int64     `json:"root_message_id,omitempty"`
	URI            string    `json:"uri,omitempty"`
	Deduplicated   bool      `json:"deduplicated,omitempty"`
	CreatedAt      time.Time `json:"created_at,omitempty"`
}

// UpdateApprovalCardInput atomically updates an inline HITL approval card state inside a Thread.
type UpdateApprovalCardInput struct {
	OrgID          string          `json:"org_id"`
	SpaceID        string          `json:"space_id"`
	ConversationID string          `json:"conversation_id"`
	RootMessageID  int64           `json:"root_message_id,omitempty"`
	ApprovalID     string          `json:"approval_id"`
	Status         string          `json:"status"` // "pending" | "approved" | "rejected" | "expired" | "cancelled"
	Decision       string          `json:"decision,omitempty"`
	DecidedBy      string          `json:"decided_by,omitempty"`
	DecisionNote   string          `json:"decision_note,omitempty"`
	DecidedSummary string          `json:"decided_summary,omitempty"`
	ContentJSON    json.RawMessage `json:"content_json,omitempty"`
	DecidedAt      *time.Time      `json:"decided_at,omitempty"`
}

// EnsureChannelInput declaratively provisions or reconciles a Topic Channel (e.g. from L4 Fit-Out).
type EnsureChannelInput struct {
	OrgID               string   `json:"org_id"`
	SpaceID             string   `json:"space_id"`
	Slug                string   `json:"slug"`
	Title               string   `json:"title"`
	Topic               string   `json:"topic,omitempty"`
	ChannelGroup        string   `json:"channel_group,omitempty"`
	Visibility          string   `json:"visibility,omitempty"` // "space" | "private"
	DefaultAgentSlugs   []string `json:"default_agent_slugs,omitempty"`
	AgentWakePolicy     string   `json:"agent_wake_policy,omitempty"` // "mention_only" | "keyword"
	KBGovernanceEvents  []string `json:"kb_governance_events,omitempty"`
	SourceFitoutSlug    string   `json:"source_fitout_slug,omitempty"`
	SourceFitoutVersion string   `json:"source_fitout_version,omitempty"`
	PreserveTenantEdits bool     `json:"preserve_tenant_edits,omitempty"`
	ActorID             string   `json:"actor_id,omitempty"`
}

// ChannelRef identifies a Topic Channel provisioned or matched by EnsureDeclarativeChannel.
type ChannelRef struct {
	ConversationID string `json:"conversation_id"`
	SpaceID        string `json:"space_id"`
	Slug           string `json:"slug"`
	Title          string `json:"title"`
	Visibility     string `json:"visibility"`
	URI            string `json:"uri,omitempty"`
	Created        bool   `json:"created,omitempty"`
	Preserved      bool   `json:"preserved,omitempty"`
}

// ChannelCardPoster is the Layer 2 SPI implemented by ext-conversations for posting
// structured cards, updating inline HITL approval cards, and ensuring declarative channels.
type ChannelCardPoster interface {
	PostStructuredMessage(ctx context.Context, in PostChannelCardInput) (*PostedMessageRef, error)
	UpdateApprovalCardState(ctx context.Context, in UpdateApprovalCardInput) error
	EnsureDeclarativeChannel(ctx context.Context, in EnsureChannelInput) (*ChannelRef, error)
}

// CreateKBDraftInput creates a draft-only Enterprise KB document (never bypassing HITL publish approval).
type CreateKBDraftInput struct {
	OrgID             string   `json:"org_id"`
	SpaceID           string   `json:"space_id"`
	SpaceSlug         string   `json:"space_slug,omitempty"`
	RelPath           string   `json:"rel_path"`
	Title             string   `json:"title"`
	ContentMD         string   `json:"content_md"`
	SourceURI         string   `json:"source_uri,omitempty"`
	CollectionSlug    string   `json:"collection_slug,omitempty"`
	OwnerID           string   `json:"owner_id,omitempty"`
	ReviewerIDs       []string `json:"reviewer_ids,omitempty"`
	ACLLevel          string   `json:"acl_level,omitempty"` // "space" | "restricted"
	AllowedPrincipals []string `json:"allowed_principals,omitempty"`
	Tags              []string `json:"tags,omitempty"`
	ActorID           string   `json:"actor_id,omitempty"`
}

// KBDocRef identifies a Knowledge Base document created, updated, or preserved via KBDocumentGateway.
type KBDocRef struct {
	FileID          string `json:"file_id"`
	SpaceID         string `json:"space_id"`
	SpaceSlug       string `json:"space_slug,omitempty"`
	RelPath         string `json:"rel_path"`
	Title           string `json:"title"`
	URI             string `json:"uri"`
	LifecycleStatus string `json:"lifecycle_status"` // "draft" | "in_review" | "published" | "deprecated"
	VersionNo       int    `json:"version_no,omitempty"`
	ACLLevel        string `json:"acl_level,omitempty"`
	Created         bool   `json:"created,omitempty"`
	DraftProposal   bool   `json:"draft_proposal,omitempty"`
	Preserved       bool   `json:"preserved,omitempty"`
}

// EffectiveKBSearchInput queries published/effective KB content with pre-filtered principal intersection.
type EffectiveKBSearchInput struct {
	OrgID            string   `json:"org_id"`
	SpaceID          string   `json:"space_id,omitempty"`
	AllowedSpaceIDs  []string `json:"allowed_space_ids,omitempty"`
	Query            string   `json:"query"`
	CollectionSlugs  []string `json:"collection_slugs,omitempty"`
	CallerPrincipals []string `json:"caller_principals,omitempty"`
	EffectiveOnly    bool     `json:"effective_only"`
	TopK             int      `json:"top_k,omitempty"`
}

// EffectiveKBHit is a single ACL-filtered effective knowledge search result.
type EffectiveKBHit struct {
	FileID      string  `json:"file_id"`
	SpaceID     string  `json:"space_id"`
	SpaceSlug   string  `json:"space_slug,omitempty"`
	RelPath     string  `json:"rel_path"`
	DocURI      string  `json:"doc_uri"`
	Title       string  `json:"title"`
	HeadingPath string  `json:"heading_path,omitempty"`
	Snippet     string  `json:"snippet"`
	Score       float64 `json:"score"`
	VersionNo   int     `json:"version_no,omitempty"`
	ACLLevel    string  `json:"acl_level,omitempty"`
}

// EnsureKBAssetInput declaratively provisions a KB document from an L4 Fit-Out bundle while
// respecting tenant edits on upgrade (producing a draft proposal instead of overwriting).
type EnsureKBAssetInput struct {
	OrgID               string   `json:"org_id"`
	SpaceID             string   `json:"space_id"`
	SpaceSlug           string   `json:"space_slug,omitempty"`
	CollectionSlug      string   `json:"collection_slug,omitempty"`
	DocSlug             string   `json:"doc_slug"`
	RelPath             string   `json:"rel_path,omitempty"`
	Title               string   `json:"title"`
	ContentMD           string   `json:"content_md"`
	InitialStatus       string   `json:"initial_status,omitempty"` // "draft" | "published" (signed pack first install only)
	ReviewCycleDays     int      `json:"review_cycle_days,omitempty"`
	ACLScope            string   `json:"acl_scope,omitempty"`
	Tags                []string `json:"tags,omitempty"`
	SourceFitoutSlug    string   `json:"source_fitout_slug,omitempty"`
	SourceFitoutVersion string   `json:"source_fitout_version,omitempty"`
	TrustedSignedPack   bool     `json:"trusted_signed_pack,omitempty"`
	PreserveTenantEdits bool     `json:"preserve_tenant_edits,omitempty"`
	ActorID             string   `json:"actor_id,omitempty"`
}

// KBDocumentGateway is the Layer 2 SPI implemented by ext-vfs for creating drafts,
// querying effective knowledge with principal pre-filtering, and materializing declarative KB assets.
//
// NOTE: kb:doc_publish and kb:doc_deprecate lifecycle state transitions are owned exclusively by
// KB-1 inside ext-vfs via Scope.RegisterApprovalHook; KBDocumentGateway intentionally omits
// ApplyPublishDecision to eliminate dual-path state transition races.
type KBDocumentGateway interface {
	CreateDraftDocument(ctx context.Context, in CreateKBDraftInput) (*KBDocRef, error)
	SearchEffectiveKnowledge(ctx context.Context, in EffectiveKBSearchInput) ([]EffectiveKBHit, error)
	EnsureDeclarativeKBAsset(ctx context.Context, in EnsureKBAssetInput) (*KBDocRef, error)
}

// EnsureAgentInput declaratively provisions or reconciles a resident AI Agent profile (e.g. from L4 Fit-Out).
type EnsureAgentInput struct {
	OrgID                  string   `json:"org_id"`
	SpaceID                string   `json:"space_id,omitempty"`
	Slug                   string   `json:"slug"`
	Name                   string   `json:"name"`
	Kind                   string   `json:"kind,omitempty"` // constrained to "internal" for declarative packs
	Engine                 string   `json:"engine,omitempty"`
	ModelAlias             string   `json:"model_alias,omitempty"`
	PersonaMD              string   `json:"persona_md,omitempty"`
	SkillSlugs             []string `json:"skill_slugs,omitempty"`
	BoundKBCollectionSlugs []string `json:"bound_kb_collection_slugs,omitempty"`
	AllowedTools           []string `json:"allowed_tools,omitempty"`
	ApprovalMode           string   `json:"approval_mode,omitempty"` // default "confirm_write"
	SourceFitoutSlug       string   `json:"source_fitout_slug,omitempty"`
	SourceFitoutVersion    string   `json:"source_fitout_version,omitempty"`
	PreserveTenantEdits    bool     `json:"preserve_tenant_edits,omitempty"`
	ActorID                string   `json:"actor_id,omitempty"`
}

// AgentRef identifies an AgentProfile provisioned or matched by AgentProfileProvisioner.
type AgentRef struct {
	ProfileID string `json:"profile_id"`
	OrgID     string `json:"org_id"`
	SpaceID   string `json:"space_id,omitempty"`
	Slug      string `json:"slug"`
	Name      string `json:"name"`
	Kind      string `json:"kind"`
	Engine    string `json:"engine"`
	URI       string `json:"uri,omitempty"`
	Created   bool   `json:"created,omitempty"`
	Preserved bool   `json:"preserved,omitempty"`
}

// AgentProfileProvisioner is the Layer 2 SPI implemented by mod-agent-rooms for declarative
// resident AI agent provisioning without cross-module imports.
type AgentProfileProvisioner interface {
	EnsureDeclarativeAgent(ctx context.Context, in EnsureAgentInput) (*AgentRef, error)
}

// KBPathACLChecker enforces PathACL (intersected with Space ACL) when resolving KB URIs.
// Returning ErrSynergyForbidden or any non-nil error denies access with zero metadata leakage.
type KBPathACLChecker interface {
	CheckPathRead(ctx context.Context, spaceID, callerUserID, callerRole, relPath, fileID string) error
}

// KBCollectionRef describes a resolved KB taxonomy term or folder collection.
type KBCollectionRef struct {
	ID          string `json:"id"`
	SpaceID     string `json:"space_id"`
	Slug        string `json:"slug,omitempty"`
	Name        string `json:"name"`
	RelPath     string `json:"rel_path,omitempty"`
	Kind        string `json:"kind,omitempty"` // "taxonomy" | "folder"
	Description string `json:"description,omitempty"`
	ACLLevel    string `json:"acl_level,omitempty"`
	DocCount    int    `json:"doc_count,omitempty"`
}

// KBCollectionLookup resolves `fdb://<space>/kb/collection/<term_or_folder_id>` metadata.
type KBCollectionLookup interface {
	LookupKBCollection(ctx context.Context, spaceID, termOrFolderID string) (*KBCollectionRef, bool, error)
}

// KBGapRef describes a resolved Enterprise KB knowledge gap item.
type KBGapRef struct {
	ID        string `json:"id"`
	SpaceID   string `json:"space_id"`
	Query     string `json:"query"`
	Topic     string `json:"topic,omitempty"`
	Status    string `json:"status,omitempty"`
	MissCount int    `json:"miss_count,omitempty"`
	OwnerID   string `json:"owner_id,omitempty"`
	Summary   string `json:"summary,omitempty"`
	RelPath   string `json:"rel_path,omitempty"`
	ACLLevel  string `json:"acl_level,omitempty"`
}

// KBGapLookup resolves `fdb://<space>/kb/gap/<gap_id>` metadata.
type KBGapLookup interface {
	LookupKBGap(ctx context.Context, spaceID, gapID string) (*KBGapRef, bool, error)
}
