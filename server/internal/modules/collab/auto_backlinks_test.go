package collab_test

import (
	"context"
	"errors"
	"testing"

	"github.com/google/uuid"

	modcollab "github.com/realchendahuang/fdbase/server/internal/modules/collab"
	modkb "github.com/realchendahuang/fdbase/server/internal/modules/kb"
	"github.com/realchendahuang/fdbase/server/internal/testkernel"
)

func TestAutoBacklinksEventDriven_NewTestKernel(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()

	if err := modkb.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("modkb.Migrate: %v", err)
	}
	if err := modcollab.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("modcollab.Migrate: %v", err)
	}

	sp := tk.CreateSpace(t, "wiki-space", "Wiki Space")
	vfs, err := modkb.NewVFSService(modkb.VFSConfig{
		DataDir:   tk.DataDir,
		Pool:      tk.Pool,
		EventBus:  tk.EventBus,
		BlobStore: tk.BlobStore,
	})
	if err != nil {
		t.Fatalf("NewVFSService: %v", err)
	}
	t.Cleanup(func() { _ = vfs.Close() })

	collabMod := modcollab.NewModule(tk.Pool, tk.EventBus)
	if err := collabMod.Init(ctx, map[string]any{"skip_migrate": true}); err != nil {
		t.Fatalf("collabMod.Init: %v", err)
	}
	if err := collabMod.Start(ctx); err != nil {
		t.Fatalf("collabMod.Start: %v", err)
	}
	t.Cleanup(func() { _ = collabMod.Stop(ctx) })

	targetDocID := uuid.NewString()
	targetURI := "fdb://" + sp.Slug + "/kb/doc/" + targetDocID
	wikiRefURI := "fdb://" + sp.Slug + "/vfs/file/guides/handbook.md"

	// 1. Save a Markdown file referencing both an explicit fdb:// URI and a [[wiki]] link.
	sf1, err := vfs.WriteFile(
		ctx,
		sp.Slug,
		"docs/overview.md",
		[]byte("# Overview\n\nSee [Spec]("+targetURI+") and [[guides/handbook.md|Handbook]].\n"),
		"text/markdown",
		tk.Owner.User.ID,
	)
	if err != nil {
		t.Fatalf("WriteFile initial markdown: %v", err)
	}
	fromURI := modkb.BuildFileSourceURI(sp.Slug, sf1.ID)

	// Verify automatic inbound backlink on targetURI with relation="mentions".
	graph, err := collabMod.Service().ListBacklinks(ctx, sp.ID, targetURI)
	if err != nil {
		t.Fatalf("ListBacklinks(targetURI): %v", err)
	}
	if len(graph.Inbound) != 1 {
		t.Fatalf("expected 1 automatic inbound backlink on %s, got %d (%+v)", targetURI, len(graph.Inbound), graph.Inbound)
	}
	if graph.Inbound[0].FromURI != fromURI || graph.Inbound[0].Relation != modcollab.AutoBacklinkRelation {
		t.Fatalf("unexpected inbound backlink: %+v", graph.Inbound[0])
	}

	// Verify [[guides/handbook.md]] also created an automatic inbound backlink.
	wikiGraph, err := collabMod.Service().ListBacklinks(ctx, sp.ID, wikiRefURI)
	if err != nil {
		t.Fatalf("ListBacklinks(wikiRefURI): %v", err)
	}
	if len(wikiGraph.Inbound) != 1 || wikiGraph.Inbound[0].FromURI != fromURI {
		t.Fatalf("expected 1 automatic inbound backlink for wiki link, got %+v", wikiGraph.Inbound)
	}

	// Add a manual backlink with relation="cites" — auto-sync must NOT delete manual relations.
	manualURI := "fdb://" + sp.Slug + "/kb/doc/" + uuid.NewString()
	if _, err := collabMod.Service().AddBacklink(ctx, modcollab.AddBacklinkInput{
		SpaceID:  sp.ID,
		FromURI:  fromURI,
		ToURI:    manualURI,
		Relation: "cites",
	}); err != nil {
		t.Fatalf("AddBacklink manual: %v", err)
	}

	// 2. Optimistic lock check: stale expected_sha256 must fail with ErrVersionConflict.
	if _, err := vfs.WriteFileWithExpectedSHA256(
		ctx,
		sp.Slug,
		"docs/overview.md",
		[]byte("# Conflict attempt\n"),
		"text/markdown",
		tk.Owner.User.ID,
		"0000000000000000000000000000000000000000000000000000000000000000",
	); !errors.Is(err, modkb.ErrVersionConflict) {
		t.Fatalf("expected ErrVersionConflict on stale sha256, got %v", err)
	}

	// 3. Remove targetURI reference and re-save with valid expected_sha256 -> stale auto-backlink is cleaned up.
	if _, err := vfs.WriteFileWithExpectedSHA256(
		ctx,
		sp.Slug,
		"docs/overview.md",
		[]byte("# Overview\n\nNo more doc links.\n"),
		"text/markdown",
		tk.Owner.User.ID,
		sf1.SHA256,
	); err != nil {
		t.Fatalf("WriteFile remove links: %v", err)
	}

	afterRemove, err := collabMod.Service().ListBacklinks(ctx, sp.ID, targetURI)
	if err != nil {
		t.Fatalf("ListBacklinks after remove: %v", err)
	}
	if len(afterRemove.Inbound) != 0 {
		t.Fatalf("expected stale auto-backlink to be removed, still have %+v", afterRemove.Inbound)
	}
	afterWikiRemove, err := collabMod.Service().ListBacklinks(ctx, sp.ID, wikiRefURI)
	if err != nil {
		t.Fatalf("ListBacklinks wiki after remove: %v", err)
	}
	if len(afterWikiRemove.Inbound) != 0 {
		t.Fatalf("expected stale wiki auto-backlink to be removed, still have %+v", afterWikiRemove.Inbound)
	}

	// Manual `cites` link must remain intact.
	manualGraph, err := collabMod.Service().ListBacklinks(ctx, sp.ID, manualURI)
	if err != nil {
		t.Fatalf("ListBacklinks manual: %v", err)
	}
	if len(manualGraph.Inbound) != 1 {
		t.Fatalf("expected manual cites backlink preserved, got %+v", manualGraph.Inbound)
	}

	// 4. Unmount/stop ext-collab -> saving Markdown with links must succeed with zero error.
	if err := collabMod.Stop(ctx); err != nil {
		t.Fatalf("collabMod.Stop: %v", err)
	}
	if _, err := vfs.WriteFile(
		ctx,
		sp.Slug,
		"docs/overview.md",
		[]byte("# After Unmount\n\nStill mentions "+targetURI+"\n"),
		"text/markdown",
		tk.Owner.User.ID,
	); err != nil {
		t.Fatalf("WriteFile after collab Stop must not fail, got %v", err)
	}
	afterUnmount, err := collabMod.Service().ListBacklinks(ctx, sp.ID, targetURI)
	if err != nil {
		t.Fatalf("ListBacklinks after unmount: %v", err)
	}
	if len(afterUnmount.Inbound) != 0 {
		t.Fatalf("expected zero new backlinks when ext-collab is stopped, got %+v", afterUnmount.Inbound)
	}
}
