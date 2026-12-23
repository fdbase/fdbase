package ha

import (
	"bytes"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"
	"time"
)

func TestOptimizedReplayHeapAndReadBodyEdgeCases(t *testing.T) {
	base := time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC)
	c := &clusterReplayCache{}

	// Insert out-of-order TTLs so heap pushMin and popMin exercise both siftUp and siftDown (left & right children).
	ttls := []time.Duration{
		50 * time.Second,
		10 * time.Second,
		40 * time.Second,
		20 * time.Second,
		30 * time.Second,
		5 * time.Second,
		15 * time.Second,
		25 * time.Second,
		35 * time.Second,
	}
	for i, d := range ttls {
		if !c.checkAndRecord("k-"+strconv.Itoa(i), base, d) {
			t.Fatalf("insert k-%d failed", i)
		}
	}
	// Advance past 30s -> should evict 5, 10, 15, 20, 25, 30 (6 entries), leaving 35, 40, 50 (3 entries).
	if !c.checkAndRecord("after-31s", base.Add(31*time.Second), time.Minute) {
		t.Fatalf("insert after-31s failed")
	}
	if len(c.entries) != 4 {
		t.Fatalf("expected 4 active entries after heap eviction, got %d", len(c.entries))
	}
	// Advance past all remaining entries.
	if !c.checkAndRecord("after-60s", base.Add(60*time.Second), time.Minute) {
		t.Fatalf("insert after-60s failed")
	}
	if len(c.entries) != 2 { // after-31s (exp 91s) + after-60s (exp 120s)
		t.Fatalf("expected 2 active entries, got %d", len(c.entries))
	}

	// readAndRestoreBody when body exceeds declared ContentLength.
	body := bytes.Repeat([]byte("x"), 200)
	req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:8080/test", bytes.NewReader(body))
	req.ContentLength = 50 // smaller than actual body
	raw, ok := readAndRestoreBody(req)
	if !ok || len(raw) != 200 {
		t.Fatalf("expected full 200 bytes read when body exceeds ContentLength, got ok=%v len=%d", ok, len(raw))
	}
	restored, _ := io.ReadAll(req.Body)
	if len(restored) != 200 {
		t.Fatalf("expected restored body len 200, got %d", len(restored))
	}

	// VerifyRequest rejects invalid hex in BodySHA256.
	reqBadHex := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8080/test", nil)
	SignRequest(reqBadHex, "node-a", "secret", base)
	reqBadHex.Header.Set(HeaderClusterBodySHA256, "zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz")
	if _, ok := VerifyRequest(reqBadHex, "secret", base, DefaultSignatureMaxSkew); ok {
		t.Fatalf("expected invalid hex body hash to fail VerifyRequest")
	}
}
