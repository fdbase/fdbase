package kb

import (
	"context"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgconn"
)

func TestTreeBatchSQL_EliminatesToJsonbAndUsesAnyPaths(t *testing.T) {
	for _, hasCloud := range []bool{false, true} {
		directSQL := buildDirectTreeBatchSQL(hasCloud)
		if strings.Contains(directSQL, "to_jsonb") {
			t.Fatalf("buildDirectTreeBatchSQL(hasCloud=%v) must not call to_jsonb(sf): %s", hasCloud, directSQL)
		}
		if !strings.Contains(directSQL, "parent_path = ANY($2::text[])") {
			t.Fatalf("buildDirectTreeBatchSQL must batch via parent_path = ANY($2::text[]): %s", directSQL)
		}

		impSQL := buildImplicitAndCountsBatchSQL(hasCloud)
		if strings.Contains(impSQL, "to_jsonb") {
			t.Fatalf("buildImplicitAndCountsBatchSQL(hasCloud=%v) must not call to_jsonb(sf): %s", hasCloud, impSQL)
		}
		if !strings.Contains(impSQL, "unnest($2::text[])") {
			t.Fatalf("buildImplicitAndCountsBatchSQL must batch via unnest($2::text[]): %s", impSQL)
		}
	}
}

func TestSearchService_NoPGVectorGracefulFallbackAndHNSWNoop(t *testing.T) {
	svc := NewSearchService(nil)
	svc.SetPGVectorAvailable(false)

	if svc.HasPGVector(context.Background()) {
		t.Fatalf("expected HasPGVector()=false when disabled")
	}

	// EnsureHNSWIndex must cleanly no-op without touching pool or admission when pgvector is absent.
	if err := svc.EnsureHNSWIndex(context.Background(), "idx_doc_chunks_hnsw_test_1536", "text-embedding-3-small", 1536, nil); err != nil {
		t.Fatalf("EnsureHNSWIndex without pgvector should no-op cleanly, got: %v", err)
	}

	// Hybrid search with empty text query and absent pgvector degrades cleanly to empty FTS slice (no error).
	hits, err := svc.Search(context.Background(), SearchInput{
		AllowedSpaceIDs: []string{uuid.NewString()},
		Query:           "",
		QueryEmbedding:  []float32{0.1, 0.2, 0.3},
		EmbeddingModel:  "text-embedding-3-small",
		EmbeddingDim:    3,
	})
	if err != nil {
		t.Fatalf("Search fallback without pgvector failed: %v", err)
	}
	if len(hits) != 0 {
		t.Fatalf("expected 0 hits on empty lexical fallback, got %d", len(hits))
	}

	// Verify pgvector error classifier catches undefined type/guc errors cleanly.
	if !isMissingPGVectorError(&pgconn.PgError{Code: "42704", Message: `type "halfvec" does not exist`}) {
		t.Fatalf("expected missing halfvec type error to be detected")
	}
	if !isMissingPGVectorError(&pgconn.PgError{Code: "42704", Message: `unrecognized configuration parameter "hnsw.iterative_scan"`}) {
		t.Fatalf("expected missing hnsw guc error to be detected")
	}
	if isMissingPGVectorError(&pgconn.PgError{Code: "42P01", Message: `relation "other_table" does not exist`}) {
		t.Fatalf("unrelated relation error must not be misclassified as missing pgvector")
	}
}
