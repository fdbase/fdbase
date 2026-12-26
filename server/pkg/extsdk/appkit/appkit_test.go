package appkit

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/coder/websocket"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
	"github.com/fdbase/fdbase/server/pkg/extsdk/wireclient"
)

func TestLintMigrationSQL_CompliantAndViolations(t *testing.T) {
	goodSQL := `
-- Migration 0001 for ext-approval-flow
CREATE SCHEMA IF NOT EXISTS app_ext_approval_flow;

CREATE TABLE IF NOT EXISTS app_ext_approval_flow.schema_migrations (
	version TEXT PRIMARY KEY,
	applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS app_ext_approval_flow.requests (
	id TEXT PRIMARY KEY,
	org_id TEXT NOT NULL,
	space_id TEXT NOT NULL,
	title TEXT NOT NULL
);

ALTER TABLE app_ext_approval_flow.requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE app_ext_approval_flow.requests FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app_ext_approval_flow.requests
	USING (org_id = current_setting('fdbase.org_id', true) AND space_id = current_setting('fdbase.space_id', true));
`
	if err := ValidateMigrationSQL("ext-approval-flow", goodSQL); err != nil {
		t.Fatalf("expected compliant migration to pass, got %v", err)
	}

	// Missing CREATE SCHEMA, missing org_id/space_id, missing RLS, plus DROP TABLE & SET ROLE!
	badSQL := `
CREATE TABLE public.leaked (
	id TEXT PRIMARY KEY,
	title TEXT NOT NULL
);
DROP TABLE old_stuff;
SET ROLE postgres;
`
	issues := LintMigrationSQL("ext-approval-flow", badSQL)
	rules := map[string]bool{}
	for _, iss := range issues {
		rules[iss.Rule] = true
	}
	for _, want := range []string{
		"sql.create_schema_required",
		"sql.no_drop_table",
		"sql.no_role_change",
		"sql.schema_isolation",
		"sql.tenant_org_id_required",
		"sql.tenant_space_id_required",
		"sql.enable_rls_required",
		"sql.force_rls_required",
		"sql.rls_policy_required",
	} {
		if !rules[want] {
			t.Errorf("expected lint rule %q to trigger, got %+v", want, issues)
		}
	}
}

type fakeOntBackend struct {
	lastMutate extsdk.OntologyMutateRequest
}

func (f *fakeOntBackend) QueryObjects(_ context.Context, obj OntologyObjectSpec, _ extsdk.OntologyQueryRequest) (*extsdk.OntologyQueryResponse, error) {
	return &extsdk.OntologyQueryResponse{
		Records: []extsdk.WireOntologyRecord{{ID: "r1", Properties: map[string]any{"title": obj.Name}}},
		Total:   1,
	}, nil
}

func (f *fakeOntBackend) GetObject(_ context.Context, _ OntologyObjectSpec, req extsdk.OntologyGetRequest) (*extsdk.OntologyGetResponse, error) {
	return &extsdk.OntologyGetResponse{Found: true, Record: &extsdk.WireOntologyRecord{ID: req.ObjectID}}, nil
}

func (f *fakeOntBackend) MutateObject(_ context.Context, _ OntologyObjectSpec, req extsdk.OntologyMutateRequest) (*extsdk.OntologyMutateResponse, error) {
	f.lastMutate = req
	return &extsdk.OntologyMutateResponse{ObjectID: "r1"}, nil
}

func TestOntologyYAMLAndWireProviderAdapter(t *testing.T) {
	specYAML := `
schema_version: fdbase.ontology/v1
namespace: erp
version: 0.1.0
object_types:
  - name: sales_order
    backing_table: sales_orders
    properties:
      - name: order_no
        type: string
        read_only: true
      - name: status
        type: string
action_types:
  - name: approve_order
    object_type: sales_order
    risk_level: L2
    requires_hitl: true
`
	spec, err := LoadOntologyYAML([]byte(specYAML))
	if err != nil {
		t.Fatalf("LoadOntologyYAML failed: %v", err)
	}
	client := wireclient.New(wireclient.Config{Slug: "ext-erp-sync", Version: "0.12.0"})
	backend := &fakeOntBackend{}
	adapter := &WireProviderAdapter{Spec: spec, Backend: backend}
	if err := adapter.Register(client); err != nil {
		t.Fatalf("Register failed: %v", err)
	}

	// Query succeeds.
	qRaw, _ := json.Marshal(wireclient.OntologyQueryParams{
		Request: extsdk.OntologyQueryRequest{SpaceSlug: "ops", Namespace: "erp", ObjectType: "sales_order", ResourceType: "sales_order"},
	})
	if out, rpcErr := client.Dispatch(context.Background(), wireclient.MethodOntologyQuery, qRaw); rpcErr != nil || !strings.Contains(string(out), "sales_order") {
		t.Fatalf("ontology.query failed: out=%s err=%v", out, rpcErr)
	}

	// Mutating a read_only property MUST fail!
	mBad, _ := json.Marshal(wireclient.OntologyMutateParams{
		Request: extsdk.OntologyMutateRequest{
			SpaceSlug: "ops", Namespace: "erp", ObjectType: "sales_order", ResourceType: "sales_order",
			Operation: extsdk.OntologyMutateUpdate, ObjectID: "r1",
			Patch:     map[string]any{"order_no": "SO-999"},
			Principal: extsdk.Principal{UserID: "u1"},
		},
	})
	if _, rpcErr := client.Dispatch(context.Background(), wireclient.MethodOntologyMutate, mBad); rpcErr == nil {
		t.Fatal("expected read_only mutation to be rejected")
	}

	// Mutating writable property succeeds.
	mGood, _ := json.Marshal(wireclient.OntologyMutateParams{
		Request: extsdk.OntologyMutateRequest{
			SpaceSlug: "ops", Namespace: "erp", ObjectType: "sales_order", ResourceType: "sales_order",
			Operation: extsdk.OntologyMutateUpdate, ObjectID: "r1",
			Patch:     map[string]any{"status": "approved"},
			Principal: extsdk.Principal{UserID: "u1"},
		},
	})
	if _, rpcErr := client.Dispatch(context.Background(), wireclient.MethodOntologyMutate, mGood); rpcErr != nil {
		t.Fatalf("expected valid mutation to succeed, got %v", rpcErr)
	}
}

func TestDBClient_QueryIntoExecTxBatch(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
		if err != nil {
			return
		}
		tr := wireclient.NewWSTransport(conn, wireclient.DefaultMaxFrameBytes)
		defer tr.Close()
		for {
			raw, err := tr.ReadFrame(r.Context())
			if err != nil {
				return
			}
			var f wireclient.Frame
			_ = json.Unmarshal(raw, &f)
			resp := wireclient.Frame{JSONRPC: wireclient.JSONRPCVersion, ID: f.ID}
			switch f.Method {
			case wireclient.MethodPluginRegister:
				resp.Result = json.RawMessage(`{"accepted":true,"plugin_slug":"app-test"}`)
			case wireclient.MethodHostDBQuery:
				resp.Result = json.RawMessage(`{"columns":["id","title"],"rows":[{"id":"1","title":"Deal A"}]}`)
			case wireclient.MethodHostDBExec:
				resp.Result = json.RawMessage(`{"rows_affected":1}`)
			case wireclient.MethodHostDBTxBatch:
				resp.Result = json.RawMessage(`{"results":[{"rows_affected":1},{"rows_affected":2}]}`)
			}
			b, _ := json.Marshal(resp)
			_ = tr.WriteFrame(r.Context(), b)
		}
	}))
	defer srv.Close()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	wc := wireclient.New(wireclient.Config{
		Slug:              "app-test",
		Endpoint:          "ws" + strings.TrimPrefix(srv.URL, "http"),
		HeartbeatInterval: -1,
		DisableReconnect:  true,
	})
	go func() { _ = wc.Run(ctx) }()
	<-wc.Ready()

	db := NewDBClient(wc, "rt-1")
	scope := TenantScope{OrgID: "org-1", SpaceID: "sp-1"}

	// Empty org_id must fail closed.
	if _, err := db.Query(ctx, TenantScope{}, "SELECT 1"); err == nil {
		t.Fatal("expected empty org_id to fail closed")
	}

	type dealRow struct {
		ID    string `json:"id"`
		Title string `json:"title"`
	}
	rows, err := QueryInto[dealRow](ctx, db, scope, "SELECT id, title FROM deals")
	if err != nil || len(rows) != 1 || rows[0].Title != "Deal A" {
		t.Fatalf("QueryInto mismatch: %+v err=%v", rows, err)
	}
	n, err := db.Exec(ctx, scope, "UPDATE deals SET title=$1", "Deal B")
	if err != nil || n != 1 {
		t.Fatalf("Exec mismatch: n=%d err=%v", n, err)
	}
	txRes, err := db.TxBatch(ctx, scope, []extsdk.WireHostDBTxStatement{
		{SQL: "INSERT INTO a VALUES (1)"},
		{SQL: "UPDATE b SET x=2"},
	})
	if err != nil || len(txRes.Results) != 2 {
		t.Fatalf("TxBatch mismatch: %+v err=%v", txRes, err)
	}
}
