package extsdk

import (
	"strings"
	"testing"
)

func TestCollabContracts(t *testing.T) {
	if !IsValidCollabRole(CollabRoleEditor) || !IsValidCollabRole(CollabRoleViewer) {
		t.Fatal("expected editor and viewer to be valid collab roles")
	}
	if IsValidCollabRole("") || IsValidCollabRole("admin") || IsValidCollabRole("write") {
		t.Fatal("unexpected valid collab role")
	}
	if CollabMaxFrameBytes != 2<<20 {
		t.Fatalf("expected 2 MiB max frame bytes, got %d", CollabMaxFrameBytes)
	}
	if CollabDefaultRevalidateInterval <= 0 || CollabDefaultRevalidateInterval > CollabMaxRevalidateInterval {
		t.Fatalf("invalid revalidate interval: %v", CollabDefaultRevalidateInterval)
	}

	r1 := ComputeCollabRoomID("org-1", "space-1", "dir/file.bin", "ext-canvas")
	r2 := ComputeCollabRoomID("org-1", "space-1", "/dir/./file.bin", "EXT-CANVAS")
	if r1 != r2 {
		t.Fatalf("expected deterministic normalized room IDs to match: %q vs %q", r1, r2)
	}
	if !strings.HasPrefix(r1, "room_") || len(r1) != len("room_")+32 {
		t.Fatalf("unexpected room ID format: %q", r1)
	}
	rOtherSpace := ComputeCollabRoomID("org-1", "space-2", "dir/file.bin", "ext-canvas")
	rOtherPlugin := ComputeCollabRoomID("org-1", "space-1", "dir/file.bin", "ext-other")
	if r1 == rOtherSpace || r1 == rOtherPlugin {
		t.Fatalf("expected distinct room IDs across space/plugin boundaries: %q, %q, %q", r1, rOtherSpace, rOtherPlugin)
	}
}
