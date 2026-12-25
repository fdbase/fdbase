package server

import (
	"net/http"
	"strings"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	extwire "github.com/fdbase/fdbase/server/internal/ext/wire"
)

// pluginStaticAssetsMiddleware dispatches read-only static asset requests under /apps/<slug>/*
// to Cordis-mounted out-of-process plugin asset handlers while falling through cleanly when
// no plugin asset route is mounted for <slug> (preserving DevStudio L2 app routes and 404s).
// Security invariants enforced at the shell edge:
//   - Only GET and HEAD are allowed (405 Method Not Allowed otherwise)
//   - Rejects raw or percent-encoded path traversal before proxying
//   - Enforces X-Content-Type-Options: nosniff, X-Frame-Options: SAMEORIGIN,
//     Referrer-Policy: no-referrer, and strict Content-Security-Policy
func pluginStaticAssetsMiddleware(container *extruntime.Container) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		if container == nil {
			return next
		}
		dynRouter := container.Router()
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL == nil || !strings.HasPrefix(r.URL.Path, "/apps/") {
				next.ServeHTTP(w, r)
				return
			}
			if !hasMountedPluginAppPrefix(dynRouter, r.URL.Path) {
				next.ServeHTTP(w, r)
				return
			}

			w.Header().Set("X-Content-Type-Options", "nosniff")
			w.Header().Set("X-Frame-Options", "SAMEORIGIN")
			w.Header().Set("Referrer-Policy", "no-referrer")
			w.Header().Set("Content-Security-Policy", extwire.PluginStaticAssetsCSP)

			if r.Method != http.MethodGet && r.Method != http.MethodHead {
				w.Header().Set("Allow", "GET, HEAD")
				httpx.WriteCodedStatusError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED", "method not allowed")
				return
			}

			if extwire.HasPathTraversal(r.URL.Path, r.URL.EscapedPath()) {
				httpx.WriteCodedStatusError(w, http.StatusBadRequest, "INVALID_ASSET_PATH", "invalid asset path")
				return
			}

			dynRouter.ServeHTTP(w, r)
		})
	}
}

func hasMountedPluginAppPrefix(dynRouter *extruntime.DynamicRouter, reqPath string) bool {
	if dynRouter == nil || !strings.HasPrefix(reqPath, "/apps/") {
		return false
	}
	for _, prefix := range dynRouter.MountedPrefixes() {
		if !strings.HasPrefix(prefix, "/apps/") {
			continue
		}
		if reqPath == prefix || strings.HasPrefix(reqPath, prefix+"/") {
			return true
		}
	}
	return false
}
