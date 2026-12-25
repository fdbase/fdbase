package tables

import (
	"context"
	"strings"
	"testing"

	"github.com/google/uuid"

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
