package crypto

import (
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"
)

var (
	// ErrWebhookEmptySecret indicates the HMAC signing secret is empty.
	ErrWebhookEmptySecret = errors.New("crypto: webhook secret must not be empty")
	// ErrWebhookMissingTimestamp indicates the webhook timestamp header is missing.
	ErrWebhookMissingTimestamp = errors.New("crypto: missing webhook timestamp header")
	// ErrWebhookInvalidTimestamp indicates the webhook timestamp header is not a valid Unix second integer.
	ErrWebhookInvalidTimestamp = errors.New("crypto: invalid webhook timestamp header")
	// ErrWebhookTimestampSkew indicates the webhook timestamp falls outside the allowed replay window.
	ErrWebhookTimestampSkew = errors.New("crypto: webhook timestamp outside allowed replay window")
	// ErrWebhookMissingSignature indicates the webhook signature header is missing.
	ErrWebhookMissingSignature = errors.New("crypto: missing webhook signature header")
	// ErrWebhookInvalidSignature indicates the webhook HMAC-SHA256 signature did not match.
	ErrWebhookInvalidSignature = errors.New("crypto: invalid webhook HMAC-SHA256 signature")
)

// SignWebhookHMAC computes the canonical HMAC-SHA256 signature "<prefix><hex>" over
// "<trimmed-timestamp>.<body>" using secret.
func SignWebhookHMAC(secret, timestamp string, body []byte, prefix string) string {
	mac := hmac.New(sha256.New, []byte(secret))
	_, _ = mac.Write([]byte(strings.TrimSpace(timestamp)))
	_, _ = mac.Write([]byte("."))
	_, _ = mac.Write(body)
	return prefix + hex.EncodeToString(mac.Sum(nil))
}

// VerifyWebhookHMAC validates timestamp replay window and constant-time HMAC-SHA256 signature
// over "<timestamp>.<body>". When allowBareHex is true and prefix is non-empty, callers omitting
// prefix (sending raw 64-char hex) are also accepted.
func VerifyWebhookHMAC(
	secret, timestampHeader, sigHeader string,
	body []byte,
	prefix string,
	allowBareHex bool,
	now time.Time,
	replayWindow time.Duration,
) error {
	if strings.TrimSpace(secret) == "" {
		return ErrWebhookEmptySecret
	}

	tsRaw := strings.TrimSpace(timestampHeader)
	if tsRaw == "" {
		return ErrWebhookMissingTimestamp
	}
	unixSec, err := strconv.ParseInt(tsRaw, 10, 64)
	if err != nil {
		return fmt.Errorf("%w: %v", ErrWebhookInvalidTimestamp, err)
	}

	if now.IsZero() {
		now = time.Now().UTC()
	}
	if replayWindow > 0 {
		delta := now.UTC().Sub(time.Unix(unixSec, 0).UTC())
		if delta < 0 {
			delta = -delta
		}
		if delta > replayWindow {
			return fmt.Errorf("%w: skew=%s max=%s", ErrWebhookTimestampSkew, delta.Round(time.Second), replayWindow)
		}
	}

	sigTrim := strings.TrimSpace(sigHeader)
	if sigTrim == "" {
		return ErrWebhookMissingSignature
	}

	var gotHex string
	switch {
	case prefix == "":
		gotHex = sigTrim
	case strings.HasPrefix(sigTrim, prefix):
		gotHex = strings.TrimPrefix(sigTrim, prefix)
	case allowBareHex:
		gotHex = sigTrim
	default:
		return ErrWebhookInvalidSignature
	}

	gotMAC, err := hex.DecodeString(gotHex)
	if err != nil || len(gotMAC) != sha256.Size {
		return ErrWebhookInvalidSignature
	}

	mac := hmac.New(sha256.New, []byte(secret))
	_, _ = mac.Write([]byte(tsRaw))
	_, _ = mac.Write([]byte("."))
	_, _ = mac.Write(body)
	expectedMAC := mac.Sum(nil)

	if subtle.ConstantTimeCompare(expectedMAC, gotMAC) != 1 {
		return ErrWebhookInvalidSignature
	}
	return nil
}
