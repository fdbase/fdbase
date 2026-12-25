package kb

import (
	"context"
	"net/http"
	"sync/atomic"
	"testing"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	modkb "github.com/fdbase/fdbase/server/internal/modules/kb"
	"github.com/fdbase/fdbase/server/internal/testkernel"
)

type countingRefineryTrigger struct {
	refineCalls atomic.Int32
	queueCalls  atomic.Int32
}

func (c *countingRefineryTrigger) TriggerRefine(_ context.Context, _, _ string, _ bool) (*contracts.RefineryTriggerResult, error) {
	c.refineCalls.Add(1)
	return &contracts.RefineryTriggerResult{RefineryStatus: "indexed", ChunksIndexed: 1}, nil
}

func (c *countingRefineryTrigger) MarkFileQueued(_ context.Context, _, _, _ string) error {
	c.queueCalls.Add(1)
	return nil
}

func TestKBVFS_MeetingsPrefixSkipsRefineryTrigger(t *testing.T) {
	h := &Handler{}
	k := testkernel.NewTestKernel(t, testkernel.WithExtraRegistrars(h))
	ctx := context.Background()

	if err := modkb.Migrate(ctx, k.Pool); err != nil {
		t.Fatalf("kb.Migrate: %v", err)
	}
	vfs, err := modkb.NewVFSService(modkb.VFSConfig{
		DataDir:   k.DataDir,
		Pool:      k.Pool,
		EventBus:  k.EventBus,
		BlobStore: k.BlobStore,
		DiskStatFn: func(p string) (modkb.DiskWatermark, error) {
			return modkb.DiskWatermark{Path: p, TotalBytes: 1000, UsedBytes: 200, AvailBytes: 800, UsedPercent: 20.0}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewVFSService: %v", err)
	}
	t.Cleanup(func() { _ = vfs.Close() })

	trig := &countingRefineryTrigger{}
	h.Auth = k.Auth
	h.Store = k.Store
	h.KBVFS = vfs
	h.SetRefineryTrigger(trig)

	sp := k.CreateSpace(t, "meetings-skip-refinery", "Meetings Skip Refinery")

	// 1. Write under `.meetings/` MUST NOT trigger RefineryTrigger.
	resp, raw := k.AuthRequest(t, k.Owner, http.MethodPut, "/api/v1/spaces/"+sp.Slug+"/file", map[string]any{
		"path":    ".meetings/session-1/audio/chunk.ogg",
		"content": "audio-bytes",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("PUT .meetings file failed: %d %s", resp.StatusCode, raw)
	}
	if trig.refineCalls.Load() != 0 || trig.queueCalls.Load() != 0 {
		t.Fatalf("expected .meetings/ write to skip RefineryTrigger, got refine=%d queue=%d", trig.refineCalls.Load(), trig.queueCalls.Load())
	}

	// 2. Normal KB document write MUST still trigger RefineryTrigger.
	resp, raw = k.AuthRequest(t, k.Owner, http.MethodPut, "/api/v1/spaces/"+sp.Slug+"/file", map[string]any{
		"path":    "docs/handbook.md",
		"content": "# Handbook",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("PUT normal doc failed: %d %s", resp.StatusCode, raw)
	}
	if trig.refineCalls.Load() != 1 {
		t.Fatalf("expected normal doc write to invoke RefineryTrigger once, got %d", trig.refineCalls.Load())
	}
}
