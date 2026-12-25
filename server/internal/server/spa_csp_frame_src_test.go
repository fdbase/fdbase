package server

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/fdbase/fdbase/server/internal/config"
)

func extractCSPDirective(csp, name string) string {
	for _, part := range strings.Split(csp, ";") {
		trimmed := strings.TrimSpace(part)
		if trimmed == name || strings.HasPrefix(trimmed, name+" ") {
			return trimmed
		}
	}
	return ""
}

func makeSPATestDist(t *testing.T) string {
	t.Helper()
	distDir := t.TempDir()
	html := `<!doctype html><html><head><title>FDBase</title></head><body><div id="root"></div></body></html>`
	if err := os.WriteFile(filepath.Join(distDir, "index.html"), []byte(html), 0o644); err != nil {
		t.Fatalf("write index.html: %v", err)
	}
	return distDir
}

func fetchSPACSP(t *testing.T, router http.Handler) string {
	t.Helper()
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET / expected 200, got %d", rec.Code)
	}
	csp := rec.Header().Get("Content-Security-Policy")
	if csp == "" {
		t.Fatalf("expected non-empty Content-Security-Policy on GET /")
	}
	return csp
}

func TestSPACSPFrameSrcDefaultSelf(t *testing.T) {
	t.Setenv("FDBASE_ALLOWED_UI_ENTRY_ORIGINS", "")
	distDir := makeSPATestDist(t)

	router, _ := NewRouter(ShellConfig{
		Config: config.Config{WebDistDir: distDir},
	})
	csp := fetchSPACSP(t, router)
	got := extractCSPDirective(csp, "frame-src")
	if got != "frame-src 'self'" {
		t.Fatalf("default frame-src mismatch: got %q, want %q (full CSP=%q)", got, "frame-src 'self'", csp)
	}
	if gotForm := extractCSPDirective(csp, "form-action"); gotForm != "form-action 'self'" {
		t.Fatalf("default form-action mismatch: got %q, want %q (full CSP=%q)", gotForm, "form-action 'self'", csp)
	}
}

func TestSPACSPFrameSrcValidAllowedEntryOrigins(t *testing.T) {
	t.Setenv("FDBASE_ALLOWED_UI_ENTRY_ORIGINS", "")
	distDir := makeSPATestDist(t)

	router, _ := NewRouter(ShellConfig{
		Config: config.Config{WebDistDir: distDir},
		AllowedEntryOrigins: []string{
			"https://B.CORP.EXAMPLE:443",
			"https://a.corp.example:8443",
			"https://a.corp.example:8443",
			"https://plugins.corp.example/",
			"https://[::1]:8443",
			"https://[::1]:443",
		},
	})
	csp := fetchSPACSP(t, router)
	got := extractCSPDirective(csp, "frame-src")
	want := "frame-src 'self' https://[::1] https://[::1]:8443 https://a.corp.example:8443 https://b.corp.example https://plugins.corp.example"
	if got != want {
		t.Fatalf("frame-src mismatch:\n got: %q\nwant: %q\nfull CSP: %q", got, want, csp)
	}
	gotForm := extractCSPDirective(csp, "form-action")
	wantForm := "form-action 'self' https://[::1] https://[::1]:8443 https://a.corp.example:8443 https://b.corp.example https://plugins.corp.example"
	if gotForm != wantForm {
		t.Fatalf("form-action mismatch:\n got: %q\nwant: %q\nfull CSP: %q", gotForm, wantForm, csp)
	}
}

func TestSPACSPFrameSrcEnvVarFallback(t *testing.T) {
	t.Setenv(
		"FDBASE_ALLOWED_UI_ENTRY_ORIGINS",
		"https://env-b.corp.example:443, http://insecure.example, https://env-a.corp.example:8443",
	)
	distDir := makeSPATestDist(t)

	router, _ := NewRouter(ShellConfig{
		Config: config.Config{WebDistDir: distDir},
	})
	csp := fetchSPACSP(t, router)
	got := extractCSPDirective(csp, "frame-src")
	want := "frame-src 'self' https://env-a.corp.example:8443 https://env-b.corp.example"
	if got != want {
		t.Fatalf("env fallback frame-src mismatch:\n got: %q\nwant: %q\nfull CSP: %q", got, want, csp)
	}
	gotForm := extractCSPDirective(csp, "form-action")
	wantForm := "form-action 'self' https://env-a.corp.example:8443 https://env-b.corp.example"
	if gotForm != wantForm {
		t.Fatalf("env fallback form-action mismatch:\n got: %q\nwant: %q\nfull CSP: %q", gotForm, wantForm, csp)
	}
}

func TestSPACSPFrameSrcRejectsInvalidHTTPWildcardAndInjectionOrigins(t *testing.T) {
	// Even if env var is set, explicit non-empty AllowedEntryOrigins must take precedence and reject bad values.
	t.Setenv("FDBASE_ALLOWED_UI_ENTRY_ORIGINS", "https://should-not-leak.corp.example")
	distDir := makeSPATestDist(t)

	malicious := []string{
		"",
		"   ",
		"*",
		"http://insecure.example",
		"http://localhost:3000",
		"javascript:alert(1)",
		"data:text/html,<h1>x</h1>",
		"https://*.wildcard.example",
		"https://evil.example; script-src 'unsafe-inline'",
		"https://evil.example;script-src'unsafe-inline'",
		"https://evil.example\r\nX-Injected: 1",
		"https://evil.example\nscript-src *",
		"https://evil.example https://other.example",
		"https://user:pass@evil.example",
		"https://evil.example/sub/path",
		"https://evil.example?a=1",
		"https://evil.example#frag",
		"https://bad_host.example",
		"https://bad.example:99999",
		"https://bad.example:0443",
		"https://bad.example:0",
		"https://bad.example:",
		"https://[fe80::1%25eth0]",
		"https://[example.com]",
		"https://",
	}

	// 1. Only invalid origins configured -> falls back cleanly to frame-src 'self' & form-action 'self' (without leaking env var).
	routerOnlyBad, _ := NewRouter(ShellConfig{
		Config:              config.Config{WebDistDir: distDir},
		AllowedEntryOrigins: malicious,
	})
	cspOnlyBad := fetchSPACSP(t, routerOnlyBad)
	if got := extractCSPDirective(cspOnlyBad, "frame-src"); got != "frame-src 'self'" {
		t.Fatalf("expected strictly frame-src 'self' when all configured origins are invalid, got %q", got)
	}
	if got := extractCSPDirective(cspOnlyBad, "form-action"); got != "form-action 'self'" {
		t.Fatalf("expected strictly form-action 'self' when all configured origins are invalid, got %q", got)
	}
	if strings.ContainsAny(cspOnlyBad, "\r\n") || strings.Contains(cspOnlyBad, "evil.example") || strings.Contains(cspOnlyBad, "should-not-leak") {
		t.Fatalf("malicious or env origin leaked into CSP: %q", cspOnlyBad)
	}

	// 2. Mixed valid + malicious origins -> only strictly valid HTTPS origin is appended.
	mixed := append(append([]string{}, malicious...), "https://trusted.corp.example")
	routerMixed, _ := NewRouter(ShellConfig{
		Config:              config.Config{WebDistDir: distDir},
		AllowedEntryOrigins: mixed,
	})
	cspMixed := fetchSPACSP(t, routerMixed)
	wantMixed := "frame-src 'self' https://trusted.corp.example"
	if got := extractCSPDirective(cspMixed, "frame-src"); got != wantMixed {
		t.Fatalf("mixed frame-src mismatch:\n got: %q\nwant: %q\nfull CSP: %q", got, wantMixed, cspMixed)
	}
	wantFormMixed := "form-action 'self' https://trusted.corp.example"
	if got := extractCSPDirective(cspMixed, "form-action"); got != wantFormMixed {
		t.Fatalf("mixed form-action mismatch:\n got: %q\nwant: %q\nfull CSP: %q", got, wantFormMixed, cspMixed)
	}
}

func TestSecurityHeaders_ExtRoutesSameOriginAndCoreRoutesDeny(t *testing.T) {
	router, _ := NewRouter(ShellConfig{
		Config: config.Config{DataDir: t.TempDir()},
	})

	recHealth := httptest.NewRecorder()
	router.ServeHTTP(recHealth, httptest.NewRequest(http.MethodGet, "/api/v1/health", nil))
	if got := recHealth.Header().Get("X-Frame-Options"); got != "DENY" {
		t.Fatalf("/api/v1/health X-Frame-Options = %q, want DENY", got)
	}

	recExt := httptest.NewRecorder()
	router.ServeHTTP(recExt, httptest.NewRequest(http.MethodGet, "/api/v1/ext/routes/ext-demo/ui", nil))
	if got := recExt.Header().Get("X-Frame-Options"); got != "SAMEORIGIN" {
		t.Fatalf("/api/v1/ext/routes/* X-Frame-Options = %q, want SAMEORIGIN", got)
	}
}
