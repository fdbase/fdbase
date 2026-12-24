package projects

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/google/uuid"

	"github.com/realchendahuang/fdbase/server/internal/testkernel"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

func TestProjects_LikeWildcardsEscaped_SpaceScoped_AndAtomicMoveTx_PG17(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()
	if err := Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("projects.Migrate: %v", err)
	}

	spA, err := tk.Store.GetSpaceBySlug(ctx, tk.Org.ID, "org-all")
	if err != nil {
		t.Fatalf("GetSpaceBySlug(org-all): %v", err)
	}
	spB, err := tk.Store.GetSpaceBySlug(ctx, tk.Org.ID, "sales")
	if err != nil {
		// Seed a second space if starter space "sales" is absent.
		spBID := uuid.NewString()
		if _, insErr := tk.Pool.Exec(ctx, `
			INSERT INTO spaces (id, org_id, owner_id, kind, slug, name, mount_path)
			VALUES ($1::uuid, $2::uuid, $3::uuid, 'team', 'other-space', 'Other Space', '/tmp/fdbase-proj-other')
		`, spBID, tk.Org.ID, tk.Owner.User.ID); insErr != nil {
			t.Fatalf("seed second space: %v", insErr)
		}
		spB, err = tk.Store.GetSpaceBySlug(ctx, tk.Org.ID, "other-space")
		if err != nil {
			t.Fatalf("GetSpaceBySlug(other-space): %v", err)
		}
	}

	svc := NewService(tk.Pool, tk.EventBus)

	projA, err := svc.CreateProject(ctx, CreateProjectInput{
		OrgID:      tk.Org.ID,
		SpaceID:    spA.ID,
		Slug:       "like-escape-a",
		Name:       "LIKE Escape A",
		Visibility: VisibilitySpace,
		OwnerID:    tk.Owner.User.ID,
	})
	if err != nil {
		t.Fatalf("CreateProject A: %v", err)
	}
	projB, err := svc.CreateProject(ctx, CreateProjectInput{
		OrgID:      tk.Org.ID,
		SpaceID:    spB.ID,
		Slug:       "like-escape-b",
		Name:       "LIKE Escape B",
		Visibility: VisibilitySpace,
		OwnerID:    tk.Owner.User.ID,
	})
	if err != nil {
		t.Fatalf("CreateProject B: %v", err)
	}

	targetURI := "fdb://" + spA.Slug + "/vfs/file/docs/report_2026%final.md#sec=1"
	lookalikeURI := "fdb://" + spA.Slug + "/vfs/file/docs/reportX2026ANYfinal.md#sec=1"
	folderTargetURI := "fdb://" + spA.Slug + "/vfs/file/q1_50%rev/spec.md"
	folderLookalikeURI := "fdb://" + spA.Slug + "/vfs/file/q1X50ANYrev/spec.md"

	for _, uri := range []string{targetURI, lookalikeURI} {
		if _, err := svc.AddLink(ctx, AddLinkInput{
			ProjectID: projA.ID,
			TargetURI: uri,
			Relation:  "source",
			AddedBy:   tk.Owner.User.ID,
		}); err != nil {
			t.Fatalf("AddLink(%s): %v", uri, err)
		}
	}
	// Seed a legacy link row in projB (different space_id) directly to verify space_id scoping.
	if _, err := tk.Pool.Exec(ctx, `
		INSERT INTO project_links (org_id, space_id, project_id, target_uri, relation, added_by)
		VALUES ($1::uuid, $2::uuid, $3::uuid, $4, 'source', $5::uuid)
	`, tk.Org.ID, spB.ID, projB.ID, targetURI, tk.Owner.User.ID); err != nil {
		t.Fatalf("seed projB link: %v", err)
	}

	createActiveMem := func(projectID, title, srcURI string) *ProjectMemory {
		m, err := svc.ProposeMemory(ctx, ProposeMemoryInput{
			ProjectID:   projectID,
			Kind:        MemoryKindFact,
			Title:       title,
			ContentMD:   "Fact for " + srcURI,
			SourceLinks: []string{srcURI},
			ProposedBy:  tk.Owner.User.ID,
		})
		if err != nil {
			t.Fatalf("ProposeMemory(%s): %v", title, err)
		}
		approved, err := svc.ApproveMemory(ctx, projectID, m.ID, tk.Owner.User.ID)
		if err != nil {
			t.Fatalf("ApproveMemory(%s): %v", title, err)
		}
		return approved
	}

	memTarget := createActiveMem(projA.ID, "Target Wildcard File", targetURI)
	memLookalike := createActiveMem(projA.ID, "Lookalike File", lookalikeURI)
	memFolderTarget := createActiveMem(projA.ID, "Folder Wildcard", folderTargetURI)
	memFolderLookalike := createActiveMem(projA.ID, "Folder Lookalike", folderLookalikeURI)

	// Seed a legacy active memory row in projB (different space_id) directly to verify space_id scoping.
	otherLinksJSON, _ := json.Marshal([]string{targetURI})
	var memOtherSpaceID string
	if err := tk.Pool.QueryRow(ctx, `
		INSERT INTO project_memory (org_id, project_id, kind, title, content_md, status, authority, source_links, proposed_by, approved_by)
		VALUES ($1::uuid, $2::uuid, 'fact', 'Other Space Memory', 'Legacy ref', 'active', 'human', $3::jsonb, $4::uuid, $4::uuid)
		RETURNING id::text
	`, tk.Org.ID, projB.ID, string(otherLinksJSON), tk.Owner.User.ID).Scan(&memOtherSpaceID); err != nil {
		t.Fatalf("seed projB memory: %v", err)
	}

	// 1. Move docs/report_2026%final.md -> archive/report_2026%final.md scoped to spA.ID.
	moveData, _ := json.Marshal(map[string]any{
		"space_id":   spA.ID,
		"space_slug": spA.Slug,
		"old_path":   "docs/report_2026%final.md",
		"new_path":   "archive/report_2026%final.md",
	})
	if err := svc.HandleDomainEvent(ctx, &extsdk.DomainEvent{
		Type:    "vfs.file.moved",
		SpaceID: spA.ID,
		Data:    moveData,
	}); err != nil {
		t.Fatalf("HandleDomainEvent(vfs.file.moved): %v", err)
	}

	wantRewritten := "fdb://" + spA.Slug + "/vfs/file/archive/report_2026%final.md#sec=1"
	linksA, err := svc.ListLinks(ctx, projA.ID)
	if err != nil {
		t.Fatalf("ListLinks A: %v", err)
	}
	gotLinkSet := map[string]bool{}
	for _, l := range linksA {
		gotLinkSet[l.TargetURI] = true
	}
	if !gotLinkSet[wantRewritten] {
		t.Fatalf("expected target link rewritten to %q, got %+v", wantRewritten, linksA)
	}
	if !gotLinkSet[lookalikeURI] {
		t.Fatalf("lookalike link %q was corrupted by unescaped LIKE wildcards: %+v", lookalikeURI, linksA)
	}

	gotMemTarget, err := svc.GetMemory(ctx, projA.ID, memTarget.ID)
	if err != nil || len(gotMemTarget.SourceLinks) != 1 || gotMemTarget.SourceLinks[0] != wantRewritten {
		t.Fatalf("expected memTarget rewritten to %q, got %+v (err=%v)", wantRewritten, gotMemTarget, err)
	}
	gotMemLookalike, err := svc.GetMemory(ctx, projA.ID, memLookalike.ID)
	if err != nil || len(gotMemLookalike.SourceLinks) != 1 || gotMemLookalike.SourceLinks[0] != lookalikeURI {
		t.Fatalf("expected memLookalike untouched (%q), got %+v (err=%v)", lookalikeURI, gotMemLookalike, err)
	}

	// Verify space_id scoping left projB (different space) untouched.
	linksB, err := svc.ListLinks(ctx, projB.ID)
	if err != nil || len(linksB) != 1 || linksB[0].TargetURI != targetURI {
		t.Fatalf("expected projB link in another space untouched (%q), got %+v (err=%v)", targetURI, linksB, err)
	}
	gotMemOther, err := svc.GetMemory(ctx, projB.ID, memOtherSpaceID)
	if err != nil || len(gotMemOther.SourceLinks) != 1 || gotMemOther.SourceLinks[0] != targetURI {
		t.Fatalf("expected projB memory in another space untouched (%q), got %+v (err=%v)", targetURI, gotMemOther, err)
	}

	// 2. MarkStaleBySourceURIPrefix with _ and % MUST NOT mark lookalike folder stale!
	affected, err := svc.MarkStaleBySourceURIPrefix(ctx, "fdb://"+spA.Slug+"/vfs/file/q1_50%rev", "folder deleted")
	if err != nil {
		t.Fatalf("MarkStaleBySourceURIPrefix: %v", err)
	}
	if affected != 1 {
		t.Fatalf("MarkStaleBySourceURIPrefix affected = %d, want 1", affected)
	}
	gotFolderTarget, _ := svc.GetMemory(ctx, projA.ID, memFolderTarget.ID)
	gotFolderLookalike, _ := svc.GetMemory(ctx, projA.ID, memFolderLookalike.ID)
	if !gotFolderTarget.Stale {
		t.Fatalf("expected memFolderTarget marked stale")
	}
	if gotFolderLookalike.Stale {
		t.Fatalf("memFolderLookalike was erroneously marked stale due to unescaped LIKE wildcards")
	}

	// 3. MarkStaleBySourceURI with _ and % MUST NOT mark lookalike anchored URI stale!
	if _, err := svc.MarkStaleBySourceURI(ctx, "fdb://"+spA.Slug+"/vfs/file/docs/report_2026%final.md", "updated"); err != nil {
		t.Fatalf("MarkStaleBySourceURI: %v", err)
	}
	gotMemLookalikeAfter, _ := svc.GetMemory(ctx, projA.ID, memLookalike.ID)
	if gotMemLookalikeAfter.Stale {
		t.Fatalf("memLookalike was erroneously marked stale by MarkStaleBySourceURI due to unescaped LIKE wildcards")
	}

	// 4. Atomic transaction rollback: if project_memory UPDATE fails, project_links UPDATE must also roll back!
	if _, err := tk.Pool.Exec(ctx, `
		CREATE OR REPLACE FUNCTION test_fail_proj_mem_rewrite() RETURNS trigger LANGUAGE plpgsql AS $$
		BEGIN
			IF NEW.source_links::text LIKE '%tx_abort_target.md%' THEN
				RAISE EXCEPTION 'simulated crash during project_memory move rewrite';
			END IF;
			RETURN NEW;
		END;
		$$;
		CREATE TRIGGER trg_test_fail_proj_mem_rewrite
			BEFORE UPDATE ON project_memory
			FOR EACH ROW EXECUTE FUNCTION test_fail_proj_mem_rewrite();
	`); err != nil {
		t.Fatalf("install fault trigger: %v", err)
	}
	defer func() {
		_, _ = tk.Pool.Exec(ctx, `DROP TRIGGER IF EXISTS trg_test_fail_proj_mem_rewrite ON project_memory`)
		_, _ = tk.Pool.Exec(ctx, `DROP FUNCTION IF EXISTS test_fail_proj_mem_rewrite()`)
	}()

	failMoveData, _ := json.Marshal(map[string]any{
		"space_id":   spA.ID,
		"space_slug": spA.Slug,
		"old_path":   "archive/report_2026%final.md",
		"new_path":   "archive/tx_abort_target.md",
	})
	if err := svc.HandleDomainEvent(ctx, &extsdk.DomainEvent{
		Type:    "vfs.file.moved",
		SpaceID: spA.ID,
		Data:    failMoveData,
	}); err == nil {
		t.Fatalf("expected HandleDomainEvent to fail when project_memory update triggers error")
	}

	// project_links MUST have rolled back to archive/report_2026%final.md#sec=1 (not torn to tx_abort_target.md).
	linksAfterFail, err := svc.ListLinks(ctx, projA.ID)
	if err != nil {
		t.Fatalf("ListLinks after failed tx: %v", err)
	}
	foundOriginal := false
	for _, l := range linksAfterFail {
		if l.TargetURI == wantRewritten {
			foundOriginal = true
		}
		if l.TargetURI == "fdb://"+spA.Slug+"/vfs/file/archive/tx_abort_target.md#sec=1" {
			t.Fatalf("torn state: project_links committed rewrite even though project_memory failed")
		}
	}
	if !foundOriginal {
		t.Fatalf("expected rolled-back link %q to remain intact, got %+v", wantRewritten, linksAfterFail)
	}
}
