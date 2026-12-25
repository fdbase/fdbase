package ontology_test

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/google/uuid"

	apiontology "github.com/fdbase/fdbase/server/internal/api/ontology"
	"github.com/fdbase/fdbase/server/internal/compose/ontologywire"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	modontology "github.com/fdbase/fdbase/server/internal/modules/ontology"
	"github.com/fdbase/fdbase/server/internal/testkernel"
)

func TestOntologyHTTPAPI_BatchQuery_GraphQuery_And_ScenarioSimulate(t *testing.T) {
	handler := &apiontology.Handler{}
	tk := testkernel.NewTestKernel(t, testkernel.WithExtraRegistrars(handler))

	tbl := &stubTablesBackend{rows: map[string]modontology.BackingRecord{
		"d1": {ID: "d1", Properties: map[string]any{"fld_id": "d1", "fld_region": "EU", "fld_amount": 100.0, "fld_discount": 0.0, "fld_cost": 999.0}},
		"d2": {ID: "d2", Properties: map[string]any{"fld_id": "d2", "fld_region": "US", "fld_amount": 250.0, "fld_discount": 0.0, "fld_cost": 888.0}},
	}}
	plug := modontology.NewPlugin(modontology.PluginConfig{
		Pool:         tk.Pool,
		DirectPool:   tk.Pool,
		EventBus:     tk.EventBus,
		NativeTables: tbl,
		Approvals:    &ontologywire.ApprovalsAdapter{Approvals: tk.Approvals},
		Audit:        &ontologywire.AuditAdapter{Audit: tk.Audit},
		Spaces:       &ontologywire.SpaceStoreAdapter{Store: tk.Store, Auth: tk.Auth},
		MountHTTP: func(s *extruntime.Scope, svc *modontology.Service) error {
			handler.Auth = tk.Auth
			handler.Store = tk.Store
			handler.Ontology = svc
			s.Defer(func(context.Context) error { handler.Ontology = nil; return nil })
			return nil
		},
	})
	tk.MountPlugin(t, plug)

	sp := tk.CreateSpace(t, "api-aip-"+uuid.NewString()[:6], "API AIP Space")
	member := tk.CreateUser(t, "aip_member", "aip_member@test.local", "MemberPass!2026", "member")
	tk.GrantSpaceAccess(t, sp.Slug, member.User.ID, "read")
	outsider := tk.CreateUser(t, "aip_outsider", "aip_outsider@test.local", "OutsiderPass!2026", "member")

	rawYAML := `
schemaVersion: fdbase.ontology/v1
namespace: aip_crm
objectTypes:
  - id: deal
    backing:
      kind: native_table
      tableSlug: deals
    primaryKey: fld_id
    titleProperty: fld_id
    properties:
      - key: fld_id
        type: text
        required: true
      - key: fld_region
        type: text
      - key: fld_amount
        type: number
      - key: fld_discount
        type: percent
      - key: fld_cost
        type: currency
        sensitivity: restricted
    policies:
      propertyMasks:
        - property: fld_cost
          allowWhen: "principal.role in ['owner', 'admin']"
actionTypes:
  - id: discount_deal
    riskLevel: L2
    parameters:
      - name: deal_id
        type: object_ref
        objectType: deal
        required: true
      - name: pct
        type: percent
        required: true
    validations:
      - expr: "projected.deal_id.fld_discount <= 25"
        message: "Max discount is 25%"
    hitl:
      requireApprovalWhen: "projected.deal_id.fld_discount > 10"
      approverRoles: ["admin"]
    effects:
      - kind: mutate_object
        target: deal_id
        patch:
          fld_discount: "${target.deal_id.fld_discount + params.pct}"
`
	resp, raw := tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/ontology/spaces/"+sp.Slug+"/schemas", map[string]any{"raw": rawYAML})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("POST schema expected 200, got %d: %s", resp.StatusCode, raw)
	}

	// 1. Outsider calling POST /api/v1/ontology/batch-query -> 403 Forbidden.
	resp, _ = tk.AuthRequest(t, outsider, http.MethodPost, "/api/v1/ontology/batch-query", map[string]any{
		"space_slug": sp.Slug,
		"queries": []map[string]any{
			{"key": "q1", "namespace": "aip_crm", "object_type": "deal"},
		},
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for outsider on batch-query, got %d", resp.StatusCode)
	}

	// 2. Member executes 3 concurrent queries in 1 HTTP RTT:
	//    q_eu (filtered + sum), q_all (count), q_forbidden (attempts to aggregate restricted fld_cost).
	resp, raw = tk.AuthRequest(t, member, http.MethodPost, "/api/v1/ontology/batch-query", map[string]any{
		"space_slug": sp.Slug,
		"queries": []map[string]any{
			{
				"key":         "q_eu",
				"namespace":   "aip_crm",
				"object_type": "deal",
				"where":       map[string]any{"fld_region": "EU"},
				"aggregates":  []map[string]any{{"alias": "eu_sum", "op": "sum", "property": "fld_amount"}},
			},
			{
				"key":         "q_all",
				"namespace":   "aip_crm",
				"object_type": "deal",
				"aggregates":  []map[string]any{{"alias": "cnt", "op": "count"}},
			},
			{
				"key":         "q_forbidden",
				"namespace":   "aip_crm",
				"object_type": "deal",
				"aggregates":  []map[string]any{{"alias": "cost_sum", "op": "sum", "property": "fld_cost"}},
			},
		},
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("POST batch-query expected 200, got %d: %s", resp.StatusCode, raw)
	}
	if strings.Contains(string(raw), "999") || strings.Contains(string(raw), "888") {
		t.Fatalf("PSP VIOLATION in batch-query response: %s", raw)
	}
	var batchOut modontology.BatchQueryResult
	if err := json.Unmarshal(raw, &batchOut); err != nil {
		t.Fatalf("unmarshal batchOut: %v", err)
	}
	if len(batchOut.Results) != 3 {
		t.Fatalf("expected 3 batch results, got %d", len(batchOut.Results))
	}
	if batchOut.Results[0].Result == nil || batchOut.Results[0].Result.Aggregations["eu_sum"] != 100.0 {
		t.Fatalf("unexpected q_eu result: %+v", batchOut.Results[0])
	}
	if batchOut.Results[1].Result == nil || batchOut.Results[1].Result.Total != 2 {
		t.Fatalf("unexpected q_all result: %+v", batchOut.Results[1])
	}
	if batchOut.Results[2].Code != "FORBIDDEN" || batchOut.Results[2].Result != nil {
		t.Fatalf("expected q_forbidden to fail closed with FORBIDDEN, got %+v", batchOut.Results[2])
	}

	// 3. POST /api/v1/ontology/spaces/{slug}/namespaces/{ns}/graph-query
	resp, raw = tk.AuthRequest(t, member, http.MethodPost, "/api/v1/ontology/spaces/"+sp.Slug+"/namespaces/aip_crm/graph-query", map[string]any{
		"root_object_type": "deal",
		"root_aggregates":  []map[string]any{{"alias": "total_amt", "op": "sum", "property": "fld_amount"}},
	})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"total_amt":350`) {
		t.Fatalf("graph-query expected 200 total_amt=350, got %d: %s", resp.StatusCode, raw)
	}

	// 4. POST /api/v1/ontology/spaces/{slug}/namespaces/{ns}/scenarios/simulate (read-only member allowed, 0 DB mutations, HITL predicted!)
	resp, raw = tk.AuthRequest(t, member, http.MethodPost, "/api/v1/ontology/spaces/"+sp.Slug+"/namespaces/aip_crm/scenarios/simulate", map[string]any{
		"steps": []map[string]any{
			{"action_type": "discount_deal", "parameters": map[string]any{"deal_id": "d1", "pct": 6}},
			{"action_type": "discount_deal", "parameters": map[string]any{"deal_id": "d1", "pct": 8}},
		},
		"read_back": []map[string]any{{"object_type": "deal", "object_id": "d1"}},
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("scenarios/simulate expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var simOut modontology.ScenarioSimulateResult
	if err := json.Unmarshal(raw, &simOut); err != nil {
		t.Fatalf("unmarshal simOut: %v", err)
	}
	if !simOut.Valid || !simOut.RequiresApproval || len(simOut.ReadBack) != 1 || simOut.ReadBack[0].Properties["fld_discount"] != 14.0 {
		t.Fatalf("unexpected scenario simulate HTTP output: %+v", simOut)
	}
	if strings.Contains(string(raw), "999") {
		t.Fatalf("PSP VIOLATION in scenarios/simulate HTTP output: %s", raw)
	}
	// Confirm backing table was NOT mutated!
	if tbl.rows["d1"].Properties["fld_discount"] != 0.0 {
		t.Fatalf("SCENARIO MUTATED BACKING STORE!")
	}
}
