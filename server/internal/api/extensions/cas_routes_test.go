package extensions

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	coreauth "github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/ext/registry"
	extwire "github.com/fdbase/fdbase/server/internal/ext/wire"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

type casTestExtension struct {
	slug   string
	scopes []string
}

func (e *casTestExtension) Manifest() *extsdk.ManifestV2 {
	return &extsdk.ManifestV2{
		SchemaVersion: extsdk.SchemaVersionV2,
		ID:            "fdbase." + e.slug,
		Slug:          e.slug,
		Version:       "1.0.0",
		Name:          map[string]string{"en": e.slug, "zh-CN": e.slug},
		Description:   map[string]string{"en": "cas test", "zh-CN": "cas test"},
		License:       "Apache-2.0",
		Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierSidecar, Transport: extsdk.TransportReverseWS},
		Permissions:   extsdk.Permissions{Scopes: e.scopes},
	}
}
func (e *casTestExtension) Init(context.Context, map[string]any) error { return nil }
func (e *casTestExtension) Start(context.Context) error                { return nil }
func (e *casTestExtension) Stop(context.Context) error                 { return nil }
func (e *casTestExtension) Health(context.Context) extsdk.HealthStatus {
	return extsdk.HealthStatus{Healthy: true, State: "ready"}
}

// fakeS3Server provides a minimal standard S3/RustFS HTTP backend to prove L2-CAS-01
// works identically over S3BlobStore (no public endpoint / no presign required) and LocalCASBlobStore.
func newFakeS3BlobStore(t *testing.T) drivers.BlobStore {
	t.Helper()
	var mu sync.RWMutex
	objects := make(map[string][]byte)
	contentTypes := make(map[string]string)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		key := strings.TrimPrefix(r.URL.Path, "/")
		switch r.Method {
		case http.MethodHead:
			mu.RLock()
			data, ok := objects[key]
			ct := contentTypes[key]
			mu.RUnlock()
			if !ok {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			if ct != "" {
				w.Header().Set("Content-Type", ct)
			}
			w.Header().Set("Content-Length", fmt.Sprintf("%d", len(data)))
			w.Header().Set("ETag", `"fake-etag"`)
			w.WriteHeader(http.StatusOK)
		case http.MethodPut:
			body, err := io.ReadAll(r.Body)
			if err != nil {
				w.WriteHeader(http.StatusInternalServerError)
				return
			}
			mu.Lock()
			objects[key] = body
			contentTypes[key] = r.Header.Get("Content-Type")
			mu.Unlock()
			w.Header().Set("ETag", `"fake-etag"`)
			w.WriteHeader(http.StatusOK)
		case http.MethodGet:
			mu.RLock()
			data, ok := objects[key]
			ct := contentTypes[key]
			mu.RUnlock()
			if !ok {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			if ct != "" {
				w.Header().Set("Content-Type", ct)
			}
			if rng := r.Header.Get("Range"); rng != "" {
				start, end, hasRange, err := drivers.ParseHTTPByteRange(rng, int64(len(data)))
				if err != nil {
					w.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
					return
				}
				if hasRange {
					slice := data[start : end+1]
					w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, end, len(data)))
					w.Header().Set("Content-Length", fmt.Sprintf("%d", len(slice)))
					w.WriteHeader(http.StatusPartialContent)
					_, _ = w.Write(slice)
					return
				}
			}
			w.Header().Set("Content-Length", fmt.Sprintf("%d", len(data)))
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(data)
		case http.MethodDelete:
			mu.Lock()
			delete(objects, key)
			delete(contentTypes, key)
			mu.Unlock()
			w.WriteHeader(http.StatusNoContent)
		default:
			w.WriteHeader(http.StatusMethodNotAllowed)
		}
	}))
	t.Cleanup(srv.Close)

	s3bs, err := drivers.NewS3BlobStore(drivers.S3BlobStoreConfig{
		Endpoint:        srv.URL,
		Region:          "us-east-1",
		Bucket:          "fdbase-test",
		AccessKeyID:     "rustfsadmin",
		SecretAccessKey: "rustfsadmin",
		UsePathStyle:    true,
		AllowLoopback:   true,
	})
	if err != nil {
		t.Fatalf("NewS3BlobStore: %v", err)
	}
	return s3bs
}

func sha256Of(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func TestPluginCAS_DualBackends_EndToEndAndIsolation(t *testing.T) {
	ctx := context.Background()
	orgID := "org-cas-001"
	const (
		tokAlphaRaw    = "fdb_tok_alpha"
		tokBetaRaw     = "fdb_tok_beta"
		tokReadOnlyRaw = "fdb_tok_alpha_ro"
		tokMemberRaw   = "fdb_tok_member"
	)
	tokenMap := map[string]coreauth.Principal{
		tokAlphaRaw: {
			User:   coreauth.User{ID: "u-owner", OrgID: orgID, Role: coreauth.RoleOwner, Status: coreauth.StatusActive},
			Scopes: []string{"ext:manage:ext-alpha"},
		},
		tokBetaRaw: {
			User:   coreauth.User{ID: "u-owner", OrgID: orgID, Role: coreauth.RoleOwner, Status: coreauth.StatusActive},
			Scopes: []string{"ext:manage:ext-beta"},
		},
		tokReadOnlyRaw: {
			User:   coreauth.User{ID: "u-owner", OrgID: orgID, Role: coreauth.RoleOwner, Status: coreauth.StatusActive},
			Scopes: []string{"ext:manage:ext-alpha", ScopeBlobCASRead},
		},
		tokMemberRaw: {
			User:   coreauth.User{ID: "u-member", OrgID: orgID, Role: coreauth.RoleMember, Status: coreauth.StatusActive},
			Scopes: []string{"ext:manage:ext-alpha"},
		},
	}
	verifyTok := func(_ context.Context, raw string) (coreauth.Principal, error) {
		p, ok := tokenMap[raw]
		if !ok {
			return coreauth.Principal{}, coreauth.ErrUnauthorized
		}
		return p, nil
	}

	reg := registry.New()
	if err := reg.Register(&casTestExtension{
		slug:   "ext-alpha",
		scopes: []string{ScopeBlobCASRead, ScopeBlobCASWrite, ScopeBlobCASGC},
	}); err != nil {
		t.Fatalf("register ext-alpha: %v", err)
	}
	if err := reg.Register(&casTestExtension{
		slug:   "ext-beta",
		scopes: []string{ScopeBlobCASRead, ScopeBlobCASWrite}, // No blob:cas_gc!
	}); err != nil {
		t.Fatalf("register ext-beta: %v", err)
	}

	localBS, err := drivers.NewLocalCASBlobStore(t.TempDir())
	if err != nil {
		t.Fatalf("NewLocalCASBlobStore: %v", err)
	}
	t.Cleanup(func() { _ = localBS.Close() })
	s3BS := newFakeS3BlobStore(t)

	backends := []struct {
		name string
		bs   drivers.BlobStore
	}{
		{name: "local-cas", bs: localBS},
		{name: "s3-rustfs-no-presign", bs: s3BS},
	}

	for _, bc := range backends {
		t.Run(bc.name, func(t *testing.T) {
			stageRoot := t.TempDir()
			h := &Handler{
				PluginTokenVerifier: verifyTok,
				ExtRegistry:         reg,
				BlobStore:           bc.bs,
				BlobDataDir:         stageRoot,
				PluginCASMaxBytes:   1 << 20, // 1 MiB for fast overflow & >512 KiB temp-file spill tests
			}
			r := mountExtensionsRouter(h)

			// Seed a core space blob with the same digest to guarantee plugin DELETE never touches mod-kb blobs.
			payload := []byte("hello-l2-cas-01-stream-content-0123456789")
			digest := sha256Of(payload)
			coreKey := drivers.CASBlobKey(orgID, digest)
			if _, err := bc.bs.Put(ctx, coreKey, bytes.NewReader(payload), int64(len(payload)), "application/octet-stream"); err != nil {
				t.Fatalf("seed core CAS blob: %v", err)
			}

			baseURL := "/api/v1/ext/cas/" + orgID + "/" + digest

			// 1. Auth fail-closed checks: missing token -> 401, invalid token -> 401, member role -> 403, cross-tenant org_id -> 403, cross-plugin slug -> 403.
			rec := httptest.NewRecorder()
			r.ServeHTTP(rec, httptest.NewRequest(http.MethodHead, baseURL, nil))
			if rec.Code != http.StatusUnauthorized {
				t.Fatalf("missing token expected 401, got %d", rec.Code)
			}

			reqBadTok := httptest.NewRequest(http.MethodHead, baseURL, nil)
			reqBadTok.Header.Set(extwire.HeaderPluginToken, "invalid-token")
			rec = httptest.NewRecorder()
			r.ServeHTTP(rec, reqBadTok)
			if rec.Code != http.StatusUnauthorized {
				t.Fatalf("invalid token expected 401, got %d", rec.Code)
			}

			reqMember := httptest.NewRequest(http.MethodHead, baseURL, nil)
			reqMember.Header.Set(extwire.HeaderPluginToken, tokMemberRaw)
			rec = httptest.NewRecorder()
			r.ServeHTTP(rec, reqMember)
			if rec.Code != http.StatusForbidden {
				t.Fatalf("member token expected 403, got %d", rec.Code)
			}

			reqCrossTenant := httptest.NewRequest(http.MethodHead, "/api/v1/ext/cas/other-org-id/"+digest, nil)
			reqCrossTenant.Header.Set(extwire.HeaderPluginToken, tokAlphaRaw)
			rec = httptest.NewRecorder()
			r.ServeHTTP(rec, reqCrossTenant)
			if rec.Code != http.StatusForbidden {
				t.Fatalf("cross-tenant org_id expected 403, got %d body=%s", rec.Code, rec.Body.String())
			}

			reqCrossSlug := httptest.NewRequest(http.MethodHead, baseURL, nil)
			reqCrossSlug.Header.Set(extwire.HeaderPluginToken, tokAlphaRaw)
			reqCrossSlug.Header.Set("X-FDBase-Plugin-Slug", "ext-beta")
			rec = httptest.NewRecorder()
			r.ServeHTTP(rec, reqCrossSlug)
			if rec.Code != http.StatusForbidden {
				t.Fatalf("cross-plugin slug expected 403, got %d body=%s", rec.Code, rec.Body.String())
			}

			// 2. HEAD before PUT -> 404 (must NOT see core space blob of identical sha256).
			reqHead := httptest.NewRequest(http.MethodHead, baseURL, nil)
			reqHead.Header.Set(extwire.HeaderPluginToken, tokAlphaRaw)
			rec = httptest.NewRecorder()
			r.ServeHTTP(rec, reqHead)
			if rec.Code != http.StatusNotFound {
				t.Fatalf("HEAD before PUT expected 404 (isolated from core blobs), got %d", rec.Code)
			}

			// 3. Token with explicit blob:cas_read cannot PUT -> 403.
			reqRoPut := httptest.NewRequest(http.MethodPut, baseURL, bytes.NewReader(payload))
			reqRoPut.Header.Set(extwire.HeaderPluginToken, tokReadOnlyRaw)
			rec = httptest.NewRecorder()
			r.ServeHTTP(rec, reqRoPut)
			if rec.Code != http.StatusForbidden {
				t.Fatalf("read-only CAS token PUT expected 403, got %d", rec.Code)
			}

			// 4. PUT with tampered content (SHA-256 mismatch) -> 400 and zero persistence.
			reqTamper := httptest.NewRequest(http.MethodPut, baseURL, bytes.NewReader([]byte("tampered-bytes")))
			reqTamper.Header.Set(extwire.HeaderPluginToken, tokAlphaRaw)
			rec = httptest.NewRecorder()
			r.ServeHTTP(rec, reqTamper)
			if rec.Code != http.StatusBadRequest {
				t.Fatalf("tampered SHA-256 PUT expected 400, got %d body=%s", rec.Code, rec.Body.String())
			}

			// 5. PUT exceeding PluginCASMaxBytes (1 MiB) -> 413.
			oversized := bytes.Repeat([]byte("A"), (1<<20)+16)
			reqBig := httptest.NewRequest(http.MethodPut, "/api/v1/ext/cas/"+orgID+"/"+sha256Of(oversized), bytes.NewReader(oversized))
			reqBig.Header.Set(extwire.HeaderPluginToken, tokAlphaRaw)
			rec = httptest.NewRecorder()
			r.ServeHTTP(rec, reqBig)
			if rec.Code != http.StatusRequestEntityTooLarge {
				t.Fatalf("oversized PUT expected 413, got %d body=%s", rec.Code, rec.Body.String())
			}

			// 6. Valid PUT -> 201 Created, then repeat PUT -> 200 OK (existed=true).
			reqPut := httptest.NewRequest(http.MethodPut, baseURL, bytes.NewReader(payload))
			reqPut.Header.Set(extwire.HeaderPluginToken, tokAlphaRaw)
			reqPut.Header.Set("Content-Type", "message/rfc822")
			rec = httptest.NewRecorder()
			r.ServeHTTP(rec, reqPut)
			if rec.Code != http.StatusCreated {
				t.Fatalf("PUT expected 201, got %d body=%s", rec.Code, rec.Body.String())
			}
			var putResp pluginCASPutResponse
			if err := json.Unmarshal(rec.Body.Bytes(), &putResp); err != nil {
				t.Fatalf("decode PUT response: %v", err)
			}
			wantKey := "blobs/" + orgID + "/ext/ext-alpha/" + digest[:2] + "/" + digest
			if putResp.Key != wantKey || putResp.Existed || putResp.SizeBytes != int64(len(payload)) {
				t.Fatalf("unexpected PUT response: %+v", putResp)
			}

			reqPutAgain := httptest.NewRequest(http.MethodPut, baseURL, bytes.NewReader(payload))
			reqPutAgain.Header.Set(extwire.HeaderPluginToken, tokAlphaRaw)
			rec = httptest.NewRecorder()
			r.ServeHTTP(rec, reqPutAgain)
			if rec.Code != http.StatusOK {
				t.Fatalf("idempotent PUT expected 200, got %d body=%s", rec.Code, rec.Body.String())
			}
			if err := json.Unmarshal(rec.Body.Bytes(), &putResp); err != nil || !putResp.Existed {
				t.Fatalf("idempotent PUT expected existed=true, got %+v err=%v", putResp, err)
			}

			// 7. HEAD after PUT -> 200 OK with X-Blob-Size & ETag; ext-beta still sees 404 (cross-plugin prefix isolation).
			reqHead2 := httptest.NewRequest(http.MethodHead, baseURL, nil)
			reqHead2.Header.Set(extwire.HeaderPluginToken, tokAlphaRaw)
			rec = httptest.NewRecorder()
			r.ServeHTTP(rec, reqHead2)
			if rec.Code != http.StatusOK || rec.Header().Get("X-Blob-Size") != fmt.Sprintf("%d", len(payload)) {
				t.Fatalf("HEAD expected 200 with X-Blob-Size=%d, got code=%d hdr=%v", len(payload), rec.Code, rec.Header())
			}

			reqBetaHead := httptest.NewRequest(http.MethodHead, baseURL, nil)
			reqBetaHead.Header.Set(extwire.HeaderPluginToken, tokBetaRaw)
			rec = httptest.NewRecorder()
			r.ServeHTTP(rec, reqBetaHead)
			if rec.Code != http.StatusNotFound {
				t.Fatalf("ext-beta HEAD of ext-alpha object expected 404, got %d", rec.Code)
			}

			// 8. GET full stream -> 200 OK + GET Range -> 206 Partial Content + bad Range -> 416.
			reqGet := httptest.NewRequest(http.MethodGet, baseURL, nil)
			reqGet.Header.Set(extwire.HeaderPluginToken, tokAlphaRaw)
			rec = httptest.NewRecorder()
			r.ServeHTTP(rec, reqGet)
			if rec.Code != http.StatusOK || !bytes.Equal(rec.Body.Bytes(), payload) {
				t.Fatalf("GET expected 200 with exact payload, got code=%d len=%d", rec.Code, rec.Body.Len())
			}

			reqRange := httptest.NewRequest(http.MethodGet, baseURL, nil)
			reqRange.Header.Set(extwire.HeaderPluginToken, tokAlphaRaw)
			reqRange.Header.Set("Range", "bytes=6-14")
			rec = httptest.NewRecorder()
			r.ServeHTTP(rec, reqRange)
			if rec.Code != http.StatusPartialContent || rec.Body.String() != string(payload[6:15]) {
				t.Fatalf("GET Range expected 206 %q, got code=%d body=%q", string(payload[6:15]), rec.Code, rec.Body.String())
			}

			reqBadRange := httptest.NewRequest(http.MethodGet, baseURL, nil)
			reqBadRange.Header.Set(extwire.HeaderPluginToken, tokAlphaRaw)
			reqBadRange.Header.Set("Range", "bytes=9999-10000")
			rec = httptest.NewRecorder()
			r.ServeHTTP(rec, reqBadRange)
			if rec.Code != http.StatusRequestedRangeNotSatisfiable {
				t.Fatalf("bad Range expected 416, got %d", rec.Code)
			}

			// 9. Large stream (> 512 KiB temp-file spill path) verifies, round-trips cleanly,
			//    uses controlled .cas-staging directory, and leaves 0 residual temp files.
			largePayload := bytes.Repeat([]byte("0123456789abcdef"), 40*1024) // 640 KiB
			largeDigest := sha256Of(largePayload)
			largeURL := "/api/v1/ext/cas/" + orgID + "/" + largeDigest
			reqLargePut := httptest.NewRequest(http.MethodPut, largeURL, bytes.NewReader(largePayload))
			reqLargePut.Header.Set(extwire.HeaderPluginToken, tokAlphaRaw)
			rec = httptest.NewRecorder()
			r.ServeHTTP(rec, reqLargePut)
			if rec.Code != http.StatusCreated {
				t.Fatalf("large spill PUT expected 201, got %d body=%s", rec.Code, rec.Body.String())
			}
			stageEntries, stageErr := os.ReadDir(filepath.Join(stageRoot, ".cas-staging"))
			if stageErr != nil {
				t.Fatalf("expected controlled .cas-staging directory to be used: %v", stageErr)
			}
			if len(stageEntries) != 0 {
				t.Fatalf("expected 0 residual staging files, got %d", len(stageEntries))
			}
			reqLargeGet := httptest.NewRequest(http.MethodGet, largeURL, nil)
			reqLargeGet.Header.Set(extwire.HeaderPluginToken, tokAlphaRaw)
			rec = httptest.NewRecorder()
			r.ServeHTTP(rec, reqLargeGet)
			if rec.Code != http.StatusOK || !bytes.Equal(rec.Body.Bytes(), largePayload) {
				t.Fatalf("large spill GET mismatch: code=%d len=%d", rec.Code, rec.Body.Len())
			}

			// 9b. Stored XSS defense (Blocker-M1): uploading text/html or image/svg+xml MUST NEVER echo executable MIME on GET.
			for _, evilMIME := range []string{"text/html; charset=utf-8", "image/svg+xml"} {
				evilBytes := []byte("<svg onload=alert(1)>" + evilMIME + "</svg>")
				evilURL := "/api/v1/ext/cas/" + orgID + "/" + sha256Of(evilBytes)
				putEvil := httptest.NewRequest(http.MethodPut, evilURL, bytes.NewReader(evilBytes))
				putEvil.Header.Set(extwire.HeaderPluginToken, tokAlphaRaw)
				putEvil.Header.Set("Content-Type", evilMIME)
				rec = httptest.NewRecorder()
				r.ServeHTTP(rec, putEvil)
				if rec.Code != http.StatusCreated {
					t.Fatalf("evil MIME PUT (%s) expected 201, got %d", evilMIME, rec.Code)
				}
				getEvil := httptest.NewRequest(http.MethodGet, evilURL, nil)
				getEvil.Header.Set(extwire.HeaderPluginToken, tokAlphaRaw)
				rec = httptest.NewRecorder()
				r.ServeHTTP(rec, getEvil)
				if rec.Code != http.StatusOK {
					t.Fatalf("evil MIME GET (%s) expected 200, got %d", evilMIME, rec.Code)
				}
				if gotCT := rec.Header().Get("Content-Type"); gotCT != "application/octet-stream" {
					t.Fatalf("SECURITY FAILURE: GET echoed Content-Type %q for uploaded %q, want application/octet-stream", gotCT, evilMIME)
				}
				if rec.Header().Get("Content-Disposition") != "attachment" ||
					rec.Header().Get("X-Frame-Options") != "DENY" ||
					rec.Header().Get("X-Content-Type-Options") != "nosniff" ||
					!strings.Contains(rec.Header().Get("Content-Security-Policy"), "sandbox") {
					t.Fatalf("SECURITY FAILURE: missing anti-XSS headers on GET: %v", rec.Header())
				}
			}

			// 10. Manifest without blob:cas_gc cannot DELETE -> 403 (ext-beta), whereas ext-alpha succeeds -> 204
			//     and core space blob remains 100% untouched.
			reqBetaDel := httptest.NewRequest(http.MethodDelete, baseURL, nil)
			reqBetaDel.Header.Set(extwire.HeaderPluginToken, tokBetaRaw)
			rec = httptest.NewRecorder()
			r.ServeHTTP(rec, reqBetaDel)
			if rec.Code != http.StatusForbidden {
				t.Fatalf("ext-beta DELETE without blob:cas_gc expected 403, got %d", rec.Code)
			}

			reqAlphaDel := httptest.NewRequest(http.MethodDelete, baseURL, nil)
			reqAlphaDel.Header.Set(extwire.HeaderPluginToken, tokAlphaRaw)
			rec = httptest.NewRecorder()
			r.ServeHTTP(rec, reqAlphaDel)
			if rec.Code != http.StatusNoContent {
				t.Fatalf("ext-alpha DELETE expected 204, got %d body=%s", rec.Code, rec.Body.String())
			}

			// Core space blob MUST still exist.
			if _, err := bc.bs.Stat(ctx, coreKey); err != nil {
				t.Fatalf("core space blob was unexpectedly affected by plugin DELETE: %v", err)
			}
		})
	}
}

func TestPluginCAS_RealPGAuthIntegration(t *testing.T) {
	ctx := context.Background()
	authSvc := openIsolatedExtensionsAuthPG(t)
	boot, err := authSvc.Bootstrap(ctx, coreauth.BootstrapInput{
		OrgName:     "CAS PG Org",
		Username:    "caspgowner",
		DisplayName: "CAS PG Owner",
		Password:    "StrongPass!1234",
	})
	if err != nil {
		t.Fatalf("Bootstrap: %v", err)
	}
	tok, err := authSvc.CreateAPIToken(ctx, boot.User, "ext-mail-archive-cas", []string{"ext:manage:ext-mail-archive", ScopeBlobCASWrite, ScopeBlobCASRead}, nil)
	if err != nil {
		t.Fatalf("CreateAPIToken: %v", err)
	}
	h := &Handler{Auth: authSvc, BlobDataDir: t.TempDir()}
	t.Cleanup(func() { _ = h.Close() })
	r := mountExtensionsRouter(h)

	payload := []byte("pg-backed-cas-roundtrip")
	digest := sha256Of(payload)
	url := "/api/v1/ext/cas/" + boot.User.OrgID + "/" + digest

	reqPut := httptest.NewRequest(http.MethodPut, url, bytes.NewReader(payload))
	reqPut.Header.Set(extwire.HeaderPluginToken, tok.RawToken)
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, reqPut)
	if rec.Code != http.StatusCreated {
		t.Fatalf("PG-backed PUT expected 201, got %d body=%s", rec.Code, rec.Body.String())
	}

	reqCross := httptest.NewRequest(http.MethodGet, "/api/v1/ext/cas/wrong-org/"+digest, nil)
	reqCross.Header.Set(extwire.HeaderPluginToken, tok.RawToken)
	rec = httptest.NewRecorder()
	r.ServeHTTP(rec, reqCross)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("PG-backed cross-tenant GET expected 403, got %d", rec.Code)
	}
}

func TestPluginCAS_UnregisteredSidecar_FailClosedScopes(t *testing.T) {
	orgID := "org-unreg"
	payload := []byte("unregistered-sidecar-blob")
	digest := sha256Of(payload)
	url := "/api/v1/ext/cas/" + orgID + "/" + digest

	tokens := map[string]coreauth.Principal{
		"tok-no-cas": {
			User:   coreauth.User{ID: "u1", OrgID: orgID, Role: coreauth.RoleOwner, Status: coreauth.StatusActive},
			Scopes: []string{"ext:manage:ext-unreg"},
		},
		"tok-write-only": {
			User:   coreauth.User{ID: "u1", OrgID: orgID, Role: coreauth.RoleOwner, Status: coreauth.StatusActive},
			Scopes: []string{"ext:manage:ext-unreg", ScopeBlobCASWrite},
		},
		"tok-with-gc": {
			User:   coreauth.User{ID: "u1", OrgID: orgID, Role: coreauth.RoleOwner, Status: coreauth.StatusActive},
			Scopes: []string{"ext:manage:ext-unreg", ScopeBlobCASWrite, ScopeBlobCASGC},
		},
	}
	h := &Handler{
		PluginTokenVerifier: func(_ context.Context, raw string) (coreauth.Principal, error) {
			p, ok := tokens[raw]
			if !ok {
				return coreauth.Principal{}, coreauth.ErrUnauthorized
			}
			return p, nil
		},
		BlobDataDir: t.TempDir(),
	}
	t.Cleanup(func() { _ = h.Close() })
	r := mountExtensionsRouter(h)

	// 1. Unregistered plugin without explicit blob:cas_* scope MUST be rejected fail-closed on HEAD/PUT/DELETE.
	for _, method := range []string{http.MethodHead, http.MethodPut, http.MethodDelete} {
		var body io.Reader
		if method == http.MethodPut {
			body = bytes.NewReader(payload)
		}
		req := httptest.NewRequest(method, url, body)
		req.Header.Set(extwire.HeaderPluginToken, "tok-no-cas")
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, req)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("unregistered %s without blob:cas_* expected 403, got %d", method, rec.Code)
		}
	}

	// 2. Explicit blob:cas_write allows PUT + GET, but still denies DELETE (403).
	reqPut := httptest.NewRequest(http.MethodPut, url, bytes.NewReader(payload))
	reqPut.Header.Set(extwire.HeaderPluginToken, "tok-write-only")
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, reqPut)
	if rec.Code != http.StatusCreated {
		t.Fatalf("explicit blob:cas_write PUT expected 201, got %d body=%s", rec.Code, rec.Body.String())
	}
	reqDelDenied := httptest.NewRequest(http.MethodDelete, url, nil)
	reqDelDenied.Header.Set(extwire.HeaderPluginToken, "tok-write-only")
	rec = httptest.NewRecorder()
	r.ServeHTTP(rec, reqDelDenied)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("explicit blob:cas_write DELETE without blob:cas_gc expected 403, got %d", rec.Code)
	}

	// 3. Explicit blob:cas_gc allows DELETE -> 204.
	reqDelOK := httptest.NewRequest(http.MethodDelete, url, nil)
	reqDelOK.Header.Set(extwire.HeaderPluginToken, "tok-with-gc")
	rec = httptest.NewRecorder()
	r.ServeHTTP(rec, reqDelOK)
	if rec.Code != http.StatusNoContent {
		t.Fatalf("explicit blob:cas_gc DELETE expected 204, got %d", rec.Code)
	}
}

func TestPluginCAS_FailClosedWhenAuthNil(t *testing.T) {
	r := mountExtensionsRouter(&Handler{BlobDataDir: t.TempDir()})
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, httptest.NewRequest(http.MethodHead, "/api/v1/ext/cas/org1/"+sha256Of([]byte("x")), nil))
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 when Auth is nil, got %d", rec.Code)
	}
}

func TestPluginCAS_DeleteBlocksReferencedObject_409ConflictAndFailClosed(t *testing.T) {
	const orgID = "00000000-0000-0000-0000-000000000010"
	payload := []byte("referenced-meeting-recording-chunk")
	digest := sha256Of(payload)
	url := fmt.Sprintf("/api/v1/ext/cas/%s/%s", orgID, digest)

	h := &Handler{
		PluginTokenVerifier: func(_ context.Context, raw string) (coreauth.Principal, error) {
			if raw != "tok-gc" {
				return coreauth.Principal{}, coreauth.ErrUnauthorized
			}
			return coreauth.Principal{
				User:   coreauth.User{ID: "u1", OrgID: orgID, Role: coreauth.RoleOwner, Status: coreauth.StatusActive},
				Scopes: []string{"ext:manage:workspace-meetings", ScopeBlobCASWrite, ScopeBlobCASGC},
			}, nil
		},
		BlobDataDir: t.TempDir(),
	}
	t.Cleanup(func() { _ = h.Close() })

	var (
		refActive = true
		refErr    error
	)
	h.SetCASReferenceChecker(func(_ context.Context, gotOrg, gotSlug, gotKey, gotSHA string) (bool, error) {
		if gotOrg != orgID || gotSlug != "workspace-meetings" || gotSHA != digest || !strings.Contains(gotKey, "/ext/workspace-meetings/") {
			return false, fmt.Errorf("unexpected reference checker args: org=%s slug=%s key=%s sha=%s", gotOrg, gotSlug, gotKey, gotSHA)
		}
		return refActive, refErr
	})

	r := mountExtensionsRouter(h)

	// Upload object first.
	reqPut := httptest.NewRequest(http.MethodPut, url, bytes.NewReader(payload))
	reqPut.Header.Set(extwire.HeaderPluginToken, "tok-gc")
	recPut := httptest.NewRecorder()
	r.ServeHTTP(recPut, reqPut)
	if recPut.Code != http.StatusCreated {
		t.Fatalf("PUT expected 201, got %d body=%s", recPut.Code, recPut.Body.String())
	}

	// 1) Active reference -> DELETE MUST return 409 Conflict and preserve object!
	reqDel := httptest.NewRequest(http.MethodDelete, url, nil)
	reqDel.Header.Set(extwire.HeaderPluginToken, "tok-gc")
	recDel := httptest.NewRecorder()
	r.ServeHTTP(recDel, reqDel)
	if recDel.Code != http.StatusConflict {
		t.Fatalf("DELETE of referenced CAS object expected 409 Conflict, got %d body=%s", recDel.Code, recDel.Body.String())
	}

	// Object must still be readable!
	reqHead := httptest.NewRequest(http.MethodHead, url, nil)
	reqHead.Header.Set(extwire.HeaderPluginToken, "tok-gc")
	recHead := httptest.NewRecorder()
	r.ServeHTTP(recHead, reqHead)
	if recHead.Code != http.StatusOK {
		t.Fatalf("expected referenced CAS object preserved (200), got %d", recHead.Code)
	}

	// 2) Reference check DB failure -> fail-closed 503 Service Unavailable (never deletes on error!).
	refErr = fmt.Errorf("pg unavailable")
	reqDelErr := httptest.NewRequest(http.MethodDelete, url, nil)
	reqDelErr.Header.Set(extwire.HeaderPluginToken, "tok-gc")
	recDelErr := httptest.NewRecorder()
	r.ServeHTTP(recDelErr, reqDelErr)
	if recDelErr.Code != http.StatusServiceUnavailable {
		t.Fatalf("DELETE on reference-check error expected 503 fail-closed, got %d", recDelErr.Code)
	}

	// 3) Once active reference is cleared -> DELETE returns 204 No Content and removes object.
	refErr = nil
	refActive = false
	reqDelOK := httptest.NewRequest(http.MethodDelete, url, nil)
	reqDelOK.Header.Set(extwire.HeaderPluginToken, "tok-gc")
	recDelOK := httptest.NewRecorder()
	r.ServeHTTP(recDelOK, reqDelOK)
	if recDelOK.Code != http.StatusNoContent {
		t.Fatalf("DELETE of unreferenced CAS object expected 204, got %d", recDelOK.Code)
	}
}
