package kb

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	coreops "github.com/fdbase/fdbase/server/internal/core/ops"
	extwire "github.com/fdbase/fdbase/server/internal/ext/wire"
	modkb "github.com/fdbase/fdbase/server/internal/modules/kb"
	platformcrypto "github.com/fdbase/fdbase/server/internal/platform/crypto"
)

const (
	scopedTicketPrefix      = "fdft_v1"
	defaultScopedTicketTTL  = 5 * time.Minute
	minScopedTicketTTL      = 30 * time.Second
	maxScopedTicketTTL      = 15 * time.Minute
	maxVFSStreamWriteBytes  = 64 << 20 // 64 MiB
	maxPreviewStreamBytes   = 64 << 20 // 64 MiB
	maxPreviewCacheTotalCap = 512 << 20
)

var (
	errScopedTicketInvalid = errors.New("invalid scoped file ticket")
	errScopedTicketExpired = errors.New("scoped file ticket expired")
)

// ScopedFileTicketClaims represents the HMAC-SHA256 signed single-file capability envelope.
// Strictly excludes .master.key, user session cookies, and JWT/PAT credentials.
type ScopedFileTicketClaims struct {
	TicketID      string `json:"tid"`
	OrgID         string `json:"oid"`
	SpaceID       string `json:"sid"`
	SpaceSlug     string `json:"slug"`
	RelPath       string `json:"path"`
	PluginID      string `json:"pid"`
	UserID        string `json:"uid"`
	UserRole      string `json:"role,omitempty"`
	Mode          string `json:"mode"` // "read" | "write"
	EffectivePerm string `json:"perm"` // "read" | "write" | "admin"
	SHA256        string `json:"sha256,omitempty"`
	IssuedAt      int64  `json:"iat"`
	ExpiresAt     int64  `json:"exp"`
}

// CreateScopedFileTicketInput is the request payload for POST /api/v1/spaces/{slug}/files/scoped-ticket.
type CreateScopedFileTicketInput struct {
	Slug string `path:"slug"`
	Body struct {
		RelPath    string `json:"rel_path,omitempty" doc:"Space-relative path to the target file"`
		Path       string `json:"path,omitempty" doc:"Optional alias for rel_path"`
		PluginID   string `json:"plugin_id" minLength:"1" doc:"Target plugin slug or extension ID"`
		Mode       string `json:"mode,omitempty" default:"read" enum:",read,write" doc:"Ticket access mode (read or write)"`
		TTLSeconds int    `json:"ttl_seconds,omitempty" doc:"Optional TTL in seconds (clamped to 30..900, default 300)"`
	}
}

// ScopedFileTicketResponse is the JSON body returned by POST /api/v1/spaces/{slug}/files/scoped-ticket.
type ScopedFileTicketResponse struct {
	Ticket           string    `json:"ticket"`
	ExpiresAt        time.Time `json:"expires_at"`
	Mode             string    `json:"mode"`
	SpaceSlug        string    `json:"space_slug"`
	RelPath          string    `json:"rel_path"`
	PluginID         string    `json:"plugin_id"`
	SHA256           string    `json:"sha256"`
	SizeBytes        int64     `json:"size_bytes"`
	MimeType         string    `json:"mime_type"`
	StreamURL        string    `json:"stream_url"`
	PreviewStreamURL string    `json:"preview_stream_url"`
	PreviewUploadURL string    `json:"preview_upload_url"`
}

// CreateScopedFileTicketOutput wraps ScopedFileTicketResponse for Huma.
type CreateScopedFileTicketOutput struct {
	Body ScopedFileTicketResponse
}

func (h *Handler) ticketNow() time.Time {
	if h != nil && h.TicketNow != nil {
		return h.TicketNow().UTC()
	}
	return time.Now().UTC()
}

func (h *Handler) ensureFallbackTicketKey() ([]byte, error) {
	h.ticketMu.Lock()
	defer h.ticketMu.Unlock()
	if len(h.fallbackTicketKey) == 32 {
		return h.fallbackTicketKey, nil
	}
	key := make([]byte, 32)
	if _, err := rand.Read(key); err != nil {
		return nil, fmt.Errorf("generate fallback scoped ticket key: %w", err)
	}
	h.fallbackTicketKey = key
	return h.fallbackTicketKey, nil
}

func (h *Handler) signScopedTicket(claims ScopedFileTicketClaims) (string, error) {
	raw, err := json.Marshal(claims)
	if err != nil {
		return "", fmt.Errorf("marshal scoped ticket claims: %w", err)
	}
	payloadB64 := base64.RawURLEncoding.EncodeToString(raw)
	signingInput := scopedTicketPrefix + "." + payloadB64

	var mac []byte
	if h.Vault != nil {
		mac, err = h.Vault.HMACSign(platformcrypto.DomainScopedFileTicket, []byte(signingInput))
		if err != nil {
			return "", fmt.Errorf("sign scoped ticket: %w", err)
		}
	} else {
		key, keyErr := h.ensureFallbackTicketKey()
		if keyErr != nil {
			return "", keyErr
		}
		m := hmac.New(sha256.New, key)
		_, _ = m.Write([]byte(signingInput))
		mac = m.Sum(nil)
	}
	return signingInput + "." + base64.RawURLEncoding.EncodeToString(mac), nil
}

func (h *Handler) verifyScopedTicket(rawToken string) (ScopedFileTicketClaims, error) {
	token := strings.TrimSpace(rawToken)
	dot1 := strings.IndexByte(token, '.')
	if dot1 != len(scopedTicketPrefix) || token[:dot1] != scopedTicketPrefix {
		return ScopedFileTicketClaims{}, errScopedTicketInvalid
	}
	dot2 := strings.LastIndexByte(token, '.')
	if dot2 <= dot1+1 || dot2 >= len(token)-1 {
		return ScopedFileTicketClaims{}, errScopedTicketInvalid
	}
	payloadB64 := token[dot1+1 : dot2]
	if strings.IndexByte(payloadB64, '.') >= 0 {
		return ScopedFileTicketClaims{}, errScopedTicketInvalid
	}
	sig, err := base64.RawURLEncoding.DecodeString(token[dot2+1:])
	if err != nil || len(sig) != sha256.Size {
		return ScopedFileTicketClaims{}, errScopedTicketInvalid
	}

	signingInput := []byte(token[:dot2])
	if h.Vault != nil {
		if !h.Vault.HMACVerify(platformcrypto.DomainScopedFileTicket, signingInput, sig) {
			return ScopedFileTicketClaims{}, errScopedTicketInvalid
		}
	} else {
		h.ticketMu.Lock()
		key := append([]byte(nil), h.fallbackTicketKey...)
		h.ticketMu.Unlock()
		if len(key) != 32 {
			return ScopedFileTicketClaims{}, errScopedTicketInvalid
		}
		m := hmac.New(sha256.New, key)
		_, _ = m.Write(signingInput)
		expected := m.Sum(nil)
		if subtle.ConstantTimeCompare(expected, sig) != 1 {
			return ScopedFileTicketClaims{}, errScopedTicketInvalid
		}
	}

	payloadJSON, err := base64.RawURLEncoding.DecodeString(payloadB64)
	if err != nil {
		return ScopedFileTicketClaims{}, errScopedTicketInvalid
	}
	var claims ScopedFileTicketClaims
	if err := json.Unmarshal(payloadJSON, &claims); err != nil {
		return ScopedFileTicketClaims{}, errScopedTicketInvalid
	}
	if !isValidTicketID(claims.TicketID) || claims.SpaceSlug == "" || claims.RelPath == "" || claims.PluginID == "" {
		return ScopedFileTicketClaims{}, errScopedTicketInvalid
	}
	if claims.Mode != "read" && claims.Mode != "write" {
		return ScopedFileTicketClaims{}, errScopedTicketInvalid
	}
	nowUnix := h.ticketNow().Unix()
	if claims.ExpiresAt <= nowUnix {
		return ScopedFileTicketClaims{}, errScopedTicketExpired
	}
	return claims, nil
}

func isValidTicketID(id string) bool {
	if len(id) < 16 || len(id) > 64 {
		return false
	}
	for i := 0; i < len(id); i++ {
		c := id[i]
		if !((c >= 'a' && c <= 'f') || (c >= '0' && c <= '9')) {
			return false
		}
	}
	return true
}

func newTicketID() (string, error) {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(b[:]), nil
}

func isValidPluginIdentifier(s string) bool {
	if len(s) == 0 || len(s) > 128 {
		return false
	}
	if strings.Contains(s, "..") || strings.ContainsAny(s, "/\\ \t\r\n") {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_' || c == '.') {
			return false
		}
	}
	return true
}

func scopesAllowFileMode(scopes []string, mode string) bool {
	if len(scopes) == 0 {
		return false
	}
	for _, raw := range scopes {
		s := strings.ToLower(strings.TrimSpace(raw))
		if s == "" {
			continue
		}
		if s == "*" || s == "space:*" || s == "spaces:*" || s == "kb:*" || s == "vfs:*" || s == "files:*" {
			return true
		}
		if mode == "read" {
			switch s {
			case "read", "space:read", "spaces:read", "kb:read", "vfs:read", "files:read":
				return true
			}
		}
		if mode == "write" {
			switch s {
			case "write", "space:write", "spaces:write", "kb:write", "vfs:write", "files:write":
				return true
			}
		}
	}
	return false
}

// resolveAndAuthorizePluginForMode enforces the PluginScopes leg of UserRBAC ∩ SpaceACL ∩ PluginScopes.
func (h *Handler) resolveAndAuthorizePluginForMode(pluginID, mode string) (string, error) {
	if !isValidPluginIdentifier(pluginID) {
		return "", httpx.NewCodedError(http.StatusBadRequest, "INVALID_INPUT", "invalid plugin_id")
	}
	if h.ExtRegistry == nil && h.Container == nil {
		return pluginID, nil
	}
	if h.ExtRegistry != nil {
		if snap, _, ok := h.ExtRegistry.Get(pluginID); ok {
			if snap.Manifest == nil || !scopesAllowFileMode(snap.Manifest.Permissions.Scopes, mode) {
				return "", httpx.NewCodedError(http.StatusForbidden, "FORBIDDEN", fmt.Sprintf("plugin %q scopes do not permit %s access", snap.Slug, mode))
			}
			return snap.Slug, nil
		}
		for _, snap := range h.ExtRegistry.List() {
			if snap.ID == pluginID || (snap.Manifest != nil && snap.Manifest.ID == pluginID) {
				if snap.Manifest == nil || !scopesAllowFileMode(snap.Manifest.Permissions.Scopes, mode) {
					return "", httpx.NewCodedError(http.StatusForbidden, "FORBIDDEN", fmt.Sprintf("plugin %q scopes do not permit %s access", snap.Slug, mode))
				}
				return snap.Slug, nil
			}
		}
		return "", httpx.NewCodedError(http.StatusForbidden, "FORBIDDEN", fmt.Sprintf("plugin %q is not registered or active", pluginID))
	}
	if h.Container != nil && !h.Container.IsActive(pluginID) {
		return "", httpx.NewCodedError(http.StatusForbidden, "FORBIDDEN", fmt.Sprintf("plugin %q is not active", pluginID))
	}
	return pluginID, nil
}

// verifyOptionalPluginToken validates X-FDBase-Plugin-Token / Authorization: Bearer when presented
// on /api/v1/ext/* streaming routes, enforcing slug pinning against claims.PluginID.
func (h *Handler) verifyOptionalPluginToken(r *http.Request, expectedPluginSlug string) error {
	tok := extwire.ExtractPluginToken(r)
	if tok == "" {
		return nil
	}
	if h.Auth == nil {
		return nil
	}
	p, err := h.Auth.AuthenticateAPIToken(r.Context(), tok)
	if err != nil {
		return httpx.NewCodedError(http.StatusUnauthorized, "AUTH_UNAUTHORIZED", "invalid plugin token")
	}
	if p.User.Status != auth.StatusActive {
		return httpx.NewCodedError(http.StatusUnauthorized, "AUTH_UNAUTHORIZED", "plugin token user inactive")
	}
	hasGlobalManage := false
	var boundSlugs []string
	for _, rawScope := range p.Scopes {
		sc := strings.TrimSpace(rawScope)
		switch {
		case sc == "*" || sc == "ext:manage":
			hasGlobalManage = true
		case strings.HasPrefix(sc, "ext:manage:"):
			if slug := strings.TrimSpace(strings.TrimPrefix(sc, "ext:manage:")); slug != "" {
				boundSlugs = append(boundSlugs, slug)
			}
		}
	}
	if hasGlobalManage {
		return nil
	}
	for _, s := range boundSlugs {
		if s == expectedPluginSlug {
			return nil
		}
	}
	return httpx.NewCodedError(http.StatusForbidden, "FORBIDDEN", "plugin token is not authorized for ticket plugin_id")
}

func (h *Handler) registerScopedTicketRoutes(api huma.API) {
	huma.Register(api, huma.Operation{
		OperationID: "issue-space-file-scoped-ticket",
		Method:      http.MethodPost,
		Path:        "/api/v1/spaces/{slug}/files/scoped-ticket",
		Summary:     "Issue a short-lived single-file HMAC ticket (UserRBAC ∩ SpaceACL ∩ PluginScopes) for streaming VFS/preview data planes",
		Tags:        []string{"Spaces"},
	}, func(ctx context.Context, in *CreateScopedFileTicketInput) (*CreateScopedFileTicketOutput, error) {
		if h.KBVFS == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "kb vfs service unavailable")
		}
		relPath := strings.TrimSpace(in.Body.RelPath)
		if relPath == "" {
			relPath = strings.TrimSpace(in.Body.Path)
		}
		if relPath == "" {
			return nil, httpx.NewCodedError(http.StatusBadRequest, "INVALID_INPUT", "rel_path is required")
		}
		pluginID := strings.TrimSpace(in.Body.PluginID)
		if pluginID == "" {
			return nil, httpx.NewCodedError(http.StatusBadRequest, "INVALID_INPUT", "plugin_id is required")
		}
		mode := strings.ToLower(strings.TrimSpace(in.Body.Mode))
		if mode == "" {
			mode = "read"
		}
		if mode != "read" && mode != "write" {
			return nil, httpx.NewCodedError(http.StatusBadRequest, "INVALID_INPUT", "mode must be read or write")
		}

		// 1. UserRBAC + SpaceACL + User PAT scope check
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		requiredPerm := auth.PermRead
		if mode == "write" {
			requiredPerm = auth.PermWrite
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, requiredPerm); err != nil {
			return nil, err
		}
		if p, ok := auth.PrincipalFromContext(ctx); ok && p.AuthMethod == auth.AuthMethodBearer && len(p.Scopes) > 0 {
			if !scopesAllowFileMode(p.Scopes, mode) {
				return nil, httpx.NewCodedError(http.StatusForbidden, "FORBIDDEN", "api token scopes do not permit requested file mode")
			}
		}
		effPerm, err := h.enforcePathACL(ctx, sp.ID, relPath, false, requiredPerm)
		if err != nil {
			return nil, err
		}

		// 2. PluginScopes intersection check
		boundPlugin, err := h.resolveAndAuthorizePluginForMode(pluginID, mode)
		if err != nil {
			return nil, err
		}

		// 3. Stat target file (must exist and be a regular file)
		sf, err := h.KBVFS.StatFile(ctx, sp.Slug, relPath)
		if err != nil {
			return nil, httpx.MapErr(err)
		}

		// 4. Sign short-lived single-file ticket
		ttl := defaultScopedTicketTTL
		if in.Body.TTLSeconds > 0 {
			ttl = time.Duration(in.Body.TTLSeconds) * time.Second
			if ttl < minScopedTicketTTL {
				ttl = minScopedTicketTTL
			}
			if ttl > maxScopedTicketTTL {
				ttl = maxScopedTicketTTL
			}
		}
		now := h.ticketNow()
		expiresAt := now.Add(ttl)
		tid, err := newTicketID()
		if err != nil {
			return nil, httpx.NewCodedError(http.StatusInternalServerError, "INTERNAL_ERROR", "failed to generate ticket id")
		}
		var userRole string
		if p, ok := auth.PrincipalFromContext(ctx); ok {
			userRole = p.User.Role
		} else if h.Auth == nil {
			userRole = auth.RoleOwner
		}
		userID := httpx.CurrentUserID(ctx)
		if userID == "" && h.Auth == nil {
			userID = httpx.DefaultLocalActorID
		}
		claims := ScopedFileTicketClaims{
			TicketID:      tid,
			OrgID:         sp.OrgID,
			SpaceID:       sp.ID,
			SpaceSlug:     sp.Slug,
			RelPath:       sf.RelPath,
			PluginID:      boundPlugin,
			UserID:        userID,
			UserRole:      userRole,
			Mode:          mode,
			EffectivePerm: effPerm,
			SHA256:        sf.SHA256,
			IssuedAt:      now.Unix(),
			ExpiresAt:     expiresAt.Unix(),
		}
		ticket, err := h.signScopedTicket(claims)
		if err != nil {
			return nil, httpx.NewCodedError(http.StatusInternalServerError, "INTERNAL_ERROR", "failed to sign scoped ticket")
		}

		out := &CreateScopedFileTicketOutput{}
		out.Body = ScopedFileTicketResponse{
			Ticket:           ticket,
			ExpiresAt:        expiresAt,
			Mode:             mode,
			SpaceSlug:        sp.Slug,
			RelPath:          sf.RelPath,
			PluginID:         boundPlugin,
			SHA256:           sf.SHA256,
			SizeBytes:        sf.SizeBytes,
			MimeType:         sf.MimeType,
			StreamURL:        "/api/v1/ext/vfs-stream/" + ticket,
			PreviewStreamURL: "/api/v1/spaces/" + sp.Slug + "/files/preview-stream/" + ticket,
			PreviewUploadURL: "/api/v1/ext/preview-stream/" + ticket,
		}
		return out, nil
	})

	// Document raw streaming data-plane endpoints in OpenAPI 3.1.
	api.OpenAPI().AddOperation(&huma.Operation{
		OperationID: "get-ext-vfs-stream",
		Method:      http.MethodGet,
		Path:        "/api/v1/ext/vfs-stream/{ticket}",
		Summary:     "Stream-read the single VFS file bound to a signed short-lived scoped ticket",
		Tags:        []string{"Extensions"},
		Parameters: []*huma.Param{
			{Name: "ticket", In: "path", Required: true, Schema: &huma.Schema{Type: huma.TypeString}},
		},
		Responses: map[string]*huma.Response{
			"200": {Description: "Raw file byte stream (supports HTTP Range)"},
			"401": {Description: "Invalid or expired scoped ticket"},
			"403": {Description: "Plugin token mismatch"},
			"404": {Description: "File not found"},
		},
	})
	api.OpenAPI().AddOperation(&huma.Operation{
		OperationID: "put-ext-vfs-stream",
		Method:      http.MethodPut,
		Path:        "/api/v1/ext/vfs-stream/{ticket}",
		Summary:     "Atomically write back the single VFS file bound to a mode=write scoped ticket with optimistic SHA-256 locking and audit logging",
		Tags:        []string{"Extensions"},
		Parameters: []*huma.Param{
			{Name: "ticket", In: "path", Required: true, Schema: &huma.Schema{Type: huma.TypeString}},
			{Name: "If-Match", In: "header", Required: false, Schema: &huma.Schema{Type: huma.TypeString}},
			{Name: "X-Expected-SHA256", In: "header", Required: false, Schema: &huma.Schema{Type: huma.TypeString}},
		},
		Responses: map[string]*huma.Response{
			"200": {Description: "Updated file metadata with new SHA-256"},
			"401": {Description: "Invalid or expired scoped ticket"},
			"403": {Description: "Ticket is read-only or plugin token mismatch"},
			"409": {Description: "Optimistic lock version conflict"},
			"413": {Description: "Payload exceeds 64 MiB limit"},
		},
	})
	api.OpenAPI().AddOperation(&huma.Operation{
		OperationID: "put-ext-preview-stream",
		Method:      http.MethodPut,
		Path:        "/api/v1/ext/preview-stream/{ticket}",
		Summary:     "Upload a rendered read-only preview artifact (strictly allowlisted PDF/raster image MIME, <= 64 MiB) bound to a scoped ticket",
		Tags:        []string{"Extensions"},
		Parameters: []*huma.Param{
			{Name: "ticket", In: "path", Required: true, Schema: &huma.Schema{Type: huma.TypeString}},
		},
		Responses: map[string]*huma.Response{
			"200": {Description: "Preview artifact cached"},
			"401": {Description: "Invalid or expired scoped ticket"},
			"403": {Description: "Plugin token mismatch"},
			"413": {Description: "Preview artifact exceeds 64 MiB limit"},
			"415": {Description: "Disallowed or mismatched Content-Type (HTML/SVG strictly blocked)"},
		},
	})
	api.OpenAPI().AddOperation(&huma.Operation{
		OperationID: "get-space-file-preview-stream",
		Method:      http.MethodGet,
		Path:        "/api/v1/spaces/{slug}/files/preview-stream/{ticket}",
		Summary:     "Stream a cached read-only preview artifact to the authenticated same-origin user (X-Frame-Options: SAMEORIGIN, safe MIME allowlist)",
		Tags:        []string{"Spaces"},
		Parameters: []*huma.Param{
			{Name: "slug", In: "path", Required: true, Schema: &huma.Schema{Type: huma.TypeString}},
			{Name: "ticket", In: "path", Required: true, Schema: &huma.Schema{Type: huma.TypeString}},
		},
		Responses: map[string]*huma.Response{
			"200": {Description: "Rendered preview stream (PDF or raster image)"},
			"401": {Description: "Unauthenticated or invalid/expired ticket"},
			"403": {Description: "Cross-space, cross-user, or ACL denied"},
			"404": {Description: "Preview artifact not yet uploaded or expired"},
		},
	})
}

func (h *Handler) handleExtVFSStreamGet(w http.ResponseWriter, r *http.Request) {
	if h.KBVFS == nil {
		httpx.WriteJSONStatusError(w, http.StatusServiceUnavailable, "kb vfs service unavailable")
		return
	}
	claims, err := h.verifyScopedTicket(chi.URLParam(r, "ticket"))
	if err != nil {
		httpx.WriteJSONStatusError(w, http.StatusUnauthorized, err.Error())
		return
	}
	if err := h.verifyOptionalPluginToken(r, claims.PluginID); err != nil {
		httpx.WriteHumaOrPlainErr(w, err)
		return
	}
	w.Header().Set("Cache-Control", "private, no-store")
	if claims.SHA256 != "" {
		w.Header().Set("X-FDBase-File-SHA256", claims.SHA256)
	}
	if err := h.KBVFS.ServeDownloadForView(w, r, claims.SpaceSlug, claims.RelPath, claims.EffectivePerm); err != nil {
		httpx.WriteRawErr(w, err)
	}
}

func (h *Handler) handleExtVFSStreamPut(w http.ResponseWriter, r *http.Request) {
	if h.KBVFS == nil {
		httpx.WriteJSONStatusError(w, http.StatusServiceUnavailable, "kb vfs service unavailable")
		return
	}
	claims, err := h.verifyScopedTicket(chi.URLParam(r, "ticket"))
	if err != nil {
		httpx.WriteJSONStatusError(w, http.StatusUnauthorized, err.Error())
		return
	}
	if claims.Mode != "write" {
		httpx.WriteJSONStatusError(w, http.StatusForbidden, "read-only scoped ticket cannot write file")
		return
	}
	if err := h.verifyOptionalPluginToken(r, claims.PluginID); err != nil {
		httpx.WriteHumaOrPlainErr(w, err)
		return
	}

	limited := io.LimitReader(r.Body, maxVFSStreamWriteBytes+1)
	data, err := io.ReadAll(limited)
	if err != nil {
		httpx.WriteJSONStatusError(w, http.StatusBadRequest, "failed to read request body")
		return
	}
	if int64(len(data)) > maxVFSStreamWriteBytes {
		httpx.WriteJSONStatusError(w, http.StatusRequestEntityTooLarge, "file write payload exceeds 64 MiB limit")
		return
	}

	expectedSHA := strings.TrimSpace(r.Header.Get("X-Expected-SHA256"))
	if expectedSHA == "" {
		expectedSHA = strings.TrimSpace(r.Header.Get("If-Match"))
	}
	mimeType := ""
	if rawCT := strings.TrimSpace(r.Header.Get("Content-Type")); rawCT != "" {
		if mediaType, _, parseErr := mime.ParseMediaType(rawCT); parseErr == nil && mediaType != "application/octet-stream" {
			mimeType = mediaType
		}
	}

	sf, err := h.KBVFS.WriteFileWithExpectedSHA256(r.Context(), claims.SpaceSlug, claims.RelPath, data, mimeType, claims.UserID, expectedSHA)
	if err != nil {
		if errors.Is(err, modkb.ErrVersionConflict) {
			httpx.WriteJSONStatusError(w, http.StatusConflict, err.Error())
			return
		}
		httpx.WriteRawErr(w, err)
		return
	}
	if !modkb.ShouldSkipRefineryPath(sf.RelPath) {
		if trigger := h.refineryTrigger(); trigger != nil {
			_, _ = trigger.TriggerRefine(r.Context(), claims.SpaceSlug, sf.RelPath, false)
		}
	}
	if h.Audit != nil {
		h.Audit.Record(r.Context(), coreops.AuditWriteInput{
			OrgID:      claims.OrgID,
			SpaceID:    claims.SpaceID,
			ActorType:  "plugin",
			ActorID:    claims.UserID,
			Action:     "kb.vfs_stream.write",
			TargetType: "space_file",
			TargetID:   sf.ID,
			Detail: map[string]any{
				"space_slug": claims.SpaceSlug,
				"rel_path":   sf.RelPath,
				"plugin_id":  claims.PluginID,
				"ticket_id":  claims.TicketID,
				"sha256":     sf.SHA256,
				"size_bytes": sf.SizeBytes,
			},
		})
	}

	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"rel_path":   sf.RelPath,
		"sha256":     sf.SHA256,
		"size_bytes": sf.SizeBytes,
		"mime_type":  sf.MimeType,
		"updated_at": sf.UpdatedAt,
	})
}

// --- Safe Preview Stream Allowlist & Ticket-Isolated Cache ---

func normalizeAllowedPreviewMIME(rawCT string) (string, bool) {
	mediaType, _, err := mime.ParseMediaType(strings.TrimSpace(rawCT))
	if err != nil {
		return "", false
	}
	mt := strings.ToLower(strings.TrimSpace(mediaType))
	switch mt {
	case "application/pdf",
		"image/png",
		"image/jpeg",
		"image/webp",
		"image/gif",
		"image/avif":
		return mt, true
	default:
		return "", false
	}
}

func validatePreviewMagicBytes(contentType string, head []byte) bool {
	if len(head) == 0 {
		return false
	}
	// Hard block HTML / XML / SVG smuggling regardless of declared MIME.
	sniffed := strings.ToLower(http.DetectContentType(head))
	if strings.HasPrefix(sniffed, "text/html") || strings.Contains(sniffed, "xml") {
		return false
	}
	trimmed := bytes.TrimLeft(head, " \t\r\n")
	if bytes.HasPrefix(bytes.ToLower(trimmed), []byte("<html")) ||
		bytes.HasPrefix(bytes.ToLower(trimmed), []byte("<!doctype")) ||
		bytes.HasPrefix(bytes.ToLower(trimmed), []byte("<svg")) ||
		bytes.HasPrefix(bytes.ToLower(trimmed), []byte("<script")) {
		return false
	}
	switch contentType {
	case "application/pdf":
		return bytes.HasPrefix(head, []byte("%PDF-"))
	case "image/png":
		return len(head) >= 8 && bytes.Equal(head[:8], []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'})
	case "image/jpeg":
		return len(head) >= 3 && head[0] == 0xff && head[1] == 0xd8 && head[2] == 0xff
	case "image/webp":
		return len(head) >= 12 && bytes.Equal(head[:4], []byte("RIFF")) && bytes.Equal(head[8:12], []byte("WEBP"))
	case "image/gif":
		return len(head) >= 6 && (bytes.Equal(head[:6], []byte("GIF87a")) || bytes.Equal(head[:6], []byte("GIF89a")))
	case "image/avif":
		if len(head) < 12 || !bytes.Equal(head[4:8], []byte("ftyp")) {
			return false
		}
		brand := string(head[8:12])
		return brand == "avif" || brand == "avis" || brand == "mif1" || brand == "msf1"
	default:
		return false
	}
}

type previewCacheEntry struct {
	FileName    string
	ContentType string
	SizeBytes   int64
	SHA256      string
	ModTime     time.Time
	ExpiresAt   time.Time
}

type previewStreamCache struct {
	mu         sync.Mutex
	root       *os.Root
	dir        string
	entries    map[string]previewCacheEntry
	totalBytes int64
}

func (h *Handler) ensurePreviewCache() (*previewStreamCache, error) {
	h.ticketMu.Lock()
	defer h.ticketMu.Unlock()
	if h.previewCache != nil {
		return h.previewCache, nil
	}
	var dir string
	if h.KBVFS != nil && strings.TrimSpace(h.KBVFS.DataDir()) != "" {
		dir = filepath.Join(h.KBVFS.DataDir(), "cache", "preview-streams")
		if err := os.MkdirAll(dir, 0o750); err != nil {
			return nil, fmt.Errorf("create preview stream cache dir: %w", err)
		}
	} else {
		var err error
		dir, err = os.MkdirTemp("", "fdbase-preview-stream-*")
		if err != nil {
			return nil, fmt.Errorf("create temp preview stream cache dir: %w", err)
		}
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return nil, fmt.Errorf("open preview stream cache root: %w", err)
	}
	h.previewCache = &previewStreamCache{
		root:    root,
		dir:     dir,
		entries: make(map[string]previewCacheEntry),
	}
	return h.previewCache, nil
}

func (c *previewStreamCache) pruneExpiredLocked(now time.Time) {
	for tid, entry := range c.entries {
		if !entry.ExpiresAt.After(now) {
			_ = c.root.Remove(entry.FileName)
			c.totalBytes -= entry.SizeBytes
			delete(c.entries, tid)
		}
	}
	if c.totalBytes < 0 {
		c.totalBytes = 0
	}
}

func (c *previewStreamCache) evictIfOverCapLocked(incoming int64) {
	for c.totalBytes+incoming > maxPreviewCacheTotalCap && len(c.entries) > 0 {
		var oldestID string
		var oldestExp time.Time
		for tid, e := range c.entries {
			if oldestID == "" || e.ExpiresAt.Before(oldestExp) {
				oldestID = tid
				oldestExp = e.ExpiresAt
			}
		}
		if oldestID == "" {
			break
		}
		e := c.entries[oldestID]
		_ = c.root.Remove(e.FileName)
		c.totalBytes -= e.SizeBytes
		delete(c.entries, oldestID)
	}
	if c.totalBytes < 0 {
		c.totalBytes = 0
	}
}

func (c *previewStreamCache) put(ticketID, contentType string, body io.Reader, expiresAt, now time.Time) (previewCacheEntry, int, error) {
	if !isValidTicketID(ticketID) {
		return previewCacheEntry{}, http.StatusBadRequest, errors.New("invalid ticket id")
	}
	headBuf := make([]byte, 512)
	nHead, readErr := io.ReadFull(body, headBuf)
	if readErr != nil && !errors.Is(readErr, io.EOF) && !errors.Is(readErr, io.ErrUnexpectedEOF) {
		return previewCacheEntry{}, http.StatusBadRequest, fmt.Errorf("read preview stream: %w", readErr)
	}
	head := headBuf[:nHead]
	if !validatePreviewMagicBytes(contentType, head) {
		return previewCacheEntry{}, http.StatusUnsupportedMediaType, errors.New("preview payload magic bytes do not match allowed content type")
	}

	tmpSuffix, err := newTicketID()
	if err != nil {
		return previewCacheEntry{}, http.StatusInternalServerError, err
	}
	tmpName := ".tmp-" + tmpSuffix
	finalName := ticketID + ".bin"

	c.mu.Lock()
	root := c.root
	c.mu.Unlock()

	tmpFile, err := root.OpenFile(tmpName, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return previewCacheEntry{}, http.StatusInternalServerError, fmt.Errorf("create preview staging file: %w", err)
	}
	cleanupTmp := func() {
		_ = tmpFile.Close()
		_ = root.Remove(tmpName)
	}

	hasher := sha256.New()
	mw := io.MultiWriter(tmpFile, hasher)
	var written int64
	if len(head) > 0 {
		wn, wErr := mw.Write(head)
		written += int64(wn)
		if wErr != nil {
			cleanupTmp()
			return previewCacheEntry{}, http.StatusInternalServerError, wErr
		}
	}
	if readErr == nil {
		remainingCap := maxPreviewStreamBytes - written + 1
		cn, cErr := io.Copy(mw, io.LimitReader(body, remainingCap))
		written += cn
		if cErr != nil {
			cleanupTmp()
			return previewCacheEntry{}, http.StatusBadRequest, cErr
		}
	}
	if written > maxPreviewStreamBytes {
		cleanupTmp()
		return previewCacheEntry{}, http.StatusRequestEntityTooLarge, errors.New("preview stream exceeds 64 MiB limit")
	}
	if err := tmpFile.Close(); err != nil {
		_ = root.Remove(tmpName)
		return previewCacheEntry{}, http.StatusInternalServerError, err
	}

	c.mu.Lock()
	defer c.mu.Unlock()
	c.pruneExpiredLocked(now)
	if prev, ok := c.entries[ticketID]; ok {
		c.totalBytes -= prev.SizeBytes
		delete(c.entries, ticketID)
	}
	c.evictIfOverCapLocked(written)
	if err := c.root.Rename(tmpName, finalName); err != nil {
		_ = c.root.Remove(tmpName)
		return previewCacheEntry{}, http.StatusInternalServerError, err
	}
	entry := previewCacheEntry{
		FileName:    finalName,
		ContentType: contentType,
		SizeBytes:   written,
		SHA256:      hex.EncodeToString(hasher.Sum(nil)),
		ModTime:     now,
		ExpiresAt:   expiresAt,
	}
	c.entries[ticketID] = entry
	c.totalBytes += written
	return entry, http.StatusOK, nil
}

func (c *previewStreamCache) open(ticketID string, now time.Time) (*os.File, previewCacheEntry, bool) {
	if !isValidTicketID(ticketID) {
		return nil, previewCacheEntry{}, false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.pruneExpiredLocked(now)
	entry, ok := c.entries[ticketID]
	if !ok {
		return nil, previewCacheEntry{}, false
	}
	f, err := c.root.Open(entry.FileName)
	if err != nil {
		delete(c.entries, ticketID)
		c.totalBytes -= entry.SizeBytes
		if c.totalBytes < 0 {
			c.totalBytes = 0
		}
		return nil, previewCacheEntry{}, false
	}
	return f, entry, true
}

func (h *Handler) handleExtPreviewStreamPut(w http.ResponseWriter, r *http.Request) {
	claims, err := h.verifyScopedTicket(chi.URLParam(r, "ticket"))
	if err != nil {
		httpx.WriteJSONStatusError(w, http.StatusUnauthorized, err.Error())
		return
	}
	if err := h.verifyOptionalPluginToken(r, claims.PluginID); err != nil {
		httpx.WriteHumaOrPlainErr(w, err)
		return
	}
	ct, ok := normalizeAllowedPreviewMIME(r.Header.Get("Content-Type"))
	if !ok {
		httpx.WriteJSONStatusError(w, http.StatusUnsupportedMediaType, "unsupported preview Content-Type (only application/pdf and safe raster image/* allowed)")
		return
	}
	cache, err := h.ensurePreviewCache()
	if err != nil {
		httpx.WriteJSONStatusError(w, http.StatusInternalServerError, err.Error())
		return
	}
	expiresAt := time.Unix(claims.ExpiresAt, 0).UTC()
	entry, status, putErr := cache.put(claims.TicketID, ct, r.Body, expiresAt, h.ticketNow())
	if putErr != nil {
		httpx.WriteJSONStatusError(w, status, putErr.Error())
		return
	}

	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"ticket_id":    claims.TicketID,
		"content_type": entry.ContentType,
		"size_bytes":   entry.SizeBytes,
		"sha256":       entry.SHA256,
		"expires_at":   entry.ExpiresAt,
	})
}

func (h *Handler) handleSpacePreviewStreamGet(w http.ResponseWriter, r *http.Request) {
	slug := chi.URLParam(r, "slug")
	claims, err := h.verifyScopedTicket(chi.URLParam(r, "ticket"))
	if err != nil {
		httpx.WriteJSONStatusError(w, http.StatusUnauthorized, err.Error())
		return
	}
	if claims.SpaceSlug != slug {
		httpx.WriteJSONStatusError(w, http.StatusForbidden, "scoped ticket does not match requested space")
		return
	}
	if claims.OrgID != "" && claims.OrgID != httpx.CurrentOrgID(r.Context()) {
		httpx.WriteJSONStatusError(w, http.StatusForbidden, "scoped ticket does not belong to current organization")
		return
	}
	if h.Auth != nil {
		callerID := httpx.CurrentUserID(r.Context())
		if callerID == "" || (claims.UserID != "" && callerID != claims.UserID) {
			httpx.WriteJSONStatusError(w, http.StatusForbidden, "scoped ticket does not belong to authenticated user")
			return
		}
	}
	if h.Store != nil {
		sp, err := h.Store.GetSpaceBySlug(r.Context(), httpx.CurrentOrgID(r.Context()), slug)
		if err != nil {
			httpx.WriteRawErr(w, err)
			return
		}
		if permErr := httpx.CheckSpacePermission(r.Context(), h.Auth, sp.ID, auth.PermRead); permErr != nil {
			httpx.WriteHumaOrPlainErr(w, permErr)
			return
		}
		if h.KBVFS != nil {
			if _, aclErr := h.enforcePathACL(r.Context(), sp.ID, claims.RelPath, false, auth.PermRead); aclErr != nil {
				httpx.WriteHumaOrPlainErr(w, aclErr)
				return
			}
		}
	}

	cache, err := h.ensurePreviewCache()
	if err != nil {
		httpx.WriteJSONStatusError(w, http.StatusInternalServerError, err.Error())
		return
	}
	f, entry, ok := cache.open(claims.TicketID, h.ticketNow())
	if !ok {
		httpx.WriteJSONStatusError(w, http.StatusNotFound, "preview stream not found or expired")
		return
	}
	defer f.Close()

	safeCT, ok := normalizeAllowedPreviewMIME(entry.ContentType)
	if !ok {
		httpx.WriteJSONStatusError(w, http.StatusUnsupportedMediaType, "disallowed preview media type")
		return
	}
	w.Header().Set("Content-Type", safeCT)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("X-Frame-Options", "SAMEORIGIN")
	w.Header().Set("Content-Security-Policy", "frame-ancestors 'self'")
	w.Header().Set("Cache-Control", "private, no-store")
	w.Header().Set("Content-Disposition", "inline")
	w.Header().Set("X-FDBase-Preview-SHA256", entry.SHA256)
	http.ServeContent(w, r, entry.FileName, entry.ModTime, f)
}
