package extensions

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	coreauth "github.com/fdbase/fdbase/server/internal/core/auth"
	extwire "github.com/fdbase/fdbase/server/internal/ext/wire"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
)

// CASReferenceChecker reports whether a plugin CAS object (`key` / `sha256Hex`) is still
// referenced by active domain metadata and therefore must not be deleted.
type CASReferenceChecker func(ctx context.Context, orgID, pluginSlug, blobKey, sha256Hex string) (bool, error)

type casHandlerRuntimeState struct {
	mu      sync.RWMutex
	checker CASReferenceChecker
}

var casRuntimeByHandler sync.Map // map[*Handler]*casHandlerRuntimeState

func getCASRuntimeState(h *Handler, create bool) *casHandlerRuntimeState {
	if h == nil {
		return nil
	}
	if v, ok := casRuntimeByHandler.Load(h); ok {
		return v.(*casHandlerRuntimeState)
	}
	if !create {
		return nil
	}
	actual, _ := casRuntimeByHandler.LoadOrStore(h, &casHandlerRuntimeState{})
	return actual.(*casHandlerRuntimeState)
}

// SetCASReferenceChecker registers a fail-closed active-reference guard invoked before
// DELETE /api/v1/ext/cas/{org_id}/{sha256} removes an object from BlobStore.
func (h *Handler) SetCASReferenceChecker(fn CASReferenceChecker) {
	if h == nil {
		return
	}
	st := getCASRuntimeState(h, true)
	st.mu.Lock()
	st.checker = fn
	st.mu.Unlock()
}

const (
	// DefaultMaxPluginCASObjectBytes is the hard ceiling per uploaded plugin CAS object (128 MiB).
	DefaultMaxPluginCASObjectBytes int64 = 128 << 20
	// pluginCASMemSpillBytes is the threshold above which incoming PUT streams spill to a private temp file
	// so concurrent uploads never cause unbounded heap pressure.
	pluginCASMemSpillBytes int64 = 512 << 10

	ScopeBlobCASRead  = "blob:cas_read"
	ScopeBlobCASWrite = "blob:cas_write"
	ScopeBlobCASGC    = "blob:cas_gc"

	defaultPluginCASRatePerSec = 200.0
	defaultPluginCASBurst      = 400.0
)

type pluginCASAuth struct {
	Principal coreauth.Principal
	OrgID     string
	Slug      string
}

type pluginCASPutResponse struct {
	Key         string `json:"key"`
	SHA256      string `json:"sha256"`
	SizeBytes   int64  `json:"size_bytes"`
	ContentType string `json:"content_type"`
	Existed     bool   `json:"existed"`
}

type casRateBucket struct {
	tokens float64
	last   time.Time
}

type casRateLimiter struct {
	mu      sync.Mutex
	buckets map[string]*casRateBucket
	rate    float64
	burst   float64
}

func newCASRateLimiter(rate, burst float64) *casRateLimiter {
	if rate <= 0 {
		rate = defaultPluginCASRatePerSec
	}
	if burst <= 0 {
		burst = defaultPluginCASBurst
	}
	return &casRateLimiter{
		buckets: make(map[string]*casRateBucket),
		rate:    rate,
		burst:   burst,
	}
}

func (l *casRateLimiter) allow(key string, now time.Time) bool {
	if l == nil {
		return true
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if len(l.buckets) > 4096 {
		for k, b := range l.buckets {
			if now.Sub(b.last) > 5*time.Minute {
				delete(l.buckets, k)
			}
		}
	}
	b, ok := l.buckets[key]
	if !ok {
		b = &casRateBucket{tokens: l.burst, last: now}
		l.buckets[key] = b
	}
	elapsed := now.Sub(b.last).Seconds()
	if elapsed > 0 {
		b.tokens += elapsed * l.rate
		if b.tokens > l.burst {
			b.tokens = l.burst
		}
		b.last = now
	}
	if b.tokens < 1.0 {
		return false
	}
	b.tokens -= 1.0
	return true
}

// registerCASRawRoutes mounts L2-CAS-01 directly on the root chi.Router passed to RegisterRaw,
// which sits outside server/router.go's apiRouter group (so 128 MiB streaming PUT/GET bypasses
// both the 60s request timeout and gzip compression middleware) while preserving dedicated
// X-FDBase-Plugin-Token authentication (matching /api/v1/ext/wire/{ws,stream} and /api/v1/ext/vfs-stream).
func (h *Handler) registerCASRawRoutes(r chi.Router) {
	r.Head("/api/v1/ext/cas/{org_id}/{sha256}", h.handlePluginCASHead)
	r.Put("/api/v1/ext/cas/{org_id}/{sha256}", h.handlePluginCASPut)
	r.Get("/api/v1/ext/cas/{org_id}/{sha256}", h.handlePluginCASGet)
	r.Delete("/api/v1/ext/cas/{org_id}/{sha256}", h.handlePluginCASDelete)
}

func (h *Handler) registerCASRawOpenAPI(api huma.API) {
	params := []*huma.Param{
		{Name: "org_id", In: "path", Required: true, Description: "Tenant organization ID (must match plugin token tenant)", Schema: &huma.Schema{Type: huma.TypeString}},
		{Name: "sha256", In: "path", Required: true, Description: "64-character lowercase hex SHA-256 content digest", Schema: &huma.Schema{Type: huma.TypeString}},
	}
	api.OpenAPI().AddOperation(&huma.Operation{
		OperationID: "head-ext-cas-object",
		Method:      http.MethodHead,
		Path:        "/api/v1/ext/cas/{org_id}/{sha256}",
		Summary:     "Check whether a content-addressed object already exists in the calling plugin's isolated CAS namespace (L2-CAS-01)",
		Tags:        []string{"Extensions"},
		Parameters:  params,
		Responses: map[string]*huma.Response{
			"200": {Description: "Object exists in plugin CAS namespace (returns X-Blob-Size and ETag)"},
			"400": {Description: "Invalid org_id or sha256 digest"},
			"401": {Description: "Missing or invalid plugin token"},
			"403": {Description: "Cross-tenant, cross-plugin, or missing CAS read scope"},
			"404": {Description: "Object not found"},
		},
	})
	api.OpenAPI().AddOperation(&huma.Operation{
		OperationID: "put-ext-cas-object",
		Method:      http.MethodPut,
		Path:        "/api/v1/ext/cas/{org_id}/{sha256}",
		Summary:     "Stream-upload and SHA-256 verify a content-addressed object into the calling plugin's isolated CAS namespace (L2-CAS-01)",
		Tags:        []string{"Extensions"},
		Parameters:  params,
		Responses: map[string]*huma.Response{
			"200": {Description: "Object already existed with matching SHA-256 (idempotent)"},
			"201": {Description: "Object verified and stored in plugin CAS namespace"},
			"400": {Description: "Invalid path parameters or streaming SHA-256 mismatch"},
			"401": {Description: "Missing or invalid plugin token"},
			"403": {Description: "Cross-tenant, cross-plugin, or missing CAS write scope"},
			"413": {Description: "Object exceeds maximum allowed size (default 128 MiB)"},
		},
	})
	api.OpenAPI().AddOperation(&huma.Operation{
		OperationID: "get-ext-cas-object",
		Method:      http.MethodGet,
		Path:        "/api/v1/ext/cas/{org_id}/{sha256}",
		Summary:     "Stream-read a content-addressed object from the calling plugin's isolated CAS namespace with HTTP Range support (L2-CAS-01)",
		Tags:        []string{"Extensions"},
		Parameters:  params,
		Responses: map[string]*huma.Response{
			"200": {Description: "Full binary object stream"},
			"206": {Description: "Partial binary object stream satisfying Range header"},
			"400": {Description: "Invalid org_id or sha256 digest"},
			"401": {Description: "Missing or invalid plugin token"},
			"403": {Description: "Cross-tenant, cross-plugin, or missing CAS read scope"},
			"404": {Description: "Object not found"},
			"416": {Description: "Requested byte range not satisfiable"},
		},
	})
	api.OpenAPI().AddOperation(&huma.Operation{
		OperationID: "delete-ext-cas-object",
		Method:      http.MethodDelete,
		Path:        "/api/v1/ext/cas/{org_id}/{sha256}",
		Summary:     "Delete a content-addressed object strictly within the calling plugin's isolated CAS namespace (L2-CAS-01)",
		Tags:        []string{"Extensions"},
		Parameters:  params,
		Responses: map[string]*huma.Response{
			"204": {Description: "Object deleted (idempotent)"},
			"400": {Description: "Invalid org_id or sha256 digest"},
			"401": {Description: "Missing or invalid plugin token"},
			"403": {Description: "Cross-tenant, cross-plugin, or missing CAS GC scope"},
			"409": {Description: "Object is still referenced by active records and cannot be deleted"},
		},
	})
}

func (h *Handler) maxPluginCASBytes() int64 {
	if h != nil && h.PluginCASMaxBytes > 0 {
		return h.PluginCASMaxBytes
	}
	return DefaultMaxPluginCASObjectBytes
}

func (h *Handler) Close() error {
	if h == nil {
		return nil
	}
	if v, ok := casRuntimeByHandler.LoadAndDelete(h); ok {
		st := v.(*casHandlerRuntimeState)
		st.mu.Lock()
		st.checker = nil
		st.mu.Unlock()
	}
	h.casMu.Lock()
	bs := h.lazyBlobStore
	h.lazyBlobStore = nil
	h.casMu.Unlock()
	if bs != nil {
		return bs.Close()
	}
	return nil
}

func (h *Handler) isPluginCASObjectReferenced(ctx context.Context, auth pluginCASAuth, key, normSHA string) (bool, error) {
	if h == nil {
		return false, nil
	}
	if st := getCASRuntimeState(h, false); st != nil {
		st.mu.RLock()
		fn := st.checker
		st.mu.RUnlock()
		if fn != nil {
			return fn(ctx, auth.OrgID, auth.Slug, key, normSHA)
		}
	}
	return false, nil
}

func (h *Handler) resolveCASBlobStore() (drivers.BlobStore, error) {
	if h == nil {
		return nil, errors.New("blob store unavailable")
	}
	if h.BlobStore != nil {
		return h.BlobStore, nil
	}
	h.casMu.Lock()
	defer h.casMu.Unlock()
	if h.lazyBlobStore != nil {
		return h.lazyBlobStore, nil
	}
	dir := strings.TrimSpace(h.BlobDataDir)
	if dir == "" {
		return nil, errors.New("blob store is not configured")
	}
	local, err := drivers.NewLocalCASBlobStore(dir)
	if err != nil {
		return nil, err
	}
	h.lazyBlobStore = local
	return h.lazyBlobStore, nil
}

func (h *Handler) checkCASRateLimit(orgID, slug string) bool {
	h.casMu.Lock()
	if h.casLimiter == nil {
		h.casLimiter = newCASRateLimiter(defaultPluginCASRatePerSec, defaultPluginCASBurst)
	}
	limiter := h.casLimiter
	h.casMu.Unlock()
	return limiter.allow(orgID+":"+slug, time.Now())
}

// authenticatePluginCAS enforces fail-closed authentication, tenant org_id binding,
// plugin slug pinning, and manifest/token CAS scope authorization.
func (h *Handler) authenticatePluginCAS(w http.ResponseWriter, r *http.Request, requiredScope string) (pluginCASAuth, bool) {
	if h == nil || (h.Auth == nil && h.PluginTokenVerifier == nil) {
		httpx.WriteCodedStatusError(w, http.StatusServiceUnavailable, "CAS_AUTH_UNAVAILABLE", "plugin CAS authentication service is not configured")
		return pluginCASAuth{}, false
	}

	tok := extwire.ExtractPluginToken(r)
	if tok == "" {
		httpx.WriteCodedStatusError(w, http.StatusUnauthorized, "UNAUTHORIZED", "missing plugin token")
		return pluginCASAuth{}, false
	}

	var (
		p   coreauth.Principal
		err error
	)
	if h.PluginTokenVerifier != nil {
		p, err = h.PluginTokenVerifier(r.Context(), tok)
	} else {
		p, err = h.Auth.AuthenticateAPIToken(r.Context(), tok)
	}
	if err != nil {
		httpx.WriteCodedStatusError(w, http.StatusUnauthorized, "UNAUTHORIZED", "invalid or expired plugin token")
		return pluginCASAuth{}, false
	}

	reqSlug := strings.TrimSpace(r.Header.Get("X-FDBase-Plugin-Slug"))
	if reqSlug == "" {
		reqSlug = strings.TrimSpace(r.URL.Query().Get("slug"))
	}

	resolvedSlug, err := authorizeWireWSPrincipal(p, reqSlug)
	if err != nil {
		status := http.StatusForbidden
		code := "CAS_PLUGIN_FORBIDDEN"
		if errors.Is(err, extwire.ErrUnauthorized) {
			status = http.StatusUnauthorized
			code = "UNAUTHORIZED"
		}
		httpx.WriteCodedStatusError(w, status, code, err.Error())
		return pluginCASAuth{}, false
	}
	resolvedSlug = strings.TrimSpace(resolvedSlug)
	if resolvedSlug == "" {
		httpx.WriteCodedStatusError(w, http.StatusForbidden, "CAS_PLUGIN_FORBIDDEN", "plugin slug binding is required for CAS access")
		return pluginCASAuth{}, false
	}

	pathOrgID := strings.TrimSpace(chi.URLParam(r, "org_id"))
	tokenOrgID := strings.TrimSpace(p.User.OrgID)
	if pathOrgID == "" || tokenOrgID == "" || subtle.ConstantTimeCompare([]byte(pathOrgID), []byte(tokenOrgID)) != 1 {
		httpx.WriteCodedStatusError(w, http.StatusForbidden, "CAS_TENANT_MISMATCH", "org_id does not match authenticated plugin token tenant")
		return pluginCASAuth{}, false
	}

	if !h.pluginCASScopeAllowed(p.Scopes, resolvedSlug, requiredScope) {
		httpx.WriteCodedStatusError(w, http.StatusForbidden, "CAS_SCOPE_FORBIDDEN", fmt.Sprintf("plugin %q lacks required scope %q", resolvedSlug, requiredScope))
		return pluginCASAuth{}, false
	}

	if !h.checkCASRateLimit(tokenOrgID, resolvedSlug) {
		httpx.WriteCodedStatusError(w, http.StatusTooManyRequests, "CAS_RATE_LIMITED", "plugin CAS rate limit exceeded")
		return pluginCASAuth{}, false
	}

	return pluginCASAuth{
		Principal: p,
		OrgID:     tokenOrgID,
		Slug:      resolvedSlug,
	}, true
}

func (h *Handler) pluginCASScopeAllowed(tokenScopes []string, slug, requiredScope string) bool {
	hasExplicitTokenCASScope := false
	tokenExplicitlyAllows := false
	tokenHasWildcard := false
	for _, raw := range tokenScopes {
		sc := strings.TrimSpace(raw)
		if sc == "*" || sc == "blob:*" {
			tokenHasWildcard = true
		}
		if strings.HasPrefix(sc, "blob:cas_") || sc == "blob:*" {
			hasExplicitTokenCASScope = true
			if casScopeSatisfies(sc, requiredScope) {
				tokenExplicitlyAllows = true
			}
		}
	}
	if hasExplicitTokenCASScope && !tokenExplicitlyAllows {
		return false
	}

	// 1. If the plugin is registered in ExtRegistry with declared scopes (ManifestV2.DeclaredScopes
	//    or Permissions.Scopes), enforce the union of manifest scopes. Note: out-of-process Wire v2
	//    plugins are registered via UpsertManifest so ext is nil and the manifest lives on snap.Manifest.
	if h.ExtRegistry != nil {
		if snap, ext, ok := h.ExtRegistry.Get(slug); ok {
			m := snap.Manifest
			if m == nil && ext != nil {
				m = ext.Manifest()
			}
			if m != nil && (len(m.DeclaredScopes) > 0 || len(m.Permissions.Scopes) > 0) {
				for _, raw := range m.DeclaredScopes {
					if casScopeSatisfies(strings.TrimSpace(raw), requiredScope) {
						return true
					}
				}
				for _, raw := range m.Permissions.Scopes {
					if casScopeSatisfies(strings.TrimSpace(raw), requiredScope) {
						return true
					}
				}
				return false
			}
		}
	}

	// 2. Fail-closed for unregistered sidecars or manifests without declared scopes:
	// never implicitly grant CAS access (especially blob:cas_gc DELETE) unless the token itself
	// explicitly carries the required blob:cas_* / blob:* / * scope.
	return tokenExplicitlyAllows || tokenHasWildcard
}

func casScopeSatisfies(granted, required string) bool {
	if granted == "*" || granted == "blob:*" || granted == required {
		return true
	}
	// Write capability implies read (HEAD/GET) for deduplication checks within the plugin's own prefix.
	if required == ScopeBlobCASRead && granted == ScopeBlobCASWrite {
		return true
	}
	return false
}

func (h *Handler) createCASStagingTempFile() (*os.File, error) {
	var stageDir string
	if h != nil && strings.TrimSpace(h.BlobDataDir) != "" {
		stageDir = filepath.Join(strings.TrimSpace(h.BlobDataDir), ".cas-staging")
		if err := os.MkdirAll(stageDir, 0o700); err != nil {
			return nil, err
		}
	}
	f, err := os.CreateTemp(stageDir, "fdbase-cas-*")
	if err != nil {
		return nil, err
	}
	if chErr := f.Chmod(0o600); chErr != nil {
		name := f.Name()
		_ = f.Close()
		_ = os.Remove(name)
		return nil, chErr
	}
	return f, nil
}

func sanitizeCASHeaderValue(v string) string {
	v = strings.TrimSpace(v)
	v = strings.ReplaceAll(v, "\r", "")
	v = strings.ReplaceAll(v, "\n", "")
	return v
}

func writeSafePluginCASBinaryHeaders(w http.ResponseWriter, normSHA, origContentType string) {
	// L2-CAS-01 is a pure binary data plane: NEVER echo untrusted uploaded MIME types (e.g. text/html, image/svg+xml)
	// as Content-Type on same-origin responses (DECISIONS #26).
	w.Header().Set("Content-Type", "application/octet-stream")
	if safeOrig := sanitizeCASHeaderValue(origContentType); safeOrig != "" {
		w.Header().Set("X-Blob-Content-Type", safeOrig)
	}
	w.Header().Set("Content-Disposition", "attachment")
	w.Header().Set("Content-Security-Policy", "default-src 'none'; sandbox")
	w.Header().Set("X-Frame-Options", "DENY")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Accept-Ranges", "bytes")
	w.Header().Set("ETag", `"`+normSHA+`"`)
	w.Header().Set("X-Blob-SHA256", normSHA)
	w.Header().Set("Cache-Control", "private, immutable")
}

func resolvePluginCASKeyOrWriteErr(w http.ResponseWriter, auth pluginCASAuth, rawSHA256 string) (key, normSHA string, ok bool) {
	normSHA = strings.ToLower(strings.TrimSpace(rawSHA256))
	k, err := drivers.PluginCASBlobKey(auth.OrgID, auth.Slug, normSHA)
	if err != nil {
		httpx.WriteCodedStatusError(w, http.StatusBadRequest, "INVALID_ARGUMENT", err.Error())
		return "", "", false
	}
	return k, normSHA, true
}

func (h *Handler) handlePluginCASHead(w http.ResponseWriter, r *http.Request) {
	auth, ok := h.authenticatePluginCAS(w, r, ScopeBlobCASRead)
	if !ok {
		return
	}
	key, normSHA, ok := resolvePluginCASKeyOrWriteErr(w, auth, chi.URLParam(r, "sha256"))
	if !ok {
		return
	}
	bs, err := h.resolveCASBlobStore()
	if err != nil {
		httpx.WriteCodedStatusError(w, http.StatusServiceUnavailable, "CAS_STORAGE_UNAVAILABLE", "blob store unavailable")
		return
	}
	info, err := bs.Stat(r.Context(), key)
	if err != nil {
		if errors.Is(err, drivers.ErrBlobNotFound) {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		httpx.WriteCodedStatusError(w, http.StatusInternalServerError, "CAS_STORAGE_ERROR", "failed to stat CAS object")
		return
	}
	w.Header().Set("X-Blob-Size", strconv.FormatInt(info.SizeBytes, 10))
	w.Header().Set("X-Blob-SHA256", normSHA)
	w.Header().Set("Content-Length", strconv.FormatInt(info.SizeBytes, 10))
	w.Header().Set("ETag", `"`+normSHA+`"`)
	w.Header().Set("Accept-Ranges", "bytes")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusOK)
}

func (h *Handler) handlePluginCASPut(w http.ResponseWriter, r *http.Request) {
	auth, ok := h.authenticatePluginCAS(w, r, ScopeBlobCASWrite)
	if !ok {
		return
	}
	key, normSHA, ok := resolvePluginCASKeyOrWriteErr(w, auth, chi.URLParam(r, "sha256"))
	if !ok {
		return
	}
	bs, err := h.resolveCASBlobStore()
	if err != nil {
		httpx.WriteCodedStatusError(w, http.StatusServiceUnavailable, "CAS_STORAGE_UNAVAILABLE", "blob store unavailable")
		return
	}

	maxBytes := h.maxPluginCASBytes()
	if r.ContentLength > maxBytes {
		httpx.WriteCodedStatusError(w, http.StatusRequestEntityTooLarge, "CAS_OBJECT_TOO_LARGE", fmt.Sprintf("object exceeds %d bytes limit", maxBytes))
		return
	}

	contentType := strings.TrimSpace(r.Header.Get("Content-Type"))
	if contentType == "" {
		contentType = "application/octet-stream"
	}

	// Stream body into memory (<= 512 KiB) or a private temp file (> 512 KiB) while computing SHA-256
	// so neither memory nor BlobStore is polluted on size overflow or digest mismatch.
	hasher := sha256.New()
	limited := io.LimitReader(r.Body, maxBytes+1)
	var (
		memBuf    bytes.Buffer
		tmpFile   *os.File
		tmpPath   string
		totalSize int64
	)
	defer func() {
		if tmpFile != nil {
			_ = tmpFile.Close()
		}
		if tmpPath != "" {
			_ = os.Remove(tmpPath)
		}
	}()

	buf := make([]byte, 32<<10)
	for {
		n, readErr := limited.Read(buf)
		if n > 0 {
			totalSize += int64(n)
			if totalSize > maxBytes {
				httpx.WriteCodedStatusError(w, http.StatusRequestEntityTooLarge, "CAS_OBJECT_TOO_LARGE", fmt.Sprintf("object exceeds %d bytes limit", maxBytes))
				return
			}
			chunk := buf[:n]
			_, _ = hasher.Write(chunk)
			if tmpFile == nil {
				if int64(memBuf.Len())+int64(n) <= pluginCASMemSpillBytes {
					_, _ = memBuf.Write(chunk)
				} else {
					f, fErr := h.createCASStagingTempFile()
					if fErr != nil {
						httpx.WriteCodedStatusError(w, http.StatusInternalServerError, "CAS_STORAGE_ERROR", "failed to allocate staging buffer")
						return
					}
					tmpFile = f
					tmpPath = f.Name()
					if memBuf.Len() > 0 {
						if _, wErr := tmpFile.Write(memBuf.Bytes()); wErr != nil {
							httpx.WriteCodedStatusError(w, http.StatusInternalServerError, "CAS_STORAGE_ERROR", "failed to spill staging buffer")
							return
						}
						memBuf.Reset()
					}
					if _, wErr := tmpFile.Write(chunk); wErr != nil {
						httpx.WriteCodedStatusError(w, http.StatusInternalServerError, "CAS_STORAGE_ERROR", "failed to write staging buffer")
						return
					}
				}
			} else {
				if _, wErr := tmpFile.Write(chunk); wErr != nil {
					httpx.WriteCodedStatusError(w, http.StatusInternalServerError, "CAS_STORAGE_ERROR", "failed to write staging buffer")
					return
				}
			}
		}
		if readErr == io.EOF {
			break
		}
		if readErr != nil {
			httpx.WriteCodedStatusError(w, http.StatusBadRequest, "INVALID_ARGUMENT", "failed to read upload stream")
			return
		}
	}

	actualSHA := hex.EncodeToString(hasher.Sum(nil))
	if subtle.ConstantTimeCompare([]byte(actualSHA), []byte(normSHA)) != 1 {
		httpx.WriteCodedStatusError(w, http.StatusBadRequest, "CAS_DIGEST_MISMATCH", fmt.Sprintf("sha256 mismatch: expected %s, got %s", normSHA, actualSHA))
		return
	}

	// Idempotent deduplication check after verifying digest integrity.
	if info, statErr := bs.Stat(r.Context(), key); statErr == nil {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("ETag", `"`+normSHA+`"`)
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(pluginCASPutResponse{
			Key:         key,
			SHA256:      normSHA,
			SizeBytes:   info.SizeBytes,
			ContentType: contentType,
			Existed:     true,
		})
		return
	}

	var src io.Reader
	if tmpFile != nil {
		if _, seekErr := tmpFile.Seek(0, io.SeekStart); seekErr != nil {
			httpx.WriteCodedStatusError(w, http.StatusInternalServerError, "CAS_STORAGE_ERROR", "failed to rewind staging buffer")
			return
		}
		src = tmpFile
	} else {
		src = bytes.NewReader(memBuf.Bytes())
	}

	info, putErr := bs.Put(r.Context(), key, src, totalSize, contentType)
	if putErr != nil {
		httpx.WriteCodedStatusError(w, http.StatusInternalServerError, "CAS_STORAGE_ERROR", "failed to persist CAS object")
		return
	}

	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("ETag", `"`+normSHA+`"`)
	w.WriteHeader(http.StatusCreated)
	_ = json.NewEncoder(w).Encode(pluginCASPutResponse{
		Key:         key,
		SHA256:      normSHA,
		SizeBytes:   info.SizeBytes,
		ContentType: contentType,
		Existed:     false,
	})
}

func (h *Handler) handlePluginCASGet(w http.ResponseWriter, r *http.Request) {
	auth, ok := h.authenticatePluginCAS(w, r, ScopeBlobCASRead)
	if !ok {
		return
	}
	key, normSHA, ok := resolvePluginCASKeyOrWriteErr(w, auth, chi.URLParam(r, "sha256"))
	if !ok {
		return
	}
	bs, err := h.resolveCASBlobStore()
	if err != nil {
		httpx.WriteCodedStatusError(w, http.StatusServiceUnavailable, "CAS_STORAGE_UNAVAILABLE", "blob store unavailable")
		return
	}

	rangeHdr := strings.TrimSpace(r.Header.Get("Range"))
	if rangeHdr != "" {
		statInfo, statErr := bs.Stat(r.Context(), key)
		if statErr != nil {
			if errors.Is(statErr, drivers.ErrBlobNotFound) {
				httpx.WriteCodedStatusError(w, http.StatusNotFound, "CAS_OBJECT_NOT_FOUND", "CAS object not found")
				return
			}
			httpx.WriteCodedStatusError(w, http.StatusInternalServerError, "CAS_STORAGE_ERROR", "failed to stat CAS object")
			return
		}
		start, end, hasRange, rngErr := drivers.ParseHTTPByteRange(rangeHdr, statInfo.SizeBytes)
		if rngErr != nil {
			w.Header().Set("Content-Range", fmt.Sprintf("bytes */%d", statInfo.SizeBytes))
			httpx.WriteCodedStatusError(w, http.StatusRequestedRangeNotSatisfiable, "CAS_RANGE_NOT_SATISFIABLE", "requested byte range not satisfiable")
			return
		}
		if hasRange {
			length := end - start + 1
			rc, info, getErr := bs.GetRange(r.Context(), key, start, length)
			if getErr != nil {
				if errors.Is(getErr, drivers.ErrRangeNotSatisfiable) {
					w.Header().Set("Content-Range", fmt.Sprintf("bytes */%d", statInfo.SizeBytes))
					httpx.WriteCodedStatusError(w, http.StatusRequestedRangeNotSatisfiable, "CAS_RANGE_NOT_SATISFIABLE", "requested byte range not satisfiable")
					return
				}
				if errors.Is(getErr, drivers.ErrBlobNotFound) {
					httpx.WriteCodedStatusError(w, http.StatusNotFound, "CAS_OBJECT_NOT_FOUND", "CAS object not found")
					return
				}
				httpx.WriteCodedStatusError(w, http.StatusInternalServerError, "CAS_STORAGE_ERROR", "failed to stream CAS byte range")
				return
			}
			defer func() { _ = rc.Close() }()
			writeSafePluginCASBinaryHeaders(w, normSHA, info.ContentType)
			w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, end, statInfo.SizeBytes))
			w.Header().Set("Content-Length", strconv.FormatInt(length, 10))
			w.WriteHeader(http.StatusPartialContent)
			_, _ = io.Copy(w, rc)
			return
		}
	}

	rc, info, getErr := bs.Get(r.Context(), key)
	if getErr != nil {
		if errors.Is(getErr, drivers.ErrBlobNotFound) {
			httpx.WriteCodedStatusError(w, http.StatusNotFound, "CAS_OBJECT_NOT_FOUND", "CAS object not found")
			return
		}
		httpx.WriteCodedStatusError(w, http.StatusInternalServerError, "CAS_STORAGE_ERROR", "failed to read CAS object")
		return
	}
	defer func() { _ = rc.Close() }()

	writeSafePluginCASBinaryHeaders(w, normSHA, info.ContentType)
	if info.SizeBytes >= 0 {
		w.Header().Set("Content-Length", strconv.FormatInt(info.SizeBytes, 10))
	}
	w.WriteHeader(http.StatusOK)
	_, _ = io.Copy(w, rc)
}

func (h *Handler) handlePluginCASDelete(w http.ResponseWriter, r *http.Request) {
	auth, ok := h.authenticatePluginCAS(w, r, ScopeBlobCASGC)
	if !ok {
		return
	}
	key, normSHA, ok := resolvePluginCASKeyOrWriteErr(w, auth, chi.URLParam(r, "sha256"))
	if !ok {
		return
	}
	referenced, refErr := h.isPluginCASObjectReferenced(r.Context(), auth, key, normSHA)
	if refErr != nil {
		httpx.WriteCodedStatusError(w, http.StatusServiceUnavailable, "CAS_REFERENCE_CHECK_FAILED", "failed to verify active CAS object references")
		return
	}
	if referenced {
		httpx.WriteCodedStatusError(w, http.StatusConflict, "CAS_OBJECT_REFERENCED", "cannot delete CAS object while active database references exist")
		return
	}
	bs, err := h.resolveCASBlobStore()
	if err != nil {
		httpx.WriteCodedStatusError(w, http.StatusServiceUnavailable, "CAS_STORAGE_UNAVAILABLE", "blob store unavailable")
		return
	}
	if err := bs.Delete(r.Context(), key); err != nil {
		httpx.WriteCodedStatusError(w, http.StatusInternalServerError, "CAS_STORAGE_ERROR", "failed to delete CAS object")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
