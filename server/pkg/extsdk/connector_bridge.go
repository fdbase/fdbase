package extsdk

import (
	"context"
	"time"
)

// Standard CloudEvents v1.0 event types emitted by the Enterprise Data Connectors brick.
const (
	EventConnectorProjectionSynced   = "ext.connectors.projection.synced"
	EventConnectorWritebackCompleted = "ext.connectors.writeback.completed"
	EventConnectorWritebackFailed    = "ext.connectors.writeback.failed"
	EventConnectorSyncPaused         = "ext.connectors.sync.paused"
)

// ProjectionSort specifies a deterministic ORDER BY clause on a projection payload property or source_pk.
type ProjectionSort struct {
	Property string `json:"-"`
	Desc     bool   `json:"-"`
	Numeric  bool   `json:"-"`
}

// ProjectionQueryFilter scopes materialized external projection queries for L3 consumers
// (such as modules/ontology) without any cross-module Go imports or direct SQL coupling.
type ProjectionQueryFilter struct {
	OrgID          string           `json:"org_id,omitempty"`
	SpaceID        string           `json:"space_id,omitempty"`
	SpaceSlug      string           `json:"space_slug,omitempty"`
	ConnectorID    string           `json:"connector_id,omitempty"`
	ConnectorSlug  string           `json:"connector_slug,omitempty"`
	SourceTable    string           `json:"source_table,omitempty"`
	SourcePK       string           `json:"source_pk,omitempty"`
	AfterSourcePK  string           `json:"after_source_pk,omitempty"` // optional keyset cursor (source_pk > after_source_pk)
	SkipTotal      bool             `json:"skip_total,omitempty"`      // skip SELECT COUNT(*) for fast keyset pagination
	IncludeDeleted bool             `json:"include_deleted,omitempty"`
	Filters        map[string]any   `json:"filters,omitempty"`
	Limit          int              `json:"limit,omitempty"`
	Offset         int              `json:"offset,omitempty"`
	ExtraWhereSQL  string           `json:"-"` // internal parameterized predicate (e.g. Ontology OSP/Filter pushdown); never exposed via JSON/OpenAPI
	ExtraWhereArgs []any            `json:"-"` // positional args ($1..$N) bound to ExtraWhereSQL
	Sorts          []ProjectionSort `json:"-"` // internal ORDER BY clauses validated against reFilterFieldKey
}

// ProjectionRow represents a single materialized projection record with mandatory lineage.
type ProjectionRow struct {
	ID             string         `json:"id"`
	OrgID          string         `json:"org_id"`
	SpaceID        string         `json:"space_id"`
	ConnectorID    string         `json:"connector_id"`
	ConnectorSlug  string         `json:"connector_slug,omitempty"`
	SourceSystem   string         `json:"source_system"`
	SourceTable    string         `json:"source_table"`
	SourcePK       string         `json:"source_pk"`
	Payload        map[string]any `json:"payload"`
	CursorValue    string         `json:"cursor_value,omitempty"`
	SourceChecksum string         `json:"source_checksum,omitempty"`
	SourceETag     string         `json:"source_etag,omitempty"`
	SyncRunID      string         `json:"sync_run_id,omitempty"`
	SyncedAt       time.Time      `json:"synced_at"`
	DeletedAt      *time.Time     `json:"deleted_at,omitempty"`
}

// ProjectionReader is the narrow L2 read-only capability provided by modules/connectors
// over Cordis Token[T] so modules/ontology can query materialized external projections
// with zero direct module imports.
type ProjectionReader interface {
	QueryProjections(ctx context.Context, filter ProjectionQueryFilter) ([]ProjectionRow, int64, error)
	GetProjection(ctx context.Context, orgID, spaceID, connectorSlug, sourceTable, sourcePK string) (*ProjectionRow, error)
}

// WritebackEnqueueInput describes an approval-gated writeback request submitted to the
// transactional connector writeback outbox.
type WritebackEnqueueInput struct {
	OrgID             string         `json:"org_id"`
	SpaceID           string         `json:"space_id"`
	SpaceSlug         string         `json:"space_slug,omitempty"`
	ConnectorID       string         `json:"connector_id,omitempty"`
	ConnectorSlug     string         `json:"connector_slug,omitempty"`
	IdempotencyKey    string         `json:"idempotency_key"`
	Operation         string         `json:"operation"`
	ApprovalID        string         `json:"approval_id"`
	ApprovalPolicy    string         `json:"approval_policy,omitempty"`
	TriggerSource     string         `json:"trigger_source,omitempty"`
	ChannelVisibility string         `json:"channel_visibility,omitempty"`
	PrincipalRole     string         `json:"principal_role,omitempty"`
	ActionID          string         `json:"action_id,omitempty"`
	ActorID           string         `json:"actor_id,omitempty"`
	Payload           map[string]any `json:"payload,omitempty"`
	MaxAttempts       int            `json:"max_attempts,omitempty"`
}

// WritebackOutboxItem is the L2 view of a persisted transactional writeback outbox record.
type WritebackOutboxItem struct {
	ID             string         `json:"id"`
	OrgID          string         `json:"org_id"`
	SpaceID        string         `json:"space_id"`
	ConnectorID    string         `json:"connector_id"`
	ConnectorSlug  string         `json:"connector_slug,omitempty"`
	IdempotencyKey string         `json:"idempotency_key"`
	Operation      string         `json:"operation"`
	Payload        map[string]any `json:"payload,omitempty"`
	Status         string         `json:"status"` // pending | dispatched | succeeded | dead_letter | compensated
	AttemptCount   int            `json:"attempt_count"`
	MaxAttempts    int            `json:"max_attempts"`
	NextRetryAt    time.Time      `json:"next_retry_at"`
	LastError      string         `json:"last_error,omitempty"`
	ExternalRef    string         `json:"external_ref,omitempty"`
	Result         map[string]any `json:"result,omitempty"`
	ApprovalID     string         `json:"approval_id"`
	ActionID       string         `json:"action_id,omitempty"`
	ActorID        string         `json:"actor_id,omitempty"`
	AuditRef       string         `json:"audit_ref,omitempty"`
	CreatedAt      time.Time      `json:"created_at"`
	UpdatedAt      time.Time      `json:"updated_at"`
	CompletedAt    *time.Time     `json:"completed_at,omitempty"`
}

// WritebackEnqueuer is the narrow L2 writeback capability provided by modules/connectors
// over Cordis Token[T] so modules/ontology actions can enqueue HITL-approved writebacks
// with zero direct module imports.
type WritebackEnqueuer interface {
	EnqueueWriteback(ctx context.Context, in WritebackEnqueueInput) (*WritebackOutboxItem, error)
}
