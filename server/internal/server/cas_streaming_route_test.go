package server

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	apiext "github.com/fdbase/fdbase/server/internal/api/extensions"
	coreauth "github.com/fdbase/fdbase/server/internal/core/auth"
	extwire "github.com/fdbase/fdbase/server/internal/ext/wire"
)

// TestNewRouter_PluginCAS_BypassesTimeoutAndGzipAndAcceptsPluginTokenHeader proves that
// L2-CAS-01 routes mounted in RegisterRaw sit on the root chi.Router outside apiRouter's
// 60s timeout + gzip compression group while accepting X-FDBase-Plugin-Token directly.
func TestNewRouter_PluginCAS_BypassesTimeoutAndGzipAndAcceptsPluginTokenHeader(t *testing.T) {
	orgID := "org-router-cas"
	tok := "fdb_plugin_tok_router"
	h := &apiext.Handler{
		BlobDataDir: t.TempDir(),
		PluginTokenVerifier: func(_ context.Context, raw string) (coreauth.Principal, error) {
			if raw != tok {
				return coreauth.Principal{}, coreauth.ErrUnauthorized
			}
			return coreauth.Principal{
				User:   coreauth.User{ID: "u1", OrgID: orgID, Role: coreauth.RoleOwner, Status: coreauth.StatusActive},
				Scopes: []string{"ext:manage:ext-mail-archive", apiext.ScopeBlobCASWrite, apiext.ScopeBlobCASRead},
			}, nil
		},
	}
	t.Cleanup(func() { _ = h.Close() })

	r, _ := NewRouter(ShellConfig{}, h)
	payload := []byte("<html><script>alert(1)</script>" + strings.Repeat("A", 4096) + "</html>")
	sum := sha256.Sum256(payload)
	digest := hex.EncodeToString(sum[:])
	target := "/api/v1/ext/cas/" + orgID + "/" + digest

	putReq := httptest.NewRequest(http.MethodPut, target, bytes.NewReader(payload))
	putReq.Header.Set(extwire.HeaderPluginToken, tok)
	putReq.Header.Set("Content-Type", "text/html")
	putRec := httptest.NewRecorder()
	r.ServeHTTP(putRec, putReq)
	if putRec.Code != http.StatusCreated {
		t.Fatalf("NewRouter PUT expected 201, got %d body=%s", putRec.Code, putRec.Body.String())
	}

	getReq := httptest.NewRequest(http.MethodGet, target, nil)
	getReq.Header.Set(extwire.HeaderPluginToken, tok)
	getReq.Header.Set("Accept-Encoding", "gzip")
	getRec := httptest.NewRecorder()
	r.ServeHTTP(getRec, getReq)
	if getRec.Code != http.StatusOK {
		t.Fatalf("NewRouter GET expected 200, got %d body=%s", getRec.Code, getRec.Body.String())
	}
	if ce := getRec.Header().Get("Content-Encoding"); ce != "" {
		t.Fatalf("L2-CAS-01 GET must bypass gzip middleware, got Content-Encoding=%q", ce)
	}
	if ct := getRec.Header().Get("Content-Type"); ct != "application/octet-stream" {
		t.Fatalf("L2-CAS-01 GET must force application/octet-stream, got %q", ct)
	}
	if !bytes.Equal(getRec.Body.Bytes(), payload) {
		t.Fatalf("L2-CAS-01 GET payload mismatch")
	}
}
