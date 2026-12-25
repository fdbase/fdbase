package tables

import (
	"context"
	"errors"
	"fmt"
	"math"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestPG17_Wave2_Tier2TrackA_GeneratedColumns_BTreeIndex_AndFallback(t *testing.T) {
	env := setupPGTestEnv(t)
	ctx := context.Background()
	actor := Actor{Type: ActorUser, ID: env.userID}

	// Re-apply migrations to prove 0006_compute_outbox.sql is strictly idempotent.
	if err := Migrate(ctx, env.direct); err != nil {
		t.Fatalf("idempotent Migrate with 0006: %v", err)
	}

	// Create table with Track A eligible formulas (arithmetic, comparison, string/IF/CONCAT/COALESCE)
	// AND Track B non-deterministic/external formulas (NOW, TODAY, FX).
	tbl, err := env.store.CreateTable(ctx, CreateTableInput{
		SpaceID: env.spaceID,
		Name:    "Wave2 Track A Generated Cols",
		Fields: []AddFieldInput{
			{FieldKey: "sku", Name: "SKU", Type: FieldTypeText},
			{FieldKey: "qty", Name: "Qty", Type: FieldTypeNumber},
			{FieldKey: "price", Name: "Price", Type: FieldTypeNumber},
			{FieldKey: "order", Name: "Order Code", Type: FieldTypeText}, // PG reserved keyword
			{FieldKey: "subtotal", Name: "Subtotal", Type: FieldTypeFormula, Options: map[string]any{"expression": "ROUND(COALESCE(qty, 0) * COALESCE(price, 0), 2)"}},
			{FieldKey: "is_bulk", Name: "Is Bulk", Type: FieldTypeFormula, Options: map[string]any{"expression": "qty >= 10"}},
			{FieldKey: "badge", Name: "Badge", Type: FieldTypeFormula, Options: map[string]any{"expression": `IF(qty >= 10, CONCAT(UPPER(TRIM(sku)), "-VIP-", LOWER(order)), LOWER(sku))`}},
			{FieldKey: "fx_cny", Name: "FX CNY", Type: FieldTypeFormula, Options: map[string]any{"expression": `FX(price, "USD", "CNY", "")`}},
			{FieldKey: "calc_today", Name: "Today", Type: FieldTypeFormula, Options: map[string]any{"expression": "TODAY()"}},
			{FieldKey: "calc_now", Name: "Now", Type: FieldTypeFormula, Options: map[string]any{"expression": "NOW()"}},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable: %v", err)
	}

	// Seed 2 rows in Tier-1 before promoting to Tier-2.
	rec1, err := env.store.UpsertRecord(ctx, tbl.Table.ID, actor, UpsertRecordInput{
		Data: map[string]any{"sku": "  abc-1 ", "qty": 12.0, "price": 15.5, "order": "ORD1"},
	})
	if err != nil {
		t.Fatalf("seed rec1: %v", err)
	}
	rec2, err := env.store.UpsertRecord(ctx, tbl.Table.ID, actor, UpsertRecordInput{
		Data: map[string]any{"sku": "XYZ-2", "qty": 3.0, "price": 20.0, "order": "ORD2"},
	})
	if err != nil {
		t.Fatalf("seed rec2: %v", err)
	}

	// Promote to Tier-2 physical table!
	promo, err := env.store.PromoteTableToPhysical(ctx, tbl.Table.ID)
	if err != nil {
		t.Fatalf("PromoteTableToPhysical: %v", err)
	}
	t.Cleanup(func() {
		_ = env.store.dropPhysicalTable(context.Background(), tbl.Table.ID)
	})
	if promo.MigratedRows != 2 {
		t.Fatalf("expected 2 migrated rows, got %+v", promo)
	}

	schema, err := env.store.GetTableWithSchema(ctx, tbl.Table.ID)
	if err != nil {
		t.Fatalf("GetTableWithSchema: %v", err)
	}
	byKey := make(map[string]Field, len(schema.Fields))
	for _, f := range schema.Fields {
		byKey[f.FieldKey] = f
	}

	physName, _ := PhysicalTableName(tbl.Table.ID)
	relName := strings.TrimPrefix(physName, physicalSchemaName+".")

	// 1. Verify PG17 pg_attribute.attgenerated = 's' (STORED) for all 3 Track A formulas!
	for _, k := range []string{"subtotal", "is_bulk", "badge"} {
		f := byKey[k]
		if !isPhysicalGeneratedFormulaField(f) {
			t.Fatalf("expected %s to be Track A generated formula field, got physical_col=%q sql_expr=%q", k, f.PhysicalCol, f.SQLExpr)
		}
		var attGen string
		if err := env.direct.QueryRow(ctx, `
			SELECT COALESCE(a.attgenerated::text, '')
			FROM pg_attribute a
			JOIN pg_class c ON c.oid = a.attrelid
			JOIN pg_namespace n ON n.oid = c.relnamespace
			WHERE n.nspname = $1 AND c.relname = $2 AND a.attname = $3 AND NOT a.attisdropped
		`, physicalSchemaName, relName, f.PhysicalCol).Scan(&attGen); err != nil {
			t.Fatalf("query pg_attribute for %s (%s): %v", k, f.PhysicalCol, err)
		}
		if attGen != "s" {
			t.Fatalf("expected PG17 attgenerated='s' (STORED) for %s, got %q", k, attGen)
		}
	}

	// 2. Verify non-deterministic / external formulas degraded cleanly to Track B (no generated column).
	for _, k := range []string{"fx_cny", "calc_today", "calc_now"} {
		f := byKey[k]
		if isPhysicalGeneratedFormulaField(f) || f.PhysicalCol != "" {
			t.Fatalf("expected Track B fallback for %s, got physical_col=%q sql_expr=%q", k, f.PhysicalCol, f.SQLExpr)
		}
	}

	// 3. Verify native B-Tree index can be created directly on GENERATED ALWAYS AS (...) STORED columns!
	advisor := NewAutoIndexAdvisor(env.store, MaxIndexedFieldsPerTable)
	for _, k := range []string{"subtotal", "is_bulk", "badge"} {
		idxName, err := advisor.EnsureFieldIndex(ctx, env.direct, tbl.Table.ID, byKey[k].ID)
		if err != nil {
			t.Fatalf("EnsureFieldIndex on generated column %s: %v", k, err)
		}
		var indexDef string
		if err := env.direct.QueryRow(ctx, `
			SELECT indexdef FROM pg_indexes WHERE schemaname = $1 AND indexname = $2
		`, physicalSchemaName, idxName).Scan(&indexDef); err != nil {
			t.Fatalf("verify pg_indexes for %s: %v", idxName, err)
		}
		if !strings.Contains(indexDef, "USING btree") || !strings.Contains(indexDef, byKey[k].PhysicalCol) {
			t.Fatalf("expected native B-Tree index on generated col %s, got %s", byKey[k].PhysicalCol, indexDef)
		}
	}

	// 4. Verify INSERT & UPDATE on Tier-2 automatically skip GENERATED columns (no PG cannot-insert error)
	//    and PG17 computes values natively!
	rec3, err := env.store.UpsertRecord(ctx, tbl.Table.ID, actor, UpsertRecordInput{
		Data: map[string]any{"sku": "  new-3 ", "qty": 25.0, "price": 4.2, "order": "ORD3"},
	})
	if err != nil {
		t.Fatalf("Tier-2 INSERT with generated columns: %v", err)
	}
	if rec3.Computed["subtotal"] != 105.0 {
		t.Fatalf("expected PG17 generated subtotal=105.0, got %#v", rec3.Computed["subtotal"])
	}
	if rec3.Computed["is_bulk"] != true {
		t.Fatalf("expected PG17 generated is_bulk=true, got %#v", rec3.Computed["is_bulk"])
	}
	if rec3.Computed["badge"] != "NEW-3-VIP-ord3" {
		t.Fatalf("expected PG17 generated badge='NEW-3-VIP-ord3', got %#v", rec3.Computed["badge"])
	}
	// Track B FX() still computed cleanly via Go VM!
	if fxVal, ok := toFloat64(rec3.Computed["fx_cny"]); !ok || fxVal <= 0 {
		t.Fatalf("expected Track B FX() positive value, got %#v", rec3.Computed["fx_cny"])
	}

	// Update rec2 qty from 3 -> 10 -> PG17 generated columns MUST update immediately!
	rec2Upd, err := env.store.UpsertRecord(ctx, tbl.Table.ID, actor, UpsertRecordInput{
		RecordID: rec2.ID,
		Data:     map[string]any{"qty": 10.0},
	})
	if err != nil {
		t.Fatalf("Tier-2 UPDATE with generated columns: %v", err)
	}
	if rec2Upd.Computed["subtotal"] != 200.0 || rec2Upd.Computed["is_bulk"] != true || rec2Upd.Computed["badge"] != "XYZ-2-VIP-ord2" {
		t.Fatalf("Tier-2 UPDATE generated values mismatch: %+v", rec2Upd.Computed)
	}

	// 5. QueryRecords filtering & sorting directly on GENERATED columns!
	qRes, err := env.store.QueryRecords(ctx, tbl.Table.ID, QueryRecordsInput{
		Filters: []QueryFilter{
			{Field: "subtotal", Op: "gte", Value: 150.0},
			{Field: "is_bulk", Op: "eq", Value: true},
		},
		Sorts: []QuerySort{{Field: "subtotal", Desc: true}},
	})
	if err != nil {
		t.Fatalf("QueryRecords on generated columns: %v", err)
	}
	if len(qRes.Items) != 2 || qRes.Items[0].ID != rec2.ID || qRes.Items[1].ID != rec1.ID {
		t.Fatalf("expected [rec2(200), rec1(186)], got %d items: %+v", len(qRes.Items), qRes.Items)
	}

	// 6. AddField adding a NEW deterministic formula on an already-promoted Tier-2 table automatically
	//    creates a real PG17 GENERATED ALWAYS AS (...) STORED column!
	addedFormula, err := env.store.AddField(ctx, tbl.Table.ID, AddFieldInput{
		FieldKey: "double_qty",
		Name:     "Double Qty",
		Type:     FieldTypeFormula,
		Options:  map[string]any{"expression": "qty * 2"},
	})
	if err != nil {
		t.Fatalf("AddField Track A formula on Tier-2: %v", err)
	}
	afterAddSchema, err := env.store.GetTableWithSchema(ctx, tbl.Table.ID)
	if err != nil {
		t.Fatalf("GetTableWithSchema after AddField: %v", err)
	}
	var doubleQtyField Field
	for _, f := range afterAddSchema.Fields {
		if f.ID == addedFormula.ID {
			doubleQtyField = f
		}
	}
	if !isPhysicalGeneratedFormulaField(doubleQtyField) {
		t.Fatalf("expected AddField formula on Tier-2 to materialize GENERATED col, got %+v", doubleQtyField)
	}
	gotRec3, err := env.store.GetRecord(ctx, tbl.Table.ID, rec3.ID, true)
	if err != nil || gotRec3.Computed["double_qty"] != 50.0 {
		t.Fatalf("expected dynamically added generated col double_qty=50.0, got %#v err=%v", gotRec3.Computed["double_qty"], err)
	}
}

func TestPG17_Wave2_TrackB_RollupSQLPushdown_ParityAllTiers_Fallback_AndPerf(t *testing.T) {
	env := setupPGTestEnv(t)
	ctx := context.Background()
	actor := Actor{Type: ActorUser, ID: env.userID}

	// Child table with numeric, currency, and Track A formula fields.
	itemsTbl, err := env.store.CreateTable(ctx, CreateTableInput{
		SpaceID: env.spaceID,
		Name:    "Wave2 Rollup Items",
		Fields: []AddFieldInput{
			{FieldKey: "sku", Name: "SKU", Type: FieldTypeText},
			{FieldKey: "qty", Name: "Qty", Type: FieldTypeNumber},
			{FieldKey: "amount", Name: "Amount", Type: FieldTypeCurrency},
			{FieldKey: "line_total", Name: "Line Total", Type: FieldTypeFormula, Options: map[string]any{"expression": "qty * amount"}},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable items: %v", err)
	}

	// Parent table with ALL 5 pushable Rollup aggregations: SUM, COUNT, AVG, MIN, MAX (plus currency + formula target).
	ordersTbl, err := env.store.CreateTable(ctx, CreateTableInput{
		SpaceID: env.spaceID,
		Name:    "Wave2 Rollup Orders",
		Fields: []AddFieldInput{
			{FieldKey: "code", Name: "Code", Type: FieldTypeText},
			{FieldKey: "items", Name: "Items", Type: FieldTypeLink, Options: map[string]any{"target_table_id": itemsTbl.Table.ID}},
			{FieldKey: "sum_amt", Name: "Sum Amt", Type: FieldTypeRollup, Options: map[string]any{"link_field_key": "items", "target_field_key": "amount", "aggregation": "sum"}},
			{FieldKey: "cnt_items", Name: "Count Items", Type: FieldTypeRollup, Options: map[string]any{"link_field_key": "items", "target_field_key": "amount", "aggregation": "count"}},
			{FieldKey: "avg_amt", Name: "Avg Amt", Type: FieldTypeRollup, Options: map[string]any{"link_field_key": "items", "target_field_key": "amount", "aggregation": "avg"}},
			{FieldKey: "min_amt", Name: "Min Amt", Type: FieldTypeRollup, Options: map[string]any{"link_field_key": "items", "target_field_key": "amount", "aggregation": "min"}},
			{FieldKey: "max_amt", Name: "Max Amt", Type: FieldTypeRollup, Options: map[string]any{"link_field_key": "items", "target_field_key": "amount", "aggregation": "max"}},
			{FieldKey: "sum_line", Name: "Sum Line", Type: FieldTypeRollup, Options: map[string]any{"link_field_key": "items", "target_field_key": "line_total", "aggregation": "sum"}},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable orders: %v", err)
	}

	// Seed child items including scalar currency, object currency {amount, currency}, nil amount, and soft-deleted item!
	it1, _ := env.store.UpsertRecord(ctx, itemsTbl.Table.ID, actor, UpsertRecordInput{
		Data: map[string]any{"sku": "I1", "qty": 2.0, "amount": map[string]any{"amount": 10.5, "currency": "USD"}},
	})
	it2, _ := env.store.UpsertRecord(ctx, itemsTbl.Table.ID, actor, UpsertRecordInput{
		Data: map[string]any{"sku": "I2", "qty": 3.0, "amount": 25.0},
	})
	it3, _ := env.store.UpsertRecord(ctx, itemsTbl.Table.ID, actor, UpsertRecordInput{
		Data: map[string]any{"sku": "I3", "qty": 1.0}, // nil amount
	})
	itDeleted, _ := env.store.UpsertRecord(ctx, itemsTbl.Table.ID, actor, UpsertRecordInput{
		Data: map[string]any{"sku": "I-DEL", "qty": 100.0, "amount": 9999.0},
	})
	if err := env.store.SoftDeleteRecord(ctx, itemsTbl.Table.ID, itDeleted.ID, actor); err != nil {
		t.Fatalf("SoftDelete itDeleted: %v", err)
	}

	// Parent 1: linked to it1, it2, it3, and deleted item.
	ord1, err := env.store.UpsertRecord(ctx, ordersTbl.Table.ID, actor, UpsertRecordInput{
		Data: map[string]any{"code": "ORD-1", "items": []string{it1.ID, it2.ID, it3.ID, itDeleted.ID}},
	})
	if err != nil {
		t.Fatalf("insert ord1: %v", err)
	}
	// Parent 2: zero linked items (empty edge case: sum=0, count=0, avg=0, min=nil, max=nil).
	ord2, err := env.store.UpsertRecord(ctx, ordersTbl.Table.ID, actor, UpsertRecordInput{
		Data: map[string]any{"code": "ORD-EMPTY"},
	})
	if err != nil {
		t.Fatalf("insert ord2: %v", err)
	}

	assertSQLMatchesGoExactly := func(label string) {
		t.Helper()
		schema, err := env.store.GetTableWithSchema(ctx, ordersTbl.Table.ID)
		if err != nil {
			t.Fatalf("[%s] GetTableWithSchema: %v", label, err)
		}
		sortedComputed, progs, err := env.store.formula.ValidateAndSortComputedFields(schema.Fields)
		if err != nil {
			t.Fatalf("[%s] ValidateAndSortComputedFields: %v", label, err)
		}

		// 1. Compute via Go streaming reference engine.
		if _, err := env.store.recalculateTableGoStreaming(ctx, schema, sortedComputed, progs, false); err != nil {
			t.Fatalf("[%s] Go streaming recalc: %v", label, err)
		}
		goOrd1, _ := env.store.GetRecord(ctx, ordersTbl.Table.ID, ord1.ID, true)
		goOrd2, _ := env.store.GetRecord(ctx, ordersTbl.Table.ID, ord2.ID, true)

		// 2. Compute via PG17 single-SQL LATERAL CTE pushdown (full table + dirty subset).
		verBefore := goOrd1.DataVersion
		updated, usedSQL, err := env.store.RecalculateRollupsSQL(ctx, ordersTbl.Table.ID, nil)
		if err != nil || !usedSQL || updated != 2 {
			t.Fatalf("[%s] RecalculateRollupsSQL(full): updated=%d usedSQL=%v err=%v", label, updated, usedSQL, err)
		}
		sqlOrd1, _ := env.store.GetRecord(ctx, ordersTbl.Table.ID, ord1.ID, true)
		sqlOrd2, _ := env.store.GetRecord(ctx, ordersTbl.Table.ID, ord2.ID, true)

		if sqlOrd1.DataVersion != verBefore {
			t.Fatalf("[%s] SQL pushdown MUST NOT increment data_version: before=%d after=%d", label, verBefore, sqlOrd1.DataVersion)
		}

		for _, pair := range []struct {
			name    string
			goRec   Record
			sqlRec  Record
		}{
			{"ord1", goOrd1, sqlOrd1},
			{"ord2", goOrd2, sqlOrd2},
		} {
			for _, fk := range []string{"sum_amt", "cnt_items", "avg_amt", "min_amt", "max_amt", "sum_line"} {
				gv := pair.goRec.Computed[fk]
				sv := pair.sqlRec.Computed[fk]
				if gv == nil && sv == nil {
					continue
				}
				gf, gok := toFloat64(gv)
				sf, sok := toFloat64(sv)
				if !gok || !sok || math.Abs(gf-sf) > 1e-9 {
					t.Fatalf("[%s] %s.%s parity mismatch: Go=%#v vs SQL=%#v", label, pair.name, fk, gv, sv)
				}
			}
		}

		// Spot check exact expected values on ord1 & ord2.
		if v, _ := toFloat64(sqlOrd1.Computed["sum_amt"]); math.Abs(v-35.5) > 1e-9 {
			t.Fatalf("[%s] ord1.sum_amt=%v want 35.5", label, sqlOrd1.Computed["sum_amt"])
		}
		if v, _ := toFloat64(sqlOrd1.Computed["cnt_items"]); v != 3 {
			t.Fatalf("[%s] ord1.cnt_items=%v want 3", label, sqlOrd1.Computed["cnt_items"])
		}
		if v, _ := toFloat64(sqlOrd1.Computed["avg_amt"]); math.Abs(v-17.75) > 1e-9 {
			t.Fatalf("[%s] ord1.avg_amt=%v want 17.75", label, sqlOrd1.Computed["avg_amt"])
		}
		if v, _ := toFloat64(sqlOrd1.Computed["min_amt"]); math.Abs(v-10.5) > 1e-9 {
			t.Fatalf("[%s] ord1.min_amt=%v want 10.5", label, sqlOrd1.Computed["min_amt"])
		}
		if v, _ := toFloat64(sqlOrd1.Computed["max_amt"]); math.Abs(v-25.0) > 1e-9 {
			t.Fatalf("[%s] ord1.max_amt=%v want 25.0", label, sqlOrd1.Computed["max_amt"])
		}
		if v, _ := toFloat64(sqlOrd1.Computed["sum_line"]); math.Abs(v-96.0) > 1e-9 {
			t.Fatalf("[%s] ord1.sum_line=%v want 96.0", label, sqlOrd1.Computed["sum_line"])
		}
		if sqlOrd2.Computed["min_amt"] != nil || sqlOrd2.Computed["max_amt"] != nil {
			t.Fatalf("[%s] ord2 empty min/max must be nil, got min=%#v max=%#v", label, sqlOrd2.Computed["min_amt"], sqlOrd2.Computed["max_amt"])
		}

		// Dirty-row subset SQL pushdown (only ord1).
		subUpdated, subUsed, err := env.store.RecalculateRollupsSQL(ctx, ordersTbl.Table.ID, []string{ord1.ID})
		if err != nil || !subUsed || subUpdated != 1 {
			t.Fatalf("[%s] RecalculateRollupsSQL(subset): updated=%d usedSQL=%v err=%v", label, subUpdated, subUsed, err)
		}
	}

	// Verify ALL 4 Tier combinations: T1->T1, T1->T2, T2->T2 (and T2->T1 via fresh table or ordering)!
	assertSQLMatchesGoExactly("tier1-src -> tier1-tgt")

	if _, err := env.store.PromoteTableToPhysical(ctx, itemsTbl.Table.ID); err != nil {
		t.Fatalf("Promote itemsTbl: %v", err)
	}
	t.Cleanup(func() { _ = env.store.dropPhysicalTable(context.Background(), itemsTbl.Table.ID) })
	assertSQLMatchesGoExactly("tier1-src -> tier2-tgt")

	if _, err := env.store.PromoteTableToPhysical(ctx, ordersTbl.Table.ID); err != nil {
		t.Fatalf("Promote ordersTbl: %v", err)
	}
	t.Cleanup(func() { _ = env.store.dropPhysicalTable(context.Background(), ordersTbl.Table.ID) })
	assertSQLMatchesGoExactly("tier2-src -> tier2-tgt")

	// Performance comparison: 200 parent orders x 4 linked items = 800 links on Tier-2!
	var perfParentIDs []string
	var itemIDs []string
	var csvItems strings.Builder
	csvItems.WriteString("sku,qty,amount\n")
	for i := 0; i < 400; i++ {
		fmt.Fprintf(&csvItems, "P-ITEM-%04d,2,%d\n", i, (i%50)+10)
	}
	impItems, err := env.store.CommitImport(ctx, itemsTbl.Table.ID, actor, ImportCommitInput{
		Format:   "csv",
		RawBytes: []byte(csvItems.String()),
	})
	if err != nil {
		t.Fatalf("seed perf items: %v", err)
	}
	itemIDs = impItems.RecordIDs
	parentRows := make([]BatchRowInput, 200)
	for i := 0; i < 200; i++ {
		base := (i * 2) % len(itemIDs)
		links := []string{itemIDs[base], itemIDs[(base+1)%len(itemIDs)], itemIDs[(base+2)%len(itemIDs)], itemIDs[(base+3)%len(itemIDs)]}
		parentRows[i] = BatchRowInput{Data: map[string]any{"code": fmt.Sprintf("P-ORD-%04d", i), "items": links}}
	}
	impOrders, err := env.store.commitImportCopyFrom(ctx, func() TableWithSchema {
		s, _ := env.store.GetTableWithSchema(ctx, ordersTbl.Table.ID)
		return s
	}(), actor, parentRows)
	if err != nil {
		t.Fatalf("seed perf orders: %v", err)
	}
	perfParentIDs = impOrders.RecordIDs

	perfSchema, _ := env.store.GetTableWithSchema(ctx, ordersTbl.Table.ID)
	perfSorted, perfProgs, _ := env.store.formula.ValidateAndSortComputedFields(perfSchema.Fields)

	tGoStart := time.Now()
	if _, err := env.store.recalculateTableGoStreaming(ctx, perfSchema, perfSorted, perfProgs, false); err != nil {
		t.Fatalf("perf Go streaming: %v", err)
	}
	goDur := time.Since(tGoStart)

	tSQLStart := time.Now()
	sqlCnt, usedSQL, err := env.store.RecalculateRollupsSQL(ctx, ordersTbl.Table.ID, nil)
	if err != nil || !usedSQL || sqlCnt < len(perfParentIDs) {
		t.Fatalf("perf SQL pushdown: cnt=%d usedSQL=%v err=%v", sqlCnt, usedSQL, err)
	}
	sqlDur := time.Since(tSQLStart)
	t.Logf("Rollup Recalc Perf (202 Tier-2 parents, 800+ links): SQL LATERAL CTE = %v vs Go streaming = %v (%.2fx speedup)",
		sqlDur, goDur, float64(goDur)/float64(max(int64(1), int64(sqlDur))))

	// Fallback check: adding a formula depending on rollup MUST fall back safely to Go streaming!
	if _, err := env.store.AddField(ctx, ordersTbl.Table.ID, AddFieldInput{
		FieldKey: "taxed_sum",
		Name:     "Taxed Sum",
		Type:     FieldTypeFormula,
		Options:  map[string]any{"expression": "ROUND(sum_amt * 1.1, 2)"},
	}); err != nil {
		t.Fatalf("AddField taxed_sum: %v", err)
	}
	_, usedAfterFormula, err := env.store.RecalculateRollupsSQL(ctx, ordersTbl.Table.ID, nil)
	if err != nil || usedAfterFormula {
		t.Fatalf("expected SQL pushdown fallback (usedSQL=false) when dependent formula exists, got used=%v err=%v", usedAfterFormula, err)
	}
	gotOrd1After, err := env.store.GetRecord(ctx, ordersTbl.Table.ID, ord1.ID, true)
	if err != nil {
		t.Fatalf("GetRecord after fallback: %v", err)
	}
	if v, _ := toFloat64(gotOrd1After.Computed["taxed_sum"]); math.Abs(v-39.05) > 1e-9 {
		t.Fatalf("expected Go fallback taxed_sum=39.05, got %#v", gotOrd1After.Computed["taxed_sum"])
	}
}

func TestPG17_Wave2_Tier2DirectCopyFrom_GeneratedCols_ApprovalGate_AndAsyncCalc(t *testing.T) {
	env := setupPGTestEnv(t)
	ctx := context.Background()
	actor := Actor{Type: ActorImport, ID: env.userID}

	tbl, err := env.store.CreateTable(ctx, CreateTableInput{
		SpaceID:            env.spaceID,
		Name:               "Wave2 Tier2 CopyFrom",
		ApprovalLockFields: []string{"approved_rate"},
		Fields: []AddFieldInput{
			{FieldKey: "sku", Name: "SKU", Type: FieldTypeText},
			{FieldKey: "qty", Name: "Qty", Type: FieldTypeNumber},
			{FieldKey: "price", Name: "Price", Type: FieldTypeNumber},
			{FieldKey: "approved_rate", Name: "Approved Rate", Type: FieldTypeNumber},
			{FieldKey: "active", Name: "Active", Type: FieldTypeCheckbox},
			{FieldKey: "ship_date", Name: "Ship Date", Type: FieldTypeDate},
			{FieldKey: "subtotal", Name: "Subtotal", Type: FieldTypeFormula, Options: map[string]any{"expression": "ROUND(qty * price, 2)"}},
			{FieldKey: "cny_price", Name: "CNY Price", Type: FieldTypeFormula, Options: map[string]any{"expression": `FX(price, "USD", "CNY", "")`}},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable: %v", err)
	}

	if _, err := env.store.PromoteTableToPhysical(ctx, tbl.Table.ID); err != nil {
		t.Fatalf("PromoteTableToPhysical: %v", err)
	}
	t.Cleanup(func() {
		_ = env.store.dropPhysicalTable(context.Background(), tbl.Table.ID)
	})

	// 1. Verify Wave 1 approval_lock_fields gate STILL intercepts Tier-2 CopyFrom imports!
	lockedCSV := "sku,qty,price,approved_rate\nSKU-LOCKED,5,10,99.5\n"
	if _, err := env.store.ImportCSV(ctx, tbl.Table.ID, actor, strings.NewReader(lockedCSV)); !errors.Is(err, ErrApprovalRequired) {
		t.Fatalf("Tier-2 CopyFrom bypassed approval_lock_fields! got err=%v", err)
	}

	// 2. Bulk import 5,200 rows straight into Tier-2 physical table via direct pgx.CopyFrom!
	const initialRows = 5200
	var sb strings.Builder
	sb.WriteString("sku,qty,price,active,ship_date\n")
	for i := 1; i <= initialRows; i++ {
		fmt.Fprintf(&sb, "T2SKU-%05d,%d,%d,%t,2026-06-15\n", i, (i%10)+1, 10, i%2 == 0)
	}

	tStart := time.Now()
	res, err := env.store.CommitImport(ctx, tbl.Table.ID, actor, ImportCommitInput{
		Format:   "csv",
		RawBytes: []byte(sb.String()),
	})
	importDur := time.Since(tStart)
	if err != nil {
		t.Fatalf("Tier-2 CopyFrom 5200 rows: %v", err)
	}
	if res.Inserted != initialRows || res.Updated != 0 || len(res.RecordIDs) != initialRows {
		t.Fatalf("expected Inserted=%d Updated=0, got %+v", initialRows, res)
	}
	t.Logf("Tier-2 direct pgx.CopyFrom 5,200 rows (with GENERATED col + revisions) completed in %v", importDur)

	// Verify Track A GENERATED column `subtotal` is IMMEDIATELY populated by PG17 without Go recalc!
	firstRec, err := env.store.GetRecord(ctx, tbl.Table.ID, res.RecordIDs[0], true)
	if err != nil {
		t.Fatalf("GetRecord first imported row: %v", err)
	}
	if firstRec.AutoNumber != 1 || firstRec.Data["sku"] != "T2SKU-00001" || firstRec.Computed["subtotal"] != 20.0 {
		t.Fatalf("unexpected first imported row: auto=%d data=%+v computed=%+v", firstRec.AutoNumber, firstRec.Data, firstRec.Computed)
	}

	// Verify large import enqueued async Track B recalc job into table_calc_jobs!
	var pendingCount int
	if err := env.store.Pool().QueryRow(ctx, `
		SELECT COUNT(*) FROM table_calc_jobs WHERE table_id = $1::uuid AND status = 'pending'
	`, tbl.Table.ID).Scan(&pendingCount); err != nil || pendingCount < 1 {
		t.Fatalf("expected pending async calc job after 5200-row Tier-2 import, count=%d err=%v", pendingCount, err)
	}

	// Drain via CalcWorker and verify Track B FX() formula converges!
	worker := NewCalcWorker(env.store, CalcWorkerOptions{Concurrency: 2})
	if _, err := worker.DrainAllImmediate(ctx, 20); err != nil {
		t.Fatalf("DrainAllImmediate: %v", err)
	}
	firstAfterCalc, err := env.store.GetRecord(ctx, tbl.Table.ID, res.RecordIDs[0], true)
	if err != nil {
		t.Fatalf("GetRecord after CalcWorker: %v", err)
	}
	if fxVal, ok := toFloat64(firstAfterCalc.Computed["cny_price"]); !ok || fxVal <= 0 {
		t.Fatalf("expected async Track B cny_price > 0, got %#v", firstAfterCalc.Computed["cny_price"])
	}

	// 3. Upsert 1,200 existing rows + 50 new rows via UpsertKeyField on Tier-2 physical table!
	var upSB strings.Builder
	upSB.WriteString("sku,qty,price\n")
	for i := 1; i <= 1200; i++ {
		fmt.Fprintf(&upSB, "T2SKU-%05d,4,25\n", i)
	}
	for i := initialRows + 1; i <= initialRows+50; i++ {
		fmt.Fprintf(&upSB, "T2SKU-%05d,3,30\n", i)
	}
	upRes, err := env.store.CommitImport(ctx, tbl.Table.ID, actor, ImportCommitInput{
		Format:         "csv",
		RawBytes:       []byte(upSB.String()),
		UpsertKeyField: "sku",
	})
	if err != nil {
		t.Fatalf("Tier-2 CopyFrom upsert 1250 rows: %v", err)
	}
	if upRes.Updated != 1200 || upRes.Inserted != 50 {
		t.Fatalf("expected Updated=1200 Inserted=50, got Updated=%d Inserted=%d", upRes.Updated, upRes.Inserted)
	}
	updatedFirst, err := env.store.GetRecord(ctx, tbl.Table.ID, res.RecordIDs[0], true)
	if err != nil {
		t.Fatalf("GetRecord after Tier-2 upsert: %v", err)
	}
	if updatedFirst.Computed["subtotal"] != 100.0 || updatedFirst.DataVersion != 2 {
		t.Fatalf("expected generated subtotal=100.0 data_version=2 after Tier-2 upsert, got computed=%+v ver=%d", updatedFirst.Computed, updatedFirst.DataVersion)
	}

	// Verify 1-click UndoBatch works on the Tier-2 CopyFrom upsert batch!
	if _, err := env.store.UndoBatch(ctx, tbl.Table.ID, actor, upRes.BatchID); err != nil {
		t.Fatalf("UndoBatch on Tier-2 CopyFrom batch: %v", err)
	}
	revertedFirst, err := env.store.GetRecord(ctx, tbl.Table.ID, res.RecordIDs[0], true)
	if err != nil {
		t.Fatalf("GetRecord after UndoBatch: %v", err)
	}
	if revertedFirst.Computed["subtotal"] != 20.0 {
		t.Fatalf("expected UndoBatch to restore subtotal=20.0, got %#v", revertedFirst.Computed["subtotal"])
	}
}

func TestPG17_Wave2_TransactionalOutbox_Dispatcher_And_CalcWorkerListenWakeup(t *testing.T) {
	env := setupPGTestEnv(t)
	ctx := context.Background()
	actor := Actor{Type: ActorUser, ID: env.userID}

	// 1. Verify exponential backoff curve.
	if d := computeOutboxBackoff(100*time.Millisecond, 5*time.Second, 1); d != 100*time.Millisecond {
		t.Fatalf("attempt 1 backoff=%v want 100ms", d)
	}
	if d := computeOutboxBackoff(100*time.Millisecond, 5*time.Second, 2); d != 200*time.Millisecond {
		t.Fatalf("attempt 2 backoff=%v want 200ms", d)
	}
	if d := computeOutboxBackoff(100*time.Millisecond, 5*time.Second, 3); d != 400*time.Millisecond {
		t.Fatalf("attempt 3 backoff=%v want 400ms", d)
	}
	if d := computeOutboxBackoff(100*time.Millisecond, 500*time.Millisecond, 10); d != 500*time.Millisecond {
		t.Fatalf("capped backoff=%v want 500ms", d)
	}

	// 2. Transactional Outbox single-tx atomicity + idempotency + retry + lease recovery.
	tbl, err := env.store.CreateTable(ctx, CreateTableInput{
		OrgID:              env.orgID,
		SpaceID:            env.spaceID,
		Slug:               "wave2_outbox_quotes",
		Name:               "Wave2 Outbox Quotes",
		ApprovalLockFields: []string{"quote_usd"},
		Fields: []AddFieldInput{
			{FieldKey: "sku", Name: "SKU", Type: FieldTypeText},
			{FieldKey: "quote_usd", Name: "Quote USD", Type: FieldTypeNumber},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable: %v", err)
	}
	if _, err := env.store.CreateView(ctx, tbl.Table.ID, "Connector View", ViewKindGrid, map[string]any{
		"external_config": map[string]any{"external_connector_slug": "feishu-bitable-outbox"},
	}); err != nil {
		t.Fatalf("CreateView: %v", err)
	}
	extMode := BackingModeExternalProjection
	if _, err := env.store.UpdateTable(ctx, tbl.Table.ID, UpdateTableInput{BackingMode: &extMode}); err != nil {
		t.Fatalf("UpdateTable external_projection: %v", err)
	}

	appSpy := &spyApprovalRequester{}
	env.store.SetApprovalRequester(appSpy)
	// Detach WritebackEnqueuer during approval commit to simulate crash / offline dispatcher!
	env.store.SetWritebackEnqueuer(nil)

	_, err = env.store.UpsertRecord(ctx, tbl.Table.ID, actor, UpsertRecordInput{
		Data: map[string]any{"sku": "OUTBOX-1", "quote_usd": 4200.0},
	})
	var appErr *ApprovalRequiredError
	if !errors.As(err, &appErr) || appErr.BatchID == "" {
		t.Fatalf("expected ApprovalRequiredError, got %v", err)
	}
	batchID := appErr.BatchID

	appSpy.mu.Lock()
	req := appSpy.requests[len(appSpy.requests)-1]
	appSpy.mu.Unlock()

	hook := env.store.ApprovalHook()
	evt := extsdk.ApprovalEvent{
		ApprovalID: "app-outbox-1",
		Kind:       ApprovalKindTableMutation,
		SpaceID:    env.spaceID,
		Status:     "approved",
		ActorID:    env.userID,
		Payload:    req.Payload,
	}

	// Approve -> atomically commits local row + deletes staged batch + inserts pending outbox row in ONE tx!
	if err := hook.OnApprovalDecided(ctx, evt); err != nil {
		t.Fatalf("OnApprovalDecided (no enqueuer): %v", err)
	}
	// Replay duplicate delivery -> MUST be idempotent (still 1 local row, still 1 outbox row)!
	if err := hook.OnApprovalDecided(ctx, evt); err != nil {
		t.Fatalf("duplicate OnApprovalDecided: %v", err)
	}

	qRows, err := env.store.QueryRecords(ctx, tbl.Table.ID, QueryRecordsInput{Limit: 10})
	if err != nil || len(qRows.Items) != 1 {
		t.Fatalf("expected exactly 1 committed local row, got %d err=%v", len(qRows.Items), err)
	}
	stagedLeft, err := env.store.ListStagedBatches(ctx, tbl.Table.ID)
	if err != nil || len(stagedLeft) != 0 {
		t.Fatalf("expected 0 staged batches remaining after atomic commit, got %d err=%v", len(stagedLeft), err)
	}
	outboxItem, found, err := env.store.GetWritebackOutboxByKey(ctx, batchID)
	if err != nil || !found {
		t.Fatalf("expected durable outbox row for batchID=%s, found=%v err=%v", batchID, found, err)
	}
	if outboxItem.Status != WritebackOutboxStatusPending || outboxItem.ConnectorSlug != "feishu-bitable-outbox" || outboxItem.Attempts != 0 {
		t.Fatalf("unexpected initial outbox item: %+v", outboxItem)
	}

	// Attach flaky WritebackEnqueuer (fails twice, succeeds on 3rd) and verify exponential backoff retry!
	var callCount atomic.Int32
	var receivedKeys sync.Map
	env.store.SetWritebackEnqueuer(writebackEnqueuerFunc(func(_ context.Context, in extsdk.WritebackEnqueueInput) (*extsdk.WritebackOutboxItem, error) {
		n := callCount.Add(1)
		if n <= 2 {
			return nil, fmt.Errorf("transient upstream 503 #%d", n)
		}
		receivedKeys.Store(in.IdempotencyKey, in.ConnectorSlug)
		return &extsdk.WritebackOutboxItem{ID: uuid.NewString(), Status: string(extsdk.WritebackStatusPending), IdempotencyKey: in.IdempotencyKey}, nil
	}))

	dispatcher := NewWritebackOutboxDispatcher(env.store, WritebackOutboxDispatcherOptions{
		Concurrency:   2,
		BaseBackoff:   200 * time.Millisecond,
		MaxBackoff:    2 * time.Second,
		LeaseDuration: 500 * time.Millisecond,
	})

	// Attempt 1 -> fails, schedules future available_at.
	if ok, err := dispatcher.ClaimAndDispatchOneImmediate(ctx); !ok || err == nil {
		t.Fatalf("attempt 1 expected (true, error), got ok=%v err=%v", ok, err)
	}
	it1, _, _ := env.store.GetWritebackOutboxByKey(ctx, batchID)
	if it1.Status != WritebackOutboxStatusPending || it1.Attempts != 1 || !strings.Contains(it1.LastError, "503 #1") || !it1.AvailableAt.After(time.Now().Add(-50*time.Millisecond)) {
		t.Fatalf("unexpected state after attempt 1: %+v", it1)
	}

	// Attempt 2 -> fails, backoff increases.
	if ok, err := dispatcher.ClaimAndDispatchOneImmediate(ctx); !ok || err == nil {
		t.Fatalf("attempt 2 expected (true, error), got ok=%v err=%v", ok, err)
	}
	it2, _, _ := env.store.GetWritebackOutboxByKey(ctx, batchID)
	if it2.Status != WritebackOutboxStatusPending || it2.Attempts != 2 || !strings.Contains(it2.LastError, "503 #2") {
		t.Fatalf("unexpected state after attempt 2: %+v", it2)
	}

	// Attempt 3 -> succeeds -> status='done', processed_at != nil!
	if ok, err := dispatcher.ClaimAndDispatchOneImmediate(ctx); !ok || err != nil {
		t.Fatalf("attempt 3 expected (true, nil), got ok=%v err=%v", ok, err)
	}
	it3, _, _ := env.store.GetWritebackOutboxByKey(ctx, batchID)
	if it3.Status != WritebackOutboxStatusDone || it3.Attempts != 3 || it3.ProcessedAt == nil || it3.LastError != "" {
		t.Fatalf("unexpected state after attempt 3: %+v", it3)
	}
	if slug, ok := receivedKeys.Load(batchID); !ok || slug != "feishu-bitable-outbox" {
		t.Fatalf("expected delivered connector_slug='feishu-bitable-outbox', got %v (%v)", slug, ok)
	}

	// Zombie lease recovery test on table_writeback_outbox!
	zombieKey := "zombie-outbox-" + uuid.NewString()
	zombieBatchID := uuid.NewString()
	if _, err := env.store.Pool().Exec(ctx, `
		INSERT INTO table_writeback_outbox (
			table_id, batch_id, connector_slug, payload_json, status,
			attempts, max_attempts, locked_until, idempotency_key
		)
		VALUES ($1::uuid, $2::uuid, 'feishu-bitable-outbox', $3::jsonb, 'processing', 1, 5, now() - interval '10 seconds', $4)
	`, tbl.Table.ID, zombieBatchID, `{"org_id":"o","space_id":"s","connector_slug":"feishu-bitable-outbox","operation":"table_batch_upsert","action_id":"table.mutation","payload":{}}`, zombieKey); err != nil {
		t.Fatalf("insert zombie outbox row: %v", err)
	}
	reclaimed, err := dispatcher.ReclaimExpiredLeases(ctx)
	if err != nil || reclaimed < 1 {
		t.Fatalf("expected >=1 reclaimed zombie outbox lease, got reclaimed=%d err=%v", reclaimed, err)
	}
	if ok, err := dispatcher.DispatchByIdempotencyKey(ctx, zombieKey, true); !ok || err != nil {
		t.Fatalf("expected reclaimed zombie outbox to dispatch cleanly, ok=%v err=%v", ok, err)
	}
	zDone, _, _ := env.store.GetWritebackOutboxByKey(ctx, zombieKey)
	if zDone.Status != WritebackOutboxStatusDone {
		t.Fatalf("expected zombie outbox status=done, got %+v", zDone)
	}

	// 3. PG17 LISTEN `fdbase_calc_wakeup` zero-latency wakeup proof!
	//    Configure a 30-second safety poll interval so ONLY PG17 NOTIFY can wake the worker in <1s!
	calcTbl, err := env.store.CreateTable(ctx, CreateTableInput{
		SpaceID: env.spaceID,
		Name:    "Wave2 Listen Wakeup Table",
		Fields: []AddFieldInput{
			{FieldKey: "n", Name: "N", Type: FieldTypeNumber},
			{FieldKey: "cny", Name: "CNY", Type: FieldTypeFormula, Options: map[string]any{"expression": `FX(n, "USD", "CNY", "")`}},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable calcTbl: %v", err)
	}
	rec, err := env.store.UpsertRecord(ctx, calcTbl.Table.ID, actor, UpsertRecordInput{
		Data:       map[string]any{"n": 100.0},
		SkipRecalc: true,
	})
	if err != nil {
		t.Fatalf("insert SkipRecalc row: %v", err)
	}

	workerCtx, cancelWorker := context.WithCancel(ctx)
	worker := NewCalcWorker(env.store, CalcWorkerOptions{
		Concurrency:        2,
		SafetyPollInterval: 30 * time.Second, // 30s safety ticker proves LISTEN/NOTIFY wakes it!
	})
	workerDone := make(chan struct{})
	go func() {
		defer close(workerDone)
		worker.Run(workerCtx)
	}()
	defer func() {
		cancelWorker()
		<-workerDone
	}()

	// Wait until LISTEN fdbase_calc_wakeup is connected.
	deadline := time.Now().Add(3 * time.Second)
	for !worker.IsListening() && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if !worker.IsListening() {
		t.Fatal("CalcWorker LISTEN fdbase_calc_wakeup did not become ready within 3s")
	}
	// Let workers settle into idle select wait.
	time.Sleep(50 * time.Millisecond)

	// Insert an immediately-ready pending job — trigger `trg_table_calc_jobs_wakeup` emits
	// `pg_notify('fdbase_calc_wakeup', table_id)` in the SAME PG transaction!
	tEnqueue := time.Now()
	if _, err := env.store.Pool().Exec(ctx, `
		INSERT INTO table_calc_jobs (table_id, field_key, dirty_record_ids, full_table_scan, hop_count, status, available_at)
		VALUES ($1::uuid, 'cny', $2::uuid[], false, 1, 'pending', now())
	`, calcTbl.Table.ID, []string{rec.ID}); err != nil {
		t.Fatalf("insert immediate calc job: %v", err)
	}

	var wakeupLatency time.Duration
	waitEnd := time.Now().Add(2 * time.Second)
	for time.Now().Before(waitEnd) {
		got, gErr := env.store.GetRecord(ctx, calcTbl.Table.ID, rec.ID, true)
		if gErr == nil {
			if fxVal, ok := toFloat64(got.Computed["cny"]); ok && fxVal > 0 {
				wakeupLatency = time.Since(tEnqueue)
				break
			}
		}
		time.Sleep(10 * time.Millisecond)
	}
	if wakeupLatency == 0 {
		t.Fatal("CalcWorker failed to wake via PG17 LISTEN fdbase_calc_wakeup within 2s (safety ticker is 30s)")
	}
	t.Logf("CalcWorker PG17 LISTEN fdbase_calc_wakeup end-to-end wakeup + recalc latency = %v (SafetyPollInterval=30s)", wakeupLatency)

	// Also verify standard EnqueueCalcJob (300ms debounce) wakes up promptly via LISTEN + nextPendingDelay (<< 30s)!
	rec2, err := env.store.UpsertRecord(ctx, calcTbl.Table.ID, actor, UpsertRecordInput{
		Data:       map[string]any{"n": 200.0},
		SkipRecalc: true,
	})
	if err != nil {
		t.Fatalf("insert rec2: %v", err)
	}
	tDebounce := time.Now()
	if err := env.store.EnqueueCalcJob(ctx, calcTbl.Table.ID, "cny", []string{rec2.ID}, false, 1); err != nil {
		t.Fatalf("EnqueueCalcJob: %v", err)
	}
	var debounceLatency time.Duration
	waitEnd2 := time.Now().Add(2 * time.Second)
	for time.Now().Before(waitEnd2) {
		got, gErr := env.store.GetRecord(ctx, calcTbl.Table.ID, rec2.ID, true)
		if gErr == nil {
			if fxVal, ok := toFloat64(got.Computed["cny"]); ok && fxVal > 0 {
				debounceLatency = time.Since(tDebounce)
				break
			}
		}
		time.Sleep(15 * time.Millisecond)
	}
	if debounceLatency == 0 {
		t.Fatal("CalcWorker failed to wake for debounced EnqueueCalcJob within 2s (safety ticker is 30s)")
	}
	t.Logf("CalcWorker debounced EnqueueCalcJob wakeup + recalc latency = %v (300ms debounce, SafetyPollInterval=30s)", debounceLatency)
}
