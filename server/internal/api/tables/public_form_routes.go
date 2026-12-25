package tables

import (
	"context"
	"encoding/json"
	"io"
	"math"
	"net"
	"net/http"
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

type ipTokenBucket struct {
	tokens   float64
	lastTick time.Time
	lastUsed time.Time
}

// publicFormRateLimiter enforces per-(form_token, client_ip) token bucket rate limits
// completely independent of authenticated user sessions or cookies.
type publicFormRateLimiter struct {
	mu      sync.Mutex
	buckets map[string]*ipTokenBucket
	nowFn   func() time.Time
}

func newPublicFormRateLimiter() *publicFormRateLimiter {
	return &publicFormRateLimiter{
		buckets: make(map[string]*ipTokenBucket),
		nowFn:   func() time.Time { return time.Now().UTC() },
	}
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

	if len(l.buckets) > 4096 {
		for k, b := range l.buckets {
			if now.Sub(b.lastUsed) > 5*time.Minute {
				delete(l.buckets, k)
			}
		}
	}

	b, ok := l.buckets[key]
	if !ok {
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
		anonCtx, cancel := anonymousFormContext(r)
		defer cancel()

		def, err := h.Tables.GetPublicFormByToken(anonCtx, token)
		if err != nil {
			httpx.WriteRawErr(w, err)
			return
		}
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
		anonCtx, cancel := anonymousFormContext(r)
		defer cancel()

		// Load sanitized form metadata first to obtain the form's configured rate_limit_per_min.
		def, err := h.Tables.GetPublicFormByToken(anonCtx, token)
		if err != nil {
			httpx.WriteRawErr(w, err)
			return
		}

		clientIP := resolvePublicFormClientIP(r)
		limiter := h.publicFormLimiter()
		if allowed, retrySec := limiter.allow(token, clientIP, def.RateLimitPerMin); !allowed {
			w.Header().Set("Retry-After", strconv.Itoa(retrySec))
			httpx.WriteCodedStatusError(w, http.StatusTooManyRequests, "RATE_LIMITED", "too many form submissions; please retry later")
			return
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
