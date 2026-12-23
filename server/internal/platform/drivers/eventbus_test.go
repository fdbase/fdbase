package drivers

import (
	"context"
	"encoding/json"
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
