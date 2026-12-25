package httpx_test

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	"github.com/fdbase/fdbase/server/internal/testkernel"
)

func TestAuthenticateOptional_DoesNotFallbackToCookieOnFailedBearer_P2(t *testing.T) {
	tk := testkernel.NewTestKernel(t)

	// Valid cookie alone -> succeeds.
	reqCookieOnly := httptest.NewRequest(http.MethodGet, "/api/v1/shell/bootstrap", nil)
	reqCookieOnly.AddCookie(tk.Owner.Cookie)
	if p, ok := httpx.AuthenticateOptional(reqCookieOnly, tk.Auth); !ok || p.User.ID != tk.Owner.User.ID {
		t.Fatalf("valid cookie alone should authenticate: p=%+v ok=%v", p, ok)
	}

	// Invalid Bearer token + valid session cookie -> MUST NOT silently fall back to cookie!
	reqBadBearerWithCookie := httptest.NewRequest(http.MethodGet, "/api/v1/shell/bootstrap", nil)
	reqBadBearerWithCookie.Header.Set("Authorization", "Bearer fdb_invalid_revoked_token")
	reqBadBearerWithCookie.AddCookie(tk.Owner.Cookie)
	if p, ok := httpx.AuthenticateOptional(reqBadBearerWithCookie, tk.Auth); ok {
		t.Fatalf("SECURITY VIOLATION: AuthenticateOptional silently fell back to Cookie when Bearer auth failed (got user=%s)", p.User.ID)
	}

	// Empty/malformed Bearer header + valid session cookie -> MUST NOT silently fall back to cookie!
	reqEmptyBearerWithCookie := httptest.NewRequest(http.MethodGet, "/api/v1/shell/bootstrap", nil)
	reqEmptyBearerWithCookie.Header.Set("Authorization", "Bearer   ")
	reqEmptyBearerWithCookie.AddCookie(tk.Owner.Cookie)
	if p, ok := httpx.AuthenticateOptional(reqEmptyBearerWithCookie, tk.Auth); ok {
		t.Fatalf("SECURITY VIOLATION: AuthenticateOptional silently fell back to Cookie on empty Bearer header (got user=%s)", p.User.ID)
	}
}
