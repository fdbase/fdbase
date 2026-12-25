package ragpgvector

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"

	"github.com/fdbase/fdbase/server/internal/platform/db"
	"github.com/fdbase/fdbase/server/internal/platform/memory"
)

const (
	// TableName is the PostgreSQL polymorphic chunk/vector table owned exclusively by ext-rag-pgvector.
	TableName = "document_chunks"

	// hnswAdvisoryLockKey serializes CONCURRENTLY HNSW index DDL on document_chunks across
	// processes ("FDB_HNSW" in ASCII). PostgreSQL forbids concurrent CREATE/DROP INDEX CONCURRENTLY
	// on the same table (SQLSTATE 40P01).
	hnswAdvisoryLockKey int64 = 0x4644425F484E5357

	defaultSearchTopK     = 10
	maxSearchTopK         = 50
	defaultCandidateLimit = 40
	defaultRRFK           = 60
	defaultHNSWEfSearch   = 64
)

var (
	// ErrInvalidInput indicates malformed query or indexing parameters.
	ErrInvalidInput = errors.New("ragpgvector: invalid input")

	// hnswDDLSem serializes in-process HNSW index DDL across all Store instances.
	hnswDDLSem = make(chan struct{}, 1)
)

// Compile-time assertion that Store implements the contracts.ChunkIndexStore SPI.
var _ contracts.ChunkIndexStore = (*Store)(nil)

// Store is the sole owner of all PostgreSQL `document_chunks` read/write/index/HNSW SQL.
// When pgvector is absent on a standard PG17 host, vector/HNSW paths automatically degrade
// cleanly to dual-track PostgreSQL FTS (`simple` || `english`).
type Store struct {
	pool           *pgxpool.Pool
	directPool     *pgxpool.Pool
	admission      *memory.Admission
	pgVectorState  atomic.Int32 // 0=unknown, 1=installed, 2=absent
	ensuredIndexes sync.Map     // indexName -> struct{}
}

// NewStore constructs a PG17/pgvector-backed ChunkIndexStore using pool for both
// transactional queries and DDL fallback when no separate Direct DSN pool is configured.
func NewStore(pool *pgxpool.Pool, admission *memory.Admission) *Store {
	return NewStoreWithPools(pool, nil, admission)
}

// NewStoreWithPools constructs a PG17/pgvector-backed ChunkIndexStore with explicit
// Pooled (OLTP/search) and Direct (session advisory lock, SET, CREATE INDEX CONCURRENTLY) pools.
func NewStoreWithPools(pool, directPool *pgxpool.Pool, admission *memory.Admission) *Store {
	if directPool == nil {
		directPool = pool
	}
	return &Store{
		pool:       pool,
		directPool: directPool,
		admission:  admission,
	}
}

// DirectPool returns the dedicated Direct DSN pool used for non-transactional DDL,
// falling back to Pool when DirectPool was not explicitly configured.
func (s *Store) DirectPool() *pgxpool.Pool {
	return s.ddlPool()
}

func (s *Store) ddlPool() *pgxpool.Pool {
	if s == nil {
		return nil
	}
	if s.directPool != nil {
		return s.directPool
	}
	return s.pool
}

// SetPGVectorAvailable overrides cached pgvector capability detection (useful for startup wiring or tests).
func (s *Store) SetPGVectorAvailable(available bool) {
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
func (s *Store) HasPGVector(ctx context.Context) bool {
	probePool := s.ddlPool()
	if s == nil || probePool == nil {
		return s != nil && s.pgVectorState.Load() == 1
	}
	switch s.pgVectorState.Load() {
	case 1:
		return true
	case 2:
		return false
	}
	var installed bool
	if err := probePool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM pg_extension WHERE extname = 'vector')`).Scan(&installed); err != nil {
		return false
	}
	if installed {
		s.pgVectorState.Store(1)
		return true
	}
	s.pgVectorState.Store(2)
	return false
}

// ReplaceSourceChunks atomically replaces all chunks for (space_id, source_provider, source_uri)
// using a single batched UNNEST upsert transaction. Pure FTS writes omit the ::vector cast so
// standard PG17 without pgvector works cleanly.
func (s *Store) ReplaceSourceChunks(ctx context.Context, spaceID, provider, sourceURI string, chunks []contracts.ChunkRecord) (int, error) {
	if err := ctx.Err(); err != nil {
		return 0, err
	}
	if s == nil || s.pool == nil {
		return 0, nil
	}
	spaceID = strings.TrimSpace(spaceID)
	provider = strings.TrimSpace(provider)
	sourceURI = strings.TrimSpace(sourceURI)
	if spaceID == "" || provider == "" || sourceURI == "" {
		return 0, fmt.Errorf("%w: space_id, source_provider, and source_uri are required", ErrInvalidInput)
	}

	type preparedChunk struct {
		chunkIndex       int
		parentChunkIndex int
		blockType        string
		headingPath      string
		content          string
		anchorJSON       string
		sourceKind       string
		sourceRev        string
		embLit           string
		embDim           int
		embModel         string
		hasEmb           bool
		simpleTerms      string
		englishTerms     string
	}

	prepared := make([]preparedChunk, 0, len(chunks))
	idxByChunkIndex := make(map[int]int, len(chunks))
	hasAnyEmbedding := false

	for i, ch := range chunks {
		anchorJSON, err := marshalAnchorMap(ch.AnchorMeta)
		if err != nil {
			return 0, fmt.Errorf("ragpgvector: marshal anchor_meta: %w", err)
		}

		simpleTerms := ch.SimpleTerms
		englishTerms := ch.EnglishTerms
		if simpleTerms == "" && englishTerms == "" {
			tokenSource := strings.TrimSpace(strings.Join([]string{ch.HeadingPath, ch.Content}, " "))
			parts := db.SplitSearchQuery(tokenSource)
			simpleTerms = parts.SimpleTerms
			englishTerms = parts.EnglishTerms
		}

		var embLit string
		var embDim int
		var embModel string
		var hasEmb bool
		if len(ch.Embedding) > 0 {
			dim := ch.EmbeddingDim
			if dim <= 0 {
				dim = len(ch.Embedding)
			}
			if err := db.ValidateEmbeddingModel(ch.EmbeddingModel); err != nil {
				return 0, err
			}
			if err := db.ValidateEmbeddingDim(dim); err != nil {
				return 0, err
			}
			vecLit, err := formatVectorLiteral(ch.Embedding)
			if err != nil {
				return 0, fmt.Errorf("ragpgvector: format chunk %d embedding: %w", i, err)
			}
			embLit = vecLit
			embDim = dim
			embModel = ch.EmbeddingModel
			hasEmb = true
			hasAnyEmbedding = true
		}

		parentIdx := ch.ParentChunkIndex
		if parentIdx == 0 && ch.ChunkIndex == 0 {
			parentIdx = -1
		}
		blockType := strings.TrimSpace(ch.BlockType)
		if blockType == "" {
			blockType = "paragraph"
		}
		kind := strings.TrimSpace(ch.SourceKind)
		if kind == "" {
			kind = "file"
		}

		pc := preparedChunk{
			chunkIndex:       ch.ChunkIndex,
			parentChunkIndex: parentIdx,
			blockType:        blockType,
			headingPath:      ch.HeadingPath,
			content:          ch.Content,
			anchorJSON:       anchorJSON,
			sourceKind:       kind,
			sourceRev:        ch.SourceRev,
			embLit:           embLit,
			embDim:           embDim,
			embModel:         embModel,
			hasEmb:           hasEmb,
			simpleTerms:      simpleTerms,
			englishTerms:     englishTerms,
		}
		if prevIdx, exists := idxByChunkIndex[ch.ChunkIndex]; exists {
			prepared[prevIdx] = pc
		} else {
			idxByChunkIndex[ch.ChunkIndex] = len(prepared)
			prepared = append(prepared, pc)
		}
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return 0, fmt.Errorf("ragpgvector: begin replace tx: %w", err)
	}
	defer tx.Rollback(ctx)

	var batch pgx.Batch
	batch.Queue(`
		DELETE FROM document_chunks
		WHERE space_id = $1::uuid AND source_provider = $2 AND source_uri = $3
	`, spaceID, provider, sourceURI)

	if len(prepared) > 0 {
		n := len(prepared)
		sourceKinds := make([]string, n)
		sourceRevs := make([]string, n)
		chunkIndexes := make([]int32, n)
		parentIndexes := make([]int32, n)
		blockTypes := make([]string, n)
		headingPaths := make([]string, n)
		contents := make([]string, n)
		anchorMetas := make([]string, n)
		simpleTerms := make([]string, n)
		englishTerms := make([]string, n)

		for i, pc := range prepared {
			sourceKinds[i] = pc.sourceKind
			sourceRevs[i] = pc.sourceRev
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
					embModels[i] = pc.embModel
				}
			}
			batch.Queue(`
				INSERT INTO document_chunks (
					space_id, source_provider, source_kind, source_uri, source_rev,
					chunk_index, parent_chunk_index, block_type, heading_path, content, anchor_meta,
					embedding, embedding_dim, embedding_model, search_tokens
				)
				SELECT
					$1::uuid, $2, u.source_kind, $3, u.source_rev,
					u.chunk_index, u.parent_chunk_index, u.block_type, u.heading_path, u.content, u.anchor_meta::jsonb,
					NULLIF(u.emb_lit, '')::vector, u.emb_dim, u.emb_model,
					to_tsvector('simple', u.simple_terms) || to_tsvector('english', u.english_terms)
				FROM unnest(
					$4::text[], $5::text[],
					$6::int[], $7::int[], $8::text[], $9::text[], $10::text[], $11::text[],
					$12::text[], $13::int[], $14::text[], $15::text[], $16::text[]
				) AS u(
					source_kind, source_rev,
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
				spaceID, provider, sourceURI,
				sourceKinds, sourceRevs,
				chunkIndexes, parentIndexes, blockTypes, headingPaths, contents, anchorMetas,
				embLits, embDims, embModels, simpleTerms, englishTerms,
			)
		} else {
			batch.Queue(`
				INSERT INTO document_chunks (
					space_id, source_provider, source_kind, source_uri, source_rev,
					chunk_index, parent_chunk_index, block_type, heading_path, content, anchor_meta,
					embedding_dim, embedding_model, search_tokens
				)
				SELECT
					$1::uuid, $2, u.source_kind, $3, u.source_rev,
					u.chunk_index, u.parent_chunk_index, u.block_type, u.heading_path, u.content, u.anchor_meta::jsonb,
					NULL::int, '',
					to_tsvector('simple', u.simple_terms) || to_tsvector('english', u.english_terms)
				FROM unnest(
					$4::text[], $5::text[],
					$6::int[], $7::int[], $8::text[], $9::text[], $10::text[], $11::text[],
					$12::text[], $13::text[]
				) AS u(
					source_kind, source_rev,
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
				spaceID, provider, sourceURI,
				sourceKinds, sourceRevs,
				chunkIndexes, parentIndexes, blockTypes, headingPaths, contents, anchorMetas,
				simpleTerms, englishTerms,
			)
		}
	}

	br := tx.SendBatch(ctx, &batch)
	if _, err := br.Exec(); err != nil {
		_ = br.Close()
		return 0, fmt.Errorf("ragpgvector: delete prior chunks: %w", err)
	}
	if len(prepared) > 0 {
		if _, err := br.Exec(); err != nil {
			_ = br.Close()
			return 0, fmt.Errorf("ragpgvector: batch upsert %d chunks: %w", len(prepared), err)
		}
	}
	if err := br.Close(); err != nil {
		return 0, fmt.Errorf("ragpgvector: close replace batch: %w", err)
	}
	if err := tx.Commit(ctx); err != nil {
		return 0, fmt.Errorf("ragpgvector: commit replace tx: %w", err)
	}
	return len(prepared), nil
}

// UpsertChunk atomically upserts a single polymorphic chunk and returns its UUID.
func (s *Store) UpsertChunk(ctx context.Context, chunk contracts.ChunkRecord) (string, error) {
	if s == nil || s.pool == nil {
		return "", nil
	}
	if _, err := uuid.Parse(strings.TrimSpace(chunk.SpaceID)); err != nil {
		return "", fmt.Errorf("%w: invalid space_id", ErrInvalidInput)
	}
	anchorJSON, err := marshalAnchorMap(chunk.AnchorMeta)
	if err != nil {
		return "", fmt.Errorf("ragpgvector: marshal anchor_meta: %w", err)
	}
	simpleTerms := chunk.SimpleTerms
	englishTerms := chunk.EnglishTerms
	if simpleTerms == "" && englishTerms == "" {
		ftsSource := strings.TrimSpace(strings.Join([]string{chunk.HeadingPath, chunk.Content}, " "))
		parts := db.SplitSearchQuery(ftsSource)
		simpleTerms = parts.SimpleTerms
		englishTerms = parts.EnglishTerms
	}

	var chunkID string
	err = s.pool.QueryRow(ctx, `
		INSERT INTO document_chunks (
			space_id, source_provider, source_kind, source_uri, source_rev,
			chunk_index, heading_path, content, anchor_meta, search_tokens
		)
		VALUES (
			$1::uuid, $2, $3, $4, $5,
			$6, $7, $8, $9::jsonb,
			to_tsvector('simple', $10) || to_tsvector('english', $11)
		)
		ON CONFLICT (space_id, source_provider, source_uri, chunk_index)
		DO UPDATE SET
			source_kind = EXCLUDED.source_kind,
			source_rev = EXCLUDED.source_rev,
			heading_path = EXCLUDED.heading_path,
			content = EXCLUDED.content,
			anchor_meta = EXCLUDED.anchor_meta,
			search_tokens = EXCLUDED.search_tokens,
			created_at = now()
		RETURNING id::text
	`,
		chunk.SpaceID, chunk.SourceProvider, chunk.SourceKind, chunk.SourceURI, chunk.SourceRev,
		chunk.ChunkIndex, chunk.HeadingPath, chunk.Content, anchorJSON,
		simpleTerms, englishTerms,
	).Scan(&chunkID)
	if err != nil {
		return "", fmt.Errorf("ragpgvector: upsert chunk: %w", err)
	}
	return chunkID, nil
}

var bulkStageColumns = []string{
	"space_id",
	"source_provider",
	"source_kind",
	"source_uri",
	"source_rev",
	"chunk_index",
	"heading_path",
	"content",
	"anchor_meta",
	"simple_terms",
	"english_terms",
}

// BulkReplaceChunks atomically deletes deleteURIs (if any) and COPY-loads chunks via a
// transaction-scoped staging table with dual-track FTS (`simple` || `english`).
func (s *Store) BulkReplaceChunks(ctx context.Context, spaceID, provider string, deleteURIs []string, chunks []contracts.ChunkRecord) (int, error) {
	if err := ctx.Err(); err != nil {
		return 0, err
	}
	if s == nil || s.pool == nil || (len(deleteURIs) == 0 && len(chunks) == 0) {
		return 0, nil
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return 0, fmt.Errorf("ragpgvector: begin bulk replace tx: %w", err)
	}
	defer tx.Rollback(ctx)

	if len(deleteURIs) > 0 {
		if _, err := tx.Exec(ctx, `
			DELETE FROM document_chunks
			WHERE space_id = $1::uuid
			  AND source_provider = $2
			  AND source_uri = ANY($3::text[])
		`, spaceID, provider, deleteURIs); err != nil {
			return 0, fmt.Errorf("ragpgvector: delete prior bulk URIs: %w", err)
		}
	}

	var copied int64
	if len(chunks) > 0 {
		if _, err := tx.Exec(ctx, `
			CREATE TEMP TABLE IF NOT EXISTS _rag_chunk_stage (
				space_id        UUID NOT NULL,
				source_provider TEXT NOT NULL,
				source_kind     TEXT NOT NULL,
				source_uri      TEXT NOT NULL,
				source_rev      TEXT NOT NULL,
				chunk_index     INT NOT NULL,
				heading_path    TEXT NOT NULL,
				content         TEXT NOT NULL,
				anchor_meta     JSONB NOT NULL,
				simple_terms    TEXT NOT NULL,
				english_terms   TEXT NOT NULL
			) ON COMMIT DROP
		`); err != nil {
			return 0, fmt.Errorf("ragpgvector: create temp chunk stage: %w", err)
		}
		if _, err := tx.Exec(ctx, `TRUNCATE _rag_chunk_stage`); err != nil {
			return 0, fmt.Errorf("ragpgvector: truncate temp chunk stage: %w", err)
		}

		copyRows := make([][]any, len(chunks))
		for i, ch := range chunks {
			anchorJSON, mErr := marshalAnchorMap(ch.AnchorMeta)
			if mErr != nil {
				return 0, fmt.Errorf("ragpgvector: marshal bulk anchor_meta: %w", mErr)
			}
			simpleTerms := ch.SimpleTerms
			englishTerms := ch.EnglishTerms
			if simpleTerms == "" && englishTerms == "" {
				parts := db.SplitSearchQuery(strings.TrimSpace(ch.HeadingPath + " " + ch.Content))
				simpleTerms = parts.SimpleTerms
				englishTerms = parts.EnglishTerms
			}
			spID := ch.SpaceID
			if spID == "" {
				spID = spaceID
			}
			prov := ch.SourceProvider
			if prov == "" {
				prov = provider
			}
			copyRows[i] = []any{
				spID, prov, ch.SourceKind, ch.SourceURI, ch.SourceRev,
				ch.ChunkIndex, ch.HeadingPath, ch.Content, anchorJSON,
				simpleTerms, englishTerms,
			}
		}

		copied, err = tx.CopyFrom(
			ctx,
			pgx.Identifier{"_rag_chunk_stage"},
			bulkStageColumns,
			pgx.CopyFromRows(copyRows),
		)
		if err != nil {
			return 0, fmt.Errorf("ragpgvector: copy chunks into stage: %w", err)
		}

		if _, err := tx.Exec(ctx, `
			INSERT INTO document_chunks (
				space_id, source_provider, source_kind, source_uri, source_rev,
				chunk_index, heading_path, content, anchor_meta, search_tokens
			)
			SELECT
				space_id, source_provider, source_kind, source_uri, source_rev,
				chunk_index, heading_path, content, anchor_meta,
				to_tsvector('simple', simple_terms) || to_tsvector('english', english_terms)
			FROM _rag_chunk_stage
			ON CONFLICT (space_id, source_provider, source_uri, chunk_index)
			DO UPDATE SET
				source_kind = EXCLUDED.source_kind,
				source_rev = EXCLUDED.source_rev,
				heading_path = EXCLUDED.heading_path,
				content = EXCLUDED.content,
				anchor_meta = EXCLUDED.anchor_meta,
				search_tokens = EXCLUDED.search_tokens,
				created_at = now()
		`); err != nil {
			return 0, fmt.Errorf("ragpgvector: flush staged chunks: %w", err)
		}
	}

	if err := tx.Commit(ctx); err != nil {
		return 0, fmt.Errorf("ragpgvector: commit bulk replace tx: %w", err)
	}
	return int(copied), nil
}

// DeleteByURIs removes all chunks for the specified URIs and returns the count of distinct URIs removed.
func (s *Store) DeleteByURIs(ctx context.Context, spaceID, provider string, uris []string) (int, error) {
	if s == nil || s.pool == nil || len(uris) == 0 {
		return 0, nil
	}
	var distinctDeleted int
	err := s.pool.QueryRow(ctx, `
		WITH deleted AS (
			DELETE FROM document_chunks
			WHERE space_id = $1::uuid
			  AND source_provider = $2
			  AND source_uri = ANY($3::text[])
			RETURNING source_uri
		)
		SELECT COUNT(DISTINCT source_uri)::int FROM deleted
	`, spaceID, provider, uris).Scan(&distinctDeleted)
	if err != nil {
		return 0, fmt.Errorf("ragpgvector: delete by URIs: %w", err)
	}
	return distinctDeleted, nil
}

// DeleteByRelPathSubtree removes all chunks whose anchor_meta.rel_path matches relPathPrefix
// or lies inside that folder subtree.
func (s *Store) DeleteByRelPathSubtree(ctx context.Context, spaceID, provider, relPathPrefix string) (int, error) {
	clean := strings.TrimPrefix(strings.TrimSuffix(strings.TrimSpace(relPathPrefix), "/"), "/")
	if s == nil || s.pool == nil || clean == "" {
		return 0, nil
	}
	prefixLike := escapeLikePrefix(clean) + "/%"
	var distinctDeleted int
	err := s.pool.QueryRow(ctx, `
		WITH deleted AS (
			DELETE FROM document_chunks
			WHERE space_id = $1::uuid
			  AND source_provider = $2
			  AND (anchor_meta->>'rel_path' = $3 OR anchor_meta->>'rel_path' LIKE $4 ESCAPE '\')
			RETURNING source_uri
		)
		SELECT COUNT(DISTINCT source_uri)::int FROM deleted
	`, spaceID, provider, clean, prefixLike).Scan(&distinctDeleted)
	if err != nil {
		return 0, fmt.Errorf("ragpgvector: delete by rel_path subtree: %w", err)
	}
	return distinctDeleted, nil
}

// DeleteByURIPrefix deletes all chunks matching a LIKE prefix for (space_id, provider, optional kind).
func (s *Store) DeleteByURIPrefix(ctx context.Context, spaceID, provider, sourceKind, uriPrefix string) error {
	if s == nil || s.pool == nil {
		return nil
	}
	if sourceKind != "" {
		_, err := s.pool.Exec(ctx, `
			DELETE FROM document_chunks
			WHERE space_id = $1::uuid
			  AND source_provider = $2
			  AND source_kind = $3
			  AND source_uri LIKE $4
		`, spaceID, provider, sourceKind, uriPrefix)
		return err
	}
	_, err := s.pool.Exec(ctx, `
		DELETE FROM document_chunks
		WHERE space_id = $1::uuid
		  AND source_provider = $2
		  AND source_uri LIKE $3
	`, spaceID, provider, uriPrefix)
	return err
}

// DeleteByProvider purges all chunks in spaceID for provider (or all providers when provider is empty).
func (s *Store) DeleteByProvider(ctx context.Context, spaceID, provider string) error {
	if s == nil || s.pool == nil {
		return nil
	}
	if strings.TrimSpace(provider) == "" {
		_, err := s.pool.Exec(ctx, `DELETE FROM document_chunks WHERE space_id = $1::uuid`, spaceID)
		return err
	}
	_, err := s.pool.Exec(ctx, `
		DELETE FROM document_chunks
		WHERE space_id = $1::uuid AND source_provider = $2
	`, spaceID, provider)
	return err
}

// DeleteByMeta purges chunks matching any URI LIKE prefix or an anchor_meta JSON key/value.
func (s *Store) DeleteByMeta(ctx context.Context, spaceID, provider string, uriPrefixes []string, metaKey, metaVal string) error {
	if s == nil || s.pool == nil {
		return nil
	}
	if metaKey != "" {
		if err := db.ValidateIdentifier(metaKey); err != nil {
			return fmt.Errorf("ragpgvector: invalid meta key: %w", err)
		}
	}
	var conds []string
	args := []any{spaceID, provider}
	for _, p := range uriPrefixes {
		if p == "" {
			continue
		}
		args = append(args, p)
		conds = append(conds, fmt.Sprintf("source_uri LIKE $%d", len(args)))
	}
	if metaKey != "" && metaVal != "" {
		args = append(args, metaKey, metaVal)
		conds = append(conds, fmt.Sprintf("anchor_meta->>$%d = $%d", len(args)-1, len(args)))
	}
	if len(conds) == 0 {
		return nil
	}
	sqlStr := `DELETE FROM document_chunks WHERE space_id = $1::uuid AND source_provider = $2 AND (` + strings.Join(conds, " OR ") + `)`
	_, err := s.pool.Exec(ctx, sqlStr, args...)
	return err
}

// RewriteRelPath updates anchor_meta.rel_path for a single moved VFS file.
func (s *Store) RewriteRelPath(ctx context.Context, spaceID, provider, sourceURI, oldRelPath, newRelPath string) error {
	if s == nil || s.pool == nil {
		return nil
	}
	_, err := s.pool.Exec(ctx, `
		UPDATE document_chunks
		SET anchor_meta = jsonb_set(COALESCE(anchor_meta, '{}'::jsonb), '{rel_path}', to_jsonb($3::text), true)
		WHERE space_id = $1::uuid AND source_provider = $2
		  AND (source_uri = $4 OR ($5 <> '' AND anchor_meta->>'rel_path' = $5))
	`, spaceID, provider, newRelPath, sourceURI, oldRelPath)
	return err
}

// RewriteRelPathSubtree rewrites anchor_meta.rel_path for all chunks under a moved folder subtree.
func (s *Store) RewriteRelPathSubtree(ctx context.Context, spaceID, provider, oldPrefix, newPrefix string) error {
	if s == nil || s.pool == nil {
		return nil
	}
	srcPrefixLike := escapeLikePrefix(oldPrefix) + "/%"
	_, err := s.pool.Exec(ctx, `
		UPDATE document_chunks
		SET anchor_meta = jsonb_set(
			COALESCE(anchor_meta, '{}'::jsonb),
			'{rel_path}',
			to_jsonb(($3 || substr(anchor_meta->>'rel_path', char_length($2) + 1))::text),
			true
		)
		WHERE space_id = $1::uuid
		  AND source_provider = $5
		  AND (anchor_meta->>'rel_path' = $2 OR anchor_meta->>'rel_path' LIKE $4 ESCAPE '\')
	`, spaceID, oldPrefix, newPrefix, srcPrefixLike, provider)
	return err
}

// ListSourceChunks returns ordered chunks for a single (space_id, provider, source_uri).
func (s *Store) ListSourceChunks(ctx context.Context, spaceID, provider, sourceURI string) ([]contracts.ChunkRecord, error) {
	if s == nil || s.pool == nil {
		return []contracts.ChunkRecord{}, nil
	}
	rows, err := s.pool.Query(ctx, `
		SELECT chunk_index, parent_chunk_index, block_type, heading_path, content, anchor_meta
		FROM document_chunks
		WHERE space_id = $1::uuid AND source_provider = $2 AND source_uri = $3
		ORDER BY chunk_index ASC
	`, spaceID, provider, sourceURI)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]contracts.ChunkRecord, 0)
	for rows.Next() {
		var rec contracts.ChunkRecord
		var anchorRaw []byte
		if err := rows.Scan(&rec.ChunkIndex, &rec.ParentChunkIndex, &rec.BlockType, &rec.HeadingPath, &rec.Content, &anchorRaw); err != nil {
			continue
		}
		rec.SpaceID = spaceID
		rec.SourceProvider = provider
		rec.SourceURI = sourceURI
		rec.AnchorMeta = decodeAnchorMap(anchorRaw)
		out = append(out, rec)
	}
	return out, rows.Err()
}

// LookupFirstByURIs returns the first indexed chunk matching any URI in uris within spaceID.
func (s *Store) LookupFirstByURIs(ctx context.Context, spaceID string, uris []string) (contracts.ChunkRecord, bool) {
	if s == nil || s.pool == nil || len(uris) == 0 {
		return contracts.ChunkRecord{}, false
	}
	var rec contracts.ChunkRecord
	var anchorRaw []byte
	err := s.pool.QueryRow(ctx, `
		SELECT source_uri, source_rev, heading_path, content, COALESCE(anchor_meta, '{}'::jsonb)
		FROM document_chunks
		WHERE space_id = $1::uuid AND source_uri = ANY($2::text[])
		ORDER BY chunk_index ASC
		LIMIT 1
	`, spaceID, uris).Scan(&rec.SourceURI, &rec.SourceRev, &rec.HeadingPath, &rec.Content, &anchorRaw)
	if err != nil {
		return contracts.ChunkRecord{}, false
	}
	rec.SpaceID = spaceID
	rec.AnchorMeta = decodeAnchorMap(anchorRaw)
	return rec, true
}

// ListByURIs returns up to limit chunks matching any URI in uris within spaceID.
func (s *Store) ListByURIs(ctx context.Context, spaceID string, uris []string, limit int) ([]contracts.ChunkRecord, error) {
	if s == nil || s.pool == nil || len(uris) == 0 {
		return []contracts.ChunkRecord{}, nil
	}
	if limit <= 0 {
		limit = 48
	}
	rows, err := s.pool.Query(ctx, `
		SELECT source_uri, source_rev, heading_path, content, COALESCE(anchor_meta, '{}'::jsonb)
		FROM document_chunks
		WHERE space_id = $1::uuid
		  AND source_uri = ANY($2::text[])
		ORDER BY source_uri ASC, chunk_index ASC
		LIMIT $3
	`, spaceID, uris, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]contracts.ChunkRecord, 0)
	for rows.Next() {
		var rec contracts.ChunkRecord
		var anchorRaw []byte
		if err := rows.Scan(&rec.SourceURI, &rec.SourceRev, &rec.HeadingPath, &rec.Content, &anchorRaw); err != nil {
			continue
		}
		rec.SpaceID = spaceID
		rec.AnchorMeta = decodeAnchorMap(anchorRaw)
		out = append(out, rec)
	}
	return out, rows.Err()
}

// ListVFSFileChunks returns up to limit refined VFS chunks matching fileID or relPath in spaceID.
func (s *Store) ListVFSFileChunks(ctx context.Context, spaceID, fileID, relPath string, limit int) ([]contracts.ChunkRecord, error) {
	if s == nil || s.pool == nil {
		return []contracts.ChunkRecord{}, nil
	}
	if strings.TrimSpace(fileID) == "" && strings.TrimSpace(relPath) == "" {
		return []contracts.ChunkRecord{}, nil
	}
	if limit <= 0 {
		limit = 12
	}
	rows, err := s.pool.Query(ctx, `
		SELECT content, source_uri, COALESCE(anchor_meta, '{}'::jsonb)
		FROM document_chunks
		WHERE space_id = $1::uuid
		  AND source_provider = 'vfs'
		  AND (
			($2 <> '' AND (source_uri LIKE '%' || $2 || '%' OR anchor_meta->>'file_id' = $2))
			OR ($3 <> '' AND (source_uri LIKE '%' || $3 OR anchor_meta->>'rel_path' = $3))
		  )
		ORDER BY chunk_index ASC
		LIMIT $4
	`, spaceID, fileID, relPath, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]contracts.ChunkRecord, 0)
	for rows.Next() {
		var rec contracts.ChunkRecord
		var anchorRaw []byte
		if err := rows.Scan(&rec.Content, &rec.SourceURI, &anchorRaw); err != nil {
			continue
		}
		rec.SpaceID = spaceID
		rec.SourceProvider = "vfs"
		rec.AnchorMeta = decodeAnchorMap(anchorRaw)
		out = append(out, rec)
	}
	return out, rows.Err()
}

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

	providers := normalizeStringList(in.SourceProviders)
	kinds := normalizeStringList(in.SourceKinds)
	parts := db.SplitSearchQuery(in.Query)

	if len(in.QueryEmbedding) == 0 || !s.HasPGVector(ctx) {
		if parts.IsEmpty() {
			return []contracts.ChunkSearchHit{}, nil
		}
		return s.searchLexicalOnly(ctx, allowedSpaces, providers, kinds, parts, topK)
	}
	return s.searchHybridRRF(ctx, allowedSpaces, providers, kinds, parts, in, topK, candLimit, rrfK, efSearch)
}

func (s *Store) searchLexicalOnly(
	ctx context.Context,
	allowedSpaces []string,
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

	if len(providers) == 0 && len(kinds) == 0 {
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
			return s.searchLexicalOnly(ctx, allowedSpaces, providers, kinds, parts, topK)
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
			return s.searchLexicalOnly(ctx, allowedSpaces, providers, kinds, parts, topK)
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

// EnsureHNSWIndex creates a model- and dimension-isolated partial HNSW index concurrently
// with in-process semaphore + PostgreSQL advisory lock serialization and 40P01 retry.
func (s *Store) EnsureHNSWIndex(ctx context.Context, indexName, embeddingModel string, embeddingDim int, leaseFn contracts.MemoryLeaseFunc) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	ddl, err := db.BuildHNSWIndexDDL(db.HNSWIndexSpec{
		IndexName:      indexName,
		TableName:      TableName,
		EmbeddingModel: embeddingModel,
		EmbeddingDim:   embeddingDim,
	})
	if err != nil {
		return err
	}
	ddlPool := s.ddlPool()
	if s == nil || ddlPool == nil {
		return nil
	}
	if !s.HasPGVector(ctx) {
		return nil
	}
	if _, already := s.ensuredIndexes.Load(indexName); already {
		return nil
	}

	var isValid bool
	checkErr := ddlPool.QueryRow(ctx, `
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

	select {
	case hnswDDLSem <- struct{}{}:
		defer func() { <-hnswDDLSem }()
	case <-ctx.Done():
		return ctx.Err()
	}

	maintMem := "256MB"
	if leaseFn != nil {
		release, acqErr := leaseFn(ctx, 0)
		if acqErr != nil {
			return acqErr
		}
		if release != nil {
			defer release()
		}
	} else if s.admission != nil {
		lease, acqErr := s.admission.Acquire(ctx, memory.KindHNSW, 0)
		if acqErr != nil {
			return acqErr
		}
		defer lease.Release()
		maintMem = s.admission.MaintenanceWorkMem()
	}

	conn, err := ddlPool.Acquire(ctx)
	if err != nil {
		return fmt.Errorf("ragpgvector: acquire direct conn for HNSW index: %w", err)
	}
	defer conn.Release()

	if _, err := conn.Exec(ctx, "SELECT pg_advisory_lock($1)", hnswAdvisoryLockKey); err != nil {
		return fmt.Errorf("ragpgvector: acquire HNSW DDL advisory lock: %w", err)
	}
	defer func() {
		unlockCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_, _ = conn.Exec(unlockCtx, "RESET lock_timeout")
		_, _ = conn.Exec(unlockCtx, "RESET maintenance_work_mem")
		if _, unlockErr := conn.Exec(unlockCtx, "SELECT pg_advisory_unlock($1)", hnswAdvisoryLockKey); unlockErr != nil {
			_ = conn.Conn().Close(unlockCtx)
		}
	}()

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

	if _, err := conn.Exec(ctx, "SET maintenance_work_mem = '"+maintMem+"'"); err != nil {
		return fmt.Errorf("ragpgvector: set maintenance_work_mem: %w", err)
	}
	if _, err := conn.Exec(ctx, "SET lock_timeout = '5s'"); err != nil {
		return fmt.Errorf("ragpgvector: set lock_timeout: %w", err)
	}

	const maxAttempts = 3
	var lastErr error
	for attempt := 1; attempt <= maxAttempts; attempt++ {
		if _, err := conn.Exec(ctx, ddl); err != nil {
			lastErr = err
			var pgErr *pgconn.PgError
			if errors.As(err, &pgErr) && pgErr.Code == "40P01" && attempt < maxAttempts {
				dropInvalidIndexIfPresent(ctx, conn, indexName)
				backoff := time.Duration(attempt) * 100 * time.Millisecond
				select {
				case <-time.After(backoff):
					continue
				case <-ctx.Done():
					return ctx.Err()
				}
			}
			return fmt.Errorf("ragpgvector: build HNSW index %s: %w", indexName, err)
		}
		s.ensuredIndexes.Store(indexName, struct{}{})
		return nil
	}
	return fmt.Errorf("ragpgvector: build HNSW index %s: %w", indexName, lastErr)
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

func isMissingPGVectorError(err error) bool {
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) {
		switch pgErr.Code {
		case "42704", "42883":
			msg := strings.ToLower(pgErr.Message)
			if strings.Contains(msg, "vector") || strings.Contains(msg, "halfvec") || strings.Contains(msg, "hnsw") {
				return true
			}
		}
	}
	return false
}

func formatVectorLiteral(vec []float32) (string, error) {
	if len(vec) == 0 {
		return "", fmt.Errorf("%w: empty embedding vector", ErrInvalidInput)
	}
	var sb strings.Builder
	sb.Grow(len(vec) * 10)
	sb.WriteByte('[')
	for i, v := range vec {
		if math.IsNaN(float64(v)) || math.IsInf(float64(v), 0) {
			return "", fmt.Errorf("%w: non-finite embedding value at index %d", ErrInvalidInput, i)
		}
		if i > 0 {
			sb.WriteByte(',')
		}
		sb.WriteString(strconv.FormatFloat(float64(v), 'g', 7, 32))
	}
	sb.WriteByte(']')
	return sb.String(), nil
}

func marshalAnchorMap(meta map[string]any) (string, error) {
	if len(meta) == 0 {
		return "{}", nil
	}
	b, err := json.Marshal(meta)
	if err != nil {
		return "", err
	}
	if len(b) == 0 || string(b) == "null" {
		return "{}", nil
	}
	return string(b), nil
}

func decodeAnchorMap(raw []byte) map[string]any {
	out := make(map[string]any)
	if len(raw) > 0 {
		_ = json.Unmarshal(raw, &out)
	}
	if out == nil {
		out = make(map[string]any)
	}
	return out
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

func escapeLikePrefix(s string) string {
	r := strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`)
	return r.Replace(s)
}
