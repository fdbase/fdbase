package kb

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"

	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
)

func TestTreeOperationsLocalFallbackAndCycleDefense(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	bus := drivers.NewMemoryEventBus()
	defer bus.Close()

	var movedEvents atomic.Int32
	var lastMoved EntryMovedEventPayload
	sub, err := bus.Subscribe(EventVFSEntryMoved, func(_ context.Context, evt drivers.Event) {
		_ = json.Unmarshal(evt.Data, &lastMoved)
		movedEvents.Add(1)
	})
	if err != nil {
		t.Fatalf("subscribe vfs.entry.moved: %v", err)
	}
	defer sub.Unsubscribe()

	pool, orgID, userID := openTestPG(t)
	_, slug := createTempSpace(t, pool, orgID, userID, "tree-local", nil)

	vfs, err := NewVFSService(VFSConfig{
		DataDir:  dataDir,
		Pool:     pool,
		EventBus: bus,
		DiskStatFn: func(p string) (DiskWatermark, error) {
			return DiskWatermark{Path: p, TotalBytes: 100 << 30, AvailBytes: 80 << 30, UsedBytes: 20 << 30, UsedPercent: 20}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewVFSService: %v", err)
	}
	defer vfs.Close()
	if _, err := vfs.CreateFolder(ctx, slug, "projects/alpha"); err != nil {
		t.Fatalf("CreateFolder: %v", err)
	}
	if _, err := vfs.CreateFolder(ctx, slug, "skills"); err != nil {
		t.Fatalf("CreateFolder skills: %v", err)
	}
	if _, err := vfs.WriteFile(ctx, slug, "MEMORY.md", []byte("# Memory\n"), "text/markdown", ""); err != nil {
		t.Fatalf("WriteFile MEMORY.md: %v", err)
	}
	if _, err := vfs.WriteFile(ctx, slug, "projects/alpha/plan.md", []byte("# Plan\n"), "text/markdown", ""); err != nil {
		t.Fatalf("WriteFile plan.md: %v", err)
	}

	listing, err := vfs.ListTreeChildren(ctx, slug, "", true)
	if err != nil {
		t.Fatalf("ListTreeChildren root: %v", err)
	}
	if len(listing.Entries) != 3 {
		t.Fatalf("expected 3 root entries (projects, skills, MEMORY.md), got %+v", listing.Entries)
	}
	if len(listing.Pinned) != 2 {
		t.Fatalf("expected 2 auto-pinned entries (skills, MEMORY.md), got %+v", listing.Pinned)
	}

	// Cycle detection: moving "projects" into "projects/alpha/sub" MUST fail with ErrInvalidPath.
	if _, err := vfs.MoveEntry(ctx, slug, "projects", "projects/alpha/sub", ""); !errors.Is(err, ErrInvalidPath) {
		t.Fatalf("expected ErrInvalidPath for folder cycle move, got %v", err)
	}

	// Valid folder move emits vfs.entry.moved!
	mvRes, err := vfs.MoveEntry(ctx, slug, "projects/alpha", "projects/beta", "user-1")
	if err != nil || !mvRes.Moved || mvRes.Kind != "folder" {
		t.Fatalf("MoveEntry folder failed: res=%+v err=%v", mvRes, err)
	}
	if movedEvents.Load() != 1 || lastMoved.FromPath != "projects/alpha" || lastMoved.ToPath != "projects/beta" {
		t.Fatalf("expected vfs.entry.moved event, got count=%d payload=%+v", movedEvents.Load(), lastMoved)
	}

	// Batch tree load returns multiple directories at once.
	batch, err := vfs.ListTreeBatch(ctx, slug, []string{"", "projects/beta"}, true)
	if err != nil {
		t.Fatalf("ListTreeBatch: %v", err)
	}
	if len(batch.ChildrenByPath["projects/beta"]) != 1 || batch.ChildrenByPath["projects/beta"][0].Name != "plan.md" {
		t.Fatalf("unexpected batch children for projects/beta: %+v", batch.ChildrenByPath["projects/beta"])
	}

	// Folder soft-delete moves directory to .trash/<batchID>/tree instead of hard-deleting.
	delRes, err := vfs.SoftDeleteEntry(ctx, slug, "projects/beta", "user-1")
	if err != nil || delRes.TrashBatchID == "" || delRes.Kind != "folder" {
		t.Fatalf("SoftDeleteEntry folder failed: res=%+v err=%v", delRes, err)
	}
	trashTree := filepath.Join(dataDir, "spaces", slug, ".trash", delRes.TrashBatchID, "tree", "plan.md")
	if _, err := os.Stat(trashTree); err != nil {
		t.Fatalf("expected soft-deleted folder preserved at %s: %v", trashTree, err)
	}
}
