package tables

import (
	"context"
	"encoding/json"
	"io"
	"math"
	"net"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	coretables "github.com/fdbase/fdbase/server/internal/modules/tables"
)

const (
	defaultPublicFormLimiterMaxEntries  = 16384
	defaultPublicFormRateCacheTTL       = 30 * time.Second
	defaultPublicFormBucketTTL          = 5 * time.Minute
	defaultPublicFormGetRatePerMin      = 60
	defaultPublicFormPreDBGetIPPerMin   = 180
	defaultPublicFormPreDBPostIPPerMin  = coretables.MaxPublicFormRateLimitPerMin
)

type ipTokenBucket struct {
	tokens   float64
	lastTick time.Time
	lastUsed time.Time
}

type cachedFormRate struct {
	ratePerMin int
	expiresAt  time.Time
}

// publicFormRateLimiter enforces per-(form_token, client_ip) and pre-DB IP token bucket rate limits
// completely independent of authenticated user sessions or cookies, with strict capacity bounds
// and expired/LRU eviction to prevent memory exhaustion under token/IP floods.
type publicFormRateLimiter struct {
	mu         sync.Mutex
	buckets    map[string]*ipTokenBucket
	rateCache  map[string]cachedFormRate
	maxEntries int
	nowFn      func() time.Time
}

func newPublicFormRateLimiter() *publicFormRateLimiter {
	return newPublicFormRateLimiterWithCap(defaultPublicFormLimiterMaxEntries)
}

func newPublicFormRateLimiterWithCap(maxEntries int) *publicFormRateLimiter {
	if maxEntries <= 0 {
		maxEntries = defaultPublicFormLimiterMaxEntries
	}
	return &publicFormRateLimiter{
		buckets:    make(map[string]*ipTokenBucket),
		rateCache:  make(map[string]cachedFormRate),
		maxEntries: maxEntries,
		nowFn:      func() time.Time { return time.Now().UTC() },
	}
}

func (l *publicFormRateLimiter) evictBucketsLocked(now time.Time) {
	if l.maxEntries <= 0 {
		l.maxEntries = defaultPublicFormLimiterMaxEntries
	}
	if len(l.buckets) < l.maxEntries {
		return
	}
	// First sweep expired buckets.
	for k, b := range l.buckets {
		if now.Sub(b.lastUsed) > defaultPublicFormBucketTTL {
			delete(l.buckets, k)
		}
	}
	if len(l.buckets) < l.maxEntries {
		return
	}
	// Hard OOM cap: evict oldest 10% (at least 1) entries by lastUsed.
	type entry struct {
		key      string
		lastUsed time.Time
	}
	all := make([]entry, 0, len(l.buckets))
	for k, b := range l.buckets {
		all = append(all, entry{key: k, lastUsed: b.lastUsed})
	}
	sort.Slice(all, func(i, j int) bool { return all[i].lastUsed.Before(all[j].lastUsed) })
	evictN := max(1, len(all)/10)
	if len(l.buckets)-evictN >= l.maxEntries {
		evictN = len(l.buckets) - l.maxEntries + 1
	}
	for i := 0; i < evictN && i < len(all); i++ {
		delete(l.buckets, all[i].key)
	}
}

func (l *publicFormRateLimiter) cachedFormLimit(token string) (int, bool) {
	if l == nil || token == "" {
		return 0, false
	}
	now := l.nowFn()
	l.mu.Lock()
	defer l.mu.Unlock()
	c, ok := l.rateCache[token]
	if !ok || now.After(c.expiresAt) {
		if ok {
			delete(l.rateCache, token)
		}
		return 0, false
	}
	return c.ratePerMin, true
}

func (l *publicFormRateLimiter) recordFormLimit(token, clientIP string, ratePerMin int, clampPostBucket bool) {
	if l == nil || token == "" || ratePerMin <= 0 {
		return
	}
	now := l.nowFn()
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.rateCache == nil {
		l.rateCache = make(map[string]cachedFormRate)
	}
	maxCache := l.maxEntries
	if maxCache <= 0 {
		maxCache = defaultPublicFormLimiterMaxEntries
	}
	if len(l.rateCache) >= maxCache {
		for k, c := range l.rateCache {
			if now.After(c.expiresAt) {
				delete(l.rateCache, k)
			}
		}
		for k := range l.rateCache {
			if len(l.rateCache) < maxCache {
				break
			}
			delete(l.rateCache, k)
		}
	}
	l.rateCache[token] = cachedFormRate{
		ratePerMin: ratePerMin,
		expiresAt:  now.Add(defaultPublicFormRateCacheTTL),
	}
	if clampPostBucket && clientIP != "" {
		key := "post:" + token + "|" + clientIP
		if b, ok := l.buckets[key]; ok {
			maxAfterFirst := math.Max(0, float64(ratePerMin)-1.0)
			if b.tokens > maxAfterFirst {
				b.tokens = maxAfterFirst
			}
		}
	}
}

func (l *publicFormRateLimiter) invalidateToken(token string) {
	if l == nil || token == "" {
		return
	}
	l.mu.Lock()
	delete(l.rateCache, token)
	l.mu.Unlock()
}

func (l *publicFormRateLimiter) allow(token, clientIP string, ratePerMin int) (bool, int) {
	if ratePerMin <= 0 {
		ratePerMin = coretables.DefaultPublicFormRateLimitPerMin
	}
	now := l.nowFn()
	key := token + "|" + clientIP
	capTokens := float64(ratePerMin)
	refillPerSec := capTokens / 60.0

	l.mu.Lock()
	defer l.mu.Unlock()

	b, ok := l.buckets[key]
	if !ok {
		l.evictBucketsLocked(now)
		l.buckets[key] = &ipTokenBucket{
			tokens:   capTokens - 1.0,
			lastTick: now,
			lastUsed: now,
		}
		return true, 0
	}

	elapsed := now.Sub(b.lastTick).Seconds()
	if elapsed > 0 {
		b.tokens = math.Min(capTokens, b.tokens+elapsed*refillPerSec)
		b.lastTick = now
	}
	if b.tokens > capTokens {
		b.tokens = capTokens
	}
	b.lastUsed = now

	if b.tokens >= 1.0 {
		b.tokens -= 1.0
		return true, 0
	}
	needed := 1.0 - b.tokens
	retrySec := int(math.Ceil(needed / refillPerSec))
	if retrySec < 1 {
		retrySec = 1
	}
	return false, retrySec
}

var defaultPublicFormLimiter = newPublicFormRateLimiter()

// --- Admin Public Form CRUD Inputs / Outputs ---

type ListPublicFormsOutput struct {
	Body struct {
		Items []coretables.PublicForm `json:"items"`
	}
}

type CreatePublicFormRouteInput struct {
	ID   string `path:"id"`
	Body coretables.CreatePublicFormInput
}

type UpdatePublicFormRouteInput struct {
	ID     string `path:"id"`
	FormID string `path:"form_id"`
	Body   coretables.UpdatePublicFormInput
}

type PublicFormPathInput struct {
	ID     string `path:"id"`
	FormID string `path:"form_id"`
}

type PublicFormOutput struct {
	Body coretables.PublicForm
}

func (h *Handler) registerPublicFormAdminRoutes(api huma.API) {
	huma.Register(api, huma.Operation{
		OperationID: "list-table-public-forms",
		Method:      http.MethodGet,
		Path:        "/api/v1/tables/{id}/public-forms",
		Summary:     "List anonymous external form links configured for a table",
		Tags:        []string{"Tables"},
	}, func(ctx context.Context, in *httpx.IDPathInput) (*ListPublicFormsOutput, error) {
		if h.Tables == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "DATABASE_REQUIRED", "tables service requires PostgreSQL backend")
		}
		tws, err := h.Tables.GetTableWithSchema(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, tws.Table.SpaceID, auth.PermRead); err != nil {
			return nil, err
		}
		items, err := h.Tables.ListPublicForms(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &ListPublicFormsOutput{}
		out.Body.Items = items
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "create-table-public-form",
		Method:        http.MethodPost,
		Path:          "/api/v1/tables/{id}/public-forms",
		Summary:       "Create a new anonymous public form link with a 32-byte cryptographic token",
		Tags:          []string{"Tables"},
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, in *CreatePublicFormRouteInput) (*PublicFormOutput, error) {
		if h.Tables == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "DATABASE_REQUIRED", "tables service requires PostgreSQL backend")
		}
		tws, err := h.Tables.GetTableWithSchema(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, tws.Table.SpaceID, auth.PermWrite); err != nil {
			return nil, err
		}
		form, err := h.Tables.CreatePublicForm(ctx, in.ID, httpx.CurrentUserID(ctx), in.Body)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &PublicFormOutput{Body: form}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "update-table-public-form",
		Method:      http.MethodPatch,
		Path:        "/api/v1/tables/{id}/public-forms/{form_id}",
		Summary:     "Update public form settings, rate limits, enabled state, or rotate token",
		Tags:        []string{"Tables"},
	}, func(ctx context.Context, in *UpdatePublicFormRouteInput) (*PublicFormOutput, error) {
		if h.Tables == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "DATABASE_REQUIRED", "tables service requires PostgreSQL backend")
		}
		tws, err := h.Tables.GetTableWithSchema(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, tws.Table.SpaceID, auth.PermWrite); err != nil {
			return nil, err
		}
		form, err := h.Tables.UpdatePublicForm(ctx, in.ID, in.FormID, in.Body)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		h.publicFormLimiter().invalidateToken(form.PublicToken)
		return &PublicFormOutput{Body: form}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "delete-table-public-form",
		Method:      http.MethodDelete,
		Path:        "/api/v1/tables/{id}/public-forms/{form_id}",
		Summary:     "Delete a public form link",
		Tags:        []string{"Tables"},
	}, func(ctx context.Context, in *PublicFormPathInput) (*httpx.DeletedOutput, error) {
		if h.Tables == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "DATABASE_REQUIRED", "tables service requires PostgreSQL backend")
		}
		tws, err := h.Tables.GetTableWithSchema(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, tws.Table.SpaceID, auth.PermWrite); err != nil {
			return nil, err
		}
		if err := h.Tables.DeletePublicForm(ctx, in.ID, in.FormID); err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &httpx.DeletedOutput{}
		out.Body.Deleted = in.FormID
		return out, nil
	})
}

// --- Strictly Anonymous Public Form Endpoints (Zero Auth / Zero Cookie / Zero Data Leak) ---

func (h *Handler) registerPublicFormAnonymousRoutes(r chi.Router) {
	if r == nil {
		return
	}
	r.Get("/api/v1/public/forms/{token}", h.handlePublicFormGet())
	r.Post("/api/v1/public/forms/{token}", h.handlePublicFormSubmit())
}

func anonymousFormContext(r *http.Request) (context.Context, context.CancelFunc) {
	// Detach from any auth.Principal or session cookie values on r.Context() while preserving cancellation.
	base := context.Background()
	ctx, cancel := context.WithTimeout(base, 15*time.Second)
	go func() {
		select {
		case <-r.Context().Done():
			cancel()
		case <-ctx.Done():
		}
	}()
	return ctx, cancel
}

func resolvePublicFormClientIP(r *http.Request) string {
	if meta := httpx.MetaFromContext(r.Context()); strings.TrimSpace(meta.ClientIP) != "" {
		return strings.TrimSpace(meta.ClientIP)
	}
	host, _, err := net.SplitHostPort(strings.TrimSpace(r.RemoteAddr))
	if err == nil && host != "" {
		return host
	}
	return strings.TrimSpace(r.RemoteAddr)
}

func (h *Handler) handlePublicFormGet() http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if h.Tables == nil {
			httpx.WriteRawErr(w, httpx.ErrServiceUnavailable("tables service"))
			return
		}
		token := strings.TrimSpace(chi.URLParam(r, "token"))
		clientIP := resolvePublicFormClientIP(r)
		limiter := h.publicFormLimiter()

		// Enforce pre-DB rate limits BEFORE any PostgreSQL lookup to shield DB against token probing.
		if allowed, retrySec := limiter.allow("pre:get", clientIP, defaultPublicFormPreDBGetIPPerMin); !allowed {
			w.Header().Set("Retry-After", strconv.Itoa(retrySec))
			httpx.WriteCodedStatusError(w, http.StatusTooManyRequests, "RATE_LIMITED", "too many form requests; please retry later")
			return
		}
		getRate := defaultPublicFormGetRatePerMin
		if cached, ok := limiter.cachedFormLimit(token); ok && cached > 0 {
			if doubled := cached * 2; doubled > getRate {
				getRate = doubled
			}
		}
		if allowed, retrySec := limiter.allow("get:"+token, clientIP, getRate); !allowed {
			w.Header().Set("Retry-After", strconv.Itoa(retrySec))
			httpx.WriteCodedStatusError(w, http.StatusTooManyRequests, "RATE_LIMITED", "too many form requests; please retry later")
			return
		}
		if len(token) < 16 {
			httpx.WriteRawErr(w, coretables.ErrNotFound)
			return
		}

		anonCtx, cancel := anonymousFormContext(r)
		defer cancel()

		def, err := h.Tables.GetPublicFormByToken(anonCtx, token)
		if err != nil {
			httpx.WriteRawErr(w, err)
			return
		}
		limiter.recordFormLimit(token, "", def.RateLimitPerMin, false)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(def)
	}
}

func (h *Handler) handlePublicFormSubmit() http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if h.Tables == nil {
			httpx.WriteRawErr(w, httpx.ErrServiceUnavailable("tables service"))
			return
		}
		token := strings.TrimSpace(chi.URLParam(r, "token"))
		clientIP := resolvePublicFormClientIP(r)
		limiter := h.publicFormLimiter()

		// Enforce pre-DB rate limits BEFORE touching PostgreSQL.
		if allowed, retrySec := limiter.allow("pre:post", clientIP, defaultPublicFormPreDBPostIPPerMin); !allowed {
			w.Header().Set("Retry-After", strconv.Itoa(retrySec))
			httpx.WriteCodedStatusError(w, http.StatusTooManyRequests, "RATE_LIMITED", "too many form submissions; please retry later")
			return
		}
		cachedRate, hasCachedRate := limiter.cachedFormLimit(token)
		preRate := coretables.DefaultPublicFormRateLimitPerMin
		if hasCachedRate && cachedRate > 0 {
			preRate = cachedRate
		}
		if allowed, retrySec := limiter.allow("post:"+token, clientIP, preRate); !allowed {
			w.Header().Set("Retry-After", strconv.Itoa(retrySec))
			httpx.WriteCodedStatusError(w, http.StatusTooManyRequests, "RATE_LIMITED", "too many form submissions; please retry later")
			return
		}
		if len(token) < 16 {
			httpx.WriteRawErr(w, coretables.ErrNotFound)
			return
		}

		anonCtx, cancel := anonymousFormContext(r)
		defer cancel()

		// Load sanitized form metadata to validate enabled state and refine per-form rate cache.
		def, err := h.Tables.GetPublicFormByToken(anonCtx, token)
		if err != nil {
			httpx.WriteRawErr(w, err)
			return
		}
		if !hasCachedRate || cachedRate != def.RateLimitPerMin {
			limiter.recordFormLimit(token, clientIP, def.RateLimitPerMin, !hasCachedRate)
		}

		var rawPayload map[string]any
		if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&rawPayload); err != nil {
			httpx.WriteCodedStatusError(w, http.StatusBadRequest, "INVALID_INPUT", "invalid JSON form payload")
			return
		}
		data := rawPayload
		if nested, ok := rawPayload["data"].(map[string]any); ok && len(rawPayload) == 1 {
			data = nested
		}

		res, err := h.Tables.SubmitPublicForm(anonCtx, token, data)
		if err != nil {
			httpx.WriteRawErr(w, err)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusCreated)
		_ = json.NewEncoder(w).Encode(res)
	}
}

func (h *Handler) publicFormLimiter() *publicFormRateLimiter {
	if h != nil && h.PublicFormLimiter != nil {
		return h.PublicFormLimiter
	}
	return defaultPublicFormLimiter
}
