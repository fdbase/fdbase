package refinery

import (
	"context"
	"errors"
	"fmt"
	"path"
	"strings"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/ext/contracts"
)

const (
	// ModuleSlug is the canonical extension slug for the optional document refinery brick.
	ModuleSlug = "ext-refinery"
	// ModuleID is the globally unique extension ID for ext-refinery.
	ModuleID = "fdbase.ext-refinery"

	// SourceProviderVFS is the polymorphic source_provider value for Space VFS files.
	SourceProviderVFS = "vfs"
	// SourceKindFile is the polymorphic source_kind value for Space VFS files.
	SourceKindFile = "file"

	// Canonical refinery tiers.
	RefineryTierMetaOnly = "meta_only"
	RefineryTier0Builtin = "tier0_builtin"
	RefineryTier1Sidecar = "tier1_sidecar"
	RefineryTier2VLM     = "tier2_vlm"

	// Canonical refinery status state machine.
	RefineryStatusPending = "pending"
	RefineryStatusQueued  = "queued"
	RefineryStatusParsing = "parsing"
	RefineryStatusIndexed = "indexed"
	RefineryStatusPartial = "partial"
	RefineryStatusFailed  = "failed"

	// ExcelUnzipSizeLimit caps total uncompressed xlsx archive size (256 MiB) against ZIP bombs.
	ExcelUnzipSizeLimit int64 = 256 << 20
	// ExcelUnzipXMLSizeLimit caps individual worksheet XML size (16 MiB) against XML bombs.
	ExcelUnzipXMLSizeLimit int64 = 16 << 20

	// Zip-bomb guardrails for OOXML (.docx/.pptx/.xlsx) parsing.
	MaxZipTotalUncompressedBytes int64   = 256 << 20 // 256 MiB
	MaxZipEntryUncompressedBytes int64   = 16 << 20  // 16 MiB
	MaxZipCompressionRatio       float64 = 100.0
	MaxZipEntries                int     = 2048
)

var (
	// ErrInvalidInput indicates invalid refinery request parameters.
	ErrInvalidInput = errors.New("refinery: invalid input")
	// ErrZipBomb indicates an OOXML archive violated decompression safety guardrails.
	ErrZipBomb = errors.New("refinery: archive rejected by zip-bomb safety guard")
	// ErrVFSUnavailable indicates no VFS bridge is currently bound to ext-refinery.
	ErrVFSUnavailable = errors.New("refinery: vfs bridge unavailable")
)

// Compile-time check ensuring *GatewayEmbedder satisfies contracts.QueryEmbedder.
var _ contracts.QueryEmbedder = (*GatewayEmbedder)(nil)

// Migrate is an idempotent no-op for ext-refinery (stateless IR/Markdown cache + VFS SPI; 0 dedicated PG tables).
func Migrate(_ context.Context, _ *pgxpool.Pool) error {
	return nil
}

// EmbeddedMigrations returns the sorted list of embedded SQL migrations for ext-refinery (none).
func EmbeddedMigrations() []string {
	return nil
}

// AnchorMeta stores structured provenance metadata for indexed chunks.
type AnchorMeta struct {
	FileID  string    `json:"file_id,omitempty"`
	RelPath string    `json:"rel_path,omitempty"`
	Page    int       `json:"page,omitempty"`
	Sheet   string    `json:"sheet,omitempty"`
	Slide   int       `json:"slide,omitempty"`
	BBox    []float64 `json:"bbox,omitempty"`
	Time    string    `json:"t,omitempty"`
}

// RefineResult summarizes a file refinement and chunk-indexing run.
type RefineResult struct {
	FileID        string `json:"file_id"`
	SpaceID       string `json:"space_id"`
	SpaceSlug     string `json:"space_slug"`
	RelPath       string `json:"rel_path"`
	SourceURI     string `json:"source_uri"`
	SHA256        string `json:"sha256"`
	CacheHit      bool   `json:"cache_hit"`
	ParserName    string `json:"parser_name"`
	RefineryTier  string `json:"refinery_tier"`
	ChunksIndexed int    `json:"chunks_indexed"`
	MirrorPath    string `json:"mirror_path"`
	MarkdownBytes int    `json:"markdown_bytes"`
}

// BuildFileSourceURI constructs the canonical fdb:// URI for a Space VFS file.
func BuildFileSourceURI(spaceSlug, fileID string) string {
	return fmt.Sprintf("fdb://%s/%s/%s/%s", strings.TrimSpace(spaceSlug), SourceProviderVFS, SourceKindFile, strings.TrimSpace(fileID))
}

func isExcelExtension(name string) bool {
	switch strings.ToLower(path.Ext(strings.TrimSpace(name))) {
	case ".xlsx", ".xlsm", ".xltx", ".xltm":
		return true
	default:
		return false
	}
}

func sanitizeRelPath(raw string) (string, error) {
	cleaned := strings.TrimSpace(strings.ReplaceAll(raw, "\\", "/"))
	cleaned = strings.TrimPrefix(cleaned, "/")
	if cleaned == "" {
		return "", fmt.Errorf("%w: empty relative path", ErrInvalidInput)
	}
	if strings.ContainsRune(cleaned, '\x00') {
		return "", fmt.Errorf("%w: null byte in path", ErrInvalidInput)
	}
	norm := path.Clean(cleaned)
	if norm == "." || norm == ".." || strings.HasPrefix(norm, "../") || strings.HasPrefix(norm, "/") {
		return "", fmt.Errorf("%w: invalid relative path %q", ErrInvalidInput, raw)
	}
	return norm, nil
}
