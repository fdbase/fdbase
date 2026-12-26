package kb

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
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

func TestW0B_SweepOrphanLocalCASBlobs_NilBlobStore_LocalMode_PG(t *testing.T) {
	pool, orgID, userID := openTestPG(t)
	_, spaceSlug := createTempSpace(t, pool, orgID, userID, "w0bgclocal", nil)
	ctx := context.Background()

	dataDir := t.TempDir()
	blobRoot := filepath.Join(dataDir, "blobs")

	// Seed local CAS files using a separate LocalCASBlobStore, simulating files persisted
	// under <DataDir>/blobs while VFSService runs in default local mode (BlobStore == nil).
	seedStore, err := drivers.NewLocalCASBlobStore(blobRoot)
	if err != nil {
		t.Fatalf("NewLocalCASBlobStore: %v", err)
	}

	now := time.Date(2026, 12, 26, 10, 0, 0, 0, time.UTC)
	vfs, err := NewVFSService(VFSConfig{
		DataDir:   dataDir,
		Pool:      pool,
		BlobStore: nil, // default FDBASE_STORAGE_BACKEND=local
		Now:       func() time.Time { return now },
	})
	if err != nil {
		seedStore.Close()
		t.Fatalf("NewVFSService: %v", err)
	}
	defer vfs.Close()

	sf, err := vfs.WriteFile(ctx, spaceSlug, "docs/live.md", []byte("# live local doc"), "text/markdown", userID)
	if err != nil {
		seedStore.Close()
		t.Fatalf("WriteFile: %v", err)
	}
	refKey := drivers.CASBlobKey(orgID, strings.Repeat("1", 64))
	if _, err := seedStore.Put(ctx, refKey, bytes.NewReader([]byte("referenced-cas-blob")), 19, "application/octet-stream"); err != nil {
		seedStore.Close()
		t.Fatalf("Put refKey: %v", err)
	}
	if _, err := pool.Exec(ctx, `UPDATE space_files SET blob_key = $1 WHERE id = $2::uuid`, refKey, sf.ID); err != nil {
		seedStore.Close()
		t.Fatalf("update space_files.blob_key: %v", err)
	}

	oldOrphanKey := drivers.CASBlobKey(orgID, strings.Repeat("2", 64))
	if _, err := seedStore.Put(ctx, oldOrphanKey, bytes.NewReader([]byte("expired-local-orphan")), 20, "application/octet-stream"); err != nil {
		seedStore.Close()
		t.Fatalf("Put oldOrphanKey: %v", err)
	}

	recentOrphanKey := drivers.CASBlobKey(orgID, strings.Repeat("3", 64))
	if _, err := seedStore.Put(ctx, recentOrphanKey, bytes.NewReader([]byte("within-grace-orphan")), 19, "application/octet-stream"); err != nil {
		seedStore.Close()
		t.Fatalf("Put recentOrphanKey: %v", err)
	}

	pluginKey, err := drivers.PluginCASBlobKey(orgID, "meetings", strings.Repeat("4", 64))
	if err != nil {
		seedStore.Close()
		t.Fatalf("PluginCASBlobKey: %v", err)
	}
	if _, err := seedStore.Put(ctx, pluginKey, bytes.NewReader([]byte("plugin-scoped-blob")), 18, "application/octet-stream"); err != nil {
		seedStore.Close()
		t.Fatalf("Put pluginKey: %v", err)
	}
	seedStore.Close()

	oldTime := now.Add(-48 * time.Hour)
	recentTime := now.Add(-3 * time.Hour)
	for _, k := range []string{refKey, oldOrphanKey, pluginKey} {
		if err := os.Chtimes(filepath.Join(blobRoot, filepath.FromSlash(k)), oldTime, oldTime); err != nil {
			t.Fatalf("Chtimes old %s: %v", k, err)
		}
	}
	if err := os.Chtimes(filepath.Join(blobRoot, filepath.FromSlash(recentOrphanKey)), recentTime, recentTime); err != nil {
		t.Fatalf("Chtimes recent: %v", err)
	}

	report, err := vfs.SweepOrphanLocalCASBlobs(ctx, blobRoot, 24*time.Hour)
	if err != nil {
		t.Fatalf("SweepOrphanLocalCASBlobs (nil blobStore): %v", err)
	}
	if report.DeletedOrphanObjects != 1 || report.RetainedReferenced != 1 || report.SkippedWithinGrace != 1 || report.SkippedPluginScoped != 1 {
		t.Fatalf("unexpected local nil-blobStore BlobGCReport: %+v", report)
	}

	if _, err := os.Stat(filepath.Join(blobRoot, filepath.FromSlash(oldOrphanKey))); !os.IsNotExist(err) {
		t.Fatalf("expected oldOrphanKey physically deleted in local mode, stat err=%v", err)
	}
	for _, keep := range []string{refKey, recentOrphanKey, pluginKey} {
		if _, err := os.Stat(filepath.Join(blobRoot, filepath.FromSlash(keep))); err != nil {
			t.Fatalf("expected %s retained in local mode, stat err=%v", keep, err)
		}
	}
}

func TestW0B_SweepOrphanBlobs_S3Backend_PaginatedListAndDelete_PG(t *testing.T) {
	pool, orgID, userID := openTestPG(t)
	_, spaceSlug := createTempSpace(t, pool, orgID, userID, "w0bgcs3", nil)
	ctx := context.Background()

	now := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
	oldTS := now.Add(-48 * time.Hour).Format(time.RFC3339)
	recentTS := now.Add(-2 * time.Hour).Format(time.RFC3339)

	const storePrefix = "tenant-s3/"
	refKey := drivers.CASBlobKey(orgID, strings.Repeat("5", 64))
	orphanPage1Key := drivers.CASBlobKey(orgID, strings.Repeat("6", 64))
	orphanPage2Key := drivers.CASBlobKey(orgID, strings.Repeat("7", 64))
	recentKey := drivers.CASBlobKey(orgID, strings.Repeat("8", 64))
	pluginKey, err := drivers.PluginCASBlobKey(orgID, "ext-audio", strings.Repeat("9", 64))
	if err != nil {
		t.Fatalf("PluginCASBlobKey: %v", err)
	}

	var (
		listCalls   int
		deletedKeys []string
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet && r.URL.Query().Get("list-type") == "2" {
			listCalls++
			token := r.URL.Query().Get("continuation-token")
			w.Header().Set("Content-Type", "application/xml")
			if token == "" {
				fmt.Fprintf(w, `<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <Name>test-bucket</Name>
  <Prefix>%sblobs/</Prefix>
  <IsTruncated>true</IsTruncated>
  <NextContinuationToken>page-2-token</NextContinuationToken>
  <Contents>
    <Key>%s%s</Key>
    <LastModified>%s</LastModified>
    <ETag>"etag-ref"</ETag>
    <Size>111</Size>
  </Contents>
  <Contents>
    <Key>%s%s</Key>
    <LastModified>%s</LastModified>
    <ETag>"etag-orphan-1"</ETag>
    <Size>222</Size>
  </Contents>
</ListBucketResult>`, storePrefix, storePrefix, refKey, oldTS, storePrefix, orphanPage1Key, oldTS)
				return
			}
			if token == "page-2-token" {
				fmt.Fprintf(w, `<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <Name>test-bucket</Name>
  <Prefix>%sblobs/</Prefix>
  <IsTruncated>false</IsTruncated>
  <Contents>
    <Key>%s%s</Key>
    <LastModified>%s</LastModified>
    <ETag>"etag-orphan-2"</ETag>
    <Size>333</Size>
  </Contents>
  <Contents>
    <Key>%s%s</Key>
    <LastModified>%s</LastModified>
    <ETag>"etag-recent"</ETag>
    <Size>444</Size>
  </Contents>
  <Contents>
    <Key>%s%s</Key>
    <LastModified>%s</LastModified>
    <ETag>"etag-plugin"</ETag>
    <Size>555</Size>
  </Contents>
</ListBucketResult>`, storePrefix, storePrefix, orphanPage2Key, oldTS, storePrefix, recentKey, recentTS, storePrefix, pluginKey, oldTS)
				return
			}
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		if r.Method == http.MethodDelete {
			deletedKeys = append(deletedKeys, strings.TrimPrefix(r.URL.Path, "/test-bucket/"))
			w.WriteHeader(http.StatusNoContent)
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer srv.Close()

	s3Store, err := drivers.NewS3BlobStore(drivers.S3BlobStoreConfig{
		Endpoint:        srv.URL,
		Region:          "us-east-1",
		Bucket:          "test-bucket",
		Prefix:          "tenant-s3",
		AccessKeyID:     "test-ak",
		SecretAccessKey: "test-sk",
		UsePathStyle:    true,
		AllowLoopback:   true,
		HTTPClient:      srv.Client(),
	})
	if err != nil {
		t.Fatalf("NewS3BlobStore: %v", err)
	}

	// Verify compile-time & runtime BlobObjectLister satisfaction on S3BlobStore.
	if _, ok := any(s3Store).(BlobObjectLister); !ok {
		t.Fatalf("expected *drivers.S3BlobStore to satisfy kb.BlobObjectLister")
	}

	vfs, err := NewVFSService(VFSConfig{
		DataDir:   t.TempDir(),
		Pool:      pool,
		BlobStore: s3Store,
		Now:       func() time.Time { return now },
	})
	if err != nil {
		t.Fatalf("NewVFSService: %v", err)
	}
	defer vfs.Close()

	// Insert a referenced space_files row pointing at refKey.
	var spaceID string
	if err := pool.QueryRow(ctx, `SELECT id::text FROM spaces WHERE slug = $1`, spaceSlug).Scan(&spaceID); err != nil {
		t.Fatalf("lookup spaceID: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO space_files (space_id, rel_path, mime_type, size_bytes, sha256, blob_key)
		VALUES ($1::uuid, 'docs/s3-ref.md', 'text/markdown', 111, $2, $3)
	`, spaceID, strings.Repeat("5", 64), refKey); err != nil {
		t.Fatalf("insert space_files refKey: %v", err)
	}

	report, err := vfs.SweepOrphanBlobs(ctx, 24*time.Hour)
	if err != nil {
		t.Fatalf("SweepOrphanBlobs (S3): %v", err)
	}
	if listCalls != 2 {
		t.Fatalf("expected 2 paginated ListObjectsV2 calls, got %d", listCalls)
	}
	if report.ScannedObjects != 5 || report.DeletedOrphanObjects != 2 || report.RetainedReferenced != 1 || report.SkippedWithinGrace != 1 || report.SkippedPluginScoped != 1 {
		t.Fatalf("unexpected S3 BlobGCReport: %+v", report)
	}
	if report.ReclaimedBytes != 222+333 {
		t.Fatalf("expected ReclaimedBytes=555, got %d", report.ReclaimedBytes)
	}
	wantDeleted := []string{storePrefix + orphanPage1Key, storePrefix + orphanPage2Key}
	if len(deletedKeys) != 2 || deletedKeys[0] != wantDeleted[0] || deletedKeys[1] != wantDeleted[1] {
		t.Fatalf("unexpected S3 deleted keys: got %v, want %v", deletedKeys, wantDeleted)
	}
}

func TestW0B_SweepOrphanLocalCASBlobs_NilBlobStore_DoesNotShortCircuit_NoPG(t *testing.T) {
	ctx := context.Background()
	vfs, err := NewVFSService(VFSConfig{
		DataDir:   t.TempDir(),
		Pool:      nil,
		BlobStore: nil, // default local mode
	})
	if err != nil {
		t.Fatalf("NewVFSService: %v", err)
	}
	defer vfs.Close()

	// Previously SweepOrphanLocalCASBlobs returned (BlobGCReport{}, nil) early when s.blobStore == nil.
	// Now it proceeds to the fail-closed DB pool guard (and in PG mode opens LocalCASBlobStore on demand).
	if _, err := vfs.SweepOrphanLocalCASBlobs(ctx, filepath.Join(t.TempDir(), "blobs"), 24*time.Hour); err == nil || !strings.Contains(err.Error(), "database pool is required") {
		t.Fatalf("expected fail-closed database pool error when blobStore==nil & pool==nil, got %v", err)
	}
}
