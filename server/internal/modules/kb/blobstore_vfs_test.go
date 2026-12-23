package kb

import (
	"bytes"
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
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
