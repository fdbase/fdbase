package server

import (
	"bytes"
	"io/fs"
	"net/http"
	"os"
	"regexp"
	"strings"

	"github.com/go-chi/chi/v5"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
)

const (
	TablesOLAPSandboxPrefix        = "/api/v1/ext/tables-olap-sandbox/"
	TablesOLAPSandboxCSP           = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'none'; img-src 'none'; style-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'"
	TrustedESMImportMapEnvVar      = "FDBASE_TRUSTED_ESM_IMPORTMAP"
	defaultTrustedESMImportMapJSON = `{"imports":{"@fdbase/shell-sdk":"/assets/shell-sdk-bridge.js","@fdbase/tone-ui":"/assets/tone-ui-bridge.js"}}`
	olapSandboxIndexHTML           = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>FDBase OLAP Sandbox</title></head><body><script type="module" src="/api/v1/ext/tables-olap-sandbox/worker-host.js"></script></body></html>`
	olapSandboxWorkerHostJS        = `globalThis.addEventListener("message",function(ev){if(!ev.data||ev.data.type!=="fdbase:olap:ping")return;if(ev.source&&typeof ev.source.postMessage==="function"){ev.source.postMessage({type:"fdbase:olap:pong",sandbox:"tables-olap-sandbox"},ev.origin||"*");}});`
)

var (
	moduleScriptTagRe      = regexp.MustCompile(`(?i)<script\b[^>]*\btype\s*=\s*["']?module["']?`)
	trustedESMBridgeAssets = []string{
		"assets/shell-sdk-bridge.js",
		"assets/tone-ui-bridge.js",
	}
)

func isTrustedESMImportMapExplicitlyDisabled() bool {
	switch strings.ToLower(strings.TrimSpace(os.Getenv(TrustedESMImportMapEnvVar))) {
	case "0", "false", "no", "off":
		return true
	default:
		return false
	}
}

func isTrustedESMImportMapEnabled() bool {
	switch strings.ToLower(strings.TrimSpace(os.Getenv(TrustedESMImportMapEnvVar))) {
	case "1", "true", "yes", "on":
		return true
	default:
		return false
	}
}

// trustedESMBridgeAssetsExistInFS returns true iff BOTH bridge ESM assets exist as regular
// non-directory files inside fsys (supporting both embed.FS and os.DirFS).
func trustedESMBridgeAssetsExistInFS(fsys fs.FS) bool {
	if fsys == nil {
		return false
	}
	for _, rel := range trustedESMBridgeAssets {
		info, err := fs.Stat(fsys, rel)
		if err != nil || info.IsDir() {
			return false
		}
	}
	return true
}

func trustedESMBridgeAssetsExist(distDir string) bool {
	distDir = strings.TrimSpace(distDir)
	if distDir == "" {
		return false
	}
	return trustedESMBridgeAssetsExistInFS(os.DirFS(distDir))
}

// injectTrustedESMImportMap injects <script type="importmap" nonce="..."> before any module script
// ONLY when Trusted ESM importmap injection is explicitly enabled via FDBASE_TRUSTED_ESM_IMPORTMAP
// (used when no static filesystem reference is available).
func injectTrustedESMImportMap(rendered []byte, nonce string) []byte {
	if !isTrustedESMImportMapEnabled() {
		return rendered
	}
	return injectTrustedESMImportMapRaw(rendered, nonce)
}

// injectTrustedESMImportMapForFS auto-detects whether both bridge ESM assets
// (assets/shell-sdk-bridge.js and assets/tone-ui-bridge.js) exist in fsys (embed.FS or os.DirFS).
// When both exist (and not explicitly disabled via FDBASE_TRUSTED_ESM_IMPORTMAP=0), it injects
// the nonce-protected importmap. If either bridge asset is missing, it ALWAYS skips injection
// so production HTML never triggers 404 script requests.
func injectTrustedESMImportMapForFS(rendered []byte, nonce string, fsys fs.FS) []byte {
	if isTrustedESMImportMapExplicitlyDisabled() {
		return rendered
	}
	if !trustedESMBridgeAssetsExistInFS(fsys) {
		return rendered
	}
	return injectTrustedESMImportMapRaw(rendered, nonce)
}

// injectTrustedESMImportMapForDist auto-detects whether both bridge script assets actually exist
// on disk under distDir/assets/ and injects the nonce-protected importmap only when both exist.
func injectTrustedESMImportMapForDist(rendered []byte, nonce, distDir string) []byte {
	distDir = strings.TrimSpace(distDir)
	if distDir == "" {
		return rendered
	}
	return injectTrustedESMImportMapForFS(rendered, nonce, os.DirFS(distDir))
}

func injectTrustedESMImportMapRaw(rendered []byte, nonce string) []byte {
	if len(rendered) == 0 {
		return rendered
	}
	nonceAttr := ""
	if n := strings.TrimSpace(nonce); n != "" {
		nonceAttr = ` nonce="` + n + `"`
	}
	snippet := []byte(`<script type="importmap"` + nonceAttr + `>` + defaultTrustedESMImportMapJSON + "</script>\n")
	insertIdx := -1
	if loc := moduleScriptTagRe.FindIndex(rendered); loc != nil {
		insertIdx = loc[0]
	}
	if headEnd := bytes.Index(bytes.ToLower(rendered), []byte("</head>")); headEnd >= 0 && (insertIdx < 0 || headEnd < insertIdx) {
		insertIdx = headEnd
	}
	if insertIdx < 0 {
		return append(snippet, rendered...)
	}
	out := make([]byte, 0, len(rendered)+len(snippet))
	return append(append(append(out, rendered[:insertIdx]...), snippet...), rendered[insertIdx:]...)
}

func mountTablesOLAPSandbox(r chi.Router) {
	handle := func(w http.ResponseWriter, req *http.Request) {
		h := w.Header()
		h.Set("Content-Security-Policy", TablesOLAPSandboxCSP)
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("X-Frame-Options", "SAMEORIGIN")
		h.Set("Cache-Control", "no-store")
		h.Set("Vary", "Cookie, Authorization")
		h.Set("Cross-Origin-Resource-Policy", "same-origin")
		h.Set("X-FDBase-Sandbox-Auth", "none")
		if strings.TrimSpace(req.Header.Get("Cookie")) != "" || strings.TrimSpace(req.Header.Get("Authorization")) != "" {
			httpx.WriteCodedStatusError(w, http.StatusForbidden, "SANDBOX_AUTH_CREDENTIALS_FORBIDDEN", "cookieless OLAP sandbox rejects cookies and authorization credentials")
			return
		}
		switch strings.TrimSpace(chi.URLParam(req, "asset")) {
		case "", "index.html":
			h.Set("Content-Type", "text/html; charset=utf-8")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(olapSandboxIndexHTML))
		case "worker-host.js":
			h.Set("Content-Type", "application/javascript; charset=utf-8")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(olapSandboxWorkerHostJS))
		default:
			http.NotFound(w, req)
		}
	}
	r.Get("/api/v1/ext/tables-olap-sandbox/", handle)
	r.Get("/api/v1/ext/tables-olap-sandbox/{asset}", handle)
}
