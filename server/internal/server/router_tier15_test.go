package server

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"testing/fstest"

	"github.com/fdbase/fdbase/server/internal/config"
)

func TestPublicFormsPrefixWhitelistAndZeroTablesBypass(t *testing.T) {
	allowed := []struct {
		method string
		path   string
	}{
		{http.MethodGet, "/api/v1/public/forms/pf_demo_token_123"},
		{http.MethodPost, "/api/v1/public/forms/pf_demo_token_123"},
		{http.MethodPost, "/api/v1/public/forms/pf_demo_token_123/submit"},
	}
	for _, tc := range allowed {
		req := httptest.NewRequest(tc.method, tc.path, nil)
		if !isPublicAPIRequestIndexed(req, nil) {
			t.Fatalf("expected %s %s to be allowed by public forms whitelist", tc.method, tc.path)
		}
	}

	denied := []struct {
		method string
		path   string
	}{
		{http.MethodGet, "/api/v1/public/forms/"},
		{http.MethodDelete, "/api/v1/public/forms/pf_demo_token_123"},
		{http.MethodPut, "/api/v1/public/forms/pf_demo_token_123"},
		{http.MethodPatch, "/api/v1/public/forms/pf_demo_token_123"},
		{http.MethodGet, "/api/v1/public/forms/pf_demo_token_123/records"},
		{http.MethodGet, "/api/v1/public/forms/../tables/t1"},
		{http.MethodGet, "/api/v1/public/forms/.hidden"},
		{http.MethodGet, "/api/v1/tables"},
		{http.MethodGet, "/api/v1/tables/t1/records"},
		{http.MethodPost, "/api/v1/tables/t1/records"},
		{http.MethodPatch, "/api/v1/tables/t1/records/r1"},
	}
	for _, tc := range denied {
		req := httptest.NewRequest(tc.method, tc.path, nil)
		if isPublicAPIRequestIndexed(req, nil) {
			t.Fatalf("SECURITY FAILURE: %s %s MUST NOT be public", tc.method, tc.path)
		}
	}
}

func TestServeIndexInjectsNonceImportMapBeforeModuleScriptAndStrictShellCSP(t *testing.T) {
	distDir := t.TempDir()
	html := `<!doctype html><html lang="en"><head><meta charset="utf-8"><!--FDBASE_BRAND--><title>FDBase</title></head><body><div id="root"></div><script type="module" src="/assets/index-abc.js"></script></body></html>`
	if err := os.WriteFile(filepath.Join(distDir, "index.html"), []byte(html), 0o644); err != nil {
		t.Fatalf("write index.html: %v", err)
	}

	router, _ := NewRouter(ShellConfig{
		Config: config.Config{WebDistDir: distDir},
	})

	// 1. Production default (no FDBASE_TRUSTED_ESM_IMPORTMAP and no bridge scripts):
	// MUST NOT inject broken 404 importmap into HTML, while preserving strict Shell CSP.
	recDefault := httptest.NewRecorder()
	router.ServeHTTP(recDefault, httptest.NewRequest(http.MethodGet, "/", nil))
	if recDefault.Code != http.StatusOK {
		t.Fatalf("GET / (default) status = %d, want 200", recDefault.Code)
	}
	defaultBody := recDefault.Body.String()
	if strings.Contains(defaultBody, `<script type="importmap"`) || strings.Contains(defaultBody, "/assets/shell-sdk-bridge.js") {
		t.Fatalf("P0-6 REGRESSION: default HTML must NOT inject nonexistent bridge importmap, got:\n%s", defaultBody)
	}
	defaultCSP := recDefault.Header().Get("Content-Security-Policy")
	if strings.Contains(defaultCSP, "'wasm-unsafe-eval'") {
		t.Fatalf("SECURITY FAILURE: main shell CSP must NEVER contain 'wasm-unsafe-eval', got %q", defaultCSP)
	}

	// 2. Partial bridge assets (only one present) MUST still skip injection to prevent 404.
	if err := os.MkdirAll(filepath.Join(distDir, "assets"), 0o755); err != nil {
		t.Fatalf("mkdir assets: %v", err)
	}
	_ = os.WriteFile(filepath.Join(distDir, "assets", "shell-sdk-bridge.js"), []byte("export {};"), 0o644)
	if out := string(injectTrustedESMImportMapForDist([]byte(html), "n123", distDir)); strings.Contains(out, `type="importmap"`) {
		t.Fatalf("expected skip when tone-ui-bridge.js is missing, got:\n%s", out)
	}
	recPartial := httptest.NewRecorder()
	router.ServeHTTP(recPartial, httptest.NewRequest(http.MethodGet, "/", nil))
	if strings.Contains(recPartial.Body.String(), `type="importmap"`) {
		t.Fatalf("GET / MUST NOT inject importmap when tone-ui-bridge.js is missing")
	}

	// 3. When BOTH bridge scripts exist on disk, GET / auto-activates nonce-protected importmap WITHOUT any env var!
	_ = os.WriteFile(filepath.Join(distDir, "assets", "tone-ui-bridge.js"), []byte("export {};"), 0o644)
	if out := string(injectTrustedESMImportMapForDist([]byte(html), "n123", distDir)); !strings.Contains(out, `<script type="importmap" nonce="n123">`) {
		t.Fatalf("expected injectTrustedESMImportMapForDist to inject when both bridge assets exist, got:\n%s", out)
	}

	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET / status = %d, want 200", rec.Code)
	}

	csp := rec.Header().Get("Content-Security-Policy")
	if strings.Contains(csp, "'wasm-unsafe-eval'") {
		t.Fatalf("SECURITY FAILURE: main shell CSP must NEVER contain 'wasm-unsafe-eval', got %q", csp)
	}
	if strings.Contains(csp, "worker-src blob:") || strings.Contains(csp, "blob:") && strings.Contains(extractCSPDirective(csp, "worker-src"), "blob:") {
		t.Fatalf("SECURITY FAILURE: main shell CSP must NEVER relax worker-src to blob:, got %q", csp)
	}

	nonceMatch := regexp.MustCompile(`'nonce-([A-Za-z0-9+/=_-]+)'`).FindStringSubmatch(csp)
	if len(nonceMatch) != 2 || nonceMatch[1] == "" {
		t.Fatalf("expected CSP nonce in header, got %q", csp)
	}
	nonce := nonceMatch[1]

	body := rec.Body.String()
	wantTagPrefix := `<script type="importmap" nonce="` + nonce + `">`
	importMapIdx := strings.Index(body, wantTagPrefix)
	if importMapIdx < 0 {
		t.Fatalf("expected auto-activated nonce-protected importmap tag %q in HTML:\n%s", wantTagPrefix, body)
	}
	moduleIdx := strings.Index(body, `<script type="module"`)
	if moduleIdx < 0 || importMapIdx >= moduleIdx {
		t.Fatalf("importmap (idx=%d) MUST appear strictly before <script type=\"module\"> (idx=%d)", importMapIdx, moduleIdx)
	}
	if !strings.Contains(body, `"@fdbase/shell-sdk"`) || !strings.Contains(body, `"@fdbase/tone-ui"`) {
		t.Fatalf("importmap must map @fdbase/shell-sdk and @fdbase/tone-ui, got:\n%s", body)
	}

	// 4. fs.FS (embed.FS equivalent) auto-detection: both present injects; either missing skips; explicit opt-out skips.
	partialFS := fstest.MapFS{
		"assets/shell-sdk-bridge.js": &fstest.MapFile{Data: []byte("export {};")},
	}
	if out := string(injectTrustedESMImportMapForFS([]byte(html), "fsnonce", partialFS)); strings.Contains(out, `type="importmap"`) {
		t.Fatalf("fs.FS missing tone-ui-bridge.js must skip importmap")
	}
	fullFS := fstest.MapFS{
		"assets/shell-sdk-bridge.js": &fstest.MapFile{Data: []byte("export {};")},
		"assets/tone-ui-bridge.js":   &fstest.MapFile{Data: []byte("export {};")},
	}
	if out := string(injectTrustedESMImportMapForFS([]byte(html), "fsnonce", fullFS)); !strings.Contains(out, `<script type="importmap" nonce="fsnonce">`) {
		t.Fatalf("fs.FS with both bridge assets must inject importmap, got:\n%s", out)
	}
	t.Setenv(TrustedESMImportMapEnvVar, "0")
	if out := string(injectTrustedESMImportMapForFS([]byte(html), "fsnonce", fullFS)); strings.Contains(out, `type="importmap"`) {
		t.Fatalf("FDBASE_TRUSTED_ESM_IMPORTMAP=0 must explicitly disable importmap injection")
	}
}

func TestTablesOLAPSandboxLocalizedCSPAndCookielessEnforcement(t *testing.T) {
	distDir := makeSPATestDist(t)
	router, _ := NewRouter(ShellConfig{
		Config: config.Config{WebDistDir: distDir},
	})

	// 1. Anonymous cookieless request to sandbox succeeds with localized wasm-unsafe-eval & worker-src 'self'.
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/ext/tables-olap-sandbox/", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/v1/ext/tables-olap-sandbox/ status = %d, want 200", rec.Code)
	}
	sandboxCSP := rec.Header().Get("Content-Security-Policy")
	if !strings.Contains(sandboxCSP, "script-src 'self' 'wasm-unsafe-eval'") {
		t.Fatalf("sandbox CSP missing localized script-src 'self' 'wasm-unsafe-eval': %q", sandboxCSP)
	}
	if !strings.Contains(sandboxCSP, "worker-src 'self'") {
		t.Fatalf("sandbox CSP missing worker-src 'self': %q", sandboxCSP)
	}
	if strings.Contains(sandboxCSP, "blob:") {
		t.Fatalf("sandbox CSP must not allow blob: workers: %q", sandboxCSP)
	}
	if got := rec.Header().Get("X-Frame-Options"); got != "SAMEORIGIN" {
		t.Fatalf("sandbox X-Frame-Options = %q, want SAMEORIGIN", got)
	}

	// 2. Worker script asset served cleanly.
	recJS := httptest.NewRecorder()
	router.ServeHTTP(recJS, httptest.NewRequest(http.MethodGet, "/api/v1/ext/tables-olap-sandbox/worker-host.js", nil))
	if recJS.Code != http.StatusOK || !strings.HasPrefix(recJS.Header().Get("Content-Type"), "application/javascript") {
		t.Fatalf("sandbox worker-host.js failed: status=%d ct=%q", recJS.Code, recJS.Header().Get("Content-Type"))
	}

	// 3. Request carrying session Cookie or Authorization header MUST be rejected (403).
	reqWithCookie := httptest.NewRequest(http.MethodGet, "/api/v1/ext/tables-olap-sandbox/", nil)
	reqWithCookie.Header.Set("Cookie", "fdbase_session=secret-token")
	recCookie := httptest.NewRecorder()
	router.ServeHTTP(recCookie, reqWithCookie)
	if recCookie.Code != http.StatusForbidden {
		t.Fatalf("sandbox request with Cookie status = %d, want 403", recCookie.Code)
	}

	reqWithBearer := httptest.NewRequest(http.MethodGet, "/api/v1/ext/tables-olap-sandbox/", nil)
	reqWithBearer.Header.Set("Authorization", "Bearer fdb_secret")
	recBearer := httptest.NewRecorder()
	router.ServeHTTP(recBearer, reqWithBearer)
	if recBearer.Code != http.StatusForbidden {
		t.Fatalf("sandbox request with Authorization status = %d, want 403", recBearer.Code)
	}

	// 4. Main shell `/` MUST remain strictly locked without wasm-unsafe-eval or worker-src blob:.
	shellCSP := fetchSPACSP(t, router)
	if strings.Contains(shellCSP, "'wasm-unsafe-eval'") || strings.Contains(shellCSP, "worker-src blob:") {
		t.Fatalf("main shell CSP leaked sandbox directives: %q", shellCSP)
	}
}
