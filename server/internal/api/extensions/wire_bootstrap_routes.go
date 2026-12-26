package extensions

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	coreops "github.com/fdbase/fdbase/server/internal/core/ops"
	"github.com/fdbase/fdbase/server/internal/ext/overlay"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/internal/ext/supervisor"
	extwire "github.com/fdbase/fdbase/server/internal/ext/wire"
	"github.com/fdbase/fdbase/server/pkg/extsdk/wireclient"
)

const maxSidecarBootstrapBodyBytes = 512 << 10 // 512 KiB

type sidecarBootstrapNonceCache struct {
	mu      sync.Mutex
	nonces  map[string]time.Time
	prevTok map[string]string // slug -> previously issued token ID
}

var globalBootstrapState = &sidecarBootstrapNonceCache{
	nonces:  make(map[string]time.Time),
	prevTok: make(map[string]string),
}

func (c *sidecarBootstrapNonceCache) consumeNonce(nonce string, now time.Time, ttl time.Duration) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	for k, exp := range c.nonces {
		if now.After(exp) {
			delete(c.nonces, k)
		}
	}
	if exp, exists := c.nonces[nonce]; exists && !now.After(exp) {
		return false
	}
	if len(c.nonces) >= 16384 {
		return false
	}
	c.nonces[nonce] = now.Add(ttl)
	return true
}

func isAllowlistedBootstrapSlug(slug, rawAllowlist string) bool {
	norm := strings.ToLower(strings.TrimSpace(slug))
	if norm == "" {
		return false
	}
	if strings.TrimSpace(rawAllowlist) != "" {
		for _, part := range strings.Split(rawAllowlist, ",") {
			p := strings.ToLower(strings.TrimSpace(part))
			if p == "" {
				continue
			}
			if p == "*" || p == norm {
				return true
			}
			if strings.HasSuffix(p, "*") && strings.HasPrefix(norm, strings.TrimSuffix(p, "*")) {
				return true
			}
		}
		return false
	}
	return strings.HasPrefix(norm, "workspace-") ||
		strings.HasPrefix(norm, "channel-") ||
		strings.HasPrefix(norm, "ext-") ||
		strings.HasPrefix(norm, "plugin-")
}

// handleWireSidecarBootstrap serves `POST /api/v1/ext/wire/bootstrap`: zero-secret sidecar
// provisioning authenticated via `FDBASE_SIDECAR_BOOTSTRAP_SECRET` HMAC-SHA256 headers.
func (h *Handler) handleWireSidecarBootstrap(w http.ResponseWriter, r *http.Request) {
	secret := strings.TrimSpace(h.SidecarBootstrapSecret)
	if secret == "" {
		secret = strings.TrimSpace(os.Getenv("FDBASE_SIDECAR_BOOTSTRAP_SECRET"))
	}
	if secret == "" {
		httpx.WriteCodedStatusError(w, http.StatusForbidden, "BOOTSTRAP_DISABLED", "sidecar zero-secret bootstrap is not enabled")
		return
	}

	limited := http.MaxBytesReader(w, r.Body, maxSidecarBootstrapBodyBytes)
	bodyBytes, err := io.ReadAll(limited)
	if err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			httpx.WriteCodedStatusError(w, http.StatusRequestEntityTooLarge, "PAYLOAD_TOO_LARGE", "bootstrap payload exceeds 512 KiB limit")
			return
		}
		httpx.WriteCodedStatusError(w, http.StatusBadRequest, "BAD_REQUEST", "failed to read bootstrap request body")
		return
	}

	var req wireclient.SidecarBootstrapRequest
	if err := json.Unmarshal(bodyBytes, &req); err != nil {
		httpx.WriteCodedStatusError(w, http.StatusBadRequest, "INVALID_JSON", "invalid bootstrap JSON payload")
		return
	}
	slug := strings.TrimSpace(req.Slug)
	if slug == "" && req.Manifest != nil {
		slug = strings.TrimSpace(req.Manifest.Slug)
	}
	if slug == "" || req.Manifest == nil {
		httpx.WriteCodedStatusError(w, http.StatusBadRequest, "INVALID_MANIFEST", "slug and manifest are required")
		return
	}

	tsRaw := strings.TrimSpace(r.Header.Get(wireclient.HeaderSidecarBootstrapTS))
	nonce := strings.TrimSpace(r.Header.Get(wireclient.HeaderSidecarBootstrapNonce))
	sig := strings.TrimSpace(r.Header.Get(wireclient.HeaderSidecarBootstrapSig))
	if tsRaw == "" || len(nonce) < 16 || len(nonce) > 128 || sig == "" {
		httpx.WriteCodedStatusError(w, http.StatusUnauthorized, "MISSING_BOOTSTRAP_SIGNATURE", "missing or malformed bootstrap HMAC headers")
		return
	}

	tsUnix, err := strconv.ParseInt(tsRaw, 10, 64)
	if err != nil {
		httpx.WriteCodedStatusError(w, http.StatusUnauthorized, "INVALID_TIMESTAMP", "invalid bootstrap timestamp")
		return
	}
	now := time.Now().UTC()
	reqTime := time.Unix(tsUnix, 0).UTC()
	if now.Sub(reqTime) > wireclient.SidecarBootstrapMaxSkew || reqTime.Sub(now) > wireclient.SidecarBootstrapMaxSkew {
		httpx.WriteCodedStatusError(w, http.StatusUnauthorized, "TIMESTAMP_SKEW", "bootstrap timestamp outside 5-minute replay window")
		return
	}
	if !wireclient.VerifySidecarBootstrapHMAC(secret, slug, tsRaw, nonce, bodyBytes, sig) {
		httpx.WriteCodedStatusError(w, http.StatusUnauthorized, "INVALID_SIGNATURE", "bootstrap HMAC signature verification failed")
		return
	}
	if !globalBootstrapState.consumeNonce(slug+":"+nonce, now, 2*wireclient.SidecarBootstrapMaxSkew) {
		httpx.WriteCodedStatusError(w, http.StatusUnauthorized, "REPLAY_DETECTED", "bootstrap nonce already consumed")
		return
	}

	allowlist := h.SidecarBootstrapAllowlist
	if allowlist == "" {
		allowlist = os.Getenv("FDBASE_SIDECAR_BOOTSTRAP_ALLOWLIST")
	}
	if !isAllowlistedBootstrapSlug(slug, allowlist) {
		httpx.WriteCodedStatusError(w, http.StatusForbidden, "SLUG_NOT_ALLOWLISTED", fmt.Sprintf("sidecar slug %q is not allowlisted for bootstrap", slug))
		return
	}

	if err := req.Manifest.Validate(); err != nil {
		httpx.WriteCodedStatusError(w, http.StatusUnprocessableEntity, "INVALID_MANIFEST", err.Error())
		return
	}
	if req.Manifest.Slug != slug {
		httpx.WriteCodedStatusError(w, http.StatusUnprocessableEntity, "SLUG_MISMATCH", "manifest.slug does not match request slug")
		return
	}
	if req.Manifest.Events != nil {
		for _, sub := range req.Manifest.Events.Subscribes {
			trimmed := strings.TrimSpace(sub)
			if strings.Contains(trimmed, "*") || extruntime.IsReservedEventPattern(trimmed) {
				httpx.WriteCodedStatusError(w, http.StatusUnprocessableEntity, "RESERVED_EVENT", fmt.Sprintf("event subscription %q targets host-reserved or wildcard namespace", sub))
				return
			}
		}
	}
	targetSchema, needsSchema, err := supervisor.ResolveAppSchemaTarget(req.Manifest)
	if err != nil {
		httpx.WriteCodedStatusError(w, http.StatusUnprocessableEntity, "INVALID_SCHEMA_OWNERSHIP", err.Error())
		return
	}

	if h.Auth == nil {
		httpx.WriteCodedStatusError(w, http.StatusServiceUnavailable, "AUTH_UNAVAILABLE", "host auth service unavailable")
		return
	}

	var (
		schemaName string
		roleName   string
		scopedDSN  string
		pool       = func() *overlay.Store { return h.OverlayStore }()
	)
	if needsSchema {
		if pool == nil || pool.Pool() == nil || strings.TrimSpace(h.DatabaseURL) == "" {
			httpx.WriteCodedStatusError(w, http.StatusServiceUnavailable, "DB_PROVISIONER_UNAVAILABLE", "host database schema provisioner is unavailable")
			return
		}
		creds, provErr := overlay.ProvisionAppSchemaCredentials(
			r.Context(),
			pool.Pool(),
			h.DatabaseURL,
			targetSchema,
		)
		if provErr != nil {
			httpx.WriteCodedStatusError(w, http.StatusInternalServerError, "SCHEMA_PROVISION_FAILED", provErr.Error())
			return
		}
		schemaName = creds.SchemaName
		roleName = creds.RoleName
		scopedDSN = creds.ScopedDatabaseURL
	}

	issuer := supervisor.NewAuthTokenIssuer(h.Auth).WithAudit(h.Audit)
	if pool != nil && pool.Pool() != nil {
		issuer = issuer.WithPool(pool.Pool())
	}
	issued, tokErr := issuer.IssueSystemPluginToken(r.Context(), slug)
	if tokErr != nil {
		httpx.WriteCodedStatusError(w, http.StatusInternalServerError, "TOKEN_ISSUE_FAILED", tokErr.Error())
		return
	}

	var issuedPrincipalOrgID string
	var issuedActorUserID string
	if p, pErr := h.Auth.AuthenticateAPIToken(r.Context(), issued.RawToken); pErr == nil {
		issuedPrincipalOrgID = p.Org.ID
		issuedActorUserID = p.User.ID
		tokKey := fmt.Sprintf("%p:%s", h, slug)
		globalBootstrapState.mu.Lock()
		prevTokenID := globalBootstrapState.prevTok[tokKey]
		globalBootstrapState.prevTok[tokKey] = issued.ID
		globalBootstrapState.mu.Unlock()
		if prevTokenID != "" && prevTokenID != issued.ID {
			_ = h.Auth.RevokeAPIToken(r.Context(), p.User, prevTokenID)
		}
	}

	if h.WireHub != nil {
		h.WireHub.MarkKnownPlugin(slug, extwire.DefaultReconnectGraceWindow)
	}
	if h.Audit != nil && issuedPrincipalOrgID != "" {
		h.Audit.Record(r.Context(), coreops.AuditWriteInput{
			OrgID:      issuedPrincipalOrgID,
			ActorType:  "system",
			ActorID:    firstNonEmptyExtString(issuedActorUserID, "wire-bootstrap:"+slug),
			Action:     "ext.wire.sidecar_bootstrapped",
			TargetType: "plugin",
			TargetID:   slug,
			Detail: map[string]any{
				"version":     req.Manifest.Version,
				"schema_name": schemaName,
				"role_name":   roleName,
				"token_id":    issued.ID,
			},
		})
	}

	scheme := "http"
	wsScheme := "ws"
	if r.TLS != nil || strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https") {
		scheme = "https"
		wsScheme = "wss"
	}
	host := r.Host
	if host == "" {
		host = "127.0.0.1:8080"
	}

	resp := wireclient.SidecarBootstrapResponse{
		Slug:              slug,
		PluginToken:       issued.RawToken,
		TokenExpiresAt:    now.Add(24 * time.Hour),
		WireWSEndpoint:    fmt.Sprintf("%s://%s/api/v1/ext/wire/ws?slug=%s", wsScheme, host, slug),
		WireHTTPEndpoint:  fmt.Sprintf("%s://%s/api/v1/ext/wire/stream?slug=%s", scheme, host, slug),
		SchemaName:        schemaName,
		RoleName:          roleName,
		ScopedDatabaseURL: scopedDSN,
	}
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_ = json.NewEncoder(w).Encode(resp)
}
