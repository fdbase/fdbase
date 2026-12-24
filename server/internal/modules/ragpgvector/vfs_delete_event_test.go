package ragpgvector

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/realchendahuang/fdbase/server/internal/ext/contracts"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/internal/testkernel"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

func TestRAGPGVector_VFSFolderAndEntrySoftDeletePurgesChunks_PG17(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()
	if err := Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("ragpgvector.Migrate: %v", err)
	}
	sp, err := tk.Store.GetSpaceBySlug(ctx, tk.Org.ID, "org-all")
	if err != nil {
		t.Fatalf("GetSpaceBySlug: %v", err)
	}

	mod := NewModule(Config{Pool: tk.Pool, EventBus: tk.EventBus})
	if err := mod.Init(ctx, nil); err != nil {
		t.Fatalf("Init: %v", err)
	}
	if err := mod.Start(ctx); err != nil {
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(func() { _ = mod.Stop(ctx) })

	f1ID := uuid.NewString()
	f2ID := uuid.NewString()
	f3ID := uuid.NewString()
	fKeepID := uuid.NewString()

	uri1 := "fdb://" + sp.Slug + "/vfs/file/" + f1ID
	uri2 := "fdb://" + sp.Slug + "/vfs/file/" + f2ID
	uri3 := "fdb://" + sp.Slug + "/vfs/file/" + f3ID
	uriKeep := "fdb://" + sp.Slug + "/vfs/file/" + fKeepID

	chunks := []contracts.ChunkRecord{
		{SpaceID: sp.ID, SourceProvider: "vfs", SourceKind: "file", SourceURI: uri1, SourceRev: "r1", ChunkIndex: 0, Content: "alpha content", AnchorMeta: map[string]any{"rel_path": "docs/sub/alpha.md"}},
		{SpaceID: sp.ID, SourceProvider: "vfs", SourceKind: "file", SourceURI: uri2, SourceRev: "r1", ChunkIndex: 0, Content: "beta content", AnchorMeta: map[string]any{"rel_path": "docs/sub/beta.md"}},
		{SpaceID: sp.ID, SourceProvider: "vfs", SourceKind: "file", SourceURI: uri3, SourceRev: "r1", ChunkIndex: 0, Content: "legacy folder content", AnchorMeta: map[string]any{"rel_path": "legacy/nested/doc.md"}},
		{SpaceID: sp.ID, SourceProvider: "vfs", SourceKind: "file", SourceURI: uriKeep, SourceRev: "r1", ChunkIndex: 0, Content: "keep me", AnchorMeta: map[string]any{"rel_path": "other/keep.md"}},
	}
	for _, ch := range chunks {
		if _, err := mod.Store().UpsertChunk(ctx, ch); err != nil {
			t.Fatalf("UpsertChunk(%s): %v", ch.SourceURI, err)
		}
	}

	// 1. Canonical vfs.file.deleted folder payload with deleted_file_uris purges uri1 & uri2.
	folderPayload, _ := json.Marshal(extsdk.VFSFileDeletedPayload{
		SpaceID:         sp.ID,
		SpaceSlug:       sp.Slug,
		RelPath:         "docs/sub",
		Kind:            "folder",
		DeletedFileIDs:  []string{f1ID, f2ID},
		DeletedFileURIs: []string{uri1, uri2},
		DeletedRelPaths: []string{"docs/sub/alpha.md", "docs/sub/beta.md"},
	})
	if err := tk.EventBus.Publish(ctx, drivers.Event{
		SpecVersion: drivers.CloudEventsSpecVersion,
		ID:          uuid.NewString(),
		Type:        extsdk.EventVFSFileDeleted,
		Source:      "/core/kb/vfs",
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		SubjectURI:  "fdb://" + sp.Slug + "/vfs/folder/docs/sub",
		Time:        time.Now().UTC(),
		Data:        folderPayload,
	}); err != nil {
		t.Fatalf("publish folder vfs.file.deleted: %v", err)
	}

	if got, _ := mod.Store().ListSourceChunks(ctx, sp.ID, "vfs", uri1); len(got) != 0 {
		t.Fatalf("expected uri1 chunks purged after folder vfs.file.deleted, got %d", len(got))
	}
	if got, _ := mod.Store().ListSourceChunks(ctx, sp.ID, "vfs", uri2); len(got) != 0 {
		t.Fatalf("expected uri2 chunks purged after folder vfs.file.deleted, got %d", len(got))
	}

	// 2. Legacy vfs.entry.deleted with only kind="folder" and rel_path="legacy" purges uri3 by rel_path subtree.
	legacyPayload, _ := json.Marshal(map[string]any{
		"space_id":   sp.ID,
		"space_slug": sp.Slug,
		"rel_path":   "legacy",
		"kind":       "folder",
	})
	if err := tk.EventBus.Publish(ctx, drivers.Event{
		SpecVersion: drivers.CloudEventsSpecVersion,
		ID:          uuid.NewString(),
		Type:        "vfs.entry.deleted",
		Source:      "/core/kb/vfs",
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		SubjectURI:  "fdb://" + sp.Slug + "/vfs/folder/legacy",
		Time:        time.Now().UTC(),
		Data:        legacyPayload,
	}); err != nil {
		t.Fatalf("publish vfs.entry.deleted: %v", err)
	}

	if got, _ := mod.Store().ListSourceChunks(ctx, sp.ID, "vfs", uri3); len(got) != 0 {
		t.Fatalf("expected uri3 chunks purged after vfs.entry.deleted folder event, got %d", len(got))
	}
	if got, _ := mod.Store().ListSourceChunks(ctx, sp.ID, "vfs", uriKeep); len(got) != 1 {
		t.Fatalf("expected unrelated uriKeep chunk preserved, got %d", len(got))
	}
}
