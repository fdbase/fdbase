package httpx_test

import (
	"bytes"
	"compress/gzip"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/go-chi/chi/v5/middleware"

	"github.com/realchendahuang/fdbase/server/internal/api/httpx"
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
