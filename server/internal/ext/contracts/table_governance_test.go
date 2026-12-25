package contracts

import (
	"context"
	"testing"
	"time"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestTableGovernancePolicyHelpersAndCloneIsolation(t *testing.T) {
	var nilPolicy *TableGovernancePolicy
	if !nilPolicy.IsEmpty() {
		t.Fatal("nil TableGovernancePolicy should report IsEmpty() == true")
	}
	if nilPolicy.HasApprovalLock("fld_discount") {
		t.Fatal("nil TableGovernancePolicy should report HasApprovalLock == false")
	}
	if nilPolicy.Clone() != nil {
		t.Fatal("nil TableGovernancePolicy.Clone() should return nil")
	}

	emptyPolicy := &TableGovernancePolicy{SpaceID: "sp-1", TableSlug: "orders"}
	if !emptyPolicy.IsEmpty() {
		t.Fatal("policy without rules should report IsEmpty() == true")
	}

	pol := &TableGovernancePolicy{
		OrgID:             "org-1",
		SpaceID:           "sp-1",
		TableSlug:         "ft_orders",
		OntologyNamespace: "foreign_trade",
		ObjectTypeID:      "order",
		RowFilter:         "principal.role == 'admin' || object.fld_region in principal.attrs.regions",
		PropertyMasks: []extsdk.PropertyMaskDef{
			{Property: "fld_cost_price", AllowWhen: "principal.role == 'admin'"},
		},
		ApprovalLockFields: []string{"fld_unit_price"},
		ApprovalRules: []TableApprovalRule{
			{
				ActionID:            "request_special_discount",
				Fields:              []string{"fld_discount_pct"},
				RequireApprovalWhen: "params.fld_discount_pct > 0.10",
				ApproverRoles:       []string{"sales_director", "admin"},
			},
		},
		PolicyVersion: "v1",
		UpdatedAt:     time.Date(2026, 12, 25, 4, 0, 0, 0, time.UTC),
	}

	if pol.IsEmpty() {
		t.Fatal("populated policy should report IsEmpty() == false")
	}
	if !pol.HasApprovalLock("fld_unit_price") {
		t.Fatal("expected fld_unit_price locked via ApprovalLockFields")
	}
	if !pol.HasApprovalLock("fld_discount_pct") {
		t.Fatal("expected fld_discount_pct locked via ApprovalRules")
	}
	if pol.HasApprovalLock("fld_notes") {
		t.Fatal("unexpected approval lock for fld_notes")
	}

	// Table-wide approval rule (empty Fields slice) locks all fields.
	tableWide := &TableGovernancePolicy{
		ApprovalRules: []TableApprovalRule{{AlwaysRequire: true}},
	}
	if !tableWide.HasApprovalLock("fld_any") {
		t.Fatal("expected table-wide AlwaysRequire rule to lock any field")
	}

	// Clone must isolate slices from caller mutation.
	cloned := pol.Clone()
	cloned.ApprovalLockFields[0] = "mutated"
	cloned.ApprovalRules[0].Fields[0] = "mutated"
	cloned.ApprovalRules[0].ApproverRoles[0] = "mutated"
	cloned.PropertyMasks[0].Property = "mutated"

	if pol.ApprovalLockFields[0] != "fld_unit_price" ||
		pol.ApprovalRules[0].Fields[0] != "fld_discount_pct" ||
		pol.ApprovalRules[0].ApproverRoles[0] != "sales_director" ||
		pol.PropertyMasks[0].Property != "fld_cost_price" {
		t.Fatalf("Clone did not isolate backing slices: %+v", pol)
	}
}

func TestTableGovernanceProviderFunc(t *testing.T) {
	ctx := context.Background()

	var nilFn TableGovernanceProviderFunc
	if pol, err := nilFn.GetTableGovernancePolicy(ctx, "sp-1", "orders"); err != nil || pol != nil {
		t.Fatalf("nil TableGovernanceProviderFunc = (%+v, %v), want (nil, nil)", pol, err)
	}

	var provider TableGovernanceProvider = TableGovernanceProviderFunc(func(_ context.Context, spaceID, tableSlug string) (*TableGovernancePolicy, error) {
		return &TableGovernancePolicy{
			SpaceID:   spaceID,
			TableSlug: tableSlug,
			RowFilter: "principal.role == 'admin'",
		}, nil
	})
	pol, err := provider.GetTableGovernancePolicy(ctx, "sp-1", "ft_orders")
	if err != nil {
		t.Fatalf("GetTableGovernancePolicy: %v", err)
	}
	if pol == nil || pol.SpaceID != "sp-1" || pol.TableSlug != "ft_orders" || pol.RowFilter != "principal.role == 'admin'" {
		t.Fatalf("unexpected policy: %+v", pol)
	}
	if TokenIDTableGovernanceProvider == "" {
		t.Fatal("TokenIDTableGovernanceProvider must be non-empty")
	}
}
