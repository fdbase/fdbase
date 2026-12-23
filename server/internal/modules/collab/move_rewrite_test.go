package collab

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
)

func TestRewriteMovedFDBURI(t *testing.T) {
	cases := []struct {
		name      string
		uri       string
		spaceSlug string
		fromPath  string
		toPath    string
		kind      string
		wantURI   string
		wantHit   bool
	}{
		{
			name:      "exact file rename preserves anchor",
			uri:       "fdb://eng/vfs/file/docs/old.md#L12",
			spaceSlug: "eng",
			fromPath:  "docs/old.md",
			toPath:    "archive/new.md",
			kind:      "file",
			wantURI:   "fdb://eng/vfs/file/archive/new.md#L12",
			wantHit:   true,
		},
		{
			name:      "folder move rewrites descendant file paths",
			uri:       "fdb://eng/vfs/file/docs/2025/spec.pdf#page=3",
			spaceSlug: "eng",
			fromPath:  "docs/2025",
			toPath:    "archive/2025",
			kind:      "folder",
			wantURI:   "fdb://eng/vfs/file/archive/2025/spec.pdf#page=3",
			wantHit:   true,
		},
		{
			name:      "folder move does not rewrite sibling with shared prefix",
			uri:       "fdb://eng/vfs/file/docs/2025-extra/spec.pdf",
			spaceSlug: "eng",
			fromPath:  "docs/2025",
			toPath:    "archive/2025",
			kind:      "folder",
			wantURI:   "fdb://eng/vfs/file/docs/2025-extra/spec.pdf",
			wantHit:   false,
		},
		{
			name:      "uuid based uri untouched",
			uri:       "fdb://eng/vfs/file/550e8400-e29b-41d4-a716-446655440000",
			spaceSlug: "eng",
			fromPath:  "docs/old.md",
			toPath:    "docs/new.md",
			kind:      "file",
			wantURI:   "fdb://eng/vfs/file/550e8400-e29b-41d4-a716-446655440000",
			wantHit:   false,
		},
		{
			name:      "different space untouched",
			uri:       "fdb://sales/vfs/file/docs/old.md",
			spaceSlug: "eng",
			fromPath:  "docs/old.md",
			toPath:    "docs/new.md",
			kind:      "file",
			wantURI:   "fdb://sales/vfs/file/docs/old.md",
			wantHit:   false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, hit := RewriteMovedFDBURI(tc.uri, tc.spaceSlug, tc.fromPath, tc.toPath, tc.kind)
			if hit != tc.wantHit || got != tc.wantURI {
				t.Fatalf("RewriteMovedFDBURI(%q) = (%q, %v), want (%q, %v)", tc.uri, got, hit, tc.wantURI, tc.wantHit)
			}
		})
	}
}

func TestCollabModuleSubscribesToVFSEntryMoved(t *testing.T) {
	bus := drivers.NewMemoryEventBus()
	defer bus.Close()

	mod := NewModule(nil, bus)
	if err := mod.Start(context.Background()); err != nil {
		t.Fatalf("Start: %v", err)
	}
	manifest := mod.Manifest()
	found := false
	for _, sub := range manifest.Events.Subscribes {
		if sub == "vfs.entry.moved" {
			found = true
			break
		}
	}
	if !found {
		t.Fatalf("expected vfs.entry.moved in manifest.Events.Subscribes, got %v", manifest.Events.Subscribes)
	}

	// Publishing an event when pool=nil must succeed cleanly without panicking.
	payload, _ := json.Marshal(map[string]any{
		"space_id":   "550e8400-e29b-41d4-a716-446655440000",
		"space_slug": "eng",
		"from_path":  "a.md",
		"to_path":    "b.md",
		"kind":       "file",
	})
	if err := bus.Publish(context.Background(), drivers.Event{
		Type:   "vfs.entry.moved",
		Source: "/core/kb/vfs",
		Data:   payload,
	}); err != nil {
		t.Fatalf("Publish vfs.entry.moved: %v", err)
	}
	if err := mod.Stop(context.Background()); err != nil {
		t.Fatalf("Stop: %v", err)
	}
}
