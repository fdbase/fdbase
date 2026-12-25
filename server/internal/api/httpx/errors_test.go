package httpx_test

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"
	"github.com/go-chi/chi/v5/middleware"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	"github.com/fdbase/fdbase/server/internal/core/approvals"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/core/gateway"
	coreops "github.com/fdbase/fdbase/server/internal/core/ops"
	"github.com/fdbase/fdbase/server/internal/ext/imcard"
	platformjobs "github.com/fdbase/fdbase/server/internal/platform/jobs"
	"github.com/fdbase/fdbase/server/internal/storage"
)

func captureSlogJSON(t *testing.T, fn func()) string {
	t.Helper()
	var buf bytes.Buffer
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(&buf, &slog.HandlerOptions{Level: slog.LevelDebug})))
	t.Cleanup(func() { slog.SetDefault(prev) })
	fn()
	return buf.String()
}

func TestServerErrorLogger_Logs5xxAndRedactsSecrets(t *testing.T) {
	r := chi.NewRouter()
	r.Use(httpx.ServerErrorLogger())

	r.Get("/api/v1/raw-500", func(w http.ResponseWriter, _ *http.Request) {
		httpx.WriteRawErr(w, errors.New(`ERROR: column "external_message_id" does not exist (SQLSTATE 42703)`))
	})
	r.Get("/api/v1/status-503", func(w http.ResponseWriter, _ *http.Request) {
		httpx.WriteJSONStatusError(w, http.StatusServiceUnavailable, "backend unavailable")
	})
	r.Get("/api/v1/client-404", func(w http.ResponseWriter, _ *http.Request) {
		httpx.WriteJSONStatusError(w, http.StatusNotFound, "not found")
	})
	r.Group(func(g chi.Router) {
		g.Use(middleware.Compress(5, "application/json", "application/problem+json"))
		g.Use(httpx.CaptureServerErrorBody())
		g.Post("/api/v1/huma-gzip-500", func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/problem+json")
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = w.Write([]byte(`{"title":"Internal Server Error","status":500,"detail":"SQLSTATE 42703: column missing"}`))
		})
	})

	// 1. Raw 500 logs method, path, status, error once, without query/header/body secrets.
	logs := captureSlogJSON(t, func() {
		req := httptest.NewRequest(http.MethodGet, "/api/v1/raw-500?token=super_secret_query", nil)
		req.Header.Set("Authorization", "Bearer super_secret_bearer")
		req.Header.Set("Cookie", "fdbase_session=super_secret_cookie")
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, req)
		if rec.Code != http.StatusInternalServerError {
			t.Fatalf("expected 500, got %d", rec.Code)
		}
	})
	if strings.Count(logs, `"msg":"http server error"`) != 1 {
		t.Fatalf("expected exactly 1 server error log line, got:\n%s", logs)
	}
	for _, want := range []string{
		`"level":"ERROR"`,
		`"method":"GET"`,
		`"path":"/api/v1/raw-500"`,
		`"status":500`,
		`SQLSTATE 42703`,
	} {
		if !strings.Contains(logs, want) {
			t.Fatalf("expected log to contain %s, got:\n%s", want, logs)
		}
	}
	for _, forbidden := range []string{"super_secret_query", "super_secret_bearer", "super_secret_cookie"} {
		if strings.Contains(logs, forbidden) {
			t.Fatalf("log leaked sensitive value %q:\n%s", forbidden, logs)
		}
	}

	// 2. Gzip-compressed 500 inside Compress + CaptureServerErrorBody still extracts uncompressed JSON detail.
	gzipLogs := captureSlogJSON(t, func() {
		req := httptest.NewRequest(http.MethodPost, "/api/v1/huma-gzip-500", strings.NewReader(`{"password":"top_secret_body"}`))
		req.Header.Set("Accept-Encoding", "gzip")
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, req)
		if rec.Code != http.StatusInternalServerError {
			t.Fatalf("expected 500, got %d", rec.Code)
		}
		if rec.Header().Get("Content-Encoding") == "gzip" {
			gr, err := gzip.NewReader(rec.Body)
			if err != nil {
				t.Fatalf("gzip reader: %v", err)
			}
			body, err := io.ReadAll(gr)
			_ = gr.Close()
			if err != nil || !strings.Contains(string(body), "SQLSTATE 42703") {
				t.Fatalf("unexpected gzipped response body: %q err=%v", string(body), err)
			}
		}
	})
	if !strings.Contains(gzipLogs, `"method":"POST"`) ||
		!strings.Contains(gzipLogs, `"path":"/api/v1/huma-gzip-500"`) ||
		!strings.Contains(gzipLogs, `"status":500`) ||
		!strings.Contains(gzipLogs, `SQLSTATE 42703: column missing`) {
		t.Fatalf("expected gzip 500 log with uncompressed detail, got:\n%s", gzipLogs)
	}
	if strings.Contains(gzipLogs, "top_secret_body") {
		t.Fatalf("log leaked request body:\n%s", gzipLogs)
	}

	// 3. 503 is logged as ERROR.
	logs503 := captureSlogJSON(t, func() {
		req := httptest.NewRequest(http.MethodGet, "/api/v1/status-503", nil)
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, req)
		if rec.Code != http.StatusServiceUnavailable {
			t.Fatalf("expected 503, got %d", rec.Code)
		}
	})
	if !strings.Contains(logs503, `"status":503`) || !strings.Contains(logs503, `backend unavailable`) {
		t.Fatalf("expected 503 log, got:\n%s", logs503)
	}

	// 4. 4xx must NOT emit server error logs.
	logs404 := captureSlogJSON(t, func() {
		req := httptest.NewRequest(http.MethodGet, "/api/v1/client-404", nil)
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, req)
		if rec.Code != http.StatusNotFound {
			t.Fatalf("expected 404, got %d", rec.Code)
		}
	})
	if strings.TrimSpace(logs404) != "" {
		t.Fatalf("expected no error log for 404, got:\n%s", logs404)
	}
}

func TestWriteRawErr_FallbackLogsWithoutMiddleware(t *testing.T) {
	logs := captureSlogJSON(t, func() {
		rec := httptest.NewRecorder()
		httpx.WriteRawErr(rec, errors.New("db connection dropped"))
		if rec.Code != http.StatusInternalServerError {
			t.Fatalf("expected 500, got %d", rec.Code)
		}
	})
	if !strings.Contains(logs, `"status":500`) || !strings.Contains(logs, `db connection dropped`) {
		t.Fatalf("expected fallback 500 log, got:\n%s", logs)
	}
}

func TestMapErrCode_CoreSentinelsAndStatusFallback(t *testing.T) {
	cases := []struct {
		name       string
		err        error
		wantStatus int
		wantCode   string
	}{
		{"nil", nil, http.StatusOK, ""},
		{"already_initialized", auth.ErrAlreadyInitialized, http.StatusGone, "ALREADY_INITIALIZED"},
		{"invalid_credentials", fmt.Errorf("login: %w", auth.ErrInvalidCredentials), http.StatusUnauthorized, "AUTH_INVALID_CREDENTIALS"},
		{"user_disabled", auth.ErrUserDisabled, http.StatusUnauthorized, "AUTH_USER_DISABLED"},
		{"unauthorized", auth.ErrUnauthorized, http.StatusUnauthorized, "AUTH_UNAUTHORIZED"},
		{"bridge_invalid_sig", imcard.ErrInvalidSignature, http.StatusUnauthorized, "AUTH_UNAUTHORIZED"},
		{"forbidden", auth.ErrForbidden, http.StatusForbidden, "FORBIDDEN"},
		{"csrf_mismatch", auth.ErrCSRFMismatch, http.StatusForbidden, "AUTH_CSRF_MISMATCH"},
		{"password_change_required", auth.ErrPasswordChangeRequired, http.StatusForbidden, "AUTH_PASSWORD_CHANGE_REQUIRED"},
		{"oidc_disabled", auth.ErrOIDCProviderDisabled, http.StatusForbidden, "AUTH_OIDC_DISABLED"},
		{"quota_exceeded", gateway.ErrQuotaExceeded, http.StatusPaymentRequired, "QUOTA_EXCEEDED"},
		{"pii_blocked", gateway.ErrPIIBlocked, http.StatusUnprocessableEntity, "PII_BLOCKED"},
		{"rate_limited", auth.ErrRateLimited, http.StatusTooManyRequests, "RATE_LIMITED"},
		{"storage_not_found", storage.ErrNotFound, http.StatusNotFound, "NOT_FOUND"},
		{"os_not_exist", os.ErrNotExist, http.StatusNotFound, "NOT_FOUND"},
		{"job_not_found", platformjobs.ErrJobNotFound, http.StatusNotFound, "NOT_FOUND"},
		{"storage_conflict", storage.ErrConflict, http.StatusConflict, "CONFLICT"},
		{"approval_already_decided", approvals.ErrAlreadyDecided, http.StatusConflict, "APPROVAL_ALREADY_DECIDED"},
		{"approval_expired", approvals.ErrExpired, http.StatusConflict, "APPROVAL_EXPIRED"},
		{"invalid_input", auth.ErrInvalidInput, http.StatusBadRequest, "INVALID_INPUT"},
		{"password_not_configured", auth.ErrPasswordNotConfigured, http.StatusBadRequest, "AUTH_PASSWORD_NOT_CONFIGURED"},
		{"database_required", coreops.ErrDatabaseRequired, http.StatusServiceUnavailable, "DATABASE_REQUIRED"},
		{"oidc_vault_required", auth.ErrOIDCVaultRequired, http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE"},
		{"gateway_error_custom_code", &gateway.GatewayError{Code: "UPSTREAM_AUTH_FAILED", Message: "bad key"}, http.StatusInternalServerError, "UPSTREAM_AUTH_FAILED"},
		{"gateway_error_with_status", (&gateway.GatewayError{Code: "UPSTREAM_AUTH_FAILED", Message: "bad key"}).WithStatus(http.StatusBadGateway), http.StatusBadGateway, "UPSTREAM_AUTH_FAILED"},
		{"unknown_internal", errors.New("unexpected failure"), http.StatusInternalServerError, "INTERNAL_ERROR"},
	}
	for _, tc := range cases {
		if gotStatus := httpx.MapErrStatus(tc.err); gotStatus != tc.wantStatus {
			t.Errorf("MapErrStatus(%s) = %d, want %d", tc.name, gotStatus, tc.wantStatus)
		}
		if gotCode := httpx.MapErrCode(tc.err); gotCode != tc.wantCode {
			t.Errorf("MapErrCode(%s) = %q, want %q", tc.name, gotCode, tc.wantCode)
		}
	}
}

func TestMapErr_RFC9457ProblemWithCode(t *testing.T) {
	err := httpx.MapErr(fmt.Errorf("space lookup: %w", storage.ErrNotFound))

	var se huma.StatusError
	if !errors.As(err, &se) {
		t.Fatalf("expected huma.StatusError, got %T", err)
	}
	if se.GetStatus() != http.StatusNotFound {
		t.Fatalf("expected 404, got %d", se.GetStatus())
	}

	var ctf huma.ContentTypeFilter
	if !errors.As(err, &ctf) {
		t.Fatalf("expected huma.ContentTypeFilter, got %T", err)
	}
	if ct := ctf.ContentType("application/json"); ct != "application/problem+json" {
		t.Fatalf("expected application/problem+json, got %q", ct)
	}

	raw, marshalErr := json.Marshal(err)
	if marshalErr != nil {
		t.Fatalf("marshal ProblemError: %v", marshalErr)
	}
	var payload map[string]any
	if unmarshalErr := json.Unmarshal(raw, &payload); unmarshalErr != nil {
		t.Fatalf("unmarshal ProblemError: %v", unmarshalErr)
	}
	if payload["title"] != "Not Found" {
		t.Errorf("expected title=Not Found, got %v", payload["title"])
	}
	if payload["status"] != float64(http.StatusNotFound) {
		t.Errorf("expected status=404, got %v", payload["status"])
	}
	if !strings.Contains(fmt.Sprint(payload["detail"]), "space lookup") {
		t.Errorf("expected detail to preserve wrapped error, got %v", payload["detail"])
	}
	if payload["code"] != "NOT_FOUND" {
		t.Errorf("expected code=NOT_FOUND, got %v", payload["code"])
	}
}

func TestWriteRawErr_IncludesStableCode(t *testing.T) {
	errVersionConflict := errors.New("version conflict")
	cleanup := httpx.RegisterCodedErrorMapper(func(err error) (int, string) {
		if errors.Is(err, errVersionConflict) {
			return http.StatusConflict, "VERSION_CONFLICT"
		}
		return 0, ""
	})
	t.Cleanup(cleanup)

	rec := httptest.NewRecorder()
	httpx.WriteRawErr(rec, fmt.Errorf("update row: %w", errVersionConflict))
	if rec.Code != http.StatusConflict {
		t.Fatalf("expected 409, got %d", rec.Code)
	}
	var payload map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
		t.Fatalf("unmarshal WriteRawErr body: %v", err)
	}
	if payload["code"] != "VERSION_CONFLICT" {
		t.Fatalf("expected code=VERSION_CONFLICT, got %v", payload["code"])
	}
	if payload["status"] != float64(http.StatusConflict) {
		t.Fatalf("expected RFC 9457 status=409, got %v", payload["status"])
	}
	if payload["title"] != "Conflict" {
		t.Fatalf("expected RFC 9457 title=Conflict, got %v", payload["title"])
	}
	if payload["detail"] == "" || payload["detail"] == nil {
		t.Fatalf("expected RFC 9457 detail to be populated, got %+v", payload)
	}
	if payload["error"] != payload["detail"] {
		t.Fatalf("expected backward-compatible error=%v to match detail=%v", payload["error"], payload["detail"])
	}
}

type customTypedErr struct {
	msg    string
	status int
	code   string
}

func (e *customTypedErr) Error() string     { return e.msg }
func (e *customTypedErr) HTTPStatus() int   { return e.status }
func (e *customTypedErr) ErrorCode() string { return e.code }

func TestRegisterCodedErrorMapper_PriorityFallbackAndUnregister(t *testing.T) {
	errFirst := errors.New("module first sentinel")
	errShared := errors.New("module shared sentinel")
	errStatusOnly := errors.New("module status only sentinel")
	errStorageFull := errors.New("module storage full sentinel")

	// Nil registration is a safe no-op.
	httpx.RegisterErrorMapper(nil)
	httpx.RegisterCodedErrorMapper(nil)()

	// Before registration, unknown sentinels fall back to 500 / INTERNAL_ERROR.
	if got := httpx.MapErrStatus(errFirst); got != http.StatusInternalServerError {
		t.Fatalf("expected 500 before register, got %d", got)
	}
	if got := httpx.MapErrCode(errFirst); got != "INTERNAL_ERROR" {
		t.Fatalf("expected INTERNAL_ERROR before register, got %q", got)
	}

	// Register mapper 1 (higher priority) and mapper 2 (lower priority).
	unreg1 := httpx.RegisterCodedErrorMapper(func(err error) (int, string) {
		switch {
		case errors.Is(err, auth.ErrNotFound):
			// Attempt to override a built-in core sentinel; core sentinel must still win.
			return http.StatusTeapot, "SHOULD_NOT_OVERRIDE_CORE"
		case errors.Is(err, errFirst):
			return http.StatusConflict, "FIRST_CONFLICT"
		case errors.Is(err, errShared):
			return http.StatusBadRequest, "FIRST_WINS"
		case errors.Is(err, errStatusOnly):
			return http.StatusTooManyRequests, ""
		case errors.Is(err, errStorageFull):
			return http.StatusInsufficientStorage, ""
		default:
			return 0, ""
		}
	})
	t.Cleanup(unreg1)

	unreg2 := httpx.RegisterCodedErrorMapper(func(err error) (int, string) {
		if errors.Is(err, errShared) {
			return http.StatusConflict, "SECOND_WINS"
		}
		return 0, ""
	})
	t.Cleanup(unreg2)

	// 1. Core sentinel takes priority over registered mappers.
	if got := httpx.MapErrStatus(auth.ErrNotFound); got != http.StatusNotFound {
		t.Errorf("core sentinel status = %d, want 404", got)
	}
	if got := httpx.MapErrCode(auth.ErrNotFound); got != "NOT_FOUND" {
		t.Errorf("core sentinel code = %q, want NOT_FOUND", got)
	}

	// 2. First registered mapper wins for shared sentinel, including wrapped errors.
	wrappedShared := fmt.Errorf("handler: %w", errShared)
	if got := httpx.MapErrStatus(wrappedShared); got != http.StatusBadRequest {
		t.Errorf("shared status = %d, want 400", got)
	}
	if got := httpx.MapErrCode(wrappedShared); got != "FIRST_WINS" {
		t.Errorf("shared code = %q, want FIRST_WINS", got)
	}

	// 3. Status-only match falls back to status-derived error code.
	if got := httpx.MapErrStatus(errStatusOnly); got != http.StatusTooManyRequests {
		t.Errorf("status-only status = %d, want 429", got)
	}
	if got := httpx.MapErrCode(errStatusOnly); got != "RATE_LIMITED" {
		t.Errorf("status-only fallback code = %q, want RATE_LIMITED", got)
	}
	if got := httpx.MapErrCode(errStorageFull); got != "STORAGE_FULL" {
		t.Errorf("507 fallback code = %q, want STORAGE_FULL", got)
	}

	// 4. Legacy status-only RegisterErrorMapper maps status and derives stable code.
	errLegacyStatusOnly := errors.New("legacy status-only sentinel")
	httpx.RegisterErrorMapper(func(err error) int {
		if errors.Is(err, errLegacyStatusOnly) {
			return http.StatusNotFound
		}
		return 0
	})
	if got := httpx.MapErrStatus(errLegacyStatusOnly); got != http.StatusNotFound {
		t.Errorf("legacy RegisterErrorMapper status = %d, want 404", got)
	}
	if got := httpx.MapErrCode(errLegacyStatusOnly); got != "NOT_FOUND" {
		t.Errorf("legacy RegisterErrorMapper code = %q, want NOT_FOUND", got)
	}

	// 5. MapErr serializes custom mapped status and code into RFC 9457 ProblemError.
	mappedProblem := httpx.MapErr(fmt.Errorf("save: %w", errFirst))
	rawProblem, marshalErr := json.Marshal(mappedProblem)
	if marshalErr != nil {
		t.Fatalf("marshal custom ProblemError: %v", marshalErr)
	}
	var problemPayload map[string]any
	if unmarshalErr := json.Unmarshal(rawProblem, &problemPayload); unmarshalErr != nil {
		t.Fatalf("unmarshal custom ProblemError: %v", unmarshalErr)
	}
	if problemPayload["status"] != float64(http.StatusConflict) || problemPayload["code"] != "FIRST_CONFLICT" {
		t.Errorf("unexpected custom ProblemError payload: %v", problemPayload)
	}

	// 6. Unregistering mapper 1 is idempotent and lets mapper 2 handle errShared,
	// while errFirst falls back to 500 / INTERNAL_ERROR.
	unreg1()
	unreg1() // idempotent second call
	if got := httpx.MapErrStatus(errShared); got != http.StatusConflict {
		t.Errorf("after unreg1, shared status = %d, want 409", got)
	}
	if got := httpx.MapErrCode(errShared); got != "SECOND_WINS" {
		t.Errorf("after unreg1, shared code = %q, want SECOND_WINS", got)
	}
	if got := httpx.MapErrStatus(errFirst); got != http.StatusInternalServerError {
		t.Errorf("after unreg1, errFirst status = %d, want 500", got)
	}
	if got := httpx.MapErrCode(errFirst); got != "INTERNAL_ERROR" {
		t.Errorf("after unreg1, errFirst code = %q, want INTERNAL_ERROR", got)
	}
}

func TestSelfDescribingErrorInterfaces_HTTPStatusAndCode(t *testing.T) {
	typed := &customTypedErr{
		msg:    "custom domain limit hit",
		status: http.StatusConflict,
		code:   "CUSTOM_DOMAIN_CONFLICT",
	}
	wrapped := fmt.Errorf("wrap: %w", typed)
	if got := httpx.MapErrStatus(wrapped); got != http.StatusConflict {
		t.Fatalf("MapErrStatus(typed) = %d, want 409", got)
	}
	if got := httpx.MapErrCode(wrapped); got != "CUSTOM_DOMAIN_CONFLICT" {
		t.Fatalf("MapErrCode(typed) = %q, want CUSTOM_DOMAIN_CONFLICT", got)
	}

	// Registered mapper takes precedence over self-describing interface when matched.
	unreg := httpx.RegisterCodedErrorMapper(func(err error) (int, string) {
		if errors.Is(err, typed) {
			return http.StatusBadRequest, "MAPPER_OVERRIDE"
		}
		return 0, ""
	})
	defer unreg()
	if got := httpx.MapErrStatus(wrapped); got != http.StatusBadRequest {
		t.Fatalf("MapErrStatus(override) = %d, want 400", got)
	}
	if got := httpx.MapErrCode(wrapped); got != "MAPPER_OVERRIDE" {
		t.Fatalf("MapErrCode(override) = %q, want MAPPER_OVERRIDE", got)
	}
}

func TestRegisterCodedErrorMapper_ConcurrentRaceSafety(t *testing.T) {
	sentinel := errors.New("concurrent sentinel")
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := 0; j < 25; j++ {
				unreg := httpx.RegisterCodedErrorMapper(func(err error) (int, string) {
					if errors.Is(err, sentinel) {
						return http.StatusConflict, "CONCURRENT_CONFLICT"
					}
					return 0, ""
				})
				_ = httpx.MapErrStatus(sentinel)
				_ = httpx.MapErrCode(sentinel)
				unreg()
			}
		}()
	}
	wg.Wait()
}

func TestCurrentActor_AuthAndLocalFallback(t *testing.T) {
	// Without principal in context -> local-dev fallback.
	fallback := httpx.CurrentActor(context.Background())
	if fallback.Type != httpx.ActorTypeUser || fallback.ID != httpx.DefaultLocalActorID {
		t.Fatalf("fallback actor = %+v, want {Type:%q ID:%q}", fallback, httpx.ActorTypeUser, httpx.DefaultLocalActorID)
	}

	// With authenticated principal -> user ID preserved.
	ctx := auth.WithPrincipal(context.Background(), auth.Principal{
		User: auth.User{ID: "user-42"},
	})
	authed := httpx.CurrentActor(ctx)
	if authed.Type != httpx.ActorTypeUser || authed.ID != "user-42" {
		t.Fatalf("authed actor = %+v, want {Type:%q ID:%q}", authed, httpx.ActorTypeUser, "user-42")
	}
}

func TestNewCodedError_RFC9457ProblemWithExplicitAndFallbackCode(t *testing.T) {
	err := httpx.NewCodedError(http.StatusServiceUnavailable, "DATABASE_REQUIRED", "tables service requires PostgreSQL backend")

	var se huma.StatusError
	if !errors.As(err, &se) {
		t.Fatalf("expected huma.StatusError, got %T", err)
	}
	if se.GetStatus() != http.StatusServiceUnavailable {
		t.Fatalf("expected 503, got %d", se.GetStatus())
	}

	var ctf huma.ContentTypeFilter
	if !errors.As(err, &ctf) {
		t.Fatalf("expected huma.ContentTypeFilter, got %T", err)
	}
	if ct := ctf.ContentType("application/json"); ct != "application/problem+json" {
		t.Fatalf("expected application/problem+json, got %q", ct)
	}

	raw, marshalErr := json.Marshal(err)
	if marshalErr != nil {
		t.Fatalf("marshal NewCodedError: %v", marshalErr)
	}
	var payload map[string]any
	if unmarshalErr := json.Unmarshal(raw, &payload); unmarshalErr != nil {
		t.Fatalf("unmarshal NewCodedError: %v", unmarshalErr)
	}
	if payload["title"] != "Service Unavailable" {
		t.Errorf("expected title=Service Unavailable, got %v", payload["title"])
	}
	if payload["status"] != float64(http.StatusServiceUnavailable) {
		t.Errorf("expected status=503, got %v", payload["status"])
	}
	if payload["detail"] != "tables service requires PostgreSQL backend" {
		t.Errorf("expected detail preserved, got %v", payload["detail"])
	}
	if payload["code"] != "DATABASE_REQUIRED" {
		t.Errorf("expected code=DATABASE_REQUIRED, got %v", payload["code"])
	}

	// Empty code falls back to status-based stable code.
	fallbackErr := httpx.NewCodedError(http.StatusTooManyRequests, "", "rate limit exceeded")
	rawFallback, _ := json.Marshal(fallbackErr)
	var fallbackPayload map[string]any
	_ = json.Unmarshal(rawFallback, &fallbackPayload)
	if fallbackPayload["code"] != "RATE_LIMITED" {
		t.Errorf("expected fallback code=RATE_LIMITED, got %v", fallbackPayload["code"])
	}

	// WriteHumaOrPlainErr propagates ProblemError.Code and RFC 9457 fields to JSON body.
	rec := httptest.NewRecorder()
	httpx.WriteHumaOrPlainErr(rec, err)
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 from WriteHumaOrPlainErr, got %d", rec.Code)
	}
	var rawResp map[string]any
	if decodeErr := json.Unmarshal(rec.Body.Bytes(), &rawResp); decodeErr != nil {
		t.Fatalf("decode WriteHumaOrPlainErr body: %v", decodeErr)
	}
	if rawResp["code"] != "DATABASE_REQUIRED" {
		t.Errorf("expected WriteHumaOrPlainErr code=DATABASE_REQUIRED, got %v", rawResp["code"])
	}
	if rawResp["status"] != float64(http.StatusServiceUnavailable) || rawResp["title"] != "Service Unavailable" {
		t.Errorf("expected RFC 9457 status/title on WriteHumaOrPlainErr, got %+v", rawResp)
	}
	if rawResp["detail"] != "tables service requires PostgreSQL backend" || rawResp["error"] != rawResp["detail"] {
		t.Errorf("expected detail/error parity on WriteHumaOrPlainErr, got %+v", rawResp)
	}
}

func TestServer5xxErrorSanitization_NeverLeaksInternalSQLOrPaths(t *testing.T) {
	secretSQL := `pq: relation "internal_secret_ledger" does not exist at /srv/fdbase/internal/store.go:42 (SQLSTATE 42P01)`

	// 1. MapErr logs internal detail via slog and returns sanitized ProblemError detail.
	logs := captureSlogJSON(t, func() {
		mapped := httpx.MapErr(errors.New(secretSQL))
		raw, err := json.Marshal(mapped)
		if err != nil {
			t.Fatalf("marshal MapErr(500): %v", err)
		}
		body := string(raw)
		if strings.Contains(body, "internal_secret_ledger") || strings.Contains(body, "SQLSTATE") || strings.Contains(body, "/srv/fdbase") {
			t.Fatalf("MapErr(500) leaked internal details to client: %s", body)
		}
		var payload map[string]any
		if err := json.Unmarshal(raw, &payload); err != nil {
			t.Fatalf("unmarshal MapErr(500): %v", err)
		}
		if payload["status"] != float64(http.StatusInternalServerError) || payload["code"] != "INTERNAL_ERROR" {
			t.Fatalf("unexpected MapErr(500) payload: %+v", payload)
		}
		if payload["detail"] != "internal server error" {
			t.Fatalf("expected sanitized detail 'internal server error', got %v", payload["detail"])
		}
	})
	if !strings.Contains(logs, "internal_secret_ledger") || !strings.Contains(logs, "SQLSTATE 42P01") {
		t.Fatalf("expected MapErr(500) to log internal SQL error via slog, got:\n%s", logs)
	}

	// 2. WriteRawErr under middleware.RequestID + ServerErrorLogger logs raw SQL + request_id internally,
	//    and returns sanitized error + request_id to client without leaking raw SQL.
	r := chi.NewRouter()
	r.Use(middleware.RequestID)
	r.Use(httpx.ServerErrorLogger())
	r.Get("/boom", func(w http.ResponseWriter, _ *http.Request) {
		httpx.WriteRawErr(w, errors.New(secretSQL))
	})

	var clientBody string
	reqLogs := captureSlogJSON(t, func() {
		req := httptest.NewRequest(http.MethodGet, "/boom", nil)
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, req)
		if rec.Code != http.StatusInternalServerError {
			t.Fatalf("expected 500, got %d", rec.Code)
		}
		clientBody = rec.Body.String()
	})

	if strings.Contains(clientBody, "internal_secret_ledger") || strings.Contains(clientBody, "SQLSTATE") || strings.Contains(clientBody, "/srv/fdbase") {
		t.Fatalf("WriteRawErr leaked internal error detail to HTTP client: %s", clientBody)
	}
	var respMap map[string]any
	if err := json.Unmarshal([]byte(clientBody), &respMap); err != nil {
		t.Fatalf("decode WriteRawErr response: %v", err)
	}
	if respMap["code"] != "INTERNAL_ERROR" || respMap["request_id"] == "" || respMap["request_id"] == nil {
		t.Fatalf("expected code=INTERNAL_ERROR and non-empty request_id, got %+v", respMap)
	}
	if respMap["status"] != float64(http.StatusInternalServerError) || respMap["title"] != "Internal Server Error" {
		t.Fatalf("expected RFC 9457 status/title on 500 raw response, got %+v", respMap)
	}
	errStr, _ := respMap["error"].(string)
	if !strings.HasPrefix(errStr, "internal server error (request_id: ") {
		t.Fatalf("expected sanitized error with request_id, got %q", errStr)
	}
	if respMap["detail"] != errStr {
		t.Fatalf("expected detail=%q to match error=%q", respMap["detail"], errStr)
	}
	reqIDStr, _ := respMap["request_id"].(string)
	if !strings.Contains(reqLogs, "internal_secret_ledger") || !strings.Contains(reqLogs, reqIDStr) {
		t.Fatalf("expected slog to contain original SQL error and matching request_id %q, got:\n%s", reqIDStr, reqLogs)
	}
}

func TestUnifiedRawErrorEnvelope_AllWritersAndRequestID(t *testing.T) {
	t.Run("WriteJSONStatusError emits RFC 9457 + legacy fields + derived code", func(t *testing.T) {
		rec := httptest.NewRecorder()
		httpx.WriteJSONStatusError(rec, http.StatusTooManyRequests, "slow down")
		if rec.Code != http.StatusTooManyRequests {
			t.Fatalf("status = %d, want 429", rec.Code)
		}
		if ct := rec.Header().Get("Content-Type"); !strings.Contains(ct, "application/json") {
			t.Fatalf("Content-Type = %q, want application/json", ct)
		}
		var body map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatalf("unmarshal: %v", err)
		}
		if body["status"] != float64(http.StatusTooManyRequests) ||
			body["title"] != "Too Many Requests" ||
			body["detail"] != "slow down" ||
			body["error"] != "slow down" ||
			body["code"] != "RATE_LIMITED" {
			t.Fatalf("unexpected unified WriteJSONStatusError envelope: %+v", body)
		}
	})

	t.Run("WriteCodedStatusError preserves explicit code and request_id", func(t *testing.T) {
		r := chi.NewRouter()
		r.Use(middleware.RequestID)
		r.Use(httpx.ServerErrorLogger())
		r.Post("/csrf", func(w http.ResponseWriter, _ *http.Request) {
			httpx.WriteCodedStatusError(w, http.StatusForbidden, "AUTH_CSRF_MISMATCH", "csrf_forbidden: cross-origin rejected")
		})
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/csrf", nil))
		if rec.Code != http.StatusForbidden {
			t.Fatalf("status = %d, want 403", rec.Code)
		}
		var body map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatalf("unmarshal: %v", err)
		}
		if body["status"] != float64(http.StatusForbidden) ||
			body["title"] != "Forbidden" ||
			body["code"] != "AUTH_CSRF_MISMATCH" ||
			body["detail"] != "csrf_forbidden: cross-origin rejected" ||
			body["error"] != "csrf_forbidden: cross-origin rejected" ||
			strings.TrimSpace(fmt.Sprint(body["request_id"])) == "" {
			t.Fatalf("unexpected WriteCodedStatusError envelope: %+v", body)
		}
	})

	t.Run("MapErrWithContext attaches request_id on ProblemError", func(t *testing.T) {
		ctx := context.WithValue(context.Background(), middleware.RequestIDKey, "req-trace-99")
		mapped := httpx.MapErrWithContext(ctx, errors.New("secret sql failure"))
		raw, err := json.Marshal(mapped)
		if err != nil {
			t.Fatalf("marshal: %v", err)
		}
		var body map[string]any
		if err := json.Unmarshal(raw, &body); err != nil {
			t.Fatalf("unmarshal: %v", err)
		}
		if body["request_id"] != "req-trace-99" || body["code"] != "INTERNAL_ERROR" || body["status"] != float64(http.StatusInternalServerError) {
			t.Fatalf("unexpected ProblemError with request_id: %+v", body)
		}
	})

	t.Run("GatewayErrorToHuma preserves frozen gateway envelope", func(t *testing.T) {
		ge := gateway.NewGatewayError("GW_QUOTA", "quota hit").WithStatus(http.StatusPaymentRequired)
		raw, err := json.Marshal(httpx.GatewayErrorToHuma(ge))
		if err != nil {
			t.Fatalf("marshal: %v", err)
		}
		var body map[string]any
		if err := json.Unmarshal(raw, &body); err != nil {
			t.Fatalf("unmarshal: %v", err)
		}
		if body["ok"] != false || body["code"] != "GW_QUOTA" || body["message"] != "quota hit" {
			t.Fatalf("gateway frozen contract mutated: %+v", body)
		}
		if _, hasTitle := body["title"]; hasTitle {
			t.Fatalf("gateway frozen contract must not gain RFC 9457 title field: %+v", body)
		}
	})
}
