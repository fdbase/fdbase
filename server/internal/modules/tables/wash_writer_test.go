package tables

import (
	"bytes"
	"context"
	"encoding/csv"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/xuri/excelize/v2"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/internal/storage"
	"github.com/fdbase/fdbase/server/internal/testkernel"
)

func TestStore_CreateTableWithRows_WashWriterBridge(t *testing.T) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)
	if err := Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("tables.Migrate: %v", err)
	}
	sp, err := tk.Store.CreateSpace(ctx, storage.CreateSpaceInput{
		OrgID:   tk.Org.ID,
		OwnerID: tk.Owner.User.ID,
		Slug:    "wash-tbl-" + uuid.NewString()[:6],
		Name:    "Wash Tables Space",
		Kind:    "department",
	})
	if err != nil {
		t.Fatalf("create space: %v", err)
	}

	store := NewStore(tk.Pool)
	var writer contracts.TableWashWriter = store

	res, err := writer.CreateTableWithRows(ctx, contracts.WashCreateTableInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		SpaceSlug:   sp.Slug,
		Name:        "华东区报价台账",
		Description: "由 Excel 确定性清洗生成",
		CreatedBy:   tk.Owner.User.ID,
		SourceURI:   "fdb://" + sp.Slug + "/kb/doc/src-xlsx-1",
		Columns: []contracts.WashTableColumnSpec{
			{Key: "product", Name: "产品名称", FieldType: "text"},
			{Key: "price", Name: "单价", FieldType: "currency"},
			{Key: "active", Name: "是否启用", FieldType: "checkbox"},
			{Key: "bad_formula_fallback", Name: "备注", FieldType: "formula"}, // computed types must safely fall back to text
		},
		Rows: []map[string]any{
			{"product": "工业网关 A", "price": 125000.0, "active": true, "bad_formula_fallback": "标配"},
			{"product": "工业网关 B", "price": 88000.0, "active": false, "bad_formula_fallback": "选配"},
			{}, // empty row safely skipped
		},
	})
	if err != nil {
		t.Fatalf("CreateTableWithRows: %v", err)
	}
	if res.TableID == "" || res.TableSlug == "" || res.RecordsCount != 2 || res.BatchID == "" {
		t.Fatalf("unexpected WashCreateTableResult: %+v", res)
	}

	tbl, err := store.GetTableWithSchema(ctx, res.TableID)
	if err != nil {
		t.Fatalf("GetTableWithSchema: %v", err)
	}
	if !strings.Contains(tbl.Table.Description, "fdb://"+sp.Slug+"/kb/doc/src-xlsx-1") {
		t.Fatalf("expected SourceURI appended to table description, got %q", tbl.Table.Description)
	}
	recs, err := store.QueryRecords(ctx, res.TableID, QueryRecordsInput{Limit: 10})
	if err != nil || len(recs.Items) != 2 {
		t.Fatalf("expected 2 persisted records, got len=%d err=%v", len(recs.Items), err)
	}
}

func TestStore_CreateTableWithRows_MultiChunkCopyFromSingleBatchIDAndRollback(t *testing.T) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)
	if err := Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("tables.Migrate: %v", err)
	}
	sp, err := tk.Store.CreateSpace(ctx, storage.CreateSpaceInput{
		OrgID:   tk.Org.ID,
		OwnerID: tk.Owner.User.ID,
		Slug:    "wash-copy-" + uuid.NewString()[:6],
		Name:    "Wash CopyFrom Space",
		Kind:    "department",
	})
	if err != nil {
		t.Fatalf("create space: %v", err)
	}

	store := NewStore(tk.Pool)

	// 1. 6,000 rows (> 5,000 chunk size) must use CopyFrom with a SINGLE shared BatchID across chunks.
	const totalRows = 6000
	rows := make([]map[string]any, totalRows)
	for i := 0; i < totalRows; i++ {
		rows[i] = map[string]any{
			"sku":    fmt.Sprintf("SKU-%05d", i+1),
			"amount": float64(i+1) * 1.5,
		}
	}

	start := time.Now()
	res, err := store.CreateTableWithRows(ctx, contracts.WashCreateTableInput{
		OrgID:     tk.Org.ID,
		SpaceID:   sp.ID,
		SpaceSlug: sp.Slug,
		Name:      "大表 CopyFrom 测试",
		CreatedBy: tk.Owner.User.ID,
		Columns: []contracts.WashTableColumnSpec{
			{Key: "sku", Name: "SKU", FieldType: "text"},
			{Key: "amount", Name: "金额", FieldType: "number"},
		},
		Rows: rows,
	})
	elapsed := time.Since(start)
	if err != nil {
		t.Fatalf("CreateTableWithRows 6000 rows: %v", err)
	}
	if res.RecordsCount != totalRows || res.BatchID == "" {
		t.Fatalf("unexpected result: %+v", res)
	}
	if elapsed > 10*time.Second {
		t.Fatalf("expected CopyFrom 6000 rows to be fast, took %v", elapsed)
	}

	var distinctBatches, revCount int
	if err := tk.Pool.QueryRow(ctx, `
		SELECT COUNT(DISTINCT batch_id), COUNT(*)
		FROM table_record_revisions
		WHERE table_id = $1::uuid
	`, res.TableID).Scan(&distinctBatches, &revCount); err != nil {
		t.Fatalf("query revisions: %v", err)
	}
	if distinctBatches != 1 || revCount != totalRows {
		t.Fatalf("expected 1 shared batch_id across %d revisions, got distinct=%d count=%d", totalRows, distinctBatches, revCount)
	}

	// 2. Failure during ingestion (oversized cell) MUST rollback the newly created orphan table.
	oversized := strings.Repeat("x", MaxCellValueBytes+1024)
	_, err = store.CreateTableWithRows(ctx, contracts.WashCreateTableInput{
		OrgID:     tk.Org.ID,
		SpaceID:   sp.ID,
		SpaceSlug: sp.Slug,
		Name:      "孤儿表回滚测试",
		CreatedBy: tk.Owner.User.ID,
		Columns: []contracts.WashTableColumnSpec{
			{Key: "note", Name: "备注", FieldType: "text"},
		},
		Rows: []map[string]any{
			{"note": "valid row"},
			{"note": oversized},
		},
	})
	if err == nil {
		t.Fatal("expected error for oversized cell")
	}

	var orphanCount int
	if err := tk.Pool.QueryRow(ctx, `
		SELECT COUNT(*) FROM tables WHERE space_id = $1::uuid AND name = '孤儿表回滚测试'
	`, sp.ID).Scan(&orphanCount); err != nil {
		t.Fatalf("check orphan tables: %v", err)
	}
	if orphanCount != 0 {
		t.Fatalf("expected 0 orphan tables after rollback, got %d", orphanCount)
	}
}

func TestEscapeSpreadsheetFormula(t *testing.T) {
	cases := []struct {
		in   string
		want string
	}{
		{"=CMD|' /C calc'!A0", "'=CMD|' /C calc'!A0"},
		{"  =SUM(A1:A2)", "'  =SUM(A1:A2)"},
		{"+1+1", "'+1+1"},
		{"+CMD|' /C calc'!A0", "'+CMD|' /C calc'!A0"},
		{"-2+3+cmd|' /C calc'!A0", "'-2+3+cmd|' /C calc'!A0"},
		{"@SUM(1+1)*cmd|' /C calc'!A0", "'@SUM(1+1)*cmd|' /C calc'!A0"},
		{"\t=1+1", "'\t=1+1"},
		{"\r=1+1", "'\r=1+1"},
		{" \t=1+1", "' \t=1+1"},
		{"\tplain", "'\tplain"},
		{"\rplain", "'\rplain"},
		{"-42.5", "-42.5"},
		{"-12.5%", "-12.5%"},
		{"+100", "+100"},
		{"hello world", "hello world"},
		{"", ""},
	}
	for _, tc := range cases {
		if got := escapeSpreadsheetFormula(tc.in); got != tc.want {
			t.Errorf("escapeSpreadsheetFormula(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

func TestExportCSVAndXLSX_FormulaInjectionProtection(t *testing.T) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)
	if err := Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("tables.Migrate: %v", err)
	}
	sp, err := tk.Store.CreateSpace(ctx, storage.CreateSpaceInput{
		OrgID:   tk.Org.ID,
		OwnerID: tk.Owner.User.ID,
		Slug:    "export-sec-" + uuid.NewString()[:6],
		Name:    "Export Security Space",
		Kind:    "department",
	})
	if err != nil {
		t.Fatalf("create space: %v", err)
	}

	store := NewStore(tk.Pool)
	res, err := store.CreateTableWithRows(ctx, contracts.WashCreateTableInput{
		OrgID:     tk.Org.ID,
		SpaceID:   sp.ID,
		SpaceSlug: sp.Slug,
		Name:      "导出公式注入测试",
		CreatedBy: tk.Owner.User.ID,
		Columns: []contracts.WashTableColumnSpec{
			{Key: "payload", Name: "内容", FieldType: "text"},
			{Key: "amount", Name: "金额", FieldType: "number"},
		},
		Rows: []map[string]any{
			{"payload": "=CMD|' /C calc'!A0", "amount": -42.5},
			{"payload": "  +HYPERLINK(\"http://evil\")", "amount": 100.0},
			{"payload": "@SUM(1+1)", "amount": 0.0},
			{"payload": "\t=1+1", "amount": -1.0},
			{"payload": "normal text", "amount": 5.0},
		},
	})
	if err != nil {
		t.Fatalf("CreateTableWithRows: %v", err)
	}

	// 1. ExportCSV must escape all formula injection strings while preserving negative numbers.
	var csvBuf bytes.Buffer
	if err := store.ExportCSV(ctx, res.TableID, true, &csvBuf); err != nil {
		t.Fatalf("ExportCSV: %v", err)
	}
	csvRows, err := csv.NewReader(&csvBuf).ReadAll()
	if err != nil {
		t.Fatalf("parse ExportCSV: %v", err)
	}
	if len(csvRows) != 6 {
		t.Fatalf("expected 6 CSV rows (1 header + 5 data), got %d", len(csvRows))
	}
	wantPayloads := []string{
		"'=CMD|' /C calc'!A0",
		"'  +HYPERLINK(\"http://evil\")",
		"'@SUM(1+1)",
		"'\t=1+1",
		"normal text",
	}
	wantAmounts := []string{"-42.5", "100", "0", "-1", "5"}
	for i := 0; i < 5; i++ {
		if csvRows[i+1][1] != wantPayloads[i] {
			t.Errorf("CSV row %d payload = %q, want %q", i+1, csvRows[i+1][1], wantPayloads[i])
		}
		if csvRows[i+1][2] != wantAmounts[i] {
			t.Errorf("CSV row %d amount = %q, want %q", i+1, csvRows[i+1][2], wantAmounts[i])
		}
	}

	// 2. ExportXLSX must escape all formula injection strings while preserving negative numbers.
	var xlsxBuf bytes.Buffer
	if err := store.ExportXLSX(ctx, res.TableID, true, &xlsxBuf); err != nil {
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
	if len(xlsxRows) != 6 {
		t.Fatalf("expected 6 XLSX rows, got %d", len(xlsxRows))
	}
	for i := 0; i < 5; i++ {
		if xlsxRows[i+1][1] != wantPayloads[i] {
			t.Errorf("XLSX row %d payload = %q, want %q", i+1, xlsxRows[i+1][1], wantPayloads[i])
		}
		if xlsxRows[i+1][2] != wantAmounts[i] {
			t.Errorf("XLSX row %d amount = %q, want %q", i+1, xlsxRows[i+1][2], wantAmounts[i])
		}
	}
}
