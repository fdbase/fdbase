package httpx_test

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"
	"github.com/go-chi/chi/v5/middleware"

	"github.com/realchendahuang/fdbase/server/internal/api/httpx"
	"github.com/realchendahuang/fdbase/server/internal/core/approvals"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/core/gateway"
	"github.com/realchendahuang/fdbase/server/internal/modules/kb"
	coreops "github.com/realchendahuang/fdbase/server/internal/core/ops"
	"github.com/realchendahuang/fdbase/server/internal/modules/tables"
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
		name string
		err  error
		want string
	}{
		{"nil", nil, ""},
		{"invalid_credentials", fmt.Errorf("login: %w", auth.ErrInvalidCredentials), "AUTH_INVALID_CREDENTIALS"},
		{"user_disabled", auth.ErrUserDisabled, "AUTH_USER_DISABLED"},
		{"unauthorized", auth.ErrUnauthorized, "AUTH_UNAUTHORIZED"},
		{"forbidden", auth.ErrForbidden, "FORBIDDEN"},
		{"rate_limited", auth.ErrRateLimited, "RATE_LIMITED"},
		{"not_found", kb.ErrSpaceNotFound, "NOT_FOUND"},
		{"version_conflict", tables.ErrVersionConflict, "VERSION_CONFLICT"},
		{"record_locked", tables.ErrRecordLocked, "RECORD_LOCKED"},
		{"approval_expired", approvals.ErrExpired, "APPROVAL_EXPIRED"},
		{"storage_full", kb.ErrDiskFull, "STORAGE_FULL"},
		{"payload_too_large", kb.ErrTooLarge, "PAYLOAD_TOO_LARGE"},
		{"formula_invalid", tables.ErrCyclicFormula, "FORMULA_INVALID"},
		{"invalid_input", kb.ErrInvalidSpaceSlug, "INVALID_INPUT"},
		{"upstream_unavailable", kb.ErrExternalRefineryFailed, "UPSTREAM_UNAVAILABLE"},
		{"database_required", coreops.ErrDatabaseRequired, "DATABASE_REQUIRED"},
		{"gateway_error", &gateway.GatewayError{Code: "UPSTREAM_AUTH_FAILED", Message: "bad key"}, "UPSTREAM_AUTH_FAILED"},
		{"unknown_internal", errors.New("unexpected failure"), "INTERNAL_ERROR"},
	}
	for _, tc := range cases {
		if got := httpx.MapErrCode(tc.err); got != tc.want {
			t.Errorf("MapErrCode(%s) = %q, want %q", tc.name, got, tc.want)
		}
	}
}

func TestMapErr_RFC9457ProblemWithCode(t *testing.T) {
	err := httpx.MapErr(fmt.Errorf("space lookup: %w", kb.ErrSpaceNotFound))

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
	rec := httptest.NewRecorder()
	httpx.WriteRawErr(rec, tables.ErrVersionConflict)
	if rec.Code != http.StatusConflict {
		t.Fatalf("expected 409, got %d", rec.Code)
	}
	var payload map[string]string
	if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
		t.Fatalf("unmarshal WriteRawErr body: %v", err)
	}
	if payload["code"] != "VERSION_CONFLICT" {
		t.Fatalf("expected code=VERSION_CONFLICT, got %q", payload["code"])
	}
	if payload["error"] == "" {
		t.Fatalf("expected backward-compatible error field to be populated")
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

	// WriteHumaOrPlainErr propagates ProblemError.Code to JSON body.
	rec := httptest.NewRecorder()
	httpx.WriteHumaOrPlainErr(rec, err)
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 from WriteHumaOrPlainErr, got %d", rec.Code)
	}
	var rawResp map[string]string
	if decodeErr := json.Unmarshal(rec.Body.Bytes(), &rawResp); decodeErr != nil {
		t.Fatalf("decode WriteHumaOrPlainErr body: %v", decodeErr)
	}
	if rawResp["code"] != "DATABASE_REQUIRED" {
		t.Errorf("expected WriteHumaOrPlainErr code=DATABASE_REQUIRED, got %q", rawResp["code"])
	}
}
