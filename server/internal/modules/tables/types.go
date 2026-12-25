package tables

import (
	"errors"
	"fmt"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
)

// Supported field types (core business types + rich display & relation types).
const (
	FieldTypeText         = "text"
	FieldTypeLongText     = "long_text"
	FieldTypeNumber       = "number"
	FieldTypeCurrency     = "currency"
	FieldTypePercent      = "percent"
	FieldTypeDate         = "date"
	FieldTypeDateTime     = "datetime"
	FieldTypeCheckbox     = "checkbox"
	FieldTypeSingleSelect = "single_select"
	FieldTypeMultiSelect  = "multi_select"
	FieldTypeURL          = "url"
	FieldTypeEmail        = "email"
	FieldTypeUser         = "user"
	FieldTypeAttachment   = "attachment"
	FieldTypeAutoNumber   = "auto_number"
	FieldTypeLink         = "link"
	FieldTypeLookup       = "lookup"
	FieldTypeRollup       = "rollup"
	FieldTypeFormula      = "formula"
	FieldTypeAI           = "ai"
)

// Supported table view kinds (matches 0004_views_and_calc_lease.sql CHECK constraint).
const (
	ViewKindGrid      = "grid"
	ViewKindKanban    = "kanban"
	ViewKindCalendar  = "calendar"
	ViewKindGallery   = "gallery"
	ViewKindForm      = "form"
	ViewKindGantt     = "gantt"
	ViewKindDashboard = "dashboard"
)

// Recalculation states stored in table_records.recalc_status.
const (
	RecalcStatusIdle        = "idle"
	RecalcStatusCalculating = "calculating"
)

// Actor types accepted by table_records and table_record_revisions.
const (
	ActorUser     = "user"
	ActorAgent    = "agent"
	ActorWorkflow = "workflow"
	ActorImport   = "import"
	ActorSystem   = "system"
)

// Storage tiers and backing modes for hybrid PG17 storage.
const (
	StorageTierJSONB    = "jsonb"
	StorageTierPhysical = "physical"

	BackingModeNativeTable        = "native_table"
	BackingModeExternalProjection = "external_projection"
)

// Engine guardrails aligned with ARCHITECTURE.md §3.5 and TECH_STACK.md §2.2-B.
const (
	// MaxCellValueBytes hard-forbids stuffing large text/OCR blobs into JSONB to prevent 2KB TOAST write amplification.
	MaxCellValueBytes = 32 * 1024
	// MaxIndexedFieldsPerTable caps dynamic CONCURRENTLY partial B-Tree expression indexes per table.
	MaxIndexedFieldsPerTable = 16
	// MaxPhysicalColumnsPerTable caps native physical columns on Tier-2 tables before overflowing to _extra JSONB.
	MaxPhysicalColumnsPerTable = 1000
	// MaxFormulaASTNodes caps AST node count in the expr-lang/expr formula sandbox.
	MaxFormulaASTNodes = 200
	// DefaultFormulaMemoryBudget caps expr VM memory budget per evaluation.
	DefaultFormulaMemoryBudget = 100_000
	// DefaultLowConfidenceThreshold flags AI-extracted cells with confidence below this threshold.
	DefaultLowConfidenceThreshold = 0.8
	// DefaultMinMarginPct flags margin formulas below this percentage unless overridden by field options.
	DefaultMinMarginPct = 15.0
	// DefaultQueryLimit and MaxQueryLimit bound paginated record queries.
	DefaultQueryLimit = 50
	MaxQueryLimit     = 500
	// DefaultListTablesLimit and MaxListTablesLimit bound paginated table list queries.
	DefaultListTablesLimit = 200
	MaxListTablesLimit     = 500
	// MaxFormulaStringLen caps output byte length of string-amplifying formula functions (CONCAT, REPLACE).
	MaxFormulaStringLen = 65536
	// DynamicIndexPrefix identifies expression indexes managed by this package.
	DynamicIndexPrefix = "idx_tr_dyn_"
)

// Sentinel errors returned by the tables engine.
var (
	ErrNotFound           = errors.New("tables: not found")
	ErrConflict           = errors.New("tables: conflict")
	ErrVersionConflict    = errors.New("tables: data_version optimistic lock conflict")
	ErrInvalid            = errors.New("tables: invalid input")
	ErrForbidden          = errors.New("tables: forbidden")
	ErrCellValueTooLarge  = errors.New("tables: cell value exceeds 32KB JSONB limit")
	ErrFieldHasDependents = errors.New("tables: field has dependent fields or views")
	ErrIndexLimitExceeded = errors.New("tables: max indexed fields per table exceeded")
	ErrCyclicFormula      = errors.New("tables: cyclic formula dependency detected")
	ErrFormulaInvalid     = errors.New("tables: invalid formula expression")
	ErrFormulaTooComplex  = errors.New("tables: formula exceeds AST node limit")
	ErrRecordLocked       = errors.New("tables: record is locked")
)

var (
	fieldKeyPattern  = regexp.MustCompile(`^[a-zA-Z_][a-zA-Z0-9_]{0,62}$`)
	tableSlugPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,62}$`)
	validFieldTypes  = map[string]struct{}{
		FieldTypeText:         {},
		FieldTypeLongText:     {},
		FieldTypeNumber:       {},
		FieldTypeCurrency:     {},
		FieldTypePercent:      {},
		FieldTypeDate:         {},
		FieldTypeDateTime:     {},
		FieldTypeCheckbox:     {},
		FieldTypeSingleSelect: {},
		FieldTypeMultiSelect:  {},
		FieldTypeURL:          {},
		FieldTypeEmail:        {},
		FieldTypeUser:         {},
		FieldTypeAttachment:   {},
		FieldTypeAutoNumber:   {},
		FieldTypeLink:         {},
		FieldTypeLookup:       {},
		FieldTypeRollup:       {},
		FieldTypeFormula:      {},
		FieldTypeAI:           {},
	}
	validViewKinds = map[string]struct{}{
		ViewKindGrid:      {},
		ViewKindKanban:    {},
		ViewKindCalendar:  {},
		ViewKindGallery:   {},
		ViewKindForm:      {},
		ViewKindGantt:     {},
		ViewKindDashboard: {},
	}
)

// NormalizeFieldType canonicalizes friendly client aliases and external connector discovery types
// (e.g. "relation" -> "link", "select" -> "single_select", "phone" -> "text", "rating" -> "number",
// "json" -> "long_text", "created_time"/"updated_time" -> "datetime", "created_by"/"updated_by" -> "user").
func NormalizeFieldType(t string) string {
	n := strings.ToLower(strings.TrimSpace(t))
	switch n {
	case "relation", "object_ref":
		return FieldTypeLink
	case "select":
		return FieldTypeSingleSelect
	case "string", "phone", "button":
		return FieldTypeText
	case "json":
		return FieldTypeLongText
	case "uri":
		return FieldTypeURL
	case "integer", "int", "float", "rating":
		return FieldTypeNumber
	case "boolean", "bool":
		return FieldTypeCheckbox
	case "created_time", "updated_time", "timestamp", "timestamptz":
		return FieldTypeDateTime
	case "created_by", "updated_by":
		return FieldTypeUser
	default:
		return n
	}
}

// IsValidFieldType reports whether t is one of the supported table field types (including canonicalized aliases).
func IsValidFieldType(t string) bool {
	_, ok := validFieldTypes[NormalizeFieldType(t)]
	return ok
}

// IsComputedFieldType reports whether a field is synchronously derived by the formula/lookup/rollup
// engine and stored in table_records.computed.
// FieldTypeAI values are stored in table_records.data (with provenance in cell_sources) so
// formula recalculation never overwrites AI outputs.
func IsComputedFieldType(t string) bool {
	return t == FieldTypeFormula || t == FieldTypeLookup || t == FieldTypeRollup
}

// IsAIFieldType reports whether t is the AI-assisted column type.
func IsAIFieldType(t string) bool {
	return NormalizeFieldType(t) == FieldTypeAI
}

// IsValidViewKind reports whether k is a valid view kind.
func IsValidViewKind(k string) bool {
	_, ok := validViewKinds[k]
	return ok
}

// IsValidFieldKey reports whether key is a safe, immutable JSONB field key.
func IsValidFieldKey(key string) bool {
	return fieldKeyPattern.MatchString(key)
}

// Actor identifies who performs a write, batch commit, or undo operation.
type Actor struct {
	Type  string `json:"type"`             // user | agent | workflow | import | system
	ID    string `json:"id"`               // UUID string or external actor id
	RunID string `json:"run_id,omitempty"` // Optional agent_runs.id
}

func normalizeRecordActorType(t string) string {
	switch strings.TrimSpace(t) {
	case ActorUser, ActorAgent, ActorWorkflow, ActorImport, ActorSystem:
		return strings.TrimSpace(t)
	default:
		return ActorUser
	}
}

func normalizeRevisionActorType(t string) string {
	switch strings.TrimSpace(t) {
	case ActorUser, ActorAgent, ActorWorkflow, ActorImport:
		return strings.TrimSpace(t)
	case ActorSystem:
		return ActorWorkflow
	default:
		return ActorUser
	}
}

// Table maps to the `tables` kernel table.
type Table struct {
	ID                  string    `json:"id"`
	OrgID               string    `json:"org_id"`
	SpaceID             string    `json:"space_id"`
	Slug                string    `json:"slug"`
	Name                string    `json:"name"`
	Description         string    `json:"description"`
	PrimaryFieldID      string    `json:"primary_field_id,omitempty"`
	ApprovalLockFields  []string  `json:"approval_lock_fields"`
	StorageTier         string    `json:"storage_tier,omitempty"`
	BackingMode         string    `json:"backing_mode,omitempty"`
	ReadonlyViewEnabled bool      `json:"readonly_view_enabled,omitempty"`
	CreatedBy           string    `json:"created_by,omitempty"`
	CreatedAt           time.Time `json:"created_at"`
	UpdatedAt           time.Time `json:"updated_at"`
}

// Field maps to the `table_fields` kernel table.
type Field struct {
	ID            string         `json:"id"`
	TableID       string         `json:"table_id"`
	FieldKey      string         `json:"field_key"`
	Name          string         `json:"name"`
	Type          string         `json:"type"`
	AIBlockPreset string         `json:"ai_block_preset,omitempty"`
	Options       map[string]any `json:"options"`
	Position      int            `json:"position"`
	Indexed       bool           `json:"indexed"`
	Sensitive     bool           `json:"sensitive"`
	PhysicalCol   string         `json:"physical_col,omitempty"`
	SQLExpr       string         `json:"sql_expr,omitempty"`
	CreatedAt     time.Time      `json:"created_at"`
	UpdatedAt     time.Time      `json:"updated_at"`
}

// View maps to the `table_views` kernel table.
type View struct {
	ID        string         `json:"id"`
	TableID   string         `json:"table_id"`
	Name      string         `json:"name"`
	Kind      string         `json:"kind"`
	Config    map[string]any `json:"config"`
	Position  int            `json:"position"`
	CreatedAt time.Time      `json:"created_at"`
	UpdatedAt time.Time      `json:"updated_at"`
}

// TableWithSchema aggregates a table with its ordered fields and views.
type TableWithSchema struct {
	Table  Table   `json:"table"`
	Fields []Field `json:"fields"`
	Views  []View  `json:"views"`
}

// CellSource captures cell-level provenance for AI extraction and cross-language verification.
type CellSource struct {
	URI         string    `json:"uri,omitempty"`
	SourceURI   string    `json:"source_uri,omitempty"`
	FileID      string    `json:"file_id,omitempty"`
	SourceTitle string    `json:"source_title,omitempty"`
	Page        int       `json:"page,omitempty"`
	BBox        []float64 `json:"bbox,omitempty"`
	Confidence  float64   `json:"confidence,omitempty"`
	Anchor      string    `json:"anchor,omitempty"`
	Snippet     string    `json:"snippet,omitempty"`
}

// NormalizeCellSource harmonizes canonical uri/anchor with friendly source_uri/snippet aliases.
func NormalizeCellSource(src CellSource) CellSource {
	uri := strings.TrimSpace(src.URI)
	if uri == "" {
		uri = strings.TrimSpace(src.SourceURI)
	}
	if uri != "" {
		src.URI = uri
		src.SourceURI = uri
	}
	anchor := strings.TrimSpace(src.Anchor)
	if anchor == "" {
		anchor = strings.TrimSpace(src.Snippet)
	}
	if anchor != "" {
		src.Anchor = anchor
		src.Snippet = anchor
	}
	src.FileID = strings.TrimSpace(src.FileID)
	src.SourceTitle = strings.TrimSpace(src.SourceTitle)
	return src
}

// Record maps to the `table_records` kernel table.
type Record struct {
	ID            string                `json:"id"`
	TableID       string                `json:"table_id"`
	SpaceID       string                `json:"space_id"`
	AutoNumber    int64                 `json:"auto_number"`
	Data          map[string]any        `json:"data"`
	Computed      map[string]any        `json:"computed"`
	CellSources   map[string]CellSource `json:"cell_sources"`
	RecalcStatus  string                `json:"recalc_status"`
	DataVersion   int                   `json:"data_version"`
	Locked        bool                  `json:"locked"`
	CreatedBy     string                `json:"created_by,omitempty"`
	UpdatedBy     string                `json:"updated_by,omitempty"`
	UpdatedByType string                `json:"updated_by_type"`
	CreatedAt     time.Time             `json:"created_at"`
	UpdatedAt     time.Time             `json:"updated_at"`
	DeletedAt     *time.Time            `json:"deleted_at,omitempty"`
}

// RecordRevision maps to `table_record_revisions`.
type RecordRevision struct {
	ID          int64          `json:"id"`
	TableID     string         `json:"table_id"`
	RecordID    string         `json:"record_id"`
	BatchID     string         `json:"batch_id,omitempty"`
	RunID       string         `json:"run_id,omitempty"`
	DataVersion int            `json:"data_version"`
	BeforeDiff  map[string]any `json:"before_diff"`
	AfterDiff   map[string]any `json:"after_diff"`
	ActorType   string         `json:"actor_type"`
	ActorID     string         `json:"actor_id"`
	ActorName   string         `json:"actor_name,omitempty"`
	CreatedAt   time.Time      `json:"created_at"`
}

// RecordLink maps to `table_record_links`.
type RecordLink struct {
	FieldID      string    `json:"field_id"`
	FromRecordID string    `json:"from_record_id"`
	ToRecordID   string    `json:"to_record_id"`
	FromTableID  string    `json:"from_table_id"`
	ToTableID    string    `json:"to_table_id"`
	Position     int       `json:"position"`
	CreatedAt    time.Time `json:"created_at"`
}

// FieldDependency describes another field that depends on a target field.
type FieldDependency struct {
	FieldID  string `json:"field_id"`
	FieldKey string `json:"field_key"`
	Name     string `json:"name"`
	Type     string `json:"type"`
	Reason   string `json:"reason"`
}

// ViewDependency describes a view that references a target field.
type ViewDependency struct {
	ViewID string `json:"view_id"`
	Name   string `json:"name"`
	Kind   string `json:"kind"`
	Reason string `json:"reason"`
}

// FieldImpact is returned by CheckFieldImpact prior to deleting or destructively modifying a field.
type FieldImpact struct {
	FieldID         string            `json:"field_id"`
	FieldKey        string            `json:"field_key"`
	HasImpact       bool              `json:"has_impact"`
	DependentFields []FieldDependency `json:"dependent_fields"`
	DependentViews  []ViewDependency  `json:"dependent_views"`
}

// FieldImpactError wraps ErrFieldHasDependents with the detailed FieldImpact list.
type FieldImpactError struct {
	Impact FieldImpact
}

func (e *FieldImpactError) Error() string {
	return fmt.Sprintf("%s: field %s has %d dependent fields and %d dependent views",
		ErrFieldHasDependents.Error(), e.Impact.FieldKey, len(e.Impact.DependentFields), len(e.Impact.DependentViews))
}

func (e *FieldImpactError) Unwrap() error {
	return ErrFieldHasDependents
}

// CreateTableInput configures CreateTable.
type CreateTableInput struct {
	OrgID              string          `json:"org_id,omitempty"`
	SpaceID            string          `json:"space_id,omitempty"`
	SpaceSlug          string          `json:"space_slug,omitempty"`
	Slug               string          `json:"slug,omitempty"`
	Name               string          `json:"name"`
	Description        string          `json:"description,omitempty"`
	ApprovalLockFields []string        `json:"approval_lock_fields,omitempty"`
	CreatedBy          string          `json:"created_by,omitempty"`
	Fields             []AddFieldInput `json:"fields,omitempty"`
	DefaultViewName    string          `json:"default_view_name,omitempty"`
}

// ListTablesFilter filters ListTables.
type ListTablesFilter struct {
	OrgID               string   `json:"org_id,omitempty"`
	SpaceID             string   `json:"space_id,omitempty"`
	SpaceSlug           string   `json:"space_slug,omitempty"`
	AllowedSpaceIDs     []string `json:"allowed_space_ids,omitempty"`
	RestrictSpaceAccess bool     `json:"restrict_space_access,omitempty"`
	Limit               int      `json:"limit,omitempty"`
	Offset              int      `json:"offset,omitempty"`
}

// AddFieldInput configures AddField.
type AddFieldInput struct {
	FieldKey      string         `json:"field_key,omitempty"`
	Name          string         `json:"name"`
	Type          string         `json:"type"`
	AIBlockPreset string         `json:"ai_block_preset,omitempty"`
	Options       map[string]any `json:"options,omitempty"`
	Position      *int           `json:"position,omitempty"`
	Sensitive     bool           `json:"sensitive,omitempty"`
}

// UpdateFieldInput configures UpdateField. FieldKey is immutable and rejected if altered.
type UpdateFieldInput struct {
	FieldKey      *string        `json:"field_key,omitempty"`
	Name          *string        `json:"name,omitempty"`
	Type          *string        `json:"type,omitempty"`
	AIBlockPreset *string        `json:"ai_block_preset,omitempty"`
	Options       map[string]any `json:"options,omitempty"`
	MergeOptions  bool           `json:"merge_options,omitempty"`
	Position      *int           `json:"position,omitempty"`
	Sensitive     *bool          `json:"sensitive,omitempty"`
	Force         bool           `json:"force,omitempty"`
}

// UpdateTableInput configures UpdateTable.
type UpdateTableInput struct {
	Name                *string  `json:"name,omitempty"`
	Description         *string  `json:"description,omitempty"`
	PrimaryFieldID      *string  `json:"primary_field_id,omitempty"`
	ApprovalLockFields  []string `json:"approval_lock_fields,omitempty"`
	BackingMode         *string  `json:"backing_mode,omitempty"`
	ReadonlyViewEnabled *bool    `json:"readonly_view_enabled,omitempty"`
}

// UpdateViewInput configures UpdateView.
type UpdateViewInput struct {
	Name     *string        `json:"name,omitempty"`
	Kind     *string        `json:"kind,omitempty"`
	Config   map[string]any `json:"config,omitempty"`
	Position *int           `json:"position,omitempty"`
}

// UpsertRecordInput configures UpsertRecord (insert when RecordID is empty, update otherwise).
type UpsertRecordInput struct {
	RecordID            string                `json:"record_id,omitempty"`
	Data                map[string]any        `json:"data"`
	CellSources         map[string]CellSource `json:"cell_sources,omitempty"`
	ExpectedDataVersion int                   `json:"expected_data_version,omitempty"`
	ReplaceData         bool                  `json:"replace_data,omitempty"`
	Locked              *bool                 `json:"locked,omitempty"`
	BatchID             string                `json:"batch_id,omitempty"`
	SkipRecalc          bool                  `json:"skip_recalc,omitempty"`
}

// QueryFilter specifies a single whitelisted filter predicate on a field.
type QueryFilter struct {
	Field string `json:"field"` // field_key
	Op    string `json:"op"`    // eq | neq | gt | gte | lt | lte | contains | not_contains | starts_with | is_empty | is_not_empty | not_empty | in | not_in
	Value any    `json:"value,omitempty"`
}

// QuerySort specifies an ordering clause on a field or auto_number/created_at/updated_at.
type QuerySort struct {
	Field string `json:"field"`
	Desc  bool   `json:"desc,omitempty"`
}

// QueryRecordsInput configures paginated record queries.
type QueryRecordsInput struct {
	Limit             int           `json:"limit,omitempty"`
	Offset            int           `json:"offset,omitempty"`
	Cursor            string        `json:"cursor,omitempty"`             // opaque auto_number cursor
	Search            string        `json:"search,omitempty"`             // cross-page keyword search across non-sensitive columns
	FilterConjunction string        `json:"filter_conjunction,omitempty"` // and (default) | or
	Filters           []QueryFilter `json:"filters,omitempty"`
	Sorts             []QuerySort   `json:"sorts,omitempty"`
	RecordIDs         []string      `json:"record_ids,omitempty"` // optional filter to specific record UUIDs
	CanViewSensitive  bool          `json:"can_view_sensitive,omitempty"`
	IncludeDeleted    bool          `json:"include_deleted,omitempty"`
	SkipTotal         bool          `json:"skip_total,omitempty"` // skip SELECT COUNT(*) for fast cursor/keyset pagination
	ExtraWhereSQL     string        `json:"-"`                    // internal parameterized predicate (e.g. Ontology OSP pushdown); never exposed via JSON/OpenAPI
	ExtraWhereArgs    []any         `json:"-"`                    // positional args ($1..$N) bound to ExtraWhereSQL
}

// BulkRowValue describes a single row mutation in BulkRecordsInput.ValuesList (e.g. multi-cell paste).
type BulkRowValue struct {
	RecordID            string         `json:"record_id,omitempty"`
	ExpectedDataVersion int            `json:"expected_data_version,omitempty"`
	Data                map[string]any `json:"data"`
}

// BulkRecordsInput configures atomic multi-row update, soft-delete, or duplicate operations.
type BulkRecordsInput struct {
	Action     string         `json:"action"` // update | delete | duplicate
	RecordIDs  []string       `json:"record_ids,omitempty"`
	Patch      map[string]any `json:"patch,omitempty"`
	ValuesList []BulkRowValue `json:"values_list,omitempty"`
}

// BulkRecordsResult summarizes an atomic bulk operation with a shared batch_id for 1-click Undo.
type BulkRecordsResult struct {
	BatchID   string   `json:"batch_id"`
	Action    string   `json:"action"`
	Affected  int      `json:"affected"`
	Inserted  int      `json:"inserted"`
	Updated   int      `json:"updated"`
	Deleted   int      `json:"deleted"`
	RecordIDs []string `json:"record_ids"`
	Records   []Record `json:"records,omitempty"`
}

// ColumnSummary reports real-time footer aggregation stats for a single column across matching rows.
type ColumnSummary struct {
	FieldKey      string   `json:"field_key"`
	FieldType     string   `json:"field_type"`
	Count         int64    `json:"count"`
	NonEmptyCount int64    `json:"non_empty_count"`
	EmptyCount    int64    `json:"empty_count"`
	PercentFilled float64  `json:"percent_filled"`
	CheckedCount  *int64   `json:"checked_count,omitempty"`
	Sum           *float64 `json:"sum,omitempty"`
	Avg           *float64 `json:"avg,omitempty"`
	Min           *float64 `json:"min,omitempty"`
	Max           *float64 `json:"max,omitempty"`
}

// FormulaFunctionInfo documents a single whitelisted function in the formula sandbox.
type FormulaFunctionInfo struct {
	Name        string `json:"name"`
	Signature   string `json:"signature"`
	Description string `json:"description"`
	Category    string `json:"category,omitempty"`
}

// FormulaSampleResult holds the evaluated result of a preview formula against one real row.
type FormulaSampleResult struct {
	RecordID   string `json:"record_id"`
	AutoNumber int64  `json:"auto_number"`
	Label      string `json:"label"`
	Value      any    `json:"value"`
	Error      string `json:"error,omitempty"`
}

// FormulaPreviewResult is returned by PreviewFormula.
type FormulaPreviewResult struct {
	Valid        bool                  `json:"valid"`
	Error        string                `json:"error,omitempty"`
	ASTNodes     int                   `json:"ast_nodes,omitempty"`
	MaxASTNodes  int                   `json:"max_ast_nodes"`
	Dependencies []string              `json:"dependencies"`
	Functions    []FormulaFunctionInfo `json:"functions"`
	Samples      []FormulaSampleResult `json:"samples"`
}

// LinkCandidate represents one selectable target record for a link/relation column.
type LinkCandidate struct {
	ID           string `json:"id"`
	AutoNumber   int64  `json:"auto_number"`
	DisplayTitle string `json:"display_title"`
	Subtitle     string `json:"subtitle,omitempty"`
}

// LinkCandidatesResult is returned by SearchLinkCandidates.
type LinkCandidatesResult struct {
	TargetTableID   string          `json:"target_table_id"`
	TargetTableName string          `json:"target_table_name"`
	Items           []LinkCandidate `json:"items"`
}

// StagedBatchRecord represents a persisted pending AI/bulk diff proposal in table_staged_batches.
type StagedBatchRecord struct {
	ID          string          `json:"id"`
	TableID     string          `json:"table_id"`
	SpaceID     string          `json:"space_id"`
	SummaryText string          `json:"summary_text"`
	ExtractMode string          `json:"extract_mode,omitempty"`
	Rows        []BatchRowInput `json:"rows"`
	Proposal    BatchProposal   `json:"proposal"`
	CreatedBy   string          `json:"created_by,omitempty"`
	CreatedAt   time.Time       `json:"created_at"`
	ExpiresAt   time.Time       `json:"expires_at"`
}

// QueryRecordsResult is returned by QueryRecords.
type QueryRecordsResult struct {
	Items      []Record `json:"items"`
	Total      int64    `json:"total"`
	Fields     []Field  `json:"fields"`
	NextCursor string   `json:"next_cursor,omitempty"`
}

// BatchRowInput represents a single row proposed or committed in an AI/bulk batch operation.
type BatchRowInput struct {
	RecordID            string                `json:"record_id,omitempty"`
	ExpectedDataVersion int                   `json:"expected_data_version,omitempty"`
	Data                map[string]any        `json:"data"`
	CellSources         map[string]CellSource `json:"cell_sources,omitempty"`
}

// CellException describes a validation, confidence, or business-rule anomaly on a cell.
type CellException struct {
	RowIndex   int     `json:"row_index"`
	RecordID   string  `json:"record_id,omitempty"`
	FieldKey   string  `json:"field_key"`
	FieldName  string  `json:"field_name,omitempty"`
	Code       string  `json:"code"`     // low_confidence | negative_margin | below_threshold | above_threshold | required_missing | type_mismatch | value_too_large | formula_error
	Severity   string  `json:"severity"` // error | warning
	Message    string  `json:"message"`
	Value      any     `json:"value,omitempty"`
	Confidence float64 `json:"confidence,omitempty"`
}

// ProposedRow holds the diff preview and computed preview for one batch row.
type ProposedRow struct {
	RowIndex        int                   `json:"row_index"`
	Action          string                `json:"action"` // insert | update
	RecordID        string                `json:"record_id,omitempty"`
	DataVersion     int                   `json:"data_version,omitempty"`
	BeforeData      map[string]any        `json:"before_data"`
	AfterData       map[string]any        `json:"after_data"`
	PreviewComputed map[string]any        `json:"preview_computed"`
	CellSources     map[string]CellSource `json:"cell_sources"`
	Exceptions      []CellException       `json:"exceptions"`
	HasException    bool                  `json:"has_exception"`
}

// BatchProposalSummary summarizes a staged AI diff batch.
type BatchProposalSummary struct {
	TotalRows      int `json:"total_rows"`
	InsertCount    int `json:"insert_count"`
	UpdateCount    int `json:"update_count"`
	ExceptionRows  int `json:"exception_rows"`
	ExceptionCells int `json:"exception_cells"`
}

// BatchProposal is returned by ProposeUpsertBatch.
type BatchProposal struct {
	ProposalID     string               `json:"proposal_id"`
	TableID        string               `json:"table_id"`
	Summary        BatchProposalSummary `json:"summary"`
	Rows           []ProposedRow        `json:"rows"`
	ExceptionCount int                  `json:"exception_count"`
}

// BatchCommitResult is returned by CommitBatch.
type BatchCommitResult struct {
	BatchID    string          `json:"batch_id"`
	Inserted   int             `json:"inserted"`
	Updated    int             `json:"updated"`
	RecordIDs  []string        `json:"record_ids"`
	Exceptions []CellException `json:"exceptions"`
}

// BatchUndoResult is returned by UndoBatch.
type BatchUndoResult struct {
	BatchID          string `json:"batch_id"`
	UndoBatchID      string `json:"undo_batch_id"`
	Deleted          int    `json:"deleted"`
	Restored         int    `json:"restored"`
	RevisionsCreated int    `json:"revisions_created"`
}

// FXRateProvider resolves real-time or lock-date historical exchange rates for formula FX().
type FXRateProvider interface {
	// Rate returns the multiplicative exchange rate from `from` currency to `to` currency
	// on `lockDate` (YYYY-MM-DD, or empty for spot/latest rate).
	Rate(from, to, lockDate string) (float64, error)
}

// StaticFXProvider provides deterministic spot and historical locked FX rates.
// Rates are expressed as "units of currency per 1 USD" (e.g., CNY=7.25 means 1 USD = 7.25 CNY).
type StaticFXProvider struct {
	mu           sync.RWMutex
	spotPerUSD   map[string]float64
	lockedPerUSD map[string]map[string]float64 // date (YYYY-MM-DD) -> currency -> units per USD
	pairOverride map[string]float64            // "DATE|FROM|TO" -> direct rate
}

// DefaultFXProvider returns a built-in FX provider with major global currencies and
// historical snapshot dates so locked-date quotes never drift when spot rates move.
func DefaultFXProvider() *StaticFXProvider {
	return &StaticFXProvider{
		spotPerUSD: map[string]float64{
			"USD": 1.0,
			"CNY": 7.25,
			"RMB": 7.25,
			"EUR": 0.92,
			"GBP": 0.79,
			"JPY": 152.0,
			"HKD": 7.80,
			"SGD": 1.34,
			"AUD": 1.54,
			"CAD": 1.38,
			"CHF": 0.88,
			"KRW": 1380.0,
			"INR": 84.0,
			"MXN": 19.5,
			"BRL": 5.65,
			"AED": 3.6725,
		},
		lockedPerUSD: map[string]map[string]float64{
			"2025-01-01": {"USD": 1.0, "CNY": 7.30, "RMB": 7.30, "EUR": 0.96, "GBP": 0.80, "JPY": 157.0, "HKD": 7.78, "SGD": 1.36},
			"2025-07-01": {"USD": 1.0, "CNY": 7.18, "RMB": 7.18, "EUR": 0.93, "GBP": 0.78, "JPY": 148.0, "HKD": 7.82, "SGD": 1.33},
			"2026-01-01": {"USD": 1.0, "CNY": 7.20, "RMB": 7.20, "EUR": 0.91, "GBP": 0.78, "JPY": 150.0, "HKD": 7.79, "SGD": 1.34},
			"2026-03-01": {"USD": 1.0, "CNY": 7.15, "RMB": 7.15, "EUR": 0.92, "GBP": 0.79, "JPY": 149.0, "HKD": 7.80, "SGD": 1.33},
			"2026-06-01": {"USD": 1.0, "CNY": 7.10, "RMB": 7.10, "EUR": 0.90, "GBP": 0.77, "JPY": 145.0, "HKD": 7.79, "SGD": 1.32},
		},
		pairOverride: make(map[string]float64),
	}
}

// SetSpotRate sets the current spot rate expressed as units of `currency` per 1 USD.
func (p *StaticFXProvider) SetSpotRate(currency string, perUSD float64) {
	if perUSD <= 0 {
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	p.spotPerUSD[normalizeCurrency(currency)] = perUSD
}

// SetLockedRate registers an exact direct FX rate for (lockDate, from, to).
func (p *StaticFXProvider) SetLockedRate(lockDate, from, to string, rate float64) {
	if rate <= 0 {
		return
	}
	d := normalizeDatePrefix(lockDate)
	f := normalizeCurrency(from)
	t := normalizeCurrency(to)
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.pairOverride == nil {
		p.pairOverride = make(map[string]float64)
	}
	p.pairOverride[d+"|"+f+"|"+t] = rate
}

// SetLockedPerUSD registers a historical per-USD snapshot for a given YYYY-MM-DD date.
func (p *StaticFXProvider) SetLockedPerUSD(lockDate, currency string, perUSD float64) {
	if perUSD <= 0 {
		return
	}
	d := normalizeDatePrefix(lockDate)
	c := normalizeCurrency(currency)
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.lockedPerUSD[d] == nil {
		p.lockedPerUSD[d] = make(map[string]float64)
	}
	p.lockedPerUSD[d][c] = perUSD
}

// Rate resolves the exchange rate from `from` to `to`, optionally locked to `lockDate`.
func (p *StaticFXProvider) Rate(from, to, lockDate string) (float64, error) {
	f := normalizeCurrency(from)
	t := normalizeCurrency(to)
	if f == "" || t == "" {
		return 0, fmt.Errorf("%w: currency codes are required", ErrFormulaInvalid)
	}
	if f == t {
		return 1.0, nil
	}

	d := normalizeDatePrefix(lockDate)
	p.mu.RLock()
	defer p.mu.RUnlock()

	if d != "" {
		if r, ok := p.pairOverride[d+"|"+f+"|"+t]; ok {
			return r, nil
		}
		if r, ok := p.pairOverride[d+"|"+t+"|"+f]; ok && r > 0 {
			return 1.0 / r, nil
		}
		// Pick exact lockDate snapshot or latest snapshot <= lockDate.
		if snap := p.findHistoricalSnapshotLocked(d); snap != nil {
			fromPerUSD, okF := snap[f]
			toPerUSD, okT := snap[t]
			if okF && okT && fromPerUSD > 0 {
				return toPerUSD / fromPerUSD, nil
			}
		}
	}

	fromPerUSD, okF := p.spotPerUSD[f]
	toPerUSD, okT := p.spotPerUSD[t]
	if !okF {
		return 0, fmt.Errorf("%w: unsupported currency %q", ErrFormulaInvalid, f)
	}
	if !okT {
		return 0, fmt.Errorf("%w: unsupported currency %q", ErrFormulaInvalid, t)
	}
	return toPerUSD / fromPerUSD, nil
}

func (p *StaticFXProvider) findHistoricalSnapshotLocked(date string) map[string]float64 {
	if snap, ok := p.lockedPerUSD[date]; ok {
		return snap
	}
	dates := make([]string, 0, len(p.lockedPerUSD))
	for k := range p.lockedPerUSD {
		if k <= date {
			dates = append(dates, k)
		}
	}
	if len(dates) == 0 {
		return nil
	}
	sort.Strings(dates)
	return p.lockedPerUSD[dates[len(dates)-1]]
}

func normalizeCurrency(code string) string {
	c := strings.ToUpper(strings.TrimSpace(code))
	if c == "RMB" {
		return "CNY"
	}
	return c
}

func normalizeDatePrefix(raw string) string {
	s := strings.TrimSpace(raw)
	if len(s) >= 10 {
		return s[:10]
	}
	return s
}
