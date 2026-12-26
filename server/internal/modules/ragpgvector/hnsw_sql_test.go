package ragpgvector

import (
	"errors"
	"strings"
	"testing"

	"github.com/fdbase/fdbase/server/internal/platform/db"
)

func TestBuildHNSWIndexDDLAndHybridSearchSQL(t *testing.T) {
	ddl, err := BuildHNSWIndexDDL(HNSWIndexSpec{
		IndexName:      "idx_document_chunks_hnsw_bgem3_d1024",
		TableName:      TableName,
		EmbeddingModel: "bge-m3",
		EmbeddingDim:   1024,
	})
	if err != nil {
		t.Fatalf("BuildHNSWIndexDDL failed: %v", err)
	}
	for _, sub := range []string{
		"CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_document_chunks_hnsw_bgem3_d1024",
		"ON document_chunks",
		"USING hnsw ((embedding::halfvec(1024)) halfvec_cosine_ops)",
		"WITH (m = 16, ef_construction = 64)",
		"WHERE embedding_model = 'bge-m3' AND embedding_dim = 1024",
	} {
		if !strings.Contains(ddl, sub) {
			t.Fatalf("DDL missing %q:\n%s", sub, ddl)
		}
	}

	if _, err := BuildHNSWIndexDDL(HNSWIndexSpec{IndexName: "bad!", TableName: TableName, EmbeddingModel: "m", EmbeddingDim: 1536}); !errors.Is(err, db.ErrInvalidIdentifier) {
		t.Fatalf("expected ErrInvalidIdentifier for index name, got %v", err)
	}
	if _, err := BuildHNSWIndexDDL(HNSWIndexSpec{IndexName: "idx_ok", TableName: "bad!", EmbeddingModel: "m", EmbeddingDim: 1536}); !errors.Is(err, db.ErrInvalidIdentifier) {
		t.Fatalf("expected ErrInvalidIdentifier for table name, got %v", err)
	}
	if _, err := BuildHNSWIndexDDL(HNSWIndexSpec{IndexName: "idx_ok", TableName: TableName, EmbeddingModel: "bad--model", EmbeddingDim: 1536}); !errors.Is(err, db.ErrInvalidEmbeddingModel) {
		t.Fatalf("expected ErrInvalidEmbeddingModel, got %v", err)
	}
	if _, err := BuildHNSWIndexDDL(HNSWIndexSpec{IndexName: "idx_ok", TableName: TableName, EmbeddingModel: "bge-m3", EmbeddingDim: 4001}); !errors.Is(err, db.ErrInvalidEmbeddingDim) {
		t.Fatalf("expected ErrInvalidEmbeddingDim, got %v", err)
	}
	if _, err := BuildHNSWIndexDDL(HNSWIndexSpec{IndexName: "idx_ok", TableName: TableName, EmbeddingModel: "bge-m3", EmbeddingDim: 1536, M: 1}); !errors.Is(err, ErrInvalidHNSWParam) {
		t.Fatalf("expected ErrInvalidHNSWParam for M, got %v", err)
	}
	if _, err := BuildHNSWIndexDDL(HNSWIndexSpec{IndexName: "idx_ok", TableName: TableName, EmbeddingModel: "bge-m3", EmbeddingDim: 1536, EfConstruction: 2}); !errors.Is(err, ErrInvalidHNSWParam) {
		t.Fatalf("expected ErrInvalidHNSWParam for EfConstruction, got %v", err)
	}

	sqlStr, err := BuildHybridSearchSQL(HybridSearchSpec{
		TableName:      TableName,
		EmbeddingModel: "bge-m3",
		EmbeddingDim:   1024,
	})
	if err != nil {
		t.Fatalf("BuildHybridSearchSQL failed: %v", err)
	}
	if !strings.Contains(sqlStr, "WHERE embedding_model = 'bge-m3' AND embedding_dim = 1024 AND space_id = ANY($2::uuid[])") {
		t.Fatalf("expected inlined embedding_model & embedding_dim in SQL:\n%s", sqlStr)
	}
	if pre := HybridSearchPreamble(0); len(pre) != 5 || !strings.Contains(pre[4], "64") {
		t.Fatalf("unexpected HybridSearchPreamble(0): %v", pre)
	}
	if _, err := BuildHybridSearchSQL(HybridSearchSpec{TableName: TableName, EmbeddingModel: "m", EmbeddingDim: 1536, CandidateLimit: 999}); !errors.Is(err, ErrInvalidSearchSpec) {
		t.Fatalf("expected ErrInvalidSearchSpec for CandidateLimit, got %v", err)
	}
	if _, err := BuildHybridSearchSQL(HybridSearchSpec{TableName: TableName, EmbeddingModel: "m", EmbeddingDim: 1536, RRFK: 9999}); !errors.Is(err, ErrInvalidSearchSpec) {
		t.Fatalf("expected ErrInvalidSearchSpec for RRFK, got %v", err)
	}
}
