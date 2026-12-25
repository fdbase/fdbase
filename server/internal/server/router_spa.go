package server

import (
	"crypto/rand"
	"encoding/base64"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/go-chi/chi/v5/middleware"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	"github.com/fdbase/fdbase/server/internal/core/brand"
)

func mountSPA(r chi.Router, distDir string, brandMgr *brand.Manager, allowedEntryOrigins []string) {
	absDist, err := filepath.Abs(distDir)
	if err != nil {
		return
	}
	indexPath := filepath.Join(absDist, "index.html")
	if _, err := os.Stat(indexPath); err != nil {
		if alt, altErr := filepath.Abs("web/dist"); altErr == nil {
			if _, statErr := os.Stat(filepath.Join(alt, "index.html")); statErr == nil {
				absDist = alt
				indexPath = filepath.Join(absDist, "index.html")
			} else {
				return
			}
		} else {
			return
		}
	}

	var (
		indexMu       sync.RWMutex
		cachedHTML    []byte
		cachedModTime time.Time
	)
	loadIndexHTML := func() ([]byte, error) {
		st, err := os.Stat(indexPath)
		if err != nil {
			return nil, err
		}
		indexMu.RLock()
		if len(cachedHTML) > 0 && st.ModTime().Equal(cachedModTime) {
			out := cachedHTML
			indexMu.RUnlock()
			return out, nil
		}
		indexMu.RUnlock()

		raw, err := os.ReadFile(indexPath)
		if err != nil {
			return nil, err
		}
		indexMu.Lock()
		cachedHTML = raw
		cachedModTime = st.ModTime()
		indexMu.Unlock()
		return raw, nil
	}

	generateCSPNonce := func() string {
		var buf [16]byte
		if _, err := rand.Read(buf[:]); err != nil {
			return ""
		}
		return base64.RawStdEncoding.EncodeToString(buf[:])
	}

	const (
		spaCSPPrefix = "default-src 'self'; script-src 'self' 'nonce-"
		spaCSPMid    = "'; style-src 'self' 'nonce-"
	)
	spaCSPSuffix := "'; style-src-attr 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' ws: wss:; media-src 'self' blob:; " +
		buildSPAFrameSrcDirective(allowedEntryOrigins) +
		"; object-src 'none'; base-uri 'self'; " +
		buildSPAFormActionDirective(allowedEntryOrigins) +
		"; frame-ancestors 'none'"
	setSPASecurityHeaders := func(w http.ResponseWriter, nonce string) {
		h := w.Header()
		h.Set("X-Frame-Options", "DENY")
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Referrer-Policy", "strict-origin-when-cross-origin")
		if nonce != "" {
			var sb strings.Builder
			sb.Grow(len(spaCSPPrefix) + len(spaCSPMid) + len(spaCSPSuffix) + 2*len(nonce))
			sb.WriteString(spaCSPPrefix)
			sb.WriteString(nonce)
			sb.WriteString(spaCSPMid)
			sb.WriteString(nonce)
			sb.WriteString(spaCSPSuffix)
			h.Set("Content-Security-Policy", sb.String())
		}
	}

	serveIndex := func(w http.ResponseWriter, req *http.Request) {
		rawHTML, readErr := loadIndexHTML()
		if readErr != nil {
			httpx.WriteJSONStatusError(w, http.StatusInternalServerError, "failed to load index.html")
			return
		}
		var locale string
		if req.URL.RawQuery != "" {
			locale = strings.TrimSpace(req.URL.Query().Get("locale"))
		}
		if locale == "" {
			locale = brand.LocaleFromAcceptLanguage(req.Header.Get("Accept-Language"))
		}
		nonce := generateCSPNonce()
		var rendered []byte
		if brandMgr != nil {
			rendered = brandMgr.InjectHTMLWithNonce(rawHTML, locale, nonce)
		} else {
			rendered = brand.InjectHTMLWithNonce(brand.DefaultConfig(), rawHTML, locale, nonce)
		}
		rendered = injectTrustedESMImportMapForDist(rendered, nonce, absDist)
		setSPASecurityHeaders(w, nonce)
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-cache")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(rendered)
	}

	compressStatic := middleware.Compress(5)
	fileServer := http.FileServer(http.Dir(absDist))
	compressedFileServer := compressStatic(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		setSPASecurityHeaders(w, "")
		if strings.HasPrefix(req.URL.Path, "/assets/") {
			w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
		} else {
			w.Header().Set("Cache-Control", "public, max-age=3600")
		}
		fileServer.ServeHTTP(w, req)
	}))
	compressedIndex := compressStatic(http.HandlerFunc(serveIndex))

	r.NotFound(func(w http.ResponseWriter, req *http.Request) {
		if strings.HasPrefix(req.URL.Path, "/api/") ||
			strings.HasPrefix(req.URL.Path, "/gateway/") ||
			strings.HasPrefix(req.URL.Path, "/apps/") ||
			strings.HasPrefix(req.URL.Path, "/provider-icons/") ||
			req.URL.Path == "/metrics" ||
			req.URL.Path == "/openapi.json" ||
			req.URL.Path == "/docs" {
			http.NotFound(w, req)
			return
		}
		if req.URL.Path == "/" || req.URL.Path == "/index.html" {
			compressedIndex.ServeHTTP(w, req)
			return
		}
		candidate := filepath.Join(absDist, filepath.Clean(req.URL.Path))
		if info, err := os.Stat(candidate); err == nil && !info.IsDir() {
			compressedFileServer.ServeHTTP(w, req)
			return
		}
		// Never fall back to SPA index.html for missing hashed static assets (/assets/*);
		// returning 404 lets browsers & ErrorBoundary detect stale post-release chunks cleanly
		// instead of throwing MIME-type errors on 200 text/html.
		if strings.HasPrefix(req.URL.Path, "/assets/") {
			http.NotFound(w, req)
			return
		}
		compressedIndex.ServeHTTP(w, req)
	})
}
