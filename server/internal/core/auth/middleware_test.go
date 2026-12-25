package auth

import (
	"crypto/tls"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestSessionCookie_AdaptiveSecure(t *testing.T) {
	exp := time.Now().UTC().Add(time.Hour)

	// 1. Plain LAN HTTP: Secure must be false, HttpOnly=true, SameSite=Lax.
	reqHTTP := httptest.NewRequest(http.MethodPost, "http://192.168.1.50:8080/api/v1/auth/login", nil)
	recHTTP := httptest.NewRecorder()
	SetSessionCookie(recHTTP, reqHTTP, "tok_http", exp)
	cookies := recHTTP.Result().Cookies()
	if len(cookies) != 1 {
		t.Fatalf("expected 1 cookie, got %d", len(cookies))
	}
	c := cookies[0]
	if c.Name != SessionCookieName || c.Value != "tok_http" || !c.HttpOnly || c.SameSite != http.SameSiteLaxMode || c.Path != "/" || c.Secure {
		t.Fatalf("unexpected LAN HTTP cookie: %+v", c)
	}

	// 2. Reverse proxy X-Forwarded-Proto: https from a trusted proxy -> Secure must be true.
	reqProxy := httptest.NewRequest(http.MethodPost, "http://internal:8080/api/v1/auth/login", nil)
	reqProxy.Header.Set("X-Forwarded-Proto", "https, http")
	recProxy := httptest.NewRecorder()
	SetSessionCookie(recProxy, reqProxy, "tok_proxy", exp, "192.0.2.0/24")
	if !recProxy.Result().Cookies()[0].Secure {
		t.Fatalf("expected Secure=true when X-Forwarded-Proto is https from trusted proxy")
	}

	// 3. Direct TLS -> Secure must be true.
	reqTLS := httptest.NewRequest(http.MethodPost, "https://box.example.com/api/v1/auth/login", nil)
	reqTLS.TLS = &tls.ConnectionState{}
	recTLS := httptest.NewRecorder()
	SetSessionCookie(recTLS, reqTLS, "tok_tls", exp)
	if !recTLS.Result().Cookies()[0].Secure {
		t.Fatalf("expected Secure=true when r.TLS != nil")
	}

	// 4. ClearSessionCookie sets MaxAge=-1.
	recClear := httptest.NewRecorder()
	ClearSessionCookie(recClear, reqProxy, "192.0.2.0/24")
	cleared := recClear.Result().Cookies()[0]
	if cleared.MaxAge != -1 || cleared.Value != "" || !cleared.Secure || !cleared.HttpOnly {
		t.Fatalf("unexpected cleared cookie: %+v", cleared)
	}
}

func TestIsRequestSecureWithPublicURL_AndSessionCookies(t *testing.T) {
	exp := time.Now().UTC().Add(time.Hour)

	// 1. HTTPS FDBASE_PUBLIC_URL behind TLS-terminating reverse proxy (no TLS, no FDBASE_TRUSTED_PROXIES):
	//    both login and logout cookies MUST include Secure.
	reqBehindProxy := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:8080/api/v1/auth/login", nil)
	reqBehindProxy.RemoteAddr = "172.18.0.1:54321"
	reqBehindProxy.Header.Set("X-Forwarded-Proto", "https")
	if !IsRequestSecureWithPublicURL(reqBehindProxy, "https://fdbase.example.com") {
		t.Fatalf("expected IsRequestSecureWithPublicURL=true when FDBASE_PUBLIC_URL is https://")
	}
	recLogin := httptest.NewRecorder()
	SetSessionCookieWithPublicURL(recLogin, reqBehindProxy, "tok_https_pub", exp, "https://fdbase.example.com")
	if c := recLogin.Result().Cookies()[0]; !c.Secure || !c.HttpOnly || c.SameSite != http.SameSiteLaxMode {
		t.Fatalf("expected Secure HttpOnly Lax cookie for https publicURL, got %+v", c)
	}
	recLogout := httptest.NewRecorder()
	ClearSessionCookieWithPublicURL(recLogout, reqBehindProxy, "https://fdbase.example.com")
	if c := recLogout.Result().Cookies()[0]; !c.Secure || c.MaxAge != -1 || c.Value != "" {
		t.Fatalf("expected Secure cleared cookie for https publicURL, got %+v", c)
	}

	// 2. Plain HTTP localhost dev mode: Secure MUST remain false even if spoofed X-Forwarded-Proto is sent.
	reqLocal := httptest.NewRequest(http.MethodPost, "http://localhost:8080/api/v1/auth/login", nil)
	reqLocal.RemoteAddr = "127.0.0.1:51234"
	reqLocal.Header.Set("X-Forwarded-Proto", "https")
	if IsRequestSecureWithPublicURL(reqLocal, "http://localhost:8080") {
		t.Fatalf("expected IsRequestSecureWithPublicURL=false for http://localhost:8080 without trusted proxies")
	}
	recLocal := httptest.NewRecorder()
	SetSessionCookieWithPublicURL(recLocal, reqLocal, "tok_local", exp, "http://localhost:8080")
	if c := recLocal.Result().Cookies()[0]; c.Secure {
		t.Fatalf("expected Secure=false for http://localhost:8080 dev cookie, got %+v", c)
	}

	// 3. Trusted proxy with X-Forwarded-Proto: https -> Secure=true even when publicURL is http:// or empty.
	if !IsRequestSecureWithPublicURL(reqLocal, "http://localhost:8080", "127.0.0.1/32") {
		t.Fatalf("expected IsRequestSecureWithPublicURL=true for trusted proxy with X-Forwarded-Proto: https")
	}

	// 4. Nil request MUST return false even with https publicURL.
	if IsRequestSecureWithPublicURL(nil, "https://fdbase.example.com") {
		t.Fatalf("expected IsRequestSecureWithPublicURL(nil, https) = false")
	}
}

func TestVerifySameOriginCSRF(t *testing.T) {
	cases := []struct {
		name      string
		method    string
		host      string
		origin    string
		referer   string
		xfp       string
		publicURL string
		wantErr   bool
	}{
		{
			name:    "GET exempt from CSRF",
			method:  http.MethodGet,
			host:    "localhost:8080",
			wantErr: false,
		},
		{
			name:    "POST same-origin HTTP matches Host",
			method:  http.MethodPost,
			host:    "localhost:8080",
			origin:  "http://localhost:8080",
			wantErr: false,
		},
		{
			name:    "DELETE same-origin Referer matches Host",
			method:  http.MethodDelete,
			host:    "box.local:8080",
			referer: "http://box.local:8080/settings/users",
			wantErr: false,
		},
		{
			name:      "PATCH behind HTTPS proxy matches PublicURL",
			method:    http.MethodPatch,
			host:      "127.0.0.1:8080",
			origin:    "https://fdbase.example.com",
			xfp:       "https",
			publicURL: "https://fdbase.example.com",
			wantErr:   false,
		},
		{
			name:    "PUT standard port normalization https:443",
			method:  http.MethodPut,
			host:    "fdbase.example.com:443",
			origin:  "https://fdbase.example.com",
			xfp:     "https",
			wantErr: false,
		},
		{
			name:    "POST missing Origin and Referer rejected",
			method:  http.MethodPost,
			host:    "localhost:8080",
			wantErr: true,
		},
		{
			name:    "POST Origin null rejected",
			method:  http.MethodPost,
			host:    "localhost:8080",
			origin:  "null",
			wantErr: true,
		},
		{
			name:      "POST cross-origin evil domain rejected",
			method:    http.MethodPost,
			host:      "localhost:8080",
			origin:    "https://evil.attacker.com",
			publicURL: "http://localhost:8080",
			wantErr:   true,
		},
		{
			name:    "POST scheme mismatch rejected",
			method:  http.MethodPost,
			host:    "box.example.com",
			origin:  "http://box.example.com",
			xfp:     "https",
			wantErr: true,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(tc.method, "http://"+tc.host+"/api/v1/test", nil)
			req.Host = tc.host
			if tc.origin != "" {
				req.Header.Set("Origin", tc.origin)
			}
			if tc.referer != "" {
				req.Header.Set("Referer", tc.referer)
			}
			if tc.xfp != "" {
				req.Header.Set("X-Forwarded-Proto", tc.xfp)
			}
			var err error
			if tc.xfp != "" {
				err = VerifySameOriginCSRF(req, tc.publicURL, "192.0.2.0/24")
			} else {
				err = VerifySameOriginCSRF(req, tc.publicURL)
			}
			if tc.wantErr && err == nil {
				t.Fatalf("expected CSRF error, got nil")
			}
			if !tc.wantErr && err != nil {
				t.Fatalf("unexpected CSRF error: %v", err)
			}
		})
	}
}

func TestPrincipalContextAndRequireRole(t *testing.T) {
	okHandler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p, ok := PrincipalFromContext(r.Context())
		if !ok {
			t.Fatalf("expected principal in context")
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(p.User.Role))
	})

	mw := RequireRole(RoleOwner, RoleAdmin)(okHandler)

	// Missing principal -> 401
	recNoAuth := httptest.NewRecorder()
	mw.ServeHTTP(recNoAuth, httptest.NewRequest(http.MethodGet, "/admin", nil))
	if recNoAuth.Code != http.StatusUnauthorized {
		t.Fatalf("missing principal status = %d, want 401", recNoAuth.Code)
	}

	// Member role -> 403
	reqMember := httptest.NewRequest(http.MethodGet, "/admin", nil)
	reqMember = reqMember.WithContext(WithPrincipal(reqMember.Context(), Principal{
		User: User{ID: "u1", Role: RoleMember, Status: StatusActive},
	}))
	recMember := httptest.NewRecorder()
	mw.ServeHTTP(recMember, reqMember)
	if recMember.Code != http.StatusForbidden {
		t.Fatalf("member role status = %d, want 403", recMember.Code)
	}

	// Owner role -> 200
	reqOwner := httptest.NewRequest(http.MethodGet, "/admin", nil)
	reqOwner = reqOwner.WithContext(WithPrincipal(reqOwner.Context(), Principal{
		User: User{ID: "u2", Role: RoleOwner, Status: StatusActive},
	}))
	recOwner := httptest.NewRecorder()
	mw.ServeHTTP(recOwner, reqOwner)
	if recOwner.Code != http.StatusOK || recOwner.Body.String() != RoleOwner {
		t.Fatalf("owner role status=%d body=%q, want 200 owner", recOwner.Code, recOwner.Body.String())
	}
}
