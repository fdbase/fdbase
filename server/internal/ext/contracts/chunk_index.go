package contracts

import "context"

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
	AllowedSpaceIDs   []string
	AllowedPrincipals []string
	SourceProviders   []string
	SourceKinds       []string
	Query             string
	QueryEmbedding    []float32
	EmbeddingModel    string
	EmbeddingDim      int
	TopK              int
	CandidateLimit    int
	RRFK              int
	EfSearch          int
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

// ChunkIndexStore is the optional RAG/chunk indexing & retrieval SPI implemented exclusively
// by the first-party `ext-rag-pgvector` plugin (`internal/modules/ragpgvector`) and injected
// explicitly via Cordis Scope (zero global init() driver registry; zero RAG SQL when disabled).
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
