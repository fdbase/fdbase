package imcard

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestWebhookVerifier_OmittingDeliveryIDStillEnforcesReplayProtection_P3(t *testing.T) {
	now := time.Date(2026, 12, 25, 10, 0, 0, 0, time.UTC)
	v := NewWebhookVerifier(WithClock(func() time.Time { return now }))

	secret := "whsec_replay_test_secret"
	body := []byte(`{"action":"approve","id":"apv-1"}`)
	ts, sig := SignWebhookAt(secret, now, body)

	// First delivery without X-FDBase-Delivery-Id succeeds.
	req1 := httptest.NewRequest(http.MethodPost, "/im/hook", nil)
	req1.Header.Set(HeaderTimestamp, ts)
	req1.Header.Set(HeaderSignature, sig)
	if err := v.VerifyHTTPRequest(req1, secret, body); err != nil {
		t.Fatalf("first delivery without delivery_id should succeed, got %v", err)
	}

	// Replaying the exact same request without X-FDBase-Delivery-Id MUST be rejected with ErrDuplicateDelivery!
	req2 := httptest.NewRequest(http.MethodPost, "/im/hook", nil)
	req2.Header.Set(HeaderTimestamp, ts)
	req2.Header.Set(HeaderSignature, sig)
	if err := v.VerifyHTTPRequest(req2, secret, body); !errors.Is(err, ErrDuplicateDelivery) {
		t.Fatalf("SECURITY VIOLATION: replaying webhook with omitted X-FDBase-Delivery-Id expected ErrDuplicateDelivery, got %v", err)
	}
}
