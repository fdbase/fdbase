package tables_test

import (
	"context"
	"errors"
	"fmt"
	"testing"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/modules/tables"
	"github.com/fdbase/fdbase/server/internal/testkernel"
)

func TestTables_AggregateRows_QueryByKeys_And_UNNESTBulk_PG17(t *testing.T) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)
	if err := tables.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("tables.Migrate: %v", err)
	}

	sp := tk.CreateSpace(t, "tbl-p1-"+uuid.NewString()[:6], "Tables Phase 1 Space")
	store := tables.NewStoreWithPools(tk.Pool, tk.Pool, tables.WithEventBus(tk.EventBus))
	actor := tables.Actor{Type: "user", ID: tk.Owner.User.ID}

	// Create target table for link UNNEST test.
	customersTbl, err := store.CreateTable(ctx, tables.CreateTableInput{
		OrgID:   tk.Org.ID,
		SpaceID: sp.ID,
		Slug:    "customers",
		Name:    "Customers",
		Fields: []tables.AddFieldInput{
			{FieldKey: "code", Name: "Code", Type: tables.FieldTypeText},
			{FieldKey: "name", Name: "Name", Type: tables.FieldTypeText},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable(customers): %v", err)
	}
	c1, err := store.UpsertRecord(ctx, customersTbl.Table.ID, actor, tables.UpsertRecordInput{Data: map[string]any{"code": "C1", "name": "Acme"}})
	if err != nil {
		t.Fatalf("UpsertRecord(c1): %v", err)
	}
	c2, err := store.UpsertRecord(ctx, customersTbl.Table.ID, actor, tables.UpsertRecordInput{Data: map[string]any{"code": "C2", "name": "Beta"}})
	if err != nil {
		t.Fatalf("UpsertRecord(c2): %v", err)
	}

	ordersTbl, err := store.CreateTable(ctx, tables.CreateTableInput{
		OrgID:   tk.Org.ID,
		SpaceID: sp.ID,
		Slug:    "orders",
		Name:    "Orders",
		Fields: []tables.AddFieldInput{
			{FieldKey: "order_no", Name: "Order No", Type: tables.FieldTypeText},
			{FieldKey: "region", Name: "Region", Type: tables.FieldTypeSingleSelect},
			{FieldKey: "amount", Name: "Amount", Type: tables.FieldTypeNumber},
			{FieldKey: "cost", Name: "Cost", Type: tables.FieldTypeCurrency, Sensitive: true},
			{FieldKey: "cust_links", Name: "Customers", Type: tables.FieldTypeLink, Options: map[string]any{"target_table_id": customersTbl.Table.ID}},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable(orders): %v", err)
	}

	// 1. UNNEST Bulk Insert (50 rows via BulkRecords ValuesList + link UNNEST).
	vals := make([]tables.BulkRowValue, 50)
	for i := 0; i < 50; i++ {
		region := "EU"
		if i%2 == 1 {
			region = "APAC"
		}
		vals[i] = tables.BulkRowValue{
			Data: map[string]any{
				"order_no":   fmt.Sprintf("SO-%03d", i+1),
				"region":     region,
				"amount":     float64((i + 1) * 10),
				"cost":       map[string]any{"amount": float64((i + 1) * 5), "currency": "USD"},
				"cust_links": []string{c1.ID, c2.ID, c1.ID}, // includes duplicate to verify UNNEST dedupe!
			},
		}
	}
	insRes, err := store.BulkRecords(ctx, ordersTbl.Table.ID, actor, tables.BulkRecordsInput{
		Action:     "update",
		ValuesList: vals,
	})
	if err != nil {
		t.Fatalf("BulkRecords(insert 50): %v", err)
	}
	if insRes.Inserted != 50 || insRes.Affected != 50 || len(insRes.Records) != 50 {
		t.Fatalf("expected 50 inserted records, got %+v", insRes)
	}
	// Verify contiguous auto_numbers from batch table_sequences allocation.
	if insRes.Records[0].AutoNumber != 1 || insRes.Records[49].AutoNumber != 50 {
		t.Fatalf("expected contiguous auto_numbers 1..50, got %d..%d", insRes.Records[0].AutoNumber, insRes.Records[49].AutoNumber)
	}

	// Verify UNNEST syncRecordLinksTx wrote 2 unique links per row (100 total).
	var linkCnt int
	if err := tk.Pool.QueryRow(ctx, `SELECT COUNT(*) FROM table_record_links WHERE from_table_id = $1::uuid`, ordersTbl.Table.ID).Scan(&linkCnt); err != nil {
		t.Fatalf("count table_record_links: %v", err)
	}
	if linkCnt != 100 {
		t.Fatalf("expected 100 deduplicated link rows, got %d", linkCnt)
	}

	// 2. Single-RTT AggregateRows with GIN ExtraWhereSQL (EU = 25 rows: indices 0,2,4..48 -> amounts 10,30,50..490).
	aggRes, err := store.AggregateRows(ctx, ordersTbl.Table.ID, tables.AggregateRowsInput{
		Aggregates: []tables.RowAggregateSpec{
			{Alias: "cnt", Op: "count"},
			{Alias: "total_amt", Op: "sum", Property: "amount"},
			{Alias: "avg_amt", Op: "avg", Property: "amount"},
			{Alias: "min_amt", Op: "min", Property: "amount"},
			{Alias: "max_amt", Op: "max", Property: "amount"},
			{Alias: "total_cost", Op: "sum", Property: "cost"},
		},
		ExtraWhereSQL:    `(data @> $1::jsonb)`,
		ExtraWhereArgs:   []any{`{"region":"EU"}`},
		CanViewSensitive: true,
	})
	if err != nil {
		t.Fatalf("AggregateRows: %v", err)
	}
	// Sum of 10, 30, ..., 490 = 25 * 250 = 6250; avg = 250; min = 10; max = 490; cost sum = 3125.
	if aggRes.Total != 25 || aggRes.Aggregations["cnt"] != 25 {
		t.Fatalf("expected total=25, got %+v", aggRes)
	}
	if aggRes.Aggregations["total_amt"] != 6250.0 || aggRes.Aggregations["avg_amt"] != 250.0 ||
		aggRes.Aggregations["min_amt"] != 10.0 || aggRes.Aggregations["max_amt"] != 490.0 ||
		aggRes.Aggregations["total_cost"] != 3125.0 {
		t.Fatalf("unexpected aggregation values: %+v", aggRes.Aggregations)
	}

	// Sensitive field MUST be blocked when CanViewSensitive=false.
	if _, err := store.AggregateRows(ctx, ordersTbl.Table.ID, tables.AggregateRowsInput{
		Aggregates:       []tables.RowAggregateSpec{{Alias: "c", Op: "sum", Property: "cost"}},
		CanViewSensitive: false,
	}); !errors.Is(err, tables.ErrForbidden) {
		t.Fatalf("expected ErrForbidden aggregating sensitive field, got %v", err)
	}

	// 3. EnsureFieldsIndexed + QueryRecordsByKeys (by record UUID, by business PK, and by non-PK property).
	if err := store.EnsureFieldsIndexed(ctx, ordersTbl.Table.ID, []string{"order_no", "region"}); err != nil {
		t.Fatalf("EnsureFieldsIndexed: %v", err)
	}
	byIDs, err := store.QueryRecordsByKeys(ctx, ordersTbl.Table.ID, tables.QueryRecordsByKeysInput{
		Keys:             []string{insRes.Records[0].ID, insRes.Records[1].ID},
		CanViewSensitive: true,
	})
	if err != nil || len(byIDs) != 2 {
		t.Fatalf("QueryRecordsByKeys(by UUID): len=%d err=%v", len(byIDs), err)
	}
	byProp, err := store.QueryRecordsByKeys(ctx, ordersTbl.Table.ID, tables.QueryRecordsByKeysInput{
		KeyProperty:      "order_no",
		Keys:             []string{"SO-001", "SO-010", "SO-999"},
		CanViewSensitive: true,
	})
	if err != nil || len(byProp) != 2 {
		t.Fatalf("QueryRecordsByKeys(by order_no): len=%d err=%v", len(byProp), err)
	}

	// 4. UNNEST Bulk Patch + Duplicate + Delete.
	updRes, err := store.BulkRecords(ctx, ordersTbl.Table.ID, actor, tables.BulkRecordsInput{
		Action:    "update",
		RecordIDs: []string{insRes.Records[0].ID, insRes.Records[1].ID},
		Patch:     map[string]any{"region": "LATAM"},
	})
	if err != nil || updRes.Updated != 2 || updRes.Records[0].DataVersion != 2 {
		t.Fatalf("BulkRecords(patch): res=%+v err=%v", updRes, err)
	}

	dupRes, err := store.BulkRecords(ctx, ordersTbl.Table.ID, actor, tables.BulkRecordsInput{
		Action:    "duplicate",
		RecordIDs: []string{insRes.Records[0].ID, insRes.Records[1].ID},
	})
	if err != nil || dupRes.Inserted != 2 {
		t.Fatalf("BulkRecords(duplicate): res=%+v err=%v", dupRes, err)
	}

	delRes, err := store.BulkRecords(ctx, ordersTbl.Table.ID, actor, tables.BulkRecordsInput{
		Action:    "delete",
		RecordIDs: dupRes.RecordIDs,
	})
	if err != nil || delRes.Deleted != 2 {
		t.Fatalf("BulkRecords(delete): res=%+v err=%v", delRes, err)
	}

	// Verify revisions were written for bulk delete.
	revs, err := store.ListRevisions(ctx, ordersTbl.Table.ID, dupRes.RecordIDs[0], 10)
	if err != nil || len(revs) < 2 {
		t.Fatalf("expected creation + deletion revisions for duplicated record, got len=%d err=%v", len(revs), err)
	}
}
