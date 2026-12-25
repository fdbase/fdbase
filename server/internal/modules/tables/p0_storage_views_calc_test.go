package tables

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
	"github.com/fdbase/fdbase/server/pkg/extsdk/policy"
)

func TestPG17_P0_7ViewKindsAndDiscoveryFieldTypeAliases(t *testing.T) {
	env := setupPGTestEnv(t)
	ctx := context.Background()

	// Re-running Migrate must be strictly idempotent (including 0004).
	if err := Migrate(ctx, env.direct); err != nil {
		t.Fatalf("idempotent Migrate with 0004: %v", err)
	}

	// Verify all connector discovery field types are accepted via NormalizeFieldType + CreateTable/AddField.
	discoverTypes := []struct {
		key      string
		rawType  string
		wantType string
	}{
		{"fld_phone", "phone", FieldTypeText},
		{"fld_rating", "rating", FieldTypeNumber},
		{"fld_json", "json", FieldTypeLongText},
		{"fld_created_time", "created_time", FieldTypeDateTime},
		{"fld_updated_time", "updated_time", FieldTypeDateTime},
		{"fld_created_by", "created_by", FieldTypeUser},
		{"fld_updated_by", "updated_by", FieldTypeUser},
		{"fld_bool", "boolean", FieldTypeCheckbox},
		{"fld_int", "integer", FieldTypeNumber},
		{"fld_uri", "uri", FieldTypeURL},
		{"fld_obj_ref", "object_ref", FieldTypeLink},
		{"fld_btn", "button", FieldTypeText},
	}
	fieldInputs := make([]AddFieldInput, 0, len(discoverTypes))
	for _, dt := range discoverTypes {
		if !IsValidFieldType(dt.rawType) {
			t.Fatalf("expected IsValidFieldType(%q) == true", dt.rawType)
		}
		if got := NormalizeFieldType(dt.rawType); got != dt.wantType {
			t.Fatalf("NormalizeFieldType(%q) = %q, want %q", dt.rawType, got, dt.wantType)
		}
		fieldInputs = append(fieldInputs, AddFieldInput{FieldKey: dt.key, Name: dt.key, Type: dt.rawType})
	}

	tbl, err := env.store.CreateTable(ctx, CreateTableInput{
		SpaceID: env.spaceID,
		Name:    "Seven Views & Discovery Types",
		Fields:  fieldInputs,
	})
	if err != nil {
		t.Fatalf("CreateTable with discovery types: %v", err)
	}

	// Persist all 7 canonical view kinds including gantt & dashboard.
	for _, kind := range []string{ViewKindKanban, ViewKindCalendar, ViewKindGallery, ViewKindForm, ViewKindGantt, ViewKindDashboard} {
		v, err := env.store.CreateView(ctx, tbl.Table.ID, "View "+kind, kind, map[string]any{"kind_tag": kind})
		if err != nil {
			t.Fatalf("CreateView(%s): %v", kind, err)
		}
		if v.Kind != kind {
			t.Fatalf("CreateView(%s) returned kind %q", kind, v.Kind)
		}
	}

	schema, err := env.store.GetTableWithSchema(ctx, tbl.Table.ID)
	if err != nil {
		t.Fatalf("GetTableWithSchema: %v", err)
	}
	if len(schema.Views) != 7 {
		t.Fatalf("expected 7 persisted views, got %d", len(schema.Views))
	}
	// Updating a view to gantt/dashboard must also succeed.
	dash := ViewKindDashboard
	if _, err := env.store.UpdateView(ctx, tbl.Table.ID, schema.Views[0].ID, UpdateViewInput{Kind: &dash}); err != nil {
		t.Fatalf("UpdateView -> dashboard: %v", err)
	}
}

func TestPG17_P0_Tier2ReservedColumnNames_UpdateField_IndexAndOSP(t *testing.T) {
	env := setupPGTestEnv(t)
	ctx := context.Background()
	actor := Actor{Type: ActorUser, ID: env.userID}

	// Create a table with PG reserved keywords & Tier-2 system column names as business field keys!
	tbl, err := env.store.CreateTable(ctx, CreateTableInput{
		SpaceID: env.spaceID,
		Name:    "Reserved Keywords Physical",
		Fields: []AddFieldInput{
			{FieldKey: "order", Name: "Order Code", Type: FieldTypeText},
			{FieldKey: "group", Name: "Group", Type: FieldTypeSingleSelect},
			{FieldKey: "user", Name: "Owner", Type: FieldTypeText},
			{FieldKey: "locked", Name: "Business Lock", Type: FieldTypeCheckbox},
			{FieldKey: "created_at", Name: "Legacy Created", Type: FieldTypeDate},
			{FieldKey: "select", Name: "Timestamp", Type: FieldTypeDateTime},
			{FieldKey: "amount", Name: "Amount", Type: FieldTypeCurrency},
			{FieldKey: "tags", Name: "Tags", Type: FieldTypeMultiSelect},
			{FieldKey: "score", Name: "Score", Type: FieldTypeNumber},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable reserved keys: %v", err)
	}

	rec1, err := env.store.UpsertRecord(ctx, tbl.Table.ID, actor, UpsertRecordInput{
		Data: map[string]any{
			"order":      "ORD-001",
			"group":      "EU",
			"user":       "alice",
			"locked":     true,
			"created_at": "2026-03-10",
			"select":     "2026-03-10T12:30:00Z",
			"amount":     map[string]any{"amount": 25000.0, "currency": "USD"},
			"tags":       []string{"vip", "export"},
			"score":      88.5,
		},
	})
	if err != nil {
		t.Fatalf("insert rec1: %v", err)
	}
	_, err = env.store.UpsertRecord(ctx, tbl.Table.ID, actor, UpsertRecordInput{
		Data: map[string]any{
			"order":      "ORD-002",
			"group":      "APAC",
			"user":       "bob",
			"locked":     false,
			"created_at": "2026-05-01",
			"select":     "2026-05-01T08:00:00Z",
			"amount":     80000.0,
			"tags":       []string{"domestic"},
			"score":      42.0,
		},
	})
	if err != nil {
		t.Fatalf("insert rec2: %v", err)
	}

	// Promote to Tier-2 physical table (must NEVER fail with PG 42701/42601).
	promo, err := env.store.PromoteTableToPhysical(ctx, tbl.Table.ID)
	if err != nil {
		t.Fatalf("PromoteTableToPhysical with reserved columns: %v", err)
	}
	t.Cleanup(func() {
		_ = env.store.dropPhysicalTable(context.Background(), tbl.Table.ID)
	})
	if promo.MigratedRows != 2 {
		t.Fatalf("expected 2 migrated rows, got %+v", promo)
	}

	// Verify readonly view sync works even with reserved keywords.
	viewName, err := env.store.SetReadonlyViewEnabled(ctx, tbl.Table.ID, true)
	if err != nil || viewName == "" {
		t.Fatalf("SetReadonlyViewEnabled on reserved physical table: view=%q err=%v", viewName, err)
	}
	t.Cleanup(func() {
		_, _ = env.store.SetReadonlyViewEnabled(context.Background(), tbl.Table.ID, false)
	})

	// Verify Tier-2 read/write parity on reserved columns.
	got, err := env.store.GetRecord(ctx, tbl.Table.ID, rec1.ID, true)
	if err != nil {
		t.Fatalf("Tier-2 GetRecord: %v", err)
	}
	if got.Data["order"] != "ORD-001" || got.Data["locked"] != true || got.Data["created_at"] != "2026-03-10" {
		t.Fatalf("Tier-2 reserved column read mismatch: %+v", got.Data)
	}

	// Verify AutoIndexAdvisor works on reserved columns & DATE/BOOLEAN columns.
	schema, err := env.store.GetTableWithSchema(ctx, tbl.Table.ID)
	if err != nil {
		t.Fatalf("GetTableWithSchema: %v", err)
	}
	fieldByKey := make(map[string]Field, len(schema.Fields))
	for _, f := range schema.Fields {
		fieldByKey[f.FieldKey] = f
	}
	advisor := NewAutoIndexAdvisor(env.store, MaxIndexedFieldsPerTable)
	for _, k := range []string{"order", "created_at", "locked", "amount", "tags"} {
		if _, err := advisor.EnsureFieldIndex(ctx, env.direct, tbl.Table.ID, fieldByKey[k].ID); err != nil {
			t.Fatalf("EnsureFieldIndex(%s): %v", k, err)
		}
	}

	// Verify P1-4: physicalFieldExpr & WHERE on DATE/TIMESTAMPTZ/BOOLEAN do NOT wrap column in to_char or ::text!
	dateExpr, _ := physicalFieldExpr(fieldByKey["created_at"])
	if strings.Contains(strings.ToLower(dateExpr), "to_char") {
		t.Fatalf("P1-4 regression: DATE physicalFieldExpr must not wrap in to_char, got %q", dateExpr)
	}
	boolExpr, _ := physicalFieldExpr(fieldByKey["locked"])
	if strings.Contains(boolExpr, "::text") {
		t.Fatalf("P1-4 regression: BOOLEAN physicalFieldExpr must not wrap in ::text, got %q", boolExpr)
	}

	wb, err := buildPhysicalWhereSQL(schema.Fields, QueryRecordsInput{
		Filters: []QueryFilter{
			{Field: "created_at", Op: "gte", Value: "2026-03-01"},
			{Field: "locked", Op: "eq", Value: true},
		},
	})
	if err != nil {
		t.Fatalf("buildPhysicalWhereSQL date+bool: %v", err)
	}
	whereSQL, _ := wb.Build()
	if strings.Contains(strings.ToLower(whereSQL), "to_char") || strings.Contains(whereSQL, "::text") {
		t.Fatalf("P1-4 regression: Tier-2 date/bool WHERE invalidated B-Tree index: %s", whereSQL)
	}

	// Execute real PG17 queries filtering on DATE, TIMESTAMPTZ, BOOLEAN, CURRENCY, MULTI_SELECT!
	qRes, err := env.store.QueryRecords(ctx, tbl.Table.ID, QueryRecordsInput{
		Filters: []QueryFilter{
			{Field: "created_at", Op: "eq", Value: "2026-03-10"},
			{Field: "locked", Op: "eq", Value: true},
			{Field: "amount", Op: "lte", Value: 50000},
			{Field: "tags", Op: "in", Value: []string{"vip", "other"}},
		},
		Sorts: []QuerySort{{Field: "created_at", Desc: false}},
	})
	if err != nil {
		t.Fatalf("Tier-2 QueryRecords date+bool+currency+tags: %v", err)
	}
	if len(qRes.Items) != 1 || qRes.Items[0].ID != rec1.ID {
		t.Fatalf("expected only rec1 from Tier-2 typed filters, got %d items", len(qRes.Items))
	}

	// Execute real PG17 L2 OSP DialectPhysical query with JSONB currency + multi_select + reserved column!
	ospOpts := buildOSPCompileOptions(schema)
	compiledOSP, err := policy.CompileOSPWithOptions(
		"object.order == 'ORD-001' && object.locked && object.amount <= 50000 && object.tags in ['vip', 'export']",
		ospOpts,
		extsdk.Principal{UserID: "u-1", Role: "member"},
	)
	if err != nil {
		t.Fatalf("CompileOSPWithOptions Tier-2: %v", err)
	}
	ospRes, err := env.store.QueryRecords(ctx, tbl.Table.ID, QueryRecordsInput{
		ExtraWhereSQL:  compiledOSP.SQL,
		ExtraWhereArgs: compiledOSP.Args,
	})
	if err != nil {
		t.Fatalf("Tier-2 QueryRecords with DialectPhysical OSP (currency+multi_select): %v (sql=%s)", err, compiledOSP.SQL)
	}
	if len(ospRes.Items) != 1 || ospRes.Items[0].ID != rec1.ID {
		t.Fatalf("expected 1 row from DialectPhysical OSP, got %d", len(ospRes.Items))
	}

	// Verify legacy Tier-1 JSONB ExtraWhereSQL (from Ontology adapters without StorageTier inspection)
	// transparently rewrites to Tier-2 physical columns without PG 42703 `column "data" does not exist`!
	legacyRes, err := env.store.QueryRecords(ctx, tbl.Table.ID, QueryRecordsInput{
		ExtraWhereSQL:  "((data->>'order') = $1 AND (data->>'group') = ANY($2::text[]))",
		ExtraWhereArgs: []any{"ORD-001", []string{"EU", "US"}},
	})
	if err != nil {
		t.Fatalf("Tier-2 QueryRecords with legacy data->> ExtraWhereSQL: %v", err)
	}
	if len(legacyRes.Items) != 1 || legacyRes.Items[0].ID != rec1.ID {
		t.Fatalf("expected 1 row from rewritten legacy ExtraWhereSQL, got %d", len(legacyRes.Items))
	}

	// Verify UpdateField on Tier-2 safely migrates physical column type (score: number -> text -> score_v2)!
	textType := FieldTypeText
	updatedScore, err := env.store.UpdateField(ctx, tbl.Table.ID, fieldByKey["score"].ID, UpdateFieldInput{
		Type:  &textType,
		Force: true,
	})
	if err != nil {
		t.Fatalf("UpdateField Tier-2 number -> text: %v", err)
	}
	if updatedScore.Type != FieldTypeText || updatedScore.PhysicalCol != "score_v2" {
		t.Fatalf("expected migrated type=text physical_col=score_v2, got type=%q col=%q", updatedScore.Type, updatedScore.PhysicalCol)
	}
	afterMig, err := env.store.GetRecord(ctx, tbl.Table.ID, rec1.ID, true)
	if err != nil {
		t.Fatalf("GetRecord after Tier-2 UpdateField: %v", err)
	}
	if afterMig.Data["score"] != "88.5" {
		t.Fatalf("expected migrated score='88.5', got %#v", afterMig.Data["score"])
	}
	// Writes after type migration must succeed seamlessly with the new type!
	if _, err := env.store.UpsertRecord(ctx, tbl.Table.ID, actor, UpsertRecordInput{
		RecordID: rec1.ID,
		Data:     map[string]any{"score": "A+"},
	}); err != nil {
		t.Fatalf("UpsertRecord string into migrated score column: %v", err)
	}

	// AddField with a reserved keyword after promotion must also map cleanly to a safe physical column.
	addedFrom, err := env.store.AddField(ctx, tbl.Table.ID, AddFieldInput{
		FieldKey: "from",
		Name:     "From City",
		Type:     FieldTypeText,
	})
	if err != nil {
		t.Fatalf("AddField reserved key 'from' on Tier-2: %v", err)
	}
	if addedFrom.PhysicalCol != "f_from" {
		t.Fatalf("expected reserved key 'from' mapped to physical_col='f_from', got %q", addedFrom.PhysicalCol)
	}
}

func TestPG17_P0_OnlinePromotionConcurrentWritesZeroLoss(t *testing.T) {
	env := setupPGTestEnv(t)
	ctx := context.Background()
	actor := Actor{Type: ActorUser, ID: env.userID}

	tbl, err := env.store.CreateTable(ctx, CreateTableInput{
		SpaceID: env.spaceID,
		Name:    "Concurrent Online Promotion",
		Fields: []AddFieldInput{
			{FieldKey: "code", Name: "Code", Type: FieldTypeText},
			{FieldKey: "counter", Name: "Counter", Type: FieldTypeNumber},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable: %v", err)
	}

	// Seed 120 initial rows.
	seedIDs := make([]string, 0, 120)
	for i := 0; i < 120; i++ {
		rec, err := env.store.UpsertRecord(ctx, tbl.Table.ID, actor, UpsertRecordInput{
			Data: map[string]any{"code": fmt.Sprintf("SEED-%03d", i), "counter": float64(i)},
		})
		if err != nil {
			t.Fatalf("seed row %d: %v", i, err)
		}
		seedIDs = append(seedIDs, rec.ID)
	}

	// Run concurrent INSERTs and UPDATEs while PromoteTableToPhysical runs!
	var (
		wg            sync.WaitGroup
		insertedCodes sync.Map
		updatedVals   sync.Map
		promoDone     atomic.Bool
	)

	// Writer 1: continuous INSERTs during promotion window.
	wg.Add(1)
	go func() {
		defer wg.Done()
		for i := 0; i < 40; i++ {
			code := fmt.Sprintf("CONC-INS-%03d", i)
			if _, err := env.store.UpsertRecord(ctx, tbl.Table.ID, actor, UpsertRecordInput{
				Data: map[string]any{"code": code, "counter": float64(1000 + i)},
			}); err == nil {
				insertedCodes.Store(code, true)
			}
			if promoDone.Load() && i >= 15 {
				break
			}
			time.Sleep(time.Millisecond)
		}
	}()

	// Writer 2: continuous UPDATEs on seeded rows during promotion window.
	wg.Add(1)
	go func() {
		defer wg.Done()
		for i := 0; i < 30; i++ {
			id := seedIDs[i]
			newVal := float64(9000 + i)
			if _, err := env.store.UpsertRecord(ctx, tbl.Table.ID, actor, UpsertRecordInput{
				RecordID: id,
				Data:     map[string]any{"counter": newVal},
			}); err == nil {
				updatedVals.Store(id, newVal)
			}
			if promoDone.Load() && i >= 10 {
				break
			}
			time.Sleep(time.Millisecond)
		}
	}()

	time.Sleep(5 * time.Millisecond)
	promo, err := env.store.PromoteTableToPhysical(ctx, tbl.Table.ID)
	promoDone.Store(true)
	if err != nil {
		t.Fatalf("PromoteTableToPhysical under concurrent writes: %v", err)
	}
	t.Cleanup(func() {
		_ = env.store.dropPhysicalTable(context.Background(), tbl.Table.ID)
	})
	wg.Wait()

	// Query ALL rows from Tier-2 physical table and assert ZERO committed INSERTs or UPDATEs were lost!
	allRes, err := env.store.QueryRecords(ctx, tbl.Table.ID, QueryRecordsInput{Limit: MaxQueryLimit})
	if err != nil {
		t.Fatalf("QueryRecords after concurrent promotion: %v", err)
	}
	byID := make(map[string]Record, len(allRes.Items))
	byCode := make(map[string]Record, len(allRes.Items))
	for _, r := range allRes.Items {
		byID[r.ID] = r
		if c, ok := r.Data["code"].(string); ok {
			byCode[c] = r
		}
	}

	insertedCodes.Range(func(k, _ any) bool {
		code := k.(string)
		if _, ok := byCode[code]; !ok {
			t.Errorf("DATA LOSS: concurrent INSERT %q disappeared after promotion (promo=%+v)", code, promo)
		}
		return true
	})
	updatedVals.Range(func(k, v any) bool {
		id := k.(string)
		want := v.(float64)
		r, ok := byID[id]
		if !ok {
			t.Errorf("DATA LOSS: updated row %s missing after promotion", id)
			return true
		}
		if r.Data["counter"] != want {
			t.Errorf("UPDATE LOSS: row %s counter=%v, want %v", id, r.Data["counter"], want)
		}
		return true
	})
}

func TestPG17_P0_CalcWorkerLeaseRecoveryAndPendingMerge(t *testing.T) {
	env := setupPGTestEnv(t)
	ctx := context.Background()

	tbl, err := env.store.CreateTable(ctx, CreateTableInput{
		SpaceID: env.spaceID,
		Name:    "CalcWorker Lease & Retry",
		Fields:  []AddFieldInput{{FieldKey: "val", Name: "Val", Type: FieldTypeNumber}},
	})
	if err != nil {
		t.Fatalf("CreateTable: %v", err)
	}

	worker := NewCalcWorker(env.store, CalcWorkerOptions{
		JobTimeout:    2 * time.Second,
		LeaseDuration: 500 * time.Millisecond,
		MaxAttempts:   3,
	})

	// 1. Enqueue job A and claim it -> verify locked_until is written.
	rec1, rec2 := uuid.NewString(), uuid.NewString()
	if err := env.store.EnqueueCalcJob(ctx, tbl.Table.ID, "fld_total", []string{rec1}, false, 1); err != nil {
		t.Fatalf("EnqueueCalcJob A: %v", err)
	}
	jobA, found, err := worker.claimNextJob(ctx, true)
	if err != nil || !found {
		t.Fatalf("claimNextJob A: found=%v err=%v", found, err)
	}
	var lockedUntil *time.Time
	if err := env.store.Pool().QueryRow(ctx, `SELECT locked_until FROM table_calc_jobs WHERE id = $1::uuid`, jobA.ID).Scan(&lockedUntil); err != nil {
		t.Fatalf("query locked_until: %v", err)
	}
	if lockedUntil == nil || !lockedUntil.After(time.Now().Add(-5*time.Second)) {
		t.Fatalf("expected non-null future locked_until on claimed job, got %v", lockedUntil)
	}

	// 2. While jobA is running, enqueue a NEW pending job B for the exact same (table_id, field_key) with rec2!
	if err := env.store.EnqueueCalcJob(ctx, tbl.Table.ID, "fld_total", []string{rec2}, false, 2); err != nil {
		t.Fatalf("EnqueueCalcJob B while A running: %v", err)
	}

	// 3. markJobFailure on jobA MUST NOT hit idx_table_calc_jobs_pending_unique (23505) and MUST merge rec1 + rec2!
	if err := worker.markJobFailure(ctx, jobA, errors.New("simulated transient db error")); err != nil {
		t.Fatalf("markJobFailure with existing pending job MUST succeed cleanly, got: %v", err)
	}

	var mergedDirty []string
	var mergedHop int
	if err := env.store.Pool().QueryRow(ctx, `
		SELECT dirty_record_ids::text[], hop_count
		FROM table_calc_jobs
		WHERE table_id = $1::uuid AND field_key = 'fld_total' AND status = 'pending'
	`, tbl.Table.ID).Scan(&mergedDirty, &mergedHop); err != nil {
		t.Fatalf("query merged pending job: %v", err)
	}
	if len(mergedDirty) != 2 || mergedHop != 2 {
		t.Fatalf("expected 2 merged dirty_record_ids and hop=2, got ids=%v hop=%d", mergedDirty, mergedHop)
	}

	// 4. Zombie running job with expired locked_until MUST be automatically reclaimed on next claim!
	rec3 := uuid.NewString()
	var zombieID string
	if err := env.store.Pool().QueryRow(ctx, `
		INSERT INTO table_calc_jobs (table_id, field_key, dirty_record_ids, status, attempts, locked_until, available_at)
		VALUES ($1::uuid, 'fld_zombie', $2::uuid[], 'running', 1, now() - interval '10 seconds', now() - interval '20 seconds')
		RETURNING id::text
	`, tbl.Table.ID, []string{rec3}).Scan(&zombieID); err != nil {
		t.Fatalf("insert zombie running job: %v", err)
	}
	reclaimed, err := worker.ReclaimExpiredJobs(ctx)
	if err != nil || reclaimed != 1 {
		t.Fatalf("expected ReclaimExpiredJobs=1, got reclaimed=%d err=%v", reclaimed, err)
	}
	var zStatus string
	var zLock *time.Time
	if err := env.store.Pool().QueryRow(ctx, `SELECT status, locked_until FROM table_calc_jobs WHERE id = $1::uuid`, zombieID).Scan(&zStatus, &zLock); err != nil {
		t.Fatalf("query reclaimed zombie job: %v", err)
	}
	if zStatus != "pending" || zLock != nil {
		t.Fatalf("expected zombie job reclaimed to status=pending locked_until=nil, got status=%q lock=%v", zStatus, zLock)
	}
}

func TestPG17_P1_Tier2RollupNo500RowTruncation(t *testing.T) {
	env := setupPGTestEnv(t)
	ctx := context.Background()
	actor := Actor{Type: ActorUser, ID: env.userID}

	itemsTbl, err := env.store.CreateTable(ctx, CreateTableInput{
		SpaceID: env.spaceID,
		Name:    "Tier2 600+ Items",
		Fields:  []AddFieldInput{{FieldKey: "price", Name: "Price", Type: FieldTypeNumber}},
	})
	if err != nil {
		t.Fatalf("CreateTable items: %v", err)
	}
	summaryTbl, err := env.store.CreateTable(ctx, CreateTableInput{
		SpaceID: env.spaceID,
		Name:    "Summary Over 600",
		Fields: []AddFieldInput{
			{FieldKey: "lines", Name: "Lines", Type: FieldTypeLink, Options: map[string]any{"target_table_id": itemsTbl.Table.ID}},
			{FieldKey: "total_price", Name: "Total Price", Type: FieldTypeRollup, Options: map[string]any{"link_field_key": "lines", "target_field_key": "price", "aggregation": "sum"}},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable summary: %v", err)
	}

	// Promote itemsTbl to Tier-2 physical table first.
	if _, err := env.store.PromoteTableToPhysical(ctx, itemsTbl.Table.ID); err != nil {
		t.Fatalf("PromoteTableToPhysical items: %v", err)
	}
	t.Cleanup(func() {
		_ = env.store.dropPhysicalTable(context.Background(), itemsTbl.Table.ID)
	})

	// Bulk-insert 550 items directly into Tier-2 physical table (> MaxQueryLimit=500!).
	const itemCount = 550
	physName, _ := PhysicalTableName(itemsTbl.Table.ID)
	itemIDs := make([]string, itemCount)
	tx, err := env.store.Pool().Begin(ctx)
	if err != nil {
		t.Fatalf("begin seed tx: %v", err)
	}
	for i := 0; i < itemCount; i++ {
		id := uuid.NewString()
		itemIDs[i] = id
		if _, err := tx.Exec(ctx, fmt.Sprintf(`
			INSERT INTO %s (id, auto_number, "price") VALUES ($1::uuid, $2, $3)
		`, physName), id, int64(i+1), 2.0); err != nil {
			_ = tx.Rollback(ctx)
			t.Fatalf("insert physical item %d: %v", i, err)
		}
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatalf("commit seed tx: %v", err)
	}

	// Link all 550 Tier-2 items to one summary record (each price=2.0 -> sum MUST be 1100.0, NOT 1000.0!).
	sumRec, err := env.store.UpsertRecord(ctx, summaryTbl.Table.ID, actor, UpsertRecordInput{
		Data: map[string]any{"lines": itemIDs},
	})
	if err != nil {
		t.Fatalf("insert summary row with 550 links: %v", err)
	}
	if sumRec.Computed["total_price"] != float64(itemCount*2) {
		t.Fatalf("P1-4 truncation bug: Tier-2 rollup over %d rows got %v, want %v", itemCount, sumRec.Computed["total_price"], float64(itemCount*2))
	}
}
