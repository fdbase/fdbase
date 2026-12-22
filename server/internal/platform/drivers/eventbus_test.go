package drivers

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"testing"
)

func TestMemoryEventBusCloudEventsAndWildcards(t *testing.T) {
	bus := NewMemoryEventBus()
	defer bus.Close()

	var mu sync.Mutex
	var gotAll []Event
	var gotVFS []Event

	subAll, err := bus.Subscribe("*", func(_ context.Context, evt Event) {
		mu.Lock()
		gotAll = append(gotAll, evt)
		mu.Unlock()
	})
	if err != nil {
		t.Fatalf("Subscribe *: %v", err)
	}
	defer subAll.Unsubscribe()

	subVFS, err := bus.Subscribe("vfs.*", func(_ context.Context, evt Event) {
		mu.Lock()
		gotVFS = append(gotVFS, evt)
		mu.Unlock()
	})
	if err != nil {
		t.Fatalf("Subscribe vfs.*: %v", err)
	}

	// Panic inside one subscriber must not break delivery to others.
	_, err = bus.Subscribe("vfs.*", func(_ context.Context, _ Event) {
		panic("boom")
	})
	if err != nil {
		t.Fatalf("Subscribe panic handler: %v", err)
	}

	ctx := context.Background()
	err = bus.Publish(ctx, Event{
		Type:       "vfs.file.upserted",
		Source:     "fdbased/spaces",
		OrgID:      "org-1",
		SpaceID:    "space-1",
		SubjectURI: "fdb://sales/vfs/file/123",
		Data:       json.RawMessage(`{"sha256":"abc"}`),
	})
	if err != nil {
		t.Fatalf("Publish vfs event: %v", err)
	}
	err = bus.Publish(ctx, Event{
		Type:   "approval.decided",
		Source: "fdbased/approvals",
	})
	if err != nil {
		t.Fatalf("Publish approval event: %v", err)
	}

	subVFS.Unsubscribe()
	err = bus.Publish(ctx, Event{
		Type:   "vfs.file.deleted",
		Source: "fdbased/spaces",
	})
	if err != nil {
		t.Fatalf("Publish after unsubscribe: %v", err)
	}

	mu.Lock()
	defer mu.Unlock()
	if len(gotAll) != 3 {
		t.Fatalf("expected 3 events on '*', got %d", len(gotAll))
	}
	if len(gotVFS) != 1 {
		t.Fatalf("expected 1 event on 'vfs.*' before unsubscribe, got %d", len(gotVFS))
	}
	first := gotVFS[0]
	if first.SpecVersion != CloudEventsSpecVersion || first.ID == "" || first.Time.IsZero() {
		t.Fatalf("CloudEvents defaults not populated: %+v", first)
	}
	if first.OrgID != "org-1" || first.SpaceID != "space-1" || first.SubjectURI != "fdb://sales/vfs/file/123" {
		t.Fatalf("CloudEvents fields lost: %+v", first)
	}
}

type fakePGNotifier struct {
	mu       sync.Mutex
	channels []string
	payloads []string
}

func (f *fakePGNotifier) Notify(_ context.Context, channel, payload string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.channels = append(f.channels, channel)
	f.payloads = append(f.payloads, payload)
	return nil
}

func TestPGControlEventBusPayloadLimitAndStreamGuard(t *testing.T) {
	notifier := &fakePGNotifier{}
	bus, err := newPGControlEventBusWithNotifier(notifier, "fdbase_control_events")
	if err != nil {
		t.Fatalf("newPGControlEventBusWithNotifier: %v", err)
	}
	defer bus.Close()

	ctx := context.Background()

	// 1. Valid low-frequency control signal succeeds
	err = bus.Publish(ctx, Event{
		Type:       "auth.revoked",
		Source:     "fdbased/auth",
		OrgID:      "org-1",
		SubjectURI: "fdb://org/auth/user/u-42",
		Data:       json.RawMessage(`{"reason":"disabled"}`),
	})
	if err != nil {
		t.Fatalf("Publish control signal: %v", err)
	}
	if len(notifier.payloads) != 1 {
		t.Fatalf("expected 1 NOTIFY call, got %d", len(notifier.payloads))
	}
	if len(notifier.payloads[0]) > MaxPGNotifyPayloadBytes {
		t.Fatalf("payload unexpectedly exceeded limit: %d", len(notifier.payloads[0]))
	}

	// Verify DispatchRawPayload delivers to local subscribers cleanly
	var received Event
	_, err = bus.Subscribe("auth.*", func(_ context.Context, evt Event) {
		received = evt
	})
	if err != nil {
		t.Fatalf("Subscribe: %v", err)
	}
	if err := bus.DispatchRawPayload(ctx, notifier.payloads[0]); err != nil {
		t.Fatalf("DispatchRawPayload: %v", err)
	}
	if received.Type != "auth.revoked" || received.OrgID != "org-1" {
		t.Fatalf("unexpected dispatched event: %+v", received)
	}

	// 2. Oversized payload (> 7500 bytes) MUST be rejected before touching PG
	hugeData, _ := json.Marshal(map[string]string{"blob": strings.Repeat("x", 7600)})
	err = bus.Publish(ctx, Event{
		Type:   "table.updated",
		Source: "fdbased/tables",
		Data:   hugeData,
	})
	if !errors.Is(err, ErrPayloadTooLarge) {
		t.Fatalf("expected ErrPayloadTooLarge for >7500B payload, got %v", err)
	}

	// 3. High-frequency LLM token streams MUST be rejected on PG LISTEN/NOTIFY
	for _, streamType := range []string{"llm.token", "llm.token.delta", "sse.token.chunk", "stream.delta", "message.delta"} {
		err = bus.Publish(ctx, Event{
			Type:   streamType,
			Source: "fdbased/gateway",
			Data:   json.RawMessage(`{"delta":"hi"}`),
		})
		if !errors.Is(err, ErrHighFreqStreamBlocked) {
			t.Fatalf("expected ErrHighFreqStreamBlocked for %q, got %v", streamType, err)
		}
	}

	// 4. Invalid channel name rejected
	if _, err := newPGControlEventBusWithNotifier(notifier, "bad;DROP TABLE users"); !errors.Is(err, ErrInvalidChannelName) {
		t.Fatalf("expected ErrInvalidChannelName, got %v", err)
	}
}
