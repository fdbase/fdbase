package httpx

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/realchendahuang/fdbase/server/internal/storage"
)

func BenchmarkMapErr(b *testing.B) {
	err := fmt.Errorf("lookup space: %w", storage.ErrNotFound)
	b.ReportAllocs()
	b.ResetTimer()
	for b.Loop() {
		if mapped := MapErr(err); mapped == nil {
			b.Fatal("expected mapped error")
		}
	}
}

func BenchmarkCaptureRequestMeta(b *testing.B) {
	mw := CaptureRequestMeta([]string{"10.0.0.0/8"}, "https://fdbase.example.com")
	h := mw(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = MetaFromContext(r.Context())
	}))
	req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8080/api/v1/spaces", nil)
	req.RemoteAddr = "10.0.0.5:12345"
	req.Header.Set("Authorization", "Bearer fdb_test_token_12345")
	req.Header.Set("User-Agent", "fdbase-bench/1.0")
	w := httptest.NewRecorder()

	b.ReportAllocs()
	b.ResetTimer()
	for b.Loop() {
		h.ServeHTTP(w, req)
	}
}

func BenchmarkValidateUIEntryURL(b *testing.B) {
	b.ReportAllocs()
	for b.Loop() {
		if _, ok := ValidateUIEntryURL("/apps/demo-app/index.html"); !ok {
			b.Fatal("expected valid url")
		}
	}
}
