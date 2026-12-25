package extsdk

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
)

const (
	// MaxWireOntologyQueryLimit caps records requested per `ontology.query` RPC call.
	MaxWireOntologyQueryLimit = 5000

	// MaxWireEventPayloadBytes caps outbound plugin `event.publish` payloads so they stay
	// safely within PostgreSQL 17 NOTIFY (8,000 byte) envelopes.
	MaxWireEventPayloadBytes = 7500
)

// --- Wire v2 Ontology Provider RPC Contracts (`ontology.query`, `ontology.get`, `ontology.mutate`) ---

// WireOntologyFilter carries a structured semantic filter predicate pushed down to a wire_provider plugin.
// The host ALWAYS re-evaluates OSP row filters and PSP property masks in memory after the plugin responds.
type WireOntologyFilter struct {
	Property string `json:"property"`
	Op       string `json:"op"` // eq, neq, gt, gte, lt, lte, in, contains
	Value    any    `json:"value"`
}

// WireOntologySort specifies result ordering pushed down to a wire_provider plugin.
type WireOntologySort struct {
	Property string `json:"property"`
	Desc     bool   `json:"desc,omitempty"`
}

// WireOntologyRecord is a normalized record returned by a wire_provider plugin before host OSP/PSP enforcement.
type WireOntologyRecord struct {
	ID         string         `json:"id"`
	BackingURI string         `json:"backing_uri,omitempty"`
	Properties map[string]any `json:"properties"`
	Lineage    *RecordLineage `json:"lineage,omitempty"`
	UpdatedAt  *time.Time     `json:"updated_at,omitempty"`
}

// OntologyQueryRequest invokes `ontology.query` on a connected wire_provider plugin.
type OntologyQueryRequest struct {
	SpaceID      string               `json:"space_id,omitempty"`
	SpaceSlug    string               `json:"space_slug"`
	Namespace    string               `json:"namespace"`
	ObjectType   string               `json:"object_type"`
	ResourceType string               `json:"resource_type"`
	Principal    Principal            `json:"principal"`
	Filters      []WireOntologyFilter `json:"filters,omitempty"`
	Sort         []WireOntologySort   `json:"sort,omitempty"`
	Limit        int                  `json:"limit,omitempty"`
	Offset       int                  `json:"offset,omitempty"`
}

// Validate enforces structural invariants for OntologyQueryRequest.
func (r OntologyQueryRequest) Validate() error {
	if !isValidSpaceSegment(r.SpaceSlug) && strings.TrimSpace(r.SpaceID) == "" {
		return errors.New("ontology.query requires space_slug or space_id")
	}
	if r.SpaceSlug != "" && !isValidSpaceSegment(r.SpaceSlug) {
		return fmt.Errorf("ontology.query has invalid space_slug %q", r.SpaceSlug)
	}
	if !IsValidOntologyIdent(r.Namespace) {
		return fmt.Errorf("ontology.query has invalid namespace %q", r.Namespace)
	}
	if !IsValidOntologyIdent(r.ObjectType) {
		return fmt.Errorf("ontology.query has invalid object_type %q", r.ObjectType)
	}
	if !IsValidOntologyIdent(r.ResourceType) {
		return fmt.Errorf("ontology.query has invalid resource_type %q", r.ResourceType)
	}
	if r.Limit < 0 || r.Limit > MaxWireOntologyQueryLimit {
		return fmt.Errorf("ontology.query limit %d must be between 0 and %d", r.Limit, MaxWireOntologyQueryLimit)
	}
	if r.Offset < 0 {
		return fmt.Errorf("ontology.query offset %d must be non-negative", r.Offset)
	}
	for i, flt := range r.Filters {
		if !IsValidOntologyIdent(flt.Property) {
			return fmt.Errorf("ontology.query filters[%d] has invalid property %q", i, flt.Property)
		}
		if !isValidWireOntologyFilterOp(flt.Op) {
			return fmt.Errorf("ontology.query filters[%d] has unsupported op %q", i, flt.Op)
		}
	}
	for i, sp := range r.Sort {
		if !IsValidOntologyIdent(sp.Property) {
			return fmt.Errorf("ontology.query sort[%d] has invalid property %q", i, sp.Property)
		}
	}
	return nil
}

func isValidWireOntologyFilterOp(op string) bool {
	switch strings.ToLower(strings.TrimSpace(op)) {
	case "", "eq", "=", "neq", "!=", "gt", ">", "gte", ">=", "lt", "<", "lte", "<=", "in", "contains":
		return true
	default:
		return false
	}
}

// OntologyQueryResponse is the structured output of `ontology.query`.
type OntologyQueryResponse struct {
	Records []WireOntologyRecord `json:"records"`
	Total   int                  `json:"total,omitempty"`
	HasMore bool                 `json:"has_more,omitempty"`
}

// OntologyGetRequest invokes `ontology.get` on a connected wire_provider plugin.
type OntologyGetRequest struct {
	SpaceID      string    `json:"space_id,omitempty"`
	SpaceSlug    string    `json:"space_slug"`
	Namespace    string    `json:"namespace"`
	ObjectType   string    `json:"object_type"`
	ResourceType string    `json:"resource_type"`
	ObjectID     string    `json:"object_id"`
	Principal    Principal `json:"principal"`
}

// Validate enforces structural invariants for OntologyGetRequest.
func (r OntologyGetRequest) Validate() error {
	if !isValidSpaceSegment(r.SpaceSlug) && strings.TrimSpace(r.SpaceID) == "" {
		return errors.New("ontology.get requires space_slug or space_id")
	}
	if r.SpaceSlug != "" && !isValidSpaceSegment(r.SpaceSlug) {
		return fmt.Errorf("ontology.get has invalid space_slug %q", r.SpaceSlug)
	}
	if !IsValidOntologyIdent(r.Namespace) {
		return fmt.Errorf("ontology.get has invalid namespace %q", r.Namespace)
	}
	if !IsValidOntologyIdent(r.ObjectType) {
		return fmt.Errorf("ontology.get has invalid object_type %q", r.ObjectType)
	}
	if !IsValidOntologyIdent(r.ResourceType) {
		return fmt.Errorf("ontology.get has invalid resource_type %q", r.ResourceType)
	}
	if strings.TrimSpace(r.ObjectID) == "" {
		return errors.New("ontology.get requires object_id")
	}
	return nil
}

// OntologyGetResponse is the structured output of `ontology.get`.
type OntologyGetResponse struct {
	Record *WireOntologyRecord `json:"record,omitempty"`
	Found  bool                `json:"found"`
}

// OntologyMutateOp identifies a mutation kind executed via `ontology.mutate`.
type OntologyMutateOp string

const (
	OntologyMutateCreate OntologyMutateOp = "create"
	OntologyMutateUpdate OntologyMutateOp = "mutate"
	OntologyMutateDelete OntologyMutateOp = "delete"
)

// IsValidOntologyMutateOp reports whether op is a supported `ontology.mutate` operation.
func IsValidOntologyMutateOp(op OntologyMutateOp) bool {
	switch op {
	case OntologyMutateCreate, OntologyMutateUpdate, OntologyMutateDelete:
		return true
	default:
		return false
	}
}

// OntologyMutateRequest invokes `ontology.mutate` on a connected wire_provider plugin
// from a governed Kinetic ActionType (after host pre-flight validation and optional L1 HITL approval).
type OntologyMutateRequest struct {
	SpaceID        string           `json:"space_id,omitempty"`
	SpaceSlug      string           `json:"space_slug"`
	Namespace      string           `json:"namespace"`
	ObjectType     string           `json:"object_type"`
	ResourceType   string           `json:"resource_type"`
	Operation      OntologyMutateOp `json:"operation"`
	ObjectID       string           `json:"object_id,omitempty"`
	Patch          map[string]any   `json:"patch,omitempty"`
	IdempotencyKey string           `json:"idempotency_key,omitempty"`
	ApprovalID     string           `json:"approval_id,omitempty"`
	ExecutionID    string           `json:"execution_id,omitempty"`
	Principal      Principal        `json:"principal"`
}

// Validate enforces structural and security invariants for OntologyMutateRequest.
func (r OntologyMutateRequest) Validate() error {
	if !isValidSpaceSegment(r.SpaceSlug) && strings.TrimSpace(r.SpaceID) == "" {
		return errors.New("ontology.mutate requires space_slug or space_id")
	}
	if r.SpaceSlug != "" && !isValidSpaceSegment(r.SpaceSlug) {
		return fmt.Errorf("ontology.mutate has invalid space_slug %q", r.SpaceSlug)
	}
	if !IsValidOntologyIdent(r.Namespace) {
		return fmt.Errorf("ontology.mutate has invalid namespace %q", r.Namespace)
	}
	if !IsValidOntologyIdent(r.ObjectType) {
		return fmt.Errorf("ontology.mutate has invalid object_type %q", r.ObjectType)
	}
	if !IsValidOntologyIdent(r.ResourceType) {
		return fmt.Errorf("ontology.mutate has invalid resource_type %q", r.ResourceType)
	}
	if !IsValidOntologyMutateOp(r.Operation) {
		return fmt.Errorf("ontology.mutate has invalid operation %q", r.Operation)
	}
	if strings.TrimSpace(r.Principal.UserID) == "" {
		return errors.New("ontology.mutate requires authenticated principal.user_id")
	}
	switch r.Operation {
	case OntologyMutateCreate:
		if len(r.Patch) == 0 {
			return errors.New("ontology.mutate create requires non-empty patch")
		}
	case OntologyMutateUpdate:
		if strings.TrimSpace(r.ObjectID) == "" {
			return errors.New("ontology.mutate update requires object_id")
		}
		if len(r.Patch) == 0 {
			return errors.New("ontology.mutate update requires non-empty patch")
		}
	case OntologyMutateDelete:
		if strings.TrimSpace(r.ObjectID) == "" {
			return errors.New("ontology.mutate delete requires object_id")
		}
	}
	return nil
}

// OntologyMutateResponse is the structured output of `ontology.mutate`.
type OntologyMutateResponse struct {
	Record   *WireOntologyRecord `json:"record,omitempty"`
	ObjectID string              `json:"object_id,omitempty"`
	Deleted  bool                `json:"deleted,omitempty"`
	Output   map[string]any      `json:"output,omitempty"`
}

// --- L2-05 Plugin <-> Host Controlled Callback Contracts ---

// EventPublishRequest is sent by an out-of-process plugin via `event.publish` to emit
// a CloudEvents v1.0 domain event onto the host EventBus (validated against manifest `events.emits`).
type EventPublishRequest struct {
	ID         string          `json:"id,omitempty"`
	Type       string          `json:"type"`
	OrgID      string          `json:"org_id,omitempty"`
	SpaceID    string          `json:"space_id,omitempty"`
	SubjectURI string          `json:"subject_uri,omitempty"`
	Data       json.RawMessage `json:"data,omitempty"`
}

// Validate checks basic syntax and payload size bounds for EventPublishRequest.
func (r EventPublishRequest) Validate() error {
	t := strings.TrimSpace(r.Type)
	if !isValidEventType(t) {
		return fmt.Errorf("event.publish has invalid event type %q", r.Type)
	}
	if strings.Contains(t, "*") {
		return fmt.Errorf("event.publish forbids wildcard event type %q", r.Type)
	}
	if len(r.Data) > MaxWireEventPayloadBytes {
		return fmt.Errorf("event.publish payload size %d exceeds max %d bytes", len(r.Data), MaxWireEventPayloadBytes)
	}
	if len(r.Data) > 0 && !json.Valid(r.Data) {
		return errors.New("event.publish data must be valid JSON")
	}
	if strings.TrimSpace(r.SubjectURI) != "" {
		if _, err := ParseURI(r.SubjectURI); err != nil {
			return fmt.Errorf("event.publish invalid subject_uri: %w", err)
		}
	}
	return nil
}

// EventPublishResponse acknowledges an accepted `event.publish` call.
type EventPublishResponse struct {
	Accepted bool   `json:"accepted"`
	EventID  string `json:"event_id"`
}

// ApprovalCreateRequest is sent by an out-of-process plugin via `approval.create`
// to create a persistent L1 `core/approvals` HITL request.
type ApprovalCreateRequest struct {
	OrgID          string          `json:"org_id,omitempty"`
	SpaceID        string          `json:"space_id,omitempty"`
	SpaceSlug      string          `json:"space_slug,omitempty"`
	Kind           string          `json:"kind"`
	RiskLevel      RiskLevel       `json:"risk_level,omitempty"`
	Principal      Principal       `json:"principal"`
	SubjectURI     string          `json:"subject_uri,omitempty"`
	ContextSummary json.RawMessage `json:"context_summary,omitempty"`
	Payload        json.RawMessage `json:"payload,omitempty"`
}

// Validate checks structural, risk-level, and caller-principal invariants for ApprovalCreateRequest.
func (r ApprovalCreateRequest) Validate() error {
	if strings.TrimSpace(r.Kind) == "" {
		return errors.New("approval.create requires kind")
	}
	if len(r.Kind) > 128 {
		return errors.New("approval.create kind exceeds 128 characters")
	}
	if r.RiskLevel != "" && !IsValidRiskLevel(r.RiskLevel) {
		return fmt.Errorf("approval.create has invalid risk_level %q", r.RiskLevel)
	}
	if r.RiskLevel == RiskL0 {
		return errors.New("approval.create requires risk_level L1, L2, or L3 (not L0)")
	}
	if strings.TrimSpace(r.Principal.UserID) == "" {
		return errors.New("approval.create requires authenticated principal.user_id")
	}
	if strings.TrimSpace(r.SpaceID) == "" && strings.TrimSpace(r.SpaceSlug) == "" {
		return errors.New("approval.create requires space_id or space_slug")
	}
	if r.SpaceSlug != "" && !isValidSpaceSegment(r.SpaceSlug) {
		return fmt.Errorf("approval.create has invalid space_slug %q", r.SpaceSlug)
	}
	if len(r.ContextSummary) > 0 && !json.Valid(r.ContextSummary) {
		return errors.New("approval.create context_summary must be valid JSON")
	}
	if len(r.Payload) > 0 && !json.Valid(r.Payload) {
		return errors.New("approval.create payload must be valid JSON")
	}
	return nil
}

// ApprovalCreateResponse returns the created L1 approval identifier and initial status.
type ApprovalCreateResponse struct {
	ApprovalID string `json:"approval_id"`
	Status     string `json:"status"`
}

// ApprovalDecidedNotification is pushed by the host via `approval.decided` ONLY to the
// plugin that originated the corresponding `approval.create` request.
type ApprovalDecidedNotification struct {
	ApprovalID string    `json:"approval_id"`
	Kind       string    `json:"kind"`
	OrgID      string    `json:"org_id,omitempty"`
	SpaceID    string    `json:"space_id,omitempty"`
	SubjectURI string    `json:"subject_uri,omitempty"`
	Status     string    `json:"status"`
	DecidedBy  string    `json:"decided_by,omitempty"`
	DecidedAt  time.Time `json:"decided_at,omitempty"`
}

// SpaceLifecycleAction identifies a host space lifecycle transition dispatched via `space.lifecycle`.
type SpaceLifecycleAction string

const (
	SpaceLifecycleArchived SpaceLifecycleAction = "space.archived"
	SpaceLifecycleDeleted  SpaceLifecycleAction = "space.deleted"
)

// IsValidSpaceLifecycleAction reports whether a is a canonical SpaceLifecycleAction.
func IsValidSpaceLifecycleAction(a SpaceLifecycleAction) bool {
	return a == SpaceLifecycleArchived || a == SpaceLifecycleDeleted
}

// SpaceLifecycleEvent is pushed by the host via `space.lifecycle` to registered plugins
// when a space is archived or deleted so plugins can clean up or archive isolated state.
type SpaceLifecycleEvent struct {
	Action     SpaceLifecycleAction `json:"action"`
	OrgID      string               `json:"org_id,omitempty"`
	SpaceID    string               `json:"space_id"`
	SpaceSlug  string               `json:"space_slug,omitempty"`
	OccurredAt time.Time            `json:"occurred_at,omitempty"`
}

// Validate checks SpaceLifecycleEvent invariants.
func (e SpaceLifecycleEvent) Validate() error {
	if !IsValidSpaceLifecycleAction(e.Action) {
		return fmt.Errorf("space.lifecycle has invalid action %q", e.Action)
	}
	if strings.TrimSpace(e.SpaceID) == "" {
		return errors.New("space.lifecycle requires space_id")
	}
	return nil
}
