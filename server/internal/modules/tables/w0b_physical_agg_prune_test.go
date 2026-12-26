package tables

import (
	"context"
	"errors"
	"fmt"
	"testing"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/testkernel"
)

func TestParseDynamicIndexPrefixes(t *testing.T) {
	cases := []struct {
		name      string
		indexName string
		wantTbl   string
		wantFld   string
		wantOK    bool
	}{
		{
			name:      "valid lowercase dynamic index name",
			indexName: DynamicIndexPrefix + "0123456789ab_cdef01234567",
			wantTbl:   "0123456789ab",
			wantFld:   "cdef01234567",
			wantOK:    true,
		},
		{
			name:      "valid uppercase normalized to lowercase",
			indexName: DynamicIndexPrefix + "AABBCCDDEEFF_112233445566",
			wantTbl:   "aabbccddeeff",
			wantFld:   "112233445566",
			wantOK:    true,
		},
		{
			name:      "missing prefix",
			indexName: "idx_other_0123456789ab_cdef01234567",
			wantOK:    false,
		},
		{
			name:      "short table prefix",
			indexName: DynamicIndexPrefix + "012345_cdef01234567",
			wantOK:    false,
		},
		{
			name:      "short field prefix",
			indexName: DynamicIndexPrefix + "0123456789ab_cdef01",
			wantOK:    false,
		},
		{
			name:      "missing separator",
			indexName: DynamicIndexPrefix + "0123456789abcdef01234567",
			wantOK:    false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			gotTbl, gotFld, gotOK := parseDynamicIndexPrefixes(tc.indexName)
			if gotOK != tc.wantOK || gotTbl != tc.wantTbl || gotFld != tc.wantFld {
				t.Fatalf("parseDynamicIndexPrefixes(%q) = (%q, %q, %v), want (%q, %q, %v)",
					tc.indexName, gotTbl, gotFld, gotOK, tc.wantTbl, tc.wantFld, tc.wantOK)
			}
		})
	}
}

func TestPhysicalStorageDriver_AggregateRowsAndQueryRecordsByKeys_PG17(t *testing.T) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)
	if err := Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("tables.Migrate: %v", err)
	}

	sp := tk.CreateSpace(t, "tbl-w0b-phys-"+uuid.NewString()[:6], "W0B Physical Space")
	store := NewStoreWithPools(tk.Pool, tk.Pool, WithEventBus(tk.EventBus))
	actor := Actor{Type: "user", ID: tk.Owner.User.ID}

	tbl, err := store.CreateTable(ctx, CreateTableInput{
		OrgID:   tk.Org.ID,
		SpaceID: sp.ID,
		Slug:    "phys_orders",
		Name:    "Physical Orders",
		Fields: []AddFieldInput{
			{FieldKey: "order_no", Name: "Order No", Type: FieldTypeText},
			{FieldKey: "region", Name: "Region", Type: FieldTypeSingleSelect},
			{FieldKey: "amount", Name: "Amount", Type: FieldTypeNumber},
			{FieldKey: "score_txt", Name: "Score Text", Type: FieldTypeText},
			{FieldKey: "cost", Name: "Cost", Type: FieldTypeCurrency, Sensitive: true},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable: %v", err)
	}

	vals := make([]BulkRowValue, 10)
	for i := 0; i < 10; i++ {
		region := "EU"
		if i%2 == 1 {
			region = "APAC"
		}
		score := fmt.Sprintf("%d", (i+1)*2)
		if i == 9 {
			score = "not-a-number"
		}
		vals[i] = BulkRowValue{
			Data: map[string]any{
				"order_no":  fmt.Sprintf("PO-%03d", i+1),
				"region":    region,
				"amount":    float64((i + 1) * 10),
				"score_txt": score,
				"cost":      map[string]any{"amount": float64((i + 1) * 5), "currency": "USD"},
			},
		}
	}
	insRes, err := store.BulkRecords(ctx, tbl.Table.ID, actor, BulkRecordsInput{
		Action:     "update",
		ValuesList: vals,
	})
	if err != nil || insRes.Inserted != 10 {
		t.Fatalf("BulkRecords insert 10: res=%+v err=%v", insRes, err)
	}

	promo, err := store.PromoteTableToPhysical(ctx, tbl.Table.ID)
	if err != nil || promo.MigratedRows != 10 {
		t.Fatalf("PromoteTableToPhysical: promo=%+v err=%v", promo, err)
	}
	schema, err := store.GetTableWithSchema(ctx, tbl.Table.ID)
	if err != nil || schema.Table.StorageTier != StorageTierPhysical {
		t.Fatalf("expected physical storage tier, got %q err=%v", schema.Table.StorageTier, err)
	}

	var regionCol string
	for _, f := range schema.Fields {
		if f.FieldKey == "region" {
			regionCol = f.PhysicalCol
			break
		}
	}
	if regionCol == "" {
		t.Fatalf("expected physical column for region field")
	}

	// 1. (*physicalStorageDriver).AggregateRows with ExtraWhereSQL on physical column.
	// EU rows: i = 0,2,4,6,8 -> amounts 10,30,50,70,90 -> sum=250, avg=50, min=10, max=90;
	// cost amounts = 5,15,25,35,45 -> sum=125; score_txt = 2,6,10,14,18 -> sum=50.
	aggRes, err := store.AggregateRows(ctx, tbl.Table.ID, AggregateRowsInput{
		Aggregates: []RowAggregateSpec{
			{Alias: "cnt_all", Op: "count"},
			{Alias: "cnt_order", Op: "count", Property: "order_no"},
			{Alias: "cnt_auto", Op: "count", Property: "auto_number"},
			{Alias: "sum_amt", Op: "sum", Property: "amount"},
			{Alias: "avg_amt", Op: "avg", Property: "amount"},
			{Alias: "min_amt", Op: "min", Property: "amount"},
			{Alias: "max_amt", Op: "max", Property: "amount"},
			{Alias: "sum_cost", Op: "sum", Property: "cost"},
			{Alias: "sum_score", Op: "sum", Property: "score_txt"},
		},
		ExtraWhereSQL:    fmt.Sprintf(`%s = $1`, quotePhysicalIdent(regionCol)),
		ExtraWhereArgs:   []any{"EU"},
		CanViewSensitive: true,
	})
	if err != nil {
		t.Fatalf("physical AggregateRows: %v", err)
	}
	if aggRes.Total != 5 || aggRes.Aggregations["cnt_all"] != 5 || aggRes.Aggregations["cnt_order"] != 5 || aggRes.Aggregations["cnt_auto"] != 5 {
		t.Fatalf("unexpected physical count aggregations: total=%d aggs=%+v", aggRes.Total, aggRes.Aggregations)
	}
	if aggRes.Aggregations["sum_amt"] != 250.0 || aggRes.Aggregations["avg_amt"] != 50.0 ||
		aggRes.Aggregations["min_amt"] != 10.0 || aggRes.Aggregations["max_amt"] != 90.0 ||
		aggRes.Aggregations["sum_cost"] != 125.0 || aggRes.Aggregations["sum_score"] != 50.0 {
		t.Fatalf("unexpected physical numeric aggregations: %+v", aggRes.Aggregations)
	}

	// Sensitive field aggregation denied when CanViewSensitive=false.
	if _, err := store.AggregateRows(ctx, tbl.Table.ID, AggregateRowsInput{
		Aggregates:       []RowAggregateSpec{{Alias: "c", Op: "sum", Property: "cost"}},
		CanViewSensitive: false,
	}); !errors.Is(err, ErrForbidden) {
		t.Fatalf("expected ErrForbidden on physical sensitive aggregate, got %v", err)
	}

	// Unsupported op returns ErrInvalid.
	if _, err := store.AggregateRows(ctx, tbl.Table.ID, AggregateRowsInput{
		Aggregates: []RowAggregateSpec{{Alias: "bad", Op: "median", Property: "amount"}},
	}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid on unsupported aggregate op, got %v", err)
	}

	// 2. (*physicalStorageDriver).QueryRecordsByKeys:
	// 2a. By record UUIDs.
	byUUID, err := store.QueryRecordsByKeys(ctx, tbl.Table.ID, QueryRecordsByKeysInput{
		Keys:             []string{insRes.Records[0].ID, insRes.Records[4].ID},
		CanViewSensitive: true,
	})
	if err != nil || len(byUUID) != 2 {
		t.Fatalf("physical QueryRecordsByKeys by UUID: len=%d err=%v", len(byUUID), err)
	}

	// 2b. By mixed UUID + business PrimaryKeyProp ("order_no").
	byMixedPK, err := store.QueryRecordsByKeys(ctx, tbl.Table.ID, QueryRecordsByKeysInput{
		KeyProperty:      "order_no",
		PrimaryKeyProp:   "order_no",
		Keys:             []string{insRes.Records[0].ID, "PO-003", "PO-999"},
		CanViewSensitive: true,
	})
	if err != nil || len(byMixedPK) != 2 {
		t.Fatalf("physical QueryRecordsByKeys mixed UUID+PK: len=%d err=%v", len(byMixedPK), err)
	}

	// 2c. By numeric physical column ("amount") with Limit & sensitive stripping.
	byNum, err := store.QueryRecordsByKeys(ctx, tbl.Table.ID, QueryRecordsByKeysInput{
		KeyProperty:      "amount",
		Keys:             []string{"20", "40", "60"},
		CanViewSensitive: false,
		Limit:            2,
	})
	if err != nil || len(byNum) != 2 {
		t.Fatalf("physical QueryRecordsByKeys numeric+limit: len=%d err=%v", len(byNum), err)
	}
	for _, r := range byNum {
		if _, leaked := r.Data["cost"]; leaked {
			t.Fatalf("expected sensitive field cost to be stripped when CanViewSensitive=false")
		}
	}

	// 2d. By sensitive column denied when CanViewSensitive=false.
	if _, err := store.QueryRecordsByKeys(ctx, tbl.Table.ID, QueryRecordsByKeysInput{
		KeyProperty:      "cost",
		Keys:             []string{"10"},
		CanViewSensitive: false,
	}); !errors.Is(err, ErrForbidden) {
		t.Fatalf("expected ErrForbidden querying physical table by sensitive field, got %v", err)
	}
}

func TestAutoIndexAdvisor_PruneColdIndexes_ResetsIndexedMetadata_PG17(t *testing.T) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)
	if err := Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("tables.Migrate: %v", err)
	}

	sp := tk.CreateSpace(t, "tbl-w0b-prune-"+uuid.NewString()[:6], "W0B Prune Space")
	store := NewStoreWithPools(tk.Pool, tk.Pool, WithEventBus(tk.EventBus))
	advisor := NewAutoIndexAdvisor(store, MaxIndexedFieldsPerTable)

	tbl, err := store.CreateTable(ctx, CreateTableInput{
		OrgID:   tk.Org.ID,
		SpaceID: sp.ID,
		Slug:    "prune_target",
		Name:    "Prune Target",
		Fields: []AddFieldInput{
			{FieldKey: "sku", Name: "SKU", Type: FieldTypeText},
			{FieldKey: "qty", Name: "Qty", Type: FieldTypeNumber},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable: %v", err)
	}

	if _, err := store.PromoteTableToPhysical(ctx, tbl.Table.ID); err != nil {
		t.Fatalf("PromoteTableToPhysical: %v", err)
	}
	schema, err := store.GetTableWithSchema(ctx, tbl.Table.ID)
	if err != nil {
		t.Fatalf("GetTableWithSchema: %v", err)
	}
	var skuFieldID string
	for _, f := range schema.Fields {
		if f.FieldKey == "sku" {
			skuFieldID = f.ID
			break
		}
	}
	if skuFieldID == "" {
		t.Fatalf("sku field not found")
	}

	idxName, err := advisor.EnsureFieldIndex(ctx, tk.Pool, tbl.Table.ID, skuFieldID)
	if err != nil {
		t.Fatalf("EnsureFieldIndex: %v", err)
	}

	// Confirm table_fields.indexed = true in cached schema.
	schemaBefore, err := store.GetTableWithSchema(ctx, tbl.Table.ID)
	if err != nil {
		t.Fatalf("GetTableWithSchema before prune: %v", err)
	}
	foundIndexed := false
	for _, f := range schemaBefore.Fields {
		if f.ID == skuFieldID {
			foundIndexed = f.Indexed
		}
	}
	if !foundIndexed {
		t.Fatalf("expected sku field Indexed=true before prune")
	}

	// Dry-run reports the cold index without dropping or flipping indexed=false.
	dryCold, err := advisor.PruneColdIndexes(ctx, tk.Pool, 0, true)
	if err != nil {
		t.Fatalf("PruneColdIndexes(dryRun=true): %v", err)
	}
	sawIdx := false
	for _, c := range dryCold {
		if c.IndexName == idxName {
			sawIdx = true
			break
		}
	}
	if !sawIdx {
		t.Fatalf("expected dryRun cold index report to include %q, got %+v", idxName, dryCold)
	}

	// Real prune drops the index, resets table_fields.indexed=false, and invalidates schema cache!
	pruned, err := advisor.PruneColdIndexes(ctx, tk.Pool, 0, false)
	if err != nil {
		t.Fatalf("PruneColdIndexes(dryRun=false): %v", err)
	}
	prunedHit := false
	for _, c := range pruned {
		if c.IndexName == idxName {
			prunedHit = true
			break
		}
	}
	if !prunedHit {
		t.Fatalf("expected pruned list to include %q, got %+v", idxName, pruned)
	}

	// Verify cached GetTableWithSchema immediately reflects Indexed=false.
	schemaAfter, err := store.GetTableWithSchema(ctx, tbl.Table.ID)
	if err != nil {
		t.Fatalf("GetTableWithSchema after prune: %v", err)
	}
	for _, f := range schemaAfter.Fields {
		if f.ID == skuFieldID && f.Indexed {
			t.Fatalf("expected PruneColdIndexes to reset table_fields.indexed=false and invalidate schema cache")
		}
	}

	// Verify index is gone from pg_indexes.
	var exists bool
	if err := tk.Pool.QueryRow(ctx, `
		SELECT EXISTS(
			SELECT 1 FROM pg_indexes
			WHERE schemaname = $1 AND indexname = $2
		)
	`, physicalSchemaName, idxName).Scan(&exists); err != nil {
		t.Fatalf("check pg_indexes: %v", err)
	}
	if exists {
		t.Fatalf("expected cold index %s.%s to be dropped", physicalSchemaName, idxName)
	}
}
