package ragpgvector

import (
	"context"
	"encoding/json"
	"os"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/internal/storage"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestModuleManifestAndNilPoolLifecycle(t *testing.T) {
	bus := drivers.NewMemoryEventBus()
	defer func() { _ = bus.Close() }()

	mod := NewModule(Config{EventBus: bus})
	m := mod.Manifest()
	if m.Slug != ModuleSlug || m.ID != ModuleID {
		t.Fatalf("unexpected manifest identity: id=%q slug=%q", m.ID, m.Slug)
	}
	if err := mod.Init(context.Background(), nil); err != nil {
		t.Fatalf("Init: %v", err)
	}
	if err := mod.Start(context.Background()); err != nil {
		t.Fatalf("Start: %v", err)
	}
	h := mod.Health(context.Background())
	if !h.Healthy || h.State != "ready" {
		t.Fatalf("unexpected health status: %+v", h)
	}
	if err := mod.Stop(context.Background()); err != nil {
		t.Fatalf("Stop: %v", err)
	}
}

func TestNilPoolStoreAndPGVectorErrorClassifier(t *testing.T) {
	// Store with nil pool gracefully returns empty results / no-op without panic.
	s := NewStore(nil, nil)
	if hits, err := s.Search(context.Background(), contracts.ChunkSearchQuery{AllowedSpaceIDs: []string{uuid.NewString()}, Query: "hello"}); err != nil || len(hits) != 0 {
		t.Fatalf("expected empty search on nil pool, got hits=%v err=%v", hits, err)
	}
	if _, ok := s.LookupFirstByURIs(context.Background(), uuid.NewString(), []string{"fdb://sp/vfs/file/1"}); ok {
		t.Fatalf("expected LookupFirstByURIs=false on nil pool")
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

func TestStoreDirectPoolRouting(t *testing.T) {
	p1 := &pgxpool.Pool{}
	p2 := &pgxpool.Pool{}

	// Explicit DirectPool must be preferred over Pooled pool.
	mod := NewModule(Config{Pool: p1, DirectPool: p2})
	if mod.Store().DirectPool() != p2 {
		t.Fatalf("expected DirectPool() to return dedicated direct pool, got %p want %p", mod.Store().DirectPool(), p2)
	}

	// Omitted DirectPool falls back to Pool for single-DSN callers/tests.
	modFallback := NewModule(Config{Pool: p1})
	if modFallback.Store().DirectPool() != p1 {
		t.Fatalf("expected DirectPool() to fall back to Pool when unset, got %p want %p", modFallback.Store().DirectPool(), p1)
	}

	// Nil pools must not panic.
	modNil := NewModule(Config{})
	if modNil.Store().DirectPool() != nil {
		t.Fatalf("expected nil DirectPool(), got %p", modNil.Store().DirectPool())
	}

	// When PG17 is reachable, prove EnsureHNSWIndex uses DirectPool exclusively and never touches a closed Pooled pool.
	dsn := strings.TrimSpace(os.Getenv("FDBASE_TEST_DATABASE_URL"))
	if dsn == "" {
		dsn = strings.TrimSpace(os.Getenv("DATABASE_URL"))
	}
	if dsn == "" {
		return
	}
	ctx := context.Background()
	directPool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatalf("connect direct PG17: %v", err)
	}
	defer directPool.Close()

	closedPooled, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatalf("connect pooled PG17: %v", err)
	}
	closedPooled.Close() // Any DDL attempt on Pooled() would fail immediately with "closed pool".

	if err := storage.Migrate(ctx, directPool); err != nil {
		t.Fatalf("storage.Migrate: %v", err)
	}
	if err := Migrate(ctx, directPool); err != nil {
		t.Fatalf("ragpgvector.Migrate: %v", err)
	}

	dualStore := NewStoreWithPools(closedPooled, directPool, nil)
	idxName := "idx_rag_dual_dsn_" + strings.ReplaceAll(uuid.NewString()[:8], "-", "")
	t.Cleanup(func() {
		_, _ = directPool.Exec(context.Background(), "DROP INDEX IF EXISTS "+idxName)
	})
	if err := dualStore.EnsureHNSWIndex(ctx, idxName, "text-embed-dual", 4, nil); err != nil {
		t.Fatalf("EnsureHNSWIndex with closed Pooled and live DirectPool failed: %v", err)
	}
}

func TestStorePG17FullLifecycleAndEventCleanup(t *testing.T) {
	dsn := strings.TrimSpace(os.Getenv("FDBASE_TEST_DATABASE_URL"))
	if dsn == "" {
		dsn = strings.TrimSpace(os.Getenv("DATABASE_URL"))
	}
	if dsn == "" {
		t.Skip("FDBASE_TEST_DATABASE_URL / DATABASE_URL not set; skipping PG17 ragpgvector integration test")
	}

	ctx := context.Background()
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatalf("connect PG17: %v", err)
	}
	defer pool.Close()

	if err := storage.Migrate(ctx, pool); err != nil {
		t.Fatalf("storage.Migrate: %v", err)
	}
	if err := Migrate(ctx, pool); err != nil {
		t.Fatalf("ragpgvector.Migrate: %v", err)
	}

	orgID := uuid.NewString()
	spaceID := uuid.NewString()
	spaceSlug := "rag-test-" + spaceID[:8]
	if _, err := pool.Exec(ctx, `INSERT INTO organizations (id, name, slug) VALUES ($1::uuid, 'RAG Test Org', $2)`, orgID, "org-"+spaceID[:8]); err != nil {
		t.Fatalf("seed org: %v", err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO spaces (id, org_id, kind, slug, name, mount_path) VALUES ($1::uuid, $2::uuid, 'enterprise', $3, 'RAG Space', $3)`, spaceID, orgID, spaceSlug); err != nil {
		t.Fatalf("seed space: %v", err)
	}
	t.Cleanup(func() {
		_, _ = pool.Exec(context.Background(), `DELETE FROM organizations WHERE id = $1::uuid`, orgID)
	})

	bus := drivers.NewMemoryEventBus()
	defer func() { _ = bus.Close() }()

	mod := NewModule(Config{Pool: pool, EventBus: bus})
	if err := mod.Init(ctx, nil); err != nil {
		t.Fatalf("mod.Init: %v", err)
	}
	if err := mod.Start(ctx); err != nil {
		t.Fatalf("mod.Start: %v", err)
	}
	defer func() { _ = mod.Stop(context.Background()) }()

	store := mod.Store()
	fileURI := "fdb://" + spaceSlug + "/vfs/file/" + uuid.NewString()

	// 1. ReplaceSourceChunks + dual-track CJK & English search.
	n, err := store.ReplaceSourceChunks(ctx, spaceID, "vfs", fileURI, []contracts.ChunkRecord{
		{
			SpaceID:        spaceID,
			SourceProvider: "vfs",
			SourceKind:     "file",
			SourceURI:      fileURI,
			SourceRev:      "rev1",
			ChunkIndex:     0,
			HeadingPath:    "Pricing",
			Content:        "QuantumHelix servo unit price is $418.50 外贸报价红线 28%",
			AnchorMeta:     map[string]any{"rel_path": "docs/pricing.md", "page": 2},
		},
	})
	if err != nil || n != 1 {
		t.Fatalf("ReplaceSourceChunks: n=%d err=%v", n, err)
	}

	hits, err := store.Search(ctx, contracts.ChunkSearchQuery{
		AllowedSpaceIDs: []string{spaceID},
		Query:           "QuantumHelix 外贸报价",
		TopK:            5,
	})
	if err != nil || len(hits) != 1 {
		t.Fatalf("Search expected 1 hit, got len=%d err=%v", len(hits), err)
	}

	// 2. RewriteRelPath + ListVFSFileChunks.
	if err := store.RewriteRelPath(ctx, spaceID, "vfs", fileURI, "docs/pricing.md", "archive/pricing.md"); err != nil {
		t.Fatalf("RewriteRelPath: %v", err)
	}
	vfsChunks, err := store.ListVFSFileChunks(ctx, spaceID, "", "archive/pricing.md", 5)
	if err != nil || len(vfsChunks) != 1 {
		t.Fatalf("ListVFSFileChunks expected 1 chunk after rewrite, got len=%d err=%v", len(vfsChunks), err)
	}

	// 3. UpsertChunk + LookupFirstByURIs.
	convURI := "fdb://" + spaceSlug + "/conv/msg/" + uuid.NewString() + "/1"
	chunkID, err := store.UpsertChunk(ctx, contracts.ChunkRecord{
		SpaceID:        spaceID,
		SourceProvider: "conv",
		SourceKind:     "chat",
		SourceURI:      convURI,
		SourceRev:      "seq:1",
		ChunkIndex:     0,
		HeadingPath:    "Deal Room",
		Content:        "Approved NebulaDrive discount exception",
	})
	if err != nil || chunkID == "" {
		t.Fatalf("UpsertChunk: id=%q err=%v", chunkID, err)
	}
	if rec, ok := store.LookupFirstByURIs(ctx, spaceID, []string{convURI}); !ok || !strings.Contains(rec.Content, "NebulaDrive") {
		t.Fatalf("LookupFirstByURIs failed: ok=%v rec=%+v", ok, rec)
	}

	// 4. Event-driven cleanup on space.deleted purges all chunks for spaceID.
	evtPayload, _ := json.Marshal(map[string]any{"space_id": spaceID})
	if err := mod.OnEvent(ctx, &extsdk.DomainEvent{
		Type:    extsdk.EventSpaceDeleted,
		SpaceID: spaceID,
		Data:    evtPayload,
	}); err != nil {
		t.Fatalf("OnEvent(space.deleted): %v", err)
	}
	afterHits, err := store.Search(ctx, contracts.ChunkSearchQuery{
		AllowedSpaceIDs: []string{spaceID},
		Query:           "QuantumHelix",
		TopK:            5,
	})
	if err != nil || len(afterHits) != 0 {
		t.Fatalf("expected 0 hits after space.deleted event, got len=%d err=%v", len(afterHits), err)
	}
}
