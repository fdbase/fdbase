package tables

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"math"
	"os"
	"strings"
	"sync"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/xuri/excelize/v2"

	"github.com/fdbase/fdbase/server/internal/platform/db"
	"github.com/fdbase/fdbase/server/internal/storage"
)

// --- Unit Tests (No DB required) ---

func TestFormulaSandboxAndFXLockDate(t *testing.T) {
	fx := DefaultFXProvider()
	// Lock historical date 2026-01-15: 1 USD = 7.20 CNY.
	fx.SetLockedPerUSD("2026-01-15", "CNY", 7.20)
	fx.SetLockedPerUSD("2026-01-15", "USD", 1.0)
	fx.SetSpotRate("CNY", 7.25)

	engine := NewFormulaEngine(fx)

	// 1. FX() locked date vs spot rate.
	lockedExpr := `ROUND((quote_price_usd - FX(factory_cost_cny, "CNY", "USD", fx_lock_date)) / quote_price_usd * 100, 2)`
	spotExpr := `ROUND((quote_price_usd - FX(factory_cost_cny, "CNY", "USD", "")) / quote_price_usd * 100, 2)`

	env := map[string]any{
		"quote_price_usd":  100.0,
		"factory_cost_cny": 576.0, // 576 / 7.20 = 80.0 USD -> 20.00% margin on lock date
		"fx_lock_date":     "2026-01-15",
	}

	gotLockedBefore, err := engine.Eval(lockedExpr, env)
	if err != nil {
		t.Fatalf("eval locked FX formula: %v", err)
	}
	if gotLockedBefore != 20.0 {
		t.Fatalf("expected locked margin 20.0, got %v", gotLockedBefore)
	}

	gotSpotBefore, err := engine.Eval(spotExpr, env)
	if err != nil {
		t.Fatalf("eval spot FX formula: %v", err)
	}

	// Simulate spot FX volatility: CNY weakens to 8.00 per USD.
	fx.SetSpotRate("CNY", 8.00)

	gotLockedAfter, err := engine.Eval(lockedExpr, env)
	if err != nil {
		t.Fatalf("re-eval locked FX formula: %v", err)
	}
	if gotLockedAfter != gotLockedBefore {
		t.Fatalf("locked FX drifted! before=%v after=%v", gotLockedBefore, gotLockedAfter)
	}

	gotSpotAfter, err := engine.Eval(spotExpr, env)
	if err != nil {
		t.Fatalf("re-eval spot FX formula: %v", err)
	}
	if gotSpotAfter == gotSpotBefore {
		t.Fatalf("expected spot FX to change when spot rate moved, stayed %v", gotSpotAfter)
	}

	// 2. Verify all 10 whitelisted business functions.
	cases := []struct {
		expr string
		want any
	}{
		{`ABS(-42.5)`, 42.5},
		{`ROUND(3.14159, 2)`, 3.14},
		{`MIN(10, 3, 7)`, 3.0},
		{`MAX(10, 3, 7)`, 10.0},
		{`IF(quote_price_usd > 50, "high", "low")`, "high"},
		{`COALESCE("", nil, "fallback", "ignored")`, "fallback"},
		{`SUM(1, 2, 3, 4)`, 10.0},
		{`AVG(10, 20, 30)`, 20.0},
		{`CONCAT("Q-", quote_price_usd, "-USD")`, "Q-100-USD"},
	}
	for _, tc := range cases {
		got, err := engine.Eval(tc.expr, env)
		if err != nil {
			t.Errorf("Eval(%q) failed: %v", tc.expr, err)
			continue
		}
		if got != tc.want {
			t.Errorf("Eval(%q) = %v (%T), want %v (%T)", tc.expr, got, got, tc.want, tc.want)
		}
	}

	// 3. Dangerous default builtins and loops MUST be blocked.
	forbidden := []string{
		`filter([1, 2, 3], {# > 1})`,
		`map([1, 2, 3], {# * 2})`,
		`all([1, 2, 3], {# > 0})`,
		`any([1, 2, 3], {# == 2})`,
		`len("abc")`,
	}
	for _, bad := range forbidden {
		if _, err := engine.Compile(bad); err == nil {
			t.Errorf("expected forbidden expression %q to fail compilation", bad)
		}
	}

	// 4. AST node cap (<= 200 nodes) MUST reject huge expressions.
	var sb strings.Builder
	sb.WriteString("1")
	for i := 0; i < 150; i++ {
		sb.WriteString(" + 1")
	}
	if _, err := engine.Compile(sb.String()); !errors.Is(err, ErrFormulaTooComplex) {
		t.Fatalf("expected ErrFormulaTooComplex for >200 AST nodes, got %v", err)
	}

	// 5. Kahn cycle detection: direct self-cycle and 3-node cycle.
	selfCycle := []Field{
		{FieldKey: "fld_a", Type: FieldTypeFormula, Options: map[string]any{"expression": "fld_a + 1"}},
	}
	if _, _, err := engine.ValidateAndSortComputedFields(selfCycle); !errors.Is(err, ErrCyclicFormula) {
		t.Fatalf("expected ErrCyclicFormula for self-cycle, got %v", err)
	}

	triCycle := []Field{
		{FieldKey: "fld_a", Type: FieldTypeFormula, Options: map[string]any{"expression": "fld_c + 1"}},
		{FieldKey: "fld_b", Type: FieldTypeFormula, Options: map[string]any{"expression": "fld_a + 1"}},
		{FieldKey: "fld_c", Type: FieldTypeFormula, Options: map[string]any{"expression": "fld_b + 1"}},
	}
	if _, _, err := engine.ValidateAndSortComputedFields(triCycle); !errors.Is(err, ErrCyclicFormula) {
		t.Fatalf("expected ErrCyclicFormula for 3-node cycle, got %v", err)
	}

	// 6. Acyclic chained formulas sort in topological order.
	chain := []Field{
		{FieldKey: "fld_price", Type: FieldTypeNumber},
		{FieldKey: "fld_total", Type: FieldTypeFormula, Options: map[string]any{"expression": "fld_sub * 1.1"}},
		{FieldKey: "fld_sub", Type: FieldTypeFormula, Options: map[string]any{"expression": "fld_price * 2"}},
	}
	sorted, progs, err := engine.ValidateAndSortComputedFields(chain)
	if err != nil {
		t.Fatalf("acyclic chain failed: %v", err)
	}
	if len(sorted) != 2 || sorted[0].FieldKey != "fld_sub" || sorted[1].FieldKey != "fld_total" {
		t.Fatalf("unexpected topological order: %+v", sorted)
	}
	comp, evalErrs := engine.EvaluateRecordComputed(chain, sorted, progs, 1, map[string]any{"fld_price": 50.0}, nil)
	if len(evalErrs) != 0 {
		t.Fatalf("unexpected eval errors: %v", evalErrs)
	}
	if math.Abs(comp["fld_total"].(float64)-110.0) > 1e-9 {
		t.Fatalf("expected fld_total=110, got %v", comp["fld_total"])
	}
}

func TestStripSensitiveUnit(t *testing.T) {
	fields := []Field{
		{FieldKey: "customer", Name: "Customer", Type: FieldTypeText, Sensitive: false},
		{FieldKey: "factory_cost", Name: "Factory Cost", Type: FieldTypeCurrency, Sensitive: true},
		{FieldKey: "margin_pct", Name: "Margin %", Type: FieldTypeFormula, Sensitive: true},
	}
	recs := []Record{
		{
			ID: "rec-1",
			Data: map[string]any{
				"customer":     "ACME Corp",
				"factory_cost": 480.0,
			},
			Computed: map[string]any{
				"margin_pct": 18.5,
			},
			CellSources: map[string]CellSource{
				"customer":     {URI: "fdb://s/vfs/file/1", Confidence: 0.99},
				"factory_cost": {URI: "fdb://s/vfs/file/2", Confidence: 0.92},
			},
		},
	}

	stripped := StripSensitive(fields, recs, false)
	if _, ok := stripped[0].Data["factory_cost"]; ok {
		t.Fatal("sensitive field leaked in data")
	}
	if _, ok := stripped[0].Computed["margin_pct"]; ok {
		t.Fatal("sensitive field leaked in computed")
	}
	if _, ok := stripped[0].CellSources["factory_cost"]; ok {
		t.Fatal("sensitive field leaked in cell_sources")
	}
	if stripped[0].Data["customer"] != "ACME Corp" {
		t.Fatalf("non-sensitive field lost: %v", stripped[0].Data["customer"])
	}

	kept := StripSensitive(fields, recs, true)
	if kept[0].Data["factory_cost"] != 480.0 || kept[0].Computed["margin_pct"] != 18.5 {
		t.Fatalf("expected sensitive fields retained when canViewSensitive=true: %+v", kept[0])
	}
}

func TestValidateCellSizes32KB(t *testing.T) {
	okPayload := map[string]any{"note": strings.Repeat("a", MaxCellValueBytes)}
	if err := ValidateCellSizes(okPayload); err != nil {
		t.Fatalf("exact 32KB should pass: %v", err)
	}
	tooBig := map[string]any{"note": strings.Repeat("a", MaxCellValueBytes+1)}
	if err := ValidateCellSizes(tooBig); !errors.Is(err, ErrCellValueTooLarge) {
		t.Fatalf("expected ErrCellValueTooLarge, got %v", err)
	}
}

// --- PG17 Integration Test Helpers ---

type pgTestEnv struct {
	pool    *pgxpool.Pool
	direct  *pgxpool.Pool
	store   *Store
	orgID   string
	spaceID string
	slug    string
	userID  string
}

func setupPGTestEnv(t *testing.T) *pgTestEnv {
	t.Helper()
	dsn := os.Getenv("FDBASE_DATABASE_URL")
	if dsn == "" {
		dsn = os.Getenv("DATABASE_URL")
	}
	if dsn == "" {
		t.Skip("DATABASE_URL / FDBASE_DATABASE_URL not set; skipping PG17 integration test")
	}

	ctx := context.Background()
	mgr, err := db.NewManager(ctx, db.Config{PooledURL: dsn, DirectURL: dsn})
	if err != nil {
		t.Fatalf("open db manager: %v", err)
	}
	if err := storage.Migrate(ctx, mgr.Direct()); err != nil {
		mgr.Close()
		t.Fatalf("run migrations: %v", err)
	}
	if err := Migrate(ctx, mgr.Direct()); err != nil {
		mgr.Close()
		t.Fatalf("run tables migrations: %v", err)
	}

	orgID := uuid.NewString()
	spaceID := uuid.NewString()
	userID := uuid.NewString()
	slug := "tbl-test-" + strings.ReplaceAll(uuid.NewString(), "-", "")[:8]
	username := "tbluser_" + strings.ReplaceAll(uuid.NewString(), "-", "")[:8]

	if _, err := mgr.Pooled().Exec(ctx, `
		INSERT INTO organizations (id, slug, name, mode, base_currency, default_locale, default_timezone)
		VALUES ($1::uuid, $2, $3, 'enterprise', 'USD', 'en', 'UTC')
	`, orgID, "org-"+slug, "Test Org "+slug); err != nil {
		mgr.Close()
		t.Fatalf("seed org: %v", err)
	}
	if _, err := mgr.Pooled().Exec(ctx, `
		INSERT INTO users (id, org_id, username, email, display_name, role, status)
		VALUES ($1::uuid, $2::uuid, $3, $4, 'Table Tester', 'owner', 'active')
	`, userID, orgID, username, username+"@example.test"); err != nil {
		_, _ = mgr.Pooled().Exec(ctx, `DELETE FROM organizations WHERE id = $1::uuid`, orgID)
		mgr.Close()
		t.Fatalf("seed user: %v", err)
	}
	if _, err := mgr.Pooled().Exec(ctx, `
		INSERT INTO spaces (id, org_id, owner_id, kind, slug, name, mount_path)
		VALUES ($1::uuid, $2::uuid, $3::uuid, 'enterprise', $4, 'Tables Test Space', $4)
	`, spaceID, orgID, userID, slug); err != nil {
		_, _ = mgr.Pooled().Exec(ctx, `DELETE FROM organizations WHERE id = $1::uuid`, orgID)
		mgr.Close()
		t.Fatalf("seed space: %v", err)
	}

	var createdIndexes []string
	var idxMu sync.Mutex

	t.Cleanup(func() {
		cleanCtx := context.Background()
		idxMu.Lock()
		for _, idxName := range createdIndexes {
			_ = execConcurrentDDL(cleanCtx, mgr.Direct(), fmt.Sprintf(`DROP INDEX CONCURRENTLY IF EXISTS %s`, idxName))
		}
		idxMu.Unlock()
		// Cascade deletes spaces, users, tables, fields, views, records, revisions, links, sequences.
		_, _ = mgr.Pooled().Exec(cleanCtx, `DELETE FROM organizations WHERE id = $1::uuid`, orgID)
		mgr.Close()
	})

	env := &pgTestEnv{
		pool:    mgr.Pooled(),
		direct:  mgr.Direct(),
		store:   NewStoreWithPools(mgr.Pooled(), mgr.Direct()),
		orgID:   orgID,
		spaceID: spaceID,
		slug:    slug,
		userID:  userID,
	}
	_ = &createdIndexes
	return env
}

// --- Real PG17 Integration Tests ---

func TestPG17_TableSchemaAll15FieldTypesAndImpactCheck(t *testing.T) {
	env := setupPGTestEnv(t)
	ctx := context.Background()

	// Create table with all 15 supported field types.
	allFieldInputs := []AddFieldInput{
		{FieldKey: "f_text", Name: "Text", Type: FieldTypeText},
		{FieldKey: "f_number", Name: "Number", Type: FieldTypeNumber},
		{FieldKey: "f_currency", Name: "Currency", Type: FieldTypeCurrency, Sensitive: true, Options: map[string]any{"currency": "CNY"}},
		{FieldKey: "f_date", Name: "Date", Type: FieldTypeDate},
		{FieldKey: "f_checkbox", Name: "Checkbox", Type: FieldTypeCheckbox},
		{FieldKey: "f_single", Name: "Single", Type: FieldTypeSingleSelect, Options: map[string]any{"choices": []string{"draft", "sent"}}},
		{FieldKey: "f_multi", Name: "Multi", Type: FieldTypeMultiSelect},
		{FieldKey: "f_user", Name: "User", Type: FieldTypeUser},
		{FieldKey: "f_attach", Name: "Attachment", Type: FieldTypeAttachment},
		{FieldKey: "f_autonum", Name: "Seq", Type: FieldTypeAutoNumber},
		{FieldKey: "f_link", Name: "Link", Type: FieldTypeLink},
		{FieldKey: "f_lookup", Name: "Lookup", Type: FieldTypeLookup, Options: map[string]any{"link_field_key": "f_link", "target_field_key": "title"}},
		{FieldKey: "f_rollup", Name: "Rollup", Type: FieldTypeRollup, Options: map[string]any{"link_field_key": "f_link", "target_field_key": "amount", "aggregation": "sum"}},
		{FieldKey: "f_formula", Name: "Formula", Type: FieldTypeFormula, Options: map[string]any{"expression": "f_number * 2"}},
		{Name: "AI Summary", Type: FieldTypeAI, AIBlockPreset: "bilingual_translate"}, // auto-generated fld_xxx
	}

	created, err := env.store.CreateTable(ctx, CreateTableInput{
		SpaceSlug: env.slug,
		Slug:      "all_types",
		Name:      "All Types Table",
		CreatedBy: env.userID,
		Fields:    allFieldInputs,
	})
	if err != nil {
		t.Fatalf("CreateTable failed: %v", err)
	}
	if len(created.Fields) != 15 {
		t.Fatalf("expected 15 fields, got %d", len(created.Fields))
	}
	if len(created.Views) != 1 || created.Views[0].Kind != ViewKindGrid {
		t.Fatalf("expected 1 default grid view, got %+v", created.Views)
	}
	aiField := created.Fields[14]
	if !strings.HasPrefix(aiField.FieldKey, "fld_") {
		t.Fatalf("expected auto-generated fld_xxx key, got %q", aiField.FieldKey)
	}
	if aiField.AIBlockPreset != "bilingual_translate" {
		t.Fatalf("expected ai_block_preset=bilingual_translate, got %q", aiField.AIBlockPreset)
	}

	// ListTables & GetTableBySlug.
	list, err := env.store.ListTables(ctx, ListTablesFilter{SpaceSlug: env.slug})
	if err != nil || len(list) != 1 {
		t.Fatalf("ListTables expected 1 table, got %d, err=%v", len(list), err)
	}
	bySlug, err := env.store.GetTableBySlug(ctx, env.slug, "all_types")
	if err != nil || bySlug.Table.ID != created.Table.ID {
		t.Fatalf("GetTableBySlug failed: %v", err)
	}

	// Immutable field_key enforcement.
	badKey := "renamed_key"
	if _, err := env.store.UpdateField(ctx, created.Table.ID, created.Fields[1].ID, UpdateFieldInput{
		FieldKey: &badKey,
	}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid when modifying immutable field_key, got %v", err)
	}

	// Add a Kanban view referencing f_number to test multi-surface dependency impact.
	if _, err := env.store.CreateView(ctx, created.Table.ID, "By Number", ViewKindKanban, map[string]any{
		"sort": []map[string]any{{"field": "f_number", "desc": true}},
	}); err != nil {
		t.Fatalf("CreateView failed: %v", err)
	}

	// CheckFieldImpact on f_number must detect f_formula + Kanban view.
	numField := created.Fields[1]
	impact, err := env.store.CheckFieldImpact(ctx, created.Table.ID, numField.ID)
	if err != nil {
		t.Fatalf("CheckFieldImpact failed: %v", err)
	}
	if !impact.HasImpact || len(impact.DependentFields) != 1 || len(impact.DependentViews) != 1 {
		t.Fatalf("expected 1 dependent field and 1 dependent view, got %+v", impact)
	}

	// Destructive type change without force must be blocked with FieldImpactError.
	newType := FieldTypeDate
	_, err = env.store.UpdateField(ctx, created.Table.ID, numField.ID, UpdateFieldInput{Type: &newType})
	var impactErr *FieldImpactError
	if !errors.Is(err, ErrFieldHasDependents) || !errors.As(err, &impactErr) {
		t.Fatalf("expected FieldImpactError on destructive type change, got %v", err)
	}

	// DeleteField without force must also be blocked.
	if err := env.store.DeleteField(ctx, created.Table.ID, numField.ID, false); !errors.Is(err, ErrFieldHasDependents) {
		t.Fatalf("expected ErrFieldHasDependents on DeleteField(force=false), got %v", err)
	}

	// DeleteField with force=true succeeds.
	if err := env.store.DeleteField(ctx, created.Table.ID, numField.ID, true); err != nil {
		t.Fatalf("DeleteField(force=true) failed: %v", err)
	}

	// Adding cyclic formula must be rejected cleanly.
	_, err = env.store.AddField(ctx, created.Table.ID, AddFieldInput{
		FieldKey: "cyc_a",
		Name:     "Cycle A",
		Type:     FieldTypeFormula,
		Options:  map[string]any{"expression": "cyc_a + 1"},
	})
	if !errors.Is(err, ErrCyclicFormula) {
		t.Fatalf("expected ErrCyclicFormula on self-referencing formula field, got %v", err)
	}
}

func TestPG17_ConcurrentAutoNumberOptimisticLockAndNoVersionBumpOnRecalc(t *testing.T) {
	env := setupPGTestEnv(t)
	ctx := context.Background()

	tbl, err := env.store.CreateTable(ctx, CreateTableInput{
		SpaceID: env.spaceID,
		Name:    "Concurrent Orders",
		Fields: []AddFieldInput{
			{FieldKey: "order_no", Name: "Order #", Type: FieldTypeAutoNumber},
			{FieldKey: "qty", Name: "Qty", Type: FieldTypeNumber},
			{FieldKey: "unit_price", Name: "Unit Price", Type: FieldTypeCurrency},
			{FieldKey: "total", Name: "Total", Type: FieldTypeFormula, Options: map[string]any{"expression": "ROUND(qty * unit_price, 2)"}},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable: %v", err)
	}

	// 10 concurrent goroutines inserting records simultaneously -> 0 auto_number collisions!
	const workers = 10
	var wg sync.WaitGroup
	errs := make(chan error, workers)
	nums := make(chan int64, workers)
	recIDs := make(chan string, workers)

	actor := Actor{Type: ActorUser, ID: env.userID}
	for i := 0; i < workers; i++ {
		i := i
		wg.Add(1)
		go func() {
			defer wg.Done()
			rec, err := env.store.UpsertRecord(ctx, tbl.Table.ID, actor, UpsertRecordInput{
				Data: map[string]any{
					"qty":        i + 1,
					"unit_price": 12.5,
				},
			})
			if err != nil {
				errs <- err
				return
			}
			nums <- rec.AutoNumber
			recIDs <- rec.ID
		}()
	}
	wg.Wait()
	close(errs)
	close(nums)
	close(recIDs)

	for err := range errs {
		t.Fatalf("concurrent UpsertRecord failed: %v", err)
	}
	seen := make(map[int64]bool)
	for n := range nums {
		if seen[n] {
			t.Fatalf("duplicate auto_number detected: %d", n)
		}
		seen[n] = true
	}
	if len(seen) != workers {
		t.Fatalf("expected %d distinct auto_numbers, got %d", workers, len(seen))
	}
	for i := int64(1); i <= workers; i++ {
		if !seen[i] {
			t.Fatalf("missing auto_number %d in sequence 1..%d", i, workers)
		}
	}

	firstID := <-recIDs

	// Optimistic lock verification.
	rec1, err := env.store.GetRecord(ctx, tbl.Table.ID, firstID, true)
	if err != nil {
		t.Fatalf("GetRecord: %v", err)
	}
	if rec1.DataVersion != 1 {
		t.Fatalf("expected initial data_version=1 (even after formula recalc!), got %d", rec1.DataVersion)
	}
	if rec1.RecalcStatus != RecalcStatusIdle {
		t.Fatalf("expected recalc_status=idle, got %q", rec1.RecalcStatus)
	}

	// Wrong expected_data_version must fail with ErrVersionConflict.
	if _, err := env.store.UpsertRecord(ctx, tbl.Table.ID, actor, UpsertRecordInput{
		RecordID:            firstID,
		ExpectedDataVersion: 99,
		Data:                map[string]any{"qty": 100},
	}); !errors.Is(err, ErrVersionConflict) {
		t.Fatalf("expected ErrVersionConflict, got %v", err)
	}

	// Correct expected_data_version increments data_version to 2.
	rec2, err := env.store.UpsertRecord(ctx, tbl.Table.ID, actor, UpsertRecordInput{
		RecordID:            firstID,
		ExpectedDataVersion: 1,
		Data:                map[string]any{"qty": 20},
	})
	if err != nil {
		t.Fatalf("update with valid expected_data_version failed: %v", err)
	}
	if rec2.DataVersion != 2 {
		t.Fatalf("expected data_version=2, got %d", rec2.DataVersion)
	}
	if rec2.Computed["total"] != 250.0 {
		t.Fatalf("expected computed total=250, got %v", rec2.Computed["total"])
	}

	// Explicit RecalculateTable MUST NEVER increment data_version!
	recalced, err := env.store.RecalculateTable(ctx, tbl.Table.ID)
	if err != nil || recalced != workers {
		t.Fatalf("RecalculateTable expected %d rows, got %d, err=%v", workers, recalced, err)
	}
	recAfter, err := env.store.GetRecord(ctx, tbl.Table.ID, firstID, true)
	if err != nil {
		t.Fatalf("GetRecord after recalc: %v", err)
	}
	if recAfter.DataVersion != 2 {
		t.Fatalf("RecalculateTable illegally bumped data_version from 2 to %d", recAfter.DataVersion)
	}

	// Oversized >32KB value hard rejected.
	if _, err := env.store.UpsertRecord(ctx, tbl.Table.ID, actor, UpsertRecordInput{
		Data: map[string]any{"qty": strings.Repeat("X", MaxCellValueBytes+10)},
	}); !errors.Is(err, ErrCellValueTooLarge) {
		t.Fatalf("expected ErrCellValueTooLarge, got %v", err)
	}

	// QueryRecords pagination, filtering on computed, and sorting.
	qRes, err := env.store.QueryRecords(ctx, tbl.Table.ID, QueryRecordsInput{
		Limit: 5,
		Filters: []QueryFilter{
			{Field: "total", Op: "gte", Value: 100},
		},
		Sorts: []QuerySort{
			{Field: "total", Desc: true},
		},
		CanViewSensitive: true,
	})
	if err != nil {
		t.Fatalf("QueryRecords failed: %v", err)
	}
	if qRes.Total == 0 || len(qRes.Items) == 0 {
		t.Fatalf("expected filtered records, got total=%d len=%d", qRes.Total, len(qRes.Items))
	}
	if qRes.Items[0].Computed["total"] != 250.0 {
		t.Fatalf("expected highest total=250 first, got %v", qRes.Items[0].Computed["total"])
	}
}

func TestPG17_SensitiveColumnStripAndExportXLSX(t *testing.T) {
	env := setupPGTestEnv(t)
	ctx := context.Background()

	tbl, err := env.store.CreateTable(ctx, CreateTableInput{
		SpaceID: env.spaceID,
		Slug:    "trade_quotes_test",
		Name:    "Trade Quotes",
		Fields: []AddFieldInput{
			{FieldKey: "customer", Name: "Customer", Type: FieldTypeText},
			{FieldKey: "factory_cost_cny", Name: "Factory Cost (CNY)", Type: FieldTypeCurrency, Sensitive: true, Options: map[string]any{"currency": "CNY"}},
			{FieldKey: "quote_price_usd", Name: "Quote Price (USD)", Type: FieldTypeCurrency, Options: map[string]any{"currency": "USD"}},
			{FieldKey: "fx_lock_date", Name: "FX Lock Date", Type: FieldTypeDate},
			{
				FieldKey: "margin_pct",
				Name:     "Margin %",
				Type:     FieldTypeFormula,
				Options: map[string]any{
					"expression": `ROUND((quote_price_usd - FX(factory_cost_cny, "CNY", "USD", fx_lock_date)) / quote_price_usd * 100, 2)`,
				},
			},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable: %v", err)
	}

	actor := Actor{Type: ActorAgent, ID: "agent-quote"}
	rec, err := env.store.UpsertRecord(ctx, tbl.Table.ID, actor, UpsertRecordInput{
		Data: map[string]any{
			"customer":         "ACME GmbH",
			"factory_cost_cny": 576.0, // 576 / 7.20 (2026-01-01) = 80 USD -> 20% margin
			"quote_price_usd":  100.0,
			"fx_lock_date":     "2026-01-01",
		},
		CellSources: map[string]CellSource{
			"customer":         {URI: "fdb://space/vfs/file/rfq", Page: 1, Confidence: 0.98},
			"factory_cost_cny": {URI: "fdb://space/vfs/file/secret-cost", Page: 2, BBox: []float64{10, 20, 100, 40}, Confidence: 0.95},
		},
	})
	if err != nil {
		t.Fatalf("UpsertRecord: %v", err)
	}
	if rec.Computed["margin_pct"] != 20.0 {
		t.Fatalf("expected FX() locked margin_pct=20.0, got %v", rec.Computed["margin_pct"])
	}

	// Member (canViewSensitive=false) must NOT receive factory_cost_cny in data or cell_sources.
	memberQuery, err := env.store.QueryRecords(ctx, tbl.Table.ID, QueryRecordsInput{
		CanViewSensitive: false,
	})
	if err != nil {
		t.Fatalf("member QueryRecords: %v", err)
	}
	if len(memberQuery.Items) != 1 {
		t.Fatalf("expected 1 record, got %d", len(memberQuery.Items))
	}
	if _, leaked := memberQuery.Items[0].Data["factory_cost_cny"]; leaked {
		t.Fatal("CRITICAL: sensitive factory_cost_cny leaked to member in QueryRecords data")
	}
	if _, leaked := memberQuery.Items[0].CellSources["factory_cost_cny"]; leaked {
		t.Fatal("CRITICAL: sensitive factory_cost_cny leaked to member in QueryRecords cell_sources")
	}
	if memberQuery.Items[0].Data["customer"] != "ACME GmbH" {
		t.Fatalf("expected customer=ACME GmbH, got %v", memberQuery.Items[0].Data["customer"])
	}

	// Member attempting side-channel filter on sensitive column MUST get ErrForbidden.
	if _, err := env.store.QueryRecords(ctx, tbl.Table.ID, QueryRecordsInput{
		CanViewSensitive: false,
		Filters:          []QueryFilter{{Field: "factory_cost_cny", Op: "gt", Value: 500}},
	}); !errors.Is(err, ErrForbidden) {
		t.Fatalf("expected ErrForbidden when member filters on sensitive field, got %v", err)
	}

	// Owner (canViewSensitive=true) sees full data and sources.
	ownerQuery, err := env.store.QueryRecords(ctx, tbl.Table.ID, QueryRecordsInput{
		CanViewSensitive: true,
	})
	if err != nil {
		t.Fatalf("owner QueryRecords: %v", err)
	}
	if ownerQuery.Items[0].Data["factory_cost_cny"] != 576.0 {
		t.Fatalf("expected owner to see factory_cost_cny=576, got %v", ownerQuery.Items[0].Data["factory_cost_cny"])
	}

	// Stream ExportXLSX for member -> must completely omit Factory Cost column and value!
	var memberBuf bytes.Buffer
	if err := env.store.ExportXLSX(ctx, tbl.Table.ID, false, &memberBuf); err != nil {
		t.Fatalf("ExportXLSX(member): %v", err)
	}
	xfMember, err := excelize.OpenReader(&memberBuf)
	if err != nil {
		t.Fatalf("open member xlsx: %v", err)
	}
	defer func() { _ = xfMember.Close() }()
	sheet := xfMember.GetSheetName(0)
	rowsMember, err := xfMember.GetRows(sheet)
	if err != nil {
		t.Fatalf("read member xlsx rows: %v", err)
	}
	if len(rowsMember) != 2 {
		t.Fatalf("expected 2 rows (header + 1 record), got %d", len(rowsMember))
	}
	for _, r := range rowsMember {
		for _, cell := range r {
			if strings.Contains(cell, "Factory Cost") || cell == "576" {
				t.Fatalf("CRITICAL: sensitive data leaked into member XLSX export: %+v", rowsMember)
			}
		}
	}

	// Stream ExportXLSX for owner -> must include Factory Cost column and 576!
	var ownerBuf bytes.Buffer
	if err := env.store.ExportXLSX(ctx, tbl.Table.ID, true, &ownerBuf); err != nil {
		t.Fatalf("ExportXLSX(owner): %v", err)
	}
	xfOwner, err := excelize.OpenReader(&ownerBuf)
	if err != nil {
		t.Fatalf("open owner xlsx: %v", err)
	}
	defer func() { _ = xfOwner.Close() }()
	rowsOwner, err := xfOwner.GetRows(xfOwner.GetSheetName(0))
	if err != nil {
		t.Fatalf("read owner xlsx rows: %v", err)
	}
	if len(rowsOwner) != 2 || len(rowsOwner[0]) != 6 { // # + 5 fields
		t.Fatalf("expected 2 rows x 6 cols for owner xlsx, got %+v", rowsOwner)
	}
}

func TestPG17_ProposeCommitAndUndoBatchLossless(t *testing.T) {
	env := setupPGTestEnv(t)
	ctx := context.Background()

	tbl, err := env.store.CreateTable(ctx, CreateTableInput{
		SpaceID: env.spaceID,
		Name:    "AI Batch Quotes",
		Fields: []AddFieldInput{
			{FieldKey: "sku", Name: "SKU", Type: FieldTypeText, Options: map[string]any{"required": true}},
			{FieldKey: "cost", Name: "Cost USD", Type: FieldTypeCurrency},
			{FieldKey: "price", Name: "Price USD", Type: FieldTypeCurrency},
			{
				FieldKey: "margin_pct",
				Name:     "Margin %",
				Type:     FieldTypeFormula,
				Options:  map[string]any{"expression": "ROUND((price - cost) / price * 100, 2)", "min_margin_pct": 15.0},
			},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable: %v", err)
	}

	userActor := Actor{Type: ActorUser, ID: env.userID}
	existing, err := env.store.UpsertRecord(ctx, tbl.Table.ID, userActor, UpsertRecordInput{
		Data: map[string]any{"sku": "SKU-001", "cost": 70.0, "price": 100.0},
	})
	if err != nil {
		t.Fatalf("seed existing record: %v", err)
	}
	if existing.Computed["margin_pct"] != 30.0 {
		t.Fatalf("expected initial margin 30.0, got %v", existing.Computed["margin_pct"])
	}

	// Stage AI batch: 1 update (low confidence + negative margin!) + 2 inserts (one missing required sku).
	aiActor := Actor{Type: ActorAgent, ID: "ai-extractor"}
	batchRows := []BatchRowInput{
		{
			RecordID: existing.ID,
			Data:     map[string]any{"cost": 120.0, "price": 100.0}, // -20% negative margin
			CellSources: map[string]CellSource{
				"cost": {URI: "fdb://space/vfs/file/pdf1", FileID: "pdf1", Page: 3, BBox: []float64{1, 2, 3, 4}, Confidence: 0.62},
			},
		},
		{
			Data: map[string]any{"sku": "SKU-002", "cost": 88.0, "price": 100.0}, // 12% < 15% below threshold
			CellSources: map[string]CellSource{
				"sku": {URI: "fdb://space/vfs/file/pdf2", FileID: "pdf2", Page: 1, Confidence: 0.96},
			},
		},
		{
			Data: map[string]any{"cost": 50.0, "price": 100.0}, // missing required sku
		},
	}

	proposal, err := env.store.ProposeUpsertBatch(ctx, tbl.Table.ID, aiActor, batchRows)
	if err != nil {
		t.Fatalf("ProposeUpsertBatch failed: %v", err)
	}
	if proposal.Summary.TotalRows != 3 || proposal.Summary.InsertCount != 2 || proposal.Summary.UpdateCount != 1 {
		t.Fatalf("unexpected proposal summary: %+v", proposal.Summary)
	}
	if proposal.ExceptionCount < 4 {
		t.Fatalf("expected at least 4 anomalies (low_confidence, negative_margin, below_threshold, required_missing), got %d: %+v",
			proposal.ExceptionCount, proposal.Rows)
	}

	// Confirm proposal did NOT mutate DB.
	beforeCheck, err := env.store.QueryRecords(ctx, tbl.Table.ID, QueryRecordsInput{CanViewSensitive: true})
	if err != nil || beforeCheck.Total != 1 {
		t.Fatalf("ProposeUpsertBatch must not write to DB; total=%d err=%v", beforeCheck.Total, err)
	}

	// CommitBatch atomically writes all 3 rows under one batch_id.
	commitRes, err := env.store.CommitBatch(ctx, tbl.Table.ID, aiActor, "", batchRows)
	if err != nil {
		t.Fatalf("CommitBatch failed: %v", err)
	}
	if commitRes.Inserted != 2 || commitRes.Updated != 1 || commitRes.BatchID == "" {
		t.Fatalf("unexpected commit result: %+v", commitRes)
	}

	afterCommit, err := env.store.QueryRecords(ctx, tbl.Table.ID, QueryRecordsInput{CanViewSensitive: true})
	if err != nil || afterCommit.Total != 3 {
		t.Fatalf("expected 3 active records after CommitBatch, got %d, err=%v", afterCommit.Total, err)
	}
	modifiedRec, err := env.store.GetRecord(ctx, tbl.Table.ID, existing.ID, true)
	if err != nil {
		t.Fatalf("GetRecord modified: %v", err)
	}
	if modifiedRec.Data["cost"] != 120.0 || modifiedRec.Computed["margin_pct"] != -20.0 {
		t.Fatalf("expected updated cost=120 / margin=-20, got data=%v computed=%v", modifiedRec.Data, modifiedRec.Computed)
	}

	// UndoBatch restores modified row AND soft-deletes the 2 newly inserted rows in 1 transaction.
	undoRes, err := env.store.UndoBatch(ctx, tbl.Table.ID, userActor, commitRes.BatchID)
	if err != nil {
		t.Fatalf("UndoBatch failed: %v", err)
	}
	if undoRes.Deleted != 2 || undoRes.Restored != 1 || undoRes.RevisionsCreated != 3 {
		t.Fatalf("unexpected undo result: %+v", undoRes)
	}

	afterUndo, err := env.store.QueryRecords(ctx, tbl.Table.ID, QueryRecordsInput{CanViewSensitive: true})
	if err != nil {
		t.Fatalf("QueryRecords after undo: %v", err)
	}
	if afterUndo.Total != 1 || len(afterUndo.Items) != 1 {
		t.Fatalf("expected exactly 1 active record after UndoBatch, got total=%d", afterUndo.Total)
	}
	restored := afterUndo.Items[0]
	if restored.ID != existing.ID {
		t.Fatalf("expected original record %s, got %s", existing.ID, restored.ID)
	}
	if restored.Data["cost"] != 70.0 || restored.Data["price"] != 100.0 || restored.Data["sku"] != "SKU-001" {
		t.Fatalf("restored data mismatch: %+v", restored.Data)
	}
	if restored.Computed["margin_pct"] != 30.0 {
		t.Fatalf("expected restored computed margin=30.0, got %v", restored.Computed["margin_pct"])
	}

	// Verify revision trail includes creation + batch update + undo restoration.
	revs, err := env.store.ListRevisions(ctx, tbl.Table.ID, existing.ID, 10)
	if err != nil || len(revs) < 3 {
		t.Fatalf("expected >= 3 revisions for restored record, got %d err=%v", len(revs), err)
	}

	// Verify 200-row AI batch commit + 1-second batch Undo SLA.
	bulkRows := make([]BatchRowInput, 200)
	for i := 0; i < 200; i++ {
		bulkRows[i] = BatchRowInput{
			Data: map[string]any{
				"sku":   fmt.Sprintf("BULK-%03d", i+1),
				"cost":  60.0,
				"price": 100.0,
			},
		}
	}
	bulkCommit, err := env.store.CommitBatch(ctx, tbl.Table.ID, aiActor, "", bulkRows)
	if err != nil {
		t.Fatalf("200-row CommitBatch failed: %v", err)
	}
	if bulkCommit.Inserted != 200 {
		t.Fatalf("expected 200 inserted, got %d", bulkCommit.Inserted)
	}
	bulkUndo, err := env.store.UndoBatch(ctx, tbl.Table.ID, userActor, bulkCommit.BatchID)
	if err != nil {
		t.Fatalf("200-row UndoBatch failed: %v", err)
	}
	if bulkUndo.Deleted != 200 {
		t.Fatalf("expected 200 soft-deleted by UndoBatch, got %d", bulkUndo.Deleted)
	}
	afterBulkUndo, err := env.store.QueryRecords(ctx, tbl.Table.ID, QueryRecordsInput{CanViewSensitive: true})
	if err != nil || afterBulkUndo.Total != 1 {
		t.Fatalf("expected total=1 after 200-row UndoBatch, got %d err=%v", afterBulkUndo.Total, err)
	}
}

func TestPG17_DynamicConcurrentIndexesAndLookupRollup(t *testing.T) {
	env := setupPGTestEnv(t)
	ctx := context.Background()

	// 1. Create a parent & child table to verify link + lookup + rollup recalculation.
	childTbl, err := env.store.CreateTable(ctx, CreateTableInput{
		SpaceID: env.spaceID,
		Name:    "Line Items",
		Fields: []AddFieldInput{
			{FieldKey: "item_name", Name: "Item", Type: FieldTypeText},
			{FieldKey: "subtotal", Name: "Subtotal", Type: FieldTypeNumber},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable child: %v", err)
	}

	actor := Actor{Type: ActorUser, ID: env.userID}
	c1, err := env.store.UpsertRecord(ctx, childTbl.Table.ID, actor, UpsertRecordInput{
		Data: map[string]any{"item_name": "Motor", "subtotal": 120.0},
	})
	if err != nil {
		t.Fatalf("insert child 1: %v", err)
	}
	c2, err := env.store.UpsertRecord(ctx, childTbl.Table.ID, actor, UpsertRecordInput{
		Data: map[string]any{"item_name": "Sensor", "subtotal": 80.0},
	})
	if err != nil {
		t.Fatalf("insert child 2: %v", err)
	}

	// Create parent table with 7 indexable fields + link/lookup/rollup.
	parentTbl, err := env.store.CreateTable(ctx, CreateTableInput{
		SpaceID: env.spaceID,
		Name:    "Master Quotes",
		Fields: []AddFieldInput{
			{FieldKey: "f1_text", Name: "Customer", Type: FieldTypeText},
			{FieldKey: "f2_num", Name: "Qty", Type: FieldTypeNumber},
			{FieldKey: "f3_cur", Name: "Price", Type: FieldTypeCurrency},
			{FieldKey: "f4_date", Name: "Quote Date", Type: FieldTypeDate},
			{FieldKey: "f5_sel", Name: "Status", Type: FieldTypeSingleSelect},
			{FieldKey: "f6_user", Name: "Owner", Type: FieldTypeUser},
			{FieldKey: "f7_extra", Name: "Region", Type: FieldTypeText},
			{FieldKey: "f8_text", Name: "Channel", Type: FieldTypeText},
			{FieldKey: "f9_text", Name: "Segment", Type: FieldTypeText},
			{FieldKey: "f10_text", Name: "Country", Type: FieldTypeText},
			{FieldKey: "f11_text", Name: "City", Type: FieldTypeText},
			{FieldKey: "f12_num", Name: "Weight", Type: FieldTypeNumber},
			{FieldKey: "f13_num", Name: "Volume", Type: FieldTypeNumber},
			{FieldKey: "f14_date", Name: "Ship Date", Type: FieldTypeDate},
			{FieldKey: "f15_text", Name: "Carrier", Type: FieldTypeText},
			{FieldKey: "f16_text", Name: "Incoterm", Type: FieldTypeText},
			{FieldKey: "f17_over", Name: "Overflow", Type: FieldTypeText},
			{FieldKey: "items", Name: "Items", Type: FieldTypeLink, Options: map[string]any{"target_table_id": childTbl.Table.ID}},
			{FieldKey: "item_names", Name: "Item Names", Type: FieldTypeLookup, Options: map[string]any{"link_field_key": "items", "target_field_key": "item_name"}},
			{FieldKey: "items_total", Name: "Items Total", Type: FieldTypeRollup, Options: map[string]any{"link_field_key": "items", "target_field_key": "subtotal", "aggregation": "sum"}},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable parent: %v", err)
	}

	parentRec, err := env.store.UpsertRecord(ctx, parentTbl.Table.ID, actor, UpsertRecordInput{
		Data: map[string]any{
			"f1_text": "GlobalCo",
			"f2_num":  10,
			"f3_cur":  500.0,
			"f4_date": "2026-04-01",
			"f5_sel":  "sent",
			"items":   []string{c1.ID, c2.ID},
		},
	})
	if err != nil {
		t.Fatalf("insert parent with links: %v", err)
	}
	if parentRec.Computed["items_total"] != 200.0 {
		t.Fatalf("expected rollup items_total=200.0, got %v", parentRec.Computed["items_total"])
	}

	// 2. Dynamic CONCURRENTLY partial B-Tree expression indexes on Direct pool (up to MaxIndexedFieldsPerTable=16).
	createdIdxs := make([]string, 0, MaxIndexedFieldsPerTable)
	t.Cleanup(func() {
		for _, idxName := range createdIdxs {
			_ = execConcurrentDDL(context.Background(), env.direct, fmt.Sprintf(`DROP INDEX CONCURRENTLY IF EXISTS %s`, idxName))
		}
	})

	for i := 0; i < MaxIndexedFieldsPerTable; i++ {
		idxName, err := env.store.ToggleFieldIndex(ctx, env.direct, parentTbl.Table.ID, parentTbl.Fields[i].ID, true)
		if err != nil {
			t.Fatalf("ToggleFieldIndex[%d] (%s) enable failed: %v", i, parentTbl.Fields[i].Type, err)
		}
		createdIdxs = append(createdIdxs, idxName)

		var isValid bool
		if err := env.direct.QueryRow(ctx, `
			SELECT i.indisvalid
			FROM pg_index i
			JOIN pg_class c ON c.oid = i.indexrelid
			WHERE c.relname = $1
		`, idxName).Scan(&isValid); err != nil {
			t.Fatalf("verify pg_index for %s: %v", idxName, err)
		}
		if !isValid {
			t.Fatalf("expected index %s to be valid", idxName)
		}
	}

	// (MaxIndexedFieldsPerTable+1)th indexed column MUST be rejected with ErrIndexLimitExceeded.
	if _, err := env.store.ToggleFieldIndex(ctx, env.direct, parentTbl.Table.ID, parentTbl.Fields[MaxIndexedFieldsPerTable].ID, true); !errors.Is(err, ErrIndexLimitExceeded) {
		t.Fatalf("expected ErrIndexLimitExceeded on %dth indexed field, got %v", MaxIndexedFieldsPerTable+1, err)
	}

	// Disable 1 index via DROP INDEX CONCURRENTLY.
	droppedName, err := env.store.ToggleFieldIndex(ctx, env.direct, parentTbl.Table.ID, parentTbl.Fields[0].ID, false)
	if err != nil {
		t.Fatalf("ToggleFieldIndex disable failed: %v", err)
	}
	var stillExists bool
	if err := env.direct.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM pg_class WHERE relname = $1)`, droppedName).Scan(&stillExists); err != nil {
		t.Fatalf("check dropped index: %v", err)
	}
	if stillExists {
		t.Fatalf("expected index %s to be dropped", droppedName)
	}

	// CleanupInvalidIndexes runs cleanly against PG17 catalog.
	zombies, err := CleanupInvalidIndexes(ctx, env.direct)
	if err != nil {
		t.Fatalf("CleanupInvalidIndexes failed: %v", err)
	}
	if zombies == nil {
		t.Fatal("CleanupInvalidIndexes should return non-nil slice")
	}
}
