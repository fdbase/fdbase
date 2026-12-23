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

	"github.com/realchendahuang/fdbase/server/internal/platform/db"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/internal/storage"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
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

func TestAutoResolveToggleControlsOpenChunkIndex(t *testing.T) {
	orig := db.IsChunkIndexAutoResolveEnabled()
	t.Cleanup(func() { db.SetChunkIndexAutoResolveEnabled(orig) })

	db.SetChunkIndexAutoResolveEnabled(false)
	if got := db.OpenChunkIndex(nil); got != nil {
		t.Fatalf("expected nil store for nil pool, got %T", got)
	}
	db.SetChunkIndexAutoResolveEnabled(true)
	// Store with nil pool gracefully returns empty results / no-op without panic.
	s := NewStore(nil, nil)
	if hits, err := s.Search(context.Background(), db.ChunkSearchQuery{AllowedSpaceIDs: []string{uuid.NewString()}, Query: "hello"}); err != nil || len(hits) != 0 {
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
	n, err := store.ReplaceSourceChunks(ctx, spaceID, "vfs", fileURI, []db.ChunkRecord{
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

	hits, err := store.Search(ctx, db.ChunkSearchQuery{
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
	chunkID, err := store.UpsertChunk(ctx, db.ChunkRecord{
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
	afterHits, err := store.Search(ctx, db.ChunkSearchQuery{
		AllowedSpaceIDs: []string{spaceID},
		Query:           "QuantumHelix",
		TopK:            5,
	})
	if err != nil || len(afterHits) != 0 {
		t.Fatalf("expected 0 hits after space.deleted event, got len=%d err=%v", len(afterHits), err)
	}
}
