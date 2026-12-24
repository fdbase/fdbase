package projects

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/internal/testkernel"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

func TestProjects_VFSFolderAndEntrySoftDeleteMarksMemoriesStale_PG17(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()
	if err := Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("projects.Migrate: %v", err)
	}
	sp, err := tk.Store.GetSpaceBySlug(ctx, tk.Org.ID, "org-all")
	if err != nil {
		t.Fatalf("GetSpaceBySlug: %v", err)
	}

	mod := NewModule(tk.Pool, tk.EventBus)
	if err := mod.Init(ctx, map[string]any{"skip_migrate": true}); err != nil {
		t.Fatalf("Init: %v", err)
	}
	if err := mod.Start(ctx); err != nil {
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(func() { _ = mod.Stop(ctx) })
	svc := mod.Service()

	proj, err := svc.CreateProject(ctx, CreateProjectInput{
		OrgID:      tk.Org.ID,
		SpaceID:    sp.ID,
		Slug:       "vfs-del-proj",
		Name:       "VFS Delete Project",
		Visibility: VisibilitySpace,
		OwnerID:    tk.Owner.User.ID,
	})
	if err != nil {
		t.Fatalf("CreateProject: %v", err)
	}

	f1ID := uuid.NewString()
	uuidURI := "fdb://" + sp.Slug + "/vfs/file/" + f1ID
	pathURI := "fdb://" + sp.Slug + "/vfs/file/legacy/nested/spec.md"
	keepURI := "fdb://" + sp.Slug + "/vfs/file/other/keep.md"

	createActiveMem := func(title, sourceURI string) *ProjectMemory {
		m, err := svc.ProposeMemory(ctx, ProposeMemoryInput{
			ProjectID:   proj.ID,
			Kind:        MemoryKindFact,
			Title:       title,
			ContentMD:   "Fact from " + sourceURI,
			SourceLinks: []string{sourceURI},
			ProposedBy:  tk.Owner.User.ID,
		})
		if err != nil {
			t.Fatalf("ProposeMemory(%s): %v", title, err)
		}
		approved, err := svc.ApproveMemory(ctx, proj.ID, m.ID, tk.Owner.User.ID)
		if err != nil {
			t.Fatalf("ApproveMemory(%s): %v", title, err)
		}
		return approved
	}

	memUUID := createActiveMem("UUID Cited Memory", uuidURI)
	memPath := createActiveMem("Path Cited Memory", pathURI)
	memKeep := createActiveMem("Unrelated Memory", keepURI)

	// 1. Canonical vfs.file.deleted for a folder subtree with deleted_file_uris marks memUUID stale.
	folderPayload, _ := json.Marshal(extsdk.VFSFileDeletedPayload{
		SpaceID:         sp.ID,
		SpaceSlug:       sp.Slug,
		RelPath:         "docs/sub",
		Kind:            "folder",
		DeletedFileIDs:  []string{f1ID},
		DeletedFileURIs: []string{uuidURI},
		DeletedRelPaths: []string{"docs/sub/alpha.md"},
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

	// 2. Legacy vfs.entry.deleted for folder "legacy" (path-only) marks memPath stale via subtree prefix.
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

	gotUUID, err := svc.GetMemory(ctx, proj.ID, memUUID.ID)
	if err != nil || !gotUUID.Stale {
		t.Fatalf("expected memUUID marked stale after folder vfs.file.deleted, got stale=%v reason=%q err=%v", gotUUID.Stale, gotUUID.StaleReason, err)
	}
	gotPath, err := svc.GetMemory(ctx, proj.ID, memPath.ID)
	if err != nil || !gotPath.Stale {
		t.Fatalf("expected memPath marked stale after folder vfs.entry.deleted, got stale=%v reason=%q err=%v", gotPath.Stale, gotPath.StaleReason, err)
	}
	gotKeep, err := svc.GetMemory(ctx, proj.ID, memKeep.ID)
	if err != nil || gotKeep.Stale {
		t.Fatalf("expected unrelated memKeep to remain fresh, got stale=%v err=%v", gotKeep.Stale, err)
	}
}
