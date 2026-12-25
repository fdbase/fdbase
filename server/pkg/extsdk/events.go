package extsdk

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
)

// CloudEventsSpecVersion is the CNCF CloudEvents specification version supported by FDBase.
const CloudEventsSpecVersion = "1.0"

// EventDataSchemaV1 is the default versioned CloudEvents `dataschema` identifier for FDBase domain events.
const EventDataSchemaV1 = "fdbase.event/v1"

// Event payload size & recursive storm-breaker protocol constants.
const (
	// MaxEventDataBytes is the strict exclusive upper bound (< 7500 B) for DomainEvent.Data
	// so serialized CloudEvents remain safely below PostgreSQL NOTIFY's 8,000-byte limit.
	MaxEventDataBytes = 7500

	// RecommendedEventDataBytes is the recommended soft ceiling (2 KiB) for lean CloudEvents
	// payloads carrying only IDs, fdb:// URIs, and short summaries.
	RecommendedEventDataBytes = 2048

	// MaxEventDepth is the recursive storm-breaker ceiling enforced by host-scoped synergy routing.
	// Events with effective event_depth >= MaxEventDepth are hard-halted.
	MaxEventDepth = 3
)

var (
	// ErrEventPayloadTooLarge is returned when DomainEvent.Data reaches or exceeds MaxEventDataBytes.
	ErrEventPayloadTooLarge = errors.New("extsdk: event data payload must be strictly less than 7500 bytes")
	// ErrEventDepthExceeded is returned when an event's recursion depth reaches or exceeds MaxEventDepth.
	ErrEventDepthExceeded = errors.New("extsdk: event_depth reached or exceeded maximum recursion depth")
)

// Standard microkernel domain event types (CloudEvents v1.0).
const (
	EventVFSFileUpserted        = "vfs.file.upserted"
	EventVFSFileDeleted         = "vfs.file.deleted"
	EventKBSourceIndexed        = "kb.source.indexed"
	EventBaseRecordUpserted     = "base.record.upserted"
	EventBaseRecordDeleted      = "base.record.deleted"
	EventBaseFieldSchemaChanged = "base.field.schema_changed"
	EventConvMessageCreated     = "conv.message.created"
	EventAgentRunFinished       = "agent.run.finished"
	EventApprovalCreated        = "approval.created"
	EventApprovalDecided        = "approval.decided"
	EventSpaceDeleted           = "space.deleted"
	EventCoreAuthUserRevoked    = "core.auth.user_revoked"
)

// Three-track 4-in-1 native synergy CloudEvents v1.0 event types (16 total when combined
// with v2.go EventResourceUpserted and EventResourceDeleted).
const (
	// Track 1: Topic Channels & Threads (5 events).
	EventConvChannelCreated = "conv.channel.created"
	EventConvThreadCreated  = "conv.thread.created"
	EventConvThreadResolved = "conv.thread.resolved"
	EventConvMentionCreated = "conv.mention.created"
	EventConvAgentMentioned = "conv.agent.mentioned"

	// Track 2: Enterprise Knowledge Base Governance & Gap Flywheel (9 events).
	EventKBDocDraftCreated          = "kb.doc.draft_created"
	EventKBDocReviewRequested       = "kb.doc.review_requested"
	EventKBDocPublished             = "kb.doc.published"
	EventKBDocDeprecated            = "kb.doc.deprecated"
	EventKBDocACLChanged            = "kb.doc.acl_changed"
	EventKBDocReviewDue             = "kb.doc.review_due"
	EventKBDocReviewOverdue         = "kb.doc.review_overdue"
	EventKBGapDetected              = "kb.gap.detected"
	EventKBSecurityInjectionFlagged = "kb.security.injection_flagged"
)

// StandardEventTypes returns the canonical ordered list of all 11 standard FDBase domain event types.
func StandardEventTypes() []string {
	return []string{
		EventVFSFileUpserted,
		EventVFSFileDeleted,
		EventKBSourceIndexed,
		EventBaseRecordUpserted,
		EventBaseFieldSchemaChanged,
		EventConvMessageCreated,
		EventAgentRunFinished,
		EventApprovalCreated,
		EventApprovalDecided,
		EventSpaceDeleted,
		EventCoreAuthUserRevoked,
	}
}

// SynergyEventTypes returns the canonical ordered list of all 16 three-track CloudEvents v1.0
// event types (5 topic-channel + 9 enterprise-KB + 2 generic external resource events).
func SynergyEventTypes() []string {
	return []string{
		// Track 1: Topic Channels (5)
		EventConvChannelCreated,
		EventConvThreadCreated,
		EventConvThreadResolved,
		EventConvMentionCreated,
		EventConvAgentMentioned,
		// Track 2: Enterprise KB (9)
		EventKBDocDraftCreated,
		EventKBDocReviewRequested,
		EventKBDocPublished,
		EventKBDocDeprecated,
		EventKBDocACLChanged,
		EventKBDocReviewDue,
		EventKBDocReviewOverdue,
		EventKBGapDetected,
		EventKBSecurityInjectionFlagged,
		// Track 3: Generic External Resources (2, reusing v2.go constants)
		EventResourceUpserted,
		EventResourceDeleted,
	}
}

// IsSynergyEventType reports whether eventType is one of the 16 canonical three-track synergy events.
func IsSynergyEventType(eventType string) bool {
	switch eventType {
	case EventConvChannelCreated,
		EventConvThreadCreated,
		EventConvThreadResolved,
		EventConvMentionCreated,
		EventConvAgentMentioned,
		EventKBDocDraftCreated,
		EventKBDocReviewRequested,
		EventKBDocPublished,
		EventKBDocDeprecated,
		EventKBDocACLChanged,
		EventKBDocReviewDue,
		EventKBDocReviewOverdue,
		EventKBGapDetected,
		EventKBSecurityInjectionFlagged,
		EventResourceUpserted,
		EventResourceDeleted:
		return true
	default:
		return false
	}
}

// VFSFileUpsertedPayload is the canonical payload for EventVFSFileUpserted ("vfs.file.upserted").
type VFSFileUpsertedPayload struct {
	FileID    string `json:"file_id,omitempty"`
	SpaceID   string `json:"space_id,omitempty"`
	SpaceSlug string `json:"space_slug,omitempty"`
	RelPath   string `json:"rel_path"`
	Path      string `json:"path,omitempty"`
	Filename  string `json:"filename,omitempty"`
	SizeBytes int64  `json:"size_bytes,omitempty"`
	MimeType  string `json:"mime_type,omitempty"`
	SHA256    string `json:"sha256,omitempty"`
	VersionNo int    `json:"version_no,omitempty"`
	ActorID   string `json:"actor_id,omitempty"`
}

// VFSFileDeletedPayload is the canonical payload for EventVFSFileDeleted ("vfs.file.deleted").
// Supports both single-file soft deletes and folder subtree soft deletes.
type VFSFileDeletedPayload struct {
	FileID          string   `json:"file_id,omitempty"`
	SpaceID         string   `json:"space_id,omitempty"`
	SpaceSlug       string   `json:"space_slug,omitempty"`
	RelPath         string   `json:"rel_path"`
	Kind            string   `json:"kind,omitempty"` // "file" | "folder"
	TrashBatchID    string   `json:"trash_batch_id,omitempty"`
	DeletedCount    int      `json:"deleted_count,omitempty"`
	DeletedFileIDs  []string `json:"deleted_file_ids,omitempty"`
	DeletedFileURIs []string `json:"deleted_file_uris,omitempty"`
	DeletedRelPaths []string `json:"deleted_rel_paths,omitempty"`
	SizeBytes       int64    `json:"size_bytes,omitempty"`
	MimeType        string   `json:"mime_type,omitempty"`
	SHA256          string   `json:"sha256,omitempty"`
	VersionNo       int      `json:"version_no,omitempty"`
	ActorID         string   `json:"actor_id,omitempty"`
}

// KBSourceIndexedPayload is the canonical payload for EventKBSourceIndexed ("kb.source.indexed").
type KBSourceIndexedPayload struct {
	SpaceID       string `json:"space_id,omitempty"`
	SpaceSlug     string `json:"space_slug,omitempty"`
	SourceURI     string `json:"source_uri"`
	Provider      string `json:"provider,omitempty"`
	SourceKind    string `json:"source_kind,omitempty"`
	SourceRev     string `json:"source_rev,omitempty"`
	ChunksIndexed int    `json:"chunks_indexed,omitempty"`
}

// BaseRecordUpsertedPayload is the canonical payload for EventBaseRecordUpserted ("base.record.upserted").
// BeforeDiff, AfterDiff, ChangedFields, ActorType, ActorID, and BatchID are backward-compatible
// Phase 3 extensions preserving full compatibility with existing workflow triggers.
type BaseRecordUpsertedPayload struct {
	TableID       string         `json:"table_id"`
	TableSlug     string         `json:"table_slug,omitempty"`
	SpaceID       string         `json:"space_id"`
	SpaceSlug     string         `json:"space_slug,omitempty"`
	RecordID      string         `json:"record_id"`
	Title         string         `json:"title,omitempty"`
	Op            string         `json:"op,omitempty"` // "create" | "update" | "upsert"
	Fields        map[string]any `json:"fields,omitempty"`
	Data          map[string]any `json:"data,omitempty"`
	BeforeDiff    map[string]any `json:"before_diff,omitempty"`
	AfterDiff     map[string]any `json:"after_diff,omitempty"`
	ChangedFields []string       `json:"changed_fields,omitempty"`
	ActorType     string         `json:"actor_type,omitempty"`
	ActorID       string         `json:"actor_id,omitempty"`
	BatchID       string         `json:"batch_id,omitempty"`
	AutoNumber    int64          `json:"auto_number,omitempty"`
	DataVersion   int            `json:"data_version,omitempty"`
}

// BaseRecordDeletedPayload is the canonical payload for EventBaseRecordDeleted ("base.record.deleted").
type BaseRecordDeletedPayload struct {
	TableID     string         `json:"table_id"`
	TableSlug   string         `json:"table_slug,omitempty"`
	SpaceID     string         `json:"space_id"`
	SpaceSlug   string         `json:"space_slug,omitempty"`
	RecordID    string         `json:"record_id"`
	AutoNumber  int64          `json:"auto_number,omitempty"`
	DataVersion int            `json:"data_version,omitempty"`
	BeforeData  map[string]any `json:"before_data,omitempty"`
	ActorType   string         `json:"actor_type,omitempty"`
	ActorID     string         `json:"actor_id,omitempty"`
	BatchID     string         `json:"batch_id,omitempty"`
}

// BaseFieldSchemaChangedPayload is the canonical payload for EventBaseFieldSchemaChanged ("base.field.schema_changed").
type BaseFieldSchemaChangedPayload struct {
	TableID   string `json:"table_id"`
	TableSlug string `json:"table_slug,omitempty"`
	SpaceID   string `json:"space_id"`
	SpaceSlug string `json:"space_slug,omitempty"`
	FieldID   string `json:"field_id"`
	FieldKey  string `json:"field_key,omitempty"`
	FieldType string `json:"field_type,omitempty"`
	Action    string `json:"action"` // "created" | "updated" | "deleted" | "reordered"
	ActorID   string `json:"actor_id,omitempty"`
}

// ConvMessageCreatedPayload is the canonical payload for EventConvMessageCreated ("conv.message.created").
type ConvMessageCreatedPayload struct {
	OrgID          string `json:"org_id,omitempty"`
	SpaceID        string `json:"space_id,omitempty"`
	SpaceSlug      string `json:"space_slug,omitempty"`
	ConversationID string `json:"conversation_id"`
	MessageID      int64  `json:"message_id"`
	Seq            int64  `json:"seq"`
	SenderType     string `json:"sender_type"`
	MessageKind    string `json:"message_kind,omitempty"`
	RunID          string `json:"run_id,omitempty"`
	ContentPreview string `json:"content_preview,omitempty"`
}

// AgentRunFinishedPayload is the canonical payload for EventAgentRunFinished ("agent.run.finished").
type AgentRunFinishedPayload struct {
	OrgID          string `json:"org_id,omitempty"`
	SpaceID        string `json:"space_id,omitempty"`
	SpaceSlug      string `json:"space_slug,omitempty"`
	ConversationID string `json:"conversation_id"`
	RunID          string `json:"run_id"`
	Status         string `json:"status"` // "completed" | "failed" | "aborted"
	Engine         string `json:"engine,omitempty"`
	Model          string `json:"model,omitempty"`
	ModelAlias     string `json:"model_alias,omitempty"`
	Mode           string `json:"mode,omitempty"`
	AgentProfileID string `json:"agent_profile_id,omitempty"`
	MessageID      int64  `json:"message_id,omitempty"`
	Summary        string `json:"summary,omitempty"`
	Error          string `json:"error,omitempty"`
}

// ApprovalCreatedPayload is the canonical payload for EventApprovalCreated ("approval.created").
type ApprovalCreatedPayload struct {
	ApprovalID     string     `json:"approval_id"`
	OrgID          string     `json:"org_id,omitempty"`
	SpaceID        string     `json:"space_id,omitempty"`
	SpaceSlug      string     `json:"space_slug,omitempty"`
	ConversationID string     `json:"conversation_id,omitempty"`
	RunID          string     `json:"run_id,omitempty"`
	Kind           string     `json:"kind"`
	Status         string     `json:"status"`
	RequestedBy    string     `json:"requested_by,omitempty"`
	ExpiresAt      *time.Time `json:"expires_at,omitempty"`
}

// ApprovalDecidedPayload is the canonical payload for EventApprovalDecided ("approval.decided").
type ApprovalDecidedPayload struct {
	ApprovalID     string     `json:"approval_id"`
	OrgID          string     `json:"org_id,omitempty"`
	SpaceID        string     `json:"space_id,omitempty"`
	SpaceSlug      string     `json:"space_slug,omitempty"`
	ConversationID string     `json:"conversation_id,omitempty"`
	RunID          string     `json:"run_id,omitempty"`
	Kind           string     `json:"kind,omitempty"`
	Status         string     `json:"status"`
	Decision       string     `json:"decision,omitempty"`
	RequestedBy    string     `json:"requested_by,omitempty"`
	DecidedBy      string     `json:"decided_by,omitempty"`
	DecisionNote   string     `json:"decision_note,omitempty"`
	DecidedAt      *time.Time `json:"decided_at,omitempty"`
	ExpiresAt      *time.Time `json:"expires_at,omitempty"`
}

// SpaceDeletedPayload is the canonical payload for EventSpaceDeleted ("space.deleted").
type SpaceDeletedPayload struct {
	OrgID     string `json:"org_id,omitempty"`
	SpaceID   string `json:"space_id"`
	SpaceSlug string `json:"space_slug,omitempty"`
	ActorID   string `json:"actor_id,omitempty"`
}

// AuthUserRevokedPayload is the canonical payload for EventCoreAuthUserRevoked ("core.auth.user_revoked").
type AuthUserRevokedPayload struct {
	OrgID  string `json:"org_id,omitempty"`
	UserID string `json:"user_id"`
	Reason string `json:"reason,omitempty"`
}

// --- Three-track 16 Standard CloudEvents v1.0 Typed Payloads ---
// Every payload carries only lean IDs, fdb:// URIs, and short summaries (never full markdown
// or full chat transcripts) plus EventDepth for recursive storm-breaking (MaxEventDepth = 3).

// ConvChannelCreatedPayload is the canonical payload for EventConvChannelCreated ("conv.channel.created").
type ConvChannelCreatedPayload struct {
	OrgID          string `json:"org_id,omitempty"`
	SpaceID        string `json:"space_id,omitempty"`
	SpaceSlug      string `json:"space_slug,omitempty"`
	ConversationID string `json:"conversation_id"`
	ChannelSlug    string `json:"channel_slug,omitempty"`
	Title          string `json:"title,omitempty"`
	Visibility     string `json:"visibility,omitempty"` // "space" | "private"
	ChannelGroup   string `json:"channel_group,omitempty"`
	ActorID        string `json:"actor_id,omitempty"`
	EventDepth     int    `json:"event_depth,omitempty"`
}

func (p ConvChannelCreatedPayload) Validate() error {
	if isBlank(p.ConversationID) {
		return errors.New("conv.channel.created: conversation_id is required")
	}
	if p.Visibility != "" && p.Visibility != "space" && p.Visibility != "private" {
		return fmt.Errorf("conv.channel.created: invalid visibility %q", p.Visibility)
	}
	if p.EventDepth < 0 {
		return fmt.Errorf("conv.channel.created: invalid event_depth %d", p.EventDepth)
	}
	return nil
}

// ConvThreadCreatedPayload is the canonical payload for EventConvThreadCreated ("conv.thread.created").
type ConvThreadCreatedPayload struct {
	OrgID          string `json:"org_id,omitempty"`
	SpaceID        string `json:"space_id,omitempty"`
	SpaceSlug      string `json:"space_slug,omitempty"`
	ConversationID string `json:"conversation_id"`
	RootMessageID  int64  `json:"root_message_id"`
	MessageID      int64  `json:"message_id,omitempty"`
	Title          string `json:"title,omitempty"`
	ActorID        string `json:"actor_id,omitempty"`
	EventDepth     int    `json:"event_depth,omitempty"`
}

func (p ConvThreadCreatedPayload) Validate() error {
	if isBlank(p.ConversationID) {
		return errors.New("conv.thread.created: conversation_id is required")
	}
	if p.RootMessageID <= 0 {
		return errors.New("conv.thread.created: root_message_id must be > 0")
	}
	if p.EventDepth < 0 {
		return fmt.Errorf("conv.thread.created: invalid event_depth %d", p.EventDepth)
	}
	return nil
}

// ConvThreadResolvedPayload is the canonical payload for EventConvThreadResolved ("conv.thread.resolved").
type ConvThreadResolvedPayload struct {
	OrgID          string `json:"org_id,omitempty"`
	SpaceID        string `json:"space_id,omitempty"`
	SpaceSlug      string `json:"space_slug,omitempty"`
	ConversationID string `json:"conversation_id"`
	RootMessageID  int64  `json:"root_message_id"`
	Summary        string `json:"summary,omitempty"`
	ResolutionURI  string `json:"resolution_uri,omitempty"`
	ActorID        string `json:"actor_id,omitempty"`
	EventDepth     int    `json:"event_depth,omitempty"`
}

func (p ConvThreadResolvedPayload) Validate() error {
	if isBlank(p.ConversationID) {
		return errors.New("conv.thread.resolved: conversation_id is required")
	}
	if p.RootMessageID <= 0 {
		return errors.New("conv.thread.resolved: root_message_id must be > 0")
	}
	if err := validateOptionalURI("resolution_uri", p.ResolutionURI); err != nil {
		return fmt.Errorf("conv.thread.resolved: %w", err)
	}
	if p.EventDepth < 0 {
		return fmt.Errorf("conv.thread.resolved: invalid event_depth %d", p.EventDepth)
	}
	return nil
}

// ConvMentionCreatedPayload is the canonical payload for EventConvMentionCreated ("conv.mention.created").
type ConvMentionCreatedPayload struct {
	OrgID            string   `json:"org_id,omitempty"`
	SpaceID          string   `json:"space_id,omitempty"`
	SpaceSlug        string   `json:"space_slug,omitempty"`
	ConversationID   string   `json:"conversation_id"`
	MessageID        int64    `json:"message_id"`
	RootMessageID    int64    `json:"root_message_id,omitempty"`
	MentionedUserIDs []string `json:"mentioned_user_ids"`
	ActorID          string   `json:"actor_id,omitempty"`
	Snippet          string   `json:"snippet,omitempty"`
	EventDepth       int      `json:"event_depth,omitempty"`
}

func (p ConvMentionCreatedPayload) Validate() error {
	if isBlank(p.ConversationID) {
		return errors.New("conv.mention.created: conversation_id is required")
	}
	if p.MessageID <= 0 {
		return errors.New("conv.mention.created: message_id must be > 0")
	}
	if len(p.MentionedUserIDs) == 0 {
		return errors.New("conv.mention.created: mentioned_user_ids must not be empty")
	}
	for _, uid := range p.MentionedUserIDs {
		if isBlank(uid) {
			return errors.New("conv.mention.created: mentioned_user_ids contains blank entry")
		}
	}
	if p.EventDepth < 0 {
		return fmt.Errorf("conv.mention.created: invalid event_depth %d", p.EventDepth)
	}
	return nil
}

// ConvAgentMentionedPayload is the canonical payload for EventConvAgentMentioned ("conv.agent.mentioned").
type ConvAgentMentionedPayload struct {
	OrgID          string `json:"org_id,omitempty"`
	SpaceID        string `json:"space_id,omitempty"`
	SpaceSlug      string `json:"space_slug,omitempty"`
	ConversationID string `json:"conversation_id"`
	MessageID      int64  `json:"message_id"`
	RootMessageID  int64  `json:"root_message_id,omitempty"`
	AgentSlug      string `json:"agent_slug"`
	AgentProfileID string `json:"agent_profile_id,omitempty"`
	ActorID        string `json:"actor_id,omitempty"`
	TriggerReason  string `json:"trigger_reason,omitempty"` // "mention" | "keyword" | "default_agent"
	Snippet        string `json:"snippet,omitempty"`
	EventDepth     int    `json:"event_depth,omitempty"`
}

func (p ConvAgentMentionedPayload) Validate() error {
	if isBlank(p.ConversationID) {
		return errors.New("conv.agent.mentioned: conversation_id is required")
	}
	if p.MessageID <= 0 {
		return errors.New("conv.agent.mentioned: message_id must be > 0")
	}
	if isBlank(p.AgentSlug) {
		return errors.New("conv.agent.mentioned: agent_slug is required")
	}
	if p.EventDepth < 0 {
		return fmt.Errorf("conv.agent.mentioned: invalid event_depth %d", p.EventDepth)
	}
	return nil
}

// KBDocDraftCreatedPayload is the canonical payload for EventKBDocDraftCreated ("kb.doc.draft_created").
type KBDocDraftCreatedPayload struct {
	OrgID      string `json:"org_id,omitempty"`
	SpaceID    string `json:"space_id,omitempty"`
	SpaceSlug  string `json:"space_slug,omitempty"`
	FileID     string `json:"file_id"`
	DocURI     string `json:"doc_uri,omitempty"`
	RelPath    string `json:"rel_path,omitempty"`
	Title      string `json:"title,omitempty"`
	SourceURI  string `json:"source_uri,omitempty"`
	ACLLevel   string `json:"acl_level,omitempty"`
	OwnerID    string `json:"owner_id,omitempty"`
	ActorID    string `json:"actor_id,omitempty"`
	EventDepth int    `json:"event_depth,omitempty"`
}

func (p KBDocDraftCreatedPayload) Validate() error {
	if isBlank(p.FileID) {
		return errors.New("kb.doc.draft_created: file_id is required")
	}
	if err := validateOptionalURI("doc_uri", p.DocURI); err != nil {
		return fmt.Errorf("kb.doc.draft_created: %w", err)
	}
	if err := validateOptionalURI("source_uri", p.SourceURI); err != nil {
		return fmt.Errorf("kb.doc.draft_created: %w", err)
	}
	if p.EventDepth < 0 {
		return fmt.Errorf("kb.doc.draft_created: invalid event_depth %d", p.EventDepth)
	}
	return nil
}

// KBDocReviewRequestedPayload is the canonical payload for EventKBDocReviewRequested ("kb.doc.review_requested").
type KBDocReviewRequestedPayload struct {
	OrgID       string   `json:"org_id,omitempty"`
	SpaceID     string   `json:"space_id,omitempty"`
	SpaceSlug   string   `json:"space_slug,omitempty"`
	FileID      string   `json:"file_id"`
	DocURI      string   `json:"doc_uri,omitempty"`
	Title       string   `json:"title,omitempty"`
	ApprovalID  string   `json:"approval_id,omitempty"`
	ACLLevel    string   `json:"acl_level,omitempty"`
	OwnerID     string   `json:"owner_id,omitempty"`
	ReviewerIDs []string `json:"reviewer_ids,omitempty"`
	RequestedBy string   `json:"requested_by,omitempty"`
	Summary     string   `json:"summary,omitempty"`
	EventDepth  int      `json:"event_depth,omitempty"`
}

func (p KBDocReviewRequestedPayload) Validate() error {
	if isBlank(p.FileID) {
		return errors.New("kb.doc.review_requested: file_id is required")
	}
	if err := validateOptionalURI("doc_uri", p.DocURI); err != nil {
		return fmt.Errorf("kb.doc.review_requested: %w", err)
	}
	if p.EventDepth < 0 {
		return fmt.Errorf("kb.doc.review_requested: invalid event_depth %d", p.EventDepth)
	}
	return nil
}

// KBDocPublishedPayload is the canonical payload for EventKBDocPublished ("kb.doc.published").
type KBDocPublishedPayload struct {
	OrgID       string `json:"org_id,omitempty"`
	SpaceID     string `json:"space_id,omitempty"`
	SpaceSlug   string `json:"space_slug,omitempty"`
	FileID      string `json:"file_id"`
	DocURI      string `json:"doc_uri,omitempty"`
	RelPath     string `json:"rel_path,omitempty"`
	Title       string `json:"title,omitempty"`
	VersionNo   int    `json:"version_no,omitempty"`
	SourceURI   string `json:"source_uri,omitempty"`
	ApprovalID  string `json:"approval_id,omitempty"`
	ACLLevel    string `json:"acl_level,omitempty"`
	OwnerID     string `json:"owner_id,omitempty"`
	PublishedBy string `json:"published_by,omitempty"`
	Summary     string `json:"summary,omitempty"`
	EventDepth  int    `json:"event_depth,omitempty"`
}

func (p KBDocPublishedPayload) Validate() error {
	if isBlank(p.FileID) {
		return errors.New("kb.doc.published: file_id is required")
	}
	if err := validateOptionalURI("doc_uri", p.DocURI); err != nil {
		return fmt.Errorf("kb.doc.published: %w", err)
	}
	if err := validateOptionalURI("source_uri", p.SourceURI); err != nil {
		return fmt.Errorf("kb.doc.published: %w", err)
	}
	if p.VersionNo < 0 {
		return fmt.Errorf("kb.doc.published: invalid version_no %d", p.VersionNo)
	}
	if p.EventDepth < 0 {
		return fmt.Errorf("kb.doc.published: invalid event_depth %d", p.EventDepth)
	}
	return nil
}

// KBDocDeprecatedPayload is the canonical payload for EventKBDocDeprecated ("kb.doc.deprecated").
type KBDocDeprecatedPayload struct {
	OrgID          string `json:"org_id,omitempty"`
	SpaceID        string `json:"space_id,omitempty"`
	SpaceSlug      string `json:"space_slug,omitempty"`
	FileID         string `json:"file_id"`
	DocURI         string `json:"doc_uri,omitempty"`
	Title          string `json:"title,omitempty"`
	ReplacementURI string `json:"replacement_uri,omitempty"`
	Reason         string `json:"reason,omitempty"`
	ACLLevel       string `json:"acl_level,omitempty"`
	OwnerID        string `json:"owner_id,omitempty"`
	ActorID        string `json:"actor_id,omitempty"`
	EventDepth     int    `json:"event_depth,omitempty"`
}

func (p KBDocDeprecatedPayload) Validate() error {
	if isBlank(p.FileID) {
		return errors.New("kb.doc.deprecated: file_id is required")
	}
	if err := validateOptionalURI("doc_uri", p.DocURI); err != nil {
		return fmt.Errorf("kb.doc.deprecated: %w", err)
	}
	if err := validateOptionalURI("replacement_uri", p.ReplacementURI); err != nil {
		return fmt.Errorf("kb.doc.deprecated: %w", err)
	}
	if p.EventDepth < 0 {
		return fmt.Errorf("kb.doc.deprecated: invalid event_depth %d", p.EventDepth)
	}
	return nil
}

// KBDocACLChangedPayload is the canonical payload for EventKBDocACLChanged ("kb.doc.acl_changed").
type KBDocACLChangedPayload struct {
	OrgID             string   `json:"org_id,omitempty"`
	SpaceID           string   `json:"space_id,omitempty"`
	SpaceSlug         string   `json:"space_slug,omitempty"`
	FileID            string   `json:"file_id"`
	DocURI            string   `json:"doc_uri,omitempty"`
	PreviousACLLevel  string   `json:"previous_acl_level,omitempty"`
	ACLLevel          string   `json:"acl_level"`
	AllowedPrincipals []string `json:"allowed_principals,omitempty"`
	ActorID           string   `json:"actor_id,omitempty"`
	EventDepth        int      `json:"event_depth,omitempty"`
}

func (p KBDocACLChangedPayload) Validate() error {
	if isBlank(p.FileID) {
		return errors.New("kb.doc.acl_changed: file_id is required")
	}
	if isBlank(p.ACLLevel) {
		return errors.New("kb.doc.acl_changed: acl_level is required")
	}
	if err := validateOptionalURI("doc_uri", p.DocURI); err != nil {
		return fmt.Errorf("kb.doc.acl_changed: %w", err)
	}
	if p.EventDepth < 0 {
		return fmt.Errorf("kb.doc.acl_changed: invalid event_depth %d", p.EventDepth)
	}
	return nil
}

// KBDocReviewDuePayload is the canonical payload for EventKBDocReviewDue ("kb.doc.review_due").
type KBDocReviewDuePayload struct {
	OrgID        string     `json:"org_id,omitempty"`
	SpaceID      string     `json:"space_id,omitempty"`
	SpaceSlug    string     `json:"space_slug,omitempty"`
	FileID       string     `json:"file_id"`
	DocURI       string     `json:"doc_uri,omitempty"`
	Title        string     `json:"title,omitempty"`
	ACLLevel     string     `json:"acl_level,omitempty"`
	OwnerID      string     `json:"owner_id,omitempty"`
	ReviewerIDs  []string   `json:"reviewer_ids,omitempty"`
	DueAt        *time.Time `json:"due_at,omitempty"`
	DaysUntilDue int        `json:"days_until_due,omitempty"`
	EventDepth   int        `json:"event_depth,omitempty"`
}

func (p KBDocReviewDuePayload) Validate() error {
	if isBlank(p.FileID) {
		return errors.New("kb.doc.review_due: file_id is required")
	}
	if err := validateOptionalURI("doc_uri", p.DocURI); err != nil {
		return fmt.Errorf("kb.doc.review_due: %w", err)
	}
	if p.EventDepth < 0 {
		return fmt.Errorf("kb.doc.review_due: invalid event_depth %d", p.EventDepth)
	}
	return nil
}

// KBDocReviewOverduePayload is the canonical payload for EventKBDocReviewOverdue ("kb.doc.review_overdue").
type KBDocReviewOverduePayload struct {
	OrgID       string     `json:"org_id,omitempty"`
	SpaceID     string     `json:"space_id,omitempty"`
	SpaceSlug   string     `json:"space_slug,omitempty"`
	FileID      string     `json:"file_id"`
	DocURI      string     `json:"doc_uri,omitempty"`
	Title       string     `json:"title,omitempty"`
	ACLLevel    string     `json:"acl_level,omitempty"`
	OwnerID     string     `json:"owner_id,omitempty"`
	ReviewerIDs []string   `json:"reviewer_ids,omitempty"`
	DueAt       *time.Time `json:"due_at,omitempty"`
	OverdueDays int        `json:"overdue_days,omitempty"`
	EventDepth  int        `json:"event_depth,omitempty"`
}

func (p KBDocReviewOverduePayload) Validate() error {
	if isBlank(p.FileID) {
		return errors.New("kb.doc.review_overdue: file_id is required")
	}
	if err := validateOptionalURI("doc_uri", p.DocURI); err != nil {
		return fmt.Errorf("kb.doc.review_overdue: %w", err)
	}
	if p.OverdueDays < 0 {
		return fmt.Errorf("kb.doc.review_overdue: invalid overdue_days %d", p.OverdueDays)
	}
	if p.EventDepth < 0 {
		return fmt.Errorf("kb.doc.review_overdue: invalid event_depth %d", p.EventDepth)
	}
	return nil
}

// KBGapDetectedPayload is the canonical payload for EventKBGapDetected ("kb.gap.detected").
type KBGapDetectedPayload struct {
	OrgID      string `json:"org_id,omitempty"`
	SpaceID    string `json:"space_id,omitempty"`
	SpaceSlug  string `json:"space_slug,omitempty"`
	GapID      string `json:"gap_id"`
	GapURI     string `json:"gap_uri,omitempty"`
	Query      string `json:"query"`
	Topic      string `json:"topic,omitempty"`
	MissCount  int    `json:"miss_count,omitempty"`
	SourceURI  string `json:"source_uri,omitempty"`
	OwnerID    string `json:"owner_id,omitempty"`
	EventDepth int    `json:"event_depth,omitempty"`
}

func (p KBGapDetectedPayload) Validate() error {
	if isBlank(p.GapID) {
		return errors.New("kb.gap.detected: gap_id is required")
	}
	if isBlank(p.Query) {
		return errors.New("kb.gap.detected: query is required")
	}
	if err := validateOptionalURI("gap_uri", p.GapURI); err != nil {
		return fmt.Errorf("kb.gap.detected: %w", err)
	}
	if err := validateOptionalURI("source_uri", p.SourceURI); err != nil {
		return fmt.Errorf("kb.gap.detected: %w", err)
	}
	if p.MissCount < 0 {
		return fmt.Errorf("kb.gap.detected: invalid miss_count %d", p.MissCount)
	}
	if p.EventDepth < 0 {
		return fmt.Errorf("kb.gap.detected: invalid event_depth %d", p.EventDepth)
	}
	return nil
}

// KBSecurityInjectionFlaggedPayload is the canonical payload for EventKBSecurityInjectionFlagged ("kb.security.injection_flagged").
type KBSecurityInjectionFlaggedPayload struct {
	OrgID      string `json:"org_id,omitempty"`
	SpaceID    string `json:"space_id,omitempty"`
	SpaceSlug  string `json:"space_slug,omitempty"`
	FileID     string `json:"file_id,omitempty"`
	SourceURI  string `json:"source_uri,omitempty"`
	RuleID     string `json:"rule_id"`
	Severity   string `json:"severity"` // "low" | "medium" | "high" | "critical"
	Summary    string `json:"summary,omitempty"`
	ActorID    string `json:"actor_id,omitempty"`
	EventDepth int    `json:"event_depth,omitempty"`
}

func (p KBSecurityInjectionFlaggedPayload) Validate() error {
	if isBlank(p.RuleID) {
		return errors.New("kb.security.injection_flagged: rule_id is required")
	}
	if isBlank(p.Severity) {
		return errors.New("kb.security.injection_flagged: severity is required")
	}
	if err := validateOptionalURI("source_uri", p.SourceURI); err != nil {
		return fmt.Errorf("kb.security.injection_flagged: %w", err)
	}
	if p.EventDepth < 0 {
		return fmt.Errorf("kb.security.injection_flagged: invalid event_depth %d", p.EventDepth)
	}
	return nil
}

// ResourceUpsertedPayload is the canonical payload for EventResourceUpserted ("resource.upserted").
type ResourceUpsertedPayload struct {
	OrgID       string `json:"org_id,omitempty"`
	SpaceID     string `json:"space_id,omitempty"`
	SpaceSlug   string `json:"space_slug,omitempty"`
	ResourceURI string `json:"resource_uri"`
	Provider    string `json:"provider,omitempty"`
	Kind        string `json:"kind,omitempty"`
	ResourceID  string `json:"resource_id,omitempty"`
	Title       string `json:"title,omitempty"`
	Rev         string `json:"rev,omitempty"`
	Summary     string `json:"summary,omitempty"`
	ActorID     string `json:"actor_id,omitempty"`
	EventDepth  int    `json:"event_depth,omitempty"`
}

func (p ResourceUpsertedPayload) Validate() error {
	if isBlank(p.ResourceURI) {
		return errors.New("resource.upserted: resource_uri is required")
	}
	if _, err := ParseURI(p.ResourceURI); err != nil {
		return fmt.Errorf("resource.upserted: invalid resource_uri: %w", err)
	}
	if p.EventDepth < 0 {
		return fmt.Errorf("resource.upserted: invalid event_depth %d", p.EventDepth)
	}
	return nil
}

// ResourceDeletedPayload is the canonical payload for EventResourceDeleted ("resource.deleted").
type ResourceDeletedPayload struct {
	OrgID       string `json:"org_id,omitempty"`
	SpaceID     string `json:"space_id,omitempty"`
	SpaceSlug   string `json:"space_slug,omitempty"`
	ResourceURI string `json:"resource_uri"`
	Provider    string `json:"provider,omitempty"`
	Kind        string `json:"kind,omitempty"`
	ResourceID  string `json:"resource_id,omitempty"`
	Reason      string `json:"reason,omitempty"`
	ActorID     string `json:"actor_id,omitempty"`
	EventDepth  int    `json:"event_depth,omitempty"`
}

func (p ResourceDeletedPayload) Validate() error {
	if isBlank(p.ResourceURI) {
		return errors.New("resource.deleted: resource_uri is required")
	}
	if _, err := ParseURI(p.ResourceURI); err != nil {
		return fmt.Errorf("resource.deleted: invalid resource_uri: %w", err)
	}
	if p.EventDepth < 0 {
		return fmt.Errorf("resource.deleted: invalid event_depth %d", p.EventDepth)
	}
	return nil
}

func validateOptionalURI(field, raw string) error {
	if raw == "" {
		return nil
	}
	if _, err := ParseURI(raw); err != nil {
		return fmt.Errorf("invalid %s: %w", field, err)
	}
	return nil
}

// DomainEvent is a CloudEvents v1.0-compatible immutable domain event emitted across
// the FDBase microkernel and extension plane.
type DomainEvent struct {
	SpecVersion     string          `json:"specversion"`
	ID              string          `json:"id"`
	Type            string          `json:"type"`
	Source          string          `json:"source"`
	DataContentType string          `json:"datacontenttype,omitempty"`
	DataSchema      string          `json:"dataschema,omitempty"`
	OrgID           string          `json:"org_id,omitempty"`
	SpaceID         string          `json:"space_id,omitempty"`
	SubjectURI      string          `json:"subject_uri,omitempty"`
	Subject         string          `json:"subject,omitempty"`
	EventDepth      int             `json:"event_depth,omitempty"`
	OccurredAt      time.Time       `json:"occurred_at"`
	Time            *time.Time      `json:"time,omitempty"`
	Data            json.RawMessage `json:"data,omitempty"`
}

// ExtractEventDepth returns the effective non-negative event recursion depth from either
// the DomainEvent envelope or an embedded `"event_depth"` JSON field in evt.Data (taking the max).
// This preserves storm-breaker depth even across drivers.EventBus bridges that only carry evt.Data.
func ExtractEventDepth(evt *DomainEvent) int {
	if evt == nil {
		return 0
	}
	depth := evt.EventDepth
	if len(evt.Data) > 0 {
		var probe struct {
			EventDepth int `json:"event_depth"`
		}
		if json.Unmarshal(evt.Data, &probe) == nil && probe.EventDepth > depth {
			depth = probe.EventDepth
		}
	}
	return depth
}

// DecodeEventData unmarshals evt.Data into a strongly typed payload struct T.
func DecodeEventData[T any](evt *DomainEvent) (T, error) {
	var zero T
	if evt == nil {
		return zero, errors.New("domain event is nil")
	}
	if len(evt.Data) == 0 {
		return zero, errors.New("domain event data is empty")
	}
	var out T
	if err := json.Unmarshal(evt.Data, &out); err != nil {
		return zero, fmt.Errorf("decode event data: %w", err)
	}
	return out, nil
}

// NewDomainEvent constructs a CloudEvents v1.0-compatible DomainEvent and validates it.
func NewDomainEvent(id, eventType, source, orgID, spaceID, subjectURI string, data any) (*DomainEvent, error) {
	return NewDomainEventWithDepth(id, eventType, source, orgID, spaceID, subjectURI, 0, data)
}

// NewDomainEventWithDepth constructs a CloudEvents v1.0-compatible DomainEvent with an explicit
// recursive EventDepth (for synergy storm-breaking) and validates it.
func NewDomainEventWithDepth(id, eventType, source, orgID, spaceID, subjectURI string, depth int, data any) (*DomainEvent, error) {
	now := time.Now().UTC()
	var raw json.RawMessage
	if data != nil {
		switch v := data.(type) {
		case json.RawMessage:
			raw = v
		case []byte:
			raw = json.RawMessage(v)
		default:
			b, err := json.Marshal(data)
			if err != nil {
				return nil, fmt.Errorf("marshal event data: %w", err)
			}
			raw = b
		}
	}

	evt := &DomainEvent{
		SpecVersion:     CloudEventsSpecVersion,
		ID:              id,
		Type:            eventType,
		Source:          source,
		DataContentType: "application/json",
		DataSchema:      EventDataSchemaV1,
		OrgID:           orgID,
		SpaceID:         spaceID,
		SubjectURI:      subjectURI,
		Subject:         subjectURI,
		EventDepth:      depth,
		OccurredAt:      now,
		Time:            &now,
		Data:            raw,
	}
	if depth >= 0 {
		if effective := ExtractEventDepth(evt); effective > evt.EventDepth {
			evt.EventDepth = effective
		}
	}
	if err := evt.Validate(); err != nil {
		return nil, err
	}
	return evt, nil
}

// Validate checks CloudEvents v1.0 required attributes, strict < 7500 B data payload limit,
// non-negative event_depth, and FDBase subject_uri validity.
func (e *DomainEvent) Validate() error {
	if e == nil {
		return errors.New("domain event is nil")
	}
	if e.SpecVersion != CloudEventsSpecVersion {
		return fmt.Errorf("invalid specversion %q: expected %q", e.SpecVersion, CloudEventsSpecVersion)
	}
	if isBlank(e.ID) {
		return errors.New("event id is required")
	}
	if !isValidEventName(e.Type, false) {
		return fmt.Errorf("invalid event type %q", e.Type)
	}
	if isBlank(e.Source) {
		return errors.New("event source is required")
	}
	if e.DataSchema != "" && (strings.TrimSpace(e.DataSchema) != e.DataSchema || strings.ContainsAny(e.DataSchema, " \t\r\n")) {
		return fmt.Errorf("invalid event dataschema %q", e.DataSchema)
	}
	if e.EventDepth < 0 {
		return fmt.Errorf("invalid event_depth %d: must be >= 0", e.EventDepth)
	}
	if e.OccurredAt.IsZero() && (e.Time == nil || e.Time.IsZero()) {
		return errors.New("event occurred_at/time is required")
	}
	if e.SubjectURI != "" {
		if _, err := ParseURI(e.SubjectURI); err != nil {
			return fmt.Errorf("invalid event subject_uri: %w", err)
		}
	}
	if len(e.Data) >= MaxEventDataBytes {
		return fmt.Errorf("%w: %d bytes", ErrEventPayloadTooLarge, len(e.Data))
	}
	if len(e.Data) > 0 && !json.Valid(e.Data) {
		return errors.New("event data is not valid JSON")
	}
	return nil
}

// ValidatePayload validates both the CloudEvents v1.0 envelope (including < 7500 B hard ceiling)
// and the strongly typed payload schema for all 16 three-track synergy event types.
func (e *DomainEvent) ValidatePayload() error {
	if err := e.Validate(); err != nil {
		return err
	}
	if !IsSynergyEventType(e.Type) {
		return nil
	}
	if e.DataSchema != EventDataSchemaV1 {
		return fmt.Errorf("synergy event %q requires dataschema %q, got %q", e.Type, EventDataSchemaV1, e.DataSchema)
	}
	switch e.Type {
	case EventConvChannelCreated:
		p, err := DecodeEventData[ConvChannelCreatedPayload](e)
		if err != nil {
			return err
		}
		return p.Validate()
	case EventConvThreadCreated:
		p, err := DecodeEventData[ConvThreadCreatedPayload](e)
		if err != nil {
			return err
		}
		return p.Validate()
	case EventConvThreadResolved:
		p, err := DecodeEventData[ConvThreadResolvedPayload](e)
		if err != nil {
			return err
		}
		return p.Validate()
	case EventConvMentionCreated:
		p, err := DecodeEventData[ConvMentionCreatedPayload](e)
		if err != nil {
			return err
		}
		return p.Validate()
	case EventConvAgentMentioned:
		p, err := DecodeEventData[ConvAgentMentionedPayload](e)
		if err != nil {
			return err
		}
		return p.Validate()
	case EventKBDocDraftCreated:
		p, err := DecodeEventData[KBDocDraftCreatedPayload](e)
		if err != nil {
			return err
		}
		return p.Validate()
	case EventKBDocReviewRequested:
		p, err := DecodeEventData[KBDocReviewRequestedPayload](e)
		if err != nil {
			return err
		}
		return p.Validate()
	case EventKBDocPublished:
		p, err := DecodeEventData[KBDocPublishedPayload](e)
		if err != nil {
			return err
		}
		return p.Validate()
	case EventKBDocDeprecated:
		p, err := DecodeEventData[KBDocDeprecatedPayload](e)
		if err != nil {
			return err
		}
		return p.Validate()
	case EventKBDocACLChanged:
		p, err := DecodeEventData[KBDocACLChangedPayload](e)
		if err != nil {
			return err
		}
		return p.Validate()
	case EventKBDocReviewDue:
		p, err := DecodeEventData[KBDocReviewDuePayload](e)
		if err != nil {
			return err
		}
		return p.Validate()
	case EventKBDocReviewOverdue:
		p, err := DecodeEventData[KBDocReviewOverduePayload](e)
		if err != nil {
			return err
		}
		return p.Validate()
	case EventKBGapDetected:
		p, err := DecodeEventData[KBGapDetectedPayload](e)
		if err != nil {
			return err
		}
		return p.Validate()
	case EventKBSecurityInjectionFlagged:
		p, err := DecodeEventData[KBSecurityInjectionFlaggedPayload](e)
		if err != nil {
			return err
		}
		return p.Validate()
	case EventResourceUpserted:
		p, err := DecodeEventData[ResourceUpsertedPayload](e)
		if err != nil {
			return err
		}
		return p.Validate()
	case EventResourceDeleted:
		p, err := DecodeEventData[ResourceDeletedPayload](e)
		if err != nil {
			return err
		}
		return p.Validate()
	default:
		return nil
	}
}

// MatchEventPattern reports whether an event type matches a subscription pattern.
// Patterns may be exact (e.g. "approval.decided"), prefix wildcard ("vfs.*"), or global ("*").
func MatchEventPattern(pattern, eventType string) bool {
	if pattern == "*" {
		return eventType != ""
	}
	if strings.HasSuffix(pattern, ".*") {
		prefix := pattern[:len(pattern)-1]
		return len(eventType) > len(prefix) && strings.HasPrefix(eventType, prefix)
	}
	return pattern == eventType
}
