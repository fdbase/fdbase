package refinery

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"path"
	"path/filepath"
	"strings"
	"time"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/internal/platform/memory"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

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
	if !opts.SkipChunking {
		if ir != nil && len(ir.Blocks) > 0 {
			chunks = ChunkCanonicalIR(ir, "", req.RelPath, r.chunkMaxRunes)
		} else {
			chunks = ChunkMarkdown(markdown, "", req.RelPath, r.chunkMaxRunes)
		}
		if engineName != "" || len(anchors) > 0 || fallback {
			applySourceAnchors(chunks, anchors, engineName, fallback, fallbackReason)
		}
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
