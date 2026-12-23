package tables

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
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
