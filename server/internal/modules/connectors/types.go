package connectors

import (
	"context"
	"errors"
	"time"

	"github.com/fdbase/fdbase/server/internal/core/approvals"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// Standard queue & job names for PG17 background job integration.
const (
	QueueConnectorSync      = "connector_sync"
	JobKindConnectorSync    = "connectors.sync"
	JobKindWritebackFlush   = "connectors.writeback_flush"
	EventProjectionSynced   = extsdk.EventConnectorProjectionSynced
	EventWritebackCompleted = extsdk.EventConnectorWritebackCompleted
	EventWritebackFailed    = extsdk.EventConnectorWritebackFailed

	eventSourceConnectors = "fdbase/modules/connectors"
)

// Canonical outbox status constants persisted in connector_writeback_outbox.status.
const (
	OutboxStatusPending     = "pending"
	OutboxStatusDispatched  = "dispatched"
	OutboxStatusSucceeded   = "succeeded"
	OutboxStatusDeadLetter  = "dead_letter"
	OutboxStatusCompensated = "compensated"
)

// Canonical connector source statuses persisted in connector_sources.status.
const (
	SourceStatusPending = "pending"
	SourceStatusSyncing = "syncing"
	SourceStatusReady   = "ready"
	SourceStatusError   = "error"
	SourceStatusPaused  = "paused"
)

// Sentinel errors mapped cleanly to HTTP status codes in internal/api/connectors.
var (
	ErrNotFound             = errors.New("connectors: not found")
	ErrConflict             = errors.New("connectors: conflict")
	ErrInvalidInput         = errors.New("connectors: invalid input")
	ErrSSRFBlocked          = errors.New("connectors: ssrf blocked")
	ErrEgressDenied         = errors.New("connectors: egress domain denied")
	ErrDatabaseRequired     = errors.New("connectors: database pool is required")
	ErrVaultRequired        = errors.New("connectors: encryption vault is required for secrets")
	ErrApprovalRequired     = errors.New("connectors: verified approval_id is required for writeback")
	ErrApprovalNotApproved  = errors.New("connectors: approval request is not approved for this space")
	ErrWritebackUnsupported = errors.New("connectors: connector does not support requested writeback operation")
	ErrUnsupportedDriver    = errors.New("connectors: unsupported connector driver")
	ErrSidecarUnavailable   = errors.New("connectors: wire sidecar plugin unavailable")
)

// ConnectorSource is the public metadata view of an external data connector.
// Plaintext secrets are NEVER stored in config_json or exposed on this struct.
type ConnectorSource struct {
	ID                  string                     `json:"id"`
	OrgID               string                     `json:"org_id"`
	SpaceID             string                     `json:"space_id"`
	Slug                string                     `json:"slug"`
	Name                string                     `json:"name"`
	Driver              extsdk.ConnectorDriverKind `json:"driver"`
	PluginSlug          string                     `json:"plugin_slug,omitempty"`
	SourceTable         string                     `json:"source_table"`
	SyncMode            extsdk.SyncMode            `json:"sync_mode"`
	CursorColumn        string                     `json:"cursor_column,omitempty"`
	SyncIntervalSec     int                        `json:"sync_interval_sec"`
	SupportsWriteback   bool                       `json:"supports_writeback"`
	WritebackOperations []string                   `json:"writeback_operations"`
	EgressDomains       []string                   `json:"egress_domains"`
	Config              map[string]any             `json:"config"`
	HasSecrets          bool                       `json:"has_secrets"`
	SecretKeys          []string                   `json:"secret_keys"`
	CursorState         *extsdk.SyncCursor         `json:"cursor_state,omitempty"`
	Status              string                     `json:"status"`
	LastSyncedAt        *time.Time                 `json:"last_synced_at,omitempty"`
	LastError           string                     `json:"last_error,omitempty"`
	CreatedBy           string                     `json:"created_by,omitempty"`
	CreatedAt           time.Time                  `json:"created_at"`
	UpdatedAt           time.Time                  `json:"updated_at"`
}

// CreateSourceInput defines parameters for creating a new space-scoped connector source.
type CreateSourceInput struct {
	OrgID               string                     `json:"org_id"`
	SpaceID             string                     `json:"space_id"`
	Slug                string                     `json:"slug"`
	Name                string                     `json:"name"`
	Driver              extsdk.ConnectorDriverKind `json:"driver"`
	PluginSlug          string                     `json:"plugin_slug,omitempty"`
	SourceTable         string                     `json:"source_table"`
	SyncMode            extsdk.SyncMode            `json:"sync_mode,omitempty"`
	CursorColumn        string                     `json:"cursor_column,omitempty"`
	SyncIntervalSec     int                        `json:"sync_interval_sec,omitempty"`
	SupportsWriteback   bool                       `json:"supports_writeback,omitempty"`
	WritebackOperations []string                   `json:"writeback_operations,omitempty"`
	EgressDomains       []string                   `json:"egress_domains,omitempty"`
	Config              map[string]any             `json:"config,omitempty"`
	Secrets             map[string]string          `json:"secrets,omitempty"`
	CreatedBy           string                     `json:"created_by,omitempty"`
}

// UpdateSourceInput defines mutable fields for updating an existing connector source.
type UpdateSourceInput struct {
	Name                *string           `json:"name,omitempty"`
	SourceTable         *string           `json:"source_table,omitempty"`
	SyncMode            *extsdk.SyncMode  `json:"sync_mode,omitempty"`
	CursorColumn        *string           `json:"cursor_column,omitempty"`
	SyncIntervalSec     *int              `json:"sync_interval_sec,omitempty"`
	SupportsWriteback   *bool             `json:"supports_writeback,omitempty"`
	WritebackOperations []string          `json:"writeback_operations,omitempty"`
	EgressDomains       []string          `json:"egress_domains,omitempty"`
	Config              map[string]any    `json:"config,omitempty"`
	Secrets             map[string]string `json:"secrets,omitempty"`
	ClearSecrets        bool              `json:"clear_secrets,omitempty"`
	Status              *string           `json:"status,omitempty"`
}

// SyncRun represents a persisted row in connector_sync_runs.
type SyncRun struct {
	ID           string             `json:"id"`
	OrgID        string             `json:"org_id"`
	SpaceID      string             `json:"space_id"`
	ConnectorID  string             `json:"connector_id"`
	Trigger      string             `json:"trigger"`
	SyncMode     extsdk.SyncMode    `json:"sync_mode"`
	Status       string             `json:"status"`
	CursorBefore *extsdk.SyncCursor `json:"cursor_before,omitempty"`
	CursorAfter  *extsdk.SyncCursor `json:"cursor_after,omitempty"`
	RowsFetched  int                `json:"rows_fetched"`
	RowsUpserted int                `json:"rows_upserted"`
	RowsDeleted  int                `json:"rows_deleted"`
	DurationMS   int64              `json:"duration_ms"`
	Error        string             `json:"error,omitempty"`
	StartedAt    time.Time          `json:"started_at"`
	FinishedAt   *time.Time         `json:"finished_at,omitempty"`
}

// TriggerSyncInput configures a manual, scheduled, or job-driven sync run.
type TriggerSyncInput struct {
	OrgID       string          `json:"org_id"`
	SpaceID     string          `json:"space_id"`
	SpaceSlug   string          `json:"space_slug,omitempty"`
	ConnectorID string          `json:"connector_id"`
	SourceTable string          `json:"source_table,omitempty"`
	SyncMode    extsdk.SyncMode `json:"sync_mode,omitempty"`
	Trigger     string          `json:"trigger,omitempty"`
	BatchSize   int             `json:"batch_size,omitempty"`
	ResetCursor bool            `json:"reset_cursor,omitempty"`
	Principal   extsdk.Principal
}

// WritebackListFilter filters writeback outbox queries.
type WritebackListFilter struct {
	OrgID       string
	SpaceID     string
	SpaceIDs    []string
	ConnectorID string
	Status      string
	Limit       int
	Offset      int
}

// WireDispatcher abstracts ext/wire v2 Hub RPCs for Tier C sidecar connectors.
type WireDispatcher interface {
	SyncConnectorBatch(ctx context.Context, slug string, principal extsdk.Principal, req extsdk.SyncBatchRequest) (*extsdk.SyncBatchResponse, error)
	ExecuteConnectorWriteback(ctx context.Context, slug string, principal extsdk.Principal, req extsdk.WritebackRequest) (*extsdk.WritebackResponse, error)
}

// ApprovalVerifier decouples writeback HITL verification & audit logging from concrete approvals.Service.
type ApprovalVerifier interface {
	Get(ctx context.Context, id string) (approvals.ApprovalRequest, error)
	RecordAudit(ctx context.Context, entry approvals.AuditEntry) error
}

// CompensationHook is invoked when a writeback outbox item transitions to dead_letter so
// callers/plugins can trigger compensating actions or alert workflows.
type CompensationHook func(ctx context.Context, item extsdk.WritebackOutboxItem, cause error) error
