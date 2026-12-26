package wire

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestPublicExtGuestRoutes_AllowlistStripCookiesAndScopedCSP(t *testing.T) {
	container := extruntime.NewContainer()
	defer container.Shutdown(context.Background())

	hub := NewHub(HubOptions{})
	hub.BindRuntime(BindOptions{Container: container})
	defer hub.Close()

	c1, c2 := net.Pipe()
	hub.AttachTransport(newUDSTransport(c1, 0, 0), PeerOptions{})

	var lastInvoke HTTPInvokeParams
	clientPeer := NewPeer(newUDSTransport(c2, 0, 0), PeerOptions{
		Handler: func(_ context.Context, method string, params json.RawMessage, _ []AttachmentRef) (json.RawMessage, []AttachmentRef, error) {
			if method == MethodHTTPInvoke {
				if err := json.Unmarshal(params, &lastInvoke); err != nil {
					return nil, nil, &RPCError{Code: CodeInvalidParams, Message: err.Error()}
				}
				res, _ := json.Marshal(HTTPInvokeResult{
					StatusCode: http.StatusOK,
					Headers:    map[string]string{"Content-Type": "text/html; charset=utf-8"},
					BodyText:   "<html><body>portal-ok</body></html>",
				})
				return res, nil, nil
			}
			return nil, nil, &RPCError{Code: CodeMethodNotFound, Message: method}
		},
	})
	defer clientPeer.Close()

	regRaw, _ := json.Marshal(RegisterParams{
		PluginSlug:   "ext-external-portal",
		Version:      "1.0.0",
		Capabilities: []string{MethodHTTPInvoke},
		PublicRoutes: []string{"/portal", "/api/disputes", "/api/signoff"},
		Manifest: &extsdk.ManifestV2{
			SchemaVersion: extsdk.SchemaVersionV2,
			ID:            "ext.external-portal",
			Slug:          "ext-external-portal",
			Version:       "1.0.0",
			Name:          map[string]string{"en": "External Portal"},
			License:       "Apache-2.0",
			Runtime: extsdk.RuntimeSpec{
				Tier:      extsdk.TierSidecar,
				Transport: extsdk.TransportReverseWS,
				Endpoint:  "ws://127.0.0.1:8080/api/v1/ext/wire/ws",
			},
		},
	})
	if _, _, err := clientPeer.Call(context.Background(), MethodPluginRegister, regRaw); err != nil {
		t.Fatalf("plugin.register: %v", err)
	}

	router := container.Router()

	// 1. Declared public route succeeds, strips host Cookie/Authorization, preserves X-Portal-Token,
	//    sets Principal.Role="guest" and scoped CSP allowing connect-src 'self'.
	req := httptest.NewRequest(http.MethodPost, "/public/ext/ext-external-portal/api/signoff?token=guest-tok", strings.NewReader(`{"ok":true}`))
	req.Header.Set("Cookie", "fdbase_session=secret-host-cookie")
	req.Header.Set("Authorization", "Bearer secret-host-bearer")
	req.Header.Set("X-Portal-Token", "guest-signed-token")
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 for declared public route, got %d body=%q", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Header().Get("Content-Security-Policy"), "connect-src 'self'") {
		t.Fatalf("expected scoped CSP with connect-src 'self', got %q", rec.Header().Get("Content-Security-Policy"))
	}
	if lastInvoke.Path != "/api/signoff" || lastInvoke.Query != "token=guest-tok" {
		t.Fatalf("unexpected forwarded path/query: %+v", lastInvoke)
	}
	if lastInvoke.Principal.Role != "guest" || lastInvoke.Principal.UserID != "" {
		t.Fatalf("expected unauthenticated guest principal, got %+v", lastInvoke.Principal)
	}
	if lastInvoke.Headers["Cookie"] != "" || lastInvoke.Headers["Authorization"] != "" {
		t.Fatalf("host credentials leaked to public route: %+v", lastInvoke.Headers)
	}
	if lastInvoke.Headers["X-Portal-Token"] != "guest-signed-token" {
		t.Fatalf("expected X-Portal-Token to be preserved, got %+v", lastInvoke.Headers)
	}

	// 2. Undeclared route under /public/ext/<slug>/* is rejected with 404 (fail-closed).
	req2 := httptest.NewRequest(http.MethodGet, "/public/ext/ext-external-portal/admin/secrets", nil)
	rec2 := httptest.NewRecorder()
	router.ServeHTTP(rec2, req2)
	if rec2.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for undeclared public route, got %d", rec2.Code)
	}

	// 3. Path traversal is rejected with 400.
	req3 := httptest.NewRequest(http.MethodGet, "/public/ext/ext-external-portal/portal/%2e%2e/admin", nil)
	rec3 := httptest.NewRecorder()
	router.ServeHTTP(rec3, req3)
	if rec3.Code != http.StatusBadRequest {
		body, _ := io.ReadAll(rec3.Result().Body)
		t.Fatalf("expected 400 for path traversal, got %d body=%q", rec3.Code, string(body))
	}
}
