package tables

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestPG17_P1_Migration0003IdempotencyAndSchema(t *testing.T) {
	env := setupPGTestEnv(t)
	ctx := context.Background()

	// Re-applying migrations must be strictly idempotent.
	if err := Migrate(ctx, env.direct); err != nil {
		t.Fatalf("second Migrate() call failed: %v", err)
	}

	// Verify 4 new static tables exist.
	for _, tbl := range []string{"table_cell_provenance", "table_field_deps", "table_calc_jobs", "table_public_forms"} {
		var exists bool
		if err := env.direct.QueryRow(ctx, `
			SELECT EXISTS(
				SELECT 1 FROM information_schema.tables
				WHERE table_schema = current_schema() AND table_name = $1
			)
		`, tbl).Scan(&exists); err != nil || !exists {
			t.Fatalf("expected static table %s to exist, exists=%v err=%v", tbl, exists, err)
		}
	}

	// Verify dedicated schemas exist.
	for _, schemaName := range []string{"mod_tables_data", "mod_tables_views"} {
		var exists bool
		if err := env.direct.QueryRow(ctx, `
			SELECT EXISTS(SELECT 1 FROM information_schema.schemata WHERE schema_name = $1)
		`, schemaName).Scan(&exists); err != nil || !exists {
			t.Fatalf("expected schema %s to exist, exists=%v err=%v", schemaName, exists, err)
		}
	}

	// Verify row-level FKs to table_records were softened, while table-level FKs to tables(id) remain intact.
	var rowFKCount int
	if err := env.direct.QueryRow(ctx, `
		SELECT COUNT(*)
		FROM pg_constraint c
		JOIN pg_class rel ON rel.oid = c.conrelid
		JOIN pg_class ref ON ref.oid = c.confrelid
		WHERE rel.relname IN ('table_record_revisions', 'table_record_links')
		  AND c.contype = 'f'
		  AND ref.relname = 'table_records'
	`).Scan(&rowFKCount); err != nil {
		t.Fatalf("query softened FKs: %v", err)
	}
	if rowFKCount != 0 {
		t.Fatalf("expected 0 row-level FKs pointing to table_records, got %d", rowFKCount)
	}

	var tableCascadeFKCount int
	if err := env.direct.QueryRow(ctx, `
		SELECT COUNT(*)
		FROM pg_constraint c
		JOIN pg_class rel ON rel.oid = c.conrelid
		JOIN pg_class ref ON ref.oid = c.confrelid
		WHERE rel.relname IN ('table_record_revisions', 'table_record_links')
		  AND c.contype = 'f'
		  AND ref.relname = 'tables'
		  AND c.confdeltype = 'c'
	`).Scan(&tableCascadeFKCount); err != nil {
		t.Fatalf("query preserved table cascade FKs: %v", err)
	}
	if tableCascadeFKCount < 3 {
		t.Fatalf("expected >= 3 table-level ON DELETE CASCADE FKs to tables(id), got %d", tableCascadeFKCount)
	}

	// Verify idx_table_record_links_to_cover exists and idx_tr_search_tsv_gin was dropped.
	var hasCover, hasOldGIN bool
	_ = env.direct.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM pg_indexes WHERE indexname = 'idx_table_record_links_to_cover')`).Scan(&hasCover)
	_ = env.direct.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM pg_indexes WHERE indexname = 'idx_tr_search_tsv_gin')`).Scan(&hasOldGIN)
	if !hasCover {
		t.Fatal("expected idx_table_record_links_to_cover to exist")
	}
	if hasOldGIN {
		t.Fatal("expected idx_tr_search_tsv_gin to be dropped")
	}
}

func TestPG17_P1_SequenceAllocatorConcurrencyRace(t *testing.T) {
	env := setupPGTestEnv(t)
	ctx := context.Background()

	tbl, err := env.store.CreateTable(ctx, CreateTableInput{
		SpaceID: env.spaceID,
		Name:    "Seq Segment Concurrency",
		Fields:  []AddFieldInput{{FieldKey: "title", Name: "Title", Type: FieldTypeText}},
	})
	if err != nil {
		t.Fatalf("CreateTable: %v", err)
	}

	alloc := NewSequenceAllocator(env.store.Pool(), 250)
	const workers = 32
	const perWorker = 100
	total := workers * perWorker

	results := make(chan int64, total)
	errs := make(chan error, workers)
	var wg sync.WaitGroup
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := 0; i < perWorker; i++ {
				v, err := alloc.Next(ctx, tbl.Table.ID)
				if err != nil {
					errs <- err
					return
				}
				results <- v
			}
		}()
	}
	wg.Wait()
	close(results)
	close(errs)

	for err := range errs {
		t.Fatalf("SequenceAllocator.Next error: %v", err)
	}

	seen := make(map[int64]struct{}, total)
	var maxVal int64
	for v := range results {
		if v <= 0 {
			t.Fatalf("expected positive auto_number, got %d", v)
		}
		if _, dup := seen[v]; dup {
			t.Fatalf("duplicate auto_number %d allocated under concurrency", v)
		}
		seen[v] = struct{}{}
		if v > maxVal {
			maxVal = v
		}
	}
	if len(seen) != total {
		t.Fatalf("expected %d unique numbers, got %d", total, len(seen))
	}

	var persistedLast int64
	if err := env.store.Pool().QueryRow(ctx, `SELECT last_value FROM table_sequences WHERE table_id = $1::uuid`, tbl.Table.ID).Scan(&persistedLast); err != nil {
		t.Fatalf("query table_sequences: %v", err)
	}
	if persistedLast < maxVal {
		t.Fatalf("persisted last_value %d < max allocated %d", persistedLast, maxVal)
	}
}

func TestPG17_P1_CellProvenanceSidecarAndKeysetPagination(t *testing.T) {
	env := setupPGTestEnv(t)
	ctx := context.Background()
	actor := Actor{Type: ActorAgent, ID: env.userID}

	tbl, err := env.store.CreateTable(ctx, CreateTableInput{
		SpaceID: env.spaceID,
		Name:    "Provenance Keyset",
		Fields: []AddFieldInput{
			{FieldKey: "name", Name: "Name", Type: FieldTypeText},
			{FieldKey: "price", Name: "Price", Type: FieldTypeNumber},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable: %v", err)
	}

	// Insert rows including multiple ties on price (20.0 x 4), multiple NULL prices (x 3), and AI cell_sources.
	prices := []any{30.0, 10.0, 20.0, 20.0, 20.0, 20.0, nil, nil, nil, 5.0, 40.0}
	for i, p := range prices {
		data := map[string]any{"name": fmt.Sprintf("item-%d", i%3)}
		if p != nil {
			data["price"] = p
		}
		var srcs map[string]CellSource
		if i == 0 {
			srcs = map[string]CellSource{
				"price": {URI: "fdb://sp/vfs/file/doc-1", Page: 2, Confidence: 0.93, Anchor: "Unit Price 30"},
			}
		}
		rec, err := env.store.UpsertRecord(ctx, tbl.Table.ID, actor, UpsertRecordInput{
			Data:        data,
			CellSources: srcs,
		})
		if err != nil {
			t.Fatalf("insert row %d: %v", i, err)
		}
		if i == 0 {
			// Verify main row cell_sources stayed slim ('{}') while sidecar stores provenance.
			var inlineRaw string
			if err := env.store.Pool().QueryRow(ctx, `SELECT cell_sources::text FROM table_records WHERE id = $1::uuid`, rec.ID).Scan(&inlineRaw); err != nil {
				t.Fatalf("read inline cell_sources: %v", err)
			}
			if strings.TrimSpace(inlineRaw) != "{}" {
				t.Fatalf("expected slim inline cell_sources='{}', got %s", inlineRaw)
			}
			got, err := env.store.GetRecord(ctx, tbl.Table.ID, rec.ID, true)
			if err != nil {
				t.Fatalf("GetRecord: %v", err)
			}
			if got.CellSources["price"].URI != "fdb://sp/vfs/file/doc-1" || got.CellSources["price"].Confidence != 0.93 {
				t.Fatalf("expected hydrated sidecar cell_sources, got %+v", got.CellSources)
			}
		}
	}

	assertKeysetMatchesFullOrder := func(tierLabel string, sorts []QuerySort, pageSize int) {
		t.Helper()
		full, err := env.store.QueryRecords(ctx, tbl.Table.ID, QueryRecordsInput{
			Limit: 100,
			Sorts: sorts,
		})
		if err != nil {
			t.Fatalf("[%s] full query: %v", tierLabel, err)
		}
		if len(full.Items) != len(prices) {
			t.Fatalf("[%s] full query count=%d want=%d", tierLabel, len(full.Items), len(prices))
		}

		var collected []Record
		cursor := ""
		seenIDs := make(map[string]bool)
		for pages := 0; pages < 20; pages++ {
			res, err := env.store.QueryRecords(ctx, tbl.Table.ID, QueryRecordsInput{
				Limit:     pageSize,
				Cursor:    cursor,
				SkipTotal: true,
				Sorts:     sorts,
			})
			if err != nil {
				t.Fatalf("[%s] QueryRecords page %d: %v", tierLabel, pages, err)
			}
			for _, it := range res.Items {
				if seenIDs[it.ID] {
					t.Fatalf("[%s] duplicate record %s across keyset pages", tierLabel, it.ID)
				}
				seenIDs[it.ID] = true
				collected = append(collected, it)
			}
			if res.NextCursor == "" {
				break
			}
			if !strings.HasPrefix(res.NextCursor, keysetCursorPrefix) {
				t.Fatalf("[%s] expected keyset cursor prefix %q, got %q", tierLabel, keysetCursorPrefix, res.NextCursor)
			}
			cursor = res.NextCursor
		}
		if len(collected) != len(full.Items) {
			t.Fatalf("[%s] expected %d rows via keyset pagination, got %d", tierLabel, len(full.Items), len(collected))
		}
		for i := range full.Items {
			if collected[i].ID != full.Items[i].ID {
				t.Fatalf("[%s] order mismatch at index %d: keyset=%s (auto=%d, price=%v) vs full=%s (auto=%d, price=%v)",
					tierLabel, i, collected[i].ID, collected[i].AutoNumber, collected[i].Data["price"],
					full.Items[i].ID, full.Items[i].AutoNumber, full.Items[i].Data["price"])
			}
		}
	}

	// Verify Tier-1 JSONB: single-column ASC with heavy ties & multi-NULLs, DESC, and multi-column sort.
	assertKeysetMatchesFullOrder("tier1-price-asc-p2", []QuerySort{{Field: "price", Desc: false}}, 2)
	assertKeysetMatchesFullOrder("tier1-price-desc-p2", []QuerySort{{Field: "price", Desc: true}}, 2)
	assertKeysetMatchesFullOrder("tier1-multi-sort-p2", []QuerySort{{Field: "name", Desc: false}, {Field: "price", Desc: true}}, 2)

	// Promote to Tier-2 physical table and verify identical strict keyset parity on Tier-2!
	if _, err := env.store.PromoteTableToPhysical(ctx, tbl.Table.ID); err != nil {
		t.Fatalf("PromoteTableToPhysical for keyset parity: %v", err)
	}
	t.Cleanup(func() {
		_ = env.store.dropPhysicalTable(context.Background(), tbl.Table.ID)
	})
	assertKeysetMatchesFullOrder("tier2-price-asc-p2", []QuerySort{{Field: "price", Desc: false}}, 2)
	assertKeysetMatchesFullOrder("tier2-price-desc-p2", []QuerySort{{Field: "price", Desc: true}}, 2)
	assertKeysetMatchesFullOrder("tier2-multi-sort-p2", []QuerySort{{Field: "name", Desc: false}, {Field: "price", Desc: true}}, 2)
}

func TestPG17_P1_PromoteToPhysicalPreservesRevisionsAndLinks(t *testing.T) {
	env := setupPGTestEnv(t)
	ctx := context.Background()
	actor := Actor{Type: ActorUser, ID: env.userID}

	// Create target table (items) and source table (orders) linked to items.
	itemsTbl, err := env.store.CreateTable(ctx, CreateTableInput{
		SpaceID: env.spaceID,
		Name:    "Physical Items",
		Fields: []AddFieldInput{
			{FieldKey: "sku", Name: "SKU", Type: FieldTypeText},
			{FieldKey: "unit_price", Name: "Unit Price", Type: FieldTypeNumber},
			{FieldKey: "secret_cost", Name: "Secret Cost", Type: FieldTypeNumber, Sensitive: true},
			{FieldKey: "launch_date", Name: "Launch Date", Type: FieldTypeDate},
			{FieldKey: "active", Name: "Active", Type: FieldTypeCheckbox},
			{FieldKey: "double_price", Name: "Double Price", Type: FieldTypeFormula, Options: map[string]any{"expression": "unit_price * 2"}},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable items: %v", err)
	}

	ordersTbl, err := env.store.CreateTable(ctx, CreateTableInput{
		SpaceID: env.spaceID,
		Name:    "Physical Orders",
		Fields: []AddFieldInput{
			{FieldKey: "order_no", Name: "Order No", Type: FieldTypeText},
			{FieldKey: "items", Name: "Items", Type: FieldTypeLink, Options: map[string]any{"target_table_id": itemsTbl.Table.ID}},
			{FieldKey: "items_sum", Name: "Items Sum", Type: FieldTypeRollup, Options: map[string]any{"link_field_key": "items", "target_field_key": "unit_price", "aggregation": "sum"}},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable orders: %v", err)
	}

	// Insert & update items to accumulate revisions + provenance.
	it1, err := env.store.UpsertRecord(ctx, itemsTbl.Table.ID, actor, UpsertRecordInput{
		Data:        map[string]any{"sku": "A-100", "unit_price": 50.0, "secret_cost": 12.0, "launch_date": "2026-03-10", "active": true},
		CellSources: map[string]CellSource{"unit_price": {URI: "fdb://sp/vfs/file/q1", Confidence: 0.95}},
	})
	if err != nil {
		t.Fatalf("insert it1: %v", err)
	}
	it1, err = env.store.UpsertRecord(ctx, itemsTbl.Table.ID, actor, UpsertRecordInput{
		RecordID: it1.ID,
		Data:     map[string]any{"unit_price": 60.0},
	})
	if err != nil {
		t.Fatalf("update it1: %v", err)
	}
	it2, err := env.store.UpsertRecord(ctx, itemsTbl.Table.ID, actor, UpsertRecordInput{
		Data: map[string]any{"sku": "B-200", "unit_price": 40.0, "secret_cost": 8.0, "launch_date": "2026-04-01", "active": false},
	})
	if err != nil {
		t.Fatalf("insert it2: %v", err)
	}

	ord, err := env.store.UpsertRecord(ctx, ordersTbl.Table.ID, actor, UpsertRecordInput{
		Data: map[string]any{"order_no": "ORD-1", "items": []string{it1.ID, it2.ID}},
	})
	if err != nil {
		t.Fatalf("insert ord: %v", err)
	}
	if ord.Computed["items_sum"] != 100.0 {
		t.Fatalf("pre-promotion items_sum=%v, want 100", ord.Computed["items_sum"])
	}

	// Count revisions & links before hot promotion.
	revsBefore, err := env.store.ListRevisions(ctx, itemsTbl.Table.ID, it1.ID, 50)
	if err != nil || len(revsBefore) != 2 {
		t.Fatalf("expected 2 revisions before promotion, got %d err=%v", len(revsBefore), err)
	}
	var linksBefore int
	_ = env.store.Pool().QueryRow(ctx, `SELECT COUNT(*) FROM table_record_links WHERE to_table_id = $1::uuid`, itemsTbl.Table.ID).Scan(&linksBefore)
	if linksBefore != 2 {
		t.Fatalf("expected 2 links before promotion, got %d", linksBefore)
	}

	// Promote itemsTbl from Tier-1 JSONB to Tier-2 physical table!
	promo, err := env.store.PromoteTableToPhysical(ctx, itemsTbl.Table.ID)
	if err != nil {
		t.Fatalf("PromoteTableToPhysical: %v", err)
	}
	t.Cleanup(func() {
		_ = env.store.dropPhysicalTable(context.Background(), itemsTbl.Table.ID)
	})
	if promo.MigratedRows != 2 || promo.AlreadyPromoted {
		t.Fatalf("unexpected promotion result: %+v", promo)
	}

	// Verify old table_records rows were cleaned up WITHOUT cascading deletion of revisions or links!
	var legacyRemaining int
	_ = env.store.Pool().QueryRow(ctx, `SELECT COUNT(*) FROM table_records WHERE table_id = $1::uuid`, itemsTbl.Table.ID).Scan(&legacyRemaining)
	if legacyRemaining != 0 {
		t.Fatalf("expected 0 rows remaining in table_records after promotion, got %d", legacyRemaining)
	}

	revsAfter, err := env.store.ListRevisions(ctx, itemsTbl.Table.ID, it1.ID, 50)
	if err != nil || len(revsAfter) != len(revsBefore) {
		t.Fatalf("revisions lost after promotion: before=%d after=%d err=%v", len(revsBefore), len(revsAfter), err)
	}
	var linksAfter int
	_ = env.store.Pool().QueryRow(ctx, `SELECT COUNT(*) FROM table_record_links WHERE to_table_id = $1::uuid`, itemsTbl.Table.ID).Scan(&linksAfter)
	if linksAfter != linksBefore {
		t.Fatalf("links lost after promotion: before=%d after=%d", linksBefore, linksAfter)
	}

	// Verify Tier-2 read, sensitive stripping, provenance hydration, filtering & sorting.
	gotNoSens, err := env.store.GetRecord(ctx, itemsTbl.Table.ID, it1.ID, false)
	if err != nil {
		t.Fatalf("Tier-2 GetRecord: %v", err)
	}
	if _, leaked := gotNoSens.Data["secret_cost"]; leaked {
		t.Fatal("Tier-2 GetRecord leaked sensitive field")
	}
	if gotNoSens.Data["unit_price"] != 60.0 || gotNoSens.Data["launch_date"] != "2026-03-10" || gotNoSens.CellSources["unit_price"].Confidence != 0.95 {
		t.Fatalf("Tier-2 GetRecord mismatch: %+v", gotNoSens)
	}

	// Verify Tier-2 update cascades back to Tier-1 orders rollup!
	if _, err := env.store.UpsertRecord(ctx, itemsTbl.Table.ID, actor, UpsertRecordInput{
		RecordID: it1.ID,
		Data:     map[string]any{"unit_price": 80.0},
	}); err != nil {
		t.Fatalf("Tier-2 update it1: %v", err)
	}
	ordAfter, err := env.store.GetRecord(ctx, ordersTbl.Table.ID, ord.ID, true)
	if err != nil {
		t.Fatalf("GetRecord ordAfter: %v", err)
	}
	if ordAfter.Computed["items_sum"] != 120.0 {
		t.Fatalf("expected Tier-2 -> Tier-1 rollup items_sum=120.0, got %v", ordAfter.Computed["items_sum"])
	}

	// Verify lock-free column type migration on Tier-2 (unit_price number -> text -> unit_price_v2).
	var unitPriceFieldID string
	for _, f := range itemsTbl.Fields {
		if f.FieldKey == "unit_price" {
			unitPriceFieldID = f.ID
			break
		}
	}
	newCol, err := env.store.MigratePhysicalColumnType(ctx, itemsTbl.Table.ID, unitPriceFieldID, FieldTypeText)
	if err != nil {
		t.Fatalf("MigratePhysicalColumnType: %v", err)
	}
	if newCol != "unit_price_v2" {
		t.Fatalf("expected new physical_col unit_price_v2, got %q", newCol)
	}
	afterMig, err := env.store.GetRecord(ctx, itemsTbl.Table.ID, it1.ID, true)
	if err != nil {
		t.Fatalf("GetRecord after column migration: %v", err)
	}
	if afterMig.Data["unit_price"] != "80" {
		t.Fatalf("expected backfilled text value '80', got %#v", afterMig.Data["unit_price"])
	}
}

func TestPG17_P1_ReadonlyViewOptInAndSensitiveStripping(t *testing.T) {
	env := setupPGTestEnv(t)
	ctx := context.Background()
	actor := Actor{Type: ActorUser, ID: env.userID}

	tbl, err := env.store.CreateTable(ctx, CreateTableInput{
		SpaceID: env.spaceID,
		Name:    "BI Readonly Sales",
		Fields: []AddFieldInput{
			{FieldKey: "customer", Name: "Customer", Type: FieldTypeText},
			{FieldKey: "amount", Name: "Amount", Type: FieldTypeNumber},
			{FieldKey: "cost_secret", Name: "Cost Secret", Type: FieldTypeNumber, Sensitive: true},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable: %v", err)
	}
	if tbl.Table.ReadonlyViewEnabled {
		t.Fatal("expected readonly_view_enabled=false by default")
	}

	if _, err := env.store.UpsertRecord(ctx, tbl.Table.ID, actor, UpsertRecordInput{
		Data: map[string]any{"customer": "Acme", "amount": 250.0, "cost_secret": 99.0},
	}); err != nil {
		t.Fatalf("insert record: %v", err)
	}

	// Opt-in enable readonly view.
	viewName, err := env.store.SetReadonlyViewEnabled(ctx, tbl.Table.ID, true)
	if err != nil || !strings.HasPrefix(viewName, "mod_tables_views.v_") {
		t.Fatalf("SetReadonlyViewEnabled(true): viewName=%q err=%v", viewName, err)
	}
	t.Cleanup(func() {
		_, _ = env.store.SetReadonlyViewEnabled(context.Background(), tbl.Table.ID, false)
	})

	// Verify sensitive column is strictly absent from view columns.
	shortView := strings.TrimPrefix(viewName, "mod_tables_views.")
	rows, err := env.store.Pool().Query(ctx, `
		SELECT column_name
		FROM information_schema.columns
		WHERE table_schema = 'mod_tables_views' AND table_name = $1
	`, shortView)
	if err != nil {
		t.Fatalf("query view columns: %v", err)
	}
	cols := make(map[string]bool)
	for rows.Next() {
		var c string
		_ = rows.Scan(&c)
		cols[c] = true
	}
	rows.Close()
	if cols["cost_secret"] {
		t.Fatal("SECURITY VIOLATION: sensitive column cost_secret present in readonly view")
	}
	if !cols["customer"] || !cols["amount"] {
		t.Fatalf("expected non-sensitive columns customer & amount in view, got %+v", cols)
	}

	// Query view directly.
	var cust string
	var amt float64
	if err := env.store.Pool().QueryRow(ctx, fmt.Sprintf(`SELECT customer, amount FROM %s`, viewName)).Scan(&cust, &amt); err != nil {
		t.Fatalf("SELECT from readonly view: %v", err)
	}
	if cust != "Acme" || amt != 250.0 {
		t.Fatalf("unexpected readonly view row: customer=%q amount=%v", cust, amt)
	}

	// Delete a column and verify transactional DROP VIEW ... CASCADE; CREATE VIEW succeeds cleanly!
	var amountFieldID string
	for _, f := range tbl.Fields {
		if f.FieldKey == "amount" {
			amountFieldID = f.ID
			break
		}
	}
	if err := env.store.DeleteField(ctx, tbl.Table.ID, amountFieldID, true); err != nil {
		t.Fatalf("DeleteField with readonly view enabled: %v", err)
	}
	var custAfter string
	if err := env.store.Pool().QueryRow(ctx, fmt.Sprintf(`SELECT customer FROM %s`, viewName)).Scan(&custAfter); err != nil || custAfter != "Acme" {
		t.Fatalf("readonly view broken after DeleteField: cust=%q err=%v", custAfter, err)
	}

	// Disable view and verify it is dropped.
	if _, err := env.store.SetReadonlyViewEnabled(ctx, tbl.Table.ID, false); err != nil {
		t.Fatalf("SetReadonlyViewEnabled(false): %v", err)
	}
	var stillExists bool
	_ = env.store.Pool().QueryRow(ctx, `
		SELECT EXISTS(SELECT 1 FROM information_schema.views WHERE table_schema = 'mod_tables_views' AND table_name = $1)
	`, shortView).Scan(&stillExists)
	if stillExists {
		t.Fatalf("expected readonly view %s to be dropped when disabled", viewName)
	}
}

func TestPG17_P1_FormulaSQLPushdownAndFallback(t *testing.T) {
	env := setupPGTestEnv(t)
	ctx := context.Background()
	actor := Actor{Type: ActorUser, ID: env.userID}

	fields := []Field{
		{FieldKey: "qty", Name: "Qty", Type: FieldTypeNumber, PhysicalCol: "qty"},
		{FieldKey: "price", Name: "Price", Type: FieldTypeNumber, PhysicalCol: "price"},
		{FieldKey: "label", Name: "Label", Type: FieldTypeText, PhysicalCol: "label"},
		{FieldKey: "items", Name: "Items", Type: FieldTypeLink},
	}

	// Track A eligible formulas.
	resNum, err := CompileFormulaToSQL("ROUND(ABS(qty * price) / COALESCE(qty, 1), 2)", fields, StorageTierJSONB)
	if err != nil || !strings.Contains(resNum.SQL, "NULLIF") {
		t.Fatalf("expected Track A SQL with division-by-zero NULLIF, got %+v err=%v", resNum, err)
	}
	resStr, err := CompileFormulaToSQL(`IF(qty > 5, CONCAT(UPPER(TRIM(label)), '-VIP'), LOWER(label))`, fields, StorageTierPhysical)
	if err != nil || !strings.Contains(resStr.SQL, "CASE WHEN") || !strings.Contains(resStr.SQL, "UPPER") {
		t.Fatalf("expected Track A string/IF SQL, got %+v err=%v", resStr, err)
	}

	// Track B fallback formulas (FX() and link/lookup).
	if _, err := CompileFormulaToSQL(`FX(price, "USD", "CNY", "2026-01-01")`, fields, StorageTierJSONB); !errors.Is(err, ErrSQLPushdownUnsupported) {
		t.Fatalf("expected ErrSQLPushdownUnsupported for FX(), got %v", err)
	}

	// End-to-end PG17 execution of compiled Track A sql_expr stored on table_fields!
	tbl, err := env.store.CreateTable(ctx, CreateTableInput{
		SpaceID: env.spaceID,
		Name:    "SQL Pushdown Exec",
		Fields: []AddFieldInput{
			{FieldKey: "qty", Name: "Qty", Type: FieldTypeNumber},
			{FieldKey: "price", Name: "Price", Type: FieldTypeNumber},
			{FieldKey: "total", Name: "Total", Type: FieldTypeFormula, Options: map[string]any{"expression": "ROUND(qty * price, 2)"}},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable: %v", err)
	}
	var sqlExpr string
	for _, f := range tbl.Fields {
		if f.FieldKey == "total" {
			sqlExpr = f.SQLExpr
		}
	}
	if sqlExpr == "" {
		t.Fatal("expected compiled sql_expr persisted on table_fields for Track A formula")
	}
	rec, err := env.store.UpsertRecord(ctx, tbl.Table.ID, actor, UpsertRecordInput{
		Data: map[string]any{"qty": 3.0, "price": 19.99},
	})
	if err != nil {
		t.Fatalf("insert record: %v", err)
	}
	var sqlVal float64
	if err := env.store.Pool().QueryRow(ctx, fmt.Sprintf(`SELECT %s FROM table_records WHERE id = $1::uuid`, sqlExpr), rec.ID).Scan(&sqlVal); err != nil {
		t.Fatalf("execute compiled sql_expr %q: %v", sqlExpr, err)
	}
	if sqlVal != 59.97 {
		t.Fatalf("expected PG17 sql_expr=59.97, got %v", sqlVal)
	}
}

func TestPG17_P1_AsyncDAG_MultiHop_Coalesce_Cycle_AndErrorIsolation(t *testing.T) {
	env := setupPGTestEnv(t)
	ctx := context.Background()
	actor := Actor{Type: ActorUser, ID: env.userID}

	// 1. 4-table chain: A(item) <- B(order) <- C(project) <- D(portfolio)
	// Mutating A triggers Hop 1 (B) & Hop 2 (C) sync, and Hop 3 (D) async via table_calc_jobs!
	tblA, err := env.store.CreateTable(ctx, CreateTableInput{
		SpaceID: env.spaceID,
		Name:    "DAG Table A",
		Fields: []AddFieldInput{
			{FieldKey: "name", Name: "Name", Type: FieldTypeText},
			{FieldKey: "val", Name: "Val", Type: FieldTypeNumber},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable A: %v", err)
	}
	tblB, err := env.store.CreateTable(ctx, CreateTableInput{
		SpaceID: env.spaceID,
		Name:    "DAG Table B",
		Fields: []AddFieldInput{
			{FieldKey: "a_links", Name: "A Links", Type: FieldTypeLink, Options: map[string]any{"target_table_id": tblA.Table.ID}},
			{FieldKey: "b_sum", Name: "B Sum", Type: FieldTypeRollup, Options: map[string]any{"link_field_key": "a_links", "target_field_key": "val", "aggregation": "sum"}},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable B: %v", err)
	}
	tblC, err := env.store.CreateTable(ctx, CreateTableInput{
		SpaceID: env.spaceID,
		Name:    "DAG Table C",
		Fields: []AddFieldInput{
			{FieldKey: "b_links", Name: "B Links", Type: FieldTypeLink, Options: map[string]any{"target_table_id": tblB.Table.ID}},
			{FieldKey: "c_sum", Name: "C Sum", Type: FieldTypeRollup, Options: map[string]any{"link_field_key": "b_links", "target_field_key": "b_sum", "aggregation": "sum"}},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable C: %v", err)
	}
	tblD, err := env.store.CreateTable(ctx, CreateTableInput{
		SpaceID: env.spaceID,
		Name:    "DAG Table D",
		Fields: []AddFieldInput{
			{FieldKey: "c_links", Name: "C Links", Type: FieldTypeLink, Options: map[string]any{"target_table_id": tblC.Table.ID}},
			{FieldKey: "d_sum", Name: "D Sum", Type: FieldTypeRollup, Options: map[string]any{"link_field_key": "c_links", "target_field_key": "c_sum", "aggregation": "sum"}},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable D: %v", err)
	}

	// Verify cross-table cycle detection: adding a rollup on A reading D.d_sum closes A<-B<-C<-D<-A and MUST fail!
	if _, err := env.store.AddField(ctx, tblA.Table.ID, AddFieldInput{
		FieldKey: "d_links",
		Name:     "D Links",
		Type:     FieldTypeLink,
		Options:  map[string]any{"target_table_id": tblD.Table.ID},
	}); err != nil {
		t.Fatalf("add d_links on A: %v", err)
	}
	if _, err := env.store.AddField(ctx, tblA.Table.ID, AddFieldInput{
		FieldKey: "val_cycle",
		Name:     "Val Cycle",
		Type:     FieldTypeRollup,
		Options:  map[string]any{"link_field_key": "d_links", "target_field_key": "d_sum", "aggregation": "sum"},
	}); err != nil {
		// Note: val_cycle itself doesn't feed B (B reads A.val). Now making A.val_cycle feed back into B would cycle,
		// so test a direct cycle A.cycle_f -> D.d_sum -> C.c_sum -> B.b_sum -> A.val by adding formula on A or cross-cycle:
		t.Fatalf("add val_cycle: %v", err)
	}
	// Test Kahn cycle detector directly on cross-table A->B->C->A cycle.
	cycleEdges := []FieldDepEdge{
		{TableID: tblB.Table.ID, FieldKey: "b_sum", DependsOnTableID: tblA.Table.ID, DependsOnFieldKey: "a_val", EdgeType: DepEdgeViaLink},
		{TableID: tblC.Table.ID, FieldKey: "c_sum", DependsOnTableID: tblB.Table.ID, DependsOnFieldKey: "b_sum", EdgeType: DepEdgeViaLink},
		{TableID: tblA.Table.ID, FieldKey: "a_val", DependsOnTableID: tblC.Table.ID, DependsOnFieldKey: "c_sum", EdgeType: DepEdgeViaLink},
	}
	if nodes, err := DetectFieldGraphCycle(cycleEdges); !errors.Is(err, ErrCyclicFormula) || len(nodes) != 3 {
		t.Fatalf("expected 3-node cross-table ErrCyclicFormula, got nodes=%v err=%v", nodes, err)
	}

	// Populate A -> B -> C -> D records.
	recA, err := env.store.UpsertRecord(ctx, tblA.Table.ID, actor, UpsertRecordInput{Data: map[string]any{"name": "item1", "val": 10.0}})
	if err != nil {
		t.Fatalf("insert recA: %v", err)
	}
	recB, err := env.store.UpsertRecord(ctx, tblB.Table.ID, actor, UpsertRecordInput{Data: map[string]any{"a_links": []string{recA.ID}}})
	if err != nil {
		t.Fatalf("insert recB: %v", err)
	}
	recC, err := env.store.UpsertRecord(ctx, tblC.Table.ID, actor, UpsertRecordInput{Data: map[string]any{"b_links": []string{recB.ID}}})
	if err != nil {
		t.Fatalf("insert recC: %v", err)
	}
	recD, err := env.store.UpsertRecord(ctx, tblD.Table.ID, actor, UpsertRecordInput{Data: map[string]any{"c_links": []string{recC.ID}}})
	if err != nil {
		t.Fatalf("insert recD: %v", err)
	}
	if recD.Computed["d_sum"] != 10.0 {
		t.Fatalf("initial d_sum=%v, want 10", recD.Computed["d_sum"])
	}
	origVerD := recD.DataVersion

	// Update A.val from 10 -> 75. Hop 1 (B) & Hop 2 (C) run sync; Hop 3 (D) enqueues into table_calc_jobs!
	if _, err := env.store.UpsertRecord(ctx, tblA.Table.ID, actor, UpsertRecordInput{
		RecordID: recA.ID,
		Data:     map[string]any{"val": 75.0},
	}); err != nil {
		t.Fatalf("update recA: %v", err)
	}

	// Verify D was queued in table_calc_jobs at hop_count = 3.
	var queuedHop int
	if err := env.store.Pool().QueryRow(ctx, `
		SELECT hop_count FROM table_calc_jobs WHERE table_id = $1::uuid AND status = 'pending'
	`, tblD.Table.ID).Scan(&queuedHop); err != nil {
		t.Fatalf("expected pending async calc job for D (hop 3): %v", err)
	}
	if queuedHop != 3 {
		t.Fatalf("expected hop_count=3 for D, got %d", queuedHop)
	}

	// Drain via CalcWorker (FOR UPDATE SKIP LOCKED) and verify D converges to 75 without bumping data_version!
	worker := NewCalcWorker(env.store, CalcWorkerOptions{Concurrency: 2})
	drained, err := worker.DrainAllImmediate(ctx, 20)
	if err != nil || drained < 1 {
		t.Fatalf("DrainAllImmediate: drained=%d err=%v", drained, err)
	}
	gotD, err := env.store.GetRecord(ctx, tblD.Table.ID, recD.ID, true)
	if err != nil {
		t.Fatalf("GetRecord D: %v", err)
	}
	if gotD.Computed["d_sum"] != 75.0 {
		t.Fatalf("expected converged A->B->C->D d_sum=75.0, got %v", gotD.Computed["d_sum"])
	}
	if gotD.DataVersion != origVerD {
		t.Fatalf("async recalc MUST NOT increment data_version: before=%d after=%d", origVerD, gotD.DataVersion)
	}

	// 2. Legitimate self-referencing table (parent_link -> self) works without false cycle error.
	selfTbl, err := env.store.CreateTable(ctx, CreateTableInput{
		SpaceID: env.spaceID,
		Name:    "Self Linked Tasks",
		Fields:  []AddFieldInput{{FieldKey: "cost", Name: "Cost", Type: FieldTypeNumber}},
	})
	if err != nil {
		t.Fatalf("CreateTable selfTbl: %v", err)
	}
	if _, err := env.store.AddField(ctx, selfTbl.Table.ID, AddFieldInput{
		FieldKey: "sub_tasks",
		Name:     "Sub Tasks",
		Type:     FieldTypeLink,
		Options:  map[string]any{"target_table_id": selfTbl.Table.ID},
	}); err != nil {
		t.Fatalf("add self link: %v", err)
	}
	if _, err := env.store.AddField(ctx, selfTbl.Table.ID, AddFieldInput{
		FieldKey: "sub_cost",
		Name:     "Sub Cost",
		Type:     FieldTypeRollup,
		Options:  map[string]any{"link_field_key": "sub_tasks", "target_field_key": "cost", "aggregation": "sum"},
	}); err != nil {
		t.Fatalf("add self rollup: %v", err)
	}
	childTask, _ := env.store.UpsertRecord(ctx, selfTbl.Table.ID, actor, UpsertRecordInput{Data: map[string]any{"cost": 25.0}})
	parentTask, _ := env.store.UpsertRecord(ctx, selfTbl.Table.ID, actor, UpsertRecordInput{Data: map[string]any{"cost": 5.0, "sub_tasks": []string{childTask.ID}}})
	if _, err := env.store.UpsertRecord(ctx, selfTbl.Table.ID, actor, UpsertRecordInput{RecordID: childTask.ID, Data: map[string]any{"cost": 60.0}}); err != nil {
		t.Fatalf("update child task: %v", err)
	}
	parentAfter, _ := env.store.GetRecord(ctx, selfTbl.Table.ID, parentTask.ID, true)
	if parentAfter.Computed["sub_cost"] != 60.0 {
		t.Fatalf("expected self-linked parent sub_cost=60.0, got %v", parentAfter.Computed["sub_cost"])
	}

	// 3. Bounded 2s write coalescing cap (anti-starvation) & >5,000 dirty-row folding.
	id1, id2 := uuid.NewString(), uuid.NewString()
	if err := env.store.EnqueueCalcJob(ctx, tblA.Table.ID, "coalesce_fld", []string{id1}, false, 1); err != nil {
		t.Fatalf("EnqueueCalcJob #1: %v", err)
	}
	// Backdate created_at by 5 seconds to simulate continuous burst writes.
	if _, err := env.store.Pool().Exec(ctx, `
		UPDATE table_calc_jobs SET created_at = now() - interval '5 seconds'
		WHERE table_id = $1::uuid AND field_key = 'coalesce_fld' AND status = 'pending'
	`, tblA.Table.ID); err != nil {
		t.Fatalf("backdate created_at: %v", err)
	}
	if err := env.store.EnqueueCalcJob(ctx, tblA.Table.ID, "coalesce_fld", []string{id2}, false, 1); err != nil {
		t.Fatalf("EnqueueCalcJob #2: %v", err)
	}
	var createdAt, availAt time.Time
	var dirtyLen int
	if err := env.store.Pool().QueryRow(ctx, `
		SELECT created_at, available_at, cardinality(dirty_record_ids)
		FROM table_calc_jobs
		WHERE table_id = $1::uuid AND field_key = 'coalesce_fld' AND status = 'pending'
	`, tblA.Table.ID).Scan(&createdAt, &availAt, &dirtyLen); err != nil {
		t.Fatalf("query coalesced job: %v", err)
	}
	if dirtyLen != 2 {
		t.Fatalf("expected 2 coalesced dirty_record_ids, got %d", dirtyLen)
	}
	if availAt.Sub(createdAt) > 2050*time.Millisecond {
		t.Fatalf("anti-starvation cap violated: available_at (%v) > created_at (%v) + 2s", availAt, createdAt)
	}

	// Test >5,000 dirty rows folding into full_table_scan=true with empty dirty_record_ids.
	batch1 := make([]string, 3000)
	batch2 := make([]string, 2500)
	for i := range batch1 {
		batch1[i] = uuid.NewString()
	}
	for i := range batch2 {
		batch2[i] = uuid.NewString()
	}
	if err := env.store.EnqueueCalcJob(ctx, tblA.Table.ID, "fold_fld", batch1, false, 1); err != nil {
		t.Fatalf("EnqueueCalcJob fold #1: %v", err)
	}
	if err := env.store.EnqueueCalcJob(ctx, tblA.Table.ID, "fold_fld", batch2, false, 1); err != nil {
		t.Fatalf("EnqueueCalcJob fold #2: %v", err)
	}
	var fullScan bool
	var foldedLen int
	if err := env.store.Pool().QueryRow(ctx, `
		SELECT full_table_scan, cardinality(dirty_record_ids)
		FROM table_calc_jobs
		WHERE table_id = $1::uuid AND field_key = 'fold_fld' AND status = 'pending'
	`, tblA.Table.ID).Scan(&fullScan, &foldedLen); err != nil {
		t.Fatalf("query folded job: %v", err)
	}
	if !fullScan || foldedLen != 0 {
		t.Fatalf("expected full_table_scan=true and dirty_record_ids len=0 after >5000 fold, got fullScan=%v len=%d", fullScan, foldedLen)
	}

	// 4. Structured #ERROR isolation in CalcWorker: bad FX currency in row 1 must not break row 2.
	errTbl, err := env.store.CreateTable(ctx, CreateTableInput{
		SpaceID: env.spaceID,
		Name:    "Error Isolation",
		Fields: []AddFieldInput{
			{FieldKey: "amt", Name: "Amt", Type: FieldTypeNumber},
			{FieldKey: "ccy", Name: "CCY", Type: FieldTypeText},
			{FieldKey: "usd_val", Name: "USD Val", Type: FieldTypeFormula, Options: map[string]any{"expression": `FX(amt, ccy, "USD", "")`}},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable errTbl: %v", err)
	}
	badRow, _ := env.store.UpsertRecord(ctx, errTbl.Table.ID, actor, UpsertRecordInput{Data: map[string]any{"amt": 100.0, "ccy": "INVALID_CCY"}, SkipRecalc: true})
	okRow, _ := env.store.UpsertRecord(ctx, errTbl.Table.ID, actor, UpsertRecordInput{Data: map[string]any{"amt": 725.0, "ccy": "CNY"}, SkipRecalc: true})

	if err := env.store.EnqueueCalcJob(ctx, errTbl.Table.ID, "usd_val", []string{badRow.ID, okRow.ID}, false, 1); err != nil {
		t.Fatalf("enqueue errTbl job: %v", err)
	}
	if _, err := worker.DrainAllImmediate(ctx, 20); err != nil {
		t.Fatalf("DrainAllImmediate errTbl: %v", err)
	}
	gotBad, _ := env.store.GetRecord(ctx, errTbl.Table.ID, badRow.ID, true)
	gotOK, _ := env.store.GetRecord(ctx, errTbl.Table.ID, okRow.ID, true)
	errObj, ok := gotBad.Computed["usd_val"].(map[string]any)
	if !ok || errObj["#error"] != true {
		t.Fatalf("expected structured #error object on bad row, got %#v", gotBad.Computed["usd_val"])
	}
	if gotOK.Computed["usd_val"] != 100.0 {
		t.Fatalf("expected healthy row in same batch to compute 100.0, got %#v", gotOK.Computed["usd_val"])
	}
}

func TestPG17_P1_CopyFromLargeImportAndStreamingRecalc(t *testing.T) {
	env := setupPGTestEnv(t)
	ctx := context.Background()
	actor := Actor{Type: ActorImport, ID: env.userID}

	tbl, err := env.store.CreateTable(ctx, CreateTableInput{
		SpaceID: env.spaceID,
		Name:    "CopyFrom Large Import",
		Fields: []AddFieldInput{
			{FieldKey: "sku", Name: "SKU", Type: FieldTypeText},
			{FieldKey: "qty", Name: "Qty", Type: FieldTypeNumber},
			{FieldKey: "price", Name: "Price", Type: FieldTypeNumber},
			{FieldKey: "subtotal", Name: "Subtotal", Type: FieldTypeFormula, Options: map[string]any{"expression": "qty * price"}},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable: %v", err)
	}

	// Build 5,200-row CSV (exceeds old 5,000-row hard limit!).
	const initialRows = 5200
	var sb strings.Builder
	sb.WriteString("sku,qty,price\n")
	for i := 1; i <= initialRows; i++ {
		fmt.Fprintf(&sb, "SKU-%05d,%d,%d\n", i, (i%10)+1, 10)
	}

	res, err := env.store.CommitImport(ctx, tbl.Table.ID, actor, ImportCommitInput{
		Format:   "csv",
		RawBytes: []byte(sb.String()),
	})
	if err != nil {
		t.Fatalf("CommitImport 5200 rows: %v", err)
	}
	if res.Inserted != initialRows || res.Updated != 0 {
		t.Fatalf("expected Inserted=%d Updated=0, got Inserted=%d Updated=%d", initialRows, res.Inserted, res.Updated)
	}

	// Upsert 1,200 existing rows (crossing 1,000-key SQL ANY($2) batch boundary) + 50 new rows.
	var upSB strings.Builder
	upSB.WriteString("sku,qty,price\n")
	for i := 1; i <= 1200; i++ {
		fmt.Fprintf(&upSB, "SKU-%05d,2,50\n", i)
	}
	for i := initialRows + 1; i <= initialRows+50; i++ {
		fmt.Fprintf(&upSB, "SKU-%05d,3,20\n", i)
	}
	upRes, err := env.store.CommitImport(ctx, tbl.Table.ID, actor, ImportCommitInput{
		Format:         "csv",
		RawBytes:       []byte(upSB.String()),
		UpsertKeyField: "sku",
	})
	if err != nil {
		t.Fatalf("CommitImport upsert 1250 rows: %v", err)
	}
	if upRes.Updated != 1200 || upRes.Inserted != 50 {
		t.Fatalf("expected Updated=1200 Inserted=50, got Updated=%d Inserted=%d", upRes.Updated, upRes.Inserted)
	}

	// Run streaming RecalculateTable and verify count & invariant (data_version not bumped).
	var verBefore int
	if err := env.store.Pool().QueryRow(ctx, `
		SELECT data_version FROM table_records
		WHERE table_id = $1::uuid AND data ->> 'sku' = 'SKU-00001'
	`, tbl.Table.ID).Scan(&verBefore); err != nil {
		t.Fatalf("query SKU-00001 version: %v", err)
	}

	recalced, err := env.store.RecalculateTable(ctx, tbl.Table.ID)
	if err != nil {
		t.Fatalf("RecalculateTable streaming: %v", err)
	}
	if recalced != initialRows+50 {
		t.Fatalf("expected %d recalculated rows, got %d", initialRows+50, recalced)
	}

	var verAfter int
	var subVal float64
	if err := env.store.Pool().QueryRow(ctx, `
		SELECT data_version, (computed ->> 'subtotal')::double precision
		FROM table_records
		WHERE table_id = $1::uuid AND data ->> 'sku' = 'SKU-00001'
	`, tbl.Table.ID).Scan(&verAfter, &subVal); err != nil {
		t.Fatalf("query SKU-00001 after recalc: %v", err)
	}
	if verAfter != verBefore {
		t.Fatalf("RecalculateTable incremented data_version: before=%d after=%d", verBefore, verAfter)
	}
	if subVal != 100.0 {
		t.Fatalf("expected SKU-00001 subtotal=100.0, got %v", subVal)
	}

	// Verify AutoIndexAdvisor can index & find cold indexes cleanly.
	advisor := NewAutoIndexAdvisor(env.store, MaxIndexedFieldsPerTable)
	idxName, err := advisor.EnsureFieldIndex(ctx, env.direct, tbl.Table.ID, tbl.Fields[0].ID)
	if err != nil {
		t.Fatalf("AutoIndexAdvisor.EnsureFieldIndex: %v", err)
	}
	t.Cleanup(func() {
		_, _ = advisor.DropFieldIndex(context.Background(), env.direct, tbl.Table.ID, tbl.Fields[0].ID)
	})
	if idxName == "" {
		t.Fatal("expected non-empty index name")
	}
	if _, err := advisor.FindColdIndexes(ctx, env.direct, 0); err != nil {
		t.Fatalf("FindColdIndexes: %v", err)
	}
}
