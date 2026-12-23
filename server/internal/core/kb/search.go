package kb

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/platform/db"
	"github.com/realchendahuang/fdbase/server/internal/platform/memory"
)

const (
	defaultSnippetMaxRunes = 320
	// hnswDocumentChunksAdvisoryLockKey serializes CONCURRENTLY HNSW index DDL on
	// document_chunks across processes ("FDB_HNSW" in ASCII). PostgreSQL forbids
	// concurrent CREATE/DROP INDEX CONCURRENTLY on the same table (SQLSTATE 40P01).
	hnswDocumentChunksAdvisoryLockKey int64 = 0x4644425F484E5357
)

// hnswIndexDDLSem serializes in-process HNSW index DDL across all SearchService
// instances (including asynchronous refinery triggers and synchronous callers).
var hnswIndexDDLSem = make(chan struct{}, 1)

// SearchService executes permission-first dual-track FTS and RRF hybrid search
// over PostgreSQL 17 polymorphic document_chunks. When pgvector is not installed,
// hybrid search requests gracefully fall back to pure PostgreSQL FTS.
type SearchService struct {
	pool           *pgxpool.Pool
	pgVectorState  atomic.Int32 // 0=unknown, 1=installed, 2=absent
	ensuredIndexes sync.Map     // indexName -> struct{}
}

// NewSearchService constructs a SearchService backed by a PG17 pgxpool.Pool.
func NewSearchService(pool *pgxpool.Pool) *SearchService {
	return &SearchService{pool: pool}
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
}

// HasPGVector reports whether the target PostgreSQL instance has the pgvector extension installed.
func (s *SearchService) HasPGVector(ctx context.Context) bool {
	if s == nil || s.pool == nil {
		return s != nil && s.pgVectorState.Load() == 1
	}
	switch s.pgVectorState.Load() {
	case 1:
		return true
	case 2:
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

// Search executes permission-first retrieval across AllowedSpaceIDs:
//   - When QueryEmbedding is empty: runs dual-track FTS (CJK 2-gram + code subwords on 'simple'
//     combined with Latin/numeric stemming on 'english' via db.SplitSearchQuery).
//   - When QueryEmbedding is provided: runs single-SQL RRF hybrid search with sqlkit
//     whitelist-inlined embedding_model & embedding_dim constants and transaction-local
//     plan_cache_mode=force_custom_plan + hnsw.iterative_scan=relaxed_order.
//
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

	candLimit := in.CandidateLimit
	if candLimit <= 0 {
		candLimit = DefaultCandidateLimit
	}
	if candLimit > 500 {
		candLimit = 500
	}
	if candLimit < topK {
		candLimit = topK
	}

	rrfK := in.RRFK
	if rrfK <= 0 {
		rrfK = DefaultRRFK
	}
	efSearch := in.EfSearch
	if efSearch <= 0 {
		efSearch = DefaultHNSWEfSearch
	}

	providers := normalizeStringList(in.SourceProviders)
	kinds := normalizeStringList(in.SourceKinds)
	parts := db.SplitSearchQuery(in.Query)

	if len(in.QueryEmbedding) == 0 || !s.HasPGVector(ctx) {
		if parts.IsEmpty() {
			return []SearchHit{}, nil
		}
		return s.searchLexicalOnly(ctx, allowedSpaces, providers, kinds, parts, in.Query, topK)
	}

	return s.searchHybridRRF(ctx, allowedSpaces, providers, kinds, parts, in, topK, candLimit, rrfK, efSearch)
}

func (s *SearchService) searchLexicalOnly(
	ctx context.Context,
	allowedSpaces []string,
	providers []string,
	kinds []string,
	parts db.SearchQueryParts,
	rawQuery string,
	topK int,
) ([]SearchHit, error) {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{AccessMode: pgx.ReadOnly})
	if err != nil {
		return nil, fmt.Errorf("kb: begin lexical search tx: %w", err)
	}
	defer tx.Rollback(ctx)

	b := db.NewBuilder()
	b.WriteString(`WITH lex_q AS (
    SELECT COALESCE(
        NULLIF(plainto_tsquery('simple', `)
	b.WriteArg(parts.SimpleTerms)
	b.WriteString(`), ''::tsquery) || NULLIF(plainto_tsquery('english', `)
	b.WriteArg(parts.EnglishTerms)
	b.WriteString(`), ''::tsquery),
        NULLIF(plainto_tsquery('simple', `)
	b.WriteArg(parts.SimpleTerms)
	b.WriteString(`), ''::tsquery),
        NULLIF(plainto_tsquery('english', `)
	b.WriteArg(parts.EnglishTerms)
	b.WriteString(`), ''::tsquery)
    ) AS q
)
SELECT d.id::text, d.space_id::text, d.source_provider, d.source_kind, d.source_uri, d.source_rev,
       d.chunk_index, d.heading_path, d.content, d.anchor_meta,
       ts_rank_cd(d.search_tokens, lex_q.q)::float8 AS score
FROM document_chunks d, lex_q
WHERE lex_q.q IS NOT NULL
  AND d.space_id = ANY(`)
	b.WriteArg(allowedSpaces)
	b.WriteString(`::uuid[])`)

	if len(providers) > 0 {
		b.WriteString(` AND d.source_provider = ANY(`)
		b.WriteArg(providers)
		b.WriteString(`::text[])`)
	}
	if len(kinds) > 0 {
		b.WriteString(` AND d.source_kind = ANY(`)
		b.WriteArg(kinds)
		b.WriteString(`::text[])`)
	}

	b.WriteString(` AND d.search_tokens @@ lex_q.q
ORDER BY score DESC, d.created_at DESC
LIMIT `)
	b.WriteArg(topK)

	sqlStr, args := b.Build()

	var batch pgx.Batch
	batch.Queue(`SELECT set_config('statement_timeout', '30s', true)`)
	batch.Queue(sqlStr, args...)

	br := tx.SendBatch(ctx, &batch)
	if _, err := br.Exec(); err != nil {
		_ = br.Close()
		return nil, fmt.Errorf("kb: set search statement_timeout: %w", err)
	}
	rows, err := br.Query()
	if err != nil {
		_ = br.Close()
		return nil, fmt.Errorf("kb: lexical search query: %w", err)
	}
	hits, err := scanSearchHits(rows, rawQuery)
	if err != nil {
		_ = br.Close()
		return nil, err
	}
	if err := br.Close(); err != nil {
		return nil, fmt.Errorf("kb: close lexical search batch: %w", err)
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("kb: commit lexical search tx: %w", err)
	}
	return hits, nil
}

func (s *SearchService) searchHybridRRF(
	ctx context.Context,
	allowedSpaces []string,
	providers []string,
	kinds []string,
	parts db.SearchQueryParts,
	in SearchInput,
	topK int,
	candLimit int,
	rrfK int,
	efSearch int,
) ([]SearchHit, error) {
	dim := in.EmbeddingDim
	if dim == 0 {
		dim = len(in.QueryEmbedding)
	}
	if dim != len(in.QueryEmbedding) {
		return nil, fmt.Errorf("%w: embedding_dim=%d does not match query_embedding length=%d", ErrInvalidInput, dim, len(in.QueryEmbedding))
	}
	if err := db.ValidateEmbeddingModel(in.EmbeddingModel); err != nil {
		return nil, err
	}
	if err := db.ValidateEmbeddingDim(dim); err != nil {
		return nil, err
	}
	vecLit, err := formatVectorLiteral(in.QueryEmbedding)
	if err != nil {
		return nil, err
	}

	var sqlStr string
	var args []any

	if len(providers) == 0 && len(kinds) == 0 {
		sqlStr, err = db.BuildHybridSearchSQL(db.HybridSearchSpec{
			EmbeddingModel: in.EmbeddingModel,
			EmbeddingDim:   dim,
			CandidateLimit: candLimit,
			RRFK:           rrfK,
		})
		if err != nil {
			return nil, err
		}
		args = []any{vecLit, allowedSpaces, parts.SimpleTerms, topK, parts.EnglishTerms}
	} else {
		sqlStr, args, err = buildFilteredHybridSearchSQL(
			in.EmbeddingModel, dim, candLimit, rrfK,
			vecLit, allowedSpaces, parts.SimpleTerms, topK, parts.EnglishTerms,
			providers, kinds,
		)
		if err != nil {
			return nil, err
		}
	}

	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{AccessMode: pgx.ReadOnly})
	if err != nil {
		return nil, fmt.Errorf("kb: begin hybrid search tx: %w", err)
	}
	defer tx.Rollback(ctx)

	// Collapse 5 serial SET LOCAL RTTs + query RTT into a single pipelined pgx.Batch
	// using transaction-local set_config(..., true).
	var batch pgx.Batch
	batch.Queue(`
		SELECT
			set_config('statement_timeout', '30s', true),
			set_config('plan_cache_mode', 'force_custom_plan', true),
			set_config('hnsw.iterative_scan', 'relaxed_order', true),
			set_config('hnsw.max_scan_tuples', '20000', true),
			set_config('hnsw.ef_search', $1, true)
	`, strconv.Itoa(efSearch))
	batch.Queue(sqlStr, args...)

	br := tx.SendBatch(ctx, &batch)
	if _, err := br.Exec(); err != nil {
		_ = br.Close()
		if isMissingPGVectorError(err) {
			s.pgVectorState.Store(2)
			_ = tx.Rollback(ctx)
			if parts.IsEmpty() {
				return []SearchHit{}, nil
			}
			return s.searchLexicalOnly(ctx, allowedSpaces, providers, kinds, parts, in.Query, topK)
		}
		return nil, fmt.Errorf("kb: hybrid search preamble: %w", err)
	}

	rows, err := br.Query()
	if err != nil {
		_ = br.Close()
		if isMissingPGVectorError(err) {
			s.pgVectorState.Store(2)
			_ = tx.Rollback(ctx)
			if parts.IsEmpty() {
				return []SearchHit{}, nil
			}
			return s.searchLexicalOnly(ctx, allowedSpaces, providers, kinds, parts, in.Query, topK)
		}
		return nil, fmt.Errorf("kb: hybrid search query: %w", err)
	}
	hits, err := scanSearchHits(rows, in.Query)
	if err != nil {
		_ = br.Close()
		return nil, err
	}
	if err := br.Close(); err != nil {
		return nil, fmt.Errorf("kb: close hybrid search batch: %w", err)
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("kb: commit hybrid search tx: %w", err)
	}
	return hits, nil
}

func isMissingPGVectorError(err error) bool {
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) {
		switch pgErr.Code {
		case "42704", "42883": // undefined_object (type/guc), undefined_function/operator
			msg := strings.ToLower(pgErr.Message)
			if strings.Contains(msg, "vector") || strings.Contains(msg, "halfvec") || strings.Contains(msg, "hnsw") {
				return true
			}
		}
	}
	return false
}

// buildFilteredHybridSearchSQL mirrors db.BuildHybridSearchSQL while pushing
// source_provider / source_kind filters into both vec_hits and lex_hits CTEs,
// strictly inlining the validated embedding_model & embedding_dim constants.
func buildFilteredHybridSearchSQL(
	embeddingModel string,
	embeddingDim int,
	candLimit int,
	rrfK int,
	vecLit string,
	allowedSpaces []string,
	simpleTerms string,
	topK int,
	englishTerms string,
	providers []string,
	kinds []string,
) (string, []any, error) {
	modelLit, err := db.InlineEmbeddingModelLiteral(embeddingModel)
	if err != nil {
		return "", nil, err
	}
	if err := db.ValidateEmbeddingDim(embeddingDim); err != nil {
		return "", nil, err
	}

	args := []any{vecLit, allowedSpaces, simpleTerms, topK, englishTerms}
	var vecFilter, lexFilter strings.Builder
	if len(providers) > 0 {
		args = append(args, providers)
		pIdx := len(args)
		fmt.Fprintf(&vecFilter, " AND source_provider = ANY($%d::text[])", pIdx)
		fmt.Fprintf(&lexFilter, " AND d.source_provider = ANY($%d::text[])", pIdx)
	}
	if len(kinds) > 0 {
		args = append(args, kinds)
		kIdx := len(args)
		fmt.Fprintf(&vecFilter, " AND source_kind = ANY($%d::text[])", kIdx)
		fmt.Fprintf(&lexFilter, " AND d.source_kind = ANY($%d::text[])", kIdx)
	}

	sqlStr := fmt.Sprintf(`WITH vec_hits AS (
    SELECT id, ROW_NUMBER() OVER () AS vec_rank FROM (
        SELECT id FROM document_chunks
        WHERE embedding_model = %s AND embedding_dim = %d AND space_id = ANY($2::uuid[])%s
        ORDER BY embedding::halfvec(%d) <=> $1::halfvec(%d)
        LIMIT %d
    ) v
),
lex_q AS (
    SELECT COALESCE(
        NULLIF(plainto_tsquery('simple', $3), ''::tsquery) || NULLIF(plainto_tsquery('english', $5), ''::tsquery),
        NULLIF(plainto_tsquery('simple', $3), ''::tsquery),
        NULLIF(plainto_tsquery('english', $5), ''::tsquery)
    ) AS q
),
lex_hits AS (
    SELECT d.id, ROW_NUMBER() OVER (ORDER BY ts_rank_cd(d.search_tokens, lex_q.q) DESC) AS lex_rank
    FROM document_chunks d, lex_q
    WHERE lex_q.q IS NOT NULL AND d.space_id = ANY($2::uuid[])%s AND d.search_tokens @@ lex_q.q
    LIMIT %d
),
rrf AS (
    SELECT COALESCE(v.id, l.id) AS id,
           COALESCE(1.0 / (%d + v.vec_rank), 0.0) + COALESCE(1.0 / (%d + l.lex_rank), 0.0) AS rrf_score
    FROM vec_hits v FULL OUTER JOIN lex_hits l ON v.id = l.id
)
SELECT c.id::text, c.space_id::text, c.source_provider, c.source_kind, c.source_uri, c.source_rev,
       c.chunk_index, c.heading_path, c.content, c.anchor_meta, r.rrf_score::float8
FROM rrf r JOIN document_chunks c ON c.id = r.id
ORDER BY r.rrf_score DESC LIMIT $4`,
		modelLit, embeddingDim, vecFilter.String(), embeddingDim, embeddingDim, candLimit,
		lexFilter.String(), candLimit,
		rrfK, rrfK,
	)
	return sqlStr, args, nil
}

// EnsureHNSWIndex creates a model- and dimension-isolated partial HNSW index concurrently
// using dynamic maintenance_work_mem from the memory admission controller.
//
// PostgreSQL forbids multiple concurrent CREATE/DROP INDEX CONCURRENTLY statements
// against the same table (deadlock SQLSTATE 40P01). EnsureHNSWIndex therefore
// serializes DDL on document_chunks with both a context-aware in-process semaphore
// and a cross-process PostgreSQL session advisory lock, plus a bounded retry
// fallback on SQLSTATE 40P01 in case an external process executes concurrent DDL.
func (s *SearchService) EnsureHNSWIndex(ctx context.Context, indexName, embeddingModel string, embeddingDim int, admission *memory.Admission) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	ddl, err := db.BuildHNSWIndexDDL(db.HNSWIndexSpec{
		IndexName:      indexName,
		EmbeddingModel: embeddingModel,
		EmbeddingDim:   embeddingDim,
	})
	if err != nil {
		return err
	}

	// Fast path 0: gracefully no-op when pgvector is not installed on pure standard PG17.
	if !s.HasPGVector(ctx) {
		return nil
	}

	// Fast path 1: in-process cache hit after previous successful validation.
	if _, already := s.ensuredIndexes.Load(indexName); already {
		return nil
	}

	// Fast path 2: cheap read-only pg_index check avoids global DDL lock and 512MB admission lease
	// when a valid HNSW index already exists.
	if s.pool != nil {
		var isValid bool
		checkErr := s.pool.QueryRow(ctx, `
			SELECT i.indisvalid
			FROM pg_index i
			JOIN pg_class c ON c.oid = i.indexrelid
			JOIN pg_namespace n ON n.oid = c.relnamespace
			WHERE c.relname = $1 AND n.nspname = current_schema()
		`, indexName).Scan(&isValid)
		if checkErr == nil && isValid {
			s.ensuredIndexes.Store(indexName, struct{}{})
			return nil
		}
	}

	select {
	case hnswIndexDDLSem <- struct{}{}:
		defer func() { <-hnswIndexDDLSem }()
	case <-ctx.Done():
		return ctx.Err()
	}

	maintMem := "256MB"
	if admission != nil {
		lease, acqErr := admission.Acquire(ctx, memory.KindHNSW, 0)
		if acqErr != nil {
			return acqErr
		}
		defer lease.Release()
		maintMem = admission.MaintenanceWorkMem()
	}

	conn, err := s.pool.Acquire(ctx)
	if err != nil {
		return fmt.Errorf("kb: acquire conn for HNSW index: %w", err)
	}
	defer conn.Release()

	// Acquire cross-process session advisory lock BEFORE applying lock_timeout
	// so waiting behind another legitimate HNSW build respects ctx rather than 5s.
	if _, err := conn.Exec(ctx, "SELECT pg_advisory_lock($1)", hnswDocumentChunksAdvisoryLockKey); err != nil {
		return fmt.Errorf("kb: acquire HNSW DDL advisory lock: %w", err)
	}
	defer func() {
		unlockCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_, _ = conn.Exec(unlockCtx, "RESET lock_timeout")
		_, _ = conn.Exec(unlockCtx, "RESET maintenance_work_mem")
		if _, unlockErr := conn.Exec(unlockCtx, "SELECT pg_advisory_unlock($1)", hnswDocumentChunksAdvisoryLockKey); unlockErr != nil {
			// Close the underlying connection if unlock failed so a stale session
			// advisory lock can never leak back into the pool.
			_ = conn.Conn().Close(unlockCtx)
		}
	}()

	// Re-check validity after acquiring the advisory lock in case a concurrent node just built it.
	var validNow bool
	if err := conn.QueryRow(ctx, `
		SELECT i.indisvalid
		FROM pg_index i
		JOIN pg_class c ON c.oid = i.indexrelid
		JOIN pg_namespace n ON n.oid = c.relnamespace
		WHERE c.relname = $1 AND n.nspname = current_schema()
	`, indexName).Scan(&validNow); err == nil && validNow {
		s.ensuredIndexes.Store(indexName, struct{}{})
		return nil
	}

	// CREATE INDEX CONCURRENTLY cannot run inside a transaction block.
	if _, err := conn.Exec(ctx, "SET maintenance_work_mem = '"+maintMem+"'"); err != nil {
		return fmt.Errorf("kb: set maintenance_work_mem: %w", err)
	}
	if _, err := conn.Exec(ctx, "SET lock_timeout = '5s'"); err != nil {
		return fmt.Errorf("kb: set lock_timeout: %w", err)
	}

	const maxAttempts = 3
	var lastErr error
	for attempt := 1; attempt <= maxAttempts; attempt++ {
		if _, err := conn.Exec(ctx, ddl); err != nil {
			lastErr = err
			var pgErr *pgconn.PgError
			if errors.As(err, &pgErr) && pgErr.Code == "40P01" && attempt < maxAttempts {
				// Clean up any INVALID index remnant left by an aborted CONCURRENTLY build
				// before retrying with backoff.
				dropInvalidIndexIfPresent(ctx, conn, indexName)
				backoff := time.Duration(attempt) * 100 * time.Millisecond
				select {
				case <-time.After(backoff):
					continue
				case <-ctx.Done():
					return ctx.Err()
				}
			}
			return fmt.Errorf("kb: build HNSW index %s: %w", indexName, err)
		}
		s.ensuredIndexes.Store(indexName, struct{}{})
		return nil
	}
	return fmt.Errorf("kb: build HNSW index %s: %w", indexName, lastErr)
}

func dropInvalidIndexIfPresent(ctx context.Context, conn *pgxpool.Conn, indexName string) {
	if err := db.ValidateIdentifier(indexName); err != nil {
		return
	}
	var isValid bool
	err := conn.QueryRow(ctx, `
		SELECT i.indisvalid
		FROM pg_index i
		JOIN pg_class c ON c.oid = i.indexrelid
		JOIN pg_namespace n ON n.oid = c.relnamespace
		WHERE c.relname = $1 AND n.nspname = current_schema()
	`, indexName).Scan(&isValid)
	if err == nil && !isValid {
		_, _ = conn.Exec(ctx, "DROP INDEX IF EXISTS "+indexName)
	}
}

func scanSearchHits(rows pgx.Rows, rawQuery string) ([]SearchHit, error) {
	defer rows.Close()
	hits := make([]SearchHit, 0)
	for rows.Next() {
		var (
			id          string
			spaceID     string
			provider    string
			kind        string
			uri         string
			rev         string
			chunkIndex  int
			headingPath string
			content     string
			anchorRaw   []byte
			score       float64
		)
		if err := rows.Scan(
			&id, &spaceID, &provider, &kind, &uri, &rev,
			&chunkIndex, &headingPath, &content, &anchorRaw, &score,
		); err != nil {
			return nil, fmt.Errorf("kb: scan search hit: %w", err)
		}

		anchor := make(map[string]any)
		if len(anchorRaw) > 0 {
			_ = json.Unmarshal(anchorRaw, &anchor)
		}
		if anchor == nil {
			anchor = make(map[string]any)
		}

		hits = append(hits, SearchHit{
			ChunkID:        id,
			SpaceID:        spaceID,
			SourceProvider: provider,
			SourceKind:     kind,
			SourceURI:      uri,
			SourceRev:      rev,
			ChunkIndex:     chunkIndex,
			HeadingPath:    headingPath,
			Snippet:        buildSnippet(content, rawQuery, defaultSnippetMaxRunes),
			AnchorMeta:     anchor,
			Score:          score,
		})
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("kb: iterate search hits: %w", err)
	}
	return hits, nil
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

	// Try to center the snippet window around the first query term found in content.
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
