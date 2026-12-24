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

// Standard microkernel domain event types (CloudEvents v1.0).
const (
	EventVFSFileUpserted        = "vfs.file.upserted"
	EventVFSFileDeleted         = "vfs.file.deleted"
	EventKBSourceIndexed        = "kb.source.indexed"
	EventBaseRecordUpserted     = "base.record.upserted"
	EventBaseFieldSchemaChanged = "base.field.schema_changed"
	EventConvMessageCreated     = "conv.message.created"
	EventAgentRunFinished       = "agent.run.finished"
	EventApprovalCreated        = "approval.created"
	EventApprovalDecided        = "approval.decided"
	EventSpaceDeleted           = "space.deleted"
	EventCoreAuthUserRevoked    = "core.auth.user_revoked"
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
type BaseRecordUpsertedPayload struct {
	TableID     string         `json:"table_id"`
	TableSlug   string         `json:"table_slug,omitempty"`
	SpaceID     string         `json:"space_id"`
	SpaceSlug   string         `json:"space_slug,omitempty"`
	RecordID    string         `json:"record_id"`
	Title       string         `json:"title,omitempty"`
	Op          string         `json:"op,omitempty"` // "create" | "update" | "upsert"
	Fields      map[string]any `json:"fields,omitempty"`
	Data        map[string]any `json:"data,omitempty"`
	AutoNumber  int64          `json:"auto_number,omitempty"`
	DataVersion int            `json:"data_version,omitempty"`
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
	OccurredAt      time.Time       `json:"occurred_at"`
	Time            *time.Time      `json:"time,omitempty"`
	Data            json.RawMessage `json:"data,omitempty"`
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
		OccurredAt:      now,
		Time:            &now,
		Data:            raw,
	}
	if err := evt.Validate(); err != nil {
		return nil, err
	}
	return evt, nil
}

// Validate checks CloudEvents v1.0 required attributes and FDBase subject_uri validity.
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
	if e.OccurredAt.IsZero() && (e.Time == nil || e.Time.IsZero()) {
		return errors.New("event occurred_at/time is required")
	}
	if e.SubjectURI != "" {
		if _, err := ParseURI(e.SubjectURI); err != nil {
			return fmt.Errorf("invalid event subject_uri: %w", err)
		}
	}
	if len(e.Data) > 0 && !json.Valid(e.Data) {
		return errors.New("event data is not valid JSON")
	}
	return nil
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
