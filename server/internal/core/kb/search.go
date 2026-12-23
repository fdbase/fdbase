package kb

import (
	"context"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/platform/db"
	"github.com/realchendahuang/fdbase/server/internal/platform/memory"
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

	chunkMu       sync.RWMutex
	chunkIndex    db.ChunkIndexStore
	chunkIndexSet bool
}

// NewSearchService constructs a SearchService backed by a PG17 pgxpool.Pool.
func NewSearchService(pool *pgxpool.Pool) *SearchService {
	return &SearchService{pool: pool}
}

// NewSearchServiceWithIndex constructs a SearchService with an explicitly wired ChunkIndexStore
// (pass nil to explicitly run in pure native VFS mode without RAG).
func NewSearchServiceWithIndex(pool *pgxpool.Pool, store db.ChunkIndexStore) *SearchService {
	return &SearchService{
		pool:          pool,
		chunkIndex:    store,
		chunkIndexSet: true,
	}
}

// SetChunkIndex attaches (or detaches when nil) an optional ChunkIndexStore backend.
func (s *SearchService) SetChunkIndex(store db.ChunkIndexStore) {
	if s == nil {
		return
	}
	s.chunkMu.Lock()
	s.chunkIndex = store
	s.chunkIndexSet = true
	s.chunkMu.Unlock()
}

func (s *SearchService) resolveChunkIndex() db.ChunkIndexStore {
	if s == nil {
		return nil
	}
	s.chunkMu.RLock()
	ci := s.chunkIndex
	set := s.chunkIndexSet
	s.chunkMu.RUnlock()
	if set {
		return ci
	}
	return db.OpenChunkIndex(s.pool)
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

// HasPGVector reports whether the target PostgreSQL instance has pgvector installed
// (and an active RAG ChunkIndexStore is available).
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
	if ci := s.resolveChunkIndex(); ci != nil {
		installed := ci.HasPGVector(ctx)
		if installed {
			s.pgVectorState.Store(1)
		} else {
			s.pgVectorState.Store(2)
		}
		return installed
	}
	if s.pool == nil {
		return false
	}
	var installed bool
	if err := s.pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM pg_extension WHERE extname = 'vector')`).Scan(&installed); err != nil {
		return false
	}
	if installed {
		s.pgVectorState.Store(1)
		return true
	}
	s.pgVectorState.Store(2)
	return false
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

	topK := in.TopK
	if topK <= 0 {
		topK = DefaultSearchTopK
	}
	if topK > MaxSearchTopK {
		topK = MaxSearchTopK
	}

	if ci := s.resolveChunkIndex(); ci != nil {
		rawHits, err := ci.Search(ctx, db.ChunkSearchQuery{
			AllowedSpaceIDs: allowedSpaces,
			SourceProviders: in.SourceProviders,
			SourceKinds:     in.SourceKinds,
			Query:           in.Query,
			QueryEmbedding:  in.QueryEmbedding,
			EmbeddingModel:  in.EmbeddingModel,
			EmbeddingDim:    in.EmbeddingDim,
			TopK:            topK,
			CandidateLimit:  in.CandidateLimit,
			RRFK:            in.RRFK,
			EfSearch:        in.EfSearch,
		})
		if err != nil {
			return nil, err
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

	// Native VFS fallback when RAG plugin is absent/disabled: search active space_files by rel_path.
	return s.searchNativeSpaceFiles(ctx, allowedSpaces, normalizeStringList(in.SourceProviders), in.Query, topK)
}

func (s *SearchService) searchNativeSpaceFiles(
	ctx context.Context,
	allowedSpaces []string,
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

	rows, err := s.pool.Query(ctx, `
		SELECT sf.id::text, sf.space_id::text, sp.slug, sf.rel_path, COALESCE(sf.sha256, '')
		FROM space_files sf
		JOIN spaces sp ON sp.id = sf.space_id
		WHERE sf.space_id = ANY($1::uuid[])
		  AND sf.deleted_at IS NULL
		  AND sf.rel_path ILIKE '%' || $2 || '%'
		ORDER BY sf.updated_at DESC
		LIMIT $3
	`, allowedSpaces, q, topK)
	if err != nil {
		return nil, fmt.Errorf("kb: native space_files search: %w", err)
	}
	defer rows.Close()

	hits := make([]SearchHit, 0)
	for rows.Next() {
		var fileID, spaceID, spaceSlug, relPath, sha string
		if err := rows.Scan(&fileID, &spaceID, &spaceSlug, &relPath, &sha); err != nil {
			return nil, fmt.Errorf("kb: scan native space_files hit: %w", err)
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
			Snippet:        relPath,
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
	var leaseFn db.MemoryLeaseFunc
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
