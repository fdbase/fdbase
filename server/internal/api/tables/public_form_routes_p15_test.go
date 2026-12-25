package tables

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"

	coretables "github.com/fdbase/fdbase/server/internal/modules/tables"
)

func TestP1_5_PublicFormRateLimiter_BoundedCapacityAndPreDBThrottle(t *testing.T) {
	// 1. Strict memory bound: flooding with 500 unique tokens MUST NOT exceed maxEntries=32.
	lim := newPublicFormRateLimiterWithCap(32)
	now := time.Now().UTC()
	lim.nowFn = func() time.Time { return now }

	for i := 0; i < 500; i++ {
		now = now.Add(time.Millisecond)
		lim.allow(fmt.Sprintf("tok-%04d", i), "198.51.100.1", 10)
		lim.mu.Lock()
		sz := len(lim.buckets)
		lim.mu.Unlock()
		if sz > 32 {
			t.Fatalf("OOM regression: limiter buckets grew to %d > maxEntries 32", sz)
		}
	}

	// 2. Real handler pre-DB rate limiting for BOTH GET and POST:
	// Store has nil DB pool (so reaching DB would fail with 400 INVALID_INPUT, NOT 429).
	// Getting HTTP 429 proves rate limiting executes strictly BEFORE any DB query!
	h := &Handler{
		Tables:            coretables.NewStore(nil),
		PublicFormLimiter: newPublicFormRateLimiterWithCap(64),
	}
	r := chi.NewRouter()
	h.registerPublicFormAnonymousRoutes(r)

	tok := "0123456789abcdef0123456789abcdef"
	// Exhaust GET bucket for this (token, IP).
	for i := 0; i < defaultPublicFormGetRatePerMin; i++ {
		h.PublicFormLimiter.allow("get:"+tok, "203.0.113.9", defaultPublicFormGetRatePerMin)
	}
	getReq := httptest.NewRequest(http.MethodGet, "/api/v1/public/forms/"+tok, nil)
	getReq.RemoteAddr = "203.0.113.9:54321"
	getRec := httptest.NewRecorder()
	r.ServeHTTP(getRec, getReq)
	if getRec.Code != http.StatusTooManyRequests {
		t.Fatalf("P1-5 REGRESSION: GET public form expected pre-DB 429, got %d body=%s", getRec.Code, getRec.Body.String())
	}
	if getRec.Header().Get("Retry-After") == "" {
		t.Fatalf("expected Retry-After header on GET 429")
	}

	// Exhaust POST bucket for this (token, IP) -> MUST return 429 BEFORE touching nil DB pool!
	for i := 0; i < coretables.DefaultPublicFormRateLimitPerMin; i++ {
		h.PublicFormLimiter.allow("post:"+tok, "203.0.113.9", coretables.DefaultPublicFormRateLimitPerMin)
	}
	postReq := httptest.NewRequest(http.MethodPost, "/api/v1/public/forms/"+tok, strings.NewReader(`{"data":{"title":"spam"}}`))
	postReq.Header.Set("Content-Type", "application/json")
	postReq.RemoteAddr = "203.0.113.9:54322"
	postRec := httptest.NewRecorder()
	r.ServeHTTP(postRec, postReq)
	if postRec.Code != http.StatusTooManyRequests {
		t.Fatalf("P1-5 REGRESSION: POST public form expected pre-DB 429, got %d body=%s", postRec.Code, postRec.Body.String())
	}
	if postRec.Header().Get("Retry-After") == "" {
		t.Fatalf("expected Retry-After header on POST 429")
	}
}
