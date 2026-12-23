package db

import (
	"context"
	"sync"
	"sync/atomic"

	"github.com/jackc/pgx/v5/pgxpool"
)

// ChunkRecord represents one structured text/provenance chunk submitted to or retrieved
// from an optional RAG/chunk index backend (e.g. ext-rag-pgvector).
type ChunkRecord struct {
	ID               string         `json:"id,omitempty"`
	SpaceID          string         `json:"space_id"`
	SourceProvider   string         `json:"source_provider"`
	SourceKind       string         `json:"source_kind"`
	SourceURI        string         `json:"source_uri"`
	SourceRev        string         `json:"source_rev"`
	ChunkIndex       int            `json:"chunk_index"`
	ParentChunkIndex int            `json:"parent_chunk_index"`
	BlockType        string         `json:"block_type"`
	HeadingPath      string         `json:"heading_path"`
	Content          string         `json:"content"`
	AnchorMeta       map[string]any `json:"anchor_meta,omitempty"`
	Embedding        []float32      `json:"embedding,omitempty"`
	EmbeddingModel   string         `json:"embedding_model,omitempty"`
	EmbeddingDim     int            `json:"embedding_dim,omitempty"`
	SimpleTerms      string         `json:"-"`
	EnglishTerms     string         `json:"-"`
}

// ChunkSearchQuery configures permission-first lexical or hybrid search over an optional chunk index.
type ChunkSearchQuery struct {
	AllowedSpaceIDs []string
	SourceProviders []string
	SourceKinds     []string
	Query           string
	QueryEmbedding  []float32
	EmbeddingModel  string
	EmbeddingDim    int
	TopK            int
	CandidateLimit  int
	RRFK            int
	EfSearch        int
}

// ChunkSearchHit is a single scored chunk returned by ChunkIndexStore.Search.
type ChunkSearchHit struct {
	ID             string         `json:"id"`
	SpaceID        string         `json:"space_id"`
	SourceProvider string         `json:"source_provider"`
	SourceKind     string         `json:"source_kind"`
	SourceURI      string         `json:"source_uri"`
	SourceRev      string         `json:"source_rev"`
	ChunkIndex     int            `json:"chunk_index"`
	HeadingPath    string         `json:"heading_path"`
	Content        string         `json:"content"`
	AnchorMeta     map[string]any `json:"anchor_meta,omitempty"`
	Score          float64        `json:"score"`
}

// MemoryLeaseFunc acquires a bounded memory lease for heavy index DDL (e.g. HNSW builds)
// and returns a release callback. Implementations may ignore nil leases.
type MemoryLeaseFunc func(ctx context.Context, bytes int64) (release func(), err error)

// ChunkIndexStore is the optional RAG/chunk indexing & retrieval SPI implemented by
// the dedicated first-party `ext-rag-pgvector` plugin (`internal/modules/ragpgvector`).
//
// Business modules and core services NEVER execute chunk-table SQL directly; when no
// ChunkIndexStore is active (e.g. minimal profile or RAG disabled), they gracefully
// fall back to native tables, VFS, Git mirrors, or no-op writes.
type ChunkIndexStore interface {
	ReplaceSourceChunks(ctx context.Context, spaceID, provider, sourceURI string, chunks []ChunkRecord) (int, error)
	UpsertChunk(ctx context.Context, chunk ChunkRecord) (chunkID string, err error)
	BulkReplaceChunks(ctx context.Context, spaceID, provider string, deleteURIs []string, chunks []ChunkRecord) (int, error)
	DeleteByURIs(ctx context.Context, spaceID, provider string, uris []string) (distinctDeleted int, err error)
	DeleteByURIPrefix(ctx context.Context, spaceID, provider, sourceKind, uriPrefix string) error
	DeleteByProvider(ctx context.Context, spaceID, provider string) error
	DeleteByMeta(ctx context.Context, spaceID, provider string, uriPrefixes []string, metaKey, metaVal string) error
	RewriteRelPath(ctx context.Context, spaceID, provider, sourceURI, oldRelPath, newRelPath string) error
	RewriteRelPathSubtree(ctx context.Context, spaceID, provider, oldPrefix, newPrefix string) error

	ListSourceChunks(ctx context.Context, spaceID, provider, sourceURI string) ([]ChunkRecord, error)
	LookupFirstByURIs(ctx context.Context, spaceID string, uris []string) (ChunkRecord, bool)
	ListByURIs(ctx context.Context, spaceID string, uris []string, limit int) ([]ChunkRecord, error)
	ListVFSFileChunks(ctx context.Context, spaceID, fileID, relPath string, limit int) ([]ChunkRecord, error)
	Search(ctx context.Context, q ChunkSearchQuery) ([]ChunkSearchHit, error)

	HasPGVector(ctx context.Context) bool
	SetPGVectorAvailable(available bool)
	EnsureHNSWIndex(ctx context.Context, indexName, embeddingModel string, embeddingDim int, lease MemoryLeaseFunc) error
}

// ChunkIndexDriver constructs an optional ChunkIndexStore backed by pool.
type ChunkIndexDriver func(pool *pgxpool.Pool) ChunkIndexStore

var (
	chunkIndexDriverMu sync.RWMutex
	chunkIndexDriver   ChunkIndexDriver
	chunkIndexDisabled atomic.Bool
)

// RegisterChunkIndexDriver registers (or clears when nil) the optional ChunkIndexStore driver.
// Only the designated RAG plugin (`internal/modules/ragpgvector`) should register a driver.
func RegisterChunkIndexDriver(driver ChunkIndexDriver) {
	chunkIndexDriverMu.Lock()
	chunkIndexDriver = driver
	chunkIndexDriverMu.Unlock()
}

// SetChunkIndexAutoResolveEnabled controls whether services without an explicitly injected
// ChunkIndexStore may resolve the registered driver. Hosts running in `minimal` profile or
// with `rag-pgvector` disabled call SetChunkIndexAutoResolveEnabled(false) before booting.
func SetChunkIndexAutoResolveEnabled(enabled bool) {
	chunkIndexDisabled.Store(!enabled)
}

// IsChunkIndexAutoResolveEnabled reports whether automatic ChunkIndexStore resolution is enabled.
func IsChunkIndexAutoResolveEnabled() bool {
	return !chunkIndexDisabled.Load()
}

// OpenChunkIndex returns a ChunkIndexStore for pool when a RAG driver is registered and
// auto-resolution is enabled; otherwise it returns nil (pure native mode, zero RAG SQL).
func OpenChunkIndex(pool *pgxpool.Pool) ChunkIndexStore {
	if pool == nil || chunkIndexDisabled.Load() {
		return nil
	}
	chunkIndexDriverMu.RLock()
	drv := chunkIndexDriver
	chunkIndexDriverMu.RUnlock()
	if drv == nil {
		return nil
	}
	return drv(pool)
}
