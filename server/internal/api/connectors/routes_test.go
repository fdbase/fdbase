package connectors_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	apiconnectors "github.com/realchendahuang/fdbase/server/internal/api/connectors"
	"github.com/realchendahuang/fdbase/server/internal/core/approvals"
	modconnectors "github.com/realchendahuang/fdbase/server/internal/modules/connectors"
	"github.com/realchendahuang/fdbase/server/internal/platform/netsec"
	"github.com/realchendahuang/fdbase/server/internal/testkernel"
)

func setupConnectorsAPI(t *testing.T) (*testkernel.TestKernel, *modconnectors.Service) {
	t.Helper()
	var svc *modconnectors.Service
	handler := &apiconnectors.Handler{}

	tk := testkernel.NewTestKernel(t, testkernel.WithExtraRegistrars(handler))
	if err := modconnectors.Migrate(context.Background(), tk.Pool); err != nil {
		t.Fatalf("connectors.Migrate: %v", err)
	}
	svc = modconnectors.NewService(modconnectors.ServiceConfig{
		Pool:         tk.Pool,
		DirectPool:   tk.Pool,
		Vault:        tk.Vault,
		EventBus:     tk.EventBus,
		Approvals:    tk.Approvals,
		NetsecPolicy: netsec.Policy{},
		RetryBase:    10 * time.Millisecond,
	})
	handler.Auth = tk.Auth
	handler.Store = tk.Store
	handler.Connectors = svc
	return tk, svc
}

func TestConnectorsAPI_FullLifecycle_SpaceIsolation403_SSRF_AndZeroSecretLeakage(t *testing.T) {
	tk, _ := setupConnectorsAPI(t)
	ctx := context.Background()

	spA := tk.CreateSpace(t, "space-alpha", "Alpha Space")
	spB := tk.CreateSpace(t, "space-beta", "Beta Space")

	// Create two members: memberA has access ONLY to spA; memberB has no access to spA.
	memberA := tk.CreateUser(t, "member-a", "member-a@example.com", "StrongPass!123", "member")
	memberB := tk.CreateUser(t, "member-b", "member-b@example.com", "StrongPass!123", "member")
	tk.GrantSpaceAccess(t, spA.Slug, memberA.User.ID, "write")
	tk.GrantSpaceAccess(t, spB.Slug, memberB.User.ID, "write")

	// 1) Unauthenticated request MUST fail with 401.
	unauthResp, _ := tk.DoRequest(t, http.MethodGet, "/api/v1/connectors/sources?space_slug="+spA.Slug, nil, "", nil, nil)
	if unauthResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 for unauthenticated request, got %d", unauthResp.StatusCode)
	}

	// 2) SSRF via HTTP API MUST fail with 403.
	ssrfResp, ssrfBody := tk.AuthRequest(t, memberA, http.MethodPost, "/api/v1/connectors/sources", map[string]any{
		"space_slug":   spA.Slug,
		"slug":         "ssrf-meta",
		"name":         "SSRF Metadata",
		"driver":       "rest_api",
		"source_table": "orders",
		"config":       map[string]any{"endpoint": "http://169.254.169.254/latest/meta-data/"},
	})
	if ssrfResp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for SSRF endpoint, got %d: %s", ssrfResp.StatusCode, string(ssrfBody))
	}

	// 3) Create source with Vault-encrypted secret -> 201 and ZERO secret leakage in HTTP response.
	const secretVal = "erp-secret-api-token-never-echo-999"
	createResp, createBody := tk.AuthRequest(t, memberA, http.MethodPost, "/api/v1/connectors/sources", map[string]any{
		"space_slug":           spA.Slug,
		"slug":                 "trade-erp",
		"name":                 "Foreign Trade ERP",
		"driver":               "mock_erp",
		"source_table":         "sales_orders",
		"sync_mode":            "incremental_cursor",
		"cursor_column":        "updated_at",
		"supports_writeback":   true,
		"writeback_operations": []string{"approve_discount"},
		"secrets":              map[string]string{"api_key": secretVal},
	})
	if createResp.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201 creating source, got %d: %s", createResp.StatusCode, string(createBody))
	}
	if strings.Contains(string(createBody), secretVal) {
		t.Fatalf("CRITICAL: secret leaked in POST /api/v1/connectors/sources response: %s", string(createBody))
	}
	var created modconnectors.ConnectorSource
	if err := json.Unmarshal(createBody, &created); err != nil {
		t.Fatalf("unmarshal created source: %v", err)
	}
	if !created.HasSecrets || len(created.SecretKeys) != 1 || created.SecretKeys[0] != "api_key" {
		t.Fatalf("unexpected secret metadata on HTTP response: %+v", created)
	}

	// 4) Cross-space isolation: memberB (only granted spB) MUST receive 403 on ALL spA endpoints!
	forbiddenChecks := []struct {
		method string
		path   string
		body   any
	}{
		{http.MethodGet, "/api/v1/connectors/sources?space_slug=" + spA.Slug, nil},
		{http.MethodGet, "/api/v1/connectors/sources/" + created.ID, nil},
		{http.MethodPatch, "/api/v1/connectors/sources/" + created.ID, map[string]any{"name": "Hijacked"}},
		{http.MethodPost, "/api/v1/connectors/sources/" + created.ID + "/sync", map[string]any{}},
		{http.MethodGet, "/api/v1/connectors/sources/" + created.ID + "/runs", nil},
		{http.MethodGet, "/api/v1/connectors/sources/" + created.ID + "/projections", nil},
		{http.MethodGet, "/api/v1/connectors/projections?space_slug=" + spA.Slug, nil},
		{http.MethodGet, "/api/v1/connectors/writebacks?space_slug=" + spA.Slug, nil},
		{http.MethodDelete, "/api/v1/connectors/sources/" + created.ID, nil},
	}
	for _, tc := range forbiddenChecks {
		r, b := tk.AuthRequest(t, memberB, tc.method, tc.path, tc.body)
		if r.StatusCode != http.StatusForbidden {
			t.Errorf("cross-space %s %s: expected 403, got %d (%s)", tc.method, tc.path, r.StatusCode, string(b))
		}
	}

	// 5) Trigger sync as memberA -> 200 with 3 sales_orders materialized.
	syncResp, syncBody := tk.AuthRequest(t, memberA, http.MethodPost, "/api/v1/connectors/sources/"+created.ID+"/sync", map[string]any{})
	if syncResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 triggering sync, got %d: %s", syncResp.StatusCode, string(syncBody))
	}
	var run modconnectors.SyncRun
	_ = json.Unmarshal(syncBody, &run)
	if run.RowsUpserted != 3 || run.Status != "succeeded" {
		t.Fatalf("unexpected sync run: %+v", run)
	}

	// Inspect sync runs & materialized projections via both source-scoped and unified endpoints.
	runsResp, runsBody := tk.AuthRequest(t, memberA, http.MethodGet, "/api/v1/connectors/sources/"+created.ID+"/runs", nil)
	if runsResp.StatusCode != http.StatusOK || !strings.Contains(string(runsBody), run.ID) {
		t.Fatalf("list runs failed: %d %s", runsResp.StatusCode, string(runsBody))
	}
	projResp, projBody := tk.AuthRequest(t, memberA, http.MethodGet, fmt.Sprintf("/api/v1/connectors/projections?space_slug=%s&connector_slug=trade-erp", spA.Slug), nil)
	if projResp.StatusCode != http.StatusOK {
		t.Fatalf("query projections failed: %d %s", projResp.StatusCode, string(projBody))
	}
	var projOut struct {
		Items []map[string]any `json:"items"`
		Total int64            `json:"total"`
	}
	_ = json.Unmarshal(projBody, &projOut)
	if projOut.Total != 3 || len(projOut.Items) != 3 {
		t.Fatalf("expected 3 projections via HTTP API, got total=%d len=%d", projOut.Total, len(projOut.Items))
	}

	// 6) Writeback outbox via HTTP API: pending approval -> 403; approved bound approval -> 201 + dispatched -> succeeded.
	wbAppPayload, _ := json.Marshal(map[string]any{
		"connector_slug": "trade-erp",
		"operation":      "approve_discount",
	})
	pendingApp, err := tk.Approvals.Create(ctx, approvals.CreateInput{
		OrgID: tk.Org.ID, SpaceID: spA.ID, SpaceSlug: spA.Slug,
		Kind: "ext.connectors.writeback", Payload: wbAppPayload, RequestedBy: memberA.User.ID,
	})
	if err != nil {
		t.Fatalf("create approval: %v", err)
	}
	unapprovedWBResp, _ := tk.AuthRequest(t, memberA, http.MethodPost, "/api/v1/connectors/writebacks", map[string]any{
		"space_slug":      spA.Slug,
		"connector_id":    created.ID,
		"idempotency_key": "http-wb-unapproved",
		"operation":       "approve_discount",
		"approval_id":     pendingApp.ID,
		"payload":         map[string]any{"order_no": "SO-2026-0001"},
	})
	if unapprovedWBResp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for unapproved writeback, got %d", unapprovedWBResp.StatusCode)
	}

	// Owner approves the HITL request.
	if _, err := tk.Approvals.Decide(ctx, pendingApp.ID, tk.Owner.User.ID, approvals.DecisionApproved, "LGTM"); err != nil {
		t.Fatalf("decide approval: %v", err)
	}
	wbResp, wbBody := tk.AuthRequest(t, memberA, http.MethodPost, "/api/v1/connectors/writebacks", map[string]any{
		"space_slug":      spA.Slug,
		"connector_id":    created.ID,
		"idempotency_key": "http-wb-001",
		"operation":       "approve_discount",
		"approval_id":     pendingApp.ID,
		"payload":         map[string]any{"order_no": "SO-2026-0001", "discount_pct": 10},
		"dispatch_now":    true,
	})
	if wbResp.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201 for approved writeback, got %d: %s", wbResp.StatusCode, string(wbBody))
	}
	var wbItem struct {
		ID          string `json:"id"`
		Status      string `json:"status"`
		ExternalRef string `json:"external_ref"`
	}
	_ = json.Unmarshal(wbBody, &wbItem)
	if wbItem.Status != modconnectors.OutboxStatusSucceeded || !strings.HasPrefix(wbItem.ExternalRef, "erp-wb-") {
		t.Fatalf("expected succeeded writeback via HTTP API, got %+v", wbItem)
	}

	// List writebacks + retry endpoint + delete source cleanly.
	listWBResp, listWBBody := tk.AuthRequest(t, memberA, http.MethodGet, "/api/v1/connectors/writebacks?space_slug="+spA.Slug, nil)
	if listWBResp.StatusCode != http.StatusOK || !strings.Contains(string(listWBBody), wbItem.ID) {
		t.Fatalf("list writebacks failed: %d %s", listWBResp.StatusCode, string(listWBBody))
	}
	retryResp, _ := tk.AuthRequest(t, memberA, http.MethodPost, "/api/v1/connectors/writebacks/"+wbItem.ID+"/retry", map[string]any{"dispatch_now": false})
	if retryResp.StatusCode != http.StatusOK {
		t.Fatalf("retry writeback endpoint failed: %d", retryResp.StatusCode)
	}
	delResp, _ := tk.AuthRequest(t, memberA, http.MethodDelete, "/api/v1/connectors/sources/"+created.ID, nil)
	if delResp.StatusCode != http.StatusOK {
		t.Fatalf("delete source failed: %d", delResp.StatusCode)
	}
}
