package kbconnectors_test

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/realchendahuang/fdbase/server/internal/api/httpx"
	apikbconn "github.com/realchendahuang/fdbase/server/internal/api/kbconnectors"
	"github.com/realchendahuang/fdbase/server/internal/ext/registry"
	extruntime "github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	extwire "github.com/realchendahuang/fdbase/server/internal/ext/wire"
	modkbconn "github.com/realchendahuang/fdbase/server/internal/modules/kbconnectors"
	"github.com/realchendahuang/fdbase/server/internal/storage"
	"github.com/realchendahuang/fdbase/server/internal/testkernel"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk/wireclient"
	"time"
)

func TestKBConnectorsHTTP_RBAC_CRUD_And_ZeroSecretLeak(t *testing.T) {
	ctx := context.Background()
	var svc *modkbconn.Service
	handler := &apikbconn.Handler{}
	tk := testkernel.NewTestKernel(t, testkernel.WithExtraRegistrars(httpx.RouteRegistrar(handler)))
	if err := modkbconn.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("kbconnectors.Migrate: %v", err)
	}
	svc = modkbconn.NewService(modkbconn.ServiceConfig{
		Pool:      tk.Pool,
		Vault:     tk.Vault,
		BlobStore: tk.BlobStore,
		Container: tk.Container,
		EventBus:  tk.EventBus,
	})
	handler.Auth = tk.Auth
	handler.Store = tk.Store
	handler.Connectors = svc

	// Create a regular member with only read permission on a new space.
	member := tk.CreateUser(t, "conn_reader", "reader@conn.test", "ReadPass123!", "member")
	sp, err := tk.Store.CreateSpace(ctx, storage.CreateSpaceInput{
		OrgID:   tk.Org.ID,
		OwnerID: tk.Owner.User.ID,
		Slug:    "corp-wiki",
		Name:    "Corp Wiki",
		Kind:    "department",
	})
	if err != nil {
		t.Fatalf("CreateSpace: %v", err)
	}
	if _, err := tk.Pool.Exec(ctx, `
		INSERT INTO space_grants (space_id, subject_type, subject_id, permission)
		VALUES ($1::uuid, 'user', $2::uuid, 'read')
	`, sp.ID, member.User.ID); err != nil {
		t.Fatalf("grant read: %v", err)
	}

	doReq := func(method, path string, actor testkernel.TestActor, body any) *httptest.ResponseRecorder {
		var rBody *bytes.Reader
		if body != nil {
			b, _ := json.Marshal(body)
			rBody = bytes.NewReader(b)
		} else {
			rBody = bytes.NewReader(nil)
		}
		req := httptest.NewRequest(method, path, rBody)
		req.Header.Set("Authorization", "Bearer "+actor.BearerToken)
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		rec := httptest.NewRecorder()
		tk.Server.Config.Handler.ServeHTTP(rec, req)
		return rec
	}

	// 1. Member with only read permission gets 403 Forbidden on PermAdmin endpoints.
	if rec := doReq(http.MethodGet, "/api/v1/spaces/corp-wiki/kb/connectors", member, nil); rec.Code != http.StatusForbidden {
		t.Fatalf("member GET connectors want 403, got %d: %s", rec.Code, rec.Body.String())
	}
	if rec := doReq(http.MethodPost, "/api/v1/spaces/corp-wiki/kb/connectors", member, map[string]any{
		"plugin_slug": "ext-conn-notion", "name": "Notion", "root_ref": "root-1",
	}); rec.Code != http.StatusForbidden {
		t.Fatalf("member POST connectors want 403, got %d: %s", rec.Code, rec.Body.String())
	}

	// 2. Owner creates binding with secret -> 201 Created, zero secret leakage in response.
	createRec := doReq(http.MethodPost, "/api/v1/spaces/corp-wiki/kb/connectors", tk.Owner, map[string]any{
		"plugin_slug":     "ext-conn-notion",
		"name":            "Product Notion",
		"root_ref":        "page_root_abc",
		"sync_mode":       "mirror_index",
		"acl_mirror_mode": "intersection",
		"egress_domains":  []string{"api.notion.com"},
		"secrets":         map[string]string{"integration_token": "ntn_live_super_secret_888"},
	})
	if createRec.Code != http.StatusCreated {
		t.Fatalf("owner POST connectors want 201, got %d: %s", createRec.Code, createRec.Body.String())
	}
	if strings.Contains(createRec.Body.String(), "ntn_live_super_secret_888") {
		t.Fatalf("POST response leaked plaintext secret: %s", createRec.Body.String())
	}
	var created modkbconn.Binding
	if err := json.Unmarshal(createRec.Body.Bytes(), &created); err != nil {
		t.Fatalf("decode created binding: %v", err)
	}
	if !created.HasCredentials || created.ID == "" {
		t.Fatalf("unexpected created binding: %+v", created)
	}

	// 3. List bindings -> contains created binding and zero plaintext secret.
	listRec := doReq(http.MethodGet, "/api/v1/spaces/corp-wiki/kb/connectors", tk.Owner, nil)
	if listRec.Code != http.StatusOK || strings.Contains(listRec.Body.String(), "ntn_live_super_secret_888") {
		t.Fatalf("GET connectors failed or leaked secret: %d %s", listRec.Code, listRec.Body.String())
	}

	// 4. Patch binding name & schedule -> 200 OK.
	patchRec := doReq(http.MethodPatch, "/api/v1/spaces/corp-wiki/kb/connectors/"+created.ID, tk.Owner, map[string]any{
		"name":          "Product Notion Updated",
		"schedule_cron": "0 */2 * * *",
	})
	if patchRec.Code != http.StatusOK || !strings.Contains(patchRec.Body.String(), "Product Notion Updated") {
		t.Fatalf("PATCH connector want 200, got %d: %s", patchRec.Code, patchRec.Body.String())
	}

	// 5. Cross-space isolation: attempting to delete/sync corp-wiki's binding via org-all returns 404.
	if crossRec := doReq(http.MethodDelete, "/api/v1/spaces/org-all/kb/connectors/"+created.ID, tk.Owner, nil); crossRec.Code != http.StatusNotFound {
		t.Fatalf("cross-space DELETE want 404, got %d: %s", crossRec.Code, crossRec.Body.String())
	}

	// 6. Sync requires PermWrite: read-only member gets 403; owner gets 503 because sidecar is offline.
	if syncMember := doReq(http.MethodPost, "/api/v1/spaces/corp-wiki/kb/connectors/"+created.ID+"/sync", member, map[string]any{}); syncMember.Code != http.StatusForbidden {
		t.Fatalf("member POST sync want 403, got %d: %s", syncMember.Code, syncMember.Body.String())
	}
	if syncOwner := doReq(http.MethodPost, "/api/v1/spaces/corp-wiki/kb/connectors/"+created.ID+"/sync", tk.Owner, map[string]any{}); syncOwner.Code != http.StatusServiceUnavailable {
		t.Fatalf("owner POST sync with offline sidecar want 503, got %d: %s", syncOwner.Code, syncOwner.Body.String())
	}

	// 7. local_only space isolation: CreateBinding returns 403; flipping corp-wiki to local_only blocks sync & probe with 403.
	airgapSp, err := tk.Store.CreateSpace(ctx, storage.CreateSpaceInput{
		OrgID:   tk.Org.ID,
		OwnerID: tk.Owner.User.ID,
		Slug:    "airgap-http",
		Name:    "Airgap HTTP",
		Kind:    "department",
	})
	if err != nil {
		t.Fatalf("CreateSpace airgap-http: %v", err)
	}
	if _, err := tk.Pool.Exec(ctx, `UPDATE spaces SET model_policy = 'local_only' WHERE id = $1::uuid`, airgapSp.ID); err != nil {
		t.Fatalf("set airgap-http local_only: %v", err)
	}
	if airgapRec := doReq(http.MethodPost, "/api/v1/spaces/airgap-http/kb/connectors", tk.Owner, map[string]any{
		"plugin_slug": "ext-conn-notion", "name": "Blocked", "root_ref": "root-1",
	}); airgapRec.Code != http.StatusForbidden {
		t.Fatalf("POST connector in local_only space want 403, got %d: %s", airgapRec.Code, airgapRec.Body.String())
	}
	if _, err := tk.Pool.Exec(ctx, `UPDATE spaces SET model_policy = 'local_only' WHERE id = $1::uuid`, sp.ID); err != nil {
		t.Fatalf("flip corp-wiki to local_only: %v", err)
	}
	if syncBlocked := doReq(http.MethodPost, "/api/v1/spaces/corp-wiki/kb/connectors/"+created.ID+"/sync", tk.Owner, map[string]any{}); syncBlocked.Code != http.StatusForbidden {
		t.Fatalf("POST sync in local_only space want 403, got %d: %s", syncBlocked.Code, syncBlocked.Body.String())
	}
	if probeBlocked := doReq(http.MethodPost, "/api/v1/spaces/corp-wiki/kb/connectors/"+created.ID+"/probe", tk.Owner, nil); probeBlocked.Code != http.StatusForbidden {
		t.Fatalf("POST probe in local_only space want 403, got %d: %s", probeBlocked.Code, probeBlocked.Body.String())
	}

	// 8. Delete binding -> 200 OK.
	if delRec := doReq(http.MethodDelete, "/api/v1/spaces/corp-wiki/kb/connectors/"+created.ID, tk.Owner, nil); delRec.Code != http.StatusOK {
		t.Fatalf("owner DELETE connector want 200, got %d: %s", delRec.Code, delRec.Body.String())
	}
}

// TestKBConnectorsHTTP_ProbeScrubsSecretInResponseAndLastError verifies that even when a
// connector sidecar echoes a plaintext secret inside health_probe's message, NEITHER the
// HTTP probe response body NOR the persisted binding last_error leaks the secret.
func TestKBConnectorsHTTP_ProbeScrubsSecretInResponseAndLastError(t *testing.T) {
	ctx := context.Background()
	handler := &apikbconn.Handler{}
	tk := testkernel.NewTestKernel(t, testkernel.WithExtraRegistrars(httpx.RouteRegistrar(handler)))
	if err := modkbconn.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("kbconnectors.Migrate: %v", err)
	}

	container := extruntime.NewContainer(extruntime.WithDriverEventBus(tk.EventBus))
	hub := extwire.NewHub(extwire.HubOptions{})
	hub.BindRuntime(extwire.BindOptions{Container: container, Registry: registry.New()})
	defer func() { _ = hub.Close() }()

	wireSrv := httptest.NewServer(extwire.WSHandler(hub, func(r *http.Request) (string, error) { return "", nil }, extwire.PeerOptions{}))
	defer wireSrv.Close()

	const rawSecret = "ntn_probe_plaintext_secret_987654"
	manifest := &extsdk.ManifestV2{
		SchemaVersion: extsdk.SchemaVersionV2,
		ID:            "fdbase.test-probe-scrub",
		Slug:          "ext-conn-notion",
		Version:       "0.1.0",
		License:       "Apache-2.0",
		Name:          map[string]string{"en": "Test Notion", "zh-CN": "测试 Notion"},
		Description:   map[string]string{"en": "Test", "zh-CN": "测试"},
		Runtime: extsdk.RuntimeSpec{
			Tier:      extsdk.TierSidecar,
			Transport: extsdk.TransportReverseWS,
		},
		Provides: []string{extsdk.CapKBConnectorV1},
		Permissions: extsdk.Permissions{
			EgressDomains: []string{"api.notion.com"},
		},
	}
	client := wireclient.New(wireclient.Config{
		Slug:      "ext-conn-notion",
		Version:   "0.1.0",
		Transport: string(extsdk.TransportReverseWS),
		Endpoint:  "ws" + strings.TrimPrefix(wireSrv.URL, "http"),
		Capabilities: []string{
			extsdk.CapKBConnectorV1,
			wireclient.MethodToolInvoke,
			wireclient.MethodPluginHealth,
		},
		Manifest: manifest,
	})
	client.HandleTools(extsdk.ConnectorToolSpecs("ext-conn-notion"), func(_ context.Context, inv extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
		raw, _ := json.Marshal(extsdk.ConnectorHealthProbeOutput{
			OK:             false,
			Status:         extsdk.ConnectorStatusReauthRequired,
			ReauthRequired: true,
			Message:        "upstream 401 rejected integration_token=" + rawSecret + " at https://api.notion.com/v1/users/me?sig=presigned_sig_123",
			CheckedAt:      time.Now().UTC(),
		})
		return &extsdk.ToolResult{Data: raw}, nil
	})
	runCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	go func() { _ = client.Run(runCtx) }()

	deadline := time.Now().Add(3 * time.Second)
	for {
		if _, ok := hub.PeerRegistration("ext-conn-notion"); ok {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("mock sidecar did not connect")
		}
		time.Sleep(15 * time.Millisecond)
	}

	svc := modkbconn.NewService(modkbconn.ServiceConfig{
		Pool:      tk.Pool,
		Vault:     tk.Vault,
		BlobStore: tk.BlobStore,
		WireHub:   hub,
		Container: container,
		EventBus:  tk.EventBus,
	})
	handler.Auth = tk.Auth
	handler.Store = tk.Store
	handler.Connectors = svc

	sp, err := tk.Store.GetSpaceBySlug(ctx, tk.Org.ID, "org-all")
	if err != nil {
		t.Fatalf("GetSpaceBySlug: %v", err)
	}
	b, err := svc.CreateBinding(ctx, modkbconn.CreateBindingInput{
		OrgID:      tk.Org.ID,
		SpaceID:    sp.ID,
		SpaceSlug:  sp.Slug,
		PluginSlug: "ext-conn-notion",
		Name:       "Probe Scrub Test",
		RootRef:    "root-probe",
		Secrets:    map[string]string{"integration_token": rawSecret},
	})
	if err != nil {
		t.Fatalf("CreateBinding: %v", err)
	}

	req := httptest.NewRequest(http.MethodPost, "/api/v1/spaces/org-all/kb/connectors/"+b.ID+"/probe", nil)
	req.Header.Set("Authorization", "Bearer "+tk.Owner.BearerToken)
	rec := httptest.NewRecorder()
	tk.Server.Config.Handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("POST probe want 200, got %d: %s", rec.Code, rec.Body.String())
	}
	bodyStr := rec.Body.String()
	if strings.Contains(bodyStr, rawSecret) {
		t.Fatalf("HTTP probe response leaked plaintext secret: %s", bodyStr)
	}
	if strings.Contains(bodyStr, "presigned_sig_123") {
		t.Fatalf("HTTP probe response leaked URL query string: %s", bodyStr)
	}
	if !strings.Contains(bodyStr, "[REDACTED]") {
		t.Fatalf("expected [REDACTED] in scrubbed HTTP probe response: %s", bodyStr)
	}

	after, err := svc.GetBinding(ctx, b.ID)
	if err != nil {
		t.Fatalf("GetBinding: %v", err)
	}
	if strings.Contains(after.LastError, rawSecret) || strings.Contains(after.LastError, "presigned_sig_123") {
		t.Fatalf("persisted last_error leaked secret or query param: %q", after.LastError)
	}
}
