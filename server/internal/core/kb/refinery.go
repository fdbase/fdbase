package kb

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
	"unicode/utf8"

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

// DocumentChunk represents one chunk prepared for polymorphic storage in document_chunks.
type DocumentChunk struct {
	ChunkIndex  int            `json:"chunk_index"`
	HeadingPath string         `json:"heading_path"`
	Content     string         `json:"content"`
	AnchorMeta  AnchorMeta     `json:"anchor_meta"`
	ExtraMeta   map[string]any `json:"extra_meta,omitempty"`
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

// RefineryService handles SHA-256 deduplicated refinement (.cache/<sha256>.md),
// built-in/external extraction, heading/paragraph chunking with position anchors,
// and indexing into PG17 polymorphic document_chunks.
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
		dataDir:       absDataDir,
		pool:          cfg.Pool,
		vfs:           cfg.VFS,
		admission:     cfg.Admission,
		eventBus:      cfg.EventBus,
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

// RefineFile refines a Space VFS file, deduplicating via <dataDir>/refinery/.cache/<sha256>.md,
// writing the readable mirror <dataDir>/refinery/<spaceSlug>/<relPath>.md, chunking with
// heading_path & anchor_meta, and indexing into PG17 document_chunks.
func (r *RefineryService) RefineFile(ctx context.Context, spaceSlug, relPath string) (*RefineResult, error) {
	detailed, err := r.RefineFileDetailed(ctx, spaceSlug, relPath)
	if err != nil {
		return nil, err
	}
	return detailed.RefineResult, nil
}

// RefineFileDetailed refines a Space VFS file and returns both the standard RefineResult and
// external refinery diagnostics (engine, provenance anchors, and graceful fallback status).
func (r *RefineryService) RefineFileDetailed(ctx context.Context, spaceSlug, relPath string) (*DetailedRefineResult, error) {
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

	digest := sf.SHA256
	if digest == "" {
		sum := sha256.Sum256(raw)
		digest = hex.EncodeToString(sum[:])
	}

	cacheRel := path.Join(".cache", digest+".md")
	cacheMetaRel := path.Join(".cache", digest+".meta.json")
	mirrorRel := path.Join(spaceSlug, sf.RelPath+".md")

	var markdown string
	var cacheHit bool
	var parserName string
	var engineName string
	var anchors []SourceAnchor
	var fallback bool
	var fallbackReason string
	tier := "full"

	if cached, readErr := r.refineryStore.Read(ctx, cacheRel); readErr == nil {
		markdown = string(cached)
		cacheHit = true
		parserName = "cache"
		if metaBytes, metaErr := r.refineryStore.Read(ctx, cacheMetaRel); metaErr == nil && len(metaBytes) > 0 {
			var cm cachedRefineryMeta
			if json.Unmarshal(metaBytes, &cm) == nil {
				engineName = cm.Engine
				anchors = cm.Anchors
				if cm.Tier != "" {
					tier = cm.Tier
				}
			}
		}
	} else {
		if r.admission != nil {
			lease, acqErr := r.admission.Acquire(ctx, memory.KindRefinery, 0)
			if acqErr != nil {
				return nil, acqErr
			}
			defer lease.Release()
		}

		extracted, pName, pTier, eng, extAnchors, isFallback, fbReason, parseErr := r.extractDocument(ctx, ParseRequest{
			SpaceSlug: spaceSlug,
			RelPath:   sf.RelPath,
			MimeType:  sf.MimeType,
			SHA256:    digest,
			Data:      raw,
		})
		if parseErr != nil {
			return nil, parseErr
		}
		markdown = extracted
		parserName = pName
		tier = pTier
		engineName = eng
		anchors = extAnchors
		fallback = isFallback
		fallbackReason = fbReason

		// Only cache non-fallback refinements by sha256 so transient external 5xx/timeouts
		// do not permanently poison the deduplication cache.
		if !fallback {
			if err := r.refineryStore.WriteAtomic(ctx, cacheRel, []byte(markdown), 0o644); err != nil {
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
		return nil, fmt.Errorf("kb: write refinery mirror %s: %w", mirrorRel, err)
	}

	chunks := ChunkMarkdown(markdown, sf.ID, sf.RelPath, r.chunkMaxRunes)
	if engineName != "" || len(anchors) > 0 || fallback {
		applySourceAnchors(chunks, anchors, engineName, fallback, fallbackReason)
	}
	sourceURI := BuildFileSourceURI(spaceSlug, sf.ID)

	if r.pool != nil && sf.SpaceID != "" {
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
				return nil, fmt.Errorf("kb: embed chunks: %w", embErr)
			}
			if len(vecs) != len(chunks) {
				return nil, fmt.Errorf("kb: embedder returned %d vectors for %d chunks", len(vecs), len(chunks))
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
			return nil, err
		}

		if sf.ID != "" {
			if _, err := r.pool.Exec(ctx, `
				UPDATE space_files
				SET refinery_tier = $2,
				    refinery_status = 'ready',
				    refinery_cache_sha256 = $3,
				    refined_at = now(),
				    updated_at = now()
				WHERE id = $1::uuid
			`, sf.ID, tier, digest); err != nil {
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
		Fallback:       fallback,
		FallbackReason: fallbackReason,
		Anchors:        anchors,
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

// IndexPolymorphicChunks atomically replaces all chunks for (space_id, source_provider, source_uri)
// in document_chunks and computes dual-track tsvector (CJK 2-gram + code subwords in 'simple'
// combined with Latin/English stemming in 'english') via db.SplitSearchQuery.
func (r *RefineryService) IndexPolymorphicChunks(ctx context.Context, in PolymorphicIndexInput) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if r.pool == nil {
		return ErrDatabaseRequired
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

	tx, err := r.pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("kb: begin chunk index tx: %w", err)
	}
	defer tx.Rollback(ctx)

	if _, err := tx.Exec(ctx, `
		DELETE FROM document_chunks
		WHERE space_id = $1::uuid AND source_provider = $2 AND source_uri = $3
	`, in.SpaceID, provider, in.SourceURI); err != nil {
		return fmt.Errorf("kb: delete prior chunks: %w", err)
	}

	for i, ch := range in.Chunks {
		tokenSource := strings.TrimSpace(strings.Join([]string{ch.HeadingPath, in.RelPathHint, ch.Content}, " "))
		parts := db.SplitSearchQuery(tokenSource)

		anchorJSON, err := marshalChunkAnchorMeta(ch.AnchorMeta, ch.ExtraMeta)
		if err != nil {
			return fmt.Errorf("kb: marshal anchor_meta: %w", err)
		}

		var embArg any
		var embDimArg any
		embModelArg := ""
		if len(in.Embeddings) > 0 && len(in.Embeddings[i]) > 0 {
			vecLit, err := formatVectorLiteral(in.Embeddings[i])
			if err != nil {
				return fmt.Errorf("kb: format chunk %d embedding: %w", i, err)
			}
			embArg = vecLit
			embDimArg = in.EmbeddingDim
			embModelArg = in.EmbeddingModel
		}

		if _, err := tx.Exec(ctx, `
			INSERT INTO document_chunks (
				space_id, source_provider, source_kind, source_uri, source_rev,
				chunk_index, heading_path, content, anchor_meta,
				embedding, embedding_dim, embedding_model, search_tokens
			)
			VALUES (
				$1::uuid, $2, $3, $4, $5,
				$6, $7, $8, $9::jsonb,
				$10::vector, $11, $12,
				to_tsvector('simple', $13) || to_tsvector('english', $14)
			)
			ON CONFLICT (space_id, source_provider, source_uri, chunk_index)
			DO UPDATE SET
				source_kind = EXCLUDED.source_kind,
				source_rev = EXCLUDED.source_rev,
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
			ch.ChunkIndex, ch.HeadingPath, ch.Content, string(anchorJSON),
			embArg, embDimArg, embModelArg,
			parts.SimpleTerms, parts.EnglishTerms,
		); err != nil {
			return fmt.Errorf("kb: upsert document_chunk %d: %w", i, err)
		}
	}

	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("kb: commit chunk index tx: %w", err)
	}
	return nil
}

func (r *RefineryService) extractDocument(ctx context.Context, req ParseRequest) (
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
	r.mu.RUnlock()

	if extClient != nil && extClient.Supports(ext, mimeBase) {
		extResp, extErr := extClient.Refine(ctx, req)
		if extErr == nil && extResp != nil && strings.TrimSpace(extResp.Markdown) != "" {
			eng := strings.TrimSpace(extResp.Engine)
			if eng == "" {
				eng = extClient.Engine()
			}
			return strings.TrimSpace(extResp.Markdown), "external:" + eng, "full", eng, extResp.Anchors, false, "", nil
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

	md, pName, pTier, parseErr := r.extractMarkdown(ctx, req)
	if parseErr != nil {
		if fallback {
			// Never fail an upload when external refinement degraded and built-in parsing also fails.
			metaSummary := fmt.Sprintf("# %s\n\n- Path: `%s`\n- MIME: `%s`\n- Size: %d bytes\n- SHA256: `%s`\n",
				path.Base(req.RelPath), req.RelPath, req.MimeType, len(req.Data), req.SHA256)
			return metaSummary, "fallback:builtin:meta_only", "meta_only", "builtin:meta_only", nil, true, fallbackReason, nil
		}
		return "", "", "", "", nil, false, "", parseErr
	}

	eng := pName
	if fallback {
		pName = "fallback:" + pName
	} else if extClient == nil && pName == "builtin:meta_only" {
		fallback = true
		fallbackReason = "external refinery not configured"
	}
	return md, pName, pTier, eng, nil, fallback, fallbackReason, nil
}

func (r *RefineryService) extractMarkdown(ctx context.Context, req ParseRequest) (markdown string, parserName string, tier string, err error) {
	ext := strings.ToLower(path.Ext(req.RelPath))
	mimeBase := strings.ToLower(strings.TrimSpace(strings.Split(req.MimeType, ";")[0]))

	// 1. Built-in Excel extractor (streaming Rows(), never GetRows()).
	if isExcelExtension(req.RelPath) {
		md, err := extractXLSXMarkdown(ctx, req.Data)
		if err != nil {
			return "", "", "", err
		}
		return md, "builtin:xlsx", "full", nil
	}

	// 2. Built-in CSV/TSV extractor.
	if ext == ".csv" || ext == ".tsv" || mimeBase == "text/csv" || mimeBase == "text/tab-separated-values" {
		comma := ','
		if ext == ".tsv" || mimeBase == "text/tab-separated-values" {
			comma = '\t'
		}
		md, err := extractDelimitedMarkdown(req.RelPath, req.Data, comma)
		if err != nil {
			return "", "", "", err
		}
		return md, "builtin:csv", "full", nil
	}

	// 3. Built-in JSON extractor.
	if ext == ".json" || mimeBase == "application/json" {
		md := extractJSONMarkdown(req.RelPath, req.Data)
		return md, "builtin:json", "full", nil
	}

	// 4. Built-in plain text / Markdown / source code pass-through.
	if isPlainTextFormat(ext, mimeBase) {
		return strings.TrimSpace(string(req.Data)), "builtin:text", "full", nil
	}

	// 5. External pluggable parsers (e.g., VLM / Docling / OCR).
	r.mu.RLock()
	parsers := append([]ExternalParser(nil), r.parsers...)
	r.mu.RUnlock()
	for _, p := range parsers {
		if p != nil && p.Supports(ext, mimeBase) {
			res, err := p.Parse(ctx, req)
			if err != nil {
				return "", "", "", fmt.Errorf("kb: external parser %s failed: %w", p.Name(), err)
			}
			return strings.TrimSpace(res.Markdown), "external:" + p.Name(), "full", nil
		}
	}

	// 6. UTF-8 fallback or zero-cost meta_only fallback for binary files.
	if utf8.Valid(req.Data) && !bytes.ContainsRune(req.Data, '\x00') && len(req.Data) > 0 {
		return strings.TrimSpace(string(req.Data)), "builtin:utf8", "full", nil
	}

	metaSummary := fmt.Sprintf("# %s\n\n- Path: `%s`\n- MIME: `%s`\n- Size: %d bytes\n- SHA256: `%s`\n",
		path.Base(req.RelPath), req.RelPath, req.MimeType, len(req.Data), req.SHA256)
	return metaSummary, "builtin:meta_only", "meta_only", nil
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
			// Fall back to raw text if CSV is malformed.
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
	if strings.HasPrefix(mimeBase, "text/") && mimeBase != "text/csv" && mimeBase != "text/tab-separated-values" {
		return true
	}
	switch ext {
	case ".md", ".markdown", ".txt", ".log", ".yaml", ".yml", ".toml", ".ini", ".cfg",
		".sql", ".go", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".rs",
		".java", ".kt", ".c", ".h", ".cpp", ".hpp", ".sh", ".bash", ".zsh", ".css", ".scss",
		".xml", ".html", ".htm", ".svg":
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

// ChunkMarkdown splits Markdown along heading and paragraph boundaries while tracking
// heading_path and position anchors (<!-- anchor: page=... / sheet="..." / bbox=[...] -->).
func ChunkMarkdown(markdown, fileID, relPath string, maxRunes int) []DocumentChunk {
	if maxRunes <= 0 {
		maxRunes = defaultChunkMaxRunes
	}
	trimmed := strings.TrimSpace(strings.ReplaceAll(markdown, "\r\n", "\n"))
	if trimmed == "" {
		return []DocumentChunk{}
	}

	type section struct {
		headingPath string
		anchor      AnchorMeta
		lines       []string
	}

	var sections []section
	headingStack := make([]string, 0, 6)
	curAnchor := AnchorMeta{FileID: fileID, RelPath: relPath}
	curSection := section{anchor: curAnchor}

	flushSection := func() {
		body := strings.TrimSpace(strings.Join(curSection.lines, "\n"))
		if body != "" {
			sections = append(sections, section{
				headingPath: curSection.headingPath,
				anchor:      curSection.anchor,
				lines:       []string{body},
			})
		}
		curSection = section{
			headingPath: strings.Join(headingStack, " > "),
			anchor:      curAnchor,
		}
	}

	for _, line := range strings.Split(trimmed, "\n") {
		trimLine := strings.TrimSpace(line)

		if level, title, isHeading := parseMarkdownHeading(trimLine); isHeading {
			flushSection()
			if level <= len(headingStack) {
				headingStack = headingStack[:level-1]
			}
			headingStack = append(headingStack, title)
			curSection.headingPath = strings.Join(headingStack, " > ")
			curSection.anchor = curAnchor
			curSection.lines = append(curSection.lines, line)
			continue
		}

		if m := anchorCommentRe.FindStringSubmatch(trimLine); len(m) == 2 {
			updated := parseAnchorComment(m[1], curAnchor)
			if len(curSection.lines) > 0 && !anchorsEqual(updated, curAnchor) {
				// If section already has body beyond just the heading, flush before changing anchor.
				hasNonHeading := false
				for _, l := range curSection.lines {
					if _, _, h := parseMarkdownHeading(strings.TrimSpace(l)); !h && strings.TrimSpace(l) != "" {
						hasNonHeading = true
						break
					}
				}
				if hasNonHeading {
					flushSection()
				}
			}
			curAnchor = updated
			curSection.anchor = curAnchor
			continue
		}

		curSection.lines = append(curSection.lines, line)
	}
	flushSection()

	chunks := make([]DocumentChunk, 0, len(sections))
	idx := 0
	for _, sec := range sections {
		body := sec.lines[0]
		parts := splitBodyByParagraph(body, maxRunes)
		for _, p := range parts {
			text := strings.TrimSpace(p)
			if text == "" {
				continue
			}
			chunks = append(chunks, DocumentChunk{
				ChunkIndex:  idx,
				HeadingPath: sec.headingPath,
				Content:     text,
				AnchorMeta:  sec.anchor,
			})
			idx++
		}
	}
	return chunks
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

func splitBodyByParagraph(body string, maxRunes int) []string {
	if utf8.RuneCountInString(body) <= maxRunes {
		return []string{body}
	}

	paragraphs := strings.Split(body, "\n\n")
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

	for _, para := range paragraphs {
		p := strings.TrimSpace(para)
		if p == "" {
			continue
		}
		pRunes := utf8.RuneCountInString(p)
		if pRunes > maxRunes {
			flush()
			out = append(out, splitOversizedBlock(p, maxRunes)...)
			continue
		}
		if bufRunes > 0 && bufRunes+2+pRunes > maxRunes {
			flush()
		}
		if buf.Len() > 0 {
			buf.WriteString("\n\n")
			bufRunes += 2
		}
		buf.WriteString(p)
		bufRunes += pRunes
	}
	flush()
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
