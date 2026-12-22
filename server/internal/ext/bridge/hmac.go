package bridge

import (
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	// Standard FDBase Channel Plugin Protocol v1.0 Mode B Webhook headers.
	HeaderTimestamp  = "X-FDBase-Timestamp"
	HeaderSignature  = "X-FDBase-Signature"
	HeaderDeliveryID = "X-FDBase-Delivery-Id"

	// SignaturePrefix is the mandatory prefix for HMAC-SHA256 webhook signatures.
	SignaturePrefix = "sha256="

	// DefaultReplayWindow enforces the strict ±300s replay-protection window.
	DefaultReplayWindow = 300 * time.Second

	// DefaultDedupeTTL retains seen delivery IDs beyond the replay window to stop redelivery.
	DefaultDedupeTTL = 10 * time.Minute

	defaultMaxDedupeEntries = 10000
)

var (
	ErrEmptySecret          = errors.New("bridge: webhook secret must not be empty")
	ErrMissingTimestamp     = errors.New("bridge: missing X-FDBase-Timestamp header")
	ErrInvalidTimestamp     = errors.New("bridge: invalid X-FDBase-Timestamp header")
	ErrTimestampOutOfWindow = errors.New("bridge: webhook timestamp outside allowed ±300s replay window")
	ErrMissingSignature     = errors.New("bridge: missing X-FDBase-Signature header")
	ErrInvalidSignature     = errors.New("bridge: invalid webhook HMAC-SHA256 signature")
	ErrDuplicateDelivery    = errors.New("bridge: duplicate webhook delivery_id")
)

// SignWebhook computes the canonical FDBase Channel Protocol v1.0 HMAC-SHA256 signature
// header ("sha256=<hex>") over "<timestamp>.<body>" using secret.
// timestamp should be Unix seconds as a decimal string (e.g. strconv.FormatInt(t.Unix(), 10)).
func SignWebhook(secret, timestamp string, body []byte) string {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(strings.TrimSpace(timestamp)))
	mac.Write([]byte("."))
	mac.Write(body)
	return SignaturePrefix + hex.EncodeToString(mac.Sum(nil))
}

// SignWebhookAt is a convenience helper that formats ts as Unix seconds and returns both
// the X-FDBase-Timestamp and X-FDBase-Signature header values.
func SignWebhookAt(secret string, ts time.Time, body []byte) (timestampHeader, sigHeader string) {
	if ts.IsZero() {
		ts = time.Now().UTC()
	}
	timestampHeader = strconv.FormatInt(ts.UTC().Unix(), 10)
	sigHeader = SignWebhook(secret, timestampHeader, body)
	return timestampHeader, sigHeader
}

// WebhookVerifierOption configures a WebhookVerifier instance.
type WebhookVerifierOption func(*WebhookVerifier)

// WithReplayWindow sets the allowed absolute clock skew / replay window (default ±300s).
func WithReplayWindow(d time.Duration) WebhookVerifierOption {
	return func(v *WebhookVerifier) {
		if d > 0 {
			v.window = d
		}
	}
}

// WithDedupeTTL sets how long seen delivery IDs remain in the in-memory idempotency cache.
func WithDedupeTTL(d time.Duration) WebhookVerifierOption {
	return func(v *WebhookVerifier) {
		if d > 0 {
			v.dedupeTTL = d
		}
	}
}

// WithClock overrides the current time function (intended for deterministic unit tests).
func WithClock(nowFn func() time.Time) WebhookVerifierOption {
	return func(v *WebhookVerifier) {
		if nowFn != nil {
			v.nowFn = nowFn
		}
	}
}

// WebhookVerifier validates FDBase Mode B bidirectional webhooks with ±300s replay protection,
// constant-time sha256=<hex> HMAC comparison, and in-memory delivery_id idempotency deduplication.
type WebhookVerifier struct {
	window     time.Duration
	dedupeTTL  time.Duration
	maxEntries int
	nowFn      func() time.Time

	mu   sync.Mutex
	seen map[string]time.Time
}

// NewWebhookVerifier constructs an isolated WebhookVerifier with its own deduplication table.
func NewWebhookVerifier(opts ...WebhookVerifierOption) *WebhookVerifier {
	v := &WebhookVerifier{
		window:     DefaultReplayWindow,
		dedupeTTL:  DefaultDedupeTTL,
		maxEntries: defaultMaxDedupeEntries,
		nowFn:      func() time.Time { return time.Now().UTC() },
		seen:       make(map[string]time.Time),
	}
	for _, opt := range opts {
		if opt != nil {
			opt(v)
		}
	}
	if v.dedupeTTL < v.window*2 {
		v.dedupeTTL = v.window * 2
	}
	return v
}

// Verify validates a Mode B webhook delivery:
//  1. Enforces non-empty secret, timestamp header, and signature header.
//  2. Enforces |now - timestamp| <= window (default ±300s).
//  3. Performs constant-time comparison against "sha256=<hex>" HMAC-SHA256.
//  4. Deduplicates non-empty deliveryID via an in-memory TTL table (only recorded after auth succeeds).
func (v *WebhookVerifier) Verify(secret, timestampHeader, sigHeader, deliveryID string, body []byte) error {
	if strings.TrimSpace(secret) == "" {
		return ErrEmptySecret
	}

	tsRaw := strings.TrimSpace(timestampHeader)
	if tsRaw == "" {
		return ErrMissingTimestamp
	}
	unixSec, err := strconv.ParseInt(tsRaw, 10, 64)
	if err != nil {
		return fmt.Errorf("%w: %v", ErrInvalidTimestamp, err)
	}

	now := v.now()
	ts := time.Unix(unixSec, 0).UTC()
	delta := now.Sub(ts)
	if delta < 0 {
		delta = -delta
	}
	if delta > v.window {
		return fmt.Errorf("%w: skew=%s max=%s", ErrTimestampOutOfWindow, delta.Round(time.Second), v.window)
	}

	sigTrim := strings.TrimSpace(sigHeader)
	if sigTrim == "" {
		return ErrMissingSignature
	}
	if !strings.HasPrefix(sigTrim, SignaturePrefix) {
		return ErrInvalidSignature
	}
	gotHex := strings.TrimPrefix(sigTrim, SignaturePrefix)
	gotMAC, err := hex.DecodeString(gotHex)
	if err != nil || len(gotMAC) != sha256.Size {
		return ErrInvalidSignature
	}

	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(tsRaw))
	mac.Write([]byte("."))
	mac.Write(body)
	expectedMAC := mac.Sum(nil)

	if subtle.ConstantTimeCompare(expectedMAC, gotMAC) != 1 {
		return ErrInvalidSignature
	}

	deliveryKey := strings.TrimSpace(deliveryID)
	if deliveryKey != "" {
		if err := v.claimDelivery(deliveryKey, now); err != nil {
			return err
		}
	}

	return nil
}

// VerifyHTTPRequest extracts X-FDBase-Timestamp, X-FDBase-Signature, and X-FDBase-Delivery-Id
// from an incoming HTTP request and verifies it against secret and body.
func (v *WebhookVerifier) VerifyHTTPRequest(r *http.Request, secret string, body []byte) error {
	if r == nil {
		return ErrMissingTimestamp
	}
	return v.Verify(
		secret,
		r.Header.Get(HeaderTimestamp),
		r.Header.Get(HeaderSignature),
		r.Header.Get(HeaderDeliveryID),
		body,
	)
}

func (v *WebhookVerifier) now() time.Time {
	if v != nil && v.nowFn != nil {
		return v.nowFn().UTC()
	}
	return time.Now().UTC()
}

func (v *WebhookVerifier) claimDelivery(deliveryID string, now time.Time) error {
	v.mu.Lock()
	defer v.mu.Unlock()

	if exp, exists := v.seen[deliveryID]; exists {
		if now.Before(exp) {
			return fmt.Errorf("%w: %s", ErrDuplicateDelivery, deliveryID)
		}
		delete(v.seen, deliveryID)
	}

	// Evict expired entries when the table grows to bound memory usage.
	if len(v.seen) >= v.maxEntries {
		for k, exp := range v.seen {
			if !now.Before(exp) {
				delete(v.seen, k)
			}
		}
		// Hard cap fallback: trim oldest entries if still at capacity under flood.
		if len(v.seen) >= v.maxEntries {
			var oldestKey string
			var oldestExp time.Time
			for k, exp := range v.seen {
				if oldestKey == "" || exp.Before(oldestExp) {
					oldestKey = k
					oldestExp = exp
				}
			}
			if oldestKey != "" {
				delete(v.seen, oldestKey)
			}
		}
	}

	v.seen[deliveryID] = now.Add(v.dedupeTTL)
	return nil
}

var defaultWebhookVerifier = NewWebhookVerifier()

// VerifyWebhook validates an incoming FDBase Channel Protocol v1.0 webhook using the
// process-default verifier (±300s replay window, constant-time HMAC-SHA256, in-memory dedupe).
func VerifyWebhook(secret, timestampHeader, sigHeader, deliveryID string, body []byte) error {
	return defaultWebhookVerifier.Verify(secret, timestampHeader, sigHeader, deliveryID, body)
}
