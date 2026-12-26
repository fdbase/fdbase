package connkit

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
	"github.com/fdbase/fdbase/server/pkg/extsdk/wireclient"
)

func TestTokenCache_SingleflightAndRefreshRotation(t *testing.T) {
	now := time.Date(2026, 12, 26, 0, 0, 0, 0, time.UTC)
	var calls atomic.Int32
	var rotatedTokens []string
	var mu sync.Mutex

	cache := NewTokenCache(func(_ context.Context, key string, force bool) (TokenSet, error) {
		n := calls.Add(1)
		time.Sleep(20 * time.Millisecond)
		return TokenSet{
			AccessToken:  "access-" + string(rune('0'+n)),
			RefreshToken: "refresh-" + string(rune('0'+n)),
			ExpiresAt:    now.Add(10 * time.Minute),
		}, nil
	},
		WithTokenClock(func() time.Time { return now }),
		WithRefreshMargin(1*time.Minute),
		WithRefreshTokenRotationHook(func(key, rt string) {
			mu.Lock()
			rotatedTokens = append(rotatedTokens, key+":"+rt)
			mu.Unlock()
		}),
	)

	// 8 concurrent callers must coalesce into 1 singleflight refresh.
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			tok, err := cache.Get(context.Background(), "cred-1")
			if err != nil || tok.AccessToken != "access-1" {
				t.Errorf("unexpected token: %+v err=%v", tok, err)
			}
		}()
	}
	wg.Wait()
	if calls.Load() != 1 {
		t.Fatalf("expected 1 singleflight call, got %d", calls.Load())
	}

	// Advance clock into refresh margin -> triggers refresh #2 & preserves rotated refresh_token.
	now = now.Add(9*time.Minute + 30*time.Second)
	tok2, err := cache.Get(context.Background(), "cred-1")
	if err != nil || tok2.AccessToken != "access-2" || tok2.RefreshToken != "refresh-2" {
		t.Fatalf("expected rotated token #2, got %+v err=%v", tok2, err)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(rotatedTokens) != 2 {
		t.Fatalf("expected 2 rotation callbacks, got %v", rotatedTokens)
	}
}

func TestTenantRateLimiter_AdaptiveAndRetryAfter(t *testing.T) {
	rl := NewTenantRateLimiter(RateLimiterConfig{BaseQPS: 10, MinQPS: 1, MaxQPS: 20, Burst: 2})
	if err := rl.Wait(context.Background(), "t1"); err != nil {
		t.Fatalf("Wait failed: %v", err)
	}
	rl.ObserveResponse("t1", http.StatusTooManyRequests)
	if qps := rl.CurrentQPS("t1"); qps != 5 {
		t.Fatalf("expected QPS halved to 5 on 429, got %v", qps)
	}
	rl.ObserveResponse("t1", http.StatusOK)
	if qps := rl.CurrentQPS("t1"); qps <= 5 {
		t.Fatalf("expected QPS recovery on 200, got %v", qps)
	}

	now := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
	if d, ok := ParseRetryAfter("12", now); !ok || d != 12*time.Second {
		t.Fatalf("ParseRetryAfter seconds mismatch: %v %v", d, ok)
	}
	if d, ok := ParseRetryAfter(now.Add(30*time.Second).Format(http.TimeFormat), now); !ok || d != 30*time.Second {
		t.Fatalf("ParseRetryAfter HTTP-date mismatch: %v %v", d, ok)
	}
	if b := FullJitterBackoff(1, 100*time.Millisecond, 5*time.Second, 2*time.Second); b != 2*time.Second {
		t.Fatalf("expected Retry-After floor 2s, got %v", b)
	}
}

func TestKeysetCursorEngine_MultiPageNeverDropsItems(t *testing.T) {
	t0 := time.Date(2026, 12, 26, 10, 0, 0, 0, time.UTC)
	eng := NewKeysetCursorEngine(5 * time.Second)
	eng.Now = func() time.Time { return t0.Add(time.Hour) }

	// Simulate 75 items in ascending (updatedAt, id) order across 2 pages (50 + 25).
	type item struct {
		id string
		ts time.Time
	}
	var items []item
	for i := 0; i < 75; i++ {
		items = append(items, item{
			id: string(rune('a'+i/26)) + string(rune('a'+i%26)),
			ts: t0.Add(time.Duration(i) * time.Second),
		})
	}

	// Page 1 (first 50 items)
	q1, st1 := eng.BeginPage(KeysetCursor{})
	if !q1.OrderByASC || q1.Until.IsZero() {
		t.Fatalf("expected ASC pinned snapshot query, got %+v", q1)
	}
	for _, it := range items[:50] {
		if err := st1.ObserveItem(it.ts, it.id); err != nil {
			t.Fatal(err)
		}
	}
	c1 := st1.CommitPage(true, "page-2")
	if c1.SnapshotAt.IsZero() || c1.PageToken != "page-2" || !c1.Watermark.Equal(items[49].ts) {
		t.Fatalf("unexpected page 1 cursor: %+v", c1)
	}

	// Page 2 (remaining 25 items) — snapshot stays pinned and watermark advances to item 74!
	q2, st2 := eng.BeginPage(c1)
	if !q2.Until.Equal(q1.Until) || q2.PageToken != "page-2" || !q2.Since.Equal(items[49].ts) {
		t.Fatalf("page 2 query drifted from pinned snapshot: %+v", q2)
	}
	for _, it := range items[50:] {
		if err := st2.ObserveItem(it.ts, it.id); err != nil {
			t.Fatal(err)
		}
	}
	c2 := st2.CommitPage(false, "")
	if !c2.SnapshotAt.IsZero() || !c2.Watermark.Equal(items[74].ts) {
		t.Fatalf("unexpected final cursor: %+v", c2)
	}

	// Next fresh cycle applies 5s lookback window.
	q3, _ := eng.BeginPage(c2)
	if !q3.Since.Equal(items[74].ts.Add(-5 * time.Second)) {
		t.Fatalf("expected 5s lookback, got %v", q3.Since)
	}

	// Round-trip encode/decode.
	dec, err := DecodeKeysetCursor(c2.Encode())
	if err != nil || !dec.Watermark.Equal(c2.Watermark) || dec.LastID != c2.LastID {
		t.Fatalf("DecodeKeysetCursor mismatch: %+v err=%v", dec, err)
	}
}

func TestAntiLoopGuard_SuppressesEchoesWithoutBlackholingHumanEdits(t *testing.T) {
	now := time.Date(2026, 12, 26, 0, 0, 0, 0, time.UTC)
	g := NewAntiLoopGuard(AntiLoopConfig{
		TTL: 2 * time.Minute,
		Now: func() time.Time { return now },
	})

	// Record outbound writeback with status-only change (no body originTag needed!).
	_, err := g.RecordOutbound(context.Background(), "issue-42", map[string]any{
		"title":  "Fix sync",
		"status": "in_progress",
		"labels": []string{"p0"},
	})
	if err != nil {
		t.Fatalf("RecordOutbound: %v", err)
	}

	// 1. Matching inbound webhook echo MUST be suppressed.
	if !g.ShouldSuppressInbound(context.Background(), "issue-42", map[string]any{
		"status": "in_progress",
		"labels": []string{"p0"},
		"title":  "Fix sync",
	}) {
		t.Fatal("expected exact outbound echo to be suppressed")
	}

	// 2. Subsequent human edit changing ANY writable field MUST NOT be suppressed (no permanent blackhole!).
	if g.ShouldSuppressInbound(context.Background(), "issue-42", map[string]any{
		"title":  "Fix sync",
		"status": "done",
		"labels": []string{"p0"},
	}) {
		t.Fatal("human edit must NEVER be suppressed by AntiLoopGuard")
	}

	// 3. After TTL expires, even identical snapshot is no longer suppressed.
	now = now.Add(3 * time.Minute)
	if g.ShouldSuppressInbound(context.Background(), "issue-42", map[string]any{
		"title":  "Fix sync",
		"status": "in_progress",
		"labels": []string{"p0"},
	}) {
		t.Fatal("expired echo fingerprint must not suppress")
	}
}

func TestWritebackGuard_ApprovalAndIdempotency(t *testing.T) {
	guard := NewWritebackGuard(WritebackGuardConfig{RequireApproval: true})
	var execCount int

	reqNoApproval := extsdk.WritebackRequest{
		RequestID:   "idem-1",
		ConnectorID: "c1",
		SpaceSlug:   "ops",
		Operation:   "update_issue",
		Payload:     map[string]any{"status": "done"},
	}
	if _, err := guard.Execute(context.Background(), reqNoApproval, func(_ context.Context, _ extsdk.WritebackRequest) (*extsdk.WritebackResponse, error) {
		execCount++
		return &extsdk.WritebackResponse{RequestID: "idem-1", Status: extsdk.WritebackStatusSucceeded}, nil
	}); err == nil {
		t.Fatal("expected missing approval_id to fail")
	}

	reqApproved := reqNoApproval
	reqApproved.ApprovalID = "appr-99"
	for i := 0; i < 3; i++ {
		resp, err := guard.Execute(context.Background(), reqApproved, func(_ context.Context, _ extsdk.WritebackRequest) (*extsdk.WritebackResponse, error) {
			execCount++
			return &extsdk.WritebackResponse{RequestID: "idem-1", Status: extsdk.WritebackStatusSucceeded, ExternalRef: "GH-100"}, nil
		})
		if err != nil || resp.Status != extsdk.WritebackStatusSucceeded || resp.ExternalRef != "GH-100" {
			t.Fatalf("attempt %d failed: %+v err=%v", i, resp, err)
		}
	}
	if execCount != 1 {
		t.Fatalf("expected idempotent execution count=1, got %d", execCount)
	}
}

func TestCASAttachmentUploader_StreamsWithUpstreamAuth(t *testing.T) {
	payload := []byte("confidential-report-pdf-bytes")
	sum := sha256.Sum256(payload)
	wantHash := hex.EncodeToString(sum[:])

	var upstreamAuth string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamAuth = r.Header.Get("Authorization")
		w.Header().Set("Content-Type", "application/pdf")
		_, _ = w.Write(payload)
	}))
	defer upstream.Close()

	stored := map[string][]byte{}
	casSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case http.MethodHead:
			if _, ok := stored[r.URL.Path]; ok {
				w.WriteHeader(http.StatusOK)
				return
			}
			w.WriteHeader(http.StatusNotFound)
		case http.MethodPut:
			b, _ := io.ReadAll(r.Body)
			stored[r.URL.Path] = b
			w.WriteHeader(http.StatusCreated)
		}
	}))
	defer casSrv.Close()

	casCli, err := wireclient.NewCASClient(wireclient.CASClientConfig{BaseURL: casSrv.URL, Token: "tok"})
	if err != nil {
		t.Fatal(err)
	}
	uploader := &CASAttachmentUploader{
		HTTPClient: upstream.Client(),
		CAS:        casCli,
	}
	att, err := uploader.UploadFromURL(
		context.Background(),
		"org1", "sales",
		upstream.URL+"/file.pdf", "file.pdf", "",
		"",
		map[string]string{"Authorization": "Bearer oauth2-upstream-tok"},
	)
	if err != nil {
		t.Fatalf("UploadFromURL failed: %v", err)
	}
	if upstreamAuth != "Bearer oauth2-upstream-tok" {
		t.Fatalf("expected upstream bearer auth, got %q", upstreamAuth)
	}
	if att.SHA256 != wantHash || att.URI != "fdb://sales/vfs/cas/"+wantHash || att.SizeBytes != int64(len(payload)) {
		t.Fatalf("unexpected attachment ref: %+v", att)
	}
}
