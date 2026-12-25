package ontology

import (
	"context"
	"strings"
	"testing"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

type spyPhysicalTableBackend struct {
	storageInfo *TableStorageInfo
	lastReq     TableQueryRequest
	rows        []BackingRecord
}

func (s *spyPhysicalTableBackend) InspectTableStorage(_ context.Context, _, _ string) (*TableStorageInfo, error) {
	return s.storageInfo, nil
}

func (s *spyPhysicalTableBackend) QueryTableRows(_ context.Context, _, _ string, req TableQueryRequest) ([]BackingRecord, error) {
	s.lastReq = req
	return s.rows, nil
}

func (s *spyPhysicalTableBackend) QueryTablePage(_ context.Context, _, _ string, req TableQueryRequest) (*BackingQueryPage, error) {
	s.lastReq = req
	return &BackingQueryPage{Records: s.rows, Total: len(s.rows), Pushed: true}, nil
}

func (s *spyPhysicalTableBackend) GetTableRow(_ context.Context, _, _, _ string) (*BackingRecord, error) {
	return nil, ErrNotFound
}

func (s *spyPhysicalTableBackend) UpsertTableRow(_ context.Context, _, _ string, _ extsdk.Principal, _ string, _ map[string]any) (*BackingRecord, error) {
	return nil, ErrBackingUnavailable
}

func (s *spyPhysicalTableBackend) DeleteTableRow(_ context.Context, _, _, _ string, _ extsdk.Principal) error {
	return ErrBackingUnavailable
}

func TestCompileQueryPushdownWithStorage_Tier2PhysicalDialect(t *testing.T) {
	objDef := extsdk.ObjectTypeDef{
		ID:         "quote",
		PrimaryKey: "order",
		Backing:    extsdk.BackingSourceDef{Kind: extsdk.BackingKindNativeTable, TableSlug: "quotes"},
		Properties: []extsdk.PropertyDef{
			{Key: "order", Type: extsdk.PropTypeText},
			{Key: "amount", Type: extsdk.PropTypeCurrency},
			{Key: "tags", Type: extsdk.PropTypeMultiSelect},
			{Key: "overflow_note", Type: extsdk.PropTypeText},
		},
		Policies: &extsdk.ObjectPoliciesDef{
			RowFilter: "object.order == 'ORD-1' && object.amount <= 50000 && object.tags in principal.attrs.tags",
		},
	}
	principal := extsdk.Principal{
		UserID: "u-sales",
		Role:   "member",
		Attrs:  map[string]any{"tags": []string{"vip", "export"}},
	}
	st := &TableStorageInfo{
		StorageTier: "physical",
		ColumnMap: map[string]string{
			"order":         "f_order",
			"amount":        "amount_v2",
			"tags":          "tags",
			"overflow_note": "_extra",
		},
	}

	compiledOSP, filterSQL, filterArgs, pushed, remaining, alwaysEmpty, err := compileQueryPushdownWithStorage(
		objDef,
		principal,
		[]FilterClause{
			{Property: "amount", Op: "gte", Value: 1000},
			{Property: "tags", Op: "in", Value: []string{"vip"}},
			{Property: "order", Op: "contains", Value: "ORD"},
			{Property: "overflow_note", Op: "eq", Value: "memo"},
		},
		st,
	)
	if err != nil {
		t.Fatalf("compileQueryPushdownWithStorage(physical): %v", err)
	}
	if alwaysEmpty {
		t.Fatal("unexpected alwaysEmpty=true")
	}

	// OSP SQL MUST use DialectPhysical quoted columns & PG17 JSONB operators (zero `data->>`!).
	if strings.Contains(compiledOSP.SQL, "data->>") || strings.Contains(compiledOSP.SQL, "data->") {
		t.Fatalf("Tier-2 OSP leaked Tier-1 JSONB data column: %s", compiledOSP.SQL)
	}
	for _, want := range []string{
		`("f_order" = $1)`,
		`COALESCE(fdbase_jsonb_num("amount_v2"), fdbase_jsonb_num(("amount_v2")->'amount')) <= $2`,
		`("tags" ?| $3::text[])`,
	} {
		if !strings.Contains(compiledOSP.SQL, want) {
			t.Errorf("Tier-2 OSP SQL missing %q:\n  got: %s", want, compiledOSP.SQL)
		}
	}

	// Filter SQL MUST use Tier-2 physical columns and keep `_extra` overflow filter in remainingFilters.
	if strings.Contains(filterSQL, "data->>") {
		t.Fatalf("Tier-2 Filter SQL leaked Tier-1 JSONB data column: %s", filterSQL)
	}
	for _, want := range []string{
		`fdbase_jsonb_num("amount_v2")`,
		`("tags" ?| $2::text[])`,
		`STRPOS(LOWER(("f_order")::text), LOWER($3)) > 0`,
	} {
		if !strings.Contains(filterSQL, want) {
			t.Errorf("Tier-2 Filter SQL missing %q:\n  got: %s", want, filterSQL)
		}
	}
	if len(filterArgs) != 3 || len(pushed) != 3 || len(remaining) != 1 || remaining[0].Property != "overflow_note" {
		t.Fatalf("unexpected filter pushdown split: args=%v pushed=%v remaining=%v", filterArgs, pushed, remaining)
	}

	// Verify Service.inspectNativeTableStorage picks up NativeTableStorageInspector automatically.
	svc := NewService(ServiceConfig{})
	spy := &spyPhysicalTableBackend{storageInfo: st}
	svc.SetNativeTableBackend(spy)
	gotInfo := svc.inspectNativeTableStorage(context.Background(), "sp-1", objDef)
	if gotInfo == nil || gotInfo.StorageTier != "physical" || gotInfo.ColumnMap["order"] != "f_order" {
		t.Fatalf("inspectNativeTableStorage returned unexpected info: %+v", gotInfo)
	}
}
