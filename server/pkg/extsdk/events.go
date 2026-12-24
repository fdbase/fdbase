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
	OrgID           string          `json:"org_id,omitempty"`
	SpaceID         string          `json:"space_id,omitempty"`
	SubjectURI      string          `json:"subject_uri,omitempty"`
	Subject         string          `json:"subject,omitempty"`
	OccurredAt      time.Time       `json:"occurred_at"`
	Time            *time.Time      `json:"time,omitempty"`
	Data            json.RawMessage `json:"data,omitempty"`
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
