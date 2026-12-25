package wire

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestPeerHTTPProxy_StripsCredentialsSpoofHeadersAndSensitiveResponseHeaders(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	container := extruntime.NewContainer()
	defer func() { _ = container.Shutdown(context.Background()) }()

	hub := NewHub(HubOptions{})
	hub.BindRuntime(BindOptions{Container: container})
	defer func() { _ = hub.Close() }()

	sock := newShortSocketPath(t)
	srv, err := ListenUDS(sock, hub, PeerOptions{})
	if err != nil {
		t.Fatalf("ListenUDS: %v", err)
	}
	defer func() { _ = srv.Close() }()

	var mu sync.Mutex
	var capturedHeaders map[string]string

	pluginPeer, err := DialUDS(ctx, sock, PeerOptions{
		Handler: func(_ context.Context, method string, params json.RawMessage, _ []AttachmentRef) (json.RawMessage, []AttachmentRef, error) {
			if method != MethodHTTPInvoke {
				return nil, nil, &RPCError{Code: CodeMethodNotFound, Message: "unsupported"}
			}
			var req HTTPInvokeParams
			if err := json.Unmarshal(params, &req); err != nil {
				return nil, nil, &RPCError{Code: CodeInvalidParams, Message: err.Error()}
			}
			mu.Lock()
			capturedHeaders = make(map[string]string, len(req.Headers))
			for k, v := range req.Headers {
				capturedHeaders[strings.ToLower(k)] = v
			}
			mu.Unlock()

			resRaw, _ := json.Marshal(HTTPInvokeResult{
				StatusCode: http.StatusOK,
				Headers: map[string]string{
					"Content-Type":                     "application/json",
					"X-Plugin-Reply":                   "clean-ok",
					"Set-Cookie":                       "fdbase_session=evil-hijack; Path=/",
					"Access-Control-Allow-Origin":      "*",
					"Access-Control-Allow-Credentials": "true",
					"Content-Security-Policy":          "default-src *",
					"X-Frame-Options":                  "ALLOWALL",
					"Connection":                       "keep-alive",
				},
				Body: json.RawMessage(`{"ok":true}`),
			})
			return resRaw, nil, nil
		},
	})
	if err != nil {
		t.Fatalf("DialUDS: %v", err)
	}
	defer func() { _ = pluginPeer.Close() }()

	regPayload, _ := json.Marshal(RegisterParams{
		PluginSlug:   "ext-sec-proxy",
		Version:      "1.0.0",
		Capabilities: []string{MethodHTTPInvoke},
		Manifest: &extsdk.ManifestV2{
			SchemaVersion: extsdk.SchemaVersionV2,
			ID:            "test.ext-sec-proxy",
			Slug:          "ext-sec-proxy",
			Version:       "1.0.0",
			Name:          map[string]string{"en": "Sec Proxy Test"},
			License:       "Apache-2.0",
			Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierSidecar, Transport: extsdk.TransportUnixSocket},
			Provides:      []string{MethodHTTPInvoke},
		},
	})
	if _, _, err := pluginPeer.Call(ctx, MethodPluginRegister, regPayload); err != nil {
		t.Fatalf("plugin.register failed: %v", err)
	}

	req := httptest.NewRequest(http.MethodPost, "/api/v1/ext/routes/ext-sec-proxy/echo", strings.NewReader(`{"hello":"world"}`))
	req.Header.Set("Authorization", "Bearer fdb_live_secret_token")
	req.Header.Set("Cookie", "fdbase_session=secret_session_cookie")
	req.Header.Set("X-FDBase-Plugin-Token", "plugin-secret-tok")
	req.Header.Set("X-FDBase-Setup-Token", "setup-secret-tok")
	req.Header.Set("X-FDBase-Org-Id", "spoofed-org-id")
	req.Header.Set("X-FDBase-User-Id", "spoofed-user-id")
	req.Header.Set("X-FDBase-User-Role", "owner")
	req.Header.Set("X-FDBase-Space-Slug", "spoofed-space")
	req.Header.Set("X-Custom-Trace", "trace-123")

	rec := httptest.NewRecorder()
	container.Router().ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 OK, got %d: %s", rec.Code, rec.Body.String())
	}

	// 1. Verify NO credential or spoofed identity headers ever reached the external peer.
	mu.Lock()
	gotHdrs := capturedHeaders
	mu.Unlock()
	for _, forbidden := range []string{
		"authorization",
		"cookie",
		"x-fdbase-plugin-token",
		"x-fdbase-setup-token",
		"x-fdbase-org-id",
		"x-fdbase-user-id",
		"x-fdbase-user-role",
		"x-fdbase-space-slug",
	} {
		if v, exists := gotHdrs[forbidden]; exists {
			t.Fatalf("SECURITY VIOLATION: forbidden request header %q=%q leaked to external peer", forbidden, v)
		}
	}
	if gotHdrs["x-custom-trace"] != "trace-123" {
		t.Fatalf("expected benign header X-Custom-Trace=trace-123 to be forwarded, got %+v", gotHdrs)
	}

	// 2. Verify sensitive response headers from the external peer are strictly stripped.
	for _, stripped := range []string{
		"Set-Cookie",
		"Access-Control-Allow-Origin",
		"Access-Control-Allow-Credentials",
		"Content-Security-Policy",
		"X-Frame-Options",
	} {
		if v := rec.Header().Get(stripped); v != "" {
			t.Fatalf("SECURITY VIOLATION: forbidden response header %q=%q was not stripped", stripped, v)
		}
	}
	if rec.Header().Get("X-Plugin-Reply") != "clean-ok" {
		t.Fatalf("expected benign response header X-Plugin-Reply=clean-ok, got %q", rec.Header().Get("X-Plugin-Reply"))
	}
}

func TestPeerHTTPProxy_ForwardsAuthenticatedPrincipalSafely(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	container := extruntime.NewContainer()
	defer func() { _ = container.Shutdown(context.Background()) }()

	hub := NewHub(HubOptions{})
	hub.BindRuntime(BindOptions{Container: container})
	defer func() { _ = hub.Close() }()

	sock := newShortSocketPath(t)
	srv, err := ListenUDS(sock, hub, PeerOptions{})
	if err != nil {
		t.Fatalf("ListenUDS: %v", err)
	}
	defer func() { _ = srv.Close() }()

	var mu sync.Mutex
	var capturedPrincipal extsdk.Principal
	var capturedHeaders map[string]string

	pluginPeer, err := DialUDS(ctx, sock, PeerOptions{
		Handler: func(_ context.Context, method string, params json.RawMessage, _ []AttachmentRef) (json.RawMessage, []AttachmentRef, error) {
			if method != MethodHTTPInvoke {
				return nil, nil, &RPCError{Code: CodeMethodNotFound, Message: "unsupported"}
			}
			var req HTTPInvokeParams
			if err := json.Unmarshal(params, &req); err != nil {
				return nil, nil, &RPCError{Code: CodeInvalidParams, Message: err.Error()}
			}
			mu.Lock()
			capturedPrincipal = req.Principal
			capturedHeaders = req.Headers
			mu.Unlock()
			resRaw, _ := json.Marshal(HTTPInvokeResult{
				StatusCode: http.StatusOK,
				Body:       json.RawMessage(`{"ok":true}`),
			})
			return resRaw, nil, nil
		},
	})
	if err != nil {
		t.Fatalf("DialUDS: %v", err)
	}
	defer func() { _ = pluginPeer.Close() }()

	regPayload, _ := json.Marshal(RegisterParams{
		PluginSlug:   "ext-principal-proxy",
		Version:      "1.0.0",
		Capabilities: []string{MethodHTTPInvoke},
		Manifest: &extsdk.ManifestV2{
			SchemaVersion: extsdk.SchemaVersionV2,
			ID:            "test.ext-principal-proxy",
			Slug:          "ext-principal-proxy",
			Version:       "1.0.0",
			Name:          map[string]string{"en": "Principal Proxy Test"},
			License:       "Apache-2.0",
			Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierSidecar, Transport: extsdk.TransportUnixSocket},
			Provides:      []string{MethodHTTPInvoke},
		},
	})
	if _, _, err := pluginPeer.Call(ctx, MethodPluginRegister, regPayload); err != nil {
		t.Fatalf("plugin.register failed: %v", err)
	}

	// Attach verified Principal via context while sending forged X-FDBase-* headers.
	verifiedPrincipal := extsdk.Principal{
		UserID:     "usr-123",
		OrgID:      "org-456",
		Role:       extsdk.RoleMember,
		SpaceSlug:  "eng-docs",
		Scopes:     []string{"space:read"},
		SpaceRoles: map[string]string{"eng-docs": "write"},
	}
	req := httptest.NewRequest(http.MethodPost, "/api/v1/ext/routes/ext-principal-proxy/session", strings.NewReader(`{"rel_path":"spec.bin"}`))
	req = req.WithContext(extsdk.WithPrincipal(req.Context(), verifiedPrincipal))
	req.Header.Set("X-FDBase-User-Id", "forged-owner")
	req.Header.Set("X-FDBase-User-Role", "owner")
	req.Header.Set("X-FDBase-Space-Slug", "secret-board")

	rec := httptest.NewRecorder()
	container.Router().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 OK, got %d: %s", rec.Code, rec.Body.String())
	}

	mu.Lock()
	gotP := capturedPrincipal
	gotH := capturedHeaders
	mu.Unlock()

	if gotP.UserID != "usr-123" || gotP.OrgID != "org-456" || gotP.Role != extsdk.RoleMember || gotP.SpaceSlug != "eng-docs" {
		t.Fatalf("expected verified principal forwarded via http.invoke, got %+v", gotP)
	}
	if gotP.SpaceRoles["eng-docs"] != "write" {
		t.Fatalf("expected verified space_roles forwarded, got %+v", gotP.SpaceRoles)
	}
	for k := range gotH {
		if strings.HasPrefix(strings.ToLower(k), "x-fdbase-") {
			t.Fatalf("spoofed header %q leaked into http.invoke headers", k)
		}
	}
}
