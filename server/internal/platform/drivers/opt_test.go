package drivers

import (
	"context"
	"strings"
	"testing"
)

func TestOptimizedDriversEdgeCases(t *testing.T) {
	// CASBlobKey: non-ASCII orgID, uppercase digest, short digest, long orgID > 256 bytes.
	if got := CASBlobKey("组织/A", "ABCDEF"); got != "blobs/___A/ab/abcdef" {
		t.Fatalf("CASBlobKey non-ASCII = %q", got)
	}
	if got := CASBlobKey("", "A"); got != "blobs/global/a" {
		t.Fatalf("CASBlobKey short digest = %q", got)
	}
	longOrg := strings.Repeat("a", 260)
	if got := CASBlobKey(longOrg, "1234"); got != "blobs/"+longOrg+"/12/1234" {
		t.Fatalf("CASBlobKey long org mismatch: len=%d", len(got))
	}

	// sanitizeRelPath with backslashes and empty/root.
	if got, err := sanitizeRelPath(`a\b\c.txt`, false); err != nil || got != "a/b/c.txt" {
		t.Fatalf("sanitizeRelPath backslash = (%q, %v)", got, err)
	}
	if got, err := sanitizeRelPath(".", true); err != nil || got != "." {
		t.Fatalf("sanitizeRelPath root = (%q, %v)", got, err)
	}
	if _, err := sanitizeRelPath("a/../b", false); err == nil {
		t.Fatalf("expected parent traversal error")
	}

	// MemoryEventBus: publish with 0 subscribers, subscribe then unsubscribe all.
	bus := NewMemoryEventBus()
	defer bus.Close()
	if err := bus.Publish(context.Background(), Event{Type: "space.created", Source: "/spaces"}); err != nil {
		t.Fatalf("publish with 0 subs failed: %v", err)
	}
	sub, err := bus.Subscribe("space.*", func(context.Context, Event) {})
	if err != nil {
		t.Fatal(err)
	}
	sub.Unsubscribe()
	if err := bus.Publish(context.Background(), Event{Type: "space.created", Source: "/spaces"}); err != nil {
		t.Fatalf("publish after unsubscribe all failed: %v", err)
	}
}
