package imcard

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestHMAC_SignVerify_ReplayWindow_AndDedupe(t *testing.T) {
	baseNow := time.Date(2026, 12, 17, 10, 0, 0, 0, time.UTC)
	curNow := baseNow
	verifier := NewWebhookVerifier(
		WithClock(func() time.Time { return curNow }),
		WithReplayWindow(300*time.Second),
		WithDedupeTTL(10*time.Minute),
	)

	secret := "whsec_fdbase_test_secret_123456"
	body := []byte(`{"type":"card_action","callback_token":"apv:ok:abc123456789"}`)

	// 1. Valid signature at exact time.
	tsHeader, sigHeader := SignWebhookAt(secret, baseNow, body)
	if !strings.HasPrefix(sigHeader, SignaturePrefix) {
		t.Fatalf("expected sha256= prefix, got %q", sigHeader)
	}
	if err := verifier.Verify(secret, tsHeader, sigHeader, "dlv-001", body); err != nil {
		t.Fatalf("expected valid webhook to pass, got %v", err)
	}

	// 2. Duplicate delivery_id must be rejected by in-memory idempotency dedupe table.
	if err := verifier.Verify(secret, tsHeader, sigHeader, "dlv-001", body); !errors.Is(err, ErrDuplicateDelivery) {
		t.Fatalf("expected ErrDuplicateDelivery, got %v", err)
	}

	// 3. Within ±300s boundary (+299s and -299s) must pass with fresh delivery IDs.
	tsPast := strconv.FormatInt(baseNow.Add(-299*time.Second).Unix(), 10)
	if err := verifier.Verify(secret, tsPast, SignWebhook(secret, tsPast, body), "dlv-002", body); err != nil {
		t.Fatalf("expected -299s timestamp to pass, got %v", err)
	}
	tsFuture := strconv.FormatInt(baseNow.Add(299*time.Second).Unix(), 10)
	if err := verifier.Verify(secret, tsFuture, SignWebhook(secret, tsFuture, body), "dlv-003", body); err != nil {
		t.Fatalf("expected +299s timestamp to pass, got %v", err)
	}

	// 4. Outside ±300s replay window (-301s and +301s) must be rejected.
	tsTooOld := strconv.FormatInt(baseNow.Add(-301*time.Second).Unix(), 10)
	if err := verifier.Verify(secret, tsTooOld, SignWebhook(secret, tsTooOld, body), "dlv-004", body); !errors.Is(err, ErrTimestampOutOfWindow) {
		t.Fatalf("expected ErrTimestampOutOfWindow for -301s, got %v", err)
	}
	tsTooFuture := strconv.FormatInt(baseNow.Add(301*time.Second).Unix(), 10)
	if err := verifier.Verify(secret, tsTooFuture, SignWebhook(secret, tsTooFuture, body), "dlv-005", body); !errors.Is(err, ErrTimestampOutOfWindow) {
		t.Fatalf("expected ErrTimestampOutOfWindow for +301s, got %v", err)
	}

	// 5. Tampered body or wrong secret must fail AND must NOT poison delivery_id in dedupe table.
	if err := verifier.Verify(secret, tsHeader, "sha256="+strings.Repeat("0", 64), "dlv-006", body); !errors.Is(err, ErrInvalidSignature) {
		t.Fatalf("expected ErrInvalidSignature, got %v", err)
	}
	if err := verifier.Verify(secret, tsHeader, sigHeader, "dlv-006", body); err != nil {
		t.Fatalf("expected unpoisoned dlv-006 to succeed with valid signature, got %v", err)
	}

	// 6. Verify package-level VerifyWebhook convenience wrapper works with real clock.
	nowTS, nowSig := SignWebhookAt(secret, time.Now().UTC(), body)
	if err := VerifyWebhook(secret, nowTS, nowSig, "pkg-dlv-"+nowTS, body); err != nil {
		t.Fatalf("VerifyWebhook failed: %v", err)
	}
}

func TestHMACVerifierHTTPRequestAndEviction(t *testing.T) {
	now := time.Unix(1700000000, 0).UTC()
	curTime := now
	v := NewWebhookVerifier(
		WithReplayWindow(300*time.Second),
		WithDedupeTTL(10*time.Second), // smaller than 2*window -> clamped to 600s
		WithClock(func() time.Time { return curTime }),
		nil,
	)
	if v.dedupeTTL != 600*time.Second {
		t.Fatalf("expected dedupeTTL clamped to 600s, got %v", v.dedupeTTL)
	}

	// SignWebhookAt with zero time
	ts0, sig0 := SignWebhookAt("sec", time.Time{}, []byte("hi"))
	if ts0 == "" || !strings.HasPrefix(sig0, SignaturePrefix) {
		t.Fatalf("SignWebhookAt zero time failed: ts=%q sig=%q", ts0, sig0)
	}

	// VerifyHTTPRequest nil & valid & duplicate
	if err := v.VerifyHTTPRequest(nil, "sec", []byte("body")); !errors.Is(err, ErrMissingTimestamp) {
		t.Fatalf("expected ErrMissingTimestamp for nil request, got %v", err)
	}
	ts, sig := SignWebhookAt("sec", now, []byte("payload"))
	req := httptest.NewRequest(http.MethodPost, "/hook", nil)
	req.Header.Set(HeaderTimestamp, ts)
	req.Header.Set(HeaderSignature, sig)
	req.Header.Set(HeaderDeliveryID, "deliv-1")
	if err := v.VerifyHTTPRequest(req, "sec", []byte("payload")); err != nil {
		t.Fatalf("VerifyHTTPRequest valid failed: %v", err)
	}
	if err := v.VerifyHTTPRequest(req, "sec", []byte("payload")); !errors.Is(err, ErrDuplicateDelivery) {
		t.Fatalf("expected ErrDuplicateDelivery, got %v", err)
	}

	// Error mapping checks
	if err := v.Verify("", ts, sig, "", []byte("payload")); !errors.Is(err, ErrEmptySecret) {
		t.Fatalf("expected ErrEmptySecret, got %v", err)
	}
	if err := v.Verify("sec", "", sig, "", []byte("payload")); !errors.Is(err, ErrMissingTimestamp) {
		t.Fatalf("expected ErrMissingTimestamp, got %v", err)
	}
	if err := v.Verify("sec", "not-a-ts", sig, "", []byte("payload")); !errors.Is(err, ErrInvalidTimestamp) {
		t.Fatalf("expected ErrInvalidTimestamp, got %v", err)
	}
	if err := v.Verify("sec", "100", sig, "", []byte("payload")); !errors.Is(err, ErrTimestampOutOfWindow) {
		t.Fatalf("expected ErrTimestampOutOfWindow, got %v", err)
	}
	if err := v.Verify("sec", ts, "", "", []byte("payload")); !errors.Is(err, ErrMissingSignature) {
		t.Fatalf("expected ErrMissingSignature, got %v", err)
	}
	if err := v.Verify("sec", ts, "sha256=deadbeef", "", []byte("payload")); !errors.Is(err, ErrInvalidSignature) {
		t.Fatalf("expected ErrInvalidSignature, got %v", err)
	}

	// claimDelivery eviction: expired cleanup + hard-cap oldest eviction
	v.maxEntries = 2
	if err := v.claimDelivery("d2", now.Add(time.Second)); err != nil {
		t.Fatalf("claim d2: %v", err)
	}
	// At capacity (2): inserting d3 when none expired evicts oldest (deliv-1)
	if err := v.claimDelivery("d3", now.Add(2*time.Second)); err != nil {
		t.Fatalf("claim d3: %v", err)
	}
	// Advance past TTL so entries expire; re-claiming d3 and adding d4 cleans expired entries
	later := now.Add(700 * time.Second)
	if err := v.claimDelivery("d3", later); err != nil {
		t.Fatalf("re-claim expired d3: %v", err)
	}
	if err := v.claimDelivery("d4", later.Add(time.Second)); err != nil {
		t.Fatalf("claim d4 after expiry sweep: %v", err)
	}
	// Nil verifier now() fallback
	var nilV *WebhookVerifier
	if nilV.now().IsZero() {
		t.Fatal("nil WebhookVerifier.now() should return non-zero time")
	}
}
