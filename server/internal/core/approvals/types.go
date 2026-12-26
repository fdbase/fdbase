package approvals

import (
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// Approval request kinds matching 0003_kernel_core.sql CHECK constraint.
const (
	KindToolL3         = "tool_l3"
	KindWorkflowGate   = "workflow_gate"
	KindExtractImport  = "extract_import"
	KindDevWorkPublish = "dev_work_publish"
	KindGitWrite       = "git_write"
)

// Approval request statuses matching 0003_kernel_core.sql CHECK constraint.
const (
	StatusPending   = "pending"
	StatusApproved  = "approved"
	StatusRejected  = "rejected"
	StatusExpired   = "expired"
	StatusCancelled = "cancelled"
)

// Allowed decision values passed to Service.Decide.
const (
	DecisionApproved = "approved"
	DecisionRejected = "rejected"
)

// Standard CloudEvents v1.0 event types emitted by the approvals domain.
const (
	EventApprovalCreated = extsdk.EventApprovalCreated
	EventApprovalDecided = extsdk.EventApprovalDecided

	eventSourceApprovals = "fdbase/core/approvals"
)

// Default lifecycle and Impact estimation constants.
const (
	// DefaultExpiration is the default pending HITL TTL (7 days, 0 MB memory).
	DefaultExpiration = 7 * 24 * time.Hour

	defaultListLimit = 50
	maxListLimit     = 200

	defaultImpactDays = 7
	maxImpactDays     = 365

	// Default estimated hours saved per unit when audit entries omit explicit estimated_hours_saved.
	defaultHoursPerDocument    = 0.35
	defaultHoursPerRiskBlocked = 0.50
	defaultHoursPerApproval    = 0.25
	defaultHoursPerDraftAccept = 0.20
)

type codedStatusError struct {
	msg    string
	status int
	code   string
}

func (e *codedStatusError) Error() string     { return e.msg }
func (e *codedStatusError) HTTPStatus() int   { return e.status }
func (e *codedStatusError) ErrorCode() string { return e.code }

// Sentinel errors returned by Service methods.
var (
	// ErrNotFound is returned when the requested approval record or space does not exist (HTTP 404).
	ErrNotFound = errors.New("approvals: not found")
	// ErrInvalidInput is returned when caller arguments fail validation (HTTP 400).
	ErrInvalidInput = errors.New("approvals: invalid input")
	// ErrAlreadyDecided is returned when Decide or Cancel loses the PG atomic pending lock (HTTP 409).
	ErrAlreadyDecided = errors.New("approvals: request already decided or no longer pending")
	// ErrExpired is returned when deciding a pending request whose expires_at has already passed (HTTP 409/410).
	ErrExpired = errors.New("approvals: request has expired")
	// ErrSelfApprovalForbidden is returned when the requester attempts to self-approve a high/critical-risk request (HTTP 403).
	ErrSelfApprovalForbidden = errors.New("approvals: requester cannot self-approve high-risk request")
	// ErrUnauthorizedApprover is returned when the actor lacks the required declarative approverRoles (HTTP 403).
	ErrUnauthorizedApprover error = &codedStatusError{
		msg:    "approvals: actor does not hold required approver role for this request",
		status: http.StatusForbidden,
		code:   "APPROVAL_ROLE_FORBIDDEN",
	}
	// ErrSelfApprovalConfirmationRequired is returned when the sole owner in personal (opc) mode
	// attempts to self-approve a high/critical-risk request without explicit self_confirm_ack=true (HTTP 400).
	ErrSelfApprovalConfirmationRequired error = &codedStatusError{
		msg:    "approvals: explicit self_confirm_ack confirmation is required to self-approve a high-risk request",
		status: http.StatusBadRequest,
		code:   "APPROVAL_SELF_CONFIRM_REQUIRED",
	}
)

// DecideOptions configures optional governance acknowledgements for Service.DecideWithOptions.
type DecideOptions struct {
	// SelfConfirmAck explicitly confirms high-risk self-approval for the sole active owner in opc mode.
	SelfConfirmAck bool
}

var reApprovalKindSlug = regexp.MustCompile(`^[a-z][a-z0-9_.:-]{1,63}$`)

// IsValidKind reports whether kind is a valid namespaced approval kind slug
// (e.g. "tool_l3", "workflow_gate", "ext.billing.refund", "crm:export").
func IsValidKind(kind string) bool {
	return reApprovalKindSlug.MatchString(strings.TrimSpace(kind))
}

// IsValidStatus reports whether status is a valid approval_requests status.
func IsValidStatus(status string) bool {
	switch status {
	case StatusPending, StatusApproved, StatusRejected, StatusExpired, StatusCancelled:
		return true
	default:
		return false
	}
}

// IsValidDecision reports whether decision is approved or rejected.
func IsValidDecision(decision string) bool {
	return decision == DecisionApproved || decision == DecisionRejected
}

// ApprovalRequest represents a row in the unified 0-memory `approval_requests` table.
type ApprovalRequest struct {
	ID              string          `json:"id"`
	OrgID           string          `json:"org_id"`
	SpaceID         string          `json:"space_id"`
	SpaceSlug       string          `json:"space_slug,omitempty"`
	ConversationID  string          `json:"conversation_id,omitempty"`
	RunID           string          `json:"run_id,omitempty"`
	Kind            string          `json:"kind"`
	Status          string          `json:"status"`
	Title           string          `json:"title,omitempty"`
	RiskLevel       string          `json:"risk_level,omitempty"`
	ContextSummary  json.RawMessage `json:"context_summary"`
	Payload         json.RawMessage `json:"payload"`
	IMMessageRef    json.RawMessage `json:"im_message_ref"`
	RequestedBy     string          `json:"requested_by,omitempty"`
	RequestedByName string          `json:"requested_by_name,omitempty"`
	DecidedBy       string          `json:"decided_by,omitempty"`
	DecidedByName   string          `json:"decided_by_name,omitempty"`
	DecisionNote    string          `json:"decision_note"`
	DecidedAt       *time.Time      `json:"decided_at,omitempty"`
	ExpiresAt       *time.Time      `json:"expires_at,omitempty"`
	SLARemainingSec *int64          `json:"sla_remaining_sec,omitempty"`
	IsExpiringSoon      bool            `json:"is_expiring_soon,omitempty"`
	IsOverdue           bool            `json:"is_overdue,omitempty"`
	CanDecide           bool            `json:"can_decide,omitempty"`
	CanCancel           bool            `json:"can_cancel,omitempty"`
	RequiresSelfConfirm bool            `json:"requires_self_confirm,omitempty"`
	CreatedAt           time.Time       `json:"created_at"`
	UpdatedAt       time.Time       `json:"updated_at"`
}

// ApprovalCounts summarizes approval counts by status and SLA urgency.
type ApprovalCounts struct {
	Pending      int64 `json:"pending"`
	Approved     int64 `json:"approved"`
	Rejected     int64 `json:"rejected"`
	Expired      int64 `json:"expired"`
	Cancelled    int64 `json:"cancelled"`
	Total        int64 `json:"total"`
	ExpiringSoon int64 `json:"expiring_soon"`
	Overdue      int64 `json:"overdue"`
}

// ApprovalTimelineEvent represents a single lifecycle audit entry for an approval request.
type ApprovalTimelineEvent struct {
	ID        int64          `json:"id"`
	Action    string         `json:"action"`
	ActorType string         `json:"actor_type"`
	ActorID   string         `json:"actor_id"`
	ActorName string         `json:"actor_name,omitempty"`
	Detail    map[string]any `json:"detail,omitempty"`
	CreatedAt time.Time      `json:"created_at"`
}

// CreateInput defines parameters for creating a new pending HITL approval request.
type CreateInput struct {
	OrgID          string          `json:"org_id,omitempty"`
	SpaceID        string          `json:"space_id,omitempty"`
	SpaceSlug      string          `json:"space_slug,omitempty"`
	ConversationID string          `json:"conversation_id,omitempty"`
	RunID          string          `json:"run_id,omitempty"`
	Kind           string          `json:"kind"`
	ContextSummary json.RawMessage `json:"context_summary,omitempty"`
	Payload        json.RawMessage `json:"payload,omitempty"`
	IMMessageRef   json.RawMessage `json:"im_message_ref,omitempty"`
	RequestedBy    string          `json:"requested_by,omitempty"`
	ActorType      string          `json:"actor_type,omitempty"`
	ActorID        string          `json:"actor_id,omitempty"`
	ExpiresAt      *time.Time      `json:"expires_at,omitempty"`
	TTL            time.Duration   `json:"ttl,omitempty"`
	ImpactMetrics     map[string]any  `json:"impact_metrics,omitempty"`
	IPAddr         string          `json:"ip_addr,omitempty"`
}

// ListFilter filters approval requests returned by Service.List.
type ListFilter struct {
	OrgID               string
	SpaceID             string
	SpaceSlug           string
	AllowedSpaceIDs     []string // Optional SQL space allowlist (`a.space_id = ANY($N::uuid[])`)
	RestrictSpaceAccess bool     // When true, an empty AllowedSpaceIDs fails closed (returns 0 items/counts)
	Status              string
	Kind                string
	Risk                string
	Query               string
	Sort                string // created_desc (default) | sla_asc | risk_desc
	RunID               string
	Limit               int
	Offset              int
}

// AuditEntry describes an event to record into the partitioned `audit_logs` ledger.
type AuditEntry struct {
	OrgID      string         `json:"org_id"`
	SpaceID    string         `json:"space_id,omitempty"`
	ActorType  string         `json:"actor_type"`
	ActorID    string         `json:"actor_id"`
	Action     string         `json:"action"`
	TargetType string         `json:"target_type,omitempty"`
	TargetID   string         `json:"target_id,omitempty"`
	ImpactMetrics map[string]any `json:"impact_metrics,omitempty"`
	Detail     map[string]any `json:"detail,omitempty"`
	IPAddr     string         `json:"ip_addr,omitempty"`
}

// ImpactSummary aggregates boss ROI / Business Impact metrics over a rolling window.
type ImpactSummary struct {
	OrgID               string    `json:"org_id"`
	Days                int       `json:"days"`
	Since               time.Time `json:"since"`
	DocumentsProcessed  int64     `json:"documents_processed"`
	RisksBlocked        int64     `json:"risks_blocked"`
	ApprovalsCreated    int64     `json:"approvals_created"`
	ApprovalsDecided    int64     `json:"approvals_decided"`
	ApprovalsApproved   int64     `json:"approvals_approved"`
	ApprovalsRejected   int64     `json:"approvals_rejected"`
	PendingApprovals    int64     `json:"pending_approvals"`
	AIDraftsAccepted    int64     `json:"ai_drafts_accepted"`
	AIDraftsEdited      int64     `json:"ai_drafts_edited"`
	EstimatedHoursSaved float64   `json:"estimated_hours_saved"`
	TotalAuditEvents    int64     `json:"total_audit_events"`
}

// ApprovalEventData is the compact CloudEvents payload emitted on approval.created and approval.decided.
// Kept intentionally small to stay well below PostgreSQL's 7500-byte NOTIFY ceiling.
type ApprovalEventData struct {
	ApprovalID     string     `json:"approval_id"`
	OrgID          string     `json:"org_id"`
	SpaceID        string     `json:"space_id"`
	SpaceSlug      string     `json:"space_slug,omitempty"`
	ConversationID string     `json:"conversation_id,omitempty"`
	RunID          string     `json:"run_id,omitempty"`
	Kind           string     `json:"kind"`
	Status         string     `json:"status"`
	RequestedBy    string     `json:"requested_by,omitempty"`
	DecidedBy      string     `json:"decided_by,omitempty"`
	DecisionNote   string     `json:"decision_note,omitempty"`
	DecidedAt      *time.Time `json:"decided_at,omitempty"`
	ExpiresAt      *time.Time `json:"expires_at,omitempty"`
}
