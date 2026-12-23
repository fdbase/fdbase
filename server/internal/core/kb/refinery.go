package kb

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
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
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/xuri/excelize/v2"

	"github.com/realchendahuang/fdbase/server/internal/platform/db"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/internal/platform/memory"
)

const (
	defaultChunkMaxRunes = 1500
	maxExcelRefineryRows = 5000
	maxExcelRefineryCols = 100
)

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
type RefineryConfig struct {
	DataDir         string
	Pool            *pgxpool.Pool
	VFS             *VFSService
	Admission       *memory.Admission
	EventBus        drivers.EventBus
	ExternalParsers []ExternalParser
	ExternalClient  *ExternalRefineryClient
	Embedder        Embedder
	ChunkMaxRunes   int
}

// RefineOptions controls tier selection, cache bypassing, OCR, and job tracking.
type RefineOptions struct {
	Tier  string // "" | "auto" | "tier0_builtin" | "tier1_sidecar" | "tier2_vlm"
	Force bool   // bypass profile-keyed IR cache
	OCR   bool   // request OCR when sidecar supports it
	JobID string // optional background job identifier persisted to space_files.last_job_id
}

// DocumentChunk represents one chunk prepared for polymorphic storage in document_chunks.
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
type RefineryStatusCounts struct {
	Pending int `json:"pending"`
	Queued  int `json:"queued"`
	Parsing int `json:"parsing"`
	Indexed int `json:"indexed"`
	Partial int `json:"partial"`
	Failed  int `json:"failed"`
}

// RefinerySpaceStatus is the response payload for GET /api/v1/spaces/{slug}/refinery/status.
type RefinerySpaceStatus struct {
	SpaceSlug         string               `json:"space_slug"`
	SidecarConfigured bool                 `json:"sidecar_configured"`
	SidecarHealthy    bool                 `json:"sidecar_healthy"`
	Counts            RefineryStatusCounts `json:"counts"`
}

// PolymorphicIndexInput allows indexing chunks from any source_provider/source_kind
// into the pure polymorphic document_chunks table.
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
// with provenance anchors, automatic async HNSW index provisioning, and indexing into PG17.
type RefineryService struct {
	dataDir       string
	pool          *pgxpool.Pool
	vfs           *VFSService
	admission     *memory.Admission
	eventBus      drivers.EventBus
	refineryStore *drivers.LocalRootStorage
	chunkMaxRunes int

	mu             sync.RWMutex
	parsers        []ExternalParser
	externalClient *ExternalRefineryClient
	embedder       Embedder

	ensuredHNSW sync.Map // "<model>:<dim>" -> struct{}
}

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
		return nil, fmt.Errorf("kb: resolve refinery dataDir: %w", err)
	}

	refineryDir := filepath.Join(absDataDir, "refinery")
	st, err := drivers.NewLocalRootStorage(refineryDir)
	if err != nil {
		return nil, fmt.Errorf("kb: open refinery storage: %w", err)
	}

	maxRunes := cfg.ChunkMaxRunes
	if maxRunes <= 0 {
		maxRunes = defaultChunkMaxRunes
	}

	parsers := make([]ExternalParser, len(cfg.ExternalParsers))
	copy(parsers, cfg.ExternalParsers)

	return &RefineryService{
		dataDir:        absDataDir,
		pool:           cfg.Pool,
		vfs:            cfg.VFS,
		admission:      cfg.Admission,
		eventBus:       cfg.EventBus,
		refineryStore:  st,
		chunkMaxRunes:  maxRunes,
		parsers:        parsers,
		externalClient: cfg.ExternalClient,
		embedder:       cfg.Embedder,
	}, nil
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

// MarkFileQueued marks a file as queued for asynchronous refinement and records its job_id.
func (r *RefineryService) MarkFileQueued(ctx context.Context, spaceSlug, relPath, jobID string) error {
	if r == nil || r.vfs == nil {
		return nil
	}
	cleanPath, err := sanitizeRelPath(relPath, false)
	if err != nil {
		return err
	}
	space, err := r.vfs.lookupSpace(ctx, spaceSlug)
	if err != nil {
		return err
	}
	_, err = r.pool.Exec(ctx, `
		UPDATE space_files
		SET refinery_status = 'queued',
		    refinery_error = '',
		    last_job_id = CASE WHEN $3 <> '' THEN $3 ELSE last_job_id END,
		    updated_at = now()
		WHERE space_id = $1::uuid AND rel_path = $2 AND deleted_at IS NULL
	`, space.ID, cleanPath, strings.TrimSpace(jobID))
	return err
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
// structure-aware chunking, automatic async HNSW index provisioning, and PG17 status updates.
func (r *RefineryService) RefineFileWithOptions(ctx context.Context, spaceSlug, relPath string, opts RefineOptions) (*DetailedRefineResult, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if r.vfs == nil {
		return nil, fmt.Errorf("%w: VFSService is required for RefineFile", ErrInvalidInput)
	}

	raw, sf, err := r.vfs.ReadFile(ctx, spaceSlug, relPath)
	if err != nil {
		return nil, err
	}

	// Mark file as parsing in PG before running heavy extractors.
	if sf.ID != "" {
		_, _ = r.pool.Exec(ctx, `
			UPDATE space_files
			SET refinery_status = 'parsing',
			    refinery_error = '',
			    last_job_id = CASE WHEN $2 <> '' THEN $2 ELSE last_job_id END,
			    updated_at = now()
			WHERE id = $1::uuid
		`, sf.ID, strings.TrimSpace(opts.JobID))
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
		if irBytes, readErr := r.refineryStore.Read(ctx, irCacheRel); readErr == nil && len(irBytes) > 0 {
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
				return nil, fmt.Errorf("kb: write refinery cache %s: %w", cacheRel, err)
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
		}
	}

	if err := r.refineryStore.WriteAtomic(ctx, mirrorRel, []byte(markdown), 0o644); err != nil {
		r.recordRefineryFailure(ctx, sf.ID, err)
		return nil, fmt.Errorf("kb: write refinery mirror %s: %w", mirrorRel, err)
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

	// 4. Optional embedding + atomic PG17 document_chunks upsert + space_files observability update.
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
				return nil, fmt.Errorf("kb: embed chunks: %w", embErr)
			}
			if len(vecs) != len(chunks) {
				e := fmt.Errorf("kb: embedder returned %d vectors for %d chunks", len(vecs), len(chunks))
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
			warningsJSON, _ := json.Marshal(warnings)
			metaJSON, _ := json.Marshal(map[string]any{
				"page_count":    pageCount,
				"ocr_applied":   ocrApplied,
				"needs_ocr":     needsOCR,
				"quality_flags": qualityFlags,
				"duration_ms":   durationMS,
			})
			if _, err := r.pool.Exec(ctx, `
				UPDATE space_files
				SET refinery_tier = $2,
				    refinery_status = $3,
				    refinery_engine = $4,
				    refinery_profile_hash = $5,
				    refinery_error = '',
				    refinery_warnings = $6::jsonb,
				    refinery_meta = $7::jsonb,
				    chunks_count = $8,
				    refinery_cache_sha256 = $9,
				    refined_at = now(),
				    updated_at = now()
				WHERE id = $1::uuid
			`, sf.ID, tier, refStatus, engineName, profileHash, string(warningsJSON), string(metaJSON), len(chunks), digest); err != nil {
				return nil, fmt.Errorf("kb: update space_files refinery status: %w", err)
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
			Type:       "vfs.file.refined",
			Source:     "/core/kb/refinery",
			SpaceID:    sf.SpaceID,
			SubjectURI: sourceURI,
			Data:       payload,
		})
	}
	return detailed, nil
}

func (r *RefineryService) recordRefineryFailure(ctx context.Context, fileID string, err error) {
	if r == nil || fileID == "" || err == nil {
		return
	}
	msg := strings.TrimSpace(err.Error())
	if len(msg) > 2000 {
		msg = msg[:2000]
	}
	_, _ = r.pool.Exec(ctx, `
		UPDATE space_files
		SET refinery_status = 'failed',
		    refinery_error = $2,
		    updated_at = now()
		WHERE id = $1::uuid
	`, fileID, msg)
}

// GetRefinedFile loads refined Markdown, optional Canonical IR v1, and optional chunks for a file.
// format may be "markdown" (default), "ir", or "chunks".
func (r *RefineryService) GetRefinedFile(ctx context.Context, spaceSlug, relPath, format string) (*RefinedFileView, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if r.vfs == nil {
		return nil, fmt.Errorf("%w: VFSService is required", ErrInvalidInput)
	}
	cleanPath, err := sanitizeRelPath(relPath, false)
	if err != nil {
		return nil, err
	}
	space, err := r.vfs.lookupSpace(ctx, spaceSlug)
	if err != nil {
		return nil, err
	}

	view := &RefinedFileView{
		RelPath:          cleanPath,
		RefineryStatus:   RefineryStatusPending,
		RefineryTier:     RefineryTierMetaOnly,
		RefineryWarnings: []string{},
	}

	var fileID, shaDigest, profileHash string
	if space.ID != "" {
		var warningsRaw, metaRaw []byte
		err := r.pool.QueryRow(ctx, `
			SELECT id::text, COALESCE(sha256, ''), refinery_status, refinery_tier,
			       COALESCE(refinery_engine, ''), COALESCE(refinery_profile_hash, ''),
			       COALESCE(refinery_error, ''), COALESCE(refinery_warnings, '[]'::jsonb),
			       COALESCE(refinery_meta, '{}'::jsonb), chunks_count
			FROM space_files
			WHERE space_id = $1::uuid AND rel_path = $2 AND deleted_at IS NULL
			LIMIT 1
		`, space.ID, cleanPath).Scan(
			&fileID, &shaDigest, &view.RefineryStatus, &view.RefineryTier,
			&view.RefineryEngine, &profileHash, &view.RefineryError,
			&warningsRaw, &metaRaw, &view.ChunksCount,
		)
		if err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				// Check if file exists on disk as fallback.
				if _, _, rErr := r.vfs.ReadFile(ctx, spaceSlug, cleanPath); rErr != nil {
					return nil, rErr
				}
			} else {
				return nil, fmt.Errorf("kb: query refined file metadata: %w", err)
			}
		} else {
			if len(warningsRaw) > 0 {
				var w []string
				if json.Unmarshal(warningsRaw, &w) == nil && w != nil {
					view.RefineryWarnings = w
				}
			}
			if len(metaRaw) > 0 {
				var m map[string]any
				if json.Unmarshal(metaRaw, &m) == nil {
					if pc, ok := m["page_count"].(float64); ok {
						view.PageCount = int(pc)
					}
					if v, ok := m["ocr_applied"].(bool); ok {
						view.OCRApplied = v
					}
					if v, ok := m["needs_ocr"].(bool); ok {
						view.NeedsOCR = v
					}
				}
			}
		}
	}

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
		if space.ID != "" && fileID != "" {
			sourceURI := BuildFileSourceURI(space.Slug, fileID)
			rows, qErr := r.pool.Query(ctx, `
				SELECT chunk_index, parent_chunk_index, block_type, heading_path, content, anchor_meta
				FROM document_chunks
				WHERE space_id = $1::uuid AND source_provider = $2 AND source_uri = $3
				ORDER BY chunk_index ASC
			`, space.ID, SourceProviderVFS, sourceURI)
			if qErr == nil {
				defer rows.Close()
				for rows.Next() {
					var ch RefinedChunkView
					var anchorRaw []byte
					if rows.Scan(&ch.ChunkIndex, &ch.ParentChunkIndex, &ch.BlockType, &ch.HeadingPath, &ch.Content, &anchorRaw) == nil {
						am := map[string]any{}
						if len(anchorRaw) > 0 {
							_ = json.Unmarshal(anchorRaw, &am)
						}
						ch.AnchorMeta = am
						view.Chunks = append(view.Chunks, ch)
					}
				}
			}
			if view.ChunksCount == 0 && len(view.Chunks) > 0 {
				view.ChunksCount = len(view.Chunks)
			}
		} else if view.Markdown != "" {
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
	if r.vfs == nil {
		return nil, fmt.Errorf("%w: VFSService is required", ErrInvalidInput)
	}
	space, err := r.vfs.lookupSpace(ctx, spaceSlug)
	if err != nil {
		return nil, err
	}

	r.mu.RLock()
	extClient := r.externalClient
	r.mu.RUnlock()

	st := &RefinerySpaceStatus{
		SpaceSlug:         space.Slug,
		SidecarConfigured: extClient != nil,
		SidecarHealthy:    extClient != nil && extClient.HealthCheck(ctx),
	}

	if space.ID != "" {
		rows, err := r.pool.Query(ctx, `
			SELECT refinery_status, COUNT(*)::int
			FROM space_files
			WHERE space_id = $1::uuid AND deleted_at IS NULL
			GROUP BY refinery_status
		`, space.ID)
		if err != nil {
			return nil, fmt.Errorf("kb: query refinery status counts: %w", err)
		}
		defer rows.Close()
		for rows.Next() {
			var status string
			var cnt int
			if err := rows.Scan(&status, &cnt); err != nil {
				return nil, err
			}
			switch status {
			case RefineryStatusPending:
				st.Counts.Pending += cnt
			case RefineryStatusQueued:
				st.Counts.Queued += cnt
			case RefineryStatusParsing:
				st.Counts.Parsing += cnt
			case RefineryStatusIndexed, "ready", "done":
				st.Counts.Indexed += cnt
			case RefineryStatusPartial:
				st.Counts.Partial += cnt
			case RefineryStatusFailed:
				st.Counts.Failed += cnt
			default:
				st.Counts.Pending += cnt
			}
		}
	}

	return st, nil
}

// IndexPolymorphicChunks atomically replaces all chunks for (space_id, source_provider, source_uri)
// in document_chunks, records parent_chunk_index & block_type, computes dual-track tsvector,
// and triggers automatic asynchronous EnsureHNSWIndex for any new (embedding_model, embedding_dim) pair.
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

	// Deduplicate by chunk_index (preserving last occurrence) and prepare columnar UNNEST slices
	// so 200+ chunks are inserted in a single batched SQL statement instead of N serial RTTs.
	type preparedChunk struct {
		chunkIndex       int
		parentChunkIndex int
		blockType        string
		headingPath      string
		content          string
		anchorJSON       string
		embLit           string
		embDim           int
		hasEmb           bool
		simpleTerms      string
		englishTerms     string
	}
	prepared := make([]preparedChunk, 0, len(in.Chunks))
	idxByChunkIndex := make(map[int]int, len(in.Chunks))
	hasAnyEmbedding := false

	for i, ch := range in.Chunks {
		tokenSource := strings.TrimSpace(strings.Join([]string{ch.HeadingPath, in.RelPathHint, ch.Content}, " "))
		parts := db.SplitSearchQuery(tokenSource)

		anchorJSON, err := marshalChunkAnchorMeta(ch.AnchorMeta, ch.ExtraMeta)
		if err != nil {
			return fmt.Errorf("kb: marshal anchor_meta: %w", err)
		}

		var embLit string
		var embDim int
		var hasEmb bool
		if len(in.Embeddings) > 0 && len(in.Embeddings[i]) > 0 {
			vecLit, err := formatVectorLiteral(in.Embeddings[i])
			if err != nil {
				return fmt.Errorf("kb: format chunk %d embedding: %w", i, err)
			}
			embLit = vecLit
			embDim = in.EmbeddingDim
			hasEmb = true
			hasAnyEmbedding = true
		}

		parentIdx := ch.ParentChunkIndex
		if parentIdx == 0 && ch.ChunkIndex == 0 {
			parentIdx = -1
		}
		blockType := strings.TrimSpace(ch.BlockType)
		if blockType == "" {
			blockType = BlockTypeParagraph
		}

		pc := preparedChunk{
			chunkIndex:       ch.ChunkIndex,
			parentChunkIndex: parentIdx,
			blockType:        blockType,
			headingPath:      ch.HeadingPath,
			content:          ch.Content,
			anchorJSON:       string(anchorJSON),
			embLit:           embLit,
			embDim:           embDim,
			hasEmb:           hasEmb,
			simpleTerms:      parts.SimpleTerms,
			englishTerms:     parts.EnglishTerms,
		}
		if prevIdx, exists := idxByChunkIndex[ch.ChunkIndex]; exists {
			prepared[prevIdx] = pc
		} else {
			idxByChunkIndex[ch.ChunkIndex] = len(prepared)
			prepared = append(prepared, pc)
		}
	}

	tx, err := r.pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("kb: begin chunk index tx: %w", err)
	}
	defer tx.Rollback(ctx)

	var batch pgx.Batch
	batch.Queue(`
		DELETE FROM document_chunks
		WHERE space_id = $1::uuid AND source_provider = $2 AND source_uri = $3
	`, in.SpaceID, provider, in.SourceURI)

	if len(prepared) > 0 {
		n := len(prepared)
		chunkIndexes := make([]int32, n)
		parentIndexes := make([]int32, n)
		blockTypes := make([]string, n)
		headingPaths := make([]string, n)
		contents := make([]string, n)
		anchorMetas := make([]string, n)
		simpleTerms := make([]string, n)
		englishTerms := make([]string, n)

		for i, pc := range prepared {
			chunkIndexes[i] = int32(pc.chunkIndex)
			parentIndexes[i] = int32(pc.parentChunkIndex)
			blockTypes[i] = pc.blockType
			headingPaths[i] = pc.headingPath
			contents[i] = pc.content
			anchorMetas[i] = pc.anchorJSON
			simpleTerms[i] = pc.simpleTerms
			englishTerms[i] = pc.englishTerms
		}

		if hasAnyEmbedding {
			embLits := make([]string, n)
			embDims := make([]*int32, n)
			embModels := make([]string, n)
			for i, pc := range prepared {
				if pc.hasEmb {
					embLits[i] = pc.embLit
					d := int32(pc.embDim)
					embDims[i] = &d
					embModels[i] = in.EmbeddingModel
				}
			}
			batch.Queue(`
				INSERT INTO document_chunks (
					space_id, source_provider, source_kind, source_uri, source_rev,
					chunk_index, parent_chunk_index, block_type, heading_path, content, anchor_meta,
					embedding, embedding_dim, embedding_model, search_tokens
				)
				SELECT
					$1::uuid, $2, $3, $4, $5,
					u.chunk_index, u.parent_chunk_index, u.block_type, u.heading_path, u.content, u.anchor_meta::jsonb,
					NULLIF(u.emb_lit, '')::vector, u.emb_dim, u.emb_model,
					to_tsvector('simple', u.simple_terms) || to_tsvector('english', u.english_terms)
				FROM unnest(
					$6::int[], $7::int[], $8::text[], $9::text[], $10::text[], $11::text[],
					$12::text[], $13::int[], $14::text[], $15::text[], $16::text[]
				) AS u(
					chunk_index, parent_chunk_index, block_type, heading_path, content, anchor_meta,
					emb_lit, emb_dim, emb_model, simple_terms, english_terms
				)
				ON CONFLICT (space_id, source_provider, source_uri, chunk_index)
				DO UPDATE SET
					source_kind = EXCLUDED.source_kind,
					source_rev = EXCLUDED.source_rev,
					parent_chunk_index = EXCLUDED.parent_chunk_index,
					block_type = EXCLUDED.block_type,
					heading_path = EXCLUDED.heading_path,
					content = EXCLUDED.content,
					anchor_meta = EXCLUDED.anchor_meta,
					embedding = EXCLUDED.embedding,
					embedding_dim = EXCLUDED.embedding_dim,
					embedding_model = EXCLUDED.embedding_model,
					search_tokens = EXCLUDED.search_tokens,
					created_at = now()
			`,
				in.SpaceID, provider, kind, in.SourceURI, in.SourceRev,
				chunkIndexes, parentIndexes, blockTypes, headingPaths, contents, anchorMetas,
				embLits, embDims, embModels, simpleTerms, englishTerms,
			)
		} else {
			// Pure FTS insert: omits ::vector cast so pure standard PG17 without pgvector works cleanly.
			batch.Queue(`
				INSERT INTO document_chunks (
					space_id, source_provider, source_kind, source_uri, source_rev,
					chunk_index, parent_chunk_index, block_type, heading_path, content, anchor_meta,
					embedding_dim, embedding_model, search_tokens
				)
				SELECT
					$1::uuid, $2, $3, $4, $5,
					u.chunk_index, u.parent_chunk_index, u.block_type, u.heading_path, u.content, u.anchor_meta::jsonb,
					NULL::int, '',
					to_tsvector('simple', u.simple_terms) || to_tsvector('english', u.english_terms)
				FROM unnest(
					$6::int[], $7::int[], $8::text[], $9::text[], $10::text[], $11::text[],
					$12::text[], $13::text[]
				) AS u(
					chunk_index, parent_chunk_index, block_type, heading_path, content, anchor_meta,
					simple_terms, english_terms
				)
				ON CONFLICT (space_id, source_provider, source_uri, chunk_index)
				DO UPDATE SET
					source_kind = EXCLUDED.source_kind,
					source_rev = EXCLUDED.source_rev,
					parent_chunk_index = EXCLUDED.parent_chunk_index,
					block_type = EXCLUDED.block_type,
					heading_path = EXCLUDED.heading_path,
					content = EXCLUDED.content,
					anchor_meta = EXCLUDED.anchor_meta,
					embedding = NULL,
					embedding_dim = NULL,
					embedding_model = '',
					search_tokens = EXCLUDED.search_tokens,
					created_at = now()
			`,
				in.SpaceID, provider, kind, in.SourceURI, in.SourceRev,
				chunkIndexes, parentIndexes, blockTypes, headingPaths, contents, anchorMetas,
				simpleTerms, englishTerms,
			)
		}
	}

	br := tx.SendBatch(ctx, &batch)
	if _, err := br.Exec(); err != nil {
		_ = br.Close()
		return fmt.Errorf("kb: delete prior chunks: %w", err)
	}
	if len(prepared) > 0 {
		if _, err := br.Exec(); err != nil {
			_ = br.Close()
			return fmt.Errorf("kb: batch upsert %d document_chunks: %w", len(prepared), err)
		}
	}
	if err := br.Close(); err != nil {
		return fmt.Errorf("kb: close chunk batch: %w", err)
	}

	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("kb: commit chunk index tx: %w", err)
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
	key := fmt.Sprintf("%s:%d", embeddingModel, embeddingDim)
	if _, alreadyTriggered := r.ensuredHNSW.LoadOrStore(key, struct{}{}); alreadyTriggered {
		return
	}
	indexName := HNSWIndexNameForModel(embeddingModel, embeddingDim)
	pool := r.pool
	admission := r.admission
	go func() {
		bgCtx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
		defer cancel()
		searchSvc := NewSearchService(pool)
		if err := searchSvc.EnsureHNSWIndex(bgCtx, indexName, embeddingModel, embeddingDim, admission); err != nil {
			r.ensuredHNSW.Delete(key)
			slog.Warn("kb: async EnsureHNSWIndex failed; will retry on next index",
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

	// 1. Tier 1 sidecar (Docling / MarkItDown) when configured & requested tier is not explicitly tier0_builtin.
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
			slog.Warn("kb: external refinery failed, falling back to builtin parser",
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
				return nil, "", "", "", fmt.Errorf("kb: external parser %s failed: %w", p.Name(), err)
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
		return "", fmt.Errorf("kb: refinery open xlsx: %w", err)
	}
	defer wb.Close()

	var sb strings.Builder
	for _, sheet := range wb.GetSheetList() {
		if err := ctx.Err(); err != nil {
			return "", err
		}
		rowsIter, err := wb.Rows(sheet)
		if err != nil {
			return "", fmt.Errorf("kb: refinery stream sheet %s: %w", sheet, err)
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
				return "", fmt.Errorf("kb: refinery read sheet %s row %d: %w", sheet, rowCount, colErr)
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
				sep := make([]string, headerLen)
				for i := range sep {
					sep[i] = "---"
				}
				writeMarkdownTableRow(&sb, sep, headerLen)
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
			return "", fmt.Errorf("kb: refinery iterate sheet %s: %w", sheet, iterErr)
		}
		sb.WriteString("\n")
	}

	return strings.TrimSpace(sb.String()), nil
}

func extractDelimitedMarkdown(relPath string, data []byte, comma rune) (string, error) {
	reader := csv.NewReader(bytes.NewReader(data))
	reader.Comma = comma
	reader.FieldsPerRecord = -1

	var sb strings.Builder
	fmt.Fprintf(&sb, "# %s\n\n", path.Base(relPath))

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
			sep := make([]string, headerLen)
			for i := range sep {
				sep[i] = "---"
			}
			writeMarkdownTableRow(&sb, sep, headerLen)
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
	var pretty bytes.Buffer
	if err := json.Indent(&pretty, data, "", "  "); err != nil {
		return fmt.Sprintf("# %s\n\n```json\n%s\n```", path.Base(relPath), strings.TrimSpace(string(data)))
	}
	return fmt.Sprintf("# %s\n\n```json\n%s\n```", path.Base(relPath), pretty.String())
}

func writeMarkdownTableRow(sb *strings.Builder, cells []string, width int) {
	sb.WriteString("|")
	for i := 0; i < width; i++ {
		val := ""
		if i < len(cells) {
			val = strings.ReplaceAll(strings.TrimSpace(cells[i]), "|", `\|`)
			val = strings.ReplaceAll(val, "\n", " ")
		}
		sb.WriteByte(' ')
		sb.WriteString(val)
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
	anchorSheetQRe  = regexp.MustCompile(`sheet="([^"]+)"`)
	anchorSheetURe  = regexp.MustCompile(`sheet=([^\s,;]+)`)
	anchorPageRe    = regexp.MustCompile(`\bpage=(\d+)`)
	anchorSlideRe   = regexp.MustCompile(`\bslide=(\d+)`)
	anchorTimeRe    = regexp.MustCompile(`\bt=([0-9:]+)`)
	anchorBBoxRe    = regexp.MustCompile(`bbox=\[([0-9.,\s-]+)\]`)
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
	if !strings.HasPrefix(line, "#") {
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

func parseAnchorComment(body string, base AnchorMeta) AnchorMeta {
	out := base
	if m := anchorSheetQRe.FindStringSubmatch(body); len(m) == 2 {
		out.Sheet = m[1]
	} else if m := anchorSheetURe.FindStringSubmatch(body); len(m) == 2 {
		out.Sheet = strings.Trim(m[1], `"'`)
	}
	if m := anchorPageRe.FindStringSubmatch(body); len(m) == 2 {
		if v, err := strconv.Atoi(m[1]); err == nil {
			out.Page = v
		}
	}
	if m := anchorSlideRe.FindStringSubmatch(body); len(m) == 2 {
		if v, err := strconv.Atoi(m[1]); err == nil {
			out.Slide = v
		}
	}
	if m := anchorTimeRe.FindStringSubmatch(body); len(m) == 2 {
		out.Time = m[1]
	}
	if m := anchorBBoxRe.FindStringSubmatch(body); len(m) == 2 {
		rawNums := strings.Split(m[1], ",")
		bbox := make([]float64, 0, len(rawNums))
		for _, rn := range rawNums {
			if f, err := strconv.ParseFloat(strings.TrimSpace(rn), 64); err == nil && !math.IsNaN(f) && !math.IsInf(f, 0) {
				bbox = append(bbox, f)
			}
		}
		if len(bbox) > 0 {
			out.BBox = bbox
		}
	}
	return out
}

func splitOversizedBlock(block string, maxRunes int) []string {
	lines := strings.Split(block, "\n")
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

	for _, line := range lines {
		lRunes := utf8.RuneCountInString(line)
		if lRunes > maxRunes {
			flush()
			runes := []rune(line)
			for start := 0; start < len(runes); start += maxRunes {
				end := start + maxRunes
				if end > len(runes) {
					end = len(runes)
				}
				out = append(out, string(runes[start:end]))
			}
			continue
		}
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
	sb.WriteByte('[')
	for i, v := range vec {
		if math.IsNaN(float64(v)) || math.IsInf(float64(v), 0) {
			return "", fmt.Errorf("%w: non-finite vector component at index %d", ErrInvalidInput, i)
		}
		if i > 0 {
			sb.WriteByte(',')
		}
		sb.WriteString(strconv.FormatFloat(float64(v), 'g', -1, 32))
	}
	sb.WriteByte(']')
	return sb.String(), nil
}

// suppress unused sql import warning if any build tag changes
var _ = sql.ErrNoRows
