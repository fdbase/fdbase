package refinery

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/csv"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math"
	"path"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/xuri/excelize/v2"

	"github.com/realchendahuang/fdbase/server/internal/ext/contracts"

	"github.com/realchendahuang/fdbase/server/internal/platform/db"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/internal/platform/memory"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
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
	Tier  string // "" | "auto" | "tier0_builtin" | "tier1_sidecar" | "tier2_vlm"
	Force bool   // bypass profile-keyed IR cache
	OCR   bool   // request OCR when sidecar supports it
	JobID string // optional background job identifier persisted via VFSRefineryBridge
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

// ExtractDocument executes the standalone 3-tier parsing, Canonical IR v1 caching, and
// structure-aware chunking pipeline on raw bytes WITHOUT requiring ext-vfs to be mounted.
func (r *RefineryService) ExtractDocument(ctx context.Context, req ParseRequest, opts RefineOptions) (*DetailedRefineResult, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if r == nil || r.refineryStore == nil {
		return nil, fmt.Errorf("%w: refinery service not initialized", ErrInvalidInput)
	}
	cleanPath, err := sanitizeRelPath(req.RelPath)
	if err != nil {
		return nil, err
	}
	req.RelPath = cleanPath

	digest := strings.TrimSpace(req.SHA256)
	if digest == "" {
		sum := sha256.Sum256(req.Data)
		digest = hex.EncodeToString(sum[:])
		req.SHA256 = digest
	}

	reqTier := normalizeRequestedTier(opts.Tier)
	r.mu.RLock()
	extClient := r.externalClient
	r.mu.RUnlock()

	profileEngine := "builtin"
	if extClient != nil && reqTier != RefineryTier0Builtin {
		profileEngine = extClient.Engine()
	}
	profileHash := ComputeProfileHash(reqTier, profileEngine, opts.OCR)

	irCacheRel := path.Join(".cache", digest+"."+profileHash+".ir.json")
	cacheRel := path.Join(".cache", digest+".md")
	cacheMetaRel := path.Join(".cache", digest+".meta.json")

	var (
		ir             *CanonicalIR
		markdown       string
		cacheHit       bool
		parserName     string
		engineName     string
		anchors        []SourceAnchor
		fallback       bool
		fallbackReason string
		tier           = RefineryTier0Builtin
		refStatus      = RefineryStatusIndexed
		warnings       []string
	)

	if !opts.Force {
		if memEntry, ok := r.lookupMemIRCache(digest, profileHash); ok {
			ir = cloneCanonicalIR(memEntry.ir)
			markdown = memEntry.markdown
			cacheHit = true
			parserName = "cache"
			engineName = memEntry.engineName
			if memEntry.tier != "" {
				tier = memEntry.tier
			}
			warnings = append([]string(nil), memEntry.warnings...)
			if memEntry.needsOCR {
				refStatus = RefineryStatusPartial
			}
			if len(memEntry.anchors) > 0 {
				anchors = append([]SourceAnchor(nil), memEntry.anchors...)
			}
		} else if irBytes, readErr := r.refineryStore.Read(ctx, irCacheRel); readErr == nil && len(irBytes) > 0 {
			var cachedIR CanonicalIR
			if json.Unmarshal(irBytes, &cachedIR) == nil && cachedIR.Version == CanonicalIRVersion {
				ir = &cachedIR
				markdown = cachedIR.RenderMarkdown()
				cacheHit = true
				parserName = "cache"
				engineName = cachedIR.DocMeta.Engine
				if cachedIR.DocMeta.Tier != "" {
					tier = cachedIR.DocMeta.Tier
				}
				warnings = append([]string(nil), cachedIR.DocMeta.Warnings...)
				if cachedIR.DocMeta.NeedsOCR {
					refStatus = RefineryStatusPartial
				}
				if metaBytes, metaErr := r.refineryStore.Read(ctx, cacheMetaRel); metaErr == nil && len(metaBytes) > 0 {
					var cm cachedRefineryMeta
					if json.Unmarshal(metaBytes, &cm) == nil {
						anchors = cm.Anchors
					}
				}
				r.storeMemIRCache(digest, profileHash, ir, markdown, anchors, engineName, tier, warnings)
			}
		}
	}

	if !cacheHit {
		if r.admission != nil {
			lease, acqErr := r.admission.Acquire(ctx, memory.KindRefinery, 0)
			if acqErr != nil {
				return nil, acqErr
			}
			defer lease.Release()
		}

		start := time.Now()
		extIR, md, pName, pTier, eng, extAnchors, isFallback, fbReason, parseErr := r.extractDocumentIR(ctx, ParseRequest{
			SpaceSlug: req.SpaceSlug,
			RelPath:   req.RelPath,
			MimeType:  req.MimeType,
			SHA256:    digest,
			Data:      req.Data,
			ForceOCR:  opts.OCR || req.ForceOCR,
		}, reqTier, profileHash)
		if parseErr != nil {
			return nil, parseErr
		}
		if extIR != nil {
			extIR.DocMeta.DurationMS = time.Since(start).Milliseconds()
			extIR.DocMeta.ProfileHash = profileHash
			ir = extIR
		}
		markdown = md
		parserName = pName
		tier = pTier
		engineName = eng
		anchors = extAnchors
		fallback = isFallback
		fallbackReason = fbReason

		if ir != nil {
			warnings = append([]string(nil), ir.DocMeta.Warnings...)
		}
		if fallback && fallbackReason != "" {
			warnings = appendUniqueString(warnings, fallbackReason)
		}
		if (ir != nil && ir.DocMeta.NeedsOCR) || tier == RefineryTierMetaOnly {
			refStatus = RefineryStatusPartial
		}

		if !fallback {
			if ir != nil {
				if irJSON, jErr := json.Marshal(ir); jErr == nil {
					_ = r.refineryStore.WriteAtomic(ctx, irCacheRel, irJSON, 0o644)
				}
			}
			if err := r.refineryStore.WriteAtomic(ctx, cacheRel, []byte(markdown), 0o644); err != nil {
				return nil, fmt.Errorf("refinery: write cache %s: %w", cacheRel, err)
			}
			if engineName != "" || len(anchors) > 0 {
				if metaBytes, mErr := json.Marshal(cachedRefineryMeta{
					Engine:  engineName,
					Tier:    tier,
					Anchors: anchors,
				}); mErr == nil {
					_ = r.refineryStore.WriteAtomic(ctx, cacheMetaRel, metaBytes, 0o644)
				}
			}
			r.storeMemIRCache(digest, profileHash, ir, markdown, anchors, engineName, tier, warnings)
		}
	}

	var chunks []DocumentChunk
	if ir != nil && len(ir.Blocks) > 0 {
		chunks = ChunkCanonicalIR(ir, "", req.RelPath, r.chunkMaxRunes)
	} else {
		chunks = ChunkMarkdown(markdown, "", req.RelPath, r.chunkMaxRunes)
	}
	if engineName != "" || len(anchors) > 0 || fallback {
		applySourceAnchors(chunks, anchors, engineName, fallback, fallbackReason)
	}

	var pageCount int
	var ocrApplied, needsOCR bool
	if ir != nil {
		pageCount = ir.DocMeta.PageCount
		ocrApplied = ir.DocMeta.OCRApplied
		needsOCR = ir.DocMeta.NeedsOCR
	}

	return &DetailedRefineResult{
		RefineResult: &RefineResult{
			SpaceSlug:     req.SpaceSlug,
			RelPath:       req.RelPath,
			SHA256:        digest,
			CacheHit:      cacheHit,
			ParserName:    parserName,
			RefineryTier:  tier,
			ChunksIndexed: len(chunks),
			MarkdownBytes: len(markdown),
		},
		Engine:         engineName,
		RefineryStatus: refStatus,
		ProfileHash:    profileHash,
		PageCount:      pageCount,
		OCRApplied:     ocrApplied,
		NeedsOCR:       needsOCR,
		Warnings:       warnings,
		Fallback:       fallback,
		FallbackReason: fallbackReason,
		Anchors:        anchors,
		IR:             ir,
	}, nil
}

// RefineFile refines a Space VFS file using default automatic tier routing.
func (r *RefineryService) RefineFile(ctx context.Context, spaceSlug, relPath string) (*RefineResult, error) {
	detailed, err := r.RefineFileWithOptions(ctx, spaceSlug, relPath, RefineOptions{})
	if err != nil {
		return nil, err
	}
	return detailed.RefineResult, nil
}

// RefineFileDetailed refines a Space VFS file and returns detailed engine/provenance/IR diagnostics.
func (r *RefineryService) RefineFileDetailed(ctx context.Context, spaceSlug, relPath string) (*DetailedRefineResult, error) {
	return r.RefineFileWithOptions(ctx, spaceSlug, relPath, RefineOptions{})
}

// RefineFileWithOptions executes the 3-tier file parsing pipeline with profile-isolated
// Canonical IR v1 caching (<dataDir>/refinery/.cache/<sha256>.<profile_hash>.ir.json),
// structure-aware chunking, automatic async HNSW index provisioning, and status updates
// delegated cleanly to ext-vfs via contracts.VFSRefineryBridge (zero cross-table SQL).
func (r *RefineryService) RefineFileWithOptions(ctx context.Context, spaceSlug, relPath string, opts RefineOptions) (*DetailedRefineResult, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	vfs := r.resolveVFSBridge()
	if vfs == nil {
		return nil, fmt.Errorf("%w: VFSRefineryBridge is required for RefineFile", ErrInvalidInput)
	}

	raw, sf, err := vfs.ReadVFSFileForRefinery(ctx, spaceSlug, relPath)
	if err != nil {
		return nil, err
	}

	// Mark file as parsing via VFS SPI before running heavy extractors.
	if sf.ID != "" {
		_ = vfs.MarkVFSFileRefineryParsing(ctx, sf.ID, strings.TrimSpace(opts.JobID))
	}

	digest := sf.SHA256
	if digest == "" {
		sum := sha256.Sum256(raw)
		digest = hex.EncodeToString(sum[:])
	}

	reqTier := normalizeRequestedTier(opts.Tier)
	r.mu.RLock()
	extClient := r.externalClient
	r.mu.RUnlock()

	profileEngine := "builtin"
	if extClient != nil && reqTier != RefineryTier0Builtin {
		profileEngine = extClient.Engine()
	}
	profileHash := ComputeProfileHash(reqTier, profileEngine, opts.OCR)

	irCacheRel := path.Join(".cache", digest+"."+profileHash+".ir.json")
	cacheRel := path.Join(".cache", digest+".md")
	cacheMetaRel := path.Join(".cache", digest+".meta.json")
	mirrorRel := path.Join(spaceSlug, sf.RelPath+".md")

	var (
		ir             *CanonicalIR
		markdown       string
		cacheHit       bool
		parserName     string
		engineName     string
		anchors        []SourceAnchor
		fallback       bool
		fallbackReason string
		tier           = RefineryTier0Builtin
		refStatus      = RefineryStatusIndexed
		warnings       []string
	)

	// 1. Check profile-isolated Canonical IR v1 cache (unless opts.Force is set).
	if !opts.Force {
		if memEntry, ok := r.lookupMemIRCache(digest, profileHash); ok {
			ir = cloneCanonicalIR(memEntry.ir)
			markdown = memEntry.markdown
			cacheHit = true
			parserName = "cache"
			engineName = memEntry.engineName
			if memEntry.tier != "" {
				tier = memEntry.tier
			}
			warnings = append([]string(nil), memEntry.warnings...)
			if memEntry.needsOCR {
				refStatus = RefineryStatusPartial
			}
			if len(memEntry.anchors) > 0 {
				anchors = append([]SourceAnchor(nil), memEntry.anchors...)
			}
		} else if irBytes, readErr := r.refineryStore.Read(ctx, irCacheRel); readErr == nil && len(irBytes) > 0 {
			var cachedIR CanonicalIR
			if json.Unmarshal(irBytes, &cachedIR) == nil && cachedIR.Version == CanonicalIRVersion {
				ir = &cachedIR
				markdown = cachedIR.RenderMarkdown()
				cacheHit = true
				parserName = "cache"
				engineName = cachedIR.DocMeta.Engine
				if cachedIR.DocMeta.Tier != "" {
					tier = cachedIR.DocMeta.Tier
				}
				warnings = append([]string(nil), cachedIR.DocMeta.Warnings...)
				if cachedIR.DocMeta.NeedsOCR {
					refStatus = RefineryStatusPartial
				}
				if metaBytes, metaErr := r.refineryStore.Read(ctx, cacheMetaRel); metaErr == nil && len(metaBytes) > 0 {
					var cm cachedRefineryMeta
					if json.Unmarshal(metaBytes, &cm) == nil {
						anchors = cm.Anchors
					}
				}
				r.storeMemIRCache(digest, profileHash, ir, markdown, anchors, engineName, tier, warnings)
			}
		}
	}

	// 2. Cache miss -> run 3-tier extraction pipeline under memory admission guard.
	if !cacheHit {
		if r.admission != nil {
			lease, acqErr := r.admission.Acquire(ctx, memory.KindRefinery, 0)
			if acqErr != nil {
				r.recordRefineryFailure(ctx, sf.ID, acqErr)
				return nil, acqErr
			}
			defer lease.Release()
		}

		start := time.Now()
		extIR, md, pName, pTier, eng, extAnchors, isFallback, fbReason, parseErr := r.extractDocumentIR(ctx, ParseRequest{
			SpaceSlug: spaceSlug,
			RelPath:   sf.RelPath,
			MimeType:  sf.MimeType,
			SHA256:    digest,
			Data:      raw,
			ForceOCR:  opts.OCR,
		}, reqTier, profileHash)
		if parseErr != nil {
			r.recordRefineryFailure(ctx, sf.ID, parseErr)
			return nil, parseErr
		}
		if extIR != nil {
			extIR.DocMeta.DurationMS = time.Since(start).Milliseconds()
			extIR.DocMeta.ProfileHash = profileHash
			ir = extIR
		}
		markdown = md
		parserName = pName
		tier = pTier
		engineName = eng
		anchors = extAnchors
		fallback = isFallback
		fallbackReason = fbReason

		if ir != nil {
			warnings = append([]string(nil), ir.DocMeta.Warnings...)
		}
		if fallback && fallbackReason != "" {
			warnings = appendUniqueString(warnings, fallbackReason)
		}
		if (ir != nil && ir.DocMeta.NeedsOCR) || tier == RefineryTierMetaOnly {
			refStatus = RefineryStatusPartial
		}

		// Only cache non-fallback refinements by (sha256, profile_hash) so transient sidecar
		// outages never poison the deduplication cache.
		if !fallback {
			if ir != nil {
				if irJSON, jErr := json.Marshal(ir); jErr == nil {
					_ = r.refineryStore.WriteAtomic(ctx, irCacheRel, irJSON, 0o644)
				}
			}
			if err := r.refineryStore.WriteAtomic(ctx, cacheRel, []byte(markdown), 0o644); err != nil {
				r.recordRefineryFailure(ctx, sf.ID, err)
				return nil, fmt.Errorf("refinery: write cache %s: %w", cacheRel, err)
			}
			if engineName != "" || len(anchors) > 0 {
				if metaBytes, mErr := json.Marshal(cachedRefineryMeta{
					Engine:  engineName,
					Tier:    tier,
					Anchors: anchors,
				}); mErr == nil {
					_ = r.refineryStore.WriteAtomic(ctx, cacheMetaRel, metaBytes, 0o644)
				}
			}
			r.storeMemIRCache(digest, profileHash, ir, markdown, anchors, engineName, tier, warnings)
		}
	}

	if err := r.refineryStore.WriteAtomic(ctx, mirrorRel, []byte(markdown), 0o644); err != nil {
		r.recordRefineryFailure(ctx, sf.ID, err)
		return nil, fmt.Errorf("refinery: write mirror %s: %w", mirrorRel, err)
	}

	// 3. Structure-aware chunking from Canonical IR v1 (protects code fences & repeats table headers).
	var chunks []DocumentChunk
	if ir != nil && len(ir.Blocks) > 0 {
		chunks = ChunkCanonicalIR(ir, sf.ID, sf.RelPath, r.chunkMaxRunes)
	} else {
		chunks = ChunkMarkdown(markdown, sf.ID, sf.RelPath, r.chunkMaxRunes)
	}
	if engineName != "" || len(anchors) > 0 || fallback {
		applySourceAnchors(chunks, anchors, engineName, fallback, fallbackReason)
	}
	sourceURI := BuildFileSourceURI(spaceSlug, sf.ID)

	var pageCount int
	var ocrApplied, needsOCR bool
	var qualityFlags []string
	var durationMS int64
	if ir != nil {
		pageCount = ir.DocMeta.PageCount
		ocrApplied = ir.DocMeta.OCRApplied
		needsOCR = ir.DocMeta.NeedsOCR
		qualityFlags = ir.DocMeta.QualityFlags
		durationMS = ir.DocMeta.DurationMS
	}

	// 4. Optional embedding + RAG chunk index upsert + VFS observability update via SPI.
	if sf.SpaceID != "" {
		var embeddings [][]float32
		var embModel string
		var embDim int

		r.mu.RLock()
		embedder := r.embedder
		r.mu.RUnlock()

		if embedder != nil && len(chunks) > 0 {
			texts := make([]string, len(chunks))
			for i, ch := range chunks {
				if ch.HeadingPath != "" {
					texts[i] = ch.HeadingPath + "\n" + ch.Content
				} else {
					texts[i] = ch.Content
				}
			}
			vecs, embErr := embedder.Embed(ctx, texts)
			if embErr != nil {
				r.recordRefineryFailure(ctx, sf.ID, embErr)
				return nil, fmt.Errorf("refinery: embed chunks: %w", embErr)
			}
			if len(vecs) != len(chunks) {
				e := fmt.Errorf("refinery: embedder returned %d vectors for %d chunks", len(vecs), len(chunks))
				r.recordRefineryFailure(ctx, sf.ID, e)
				return nil, e
			}
			embeddings = vecs
			embModel = embedder.Model()
			embDim = embedder.Dim()
		}

		if err := r.IndexPolymorphicChunks(ctx, PolymorphicIndexInput{
			SpaceID:        sf.SpaceID,
			SourceProvider: SourceProviderVFS,
			SourceKind:     SourceKindFile,
			SourceURI:      sourceURI,
			SourceRev:      digest,
			RelPathHint:    sf.RelPath,
			Chunks:         chunks,
			Embeddings:     embeddings,
			EmbeddingModel: embModel,
			EmbeddingDim:   embDim,
		}); err != nil {
			r.recordRefineryFailure(ctx, sf.ID, err)
			return nil, err
		}

		if sf.ID != "" {
			if warnings == nil {
				warnings = []string{}
			}
			if err := vfs.UpdateVFSFileRefineryResult(ctx, sf.ID, contracts.VFSRefineryStatusUpdate{
				Tier:        tier,
				Status:      refStatus,
				Engine:      engineName,
				ProfileHash: profileHash,
				Warnings:    warnings,
				Meta: map[string]any{
					"page_count":    pageCount,
					"ocr_applied":   ocrApplied,
					"needs_ocr":     needsOCR,
					"quality_flags": qualityFlags,
					"duration_ms":   durationMS,
				},
				ChunksCount: len(chunks),
				CacheSHA256: digest,
			}); err != nil {
				return nil, err
			}
		}
	}

	res := &RefineResult{
		FileID:        sf.ID,
		SpaceID:       sf.SpaceID,
		SpaceSlug:     spaceSlug,
		RelPath:       sf.RelPath,
		SourceURI:     sourceURI,
		SHA256:        digest,
		CacheHit:      cacheHit,
		ParserName:    parserName,
		RefineryTier:  tier,
		ChunksIndexed: len(chunks),
		MirrorPath:    filepath.Join(r.dataDir, "refinery", filepath.FromSlash(mirrorRel)),
		MarkdownBytes: len(markdown),
	}

	detailed := &DetailedRefineResult{
		RefineResult:   res,
		Engine:         engineName,
		RefineryStatus: refStatus,
		ProfileHash:    profileHash,
		PageCount:      pageCount,
		OCRApplied:     ocrApplied,
		NeedsOCR:       needsOCR,
		Warnings:       warnings,
		Fallback:       fallback,
		FallbackReason: fallbackReason,
		Anchors:        anchors,
		IR:             ir,
	}

	if r.eventBus != nil {
		payload, _ := json.Marshal(detailed)
		_ = r.eventBus.Publish(ctx, drivers.Event{
			SpecVersion: drivers.CloudEventsSpecVersion,
			Type:        "vfs.file.refined",
			Source:      "/modules/refinery",
			SpaceID:     sf.SpaceID,
			SubjectURI:  sourceURI,
			Time:        time.Now().UTC(),
			Data:        payload,
		})
		_ = r.eventBus.Publish(ctx, drivers.Event{
			SpecVersion: drivers.CloudEventsSpecVersion,
			Type:        extsdk.EventRefineryArtifactReady,
			Source:      "/modules/refinery",
			SpaceID:     sf.SpaceID,
			SubjectURI:  sourceURI,
			Time:        time.Now().UTC(),
			Data:        payload,
		})
	}
	return detailed, nil
}

func (r *RefineryService) recordRefineryFailure(ctx context.Context, fileID string, err error) {
	if r == nil || fileID == "" || err == nil {
		return
	}
	vfs := r.resolveVFSBridge()
	if vfs == nil {
		return
	}
	_ = vfs.MarkVFSFileRefineryFailed(ctx, fileID, err.Error())
}

// GetRefinedFile loads refined Markdown, optional Canonical IR v1, and optional chunks for a file.
// format may be "markdown" (default), "ir", or "chunks".
func (r *RefineryService) GetRefinedFile(ctx context.Context, spaceSlug, relPath, format string) (*RefinedFileView, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	vfs := r.resolveVFSBridge()
	if vfs == nil {
		return nil, fmt.Errorf("%w: VFSRefineryBridge is required", ErrInvalidInput)
	}
	ref, err := vfs.LookupVFSFileRefineryMeta(ctx, spaceSlug, relPath)
	if err != nil {
		return nil, err
	}

	view := &RefinedFileView{
		RelPath:          ref.RelPath,
		RefineryStatus:   ref.RefineryStatus,
		RefineryTier:     ref.RefineryTier,
		RefineryEngine:   ref.RefineryEngine,
		RefineryError:    ref.RefineryError,
		RefineryWarnings: ref.RefineryWarnings,
		ChunksCount:      ref.ChunksCount,
	}
	if view.RefineryStatus == "" {
		view.RefineryStatus = RefineryStatusPending
	}
	if view.RefineryTier == "" {
		view.RefineryTier = RefineryTierMetaOnly
	}
	if view.RefineryWarnings == nil {
		view.RefineryWarnings = []string{}
	}
	if ref.RefineryMeta != nil {
		if pc, ok := ref.RefineryMeta["page_count"].(float64); ok {
			view.PageCount = int(pc)
		}
		if v, ok := ref.RefineryMeta["ocr_applied"].(bool); ok {
			view.OCRApplied = v
		}
		if v, ok := ref.RefineryMeta["needs_ocr"].(bool); ok {
			view.NeedsOCR = v
		}
	}

	fileID := ref.ID
	shaDigest := ref.SHA256
	profileHash := ref.RefineryProfileHash
	cleanPath := ref.RelPath

	// Read refined Markdown mirror.
	mirrorRel := path.Join(spaceSlug, cleanPath+".md")
	if mdBytes, readErr := r.refineryStore.Read(ctx, mirrorRel); readErr == nil {
		view.Markdown = string(mdBytes)
	}

	// Load Canonical IR v1 cache when available.
	var loadedIR *CanonicalIR
	if shaDigest != "" && profileHash != "" {
		irCacheRel := path.Join(".cache", shaDigest+"."+profileHash+".ir.json")
		if irBytes, readErr := r.refineryStore.Read(ctx, irCacheRel); readErr == nil && len(irBytes) > 0 {
			var parsed CanonicalIR
			if json.Unmarshal(irBytes, &parsed) == nil {
				loadedIR = &parsed
				if view.Markdown == "" {
					view.Markdown = parsed.RenderMarkdown()
				}
				if view.PageCount == 0 {
					view.PageCount = parsed.DocMeta.PageCount
				}
				view.OCRApplied = view.OCRApplied || parsed.DocMeta.OCRApplied
				view.NeedsOCR = view.NeedsOCR || parsed.DocMeta.NeedsOCR
			}
		}
	}

	normFmt := strings.ToLower(strings.TrimSpace(format))
	if normFmt == "ir" {
		if loadedIR == nil && view.Markdown != "" {
			loadedIR = BuildCanonicalIRFromMarkdown(view.Markdown, IRDocMeta{
				RelPath:     cleanPath,
				SHA256:      shaDigest,
				Tier:        view.RefineryTier,
				Engine:      view.RefineryEngine,
				ProfileHash: profileHash,
				PageCount:   view.PageCount,
				OCRApplied:  view.OCRApplied,
				NeedsOCR:    view.NeedsOCR,
				Warnings:    view.RefineryWarnings,
			})
		}
		view.IR = loadedIR
	}

	if normFmt == "chunks" {
		view.Chunks = []RefinedChunkView{}
		ci := r.resolveChunkIndex()
		if ci != nil && ref.SpaceID != "" && fileID != "" {
			sourceURI := BuildFileSourceURI(ref.SpaceSlug, fileID)
			if recs, qErr := ci.ListSourceChunks(ctx, ref.SpaceID, SourceProviderVFS, sourceURI); qErr == nil {
				for _, rec := range recs {
					am := rec.AnchorMeta
					if am == nil {
						am = map[string]any{}
					}
					view.Chunks = append(view.Chunks, RefinedChunkView{
						ChunkIndex:       rec.ChunkIndex,
						ParentChunkIndex: rec.ParentChunkIndex,
						BlockType:        rec.BlockType,
						HeadingPath:      rec.HeadingPath,
						Content:          rec.Content,
						AnchorMeta:       am,
					})
				}
			}
			if view.ChunksCount == 0 && len(view.Chunks) > 0 {
				view.ChunksCount = len(view.Chunks)
			}
		}
		if len(view.Chunks) == 0 && view.Markdown != "" {
			docChunks := ChunkMarkdown(view.Markdown, fileID, cleanPath, r.chunkMaxRunes)
			for _, ch := range docChunks {
				var am map[string]any
				if b, mErr := marshalChunkAnchorMeta(ch.AnchorMeta, ch.ExtraMeta); mErr == nil {
					_ = json.Unmarshal(b, &am)
				}
				view.Chunks = append(view.Chunks, RefinedChunkView{
					ChunkIndex:       ch.ChunkIndex,
					ParentChunkIndex: ch.ParentChunkIndex,
					BlockType:        ch.BlockType,
					HeadingPath:      ch.HeadingPath,
					Content:          ch.Content,
					AnchorMeta:       am,
				})
			}
			view.ChunksCount = len(view.Chunks)
		}
	}

	return view, nil
}

// GetRefineryStatus returns sidecar configuration/health and per-status file counts for a space.
func (r *RefineryService) GetRefineryStatus(ctx context.Context, spaceSlug string) (*RefinerySpaceStatus, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	vfs := r.resolveVFSBridge()
	if vfs == nil {
		return nil, fmt.Errorf("%w: VFSRefineryBridge is required", ErrInvalidInput)
	}
	_, resolvedSlug, counts, err := vfs.CountVFSRefineryStatuses(ctx, spaceSlug)
	if err != nil {
		return nil, err
	}

	configured, healthy := r.SidecarStatus(ctx)
	return &RefinerySpaceStatus{
		SpaceSlug:         resolvedSlug,
		SidecarConfigured: configured,
		SidecarHealthy:    healthy,
		Counts:            counts,
	}, nil
}

// IndexPolymorphicChunks delegates chunk replacement to the active ChunkIndexStore (when enabled)
// and triggers asynchronous EnsureHNSWIndex for any new (embedding_model, embedding_dim) pair.
// When RAG indexing is disabled, it validates inputs and returns nil cleanly (zero RAG SQL).
func (r *RefineryService) IndexPolymorphicChunks(ctx context.Context, in PolymorphicIndexInput) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if strings.TrimSpace(in.SpaceID) == "" || strings.TrimSpace(in.SourceURI) == "" {
		return fmt.Errorf("%w: space_id and source_uri are required", ErrInvalidInput)
	}
	provider := strings.TrimSpace(in.SourceProvider)
	if provider == "" {
		provider = SourceProviderVFS
	}
	kind := strings.TrimSpace(in.SourceKind)
	if kind == "" {
		kind = SourceKindFile
	}

	if len(in.Embeddings) > 0 {
		if len(in.Embeddings) != len(in.Chunks) {
			return fmt.Errorf("%w: embeddings length %d != chunks length %d", ErrInvalidInput, len(in.Embeddings), len(in.Chunks))
		}
		if err := db.ValidateEmbeddingModel(in.EmbeddingModel); err != nil {
			return err
		}
		if err := db.ValidateEmbeddingDim(in.EmbeddingDim); err != nil {
			return err
		}
	}

	ci := r.resolveChunkIndex()
	if ci == nil {
		return nil
	}

	records := make([]contracts.ChunkRecord, 0, len(in.Chunks))
	for i, ch := range in.Chunks {
		tokenSource := strings.TrimSpace(strings.Join([]string{ch.HeadingPath, in.RelPathHint, ch.Content}, " "))
		parts := db.SplitSearchQuery(tokenSource)

		anchorBytes, err := marshalChunkAnchorMeta(ch.AnchorMeta, ch.ExtraMeta)
		if err != nil {
			return fmt.Errorf("refinery: marshal anchor_meta: %w", err)
		}
		var anchorMap map[string]any
		_ = json.Unmarshal(anchorBytes, &anchorMap)

		parentIdx := ch.ParentChunkIndex
		if parentIdx == 0 && ch.ChunkIndex == 0 {
			parentIdx = -1
		}
		blockType := strings.TrimSpace(ch.BlockType)
		if blockType == "" {
			blockType = BlockTypeParagraph
		}

		rec := contracts.ChunkRecord{
			SpaceID:          in.SpaceID,
			SourceProvider:   provider,
			SourceKind:       kind,
			SourceURI:        in.SourceURI,
			SourceRev:        in.SourceRev,
			ChunkIndex:       ch.ChunkIndex,
			ParentChunkIndex: parentIdx,
			BlockType:        blockType,
			HeadingPath:      ch.HeadingPath,
			Content:          ch.Content,
			AnchorMeta:       anchorMap,
			SimpleTerms:      parts.SimpleTerms,
			EnglishTerms:     parts.EnglishTerms,
		}
		if len(in.Embeddings) > 0 && len(in.Embeddings[i]) > 0 {
			rec.Embedding = in.Embeddings[i]
			rec.EmbeddingModel = in.EmbeddingModel
			rec.EmbeddingDim = in.EmbeddingDim
		}
		records = append(records, rec)
	}

	if _, err := ci.ReplaceSourceChunks(ctx, in.SpaceID, provider, in.SourceURI, records); err != nil {
		return fmt.Errorf("refinery: index chunks: %w", err)
	}

	// Automatically trigger asynchronous HNSW partial index creation for any newly seen (model, dim) pair.
	if len(in.Embeddings) > 0 && in.EmbeddingModel != "" && in.EmbeddingDim > 0 {
		r.triggerAsyncHNSWIndex(in.EmbeddingModel, in.EmbeddingDim)
	}
	return nil
}

// HNSWIndexNameForModel returns a deterministic, SQL-safe partial HNSW index identifier
// for a (embeddingModel, embeddingDim) pair.
func HNSWIndexNameForModel(embeddingModel string, embeddingDim int) string {
	sum := sha256.Sum256([]byte(strings.ToLower(strings.TrimSpace(embeddingModel))))
	return fmt.Sprintf("idx_doc_chunks_hnsw_%s_%d", hex.EncodeToString(sum[:6]), embeddingDim)
}

func (r *RefineryService) triggerAsyncHNSWIndex(embeddingModel string, embeddingDim int) {
	if r == nil {
		return
	}
	ci := r.resolveChunkIndex()
	if ci == nil {
		return
	}
	key := fmt.Sprintf("%s:%d", embeddingModel, embeddingDim)
	if _, alreadyTriggered := r.ensuredHNSW.LoadOrStore(key, struct{}{}); alreadyTriggered {
		return
	}
	indexName := HNSWIndexNameForModel(embeddingModel, embeddingDim)
	admission := r.admission
	go func() {
		bgCtx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
		defer cancel()
		var leaseFn contracts.MemoryLeaseFunc
		if admission != nil {
			leaseFn = func(lCtx context.Context, _ int64) (func(), error) {
				lease, err := admission.Acquire(lCtx, memory.KindHNSW, 0)
				if err != nil {
					return nil, err
				}
				return lease.Release, nil
			}
		}
		if err := ci.EnsureHNSWIndex(bgCtx, indexName, embeddingModel, embeddingDim, leaseFn); err != nil {
			r.ensuredHNSW.Delete(key)
			slog.Warn("refinery: async EnsureHNSWIndex failed; will retry on next index",
				"index_name", indexName,
				"embedding_model", embeddingModel,
				"embedding_dim", embeddingDim,
				"error", err,
			)
		}
	}()
}

func normalizeRequestedTier(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "", "auto":
		return "auto"
	case "tier0", "tier0_builtin", "builtin", "fast":
		return RefineryTier0Builtin
	case "tier1", "tier1_sidecar", "sidecar", "docling", "full":
		return RefineryTier1Sidecar
	case "tier2", "tier2_vlm", "vlm":
		return RefineryTier2VLM
	default:
		return "auto"
	}
}

func (r *RefineryService) extractDocumentIR(ctx context.Context, req ParseRequest, reqTier, profileHash string) (
	ir *CanonicalIR,
	markdown string,
	parserName string,
	tier string,
	engine string,
	anchors []SourceAnchor,
	fallback bool,
	fallbackReason string,
	err error,
) {
	ext := strings.ToLower(path.Ext(req.RelPath))
	mimeBase := strings.ToLower(strings.TrimSpace(strings.Split(req.MimeType, ";")[0]))

	r.mu.RLock()
	extClient := r.externalClient
	parsers := append([]ExternalParser(nil), r.parsers...)
	r.mu.RUnlock()

	// 1. Tier 1 sidecar (Docling / MarkItDown / Kreuzberg) when configured & requested tier is not explicitly tier0_builtin.
	if reqTier != RefineryTier0Builtin && extClient != nil && extClient.Supports(ext, mimeBase) {
		extResp, extErr := extClient.Refine(ctx, req)
		if extErr == nil && extResp != nil && strings.TrimSpace(extResp.Markdown) != "" {
			eng := strings.TrimSpace(extResp.Engine)
			if eng == "" {
				eng = extClient.Engine()
			}
			md := strings.TrimSpace(extResp.Markdown)
			outIR := BuildCanonicalIRFromMarkdown(md, IRDocMeta{
				RelPath:     req.RelPath,
				MimeType:    req.MimeType,
				SHA256:      req.SHA256,
				Tier:        RefineryTier1Sidecar,
				Engine:      eng,
				ProfileHash: profileHash,
				PageCount:   extResp.PageCount,
				OCRApplied:  extResp.OCRApplied || req.ForceOCR,
			})
			return outIR, md, "external:" + eng, RefineryTier1Sidecar, eng, extResp.Anchors, false, "", nil
		}
		if extErr != nil {
			fallback = true
			fallbackReason = extErr.Error()
			slog.Warn("refinery: external refinery failed, falling back to builtin parser",
				"fallback", true,
				"engine", extClient.Engine(),
				"rel_path", req.RelPath,
				"error", extErr,
			)
		}
	}

	// 1b. Registered pluggable ExternalParsers (e.g., custom VLM/PDF/OCR parsers).
	if reqTier != RefineryTier0Builtin && len(parsers) > 0 {
		for _, p := range parsers {
			if p == nil || !p.Supports(ext, mimeBase) {
				continue
			}
			res, pErr := p.Parse(ctx, req)
			if pErr == nil && strings.TrimSpace(res.Markdown) != "" {
				eng := strings.TrimSpace(p.Name())
				if eng == "" {
					eng = "custom"
				}
				md := strings.TrimSpace(res.Markdown)
				outIR := BuildCanonicalIRFromMarkdown(md, IRDocMeta{
					RelPath:     req.RelPath,
					MimeType:    req.MimeType,
					SHA256:      req.SHA256,
					Tier:        RefineryTier1Sidecar,
					Engine:      eng,
					ProfileHash: profileHash,
				})
				return outIR, md, "external:" + eng, RefineryTier1Sidecar, eng, nil, false, "", nil
			}
			if pErr != nil {
				fallback = true
				fallbackReason = pErr.Error()
			}
		}
	}

	// 2. Tier 0 built-in pure-Go parsers (producing Canonical IR v1).
	builtIR, md, pName, pTier, parseErr := r.extractBuiltinIR(ctx, req, profileHash)
	if parseErr != nil {
		if fallback {
			metaSummary := buildMetaOnlyMarkdown(req)
			metaIR := BuildCanonicalIRFromMarkdown(metaSummary, IRDocMeta{
				RelPath:     req.RelPath,
				MimeType:    req.MimeType,
				SHA256:      req.SHA256,
				Tier:        RefineryTierMetaOnly,
				Engine:      "builtin:meta_only",
				ProfileHash: profileHash,
				Warnings:    []string{fallbackReason},
			})
			return metaIR, metaSummary, "fallback:builtin:meta_only", RefineryTierMetaOnly, "builtin:meta_only", nil, true, fallbackReason, nil
		}
		return nil, "", "", "", "", nil, false, "", parseErr
	}

	eng := pName
	if fallback {
		pName = "fallback:" + pName
	} else if extClient == nil && pName == "builtin:meta_only" {
		fallback = true
		fallbackReason = "external refinery not configured"
	} else if reqTier == RefineryTier2VLM {
		if builtIR != nil {
			builtIR.DocMeta.Warnings = appendUniqueString(builtIR.DocMeta.Warnings, "Tier 2 VLM parser not configured; fell back to Tier 0 built-in extraction")
		}
	}
	return builtIR, md, pName, pTier, eng, nil, fallback, fallbackReason, nil
}

func (r *RefineryService) extractBuiltinIR(ctx context.Context, req ParseRequest, profileHash string) (
	ir *CanonicalIR,
	markdown string,
	parserName string,
	tier string,
	err error,
) {
	ext := strings.ToLower(path.Ext(req.RelPath))
	mimeBase := strings.ToLower(strings.TrimSpace(strings.Split(req.MimeType, ";")[0]))

	// 1. Built-in Excel extractor (streaming Rows(), never GetRows()).
	if isExcelExtension(req.RelPath) {
		md, err := extractXLSXMarkdown(ctx, req.Data)
		if err != nil {
			return nil, "", "", "", err
		}
		outIR := BuildCanonicalIRFromMarkdown(md, IRDocMeta{
			RelPath:     req.RelPath,
			MimeType:    req.MimeType,
			SHA256:      req.SHA256,
			Tier:        RefineryTier0Builtin,
			Engine:      "builtin:xlsx",
			ProfileHash: profileHash,
		})
		return outIR, md, "builtin:xlsx", RefineryTier0Builtin, nil
	}

	// 2. Built-in DOCX extractor (pure Go archive/zip + encoding/xml + zip-bomb guard).
	if ext == ".docx" || mimeBase == "application/vnd.openxmlformats-officedocument.wordprocessingml.document" {
		outIR, err := extractDOCXIR(ctx, req, profileHash)
		if err != nil {
			return nil, "", "", "", err
		}
		md := outIR.RenderMarkdown()
		if md == "" {
			md = buildMetaOnlyMarkdown(req)
		}
		return outIR, md, "builtin:docx", RefineryTier0Builtin, nil
	}

	// 3. Built-in PPTX extractor (pure Go slides + speaker notes + zip-bomb guard).
	if ext == ".pptx" || mimeBase == "application/vnd.openxmlformats-officedocument.presentationml.presentation" {
		outIR, err := extractPPTXIR(ctx, req, profileHash)
		if err != nil {
			return nil, "", "", "", err
		}
		md := outIR.RenderMarkdown()
		if md == "" {
			md = buildMetaOnlyMarkdown(req)
		}
		return outIR, md, "builtin:pptx", RefineryTier0Builtin, nil
	}

	// 4. Built-in EML extractor (RFC 5322 email headers + multipart body).
	if ext == ".eml" || mimeBase == "message/rfc822" {
		outIR := extractEMLIR(req, profileHash)
		return outIR, outIR.RenderMarkdown(), "builtin:eml", RefineryTier0Builtin, nil
	}

	// 5. Built-in HTML extractor (strips scripts/styles, converts headings/lists/pre to Markdown).
	if ext == ".html" || ext == ".htm" || mimeBase == "text/html" {
		outIR := extractHTMLIR(req, profileHash)
		return outIR, outIR.RenderMarkdown(), "builtin:html", RefineryTier0Builtin, nil
	}

	// 6. Built-in digital PDF extractor + scanned-page detector (< 30 chars/page -> needs_ocr=true).
	if ext == ".pdf" || mimeBase == "application/pdf" {
		outIR, hasText, pdfErr := extractPDFIR(ctx, req, profileHash)
		if pdfErr != nil || !hasText {
			metaSummary := buildMetaOnlyMarkdown(req)
			metaIR := outIR
			if metaIR == nil {
				metaIR = BuildCanonicalIRFromMarkdown(metaSummary, IRDocMeta{
					RelPath:      req.RelPath,
					MimeType:     req.MimeType,
					SHA256:       req.SHA256,
					Tier:         RefineryTierMetaOnly,
					Engine:       "builtin:meta_only",
					ProfileHash:  profileHash,
					PageCount:    1,
					NeedsOCR:     true,
					QualityFlags: []string{"scanned_or_low_text_density"},
					Warnings:     []string{"PDF contains no extractable digital text; configure external Refinery/OCR sidecar for full extraction"},
				})
			} else {
				metaIR.DocMeta.Tier = RefineryTierMetaOnly
				metaIR.DocMeta.Engine = "builtin:meta_only"
				metaIR.DocMeta.NeedsOCR = true
				if len(metaIR.Blocks) == 0 {
					metaIR.Blocks = []IRBlock{{
						ID:       "b0001",
						Type:     BlockTypeParagraph,
						Markdown: metaSummary,
						Anchor:   AnchorMeta{RelPath: req.RelPath, Page: 1},
					}}
				}
			}
			return metaIR, metaSummary, "builtin:meta_only", RefineryTierMetaOnly, nil
		}
		return outIR, outIR.RenderMarkdown(), "builtin:pdf", RefineryTier0Builtin, nil
	}

	// 7. Built-in CSV/TSV extractor.
	if ext == ".csv" || ext == ".tsv" || mimeBase == "text/csv" || mimeBase == "text/tab-separated-values" {
		comma := ','
		if ext == ".tsv" || mimeBase == "text/tab-separated-values" {
			comma = '\t'
		}
		md, err := extractDelimitedMarkdown(req.RelPath, req.Data, comma)
		if err != nil {
			return nil, "", "", "", err
		}
		outIR := BuildCanonicalIRFromMarkdown(md, IRDocMeta{
			RelPath:     req.RelPath,
			MimeType:    req.MimeType,
			SHA256:      req.SHA256,
			Tier:        RefineryTier0Builtin,
			Engine:      "builtin:csv",
			ProfileHash: profileHash,
		})
		return outIR, md, "builtin:csv", RefineryTier0Builtin, nil
	}

	// 8. Built-in JSON extractor.
	if ext == ".json" || mimeBase == "application/json" {
		md := extractJSONMarkdown(req.RelPath, req.Data)
		outIR := BuildCanonicalIRFromMarkdown(md, IRDocMeta{
			RelPath:     req.RelPath,
			MimeType:    req.MimeType,
			SHA256:      req.SHA256,
			Tier:        RefineryTier0Builtin,
			Engine:      "builtin:json",
			ProfileHash: profileHash,
		})
		return outIR, md, "builtin:json", RefineryTier0Builtin, nil
	}

	// 9. Built-in plain text / Markdown / source code pass-through.
	if isPlainTextFormat(ext, mimeBase) {
		md := strings.TrimSpace(string(req.Data))
		outIR := BuildCanonicalIRFromMarkdown(md, IRDocMeta{
			RelPath:     req.RelPath,
			MimeType:    req.MimeType,
			SHA256:      req.SHA256,
			Tier:        RefineryTier0Builtin,
			Engine:      "builtin:text",
			ProfileHash: profileHash,
		})
		return outIR, md, "builtin:text", RefineryTier0Builtin, nil
	}

	// 10. External pluggable parsers (e.g., custom VLM / Docling / OCR).
	r.mu.RLock()
	parsers := append([]ExternalParser(nil), r.parsers...)
	r.mu.RUnlock()
	for _, p := range parsers {
		if p != nil && p.Supports(ext, mimeBase) {
			res, err := p.Parse(ctx, req)
			if err != nil {
				return nil, "", "", "", fmt.Errorf("refinery: external parser %s failed: %w", p.Name(), err)
			}
			md := strings.TrimSpace(res.Markdown)
			outIR := BuildCanonicalIRFromMarkdown(md, IRDocMeta{
				RelPath:     req.RelPath,
				MimeType:    req.MimeType,
				SHA256:      req.SHA256,
				Tier:        RefineryTier1Sidecar,
				Engine:      p.Name(),
				ProfileHash: profileHash,
			})
			return outIR, md, "external:" + p.Name(), RefineryTier1Sidecar, nil
		}
	}

	// 11. UTF-8 fallback or zero-cost meta_only fallback for binary files.
	if utf8.Valid(req.Data) && !bytes.ContainsRune(req.Data, '\x00') && len(req.Data) > 0 {
		md := strings.TrimSpace(string(req.Data))
		outIR := BuildCanonicalIRFromMarkdown(md, IRDocMeta{
			RelPath:     req.RelPath,
			MimeType:    req.MimeType,
			SHA256:      req.SHA256,
			Tier:        RefineryTier0Builtin,
			Engine:      "builtin:utf8",
			ProfileHash: profileHash,
		})
		return outIR, md, "builtin:utf8", RefineryTier0Builtin, nil
	}

	metaSummary := buildMetaOnlyMarkdown(req)
	metaIR := BuildCanonicalIRFromMarkdown(metaSummary, IRDocMeta{
		RelPath:     req.RelPath,
		MimeType:    req.MimeType,
		SHA256:      req.SHA256,
		Tier:        RefineryTierMetaOnly,
		Engine:      "builtin:meta_only",
		ProfileHash: profileHash,
	})
	return metaIR, metaSummary, "builtin:meta_only", RefineryTierMetaOnly, nil
}

func buildMetaOnlyMarkdown(req ParseRequest) string {
	return fmt.Sprintf("# %s\n\n- Path: `%s`\n- MIME: `%s`\n- Size: %d bytes\n- SHA256: `%s`\n",
		path.Base(req.RelPath), req.RelPath, req.MimeType, len(req.Data), req.SHA256)
}

func appendUniqueString(list []string, item string) []string {
	item = strings.TrimSpace(item)
	if item == "" {
		return list
	}
	for _, existing := range list {
		if existing == item {
			return list
		}
	}
	return append(list, item)
}

func extractXLSXMarkdown(ctx context.Context, data []byte) (string, error) {
	wb, err := excelize.OpenReader(bytes.NewReader(data), excelize.Options{
		UnzipSizeLimit:    ExcelUnzipSizeLimit,
		UnzipXMLSizeLimit: ExcelUnzipXMLSizeLimit,
		RawCellValue:      true,
	})
	if err != nil {
		return "", fmt.Errorf("refinery: open xlsx: %w", err)
	}
	defer wb.Close()

	var sb strings.Builder
	for _, sheet := range wb.GetSheetList() {
		if err := ctx.Err(); err != nil {
			return "", err
		}
		rowsIter, err := wb.Rows(sheet)
		if err != nil {
			return "", fmt.Errorf("refinery: stream sheet %s: %w", sheet, err)
		}

		fmt.Fprintf(&sb, "## %s\n", sheet)
		fmt.Fprintf(&sb, "<!-- anchor: sheet=%q -->\n\n", sheet)

		rowCount := 0
		var headerLen int
		for rowsIter.Next() {
			if rowCount >= maxExcelRefineryRows {
				fmt.Fprintf(&sb, "\n*(truncated after %d rows)*\n", maxExcelRefineryRows)
				break
			}
			cols, colErr := rowsIter.Columns(excelize.Options{RawCellValue: true})
			if colErr != nil {
				_ = rowsIter.Close()
				return "", fmt.Errorf("refinery: read sheet %s row %d: %w", sheet, rowCount, colErr)
			}
			if len(cols) > maxExcelRefineryCols {
				cols = cols[:maxExcelRefineryCols]
			}
			if len(cols) == 0 {
				continue
			}
			if rowCount == 0 {
				headerLen = len(cols)
				writeMarkdownTableRow(&sb, cols, headerLen)
				writeMarkdownTableSeparator(&sb, headerLen)
			} else {
				width := headerLen
				if len(cols) > width {
					width = len(cols)
				}
				writeMarkdownTableRow(&sb, cols, width)
			}
			rowCount++
		}
		iterErr := rowsIter.Error()
		_ = rowsIter.Close()
		if iterErr != nil {
			return "", fmt.Errorf("refinery: iterate sheet %s: %w", sheet, iterErr)
		}
		sb.WriteString("\n")
	}

	return strings.TrimSpace(sb.String()), nil
}

func extractDelimitedMarkdown(relPath string, data []byte, comma rune) (string, error) {
	reader := csv.NewReader(bytes.NewReader(data))
	reader.Comma = comma
	reader.FieldsPerRecord = -1
	reader.ReuseRecord = true

	base := path.Base(relPath)
	var sb strings.Builder
	sb.Grow(len(data) + len(data)/3 + len(base) + 64)
	sb.WriteString("# ")
	sb.WriteString(base)
	sb.WriteString("\n\n")

	rowCount := 0
	headerLen := 0
	for {
		record, err := reader.Read()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return strings.TrimSpace(string(data)), nil
		}
		if rowCount >= maxExcelRefineryRows {
			fmt.Fprintf(&sb, "\n*(truncated after %d rows)*\n", maxExcelRefineryRows)
			break
		}
		if len(record) == 0 {
			continue
		}
		if rowCount == 0 {
			headerLen = len(record)
			writeMarkdownTableRow(&sb, record, headerLen)
			writeMarkdownTableSeparator(&sb, headerLen)
		} else {
			width := headerLen
			if len(record) > width {
				width = len(record)
			}
			writeMarkdownTableRow(&sb, record, width)
		}
		rowCount++
	}
	return strings.TrimSpace(sb.String()), nil
}

func extractJSONMarkdown(relPath string, data []byte) string {
	base := path.Base(relPath)
	var buf bytes.Buffer
	buf.Grow(len(data)*2 + len(base) + 32)
	buf.WriteString("# ")
	buf.WriteString(base)
	buf.WriteString("\n\n```json\n")
	prefixLen := buf.Len()
	if err := json.Indent(&buf, data, "", "  "); err != nil {
		buf.Truncate(prefixLen)
		buf.Write(bytes.TrimSpace(data))
	}
	buf.WriteString("\n```")
	return buf.String()
}

func writeMarkdownTableSeparator(sb *strings.Builder, width int) {
	sb.WriteByte('|')
	for i := 0; i < width; i++ {
		sb.WriteString(" --- |")
	}
	sb.WriteByte('\n')
}

func writeMarkdownTableRow(sb *strings.Builder, cells []string, width int) {
	sb.WriteByte('|')
	for i := 0; i < width; i++ {
		sb.WriteByte(' ')
		if i < len(cells) {
			val := strings.TrimSpace(cells[i])
			if strings.IndexByte(val, '|') < 0 && strings.IndexByte(val, '\n') < 0 {
				sb.WriteString(val)
			} else {
				start := 0
				for j := 0; j < len(val); j++ {
					switch val[j] {
					case '|':
						sb.WriteString(val[start:j])
						sb.WriteString(`\|`)
						start = j + 1
					case '\n':
						sb.WriteString(val[start:j])
						sb.WriteByte(' ')
						start = j + 1
					}
				}
				if start < len(val) {
					sb.WriteString(val[start:])
				}
			}
		}
		sb.WriteString(" |")
	}
	sb.WriteByte('\n')
}

func isPlainTextFormat(ext, mimeBase string) bool {
	if strings.HasPrefix(mimeBase, "text/") && mimeBase != "text/csv" && mimeBase != "text/tab-separated-values" && mimeBase != "text/html" {
		return true
	}
	switch ext {
	case ".md", ".markdown", ".txt", ".log", ".yaml", ".yml", ".toml", ".ini", ".cfg",
		".sql", ".go", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".rs",
		".java", ".kt", ".c", ".h", ".cpp", ".hpp", ".sh", ".bash", ".zsh", ".css", ".scss",
		".xml", ".svg":
		return true
	default:
		return false
	}
}

var (
	anchorCommentRe = regexp.MustCompile(`<!--\s*anchor:\s*(.+?)\s*-->`)
)

// ChunkMarkdown performs structure-aware Markdown chunking via Canonical IR v1:
// tracks heading_path, provenance anchors, protects fenced code blocks from mid-fence splits,
// repeats Markdown table header + separator rows on split tables, and populates parent_chunk_index + block_type.
func ChunkMarkdown(markdown, fileID, relPath string, maxRunes int) []DocumentChunk {
	if maxRunes <= 0 {
		maxRunes = defaultChunkMaxRunes
	}
	ir := BuildCanonicalIRFromMarkdown(markdown, IRDocMeta{RelPath: relPath})
	return ChunkCanonicalIR(ir, fileID, relPath, maxRunes)
}

func parseMarkdownHeading(line string) (level int, title string, ok bool) {
	if len(line) < 3 || line[0] != '#' {
		return 0, "", false
	}
	i := 0
	for i < len(line) && i < 6 && line[i] == '#' {
		i++
	}
	if i == 0 || i >= len(line) || line[i] != ' ' {
		return 0, "", false
	}
	title = strings.TrimSpace(line[i+1:])
	if title == "" {
		return 0, "", false
	}
	return i, title, true
}

func isWordByte(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || (b >= '0' && b <= '9') || b == '_'
}

func parseAnchorComment(body string, base AnchorMeta) AnchorMeta {
	out := base
	n := len(body)
	for i := 0; i < n; {
		for i < n && (body[i] == ' ' || body[i] == '\t' || body[i] == ',' || body[i] == ';') {
			i++
		}
		if i >= n {
			break
		}
		keyStart := i
		for i < n && body[i] != '=' && body[i] != ' ' && body[i] != '\t' && body[i] != ',' && body[i] != ';' {
			i++
		}
		if i >= n || body[i] != '=' {
			for i < n && body[i] != ' ' && body[i] != '\t' && body[i] != ',' && body[i] != ';' {
				i++
			}
			continue
		}
		key := body[keyStart:i]
		wordOK := keyStart == 0 || !isWordByte(body[keyStart-1])
		i++ // skip '='
		if i >= n {
			break
		}

		switch key {
		case "sheet":
			if body[i] == '"' {
				i++
				valStart := i
				for i < n && body[i] != '"' {
					i++
				}
				if i < n && i > valStart {
					out.Sheet = body[valStart:i]
					i++
				}
			} else {
				valStart := i
				for i < n && body[i] != ' ' && body[i] != '\t' && body[i] != ',' && body[i] != ';' {
					i++
				}
				if i > valStart {
					out.Sheet = strings.Trim(body[valStart:i], `"'`)
				}
			}
		case "page":
			valStart := i
			for i < n && body[i] >= '0' && body[i] <= '9' {
				i++
			}
			if wordOK && i > valStart {
				if v, err := strconv.Atoi(body[valStart:i]); err == nil {
					out.Page = v
				}
			}
		case "slide":
			valStart := i
			for i < n && body[i] >= '0' && body[i] <= '9' {
				i++
			}
			if wordOK && i > valStart {
				if v, err := strconv.Atoi(body[valStart:i]); err == nil {
					out.Slide = v
				}
			}
		case "t":
			valStart := i
			for i < n && ((body[i] >= '0' && body[i] <= '9') || body[i] == ':') {
				i++
			}
			if wordOK && i > valStart {
				out.Time = body[valStart:i]
			}
		case "bbox":
			if body[i] == '[' {
				i++
				valStart := i
				for i < n && body[i] != ']' {
					i++
				}
				if i < n {
					inner := body[valStart:i]
					i++
					bbox := make([]float64, 0, 4)
					for len(inner) > 0 {
						var part string
						if commaIdx := strings.IndexByte(inner, ','); commaIdx >= 0 {
							part = inner[:commaIdx]
							inner = inner[commaIdx+1:]
						} else {
							part = inner
							inner = ""
						}
						if f, err := strconv.ParseFloat(strings.TrimSpace(part), 64); err == nil && !math.IsNaN(f) && !math.IsInf(f, 0) {
							bbox = append(bbox, f)
						}
					}
					if len(bbox) > 0 {
						out.BBox = bbox
					}
				}
			}
		default:
			for i < n && body[i] != ' ' && body[i] != '\t' && body[i] != ',' && body[i] != ';' {
				i++
			}
		}
	}
	return out
}

func splitOversizedBlock(block string, maxRunes int) []string {
	var out []string
	var buf strings.Builder
	bufRunes := 0

	flush := func() {
		if buf.Len() > 0 {
			out = append(out, strings.TrimSpace(buf.String()))
			buf.Reset()
			bufRunes = 0
		}
	}

	rem := block
	for {
		var line string
		var more bool
		if nl := strings.IndexByte(rem, '\n'); nl >= 0 {
			line = rem[:nl]
			rem = rem[nl+1:]
			more = true
		} else {
			line = rem
			rem = ""
		}

		lRunes := utf8.RuneCountInString(line)
		if lRunes > maxRunes {
			flush()
			start := 0
			for start < len(line) {
				pos := start
				cnt := 0
				for pos < len(line) && cnt < maxRunes {
					if line[pos] < utf8.RuneSelf {
						pos++
					} else {
						_, sz := utf8.DecodeRuneInString(line[pos:])
						pos += sz
					}
					cnt++
				}
				out = append(out, line[start:pos])
				start = pos
			}
		} else {
			if bufRunes > 0 && bufRunes+1+lRunes > maxRunes {
				flush()
			}
			if buf.Len() > 0 {
				buf.WriteByte('\n')
				bufRunes++
			}
			buf.WriteString(line)
			bufRunes += lRunes
		}
		if !more {
			break
		}
	}
	flush()
	return out
}

func anchorsEqual(a, b AnchorMeta) bool {
	if a.FileID != b.FileID || a.RelPath != b.RelPath || a.Page != b.Page ||
		a.Sheet != b.Sheet || a.Slide != b.Slide || a.Time != b.Time {
		return false
	}
	if len(a.BBox) != len(b.BBox) {
		return false
	}
	for i := range a.BBox {
		if a.BBox[i] != b.BBox[i] {
			return false
		}
	}
	return true
}

func formatVectorLiteral(vec []float32) (string, error) {
	if len(vec) == 0 {
		return "", fmt.Errorf("%w: empty vector", ErrInvalidInput)
	}
	var sb strings.Builder
	sb.Grow(len(vec)*10 + 2)
	sb.WriteByte('[')
	var numBuf [32]byte
	for i, v := range vec {
		if math.IsNaN(float64(v)) || math.IsInf(float64(v), 0) {
			return "", fmt.Errorf("%w: non-finite vector component at index %d", ErrInvalidInput, i)
		}
		if i > 0 {
			sb.WriteByte(',')
		}
		sb.Write(strconv.AppendFloat(numBuf[:0], float64(v), 'g', -1, 32))
	}
	sb.WriteByte(']')
	return sb.String(), nil
}
