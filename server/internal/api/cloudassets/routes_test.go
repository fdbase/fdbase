package cloudassets

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/adapters/humachi"
	"github.com/go-chi/chi/v5"

	"github.com/realchendahuang/fdbase/server/internal/api/httpx"
	corecloudassets "github.com/realchendahuang/fdbase/server/internal/modules/cloudassets"
	"github.com/realchendahuang/fdbase/server/internal/modules/kb"
	"github.com/realchendahuang/fdbase/server/internal/testkernel"
)

func mountBareCloudAssetsRouter(h *Handler) chi.Router {
	r := chi.NewRouter()
	r.Use(httpx.CaptureRequestMeta(nil, ""))
	api := humachi.New(r, huma.DefaultConfig("CloudAssets Test", "1.0.0"))
	h.RegisterHuma(api)
	h.RegisterRaw(r, nil)
	return r
}

func TestCloudAssetsErrorMapperStatuses(t *testing.T) {
	cases := []struct {
		name string
		err  error
		want int
	}{
		{"auth failed", corecloudassets.ErrAuthFailed, http.StatusUnauthorized},
		{"public cloud forbidden", corecloudassets.ErrPublicCloudForbidden, http.StatusForbidden},
		{"ssrf blocked", corecloudassets.ErrSSRFBlocked, http.StatusForbidden},
		{"not found", corecloudassets.ErrNotFound, http.StatusNotFound},
		{"conflict", corecloudassets.ErrConflict, http.StatusConflict},
		{"invalid input", corecloudassets.ErrInvalidInput, http.StatusBadRequest},
		{"unsupported export", corecloudassets.ErrUnsupportedExport, http.StatusBadRequest},
		{"db required", corecloudassets.ErrDatabaseRequired, http.StatusServiceUnavailable},
		{"vault required", corecloudassets.ErrVaultRequired, http.StatusServiceUnavailable},
		{"unknown", errors.New("unexpected"), http.StatusInternalServerError},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := httpx.MapErrStatus(tc.err); got != tc.want {
				t.Fatalf("MapErrStatus(%v) = %d, want %d", tc.err, got, tc.want)
			}
		})
	}
}

func TestCloudAssetsHandler_NilServiceDegradedPaths(t *testing.T) {
	h := &Handler{}
	router := mountBareCloudAssetsRouter(h)

	// Read endpoints degrade to 200 with empty items array when CloudAssets service is nil.
	for _, path := range []string{
		"/api/v1/spaces/eng/asset-stores",
		"/api/v1/spaces/eng/asset-conflicts",
		"/api/v1/asset-stores/00000000-0000-0000-0000-000000000001/sync-runs",
	} {
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
		if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"items":[]`) {
			t.Fatalf("GET %s nil svc expected 200 items:[], got %d body=%s", path, rec.Code, rec.Body.String())
		}
	}

	// Write/action endpoints return 503 SERVICE_UNAVAILABLE when CloudAssets service is nil.
	for _, tc := range []struct {
		method string
		path   string
		body   string
	}{
		{http.MethodPost, "/api/v1/spaces/eng/asset-stores", `{"name":"s1","provider":"s3","root_ref":"s3://b"}`},
		{http.MethodPost, "/api/v1/spaces/eng/asset-stores/00000000-0000-0000-0000-000000000001/test", ""},
		{http.MethodPost, "/api/v1/asset-stores/00000000-0000-0000-0000-000000000001/sync", `{}`},
		{http.MethodPost, "/api/v1/spaces/eng/asset-conflicts/00000000-0000-0000-0000-000000000001/resolve", `{"resolution":"keep_local"}`},
		{http.MethodDelete, "/api/v1/asset-stores/00000000-0000-0000-0000-000000000001", ""},
	} {
		var req *http.Request
		if tc.body != "" {
			req = httptest.NewRequest(tc.method, tc.path, strings.NewReader(tc.body))
			req.Header.Set("Content-Type", "application/json")
		} else {
			req = httptest.NewRequest(tc.method, tc.path, nil)
		}
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusServiceUnavailable {
			t.Fatalf("%s %s nil svc expected 503, got %d body=%s", tc.method, tc.path, rec.Code, rec.Body.String())
		}
	}
}

func TestCloudAssetsRoutes_PG17_FullLifecycleACLTestConnSyncConflictsAndDelete(t *testing.T) {
	h := &Handler{}
	tk := testkernel.NewTestKernel(t, testkernel.WithExtraRegistrars(h))
	ctx := context.Background()

	if err := kb.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("kb.Migrate: %v", err)
	}
	if err := corecloudassets.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("cloudassets.Migrate: %v", err)
	}

	// Live mock WebDAV server with switchable auth status to test both OK and failed TestConnection + SyncStore!
	var rejectAuth atomic.Bool
	davSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if rejectAuth.Load() || r.Header.Get("Authorization") != "Bearer api-dav-token" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		if r.Method == "PROPFIND" {
			w.Header().Set("Content-Type", "application/xml; charset=utf-8")
			w.WriteHeader(http.StatusMultiStatus)
			_, _ = w.Write([]byte(`<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:">
  <d:response><d:href>/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
  <d:response><d:href>/remote.txt</d:href><d:propstat><d:prop><d:getcontentlength>12</d:getcontentlength><d:getetag>"dav-v1"</d:getetag><d:getcontenttype>text/plain</d:getcontenttype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
</d:multistatus>`))
			return
		}
		w.WriteHeader(http.StatusMethodNotAllowed)
	}))
	defer davSrv.Close()

	cloudSvc := corecloudassets.NewService(corecloudassets.ServiceConfig{
		Pool:          tk.Pool,
		Vault:         tk.Vault,
		EventBus:      tk.EventBus,
		VFSFileWriter: kb.NewPGCloudFileWriter(tk.Pool),
		AdapterOptions: corecloudassets.AdapterFactoryOptions{
			AllowLoopback:   true,
			AllowPrivateLAN: true,
		},
	})
	h.Auth = tk.Auth
	h.Store = tk.Store
	h.CloudAssets = cloudSvc

	spAny := tk.CreateSpace(t, "eng-assets", "Engineering Assets")
	spLocal := tk.CreateSpace(t, "vault-local", "Local Vault", testkernel.WithSpaceModelPolicy("local_only"))

	writer := tk.CreateUser(t, "cawriter", "cawriter@test.local", "StrongPass!1234", "member")
	reader := tk.CreateUser(t, "careader", "careader@test.local", "StrongPass!1234", "member")
	outsider := tk.CreateUser(t, "caoutsider", "caoutsider@test.local", "StrongPass!1234", "member")

	tk.GrantSpaceAccess(t, spAny.Slug, writer.User.ID, "write")
	tk.GrantSpaceAccess(t, spAny.Slug, reader.User.ID, "read")
	tk.GrantSpaceAccess(t, spLocal.Slug, writer.User.ID, "write")

	// --- 1. LIST & CREATE ASSET STORES + LOCAL_ONLY REDLINE + ACL ---
	// Missing space -> 404
	resp, _ := tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/spaces/no-such/asset-stores", nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("GET missing space stores expected 404, got %d", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/no-such/asset-stores", map[string]any{
		"name": "s", "provider": "s3", "root_ref": "s3://b",
	})
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("POST missing space store expected 404, got %d", resp.StatusCode)
	}

	// Outsider denied GET -> 403; Reader allowed GET -> 200 [], denied POST -> 403
	resp, _ = tk.AuthRequest(t, outsider, http.MethodGet, "/api/v1/spaces/"+spAny.Slug+"/asset-stores", nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("outsider GET stores expected 403, got %d", resp.StatusCode)
	}
	resp, raw := tk.AuthRequest(t, reader, http.MethodGet, "/api/v1/spaces/"+spAny.Slug+"/asset-stores", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"items":[]`) {
		t.Fatalf("reader GET empty stores expected 200 [], got %d: %s", resp.StatusCode, raw)
	}
	resp, _ = tk.AuthRequest(t, reader, http.MethodPost, "/api/v1/spaces/"+spAny.Slug+"/asset-stores", map[string]any{
		"name": "s", "provider": "s3", "root_ref": "s3://b",
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("reader POST store expected 403, got %d", resp.StatusCode)
	}

	// SECURITY REDLINE: Public cloud (gdrive) in local_only space MUST return 403 Forbidden!
	resp, _ = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/spaces/"+spLocal.Slug+"/asset-stores", map[string]any{
		"name":     "Blocked GDrive",
		"provider": "gdrive",
		"root_ref": "folder-1",
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("public cloud in local_only space expected 403, got %d", resp.StatusCode)
	}

	// Invalid provider -> 400
	resp, _ = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/spaces/"+spAny.Slug+"/asset-stores", map[string]any{
		"name": "Bad", "provider": "dropbox", "root_ref": "r",
	})
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("invalid provider expected 400, got %d", resp.StatusCode)
	}

	// Create WebDAV primary store with JSON object credentials in spAny
	resp, raw = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/spaces/"+spAny.Slug+"/asset-stores", map[string]any{
		"slug":           "dav-primary",
		"name":           "DAV Primary",
		"provider":       "webdav",
		"role":           "primary",
		"root_ref":       davSrv.URL,
		"credentials":    map[string]any{"endpoint": davSrv.URL, "bearer_token": "api-dav-token"},
		"webhook_secret": "whsec_test_123",
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("POST dav-primary expected 201, got %d: %s", resp.StatusCode, raw)
	}
	if strings.Contains(string(raw), "api-dav-token") || strings.Contains(string(raw), "whsec_test_123") || strings.Contains(string(raw), "enc:v1:") {
		t.Fatalf("POST asset-stores leaked credentials in response: %s", raw)
	}
	var davStore corecloudassets.AssetStore
	if err := json.Unmarshal(raw, &davStore); err != nil || !davStore.HasCredentials || !davStore.HasWebhookSecret {
		t.Fatalf("unexpected created davStore: %+v err=%v", davStore, err)
	}

	// Duplicate primary in same space -> 409 Conflict
	resp, _ = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/spaces/"+spAny.Slug+"/asset-stores", map[string]any{
		"slug": "dav-primary-2", "name": "Dup Primary", "provider": "s3", "role": "primary", "root_ref": "s3://b",
	})
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("duplicate primary expected 409, got %d", resp.StatusCode)
	}

	// Create S3 mirror store in spLocal using string-encoded JSON credentials!
	resp, raw = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/spaces/"+spLocal.Slug+"/asset-stores", map[string]any{
		"slug":        "local-s3",
		"name":        "Local S3",
		"provider":    "s3",
		"role":        "mirror",
		"root_ref":    "s3://local-vault",
		"credentials": `{"endpoint":"http://127.0.0.1:9000","access_key":"ak","secret_key":"sk"}`,
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("POST local-s3 expected 201, got %d: %s", resp.StatusCode, raw)
	}
	var localS3 corecloudassets.AssetStore
	_ = json.Unmarshal(raw, &localS3)

	// Reader lists spAny stores -> returns davStore
	resp, raw = tk.AuthRequest(t, reader, http.MethodGet, "/api/v1/spaces/"+spAny.Slug+"/asset-stores", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("reader GET stores expected 200, got %d", resp.StatusCode)
	}
	var listStoresOut struct {
		Items []corecloudassets.AssetStore `json:"items"`
	}
	_ = json.Unmarshal(raw, &listStoresOut)
	if len(listStoresOut.Items) != 1 || listStoresOut.Items[0].ID != davStore.ID {
		t.Fatalf("unexpected listed stores: %+v", listStoresOut.Items)
	}

	// --- 2. TEST CONNECTION ENDPOINT (OK, AUTH FAIL, CROSS-SPACE 404, ACL) ---
	resp, _ = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/spaces/no-such/asset-stores/"+davStore.ID+"/test", nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("test missing space expected 404, got %d", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, reader, http.MethodPost, "/api/v1/spaces/"+spAny.Slug+"/asset-stores/"+davStore.ID+"/test", nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("reader test store expected 403, got %d", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/spaces/"+spAny.Slug+"/asset-stores/00000000-0000-0000-0000-000000000999/test", nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("test unknown store expected 404, got %d", resp.StatusCode)
	}
	// Cross-space store ID -> MUST return 404!
	resp, _ = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/spaces/"+spAny.Slug+"/asset-stores/"+localS3.ID+"/test", nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("cross-space test store expected 404, got %d", resp.StatusCode)
	}

	// Live WebDAV TestConnection succeeds!
	resp, raw = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/spaces/"+spAny.Slug+"/asset-stores/"+davStore.ID+"/test", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("live WebDAV test expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var testOut struct {
		StoreID   string `json:"store_id"`
		Provider  string `json:"provider"`
		OK        bool   `json:"ok"`
		Connected bool   `json:"connected"`
		Error     string `json:"error"`
	}
	_ = json.Unmarshal(raw, &testOut)
	if !testOut.OK || !testOut.Connected || testOut.StoreID != davStore.ID || testOut.Provider != "webdav" {
		t.Fatalf("unexpected successful testOut: %+v", testOut)
	}

	// Flip WebDAV server to return 401 -> TestConnection returns 200 with ok=false and error message!
	rejectAuth.Store(true)
	resp, raw = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/spaces/"+spAny.Slug+"/asset-stores/"+davStore.ID+"/test", nil)
	rejectAuth.Store(false)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("failed WebDAV probe expected 200 with ok=false, got %d: %s", resp.StatusCode, raw)
	}
	testOut = struct {
		StoreID   string `json:"store_id"`
		Provider  string `json:"provider"`
		OK        bool   `json:"ok"`
		Connected bool   `json:"connected"`
		Error     string `json:"error"`
	}{}
	_ = json.Unmarshal(raw, &testOut)
	if testOut.OK || testOut.Connected || testOut.Error == "" {
		t.Fatalf("expected ok=false with error message, got %+v", testOut)
	}

	// --- 3. SYNC STORE (LIVE ADAPTER + EXPLICIT REMOTE ITEMS) & SYNC RUNS ---
	resp, _ = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/asset-stores/00000000-0000-0000-0000-000000000999/sync", map[string]any{})
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("sync missing store expected 404, got %d", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, reader, http.MethodPost, "/api/v1/asset-stores/"+davStore.ID+"/sync", map[string]any{})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("reader sync store expected 403, got %d", resp.StatusCode)
	}

	// Sync #1: empty remote_items triggers SyncStore against live WebDAV server -> adds remote.txt!
	resp, raw = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/asset-stores/"+davStore.ID+"/sync", map[string]any{})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("live SyncStore expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var syncOut struct {
		Status           string `json:"status"`
		Trigger          string `json:"trigger"`
		FilesSynced      int    `json:"files_synced"`
		ConflictsCreated int    `json:"conflicts_created"`
		Stats            struct {
			Added int `json:"added"`
		} `json:"stats"`
	}
	_ = json.Unmarshal(raw, &syncOut)
	if syncOut.Status != "succeeded" || syncOut.Trigger != "manual" || syncOut.FilesSynced != 1 || syncOut.Stats.Added != 1 {
		t.Fatalf("unexpected live SyncStore output: %+v", syncOut)
	}

	// Sync #2: explicit remote_items adds a tracked contract file
	resp, raw = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/asset-stores/"+davStore.ID+"/sync", map[string]any{
		"trigger": "webhook",
		"remote_items": []map[string]any{
			{
				"external_id":  "ext-quote-1",
				"external_rev": "rev-1",
				"rel_path":     "contracts/quote.pdf",
				"size_bytes":   100,
				"sha256":       "sha-v1",
				"mime_type":    "application/pdf",
			},
		},
		"next_cursor": map[string]any{"seq": 2},
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("explicit remote_items sync expected 200, got %d: %s", resp.StatusCode, raw)
	}

	// Mark quote.pdf locally modified via PGCloudFileWriter (via service) and push rev-2 -> creates real conflict!
	// Look up the synced file ID via ListStorageEntries / SQL-free conflict path:
	// First trigger conflict by pushing a path-colliding remote file OR marking local modified.
	// Wait: pushing a SECOND external_id ("ext-quote-collision") at the SAME rel_path "contracts/quote.pdf"
	// triggers a real zero-silent-overwrite conflict purely via the HTTP API!
	resp, raw = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/asset-stores/"+davStore.ID+"/sync", map[string]any{
		"trigger": "webhook",
		"remote_items": []map[string]any{
			{
				"external_id":  "ext-quote-collision",
				"external_rev": "rev-2",
				"rel_path":     "contracts/quote.pdf",
				"size_bytes":   150,
				"sha256":       "sha-v2-remote",
				"mime_type":    "application/pdf",
			},
		},
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("conflict sync expected 200, got %d: %s", resp.StatusCode, raw)
	}
	syncOut = struct {
		Status           string `json:"status"`
		Trigger          string `json:"trigger"`
		FilesSynced      int    `json:"files_synced"`
		ConflictsCreated int    `json:"conflicts_created"`
		Stats            struct {
			Added int `json:"added"`
		} `json:"stats"`
	}{}
	_ = json.Unmarshal(raw, &syncOut)
	if syncOut.ConflictsCreated != 1 {
		t.Fatalf("expected conflicts_created=1, got %+v", syncOut)
	}

	// List sync runs: missing store -> 404, outsider -> 403, reader -> 200 with 3 runs!
	resp, _ = tk.AuthRequest(t, reader, http.MethodGet, "/api/v1/asset-stores/00000000-0000-0000-0000-000000000999/sync-runs", nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("GET missing store sync-runs expected 404, got %d", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, outsider, http.MethodGet, "/api/v1/asset-stores/"+davStore.ID+"/sync-runs", nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("outsider GET sync-runs expected 403, got %d", resp.StatusCode)
	}
	resp, raw = tk.AuthRequest(t, reader, http.MethodGet, "/api/v1/asset-stores/"+davStore.ID+"/sync-runs?limit=10", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("reader GET sync-runs expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var runsOut struct {
		Items []AssetSyncRunView `json:"items"`
	}
	_ = json.Unmarshal(raw, &runsOut)
	if len(runsOut.Items) != 3 {
		t.Fatalf("expected 3 sync runs, got %d", len(runsOut.Items))
	}

	// --- 4. CONFLICT CENTER LIST & RESOLVE + ACL ---
	resp, _ = tk.AuthRequest(t, reader, http.MethodGet, "/api/v1/spaces/no-such/asset-conflicts", nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("GET missing space conflicts expected 404, got %d", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, outsider, http.MethodGet, "/api/v1/spaces/"+spAny.Slug+"/asset-conflicts", nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("outsider GET conflicts expected 403, got %d", resp.StatusCode)
	}
	resp, raw = tk.AuthRequest(t, reader, http.MethodGet, "/api/v1/spaces/"+spAny.Slug+"/asset-conflicts", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("reader GET conflicts expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var conflictsOut struct {
		Items []corecloudassets.ConflictRecord `json:"items"`
	}
	_ = json.Unmarshal(raw, &conflictsOut)
	if len(conflictsOut.Items) != 2 {
		t.Fatalf("expected 2 conflict records (primary + copy), got %+v", conflictsOut.Items)
	}
	primaryFileID := ""
	for _, c := range conflictsOut.Items {
		if c.RelPath == "contracts/quote.pdf" {
			primaryFileID = c.ID
			break
		}
	}
	if primaryFileID == "" {
		t.Fatalf("primary file contracts/quote.pdf not found in conflicts: %+v", conflictsOut.Items)
	}

	// Resolve ACL & error checks
	resp, _ = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/spaces/no-such/asset-conflicts/"+primaryFileID+"/resolve", map[string]any{"resolution": "keep_remote"})
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("resolve missing space expected 404, got %d", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, reader, http.MethodPost, "/api/v1/spaces/"+spAny.Slug+"/asset-conflicts/"+primaryFileID+"/resolve", map[string]any{"resolution": "keep_remote"})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("reader resolve conflict expected 403, got %d", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/spaces/"+spAny.Slug+"/asset-conflicts/00000000-0000-0000-0000-000000000999/resolve", map[string]any{"resolution": "keep_remote"})
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("resolve unknown file expected 404, got %d", resp.StatusCode)
	}

	// Writer resolves conflict with keep_remote -> 200, then conflicts list is empty, re-resolve -> 409!
	resp, raw = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/spaces/"+spAny.Slug+"/asset-conflicts/"+primaryFileID+"/resolve", map[string]any{
		"resolution": "keep_remote",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("writer resolve conflict expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var resolvedRec corecloudassets.ConflictRecord
	_ = json.Unmarshal(raw, &resolvedRec)
	if resolvedRec.SyncState != "synced" || resolvedRec.SHA256 != "sha-v2-remote" {
		t.Fatalf("unexpected resolved record: %+v", resolvedRec)
	}
	resp, raw = tk.AuthRequest(t, reader, http.MethodGet, "/api/v1/spaces/"+spAny.Slug+"/asset-conflicts", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"items":[]`) {
		t.Fatalf("expected 0 remaining conflicts after resolve, got %d: %s", resp.StatusCode, raw)
	}
	resp, _ = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/spaces/"+spAny.Slug+"/asset-conflicts/"+primaryFileID+"/resolve", map[string]any{
		"resolution": "keep_local",
	})
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("re-resolving clean file expected 409, got %d", resp.StatusCode)
	}

	// --- 5. DELETE ASSET STORE (REQUIRES ADMIN PERMISSION!) ---
	resp, _ = tk.AuthRequest(t, tk.Owner, http.MethodDelete, "/api/v1/asset-stores/00000000-0000-0000-0000-000000000999", nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("DELETE missing store expected 404, got %d", resp.StatusCode)
	}
	// Writer (only PermWrite, NOT PermAdmin) MUST be denied -> 403!
	resp, _ = tk.AuthRequest(t, writer, http.MethodDelete, "/api/v1/asset-stores/"+davStore.ID, nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("writer DELETE store expected 403 (requires PermAdmin), got %d", resp.StatusCode)
	}
	// Owner (admin) deletes -> 200 {deleted: id}, second delete -> 404!
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodDelete, "/api/v1/asset-stores/"+davStore.ID, nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), davStore.ID) {
		t.Fatalf("owner DELETE store expected 200, got %d: %s", resp.StatusCode, raw)
	}
	resp, _ = tk.AuthRequest(t, tk.Owner, http.MethodDelete, "/api/v1/asset-stores/"+davStore.ID, nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("second DELETE store expected 404, got %d", resp.StatusCode)
	}
}
