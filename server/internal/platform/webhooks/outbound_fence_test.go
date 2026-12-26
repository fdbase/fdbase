package webhooks

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
)

func TestDispatchAndRecord_BlockedByRestoreOutboundFence(t *testing.T) {
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		hits.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	var paused atomic.Bool
	paused.Store(true)

	svc := NewService(Config{
		AllowPrivateWebhooks: true,
		AllowLoopback:        true,
		HTTPClient:           srv.Client(),
	})
	svc.SetOutboundPauseChecker(func(context.Context) (bool, string) {
		if paused.Load() {
			return true, "pause_outbound_on_restore"
		}
		return false, ""
	})

	_, err := svc.dispatchAndRecord(context.Background(), RecordDeliveryInput{
		OrgID:     "00000000-0000-0000-0000-000000000001",
		TargetURL: srv.URL,
		EventType: "test.event",
	}, []byte(`{"ok":true}`))
	if !errors.Is(err, ErrOutboundPaused) {
		t.Fatalf("expected ErrOutboundPaused when restore fence is active, got %v", err)
	}
	if hits.Load() != 0 {
		t.Fatalf("expected 0 HTTP requests while fenced, got %d", hits.Load())
	}

	// Clearing the fence should allow the outbound HTTP request to proceed (until RecordDelivery sees nil pool).
	paused.Store(false)
	_, err = svc.dispatchAndRecord(context.Background(), RecordDeliveryInput{
		OrgID:     "00000000-0000-0000-0000-000000000001",
		TargetURL: srv.URL,
		EventType: "test.event",
	}, []byte(`{"ok":true}`))
	if errors.Is(err, ErrOutboundPaused) {
		t.Fatalf("expected outbound delivery to be unblocked after fence cleared, got %v", err)
	}
	if hits.Load() != 1 {
		t.Fatalf("expected 1 HTTP request after fence cleared, got %d", hits.Load())
	}
}
