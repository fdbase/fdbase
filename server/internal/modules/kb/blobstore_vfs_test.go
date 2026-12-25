package kb

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/fdbase/fdbase/server/internal/platform/drivers"
)

func TestVFSService_BlobStore_CrossNodeRead_VersionRollback_AndLegacyFallback_PG(t *testing.T) {
	pool, orgID, userID := openTestPG(t)
	_, spaceSlug := createTempSpace(t, pool, orgID, userID, "blobvfs", nil)

	ctx := context.Background()
	sharedBlobDir := t.TempDir()
	sharedBlobs, err := drivers.NewLocalCASBlobStore(sharedBlobDir)
	if err != nil {
		t.Fatalf("NewLocalCASBlobStore: %v", err)
	}
	defer sharedBlobs.Close()

	// Node A writes v1 and v2 into shared BlobStore.
	nodeA, err := NewVFSService(VFSConfig{
		DataDir:   t.TempDir(),
		Pool:      pool,
		BlobStore: sharedBlobs,
	})
	if err != nil {
		t.Fatalf("NewVFSService nodeA: %v", err)
	}
	defer nodeA.Close()

	sf1, err := nodeA.WriteFile(ctx, spaceSlug, "docs/spec.txt", []byte("version-1-rustfs-body"), "text/plain", userID)
	if err != nil {
		t.Fatalf("nodeA WriteFile v1: %v", err)
	}
	if sf1.BlobKey == "" {
		t.Fatalf("expected non-empty BlobKey on BlobStore-backed write")
	}

	sf2, err := nodeA.WriteFile(ctx, spaceSlug, "docs/spec.txt", []byte("version-2-updated-payload"), "text/plain", userID)
	if err != nil {
		t.Fatalf("nodeA WriteFile v2: %v", err)
	}
	if sf2.BlobKey == "" || sf2.BlobKey == sf1.BlobKey {
		t.Fatalf("expected distinct CAS BlobKey for v2: v1=%q v2=%q", sf1.BlobKey, sf2.BlobKey)
	}

	// Node B has a completely separate empty local DataDir (no NFS!), sharing only PG + BlobStore.
	nodeB, err := NewVFSService(VFSConfig{
		DataDir:   t.TempDir(),
		Pool:      pool,
		BlobStore: sharedBlobs,
	})
	if err != nil {
		t.Fatalf("NewVFSService nodeB: %v", err)
	}
	defer nodeB.Close()

	// 1. Node B transparently hydrates latest v2 from BlobStore.
	gotB, metaB, err := nodeB.ReadFile(ctx, spaceSlug, "docs/spec.txt")
	if err != nil {
		t.Fatalf("nodeB ReadFile from BlobStore failed: %v", err)
	}
	if string(gotB) != "version-2-updated-payload" || metaB.BlobKey != sf2.BlobKey {
		t.Fatalf("unexpected nodeB read: body=%q blob=%q", string(gotB), metaB.BlobKey)
	}

	// 2. Node B serves HTTP Range 206 directly from hydrated BlobStore cache.
	req := httptest.NewRequest(http.MethodGet, fmt.Sprintf("/api/v1/spaces/%s/files/download", spaceSlug), nil)
	req.Header.Set("Range", "bytes=0-8")
	rec := httptest.NewRecorder()
	if err := nodeB.ServeDownload(rec, req, spaceSlug, "docs/spec.txt"); err != nil {
		t.Fatalf("nodeB ServeDownload Range failed: %v", err)
	}
	if rec.Code != http.StatusPartialContent || rec.Body.String() != "version-2" {
		t.Fatalf("unexpected Range response: code=%d body=%q", rec.Code, rec.Body.String())
	}

	// 3. Node B rolls back to v1 purely via space_file_versions.blob_key (no .versions/ local copy needed).
	versions, err := nodeB.ListFileVersions(ctx, spaceSlug, "docs/spec.txt")
	if err != nil || len(versions) < 2 {
		t.Fatalf("ListFileVersions failed: len=%d err=%v", len(versions), err)
	}
	var v1ID string
	for _, v := range versions {
		if v.VersionNo == 1 {
			v1ID = v.ID
			break
		}
	}
	if v1ID == "" {
		t.Fatalf("version 1 not found in %+v", versions)
	}
	if _, err := nodeB.RestoreFileVersion(ctx, spaceSlug, v1ID, "docs/spec.txt", userID); err != nil {
		t.Fatalf("nodeB RestoreFileVersion v1 failed: %v", err)
	}
	restored, _, err := nodeB.ReadFile(ctx, spaceSlug, "docs/spec.txt")
	if err != nil || !bytes.Equal(restored, []byte("version-1-rustfs-body")) {
		t.Fatalf("expected restored v1 content, got %q err=%v", string(restored), err)
	}

	// 4. Legacy zero-migration fallback: file written without BlobStore (blob_key IS NULL) still reads from local POSIX.
	legacyDir := t.TempDir()
	legacyNode, err := NewVFSService(VFSConfig{
		DataDir: legacyDir,
		Pool:    pool,
	})
	if err != nil {
		t.Fatalf("NewVFSService legacy: %v", err)
	}
	defer legacyNode.Close()

	legacyFile, err := legacyNode.WriteFile(ctx, spaceSlug, "legacy/old.txt", []byte("legacy-local-posix"), "text/plain", userID)
	if err != nil || legacyFile.BlobKey != "" {
		t.Fatalf("legacy WriteFile failed: blob=%q err=%v", legacyFile.BlobKey, err)
	}

	upgradedNode, err := NewVFSService(VFSConfig{
		DataDir:   legacyDir,
		Pool:      pool,
		BlobStore: sharedBlobs,
	})
	if err != nil {
		t.Fatalf("NewVFSService upgraded: %v", err)
	}
	defer upgradedNode.Close()

	gotLegacy, _, err := upgradedNode.ReadFile(ctx, spaceSlug, "legacy/old.txt")
	if err != nil || string(gotLegacy) != "legacy-local-posix" {
		t.Fatalf("upgraded node failed legacy fallback read: body=%q err=%v", string(gotLegacy), err)
	}
}

type spyBlobStore struct {
	drivers.BlobStore
	getCalls       atomic.Int32
	getRangeCalls  atomic.Int32
	presignCalls   atomic.Int32
	lastPresignTTL atomic.Int64
	presignURL     string
}

func (s *spyBlobStore) Get(ctx context.Context, key string) (io.ReadCloser, drivers.BlobInfo, error) {
	s.getCalls.Add(1)
	return s.BlobStore.Get(ctx, key)
}

func (s *spyBlobStore) GetRange(ctx context.Context, key string, offset, length int64) (io.ReadCloser, drivers.BlobInfo, error) {
	s.getRangeCalls.Add(1)
	return s.BlobStore.GetRange(ctx, key, offset, length)
}

func (s *spyBlobStore) PresignGet(ctx context.Context, key string, ttl time.Duration) (string, error) {
	s.presignCalls.Add(1)
	s.lastPresignTTL.Store(int64(ttl))
	if s.presignURL != "" {
		return s.presignURL, nil
	}
	return s.BlobStore.PresignGet(ctx, key, ttl)
}

func TestVFSService_BlobStore_StreamingGetRangeAndPresignCap_PG(t *testing.T) {
	pool, orgID, userID := openTestPG(t)
	_, spaceSlug := createTempSpace(t, pool, orgID, userID, "streamvfs", nil)

	ctx := context.Background()
	rawBlobs, err := drivers.NewLocalCASBlobStore(t.TempDir())
	if err != nil {
		t.Fatalf("NewLocalCASBlobStore: %v", err)
	}
	defer rawBlobs.Close()

	spy := &spyBlobStore{
		BlobStore:  rawBlobs,
		presignURL: "https://s3.example.test/bucket/signed?X-Amz-Expires=60",
	}

	writerNode, err := NewVFSService(VFSConfig{
		DataDir:   t.TempDir(),
		Pool:      pool,
		BlobStore: spy,
	})
	if err != nil {
		t.Fatalf("NewVFSService writer: %v", err)
	}
	defer writerNode.Close()

	payload := []byte("0123456789abcdefghijklmnopqrstuvwxyz-streaming-payload")
	if _, err := writerNode.WriteFile(ctx, spaceSlug, "docs/large.bin", payload, "application/octet-stream", userID); err != nil {
		t.Fatalf("WriteFile large.bin: %v", err)
	}
	if _, err := writerNode.WriteFile(ctx, spaceSlug, "docs/unsafe.svg", []byte("<svg></svg>"), "image/svg+xml", userID); err != nil {
		t.Fatalf("WriteFile unsafe.svg: %v", err)
	}

	// Cold reader node with empty local DataDir & empty AssetCache: must stream via GetRange / Get, never io.ReadAll!
	readerNode, err := NewVFSService(VFSConfig{
		DataDir:   t.TempDir(),
		Pool:      pool,
		BlobStore: spy,
	})
	if err != nil {
		t.Fatalf("NewVFSService reader: %v", err)
	}
	defer readerNode.Close()

	// 1. Cold Range download uses BlobStore.GetRange directly (0 full Get calls).
	reqRange := httptest.NewRequest(http.MethodGet, fmt.Sprintf("/api/v1/spaces/%s/files/download", spaceSlug), nil)
	reqRange.Header.Set("Range", "bytes=10-19")
	recRange := httptest.NewRecorder()
	if err := readerNode.ServeDownload(recRange, reqRange, spaceSlug, "docs/large.bin"); err != nil {
		t.Fatalf("ServeDownload cold Range: %v", err)
	}
	if recRange.Code != http.StatusPartialContent || recRange.Body.String() != "abcdefghij" {
		t.Fatalf("cold Range = (%d, %q), want (206, %q)", recRange.Code, recRange.Body.String(), "abcdefghij")
	}
	if spy.getRangeCalls.Load() != 1 || spy.getCalls.Load() != 0 {
		t.Fatalf("expected 1 GetRange call and 0 full Get calls, got getRange=%d get=%d", spy.getRangeCalls.Load(), spy.getCalls.Load())
	}

	// 2. Unsatisfiable Range returns 416 Range Not Satisfiable.
	reqBadRange := httptest.NewRequest(http.MethodGet, fmt.Sprintf("/api/v1/spaces/%s/files/download", spaceSlug), nil)
	reqBadRange.Header.Set("Range", "bytes=99999-")
	recBadRange := httptest.NewRecorder()
	if err := readerNode.ServeDownload(recBadRange, reqBadRange, spaceSlug, "docs/large.bin"); err != nil {
		t.Fatalf("ServeDownload bad Range: %v", err)
	}
	if recBadRange.Code != http.StatusRequestedRangeNotSatisfiable {
		t.Fatalf("unsatisfiable Range status = %d, want 416", recBadRange.Code)
	}

	// 3. Full cold GET streams directly via BlobStore.Get without filling AssetCache heap.
	reqFull := httptest.NewRequest(http.MethodGet, fmt.Sprintf("/api/v1/spaces/%s/files/download", spaceSlug), nil)
	recFull := httptest.NewRecorder()
	if err := readerNode.ServeDownload(recFull, reqFull, spaceSlug, "docs/large.bin"); err != nil {
		t.Fatalf("ServeDownload full cold GET: %v", err)
	}
	if recFull.Code != http.StatusOK || !bytes.Equal(recFull.Body.Bytes(), payload) {
		t.Fatalf("full cold GET mismatch: code=%d len=%d", recFull.Code, recFull.Body.Len())
	}
	if recFull.Header().Get("X-Content-Type-Options") != "nosniff" || recFull.Header().Get("Accept-Ranges") != "bytes" {
		t.Fatalf("missing streaming security/range headers: %+v", recFull.Header())
	}

	// 4. PresignDownloadURL enforces <=60s TTL cap and blocks unsafe inline types (.svg/.html).
	signedURL, err := readerNode.PresignDownloadURL(ctx, spaceSlug, "docs/large.bin", 10*time.Minute)
	if err != nil || signedURL != spy.presignURL {
		t.Fatalf("PresignDownloadURL: url=%q err=%v", signedURL, err)
	}
	if gotTTL := time.Duration(spy.lastPresignTTL.Load()); gotTTL != MaxPresignDownloadTTL {
		t.Fatalf("PresignDownloadURL TTL = %v, want clamped to %v", gotTTL, MaxPresignDownloadTTL)
	}
	if _, err := readerNode.PresignDownloadURL(ctx, spaceSlug, "docs/unsafe.svg", 30*time.Second); !errors.Is(err, ErrUnsupportedFormat) {
		t.Fatalf("expected ErrUnsupportedFormat for unsafe inline .svg presign, got %v", err)
	}
}
