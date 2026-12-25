package kb

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/danielgtaylor/huma/v2"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	coreops "github.com/fdbase/fdbase/server/internal/core/ops"
	modkb "github.com/fdbase/fdbase/server/internal/modules/kb"
)

const (
	// PortalUnlockCookieName is the HttpOnly short-lived cookie issued after password unlock.
	PortalUnlockCookieName = "fdbase_portal_unlock"

	portalTokenHeader       = "X-Portal-Token"
	portalUnlockCookiePath  = "/api/v1/public/portal"
	portalUnlockCookiePref  = "puk1"
	portalUnlockHMACDomain  = "portal-unlock-cookie:v1"
	portalUnlockCookieTTL   = 30 * time.Minute
	portalSecurityReferrer  = "no-referrer"
	portalSecurityCacheCtrl = "private, no-store"

	portalRateWindow      = 5 * time.Minute
	portalRateLockout     = 5 * time.Minute
	portalRateMaxFailures = 5
	portalRateMaxBuckets  = 10000
	portalRateSweepEvery  = 1 * time.Minute
)

var _ httpx.PublicRouteDeclarer = (*Handler)(nil)

// PublicPortalRoutes declares the exact 4 public reading-portal endpoints (ADR-0007 S4).
// ZERO changes to router.go are needed or permitted.
func PublicPortalRoutes() []httpx.PublicRoute {
	return []httpx.PublicRoute{
		{Method: http.MethodGet, Path: "/api/v1/public/portal/meta"},
		{Method: http.MethodGet, Path: "/api/v1/public/portal/tree"},
		{Method: http.MethodGet, Path: "/api/v1/public/portal/doc"},
		{Method: http.MethodPost, Path: "/api/v1/public/portal/unlock"},
	}
}

// PublicRoutes implements httpx.PublicRouteDeclarer for api/kb.Handler,
// exposing Dify External Knowledge `/retrieval` (PAT-gated) plus the exact 4 S4 public portal routes.
func (h *Handler) PublicRoutes() []httpx.PublicRoute {
	routes := make([]httpx.PublicRoute, 0, 5)
	routes = append(routes, publicDifyExternalRoutes()...)
	routes = append(routes, PublicPortalRoutes()...)
	return routes
}

func isPublicPortalPath(reqPath string) bool {
	switch reqPath {
	case "/api/v1/public/portal/meta",
		"/api/v1/public/portal/tree",
		"/api/v1/public/portal/doc",
		"/api/v1/public/portal/unlock":
		return true
	default:
		return false
	}
}

type portalURLTokenRejectedKey struct{}

func hasForbiddenURLTokenQuery(rawQuery string) bool {
	if rawQuery == "" {
		return false
	}
	vals, err := url.ParseQuery(rawQuery)
	if err != nil {
		// Fail-closed if query string mentions token= even when malformed.
		lower := strings.ToLower(rawQuery)
		return strings.Contains(lower, "token=") || strings.Contains(lower, "portal_token=")
	}
	for k := range vals {
		lk := strings.ToLower(strings.TrimSpace(k))
		if lk == "token" || lk == "portal_token" || lk == "access_token" {
			return true
		}
	}
	return false
}

func isPortalURLTokenRejected(ctx context.Context) bool {
	v, _ := ctx.Value(portalURLTokenRejectedKey{}).(bool)
	return v
}

// --- Bounded In-Memory Brute-Force Limiter for /api/v1/public/portal/unlock ---

type portalUnlockBucket struct {
	failures    []time.Time
	lockedUntil time.Time
	lastSeen    time.Time
}

type portalUnlockLimiter struct {
	mu          sync.Mutex
	buckets     map[string]*portalUnlockBucket
	lastSweep   time.Time
	window      time.Duration
	lockout     time.Duration
	maxFailures int
	maxBuckets  int
}

func newPortalUnlockLimiter() *portalUnlockLimiter {
	return &portalUnlockLimiter{
		buckets:     make(map[string]*portalUnlockBucket),
		window:      portalRateWindow,
		lockout:     portalRateLockout,
		maxFailures: portalRateMaxFailures,
		maxBuckets:  portalRateMaxBuckets,
	}
}

func (l *portalUnlockLimiter) check(key string, now time.Time) (allowed bool, retryAfter int) {
	l.mu.Lock()
	defer l.mu.Unlock()

	l.maybeSweepLocked(now)
	b, ok := l.buckets[key]
	if !ok {
		return true, 0
	}
	if b.lockedUntil.After(now) {
		sec := int(b.lockedUntil.Sub(now).Seconds()) + 1
		if sec < 1 {
			sec = 1
		}
		return false, sec
	}
	return true, 0
}

func (l *portalUnlockLimiter) recordFailure(key string, now time.Time) (locked bool, retryAfter int) {
	l.mu.Lock()
	defer l.mu.Unlock()

	l.maybeSweepLocked(now)
	b, ok := l.buckets[key]
	if !ok {
		if len(l.buckets) >= l.maxBuckets {
			l.evictOldestLocked(now)
		}
		b = &portalUnlockBucket{}
		l.buckets[key] = b
	}
	cutoff := now.Add(-l.window)
	kept := b.failures[:0]
	for _, ts := range b.failures {
		if ts.After(cutoff) {
			kept = append(kept, ts)
		}
	}
	kept = append(kept, now)
	b.failures = kept
	b.lastSeen = now

	if len(b.failures) >= l.maxFailures {
		b.lockedUntil = now.Add(l.lockout)
		sec := int(l.lockout.Seconds())
		if sec < 1 {
			sec = 1
		}
		return true, sec
	}
	return false, 0
}

func (l *portalUnlockLimiter) reset(key string) {
	l.mu.Lock()
	delete(l.buckets, key)
	l.mu.Unlock()
}

func (l *portalUnlockLimiter) maybeSweepLocked(now time.Time) {
	if !l.lastSweep.IsZero() && now.Sub(l.lastSweep) < portalRateSweepEvery && len(l.buckets) < l.maxBuckets {
		return
	}
	l.lastSweep = now
	expiry := now.Add(-l.window)
	for k, b := range l.buckets {
		if b.lockedUntil.After(now) {
			continue
		}
		if b.lastSeen.Before(expiry) {
			delete(l.buckets, k)
		}
	}
}

func (l *portalUnlockLimiter) evictOldestLocked(now time.Time) {
	// First purge all expired entries.
	l.lastSweep = time.Time{}
	l.maybeSweepLocked(now)
	if len(l.buckets) < l.maxBuckets {
		return
	}
	// Evict the oldest bucket by lastSeen to maintain strict O(maxBuckets) memory cap.
	var oldestKey string
	var oldestTime time.Time
	first := true
	for k, b := range l.buckets {
		if first || b.lastSeen.Before(oldestTime) {
			oldestKey = k
			oldestTime = b.lastSeen
			first = false
		}
	}
	if oldestKey != "" {
		delete(l.buckets, oldestKey)
	}
}

func (h *Handler) ensurePortalLimiter() *portalUnlockLimiter {
	h.ticketMu.Lock()
	defer h.ticketMu.Unlock()
	if h.portalLimiter == nil {
		h.portalLimiter = newPortalUnlockLimiter()
	}
	return h.portalLimiter
}

// --- HMAC-Signed Portal Unlock Cookie ---

type portalUnlockCookieClaims struct {
	ShareLinkID     string `json:"sid"`
	PasswordVersion int    `json:"pv"`
	Exp             int64  `json:"exp"`
}

var errPortalCookieInvalid = errors.New("portal unlock cookie invalid")

func (h *Handler) signPortalUnlockCookie(linkID string, passwordVersion int, expiresAt time.Time) (string, error) {
	claims := portalUnlockCookieClaims{
		ShareLinkID:     linkID,
		PasswordVersion: passwordVersion,
		Exp:             expiresAt.UTC().Unix(),
	}
	raw, err := json.Marshal(claims)
	if err != nil {
		return "", fmt.Errorf("marshal portal unlock cookie: %w", err)
	}
	payloadB64 := base64.RawURLEncoding.EncodeToString(raw)
	signingInput := portalUnlockCookiePref + "." + payloadB64

	var mac []byte
	if h.Vault != nil {
		mac, err = h.Vault.HMACSign(portalUnlockHMACDomain, []byte(signingInput))
		if err != nil {
			return "", fmt.Errorf("sign portal unlock cookie: %w", err)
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

func (h *Handler) verifyPortalUnlockCookie(rawCookie string, now time.Time) (portalUnlockCookieClaims, error) {
	val := strings.TrimSpace(rawCookie)
	dot1 := strings.IndexByte(val, '.')
	if dot1 != len(portalUnlockCookiePref) || val[:dot1] != portalUnlockCookiePref {
		return portalUnlockCookieClaims{}, errPortalCookieInvalid
	}
	dot2 := strings.LastIndexByte(val, '.')
	if dot2 <= dot1+1 || dot2 >= len(val)-1 {
		return portalUnlockCookieClaims{}, errPortalCookieInvalid
	}
	payloadB64 := val[dot1+1 : dot2]
	if strings.IndexByte(payloadB64, '.') >= 0 {
		return portalUnlockCookieClaims{}, errPortalCookieInvalid
	}
	sig, err := base64.RawURLEncoding.DecodeString(val[dot2+1:])
	if err != nil || len(sig) != sha256.Size {
		return portalUnlockCookieClaims{}, errPortalCookieInvalid
	}

	signingInput := []byte(val[:dot2])
	if h.Vault != nil {
		if !h.Vault.HMACVerify(portalUnlockHMACDomain, signingInput, sig) {
			return portalUnlockCookieClaims{}, errPortalCookieInvalid
		}
	} else {
		h.ticketMu.Lock()
		key := append([]byte(nil), h.fallbackTicketKey...)
		h.ticketMu.Unlock()
		if len(key) != 32 {
			return portalUnlockCookieClaims{}, errPortalCookieInvalid
		}
		m := hmac.New(sha256.New, key)
		_, _ = m.Write(signingInput)
		expected := m.Sum(nil)
		if subtle.ConstantTimeCompare(expected, sig) != 1 {
			return portalUnlockCookieClaims{}, errPortalCookieInvalid
		}
	}

	payloadJSON, err := base64.RawURLEncoding.DecodeString(payloadB64)
	if err != nil {
		return portalUnlockCookieClaims{}, errPortalCookieInvalid
	}
	var claims portalUnlockCookieClaims
	if err := json.Unmarshal(payloadJSON, &claims); err != nil {
		return portalUnlockCookieClaims{}, errPortalCookieInvalid
	}
	if strings.TrimSpace(claims.ShareLinkID) == "" || claims.PasswordVersion <= 0 || claims.Exp <= now.UTC().Unix() {
		return portalUnlockCookieClaims{}, errPortalCookieInvalid
	}
	return claims, nil
}

func buildPortalUnlockSetCookieHeader(signedValue string, now, expiresAt time.Time) string {
	maxAge := int(expiresAt.Sub(now).Seconds())
	if maxAge < 0 {
		maxAge = 0
	}
	return (&http.Cookie{
		Name:     PortalUnlockCookieName,
		Value:    signedValue,
		Path:     portalUnlockCookiePath,
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteLaxMode,
		Expires:  expiresAt.UTC(),
		MaxAge:   maxAge,
	}).String()
}

// resolvePublicPortalAuth resolves the target portal from X-Portal-Token header and/or unlock cookie.
// It NEVER reads any token from URL query or path parameters.
func (h *Handler) resolvePublicPortalAuth(
	ctx context.Context,
	headerToken string,
	cookieVal string,
) (link *modkb.PortalResolvedLink, unlocked bool, err error) {
	if isPortalURLTokenRejected(ctx) {
		return nil, false, httpx.NewCodedError(http.StatusUnauthorized, "PORTAL_TOKEN_REQUIRED", "portal token must be sent via X-Portal-Token header, never in URL")
	}
	if h.KBVFS == nil {
		return nil, false, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "kb vfs service unavailable")
	}

	rawToken := strings.TrimSpace(headerToken)
	rawCookie := strings.TrimSpace(cookieVal)
	now := h.ticketNow()

	if rawToken != "" {
		link, err = h.KBVFS.ResolvePortalLinkByToken(ctx, rawToken)
		if err != nil {
			return nil, false, httpx.MapErr(err)
		}
		if !link.HasPassword {
			return link, true, nil
		}
		if rawCookie != "" {
			if claims, cErr := h.verifyPortalUnlockCookie(rawCookie, now); cErr == nil {
				if claims.ShareLinkID == link.ID && claims.PasswordVersion == link.PasswordVersion {
					return link, true, nil
				}
			}
		}
		return link, false, nil
	}

	if rawCookie != "" {
		claims, cErr := h.verifyPortalUnlockCookie(rawCookie, now)
		if cErr != nil {
			return nil, false, httpx.NewCodedError(http.StatusUnauthorized, "PORTAL_LOCKED", "portal session expired or invalid")
		}
		link, err = h.KBVFS.ResolvePortalLinkByID(ctx, claims.ShareLinkID)
		if err != nil {
			return nil, false, httpx.MapErr(err)
		}
		if claims.PasswordVersion != link.PasswordVersion {
			return nil, false, httpx.NewCodedError(http.StatusUnauthorized, "PORTAL_LOCKED", "portal credentials changed; please unlock again")
		}
		return link, true, nil
	}

	return nil, false, httpx.NewCodedError(http.StatusUnauthorized, "PORTAL_TOKEN_REQUIRED", "X-Portal-Token header or unlock cookie is required")
}

// --- Huma Input/Output Schemas ---

type PublicPortalMetaInput struct {
	PortalToken  string      `header:"X-Portal-Token"`
	PortalCookie http.Cookie `cookie:"fdbase_portal_unlock"`
}

type PublicPortalMetaOutput struct {
	Body modkb.PortalMeta
}

type PublicPortalTreeInput struct {
	PortalToken  string      `header:"X-Portal-Token"`
	PortalCookie http.Cookie `cookie:"fdbase_portal_unlock"`
	Query        string      `query:"q,omitempty"`
}

type PublicPortalTreeOutput struct {
	Body modkb.PortalTreeResult
}

type PublicPortalDocInput struct {
	PortalToken  string      `header:"X-Portal-Token"`
	PortalCookie http.Cookie `cookie:"fdbase_portal_unlock"`
	Path         string      `query:"path" minLength:"1"`
}

type PublicPortalDocOutput struct {
	Body modkb.PortalDocResult
}

type PublicPortalUnlockInput struct {
	PortalToken string `header:"X-Portal-Token"`
	Body        struct {
		Password string `json:"password"`
	}
}

type PublicPortalUnlockOutput struct {
	SetCookie string `header:"Set-Cookie"`
	Body      struct {
		Unlocked  bool      `json:"unlocked"`
		ExpiresAt time.Time `json:"expires_at"`
	}
}

type ListSpacePortalsInput struct {
	Slug string `path:"slug"`
}

type ListSpacePortalsOutput struct {
	Body modkb.ListPortalLinksResult
}

type CreateSpacePortalInput struct {
	Slug string `path:"slug"`
	Body modkb.CreatePortalLinkInput
}

type CreateSpacePortalOutput struct {
	Body modkb.CreatePortalLinkResult
}

type PatchSpacePortalInput struct {
	Slug string `path:"slug"`
	ID   string `path:"id"`
	Body modkb.PatchPortalLinkInput
}

type PatchSpacePortalOutput struct {
	Body modkb.PortalShareLink
}

type DeleteSpacePortalInput struct {
	Slug string `path:"slug"`
	ID   string `path:"id"`
}

type DeleteSpacePortalOutput struct {
	Body struct {
		Deleted bool   `json:"deleted"`
		ID      string `json:"id"`
	}
}

func (h *Handler) registerPortalRoutes(api huma.API) {
	// Enforce security headers & reject URL-carried tokens on ALL 4 public portal routes (both 200 and error responses).
	// Short-circuit BEFORE Huma input/body validation so requests like GET /doc?token=xxx (missing path)
	// or POST /unlock?token=xxx (empty body) deterministically return 401 PORTAL_TOKEN_REQUIRED instead of 422/400.
	api.UseMiddleware(func(hctx huma.Context, next func(huma.Context)) {
		if isPublicPortalPath(hctx.URL().Path) {
			hctx.SetHeader("Referrer-Policy", portalSecurityReferrer)
			hctx.SetHeader("Cache-Control", portalSecurityCacheCtrl)
			if hasForbiddenURLTokenQuery(hctx.URL().RawQuery) {
				hctx.SetHeader("Content-Type", "application/problem+json")
				hctx.SetStatus(http.StatusUnauthorized)
				_ = json.NewEncoder(hctx.BodyWriter()).Encode(httpx.NewCodedError(
					http.StatusUnauthorized,
					"PORTAL_TOKEN_REQUIRED",
					"portal token must be sent via X-Portal-Token header, never in URL",
				))
				return
			}
		}
		next(hctx)
	})

	// --- 4 Exact Public Reading Portal Endpoints (S4) ---

	huma.Register(api, huma.Operation{
		OperationID: "public-portal-meta",
		Method:      http.MethodGet,
		Path:        "/api/v1/public/portal/meta",
		Summary:     "Get zero-leak public reading portal metadata (requires X-Portal-Token header or unlock cookie)",
		Tags:        []string{"Public Portal"},
	}, func(ctx context.Context, in *PublicPortalMetaInput) (*PublicPortalMetaOutput, error) {
		link, unlocked, err := h.resolvePublicPortalAuth(ctx, in.PortalToken, in.PortalCookie.Value)
		if err != nil {
			return nil, err
		}
		return &PublicPortalMetaOutput{Body: modkb.BuildPortalMeta(link, unlocked)}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "public-portal-unlock",
		Method:      http.MethodPost,
		Path:        "/api/v1/public/portal/unlock",
		Summary:     "Verify portal password and issue a short-lived HttpOnly Secure unlock cookie",
		Tags:        []string{"Public Portal"},
	}, func(ctx context.Context, in *PublicPortalUnlockInput) (*PublicPortalUnlockOutput, error) {
		if isPortalURLTokenRejected(ctx) {
			return nil, httpx.NewCodedError(http.StatusUnauthorized, "PORTAL_TOKEN_REQUIRED", "portal token must be sent via X-Portal-Token header, never in URL")
		}
		if h.KBVFS == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "kb vfs service unavailable")
		}
		rawToken := strings.TrimSpace(in.PortalToken)
		if rawToken == "" {
			return nil, httpx.NewCodedError(http.StatusUnauthorized, "PORTAL_TOKEN_REQUIRED", "X-Portal-Token header is required")
		}

		now := h.ticketNow()
		meta := httpx.MetaFromContext(ctx)
		clientIP := strings.TrimSpace(meta.ClientIP)
		if clientIP == "" {
			clientIP = "unknown"
		}
		tokenHashHex := hex.EncodeToString(modkb.HashPortalToken(rawToken))
		rateKey := clientIP + "|" + tokenHashHex
		limiter := h.ensurePortalLimiter()

		if allowed, retryAfter := limiter.check(rateKey, now); !allowed {
			err := httpx.NewCodedError(http.StatusTooManyRequests, "PORTAL_RATE_LIMITED", "too many unlock attempts; please retry later")
			return nil, huma.ErrorWithHeaders(err, http.Header{
				"Retry-After": {strconv.Itoa(retryAfter)},
			})
		}

		link, err := h.KBVFS.ResolvePortalLinkByToken(ctx, rawToken)
		if err != nil {
			return nil, httpx.MapErr(err)
		}

		if err := modkb.VerifyPortalPassword(link, in.Body.Password); err != nil {
			locked, retryAfter := limiter.recordFailure(rateKey, now)
			if locked {
				rlErr := httpx.NewCodedError(http.StatusTooManyRequests, "PORTAL_RATE_LIMITED", "too many unlock attempts; please retry later")
				return nil, huma.ErrorWithHeaders(rlErr, http.Header{
					"Retry-After": {strconv.Itoa(retryAfter)},
				})
			}
			return nil, httpx.NewCodedError(http.StatusUnauthorized, "PORTAL_INVALID_PASSWORD", "invalid portal password")
		}

		limiter.reset(rateKey)
		expiresAt := now.Add(portalUnlockCookieTTL)
		signedCookie, err := h.signPortalUnlockCookie(link.ID, link.PasswordVersion, expiresAt)
		if err != nil {
			return nil, httpx.NewCodedError(http.StatusInternalServerError, "INTERNAL_ERROR", "failed to issue portal unlock cookie")
		}
		out := &PublicPortalUnlockOutput{
			SetCookie: buildPortalUnlockSetCookieHeader(signedCookie, now, expiresAt),
		}
		out.Body.Unlocked = true
		out.Body.ExpiresAt = expiresAt
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "public-portal-tree",
		Method:      http.MethodGet,
		Path:        "/api/v1/public/portal/tree",
		Summary:     "List 4-locked published portal handbook tree and optional zero-token PG17 full-text search hits",
		Tags:        []string{"Public Portal"},
	}, func(ctx context.Context, in *PublicPortalTreeInput) (*PublicPortalTreeOutput, error) {
		link, unlocked, err := h.resolvePublicPortalAuth(ctx, in.PortalToken, in.PortalCookie.Value)
		if err != nil {
			return nil, err
		}
		if !unlocked {
			return nil, httpx.NewCodedError(http.StatusUnauthorized, "PORTAL_LOCKED", "portal requires password unlock")
		}
		res, err := h.KBVFS.GetPortalTree(ctx, link, in.Query)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &PublicPortalTreeOutput{Body: *res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "public-portal-doc",
		Method:      http.MethodGet,
		Path:        "/api/v1/public/portal/doc",
		Summary:     "Read a single 4-locked published Markdown handbook document with internal links sanitized",
		Tags:        []string{"Public Portal"},
	}, func(ctx context.Context, in *PublicPortalDocInput) (*PublicPortalDocOutput, error) {
		link, unlocked, err := h.resolvePublicPortalAuth(ctx, in.PortalToken, in.PortalCookie.Value)
		if err != nil {
			return nil, err
		}
		if !unlocked {
			return nil, httpx.NewCodedError(http.StatusUnauthorized, "PORTAL_LOCKED", "portal requires password unlock")
		}
		doc, err := h.KBVFS.GetPortalDoc(ctx, link, in.Path)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &PublicPortalDocOutput{Body: *doc}, nil
	})

	// --- Space Administrator Portal Share CRUD (Authenticated, auth.PermAdmin) ---

	huma.Register(api, huma.Operation{
		OperationID: "list-space-kb-portals",
		Method:      http.MethodGet,
		Path:        "/api/v1/spaces/{slug}/kb/portals",
		Summary:     "List public reading portal share links for a space",
		Tags:        []string{"KB"},
	}, func(ctx context.Context, in *ListSpacePortalsInput) (*ListSpacePortalsOutput, error) {
		if h.KBVFS == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "kb vfs service unavailable")
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermAdmin); err != nil {
			return nil, err
		}
		res, err := h.KBVFS.ListPortalLinks(ctx, sp.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &ListSpacePortalsOutput{Body: *res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "create-space-kb-portal",
		Method:        http.MethodPost,
		Path:          "/api/v1/spaces/{slug}/kb/portals",
		Summary:       "Create a zero-leak public reading portal share link (returns plaintext token once)",
		Tags:          []string{"KB"},
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, in *CreateSpacePortalInput) (*CreateSpacePortalOutput, error) {
		if h.KBVFS == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "kb vfs service unavailable")
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermAdmin); err != nil {
			return nil, err
		}
		res, err := h.KBVFS.CreatePortalLink(ctx, sp.Slug, in.Body, httpx.CurrentUserID(ctx))
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if h.Audit != nil {
			actor := httpx.CurrentActor(ctx)
			h.Audit.Record(ctx, coreops.AuditWriteInput{
				OrgID:      sp.OrgID,
				SpaceID:    sp.ID,
				ActorType:  actor.Type,
				ActorID:    actor.ID,
				Action:     "kb.portal.created",
				TargetType: "share_link",
				TargetID:   res.Portal.ID,
				Detail: map[string]any{
					"target_type":  res.Portal.TargetType,
					"target_path":  res.Portal.TargetPath,
					"has_password": res.Portal.HasPassword,
				},
			})
		}
		return &CreateSpacePortalOutput{Body: *res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "patch-space-kb-portal",
		Method:      http.MethodPatch,
		Path:        "/api/v1/spaces/{slug}/kb/portals/{id}",
		Summary:     "Update portal title, subtitle, password (immediately invalidating old cookies), expiry, or revocation",
		Tags:        []string{"KB"},
	}, func(ctx context.Context, in *PatchSpacePortalInput) (*PatchSpacePortalOutput, error) {
		if h.KBVFS == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "kb vfs service unavailable")
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermAdmin); err != nil {
			return nil, err
		}
		updated, err := h.KBVFS.PatchPortalLink(ctx, sp.Slug, in.ID, in.Body)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if h.Audit != nil {
			actor := httpx.CurrentActor(ctx)
			h.Audit.Record(ctx, coreops.AuditWriteInput{
				OrgID:      sp.OrgID,
				SpaceID:    sp.ID,
				ActorType:  actor.Type,
				ActorID:    actor.ID,
				Action:     "kb.portal.updated",
				TargetType: "share_link",
				TargetID:   updated.ID,
				Detail: map[string]any{
					"status":       updated.Status,
					"has_password": updated.HasPassword,
				},
			})
		}
		return &PatchSpacePortalOutput{Body: *updated}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "delete-space-kb-portal",
		Method:      http.MethodDelete,
		Path:        "/api/v1/spaces/{slug}/kb/portals/{id}",
		Summary:     "Permanently revoke and delete a public reading portal share link",
		Tags:        []string{"KB"},
	}, func(ctx context.Context, in *DeleteSpacePortalInput) (*DeleteSpacePortalOutput, error) {
		if h.KBVFS == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "kb vfs service unavailable")
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermAdmin); err != nil {
			return nil, err
		}
		if err := h.KBVFS.DeletePortalLink(ctx, sp.Slug, in.ID); err != nil {
			return nil, httpx.MapErr(err)
		}
		if h.Audit != nil {
			actor := httpx.CurrentActor(ctx)
			h.Audit.Record(ctx, coreops.AuditWriteInput{
				OrgID:      sp.OrgID,
				SpaceID:    sp.ID,
				ActorType:  actor.Type,
				ActorID:    actor.ID,
				Action:     "kb.portal.deleted",
				TargetType: "share_link",
				TargetID:   in.ID,
			})
		}
		out := &DeleteSpacePortalOutput{}
		out.Body.Deleted = true
		out.Body.ID = in.ID
		return out, nil
	})
}
