package ontology_test

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/google/uuid"

	apiontology "github.com/realchendahuang/fdbase/server/internal/api/ontology"
	"github.com/realchendahuang/fdbase/server/internal/compose/ontologywire"
	extruntime "github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	modontology "github.com/realchendahuang/fdbase/server/internal/modules/ontology"
	"github.com/realchendahuang/fdbase/server/internal/testkernel"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

type stubTablesBackend struct {
	rows map[string]modontology.BackingRecord
}

func (s *stubTablesBackend) QueryTableRows(_ context.Context, _, _ string, _ modontology.TableQueryRequest) ([]modontology.BackingRecord, error) {
	out := make([]modontology.BackingRecord, 0, len(s.rows))
	for _, r := range s.rows {
		out = append(out, r)
	}
	return out, nil
}
func (s *stubTablesBackend) GetTableRow(_ context.Context, _, _, id string) (*modontology.BackingRecord, error) {
	r, ok := s.rows[id]
	if !ok {
		return nil, modontology.ErrNotFound
	}
	return &r, nil
}
func (s *stubTablesBackend) UpsertTableRow(_ context.Context, _, _ string, _ extsdk.Principal, id string, patch map[string]any) (*modontology.BackingRecord, error) {
	if id == "" {
		id = "rec_" + uuid.NewString()[:6]
	}
	r := s.rows[id]
	if r.Properties == nil {
		r.Properties = map[string]any{}
	}
	r.ID = id
	for k, v := range patch {
		r.Properties[k] = v
	}
	s.rows[id] = r
	return &r, nil
}
func (s *stubTablesBackend) DeleteTableRow(_ context.Context, _, _, id string, _ extsdk.Principal) error {
	delete(s.rows, id)
	return nil
}

func TestOntologyHTTPAPI_EndToEndRESTContractAndSecurity(t *testing.T) {
	handler := &apiontology.Handler{}
	tk := testkernel.NewTestKernel(t, testkernel.WithExtraRegistrars(handler))

	tbl := &stubTablesBackend{rows: map[string]modontology.BackingRecord{
		"o1": {ID: "o1", Properties: map[string]any{"fld_id": "o1", "fld_region": "EU", "fld_discount": 0.0, "fld_cost": 999.0}},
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

	sp := tk.CreateSpace(t, "api-ont-"+uuid.NewString()[:6], "API Ontology Space")
	member := tk.CreateUser(t, "member1", "member1@test.local", "MemberPass!2026", "member")
	tk.GrantSpaceAccess(t, sp.Slug, member.User.ID, "read")
	outsider := tk.CreateUser(t, "outsider2", "outsider2@test.local", "OutsiderPass!2026", "member")

	rawYAML := `
schemaVersion: fdbase.ontology/v1
namespace: crm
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
      - expr: "params.pct <= 20"
        message: "Max discount is 20%"
    hitl:
      requireApprovalWhen: "params.pct > 10"
      approverRoles: ["admin"]
    effects:
      - kind: mutate_object
        target: deal_id
        patch:
          fld_discount: "params.pct"
`
	// 1. Register via raw YAML (both POST and PUT supported).
	resp, raw := tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/ontology/spaces/"+sp.Slug+"/schemas", map[string]any{"raw": rawYAML})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("POST yaml schema expected 200, got %d: %s", resp.StatusCode, raw)
	}

	// 2. Cross-space unauthorized outsider -> 403.
	resp, _ = tk.AuthRequest(t, outsider, http.MethodPost, "/api/v1/ontology/spaces/"+sp.Slug+"/namespaces/crm/objects/deal/query", map[string]any{})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for outsider, got %d", resp.StatusCode)
	}

	// 3. Read-only member queries via REST -> PSP MUST strip fld_cost!
	resp, raw = tk.AuthRequest(t, member, http.MethodPost, "/api/v1/ontology/spaces/"+sp.Slug+"/namespaces/crm/objects/deal/query", map[string]any{})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("member query expected 200, got %d: %s", resp.StatusCode, raw)
	}
	if strings.Contains(string(raw), "fld_cost") || strings.Contains(string(raw), "999") {
		t.Fatalf("PSP FAILURE on REST JSON: restricted fld_cost leaked to member: %s", raw)
	}

	// 4. Read-only member cannot execute mutating action -> 403; dry_run allowed -> 200.
	resp, _ = tk.AuthRequest(t, member, http.MethodPost, "/api/v1/ontology/spaces/"+sp.Slug+"/namespaces/crm/actions/discount_deal/execute", map[string]any{
		"parameters": map[string]any{"deal_id": "o1", "pct": 5},
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for read-only member executing action, got %d", resp.StatusCode)
	}
	resp, raw = tk.AuthRequest(t, member, http.MethodPost, "/api/v1/ontology/spaces/"+sp.Slug+"/namespaces/crm/actions/discount_deal/execute", map[string]any{
		"parameters": map[string]any{"deal_id": "o1", "pct": 15},
		"dry_run":    true,
	})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"status":"dry_run"`) {
		t.Fatalf("expected 200 dry_run, got %d: %s", resp.StatusCode, raw)
	}

	// 5. Validation rejection -> HTTP 422.
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/ontology/spaces/"+sp.Slug+"/namespaces/crm/actions/discount_deal/execute", map[string]any{
		"parameters": map[string]any{"deal_id": "o1", "pct": 35},
	})
	if resp.StatusCode != http.StatusUnprocessableEntity {
		t.Fatalf("expected 422 on validation failure, got %d: %s", resp.StatusCode, raw)
	}

	// 6. HITL threshold triggered -> HTTP 202 Accepted with approval_id & exit_code_hint=10.
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/ontology/spaces/"+sp.Slug+"/namespaces/crm/actions/discount_deal/execute", map[string]any{
		"parameters": map[string]any{"deal_id": "o1", "pct": 15},
	})
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("expected 202 Accepted on HITL pending_approval, got %d: %s", resp.StatusCode, raw)
	}
	var actOut modontology.ActionExecuteResult
	if err := json.Unmarshal(raw, &actOut); err != nil || actOut.ApprovalID == "" || actOut.ExitCodeHint != 10 {
		t.Fatalf("expected approval_id & exit_code_hint=10, got err=%v out=%+v", err, actOut)
	}

	// 7. Execution ledger & deployments & archive.
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/ontology/spaces/"+sp.Slug+"/actions/executions/"+actOut.ExecutionID, nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"status":"pending_approval"`) {
		t.Fatalf("GET execution expected 200 pending_approval, got %d: %s", resp.StatusCode, raw)
	}
	resp, _ = tk.AuthRequest(t, tk.Owner, http.MethodDelete, "/api/v1/ontology/spaces/"+sp.Slug+"/schemas/crm", nil)
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("DELETE archive schema expected 204, got %d", resp.StatusCode)
	}
}
