package ragpgvector

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/realchendahuang/fdbase/server/internal/ext/contracts"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/internal/platform/memory"
	"github.com/realchendahuang/fdbase/server/internal/testkernel"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

// failingEventBus fails Subscribe on the failAt-th (1-indexed) call and tracks unsubscribes.
type failingEventBus struct {
	failAt       int
	subCalls     int
	unsubscribes int
}

type fakeSub struct {
	onUnsub func()
}

func (f fakeSub) Unsubscribe() {
	if f.onUnsub != nil {
		f.onUnsub()
	}
}

func (b *failingEventBus) Name() string                                     { return "failing-bus" }
func (b *failingEventBus) Publish(_ context.Context, _ drivers.Event) error { return nil }
func (b *failingEventBus) Subscribe(_ string, _ drivers.EventHandler) (drivers.Subscription, error) {
	b.subCalls++
	if b.subCalls == b.failAt {
		return nil, errors.New("subscribe boom")
	}
	return fakeSub{onUnsub: func() { b.unsubscribes++ }}, nil
}
func (b *failingEventBus) Close() error { return nil }

func TestEmbeddedMigrationsAndHelpers(t *testing.T) {
	files := EmbeddedMigrations()
	if len(files) == 0 || files[0] != "0001_mod_rag_pgvector.sql" {
		t.Fatalf("EmbeddedMigrations() = %v, want [0001_mod_rag_pgvector.sql]", files)
	}

	// formatVectorLiteral edge cases
	if _, err := formatVectorLiteral(nil); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("empty vector: got %v, want ErrInvalidInput", err)
	}
	if _, err := formatVectorLiteral([]float32{1, float32(math.NaN())}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("NaN vector: got %v, want ErrInvalidInput", err)
	}
	if _, err := formatVectorLiteral([]float32{float32(math.Inf(1))}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("+Inf vector: got %v, want ErrInvalidInput", err)
	}
	if _, err := formatVectorLiteral([]float32{float32(math.Inf(-1))}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("-Inf vector: got %v, want ErrInvalidInput", err)
	}
	lit, err := formatVectorLiteral([]float32{0.5, -0.25, 1})
	if err != nil || lit != "[0.5,-0.25,1]" {
		t.Fatalf("formatVectorLiteral = (%q, %v), want ([0.5,-0.25,1], nil)", lit, err)
	}

	// marshalAnchorMap / decodeAnchorMap
	if s, err := marshalAnchorMap(nil); err != nil || s != "{}" {
		t.Fatalf("marshalAnchorMap(nil) = (%q, %v)", s, err)
	}
	if _, err := marshalAnchorMap(map[string]any{"bad": make(chan int)}); err == nil {
		t.Fatal("expected marshalAnchorMap error for channel value")
	}
	if m := decodeAnchorMap([]byte("null")); m == nil || len(m) != 0 {
		t.Fatalf("decodeAnchorMap(null) = %#v, want empty non-nil map", m)
	}
	if m := decodeAnchorMap([]byte("{bad json")); m == nil || len(m) != 0 {
		t.Fatalf("decodeAnchorMap(bad) = %#v, want empty non-nil map", m)
	}

	// normalizeUUIDList
	u1 := uuid.NewString()
	u2 := uuid.NewString()
	gotUUIDs, err := normalizeUUIDList([]string{"", "  ", u1, " " + strings.ToUpper(u1) + " ", u2})
	if err != nil || len(gotUUIDs) != 2 || gotUUIDs[0] != u1 || gotUUIDs[1] != u2 {
		t.Fatalf("normalizeUUIDList = (%v, %v), want [%s %s]", gotUUIDs, err, u1, u2)
	}
	if _, err := normalizeUUIDList([]string{"not-a-uuid"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for invalid UUID, got %v", err)
	}
	if empty, err := normalizeUUIDList(nil); err != nil || empty != nil {
		t.Fatalf("normalizeUUIDList(nil) = (%v, %v)", empty, err)
	}

	// normalizeStringList
	gotStrings := normalizeStringList([]string{"", " vfs ", "vfs", "conv", "  "})
	if len(gotStrings) != 2 || gotStrings[0] != "vfs" || gotStrings[1] != "conv" {
		t.Fatalf("normalizeStringList = %v, want [vfs conv]", gotStrings)
	}
	if normalizeStringList(nil) != nil {
		t.Fatal("normalizeStringList(nil) expected nil")
	}

	// escapeLikePrefix
	if got := escapeLikePrefix(`a\b%c_d`); got != `a\\b\%c\_d` {
		t.Fatalf("escapeLikePrefix = %q, want %q", got, `a\\b\%c\_d`)
	}

	// buildFilteredHybridSearchSQL
	if _, _, err := buildFilteredHybridSearchSQL("bad model!", 4, 20, 60, "[1,0,0,0]", []string{u1}, "hi", 5, "hi", []string{"vfs"}, nil); err == nil {
		t.Fatal("expected error for invalid embedding model")
	}
	if _, _, err := buildFilteredHybridSearchSQL("text-embed-3", 0, 20, 60, "[1,0,0,0]", []string{u1}, "hi", 5, "hi", []string{"vfs"}, nil); err == nil {
		t.Fatal("expected error for invalid embedding dim")
	}
	sqlStr, args, err := buildFilteredHybridSearchSQL("text-embed-3", 4, 20, 60, "[1,0,0,0]", []string{u1}, "hi", 5, "hi", []string{"vfs"}, []string{"file"})
	if err != nil {
		t.Fatalf("buildFilteredHybridSearchSQL: %v", err)
	}
	if len(args) != 7 || !strings.Contains(sqlStr, "source_provider = ANY($6::text[])") || !strings.Contains(sqlStr, "source_kind = ANY($7::text[])") {
		t.Fatalf("unexpected filtered hybrid SQL args=%d sql=%s", len(args), sqlStr)
	}

	// isMissingPGVectorError
	if !isMissingPGVectorError(&pgconn.PgError{Code: "42883", Message: `operator does not exist: vector <=> vector`}) {
		t.Fatal("expected 42883 vector operator error to be classified as missing pgvector")
	}
	if isMissingPGVectorError(errors.New("plain error")) {
		t.Fatal("plain error must not be classified as missing pgvector")
	}
}

func TestNilReceiversAndModuleEdgeCases(t *testing.T) {
	ctx := context.Background()

	// Nil Module safety
	var nilMod *Module
	if nilMod.Store() != nil {
		t.Fatal("nil Module.Store() must return nil")
	}
	if err := nilMod.Init(ctx, nil); err != nil {
		t.Fatalf("nil Module.Init: %v", err)
	}
	if err := nilMod.Start(ctx); err != nil {
		t.Fatalf("nil Module.Start: %v", err)
	}
	if err := nilMod.Stop(ctx); err != nil {
		t.Fatalf("nil Module.Stop: %v", err)
	}
	if h := nilMod.Health(ctx); !h.Healthy || h.State != "ready" {
		t.Fatalf("nil Module.Health: %+v", h)
	}
	if err := nilMod.OnEvent(ctx, &extsdk.DomainEvent{Type: extsdk.EventSpaceDeleted, SpaceID: uuid.NewString()}); err != nil {
		t.Fatalf("nil Module.OnEvent: %v", err)
	}

	// Module Start idempotency & rollback on Subscribe error
	fb := &failingEventBus{failAt: 2}
	modFail := NewModule(Config{EventBus: fb})
	if err := modFail.Start(ctx); err == nil || !strings.Contains(err.Error(), "subscribe") {
		t.Fatalf("expected subscribe error, got %v", err)
	}
	if fb.unsubscribes != 1 {
		t.Fatalf("expected 1 rollback unsubscribe on failed Start, got %d", fb.unsubscribes)
	}

	bus := drivers.NewMemoryEventBus()
	defer func() { _ = bus.Close() }()
	mod := NewModule(Config{EventBus: bus})
	if err := mod.Start(ctx); err != nil {
		t.Fatalf("first Start: %v", err)
	}
	// Second Start must be idempotent no-op.
	if err := mod.Start(ctx); err != nil {
		t.Fatalf("second Start: %v", err)
	}
	// OnEvent edge cases: nil event, invalid spaceID, unknown event type
	if err := mod.OnEvent(ctx, nil); err != nil {
		t.Fatalf("OnEvent(nil): %v", err)
	}
	if err := mod.OnEvent(ctx, &extsdk.DomainEvent{Type: extsdk.EventSpaceDeleted, SpaceID: "not-uuid"}); err != nil {
		t.Fatalf("OnEvent(bad space): %v", err)
	}
	if err := mod.OnEvent(ctx, &extsdk.DomainEvent{Type: "unknown.event", SpaceID: uuid.NewString()}); err != nil {
		t.Fatalf("OnEvent(unknown): %v", err)
	}
	if err := mod.Stop(ctx); err != nil {
		t.Fatalf("Stop: %v", err)
	}

	// Nil Store and nil-pool Store safety across all methods
	var nilStore *Store
	nilStore.SetPGVectorAvailable(true)
	if nilStore.HasPGVector(ctx) {
		t.Fatal("nil Store.HasPGVector must be false")
	}

	s := NewStore(nil, nil)
	s.SetPGVectorAvailable(true)
	if !s.HasPGVector(ctx) {
		t.Fatal("expected HasPGVector=true after SetPGVectorAvailable(true)")
	}
	// Regression: EnsureHNSWIndex on nil-pool store with pgvector flag set must NOT panic.
	if err := s.EnsureHNSWIndex(ctx, "idx_test_hnsw", "text-embed-3", 4, nil); err != nil {
		t.Fatalf("EnsureHNSWIndex on nil pool: %v", err)
	}
	s.SetPGVectorAvailable(false)
	if s.HasPGVector(ctx) {
		t.Fatal("expected HasPGVector=false after SetPGVectorAvailable(false)")
	}

	if n, err := s.ReplaceSourceChunks(ctx, uuid.NewString(), "vfs", "fdb://s/vfs/file/1", nil); err != nil || n != 0 {
		t.Fatalf("nil-pool ReplaceSourceChunks: n=%d err=%v", n, err)
	}
	if id, err := s.UpsertChunk(ctx, contracts.ChunkRecord{SpaceID: uuid.NewString()}); err != nil || id != "" {
		t.Fatalf("nil-pool UpsertChunk: id=%q err=%v", id, err)
	}
	if n, err := s.BulkReplaceChunks(ctx, uuid.NewString(), "vfs", []string{"a"}, nil); err != nil || n != 0 {
		t.Fatalf("nil-pool BulkReplaceChunks: n=%d err=%v", n, err)
	}
	if n, err := s.DeleteByURIs(ctx, uuid.NewString(), "vfs", []string{"a"}); err != nil || n != 0 {
		t.Fatalf("nil-pool DeleteByURIs: n=%d err=%v", n, err)
	}
	if err := s.DeleteByURIPrefix(ctx, uuid.NewString(), "vfs", "file", "fdb://%"); err != nil {
		t.Fatalf("nil-pool DeleteByURIPrefix: %v", err)
	}
	if err := s.DeleteByProvider(ctx, uuid.NewString(), "vfs"); err != nil {
		t.Fatalf("nil-pool DeleteByProvider: %v", err)
	}
	if err := s.DeleteByMeta(ctx, uuid.NewString(), "vfs", []string{"fdb://%"}, "file_id", "1"); err != nil {
		t.Fatalf("nil-pool DeleteByMeta: %v", err)
	}
	if err := s.RewriteRelPath(ctx, uuid.NewString(), "vfs", "u", "a", "b"); err != nil {
		t.Fatalf("nil-pool RewriteRelPath: %v", err)
	}
	if err := s.RewriteRelPathSubtree(ctx, uuid.NewString(), "vfs", "a", "b"); err != nil {
		t.Fatalf("nil-pool RewriteRelPathSubtree: %v", err)
	}
	if rows, err := s.ListSourceChunks(ctx, uuid.NewString(), "vfs", "u"); err != nil || len(rows) != 0 {
		t.Fatalf("nil-pool ListSourceChunks: len=%d err=%v", len(rows), err)
	}
	if rows, err := s.ListByURIs(ctx, uuid.NewString(), []string{"u"}, 10); err != nil || len(rows) != 0 {
		t.Fatalf("nil-pool ListByURIs: len=%d err=%v", len(rows), err)
	}
	if rows, err := s.ListVFSFileChunks(ctx, uuid.NewString(), "f1", "a.md", 10); err != nil || len(rows) != 0 {
		t.Fatalf("nil-pool ListVFSFileChunks: len=%d err=%v", len(rows), err)
	}

	// Canceled context short-circuits
	cCtx, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := s.ReplaceSourceChunks(cCtx, uuid.NewString(), "vfs", "u", nil); !errors.Is(err, context.Canceled) {
		t.Fatalf("ReplaceSourceChunks canceled: %v", err)
	}
	if _, err := s.BulkReplaceChunks(cCtx, uuid.NewString(), "vfs", []string{"u"}, nil); !errors.Is(err, context.Canceled) {
		t.Fatalf("BulkReplaceChunks canceled: %v", err)
	}
	if _, err := s.Search(cCtx, contracts.ChunkSearchQuery{AllowedSpaceIDs: []string{uuid.NewString()}, Query: "x"}); !errors.Is(err, context.Canceled) {
		t.Fatalf("Search canceled: %v", err)
	}
	if err := s.EnsureHNSWIndex(cCtx, "idx_x", "m", 4, nil); !errors.Is(err, context.Canceled) {
		t.Fatalf("EnsureHNSWIndex canceled: %v", err)
	}
}

func TestStorePG17_CRUD_Bulk_Delete_Rewrite_Search_AndEvents(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()

	if err := Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("ragpgvector.Migrate: %v", err)
	}
	// Migrate must be idempotent.
	if err := Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("second ragpgvector.Migrate: %v", err)
	}

	sp1 := tk.CreateSpace(t, "rag-sp-1", "RAG Space 1")
	sp2 := tk.CreateSpace(t, "rag-sp-2", "RAG Space 2")

	admission := memory.NewAdmission(memory.Config{
		HostMemoryMB: 4096,
	})
	mod := NewModule(Config{
		Pool:      tk.Pool,
		EventBus:  tk.EventBus,
		Admission: admission,
	})
	if err := mod.Init(ctx, nil); err != nil {
		t.Fatalf("mod.Init: %v", err)
	}
	if err := mod.Start(ctx); err != nil {
		t.Fatalf("mod.Start: %v", err)
	}
	defer func() { _ = mod.Stop(context.Background()) }()

	store := mod.Store()
	hasVec := store.HasPGVector(ctx)

	// Health reflects real PGVector availability
	h := mod.Health(ctx)
	if !h.Healthy || h.State != "ready" {
		t.Fatalf("Health: %+v", h)
	}
	if hasVec && !strings.Contains(h.Message, "pgvector") {
		t.Fatalf("expected pgvector message in Health, got %q", h.Message)
	}
	if !hasVec && !strings.Contains(h.Message, "pgvector absent") {
		t.Fatalf("expected pgvector absent message in Health, got %q", h.Message)
	}

	// Validation errors on ReplaceSourceChunks / UpsertChunk / DeleteByMeta
	if _, err := store.ReplaceSourceChunks(ctx, "", "vfs", "u", nil); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for empty spaceID, got %v", err)
	}
	if _, err := store.ReplaceSourceChunks(ctx, sp1.ID, "vfs", "fdb://rag-sp-1/vfs/file/bad", []contracts.ChunkRecord{
		{AnchorMeta: map[string]any{"ch": make(chan int)}},
	}); err == nil {
		t.Fatal("expected anchor_meta marshal error")
	}
	if _, err := store.ReplaceSourceChunks(ctx, sp1.ID, "vfs", "fdb://rag-sp-1/vfs/file/bad-emb", []contracts.ChunkRecord{
		{ChunkIndex: 0, Content: "x", Embedding: []float32{1, 2}, EmbeddingModel: "bad model!"},
	}); err == nil {
		t.Fatal("expected invalid embedding model error")
	}
	if _, err := store.ReplaceSourceChunks(ctx, sp1.ID, "vfs", "fdb://rag-sp-1/vfs/file/bad-dim", []contracts.ChunkRecord{
		{ChunkIndex: 0, Content: "x", Embedding: []float32{1, 2}, EmbeddingModel: "bge-m3", EmbeddingDim: 99999},
	}); err == nil {
		t.Fatal("expected invalid embedding dim error")
	}
	if _, err := store.ReplaceSourceChunks(ctx, sp1.ID, "vfs", "fdb://rag-sp-1/vfs/file/bad-nan", []contracts.ChunkRecord{
		{ChunkIndex: 0, Content: "x", Embedding: []float32{float32(math.NaN())}, EmbeddingModel: "bge-m3"},
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for NaN embedding, got %v", err)
	}
	if _, err := store.UpsertChunk(ctx, contracts.ChunkRecord{SpaceID: "not-a-uuid"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad UpsertChunk spaceID, got %v", err)
	}
	if _, err := store.UpsertChunk(ctx, contracts.ChunkRecord{SpaceID: sp1.ID, AnchorMeta: map[string]any{"x": make(chan int)}}); err == nil {
		t.Fatal("expected marshal error on UpsertChunk")
	}
	if err := store.DeleteByMeta(ctx, sp1.ID, "vfs", nil, "bad-key!", "v"); err == nil {
		t.Fatal("expected error for invalid metaKey")
	}
	if err := store.DeleteByMeta(ctx, sp1.ID, "vfs", []string{""}, "", ""); err != nil {
		t.Fatalf("empty DeleteByMeta conds should no-op, got %v", err)
	}

	// 1. ReplaceSourceChunks deduplication, defaults, and ListSourceChunks
	uriA := "fdb://rag-sp-1/vfs/file/f-alpha"
	n, err := store.ReplaceSourceChunks(ctx, sp1.ID, "vfs", uriA, []contracts.ChunkRecord{
		{
			ChunkIndex:  0,
			HeadingPath: "Old",
			Content:     "Stale content to be deduplicated",
			AnchorMeta:  map[string]any{"rel_path": "docs/a.md", "file_id": "f-alpha"},
		},
		{
			ChunkIndex:  0,
			HeadingPath: "Intro",
			Content:     "AlphaTurbine export specification 出口报关流程",
			AnchorMeta:  map[string]any{"rel_path": "docs/a.md", "file_id": "f-alpha"},
		},
		{
			ChunkIndex:       1,
			ParentChunkIndex: 0,
			BlockType:        "table",
			SourceKind:       "sheet",
			SourceRev:        "r2",
			HeadingPath:      "Pricing",
			Content:          "BetaMotor unit price 500 USD",
			SimpleTerms:      "betamotor 500 usd",
			EnglishTerms:     "betamotor unit price",
			AnchorMeta:       map[string]any{"rel_path": "docs/a.md", "file_id": "f-alpha", "sheet": "Pricing"},
		},
	})
	if err != nil || n != 2 {
		t.Fatalf("ReplaceSourceChunks deduplicated: n=%d err=%v", n, err)
	}

	listed, err := store.ListSourceChunks(ctx, sp1.ID, "vfs", uriA)
	if err != nil || len(listed) != 2 {
		t.Fatalf("ListSourceChunks: len=%d err=%v", len(listed), err)
	}
	if listed[0].ChunkIndex != 0 || listed[0].ParentChunkIndex != -1 || listed[0].BlockType != "paragraph" || !strings.Contains(listed[0].Content, "AlphaTurbine") {
		t.Fatalf("unexpected chunk[0]: %+v", listed[0])
	}
	if listed[1].ChunkIndex != 1 || listed[1].ParentChunkIndex != 0 || listed[1].BlockType != "table" || listed[1].AnchorMeta["sheet"] != "Pricing" {
		t.Fatalf("unexpected chunk[1]: %+v", listed[1])
	}

	// ReplaceSourceChunks with empty slice deletes chunks cleanly.
	if n, err := store.ReplaceSourceChunks(ctx, sp1.ID, "vfs", uriA, nil); err != nil || n != 0 {
		t.Fatalf("ReplaceSourceChunks empty: n=%d err=%v", n, err)
	}
	if rows, err := store.ListSourceChunks(ctx, sp1.ID, "vfs", uriA); err != nil || len(rows) != 0 {
		t.Fatalf("expected 0 chunks after empty replace, got %d err=%v", len(rows), err)
	}

	// 2. BulkReplaceChunks (chunks only, then deleteURIs + new chunks, plus marshal error)
	if _, err := store.BulkReplaceChunks(ctx, sp1.ID, "vfs", nil, []contracts.ChunkRecord{
		{SourceURI: "u", AnchorMeta: map[string]any{"bad": make(chan int)}},
	}); err == nil {
		t.Fatal("expected BulkReplaceChunks marshal error")
	}

	uriB := "fdb://rag-sp-1/vfs/file/f-beta"
	uriC := "fdb://rag-sp-1/vfs/file/f-gamma"
	uriConv := "fdb://rag-sp-1/conv/msg/c1/1"
	copied, err := store.BulkReplaceChunks(ctx, sp1.ID, "vfs", nil, []contracts.ChunkRecord{
		{
			// Empty SpaceID and SourceProvider should default to function arguments.
			SourceKind:  "file",
			SourceURI:   uriB,
			SourceRev:   "v1",
			ChunkIndex:  0,
			HeadingPath: "Folder Doc 1",
			Content:     "SolarInverter warranty policy 光伏逆变器质保条款",
			AnchorMeta:  map[string]any{"rel_path": "team_50%/sub/one.md", "file_id": "f-beta", "tag": "keep"},
		},
		{
			SpaceID:        sp1.ID,
			SourceProvider: "vfs",
			SourceKind:     "file",
			SourceURI:      uriC,
			SourceRev:      "v1",
			ChunkIndex:     0,
			HeadingPath:    "Folder Doc 2",
			Content:        "SolarInverter installation guide 安装指南",
			AnchorMeta:     map[string]any{"rel_path": "team_50%/two.md", "file_id": "f-gamma", "tag": "remove-me"},
		},
		{
			SpaceID:        sp1.ID,
			SourceProvider: "vfs",
			SourceKind:     "file",
			SourceURI:      uriC,
			SourceRev:      "v1",
			ChunkIndex:     1,
			HeadingPath:    "Appendix",
			Content:        "Extra calibration steps",
			AnchorMeta:     map[string]any{"rel_path": "team_50%/two.md", "file_id": "f-gamma", "tag": "remove-me"},
		},
	})
	if err != nil || copied != 3 {
		t.Fatalf("BulkReplaceChunks insert: copied=%d err=%v", copied, err)
	}

	// UpsertChunk (insert + conflict update) in sp1 conv and in sp2 for space isolation
	id1, err := store.UpsertChunk(ctx, contracts.ChunkRecord{
		SpaceID:        sp1.ID,
		SourceProvider: "conv",
		SourceKind:     "chat",
		SourceURI:      uriConv,
		SourceRev:      "seq:1",
		ChunkIndex:     0,
		HeadingPath:    "Chat",
		Content:        "SolarInverter discount approved in chat",
	})
	if err != nil || id1 == "" {
		t.Fatalf("UpsertChunk insert: id=%q err=%v", id1, err)
	}
	id2, err := store.UpsertChunk(ctx, contracts.ChunkRecord{
		SpaceID:        sp1.ID,
		SourceProvider: "conv",
		SourceKind:     "chat",
		SourceURI:      uriConv,
		SourceRev:      "seq:2",
		ChunkIndex:     0,
		HeadingPath:    "Chat Updated",
		Content:        "SolarInverter discount approved with 18% margin",
		SimpleTerms:    "solar inverter solarinverter 18",
		EnglishTerms:   "solar inverter discount approved margin",
	})
	if err != nil || id2 != id1 {
		t.Fatalf("UpsertChunk conflict update: id1=%q id2=%q err=%v", id1, id2, err)
	}
	// Seed sp2 chunk to verify tenant isolation.
	if _, err := store.UpsertChunk(ctx, contracts.ChunkRecord{
		SpaceID:        sp2.ID,
		SourceProvider: "vfs",
		SourceKind:     "file",
		SourceURI:      "fdb://rag-sp-2/vfs/file/secret",
		ChunkIndex:     0,
		Content:        "SolarInverter top secret space2 pricing",
	}); err != nil {
		t.Fatalf("UpsertChunk sp2: %v", err)
	}

	// 3. ListByURIs, LookupFirstByURIs, ListVFSFileChunks
	byURIs, err := store.ListByURIs(ctx, sp1.ID, []string{uriB, uriC}, 0)
	if err != nil || len(byURIs) != 3 {
		t.Fatalf("ListByURIs default limit: len=%d err=%v", len(byURIs), err)
	}
	byURIsLim, err := store.ListByURIs(ctx, sp1.ID, []string{uriB, uriC}, 2)
	if err != nil || len(byURIsLim) != 2 {
		t.Fatalf("ListByURIs limit=2: len=%d err=%v", len(byURIsLim), err)
	}
	if _, ok := store.LookupFirstByURIs(ctx, sp1.ID, []string{"fdb://rag-sp-1/vfs/file/missing"}); ok {
		t.Fatal("expected LookupFirstByURIs=false for missing URI")
	}
	if vfsByID, err := store.ListVFSFileChunks(ctx, sp1.ID, "f-beta", "", 0); err != nil || len(vfsByID) != 1 {
		t.Fatalf("ListVFSFileChunks by fileID: len=%d err=%v", len(vfsByID), err)
	}

	// 4. Search lexical filters (providers, kinds, clamping, space isolation, empty query)
	if _, err := store.Search(ctx, contracts.ChunkSearchQuery{AllowedSpaceIDs: []string{"bad"}, Query: "x"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("Search bad space UUID: %v", err)
	}
	if emptyHits, err := store.Search(ctx, contracts.ChunkSearchQuery{AllowedSpaceIDs: nil, Query: "SolarInverter"}); err != nil || len(emptyHits) != 0 {
		t.Fatalf("Search empty spaces: len=%d err=%v", len(emptyHits), err)
	}
	if emptyHits, err := store.Search(ctx, contracts.ChunkSearchQuery{AllowedSpaceIDs: []string{sp1.ID}, Query: "   "}); err != nil || len(emptyHits) != 0 {
		t.Fatalf("Search empty query: len=%d err=%v", len(emptyHits), err)
	}
	// Clamping TopK>50, CandidateLimit>500, and filtering by provider="conv" + kind="chat"
	convHits, err := store.Search(ctx, contracts.ChunkSearchQuery{
		AllowedSpaceIDs: []string{sp1.ID},
		SourceProviders: []string{"conv", " conv "},
		SourceKinds:     []string{"chat"},
		Query:           "SolarInverter",
		TopK:            999,
		CandidateLimit:  9999,
	})
	if err != nil || len(convHits) != 1 || convHits[0].SourceURI != uriConv {
		t.Fatalf("Search filtered conv/chat: hits=%+v err=%v", convHits, err)
	}
	// CandidateLimit < TopK branch and space isolation (sp2 must never leak into sp1 query)
	sp1Hits, err := store.Search(ctx, contracts.ChunkSearchQuery{
		AllowedSpaceIDs: []string{sp1.ID},
		Query:           "SolarInverter",
		TopK:            10,
		CandidateLimit:  2,
	})
	if err != nil || len(sp1Hits) != 3 {
		t.Fatalf("Search sp1 expected 3 hits (no sp2 leak), got %d err=%v", len(sp1Hits), err)
	}
	for _, hit := range sp1Hits {
		if hit.SpaceID != sp1.ID {
			t.Fatalf("space isolation violation: got space %s, want %s", hit.SpaceID, sp1.ID)
		}
	}

	// 5. EventBus live pub/sub delivery: vfs.entry.moved (folder & file) + vfs.file.deleted
	folderMoveData, _ := json.Marshal(map[string]any{
		"from_path": "team_50%",
		"to_path":   "archive/team_50%",
		"kind":      "folder",
	})
	if err := tk.EventBus.Publish(ctx, drivers.Event{
		Type:    "vfs.entry.moved",
		Source:  "test://kb",
		SpaceID: sp1.ID,
		Data:    folderMoveData,
	}); err != nil {
		t.Fatalf("Publish folder move: %v", err)
	}
	movedSub, err := store.ListVFSFileChunks(ctx, sp1.ID, "", "archive/team_50%/sub/one.md", 5)
	if err != nil || len(movedSub) != 1 {
		t.Fatalf("expected subtree rel_path rewritten to archive/team_50%%/sub/one.md, got len=%d err=%v", len(movedSub), err)
	}

	fileMoveData, _ := json.Marshal(map[string]any{
		"from_path": "archive/team_50%/sub/one.md",
		"to_path":   "final/one.md",
		"kind":      "file",
	})
	if err := tk.EventBus.Publish(ctx, drivers.Event{
		Type:       "vfs.entry.moved",
		Source:     "test://kb",
		SpaceID:    sp1.ID,
		SubjectURI: uriB,
		Data:       fileMoveData,
	}); err != nil {
		t.Fatalf("Publish file move: %v", err)
	}
	movedFile, err := store.ListVFSFileChunks(ctx, sp1.ID, "", "final/one.md", 5)
	if err != nil || len(movedFile) != 1 {
		t.Fatalf("expected file rel_path rewritten to final/one.md, got len=%d err=%v", len(movedFile), err)
	}

	// vfs.file.deleted via EventBus removes uriB
	if err := tk.EventBus.Publish(ctx, drivers.Event{
		Type:       "vfs.file.deleted",
		Source:     "test://kb",
		SpaceID:    sp1.ID,
		SubjectURI: uriB,
	}); err != nil {
		t.Fatalf("Publish file deleted: %v", err)
	}
	if _, ok := store.LookupFirstByURIs(ctx, sp1.ID, []string{uriB}); ok {
		t.Fatal("expected uriB to be deleted by vfs.file.deleted event")
	}

	// 6. DeleteByMeta, DeleteByURIs, DeleteByURIPrefix, DeleteByProvider, BulkReplaceChunks delete-only
	if err := store.DeleteByMeta(ctx, sp1.ID, "vfs", []string{"fdb://rag-sp-1/vfs/file/nonexistent%"}, "tag", "remove-me"); err != nil {
		t.Fatalf("DeleteByMeta: %v", err)
	}
	if rows, err := store.ListByURIs(ctx, sp1.ID, []string{uriC}, 10); err != nil || len(rows) != 0 {
		t.Fatalf("expected uriC removed by DeleteByMeta, got len=%d err=%v", len(rows), err)
	}

	// Re-seed 3 URIs to test DeleteByURIs, DeleteByURIPrefix (with & without kind), DeleteByProvider (with provider), BulkReplaceChunks deleteURIs
	uDel1 := "fdb://rag-sp-1/vfs/file/del-1"
	uDel2 := "fdb://rag-sp-1/vfs/file/del-2"
	uPref1 := "fdb://rag-sp-1/vfs/file/pref-a"
	uPref2 := "fdb://rag-sp-1/vfs/sheet/pref-b"
	_, err = store.BulkReplaceChunks(ctx, sp1.ID, "vfs", []string{uDel1}, []contracts.ChunkRecord{
		{SourceKind: "file", SourceURI: uDel1, ChunkIndex: 0, Content: "d1a"},
		{SourceKind: "file", SourceURI: uDel1, ChunkIndex: 1, Content: "d1b"},
		{SourceKind: "file", SourceURI: uDel2, ChunkIndex: 0, Content: "d2a"},
		{SourceKind: "file", SourceURI: uPref1, ChunkIndex: 0, Content: "p1"},
		{SourceKind: "sheet", SourceURI: uPref2, ChunkIndex: 0, Content: "p2"},
	})
	if err != nil {
		t.Fatalf("BulkReplaceChunks re-seed: %v", err)
	}

	distDel, err := store.DeleteByURIs(ctx, sp1.ID, "vfs", []string{uDel1, uDel2})
	if err != nil || distDel != 2 {
		t.Fatalf("DeleteByURIs expected 2 distinct URIs deleted, got %d err=%v", distDel, err)
	}
	// DeleteByURIPrefix with sourceKind="file" should delete uPref1 only, leaving uPref2 ("sheet").
	if err := store.DeleteByURIPrefix(ctx, sp1.ID, "vfs", "file", "fdb://rag-sp-1/vfs/%"); err != nil {
		t.Fatalf("DeleteByURIPrefix(kind=file): %v", err)
	}
	if _, ok := store.LookupFirstByURIs(ctx, sp1.ID, []string{uPref1}); ok {
		t.Fatal("expected uPref1 deleted")
	}
	if _, ok := store.LookupFirstByURIs(ctx, sp1.ID, []string{uPref2}); !ok {
		t.Fatal("expected uPref2 (sheet) preserved")
	}
	// DeleteByURIPrefix with empty sourceKind deletes uPref2.
	if err := store.DeleteByURIPrefix(ctx, sp1.ID, "vfs", "", "fdb://rag-sp-1/vfs/%"); err != nil {
		t.Fatalf("DeleteByURIPrefix(kind=''): %v", err)
	}
	if _, ok := store.LookupFirstByURIs(ctx, sp1.ID, []string{uPref2}); ok {
		t.Fatal("expected uPref2 deleted")
	}
	// DeleteByProvider("conv") deletes uriConv only.
	if err := store.DeleteByProvider(ctx, sp1.ID, "conv"); err != nil {
		t.Fatalf("DeleteByProvider(conv): %v", err)
	}
	if _, ok := store.LookupFirstByURIs(ctx, sp1.ID, []string{uriConv}); ok {
		t.Fatal("expected uriConv deleted by DeleteByProvider(conv)")
	}
	// BulkReplaceChunks delete-only path on sp2
	if n, err := store.BulkReplaceChunks(ctx, sp2.ID, "vfs", []string{"fdb://rag-sp-2/vfs/file/secret"}, nil); err != nil || n != 0 {
		t.Fatalf("BulkReplaceChunks delete-only: n=%d err=%v", n, err)
	}

	// 7. Hybrid RRF & EnsureHNSWIndex (when pgvector IS available on this PG17 host)
	if hasVec {
		uriVec := "fdb://rag-sp-1/vfs/file/vec-1"
		nVec, err := store.ReplaceSourceChunks(ctx, sp1.ID, "vfs", uriVec, []contracts.ChunkRecord{
			{
				SourceKind:     "file",
				SourceURI:      uriVec,
				ChunkIndex:     0,
				HeadingPath:    "Embeddings",
				Content:        "VectorMotor thermal specification",
				Embedding:      []float32{1, 0, 0, 0},
				EmbeddingModel: "text-embed-test",
			},
			{
				SourceKind:     "file",
				SourceURI:      uriVec,
				ChunkIndex:     1,
				HeadingPath:    "Embeddings 2",
				Content:        "Unrelated topic",
				Embedding:      []float32{0, 1, 0, 0},
				EmbeddingModel: "text-embed-test",
			},
		})
		if err != nil || nVec != 2 {
			t.Fatalf("ReplaceSourceChunks with embeddings: n=%d err=%v", nVec, err)
		}

		// Validation errors in searchHybridRRF
		if _, err := store.Search(ctx, contracts.ChunkSearchQuery{
			AllowedSpaceIDs: []string{sp1.ID},
			QueryEmbedding:  []float32{1, 0, 0, 0},
			EmbeddingDim:    8,
			EmbeddingModel:  "text-embed-test",
		}); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("expected dim mismatch ErrInvalidInput, got %v", err)
		}
		if _, err := store.Search(ctx, contracts.ChunkSearchQuery{
			AllowedSpaceIDs: []string{sp1.ID},
			QueryEmbedding:  []float32{1, 0, 0, 0},
			EmbeddingModel:  "bad model!",
		}); err == nil {
			t.Fatal("expected invalid model error in hybrid search")
		}
		if _, err := store.Search(ctx, contracts.ChunkSearchQuery{
			AllowedSpaceIDs: []string{sp1.ID},
			QueryEmbedding:  []float32{float32(math.NaN()), 0, 0, 0},
			EmbeddingModel:  "text-embed-test",
		}); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("expected NaN query embedding error, got %v", err)
		}

		// Unfiltered hybrid RRF search
		hHits, err := store.Search(ctx, contracts.ChunkSearchQuery{
			AllowedSpaceIDs: []string{sp1.ID},
			Query:           "VectorMotor",
			QueryEmbedding:  []float32{1, 0, 0, 0},
			EmbeddingModel:  "text-embed-test",
			TopK:            5,
		})
		if err != nil || len(hHits) == 0 || hHits[0].ChunkIndex != 0 {
			t.Fatalf("unfiltered hybrid RRF search failed: hits=%+v err=%v", hHits, err)
		}

		// Filtered hybrid RRF search (providers + kinds)
		fhHits, err := store.Search(ctx, contracts.ChunkSearchQuery{
			AllowedSpaceIDs: []string{sp1.ID},
			SourceProviders: []string{"vfs"},
			SourceKinds:     []string{"file"},
			Query:           "VectorMotor",
			QueryEmbedding:  []float32{1, 0, 0, 0},
			EmbeddingModel:  "text-embed-test",
			TopK:            5,
		})
		if err != nil || len(fhHits) == 0 || fhHits[0].ChunkIndex != 0 {
			t.Fatalf("filtered hybrid RRF search failed: hits=%+v err=%v", fhHits, err)
		}

		// EnsureHNSWIndex validation error
		if err := store.EnsureHNSWIndex(ctx, "bad-index!", "text-embed-test", 4, nil); err == nil {
			t.Fatal("expected error for invalid HNSW index name")
		}
		// EnsureHNSWIndex leaseFn error propagation
		leaseErr := errors.New("memory lease denied")
		if err := store.EnsureHNSWIndex(ctx, "idx_rag_lease_fail", "text-embed-test", 4, func(context.Context, int64) (func(), error) {
			return nil, leaseErr
		}); !errors.Is(err, leaseErr) {
			t.Fatalf("expected leaseErr, got %v", err)
		}
		// EnsureHNSWIndex with admission (no leaseFn)
		idxName := "idx_rag_test_embed_4"
		if err := store.EnsureHNSWIndex(ctx, idxName, "text-embed-test", 4, nil); err != nil {
			t.Fatalf("EnsureHNSWIndex with admission: %v", err)
		}
		// Second call hits in-memory ensuredIndexes cache
		if err := store.EnsureHNSWIndex(ctx, idxName, "text-embed-test", 4, nil); err != nil {
			t.Fatalf("EnsureHNSWIndex cached: %v", err)
		}
		// Fresh store instance hits pg_index valid fast-path
		freshStore := NewStore(tk.Pool, nil)
		if err := freshStore.EnsureHNSWIndex(ctx, idxName, "text-embed-test", 4, nil); err != nil {
			t.Fatalf("EnsureHNSWIndex fresh store pg_index fast-path: %v", err)
		}
		// Second index with custom leaseFn
		leaseReleased := false
		if err := freshStore.EnsureHNSWIndex(ctx, "idx_rag_test_embed_4_b", "text-embed-test", 4, func(context.Context, int64) (func(), error) {
			return func() { leaseReleased = true }, nil
		}); err != nil {
			t.Fatalf("EnsureHNSWIndex with leaseFn: %v", err)
		}
		if !leaseReleased {
			t.Fatal("expected leaseFn release callback to be called")
		}
		// dropInvalidIndexIfPresent on invalid identifier & valid existing index (must keep valid index)
		conn, err := tk.Pool.Acquire(ctx)
		if err != nil {
			t.Fatalf("acquire conn: %v", err)
		}
		dropInvalidIndexIfPresent(ctx, conn, "bad-ident!")
		dropInvalidIndexIfPresent(ctx, conn, idxName)
		conn.Release()
	}
}

func TestStorePG17_GracefulNoPGVectorDegradation(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()

	// Create document_chunks WITHOUT installing pgvector extension (pure PG17 TEXT fallback schema),
	// mirroring 0001_mod_rag_pgvector.sql's ELSE branch on a host lacking pgvector.
	_, err := tk.Pool.Exec(ctx, `
		CREATE TABLE IF NOT EXISTS document_chunks (
			id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
			space_id           UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
			source_provider    TEXT NOT NULL DEFAULT 'vfs',
			source_kind        TEXT NOT NULL DEFAULT 'file',
			source_uri         TEXT NOT NULL,
			source_rev         TEXT NOT NULL DEFAULT '',
			chunk_index        INT NOT NULL,
			parent_chunk_index INT NOT NULL DEFAULT -1,
			block_type         TEXT NOT NULL DEFAULT 'paragraph',
			heading_path       TEXT NOT NULL DEFAULT '',
			content            TEXT NOT NULL,
			anchor_meta        JSONB NOT NULL DEFAULT '{}'::jsonb,
			embedding          TEXT,
			embedding_dim      INT,
			embedding_model    TEXT NOT NULL DEFAULT '',
			search_tokens      TSVECTOR NOT NULL DEFAULT ''::tsvector,
			created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
			UNIQUE (space_id, source_provider, source_uri, chunk_index)
		);
	`)
	if err != nil {
		t.Fatalf("create no-pgvector document_chunks: %v", err)
	}

	sp := tk.CreateSpace(t, "rag-novec", "RAG NoVec Space")
	mod := NewModule(Config{Pool: tk.Pool})
	store := mod.Store()

	// Fresh TestKernel temp DB has zero pgvector extension installed.
	if store.HasPGVector(ctx) {
		t.Fatal("expected HasPGVector=false on fresh TestKernel temp DB without vector extension")
	}
	h := mod.Health(ctx)
	if !h.Healthy || !strings.Contains(h.Message, "pgvector absent") {
		t.Fatalf("expected degraded-to-FTS healthy message, got %+v", h)
	}

	// EnsureHNSWIndex must cleanly no-op when pgvector is absent.
	if err := store.EnsureHNSWIndex(ctx, "idx_novec_hnsw", "text-embed-test", 4, nil); err != nil {
		t.Fatalf("EnsureHNSWIndex without pgvector should no-op, got %v", err)
	}

	// Seed a pure-FTS chunk.
	uri := "fdb://rag-novec/vfs/file/f1"
	if _, err := store.ReplaceSourceChunks(ctx, sp.ID, "vfs", uri, []contracts.ChunkRecord{
		{
			SourceKind:  "file",
			SourceURI:   uri,
			ChunkIndex:  0,
			HeadingPath: "Fallback",
			Content:     "PlainPG17Fallback keyword match 降级检索",
		},
	}); err != nil {
		t.Fatalf("ReplaceSourceChunks no-pgvector: %v", err)
	}

	// 1. Search with QueryEmbedding while HasPGVector=false routes cleanly to lexical FTS.
	hits, err := store.Search(ctx, contracts.ChunkSearchQuery{
		AllowedSpaceIDs: []string{sp.ID},
		Query:           "PlainPG17Fallback",
		QueryEmbedding:  []float32{1, 0, 0, 0},
		EmbeddingModel:  "text-embed-test",
		TopK:            5,
	})
	if err != nil || len(hits) != 1 {
		t.Fatalf("Search degrade (HasPGVector=false): len=%d err=%v", len(hits), err)
	}

	// 2. Force pgVectorState=1 to exercise runtime isMissingPGVectorError recovery in searchHybridRRF
	// (unrecognized hnsw.iterative_scan GUC -> flips pgVectorState=2 -> falls back to lexical search).
	store.SetPGVectorAvailable(true)
	hits2, err := store.Search(ctx, contracts.ChunkSearchQuery{
		AllowedSpaceIDs: []string{sp.ID},
		Query:           "PlainPG17Fallback",
		QueryEmbedding:  []float32{1, 0, 0, 0},
		EmbeddingModel:  "text-embed-test",
		TopK:            5,
	})
	if err != nil || len(hits2) != 1 {
		t.Fatalf("Search runtime fallback from missing pgvector error: len=%d err=%v", len(hits2), err)
	}
	if store.HasPGVector(ctx) {
		t.Fatal("expected pgVectorState to flip to absent (false) after missing pgvector error")
	}

	// 3. Runtime fallback with empty lexical query returns empty slice without error.
	store.SetPGVectorAvailable(true)
	hits3, err := store.Search(ctx, contracts.ChunkSearchQuery{
		AllowedSpaceIDs: []string{sp.ID},
		Query:           "",
		QueryEmbedding:  []float32{1, 0, 0, 0},
		EmbeddingModel:  "text-embed-test",
		TopK:            5,
	})
	if err != nil || len(hits3) != 0 {
		t.Fatalf("Search runtime fallback empty query: len=%d err=%v", len(hits3), err)
	}

	// 4. Health on a canceled context reports degraded when Ping fails.
	cCtx, cancel := context.WithCancel(ctx)
	cancel()
	dh := mod.Health(cCtx)
	if dh.Healthy || dh.State != "degraded" {
		t.Fatalf("expected degraded health on canceled ctx ping, got %+v", dh)
	}
}
