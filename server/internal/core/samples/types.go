package samples

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/realchendahuang/fdbase/server/internal/core/approvals"
)

const (
	// KitTradeQuoteBilingual is the flagship zero-key bilingual sample kit ID.
	KitTradeQuoteBilingual = "trade-quote-bilingual"

	// TradeQuotesTableSlug is the canonical multi-dimensional table slug created by the flagship kit.
	TradeQuotesTableSlug = "trade_quotes"

	// TradeQuoteSampleApprovalKey is the idempotency marker stored in approval payload.sample_key.
	TradeQuoteSampleApprovalKey = "trade-quote-bilingual:low-margin-acme-drv-48v-20a"
)

var (
	// ErrUnknownKit is returned when InstallKit is called with an unsupported kit identifier.
	ErrUnknownKit = errors.New("samples: unknown sample kit")
	// ErrInvalidInput is returned when required installation inputs or dependencies are missing.
	ErrInvalidInput = errors.New("samples: invalid input")
)

// SampleKitIncludes summarizes the sample assets installed by a kit.
type SampleKitIncludes struct {
	Files     []string `json:"files"`
	Tables    []string `json:"tables"`
	Approvals int      `json:"approvals"`
}

// SampleKitInfo describes a built-in zero-key bilingual sample kit.
type SampleKitInfo struct {
	ID             string            `json:"id"`
	Name           string            `json:"name"`
	NameZh         string            `json:"name_zh"`
	NameEn         string            `json:"name_en"`
	Description    string            `json:"description"`
	DescriptionZh  string            `json:"description_zh"`
	DescriptionEn  string            `json:"description_en"`
	Locales        []string          `json:"locales"`
	RequiresAPIKey bool              `json:"requires_api_key"`
	Flagship       bool              `json:"flagship"`
	EstimatedSec   int               `json:"estimated_sec"`
	Tags           []string          `json:"tags"`
	Includes       SampleKitIncludes `json:"includes"`
}

// FileWriteInput describes a sample file to write into a Space VFS and index into KB.
type FileWriteInput struct {
	SpaceID   string
	SpaceSlug string
	RelPath   string
	MimeType  string
	Content   []byte
	ActorID   string
}

// FileWriteResult returns metadata and canonical fdb:// URI for the written sample file.
type FileWriteResult struct {
	FileID    string
	RelPath   string
	SourceURI string
	SHA256    string
	Skipped   bool
}

// FileWriter decouples sample installation from internal/core/kb.
type FileWriter interface {
	WriteAndIndexFile(ctx context.Context, in FileWriteInput) (FileWriteResult, error)
}

// FieldSpec defines a multi-dimensional table column for sample table seeding.
type FieldSpec struct {
	FieldKey      string         `json:"field_key"`
	Name          string         `json:"name"`
	Type          string         `json:"type"`
	AIBlockPreset string         `json:"ai_block_preset,omitempty"`
	Options       map[string]any `json:"options,omitempty"`
	Position      int            `json:"position"`
	Indexed       bool           `json:"indexed"`
	Sensitive     bool           `json:"sensitive"`
}

// RecordSpec defines a sample table row with optional precomputed values and fdb:// cell_sources.
type RecordSpec struct {
	Data        map[string]any            `json:"data"`
	Computed    map[string]any            `json:"computed,omitempty"`
	CellSources map[string]map[string]any `json:"cell_sources,omitempty"`
}

// TableSeedInput describes a complete table schema and initial rows to seed idempotently.
type TableSeedInput struct {
	OrgID              string
	SpaceID            string
	SpaceSlug          string
	Slug               string
	Name               string
	Description        string
	ApprovalLockFields []string
	Fields             []FieldSpec
	Records            []RecordSpec
	ActorID            string
}

// TableSeedResult reports the created or already-existing table metadata.
type TableSeedResult struct {
	TableID        string
	Slug           string
	Created        bool
	RecordsSeeded  int
	FirstRecordID  string
	LowMarginRowID string
}

// TableSeeder decouples sample installation from internal/core/tables.
type TableSeeder interface {
	EnsureSampleTable(ctx context.Context, in TableSeedInput) (TableSeedResult, error)
}

// ApprovalSeedInput describes a sample HITL approval card to seed idempotently.
type ApprovalSeedInput struct {
	OrgID          string
	SpaceID        string
	SpaceSlug      string
	Kind           string
	SampleKey      string
	ContextSummary map[string]any
	Payload        map[string]any
	RequestedBy    string
	ImpactMetrics     map[string]any
}

// ApprovalSeedResult reports the created or already-existing sample approval request.
type ApprovalSeedResult struct {
	ApprovalID string
	Created    bool
}

// ApprovalSeeder decouples sample installation from internal/core/approvals.
type ApprovalSeeder interface {
	EnsureSampleApproval(ctx context.Context, in ApprovalSeedInput) (ApprovalSeedResult, error)
}

// Dependencies injects the three small decoupled adapters needed to install a sample kit.
type Dependencies struct {
	Files     FileWriter
	Tables    TableSeeder
	Approvals ApprovalSeeder
}

// InstallInput identifies the target org/space and actor for installing a sample kit.
type InstallInput struct {
	OrgID     string `json:"org_id,omitempty"`
	SpaceID   string `json:"space_id,omitempty"`
	SpaceSlug string `json:"space_slug"`
	ActorID   string `json:"actor_id,omitempty"`
}

// InstallResult summarizes the idempotent outcome of installing a sample kit.
type InstallResult struct {
	KitID              string   `json:"kit_id"`
	SpaceID            string   `json:"space_id,omitempty"`
	SpaceSlug          string   `json:"space_slug"`
	AlreadyInstalled   bool     `json:"already_installed"`
	FilesWritten       []string `json:"files_written"`
	TableID            string   `json:"table_id"`
	TableSlug          string   `json:"table_slug"`
	RecordsSeeded      int      `json:"records_seeded"`
	ApprovalID         string   `json:"approval_id"`
	LowMarginHighlight bool     `json:"low_margin_highlight"`
}

// ApprovalServiceSeeder adapts *approvals.Service to ApprovalSeeder with idempotency
// keyed by payload.sample_key.
type ApprovalServiceSeeder struct {
	svc *approvals.Service
}

// NewApprovalSeeder wraps an *approvals.Service as an idempotent ApprovalSeeder.
func NewApprovalSeeder(svc *approvals.Service) *ApprovalServiceSeeder {
	return &ApprovalServiceSeeder{svc: svc}
}

// EnsureSampleApproval returns an existing approval matching payload.sample_key if present,
// or creates a new pending approval request via approvals.Service.
func (a *ApprovalServiceSeeder) EnsureSampleApproval(ctx context.Context, in ApprovalSeedInput) (ApprovalSeedResult, error) {
	if a == nil || a.svc == nil {
		return ApprovalSeedResult{}, fmt.Errorf("%w: approvals service is nil", ErrInvalidInput)
	}
	sampleKey := strings.TrimSpace(in.SampleKey)
	if sampleKey != "" {
		existing, err := a.svc.List(ctx, approvals.ListFilter{
			OrgID:     in.OrgID,
			SpaceID:   in.SpaceID,
			SpaceSlug: in.SpaceSlug,
			Kind:      in.Kind,
			Limit:     200,
		})
		if err != nil {
			return ApprovalSeedResult{}, fmt.Errorf("samples: list existing approvals: %w", err)
		}
		for _, item := range existing {
			if payloadSampleKey(item.Payload) == sampleKey {
				return ApprovalSeedResult{
					ApprovalID: item.ID,
					Created:    false,
				}, nil
			}
		}
	}

	ctxRaw, err := json.Marshal(in.ContextSummary)
	if err != nil {
		return ApprovalSeedResult{}, fmt.Errorf("samples: marshal approval context_summary: %w", err)
	}
	payloadMap := make(map[string]any, len(in.Payload)+1)
	for k, v := range in.Payload {
		payloadMap[k] = v
	}
	if sampleKey != "" {
		payloadMap["sample_key"] = sampleKey
	}
	payloadRaw, err := json.Marshal(payloadMap)
	if err != nil {
		return ApprovalSeedResult{}, fmt.Errorf("samples: marshal approval payload: %w", err)
	}

	created, err := a.svc.Create(ctx, approvals.CreateInput{
		OrgID:          in.OrgID,
		SpaceID:        in.SpaceID,
		SpaceSlug:      in.SpaceSlug,
		Kind:           in.Kind,
		ContextSummary: ctxRaw,
		Payload:        payloadRaw,
		RequestedBy:    in.RequestedBy,
		ActorType:      "system",
		ActorID:        "sample_kit_installer",
		ImpactMetrics:     in.ImpactMetrics,
	})
	if err != nil {
		return ApprovalSeedResult{}, fmt.Errorf("samples: create sample approval: %w", err)
	}
	return ApprovalSeedResult{
		ApprovalID: created.ID,
		Created:    true,
	}, nil
}

func payloadSampleKey(raw json.RawMessage) string {
	if len(raw) == 0 {
		return ""
	}
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		return ""
	}
	if v, ok := m["sample_key"].(string); ok {
		return strings.TrimSpace(v)
	}
	return ""
}
