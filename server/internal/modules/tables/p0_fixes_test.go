package tables

import (
	"bytes"
	"context"
	"encoding/csv"
	"errors"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"strconv"
	"strings"
	"testing"

	"github.com/xuri/excelize/v2"
)

func TestCompileFieldSQLExpr_ParityAcrossIndexFilterSort(t *testing.T) {
	cases := []struct {
		name         string
		field        Field
		filterOp     string
		filterValue  any
		wantKind     FieldSQLExprKind
		wantContains string
		forbidSubstr string
	}{
		{
			name:         "currency scalar and object unified expr",
			field:        Field{FieldKey: "price", Type: FieldTypeCurrency, Indexed: true},
			filterOp:     "gte",
			filterValue:  100.0,
			wantKind:     FieldSQLExprNumeric,
			wantContains: "COALESCE(fdbase_jsonb_num(data -> 'price'), fdbase_jsonb_num((data -> 'price') -> 'amount'))",
		},
		{
			name:         "date without outer coalesce wrapper",
			field:        Field{FieldKey: "due_date", Type: FieldTypeDate, Indexed: true},
			filterOp:     "gte",
			filterValue:  "2026-03-01",
			wantKind:     FieldSQLExprDate,
			wantContains: `fdbase_jsonb_iso_utc(data -> 'due_date') COLLATE "C"`,
			forbidSubstr: "COALESCE(fdbase_jsonb_iso_utc",
		},
		{
			name:         "datetime uses iso_utc with C collation",
			field:        Field{FieldKey: "scheduled_at", Type: FieldTypeDateTime, Indexed: true},
			filterOp:     "gt",
			filterValue:  "2026-03-01T08:00:00Z",
			wantKind:     FieldSQLExprDate,
			wantContains: `fdbase_jsonb_iso_utc(data -> 'scheduled_at') COLLATE "C"`,
			forbidSubstr: "fdbase_jsonb_text",
		},
		{
			name:         "formula datetime return_type uses computed iso_utc",
			field:        Field{FieldKey: "calc_ts", Type: FieldTypeFormula, Indexed: true, Options: map[string]any{"return_type": FieldTypeDateTime}},
			filterOp:     "lte",
			filterValue:  "2026-12-31T23:59:59Z",
			wantKind:     FieldSQLExprDate,
			wantContains: `fdbase_jsonb_iso_utc(computed -> 'calc_ts') COLLATE "C"`,
		},
		{
			name:         "formula currency return_type uses unified currency expr",
			field:        Field{FieldKey: "calc_amt", Type: FieldTypeFormula, Indexed: true, Options: map[string]any{"return_type": FieldTypeCurrency}},
			filterOp:     "gt",
			filterValue:  50.0,
			wantKind:     FieldSQLExprNumeric,
			wantContains: "COALESCE(fdbase_jsonb_num(computed -> 'calc_amt'), fdbase_jsonb_num((computed -> 'calc_amt') -> 'amount'))",
		},
		{
			name:         "ai field uses text expr on data",
			field:        Field{FieldKey: "ai_summary", Type: FieldTypeAI, Indexed: true},
			filterOp:     "eq",
			filterValue:  "approved",
			wantKind:     FieldSQLExprText,
			wantContains: "fdbase_jsonb_text(data -> 'ai_summary')",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			compiled := CompileFieldSQLExpr(tc.field)
			if compiled.Kind != tc.wantKind {
				t.Fatalf("CompileFieldSQLExpr(%s).Kind = %q, want %q", tc.field.Type, compiled.Kind, tc.wantKind)
			}
			if compiled.QueryExpr() != tc.wantContains {
				t.Fatalf("QueryExpr() = %q, want %q", compiled.QueryExpr(), tc.wantContains)
			}

			// 1. Index expression must match CompileFieldSQLExpr.IndexSQL()
			idxExpr := buildIndexExpression(tc.field)
			if idxExpr != compiled.IndexSQL() {
				t.Fatalf("buildIndexExpression = %q, want %q", idxExpr, compiled.IndexSQL())
			}
			if !strings.Contains(idxExpr, compiled.Expr) {
				t.Fatalf("buildIndexExpression %q missing canonical expr %q", idxExpr, compiled.Expr)
			}
			if compiled.Collation != "" && !strings.Contains(idxExpr, "COLLATE "+compiled.Collation) {
				t.Fatalf("buildIndexExpression %q missing collation %s", idxExpr, compiled.Collation)
			}

			// 2. WHERE filter SQL must contain the exact compiled QueryExpr() and never forbidSubstr
			whereB, err := buildRecordWhereSQL("00000000-0000-0000-0000-000000000001", []Field{tc.field}, QueryRecordsInput{
				Filters: []QueryFilter{{Field: tc.field.FieldKey, Op: tc.filterOp, Value: tc.filterValue}},
			})
			if err != nil {
				t.Fatalf("buildRecordWhereSQL: %v", err)
			}
			whereSQL, _ := whereB.Build()
			if !strings.Contains(whereSQL, compiled.QueryExpr()) {
				t.Fatalf("WHERE SQL %q does not contain canonical QueryExpr %q", whereSQL, compiled.QueryExpr())
			}
			if tc.forbidSubstr != "" && strings.Contains(whereSQL, tc.forbidSubstr) {
				t.Fatalf("WHERE SQL %q unexpectedly contains forbidden %q", whereSQL, tc.forbidSubstr)
			}

			// 3. ORDER BY sort SQL must contain the exact compiled QueryExpr()
			sortSQL, err := buildSortClause(QuerySort{Field: tc.field.FieldKey, Desc: false}, map[string]Field{tc.field.FieldKey: tc.field}, true)
			if err != nil {
				t.Fatalf("buildSortClause: %v", err)
			}
			if !strings.HasPrefix(sortSQL, compiled.QueryExpr()+" ") {
				t.Fatalf("ORDER BY %q does not start with canonical QueryExpr %q", sortSQL, compiled.QueryExpr())
			}
		})
	}
}

func TestPG17_DynamicIndexes_CurrencyDateDateTime_ExplainHitsIndex(t *testing.T) {
	env := setupPGTestEnv(t)
	ctx := context.Background()

	tbl, err := env.store.CreateTable(ctx, CreateTableInput{
		SpaceID: env.spaceID,
		Name:    "Index Parity Orders",
		Fields: []AddFieldInput{
			{FieldKey: "price", Name: "Price", Type: FieldTypeCurrency},
			{FieldKey: "due_date", Name: "Due Date", Type: FieldTypeDate},
			{FieldKey: "scheduled_at", Name: "Scheduled At", Type: FieldTypeDateTime},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable: %v", err)
	}

	fieldIDByKey := make(map[string]string, len(tbl.Fields))
	for _, f := range tbl.Fields {
		fieldIDByKey[f.FieldKey] = f.ID
	}

	// Seed 240 rows mixing plain numeric currency and {amount, currency} object shapes.
	actor := Actor{Type: ActorUser, ID: env.userID}
	batch := make([]BatchRowInput, 0, 240)
	for i := 1; i <= 240; i++ {
		var priceVal any = float64(i * 10)
		if i%2 == 0 {
			priceVal = map[string]any{"amount": float64(i * 10), "currency": "USD"}
		}
		day := (i-1)%28 + 1
		month := ((i - 1) / 28) + 1
		batch = append(batch, BatchRowInput{
			Data: map[string]any{
				"price":        priceVal,
				"due_date":     fmt.Sprintf("2026-%02d-%02d", month, day),
				"scheduled_at": fmt.Sprintf("2026-%02d-%02dT%02d:30:00Z", month, day, i%24),
			},
		})
	}
	if _, err := env.store.CommitBatch(ctx, tbl.Table.ID, actor, "", batch); err != nil {
		t.Fatalf("CommitBatch seed: %v", err)
	}

	idxNames := make(map[string]string, 3)
	for _, key := range []string{"price", "due_date", "scheduled_at"} {
		idxName, err := env.store.ToggleFieldIndex(ctx, env.direct, tbl.Table.ID, fieldIDByKey[key], true)
		if err != nil {
			t.Fatalf("ToggleFieldIndex(%s): %v", key, err)
		}
		idxNames[key] = idxName
		t.Cleanup(func() {
			_, _ = env.store.ToggleFieldIndex(context.Background(), env.direct, tbl.Table.ID, fieldIDByKey[key], false)
		})
	}

	if _, err := env.direct.Exec(ctx, `ANALYZE table_records`); err != nil {
		t.Fatalf("ANALYZE table_records: %v", err)
	}

	// Verify actual query correctness on currency (both scalar & object), date, and datetime.
	priceRes, err := env.store.QueryRecords(ctx, tbl.Table.ID, QueryRecordsInput{
		Filters: []QueryFilter{{Field: "price", Op: "gte", Value: 2310}},
		Sorts:   []QuerySort{{Field: "price", Desc: false}},
	})
	if err != nil {
		t.Fatalf("QueryRecords(price): %v", err)
	}
	if priceRes.Total != 10 {
		t.Fatalf("expected 10 rows with price >= 2310 (covering both scalar & object currency), got %d", priceRes.Total)
	}

	dtRes, err := env.store.QueryRecords(ctx, tbl.Table.ID, QueryRecordsInput{
		Filters: []QueryFilter{{Field: "scheduled_at", Op: "gte", Value: "2026-09-01T00:00:00Z"}},
		Sorts:   []QuerySort{{Field: "scheduled_at", Desc: false}},
	})
	if err != nil {
		t.Fatalf("QueryRecords(scheduled_at): %v", err)
	}
	if dtRes.Total == 0 {
		t.Fatalf("expected rows matching scheduled_at >= 2026-09-01T00:00:00Z, got 0")
	}

	schema, err := env.store.GetTableWithSchema(ctx, tbl.Table.ID)
	if err != nil {
		t.Fatalf("GetTableWithSchema: %v", err)
	}
	fieldByKey := make(map[string]Field, len(schema.Fields))
	for _, f := range schema.Fields {
		fieldByKey[f.FieldKey] = f
	}

	explainPlan := func(sqlStr string, args ...any) string {
		t.Helper()
		tx, err := env.pool.Begin(ctx)
		if err != nil {
			t.Fatalf("begin explain tx: %v", err)
		}
		defer func() { _ = tx.Rollback(ctx) }()
		// Force planner to reveal whether the expression index is eligible for this AST.
		if _, err := tx.Exec(ctx, `SET LOCAL enable_seqscan = off`); err != nil {
			t.Fatalf("set enable_seqscan: %v", err)
		}
		rows, err := tx.Query(ctx, "EXPLAIN "+sqlStr, args...)
		if err != nil {
			t.Fatalf("EXPLAIN failed for %s: %v", sqlStr, err)
		}
		defer rows.Close()
		var lines []string
		for rows.Next() {
			var line string
			if err := rows.Scan(&line); err != nil {
				t.Fatalf("scan explain: %v", err)
			}
			lines = append(lines, line)
		}
		return strings.Join(lines, "\n")
	}

	// Verify EXPLAIN hits the exact dynamic B-Tree index for BOTH WHERE filtering AND ORDER BY sorting.
	checks := []struct {
		key       string
		filterOp  string
		filterVal any
	}{
		{key: "price", filterOp: "gte", filterVal: 2300.0},
		{key: "due_date", filterOp: "gte", filterVal: "2026-08-01"},
		{key: "scheduled_at", filterOp: "gte", filterVal: "2026-08-01T00:00:00Z"},
	}

	for _, c := range checks {
		wantIdx := idxNames[c.key]

		// A. Filter WHERE hits dynamic index
		whereB, err := buildRecordWhereSQL(tbl.Table.ID, schema.Fields, QueryRecordsInput{
			Filters: []QueryFilter{{Field: c.key, Op: c.filterOp, Value: c.filterVal}},
		})
		if err != nil {
			t.Fatalf("buildRecordWhereSQL(%s): %v", c.key, err)
		}
		wSQL, wArgs := whereB.Build()
		filterPlan := explainPlan("SELECT id FROM table_records "+wSQL, wArgs...)
		if !strings.Contains(filterPlan, wantIdx) {
			t.Errorf("WHERE filter on %s did NOT hit dynamic index %s!\nSQL: %s\nPlan:\n%s", c.key, wantIdx, wSQL, filterPlan)
		}

		// B. ORDER BY sort hits dynamic index
		sortClause, err := buildSortClause(QuerySort{Field: c.key, Desc: false}, fieldByKey, true)
		if err != nil {
			t.Fatalf("buildSortClause(%s): %v", c.key, err)
		}
		sortSQL := fmt.Sprintf("SELECT id FROM table_records WHERE table_id = $1::uuid AND deleted_at IS NULL ORDER BY %s LIMIT 20", sortClause)
		sortPlan := explainPlan(sortSQL, tbl.Table.ID)
		if !strings.Contains(sortPlan, wantIdx) {
			t.Errorf("ORDER BY on %s did NOT hit dynamic index %s!\nSQL: %s\nPlan:\n%s", c.key, wantIdx, sortSQL, sortPlan)
		}
	}
}

func TestCommitBatch_DoesNotCallProposeUpsertBatch(t *testing.T) {
	fset := token.NewFileSet()
	file, err := parser.ParseFile(fset, "diff_undo.go", nil, 0)
	if err != nil {
		t.Fatalf("parse diff_undo.go: %v", err)
	}
	foundCommitBatch := false
	for _, decl := range file.Decls {
		fn, ok := decl.(*ast.FuncDecl)
		if !ok || fn.Name.Name != "CommitBatch" || fn.Body == nil {
			continue
		}
		foundCommitBatch = true
		ast.Inspect(fn.Body, func(n ast.Node) bool {
			call, ok := n.(*ast.CallExpr)
			if !ok {
				return true
			}
			if sel, ok := call.Fun.(*ast.SelectorExpr); ok && sel.Sel.Name == "ProposeUpsertBatch" {
				t.Errorf("CommitBatch must not redundantly call ProposeUpsertBatch (line %d)", fset.Position(call.Pos()).Line)
			}
			return true
		})
	}
	if !foundCommitBatch {
		t.Fatal("CommitBatch function not found in diff_undo.go")
	}
}

func TestPG17_CommitBatch_SafetyLocksOversizeRollbackAndUndo(t *testing.T) {
	env := setupPGTestEnv(t)
	ctx := context.Background()

	tbl, err := env.store.CreateTable(ctx, CreateTableInput{
		SpaceID: env.spaceID,
		Name:    "CommitBatch Safety",
		Fields: []AddFieldInput{
			{FieldKey: "sku", Name: "SKU", Type: FieldTypeText, Options: map[string]any{"required": true}},
			{FieldKey: "qty", Name: "Qty", Type: FieldTypeNumber},
			{FieldKey: "price", Name: "Price", Type: FieldTypeCurrency},
			{FieldKey: "total", Name: "Total", Type: FieldTypeFormula, Options: map[string]any{"expression": "qty * price"}},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable: %v", err)
	}

	actor := Actor{Type: ActorAgent, ID: "ai-batch"}
	lockedTrue := true
	lockedRec, err := env.store.UpsertRecord(ctx, tbl.Table.ID, actor, UpsertRecordInput{
		Data:   map[string]any{"sku": "LOCKED-1", "qty": 2.0, "price": 50.0},
		Locked: &lockedTrue,
	})
	if err != nil {
		t.Fatalf("seed locked rec: %v", err)
	}
	normalRec, err := env.store.UpsertRecord(ctx, tbl.Table.ID, actor, UpsertRecordInput{
		Data: map[string]any{"sku": "OPEN-1", "qty": 3.0, "price": 20.0},
	})
	if err != nil {
		t.Fatalf("seed normal rec: %v", err)
	}

	// 1. Oversize cell (> 32KB) must fail fast with ErrCellValueTooLarge and write zero rows.
	oversize := strings.Repeat("x", MaxCellValueBytes+10)
	if _, err := env.store.CommitBatch(ctx, tbl.Table.ID, actor, "", []BatchRowInput{
		{Data: map[string]any{"sku": "GOOD-ROW", "qty": 1.0, "price": 10.0}},
		{Data: map[string]any{"sku": oversize, "qty": 1.0, "price": 10.0}},
	}); !errors.Is(err, ErrCellValueTooLarge) {
		t.Fatalf("expected ErrCellValueTooLarge, got %v", err)
	}

	// 2. Locked row in batch must fail with ErrRecordLocked and roll back entire batch atomically.
	if _, err := env.store.CommitBatch(ctx, tbl.Table.ID, actor, "", []BatchRowInput{
		{Data: map[string]any{"sku": "ROLLBACK-ME", "qty": 1.0, "price": 10.0}},
		{RecordID: lockedRec.ID, Data: map[string]any{"qty": 99.0}},
	}); !errors.Is(err, ErrRecordLocked) {
		t.Fatalf("expected ErrRecordLocked, got %v", err)
	}

	// 3. Optimistic lock conflict must fail with ErrVersionConflict and roll back atomically.
	if _, err := env.store.CommitBatch(ctx, tbl.Table.ID, actor, "", []BatchRowInput{
		{Data: map[string]any{"sku": "ROLLBACK-VER", "qty": 1.0, "price": 10.0}},
		{RecordID: normalRec.ID, ExpectedDataVersion: normalRec.DataVersion + 5, Data: map[string]any{"qty": 10.0}},
	}); !errors.Is(err, ErrVersionConflict) {
		t.Fatalf("expected ErrVersionConflict, got %v", err)
	}

	// 4. Missing record ID must fail with ErrNotFound and roll back atomically.
	if _, err := env.store.CommitBatch(ctx, tbl.Table.ID, actor, "", []BatchRowInput{
		{RecordID: "00000000-0000-0000-0000-000000000099", Data: map[string]any{"qty": 1.0}},
	}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound, got %v", err)
	}

	// Verify DB remained untouched (still exactly 2 rows).
	afterFailures, err := env.store.QueryRecords(ctx, tbl.Table.ID, QueryRecordsInput{CanViewSensitive: true})
	if err != nil || afterFailures.Total != 2 {
		t.Fatalf("expected exactly 2 records after failed batches, got total=%d err=%v", afterFailures.Total, err)
	}

	// 5. Valid batch commits, computes formulas, and UndoBatch reverses it cleanly.
	commitRes, err := env.store.CommitBatch(ctx, tbl.Table.ID, actor, "", []BatchRowInput{
		{RecordID: normalRec.ID, ExpectedDataVersion: normalRec.DataVersion, Data: map[string]any{"qty": 5.0}},
		{
			Data: map[string]any{"sku": "NEW-1", "qty": 4.0, "price": 25.0},
			CellSources: map[string]CellSource{
				"price": {URI: "fdb://sp/vfs/file/q1.pdf", Confidence: 0.55},
			},
		},
	})
	if err != nil {
		t.Fatalf("valid CommitBatch failed: %v", err)
	}
	if commitRes.Inserted != 1 || commitRes.Updated != 1 || len(commitRes.RecordIDs) != 2 {
		t.Fatalf("unexpected CommitBatch result: %+v", commitRes)
	}
	gotUpdated, err := env.store.GetRecord(ctx, tbl.Table.ID, normalRec.ID, true)
	if err != nil || gotUpdated.Computed["total"] != 100.0 {
		t.Fatalf("expected updated formula total=100, got %v err=%v", gotUpdated.Computed["total"], err)
	}

	undoRes, err := env.store.UndoBatch(ctx, tbl.Table.ID, Actor{Type: ActorUser, ID: env.userID}, commitRes.BatchID)
	if err != nil || undoRes.Deleted != 1 || undoRes.Restored != 1 {
		t.Fatalf("unexpected UndoBatch result: %+v err=%v", undoRes, err)
	}
}

func TestPG17_ExportCSVAndXLSX_KeysetCursorMultiBatch(t *testing.T) {
	env := setupPGTestEnv(t)
	ctx := context.Background()

	tbl, err := env.store.CreateTable(ctx, CreateTableInput{
		SpaceID: env.spaceID,
		Name:    "Keyset Export Table",
		Fields: []AddFieldInput{
			{FieldKey: "code", Name: "Code", Type: FieldTypeText},
			{FieldKey: "secret_margin", Name: "Secret Margin", Type: FieldTypeNumber, Sensitive: true},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable: %v", err)
	}

	actor := Actor{Type: ActorUser, ID: env.userID}
	// Seed 450 rows (> 2x exportBatchSize=200) to force 3 Keyset cursor batches.
	const totalSeed = 450
	rows := make([]BatchRowInput, totalSeed)
	for i := 0; i < totalSeed; i++ {
		rows[i] = BatchRowInput{
			Data: map[string]any{
				"code":          fmt.Sprintf("ROW-%04d", i+1),
				"secret_margin": float64(i + 1000),
			},
		}
	}
	committed, err := env.store.CommitBatch(ctx, tbl.Table.ID, actor, "", rows)
	if err != nil {
		t.Fatalf("CommitBatch: %v", err)
	}

	// Soft-delete rows across batch boundaries (indices 0, 199, 200, 399) to create gaps in auto_number.
	deletedIndices := []int{0, 199, 200, 399}
	for _, idx := range deletedIndices {
		if err := env.store.SoftDeleteRecord(ctx, tbl.Table.ID, committed.RecordIDs[idx], actor); err != nil {
			t.Fatalf("SoftDeleteRecord(%d): %v", idx, err)
		}
	}
	wantActive := totalSeed - len(deletedIndices)

	// 1. ExportCSV without sensitive permission -> multi-batch, zero dups, zero gaps, no sensitive column.
	var csvBuf bytes.Buffer
	if err := env.store.ExportCSV(ctx, tbl.Table.ID, false, &csvBuf); err != nil {
		t.Fatalf("ExportCSV: %v", err)
	}
	csvRecords, err := csv.NewReader(&csvBuf).ReadAll()
	if err != nil {
		t.Fatalf("parse ExportCSV output: %v", err)
	}
	if len(csvRecords) != wantActive+1 {
		t.Fatalf("ExportCSV row count = %d (incl header), want %d", len(csvRecords), wantActive+1)
	}
	for _, hdr := range csvRecords[0] {
		if hdr == "secret_margin" {
			t.Fatal("ExportCSV leaked sensitive column secret_margin")
		}
	}
	seenCSV := make(map[int64]bool, wantActive)
	var prevAuto int64
	for i, rec := range csvRecords[1:] {
		autoNum, err := strconv.ParseInt(rec[0], 10, 64)
		if err != nil {
			t.Fatalf("csv row %d invalid auto_number %q: %v", i, rec[0], err)
		}
		if autoNum <= prevAuto {
			t.Fatalf("csv row %d not strictly ascending: %d <= %d", i, autoNum, prevAuto)
		}
		if seenCSV[autoNum] {
			t.Fatalf("csv duplicate auto_number %d", autoNum)
		}
		seenCSV[autoNum] = true
		prevAuto = autoNum
	}

	// 2. ExportXLSX without sensitive permission -> multi-batch, zero dups, zero gaps, no sensitive column.
	var xlsxBuf bytes.Buffer
	if err := env.store.ExportXLSX(ctx, tbl.Table.ID, false, &xlsxBuf); err != nil {
		t.Fatalf("ExportXLSX: %v", err)
	}
	xf, err := excelize.OpenReader(&xlsxBuf)
	if err != nil {
		t.Fatalf("open ExportXLSX: %v", err)
	}
	defer func() { _ = xf.Close() }()
	xlsxRows, err := xf.GetRows(xf.GetSheetName(0))
	if err != nil {
		t.Fatalf("GetRows ExportXLSX: %v", err)
	}
	if len(xlsxRows) != wantActive+1 {
		t.Fatalf("ExportXLSX row count = %d (incl header), want %d", len(xlsxRows), wantActive+1)
	}
	for _, hdr := range xlsxRows[0] {
		if hdr == "Secret Margin" {
			t.Fatal("ExportXLSX leaked sensitive column Secret Margin")
		}
	}
	seenXLSX := make(map[int64]bool, wantActive)
	prevAuto = 0
	for i, rec := range xlsxRows[1:] {
		autoNum, err := strconv.ParseInt(rec[0], 10, 64)
		if err != nil {
			t.Fatalf("xlsx row %d invalid auto_number %q: %v", i, rec[0], err)
		}
		if autoNum <= prevAuto {
			t.Fatalf("xlsx row %d not strictly ascending: %d <= %d", i, autoNum, prevAuto)
		}
		if seenXLSX[autoNum] {
			t.Fatalf("xlsx duplicate auto_number %d", autoNum)
		}
		seenXLSX[autoNum] = true
		prevAuto = autoNum
	}
}

func TestExportCSVAndXLSX_DoNotUseOffset(t *testing.T) {
	fset := token.NewFileSet()
	checkNoOffset := func(filename, funcName string) {
		t.Helper()
		file, err := parser.ParseFile(fset, filename, nil, 0)
		if err != nil {
			t.Fatalf("parse %s: %v", filename, err)
		}
		found := false
		for _, decl := range file.Decls {
			fn, ok := decl.(*ast.FuncDecl)
			if !ok || fn.Name.Name != funcName || fn.Body == nil {
				continue
			}
			found = true
			ast.Inspect(fn.Body, func(n ast.Node) bool {
				kv, ok := n.(*ast.KeyValueExpr)
				if !ok {
					return true
				}
				if id, ok := kv.Key.(*ast.Ident); ok && id.Name == "Offset" {
					t.Errorf("%s.%s must use auto_number Keyset cursor instead of Offset pagination (line %d)",
						filename, funcName, fset.Position(kv.Pos()).Line)
				}
				return true
			})
		}
		if !found {
			t.Fatalf("%s not found in %s", funcName, filename)
		}
	}
	checkNoOffset("csv_aggregate.go", "ExportCSV")
	checkNoOffset("export.go", "ExportXLSX")
}

func TestFieldTypeAI_SemanticsAndSafety(t *testing.T) {
	if !IsValidFieldType(FieldTypeAI) {
		t.Fatal("FieldTypeAI must be a valid field type")
	}
	if !IsAIFieldType(FieldTypeAI) || IsAIFieldType(FieldTypeText) {
		t.Fatal("IsAIFieldType must return true only for FieldTypeAI")
	}
	if IsComputedFieldType(FieldTypeAI) {
		t.Fatal("FieldTypeAI must not be in IsComputedFieldType (AI values live in data + cell_sources, not formula-managed computed)")
	}
	compiled := CompileFieldSQLExpr(Field{FieldKey: "ai_note", Type: FieldTypeAI})
	if compiled.Kind != FieldSQLExprText || compiled.Expr != "fdbase_jsonb_text(data -> 'ai_note')" {
		t.Fatalf("unexpected CompileFieldSQLExpr for FieldTypeAI: %+v", compiled)
	}
}
