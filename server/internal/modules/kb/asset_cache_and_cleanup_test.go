package kb

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestAssetCache_LRUEvictionAndRevisionBusting(t *testing.T) {
	now := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	clock := func() time.Time { return now }

	cache, err := NewAssetCache(filepath.Join(t.TempDir(), "cache", "assets"), 64, clock)
	if err != nil {
		t.Fatalf("NewAssetCache: %v", err)
	}
	defer cache.Close()

	keyA := cache.CacheKey("store-1", "bucket/a.txt", "rev-1")
	keyARev2 := cache.CacheKey("store-1", "bucket/a.txt", "rev-2")
	if keyA == keyARev2 {
		t.Fatalf("expected different cache keys for different external revisions")
	}
	keyB := cache.CacheKey("store-1", "bucket/b.txt", "rev-1")
	keyC := cache.CacheKey("store-1", "bucket/c.txt", "rev-1")

	dataA := bytes.Repeat([]byte("A"), 30)
	dataB := bytes.Repeat([]byte("B"), 30)
	dataC := bytes.Repeat([]byte("C"), 30)

	if stored, evicted, err := cache.Put(keyA, dataA); err != nil || !stored || evicted != 0 {
		t.Fatalf("Put A failed: stored=%v evicted=%d err=%v", stored, evicted, err)
	}

	now = now.Add(1 * time.Second)
	if stored, evicted, err := cache.Put(keyB, dataB); err != nil || !stored || evicted != 0 {
		t.Fatalf("Put B failed: stored=%v evicted=%d err=%v", stored, evicted, err)
	}

	// Touch A via Get so B becomes the least-recently-used entry.
	now = now.Add(1 * time.Second)
	gotA, ok, err := cache.Get(keyA)
	if err != nil || !ok || !bytes.Equal(gotA, dataA) {
		t.Fatalf("Get A failed: ok=%v err=%v", ok, err)
	}

	// Inserting C (30B) pushes total to 90B > 64B, evicting B while preserving A and C.
	now = now.Add(1 * time.Second)
	stored, evicted, err := cache.Put(keyC, dataC)
	if err != nil || !stored || evicted != 1 {
		t.Fatalf("Put C expected 1 eviction, got stored=%v evicted=%d err=%v", stored, evicted, err)
	}

	if _, ok, err := cache.Get(keyB); err != nil || ok {
		t.Fatalf("expected B to be evicted, got ok=%v err=%v", ok, err)
	}
	if gotA2, ok, err := cache.Get(keyA); err != nil || !ok || !bytes.Equal(gotA2, dataA) {
		t.Fatalf("expected A to remain cached, got ok=%v err=%v", ok, err)
	}
	if f, info, ok, err := cache.Open(keyC); err != nil || !ok || info.Size() != 30 {
		t.Fatalf("expected Open(C) hit with size 30, got ok=%v err=%v", ok, err)
	} else {
		raw, _ := io.ReadAll(f)
		_ = f.Close()
		if !bytes.Equal(raw, dataC) {
			t.Fatalf("Open(C) content mismatch")
		}
	}

	// Oversized payload (> maxBytes) must not thrash existing hot cache.
	oversized := bytes.Repeat([]byte("X"), 100)
	if stored, evicted, err := cache.Put(cache.CacheKey("store-1", "huge.bin", "rev-1"), oversized); err != nil || stored || evicted != 0 {
		t.Fatalf("expected oversized Put skipped cleanly, got stored=%v evicted=%d err=%v", stored, evicted, err)
	}
	stats, err := cache.Stats()
	if err != nil || stats.Entries != 2 || stats.TotalBytes != 60 {
		t.Fatalf("unexpected cache stats: %+v err=%v", stats, err)
	}

	// PutStream streams into cache without full-file buffering and evicts in O(1).
	now = now.Add(1 * time.Second)
	keyD := cache.CacheKey("store-1", "bucket/d.txt", "rev-1")
	dataD := bytes.Repeat([]byte("D"), 30)
	stored, evicted, written, err := cache.PutStream(keyD, bytes.NewReader(dataD), int64(len(dataD)))
	if err != nil || !stored || evicted != 1 || written != 30 {
		t.Fatalf("PutStream D failed: stored=%v evicted=%d written=%d err=%v", stored, evicted, written, err)
	}
	// Oversized PutStream aborts cleanly without thrashing existing entries.
	stored, evicted, _, err = cache.PutStream(cache.CacheKey("store-1", "huge-stream.bin", "rev-1"), bytes.NewReader(bytes.Repeat([]byte("Z"), 100)), -1)
	if err != nil || stored || evicted != 0 {
		t.Fatalf("expected oversized PutStream skipped cleanly: stored=%v evicted=%d err=%v", stored, evicted, err)
	}

	// Reopening AssetCache on the same directory populates O(1) index once from disk.
	cacheDir := cache.dir
	if err := cache.Close(); err != nil {
		t.Fatalf("cache.Close: %v", err)
	}
	reopened, err := NewAssetCache(cacheDir, 64, clock)
	if err != nil {
		t.Fatalf("reopen NewAssetCache: %v", err)
	}
	defer reopened.Close()
	rStats, err := reopened.Stats()
	if err != nil || rStats.Entries != 2 || rStats.TotalBytes != 60 {
		t.Fatalf("reopened stats = %+v err=%v, want entries=2 total=60", rStats, err)
	}
	if err := reopened.Delete(keyD); err != nil {
		t.Fatalf("Delete D: %v", err)
	}
	rStats2, err := reopened.Stats()
	if err != nil || rStats2.Entries != 1 || rStats2.TotalBytes != 30 {
		t.Fatalf("stats after Delete = %+v err=%v, want entries=1 total=30", rStats2, err)
	}
}

func BenchmarkAssetCache_Put_O1LRU_1000Files(b *testing.B) {
	dir := b.TempDir()
	// Cap at 1000 * 4KB so every Put after pre-fill triggers O(1) eviction.
	const numFiles = 1000
	payload := bytes.Repeat([]byte("a"), 4096)
	cache, err := NewAssetCache(dir, numFiles*4096, nil)
	if err != nil {
		b.Fatalf("NewAssetCache: %v", err)
	}
	defer cache.Close()

	for i := 0; i < numFiles; i++ {
		k := cache.CacheKey("bench", fmt.Sprintf("init-%d", i), "v1")
		if _, _, err := cache.Put(k, payload); err != nil {
			b.Fatalf("prefill Put: %v", err)
		}
	}

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		k := cache.CacheKey("bench", fmt.Sprintf("hot-%d", i), "v1")
		if stored, _, err := cache.Put(k, payload); err != nil || !stored {
			b.Fatalf("Put failed: stored=%v err=%v", stored, err)
		}
	}
}

func TestVFSService_CleanupExpiredUploads(t *testing.T) {
	now := time.Date(2026, 12, 23, 18, 0, 0, 0, time.UTC)
	dataDir := t.TempDir()

	vfs, err := NewVFSService(VFSConfig{
		DataDir: dataDir,
		Now:     func() time.Time { return now },
	})
	if err != nil {
		t.Fatalf("NewVFSService: %v", err)
	}
	defer vfs.Close()

	uploadsRoot := filepath.Join(dataDir, uploadsSubdir)

	// 1. Expired upload session (updated 26h ago).
	expiredID := uuid.NewString()
	expiredDir := filepath.Join(uploadsRoot, expiredID)
	if err := os.MkdirAll(expiredDir, 0o755); err != nil {
		t.Fatalf("mkdir expired: %v", err)
	}
	expiredMeta, _ := json.Marshal(UploadSession{
		UploadID:  expiredID,
		UpdatedAt: now.Add(-26 * time.Hour),
		CreatedAt: now.Add(-27 * time.Hour),
	})
	if err := os.WriteFile(filepath.Join(expiredDir, uploadMetaFilename), expiredMeta, 0o644); err != nil {
		t.Fatalf("write expired meta: %v", err)
	}
	if err := os.WriteFile(filepath.Join(expiredDir, "part-000000"), bytes.Repeat([]byte("p"), 1024), 0o644); err != nil {
		t.Fatalf("write expired part: %v", err)
	}

	// 2. Active upload session (updated 1h ago).
	activeID := uuid.NewString()
	activeDir := filepath.Join(uploadsRoot, activeID)
	if err := os.MkdirAll(activeDir, 0o755); err != nil {
		t.Fatalf("mkdir active: %v", err)
	}
	activeMeta, _ := json.Marshal(UploadSession{
		UploadID:  activeID,
		UpdatedAt: now.Add(-1 * time.Hour),
		CreatedAt: now.Add(-2 * time.Hour),
	})
	if err := os.WriteFile(filepath.Join(activeDir, uploadMetaFilename), activeMeta, 0o644); err != nil {
		t.Fatalf("write active meta: %v", err)
	}

	// 3. Non-UUID directory (must never be touched).
	keepDir := filepath.Join(uploadsRoot, "not-a-uuid-keep")
	if err := os.MkdirAll(keepDir, 0o755); err != nil {
		t.Fatalf("mkdir keep: %v", err)
	}

	rep, err := vfs.CleanupExpiredUploads(context.Background(), 24*time.Hour)
	if err != nil {
		t.Fatalf("CleanupExpiredUploads: %v", err)
	}
	if rep.RemovedSessions != 1 || rep.ReclaimedBytes < 1024 {
		t.Fatalf("unexpected upload cleanup report: %+v", rep)
	}
	if _, err := os.Stat(expiredDir); !os.IsNotExist(err) {
		t.Fatalf("expected expired upload dir removed, stat err=%v", err)
	}
	if _, err := os.Stat(activeDir); err != nil {
		t.Fatalf("expected active upload dir preserved, stat err=%v", err)
	}
	if _, err := os.Stat(keepDir); err != nil {
		t.Fatalf("expected non-UUID dir preserved, stat err=%v", err)
	}
}

type stubCloudFetcher struct {
	payloads map[string][]byte
	calls    atomic.Int32
}

func (f *stubCloudFetcher) FetchAsset(_ context.Context, storageID, externalID string) ([]byte, error) {
	f.calls.Add(1)
	key := storageID + "|" + externalID
	data, ok := f.payloads[key]
	if !ok {
		return nil, ErrFileNotFound
	}
	return append([]byte(nil), data...), nil
}

func TestVFSService_CloudAssetHydrationAndTrashCleanup_PG(t *testing.T) {
	pool, orgID, userID := openTestPG(t)
	_, spaceSlug := createTempSpace(t, pool, orgID, userID, "phase1", nil)

	ctx := context.Background()
	now := time.Now().UTC()
	dataDir := t.TempDir()

	fetcher := &stubCloudFetcher{
		payloads: make(map[string][]byte),
	}

	vfs, err := NewVFSService(VFSConfig{
		DataDir:            dataDir,
		Pool:               pool,
		AssetCacheMaxBytes: 1 << 20,
		CloudFetcher:       fetcher,
		Now:                func() time.Time { return now },
	})
	if err != nil {
		t.Fatalf("NewVFSService: %v", err)
	}
	defer vfs.Close()

	// 1. Test CleanupExpiredTrash with real PG + os.Root physical trash & versions.
	oldFile, err := vfs.WriteFile(ctx, spaceSlug, "archive/old.txt", []byte("old-content"), "text/plain", userID)
	if err != nil {
		t.Fatalf("WriteFile old: %v", err)
	}
	recentFile, err := vfs.WriteFile(ctx, spaceSlug, "archive/recent.txt", []byte("recent-content"), "text/plain", userID)
	if err != nil {
		t.Fatalf("WriteFile recent: %v", err)
	}
	if _, err := vfs.SoftDeleteFile(ctx, spaceSlug, "archive/old.txt", userID); err != nil {
		t.Fatalf("SoftDeleteFile old: %v", err)
	}
	if _, err := vfs.SoftDeleteFile(ctx, spaceSlug, "archive/recent.txt", userID); err != nil {
		t.Fatalf("SoftDeleteFile recent: %v", err)
	}
	// Backdate oldFile deleted_at beyond 30-day retention.
	if _, err := pool.Exec(ctx, `UPDATE space_files SET deleted_at = $2 WHERE id = $1::uuid`, oldFile.ID, now.Add(-35*24*time.Hour)); err != nil {
		t.Fatalf("backdate deleted_at: %v", err)
	}

	trashRep, err := vfs.CleanupExpiredTrash(ctx, 30*24*time.Hour)
	if err != nil {
		t.Fatalf("CleanupExpiredTrash: %v", err)
	}
	if trashRep.PurgedFiles < 1 || trashRep.ReclaimedBytes <= 0 {
		t.Fatalf("expected >=1 purged trash file and reclaimed bytes > 0, got %+v", trashRep)
	}

	// Verify oldFile physical trash removed and recentFile still restorable.
	oldTrashAbs := filepath.Join(dataDir, "spaces", spaceSlug, trashDirName, oldFile.ID)
	if _, err := os.Stat(oldTrashAbs); !os.IsNotExist(err) {
		t.Fatalf("expected expired trash payload removed: %v", err)
	}
	if _, err := vfs.RestoreFile(ctx, spaceSlug, recentFile.ID, userID); err != nil {
		t.Fatalf("expected non-expired recent file to remain restorable: %v", err)
	}

	// 2. If cloud asset columns exist (mod-cloud-assets migration applied), verify read-through & Range cache hit.
	if vfs.hasCloudAssetColumns(ctx) {
		var spaceID string
		if err := pool.QueryRow(ctx, `SELECT id::text FROM spaces WHERE slug = $1`, spaceSlug).Scan(&spaceID); err != nil {
			t.Fatalf("lookup spaceID: %v", err)
		}
		var storeID string
		err := pool.QueryRow(ctx, `
			INSERT INTO asset_stores (org_id, space_id, slug, name, provider, role, auth_mode, root_ref, status)
			VALUES ($1::uuid, $2::uuid, $3, 'Test S3 Store', 's3', 'mirror', 'none', 's3://test-bucket/docs', 'ready')
			RETURNING id::text
		`, orgID, spaceID, "s3-"+uuid.NewString()[:8]).Scan(&storeID)
		if err != nil {
			t.Fatalf("insert asset_store: %v", err)
		}

		extID := "docs/remote-spec.txt"
		remoteBody := []byte("0123456789-cloud-asset-body")
		fetcher.payloads[storeID+"|"+extID] = remoteBody

		var fileID string
		err = pool.QueryRow(ctx, `
			INSERT INTO space_files (space_id, rel_path, size_bytes, mime_type, storage_id, external_id, external_rev, sync_state, cache_state)
			VALUES ($1::uuid, 'cloud/remote-spec.txt', $2, 'text/plain', $3::uuid, $4, 'etag-v1', 'synced', 'none')
			RETURNING id::text
		`, spaceID, len(remoteBody), storeID, extID).Scan(&fileID)
		if err != nil {
			t.Fatalf("insert cloud space_files: %v", err)
		}

		// First ReadFile hydrates from fetcher and marks cache_state='full'.
		got1, meta1, err := vfs.ReadFile(ctx, spaceSlug, "cloud/remote-spec.txt")
		if err != nil {
			t.Fatalf("ReadFile cloud miss->hydrate failed: %v", err)
		}
		if !bytes.Equal(got1, remoteBody) || meta1.CacheState != "full" || fetcher.calls.Load() != 1 {
			t.Fatalf("unexpected first cloud read: len=%d cache=%q calls=%d", len(got1), meta1.CacheState, fetcher.calls.Load())
		}

		var dbCacheState string
		if err := pool.QueryRow(ctx, `SELECT cache_state FROM space_files WHERE id = $1::uuid`, fileID).Scan(&dbCacheState); err != nil || dbCacheState != "full" {
			t.Fatalf("expected DB cache_state='full', got %q err=%v", dbCacheState, err)
		}

		// Second ReadFile hits local LRU cache without invoking remote fetcher again.
		got2, _, err := vfs.ReadFile(ctx, spaceSlug, "cloud/remote-spec.txt")
		if err != nil || !bytes.Equal(got2, remoteBody) || fetcher.calls.Load() != 1 {
			t.Fatalf("expected cache hit on second read: calls=%d err=%v", fetcher.calls.Load(), err)
		}

		// ServeDownload with HTTP Range hits cached file and serves 206 Partial Content.
		req := httptest.NewRequest(http.MethodGet, fmt.Sprintf("/api/v1/spaces/%s/files/download", spaceSlug), nil)
		req.Header.Set("Range", "bytes=0-9")
		rec := httptest.NewRecorder()
		if err := vfs.ServeDownload(rec, req, spaceSlug, "cloud/remote-spec.txt"); err != nil {
			t.Fatalf("ServeDownload cloud Range failed: %v", err)
		}
		if rec.Code != http.StatusPartialContent || rec.Body.String() != "0123456789" || fetcher.calls.Load() != 1 {
			t.Fatalf("unexpected cloud Range download: code=%d body=%q calls=%d", rec.Code, rec.Body.String(), fetcher.calls.Load())
		}
	}
}
