package ontology

import (
	"strings"
	"testing"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestCompileOSPSQL_ParameterizedAndConstantFolding(t *testing.T) {
	allowedProps := map[string]extsdk.PropertyDef{
		"fld_region": {Key: "fld_region", Type: extsdk.PropTypeText},
		"fld_owner":  {Key: "fld_owner", Type: extsdk.PropTypeText},
		"fld_amount": {Key: "fld_amount", Type: extsdk.PropTypeCurrency},
	}
	expr := "principal.role in ['owner', 'admin'] || object.fld_region in principal.attrs.regions"

	// 1. Admin short-circuits to TRUE with zero args.
	admin := extsdk.Principal{UserID: "u-admin", Role: "admin"}
	compiled, err := CompileOSPSQL(expr, admin, allowedProps, "data", 1)
	if err != nil {
		t.Fatalf("CompileOSPSQL(admin): %v", err)
	}
	if !compiled.AlwaysTrue || compiled.SQL != "TRUE" || len(compiled.Args) != 0 {
		t.Fatalf("expected admin AlwaysTrue with 0 args, got %+v", compiled)
	}

	// 2. Scoped sales rep gets strictly parameterized GIN containment on native_table `data`.
	salesEU := extsdk.Principal{
		UserID: "u-sales",
		Role:   "member",
		Attrs:  map[string]any{"regions": []string{"EU", "APAC"}},
	}
	compiled, err = CompileOSPSQL(expr, salesEU, allowedProps, "data", 2)
	if err != nil {
		t.Fatalf("CompileOSPSQL(salesEU): %v", err)
	}
	if compiled.AlwaysTrue || compiled.AlwaysFalse {
		t.Fatalf("expected parameterized filter for salesEU, got %+v", compiled)
	}
	if compiled.SQL != "(data @> $2::jsonb OR data @> $3::jsonb)" {
		t.Fatalf("unexpected compiled SQL: %s", compiled.SQL)
	}
	if len(compiled.Args) != 2 {
		t.Fatalf("expected 2 args, got %d (%+v)", len(compiled.Args), compiled.Args)
	}

	// 3. Member with empty/missing regions fails closed -> AlwaysFalse!
	salesNone := extsdk.Principal{UserID: "u-none", Role: "member"}
	compiled, err = CompileOSPSQL(expr, salesNone, allowedProps, "data", 1)
	if err != nil {
		t.Fatalf("CompileOSPSQL(salesNone): %v", err)
	}
	if !compiled.AlwaysFalse || compiled.SQL != "FALSE" {
		t.Fatalf("expected AlwaysFalse when principal.attrs.regions missing, got %+v", compiled)
	}

	// 4. SQL injection attempt inside principal.attrs MUST stay strictly in bound Args, never in SQL text!
	injPrincipal := extsdk.Principal{
		UserID: "u-inj",
		Role:   "member",
		Attrs:  map[string]any{"regions": []string{"EU' OR '1'='1'; DROP TABLE spaces;--"}},
	}
	compiled, err = CompileOSPSQL(expr, injPrincipal, allowedProps, "data", 1)
	if err != nil {
		t.Fatalf("CompileOSPSQL(injPrincipal): %v", err)
	}
	if strings.Contains(compiled.SQL, "DROP TABLE") || strings.Contains(compiled.SQL, "1'='1") {
		t.Fatalf("SECURITY FAILURE: principal attr leaked into raw SQL: %s", compiled.SQL)
	}
	if len(compiled.Args) != 1 {
		t.Fatalf("expected injected string isolated in $1 arg, got %+v", compiled.Args)
	}
}

func TestCompileOSPSQL_RejectsInjectionAndUnknownProps(t *testing.T) {
	allowedProps := map[string]extsdk.PropertyDef{
		"fld_region": {Key: "fld_region", Type: extsdk.PropTypeText},
	}
	p := extsdk.Principal{UserID: "u1", Role: "member"}

	badExprs := []string{
		"object.fld_region == 'EU'; DROP TABLE users--",
		"object.unknown_col == 'EU'",
		"eval('true')",
		"principal.foo\n()",
		"object.fld_region == 'EU' /* comment */",
		"1 == 1", // disallowed bare literal comparison? wait: valid boolean, test SQL injection cases below:
	}
	for _, bad := range badExprs[:5] {
		if _, err := CompileOSPSQL(bad, p, allowedProps, "data", 1); err == nil {
			t.Errorf("expected CompileOSPSQL to reject %q, but it succeeded", bad)
		}
	}

	if _, err := CompileOSPSQL("object.fld_region == 'EU'", p, allowedProps, "data; DROP TABLE spaces--", 1); err == nil {
		t.Fatalf("expected unsafe jsonbCol to be rejected")
	}
}

func TestApplyPSP_DeterministicMaskingAndIsolation(t *testing.T) {
	objDef := extsdk.ObjectTypeDef{
		ID: "sales_order",
		Policies: &extsdk.ObjectPoliciesDef{
			PropertyMasks: []extsdk.PropertyMaskDef{
				{
					Property:  "fld_cost_price",
					AllowWhen: "principal.role in ['owner', 'admin'] || principal.attrs.department == 'finance'",
				},
				{
					Property:  "fld_margin_secret",
					AllowWhen: "principal.role == 'owner'",
					MaskValue: "***REDACTED***",
				},
			},
		},
	}
	orig := map[string]any{
		"fld_order_no":      "SO-1001",
		"fld_cost_price":    4200.50,
		"fld_margin_secret": "38%",
	}

	// Non-finance sales rep: fld_cost_price stripped completely, fld_margin_secret redacted.
	sales := extsdk.Principal{UserID: "u-sales", Role: "member", Attrs: map[string]any{"department": "sales"}}
	masked, maskedKeys := ApplyPSP(objDef, sales, orig)
	if _, exists := masked["fld_cost_price"]; exists {
		t.Fatalf("SECURITY FAILURE: fld_cost_price leaked to sales member: %+v", masked)
	}
	if masked["fld_margin_secret"] != "***REDACTED***" {
		t.Fatalf("expected fld_margin_secret redacted, got %v", masked["fld_margin_secret"])
	}
	if len(maskedKeys) != 2 {
		t.Fatalf("expected 2 masked keys, got %v", maskedKeys)
	}
	// Original map must not be mutated.
	if orig["fld_cost_price"] != 4200.50 {
		t.Fatalf("ApplyPSP mutated caller's input map")
	}

	// Finance member: sees fld_cost_price, still redacted on fld_margin_secret.
	finance := extsdk.Principal{UserID: "u-fin", Role: "member", Attrs: map[string]any{"department": "finance"}}
	finOut, finMasked := ApplyPSP(objDef, finance, orig)
	if finOut["fld_cost_price"] != 4200.50 {
		t.Fatalf("expected finance member to see fld_cost_price, got %+v", finOut)
	}
	if finOut["fld_margin_secret"] != "***REDACTED***" || len(finMasked) != 1 {
		t.Fatalf("expected only fld_margin_secret masked for finance, got %+v (%v)", finOut, finMasked)
	}
}

func TestMergeOntologyWithOverlay_PreservesTenantCustomizationsAcrossUpgrades(t *testing.T) {
	baseV1 := &extsdk.OntologySchema{
		SchemaVersion: extsdk.OntologySchemaVersionV1,
		Namespace:     "trade",
		ObjectTypes: []extsdk.ObjectTypeDef{
			{
				ID:         "sales_order",
				Backing:    extsdk.BackingSourceDef{Kind: extsdk.BackingKindNativeTable, TableSlug: "sales_orders"},
				PrimaryKey: "fld_order_no",
				Properties: []extsdk.PropertyDef{
					{Key: "fld_order_no", Type: extsdk.PropTypeText, Required: true},
					{Key: "fld_discount", Type: extsdk.PropTypePercent},
				},
			},
		},
		ActionTypes: []extsdk.ActionTypeDef{
			{
				ID: "apply_discount",
				Parameters: []extsdk.ActionParamDef{
					{Name: "order_id", Type: extsdk.ActionParamObjectRef, ObjectType: "sales_order", Required: true},
					{Name: "discount_pct", Type: extsdk.ActionParamPercent, Required: true},
				},
				HITL: &extsdk.ActionHITLDef{
					RequireApprovalWhen: "params.discount_pct > 10",
					ApproverRoles:       []string{"admin"},
				},
				Effects: []extsdk.ActionEffectDef{
					{Kind: extsdk.EffectMutateObject, Target: "order_id", Patch: map[string]any{"fld_discount": "params.discount_pct"}},
				},
			},
		},
	}

	tenantOverlay := map[string]any{
		"objectTypes": []any{
			map[string]any{
				"id": "sales_order",
				"properties": []any{
					map[string]any{"key": "fld_tenant_priority", "type": "text"},
				},
			},
		},
		"actionTypes": []any{
			map[string]any{
				"id": "apply_discount",
				"hitl": map[string]any{
					"requireApprovalWhen": "params.discount_pct > 5",
				},
			},
		},
	}

	// Upgrade base to v2 adding fld_currency.
	baseV2 := *baseV1
	baseV2.ObjectTypes = []extsdk.ObjectTypeDef{
		{
			ID:         "sales_order",
			Backing:    extsdk.BackingSourceDef{Kind: extsdk.BackingKindNativeTable, TableSlug: "sales_orders"},
			PrimaryKey: "fld_order_no",
			Properties: []extsdk.PropertyDef{
				{Key: "fld_order_no", Type: extsdk.PropTypeText, Required: true},
				{Key: "fld_discount", Type: extsdk.PropTypePercent},
				{Key: "fld_currency", Type: extsdk.PropTypeText},
			},
		},
	}

	eff, overridden, err := MergeOntologyWithOverlay(&baseV2, tenantOverlay)
	if err != nil {
		t.Fatalf("MergeOntologyWithOverlay: %v", err)
	}
	if len(overridden) == 0 {
		t.Fatalf("expected non-empty overridden keys")
	}
	props := map[string]bool{}
	for _, p := range eff.ObjectTypes[0].Properties {
		props[p.Key] = true
	}
	if !props["fld_currency"] || !props["fld_tenant_priority"] {
		t.Fatalf("expected both base v2 fld_currency and tenant fld_tenant_priority preserved, got %+v", props)
	}
	if eff.ActionTypes[0].HITL.RequireApprovalWhen != "params.discount_pct > 5" {
		t.Fatalf("expected tenant HITL threshold preserved, got %q", eff.ActionTypes[0].HITL.RequireApprovalWhen)
	}

	// Negative security check: tenant overlay MUST NOT disable mandatory base HITL AlwaysRequire.
	baseMandatory := *baseV1
	baseMandatory.ActionTypes = []extsdk.ActionTypeDef{
		{
			ID: "apply_discount",
			Parameters: []extsdk.ActionParamDef{
				{Name: "order_id", Type: extsdk.ActionParamObjectRef, ObjectType: "sales_order", Required: true},
				{Name: "discount_pct", Type: extsdk.ActionParamPercent, Required: true},
			},
			HITL: &extsdk.ActionHITLDef{AlwaysRequire: true, ApproverRoles: []string{"owner"}},
			Effects: []extsdk.ActionEffectDef{
				{Kind: extsdk.EffectMutateObject, Target: "order_id", Patch: map[string]any{"fld_discount": "params.discount_pct"}},
			},
		},
	}
	if _, _, err := MergeOntologyWithOverlay(&baseMandatory, map[string]any{
		"actionTypes": []any{
			map[string]any{"id": "apply_discount", "hitl": map[string]any{"alwaysRequire": false}},
		},
	}); err == nil {
		t.Fatalf("SECURITY FAILURE: tenant overlay weakened mandatory base HITL alwaysRequire")
	}
}

func TestPolicyValueIn_RejectsStringSubstringBypass(t *testing.T) {
	p := extsdk.Principal{
		UserID: "u1",
		Role:   "member",
		Attrs:  map[string]any{"regions": "EU"}, // string, NOT a slice!
	}
	ok, err := EvalPolicyExpr("object.fld_region in principal.attrs.regions", p, map[string]any{"fld_region": ""})
	if err != nil {
		t.Fatalf("EvalPolicyExpr: %v", err)
	}
	if ok {
		t.Fatalf("SECURITY FAILURE: empty string matched string haystack via substring bypass")
	}
	ok, err = EvalPolicyExpr("object.fld_region in principal.attrs.regions", p, map[string]any{"fld_region": "E"})
	if err != nil || ok {
		t.Fatalf("SECURITY FAILURE: single char matched string haystack: ok=%v err=%v", ok, err)
	}
}

func TestMergeOntologyWithOverlay_ForbidsWeakeningBasePoliciesAndValidations(t *testing.T) {
	base := &extsdk.OntologySchema{
		SchemaVersion: extsdk.OntologySchemaVersionV1,
		Namespace:     "trade",
		ObjectTypes: []extsdk.ObjectTypeDef{
			{
				ID:         "sales_order",
				Backing:    extsdk.BackingSourceDef{Kind: extsdk.BackingKindNativeTable, TableSlug: "sales_orders"},
				PrimaryKey: "fld_id",
				Properties: []extsdk.PropertyDef{
					{Key: "fld_id", Type: extsdk.PropTypeText, Required: true},
					{Key: "fld_region", Type: extsdk.PropTypeText},
					{Key: "fld_cost", Type: extsdk.PropTypeCurrency, Sensitivity: extsdk.SensitivityConfidential},
				},
				Policies: &extsdk.ObjectPoliciesDef{
					RowFilter: "principal.role == 'admin' || object.fld_region in principal.attrs.regions",
					PropertyMasks: []extsdk.PropertyMaskDef{
						{Property: "fld_cost", AllowWhen: "principal.role == 'admin'"},
					},
				},
			},
		},
		ActionTypes: []extsdk.ActionTypeDef{
			{
				ID: "discount",
				Parameters: []extsdk.ActionParamDef{
					{Name: "order_id", Type: extsdk.ActionParamObjectRef, ObjectType: "sales_order", Required: true},
				},
				Validations: []extsdk.ActionValidationDef{
					{Expr: "target.order_id.fld_region != 'BLOCKED'", Message: "Blocked region"},
				},
				Effects: []extsdk.ActionEffectDef{
					{Kind: extsdk.EffectMutateObject, Target: "order_id", Patch: map[string]any{"fld_region": "EU"}},
				},
			},
		},
	}

	// 1. Weakening rowFilter to "true" MUST fail.
	if _, _, err := MergeOntologyWithOverlay(base, map[string]any{
		"objectTypes": []any{map[string]any{"id": "sales_order", "policies": map[string]any{"rowFilter": "true"}}},
	}); err == nil {
		t.Errorf("expected error when tenant overlay weakens rowFilter to true")
	}

	// 2. Weakening propertyMask allowWhen to "true" MUST fail.
	if _, _, err := MergeOntologyWithOverlay(base, map[string]any{
		"objectTypes": []any{map[string]any{"id": "sales_order", "policies": map[string]any{
			"propertyMasks": []any{map[string]any{"property": "fld_cost", "allowWhen": "true"}},
		}}},
	}); err == nil {
		t.Errorf("expected error when tenant overlay weakens propertyMask allowWhen to true")
	}

	// 3. Downgrading property sensitivity confidential -> public MUST fail.
	if _, _, err := MergeOntologyWithOverlay(base, map[string]any{
		"objectTypes": []any{map[string]any{"id": "sales_order", "properties": []any{
			map[string]any{"key": "fld_cost", "sensitivity": "public"},
		}}},
	}); err == nil {
		t.Errorf("expected error when tenant overlay downgrades sensitivity confidential -> public")
	}

	// 4. Dropping base ActionType validation MUST fail.
	if _, _, err := MergeOntologyWithOverlay(base, map[string]any{
		"actionTypes": []any{map[string]any{"id": "discount", "validations": []any{}}},
	}); err == nil {
		t.Errorf("expected error when tenant overlay drops base ActionType validations")
	}

	// 5. Operator-precedence bypass `(<base>) && false || true` MUST fail!
	bypass := "(" + base.ObjectTypes[0].Policies.RowFilter + ") && false || true"
	if _, _, err := MergeOntologyWithOverlay(base, map[string]any{
		"objectTypes": []any{map[string]any{"id": "sales_order", "policies": map[string]any{"rowFilter": bypass}}},
	}); err == nil {
		t.Errorf("SECURITY FAILURE: precedence bypass %q was accepted as policy tightening", bypass)
	}

	// 6. Conjunctive tightening of base rowFilter MUST succeed.
	tightened := "(" + base.ObjectTypes[0].Policies.RowFilter + ") && (object.fld_region != 'RESTRICTED')"
	if _, _, err := MergeOntologyWithOverlay(base, map[string]any{
		"objectTypes": []any{map[string]any{"id": "sales_order", "policies": map[string]any{"rowFilter": tightened}}},
	}); err != nil {
		t.Errorf("expected conjunctive rowFilter tightening to succeed, got: %v", err)
	}
}
