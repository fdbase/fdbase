package webhooks

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/platform/crypto"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
)

func TestMatchesEventFilterAndSystemUpdateList(t *testing.T) {
	for _, ev := range SystemUpdateEventTypes {
		if !IsSystemUpdateEvent(ev) {
			t.Fatalf("expected %q to be a system update event", ev)
		}
		if !MatchesEventFilter([]string{"system.update.*"}, ev) {
			t.Fatalf("expected system.update.* to match %q", ev)
		}
		if !MatchesEventFilter([]string{"*"}, ev) {
			t.Fatalf("expected * to match %q", ev)
		}
		if !MatchesEventFilter([]string{ev}, ev) {
			t.Fatalf("expected exact match for %q", ev)
		}
	}
	if IsSystemUpdateEvent("channel.inbound.received") {
		t.Fatalf("did not expect non-update event to match IsSystemUpdateEvent")
	}
	if MatchesEventFilter([]string{"system.update.available"}, EventSystemUpdateRolledBack) {
		t.Fatalf("exact filter should not match unrelated event")
	}
}

func TestDispatchEventToTargets_HMACAndDeliveryID(t *testing.T) {
	secret := "whsec_test_system_update_secret_123456"
	var (
		mu         sync.Mutex
		gotEvent   string
		gotDlvID   string
		gotTS      string
		gotSig     string
		gotBody    []byte
		deliveries int
	)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		mu.Lock()
		deliveries++
		gotEvent = r.Header.Get("X-FDBase-Event")
		gotDlvID = r.Header.Get("X-FDBase-Delivery-ID")
		gotTS = r.Header.Get("X-FDBase-Timestamp")
		gotSig = r.Header.Get("X-FDBase-Signature")
		gotBody = body
		mu.Unlock()
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	svc := NewService(Config{
		AllowLoopback: true,
		HTTPClient:    srv.Client(),
	})

	targets := []DirectWebhookTarget{
		{
			OrgID:         "org-1",
			EndpointID:    "ep-match",
			URL:           srv.URL + "/hook",
			Events:        []string{"system.update.*"},
			SigningSecret: secret,
			Enabled:       true,
		},
		{
			OrgID:         "org-1",
			EndpointID:    "ep-disabled",
			URL:           srv.URL + "/disabled",
			Events:        []string{"*"},
			SigningSecret: secret,
			Enabled:       false,
		},
		{
			OrgID:         "org-1",
			EndpointID:    "ep-unrelated",
			URL:           srv.URL + "/other",
			Events:        []string{"approval.decided"},
			SigningSecret: secret,
			Enabled:       true,
		},
	}

	bus := drivers.NewMemoryEventBus()
	defer bus.Close()

	// Subscribe via EventBus and dispatch to in-memory targets on event receipt.
	sub, err := bus.Subscribe("system.update.*", func(ctx context.Context, evt drivers.Event) {
		if !IsSystemUpdateEvent(evt.Type) {
			return
		}
		_, _ = svc.DispatchEventToTargets(ctx, targets, evt)
	})
	if err != nil {
		t.Fatal(err)
	}
	defer sub.Unsubscribe()

	// Also verify SubscribeSystemUpdateEvents registers cleanly without panicking when pool is nil.
	sysSub, err := svc.SubscribeSystemUpdateEvents(bus)
	if err != nil {
		t.Fatalf("SubscribeSystemUpdateEvents failed: %v", err)
	}
	defer sysSub.Unsubscribe()

	data, _ := json.Marshal(map[string]any{
		"current_version": "0.3.0",
		"latest_version":  "0.5.0",
		"cve":             "CVE-2026-12345",
	})
	if err := bus.Publish(context.Background(), drivers.Event{
		Type:   EventSystemUpdateSecurityAdvisory,
		Source: "fdbase/core/ops/updater",
		Data:   data,
	}); err != nil {
		t.Fatalf("bus.Publish failed: %v", err)
	}

	mu.Lock()
	defer mu.Unlock()
	if deliveries != 1 {
		t.Fatalf("expected exactly 1 matching delivery, got %d", deliveries)
	}
	if gotEvent != EventSystemUpdateSecurityAdvisory {
		t.Fatalf("unexpected X-FDBase-Event: %q", gotEvent)
	}
	if gotDlvID == "" {
		t.Fatalf("expected non-empty X-FDBase-Delivery-ID header")
	}
	if err := crypto.VerifyWebhookHMAC(secret, gotTS, gotSig, gotBody, "v1=", false, time.Now().UTC(), 5*time.Minute); err != nil {
		t.Fatalf("HMAC-SHA256 verification failed: %v", err)
	}
}
