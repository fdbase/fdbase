package crypto

import (
	"errors"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestWebhookHMACSignAndVerify(t *testing.T) {
	now := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	ts := strconv.FormatInt(now.Unix(), 10)
	body := []byte(`{"event":"approval.decided","id":"apv-1"}`)
	secret := "whsec_test_secret_123456"

	sigV1 := SignWebhookHMAC(secret, ts, body, "v1=")
	if !strings.HasPrefix(sigV1, "v1=") {
		t.Fatalf("expected v1= prefix, got %q", sigV1)
	}
	if err := VerifyWebhookHMAC(secret, ts, sigV1, body, "v1=", true, now, 300*time.Second); err != nil {
		t.Fatalf("verify valid v1 signature failed: %v", err)
	}

	// Bare hex allowed when allowBareHex=true, rejected when false.
	bare := strings.TrimPrefix(sigV1, "v1=")
	if err := VerifyWebhookHMAC(secret, ts, bare, body, "v1=", true, now, 300*time.Second); err != nil {
		t.Fatalf("expected bare hex allowed when allowBareHex=true: %v", err)
	}
	if err := VerifyWebhookHMAC(secret, ts, bare, body, "v1=", false, now, 300*time.Second); !errors.Is(err, ErrWebhookInvalidSignature) {
		t.Fatalf("expected ErrWebhookInvalidSignature when allowBareHex=false, got %v", err)
	}

	// Replay window check.
	staleTS := strconv.FormatInt(now.Add(-301*time.Second).Unix(), 10)
	staleSig := SignWebhookHMAC(secret, staleTS, body, "sha256=")
	if err := VerifyWebhookHMAC(secret, staleTS, staleSig, body, "sha256=", false, now, 300*time.Second); !errors.Is(err, ErrWebhookTimestampSkew) {
		t.Fatalf("expected ErrWebhookTimestampSkew, got %v", err)
	}

	// Tampered body check.
	if err := VerifyWebhookHMAC(secret, ts, sigV1, []byte(`{"tampered":true}`), "v1=", true, now, 300*time.Second); !errors.Is(err, ErrWebhookInvalidSignature) {
		t.Fatalf("expected ErrWebhookInvalidSignature for tampered body, got %v", err)
	}
}
