package ontology

import (
	"context"
	"strings"
	"testing"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

type spyVFSBacking struct {
	rows []BackingRecord
}

func (s *spyVFSBacking) ListAssets(_ context.Context, _, _, _ string) ([]BackingRecord, error) {
	return s.rows, nil
}

func (s *spyVFSBacking) GetAsset(_ context.Context, _, _, id string) (*BackingRecord, error) {
	for _, r := range s.rows {
		if r.ID == id {
			cp := r
			return &cp, nil
		}
	}
	return nil, ErrNotFound
}

func TestCompileOSPSQL_ScalarInObjectArrayAndPrimaryKeyMapping(t *testing.T) {
	props := map[string]extsdk.PropertyDef{
		"order_id":  {Key: "order_id", Type: extsdk.PropTypeText},
		"acl_users": {Key: "acl_users", Type: extsdk.PropTypeMultiSelect},
		"region":    {Key: "region", Type: extsdk.PropTypeSingleSelect},
	}
	p := extsdk.Principal{UserID: "u-100", Role: "member"}

	// 1. principal.user_id in object.acl_users compiles cleanly to GIN containment on native_table.
	res, err := CompileOSPSQL("principal.user_id in object.acl_users", p, props, "data", 1)
	if err != nil {
		t.Fatalf("CompileOSPSQL(principal.user_id in object.acl_users): %v", err)
	}
	if res.SQL != `(data @> $1::jsonb)` || len(res.Args) != 1 || res.Args[0] != `{"acl_users":["u-100"]}` {
		t.Fatalf("unexpected array membership SQL: %+v", res)
	}

	// 2. PrimaryKey UUID filter compiles with `id = $1::uuid AND NOT (data ? 'order_id')` fallback
	// so records whose PrimaryKey only exists in table_records.id are never falsely dropped!
	objDef := extsdk.ObjectTypeDef{
		ID:         "Order",
		PrimaryKey: "order_id",
		Backing:    extsdk.BackingSourceDef{Kind: extsdk.BackingKindNativeTable, TableSlug: "orders"},
		Properties: []extsdk.PropertyDef{
			{Key: "order_id", Type: extsdk.PropTypeText},
			{Key: "region", Type: extsdk.PropTypeSingleSelect},
		},
	}
	rowUUID := "550e8400-e29b-41d4-a716-446655440000"
	filterSQL, filterArgs, pushed, remaining, alwaysFalse, err := CompileFiltersSQL(
		[]FilterClause{{Property: "order_id", Op: "eq", Value: rowUUID}},
		objDef, "data", 1,
	)
	if err != nil || alwaysFalse || len(remaining) != 0 || len(pushed) != 1 {
		t.Fatalf("CompileFiltersSQL PrimaryKey UUID failed: sql=%q args=%v pushed=%d rem=%d err=%v", filterSQL, filterArgs, len(pushed), len(remaining), err)
	}
	if !strings.Contains(filterSQL, "id = $1::uuid AND NOT (data ? 'order_id')") {
		t.Fatalf("expected PrimaryKey UUID fallback to table_records.id, got: %s", filterSQL)
	}

	// 3. Non-SQL VFS backing with nested object path OSP evaluates safely in memory without ErrPolicyViolation!
	cot := compileObjectType(extsdk.ObjectTypeDef{
		ID:         "Doc",
		PrimaryKey: "path",
		Backing:    extsdk.BackingSourceDef{Kind: extsdk.BackingKindVFSAsset, PathGlob: "docs/*.md"},
		Properties: []extsdk.PropertyDef{
			{Key: "path", Type: extsdk.PropTypeText},
			{Key: "acl", Type: extsdk.PropTypeMultiSelect},
		},
		Policies: &extsdk.ObjectPoliciesDef{
			RowFilter: "principal.user_id in object.acl",
		},
	})
	compiledOSP, _, _, _, _, alwaysEmpty, err := compileQueryPushdownCompiled(cot, p, nil, nil)
	if err != nil || alwaysEmpty || !compiledOSP.DegradedInMemory {
		t.Fatalf("expected non-SQL VFS backing to degrade OSP cleanly to in-memory, got compiled=%+v empty=%v err=%v", compiledOSP, alwaysEmpty, err)
	}
}
