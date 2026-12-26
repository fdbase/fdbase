package kb

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/fdbase/fdbase/server/internal/platform/drivers"
)

func TestW0B_SweepOrphanLocalCASBlobs_24hGrace_RetainsReferencedAndPluginNamespaces_PG(t *testing.T) {
	pool, orgID, userID := openTestPG(t)
	_, spaceSlug := createTempSpace(t, pool, orgID, userID, "w0bgc", nil)
	ctx := context.Background()

	blobRoot := t.TempDir()
	blobStore, err := drivers.NewLocalCASBlobStore(blobRoot)
	if err != nil {
		t.Fatalf("NewLocalCASBlobStore: %v", err)
	}
	defer blobStore.Close()

	now := time.Date(2026, 12, 26, 10, 0, 0, 0, time.UTC)
	vfs, err := NewVFSService(VFSConfig{
		DataDir:   t.TempDir(),
		Pool:      pool,
		BlobStore: blobStore,
		Now:       func() time.Time { return now },
	})
	if err != nil {
		t.Fatalf("NewVFSService: %v", err)
	}
	defer vfs.Close()

	// 1) Active referenced file + historical version (both older than 48h -> MUST be retained!).
	sfV1, err := vfs.WriteFile(ctx, spaceSlug, "docs/handbook.md", []byte("# v1 content"), "text/markdown", userID)
	if err != nil {
		t.Fatalf("WriteFile v1: %v", err)
	}
	sfV2, err := vfs.WriteFile(ctx, spaceSlug, "docs/handbook.md", []byte("# v2 content"), "text/markdown", userID)
	if err != nil {
		t.Fatalf("WriteFile v2: %v", err)
	}

	// 2) Unreferenced orphan blob older than 24h (48h old -> MUST be deleted!).
	oldOrphanKey := drivers.CASBlobKey(orgID, strings.Repeat("a", 64))
	if _, err := blobStore.Put(ctx, oldOrphanKey, bytes.NewReader([]byte("stale-orphan-payload")), 20, "application/octet-stream"); err != nil {
		t.Fatalf("Put oldOrphanKey: %v", err)
	}

	// 3) Unreferenced in-flight blob WITHIN 24h grace window (2h old -> MUST be retained!).
	recentOrphanKey := drivers.CASBlobKey(orgID, strings.Repeat("b", 64))
	if _, err := blobStore.Put(ctx, recentOrphanKey, bytes.NewReader([]byte("recent-inflight-upload")), 22, "application/octet-stream"); err != nil {
		t.Fatalf("Put recentOrphanKey: %v", err)
	}

	// 4) Plugin-isolated CAS blob older than 48h (`blobs/<org>/ext/<slug>/...` -> MUST be skipped by core VFS GC!).
	pluginKey, err := drivers.PluginCASBlobKey(orgID, "workspace-meetings", strings.Repeat("c", 64))
	if err != nil {
		t.Fatalf("PluginCASBlobKey: %v", err)
	}
	if _, err := blobStore.Put(ctx, pluginKey, bytes.NewReader([]byte("plugin-private-recording")), 24, "application/octet-stream"); err != nil {
		t.Fatalf("Put pluginKey: %v", err)
	}

	oldTime := now.Add(-48 * time.Hour)
	recentTime := now.Add(-2 * time.Hour)
	for _, k := range []string{sfV1.BlobKey, sfV2.BlobKey, oldOrphanKey, pluginKey} {
		if err := os.Chtimes(filepath.Join(blobRoot, filepath.FromSlash(k)), oldTime, oldTime); err != nil {
			t.Fatalf("Chtimes old %s: %v", k, err)
		}
	}
	if err := os.Chtimes(filepath.Join(blobRoot, filepath.FromSlash(recentOrphanKey)), recentTime, recentTime); err != nil {
		t.Fatalf("Chtimes recent: %v", err)
	}

	report, err := vfs.SweepOrphanLocalCASBlobs(ctx, blobRoot, 24*time.Hour)
	if err != nil {
		t.Fatalf("SweepOrphanLocalCASBlobs: %v", err)
	}
	if report.DeletedOrphanObjects != 1 || report.RetainedReferenced != 2 || report.SkippedWithinGrace != 1 || report.SkippedPluginScoped != 1 {
		t.Fatalf("unexpected BlobGCReport: %+v", report)
	}

	// Old orphan must be physically gone; v1, v2, recent in-flight, and plugin-scoped blobs MUST still exist!
	if _, err := blobStore.Stat(ctx, oldOrphanKey); !errors.Is(err, drivers.ErrBlobNotFound) {
		t.Fatalf("expected oldOrphanKey deleted, stat err=%v", err)
	}
	for _, keep := range []string{sfV1.BlobKey, sfV2.BlobKey, recentOrphanKey, pluginKey} {
		if _, err := blobStore.Stat(ctx, keep); err != nil {
			t.Fatalf("expected %s retained by GC, got stat err=%v", keep, err)
		}
	}
}

func TestW0B_WashL0Copy_NoRefineryJargon_AndReadFileBounded(t *testing.T) {
	pool, orgID, userID := openTestPG(t)
	_, spaceSlug := createTempSpace(t, pool, orgID, userID, "w0bwash", nil)
	ctx := context.Background()

	vfs, err := NewVFSService(VFSConfig{
		DataDir: t.TempDir(),
		Pool:    pool,
	})
	if err != nil {
		t.Fatalf("NewVFSService: %v", err)
	}
	defer vfs.Close()

	// Binary non-UTF8 payload with no printable 6-char ASCII run triggers fallback warning.
	rawBin := []byte{0x00, 0xff, 0xfe, 0x00, 0x81, 0x82}
	if _, err := vfs.WriteFile(ctx, spaceSlug, "scans/scan.pdf", rawBin, "application/pdf", userID); err != nil {
		t.Fatalf("WriteFile scan.pdf: %v", err)
	}

	prev, err := vfs.PreviewWash(ctx, spaceSlug, CallerIdentity{OrgID: orgID, UserID: userID}, ACLPermAdmin, WashPreviewInput{
		RelPath: "scans/scan.pdf",
	})
	if err != nil {
		t.Fatalf("PreviewWash: %v", err)
	}
	for _, w := range prev.Warnings {
		if strings.Contains(strings.ToLower(w), "refinery") {
			t.Fatalf("L0 VIOLATION: user-facing wash warning leaked internal 'Refinery' jargon: %q", w)
		}
	}

	// ReadFileBounded enforces hard stream byte cap via io.LimitReader.
	if _, err := vfs.WriteFile(ctx, spaceSlug, "docs/ten-bytes.txt", []byte("0123456789"), "text/plain", userID); err != nil {
		t.Fatalf("WriteFile ten-bytes.txt: %v", err)
	}
	if _, _, err := vfs.ReadFileBounded(ctx, spaceSlug, "docs/ten-bytes.txt", 5); !errors.Is(err, ErrTooLarge) {
		t.Fatalf("expected ErrTooLarge when file exceeds ReadFileBounded limit, got %v", err)
	}
}
