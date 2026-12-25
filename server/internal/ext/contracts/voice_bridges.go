package contracts

import (
	"context"
	"encoding/json"
	"strings"
	"time"
)

const (
	// MinScopedFileTicketTTLSeconds is the minimum allowed TTL for dynamically issued scoped file tickets (30s).
	MinScopedFileTicketTTLSeconds = 30
	// DefaultScopedFileTicketTTLSeconds is the default TTL for dynamically issued scoped file tickets (5m).
	DefaultScopedFileTicketTTLSeconds = 300
	// MaxScopedFileTicketTTLSeconds is the maximum allowed TTL for dynamically issued scoped file tickets (15m).
	MaxScopedFileTicketTTLSeconds = 900
)

// ClampScopedFileTicketTTL normalizes ttlSeconds to the [30s, 900s] window (default 300s).
func ClampScopedFileTicketTTL(ttlSeconds int) time.Duration {
	if ttlSeconds <= 0 {
		return time.Duration(DefaultScopedFileTicketTTLSeconds) * time.Second
	}
	if ttlSeconds < MinScopedFileTicketTTLSeconds {
		ttlSeconds = MinScopedFileTicketTTLSeconds
	}
	if ttlSeconds > MaxScopedFileTicketTTLSeconds {
		ttlSeconds = MaxScopedFileTicketTTLSeconds
	}
	return time.Duration(ttlSeconds) * time.Second
}

// VFSFilePathResolver is a thin Layer 2 interface resolving a space-scoped file UUID to its
// canonical VFS relative path without importing internal/modules/kb or internal/api/kb.
type VFSFilePathResolver interface {
	ResolveSpaceFilePathByID(ctx context.Context, spaceID, fileID string) (string, bool)
}

// VFSFileReader extends VFSFilePathResolver with byte reads for fallback backends
// (such as OpenAI-compatible Whisper APIs that require multipart audio upload).
type VFSFileReader interface {
	VFSFilePathResolver
	ReadFile(ctx context.Context, spaceSlug, relPath string) ([]byte, *KBFileRef, error)
}

// ScopedFileTicketRequest specifies parameters for dynamically issuing a short-lived
// single-file capability ticket (re-verifying UserRBAC ∩ SpaceACL ∩ PluginScopes on each call).
type ScopedFileTicketRequest struct {
	OrgID      string
	SpaceID    string
	SpaceSlug  string
	FileID     string
	RelPath    string
	PluginID   string
	UserID     string
	UserRole   string
	Mode       string // "read" (default) | "write"
	TTLSeconds int    // clamped to 30..900, default 300
}

// ScopedFileTicket is a freshly signed single-file capability ticket for `/api/v1/ext/vfs-stream/{ticket}`.
type ScopedFileTicket struct {
	Ticket    string
	StreamURL string
	ExpiresAt time.Time
	SpaceSlug string
	RelPath   string
	PluginID  string
	SHA256    string
	SizeBytes int64
	MimeType  string
}

// ScopedFileTicketIssuer is a thin Layer 2 interface implemented in internal/compose and injected
// into background workers (such as mod-meetings fdbase_jobs workers) so every execution and retry
// re-verifies Space ACL and dynamically signs a fresh short-lived read-only scoped-ticket without
// importing internal/api/kb or internal/modules/kb.
type ScopedFileTicketIssuer interface {
	IssueScopedFileTicket(ctx context.Context, req ScopedFileTicketRequest) (*ScopedFileTicket, error)
}

// CalendarAttendeePrior describes a read-only calendar attendee used as closed-set speaker prior & hotword hint.
type CalendarAttendeePrior struct {
	Email       string
	DisplayName string
	Role        string
}

// CalendarMeetingPrior carries read-only calendar context overlapping a meeting time window.
type CalendarMeetingPrior struct {
	EventURI    string
	Title       string
	Description string
	StartUTC    time.Time
	EndUTC      time.Time
	Attendees   []CalendarAttendeePrior
}

// CalendarMeetingPriorProvider is a thin read-only Layer 2 contract implemented in internal/compose
// over mod-calendar so mod-meetings receives closed-set attendee priors & title hotwords with zero
// cross-module Go imports or SQL.
type CalendarMeetingPriorProvider interface {
	FindMeetingPrior(ctx context.Context, orgID, spaceID string, at time.Time, window time.Duration) (*CalendarMeetingPrior, error)
}

// AuditRecordInput carries immutable audit ledger fields written through Layer 1 core/ops.
type AuditRecordInput struct {
	OrgID      string
	SpaceID    string
	ActorType  string
	ActorID    string
	Action     string
	TargetType string
	TargetID   string
	Detail     map[string]any
}

// AuditRecorder is a narrow Layer 2 contract allowing Layer 3 modules (such as mod-meetings)
// to emit immutable audit_logs entries without cross-owner SQL or importing internal/core/ops.
type AuditRecorder interface {
	RecordAudit(ctx context.Context, in AuditRecordInput) error
}

// IsMeetingsInternalPath reports whether relPath lives under `.meetings/` inside a space VFS.
func IsMeetingsInternalPath(relPath string) bool {
	cleaned := strings.TrimLeft(strings.ReplaceAll(strings.TrimSpace(relPath), "\\", "/"), "/")
	return cleaned == ".meetings" || strings.HasPrefix(cleaned, ".meetings/")
}

// PIIRedactor is a thin Layer 2 contract implemented in internal/compose over Layer 1
// core/gateway PII Guard so Layer 3 modules (such as mod-meetings explicit promotion)
// can redact sensitive PII without importing internal/core/gateway directly.
type PIIRedactor interface {
	RedactText(text string) (redacted string, findingsCount int)
}

// MeetingActionApprovalRequest carries all context needed to submit a meeting-evidence
// action proposal into Layer 1 core/approvals with an L1 Tone IR preview card and
// 15-second raw audio playback anchor.
type MeetingActionApprovalRequest struct {
	OrgID          string
	SpaceID        string
	SpaceSlug      string
	ProposalID     string
	MeetingID      string
	Title          string
	Summary        string
	RiskLevel      string // low | medium | high | critical (default high)
	ActionURI      string // canonical action://<namespace>/<action_type>
	EvidenceURI    string // canonical fdb://<space>/ext:meetings/meeting/<id>#t=<start_ms>-<end_ms>
	PlaybackAnchor string // 15s raw audio playback anchor URI
	RequestedBy    string
	ContextSummary json.RawMessage
	Payload        json.RawMessage
}

// MeetingActionApprovalReceipt is returned after persisting a Layer 1 HITL approval request.
type MeetingActionApprovalReceipt struct {
	ApprovalID string
	Status     string
}

// MeetingActionExecuteRequest triggers execution of an approved Ontology ActionType
// through Layer 2 composition without creating L3 cross-module imports.
type MeetingActionExecuteRequest struct {
	OrgID       string
	SpaceID     string
	SpaceSlug   string
	ProposalID  string
	MeetingID   string
	ActionURI   string // canonical action://<namespace>/<action_type>
	EvidenceURI string
	Payload     map[string]any
	ActorUserID string
	ActorRole   string
	ApprovalID  string
}

// MeetingActionExecuteResult captures the outcome of executing an Ontology ActionType.
type MeetingActionExecuteResult struct {
	ExecutionID string         `json:"execution_id,omitempty"`
	ActionURI   string         `json:"action_uri"`
	Status      string         `json:"status"` // executed | succeeded | rejected | failed | pending_approval
	Output      map[string]any `json:"output,omitempty"`
	Error       string         `json:"error,omitempty"`
}

// MeetingActionApprovalBridge is a thin Layer 2 bridge wired in internal/compose/meetingswire
// connecting mod-meetings to Layer 1 core/approvals and Layer 3 modules/ontology with zero
// cross-module Go imports or cross-owner SQL.
type MeetingActionApprovalBridge interface {
	CreateApproval(ctx context.Context, req MeetingActionApprovalRequest) (*MeetingActionApprovalReceipt, error)
	ExecuteOntologyAction(ctx context.Context, req MeetingActionExecuteRequest) (*MeetingActionExecuteResult, error)
}

// MeetingOntologyActionRequest carries a verified meeting-evidence-backed Ontology action or object request
// across the Layer 2 boundary so mod-meetings never imports internal/modules/ontology.
type MeetingOntologyActionRequest struct {
	OrgID      string
	SpaceID    string
	SpaceSlug  string
	UserID     string
	UserRole   string
	Namespace  string
	TargetKind string         // ontology_object | ontology_action | approval_card
	TargetType string         // e.g. ProposeDecisionFromTranscript | CreateCommitmentWithHITL | EscalateRiskBlocker
	TargetID   string         // optional target object ID
	Parameters map[string]any // structured action parameters + verified anchor provenance
}

// MeetingOntologyActionResult captures the outcome of an Ontology bridge invocation.
type MeetingOntologyActionResult struct {
	ExecutionID string         `json:"execution_id,omitempty"`
	Status      string         `json:"status"` // committed | pending_approval | rejected | skipped
	TargetID    string         `json:"target_id,omitempty"`
	ApprovalID  string         `json:"approval_id,omitempty"`
	Error       string         `json:"error,omitempty"`
	Detail      map[string]any `json:"detail,omitempty"`
}

// MeetingOntologyActionBridge is a thin Layer 2 contract implemented in internal/compose/meetingswire
// over *ontology.Service so mod-meetings can commit verified evidence actions without importing modules/ontology.
type MeetingOntologyActionBridge interface {
	ExecuteMeetingOntologyAction(ctx context.Context, req MeetingOntologyActionRequest) (*MeetingOntologyActionResult, error)
}

// MeetingHITLApprovalRequest carries a meeting evidence HITL approval card payload across Layer 2
// so mod-meetings never imports internal/core/approvals.
type MeetingHITLApprovalRequest struct {
	OrgID          string
	SpaceID        string
	SpaceSlug      string
	Kind           string // e.g. "meetings.evidence_action"
	Title          string
	RiskLevel      string // low | medium | high | critical
	RequestedBy    string
	ActorType      string // "user" | "agent"
	ActorID        string
	ContextSummary map[string]any
	Payload        map[string]any
}

// MeetingHITLApprovalResult returns the L1 approval_requests ID created for a proposed meeting evidence action.
type MeetingHITLApprovalResult struct {
	ApprovalID string `json:"approval_id"`
	Status     string `json:"status"`
}

// MeetingHITLApprovalBridge is a thin Layer 2 contract implemented in internal/compose/meetingswire
// over *approvals.Service so mod-meetings creates L1 HITL approval cards without importing internal/core/approvals.
type MeetingHITLApprovalBridge interface {
	CreateMeetingHITLApproval(ctx context.Context, req MeetingHITLApprovalRequest) (*MeetingHITLApprovalResult, error)
}
