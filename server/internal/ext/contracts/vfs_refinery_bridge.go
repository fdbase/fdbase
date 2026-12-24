package contracts

import "context"

// VFSFileRef holds minimal metadata returned by ext-vfs (`internal/modules/kb`)
// when ext-refinery reads or inspects a space file without executing cross-table SQL.
type VFSFileRef struct {
	ID                  string
	SpaceID             string
	SpaceSlug           string
	RelPath             string
	MimeType            string
	SizeBytes           int64
	SHA256              string
	RefineryTier        string
	RefineryStatus      string
	RefineryEngine      string
	RefineryProfileHash string
	RefineryError       string
	RefineryWarnings    []string
	RefineryMeta        map[string]any
	ChunksCount         int
	LastJobID           string
}

// VFSRefineryStatusUpdate carries extraction observability metadata persisted
// by ext-vfs on behalf of ext-refinery.
type VFSRefineryStatusUpdate struct {
	Tier        string
	Status      string
	Engine      string
	ProfileHash string
	Warnings    []string
	Meta        map[string]any
	ChunksCount int
	CacheSHA256 string
}

// VFSRefineryStatusCounts aggregates per-status file counts in a space.
type VFSRefineryStatusCounts struct {
	Pending int `json:"pending"`
	Queued  int `json:"queued"`
	Parsing int `json:"parsing"`
	Indexed int `json:"indexed"`
	Partial int `json:"partial"`
	Failed  int `json:"failed"`
}

// VFSRefineryBridge is the narrow Layer 2 SPI contract implemented by Layer 3 `internal/modules/kb`
// (ext-vfs) and injected into `internal/modules/refinery` (ext-refinery) via Cordis Scope (or config)
// so ext-refinery has ZERO direct import of internal/modules/kb and ZERO SQL against space_files.
type VFSRefineryBridge interface {
	DataDir() string
	ReadVFSFileForRefinery(ctx context.Context, spaceSlug, relPath string) ([]byte, *VFSFileRef, error)
	LookupVFSFileRefineryMeta(ctx context.Context, spaceSlug, relPath string) (*VFSFileRef, error)
	MarkVFSFileRefineryQueued(ctx context.Context, spaceSlug, relPath, jobID string) error
	MarkVFSFileRefineryParsing(ctx context.Context, fileID, jobID string) error
	UpdateVFSFileRefineryResult(ctx context.Context, fileID string, upd VFSRefineryStatusUpdate) error
	MarkVFSFileRefineryFailed(ctx context.Context, fileID, errMsg string) error
	CountVFSRefineryStatuses(ctx context.Context, spaceSlug string) (spaceID, resolvedSlug string, counts VFSRefineryStatusCounts, err error)
}

// QueryEmbedder is a narrow Layer 2 interface for embedding search queries via the Model Gateway
// (implemented by ext-refinery's GatewayEmbedder). Callers such as KB search and Projects can accept
// a nil or dynamically injected QueryEmbedder without hard-coupling to internal/modules/refinery.
type QueryEmbedder interface {
	EmbedQuery(ctx context.Context, orgID, spaceID, query string) (vec []float32, model string, dim int, ok bool)
}

// RefineryTriggerResult summarizes a synchronous refinement triggered by an upstream VFS write/upload.
type RefineryTriggerResult struct {
	SourceURI      string
	RefineryStatus string
	ChunksIndexed  int
}

// RefineryTrigger is a narrow Layer 2 callback interface provided by ext-refinery when mounted
// so upstream HTTP adapters (e.g. api/kb upload complete, api/samples, channels inbound) can
// trigger optional synchronous refinement without importing internal/modules/refinery.
// When ext-refinery is disabled or unmounted, callers see a nil trigger and operate cleanly with zero errors.
type RefineryTrigger interface {
	TriggerRefine(ctx context.Context, spaceSlug, relPath string, force bool) (*RefineryTriggerResult, error)
	MarkFileQueued(ctx context.Context, spaceSlug, relPath, jobID string) error
}
