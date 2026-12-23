package server

import (
	"compress/gzip"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/realchendahuang/fdbase/server/internal/config"
)

func TestRouterHTTPPerf_CompressionAndImmutableAssets(t *testing.T) {
	distDir := t.TempDir()
	assetsDir := filepath.Join(distDir, "assets")
	if err := os.MkdirAll(assetsDir, 0o755); err != nil {
		t.Fatalf("mkdir assets: %v", err)
	}
	indexHTML := "<!doctype html><html><head><title>FDBase</title></head><body><div id='root'></div></body></html>"
	if err := os.WriteFile(filepath.Join(distDir, "index.html"), []byte(indexHTML), 0o644); err != nil {
		t.Fatalf("write index.html: %v", err)
	}
	// Realistic compressible JS payload (~20 KB)
	jsPayload := "export const banner = '" + strings.Repeat("fdbase-fast-bundle-", 1024) + "';\n"
	if err := os.WriteFile(filepath.Join(assetsDir, "index-TestHash.js"), []byte(jsPayload), 0o644); err != nil {
		t.Fatalf("write js asset: %v", err)
	}

	router, _ := NewTestRouter(TestDeps{
		Config: config.Config{WebDistDir: distDir},
	})

	// 1. Hashed /assets/*.js must be gzip-compressed AND carry immutable 1-year Cache-Control
	req := httptest.NewRequest(http.MethodGet, "/assets/index-TestHash.js", nil)
	req.Header.Set("Accept-Encoding", "gzip")
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 for js asset, got %d", rec.Code)
	}
	if ce := rec.Header().Get("Content-Encoding"); ce != "gzip" {
		t.Fatalf("expected Content-Encoding: gzip on js asset, got %q", ce)
	}
	if cc := rec.Header().Get("Cache-Control"); !strings.Contains(cc, "immutable") || !strings.Contains(cc, "31536000") {
		t.Fatalf("expected immutable 1-year Cache-Control on /assets/*, got %q", cc)
	}
	if rec.Body.Len() >= len(jsPayload)/4 {
		t.Fatalf("expected high gzip compression ratio, raw=%d compressed=%d", len(jsPayload), rec.Body.Len())
	}
	gz, err := gzip.NewReader(rec.Body)
	if err != nil {
		t.Fatalf("gzip reader: %v", err)
	}
	decoded, err := io.ReadAll(gz)
	_ = gz.Close()
	if err != nil || string(decoded) != jsPayload {
		t.Fatalf("decompressed asset mismatch: err=%v len=%d", err, len(decoded))
	}

	// 2. SPA index.html must remain Cache-Control: no-cache and support gzip
	idxReq := httptest.NewRequest(http.MethodGet, "/", nil)
	idxReq.Header.Set("Accept-Encoding", "gzip")
	idxRec := httptest.NewRecorder()
	router.ServeHTTP(idxRec, idxReq)
	if idxRec.Code != http.StatusOK {
		t.Fatalf("expected 200 for index.html, got %d", idxRec.Code)
	}
	if cc := idxRec.Header().Get("Cache-Control"); cc != "no-cache" {
		t.Fatalf("expected Cache-Control: no-cache for index.html, got %q", cc)
	}
	if ce := idxRec.Header().Get("Content-Encoding"); ce != "gzip" {
		t.Fatalf("expected Content-Encoding: gzip on index.html, got %q", ce)
	}

	// 3. Huma JSON API (/openapi.json & /api/v1/capabilities) must compress when Accept-Encoding: gzip is sent
	apiReq := httptest.NewRequest(http.MethodGet, "/openapi.json", nil)
	apiReq.Header.Set("Accept-Encoding", "gzip")
	apiRec := httptest.NewRecorder()
	router.ServeHTTP(apiRec, apiReq)
	if apiRec.Code != http.StatusOK {
		t.Fatalf("expected 200 for /openapi.json, got %d", apiRec.Code)
	}
	if ce := apiRec.Header().Get("Content-Encoding"); ce != "gzip" {
		t.Fatalf("expected Content-Encoding: gzip on /openapi.json, got %q", ce)
	}
	capReq := httptest.NewRequest(http.MethodGet, "/api/v1/capabilities", nil)
	capReq.Header.Set("Accept-Encoding", "gzip")
	capRec := httptest.NewRecorder()
	router.ServeHTTP(capRec, capReq)
	if capRec.Code != http.StatusOK {
		t.Fatalf("expected 200 for /api/v1/capabilities, got %d", capRec.Code)
	}
	if ce := capRec.Header().Get("Content-Encoding"); ce != "gzip" {
		t.Fatalf("expected Content-Encoding: gzip on /api/v1/capabilities, got %q", ce)
	}
}
