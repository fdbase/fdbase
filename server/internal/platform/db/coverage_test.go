package db

import (
	"context"
	"errors"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

func TestDashboardMetricCollectorAndManagerAndSQLKitCoverage(t *testing.T) {
	ctx := context.Background()

	// 1. DashboardMetricCollectorFunc (nil Fn & non-nil Fn).
	nilCol := DashboardMetricCollectorFunc{Name: "empty"}
	if nilCol.CollectorName() != "empty" {
		t.Fatalf("unexpected CollectorName: %q", nilCol.CollectorName())
	}
	if snap, err := nilCol.CollectDashboardMetrics(ctx, MetricScope{OrgID: "o1"}); err != nil || snap.DocumentsProcessed != 0 {
		t.Fatalf("nil Fn CollectDashboardMetrics = (%+v, %v)", snap, err)
	}
	liveCol := DashboardMetricCollectorFunc{
		Name: "docs",
		Fn: func(context.Context, MetricScope) (ModuleMetricSnapshot, error) {
			return ModuleMetricSnapshot{DocumentsProcessed: 42, ExtraHoursSaved: 3.5}, nil
		},
	}
	if snap, err := liveCol.CollectDashboardMetrics(ctx, MetricScope{OrgID: "o1"}); err != nil || snap.DocumentsProcessed != 42 {
		t.Fatalf("live Fn CollectDashboardMetrics = (%+v, %v)", snap, err)
	}

	// 2. NewManagerFromPools, nil Manager Ping/Close, hasExplicitQueryExecMode, firstNonEmpty.
	if _, err := NewManagerFromPools(nil, nil); err == nil {
		t.Fatalf("NewManagerFromPools(nil, nil) must fail")
	}
	p1 := new(pgxpool.Pool)
	p2 := new(pgxpool.Pool)
	mUnsplit, err := NewManagerFromPools(p1, nil)
	if err != nil || mUnsplit.IsSplit() || mUnsplit.Pooled() != p1 || mUnsplit.Direct() != p1 {
		t.Fatalf("unexpected unsplit ManagerFromPools: %+v (%v)", mUnsplit, err)
	}
	mSplit, err := NewManagerFromPools(p1, p2)
	if err != nil || !mSplit.IsSplit() || mSplit.Pooled() != p1 || mSplit.Direct() != p2 {
		t.Fatalf("unexpected split ManagerFromPools: %+v (%v)", mSplit, err)
	}
	var nilMgr *Manager
	if err := nilMgr.Ping(ctx); err == nil {
		t.Fatalf("nil Manager.Ping must fail")
	}
	if !hasExplicitQueryExecMode("host=127.0.0.1 default_query_exec_mode=simple_protocol dbname=fdb") {
		t.Fatalf("keyword/value default_query_exec_mode should be detected")
	}
	if hasExplicitQueryExecMode("host=127.0.0.1 dbname=fdb") {
		t.Fatalf("keyword/value without default_query_exec_mode should return false")
	}
	if firstNonEmpty(" ", "", "  ok ") != "ok" || firstNonEmpty(" ", "") != "" {
		t.Fatalf("unexpected firstNonEmpty behavior")
	}

	// 3. sqlkit.go edge cases and error branches.
	if q, err := QuoteIdentifier("valid_table_1"); err != nil || q != `"valid_table_1"` {
		t.Fatalf("QuoteIdentifier valid = (%q, %v)", q, err)
	}
	if _, err := QuoteIdentifier("1bad-ident"); !errors.Is(err, ErrInvalidIdentifier) {
		t.Fatalf("QuoteIdentifier invalid expected ErrInvalidIdentifier, got %v", err)
	}
	if _, err := BuildHNSWIndexDDL(HNSWIndexSpec{IndexName: "bad!", TableName: "t", EmbeddingModel: "m", EmbeddingDim: 1536}); !errors.Is(err, ErrInvalidIdentifier) {
		t.Fatalf("BuildHNSWIndexDDL bad index name: %v", err)
	}
	if _, err := BuildHNSWIndexDDL(HNSWIndexSpec{IndexName: "idx_ok", TableName: "bad!", EmbeddingModel: "m", EmbeddingDim: 1536}); !errors.Is(err, ErrInvalidIdentifier) {
		t.Fatalf("BuildHNSWIndexDDL bad table name: %v", err)
	}
	if _, err := BuildHNSWIndexDDL(HNSWIndexSpec{IndexName: "idx_ok", TableName: "t", EmbeddingModel: "bad--model", EmbeddingDim: 1536}); !errors.Is(err, ErrInvalidEmbeddingModel) {
		t.Fatalf("BuildHNSWIndexDDL bad model: %v", err)
	}
	if _, err := BuildHNSWIndexDDL(HNSWIndexSpec{IndexName: "idx_ok", TableName: "t", EmbeddingModel: "text-embedding-3-small", EmbeddingDim: 0}); !errors.Is(err, ErrInvalidEmbeddingDim) {
		t.Fatalf("BuildHNSWIndexDDL bad dim: %v", err)
	}
	if _, err := BuildHNSWIndexDDL(HNSWIndexSpec{IndexName: "idx_ok", TableName: "t", EmbeddingModel: "text-embedding-3-small", EmbeddingDim: 1536, M: 1}); !errors.Is(err, ErrInvalidHNSWParam) {
		t.Fatalf("BuildHNSWIndexDDL bad M: %v", err)
	}
	if _, err := BuildHNSWIndexDDL(HNSWIndexSpec{IndexName: "idx_ok", TableName: "t", EmbeddingModel: "text-embedding-3-small", EmbeddingDim: 1536, EfConstruction: 2}); !errors.Is(err, ErrInvalidHNSWParam) {
		t.Fatalf("BuildHNSWIndexDDL bad EfConstruction: %v", err)
	}

	if pre := HybridSearchPreamble(0); len(pre) != 5 || !strings.Contains(pre[4], "64") {
		t.Fatalf("HybridSearchPreamble(0) unexpected: %v", pre)
	}
	if _, err := BuildHybridSearchSQL(HybridSearchSpec{TableName: "bad!", EmbeddingModel: "m", EmbeddingDim: 1536}); !errors.Is(err, ErrInvalidIdentifier) {
		t.Fatalf("BuildHybridSearchSQL bad table: %v", err)
	}
	if _, err := BuildHybridSearchSQL(HybridSearchSpec{TableName: "chunks", EmbeddingModel: "bad/*", EmbeddingDim: 1536}); !errors.Is(err, ErrInvalidEmbeddingModel) {
		t.Fatalf("BuildHybridSearchSQL bad model: %v", err)
	}
	if _, err := BuildHybridSearchSQL(HybridSearchSpec{TableName: "chunks", EmbeddingModel: "m", EmbeddingDim: 5000}); !errors.Is(err, ErrInvalidEmbeddingDim) {
		t.Fatalf("BuildHybridSearchSQL bad dim: %v", err)
	}
	if _, err := BuildHybridSearchSQL(HybridSearchSpec{TableName: "chunks", EmbeddingModel: "m", EmbeddingDim: 1536, CandidateLimit: 999}); !errors.Is(err, ErrInvalidSearchSpec) {
		t.Fatalf("BuildHybridSearchSQL bad CandidateLimit: %v", err)
	}
	if _, err := BuildHybridSearchSQL(HybridSearchSpec{TableName: "chunks", EmbeddingModel: "m", EmbeddingDim: 1536, RRFK: 9999}); !errors.Is(err, ErrInvalidSearchSpec) {
		t.Fatalf("BuildHybridSearchSQL bad RRFK: %v", err)
	}

	qb := NewBuilder()
	if err := qb.WriteIdent("bad-ident"); !errors.Is(err, ErrInvalidIdentifier) {
		t.Fatalf("Builder.WriteIdent invalid: %v", err)
	}
	if err := qb.WriteModelLiteral("bad--model"); !errors.Is(err, ErrInvalidEmbeddingModel) {
		t.Fatalf("Builder.WriteModelLiteral invalid: %v", err)
	}
	if parts := SplitSearchQuery("   "); !parts.IsEmpty() {
		t.Fatalf("SplitSearchQuery blank = %+v", parts)
	}

	// 4. Live PG17 Manager.Ping (both unsplit and split pools).
	baseDSN := strings.TrimSpace(os.Getenv("FDBASE_DATABASE_URL"))
	if baseDSN == "" {
		baseDSN = strings.TrimSpace(os.Getenv("DATABASE_URL"))
	}
	if baseDSN == "" {
		return
	}
	mgrUnsplit, err := NewManager(ctx, Config{PooledURL: baseDSN})
	if err != nil {
		t.Fatalf("NewManager unsplit: %v", err)
	}
	defer mgrUnsplit.Close()
	if err := mgrUnsplit.Ping(ctx); err != nil {
		t.Fatalf("mgrUnsplit.Ping: %v", err)
	}
	// Split pools with distinct DirectURL string (append application_name to force distinct DSN).
	sep := "?"
	if strings.Contains(baseDSN, "?") {
		sep = "&"
	}
	mgrSplit, err := NewManager(ctx, Config{
		PooledURL: baseDSN,
		DirectURL: baseDSN + sep + "application_name=fdbase_cov_direct",
	})
	if err != nil {
		t.Fatalf("NewManager split: %v", err)
	}
	defer mgrSplit.Close()
	pCtx, pCancel := context.WithTimeout(ctx, 5*time.Second)
	defer pCancel()
	if !mgrSplit.IsSplit() {
		t.Fatalf("expected mgrSplit.IsSplit() == true")
	}
	if err := mgrSplit.Ping(pCtx); err != nil {
		t.Fatalf("mgrSplit.Ping: %v", err)
	}
}
