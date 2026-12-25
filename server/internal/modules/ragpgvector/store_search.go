package ragpgvector

import (
	"context"
	"fmt"
	"strconv"
	"strings"

	"github.com/jackc/pgx/v5"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/internal/platform/db"
)

// Search executes permission-first dual-track FTS or single-SQL RRF hybrid search over document_chunks.
func (s *Store) Search(ctx context.Context, in contracts.ChunkSearchQuery) ([]contracts.ChunkSearchHit, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if s == nil || s.pool == nil {
		return []contracts.ChunkSearchHit{}, nil
	}
	allowedSpaces, err := normalizeUUIDList(in.AllowedSpaceIDs)
	if err != nil {
		return nil, err
	}
	if len(allowedSpaces) == 0 {
		return []contracts.ChunkSearchHit{}, nil
	}

	topK := in.TopK
	if topK <= 0 {
		topK = defaultSearchTopK
	}
	if topK > maxSearchTopK {
		topK = maxSearchTopK
	}
	candLimit := in.CandidateLimit
	if candLimit <= 0 {
		candLimit = defaultCandidateLimit
	}
	if candLimit > 500 {
		candLimit = 500
	}
	if candLimit < topK {
		candLimit = topK
	}
	rrfK := in.RRFK
	if rrfK <= 0 {
		rrfK = defaultRRFK
	}
	efSearch := in.EfSearch
	if efSearch <= 0 {
		efSearch = defaultHNSWEfSearch
	}

	filterPrincipals := in.AllowedPrincipals != nil
	allowedPrincipals := normalizeStringList(in.AllowedPrincipals)
	if filterPrincipals && len(allowedPrincipals) == 0 {
		return []contracts.ChunkSearchHit{}, nil
	}

	providers := normalizeStringList(in.SourceProviders)
	kinds := normalizeStringList(in.SourceKinds)
	parts := db.SplitSearchQuery(in.Query)

	if len(in.QueryEmbedding) == 0 || !s.HasPGVector(ctx) {
		if parts.IsEmpty() {
			return []contracts.ChunkSearchHit{}, nil
		}
		return s.searchLexicalOnly(ctx, allowedSpaces, allowedPrincipals, filterPrincipals, providers, kinds, parts, topK)
	}
	return s.searchHybridRRF(ctx, allowedSpaces, allowedPrincipals, filterPrincipals, providers, kinds, parts, in, topK, candLimit, rrfK, efSearch)
}

func (s *Store) searchLexicalOnly(
	ctx context.Context,
	allowedSpaces []string,
	allowedPrincipals []string,
	filterPrincipals bool,
	providers []string,
	kinds []string,
	parts db.SearchQueryParts,
	topK int,
) ([]contracts.ChunkSearchHit, error) {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{AccessMode: pgx.ReadOnly})
	if err != nil {
		return nil, fmt.Errorf("ragpgvector: begin lexical search tx: %w", err)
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
	if filterPrincipals {
		b.WriteString(` AND (NOT (d.anchor_meta ? 'allowed_principals') OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(d.anchor_meta->'allowed_principals') AS p(val) WHERE p.val = ANY(`)
		b.WriteArg(allowedPrincipals)
		b.WriteString(`::text[])))`)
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
		return nil, fmt.Errorf("ragpgvector: set search statement_timeout: %w", err)
	}
	rows, err := br.Query()
	if err != nil {
		_ = br.Close()
		return nil, fmt.Errorf("ragpgvector: lexical search query: %w", err)
	}
	hits, err := scanChunkSearchHits(rows)
	if err != nil {
		_ = br.Close()
		return nil, err
	}
	if err := br.Close(); err != nil {
		return nil, fmt.Errorf("ragpgvector: close lexical search batch: %w", err)
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("ragpgvector: commit lexical search tx: %w", err)
	}
	return hits, nil
}

func (s *Store) searchHybridRRF(
	ctx context.Context,
	allowedSpaces []string,
	allowedPrincipals []string,
	filterPrincipals bool,
	providers []string,
	kinds []string,
	parts db.SearchQueryParts,
	in contracts.ChunkSearchQuery,
	topK int,
	candLimit int,
	rrfK int,
	efSearch int,
) ([]contracts.ChunkSearchHit, error) {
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

	if len(providers) == 0 && len(kinds) == 0 && !filterPrincipals {
		sqlStr, err = db.BuildHybridSearchSQL(db.HybridSearchSpec{
			TableName:      TableName,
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
		sqlStr, args, err = buildFilteredHybridSearchSQLWithPrincipals(
			in.EmbeddingModel, dim, candLimit, rrfK,
			vecLit, allowedSpaces, parts.SimpleTerms, topK, parts.EnglishTerms,
			providers, kinds, allowedPrincipals, filterPrincipals,
		)
		if err != nil {
			return nil, err
		}
	}

	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{AccessMode: pgx.ReadOnly})
	if err != nil {
		return nil, fmt.Errorf("ragpgvector: begin hybrid search tx: %w", err)
	}
	defer tx.Rollback(ctx)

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
				return []contracts.ChunkSearchHit{}, nil
			}
			return s.searchLexicalOnly(ctx, allowedSpaces, allowedPrincipals, filterPrincipals, providers, kinds, parts, topK)
		}
		return nil, fmt.Errorf("ragpgvector: hybrid search preamble: %w", err)
	}
	rows, err := br.Query()
	if err != nil {
		_ = br.Close()
		if isMissingPGVectorError(err) {
			s.pgVectorState.Store(2)
			_ = tx.Rollback(ctx)
			if parts.IsEmpty() {
				return []contracts.ChunkSearchHit{}, nil
			}
			return s.searchLexicalOnly(ctx, allowedSpaces, allowedPrincipals, filterPrincipals, providers, kinds, parts, topK)
		}
		return nil, fmt.Errorf("ragpgvector: hybrid search query: %w", err)
	}
	hits, err := scanChunkSearchHits(rows)
	if err != nil {
		_ = br.Close()
		return nil, err
	}
	if err := br.Close(); err != nil {
		return nil, fmt.Errorf("ragpgvector: close hybrid search batch: %w", err)
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("ragpgvector: commit hybrid search tx: %w", err)
	}
	return hits, nil
}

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
	return buildFilteredHybridSearchSQLWithPrincipals(
		embeddingModel, embeddingDim, candLimit, rrfK,
		vecLit, allowedSpaces, simpleTerms, topK, englishTerms,
		providers, kinds, nil, false,
	)
}

func buildFilteredHybridSearchSQLWithPrincipals(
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
	allowedPrincipals []string,
	filterPrincipals bool,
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
	if filterPrincipals {
		args = append(args, allowedPrincipals)
		prIdx := len(args)
		fmt.Fprintf(&vecFilter, " AND (NOT (anchor_meta ? 'allowed_principals') OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(anchor_meta->'allowed_principals') AS p(val) WHERE p.val = ANY($%d::text[])))", prIdx)
		fmt.Fprintf(&lexFilter, " AND (NOT (d.anchor_meta ? 'allowed_principals') OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(d.anchor_meta->'allowed_principals') AS p(val) WHERE p.val = ANY($%d::text[])))", prIdx)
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

func scanChunkSearchHits(rows pgx.Rows) ([]contracts.ChunkSearchHit, error) {
	defer rows.Close()
	hits := make([]contracts.ChunkSearchHit, 0)
	for rows.Next() {
		var (
			hit       contracts.ChunkSearchHit
			anchorRaw []byte
		)
		if err := rows.Scan(
			&hit.ID, &hit.SpaceID, &hit.SourceProvider, &hit.SourceKind, &hit.SourceURI, &hit.SourceRev,
			&hit.ChunkIndex, &hit.HeadingPath, &hit.Content, &anchorRaw, &hit.Score,
		); err != nil {
			return nil, fmt.Errorf("ragpgvector: scan search hit: %w", err)
		}
		hit.AnchorMeta = decodeAnchorMap(anchorRaw)
		hits = append(hits, hit)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("ragpgvector: iterate search hits: %w", err)
	}
	return hits, nil
}
