package ragpgvector

import (
	"errors"
	"fmt"
	"strings"

	"github.com/fdbase/fdbase/server/internal/platform/db"
)

var (
	ErrInvalidHNSWParam  = errors.New("ragpgvector: invalid HNSW parameter")
	ErrInvalidSearchSpec = errors.New("ragpgvector: invalid search specification")
)

// HNSWIndexSpec describes a model- and dimension-isolated partial HNSW index on a vector chunk table.
type HNSWIndexSpec struct {
	IndexName      string
	TableName      string // Required validated SQL table identifier
	EmbeddingModel string
	EmbeddingDim   int
	M              int // Defaults to 16
	EfConstruction int // Defaults to 64
}

// BuildHNSWIndexDDL constructs a safe CONCURRENTLY partial HNSW index statement with
// whitelisted identifiers and inlined embedding_model / embedding_dim literals.
func BuildHNSWIndexDDL(spec HNSWIndexSpec) (string, error) {
	if err := db.ValidateIdentifier(spec.IndexName); err != nil {
		return "", fmt.Errorf("index name: %w", err)
	}
	table := strings.TrimSpace(spec.TableName)
	if err := db.ValidateIdentifier(table); err != nil {
		return "", fmt.Errorf("table name: %w", err)
	}
	modelLit, err := db.InlineEmbeddingModelLiteral(spec.EmbeddingModel)
	if err != nil {
		return "", err
	}
	if err := db.ValidateEmbeddingDim(spec.EmbeddingDim); err != nil {
		return "", err
	}
	m := spec.M
	if m == 0 {
		m = 16
	}
	if m < 2 || m > 100 {
		return "", fmt.Errorf("%w: m=%d out of [2,100]", ErrInvalidHNSWParam, m)
	}
	ef := spec.EfConstruction
	if ef == 0 {
		ef = 64
	}
	if ef < 4 || ef > 1000 {
		return "", fmt.Errorf("%w: ef_construction=%d out of [4,1000]", ErrInvalidHNSWParam, ef)
	}

	return fmt.Sprintf(
		"CREATE INDEX CONCURRENTLY IF NOT EXISTS %s ON %s USING hnsw ((embedding::halfvec(%d)) halfvec_cosine_ops) WITH (m = %d, ef_construction = %d) WHERE embedding_model = %s AND embedding_dim = %d",
		spec.IndexName,
		table,
		spec.EmbeddingDim,
		m,
		ef,
		modelLit,
		spec.EmbeddingDim,
	), nil
}

// HybridSearchSpec configures the permission-prefixed RRF hybrid search SQL statement.
type HybridSearchSpec struct {
	TableName      string // Required validated SQL table identifier
	EmbeddingModel string
	EmbeddingDim   int
	CandidateLimit int // Per-branch LIMIT before RRF fusion; defaults to 40
	RRFK           int // RRF smoothing constant; defaults to 60
}

// HybridSearchPreamble returns the transaction-local PostgreSQL 17 settings required
// to guarantee partial HNSW index usage and bounded query latency.
func HybridSearchPreamble(efSearch int) []string {
	if efSearch <= 0 {
		efSearch = 64
	}
	return []string{
		"SET LOCAL statement_timeout = '30s'",
		"SET LOCAL plan_cache_mode = force_custom_plan",
		"SET LOCAL hnsw.iterative_scan = relaxed_order",
		"SET LOCAL hnsw.max_scan_tuples = 20000",
		fmt.Sprintf("SET LOCAL hnsw.ef_search = %d", efSearch),
	}
}

// BuildHybridSearchSQL builds the single-SQL permission-prefixed RRF hybrid search query.
// embedding_model and embedding_dim are strictly validated and inlined as constants so PG17
// matches the partial HNSW index instead of falling back to a sequential scan.
func BuildHybridSearchSQL(spec HybridSearchSpec) (string, error) {
	table := strings.TrimSpace(spec.TableName)
	if err := db.ValidateIdentifier(table); err != nil {
		return "", fmt.Errorf("table name: %w", err)
	}
	modelLit, err := db.InlineEmbeddingModelLiteral(spec.EmbeddingModel)
	if err != nil {
		return "", err
	}
	if err := db.ValidateEmbeddingDim(spec.EmbeddingDim); err != nil {
		return "", err
	}
	candLimit := spec.CandidateLimit
	if candLimit == 0 {
		candLimit = 40
	}
	if candLimit < 1 || candLimit > 500 {
		return "", fmt.Errorf("%w: candidate limit %d out of [1,500]", ErrInvalidSearchSpec, candLimit)
	}
	rrfK := spec.RRFK
	if rrfK == 0 {
		rrfK = 60
	}
	if rrfK < 1 || rrfK > 1000 {
		return "", fmt.Errorf("%w: rrf k %d out of [1,1000]", ErrInvalidSearchSpec, rrfK)
	}

	return fmt.Sprintf(`WITH vec_hits AS (
    SELECT id, ROW_NUMBER() OVER () AS vec_rank FROM (
        SELECT id FROM %s
        WHERE embedding_model = %s AND embedding_dim = %d AND space_id = ANY($2::uuid[])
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
    FROM %s d, lex_q
    WHERE lex_q.q IS NOT NULL AND d.space_id = ANY($2::uuid[]) AND d.search_tokens @@ lex_q.q
    LIMIT %d
),
rrf AS (
    SELECT COALESCE(v.id, l.id) AS id,
           COALESCE(1.0 / (%d + v.vec_rank), 0.0) + COALESCE(1.0 / (%d + l.lex_rank), 0.0) AS rrf_score
    FROM vec_hits v FULL OUTER JOIN lex_hits l ON v.id = l.id
)
SELECT c.id, c.space_id, c.source_provider, c.source_kind, c.source_uri, c.source_rev, c.chunk_index, c.heading_path, c.content, c.anchor_meta, r.rrf_score
FROM rrf r JOIN %s c ON c.id = r.id
ORDER BY r.rrf_score DESC LIMIT $4`,
		table, modelLit, spec.EmbeddingDim, spec.EmbeddingDim, spec.EmbeddingDim, candLimit,
		table, candLimit,
		rrfK, rrfK,
		table,
	), nil
}
