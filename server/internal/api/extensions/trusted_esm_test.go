package extensions

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
)

func TestTrustedESMStoreAndRoute_ServesVerifiedJSAndBundleWithImmutableHeaders(t *testing.T) {
	baseDir := t.TempDir()
	store := NewTrustedESMStore(baseDir)

	jsPayload := []byte(`export const pluginId = "plugin-tables-pro"; export function mount() { return true; }`)
	digest, err := store.StoreAsset("plugin-tables-pro", "entry.mjs", jsPayload)
	if err != nil {
		t.Fatalf("StoreAsset failed: %v", err)
	}

	r := chi.NewRouter()
	h := &Handler{TrustedESM: store}
	h.RegisterRaw(r, nil)

	urlPath := "/api/v1/ext/trusted-esm/plugin-tables-pro/" + digest + "/entry.mjs"
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, urlPath, nil))

	if rec.Code != http.StatusOK {
		t.Fatalf("GET %s status = %d, want 200 (body=%s)", urlPath, rec.Code, rec.Body.String())
	}
	if got := rec.Header().Get("Content-Type"); !strings.HasPrefix(got, "application/javascript") {
		t.Fatalf("Content-Type = %q, want application/javascript", got)
	}
	if got := rec.Header().Get("X-Content-Type-Options"); got != "nosniff" {
		t.Fatalf("X-Content-Type-Options = %q, want nosniff", got)
	}
	if got := rec.Header().Get("Cache-Control"); got != "public, max-age=31536000, immutable" {
		t.Fatalf("Cache-Control = %q, want immutable 1y", got)
	}
	if rec.Body.String() != string(jsPayload) {
		t.Fatalf("unexpected body: %q", rec.Body.String())
	}

	// Conditional ETag 304 check.
	etag := rec.Header().Get("ETag")
	req304 := httptest.NewRequest(http.MethodGet, urlPath, nil)
	req304.Header.Set("If-None-Match", etag)
	rec304 := httptest.NewRecorder()
	r.ServeHTTP(rec304, req304)
	if rec304.Code != http.StatusNotModified {
		t.Fatalf("If-None-Match status = %d, want 304", rec304.Code)
	}

	// Multi-asset bundle with checksums.json (.js, .css, .map).
	bundleDigest, err := store.StoreBundle("plugin-tables-pro", map[string][]byte{
		"index.js":      []byte(`export const v = 1;`),
		"styles.css":    []byte(`.tone-pro { display: grid; }`),
		"index.js.map":  []byte(`{"version":3,"sources":[]}`),
	})
	if err != nil {
		t.Fatalf("StoreBundle failed: %v", err)
	}
	for _, tc := range []struct {
		asset    string
		wantMIME string
	}{
		{"index.js", "application/javascript"},
		{"styles.css", "text/css"},
		{"index.js.map", "application/json"},
	} {
		recB := httptest.NewRecorder()
		r.ServeHTTP(recB, httptest.NewRequest(http.MethodGet, "/api/v1/ext/trusted-esm/plugin-tables-pro/"+bundleDigest+"/"+tc.asset, nil))
		if recB.Code != http.StatusOK {
			t.Fatalf("bundle GET %s status = %d, want 200", tc.asset, recB.Code)
		}
		if !strings.HasPrefix(recB.Header().Get("Content-Type"), tc.wantMIME) {
			t.Fatalf("bundle %s Content-Type = %q, want prefix %q", tc.asset, recB.Header().Get("Content-Type"), tc.wantMIME)
		}
	}
}

func TestTrustedESMRoute_RejectsTamperingSymlinkEscapeAndBadParams(t *testing.T) {
	baseDir := t.TempDir()
	store := NewTrustedESMStore(baseDir)

	origJS := []byte(`export const safe = true;`)
	digest, err := store.StoreAsset("plugin-tables-pro", "entry.js", origJS)
	if err != nil {
		t.Fatalf("StoreAsset: %v", err)
	}

	r := chi.NewRouter()
	h := &Handler{TrustedESM: store}
	h.RegisterRaw(r, nil)

	// 1. Tampering with asset content on disk MUST fail SHA-256 verification (409 Conflict, 0 leaked bytes).
	tamperedPath := filepath.Join(baseDir, "plugin-tables-pro", digest, "entry.js")
	if err := os.WriteFile(tamperedPath, []byte(`alert("pwned")`), 0o640); err != nil {
		t.Fatalf("tamper file: %v", err)
	}
	recTamper := httptest.NewRecorder()
	r.ServeHTTP(recTamper, httptest.NewRequest(http.MethodGet, "/api/v1/ext/trusted-esm/plugin-tables-pro/"+digest+"/entry.js", nil))
	if recTamper.Code != http.StatusConflict {
		t.Fatalf("tampered asset status = %d, want 409 (body=%s)", recTamper.Code, recTamper.Body.String())
	}
	if strings.Contains(recTamper.Body.String(), "pwned") {
		t.Fatal("tampered asset content leaked in error response")
	}

	// 2. Symlink escape inside os.Root MUST return 404 and leak zero bytes.
	outsideSecret := filepath.Join(t.TempDir(), "secret.js")
	if err := os.WriteFile(outsideSecret, []byte(`export const SECRET = "LEAKED";`), 0o600); err != nil {
		t.Fatalf("write outside secret: %v", err)
	}
	symDigest := strings.Repeat("a", 64)
	symDir := filepath.Join(baseDir, "plugin-tables-pro", symDigest)
	if err := os.MkdirAll(symDir, 0o750); err != nil {
		t.Fatalf("mkdir symDir: %v", err)
	}
	if err := os.Symlink(outsideSecret, filepath.Join(symDir, "escape.js")); err != nil {
		t.Fatalf("create symlink: %v", err)
	}
	recSym := httptest.NewRecorder()
	r.ServeHTTP(recSym, httptest.NewRequest(http.MethodGet, "/api/v1/ext/trusted-esm/plugin-tables-pro/"+symDigest+"/escape.js", nil))
	if recSym.Code != http.StatusNotFound {
		t.Fatalf("symlink escape status = %d, want 404", recSym.Code)
	}
	if strings.Contains(recSym.Body.String(), "LEAKED") {
		t.Fatal("symlink escape leaked outside file content!")
	}

	// 3. Invalid extension, uppercase/short sha256, invalid slug, or traversal MUST return 400 (or 404).
	badPaths := []string{
		"/api/v1/ext/trusted-esm/plugin-tables-pro/" + digest + "/index.html",
		"/api/v1/ext/trusted-esm/plugin-tables-pro/" + digest + "/checksums.json",
		"/api/v1/ext/trusted-esm/plugin-tables-pro/not-a-sha256/entry.js",
		"/api/v1/ext/trusted-esm/plugin-tables-pro/" + strings.Repeat("A", 64) + "/entry.js",
		"/api/v1/ext/trusted-esm/BAD_SLUG/" + digest + "/entry.js",
		"/api/v1/ext/trusted-esm/..%2fetc/" + digest + "/entry.js",
		"/api/v1/ext/trusted-esm/plugin-tables-pro/" + digest + "/..%2fsecret.js",
	}
	for _, p := range badPaths {
		recBad := httptest.NewRecorder()
		r.ServeHTTP(recBad, httptest.NewRequest(http.MethodGet, p, nil))
		if recBad.Code != http.StatusBadRequest && recBad.Code != http.StatusNotFound {
			t.Fatalf("GET %s status = %d, want 400 or 404", p, recBad.Code)
		}
	}
}
