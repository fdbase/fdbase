package wire

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/url"
	"path"
	"strings"

	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

const (
	// CapabilityHTTPAssets declares that a plugin serves read-only static frontend assets
	// under /apps/<slug>/* via http.invoke (GET/HEAD only, zero credentials).
	CapabilityHTTPAssets = "http.assets"

	// MaxTransparentHTTPBodyBytes caps decoded non-JSON transparent payloads returned via http.invoke (8 MiB).
	MaxTransparentHTTPBodyBytes = 8 << 20

	// PluginStaticAssetsCSP is the strict Content-Security-Policy enforced on all plugin
	// read-only static assets served under /apps/<slug>/* (and HTML returned via http.invoke)
	// inside sandboxed L2 iframes. Including `sandbox allow-scripts allow-forms` and
	// `form-action 'none'` prevents same-origin escape even if opened as a top-level document.
	PluginStaticAssetsCSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self' data:; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'; sandbox allow-scripts allow-forms"

	// PluginSVGSandboxCSP disables script execution on image/svg+xml responses returned
	// through /api/v1/ext/routes/<slug>/* to prevent same-origin SVG XSS.
	PluginSVGSandboxCSP = "sandbox; default-src 'none'"
)

// allowedTransparentMIMEs defines the strict media-type allowlist for non-JSON/transparent
// payloads proxied through http.invoke and /apps/<slug>/*.
var allowedTransparentMIMEs = map[string]bool{
	"application/json":                  true,
	"application/problem+json":          true,
	"application/openapi+json":          true,
	"application/vnd.oai.openapi+json":  true,
	"text/plain":                        true,
	"text/html":                         true,
	"text/css":                          true,
	"text/javascript":                   true,
	"application/javascript":            true,
	"text/calendar":                     true,
	"text/csv":                          true,
	"text/markdown":                     true,
	"text/event-stream":                 true,
	"image/svg+xml":                     true,
	"image/png":                         true,
	"image/jpeg":                        true,
	"image/webp":                        true,
	"image/gif":                         true,
	"image/x-icon":                      true,
	"image/vnd.microsoft.icon":          true,
	"font/woff2":                        true,
	"font/woff":                         true,
	"font/ttf":                          true,
	"font/otf":                          true,
	"application/octet-stream":          true,
	"application/wasm":                  true,
	"application/pdf":                   true,
}

// allowedStaticAssetMIMEs restricts /apps/<slug>/* static asset responses to web UI & static
// asset media types (strictly excluding XML/XHTML or arbitrary executable active content).
var allowedStaticAssetMIMEs = map[string]bool{
	"text/html":                 true,
	"text/css":                  true,
	"text/javascript":           true,
	"application/javascript":    true,
	"text/plain":                true,
	"application/json":          true,
	"image/svg+xml":             true,
	"image/png":                 true,
	"image/jpeg":                true,
	"image/webp":                true,
	"image/gif":                 true,
	"image/x-icon":              true,
	"image/vnd.microsoft.icon":  true,
	"font/woff2":                true,
	"font/woff":                 true,
	"font/ttf":                  true,
	"font/otf":                  true,
	"application/octet-stream":  true,
	"application/wasm":          true,
}

// extraStrippedResponseHeaders extends proxyStrippedResponseHeaders to strip additional
// security-critical headers that an external plugin must never forge or override.
var extraStrippedResponseHeaders = map[string]bool{
	"set-cookie":                           true,
	"set-cookie2":                          true,
	"access-control-allow-origin":          true,
	"access-control-allow-credentials":     true,
	"access-control-allow-methods":         true,
	"access-control-allow-headers":         true,
	"access-control-expose-headers":        true,
	"content-security-policy":              true,
	"content-security-policy-report-only":  true,
	"x-frame-options":                      true,
	"x-content-type-options":               true,
	"referrer-policy":                      true,
	"strict-transport-security":            true,
	"cross-origin-opener-policy":           true,
	"cross-origin-embedder-policy":         true,
	"cross-origin-resource-policy":         true,
}

// staticAssetAllowedRequestHeaders restricts inbound headers forwarded to /apps/<slug>/*
// static asset handlers to benign read-only content negotiation and caching headers.
var staticAssetAllowedRequestHeaders = map[string]bool{
	"accept":            true,
	"accept-language":   true,
	"cache-control":     true,
	"if-modified-since": true,
	"if-none-match":     true,
}

// staticAssetAllowedResponseHeaders restricts plugin response headers surfaced on /apps/<slug>/*
// to safe static asset metadata (all security headers are set exclusively by the host).
var staticAssetAllowedResponseHeaders = map[string]bool{
	"cache-control":       true,
	"content-disposition": true,
	"etag":                true,
	"last-modified":       true,
	"vary":                true,
}

// IsAllowedTransparentMIME reports whether contentType parses cleanly to a media type
// permitted for http.invoke transparent responses.
func IsAllowedTransparentMIME(contentType string) (normalized string, mediaType string, ok bool) {
	return parseAndCheckMIME(contentType, allowedTransparentMIMEs)
}

// IsAllowedStaticAssetMIME reports whether contentType parses cleanly to a media type
// permitted for /apps/<slug>/* read-only static assets.
func IsAllowedStaticAssetMIME(contentType string) (normalized string, mediaType string, ok bool) {
	return parseAndCheckMIME(contentType, allowedStaticAssetMIMEs)
}

func parseAndCheckMIME(raw string, allowlist map[string]bool) (string, string, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || containsHeaderCtl(trimmed) {
		return "", "", false
	}
	mt, params, err := mime.ParseMediaType(trimmed)
	if err != nil {
		return "", "", false
	}
	mt = strings.ToLower(strings.TrimSpace(mt))
	if !allowlist[mt] {
		return "", "", false
	}
	// Preserve only benign charset parameter to prevent MIME parameter injection.
	safeParams := map[string]string{}
	if cs := strings.TrimSpace(params["charset"]); cs != "" && !containsHeaderCtl(cs) {
		safeParams["charset"] = cs
	}
	if len(safeParams) == 0 {
		return mt, mt, true
	}
	formatted := mime.FormatMediaType(mt, safeParams)
	if formatted == "" {
		return mt, mt, true
	}
	return formatted, mt, true
}

func lookupHeaderCaseInsensitive(hdrs map[string]string, name string) string {
	for k, v := range hdrs {
		if strings.EqualFold(strings.TrimSpace(k), name) {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

func decodeHTTPInvokeResponseBody(res *HTTPInvokeResult) (body []byte, isTransparent bool, err error) {
	if res == nil {
		return nil, false, nil
	}
	if res.BodyBase64 != "" {
		if base64.StdEncoding.DecodedLen(len(res.BodyBase64)) > MaxTransparentHTTPBodyBytes+4 {
			return nil, true, fmt.Errorf("wire: http.invoke body_base64 exceeds %d byte limit", MaxTransparentHTTPBodyBytes)
		}
		decoded, decErr := base64.StdEncoding.DecodeString(res.BodyBase64)
		if decErr != nil {
			return nil, true, fmt.Errorf("wire: invalid http.invoke body_base64: %w", decErr)
		}
		if len(decoded) > MaxTransparentHTTPBodyBytes {
			return nil, true, fmt.Errorf("wire: http.invoke decoded body exceeds %d byte limit", MaxTransparentHTTPBodyBytes)
		}
		return decoded, true, nil
	}
	if res.BodyText != "" {
		if len(res.BodyText) > MaxTransparentHTTPBodyBytes {
			return nil, true, fmt.Errorf("wire: http.invoke body_text exceeds %d byte limit", MaxTransparentHTTPBodyBytes)
		}
		return []byte(res.BodyText), true, nil
	}
	trimmed := bytes.TrimSpace(res.Body)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return nil, false, nil
	}
	return res.Body, false, nil
}

func writeProxyError(w http.ResponseWriter, status int, msg string) {
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]string{"error": msg})
}

// writePeerHTTPInvokeResponse writes an http.invoke result to w while enforcing:
//   - strict MIME allowlist for non-JSON / explicit Content-Type payloads
//   - mandatory X-Content-Type-Options: nosniff
//   - stripping of dangerous response headers (Set-Cookie, CSP, ACAO, X-Frame-Options, etc.)
func writePeerHTTPInvokeResponse(w http.ResponseWriter, res *HTTPInvokeResult) {
	writePeerHTTPInvokeResponseWithCSP(w, res, PluginStaticAssetsCSP)
}

func writePeerHTTPInvokeResponseWithCSP(w http.ResponseWriter, res *HTTPInvokeResult, htmlCSP string) {
	body, isTransparent, err := decodeHTTPInvokeResponseBody(res)
	if err != nil {
		writeProxyError(w, http.StatusBadGateway, err.Error())
		return
	}

	rawCT := lookupHeaderCaseInsensitive(res.Headers, "Content-Type")
	var normalizedCT string
	var mediaType string
	if rawCT != "" {
		norm, mt, ok := IsAllowedTransparentMIME(rawCT)
		if !ok {
			writeProxyError(w, http.StatusBadGateway, fmt.Sprintf("wire: disallowed http.invoke response content-type %q", rawCT))
			return
		}
		normalizedCT = norm
		mediaType = mt
	} else if isTransparent {
		// Non-JSON transparent payload without explicit Content-Type fails closed.
		writeProxyError(w, http.StatusBadGateway, "wire: transparent http.invoke payload requires an allowlisted Content-Type")
		return
	} else if len(body) > 0 {
		normalizedCT = "application/json"
		mediaType = "application/json"
	}

	for k, v := range res.Headers {
		lk := strings.ToLower(strings.TrimSpace(k))
		if lk == "" || lk == "content-type" || hopByHopHeaders[lk] || proxyStrippedResponseHeaders[lk] || extraStrippedResponseHeaders[lk] {
			continue
		}
		w.Header().Set(k, v)
	}
	w.Header().Set("X-Content-Type-Options", "nosniff")
	switch mediaType {
	case "text/html":
		csp := htmlCSP
		if csp == "" {
			csp = PluginStaticAssetsCSP
		}
		w.Header().Set("Content-Security-Policy", csp)
	case "image/svg+xml":
		w.Header().Set("Content-Security-Policy", PluginSVGSandboxCSP)
	case "text/event-stream":
		if w.Header().Get("Cache-Control") == "" {
			w.Header().Set("Cache-Control", "no-cache, no-transform")
		}
		w.Header().Set("X-Accel-Buffering", "no")
	}
	if normalizedCT != "" {
		w.Header().Set("Content-Type", normalizedCT)
	}
	w.WriteHeader(res.StatusCode)
	if len(body) > 0 {
		_, _ = w.Write(body)
	}
	if mediaType == "text/event-stream" {
		if flusher, ok := w.(http.Flusher); ok {
			flusher.Flush()
		}
	}
}

// hasStaticAssetsCapability reports whether a registering plugin explicitly exposes
// read-only static frontend assets under /apps/<slug>/*.
func hasStaticAssetsCapability(slug string, params *RegisterParams) bool {
	if params == nil || !isValidWireSlug(slug) {
		return false
	}
	if !hasCapTag(params, MethodHTTPInvoke, CapabilityHTTPAssets, "ui.assets", "static.assets", "http.route", "http") {
		return false
	}
	if hasCapTag(params, CapabilityHTTPAssets, "ui.assets", "static.assets") {
		return true
	}
	appPrefix := "/apps/" + slug
	if params.Manifest != nil {
		for _, slot := range params.Manifest.UISlots {
			entry := strings.TrimSpace(slot.Entry)
			if entry == appPrefix || strings.HasPrefix(entry, appPrefix+"/") {
				return true
			}
		}
	}
	return false
}

// mountPeerStaticAssets mounts the read-only /apps/<slug> static asset proxy onto hostScope
// when the plugin declares static frontend assets. Because it attaches to hostScope, disposing
// the peer's scope immediately unmounts /apps/<slug> (zero zombie routes).
func mountPeerStaticAssets(hostScope *extruntime.Scope, slug string, peer *Peer, params *RegisterParams) error {
	if hostScope == nil || !hasStaticAssetsCapability(slug, params) {
		return nil
	}
	assetPrefix := "/apps/" + slug
	if _, err := hostScope.MountRouteE(assetPrefix, NewPeerStaticAssetsHandler(slug, peer)); err != nil {
		return fmt.Errorf("wire: mount static assets route %q: %w", assetPrefix, err)
	}
	return nil
}

// HasPathTraversal reports whether rawPath or escapedPath contains raw, percent-encoded,
// or multi-encoded (up to 3 rounds of url.PathUnescape) path traversal sequences, backslashes,
// null bytes, empty segments, or control characters.
func HasPathTraversal(rawPath, escapedPath string) bool {
	checkRaw := func(s string) bool {
		if containsHeaderCtl(s) || strings.ContainsAny(s, "\\") || strings.Contains(s, "//") {
			return true
		}
		for _, seg := range strings.Split(s, "/") {
			if seg == "." || seg == ".." {
				return true
			}
		}
		return false
	}

	lowEscaped := strings.ToLower(escapedPath)
	if strings.Contains(lowEscaped, "%2e") ||
		strings.Contains(lowEscaped, "%2f") ||
		strings.Contains(lowEscaped, "%5c") ||
		strings.Contains(lowEscaped, "%00") ||
		strings.Contains(lowEscaped, "%0a") ||
		strings.Contains(lowEscaped, "%0d") ||
		strings.Contains(lowEscaped, "..") ||
		strings.Contains(lowEscaped, "\\") {
		return true
	}
	if checkRaw(rawPath) {
		return true
	}

	// Iteratively decode percent-encoding (up to 3 rounds) to defeat double/triple-encoded traversal
	// such as %252e%252e, %252f, or %255c.
	cur := escapedPath
	for pass := 0; pass < 3; pass++ {
		next, err := url.PathUnescape(cur)
		if err != nil {
			return true
		}
		if next == cur {
			break
		}
		if checkRaw(next) {
			return true
		}
		lowNext := strings.ToLower(next)
		if strings.Contains(lowNext, "%2e") ||
			strings.Contains(lowNext, "%2f") ||
			strings.Contains(lowNext, "%5c") ||
			strings.Contains(lowNext, "%00") {
			return true
		}
		cur = next
	}
	return false
}

func validateStaticAssetRequestPath(slug string, r *http.Request) (string, error) {
	if r == nil || r.URL == nil {
		return "", fmt.Errorf("invalid asset request")
	}
	if HasPathTraversal(r.URL.Path, r.URL.EscapedPath()) {
		return "", fmt.Errorf("path traversal forbidden")
	}
	rawPath := r.URL.Path
	if containsHeaderCtl(rawPath) || strings.ContainsAny(rawPath, "?#\\") {
		return "", fmt.Errorf("invalid asset path")
	}
	prefix := "/apps/" + slug
	if rawPath != prefix && !strings.HasPrefix(rawPath, prefix+"/") {
		return "", fmt.Errorf("asset path outside plugin namespace")
	}
	rel := strings.TrimPrefix(rawPath, prefix)
	if rel == "" || rel == "/" {
		return prefix + "/index.html", nil
	}
	if strings.Contains(rel, "//") {
		return "", fmt.Errorf("empty path segment forbidden")
	}
	for _, seg := range strings.Split(rel[1:], "/") {
		if seg == "" || seg == "." || seg == ".." {
			return "", fmt.Errorf("path traversal forbidden")
		}
	}
	cleaned := path.Clean(rawPath)
	if cleaned != prefix && !strings.HasPrefix(cleaned, prefix+"/") {
		return "", fmt.Errorf("asset path escaped plugin namespace")
	}
	return cleaned, nil
}

// NewPeerStaticAssetsHandler creates a read-only static asset proxy for /apps/<slug>/*
// backed by a connected ext/wire v2 Peer via http.invoke.
// Security invariants:
//   - GET and HEAD only (405 Method Not Allowed for all other methods)
//   - Zero Principal, zero Cookie/Authorization forwarding
//   - Strict path traversal & encoded traversal rejection
//   - Strict static-asset MIME allowlist + mandatory X-Content-Type-Options: nosniff
//   - Mandatory X-Frame-Options: SAMEORIGIN, Referrer-Policy: no-referrer, and strict CSP
func NewPeerStaticAssetsHandler(slug string, peer *Peer) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		setStaticAssetSecurityHeaders(w)

		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			w.Header().Set("Allow", "GET, HEAD")
			writeStaticAssetError(w, http.StatusMethodNotAllowed, "method not allowed for read-only plugin assets")
			return
		}

		assetPath, err := validateStaticAssetRequestPath(slug, r)
		if err != nil {
			writeStaticAssetError(w, http.StatusBadRequest, err.Error())
			return
		}

		hdrs := make(map[string]string, len(staticAssetAllowedRequestHeaders))
		for k, vals := range r.Header {
			lk := strings.ToLower(strings.TrimSpace(k))
			if !staticAssetAllowedRequestHeaders[lk] || len(vals) == 0 {
				continue
			}
			if !containsHeaderCtl(vals[0]) {
				hdrs[http.CanonicalHeaderKey(lk)] = vals[0]
			}
		}

		res, err := invokePeerHTTP(r.Context(), peer, HTTPInvokeParams{
			Principal: extsdk.Principal{}, // Read-only static shell assets never receive user credentials.
			Method:    r.Method,
			Path:      assetPath,
			Headers:   hdrs,
		})
		if err != nil {
			writeStaticAssetError(w, http.StatusBadGateway, "plugin asset upstream unavailable")
			return
		}

		// Reject redirects or unexpected status codes from static asset upstream to prevent open redirects.
		switch res.StatusCode {
		case http.StatusOK, http.StatusNotModified, http.StatusNotFound:
		default:
			writeStaticAssetError(w, http.StatusBadGateway, fmt.Sprintf("disallowed plugin asset status %d", res.StatusCode))
			return
		}

		if res.StatusCode == http.StatusNotFound {
			w.WriteHeader(http.StatusNotFound)
			if r.Method != http.MethodHead {
				_, _ = w.Write([]byte("not found"))
			}
			return
		}

		if res.StatusCode == http.StatusNotModified {
			copySafeStaticAssetHeaders(w, res.Headers)
			w.WriteHeader(http.StatusNotModified)
			return
		}

		body, _, decErr := decodeHTTPInvokeResponseBody(res)
		if decErr != nil {
			writeStaticAssetError(w, http.StatusBadGateway, decErr.Error())
			return
		}

		rawCT := lookupHeaderCaseInsensitive(res.Headers, "Content-Type")
		if rawCT == "" {
			rawCT = inferStaticAssetMIMEFromPath(assetPath)
		}
		normalizedCT, mediaType, ok := IsAllowedStaticAssetMIME(rawCT)
		if !ok {
			writeStaticAssetError(w, http.StatusBadGateway, fmt.Sprintf("disallowed plugin asset content-type %q", rawCT))
			return
		}

		copySafeStaticAssetHeaders(w, res.Headers)
		if mediaType == "text/html" {
			if w.Header().Get("Cache-Control") == "" {
				w.Header().Set("Cache-Control", "no-cache")
			}
		} else {
			// Required for <script type="module"> and font subresources loaded from opaque-origin
			// sandboxed iframes (sandbox="allow-scripts allow-forms", Origin: null).
			// Strictly never sets Access-Control-Allow-Credentials.
			w.Header().Set("Access-Control-Allow-Origin", "*")
			w.Header().Add("Vary", "Origin")
		}
		// Re-assert host security headers last so no upstream metadata can ever weaken them.
		setStaticAssetSecurityHeaders(w)
		w.Header().Set("Content-Type", normalizedCT)
		w.WriteHeader(http.StatusOK)
		if r.Method != http.MethodHead && len(body) > 0 {
			_, _ = w.Write(body)
		}
	})
}

func setStaticAssetSecurityHeaders(w http.ResponseWriter) {
	h := w.Header()
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("X-Frame-Options", "SAMEORIGIN")
	h.Set("Referrer-Policy", "no-referrer")
	h.Set("Content-Security-Policy", PluginStaticAssetsCSP)
}

func copySafeStaticAssetHeaders(w http.ResponseWriter, hdrs map[string]string) {
	for k, v := range hdrs {
		lk := strings.ToLower(strings.TrimSpace(k))
		if !staticAssetAllowedResponseHeaders[lk] || containsHeaderCtl(v) {
			continue
		}
		w.Header().Set(http.CanonicalHeaderKey(lk), v)
	}
}

func writeStaticAssetError(w http.ResponseWriter, status int, msg string) {
	setStaticAssetSecurityHeaders(w)
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]string{"error": msg})
}

const (
	// PluginPublicRouteCSP is a scoped CSP for delegated guest routes (/public/ext/<slug>/*):
	// allows same-origin fetch/form submission (`connect-src 'self'`, `form-action 'self'`) for
	// guest portals such as ext-external-portal while blocking framing and third-party exfiltration.
	PluginPublicRouteCSP = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"

	maxPublicRouteRequestBodyBytes int64 = 4 << 20
)

func collectDeclaredPublicRoutes(params *RegisterParams) []string {
	if params == nil {
		return nil
	}
	seen := make(map[string]struct{})
	var out []string
	add := func(raw string) {
		p := strings.TrimSpace(raw)
		if p == "" || !strings.HasPrefix(p, "/") || strings.ContainsAny(p, " \t\r\n?#\\") || strings.Contains(p, "..") {
			return
		}
		if _, dup := seen[p]; dup {
			return
		}
		seen[p] = struct{}{}
		out = append(out, p)
	}
	for _, r := range params.PublicRoutes {
		add(r)
	}
	if params.Metadata != nil {
		if csv := strings.TrimSpace(params.Metadata["public_routes"]); csv != "" {
			for _, item := range strings.Split(csv, ",") {
				add(item)
			}
		}
	}
	if params.Manifest != nil {
		for _, capTag := range params.Manifest.Provides {
			const prefix = "public.route:"
			if strings.HasPrefix(strings.ToLower(strings.TrimSpace(capTag)), prefix) {
				add(strings.TrimSpace(capTag)[len(prefix):])
			}
		}
	}
	return out
}

func matchesDeclaredPublicRoute(subPath string, allowedPrefixes []string) bool {
	if subPath == "" || subPath[0] != '/' {
		return false
	}
	for _, raw := range allowedPrefixes {
		prefix := strings.TrimSuffix(strings.TrimSpace(raw), "/")
		if prefix == "" {
			continue
		}
		if subPath == prefix || strings.HasPrefix(subPath, prefix+"/") {
			return true
		}
	}
	return false
}

func mountPeerPublicRoutes(hostScope *extruntime.Scope, slug string, peer *Peer, params *RegisterParams) error {
	if hostScope == nil || !isValidWireSlug(slug) {
		return nil
	}
	allowed := collectDeclaredPublicRoutes(params)
	if len(allowed) == 0 {
		return nil
	}
	routePrefix := "/public/ext/" + slug
	if _, err := hostScope.MountRouteE(routePrefix, NewPeerPublicRouteHandler(slug, peer, allowed)); err != nil {
		return fmt.Errorf("wire: mount public guest route %q: %w", routePrefix, err)
	}
	return nil
}

// NewPeerPublicRouteHandler exposes strictly allowlisted delegated-token guest routes under
// `/public/ext/<slug>/*` without weakening `auth.RequireAuth` on `/api/v1/ext/routes/*`.
// Host session cookies and Authorization headers are stripped before forwarding; plugins must
// verify their own delegated guest token (e.g. X-Portal-Token / query token).
func NewPeerPublicRouteHandler(slug string, peer *Peer, allowedPrefixes []string) http.Handler {
	prefix := "/public/ext/" + slug
	prefixes := append([]string(nil), allowedPrefixes...)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if peer == nil || peer.IsClosed() {
			writeProxyError(w, http.StatusBadGateway, "plugin peer is offline")
			return
		}
		if HasPathTraversal(r.URL.Path, r.URL.EscapedPath()) {
			writeProxyError(w, http.StatusBadRequest, "invalid path")
			return
		}
		if !strings.HasPrefix(r.URL.Path, prefix) {
			writeProxyError(w, http.StatusNotFound, "public route not found")
			return
		}
		subPath := strings.TrimPrefix(r.URL.Path, prefix)
		if subPath == "" {
			subPath = "/"
		}
		if !matchesDeclaredPublicRoute(subPath, prefixes) {
			writeProxyError(w, http.StatusNotFound, "public route not declared by plugin")
			return
		}

		// Read bounded body for guest POST/PUT/PATCH submissions (e.g. portal dispute / signoff).
		var body []byte
		if r.Body != nil {
			limited := io.LimitReader(r.Body, maxPublicRouteRequestBodyBytes+1)
			raw, err := io.ReadAll(limited)
			if err != nil {
				writeProxyError(w, http.StatusBadRequest, "failed to read request body")
				return
			}
			if int64(len(raw)) > maxPublicRouteRequestBodyBytes {
				writeProxyError(w, http.StatusRequestEntityTooLarge, "request body too large")
				return
			}
			body = raw
		}

		// Forward safe headers only — NEVER forward host session cookies or host Authorization headers.
		hdrs := make(map[string]string)
		for k, vals := range r.Header {
			if len(vals) == 0 {
				continue
			}
			lk := strings.ToLower(strings.TrimSpace(k))
			if lk == "cookie" || lk == "authorization" || lk == "x-fdbase-plugin-token" {
				continue
			}
			if hopByHopHeaders[lk] {
				continue
			}
			hdrs[k] = vals[0]
		}
		hdrs["X-FDBase-Public-Route"] = "true"

		res, err := invokePeerHTTP(r.Context(), peer, HTTPInvokeParams{
			Method:  r.Method,
			Path:    subPath,
			Query:   r.URL.RawQuery,
			Headers: hdrs,
			Body:    body,
			// Explicitly unauthenticated guest principal (zero host user/org privilege).
			Principal: extsdk.Principal{Role: "guest"},
		})
		if err != nil {
			if errors.Is(err, ErrPeerClosed) || errors.Is(err, ErrPluginOffline) {
				writeProxyError(w, http.StatusBadGateway, "plugin peer disconnected")
				return
			}
			writeProxyError(w, http.StatusBadGateway, "plugin public route invocation failed")
			return
		}
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("Cache-Control", "no-store")
		writePeerHTTPInvokeResponseWithCSP(w, res, PluginPublicRouteCSP)
	})
}

func inferStaticAssetMIMEFromPath(assetPath string) string {
	switch strings.ToLower(path.Ext(assetPath)) {
	case ".html", ".htm":
		return "text/html; charset=utf-8"
	case ".js", ".mjs":
		return "text/javascript; charset=utf-8"
	case ".css":
		return "text/css; charset=utf-8"
	case ".svg":
		return "image/svg+xml"
	case ".png":
		return "image/png"
	case ".jpg", ".jpeg":
		return "image/jpeg"
	case ".webp":
		return "image/webp"
	case ".gif":
		return "image/gif"
	case ".ico":
		return "image/x-icon"
	case ".woff2":
		return "font/woff2"
	case ".woff":
		return "font/woff"
	case ".ttf":
		return "font/ttf"
	case ".otf":
		return "font/otf"
	case ".json":
		return "application/json"
	case ".wasm":
		return "application/wasm"
	case ".txt":
		return "text/plain; charset=utf-8"
	default:
		return ""
	}
}
