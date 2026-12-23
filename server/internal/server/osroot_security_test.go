package server

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"

	"github.com/realchendahuang/fdbase/server/internal/config"
)

func TestDesktopReleaseProxyRejectsSymlinkEscape(t *testing.T) {
	dataDir := t.TempDir()
	cfg := config.Config{DataDir: dataDir}
	cacheDir := desktopReleasesCacheDir(cfg)
	if err := os.MkdirAll(cacheDir, 0o750); err != nil {
		t.Fatalf("mkdir desktop cache dir: %v", err)
	}

	outsideSecret := filepath.Join(t.TempDir(), "host-secret.yml")
	if err := os.WriteFile(outsideSecret, []byte("TOP_SECRET_HOST_RELEASE_DATA"), 0o600); err != nil {
		t.Fatalf("write outside secret: %v", err)
	}
	if err := os.Symlink(outsideSecret, filepath.Join(cacheDir, "latest-mac.yml")); err != nil {
		t.Fatalf("create escaping symlink: %v", err)
	}

	// hasCachedDesktopReleases must ignore symlinks.
	if hasCachedDesktopReleases(cfg) {
		t.Fatalf("hasCachedDesktopReleases must not count symlinked artifacts")
	}

	r := chi.NewRouter()
	r.Get("/api/v1/desktop/releases/{filename}", desktopReleaseProxyHandler(cfg))

	// Escaping symlink must return 404 and leak zero bytes.
	req := httptest.NewRequest(http.MethodGet, "/api/v1/desktop/releases/latest-mac.yml", nil)
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("escaping symlink status = %d, want 404 (body=%q)", rec.Code, rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), "TOP_SECRET_HOST_RELEASE_DATA") {
		t.Fatalf("escaping symlink leaked host file contents!")
	}

	// Regular artifact inside cacheDir must still serve cleanly.
	if err := os.WriteFile(filepath.Join(cacheDir, "latest.yml"), []byte("version: 0.5.0\n"), 0o644); err != nil {
		t.Fatalf("write regular artifact: %v", err)
	}
	if !hasCachedDesktopReleases(cfg) {
		t.Fatalf("hasCachedDesktopReleases should detect regular artifact")
	}
	reqOK := httptest.NewRequest(http.MethodGet, "/api/v1/desktop/releases/latest.yml", nil)
	recOK := httptest.NewRecorder()
	r.ServeHTTP(recOK, reqOK)
	if recOK.Code != http.StatusOK || !strings.Contains(recOK.Body.String(), "version: 0.5.0") {
		t.Fatalf("regular artifact failed: status=%d body=%q", recOK.Code, recOK.Body.String())
	}
}

func TestMountProviderIconsRejectsSymlinkEscape(t *testing.T) {
	distDir := t.TempDir()
	iconDir := filepath.Join(distDir, "provider-icons")
	if err := os.MkdirAll(iconDir, 0o755); err != nil {
		t.Fatalf("mkdir provider-icons: %v", err)
	}

	outsideSecret := filepath.Join(t.TempDir(), "secret.svg")
	if err := os.WriteFile(outsideSecret, []byte("<svg>HOST_SECRET_ICON</svg>"), 0o600); err != nil {
		t.Fatalf("write outside secret: %v", err)
	}
	if err := os.Symlink(outsideSecret, filepath.Join(iconDir, "evil.svg")); err != nil {
		t.Fatalf("create escaping icon symlink: %v", err)
	}
	if err := os.WriteFile(filepath.Join(iconDir, "openai.svg"), []byte("<svg>ok</svg>"), 0o644); err != nil {
		t.Fatalf("write regular icon: %v", err)
	}

	r := chi.NewRouter()
	mountProviderIcons(r, distDir)

	reqEvil := httptest.NewRequest(http.MethodGet, "/provider-icons/evil.svg", nil)
	recEvil := httptest.NewRecorder()
	r.ServeHTTP(recEvil, reqEvil)
	if recEvil.Code != http.StatusNotFound {
		t.Fatalf("symlinked icon status = %d, want 404 (body=%q)", recEvil.Code, recEvil.Body.String())
	}
	if strings.Contains(recEvil.Body.String(), "HOST_SECRET_ICON") {
		t.Fatalf("symlinked icon leaked outside file contents!")
	}

	reqOK := httptest.NewRequest(http.MethodGet, "/provider-icons/openai.svg", nil)
	recOK := httptest.NewRecorder()
	r.ServeHTTP(recOK, reqOK)
	if recOK.Code != http.StatusOK || !strings.Contains(recOK.Body.String(), "<svg>ok</svg>") {
		t.Fatalf("regular icon failed: status=%d body=%q", recOK.Code, recOK.Body.String())
	}
}
