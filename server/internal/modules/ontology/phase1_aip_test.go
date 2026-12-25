package ontology_test

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/modules/ontology"
	"github.com/fdbase/fdbase/server/internal/testkernel"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestPhase1_ScenarioOverlay_ZeroMutations_ChainedActions_HITL_And_MCP(t *testing.T) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)

	tbl := newMemNativeTableBackend()
	tbl.seed("deals", ontology.BackingRecord{
		ID: "deal-1",
		Properties: map[string]any{
			"deal_id":      "deal-1",
			"region":       "EU",
			"list_price":   1000.0,
			"discount_pct": 0.0,
			"cost_price":   600.0,
			"status":       "draft",
		},
	})

	sp := tk.CreateSpace(t, "scen-"+uuid.NewString()[:6], "Scenario Space")
	plug := ontology.NewPlugin(ontology.PluginConfig{
		Pool:         tk.Pool,
		DirectPool:   tk.Pool,
		EventBus:     tk.EventBus,
		NativeTables: tbl,
		Spaces: &stubSpaceResolver{
			slugByID: map[string]string{sp.ID: sp.Slug},
			idBySlug: map[string]string{sp.Slug: sp.ID},
		},
	})
	tk.MountPlugin(t, plug)
	svc := plug.Service()

	schema := &extsdk.OntologySchema{
		SchemaVersion: extsdk.OntologySchemaVersionV1,
		Namespace:     "sales_sim",
		ObjectTypes: []extsdk.ObjectTypeDef{
			{
				ID:            "deal",
				PrimaryKey:    "deal_id",
				TitleProperty: "deal_id",
				Backing:       extsdk.BackingSourceDef{Kind: extsdk.BackingKindNativeTable, TableSlug: "deals"},
				Properties: []extsdk.PropertyDef{
					{Key: "deal_id", Type: extsdk.PropTypeText},
					{Key: "region", Type: extsdk.PropTypeText},
					{Key: "list_price", Type: extsdk.PropTypeNumber},
					{Key: "discount_pct", Type: extsdk.PropTypePercent},
					{Key: "net_price", Type: extsdk.PropTypeFormula, Expr: "list_price * (1 - discount_pct / 100.0)"},
					{Key: "cost_price", Type: extsdk.PropTypeCurrency, Sensitivity: extsdk.SensitivityRestricted},
					{Key: "status", Type: extsdk.PropTypeSingleSelect},
				},
				Policies: &extsdk.ObjectPoliciesDef{
					RowFilter: "principal.role in ['owner', 'admin'] || object.region in principal.attrs.regions",
					PropertyMasks: []extsdk.PropertyMaskDef{
						{Property: "cost_price", AllowWhen: "principal.role in ['owner', 'admin']"},
					},
				},
			},
		},
		ActionTypes: []extsdk.ActionTypeDef{
			{
				ID:        "add_discount",
				RiskLevel: extsdk.RiskL2,
				Parameters: []extsdk.ActionParamDef{
					{Name: "deal", Type: extsdk.ActionParamObjectRef, ObjectType: "deal", Required: true},
					{Name: "delta_pct", Type: extsdk.ActionParamPercent, Required: true},
				},
				Validations: []extsdk.ActionValidationDef{
					{Expr: "projected.deal.discount_pct <= 25", Message: "Cumulative discount cannot exceed 25%"},
				},
				HITL: &extsdk.ActionHITLDef{
					RequireApprovalWhen: "projected.deal.discount_pct > 10",
					ApproverRoles:       []string{"admin"},
				},
				Effects: []extsdk.ActionEffectDef{
					{
						Kind:   extsdk.EffectMutateObject,
						Target: "deal",
						Patch: map[string]any{
							"discount_pct": "${target.deal.discount_pct + params.delta_pct}",
						},
					},
				},
			},
			{
				ID:        "submit_deal",
				RiskLevel: extsdk.RiskL1,
				Parameters: []extsdk.ActionParamDef{
					{Name: "deal", Type: extsdk.ActionParamObjectRef, ObjectType: "deal", Required: true},
				},
				Validations: []extsdk.ActionValidationDef{
					{Expr: "target.deal.net_price >= 800", Message: "Net price below floor 800"},
				},
				Effects: []extsdk.ActionEffectDef{
					{
						Kind:   extsdk.EffectMutateObject,
						Target: "deal",
						Patch:  map[string]any{"status": "submitted"},
					},
				},
			},
		},
	}

	if _, _, err := svc.UpsertSchema(ctx, tk.Org.ID, sp.ID, sp.Slug, tk.Owner.User.ID, schema); err != nil {
		t.Fatalf("UpsertSchema: %v", err)
	}

	member := extsdk.Principal{
		OrgID:  tk.Org.ID,
		UserID: "u-sales-eu",
		Role:   "member",
		Attrs:  map[string]any{"regions": []string{"EU"}},
	}

	// 1. Chain 3 steps in-memory: +5% discount -> +10% discount (cumulative 15% triggers HITL!) -> submit_deal (sees net_price=850 >= 800!).
	simRes, err := svc.SimulateScenario(ctx, sp.ID, sp.Slug, member, ontology.ScenarioSimulateInput{
		Namespace: "sales_sim",
		Steps: []ontology.ScenarioActionStep{
			{ActionType: "add_discount", Parameters: map[string]any{"deal": "deal-1", "delta_pct": 5.0}},
			{ActionType: "add_discount", Parameters: map[string]any{"deal": "deal-1", "delta_pct": 10.0}},
			{ActionType: "submit_deal", Parameters: map[string]any{"deal": "deal-1"}},
		},
		ReadBack: []ontology.ScenarioReadSpec{{ObjectType: "deal", ObjectID: "deal-1"}},
	})
	if err != nil {
		t.Fatalf("SimulateScenario: %v", err)
	}
	if !simRes.Valid || len(simRes.Steps) != 3 {
		t.Fatalf("expected 3 valid simulated steps, got %+v", simRes)
	}
	// Step 1 (5%) no HITL, Step 2 (cumulative 15%) MUST report RequiresApproval=true (never bypasses L1 HITL!).
	if simRes.Steps[0].RequiresApproval || !simRes.Steps[1].RequiresApproval || !simRes.RequiresApproval {
		t.Fatalf("expected HITL triggered on cumulative 15%% step, got steps=%+v", simRes.Steps)
	}
	if len(simRes.ReadBack) != 1 || simRes.ReadBack[0].Properties["discount_pct"] != 15.0 ||
		simRes.ReadBack[0].Properties["net_price"] != 850.0 || simRes.ReadBack[0].Properties["status"] != "submitted" {
		t.Fatalf("unexpected overlaid ReadBack state: %+v", simRes.ReadBack)
	}
	// PSP MUST strip cost_price in ReadBack and OverlayDiff!
	if _, leaked := simRes.ReadBack[0].Properties["cost_price"]; leaked {
		t.Fatalf("PSP VIOLATION: cost_price leaked in Scenario ReadBack: %+v", simRes.ReadBack[0].Properties)
	}
	if rawJSON, _ := json.Marshal(simRes); strings.Contains(string(rawJSON), "cost_price") || strings.Contains(string(rawJSON), "600") {
		t.Fatalf("PSP VIOLATION: restricted cost_price leaked in Scenario result JSON: %s", rawJSON)
	}

	// Verify ZERO DB mutations occurred!
	orig, err := tbl.GetTableRow(ctx, sp.ID, "deals", "deal-1")
	if err != nil || orig.Properties["discount_pct"] != 0.0 || orig.Properties["status"] != "draft" {
		t.Fatalf("SCENARIO MUTATED BACKING STORE! got %+v err=%v", orig, err)
	}
	execs, err := svc.ListActionExecutions(ctx, sp.ID, "sales_sim", 10)
	if err != nil || len(execs) != 0 {
		t.Fatalf("expected 0 persisted action executions after SimulateScenario, got %d (err=%v)", len(execs), err)
	}

	// 2. Chained validation failure stops simulation cleanly (5% + 22% = 27% > 25% max).
	failRes, err := svc.SimulateScenario(ctx, sp.ID, sp.Slug, member, ontology.ScenarioSimulateInput{
		Namespace: "sales_sim",
		Steps: []ontology.ScenarioActionStep{
			{ActionType: "add_discount", Parameters: map[string]any{"deal": "deal-1", "delta_pct": 5.0}},
			{ActionType: "add_discount", Parameters: map[string]any{"deal": "deal-1", "delta_pct": 22.0}},
			{ActionType: "submit_deal", Parameters: map[string]any{"deal": "deal-1"}},
		},
	})
	if err != nil {
		t.Fatalf("SimulateScenario(invalid chain): %v", err)
	}
	if failRes.Valid || len(failRes.Steps) != 2 || failRes.Steps[1].Status != ontology.ActionStatusRejected {
		t.Fatalf("expected step 1 rejected and step 2 skipped, got %+v", failRes)
	}

	// 3. Verify MCP tools `ontology_graph_query` and `ontology_scenario_simulate` are registered on Cordis ToolRegistry.
	tools := tk.Container.Tools().List()
	foundGraph, foundScenario := false, false
	for _, ts := range tools {
		if ts.Name == "ontology_graph_query" {
			foundGraph = true
		}
		if ts.Name == "ontology_scenario_simulate" {
			foundScenario = true
		}
	}
	if !foundGraph || !foundScenario {
		t.Fatalf("expected both ontology_graph_query and ontology_scenario_simulate MCP tools registered, got graph=%v scenario=%v", foundGraph, foundScenario)
	}

	// Invoke `ontology_scenario_simulate` via Cordis ToolRegistry!
	mcpArgs, _ := json.Marshal(map[string]any{
		"space_slug": sp.Slug,
		"namespace":  "sales_sim",
		"steps": []map[string]any{
			{"action_type": "add_discount", "parameters": map[string]any{"deal": "deal-1", "delta_pct": 12.0}},
		},
	})
	mcpRes, err := tk.Container.Tools().Execute(ctx, extsdk.ToolInvocation{
		ToolName:  "ontology_scenario_simulate",
		SpaceSlug: sp.Slug,
		Principal: member,
		Arguments: mcpArgs,
	})
	if err != nil || mcpRes == nil || mcpRes.IsError {
		t.Fatalf("MCP ontology_scenario_simulate failed: res=%+v err=%v", mcpRes, err)
	}
	if !strings.Contains(mcpRes.Content, `"requires_approval":true`) {
		t.Fatalf("expected requires_approval:true from MCP scenario tool, got: %s", mcpRes.Content)
	}

	// 4. QueryGraph fails closed when filtering/aggregating PSP-restricted property.
	if _, err := svc.QueryGraph(ctx, sp.ID, sp.Slug, member, ontology.GraphQueryInput{
		Namespace:      "sales_sim",
		RootObjectType: "deal",
		RootAggregates: []ontology.AggregateSpec{{Alias: "sum_cost", Op: "sum", Property: "cost_price"}},
	}); !errors.Is(err, ontology.ErrForbidden) {
		t.Fatalf("expected ErrForbidden aggregating restricted property in QueryGraph, got %v", err)
	}
}

type stubSpaceResolver struct {
	slugByID map[string]string
	idBySlug map[string]string
}

func (r *stubSpaceResolver) ResolveSpaceSlug(_ context.Context, spaceID string) (string, string, error) {
	if sl, ok := r.slugByID[spaceID]; ok {
		return sl, "org-test", nil
	}
	return "", "", ontology.ErrNotFound
}

func (r *stubSpaceResolver) ResolveSpaceBySlug(_ context.Context, _, spaceSlug string) (string, error) {
	if id, ok := r.idBySlug[spaceSlug]; ok {
		return id, nil
	}
	return "", ontology.ErrNotFound
}

func (r *stubSpaceResolver) CheckSpacePermission(_ context.Context, principal extsdk.Principal, _, _ string) error {
	if principal.UserID == "" {
		return ontology.ErrForbidden
	}
	return nil
}

func BenchmarkScenarioOverlay_3StepChain(b *testing.B) {
	ctx := context.Background()
	tbl := newMemNativeTableBackend()
	tbl.seed("deals", ontology.BackingRecord{
		ID: "deal-1",
		Properties: map[string]any{
			"deal_id":      "deal-1",
			"region":       "EU",
			"list_price":   1000.0,
			"discount_pct": 0.0,
			"cost_price":   600.0,
			"status":       "draft",
		},
	})
	schema := &extsdk.OntologySchema{
		SchemaVersion: extsdk.OntologySchemaVersionV1,
		Namespace:     "bench_sim",
		ObjectTypes: []extsdk.ObjectTypeDef{
			{
				ID:         "deal",
				PrimaryKey: "deal_id",
				Backing:    extsdk.BackingSourceDef{Kind: extsdk.BackingKindNativeTable, TableSlug: "deals"},
				Properties: []extsdk.PropertyDef{
					{Key: "deal_id", Type: extsdk.PropTypeText},
					{Key: "list_price", Type: extsdk.PropTypeNumber},
					{Key: "discount_pct", Type: extsdk.PropTypePercent},
					{Key: "net_price", Type: extsdk.PropTypeFormula, Expr: "list_price * (1 - discount_pct / 100.0)"},
					{Key: "status", Type: extsdk.PropTypeSingleSelect},
				},
			},
		},
		ActionTypes: []extsdk.ActionTypeDef{
			{
				ID: "add_discount",
				Parameters: []extsdk.ActionParamDef{
					{Name: "deal", Type: extsdk.ActionParamObjectRef, ObjectType: "deal", Required: true},
					{Name: "delta_pct", Type: extsdk.ActionParamPercent, Required: true},
				},
				Validations: []extsdk.ActionValidationDef{
					{Expr: "projected.deal.discount_pct <= 25", Message: "max 25%"},
				},
				HITL: &extsdk.ActionHITLDef{RequireApprovalWhen: "projected.deal.discount_pct > 10", ApproverRoles: []string{"admin"}},
				Effects: []extsdk.ActionEffectDef{
					{Kind: extsdk.EffectMutateObject, Target: "deal", Patch: map[string]any{"discount_pct": "${target.deal.discount_pct + params.delta_pct}"}},
				},
			},
			{
				ID: "submit_deal",
				Parameters: []extsdk.ActionParamDef{
					{Name: "deal", Type: extsdk.ActionParamObjectRef, ObjectType: "deal", Required: true},
				},
				Effects: []extsdk.ActionEffectDef{
					{Kind: extsdk.EffectMutateObject, Target: "deal", Patch: map[string]any{"status": "submitted"}},
				},
			},
		},
	}

	svc := ontology.NewService(ontology.ServiceConfig{NativeTables: tbl})
	svc.SeedCompiledSchemaForTest("sp-bench", "bench_sim", schema)
	principal := extsdk.Principal{OrgID: "org-1", UserID: "u-1", Role: "owner"}
	input := ontology.ScenarioSimulateInput{
		Namespace: "bench_sim",
		Steps: []ontology.ScenarioActionStep{
			{ActionType: "add_discount", Parameters: map[string]any{"deal": "deal-1", "delta_pct": 5.0}},
			{ActionType: "add_discount", Parameters: map[string]any{"deal": "deal-1", "delta_pct": 10.0}},
			{ActionType: "submit_deal", Parameters: map[string]any{"deal": "deal-1"}},
		},
		ReadBack: []ontology.ScenarioReadSpec{{ObjectType: "deal", ObjectID: "deal-1"}},
	}

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		res, err := svc.SimulateScenario(ctx, "sp-bench", "bench", principal, input)
		if err != nil || !res.Valid {
			b.Fatalf("SimulateScenario: res=%+v err=%v", res, err)
		}
	}
}
