package connectors_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	apiconnectors "github.com/fdbase/fdbase/server/internal/api/connectors"
	"github.com/fdbase/fdbase/server/internal/core/approvals"
	modconnectors "github.com/fdbase/fdbase/server/internal/modules/connectors"
	"github.com/fdbase/fdbase/server/internal/platform/netsec"
	"github.com/fdbase/fdbase/server/internal/testkernel"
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
		Pool:          tk.Pool,
		DirectPool:    tk.Pool,
		Vault:         tk.Vault,
		EventBus:      tk.EventBus,
		Approvals:     tk.Approvals,
		NetsecPolicy:  netsec.Policy{},
		RetryBase:     10 * time.Millisecond,
		EnableMockERP: true,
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

func TestConnectorsAPI_OmittedSpaceFilter_ACLSafeAcrossAccessibleSpaces(t *testing.T) {
	tk, _ := setupConnectorsAPI(t)
	ctx := context.Background()

	spA := tk.CreateSpace(t, "conn-alpha", "Conn Alpha")
	spB := tk.CreateSpace(t, "conn-beta", "Conn Beta")
	spSecret := tk.CreateSpace(t, "conn-secret", "Conn Secret")

	memberA := tk.CreateUser(t, "conn-member-a", "conn-a@example.com", "StrongPass!123", "member")
	memberB := tk.CreateUser(t, "conn-member-b", "conn-b@example.com", "StrongPass!123", "member")
	memberEmpty := tk.CreateUser(t, "conn-member-empty", "conn-empty@example.com", "StrongPass!123", "member")
	tk.GrantSpaceAccess(t, spA.Slug, memberA.User.ID, "write")
	tk.GrantSpaceAccess(t, spB.Slug, memberB.User.ID, "write")

	seedSpaceConnector := func(actor testkernel.TestActor, spaceSlug, spaceID, slug, wbKey string) (string, string) {
		t.Helper()
		resp, body := tk.AuthRequest(t, actor, http.MethodPost, "/api/v1/connectors/sources", map[string]any{
			"space_slug":           spaceSlug,
			"slug":                 slug,
			"name":                 "Connector " + slug,
			"driver":               "mock_erp",
			"source_table":         "sales_orders",
			"supports_writeback":   true,
			"writeback_operations": []string{"approve_discount"},
		})
		if resp.StatusCode != http.StatusCreated {
			t.Fatalf("create connector %s failed: %d %s", slug, resp.StatusCode, string(body))
		}
		var src modconnectors.ConnectorSource
		if err := json.Unmarshal(body, &src); err != nil {
			t.Fatalf("unmarshal source: %v", err)
		}
		syncResp, syncBody := tk.AuthRequest(t, actor, http.MethodPost, "/api/v1/connectors/sources/"+src.ID+"/sync", map[string]any{})
		if syncResp.StatusCode != http.StatusOK {
			t.Fatalf("sync connector %s failed: %d %s", slug, syncResp.StatusCode, string(syncBody))
		}
		appPayload, _ := json.Marshal(map[string]any{"connector_slug": slug, "operation": "approve_discount"})
		app, err := tk.Approvals.Create(ctx, approvals.CreateInput{
			OrgID: tk.Org.ID, SpaceID: spaceID, SpaceSlug: spaceSlug,
			Kind: "ext.connectors.writeback", Payload: appPayload, RequestedBy: actor.User.ID,
		})
		if err != nil {
			t.Fatalf("create approval for %s: %v", slug, err)
		}
		if _, err := tk.Approvals.Decide(ctx, app.ID, tk.Owner.User.ID, approvals.DecisionApproved, "ok"); err != nil {
			t.Fatalf("approve %s: %v", slug, err)
		}
		wbResp, wbBody := tk.AuthRequest(t, actor, http.MethodPost, "/api/v1/connectors/writebacks", map[string]any{
			"space_slug":      spaceSlug,
			"connector_id":    src.ID,
			"idempotency_key": wbKey,
			"operation":       "approve_discount",
			"approval_id":     app.ID,
			"payload":         map[string]any{"order_no": "SO-1"},
		})
		if wbResp.StatusCode != http.StatusCreated {
			t.Fatalf("enqueue writeback for %s failed: %d %s", slug, wbResp.StatusCode, string(wbBody))
		}
		var wb struct {
			ID string `json:"id"`
		}
		_ = json.Unmarshal(wbBody, &wb)
		return src.ID, wb.ID
	}

	srcA, wbA := seedSpaceConnector(memberA, spA.Slug, spA.ID, "erp-alpha", "wb-alpha-1")
	srcB, wbB := seedSpaceConnector(memberB, spB.Slug, spB.ID, "erp-beta", "wb-beta-1")
	srcSecret, wbSecret := seedSpaceConnector(tk.Owner, spSecret.Slug, spSecret.ID, "erp-secret", "wb-secret-1")

	// 1. memberA omits space_id/space_slug -> 200 OK with ONLY spA resources (ZERO leak of spB or spSecret).
	rSrcA, bSrcA := tk.AuthRequest(t, memberA, http.MethodGet, "/api/v1/connectors/sources", nil)
	if rSrcA.StatusCode != http.StatusOK {
		t.Fatalf("GET /sources (memberA) status=%d body=%s", rSrcA.StatusCode, string(bSrcA))
	}
	if !strings.Contains(string(bSrcA), srcA) || strings.Contains(string(bSrcA), srcB) || strings.Contains(string(bSrcA), srcSecret) {
		t.Fatalf("ACL violation in GET /sources (memberA): %s", string(bSrcA))
	}

	rProjA, bProjA := tk.AuthRequest(t, memberA, http.MethodGet, "/api/v1/connectors/projections", nil)
	if rProjA.StatusCode != http.StatusOK {
		t.Fatalf("GET /projections (memberA) status=%d body=%s", rProjA.StatusCode, string(bProjA))
	}
	var projOutA struct {
		Items []struct {
			SpaceID string `json:"space_id"`
		} `json:"items"`
		Total int64 `json:"total"`
	}
	if err := json.Unmarshal(bProjA, &projOutA); err != nil {
		t.Fatalf("unmarshal projections: %v", err)
	}
	if projOutA.Total != 3 || len(projOutA.Items) != 3 {
		t.Fatalf("expected 3 projections for memberA, got total=%d len=%d", projOutA.Total, len(projOutA.Items))
	}
	for _, it := range projOutA.Items {
		if it.SpaceID != spA.ID {
			t.Fatalf("ACL violation in GET /projections (memberA): leaked space_id=%s", it.SpaceID)
		}
	}

	rWBA, bWBA := tk.AuthRequest(t, memberA, http.MethodGet, "/api/v1/connectors/writebacks", nil)
	if rWBA.StatusCode != http.StatusOK {
		t.Fatalf("GET /writebacks (memberA) status=%d body=%s", rWBA.StatusCode, string(bWBA))
	}
	if !strings.Contains(string(bWBA), wbA) || strings.Contains(string(bWBA), wbB) || strings.Contains(string(bWBA), wbSecret) {
		t.Fatalf("ACL violation in GET /writebacks (memberA): %s", string(bWBA))
	}

	// 2. memberEmpty (no access to spA, spB, spSecret) -> 200 OK with empty items (zero leak).
	for _, ep := range []string{"/api/v1/connectors/sources", "/api/v1/connectors/projections", "/api/v1/connectors/writebacks"} {
		resp, body := tk.AuthRequest(t, memberEmpty, http.MethodGet, ep, nil)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET %s (memberEmpty) status=%d body=%s", ep, resp.StatusCode, string(body))
		}
		if strings.Contains(string(body), srcA) || strings.Contains(string(body), srcB) || strings.Contains(string(body), srcSecret) {
			t.Fatalf("ACL violation for memberEmpty on %s: %s", ep, string(body))
		}
	}

	// 3. Owner omits space filter -> 200 OK spanning spA, spB, and spSecret.
	rSrcOwner, bSrcOwner := tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/connectors/sources", nil)
	if rSrcOwner.StatusCode != http.StatusOK {
		t.Fatalf("GET /sources (owner) status=%d body=%s", rSrcOwner.StatusCode, string(bSrcOwner))
	}
	for _, wantID := range []string{srcA, srcB, srcSecret} {
		if !strings.Contains(string(bSrcOwner), wantID) {
			t.Fatalf("owner GET /sources missing expected source %s: %s", wantID, string(bSrcOwner))
		}
	}

	// 4. Invalid space_id and missing space on POST return clean 400 validation errors without "auth:" prefix.
	badResp, badBody := tk.AuthRequest(t, memberA, http.MethodGet, "/api/v1/connectors/sources?space_id=not-a-uuid", nil)
	if badResp.StatusCode != http.StatusBadRequest || strings.Contains(string(badBody), "auth:") {
		t.Fatalf("expected clean 400 without auth: prefix for invalid space_id, got %d: %s", badResp.StatusCode, string(badBody))
	}
	postNoSpace, postNoSpaceBody := tk.AuthRequest(t, memberA, http.MethodPost, "/api/v1/connectors/sources", map[string]any{
		"slug":         "no-space",
		"name":         "No Space",
		"driver":       "mock_erp",
		"source_table": "orders",
	})
	if postNoSpace.StatusCode != http.StatusBadRequest || strings.Contains(string(postNoSpaceBody), "auth:") {
		t.Fatalf("expected clean 400 without auth: prefix for missing space on POST, got %d: %s", postNoSpace.StatusCode, string(postNoSpaceBody))
	}
}

func TestConnectorsAPI_ProductionDefaults_RejectMockERP_AllowNativeS3AndWebDAV(t *testing.T) {
	handler := &apiconnectors.Handler{}
	tk := testkernel.NewTestKernel(t, testkernel.WithExtraRegistrars(handler))
	if err := modconnectors.Migrate(context.Background(), tk.Pool); err != nil {
		t.Fatalf("connectors.Migrate: %v", err)
	}
	// Production defaults: EnableMockERP=false and strict default netsec.Policy{}.
	svc := modconnectors.NewService(modconnectors.ServiceConfig{
		Pool:         tk.Pool,
		DirectPool:   tk.Pool,
		Vault:        tk.Vault,
		EventBus:     tk.EventBus,
		Approvals:    tk.Approvals,
		NetsecPolicy: netsec.Policy{},
	})
	handler.Auth = tk.Auth
	handler.Store = tk.Store
	handler.Connectors = svc

	sp := tk.CreateSpace(t, "prod-defaults", "Production Defaults")

	// 1. Default production instance MUST reject mock_erp with 400 CONNECTOR_UNSUPPORTED_DRIVER.
	mockResp, mockBody := tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/connectors/sources", map[string]any{
		"space_slug":   sp.Slug,
		"slug":         "prod-mock",
		"name":         "Prod Mock ERP",
		"driver":       "mock_erp",
		"source_table": "customers",
	})
	if mockResp.StatusCode != http.StatusBadRequest || !strings.Contains(string(mockBody), "CONNECTOR_UNSUPPORTED_DRIVER") {
		t.Fatalf("expected 400 CONNECTOR_UNSUPPORTED_DRIVER for mock_erp in default prod mode, got %d: %s", mockResp.StatusCode, string(mockBody))
	}

	// 2. S3 & WebDAV SSRF endpoints MUST fail with 403 CONNECTOR_SSRF_BLOCKED.
	s3SSRFResp, s3SSRFBody := tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/connectors/sources", map[string]any{
		"space_slug":   sp.Slug,
		"slug":         "s3-imds",
		"name":         "S3 IMDS",
		"driver":       "s3",
		"source_table": "objects",
		"config":       map[string]any{"endpoint": "http://169.254.169.254", "bucket": "meta"},
	})
	if s3SSRFResp.StatusCode != http.StatusForbidden || !strings.Contains(string(s3SSRFBody), "CONNECTOR_SSRF_BLOCKED") {
		t.Fatalf("expected 403 CONNECTOR_SSRF_BLOCKED for S3 IMDS, got %d: %s", s3SSRFResp.StatusCode, string(s3SSRFBody))
	}

	davSSRFResp, davSSRFBody := tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/connectors/sources", map[string]any{
		"space_slug":   sp.Slug,
		"slug":         "dav-loopback",
		"name":         "WebDAV Loopback",
		"driver":       "webdav",
		"source_table": "files",
		"config":       map[string]any{"endpoint": "http://127.0.0.1:8080/dav"},
	})
	if davSSRFResp.StatusCode != http.StatusForbidden || !strings.Contains(string(davSSRFBody), "CONNECTOR_SSRF_BLOCKED") {
		t.Fatalf("expected 403 CONNECTOR_SSRF_BLOCKED for WebDAV loopback, got %d: %s", davSSRFResp.StatusCode, string(davSSRFBody))
	}

	// 3. Valid S3 & WebDAV sources WITHOUT plugin_slug succeed with 201 and zero secret leakage.
	const s3Secret = "s3-super-secret-never-leak-777"
	s3Resp, s3Body := tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/connectors/sources", map[string]any{
		"space_slug":   sp.Slug,
		"slug":         "prod-s3",
		"name":         "Prod S3 Bucket",
		"driver":       "s3",
		"source_table": "objects",
		"config": map[string]any{
			"endpoint": "https://s3.example.com",
			"bucket":   "enterprise-bucket",
			"prefix":   "exports/",
		},
		"secrets": map[string]string{
			"access_key_id":     "AKIA_PROD_EXAMPLE",
			"secret_access_key": s3Secret,
		},
	})
	if s3Resp.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201 creating native s3 source without plugin_slug, got %d: %s", s3Resp.StatusCode, string(s3Body))
	}
	if strings.Contains(string(s3Body), s3Secret) {
		t.Fatalf("CRITICAL: S3 secret leaked in response: %s", string(s3Body))
	}

	const davSecret = "dav-super-secret-never-leak-888"
	davResp, davBody := tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/connectors/sources", map[string]any{
		"space_slug":   sp.Slug,
		"slug":         "prod-webdav",
		"name":         "Prod WebDAV Share",
		"driver":       "webdav",
		"source_table": "files",
		"config": map[string]any{
			"endpoint":  "https://dav.example.com/remote.php/dav",
			"base_path": "team-docs",
		},
		"secrets": map[string]string{
			"bearer_token": davSecret,
		},
	})
	if davResp.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201 creating native webdav source without plugin_slug, got %d: %s", davResp.StatusCode, string(davBody))
	}
	if strings.Contains(string(davBody), davSecret) {
		t.Fatalf("CRITICAL: WebDAV secret leaked in response: %s", string(davBody))
	}
}
