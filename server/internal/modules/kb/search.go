package kb

import (
	"context"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/internal/platform/memory"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

const defaultSnippetMaxRunes = 320

// SearchService executes permission-first knowledge base retrieval across allowed spaces.
// When an optional RAG/pgvector ChunkIndexStore (`ext-rag-pgvector`) is attached or active,
// SearchService delegates dual-track FTS and RRF hybrid search + HNSW DDL to it.
// When RAG is disabled (e.g. minimal profile), SearchService gracefully falls back to
// native `space_files` metadata/path matching with ZERO chunk-table SQL.
type SearchService struct {
	pool          *pgxpool.Pool
	pgVectorState atomic.Int32 // 0=unknown, 1=installed, 2=absent
	ftsTableState atomic.Int32 // 0=unknown, 1=present

	chunkMu       sync.RWMutex
	chunkIndex    contracts.ChunkIndexStore
	chunkIndexSet bool
}

// NewSearchService constructs a SearchService backed by a PG17 pgxpool.Pool.
func NewSearchService(pool *pgxpool.Pool) *SearchService {
	return &SearchService{pool: pool}
}

// NewSearchServiceWithIndex constructs a SearchService with an explicitly wired ChunkIndexStore
// (pass nil to explicitly run in pure native VFS mode without RAG).
func NewSearchServiceWithIndex(pool *pgxpool.Pool, store contracts.ChunkIndexStore) *SearchService {
	return &SearchService{
		pool:          pool,
		chunkIndex:    store,
		chunkIndexSet: true,
	}
}

// SetChunkIndex attaches (or detaches when nil) an optional ChunkIndexStore backend.
func (s *SearchService) SetChunkIndex(store contracts.ChunkIndexStore) {
	if s == nil {
		return
	}
	s.chunkMu.Lock()
	s.chunkIndex = store
	s.chunkIndexSet = true
	s.chunkMu.Unlock()
}

func (s *SearchService) resolveChunkIndex() contracts.ChunkIndexStore {
	if s == nil {
		return nil
	}
	s.chunkMu.RLock()
	ci := s.chunkIndex
	s.chunkMu.RUnlock()
	return ci
}

// SetPGVectorAvailable overrides cached pgvector capability detection (useful for tests or startup wiring).
func (s *SearchService) SetPGVectorAvailable(available bool) {
	if s == nil {
		return
	}
	if available {
		s.pgVectorState.Store(1)
	} else {
		s.pgVectorState.Store(2)
	}
	if ci := s.resolveChunkIndex(); ci != nil {
		ci.SetPGVectorAvailable(available)
	}
}

// HasPGVector reports whether an active RAG ChunkIndexStore is mounted and reports pgvector availability.
// When no ChunkIndexStore plugin is mounted, mod-kb remains strictly decoupled from pgvector and
// never probes pg_extension directly.
func (s *SearchService) HasPGVector(ctx context.Context) bool {
	if s == nil {
		return false
	}
	switch s.pgVectorState.Load() {
	case 1:
		return true
	case 2:
		return false
	}
	ci := s.resolveChunkIndex()
	if ci == nil {
		return false
	}
	installed := ci.HasPGVector(ctx)
	if installed {
		s.pgVectorState.Store(1)
	} else {
		s.pgVectorState.Store(2)
	}
	return installed
}

// Search executes permission-first retrieval across AllowedSpaceIDs.
// Always returns a non-nil slice ([]SearchHit{}) when no matches exist.
func (s *SearchService) Search(ctx context.Context, in SearchInput) ([]SearchHit, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	allowedSpaces, err := normalizeUUIDList(in.AllowedSpaceIDs)
	if err != nil {
		return nil, err
	}
	if len(allowedSpaces) == 0 {
		return []SearchHit{}, nil
	}
	filterPrincipals := in.AllowedPrincipals != nil
	allowedPrincipals := normalizeStringList(in.AllowedPrincipals)
	if filterPrincipals && len(allowedPrincipals) == 0 {
		return []SearchHit{}, nil
	}

	topK := in.TopK
	if topK <= 0 {
		topK = DefaultSearchTopK
	}
	if topK > MaxSearchTopK {
		topK = MaxSearchTopK
	}

	if ci := s.resolveChunkIndex(); ci != nil {
		rawHits, err := ci.Search(ctx, contracts.ChunkSearchQuery{
			AllowedSpaceIDs:   allowedSpaces,
			AllowedPrincipals: allowedPrincipals,
			SourceProviders:   in.SourceProviders,
			SourceKinds:       in.SourceKinds,
			Query:             in.Query,
			QueryEmbedding:    in.QueryEmbedding,
			EmbeddingModel:    in.EmbeddingModel,
			EmbeddingDim:      in.EmbeddingDim,
			TopK:              topK,
			CandidateLimit:    in.CandidateLimit,
			RRFK:              in.RRFK,
			EfSearch:          in.EfSearch,
		})
		if err != nil {
			return nil, err
		}
		if filterPrincipals && len(rawHits) > 0 {
			rawHits, err = s.filterChunkHitsByPrincipals(ctx, allowedSpaces, allowedPrincipals, rawHits)
			if err != nil {
				return nil, err
			}
		}
		hits := make([]SearchHit, 0, len(rawHits))
		for _, h := range rawHits {
			anchor := h.AnchorMeta
			if anchor == nil {
				anchor = make(map[string]any)
			}
			hits = append(hits, SearchHit{
				ChunkID:        h.ID,
				SpaceID:        h.SpaceID,
				SourceProvider: h.SourceProvider,
				SourceKind:     h.SourceKind,
				SourceURI:      h.SourceURI,
				SourceRev:      h.SourceRev,
				ChunkIndex:     h.ChunkIndex,
				HeadingPath:    h.HeadingPath,
				Snippet:        buildSnippet(h.Content, in.Query, defaultSnippetMaxRunes),
				AnchorMeta:     anchor,
				Score:          h.Score,
			})
		}
		return hits, nil
	}

	// Native VFS fallback when RAG plugin is absent/disabled: search active space_files by rel_path
	// with SQL-level allowed_principals pushdown via space_file_fts GIN index.
	return s.searchNativeSpaceFiles(ctx, allowedSpaces, allowedPrincipals, filterPrincipals, normalizeStringList(in.SourceProviders), in.Query, topK)
}

// FilterChunkHitsForPrincipals filters raw ChunkIndexStore hits against space_file_fts.allowed_principals,
// restricted kb_acl_policies, and anchor_meta.allowed_principals using mod-kb's authoritative table ownership.
func (s *SearchService) FilterChunkHitsForPrincipals(
	ctx context.Context,
	allowedSpaces []string,
	allowedPrincipals []string,
	rawHits []contracts.ChunkSearchHit,
) ([]contracts.ChunkSearchHit, error) {
	return s.filterChunkHitsByPrincipals(ctx, allowedSpaces, allowedPrincipals, rawHits)
}

func (s *SearchService) hasSpaceFileFTSTable(ctx context.Context) bool {
	if s == nil || s.pool == nil {
		return false
	}
	if s.ftsTableState.Load() == 1 {
		return true
	}
	var exists bool
	if err := s.pool.QueryRow(ctx, `SELECT to_regclass('public.space_file_fts') IS NOT NULL`).Scan(&exists); err == nil && exists {
		s.ftsTableState.Store(1)
		return true
	}
	return false
}

func anchorMetaAllowsPrincipalSet(sourceProvider string, anchor map[string]any, principalSet map[string]struct{}) bool {
	prov := strings.ToLower(strings.TrimSpace(sourceProvider))
	isVFS := prov == "" || prov == SourceProviderVFS || prov == "kb"
	if anchor == nil {
		return isVFS
	}
	raw, exists := anchor["allowed_principals"]
	if !exists || raw == nil {
		return isVFS
	}
	switch vals := raw.(type) {
	case []string:
		if len(vals) == 0 {
			return false
		}
		for _, v := range vals {
			t := strings.TrimSpace(v)
			if t == "*" {
				return true
			}
			if _, ok := principalSet[t]; ok {
				return true
			}
		}
		return false
	case []any:
		if len(vals) == 0 {
			return false
		}
		for _, item := range vals {
			s, ok := item.(string)
			if !ok {
				continue
			}
			t := strings.TrimSpace(s)
			if t == "*" {
				return true
			}
			if _, ok := principalSet[t]; ok {
				return true
			}
		}
		return false
	default:
		return false
	}
}

func (s *SearchService) filterChunkHitsByPrincipals(
	ctx context.Context,
	allowedSpaces []string,
	allowedPrincipals []string,
	rawHits []contracts.ChunkSearchHit,
) ([]contracts.ChunkSearchHit, error) {
	if len(rawHits) == 0 {
		return rawHits, nil
	}
	principalSet := make(map[string]struct{}, len(allowedPrincipals))
	for _, p := range allowedPrincipals {
		principalSet[p] = struct{}{}
	}
	if s == nil || s.pool == nil || !s.hasSpaceFileFTSTable(ctx) {
		filtered := make([]contracts.ChunkSearchHit, 0, len(rawHits))
		for _, h := range rawHits {
			if anchorMetaAllowsPrincipalSet(h.SourceProvider, h.AnchorMeta, principalSet) {
				filtered = append(filtered, h)
			}
		}
		return filtered, nil
	}

	fileIDs := make([]string, 0, len(rawHits))
	relPaths := make([]string, 0, len(rawHits))
	seenFID := make(map[string]struct{})
	seenRP := make(map[string]struct{})

	type hitKey struct {
		isVFS   bool
		fileID  string
		relPath string
	}
	keys := make([]hitKey, len(rawHits))
	hasVFS := false

	for i, h := range rawHits {
		if h.SourceProvider != SourceProviderVFS && h.SourceProvider != "kb" {
			continue
		}
		hasVFS = true
		hk := hitKey{isVFS: true}
		if h.AnchorMeta != nil {
			if fid, ok := h.AnchorMeta["file_id"].(string); ok {
				if parsed, err := uuid.Parse(strings.TrimSpace(fid)); err == nil {
					hk.fileID = parsed.String()
				}
			}
			if rp, ok := h.AnchorMeta["rel_path"].(string); ok {
				hk.relPath = strings.TrimLeft(strings.TrimSpace(rp), "/")
			}
		}
		if strings.TrimSpace(h.SourceURI) != "" {
			if parsedURI, err := extsdk.ParseURI(h.SourceURI); err == nil {
				rid := strings.TrimSpace(parsedURI.ResourceID)
				if u, uErr := uuid.Parse(rid); uErr == nil {
					if hk.fileID == "" {
						hk.fileID = u.String()
					}
				} else if hk.relPath == "" && (parsedURI.Kind == "file" || parsedURI.Kind == "doc") {
					hk.relPath = strings.TrimLeft(rid, "/")
				}
			}
		}
		keys[i] = hk
		if hk.fileID != "" {
			if _, ok := seenFID[hk.fileID]; !ok {
				seenFID[hk.fileID] = struct{}{}
				fileIDs = append(fileIDs, hk.fileID)
			}
		}
		if hk.relPath != "" {
			if _, ok := seenRP[hk.relPath]; !ok {
				seenRP[hk.relPath] = struct{}{}
				relPaths = append(relPaths, hk.relPath)
			}
		}
	}
	if !hasVFS {
		filtered := make([]contracts.ChunkSearchHit, 0, len(rawHits))
		for _, h := range rawHits {
			if anchorMetaAllowsPrincipalSet(h.SourceProvider, h.AnchorMeta, principalSet) {
				filtered = append(filtered, h)
			}
		}
		return filtered, nil
	}

	type spacePathKey struct {
		spaceID string
		val     string
	}
	byFileID := make(map[spacePathKey]bool)
	byRelPath := make(map[spacePathKey]bool)

	if len(fileIDs) > 0 || len(relPaths) > 0 {
		rows, err := s.pool.Query(ctx, `
			SELECT file_id::text, space_id::text, rel_path, (allowed_principals && $2::text[]) AS allowed
			FROM space_file_fts
			WHERE space_id = ANY($1::uuid[])
			  AND (
			      (cardinality($3::uuid[]) > 0 AND file_id = ANY($3::uuid[]))
			      OR (cardinality($4::text[]) > 0 AND rel_path = ANY($4::text[]))
			  )
		`, allowedSpaces, allowedPrincipals, fileIDs, relPaths)
		if err != nil {
			return nil, fmt.Errorf("kb: filter chunk hits by allowed_principals: %w", err)
		}
		for rows.Next() {
			var fid, sid, rp string
			var allowed bool
			if err := rows.Scan(&fid, &sid, &rp, &allowed); err != nil {
				rows.Close()
				return nil, fmt.Errorf("kb: scan allowed_principals filter: %w", err)
			}
			byFileID[spacePathKey{spaceID: sid, val: fid}] = allowed
			byRelPath[spacePathKey{spaceID: sid, val: rp}] = allowed
		}
		if err := rows.Err(); err != nil {
			rows.Close()
			return nil, err
		}
		rows.Close()
	}

	// Load restricted policies for fallback check when a VFS hit has no space_file_fts row (e.g. stub index).
	var restrictedPolicies []ACLPolicy
	polRows, err := s.pool.Query(ctx, `
		SELECT space_id::text, target_kind, target_path
		FROM kb_acl_policies
		WHERE space_id = ANY($1::uuid[]) AND mode = 'restricted'
	`, allowedSpaces)
	if err == nil {
		for polRows.Next() {
			var p ACLPolicy
			p.Mode = ACLModeRestricted
			if scanErr := polRows.Scan(&p.SpaceID, &p.TargetKind, &p.TargetPath); scanErr == nil {
				restrictedPolicies = append(restrictedPolicies, p)
			}
		}
		polRows.Close()
	}

	filtered := make([]contracts.ChunkSearchHit, 0, len(rawHits))
	for i, h := range rawHits {
		hk := keys[i]
		if !hk.isVFS {
			if anchorMetaAllowsPrincipalSet(h.SourceProvider, h.AnchorMeta, principalSet) {
				filtered = append(filtered, h)
			}
			continue
		}
		if hk.fileID != "" {
			if allowed, ok := byFileID[spacePathKey{spaceID: h.SpaceID, val: hk.fileID}]; ok {
				if allowed {
					filtered = append(filtered, h)
				}
				continue
			}
		}
		if hk.relPath != "" {
			if allowed, ok := byRelPath[spacePathKey{spaceID: h.SpaceID, val: hk.relPath}]; ok {
				if allowed {
					filtered = append(filtered, h)
				}
				continue
			}
		}
		// Fallback for hits without a space_file_fts row: fail-closed unless space principal
		// is present AND no restricted policy covers relPath.
		if _, hasSpace := principalSet["space:"+h.SpaceID]; !hasSpace || hk.relPath == "" {
			continue
		}
		blocked := false
		for _, p := range restrictedPolicies {
			if p.SpaceID == h.SpaceID && policyCoversPath(p, hk.relPath, false) {
				blocked = true
				break
			}
		}
		if !blocked {
			filtered = append(filtered, h)
		}
	}
	return filtered, nil
}

func (s *SearchService) searchNativeSpaceFiles(
	ctx context.Context,
	allowedSpaces []string,
	allowedPrincipals []string,
	filterPrincipals bool,
	providers []string,
	query string,
	topK int,
) ([]SearchHit, error) {
	if s == nil || s.pool == nil {
		return []SearchHit{}, nil
	}
	if len(providers) > 0 {
		hasVFS := false
		for _, p := range providers {
			if p == SourceProviderVFS {
				hasVFS = true
				break
			}
		}
		if !hasVFS {
			return []SearchHit{}, nil
		}
	}
	q := strings.TrimSpace(query)
	if q == "" {
		return []SearchHit{}, nil
	}

	var (
		rows pgx.Rows
		err  error
	)
	if filterPrincipals && s.hasSpaceFileFTSTable(ctx) {
		rows, err = s.pool.Query(ctx, `
			SELECT sf.id::text, sf.space_id::text, sp.slug, sf.rel_path, COALESCE(sf.sha256, ''),
			       COALESCE(fts.excerpt, '')
			FROM space_files sf
			JOIN spaces sp ON sp.id = sf.space_id
			LEFT JOIN space_file_fts fts ON fts.file_id = sf.id
			WHERE sf.space_id = ANY($1::uuid[])
			  AND sf.deleted_at IS NULL
			  AND (
			      sf.rel_path ILIKE '%' || $2 || '%'
			      OR COALESCE(fts.title, '') ILIKE '%' || $2 || '%'
			      OR COALESCE(fts.excerpt, '') ILIKE '%' || $2 || '%'
			      OR (fts.search_tokens IS NOT NULL AND fts.search_tokens @@ plainto_tsquery('simple', $2))
			  )
			  AND (
			      CASE
			          WHEN fts.file_id IS NOT NULL THEN fts.allowed_principals && $3::text[]
			          ELSE (
			              ('space:' || sf.space_id::text) = ANY($3::text[])
			              AND NOT EXISTS (
			                  SELECT 1 FROM kb_acl_policies p
			                  WHERE p.space_id = sf.space_id
			                    AND p.mode = 'restricted'
			                    AND (
			                        (p.target_kind = 'file' AND p.target_path = sf.rel_path)
			                        OR (p.target_kind = 'folder' AND (p.target_path = '' OR sf.rel_path = p.target_path OR sf.rel_path LIKE p.target_path || '/%'))
			                    )
			              )
			          )
			      END
			  )
			ORDER BY sf.updated_at DESC
			LIMIT $4
		`, allowedSpaces, q, allowedPrincipals, topK)
	} else {
		rows, err = s.pool.Query(ctx, `
			SELECT sf.id::text, sf.space_id::text, sp.slug, sf.rel_path, COALESCE(sf.sha256, ''), ''
			FROM space_files sf
			JOIN spaces sp ON sp.id = sf.space_id
			WHERE sf.space_id = ANY($1::uuid[])
			  AND sf.deleted_at IS NULL
			  AND sf.rel_path ILIKE '%' || $2 || '%'
			ORDER BY sf.updated_at DESC
			LIMIT $3
		`, allowedSpaces, q, topK)
	}
	if err != nil {
		return nil, fmt.Errorf("kb: native space_files search: %w", err)
	}
	defer rows.Close()

	hits := make([]SearchHit, 0)
	for rows.Next() {
		var fileID, spaceID, spaceSlug, relPath, sha, excerpt string
		if err := rows.Scan(&fileID, &spaceID, &spaceSlug, &relPath, &sha, &excerpt); err != nil {
			return nil, fmt.Errorf("kb: scan native space_files hit: %w", err)
		}
		snippet := relPath
		if strings.TrimSpace(excerpt) != "" {
			snippet = buildSnippet(excerpt, q, defaultSnippetMaxRunes)
		}
		hits = append(hits, SearchHit{
			ChunkID:        fileID,
			SpaceID:        spaceID,
			SourceProvider: SourceProviderVFS,
			SourceKind:     SourceKindFile,
			SourceURI:      BuildFileSourceURI(spaceSlug, fileID),
			SourceRev:      sha,
			ChunkIndex:     0,
			HeadingPath:    relPath,
			Snippet:        snippet,
			AnchorMeta: map[string]any{
				"file_id":  fileID,
				"rel_path": relPath,
			},
			Score: 0.5,
		})
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("kb: iterate native space_files hits: %w", err)
	}
	return hits, nil
}

// EnsureHNSWIndex delegates partial HNSW index provisioning to the active ChunkIndexStore,
// or gracefully no-ops when RAG/pgvector is disabled.
func (s *SearchService) EnsureHNSWIndex(ctx context.Context, indexName, embeddingModel string, embeddingDim int, admission *memory.Admission) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	ci := s.resolveChunkIndex()
	if ci == nil {
		return nil
	}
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
	return ci.EnsureHNSWIndex(ctx, indexName, embeddingModel, embeddingDim, leaseFn)
}

func normalizeUUIDList(ids []string) ([]string, error) {
	if len(ids) == 0 {
		return nil, nil
	}
	out := make([]string, 0, len(ids))
	seen := make(map[string]struct{}, len(ids))
	for _, raw := range ids {
		s := strings.TrimSpace(raw)
		if s == "" {
			continue
		}
		parsed, err := uuid.Parse(s)
		if err != nil {
			return nil, fmt.Errorf("%w: invalid space UUID %q", ErrInvalidInput, s)
		}
		norm := parsed.String()
		if _, exists := seen[norm]; exists {
			continue
		}
		seen[norm] = struct{}{}
		out = append(out, norm)
	}
	return out, nil
}

func normalizeStringList(items []string) []string {
	if len(items) == 0 {
		return nil
	}
	out := make([]string, 0, len(items))
	seen := make(map[string]struct{}, len(items))
	for _, raw := range items {
		s := strings.TrimSpace(raw)
		if s == "" {
			continue
		}
		if _, exists := seen[s]; exists {
			continue
		}
		seen[s] = struct{}{}
		out = append(out, s)
	}
	return out
}

func buildSnippet(content, query string, maxRunes int) string {
	clean := strings.TrimSpace(strings.Join(strings.Fields(content), " "))
	if clean == "" {
		return ""
	}
	runes := []rune(clean)
	if len(runes) <= maxRunes {
		return clean
	}

	lowerContent := strings.ToLower(clean)
	matchByte := -1
	for _, tok := range strings.Fields(strings.ToLower(query)) {
		if utf8.RuneCountInString(tok) < 2 {
			continue
		}
		if idx := strings.Index(lowerContent, tok); idx >= 0 {
			matchByte = idx
			break
		}
	}

	startRune := 0
	if matchByte > 0 {
		matchRune := utf8.RuneCountInString(lowerContent[:matchByte])
		startRune = matchRune - maxRunes/4
		if startRune < 0 {
			startRune = 0
		}
		if startRune+maxRunes > len(runes) {
			startRune = len(runes) - maxRunes
		}
	}
	endRune := startRune + maxRunes
	if endRune > len(runes) {
		endRune = len(runes)
	}

	var sb strings.Builder
	if startRune > 0 {
		sb.WriteString("…")
	}
	sb.WriteString(string(runes[startRune:endRune]))
	if endRune < len(runes) {
		sb.WriteString("…")
	}
	return sb.String()
}
