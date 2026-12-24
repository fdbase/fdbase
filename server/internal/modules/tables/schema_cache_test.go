package tables

import (
	"context"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/platform/ha"
)

func TestSchemaCache_HitCloneTTLEvictionAndInvalidation(t *testing.T) {
	now := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	store := NewStore(nil, WithSchemaCacheTTL(30*time.Second), WithSchemaCacheCapacity(4))
	store.schemaCache.now = func() time.Time { return now }

	tid := uuid.NewString()
	store.schemaCache.Put(tid, TableWithSchema{
		Table: Table{ID: tid, Name: "Orders", ApprovalLockFields: []string{"amount"}},
		Fields: []Field{
			{ID: uuid.NewString(), FieldKey: "status", Type: FieldTypeSingleSelect, Options: map[string]any{"choices": []string{"open", "closed"}}},
		},
		Views: []View{
			{ID: uuid.NewString(), Name: "Default", Kind: ViewKindGrid, Config: map[string]any{"sort": "auto_number"}},
		},
	})

	// 1. Hot hit served directly without touching DB pool (pool == nil).
	got, err := store.GetTableWithSchema(context.Background(), tid)
	if err != nil {
		t.Fatalf("GetTableWithSchema cached hit failed: %v", err)
	}
	if got.Table.Name != "Orders" || len(got.Fields) != 1 || len(got.Views) != 1 {
		t.Fatalf("unexpected cached schema: %+v", got)
	}

	// 2. Mutating caller copy must not corrupt cached entry.
	got.Fields[0].Name = "MUTATED"
	got.Fields[0].Options["injected"] = true
	got2, err := store.GetTableWithSchema(context.Background(), tid)
	if err != nil {
		t.Fatalf("second GetTableWithSchema failed: %v", err)
	}
	if got2.Fields[0].Name == "MUTATED" {
		t.Fatalf("caller mutation leaked into cached schema")
	}
	if _, leaked := got2.Fields[0].Options["injected"]; leaked {
		t.Fatalf("caller options map mutation leaked into cached schema")
	}

	// 3. Explicit invalidation evicts immediately.
	store.InvalidateTableSchema(tid)
	if _, ok := store.schemaCache.Get(tid); ok {
		t.Fatalf("expected schema evicted after InvalidateTableSchema")
	}

	// 4. Capacity bound (4) evicts LRU entries.
	for i := 0; i < 10; i++ {
		id := uuid.NewString()
		store.schemaCache.Put(id, TableWithSchema{Table: Table{ID: id}})
	}
	if store.schemaCache.Len() != 4 {
		t.Fatalf("schemaCache.Len() = %d, want 4", store.schemaCache.Len())
	}

	// 5. TTL expiry after 30s.
	store.schemaCache.Put(tid, TableWithSchema{Table: Table{ID: tid}})
	now = now.Add(31 * time.Second)
	if _, ok := store.schemaCache.Get(tid); ok {
		t.Fatalf("expected schema expired after 30s TTL")
	}
}

func TestBuildRecordWhereSQL_GINPushdownAndFTSSearch(t *testing.T) {
	tid := uuid.NewString()
	fields := []Field{
		{FieldKey: "status", Type: FieldTypeSingleSelect, Indexed: false},
		{FieldKey: "region", Type: FieldTypeText, Indexed: true},
		{FieldKey: "tags", Type: FieldTypeMultiSelect, Indexed: false},
		{FieldKey: "secret", Type: FieldTypeText, Sensitive: true},
	}

	// Non-indexed single_select eq pushes down to JSONB containment (@>) for idx_tr_data_gin.
	b, err := buildRecordWhereSQL(tid, fields, QueryRecordsInput{
		Filters: []QueryFilter{
			{Field: "status", Op: "eq", Value: "open"},
			{Field: "tags", Op: "in", Value: []string{"vip", "urgent"}},
			{Field: "region", Op: "eq", Value: "APAC"}, // indexed -> keeps fdbase_jsonb_text B-Tree match
		},
	})
	if err != nil {
		t.Fatalf("buildRecordWhereSQL failed: %v", err)
	}
	sqlStr, args := b.Build()
	if !strings.Contains(sqlStr, "data @>") {
		t.Fatalf("expected JSONB @> GIN pushdown in SQL, got: %s", sqlStr)
	}
	if !strings.Contains(sqlStr, "fdbase_jsonb_text(data -> 'region') =") {
		t.Fatalf("expected indexed field to preserve B-Tree expression predicate, got: %s", sqlStr)
	}
	if len(args) < 4 {
		t.Fatalf("expected bound args for filters, got %d", len(args))
	}

	// FTS mode uses jsonb_to_tsvector + to_tsquery instead of 20-way OR ILIKE.
	bFTS, err := buildRecordWhereSQLMode(tid, fields, QueryRecordsInput{
		Search:           "SKU-001",
		CanViewSensitive: true,
	}, true)
	if err != nil {
		t.Fatalf("buildRecordWhereSQLMode(FTS) failed: %v", err)
	}
	ftsSQL, _ := bFTS.Build()
	if !strings.Contains(ftsSQL, "jsonb_to_tsvector('simple', data") || !strings.Contains(ftsSQL, "to_tsquery('simple'") {
		t.Fatalf("expected GIN FTS predicate in SQL, got: %s", ftsSQL)
	}
	if strings.Contains(ftsSQL, "ILIKE") {
		t.Fatalf("FTS fast-path should not emit ILIKE scan, got: %s", ftsSQL)
	}

	// Fallback substring search binds only 1 shared ILIKE parameter regardless of field count.
	bSub, err := buildRecordWhereSQLMode(tid, fields, QueryRecordsInput{
		Search:           "abc",
		CanViewSensitive: false, // excludes sensitive column
	}, false)
	if err != nil {
		t.Fatalf("buildRecordWhereSQLMode(substring) failed: %v", err)
	}
	subSQL, subArgs := bSub.Build()
	if strings.Contains(subSQL, "secret") {
		t.Fatalf("hidden sensitive field must not appear in search SQL: %s", subSQL)
	}
	if len(subArgs) != 2 { // $1=tableID, $2=shared likePattern
		t.Fatalf("expected 2 bound args (tableID + 1 shared ILIKE pattern), got %d (%v)", len(subArgs), subArgs)
	}
}

func BenchmarkGetTableWithSchema_CacheHit(b *testing.B) {
	store := NewStore(nil, WithSchemaCacheTTL(30*time.Second))
	tid := uuid.NewString()
	store.schemaCache.Put(tid, TableWithSchema{
		Table: Table{ID: tid, Name: "BenchTable"},
		Fields: []Field{
			{ID: uuid.NewString(), FieldKey: "fld_1", Name: "SKU", Type: FieldTypeText},
			{ID: uuid.NewString(), FieldKey: "fld_2", Name: "Amount", Type: FieldTypeNumber},
		},
		Views: []View{
			{ID: uuid.NewString(), Name: "Grid", Kind: ViewKindGrid},
		},
	})
	ctx := context.Background()
	b.ReportAllocs()
	b.RunParallel(func(pb *testing.PB) {
		for pb.Next() {
			if _, err := store.GetTableWithSchema(ctx, tid); err != nil {
				b.Fatal(err)
			}
		}
	})
}

type testHACluster struct {
	mu    sync.RWMutex
	nodes map[string]*testHAReplicaBus
}

type testHAReplicaBus struct {
	cluster *testHACluster
	nodeID  string

	mu   sync.RWMutex
	subs map[string][]ha.SignalHandler
}

func newTestHACluster() *testHACluster {
	return &testHACluster{nodes: make(map[string]*testHAReplicaBus)}
}

func (c *testHACluster) Replica(nodeID string) *testHAReplicaBus {
	c.mu.Lock()
	defer c.mu.Unlock()
	r := &testHAReplicaBus{
		cluster: c,
		nodeID:  nodeID,
		subs:    make(map[string][]ha.SignalHandler),
	}
	c.nodes[nodeID] = r
	return r
}

func (r *testHAReplicaBus) Publish(ctx context.Context, sig ha.ControlSignal) error {
	if sig.Origin == "" {
		sig.Origin = r.nodeID
	}
	r.cluster.mu.RLock()
	peers := make([]*testHAReplicaBus, 0, len(r.cluster.nodes))
	for id, node := range r.cluster.nodes {
		if id == sig.Origin {
			continue
		}
		peers = append(peers, node)
	}
	r.cluster.mu.RUnlock()

	for _, peer := range peers {
		peer.mu.RLock()
		handlers := append([]ha.SignalHandler(nil), peer.subs[sig.Type]...)
		peer.mu.RUnlock()
		for _, h := range handlers {
			h(ctx, sig)
		}
	}
	return nil
}

func (r *testHAReplicaBus) Subscribe(eventType string, handler ha.SignalHandler) func() {
	r.mu.Lock()
	r.subs[eventType] = append(r.subs[eventType], handler)
	r.mu.Unlock()
	return func() {
		r.mu.Lock()
		delete(r.subs, eventType)
		r.mu.Unlock()
	}
}

func TestSchemaCache_HABroadcastInvalidatesPeerReplica(t *testing.T) {
	cluster := newTestHACluster()
	storeA := NewStore(nil, WithSchemaCacheTTL(5*time.Minute), WithHABroadcaster(cluster.Replica("replica-a")))
	storeB := NewStore(nil, WithSchemaCacheTTL(5*time.Minute))
	unsubB := storeB.AttachHABroadcaster(cluster.Replica("replica-b"))
	defer unsubB()

	tid1 := uuid.NewString()
	tid2 := uuid.NewString()
	s1 := TableWithSchema{Table: Table{ID: tid1, Name: "Table 1"}}
	s2 := TableWithSchema{Table: Table{ID: tid2, Name: "Table 2"}}
	storeA.schemaCache.Put(tid1, s1)
	storeA.schemaCache.Put(tid2, s2)
	storeB.schemaCache.Put(tid1, s1)
	storeB.schemaCache.Put(tid2, s2)

	// 1. Replica A invalidates tid1 -> Replica B's schemaCache MUST evict tid1 immediately, keeping tid2.
	storeA.InvalidateTableSchema(tid1)
	if _, ok := storeA.schemaCache.Get(tid1); ok {
		t.Fatalf("expected replica A schemaCache to evict %s", tid1)
	}
	if _, ok := storeB.schemaCache.Get(tid1); ok {
		t.Fatalf("expected replica B schemaCache to invalidate %s via HA broadcast from replica A", tid1)
	}
	if _, ok := storeB.schemaCache.Get(tid2); !ok {
		t.Fatalf("expected replica B schemaCache to retain unaffected table %s", tid2)
	}

	// 2. Replica A invalidates all -> Replica B's schemaCache clears completely.
	storeA.InvalidateAllTableSchemas()
	if _, ok := storeB.schemaCache.Get(tid2); ok {
		t.Fatalf("expected replica B schemaCache to evict %s on InvalidateAllTableSchemas broadcast", tid2)
	}

	// 3. After detaching Replica B, broadcasts no longer affect it.
	unsubB()
	storeB.schemaCache.Put(tid2, s2)
	storeA.InvalidateTableSchema(tid2)
	if _, ok := storeB.schemaCache.Get(tid2); !ok {
		t.Fatalf("expected detached replica B to remain unaffected by subsequent broadcasts")
	}
}

func TestSchemaCache_RealPG17ControlBusInvalidatesPeerReplica(t *testing.T) {
	dsn := strings.TrimSpace(os.Getenv("FDBASE_DATABASE_URL"))
	if dsn == "" {
		dsn = strings.TrimSpace(os.Getenv("DATABASE_URL"))
	}
	if dsn == "" {
		t.Skip("DATABASE_URL not set; skipping PG17 HA ControlBus test")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatalf("pgxpool.New: %v", err)
	}
	defer pool.Close()

	ch := "fdb_tbl_sc_" + strings.ReplaceAll(uuid.NewString(), "-", "")[:12]
	busA, err := ha.NewControlBus(ha.BusConfig{DirectPool: pool, NodeID: "tbl-node-a", Channel: ch})
	if err != nil {
		t.Fatalf("NewControlBus A: %v", err)
	}
	defer func() { _ = busA.Close() }()
	busB, err := ha.NewControlBus(ha.BusConfig{DirectPool: pool, NodeID: "tbl-node-b", Channel: ch})
	if err != nil {
		t.Fatalf("NewControlBus B: %v", err)
	}
	defer func() { _ = busB.Close() }()

	if err := busA.Start(ctx); err != nil {
		t.Fatalf("busA.Start: %v", err)
	}
	if err := busB.Start(ctx); err != nil {
		t.Fatalf("busB.Start: %v", err)
	}
	if err := busA.WaitReady(ctx); err != nil {
		t.Fatalf("busA.WaitReady: %v", err)
	}
	if err := busB.WaitReady(ctx); err != nil {
		t.Fatalf("busB.WaitReady: %v", err)
	}

	storeA := NewStore(nil, WithSchemaCacheTTL(5*time.Minute))
	unsubA := storeA.AttachHABroadcaster(busA)
	defer unsubA()
	storeB := NewStore(nil, WithSchemaCacheTTL(5*time.Minute))
	unsubB := storeB.AttachHABroadcaster(busB)
	defer unsubB()

	tid := uuid.NewString()
	storeB.schemaCache.Put(tid, TableWithSchema{Table: Table{ID: tid, Name: "Live HA Table"}})

	storeA.InvalidateTableSchema(tid)

	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if _, ok := storeB.schemaCache.Get(tid); !ok {
			return // invalidated via PG LISTEN/NOTIFY!
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for PG17 LISTEN/NOTIFY to invalidate replica B schemaCache for %s", tid)
}
