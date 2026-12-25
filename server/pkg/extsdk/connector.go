package extsdk

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"
)

const (
	// ConnectorSchemaVersionV1 is the canonical schemaVersion for FDBase Enterprise Data Connectors.
	ConnectorSchemaVersionV1 = "fdbase.connector/v1"

	// MethodConnectorDiscoverSchema is the canonical wire v2 RPC method for external connector schema discovery.
	MethodConnectorDiscoverSchema = "connector.discover_schema"

	// MaxConnectorBatchSize caps records returned in a single sync batch RPC frame.
	MaxConnectorBatchSize = 5000

	// MaxDiscoverTables caps tables returned in a single discover_schema response.
	MaxDiscoverTables = 128

	// MaxDiscoverFieldsPerTable caps fields returned for a single discovered table.
	MaxDiscoverFieldsPerTable = 500

	// MaxDiscoverFieldOptions caps select options returned for a single discovered field.
	MaxDiscoverFieldOptions = 500

	// MaxConnectorWebhookBodyBytes caps inbound connector webhook payloads (1 MiB).
	MaxConnectorWebhookBodyBytes = 1 << 20
)

// ConnectorDriverKind identifies the driver implementing an Enterprise Data Connector.
type ConnectorDriverKind string

const (
	ConnectorDriverPostgres    ConnectorDriverKind = "postgres"
	ConnectorDriverMySQL       ConnectorDriverKind = "mysql"
	ConnectorDriverSQLServer   ConnectorDriverKind = "sqlserver"
	ConnectorDriverRestAPI     ConnectorDriverKind = "rest_api"
	ConnectorDriverS3          ConnectorDriverKind = "s3"
	ConnectorDriverWebDAV      ConnectorDriverKind = "webdav"
	ConnectorDriverLocalFS     ConnectorDriverKind = "local_fs"
	ConnectorDriverMockERP     ConnectorDriverKind = "mock_erp"
	ConnectorDriverWireSidecar ConnectorDriverKind = "wire_sidecar"
)

// SyncMode specifies how an external source projects records into PG17 materialized storage.
type SyncMode string

const (
	SyncModeFullRefresh       SyncMode = "full_refresh"
	SyncModeIncrementalCursor SyncMode = "incremental_cursor"
	SyncModeWebhookCDC        SyncMode = "webhook_cdc"
)

// WritebackStatus tracks the lifecycle state of an approval-gated writeback outbox item.
type WritebackStatus string

const (
	WritebackStatusPending     WritebackStatus = "pending"
	WritebackStatusExecuting   WritebackStatus = "executing"
	WritebackStatusSucceeded   WritebackStatus = "succeeded"
	WritebackStatusFailed      WritebackStatus = "failed"
	WritebackStatusDeadLetter  WritebackStatus = "dead_letter"
	WritebackStatusCompensated WritebackStatus = "compensated"
)

// ConnectorManifest declares an Enterprise Data Connector (`fdbase.connector/v1`).
type ConnectorManifest struct {
	SchemaVersion       string              `json:"schemaVersion" yaml:"schemaVersion"`
	ID                  string              `json:"id" yaml:"id"`
	Slug                string              `json:"slug" yaml:"slug"`
	Name                map[string]string   `json:"name,omitempty" yaml:"name,omitempty"`
	Description         map[string]string   `json:"description,omitempty" yaml:"description,omitempty"`
	Driver              ConnectorDriverKind `json:"driver" yaml:"driver"`
	PluginSlug          string              `json:"pluginSlug,omitempty" yaml:"pluginSlug,omitempty"`
	SyncModes           []SyncMode          `json:"syncModes" yaml:"syncModes"`
	SupportsWriteback   bool                `json:"supportsWriteback,omitempty" yaml:"supportsWriteback,omitempty"`
	WritebackOperations []string            `json:"writebackOperations,omitempty" yaml:"writebackOperations,omitempty"`
	SecretFields        []string            `json:"secretFields,omitempty" yaml:"secretFields,omitempty"`
	EgressDomains       []string            `json:"egressDomains,omitempty" yaml:"egressDomains,omitempty"`
	ConfigSchema        map[string]any      `json:"configSchema,omitempty" yaml:"configSchema,omitempty"`
}

// ParseConnectorManifest parses and validates a JSON `fdbase.connector/v1` manifest.
func ParseConnectorManifest(data []byte) (*ConnectorManifest, error) {
	if len(data) == 0 {
		return nil, errors.New("connector manifest is empty")
	}
	var m ConnectorManifest
	if err := json.Unmarshal(data, &m); err != nil {
		return nil, fmt.Errorf("parse connector manifest: %w", err)
	}
	if err := m.Validate(); err != nil {
		return nil, err
	}
	return &m, nil
}

// Validate enforces all L2 `fdbase.connector/v1` manifest invariants.
func (m *ConnectorManifest) Validate() error {
	if m == nil {
		return errors.New("connector manifest is nil")
	}
	if m.SchemaVersion != ConnectorSchemaVersionV1 {
		return fmt.Errorf("unsupported connector schemaVersion %q (expected %q)", m.SchemaVersion, ConnectorSchemaVersionV1)
	}
	if strings.TrimSpace(m.ID) == "" {
		return errors.New("connector manifest id is required")
	}
	if !isValidSpaceSegment(m.Slug) {
		return fmt.Errorf("connector manifest slug %q is invalid", m.Slug)
	}
	if !IsValidConnectorDriver(m.Driver) {
		return fmt.Errorf("connector manifest driver %q is unsupported", m.Driver)
	}
	if m.Driver == ConnectorDriverWireSidecar && !isValidExtSlug(m.PluginSlug) {
		return fmt.Errorf("wire_sidecar connector requires valid pluginSlug (got %q)", m.PluginSlug)
	}
	if len(m.SyncModes) == 0 {
		return errors.New("connector manifest requires at least one syncMode")
	}
	seenModes := make(map[SyncMode]struct{}, len(m.SyncModes))
	for _, sm := range m.SyncModes {
		if !IsValidSyncMode(sm) {
			return fmt.Errorf("connector manifest has invalid syncMode %q", sm)
		}
		if _, dup := seenModes[sm]; dup {
			return fmt.Errorf("connector manifest has duplicate syncMode %q", sm)
		}
		seenModes[sm] = struct{}{}
	}
	if m.SupportsWriteback && len(m.WritebackOperations) == 0 {
		return errors.New("connector supporting writeback must declare at least one writebackOperation")
	}
	for i, op := range m.WritebackOperations {
		if !IsValidOntologyIdent(op) {
			return fmt.Errorf("connector writebackOperations[%d] %q is invalid", i, op)
		}
	}
	return nil
}

// IsValidConnectorDriver reports whether d is a canonical connector driver kind.
func IsValidConnectorDriver(d ConnectorDriverKind) bool {
	switch d {
	case ConnectorDriverPostgres, ConnectorDriverMySQL, ConnectorDriverSQLServer,
		ConnectorDriverRestAPI, ConnectorDriverS3, ConnectorDriverWebDAV,
		ConnectorDriverLocalFS, ConnectorDriverMockERP, ConnectorDriverWireSidecar:
		return true
	default:
		return false
	}
}

// IsValidSyncMode reports whether m is a canonical synchronization mode.
func IsValidSyncMode(m SyncMode) bool {
	switch m {
	case SyncModeFullRefresh, SyncModeIncrementalCursor, SyncModeWebhookCDC:
		return true
	default:
		return false
	}
}

// IsValidWritebackStatus reports whether s is a canonical writeback status.
func IsValidWritebackStatus(s WritebackStatus) bool {
	switch s {
	case WritebackStatusPending, WritebackStatusExecuting, WritebackStatusSucceeded,
		WritebackStatusFailed, WritebackStatusDeadLetter, WritebackStatusCompensated:
		return true
	default:
		return false
	}
}

// SyncCursor represents an incremental synchronization bookmark for external projections.
type SyncCursor struct {
	Column      string    `json:"column,omitempty"`
	Value       string    `json:"value,omitempty"`
	OpaqueToken string    `json:"opaque_token,omitempty"`
	UpdatedAt   time.Time `json:"updated_at,omitempty"`
}

// SyncBatchRequest requests one batch of records from a built-in driver or wire v2 sidecar (`connector.sync_batch`).
type SyncBatchRequest struct {
	ConnectorID string         `json:"connector_id"`
	SpaceSlug   string         `json:"space_slug"`
	SourceTable string         `json:"source_table"`
	SyncMode    SyncMode       `json:"sync_mode"`
	Cursor      *SyncCursor    `json:"cursor,omitempty"`
	BatchSize   int            `json:"batch_size,omitempty"`
	Config      map[string]any `json:"config,omitempty"`
	// Secrets carries transient, per-RPC decrypted Vault credentials in memory only.
	// Callers MUST NEVER persist Secrets to disk, audit logs, or error stacks.
	Secrets map[string]string `json:"secrets,omitempty"`
}

// Sanitized returns a shallow copy of SyncBatchRequest with transient Secrets stripped
// so it is safe to serialize into audit logs or diagnostics.
func (r SyncBatchRequest) Sanitized() SyncBatchRequest {
	r.Secrets = nil
	return r
}

// LogValue implements slog.LogValuer to guarantee transient Secrets are never emitted to logs.
func (r SyncBatchRequest) LogValue() slog.Value {
	return slog.GroupValue(
		slog.String("connector_id", r.ConnectorID),
		slog.String("space_slug", r.SpaceSlug),
		slog.String("source_table", r.SourceTable),
		slog.String("sync_mode", string(r.SyncMode)),
		slog.Int("batch_size", r.BatchSize),
		slog.String("secrets", redactedSecretKeysSummary(r.Secrets)),
	)
}

// Validate checks SyncBatchRequest invariants.
func (r SyncBatchRequest) Validate() error {
	if strings.TrimSpace(r.ConnectorID) == "" {
		return errors.New("sync batch request requires connector_id")
	}
	if !isValidSpaceSegment(r.SpaceSlug) {
		return fmt.Errorf("sync batch request has invalid space_slug %q", r.SpaceSlug)
	}
	if !isValidSourceTableIdent(r.SourceTable) {
		return fmt.Errorf("sync batch request has invalid source_table %q", r.SourceTable)
	}
	if !IsValidSyncMode(r.SyncMode) {
		return fmt.Errorf("sync batch request has invalid sync_mode %q", r.SyncMode)
	}
	if r.BatchSize < 0 || r.BatchSize > MaxConnectorBatchSize {
		return fmt.Errorf("sync batch request batch_size %d must be between 0 and %d", r.BatchSize, MaxConnectorBatchSize)
	}
	return nil
}

// RecordLineage records immutable provenance for every materialized external projection row.
type RecordLineage struct {
	SourceSystem   string    `json:"source_system"`
	SourceTable    string    `json:"source_table,omitempty"`
	SourcePK       string    `json:"source_pk"`
	SyncedAt       time.Time `json:"synced_at"`
	SourceChecksum string    `json:"source_checksum,omitempty"`
	SourceETag     string    `json:"source_etag,omitempty"`
	SyncRunID      string    `json:"sync_run_id,omitempty"`
}

// Validate checks mandatory lineage provenance fields.
func (l RecordLineage) Validate() error {
	if strings.TrimSpace(l.SourceSystem) == "" {
		return errors.New("record lineage requires source_system")
	}
	if strings.TrimSpace(l.SourcePK) == "" {
		return errors.New("record lineage requires source_pk")
	}
	if l.SyncedAt.IsZero() {
		return errors.New("record lineage requires synced_at")
	}
	return nil
}

// ProjectedRecord represents one external business entity materialized into PG17 with lineage.
// Drivers may populate RawJSON directly to avoid redundant Unmarshal/Marshal round-trips;
// Data remains 100% supported for backward compatibility.
type ProjectedRecord struct {
	SourcePK string          `json:"source_pk"`
	Data     map[string]any  `json:"data,omitempty"`
	RawJSON  json.RawMessage `json:"raw_json,omitempty"`
	Deleted  bool            `json:"deleted,omitempty"`
	Lineage  RecordLineage   `json:"lineage"`
}

// Validate checks ProjectedRecord and its embedded RecordLineage.
func (r ProjectedRecord) Validate() error {
	if strings.TrimSpace(r.SourcePK) == "" {
		return errors.New("projected record requires source_pk")
	}
	if err := r.Lineage.Validate(); err != nil {
		return err
	}
	if r.Lineage.SourcePK != r.SourcePK {
		return fmt.Errorf("projected record source_pk %q mismatches lineage.source_pk %q", r.SourcePK, r.Lineage.SourcePK)
	}
	if len(r.RawJSON) > 0 {
		trimmed := bytes.TrimSpace(r.RawJSON)
		if len(trimmed) == 0 || trimmed[0] != '{' || !json.Valid(trimmed) {
			return errors.New("projected record raw_json must be a valid JSON object")
		}
	}
	return nil
}

// SyncBatchStats summarizes batch counts emitted by a connector sync call.
type SyncBatchStats struct {
	Fetched int `json:"fetched"`
	Deleted int `json:"deleted,omitempty"`
}

// SyncBatchResponse is the structured output of `connector.sync_batch`.
type SyncBatchResponse struct {
	Records    []ProjectedRecord `json:"records"`
	NextCursor *SyncCursor       `json:"next_cursor,omitempty"`
	HasMore    bool              `json:"has_more,omitempty"`
	Stats      *SyncBatchStats   `json:"stats,omitempty"`
}

// WritebackRequest requests an idempotent, audit-linked writeback to an external system (`connector.writeback`).
// High-risk writeback ApprovalID verification against L1 core/approvals is enforced by L3 modules/connectors
// before enqueuing or dispatching any writeback outbox item.
type WritebackRequest struct {
	RequestID   string         `json:"request_id"`
	ConnectorID string         `json:"connector_id"`
	SpaceSlug   string         `json:"space_slug"`
	Operation   string         `json:"operation"`
	ApprovalID  string         `json:"approval_id,omitempty"`
	ActionID    string         `json:"action_id,omitempty"`
	ActorID     string         `json:"actor_id,omitempty"`
	IfMatchETag string         `json:"if_match_etag,omitempty"`
	OriginTag   string         `json:"origin_tag,omitempty"`
	Payload     map[string]any `json:"payload,omitempty"`
	// Secrets carries transient, per-RPC decrypted Vault credentials in memory only.
	// Callers MUST NEVER persist Secrets to disk, audit logs, or error stacks.
	Secrets map[string]string `json:"secrets,omitempty"`
}

// Sanitized returns a shallow copy of WritebackRequest with transient Secrets stripped
// so it is safe to serialize into audit logs or diagnostics.
func (r WritebackRequest) Sanitized() WritebackRequest {
	r.Secrets = nil
	return r
}

// LogValue implements slog.LogValuer to guarantee transient Secrets are never emitted to logs.
func (r WritebackRequest) LogValue() slog.Value {
	return slog.GroupValue(
		slog.String("request_id", r.RequestID),
		slog.String("connector_id", r.ConnectorID),
		slog.String("space_slug", r.SpaceSlug),
		slog.String("operation", r.Operation),
		slog.String("approval_id", r.ApprovalID),
		slog.String("if_match_etag", r.IfMatchETag),
		slog.String("origin_tag", r.OriginTag),
		slog.String("secrets", redactedSecretKeysSummary(r.Secrets)),
	)
}

// Validate checks WritebackRequest invariants.
func (r WritebackRequest) Validate() error {
	if strings.TrimSpace(r.RequestID) == "" {
		return errors.New("writeback request requires request_id (idempotency key)")
	}
	if strings.TrimSpace(r.ConnectorID) == "" {
		return errors.New("writeback request requires connector_id")
	}
	if !isValidSpaceSegment(r.SpaceSlug) {
		return fmt.Errorf("writeback request has invalid space_slug %q", r.SpaceSlug)
	}
	if !IsValidOntologyIdent(r.Operation) {
		return fmt.Errorf("writeback request has invalid operation %q", r.Operation)
	}
	return nil
}

// WritebackResponse is the structured output of `connector.writeback`.
type WritebackResponse struct {
	RequestID   string          `json:"request_id"`
	Status      WritebackStatus `json:"status"`
	ExternalRef string          `json:"external_ref,omitempty"`
	NewETag     string          `json:"new_etag,omitempty"`
	OriginTag   string          `json:"origin_tag,omitempty"`
	ErrorCode   string          `json:"error_code,omitempty"`
	Message     string          `json:"message,omitempty"`
	Retryable   bool            `json:"retryable,omitempty"`
	Result      map[string]any  `json:"result,omitempty"`
	UpdatedData map[string]any  `json:"updated_data,omitempty"`
	CompletedAt time.Time       `json:"completed_at,omitempty"`
}

// IngestWebhookRequest delivers an inbound webhook HTTP payload to a connector driver or wire v2
// sidecar (`connector.ingest_webhook`) for platform-specific signature verification and CDC normalization.
type IngestWebhookRequest struct {
	ConnectorID string            `json:"connector_id"`
	SpaceSlug   string            `json:"space_slug"`
	SourceTable string            `json:"source_table"`
	Method      string            `json:"method,omitempty"`
	Query       map[string]string `json:"query,omitempty"`
	DeliveryID  string            `json:"delivery_id,omitempty"`
	Timestamp   string            `json:"timestamp,omitempty"`
	Headers     map[string]string `json:"headers,omitempty"`
	RawBody     []byte            `json:"raw_body"`
	Config      map[string]any    `json:"config,omitempty"`
	// Secrets carries transient, per-RPC decrypted Vault credentials (such as webhook_secret)
	// in memory only. Callers MUST NEVER persist Secrets to disk, audit logs, or error stacks.
	Secrets map[string]string `json:"secrets,omitempty"`
}

// Sanitized returns a shallow copy of IngestWebhookRequest with transient Secrets stripped.
func (r IngestWebhookRequest) Sanitized() IngestWebhookRequest {
	r.Secrets = nil
	return r
}

// LogValue implements slog.LogValuer to guarantee transient Secrets are never emitted to logs.
func (r IngestWebhookRequest) LogValue() slog.Value {
	return slog.GroupValue(
		slog.String("connector_id", r.ConnectorID),
		slog.String("space_slug", r.SpaceSlug),
		slog.String("source_table", r.SourceTable),
		slog.String("method", r.Method),
		slog.String("delivery_id", r.DeliveryID),
		slog.Int("body_bytes", len(r.RawBody)),
		slog.String("secrets", redactedSecretKeysSummary(r.Secrets)),
	)
}

// Validate checks IngestWebhookRequest invariants.
func (r IngestWebhookRequest) Validate() error {
	if strings.TrimSpace(r.ConnectorID) == "" {
		return errors.New("ingest webhook request requires connector_id")
	}
	if !isValidSpaceSegment(r.SpaceSlug) {
		return fmt.Errorf("ingest webhook request has invalid space_slug %q", r.SpaceSlug)
	}
	if !isValidSourceTableIdent(r.SourceTable) {
		return fmt.Errorf("ingest webhook request has invalid source_table %q", r.SourceTable)
	}
	if len(r.RawBody) > MaxConnectorWebhookBodyBytes {
		return fmt.Errorf("ingest webhook request body %d bytes exceeds limit %d", len(r.RawBody), MaxConnectorWebhookBodyBytes)
	}
	return nil
}

// IngestWebhookResponse is the structured output of `connector.ingest_webhook`.
// Signature verification is fail-closed: hosts MUST reject the webhook with HTTP 401
// unless Verified is true and Rejected is false.
type IngestWebhookResponse struct {
	Verified            bool              `json:"verified"`
	Rejected            bool              `json:"rejected,omitempty"`
	Reason              string            `json:"reason,omitempty"`
	DeliveryID          string            `json:"delivery_id,omitempty"`
	EventType           string            `json:"event_type,omitempty"`
	OriginTag           string            `json:"origin_tag,omitempty"`
	Ignored             bool              `json:"ignored,omitempty"`
	Records             []ProjectedRecord `json:"records,omitempty"`
	ChallengePlaintext  string            `json:"challenge_plaintext,omitempty"`
	ResponseContentType string            `json:"response_content_type,omitempty"`
	ResponseBody        string            `json:"response_body,omitempty"`
}

// ActionExecuteRequest invokes a wire-function-backed Kinetic ActionType (`action.execute`).
type ActionExecuteRequest struct {
	ExecutionID  string                    `json:"execution_id"`
	Namespace    string                    `json:"namespace"`
	ActionType   string                    `json:"action_type"`
	FunctionName string                    `json:"function_name,omitempty"`
	SpaceSlug    string                    `json:"space_slug"`
	Principal    Principal                 `json:"principal"`
	Parameters   map[string]any            `json:"parameters,omitempty"`
	Targets      map[string]map[string]any `json:"targets,omitempty"`
	ApprovalID   string                    `json:"approval_id,omitempty"`
	DryRun       bool                      `json:"dry_run,omitempty"`
}

// Validate checks ActionExecuteRequest invariants.
func (r ActionExecuteRequest) Validate() error {
	if strings.TrimSpace(r.ExecutionID) == "" {
		return errors.New("action execute request requires execution_id")
	}
	if !IsValidOntologyIdent(r.Namespace) {
		return fmt.Errorf("action execute request has invalid namespace %q", r.Namespace)
	}
	if !IsValidOntologyIdent(r.ActionType) {
		return fmt.Errorf("action execute request has invalid action_type %q", r.ActionType)
	}
	if !isValidSpaceSegment(r.SpaceSlug) {
		return fmt.Errorf("action execute request has invalid space_slug %q", r.SpaceSlug)
	}
	if strings.TrimSpace(r.Principal.UserID) == "" {
		return errors.New("action execute request requires authenticated principal.user_id")
	}
	return nil
}

// ActionMutation describes a staged or committed mutation emitted by a Function-Backed Action.
type ActionMutation struct {
	Kind       ActionEffectKind `json:"kind"`
	ObjectType string           `json:"object_type"`
	ObjectID   string           `json:"object_id,omitempty"`
	Patch      map[string]any   `json:"patch,omitempty"`
}

// ActionEmittedEvent describes a domain CloudEvent emitted upon Action commit.
type ActionEmittedEvent struct {
	Type    string         `json:"type"`
	Subject string         `json:"subject,omitempty"`
	Data    map[string]any `json:"data,omitempty"`
}

// ActionExecuteResponse is the structured output of `action.execute`.
type ActionExecuteResponse struct {
	ExecutionID string               `json:"execution_id"`
	Status      string               `json:"status"` // "succeeded", "rejected", "pending_approval", "failed"
	Mutations   []ActionMutation     `json:"mutations,omitempty"`
	Writebacks  []WritebackRequest   `json:"writebacks,omitempty"`
	Events      []ActionEmittedEvent `json:"events,omitempty"`
	Output      map[string]any       `json:"output,omitempty"`
	Error       string               `json:"error,omitempty"`
}

// DiscoverSchemaRequest requests schema metadata discovery from a built-in driver or wire v2 sidecar
// (`connector.discover_schema`), e.g. resolving a Feishu Bitable / Wiki node URL or listing SQL tables.
type DiscoverSchemaRequest struct {
	ConnectorID  string         `json:"connector_id"`
	SpaceSlug    string         `json:"space_slug"`
	SourceURL    string         `json:"source_url,omitempty"`
	SourceTable  string         `json:"source_table,omitempty"`
	IncludeViews bool           `json:"include_views,omitempty"`
	Config       map[string]any `json:"config,omitempty"`
	// Secrets carries transient, per-RPC decrypted Vault credentials in memory only.
	// Callers MUST NEVER persist Secrets to disk, audit logs, or error stacks.
	Secrets map[string]string `json:"secrets,omitempty"`
}

// Sanitized returns a shallow copy of DiscoverSchemaRequest with transient Secrets stripped
// so it is safe to serialize into audit logs or diagnostics.
func (r DiscoverSchemaRequest) Sanitized() DiscoverSchemaRequest {
	r.Secrets = nil
	return r
}

// LogValue implements slog.LogValuer to guarantee transient Secrets are never emitted to logs.
func (r DiscoverSchemaRequest) LogValue() slog.Value {
	return slog.GroupValue(
		slog.String("connector_id", r.ConnectorID),
		slog.String("space_slug", r.SpaceSlug),
		slog.String("source_table", r.SourceTable),
		slog.Bool("include_views", r.IncludeViews),
		slog.String("secrets", redactedSecretKeysSummary(r.Secrets)),
	)
}

// Validate checks DiscoverSchemaRequest invariants.
func (r DiscoverSchemaRequest) Validate() error {
	if strings.TrimSpace(r.ConnectorID) == "" {
		return errors.New("discover schema request requires connector_id")
	}
	if !isValidSpaceSegment(r.SpaceSlug) {
		return fmt.Errorf("discover schema request has invalid space_slug %q", r.SpaceSlug)
	}
	if strings.TrimSpace(r.SourceTable) != "" && !isValidSourceTableIdent(r.SourceTable) {
		return fmt.Errorf("discover schema request has invalid source_table %q", r.SourceTable)
	}
	if rawURL := strings.TrimSpace(r.SourceURL); rawURL != "" {
		if len(rawURL) > 2048 {
			return errors.New("discover schema request source_url exceeds 2048 bytes")
		}
		for i := 0; i < len(rawURL); i++ {
			if rawURL[i] < 0x20 || rawURL[i] == 0x7f {
				return errors.New("discover schema request source_url contains control character")
			}
		}
		lower := strings.ToLower(rawURL)
		if !strings.HasPrefix(lower, "https://") && !strings.HasPrefix(lower, "http://") {
			return fmt.Errorf("discover schema request source_url must use http:// or https:// scheme")
		}
	}
	return nil
}

// FieldOptionDescriptor describes one single_select / multi_select option with optional color metadata.
type FieldOptionDescriptor struct {
	ID    string `json:"id,omitempty"`
	Name  string `json:"name"`
	Color string `json:"color,omitempty"`
}

// FieldRelationMeta describes cross-table link/lookup metadata for relational external fields.
type FieldRelationMeta struct {
	TargetTableID   string `json:"target_table_id"`
	TargetTableName string `json:"target_table_name,omitempty"`
	TargetFieldKey  string `json:"target_field_key,omitempty"`
	Bidirectional   bool   `json:"bidirectional,omitempty"`
	Multiple        bool   `json:"multiple,omitempty"`
}

// FieldSchemaDescriptor describes a single normalized field returned by `connector.discover_schema`.
type FieldSchemaDescriptor struct {
	Key           string                  `json:"key"`
	SourceFieldID string                  `json:"source_field_id,omitempty"`
	Name          string                  `json:"name"`
	Type          string                  `json:"type"`
	SourceType    string                  `json:"source_type,omitempty"`
	Required      bool                    `json:"required,omitempty"`
	Primary       bool                    `json:"primary,omitempty"`
	ReadOnly      bool                    `json:"read_only,omitempty"`
	Description   string                  `json:"description,omitempty"`
	Options       []FieldOptionDescriptor `json:"options,omitempty"`
	Relation      *FieldRelationMeta      `json:"relation,omitempty"`
	CurrencyCode  string                  `json:"currency_code,omitempty"`
	Precision     int                     `json:"precision,omitempty"`
	Metadata      map[string]any          `json:"metadata,omitempty"`
}

// IsValidDiscoverFieldType reports whether t is a canonical FDBase field type supported in schema discovery.
func IsValidDiscoverFieldType(t string) bool {
	switch strings.ToLower(strings.TrimSpace(t)) {
	case "text", "long_text", "number", "integer", "currency", "percent", "rating",
		"boolean", "checkbox", "date", "datetime", "select", "single_select", "multi_select",
		"user", "url", "email", "phone", "attachment", "link", "object_ref",
		"formula", "lookup", "rollup", "ai", "auto_number",
		"created_time", "updated_time", "created_by", "updated_by",
		"button", "json", "uri":
		return true
	default:
		return false
	}
}

// Validate checks FieldSchemaDescriptor invariants.
func (f FieldSchemaDescriptor) Validate() error {
	if !isValidSourceColumnIdent(f.Key) {
		return fmt.Errorf("field schema descriptor has invalid key %q", f.Key)
	}
	if strings.TrimSpace(f.Name) == "" {
		return fmt.Errorf("field %q requires non-empty name", f.Key)
	}
	if !IsValidDiscoverFieldType(f.Type) {
		return fmt.Errorf("field %q has unsupported type %q", f.Key, f.Type)
	}
	if f.Precision < 0 || f.Precision > 12 {
		return fmt.Errorf("field %q precision %d must be between 0 and 12", f.Key, f.Precision)
	}
	if len(f.Options) > MaxDiscoverFieldOptions {
		return fmt.Errorf("field %q options count %d exceeds limit %d", f.Key, len(f.Options), MaxDiscoverFieldOptions)
	}
	seenOpts := make(map[string]struct{}, len(f.Options))
	for i, opt := range f.Options {
		name := strings.TrimSpace(opt.Name)
		if name == "" {
			return fmt.Errorf("field %q options[%d] requires non-empty name", f.Key, i)
		}
		if _, dup := seenOpts[name]; dup {
			return fmt.Errorf("field %q has duplicate option %q", f.Key, name)
		}
		seenOpts[name] = struct{}{}
	}
	if f.Relation != nil {
		if strings.TrimSpace(f.Relation.TargetTableID) == "" {
			return fmt.Errorf("field %q relation requires target_table_id", f.Key)
		}
		if f.Relation.TargetFieldKey != "" && !isValidSourceColumnIdent(f.Relation.TargetFieldKey) {
			return fmt.Errorf("field %q relation has invalid target_field_key %q", f.Key, f.Relation.TargetFieldKey)
		}
	}
	return nil
}

// TableSchemaDescriptor describes one external table discovered by `connector.discover_schema`.
type TableSchemaDescriptor struct {
	SourceTable     string                  `json:"source_table"`
	SourceAppID     string                  `json:"source_app_id,omitempty"`
	Name            string                  `json:"name"`
	Description     string                  `json:"description,omitempty"`
	PrimaryKeyField string                  `json:"primary_key_field,omitempty"`
	CursorField     string                  `json:"cursor_field,omitempty"`
	ReadOnly        bool                    `json:"read_only,omitempty"`
	Fields          []FieldSchemaDescriptor `json:"fields"`
	Metadata        map[string]any          `json:"metadata,omitempty"`
}

// Validate checks TableSchemaDescriptor invariants.
func (t TableSchemaDescriptor) Validate() error {
	if !isValidSourceTableIdent(t.SourceTable) {
		return fmt.Errorf("table schema descriptor has invalid source_table %q", t.SourceTable)
	}
	if strings.TrimSpace(t.Name) == "" {
		return fmt.Errorf("table %q requires non-empty name", t.SourceTable)
	}
	if len(t.Fields) == 0 {
		return fmt.Errorf("table %q must declare at least one field", t.SourceTable)
	}
	if len(t.Fields) > MaxDiscoverFieldsPerTable {
		return fmt.Errorf("table %q fields count %d exceeds limit %d", t.SourceTable, len(t.Fields), MaxDiscoverFieldsPerTable)
	}
	fieldKeys := make(map[string]struct{}, len(t.Fields))
	for _, f := range t.Fields {
		if err := f.Validate(); err != nil {
			return fmt.Errorf("table %q: %w", t.SourceTable, err)
		}
		if _, dup := fieldKeys[f.Key]; dup {
			return fmt.Errorf("table %q has duplicate field key %q", t.SourceTable, f.Key)
		}
		fieldKeys[f.Key] = struct{}{}
	}
	if t.PrimaryKeyField != "" {
		if _, ok := fieldKeys[t.PrimaryKeyField]; !ok {
			return fmt.Errorf("table %q primary_key_field %q not found in fields", t.SourceTable, t.PrimaryKeyField)
		}
	}
	if t.CursorField != "" {
		if _, ok := fieldKeys[t.CursorField]; !ok {
			return fmt.Errorf("table %q cursor_field %q not found in fields", t.SourceTable, t.CursorField)
		}
	}
	return nil
}

// DiscoverSchemaResponse is the structured output of `connector.discover_schema`.
type DiscoverSchemaResponse struct {
	SourceSystem string                  `json:"source_system"`
	SourceAppID  string                  `json:"source_app_id,omitempty"`
	Tables       []TableSchemaDescriptor `json:"tables"`
	DiscoveredAt time.Time               `json:"discovered_at,omitempty"`
}

// Validate checks DiscoverSchemaResponse invariants.
func (r DiscoverSchemaResponse) Validate() error {
	if strings.TrimSpace(r.SourceSystem) == "" {
		return errors.New("discover schema response requires source_system")
	}
	if len(r.Tables) == 0 {
		return errors.New("discover schema response requires at least one table")
	}
	if len(r.Tables) > MaxDiscoverTables {
		return fmt.Errorf("discover schema response tables count %d exceeds limit %d", len(r.Tables), MaxDiscoverTables)
	}
	seenTables := make(map[string]struct{}, len(r.Tables))
	for _, tbl := range r.Tables {
		if err := tbl.Validate(); err != nil {
			return err
		}
		if _, dup := seenTables[tbl.SourceTable]; dup {
			return fmt.Errorf("discover schema response has duplicate source_table %q", tbl.SourceTable)
		}
		seenTables[tbl.SourceTable] = struct{}{}
	}
	return nil
}
