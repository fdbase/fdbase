package collab

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
)

func TestEmbeddedMigrationsAndModuleLifecycleEdgeCases_PG17(t *testing.T) {
	// 1. EmbeddedMigrations returns sorted migration SQL filenames.
	migs := EmbeddedMigrations()
	foundSQL := false
	for _, name := range migs {
		if name == "0001_mod_collab.sql" {
			foundSQL = true
			break
		}
	}
	if !foundSQL {
		t.Fatalf("expected 0001_mod_collab.sql in EmbeddedMigrations, got %v", migs)
	}

	// 2. Nil Module defensive paths.
	var nilMod *Module
	nilMod.SetMigrationPool(nil) // must not panic
	if nilMod.Service() != nil {
		t.Fatalf("expected nil Service() on nil Module")
	}
	if err := nilMod.Init(context.Background(), nil); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("nil Module Init: expected ErrInvalidInput, got %v", err)
	}
	if err := nilMod.Start(context.Background()); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("nil Module Start: expected ErrInvalidInput, got %v", err)
	}
	if err := nilMod.Stop(context.Background()); err != nil {
		t.Fatalf("nil Module Stop: expected nil, got %v", err)
	}
	if h := nilMod.Health(context.Background()); h.Healthy || h.State != "unhealthy" || h.Message != "module is nil" {
		t.Fatalf("unexpected nil Module Health: %+v", h)
	}

	// 3. Real PG17 Module Init/Start/Health/Stop with SetMigrationPool, skip_migrate, and direct_pool.
	fx := openCollabTestPG(t)
	bus := drivers.NewMemoryEventBus()
	defer func() { _ = bus.Close() }()

	mod := NewModule(fx.pool, bus)
	if mod.Service() == nil {
		t.Fatalf("expected non-nil Service() on Module")
	}
	ctx := context.Background()

	// Init with skip_migrate=true
	if err := mod.Init(ctx, map[string]any{"skip_migrate": true}); err != nil {
		t.Fatalf("Init skip_migrate failed: %v", err)
	}
	// Init with direct_pool in cfg
	if err := mod.Init(ctx, map[string]any{"direct_pool": fx.pool}); err != nil {
		t.Fatalf("Init direct_pool failed: %v", err)
	}
	// Init with SetMigrationPool
	mod.SetMigrationPool(fx.pool)
	if err := mod.Init(ctx, nil); err != nil {
		t.Fatalf("Init with SetMigrationPool failed: %v", err)
	}

	if err := mod.Start(ctx); err != nil {
		t.Fatalf("Start failed: %v", err)
	}
	if h := mod.Health(ctx); !h.Healthy || h.State != "ready" {
		t.Fatalf("expected healthy ready, got %+v", h)
	}

	// Cancelled context causes Health ping to report unhealthy.
	canceledCtx, cancel := context.WithCancel(ctx)
	cancel()
	if h := mod.Health(canceledCtx); h.Healthy || h.State != "unhealthy" || !strings.Contains(h.Message, "postgres ping failed") {
		t.Fatalf("expected unhealthy ping failure on cancelled ctx, got %+v", h)
	}

	if err := mod.Stop(ctx); err != nil {
		t.Fatalf("Stop failed: %v", err)
	}
	if h := mod.Health(ctx); !h.Healthy || h.State != "stopped" {
		t.Fatalf("expected healthy stopped, got %+v", h)
	}
}

func TestHandleVFSEntryMovedNilPoolDoesNotPanic(t *testing.T) {
	svc := NewService(nil, nil)
	payload, _ := json.Marshal(map[string]any{
		"space_id":   uuid.NewString(),
		"space_slug": "eng",
		"from_path":  "a.md",
		"to_path":    "b.md",
		"kind":       "file",
	})
	err := svc.HandleVFSEntryMoved(context.Background(), drivers.Event{
		Type: "vfs.entry.moved",
		Data: payload,
	})
	if !errors.Is(err, ErrDatabaseRequired) {
		t.Fatalf("expected ErrDatabaseRequired when pool is nil, got %v", err)
	}
	if err := (*Service)(nil).HandleVFSEntryMoved(context.Background(), drivers.Event{Data: payload}); err != nil {
		t.Fatalf("expected nil on nil Service, got %v", err)
	}
	if err := svc.HandleVFSEntryMoved(context.Background(), drivers.Event{}); err != nil {
		t.Fatalf("expected nil on empty event Data, got %v", err)
	}
	if err := svc.HandleVFSEntryMoved(context.Background(), drivers.Event{Data: []byte("{bad json")}); err == nil {
		t.Fatalf("expected decode error on malformed JSON")
	}
}

func TestRewriteMovedPathsAndVFSEventBus_PG17(t *testing.T) {
	fx := openCollabTestPG(t)
	ctx := context.Background()
	bus := drivers.NewMemoryEventBus()
	defer func() { _ = bus.Close() }()

	mod := NewModule(fx.pool, bus)
	if err := mod.Start(ctx); err != nil {
		t.Fatalf("mod.Start failed: %v", err)
	}
	defer func() { _ = mod.Stop(ctx) }()

	svc := mod.Service()

	// No-op validation paths must return nil without mutating anything.
	if err := svc.RewriteMovedPaths(ctx, "", fx.spaceSlug, "a.md", "b.md", "file"); err != nil {
		t.Fatalf("empty spaceID should no-op: %v", err)
	}
	if err := svc.RewriteMovedPaths(ctx, "not-a-uuid", fx.spaceSlug, "a.md", "b.md", "file"); err != nil {
		t.Fatalf("invalid UUID spaceID should no-op: %v", err)
	}
	if err := svc.RewriteMovedPaths(ctx, fx.spaceID, fx.spaceSlug, "a.md", "a.md", "file"); err != nil {
		t.Fatalf("same path should no-op: %v", err)
	}

	// Seed backlinks and comments for:
	// 1) File move: docs/old.md -> docs/renamed.md (with anchors & duplicate-collision backlink!)
	// 2) Folder move: proj/2025 -> archive/2025 (with descendant file & untouched sibling proj/2025-extra)
	oldFileURI := "fdb://" + fx.spaceSlug + "/vfs/file/docs/old.md#L10"
	newFileURI := "fdb://" + fx.spaceSlug + "/vfs/file/docs/renamed.md#L10"
	targetDocURI := "fdb://" + fx.spaceSlug + "/vfs/file/docs/index.md"
	uuidURI := "fdb://" + fx.spaceSlug + "/vfs/file/" + uuid.NewString()

	descURI := "fdb://" + fx.spaceSlug + "/vfs/file/proj/2025/spec.pdf#page=2"
	siblingURI := "fdb://" + fx.spaceSlug + "/vfs/file/proj/2025-extra/spec.pdf"

	// Link A: oldFile -> targetDoc (will rewrite to newFile -> targetDoc)
	linkA, err := svc.AddBacklink(ctx, AddBacklinkInput{
		SpaceID:  fx.spaceID,
		FromURI:  oldFileURI,
		ToURI:    targetDocURI,
		Relation: "cites",
	})
	if err != nil {
		t.Fatalf("AddBacklink linkA: %v", err)
	}
	// Link B: targetDoc -> oldFile (tests to_uri rewrite)
	linkB, err := svc.AddBacklink(ctx, AddBacklinkInput{
		SpaceID:  fx.spaceID,
		FromURI:  targetDocURI,
		ToURI:    oldFileURI,
		Relation: "references",
	})
	if err != nil {
		t.Fatalf("AddBacklink linkB: %v", err)
	}
	// Link Dup: already exists at newFile -> targetDoc with relation "cites" -> moving linkA must deduplicate!
	if _, err := svc.AddBacklink(ctx, AddBacklinkInput{
		SpaceID:  fx.spaceID,
		FromURI:  newFileURI,
		ToURI:    targetDocURI,
		Relation: "cites",
	}); err != nil {
		t.Fatalf("AddBacklink dup: %v", err)
	}
	// Link Folder: descURI -> uuidURI and siblingURI -> uuidURI
	linkDesc, err := svc.AddBacklink(ctx, AddBacklinkInput{
		SpaceID: fx.spaceID,
		FromURI: descURI,
		ToURI:   uuidURI,
	})
	if err != nil {
		t.Fatalf("AddBacklink desc: %v", err)
	}
	linkSibling, err := svc.AddBacklink(ctx, AddBacklinkInput{
		SpaceID: fx.spaceID,
		FromURI: siblingURI,
		ToURI:   uuidURI,
	})
	if err != nil {
		t.Fatalf("AddBacklink sibling: %v", err)
	}

	// Comments on oldFileURI, descURI, and siblingURI
	cmOld, err := svc.CreateComment(ctx, CreateCommentInput{
		SpaceID:   fx.spaceID,
		TargetURI: oldFileURI,
		AuthorID:  fx.userA,
		Body:      "Comment on old file",
	})
	if err != nil {
		t.Fatalf("CreateComment old: %v", err)
	}
	cmDesc, err := svc.CreateComment(ctx, CreateCommentInput{
		SpaceID:   fx.spaceID,
		TargetURI: descURI,
		AuthorID:  fx.userA,
		Body:      "Comment on folder descendant",
	})
	if err != nil {
		t.Fatalf("CreateComment desc: %v", err)
	}
	cmSibling, err := svc.CreateComment(ctx, CreateCommentInput{
		SpaceID:   fx.spaceID,
		TargetURI: siblingURI,
		AuthorID:  fx.userA,
		Body:      "Comment on sibling",
	})
	if err != nil {
		t.Fatalf("CreateComment sibling: %v", err)
	}

	// Trigger file move via bus with SpaceID coming from evt.SpaceID (payload.SpaceID omitted) and empty kind (defaults to "file").
	fileMoveData, _ := json.Marshal(map[string]any{
		"space_slug": fx.spaceSlug,
		"from_path":  "docs/old.md",
		"to_path":    "docs/renamed.md",
	})
	if err := bus.Publish(ctx, drivers.Event{
		Type:    "vfs.entry.moved",
		Source:  "/core/kb/vfs",
		SpaceID: fx.spaceID,
		Data:    fileMoveData,
	}); err != nil {
		t.Fatalf("Publish file move: %v", err)
	}

	// Trigger folder move via bus.
	folderMoveData, _ := json.Marshal(map[string]any{
		"space_id":   fx.spaceID,
		"space_slug": fx.spaceSlug,
		"from_path":  "proj/2025",
		"to_path":    "archive/2025",
		"kind":       "folder",
	})
	if err := bus.Publish(ctx, drivers.Event{
		Type:   "vfs.entry.moved",
		Source: "/core/kb/vfs",
		Data:   folderMoveData,
	}); err != nil {
		t.Fatalf("Publish folder move: %v", err)
	}

	// Verify linkA was deleted due to duplicate collision with existing newFileURI -> targetDocURI.
	var linkAExists bool
	if err := fx.pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM space_file_links WHERE id = $1::uuid)`, linkA.ID).Scan(&linkAExists); err != nil {
		t.Fatalf("query linkA existence: %v", err)
	}
	if linkAExists {
		t.Fatalf("expected duplicate linkA %s to be deleted during rewrite", linkA.ID)
	}

	// Verify linkB.to_uri was rewritten to newFileURI.
	var gotLinkBTo string
	if err := fx.pool.QueryRow(ctx, `SELECT to_uri FROM space_file_links WHERE id = $1::uuid`, linkB.ID).Scan(&gotLinkBTo); err != nil {
		t.Fatalf("query linkB: %v", err)
	}
	if gotLinkBTo != newFileURI {
		t.Fatalf("expected linkB.to_uri=%q, got %q", newFileURI, gotLinkBTo)
	}

	// Verify linkDesc.from_uri was rewritten to archive/2025/spec.pdf#page=2, while linkSibling untouched.
	wantDescURI := "fdb://" + fx.spaceSlug + "/vfs/file/archive/2025/spec.pdf#page=2"
	var gotDescFrom, gotSiblingFrom string
	_ = fx.pool.QueryRow(ctx, `SELECT from_uri FROM space_file_links WHERE id = $1::uuid`, linkDesc.ID).Scan(&gotDescFrom)
	_ = fx.pool.QueryRow(ctx, `SELECT from_uri FROM space_file_links WHERE id = $1::uuid`, linkSibling.ID).Scan(&gotSiblingFrom)
	if gotDescFrom != wantDescURI {
		t.Fatalf("expected linkDesc.from_uri=%q, got %q", wantDescURI, gotDescFrom)
	}
	if gotSiblingFrom != siblingURI {
		t.Fatalf("expected linkSibling.from_uri untouched (%q), got %q", siblingURI, gotSiblingFrom)
	}

	// Verify comments were rewritten accurately.
	gotCmOld, err := svc.GetComment(ctx, cmOld.ID)
	if err != nil || gotCmOld.TargetURI != newFileURI {
		t.Fatalf("expected cmOld.TargetURI=%q, got %q (err=%v)", newFileURI, gotCmOld.TargetURI, err)
	}
	gotCmDesc, err := svc.GetComment(ctx, cmDesc.ID)
	if err != nil || gotCmDesc.TargetURI != wantDescURI {
		t.Fatalf("expected cmDesc.TargetURI=%q, got %q (err=%v)", wantDescURI, gotCmDesc.TargetURI, err)
	}
	gotCmSibling, err := svc.GetComment(ctx, cmSibling.ID)
	if err != nil || gotCmSibling.TargetURI != siblingURI {
		t.Fatalf("expected cmSibling.TargetURI=%q, got %q (err=%v)", siblingURI, gotCmSibling.TargetURI, err)
	}
}

func TestBacklinksValidationAnchorsAndSpaceGraph_PG17(t *testing.T) {
	fx := openCollabTestPG(t)
	ctx := context.Background()
	svc := NewService(fx.pool, nil)

	baseA := "fdb://" + fx.spaceSlug + "/vfs/file/docs/a.md"
	anchorA := baseA + "#sec1"
	baseB := "fdb://" + fx.spaceSlug + "/vfs/file/docs/b.md"
	anchorB := baseB + "#sec2"

	// Validation errors on AddBacklink
	if _, err := svc.AddBacklink(ctx, AddBacklinkInput{SpaceID: "bad", FromURI: baseA, ToURI: baseB}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("invalid space_id: expected ErrInvalidInput, got %v", err)
	}
	if _, err := svc.AddBacklink(ctx, AddBacklinkInput{SpaceID: fx.spaceID, FromURI: baseA, ToURI: "http://bad"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("invalid to_uri: expected ErrInvalidInput, got %v", err)
	}
	if _, err := svc.AddBacklink(ctx, AddBacklinkInput{SpaceID: fx.spaceID, FromURI: baseA, ToURI: baseB, Relation: strings.Repeat("r", 65)}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("long relation: expected ErrInvalidInput, got %v", err)
	}
	neg := float32(-0.5)
	if _, err := svc.AddBacklink(ctx, AddBacklinkInput{SpaceID: fx.spaceID, FromURI: baseA, ToURI: baseB, Weight: &neg}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("negative weight: expected ErrInvalidInput, got %v", err)
	}
	// Nonexistent space triggers FK 23503 -> ErrNotFound
	if _, err := svc.AddBacklink(ctx, AddBacklinkInput{SpaceID: uuid.NewString(), FromURI: baseA, ToURI: baseB}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("unknown space FK: expected ErrNotFound, got %v", err)
	}

	// Default relation ("references") + anchored link
	bl1, err := svc.AddBacklink(ctx, AddBacklinkInput{
		SpaceID: fx.spaceID,
		FromURI: anchorA,
		ToURI:   anchorB,
	})
	if err != nil {
		t.Fatalf("AddBacklink anchored failed: %v", err)
	}
	if bl1.Relation != DefaultBacklinkRelation || bl1.Weight != 1.0 {
		t.Fatalf("expected default relation/weight, got %+v", bl1)
	}

	// ListBacklinks with empty URI returns entire space graph
	spaceGraph, err := svc.ListBacklinks(ctx, fx.spaceID, "")
	if err != nil {
		t.Fatalf("ListBacklinks space-wide failed: %v", err)
	}
	if len(spaceGraph.Outbound) != 1 || len(spaceGraph.Edges) != 1 || len(spaceGraph.Nodes) != 2 {
		t.Fatalf("unexpected space-wide graph: %+v", spaceGraph)
	}

	// ListBacklinks with exact anchor
	exactGraph, err := svc.ListBacklinks(ctx, fx.spaceID, anchorA)
	if err != nil || len(exactGraph.Outbound) != 1 || len(exactGraph.Inbound) != 0 {
		t.Fatalf("ListBacklinks exact anchor: %+v err=%v", exactGraph, err)
	}

	// ListBacklinks with base URI (no anchor) matches anchored edges via split_part & stripAnchor
	baseGraph, err := svc.ListBacklinks(ctx, fx.spaceID, baseB)
	if err != nil || len(baseGraph.Inbound) != 1 || baseGraph.Inbound[0].ID != bl1.ID {
		t.Fatalf("ListBacklinks base URI should match anchored inbound: %+v err=%v", baseGraph, err)
	}

	// ListBacklinks validation errors
	if _, err := svc.ListBacklinks(ctx, "not-uuid", ""); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for invalid spaceID, got %v", err)
	}
	if _, err := svc.ListBacklinks(ctx, fx.spaceID, "http://invalid"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for invalid targetURI, got %v", err)
	}

	// DeleteBacklink validation & space-unscoped delete
	if err := svc.DeleteBacklink(ctx, fx.spaceID, "not-uuid"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for invalid linkID, got %v", err)
	}
	if err := svc.DeleteBacklink(ctx, "bad-space", bl1.ID); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for invalid spaceID, got %v", err)
	}
	if err := svc.DeleteBacklink(ctx, "", bl1.ID); err != nil {
		t.Fatalf("DeleteBacklink with empty spaceID failed: %v", err)
	}
}

func TestCommentsThreadingSearchInboxMentionsUpdateDelete_PG17(t *testing.T) {
	fx := openCollabTestPG(t)
	ctx := context.Background()
	bus := drivers.NewMemoryEventBus()
	defer func() { _ = bus.Close() }()

	var mu sync.Mutex
	var events []drivers.Event
	sub, err := bus.Subscribe("ext.collab.*", func(_ context.Context, evt drivers.Event) {
		mu.Lock()
		events = append(events, evt)
		mu.Unlock()
	})
	if err != nil {
		t.Fatalf("bus.Subscribe: %v", err)
	}
	defer sub.Unsubscribe()

	// Seed a second space in same org and a disabled user to verify isolation & status filtering.
	suffix := strings.ReplaceAll(uuid.NewString(), "-", "")[:8]
	var space2ID, disabledUserID string
	if err := fx.pool.QueryRow(ctx, `
		INSERT INTO spaces (org_id, owner_id, kind, slug, name, mount_path)
		VALUES ($1::uuid, $2::uuid, 'team', $3, 'Other Space', $4)
		RETURNING id::text
	`, fx.orgID, fx.userA, "collab-other-"+suffix, "/tmp/fdbase-test/other-"+suffix).Scan(&space2ID); err != nil {
		t.Fatalf("seed space2: %v", err)
	}
	if err := fx.pool.QueryRow(ctx, `
		INSERT INTO users (org_id, username, email, display_name, role, status)
		VALUES ($1::uuid, $2, $3, 'Disabled User', 'member', 'disabled')
		RETURNING id::text
	`, fx.orgID, "disabled_"+suffix, "disabled_"+suffix+"@test.local").Scan(&disabledUserID); err != nil {
		t.Fatalf("seed disabled user: %v", err)
	}

	svc := NewService(fx.pool, bus)
	docURI := "fdb://" + fx.spaceSlug + "/vfs/file/spec.md"
	anchoredURI := docURI + "#L42"

	// CreateComment validation errors
	if _, err := svc.CreateComment(ctx, CreateCommentInput{SpaceID: "bad", TargetURI: docURI, Body: "x"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("invalid spaceID: %v", err)
	}
	if _, err := svc.CreateComment(ctx, CreateCommentInput{SpaceID: fx.spaceID, OrgID: "bad", TargetURI: docURI, Body: "x"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("invalid orgID: %v", err)
	}
	if _, err := svc.CreateComment(ctx, CreateCommentInput{SpaceID: uuid.NewString(), TargetURI: docURI, Body: "x"}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("unknown space lookup: expected ErrNotFound, got %v", err)
	}
	if _, err := svc.CreateComment(ctx, CreateCommentInput{SpaceID: fx.spaceID, TargetURI: docURI, Body: "   "}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("empty body: %v", err)
	}
	if _, err := svc.CreateComment(ctx, CreateCommentInput{SpaceID: fx.spaceID, TargetURI: docURI, AuthorID: "bad", Body: "x"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("invalid authorID: %v", err)
	}
	if _, err := svc.CreateComment(ctx, CreateCommentInput{SpaceID: fx.spaceID, TargetURI: docURI, ParentID: "bad", Body: "x"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("invalid parentID: %v", err)
	}
	if _, err := svc.CreateComment(ctx, CreateCommentInput{SpaceID: fx.spaceID, TargetURI: docURI, ParentID: uuid.NewString(), Body: "x"}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("nonexistent parentID: %v", err)
	}
	if _, err := svc.CreateComment(ctx, CreateCommentInput{SpaceID: fx.spaceID, TargetURI: docURI, Body: "x", Mentions: []string{"bad"}}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("invalid mention UUID: %v", err)
	}
	if _, err := svc.CreateComment(ctx, CreateCommentInput{SpaceID: fx.spaceID, TargetURI: docURI, Body: "x", AnchorJSON: map[string]any{"fn": func() {}}}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("unmarshalable anchor_json: %v", err)
	}

	// Create root comment by userA mentioning userB
	root, err := svc.CreateComment(ctx, CreateCommentInput{
		OrgID:     fx.orgID,
		SpaceID:   fx.spaceID,
		TargetURI: anchoredURI,
		AuthorID:  fx.userA,
		Body:      "Alpha keyword review @Bob",
		Mentions:  []string{fx.userB},
	})
	if err != nil {
		t.Fatalf("CreateComment root: %v", err)
	}
	if len(root.MentionUsers) != 1 || root.MentionUsers[0].ID != fx.userB || root.MentionUsers[0].DisplayName != "Bob Collab" {
		t.Fatalf("expected hydrated MentionUsers for userB, got %+v", root.MentionUsers)
	}

	// Reply in another space must fail with ErrInvalidInput
	if _, err := svc.CreateComment(ctx, CreateCommentInput{
		SpaceID:   space2ID,
		TargetURI: "fdb://collab-other-" + suffix + "/vfs/file/x.md",
		ParentID:  root.ID,
		AuthorID:  fx.userB,
		Body:      "cross-space reply",
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for cross-space parent reply, got %v", err)
	}

	// Valid threaded reply by userB mentioning userA
	reply, err := svc.CreateComment(ctx, CreateCommentInput{
		SpaceID:   fx.spaceID,
		TargetURI: anchoredURI,
		ParentID:  root.ID,
		AuthorID:  fx.userB,
		Body:      "Beta follow-up @Alice",
		Mentions:  []string{fx.userA},
	})
	if err != nil {
		t.Fatalf("CreateComment reply: %v", err)
	}

	// Comment in space2 mentioning userB (used to verify SearchComments & ListMentionsInbox)
	otherComment, err := svc.CreateComment(ctx, CreateCommentInput{
		SpaceID:   space2ID,
		TargetURI: "fdb://collab-other-" + suffix + "/vfs/file/budget.xlsx",
		AuthorID:  fx.userA,
		Body:      "Gamma budget check @Bob",
		Mentions:  []string{fx.userB},
	})
	if err != nil {
		t.Fatalf("CreateComment otherComment: %v", err)
	}

	// ListCommentsFiltered: anchored exact, ReplyCount hydrated, resolved true/false
	allInSpace, err := svc.ListCommentsFiltered(ctx, ListCommentsFilter{SpaceID: fx.spaceID, TargetURI: anchoredURI})
	if err != nil || len(allInSpace) != 2 {
		t.Fatalf("expected 2 comments on anchoredURI, got %+v err=%v", allInSpace, err)
	}
	if allInSpace[0].ID != root.ID || allInSpace[0].ReplyCount != 1 {
		t.Fatalf("expected root ReplyCount=1, got %+v", allInSpace[0])
	}

	// Validation on ListCommentsFiltered
	if _, err := svc.ListCommentsFiltered(ctx, ListCommentsFilter{SpaceID: "bad"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("invalid spaceID in ListCommentsFiltered: %v", err)
	}
	if _, err := svc.ListCommentsFiltered(ctx, ListCommentsFilter{SpaceID: fx.spaceID, TargetURI: "http://bad"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("invalid targetURI in ListCommentsFiltered: %v", err)
	}

	// Resolve root, then filter resolved=true and resolved=false
	if _, err := svc.ResolveComment(ctx, root.ID); err != nil {
		t.Fatalf("ResolveComment root: %v", err)
	}
	if _, err := svc.ResolveComment(ctx, "bad"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("ResolveComment bad UUID: %v", err)
	}
	if _, err := svc.ResolveComment(ctx, uuid.NewString()); !errors.Is(err, ErrNotFound) {
		t.Fatalf("ResolveComment unknown: %v", err)
	}
	if _, err := svc.GetComment(ctx, "bad"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("GetComment bad UUID: %v", err)
	}
	if _, err := svc.GetComment(ctx, uuid.NewString()); !errors.Is(err, ErrNotFound) {
		t.Fatalf("GetComment unknown: %v", err)
	}

	tVal, fVal := true, false
	resolvedOnly, err := svc.ListCommentsFiltered(ctx, ListCommentsFilter{SpaceID: fx.spaceID, Resolved: &tVal})
	if err != nil || len(resolvedOnly) != 1 || resolvedOnly[0].ID != root.ID {
		t.Fatalf("resolved=true filter failed: %+v err=%v", resolvedOnly, err)
	}
	openOnly, err := svc.ListCommentsFiltered(ctx, ListCommentsFilter{SpaceID: fx.spaceID, Resolved: &fVal})
	if err != nil || len(openOnly) != 1 || openOnly[0].ID != reply.ID {
		t.Fatalf("resolved=false filter failed: %+v err=%v", openOnly, err)
	}

	// SearchComments: nil/empty/invalid spaceIDs, limit clamping, keyword & author search, space scoping
	if got, err := (*Service)(nil).SearchComments(ctx, []string{fx.spaceID}, "Alpha", 10); err != nil || len(got) != 0 {
		t.Fatalf("nil Service SearchComments: got=%v err=%v", got, err)
	}
	if got, err := svc.SearchComments(ctx, nil, "Alpha", 10); err != nil || len(got) != 0 {
		t.Fatalf("empty spaceIDs SearchComments: got=%v err=%v", got, err)
	}
	if got, err := svc.SearchComments(ctx, []string{"not-a-uuid"}, "Alpha", 10); err != nil || len(got) != 0 {
		t.Fatalf("invalid spaceIDs SearchComments: got=%v err=%v", got, err)
	}
	// Query matching body in space1 only (must NOT return Gamma from space2)
	s1, err := svc.SearchComments(ctx, []string{fx.spaceID}, "Alpha", 0)
	if err != nil || len(s1) != 1 || s1[0].ID != root.ID {
		t.Fatalf("SearchComments body match failed: %+v err=%v", s1, err)
	}
	// Empty query across both spaces with limit > 100 clamped
	sAll, err := svc.SearchComments(ctx, []string{fx.spaceID, space2ID}, "", 500)
	if err != nil || len(sAll) != 3 {
		t.Fatalf("SearchComments multi-space expected 3, got %d err=%v", len(sAll), err)
	}
	// Query matching target_uri in space2
	sURI, err := svc.SearchComments(ctx, []string{fx.spaceID, space2ID}, "budget.xlsx", 10)
	if err != nil || len(sURI) != 1 || sURI[0].ID != otherComment.ID {
		t.Fatalf("SearchComments URI match failed: %+v err=%v", sURI, err)
	}

	// ListMentionsInbox: invalid inputs, onlyOpen=false vs onlyOpen=true, limit clamp
	if _, err := svc.ListMentionsInbox(ctx, "bad", fx.userB, false, 10); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("ListMentionsInbox bad orgID: %v", err)
	}
	if _, err := svc.ListMentionsInbox(ctx, fx.orgID, "bad", false, 10); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("ListMentionsInbox bad userID: %v", err)
	}
	inboxAll, err := svc.ListMentionsInbox(ctx, fx.orgID, fx.userB, false, 0)
	if err != nil || len(inboxAll) != 2 {
		t.Fatalf("ListMentionsInbox all expected 2 (root + otherComment), got %d err=%v", len(inboxAll), err)
	}
	inboxOpen, err := svc.ListMentionsInbox(ctx, fx.orgID, fx.userB, true, 500)
	if err != nil || len(inboxOpen) != 1 || inboxOpen[0].ID != otherComment.ID {
		t.Fatalf("ListMentionsInbox onlyOpen expected [otherComment], got %+v err=%v", inboxOpen, err)
	}

	// ListMentionableUsers: invalid orgID, all active (excludes disabled), filtered query
	if _, err := svc.ListMentionableUsers(ctx, "bad", "", 10); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("ListMentionableUsers bad orgID: %v", err)
	}
	allUsers, err := svc.ListMentionableUsers(ctx, fx.orgID, "", 0)
	if err != nil || len(allUsers) != 2 {
		t.Fatalf("ListMentionableUsers active expected 2 (excluding disabled %s), got %+v err=%v", disabledUserID, allUsers, err)
	}
	for _, u := range allUsers {
		if u.ID == disabledUserID {
			t.Fatalf("disabled user must not appear in mentionable users")
		}
	}
	bobUsers, err := svc.ListMentionableUsers(ctx, fx.orgID, "bob", 500)
	if err != nil || len(bobUsers) != 1 || bobUsers[0].ID != fx.userB {
		t.Fatalf("ListMentionableUsers query 'bob' failed: %+v err=%v", bobUsers, err)
	}

	// UpdateComment: validation, forbidden, author edit, admin resolve/unresolve
	newBody := "Updated root body"
	emptyBody := "   "
	if _, err := svc.UpdateComment(ctx, "bad", fx.userA, false, UpdateCommentInput{Body: &newBody}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("UpdateComment bad UUID: %v", err)
	}
	if _, err := svc.UpdateComment(ctx, uuid.NewString(), fx.userA, true, UpdateCommentInput{Body: &newBody}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("UpdateComment not found: %v", err)
	}
	if _, err := svc.UpdateComment(ctx, root.ID, fx.userB, false, UpdateCommentInput{Body: &newBody}); !errors.Is(err, ErrForbidden) {
		t.Fatalf("UpdateComment non-author non-admin expected ErrForbidden, got %v", err)
	}
	if _, err := svc.UpdateComment(ctx, root.ID, "", false, UpdateCommentInput{Body: &newBody}); !errors.Is(err, ErrForbidden) {
		t.Fatalf("UpdateComment empty actor non-admin expected ErrForbidden, got %v", err)
	}
	if _, err := svc.UpdateComment(ctx, root.ID, fx.userA, false, UpdateCommentInput{Body: &emptyBody}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("UpdateComment empty body expected ErrInvalidInput, got %v", err)
	}
	// Author edits body + unresolves
	upd1, err := svc.UpdateComment(ctx, root.ID, fx.userA, false, UpdateCommentInput{Body: &newBody, Resolved: &fVal})
	if err != nil || upd1.Body != newBody || upd1.ResolvedAt != nil {
		t.Fatalf("UpdateComment author unresolve failed: %+v err=%v", upd1, err)
	}
	// Admin resolves via UpdateComment
	upd2, err := svc.UpdateComment(ctx, root.ID, fx.userB, true, UpdateCommentInput{Resolved: &tVal})
	if err != nil || upd2.ResolvedAt == nil {
		t.Fatalf("UpdateComment admin resolve failed: %+v err=%v", upd2, err)
	}

	// DeleteComment: validation, forbidden, author delete, admin delete
	if err := svc.DeleteComment(ctx, "bad", fx.userA, false); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("DeleteComment bad UUID: %v", err)
	}
	if err := svc.DeleteComment(ctx, uuid.NewString(), fx.userA, true); !errors.Is(err, ErrNotFound) {
		t.Fatalf("DeleteComment not found: %v", err)
	}
	if err := svc.DeleteComment(ctx, reply.ID, fx.userA, false); !errors.Is(err, ErrForbidden) {
		t.Fatalf("DeleteComment non-author non-admin expected ErrForbidden, got %v", err)
	}
	// Author deletes reply
	if err := svc.DeleteComment(ctx, reply.ID, fx.userB, false); err != nil {
		t.Fatalf("DeleteComment author failed: %v", err)
	}
	if _, err := svc.GetComment(ctx, reply.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected reply deleted from DB, got %v", err)
	}
	// Admin deletes otherComment
	if err := svc.DeleteComment(ctx, otherComment.ID, fx.userB, true); err != nil {
		t.Fatalf("DeleteComment admin failed: %v", err)
	}

	// Verify CloudEvents included updated and deleted events
	mu.Lock()
	defer mu.Unlock()
	hasUpdated, hasDeleted := false, false
	for _, ev := range events {
		if ev.Type == EventCommentUpdated {
			hasUpdated = true
		}
		if ev.Type == EventCommentDeleted {
			hasDeleted = true
		}
	}
	if !hasUpdated || !hasDeleted {
		t.Fatalf("expected comment.updated and comment.deleted CloudEvents, got %+v", events)
	}
}

func TestDashboardWidgetsValidationAndIsolation_PG17(t *testing.T) {
	fx := openCollabTestPG(t)
	ctx := context.Background()
	svc := NewService(fx.pool, nil)

	// ListWidgets validation
	if _, err := svc.ListWidgets(ctx, "bad", fx.userA); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("ListWidgets bad orgID: %v", err)
	}
	if _, err := svc.ListWidgets(ctx, fx.orgID, "bad"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("ListWidgets bad userID: %v", err)
	}

	// UpsertWidget validation
	if _, err := svc.UpsertWidget(ctx, UpsertWidgetInput{OrgID: "bad", UserID: fx.userA, Kind: "k"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("UpsertWidget bad orgID: %v", err)
	}
	if _, err := svc.UpsertWidget(ctx, UpsertWidgetInput{OrgID: fx.orgID, UserID: "bad", Kind: "k"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("UpsertWidget bad userID: %v", err)
	}
	if _, err := svc.UpsertWidget(ctx, UpsertWidgetInput{ID: "bad", OrgID: fx.orgID, UserID: fx.userA, Kind: "k"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("UpsertWidget bad ID: %v", err)
	}
	if _, err := svc.UpsertWidget(ctx, UpsertWidgetInput{OrgID: fx.orgID, UserID: fx.userA, Kind: "   "}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("UpsertWidget empty kind: %v", err)
	}
	if _, err := svc.UpsertWidget(ctx, UpsertWidgetInput{OrgID: fx.orgID, UserID: fx.userA, Kind: strings.Repeat("k", 65)}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("UpsertWidget long kind: %v", err)
	}
	if _, err := svc.UpsertWidget(ctx, UpsertWidgetInput{OrgID: fx.orgID, UserID: fx.userA, Kind: "k", LayoutJSON: map[string]any{"fn": func() {}}}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("UpsertWidget bad layout_json: %v", err)
	}
	if _, err := svc.UpsertWidget(ctx, UpsertWidgetInput{OrgID: fx.orgID, UserID: fx.userA, Kind: "k", ConfigJSON: map[string]any{"fn": func() {}}}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("UpsertWidget bad config_json: %v", err)
	}

	// Nil LayoutJSON/ConfigJSON default to empty maps and position ordering works.
	wSecond, err := svc.UpsertWidget(ctx, UpsertWidgetInput{
		OrgID:    fx.orgID,
		UserID:   fx.userA,
		Kind:     "mentions_inbox",
		Position: 2,
	})
	if err != nil {
		t.Fatalf("UpsertWidget nil maps: %v", err)
	}
	if wSecond.LayoutJSON == nil || wSecond.ConfigJSON == nil {
		t.Fatalf("expected non-nil default maps, got %+v", wSecond)
	}
	wFirst, err := svc.UpsertWidget(ctx, UpsertWidgetInput{
		OrgID:    fx.orgID,
		UserID:   fx.userA,
		Kind:     "recent_files",
		Position: 1,
	})
	if err != nil {
		t.Fatalf("UpsertWidget wFirst: %v", err)
	}
	listed, err := svc.ListWidgets(ctx, fx.orgID, fx.userA)
	if err != nil || len(listed) != 2 || listed[0].ID != wFirst.ID || listed[1].ID != wSecond.ID {
		t.Fatalf("expected widgets sorted by position [wFirst, wSecond], got %+v err=%v", listed, err)
	}

	// DeleteWidget validation & cross-user isolation
	if err := svc.DeleteWidget(ctx, "bad", fx.userA, wFirst.ID); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("DeleteWidget bad orgID: %v", err)
	}
	if err := svc.DeleteWidget(ctx, fx.orgID, "bad", wFirst.ID); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("DeleteWidget bad userID: %v", err)
	}
	if err := svc.DeleteWidget(ctx, fx.orgID, fx.userA, "bad"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("DeleteWidget bad widgetID: %v", err)
	}
	if err := svc.DeleteWidget(ctx, fx.orgID, fx.userB, wFirst.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("cross-user DeleteWidget expected ErrNotFound, got %v", err)
	}
}

func TestCollabHelpersUnit(t *testing.T) {
	// mapPGError branches
	if err := mapPGError(&pgconn.PgError{Code: "23505", Message: "dup"}, "op"); !errors.Is(err, ErrConflict) {
		t.Fatalf("23505 expected ErrConflict, got %v", err)
	}
	if err := mapPGError(&pgconn.PgError{Code: "23503", Message: "fk"}, "op"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("23503 expected ErrNotFound, got %v", err)
	}
	if err := mapPGError(&pgconn.PgError{Code: "23514", Message: "chk"}, "op"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("23514 expected ErrInvalidInput, got %v", err)
	}
	if err := mapPGError(&pgconn.PgError{Code: "22P02", Message: "uuid"}, "op"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("22P02 expected ErrInvalidInput, got %v", err)
	}
	rawErr := errors.New("boom")
	if err := mapPGError(rawErr, "op"); !errors.Is(err, rawErr) || !strings.Contains(err.Error(), "collab: op:") {
		t.Fatalf("generic error expected wrapped boom, got %v", err)
	}

	// decodeJSONMap branches
	if m := decodeJSONMap(nil); m == nil || len(m) != 0 {
		t.Fatalf("decodeJSONMap(nil): %+v", m)
	}
	if m := decodeJSONMap([]byte("not-json")); m == nil || len(m) != 0 {
		t.Fatalf("decodeJSONMap(invalid): %+v", m)
	}
	if m := decodeJSONMap([]byte("null")); m == nil || len(m) != 0 {
		t.Fatalf("decodeJSONMap(null): %+v", m)
	}
	if m := decodeJSONMap([]byte(`{"a":1}`)); m["a"] != float64(1) {
		t.Fatalf("decodeJSONMap(valid): %+v", m)
	}

	// ValidateFDBURI branches
	if _, err := ValidateFDBURI(""); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("ValidateFDBURI empty: %v", err)
	}
	if _, err := ValidateFDBURI(" fdb://eng/vfs/file/a.md"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("ValidateFDBURI leading space: %v", err)
	}
	if _, err := ValidateFDBURI("https://example.com"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("ValidateFDBURI non-fdb: %v", err)
	}

	// validateUUID branches
	if _, err := validateUUID("id", "", true); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("validateUUID empty required: %v", err)
	}
	if got, err := validateUUID("id", "", false); err != nil || got != "" {
		t.Fatalf("validateUUID empty optional: got=%q err=%v", got, err)
	}

	// stripAnchor branches
	if got := stripAnchor("fdb://eng/vfs/file/a.md#L1"); got != "fdb://eng/vfs/file/a.md" {
		t.Fatalf("stripAnchor with fragment: %q", got)
	}
	if got := stripAnchor("fdb://eng/vfs/file/a.md"); got != "fdb://eng/vfs/file/a.md" {
		t.Fatalf("stripAnchor without fragment: %q", got)
	}
}
