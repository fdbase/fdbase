package refinery

import (
	"context"
	"fmt"
	"path"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/internal/platform/memory"
)

const (
	defaultChunkMaxRunes = 1500
	maxExcelRefineryRows = 5000
	maxExcelRefineryCols = 100

	defaultIRMemCacheMax   = 64
	maxIRMemCacheEntryByte = 4 << 20 // 4 MiB per-entry cap so huge docs never pin RAM
)

type cachedMemIREntry struct {
	ir         *CanonicalIR
	markdown   string
	anchors    []SourceAnchor
	engineName string
	tier       string
	warnings   []string
	needsOCR   bool
	lastUsed   atomic.Int64
}

// ParseRequest is passed to an ExternalParser (e.g., VLM / Docling / OCR / cloud parser).
type ParseRequest struct {
	SpaceSlug string
	RelPath   string
	MimeType  string
	SHA256    string
	Data      []byte
	ForceOCR  bool
}

// ParseResult holds the Markdown produced by an ExternalParser.
type ParseResult struct {
	Markdown string
	Metadata map[string]any
}

// ExternalParser is the pluggable extension point for heavy/external document parsers
// (such as single-key VLM, Docling, RapidOCR, or cloud parsing APIs).
type ExternalParser interface {
	Name() string
	Supports(ext, mimeType string) bool
	Parse(ctx context.Context, req ParseRequest) (ParseResult, error)
}

// Embedder is an optional vector embedding provider used during chunk indexing.
// When nil, RefineryService runs in zero-API-key mode and indexes dual-track FTS only.
type Embedder interface {
	Model() string
	Dim() int
	Embed(ctx context.Context, texts []string) ([][]float32, error)
}

// RefineryConfig configures the tiered refinement and polymorphic chunk indexing pipeline.
// Note: ext-refinery executes ZERO SQL against space_files; it interacts with ext-vfs
// exclusively via the Layer 2 contracts.VFSRefineryBridge SPI (injected here or reactively via Cordis).
type RefineryConfig struct {
	DataDir         string
	VFS             contracts.VFSRefineryBridge
	Admission       *memory.Admission
	EventBus        drivers.EventBus
	ExternalParsers []ExternalParser
	ExternalClient  *ExternalRefineryClient
	Embedder        Embedder
	ChunkMaxRunes   int
	// ChunkIndex optionally injects the first-party RAG chunk store (ext-rag-pgvector).
	ChunkIndex contracts.ChunkIndexStore
}

// RefineOptions controls tier selection, cache bypassing, OCR, and job tracking.
type RefineOptions struct {
	Tier         string // "" | "auto" | "tier0_builtin" | "tier1_sidecar" | "tier2_vlm"
	Force        bool   // bypass profile-keyed IR cache
	OCR          bool   // request OCR when sidecar supports it
	JobID        string // optional background job identifier persisted via VFSRefineryBridge
	SkipChunking bool   // skip structure-aware chunking when caller only needs Markdown/IR
}

// DocumentChunk represents one structured chunk prepared for optional RAG indexing.
type DocumentChunk struct {
	ChunkIndex       int            `json:"chunk_index"`
	ParentChunkIndex int            `json:"parent_chunk_index"`
	BlockType        string         `json:"block_type,omitempty"`
	HeadingPath      string         `json:"heading_path"`
	Content          string         `json:"content"`
	AnchorMeta       AnchorMeta     `json:"anchor_meta"`
	ExtraMeta        map[string]any `json:"extra_meta,omitempty"`
}

// RefinedChunkView represents a persisted chunk returned by GET /files/refined?format=chunks.
type RefinedChunkView struct {
	ChunkIndex       int            `json:"chunk_index"`
	ParentChunkIndex int            `json:"parent_chunk_index"`
	BlockType        string         `json:"block_type"`
	HeadingPath      string         `json:"heading_path"`
	Content          string         `json:"content"`
	AnchorMeta       map[string]any `json:"anchor_meta"`
}

// RefinedFileView is the response payload for GET /api/v1/spaces/{slug}/files/refined.
type RefinedFileView struct {
	RelPath          string             `json:"rel_path"`
	RefineryStatus   string             `json:"refinery_status"`
	RefineryTier     string             `json:"refinery_tier"`
	RefineryEngine   string             `json:"refinery_engine"`
	RefineryError    string             `json:"refinery_error"`
	RefineryWarnings []string           `json:"refinery_warnings"`
	ChunksCount      int                `json:"chunks_count"`
	PageCount        int                `json:"page_count"`
	OCRApplied       bool               `json:"ocr_applied"`
	NeedsOCR         bool               `json:"needs_ocr"`
	Markdown         string             `json:"markdown"`
	IR               *CanonicalIR       `json:"ir,omitempty"`
	Chunks           []RefinedChunkView `json:"chunks,omitempty"`
}

// RefineryStatusCounts aggregates per-status file counts in a space.
type RefineryStatusCounts = contracts.VFSRefineryStatusCounts

// RefinerySpaceStatus is the response payload for GET /api/v1/spaces/{slug}/refinery/status.
type RefinerySpaceStatus struct {
	SpaceSlug         string               `json:"space_slug"`
	SidecarConfigured bool                 `json:"sidecar_configured"`
	SidecarHealthy    bool                 `json:"sidecar_healthy"`
	Counts            RefineryStatusCounts `json:"counts"`
}

// PolymorphicIndexInput allows indexing chunks from any source_provider/source_kind
// into the optional RAG chunk index backend.
type PolymorphicIndexInput struct {
	SpaceID        string
	SourceProvider string
	SourceKind     string
	SourceURI      string
	SourceRev      string
	RelPathHint    string
	Chunks         []DocumentChunk
	Embeddings     [][]float32
	EmbeddingModel string
	EmbeddingDim   int
}

// RefineryService handles SHA-256 + profile-hash deduplicated refinement
// (.cache/<sha256>.<profile_hash>.ir.json), 3-tier extraction, structure-aware chunking
// with provenance anchors, automatic async HNSW index provisioning, and status reporting
// over the narrow Layer 2 contracts.VFSRefineryBridge contract.
type RefineryService struct {
	dataDir       string
	admission     *memory.Admission
	eventBus      drivers.EventBus
	refineryStore *drivers.LocalRootStorage
	chunkMaxRunes int

	mu             sync.RWMutex
	vfs            contracts.VFSRefineryBridge
	parsers        []ExternalParser
	externalClient *ExternalRefineryClient
	embedder       Embedder
	chunkIndex     contracts.ChunkIndexStore
	chunkIndexSet  bool

	ensuredHNSW sync.Map // "<model>:<dim>" -> struct{}

	irCacheMu  sync.RWMutex
	irCache    map[string]*cachedMemIREntry
	irCacheMax int
	irCacheSeq atomic.Int64
}

// Compile-time check ensuring *RefineryService satisfies contracts.RefineryTrigger.
var _ contracts.RefineryTrigger = (*RefineryService)(nil)

// NewRefineryService constructs a RefineryService rooted at <DataDir>/refinery.
func NewRefineryService(cfg RefineryConfig) (*RefineryService, error) {
	dataDir := strings.TrimSpace(cfg.DataDir)
	if dataDir == "" && cfg.VFS != nil {
		dataDir = cfg.VFS.DataDir()
	}
	if dataDir == "" {
		return nil, fmt.Errorf("%w: dataDir or VFS is required", ErrInvalidInput)
	}
	absDataDir, err := filepath.Abs(dataDir)
	if err != nil {
		return nil, fmt.Errorf("refinery: resolve dataDir: %w", err)
	}

	refineryDir := filepath.Join(absDataDir, "refinery")
	st, err := drivers.NewLocalRootStorage(refineryDir)
	if err != nil {
		return nil, fmt.Errorf("refinery: open refinery storage: %w", err)
	}

	maxRunes := cfg.ChunkMaxRunes
	if maxRunes <= 0 {
		maxRunes = defaultChunkMaxRunes
	}

	parsers := make([]ExternalParser, len(cfg.ExternalParsers))
	copy(parsers, cfg.ExternalParsers)

	return &RefineryService{
		dataDir:        absDataDir,
		vfs:            cfg.VFS,
		admission:      cfg.Admission,
		eventBus:       cfg.EventBus,
		refineryStore:  st,
		chunkMaxRunes:  maxRunes,
		parsers:        parsers,
		externalClient: cfg.ExternalClient,
		embedder:       cfg.Embedder,
		chunkIndex:     cfg.ChunkIndex,
		chunkIndexSet:  cfg.ChunkIndex != nil,
		irCache:        make(map[string]*cachedMemIREntry, 16),
		irCacheMax:     defaultIRMemCacheMax,
	}, nil
}

// SetVFSBridge attaches (or detaches when nil) the Layer 2 VFSRefineryBridge contract.
func (r *RefineryService) SetVFSBridge(bridge contracts.VFSRefineryBridge) {
	if r == nil {
		return
	}
	r.mu.Lock()
	r.vfs = bridge
	r.mu.Unlock()
}

func (r *RefineryService) resolveVFSBridge() contracts.VFSRefineryBridge {
	if r == nil {
		return nil
	}
	r.mu.RLock()
	v := r.vfs
	r.mu.RUnlock()
	return v
}

// SetChunkIndex attaches (or detaches when nil) an optional ChunkIndexStore backend.
func (r *RefineryService) SetChunkIndex(store contracts.ChunkIndexStore) {
	if r == nil {
		return
	}
	r.mu.Lock()
	r.chunkIndex = store
	r.chunkIndexSet = true
	r.mu.Unlock()
}

func (r *RefineryService) resolveChunkIndex() contracts.ChunkIndexStore {
	if r == nil {
		return nil
	}
	r.mu.RLock()
	ci := r.chunkIndex
	r.mu.RUnlock()
	return ci
}

// Close releases the underlying refinery os.Root storage handle.
func (r *RefineryService) Close() error {
	if r == nil || r.refineryStore == nil {
		return nil
	}
	return r.refineryStore.Close()
}

// RegisterParser appends an ExternalParser to the refinery pipeline.
func (r *RefineryService) RegisterParser(p ExternalParser) {
	if p == nil {
		return
	}
	r.mu.Lock()
	r.parsers = append(r.parsers, p)
	r.mu.Unlock()
}

// SetEmbedder replaces the optional vector embedder.
func (r *RefineryService) SetEmbedder(e Embedder) {
	r.mu.Lock()
	r.embedder = e
	r.mu.Unlock()
}

// SetExternalClient attaches or replaces the stateless external Docling/MarkItDown HTTP refinery client.
// Passing nil disables external refinement and reverts cleanly to built-in pure-Go parsers.
func (r *RefineryService) SetExternalClient(client *ExternalRefineryClient) {
	r.mu.Lock()
	r.externalClient = client
	r.mu.Unlock()
}

// WithExternalClient attaches an ExternalRefineryClient and returns r for fluent configuration.
func (r *RefineryService) WithExternalClient(client *ExternalRefineryClient) *RefineryService {
	r.SetExternalClient(client)
	return r
}

// SidecarStatus reports whether an external sidecar client is configured and healthy.
func (r *RefineryService) SidecarStatus(ctx context.Context) (configured, healthy bool) {
	if r == nil {
		return false, false
	}
	r.mu.RLock()
	extClient := r.externalClient
	r.mu.RUnlock()
	if extClient == nil {
		return false, false
	}
	return true, extClient.HealthCheck(ctx)
}

// TriggerRefine implements contracts.RefineryTrigger for decoupled upstream VFS/Samples/Channels callers.
func (r *RefineryService) TriggerRefine(ctx context.Context, spaceSlug, relPath string, force bool) (*contracts.RefineryTriggerResult, error) {
	if r == nil {
		return nil, nil
	}
	if contracts.IsMeetingsInternalPath(relPath) {
		return &contracts.RefineryTriggerResult{
			RefineryStatus: "skipped",
		}, nil
	}
	detailed, err := r.RefineFileWithOptions(ctx, spaceSlug, relPath, RefineOptions{Force: force})
	if err != nil {
		return nil, err
	}
	out := &contracts.RefineryTriggerResult{
		RefineryStatus: detailed.RefineryStatus,
	}
	if detailed.RefineResult != nil {
		out.SourceURI = detailed.RefineResult.SourceURI
		out.ChunksIndexed = detailed.RefineResult.ChunksIndexed
	}
	if out.RefineryStatus == "" {
		out.RefineryStatus = RefineryStatusIndexed
	}
	return out, nil
}

// MarkFileQueued marks a file as queued for asynchronous refinement and records its job_id.
func (r *RefineryService) MarkFileQueued(ctx context.Context, spaceSlug, relPath, jobID string) error {
	vfs := r.resolveVFSBridge()
	if r == nil || vfs == nil {
		return nil
	}
	return vfs.MarkVFSFileRefineryQueued(ctx, spaceSlug, relPath, jobID)
}

// DeleteRefinedMirror removes the refined Markdown mirror for a deleted VFS file (best-effort).
func (r *RefineryService) DeleteRefinedMirror(ctx context.Context, spaceSlug, relPath string) error {
	if r == nil || r.refineryStore == nil {
		return nil
	}
	cleanPath, err := sanitizeRelPath(relPath)
	if err != nil {
		return nil
	}
	mirrorRel := path.Join(strings.TrimSpace(spaceSlug), cleanPath+".md")
	_ = r.refineryStore.Delete(ctx, mirrorRel)
	return nil
}

func deepCloneAnyValue(v any) any {
	switch x := v.(type) {
	case map[string]any:
		cp := make(map[string]any, len(x))
		for k, val := range x {
			cp[k] = deepCloneAnyValue(val)
		}
		return cp
	case []any:
		cp := make([]any, len(x))
		for i, val := range x {
			cp[i] = deepCloneAnyValue(val)
		}
		return cp
	case []string:
		return append([]string(nil), x...)
	case []float64:
		return append([]float64(nil), x...)
	default:
		return v
	}
}

func cloneCanonicalIR(src *CanonicalIR) *CanonicalIR {
	if src == nil {
		return nil
	}
	cp := *src
	if len(src.DocMeta.QualityFlags) > 0 {
		cp.DocMeta.QualityFlags = append([]string(nil), src.DocMeta.QualityFlags...)
	}
	if len(src.DocMeta.Warnings) > 0 {
		cp.DocMeta.Warnings = append([]string(nil), src.DocMeta.Warnings...)
	}
	if len(src.Pages) > 0 {
		cp.Pages = append([]IRPage(nil), src.Pages...)
	} else {
		cp.Pages = []IRPage{}
	}
	if len(src.Blocks) > 0 {
		blocks := make([]IRBlock, len(src.Blocks))
		for i := range src.Blocks {
			blk := src.Blocks[i]
			if len(blk.Anchor.BBox) > 0 {
				blk.Anchor.BBox = append([]float64(nil), blk.Anchor.BBox...)
			}
			if len(blk.Extra) > 0 {
				extra := make(map[string]any, len(blk.Extra))
				for k, v := range blk.Extra {
					extra[k] = deepCloneAnyValue(v)
				}
				blk.Extra = extra
			}
			blocks[i] = blk
		}
		cp.Blocks = blocks
	} else {
		cp.Blocks = []IRBlock{}
	}
	return &cp
}

func (r *RefineryService) lookupMemIRCache(digest, profileHash string) (*cachedMemIREntry, bool) {
	if r == nil || digest == "" {
		return nil, false
	}
	key := digest + ":" + profileHash
	r.irCacheMu.RLock()
	entry := r.irCache[key]
	r.irCacheMu.RUnlock()
	if entry == nil {
		return nil, false
	}
	entry.lastUsed.Store(r.irCacheSeq.Add(1))
	return entry, true
}

func (r *RefineryService) storeMemIRCache(digest, profileHash string, ir *CanonicalIR, markdown string, anchors []SourceAnchor, engineName, tier string, warnings []string) {
	if r == nil || digest == "" || ir == nil || len(markdown) > maxIRMemCacheEntryByte {
		return
	}
	key := digest + ":" + profileHash
	entry := &cachedMemIREntry{
		ir:         cloneCanonicalIR(ir),
		markdown:   markdown,
		anchors:    append([]SourceAnchor(nil), anchors...),
		engineName: engineName,
		tier:       tier,
		warnings:   append([]string(nil), warnings...),
		needsOCR:   ir.DocMeta.NeedsOCR,
	}
	entry.lastUsed.Store(r.irCacheSeq.Add(1))

	r.irCacheMu.Lock()
	if r.irCache == nil {
		r.irCache = make(map[string]*cachedMemIREntry, 16)
	}
	maxCap := r.irCacheMax
	if maxCap <= 0 {
		maxCap = defaultIRMemCacheMax
	}
	if _, exists := r.irCache[key]; !exists {
		for len(r.irCache) >= maxCap {
			var oldestKey string
			var oldestSeq int64
			first := true
			for k, v := range r.irCache {
				seq := v.lastUsed.Load()
				if first || seq < oldestSeq {
					oldestKey = k
					oldestSeq = seq
					first = false
				}
			}
			if !first {
				delete(r.irCache, oldestKey)
			} else {
				break
			}
		}
	}
	r.irCache[key] = entry
	r.irCacheMu.Unlock()
}
