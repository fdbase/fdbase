package contracts

import (
	"context"
	"errors"
	"time"
)

// ErrUnavailable signals that an optional Living KB runtime dependency (such as WashLLMRunner
// when no model provider is configured or its circuit breaker is open) is temporarily unavailable
// and callers should gracefully fall back to deterministic processing.
var ErrUnavailable = errors.New("contracts: living kb capability unavailable")

// Canonical Cordis token IDs for Living KB P1 L2 bridges (Rule 9b pure string constants).
const (
	LivingKBTokenVersion = "v2"

	TokenIDMarkdownExtractor  = "mod.svc.kb.markdown_extractor"
	TokenIDTableWashWriter    = "mod.svc.kb.table_wash_writer"
	TokenIDWashLLMRunner      = "mod.svc.kb.wash_llm_runner"
	TokenIDConnectorDocReader = "mod.svc.kb.connector_doc_reader"
)

// MarkdownExtractRequest describes raw document bytes passed to an optional Refinery
// extractor during Stage 1 of Wash-on-Ingest.
type MarkdownExtractRequest struct {
	SpaceSlug string
	RelPath   string
	MimeType  string
	SHA256    string
	Data      []byte
}

// MarkdownExtractResult carries deterministic Markdown output and metadata extracted
// by ext-refinery without coupling internal/modules/kb to internal/modules/refinery.
type MarkdownExtractResult struct {
	Markdown  string
	Engine    string
	Tier      string
	Warnings  []string
	NeedsOCR  bool
	PageCount int
}

// MarkdownExtractor is a narrow Layer 2 SPI implemented by ext-refinery and injected into
// ext-vfs (`internal/modules/kb`) via Cordis Token for Wash-on-Ingest Stage 1 extraction.
type MarkdownExtractor interface {
	ExtractMarkdown(ctx context.Context, req MarkdownExtractRequest) (*MarkdownExtractResult, error)
}

// WashLLMRequest configures a single bounded completion request for Wash-on-Ingest Stage 2
// semantic cleanup, table plan inference, or Knowledge Gardener surgical updates.
type WashLLMRequest struct {
	OrgID        string
	SpaceID      string
	Kind         string // "markdown_refine" | "table_plan" | "gardener_update"
	SystemPrompt string
	UserPrompt   string
	MaxTokens    int
}

// WashLLMRunner is an optional Layer 2 SPI injected by bootstrap (backed by Model Gateway)
// so internal/modules/kb remains decoupled from LLM transports and gracefully falls back
// to deterministic processing when no LLM provider/key is configured.
type WashLLMRunner interface {
	Complete(ctx context.Context, req WashLLMRequest) (string, error)
}

// WashTableColumnSpec defines one target column created in FDBase native multi-dimensional tables.
type WashTableColumnSpec struct {
	Key       string         `json:"key"`
	Name      string         `json:"name"`
	FieldType string         `json:"field_type"`
	Options   map[string]any `json:"options,omitempty"`
}

// WashCreateTableInput carries the schema and Go-normalized rows to materialize into a native table.
type WashCreateTableInput struct {
	OrgID       string
	SpaceID     string
	SpaceSlug   string
	Name        string
	Description string
	CreatedBy   string
	Columns     []WashTableColumnSpec
	Rows        []map[string]any
	SourceURI   string
}

// WashCreateTableResult summarizes the newly created table and bulk-ingested record batch.
type WashCreateTableResult struct {
	TableID      string `json:"table_id"`
	TableSlug    string `json:"table_slug"`
	TableName    string `json:"table_name"`
	RecordsCount int    `json:"records_count"`
	BatchID      string `json:"batch_id,omitempty"`
}

// TableWashWriter is the narrow Layer 2 SPI implemented by `internal/modules/tables`
// (wired via Cordis Token / bootstrap) so `internal/modules/kb` creates strongly-typed
// tables and ingests normalized rows with ZERO direct import of internal/modules/tables.
type TableWashWriter interface {
	CreateTableWithRows(ctx context.Context, in WashCreateTableInput) (*WashCreateTableResult, error)
}

// ConnectorDocRecord represents a normalized external document owned by ext-kb-connectors
// exposed across the Layer 2 contract boundary to Living KB Gardener without cross-table SQL.
type ConnectorDocRecord struct {
	ID                string
	OrgID             string
	SpaceID           string
	SpaceSlug         string
	PluginSlug        string
	ExternalID        string
	ExternalRev       string
	URI               string
	Title             string
	RelPath           string
	ExternalURL       string
	BlobKey           string
	MimeType          string
	AllowedPrincipals []string
	UpdatedAt         time.Time
}

// ConnectorDocReader is a narrow Layer 2 SPI implemented by internal/modules/kbconnectors
// and injected via Cordis Token so internal/modules/kb (Gardener) can read connector-synced
// documents without cross-module imports or cross-table SQL.
type ConnectorDocReader interface {
	ListConnectorDocsForGardener(ctx context.Context, spaceID, folderPath string, relPathsOrURIs []string, dirtySince *time.Time, limit int) ([]ConnectorDocRecord, error)
	LookupConnectorDocByURI(ctx context.Context, spaceID, pluginSlug, externalID string) (*ConnectorDocRecord, error)
	ReadConnectorDocContent(ctx context.Context, orgID, spaceID, blobKey string, maxBytes int64) ([]byte, error)
}
