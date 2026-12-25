package ontology

import (
	"context"
	"encoding/json"
	"fmt"
	"reflect"
	"sync"
	"testing"
	"time"

	"github.com/fdbase/fdbase/server/internal/platform/ha"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// --- In-memory HA invalidation bus for cross-replica cache tests ---

type fakeHABus struct {
	mu   sync.Mutex
	subs map[string][]ha.SignalHandler
}

func newFakeHABus() *fakeHABus {
	return &fakeHABus{subs: make(map[string][]ha.SignalHandler)}
}

func (b *fakeHABus) Publish(ctx context.Context, sig ha.ControlSignal) error {
	b.mu.Lock()
	handlers := append([]ha.SignalHandler(nil), b.subs[sig.Type]...)
	b.mu.Unlock()
	for _, h := range handlers {
		h(ctx, sig)
	}
	return nil
}

func (b *fakeHABus) Subscribe(eventType string, handler ha.SignalHandler) func() {
	b.mu.Lock()
	b.subs[eventType] = append(b.subs[eventType], handler)
	idx := len(b.subs[eventType]) - 1
	b.mu.Unlock()
	return func() {
		b.mu.Lock()
		if idx < len(b.subs[eventType]) {
			b.subs[eventType][idx] = func(context.Context, ha.ControlSignal) {}
		}
		b.mu.Unlock()
	}
}

func TestCompiledSchemaCache_LRU_ByteBudget_TTL_And_HA(t *testing.T) {
	now := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	cache := newCompiledSchemaCache(10*time.Second, 3, 12000)
	cache.now = func() time.Time { return now }

	makeEntry := func(sp, ns string, ver int, sum string, est int64) *CompiledOntology {
		return &CompiledOntology{
			SpaceID:        sp,
			Namespace:      ns,
			Version:        ver,
			Checksum:       sum,
			EstimatedBytes: est,
			Record:         &OntologyRecord{SpaceID: sp, Namespace: ns, Version: ver, Checksum: sum},
		}
	}

	// 1. Capacity LRU eviction (capacity=3, byteBudget=12000).
	cache.Put("sp1", "ns1", makeEntry("sp1", "ns1", 1, "c1", 3000))
	cache.Put("sp1", "ns2", makeEntry("sp1", "ns2", 1, "c2", 3000))
	cache.Put("sp1", "ns3", makeEntry("sp1", "ns3", 1, "c3", 3000))
	// Touch ns1 so ns2 becomes LRU.
	if got, ok := cache.Get("sp1", "ns1"); !ok || got.Checksum != "c1" {
		t.Fatalf("expected cache hit for ns1")
	}
	// Adding ns4 evicts ns2 (LRU).
	cache.Put("sp1", "ns4", makeEntry("sp1", "ns4", 1, "c4", 3000))
	if _, ok := cache.Get("sp1", "ns2"); ok {
		t.Fatalf("expected LRU ns2 to be evicted")
	}
	if _, ok := cache.Get("sp1", "ns1"); !ok {
		t.Fatalf("expected MRU ns1 to remain cached")
	}

	// 2. Byte-budget eviction: adding 9000-byte entry forces evictions until total <= 12000.
	cache.Put("sp2", "big", makeEntry("sp2", "big", 1, "cbig", 9000))
	entries, totalBytes := cache.stats()
	if totalBytes > 12000 {
		t.Fatalf("expected totalBytes <= 12000, got %d (entries=%d)", totalBytes, entries)
	}
	if _, ok := cache.Get("sp2", "big"); !ok {
		t.Fatalf("expected big entry cached within budget")
	}

	// Oversized entry (> maxBytes) is rejected without corrupting budget.
	cache.Put("sp2", "huge", makeEntry("sp2", "huge", 1, "chuge", 20000))
	if _, ok := cache.Get("sp2", "huge"); ok {
		t.Fatalf("expected oversized entry not to be cached")
	}

	// 3. TTL expiry.
	now = now.Add(11 * time.Second)
	if _, ok := cache.Get("sp2", "big"); ok {
		t.Fatalf("expected expired entry to miss after TTL")
	}

	// 4. Cross-replica HA invalidation & self-echo preservation.
	bus := newFakeHABus()
	nodeA := newCompiledSchemaCache(30*time.Second, 16, 1<<20)
	nodeB := newCompiledSchemaCache(30*time.Second, 16, 1<<20)
	unsubA := nodeA.AttachHABroadcaster(bus)
	unsubB := nodeB.AttachHABroadcaster(bus)
	defer unsubA()
	defer unsubB()

	nodeA.Put("sp1", "trade", makeEntry("sp1", "trade", 1, "v1sum", 4096))
	nodeB.Put("sp1", "trade", makeEntry("sp1", "trade", 1, "v1sum", 4096))

	// Node A writes v2 -> Node A retains v2 (self-echo ignored), Node B evicts stale v1!
	nodeA.PutAndBroadcast("sp1", "trade", makeEntry("sp1", "trade", 2, "v2sum", 4096))
	if got, ok := nodeA.Get("sp1", "trade"); !ok || got.Version != 2 || got.Checksum != "v2sum" {
		t.Fatalf("expected nodeA to keep fresh v2 on self-echo, got ok=%v %+v", ok, got)
	}
	if _, ok := nodeB.Get("sp1", "trade"); ok {
		t.Fatalf("expected nodeB stale v1 entry to be evicted via HA broadcast")
	}

	// Node A archives space -> Node B evicts all namespaces in sp1.
	nodeB.Put("sp1", "trade", makeEntry("sp1", "trade", 2, "v2sum", 4096))
	nodeB.Put("sp1", "hr", makeEntry("sp1", "hr", 1, "hr1", 4096))
	nodeA.InvalidateSpace("sp1")
	if _, ok := nodeB.Get("sp1", "trade"); ok {
		t.Fatalf("expected nodeB sp1:trade evicted on space invalidation")
	}
	if _, ok := nodeB.Get("sp1", "hr"); ok {
		t.Fatalf("expected nodeB sp1:hr evicted on space invalidation")
	}
}

func TestPrincipalFoldedOSP_ExactEquivalenceAndZeroAlloc(t *testing.T) {
	exprs := []string{
		"principal.role in ['owner', 'admin'] || object.fld_region in principal.attrs.regions",
		"object.fld_region == principal.attrs.primary_region && object.fld_amount >= 100",
		"object.fld_amount != 500 && !(object.fld_status in ['archived', 'deleted'])",
		"object.fld_status not in ['archived', 'deleted'] && object.fld_amount < 1000",
		"100 <= object.fld_amount && object.fld_amount <= 500",
		"object.fld_flag == true || object.fld_flag == false",
		"object.fld_owner == principal.user_id || principal.user_id in object.fld_editors",
		"object.fld_region == object.fld_backup_region",
		"object.fld_public",
		"object.fld_null == null || object.fld_null != null",
		"object.fld_nested.tier in ['gold', 'platinum']",
		"object.fld_code in [100, '200', true]",
		"object.fld_region in principal.attrs.string_not_slice", // substring bypass defense
		"object.fld_label > 'B' && object.fld_label <= 'M'",
	}

	principals := []extsdk.Principal{
		{UserID: "u-admin", Role: "admin", Attrs: map[string]any{"regions": []string{"EU"}}},
		{UserID: "u-eu", Role: "member", Attrs: map[string]any{
			"regions":          []string{"EU", "APAC"},
			"primary_region":   "EU",
			"string_not_slice": "EU",
		}},
		{UserID: "u-empty", Role: "member", Attrs: map[string]any{"regions": []string{}}},
		{UserID: "u-nil", Role: "viewer"},
	}

	objects := []map[string]any{
		{
			"fld_region":        "EU",
			"fld_backup_region": "EU",
			"fld_amount":        250.0,
			"fld_status":        "open",
			"fld_flag":          true,
			"fld_owner":         "u-eu",
			"fld_editors":       []string{"u-eu", "u-other"},
			"fld_public":        true,
			"fld_null":          nil,
			"fld_nested":        map[string]any{"tier": "gold"},
			"fld_code":          100,
			"fld_label":         "G",
		},
		{
			"fld_region":        "US",
			"fld_backup_region": "EU",
			"fld_amount":        "500", // string-to-number coercion test
			"fld_status":        "archived",
			"fld_flag":          "true", // string-to-bool coercion test
			"fld_owner":         "u-other",
			"fld_editors":       []any{"u-admin"},
			"fld_public":        false,
			"fld_null":          "present",
			"fld_nested":        map[string]any{"tier": "bronze"},
			"fld_code":          "200",
			"fld_label":         "A",
		},
		{
			"fld_region":        "",
			"fld_backup_region": "",
			"fld_amount":        map[string]any{"amount": 150.0}, // currency object coercion
			"fld_status":        "deleted",
			"fld_flag":          false,
			"fld_owner":         nil,
			"fld_editors":       "u-eu", // string, NOT slice
			"fld_public":        "not-a-bool",
			"fld_code":          true,
			"fld_label":         123, // non-string ordered compare
		},
		{},
	}

	for _, ex := range exprs {
		astNode, err := parsePolicyAST(ex)
		if err != nil {
			t.Fatalf("parsePolicyAST(%q): %v", ex, err)
		}
		for pi, p := range principals {
			pred := compilePolicyPred(astNode, p)
			for oi, obj := range objects {
				want, wantErr := EvalPolicyExpr(ex, p, obj)
				got, gotErr := pred.Eval(obj)
				if (wantErr != nil) != (gotErr != nil) {
					t.Fatalf("expr=%q p[%d] obj[%d]: err mismatch want=%v got=%v", ex, pi, oi, wantErr, gotErr)
				}
				if wantErr == nil && want != got {
					t.Fatalf("expr=%q p[%d] obj[%d]: result mismatch want=%v got=%v", ex, pi, oi, want, got)
				}
			}
		}
	}

	// Verify 0 allocs/op on hot defense-in-depth OSP evaluation!
	hotExpr := "principal.role in ['owner', 'admin'] || (object.fld_region in principal.attrs.regions && object.fld_amount >= 100)"
	hotAST, err := parsePolicyAST(hotExpr)
	if err != nil {
		t.Fatalf("parse hotExpr: %v", err)
	}
	hotPred := compilePolicyPred(hotAST, principals[1])
	hotObj := objects[0]
	allocs := testing.AllocsPerRun(1000, func() {
		ok, err := hotPred.Eval(hotObj)
		if err != nil || !ok {
			t.Fatalf("unexpected eval result: ok=%v err=%v", ok, err)
		}
	})
	if allocs != 0 {
		t.Fatalf("expected 0 allocs/op for principal-folded OSP, got %.2f", allocs)
	}
}

func TestCompiledPSPPlan_StaticAndDynamicEquivalence(t *testing.T) {
	objDef := extsdk.ObjectTypeDef{
		ID: "order",
		Policies: &extsdk.ObjectPoliciesDef{
			PropertyMasks: []extsdk.PropertyMaskDef{
				{Property: "cost", AllowWhen: "principal.role in ['owner', 'admin']"},
				{Property: "margin", AllowWhen: "principal.attrs.dept == 'finance'", MaskValue: "***"},
				// Dynamic mask referencing object.status (which another mask strips!) to verify original-props read order.
				{Property: "status", AllowWhen: "principal.role == 'owner'"},
				{Property: "internal_note", AllowWhen: "object.status == 'public'"},
				{Property: "broken_policy", AllowWhen: "invalid(((expr"},
			},
		},
	}
	cot := compileObjectType(objDef)

	principals := []extsdk.Principal{
		{UserID: "u1", Role: "owner", Attrs: map[string]any{"dept": "finance"}},
		{UserID: "u2", Role: "admin", Attrs: map[string]any{"dept": "sales"}},
		{UserID: "u3", Role: "member", Attrs: map[string]any{"dept": "sales"}},
	}
	rows := []map[string]any{
		{"id": "1", "cost": 100.0, "margin": "40%", "status": "public", "internal_note": "hi", "broken_policy": "secret"},
		{"id": "2", "cost": 200.0, "margin": "20%", "status": "private", "internal_note": "secret-note", "broken_policy": "secret"},
	}

	for _, p := range principals {
		plan := compilePSPPlan(cot, p)
		for _, row := range rows {
			wantMap, wantMasked := ApplyPSP(objDef, p, row)
			gotCopy, gotCopyMasked := plan.Apply(row, false)
			if !reflect.DeepEqual(wantMap, gotCopy) || !reflect.DeepEqual(wantMasked, gotCopyMasked) {
				t.Fatalf("PSP mismatch (ownProps=false) for role=%s row=%v:\nwant=%+v (%v)\ngot =%+v (%v)", p.Role, row["id"], wantMap, wantMasked, gotCopy, gotCopyMasked)
			}
			// Verify ownProps=true matches exactly when caller passes an owned map.
			owned := cloneMapShallow(row)
			gotOwned, gotOwnedMasked := plan.Apply(owned, true)
			if !reflect.DeepEqual(wantMap, gotOwned) || !reflect.DeepEqual(wantMasked, gotOwnedMasked) {
				t.Fatalf("PSP mismatch (ownProps=true) for role=%s row=%v:\nwant=%+v (%v)\ngot =%+v (%v)", p.Role, row["id"], wantMap, wantMasked, gotOwned, gotOwnedMasked)
			}
		}
	}
}

func TestCompiledAction_SingleEvalChainedProjected(t *testing.T) {
	actDef := extsdk.ActionTypeDef{
		ID: "reprice",
		Parameters: []extsdk.ActionParamDef{
			{Name: "order", Type: extsdk.ActionParamObjectRef, ObjectType: "order", Required: true},
			{Name: "delta", Type: extsdk.ActionParamNumber, Required: true},
		},
		Validations: []extsdk.ActionValidationDef{
			{Expr: "projected.order.amount > 0", Message: "amount must remain positive"},
			{Expr: "projected.order.total == projected.order.amount * 2", Message: "total synced"},
		},
		HITL: &extsdk.ActionHITLDef{
			RequireApprovalWhen: "projected.order.amount >= 500",
			ApproverRoles:       []string{"admin"},
		},
		Effects: []extsdk.ActionEffectDef{
			{
				Kind:   extsdk.EffectMutateObject,
				Target: "order",
				Patch:  map[string]any{"amount": "${target.order.amount + params.delta}"},
			},
			{
				Kind:   extsdk.EffectMutateObject,
				Target: "order",
				Patch:  map[string]any{"total": "${projected.order.amount * 2}"},
			},
		},
	}

	cat := compileActionType(actDef)
	principal := extsdk.Principal{UserID: "u1", Role: "member"}
	params := map[string]any{"order": "ord-1", "delta": 450.0}
	targets := map[string]map[string]any{"order": {"amount": 100.0, "total": 200.0}}

	projected, evalEnv, evalEffects := buildProjectedTargetsCompiled(cat, params, targets, principal)
	if projected["order"]["amount"] != 550.0 || projected["order"]["total"] != 1100.0 {
		t.Fatalf("unexpected projected target: %+v", projected["order"])
	}
	if !evalEffects[0].evaluated || evalEffects[0].patch["amount"] != 550.0 {
		t.Fatalf("expected effect 0 patch captured once, got %+v", evalEffects[0])
	}
	if !evalEffects[1].evaluated || evalEffects[1].patch["total"] != 1100.0 {
		t.Fatalf("expected effect 1 patch captured once, got %+v", evalEffects[1])
	}
	failures, err := evaluateActionValidationsCompiled(cat, evalEnv)
	if err != nil || len(failures) != 0 {
		t.Fatalf("expected validations pass, got failures=%+v err=%v", failures, err)
	}
	needHITL, roles, err := evaluateHITLGateCompiled(cat, evalEnv)
	if err != nil || !needHITL || len(roles) != 1 || roles[0] != "admin" {
		t.Fatalf("expected HITL triggered for admin, got need=%v roles=%v err=%v", needHITL, roles, err)
	}
}

func TestCanPushJoinInFilter_SkipsSynthesizedPrimaryKey(t *testing.T) {
	nativeCust := compileObjectType(extsdk.ObjectTypeDef{
		ID:         "customer",
		PrimaryKey: "customer_id",
		Backing:    extsdk.BackingSourceDef{Kind: extsdk.BackingKindNativeTable, TableSlug: "customers"},
		Properties: []extsdk.PropertyDef{
			{Key: "customer_id", Type: extsdk.PropTypeText},
			{Key: "code", Type: extsdk.PropTypeText},
		},
	})
	if canPushJoinInFilter(nativeCust, "customer_id") {
		t.Fatalf("must NOT push SQL JSONB filter for native_table PrimaryKey that may live only in BackingRecord.ID")
	}
	if !canPushJoinInFilter(nativeCust, "code") {
		t.Fatalf("expected non-PK text property 'code' to remain SQL-pushable")
	}

	extProjCust := compileObjectType(extsdk.ObjectTypeDef{
		ID:         "ext_customer",
		PrimaryKey: "source_pk",
		Backing:    extsdk.BackingSourceDef{Kind: extsdk.BackingKindExternalProjection, Connector: "erp", SourceTable: "customers"},
		Properties: []extsdk.PropertyDef{
			{Key: "source_pk", Type: extsdk.PropTypeText},
			{Key: "ext_id", Type: extsdk.PropTypeText},
		},
	})
	if !canPushJoinInFilter(extProjCust, "source_pk") {
		t.Fatalf("expected external_projection PrimaryKey 'source_pk' (mapped to p.source_pk) to remain SQL-pushable")
	}

	extProjCustomPK := compileObjectType(extsdk.ObjectTypeDef{
		ID:         "ext_order",
		PrimaryKey: "order_pk",
		Backing:    extsdk.BackingSourceDef{Kind: extsdk.BackingKindExternalProjection, Connector: "erp", SourceTable: "orders"},
		Properties: []extsdk.PropertyDef{
			{Key: "order_pk", Type: extsdk.PropTypeText},
		},
	})
	if canPushJoinInFilter(extProjCustomPK, "order_pk") {
		t.Fatalf("must NOT push SQL JSONB filter for external_projection custom PrimaryKey != source_pk")
	}
}

// --- Benchmarks proving Phase 0 speedups ---

func makeBenchRows(n int) []BackingRecord {
	rows := make([]BackingRecord, n)
	regions := []string{"EU", "US", "APAC", "LATAM"}
	for i := 0; i < n; i++ {
		rows[i] = BackingRecord{
			ID: fmt.Sprintf("ord-%05d", i),
			Properties: map[string]any{
				"fld_order_no":   fmt.Sprintf("SO-%05d", i),
				"fld_region":     regions[i%len(regions)],
				"fld_unit_price": 100.0 + float64(i%50),
				"fld_qty":        float64(1 + (i % 10)),
				"fld_discount":   0.1,
				"fld_cost":       42.5,
				"fld_margin":     "35%",
				"fld_secret":     "top-secret",
			},
		}
	}
	return rows
}

func BenchmarkOntologyFormula_1kRows_Uncompiled(b *testing.B) {
	rows := makeBenchRows(1000)
	exprStr := "fld_unit_price * fld_qty * (1 - fld_discount)"
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		for _, r := range rows {
			if _, err := evalSandboxedFormulaExpr(exprStr, r.Properties); err != nil {
				b.Fatal(err)
			}
		}
	}
}

func BenchmarkOntologyFormula_1kRows_AOTCompiled(b *testing.B) {
	rows := makeBenchRows(1000)
	prog, err := compileSandboxedFormulaExpr("fld_unit_price * fld_qty * (1 - fld_discount)")
	if err != nil {
		b.Fatal(err)
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		for _, r := range rows {
			if _, err := runCompiledExpr(prog, r.Properties); err != nil {
				b.Fatal(err)
			}
		}
	}
}

func BenchmarkOntologyOSP_1kRows_Uncompiled(b *testing.B) {
	rows := makeBenchRows(1000)
	exprStr := "principal.role in ['owner', 'admin'] || (object.fld_region in principal.attrs.regions && object.fld_unit_price >= 110)"
	p := extsdk.Principal{UserID: "u-sales", Role: "member", Attrs: map[string]any{"regions": []string{"EU", "APAC"}}}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		for _, r := range rows {
			if _, err := EvalPolicyExpr(exprStr, p, r.Properties); err != nil {
				b.Fatal(err)
			}
		}
	}
}

func BenchmarkOntologyOSP_1kRows_PrincipalFolded(b *testing.B) {
	rows := makeBenchRows(1000)
	astNode, err := parsePolicyAST("principal.role in ['owner', 'admin'] || (object.fld_region in principal.attrs.regions && object.fld_unit_price >= 110)")
	if err != nil {
		b.Fatal(err)
	}
	p := extsdk.Principal{UserID: "u-sales", Role: "member", Attrs: map[string]any{"regions": []string{"EU", "APAC"}}}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		pred := compilePolicyPred(astNode, p)
		for _, r := range rows {
			if _, err := pred.Eval(r.Properties); err != nil {
				b.Fatal(err)
			}
		}
	}
}

func BenchmarkOntologyPSP_1kRows_Uncompiled(b *testing.B) {
	rows := makeBenchRows(1000)
	objDef := extsdk.ObjectTypeDef{
		ID: "order",
		Policies: &extsdk.ObjectPoliciesDef{
			PropertyMasks: []extsdk.PropertyMaskDef{
				{Property: "fld_cost", AllowWhen: "principal.role in ['owner', 'admin']"},
				{Property: "fld_margin", AllowWhen: "principal.role == 'owner'", MaskValue: "***"},
				{Property: "fld_secret", AllowWhen: "principal.attrs.clearance == 'top'"},
			},
		},
	}
	p := extsdk.Principal{UserID: "u-sales", Role: "member"}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		for _, r := range rows {
			_, _ = ApplyPSP(objDef, p, r.Properties)
		}
	}
}

func BenchmarkOntologyPSP_1kRows_StaticPlanInPlace(b *testing.B) {
	baseRows := makeBenchRows(1000)
	objDef := extsdk.ObjectTypeDef{
		ID: "order",
		Policies: &extsdk.ObjectPoliciesDef{
			PropertyMasks: []extsdk.PropertyMaskDef{
				{Property: "fld_cost", AllowWhen: "principal.role in ['owner', 'admin']"},
				{Property: "fld_margin", AllowWhen: "principal.role == 'owner'", MaskValue: "***"},
				{Property: "fld_secret", AllowWhen: "principal.attrs.clearance == 'top'"},
			},
		},
	}
	cot := compileObjectType(objDef)
	p := extsdk.Principal{UserID: "u-sales", Role: "member"}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		plan := compilePSPPlan(cot, p)
		for _, r := range baseRows {
			// Measure static plan without redundant re-parsing (with ownProps=false for fair clone vs ownProps=true for pipeline).
			_, _ = plan.Apply(r.Properties, false)
		}
	}
}

func BenchmarkOntologyAction_Uncompiled_vs_AOTSingleEval(b *testing.B) {
	actDef := extsdk.ActionTypeDef{
		ID: "apply_discount",
		Parameters: []extsdk.ActionParamDef{
			{Name: "order", Type: extsdk.ActionParamObjectRef, ObjectType: "order", Required: true},
			{Name: "discount_pct", Type: extsdk.ActionParamPercent, Required: true},
		},
		Validations: []extsdk.ActionValidationDef{
			{Expr: "params.discount_pct >= 0 && params.discount_pct <= 50", Message: "valid range"},
			{Expr: "projected.order.net_price >= target.order.cost_price", Message: "preserve margin"},
		},
		HITL: &extsdk.ActionHITLDef{
			RequireApprovalWhen: "params.discount_pct > 15",
			ApproverRoles:       []string{"admin"},
		},
		Effects: []extsdk.ActionEffectDef{
			{
				Kind:   extsdk.EffectMutateObject,
				Target: "order",
				Patch: map[string]any{
					"discount_pct": "params.discount_pct",
					"net_price":    "${target.order.list_price * (1 - params.discount_pct / 100)}",
					"updated_by":   "principal.user_id",
				},
			},
		},
	}
	cat := compileActionType(actDef)
	principal := extsdk.Principal{UserID: "u-sales", Role: "member"}
	params := map[string]any{"order": "ord-1", "discount_pct": 10.0}
	targets := map[string]map[string]any{
		"order": {"list_price": 1000.0, "cost_price": 500.0, "discount_pct": 0.0, "net_price": 1000.0},
	}

	b.Run("Uncompiled_3xPatchEval", func(b *testing.B) {
		b.ReportAllocs()
		for i := 0; i < b.N; i++ {
			proj := map[string]map[string]any{"order": cloneMapShallow(targets["order"])}
			env := buildActionEvalEnv(params, targets, proj, principal)
			// Simulate legacy 3x eval: projected + stagingDiff + commit
			p1 := evalPatchMap(actDef.Effects[0].Patch, env)
			for k, v := range p1 {
				proj["order"][k] = v
			}
			for _, v := range actDef.Validations {
				if _, err := evalActionExpr(v.Expr, env); err != nil {
					b.Fatal(err)
				}
			}
			_ = evalPatchMap(actDef.Effects[0].Patch, env)
			if _, err := evalActionExpr(actDef.HITL.RequireApprovalWhen, env); err != nil {
				b.Fatal(err)
			}
			_ = evalPatchMap(actDef.Effects[0].Patch, env)
		}
	})

	b.Run("AOT_SingleEval", func(b *testing.B) {
		b.ReportAllocs()
		for i := 0; i < b.N; i++ {
			_, env, evalEffs := buildProjectedTargetsCompiled(cat, params, targets, principal)
			if _, err := evaluateActionValidationsCompiled(cat, env); err != nil {
				b.Fatal(err)
			}
			_ = evalEffs[0].patch
			if _, _, err := evaluateHITLGateCompiled(cat, env); err != nil {
				b.Fatal(err)
			}
			_ = evalEffs[0].patch
		}
	})
}

func BenchmarkOntologySchema_Hydrate_vs_LRUCacheHit(b *testing.B) {
	schema := &extsdk.OntologySchema{
		SchemaVersion: extsdk.OntologySchemaVersionV1,
		Namespace:     "trade",
		ObjectTypes:   make([]extsdk.ObjectTypeDef, 10),
		LinkTypes:     make([]extsdk.LinkTypeDef, 5),
	}
	for i := 0; i < 10; i++ {
		schema.ObjectTypes[i] = extsdk.ObjectTypeDef{
			ID:         fmt.Sprintf("obj_%d", i),
			PrimaryKey: "id",
			Backing:    extsdk.BackingSourceDef{Kind: extsdk.BackingKindNativeTable, TableSlug: fmt.Sprintf("tbl_%d", i)},
			Properties: []extsdk.PropertyDef{
				{Key: "id", Type: extsdk.PropTypeText},
				{Key: "region", Type: extsdk.PropTypeText},
				{Key: "price", Type: extsdk.PropTypeNumber},
				{Key: "qty", Type: extsdk.PropTypeNumber},
				{Key: "total", Type: extsdk.PropTypeFormula, Expr: "price * qty"},
			},
			Policies: &extsdk.ObjectPoliciesDef{
				RowFilter: "principal.role == 'admin' || object.region in principal.attrs.regions",
			},
		}
	}
	for i := 0; i < 5; i++ {
		schema.LinkTypes[i] = extsdk.LinkTypeDef{
			ID:          fmt.Sprintf("link_%d", i),
			From:        fmt.Sprintf("obj_%d", i),
			To:          fmt.Sprintf("obj_%d", i+1),
			Cardinality: extsdk.CardinalityOneToMany,
			Storage:     extsdk.LinkStorageLinkTable,
		}
	}
	raw, _ := json.Marshal(schema)
	rec := OntologyRecord{SpaceID: "sp-1", Namespace: "trade", Version: 1, Checksum: "abc"}

	b.Run("HydrateFromJSON", func(b *testing.B) {
		b.ReportAllocs()
		for i := 0; i < b.N; i++ {
			if _, err := hydrateOntologyRecord(rec, raw, []byte("{}"), raw, "u1"); err != nil {
				b.Fatal(err)
			}
		}
	})

	cache := newCompiledSchemaCache(DefaultSchemaCacheTTL, DefaultSchemaCacheCapacity, DefaultSchemaCacheMaxBytes)
	hydrated, _ := hydrateOntologyRecord(rec, raw, []byte("{}"), raw, "u1")
	cache.Put("sp-1", "trade", CompileOntologyRecord(hydrated, int64(len(raw)*2)))

	b.Run("LRUCacheHit", func(b *testing.B) {
		b.ReportAllocs()
		for i := 0; i < b.N; i++ {
			if _, ok := cache.Get("sp-1", "trade"); !ok {
				b.Fatal("expected cache hit")
			}
		}
	})
}
