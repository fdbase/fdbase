package collab

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/ext/registry"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/internal/storage"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

type collabPGFixture struct {
	pool      *pgxpool.Pool
	orgID     string
	spaceID   string
	spaceSlug string
	userA     string
	userB     string
}

func openCollabTestPG(t *testing.T) collabPGFixture {
	t.Helper()
	dsn := strings.TrimSpace(os.Getenv("FDBASE_DATABASE_URL"))
	if dsn == "" {
		dsn = strings.TrimSpace(os.Getenv("DATABASE_URL"))
	}
	if dsn == "" {
		t.Skip("DATABASE_URL not set; skipping PostgreSQL 17 integration test")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatalf("pgxpool.New failed: %v", err)
	}
	t.Cleanup(pool.Close)

	if err := pool.Ping(ctx); err != nil {
		t.Fatalf("postgres ping failed: %v", err)
	}
	if err := storage.Migrate(ctx, pool); err != nil {
		t.Fatalf("kernel storage.Migrate failed: %v", err)
	}
	if err := Migrate(ctx, pool); err != nil {
		t.Fatalf("collab.Migrate failed: %v", err)
	}
	// Verify second migration call is completely idempotent.
	if err := Migrate(ctx, pool); err != nil {
		t.Fatalf("second collab.Migrate failed: %v", err)
	}

	suffix := strings.ReplaceAll(uuid.NewString(), "-", "")[:10]
	orgSlug := "collab-org-" + suffix
	spaceSlug := "collab-space-" + suffix

	var orgID, userA, userB, spaceID string
	if err := pool.QueryRow(ctx, `
		INSERT INTO organizations (slug, name, mode, base_currency, default_locale, default_timezone)
		VALUES ($1, $2, 'enterprise', 'USD', 'en', 'UTC')
		RETURNING id::text
	`, orgSlug, "Collab Test Org "+suffix).Scan(&orgID); err != nil {
		t.Fatalf("seed org: %v", err)
	}
	if err := pool.QueryRow(ctx, `
		INSERT INTO users (org_id, username, email, display_name, role, status)
		VALUES ($1::uuid, $2, $3, 'Alice Collab', 'owner', 'active')
		RETURNING id::text
	`, orgID, "collab_a_"+suffix, "collab_a_"+suffix+"@test.local").Scan(&userA); err != nil {
		t.Fatalf("seed userA: %v", err)
	}
	if err := pool.QueryRow(ctx, `
		INSERT INTO users (org_id, username, email, display_name, role, status)
		VALUES ($1::uuid, $2, $3, 'Bob Collab', 'member', 'active')
		RETURNING id::text
	`, orgID, "collab_b_"+suffix, "collab_b_"+suffix+"@test.local").Scan(&userB); err != nil {
		t.Fatalf("seed userB: %v", err)
	}
	if err := pool.QueryRow(ctx, `
		INSERT INTO spaces (org_id, owner_id, kind, slug, name, mount_path)
		VALUES ($1::uuid, $2::uuid, 'team', $3, 'Collab Test Space', $4)
		RETURNING id::text
	`, orgID, userA, spaceSlug, "/tmp/fdbase-test/"+spaceSlug).Scan(&spaceID); err != nil {
		t.Fatalf("seed space: %v", err)
	}

	t.Cleanup(func() {
		cleanCtx, cleanCancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cleanCancel()
		_, _ = pool.Exec(cleanCtx, `DELETE FROM organizations WHERE id = $1::uuid`, orgID)
	})

	return collabPGFixture{
		pool:      pool,
		orgID:     orgID,
		spaceID:   spaceID,
		spaceSlug: spaceSlug,
		userA:     userA,
		userB:     userB,
	}
}

func TestModuleManifestAndRegistry(t *testing.T) {
	bus := drivers.NewMemoryEventBus()
	defer func() { _ = bus.Close() }()

	mod := NewModule(nil, bus)
	manifest := mod.Manifest()
	if err := manifest.Validate(); err != nil {
		t.Fatalf("Manifest.Validate() failed: %v", err)
	}
	if manifest.SchemaVersion != extsdk.SchemaVersionV1 {
		t.Fatalf("expected schemaVersion %q, got %q", extsdk.SchemaVersionV1, manifest.SchemaVersion)
	}
	if manifest.ID != "fdbase.collab" || manifest.Slug != "collab" {
		t.Fatalf("unexpected id/slug: %s / %s", manifest.ID, manifest.Slug)
	}
	if manifest.Storage == nil || manifest.Storage.PGIsolation != extsdk.IsolationModuleNamespace {
		t.Fatalf("unexpected storage spec: %+v", manifest.Storage)
	}

	reg := registry.New()
	if err := reg.Register(mod); err != nil {
		t.Fatalf("registry.Register(mod) failed: %v", err)
	}

	ctx := context.Background()
	if err := mod.Init(ctx, nil); err != nil {
		t.Fatalf("Init failed: %v", err)
	}
	if err := mod.Start(ctx); err != nil {
		t.Fatalf("Start failed: %v", err)
	}
	if h := mod.Health(ctx); !h.Healthy || h.State != "ready" {
		t.Fatalf("expected healthy ready status, got %+v", h)
	}
	if err := mod.Stop(ctx); err != nil {
		t.Fatalf("Stop failed: %v", err)
	}
	if h := mod.Health(ctx); !h.Healthy || h.State != "stopped" {
		t.Fatalf("expected healthy stopped status, got %+v", h)
	}
}

func TestBacklinksBidirectionalGraphAndDeletion_PG17(t *testing.T) {
	fx := openCollabTestPG(t)
	ctx := context.Background()
	bus := drivers.NewMemoryEventBus()
	defer func() { _ = bus.Close() }()

	svc := NewService(fx.pool, bus)

	// Confirm module_schema_migrations recorded collab.
	var migRecorded bool
	if err := fx.pool.QueryRow(ctx, `
		SELECT EXISTS(
			SELECT 1 FROM module_schema_migrations
			WHERE module_slug = 'collab' AND version = '0001_mod_collab.sql'
		)
	`).Scan(&migRecorded); err != nil || !migRecorded {
		t.Fatalf("expected collab migration recorded, got %v (err=%v)", migRecorded, err)
	}

	targetURI := "fdb://" + fx.spaceSlug + "/vfs/file/" + uuid.NewString()
	fromDocURI := "fdb://" + fx.spaceSlug + "/vfs/file/" + uuid.NewString()
	toTableURI := "fdb://" + fx.spaceSlug + "/base/record/" + uuid.NewString() + "/" + uuid.NewString()

	// Empty graph must serialize slices as [] (never null).
	emptyGraph, err := svc.ListBacklinks(ctx, fx.spaceID, targetURI)
	if err != nil {
		t.Fatalf("ListBacklinks empty failed: %v", err)
	}
	rawEmpty, _ := json.Marshal(emptyGraph)
	if strings.Contains(string(rawEmpty), ":null") {
		t.Fatalf("expected non-null empty arrays in BacklinkGraph JSON, got %s", string(rawEmpty))
	}

	// Reject invalid URIs and self-links.
	if _, err := svc.AddBacklink(ctx, AddBacklinkInput{
		SpaceID: fx.spaceID,
		FromURI: "https://evil.example/doc",
		ToURI:   targetURI,
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for non-fdb URI, got %v", err)
	}
	if _, err := svc.AddBacklink(ctx, AddBacklinkInput{
		SpaceID: fx.spaceID,
		FromURI: "fdb://" + fx.spaceSlug + "/vfs/file/../escape",
		ToURI:   targetURI,
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for traversal URI, got %v", err)
	}
	if _, err := svc.AddBacklink(ctx, AddBacklinkInput{
		SpaceID: fx.spaceID,
		FromURI: targetURI,
		ToURI:   targetURI,
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for self-loop, got %v", err)
	}

	// Create inbound (fromDoc -> target) and outbound (target -> toTable) links.
	w1 := float32(1.5)
	inLink, err := svc.AddBacklink(ctx, AddBacklinkInput{
		SpaceID:  fx.spaceID,
		FromURI:  fromDocURI,
		ToURI:    targetURI,
		Relation: "cites",
		Weight:   &w1,
	})
	if err != nil {
		t.Fatalf("AddBacklink inbound failed: %v", err)
	}
	outLink, err := svc.AddBacklink(ctx, AddBacklinkInput{
		SpaceID:  fx.spaceID,
		FromURI:  targetURI,
		ToURI:    toTableURI,
		Relation: "extracts_to",
	})
	if err != nil {
		t.Fatalf("AddBacklink outbound failed: %v", err)
	}

	// Idempotent upsert on same (space_id, from_uri, to_uri, relation) updates weight.
	w2 := float32(2.5)
	updatedLink, err := svc.AddBacklink(ctx, AddBacklinkInput{
		SpaceID:  fx.spaceID,
		FromURI:  fromDocURI,
		ToURI:    targetURI,
		Relation: "cites",
		Weight:   &w2,
	})
	if err != nil {
		t.Fatalf("AddBacklink upsert failed: %v", err)
	}
	if updatedLink.ID != inLink.ID || updatedLink.Weight != 2.5 {
		t.Fatalf("expected updated link id=%s weight=2.5, got id=%s weight=%v", inLink.ID, updatedLink.ID, updatedLink.Weight)
	}

	graph, err := svc.ListBacklinks(ctx, fx.spaceID, targetURI)
	if err != nil {
		t.Fatalf("ListBacklinks failed: %v", err)
	}
	if len(graph.Inbound) != 1 || graph.Inbound[0].ID != inLink.ID {
		t.Fatalf("expected 1 inbound link, got %+v", graph.Inbound)
	}
	if len(graph.Outbound) != 1 || graph.Outbound[0].ID != outLink.ID {
		t.Fatalf("expected 1 outbound link, got %+v", graph.Outbound)
	}
	if len(graph.Nodes) != 3 || len(graph.Edges) != 2 {
		t.Fatalf("expected 3 nodes and 2 edges, got nodes=%d edges=%d", len(graph.Nodes), len(graph.Edges))
	}

	foundTargetNode := false
	for _, n := range graph.Nodes {
		if n.URI == targetURI {
			foundTargetNode = true
			if n.InDegree != 1 || n.OutDegree != 1 || n.Provider != "vfs" || n.Kind != "file" {
				t.Fatalf("unexpected target node metadata: %+v", n)
			}
		}
	}
	if !foundTargetNode {
		t.Fatalf("target node %s missing from graph.Nodes", targetURI)
	}

	// Delete backlink and verify removal.
	if err := svc.DeleteBacklink(ctx, fx.spaceID, outLink.ID); err != nil {
		t.Fatalf("DeleteBacklink failed: %v", err)
	}
	if err := svc.DeleteBacklink(ctx, fx.spaceID, outLink.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound on second delete, got %v", err)
	}

	afterDel, err := svc.ListBacklinks(ctx, fx.spaceID, targetURI)
	if err != nil {
		t.Fatalf("ListBacklinks after delete failed: %v", err)
	}
	if len(afterDel.Inbound) != 1 || len(afterDel.Outbound) != 0 {
		t.Fatalf("expected 1 inbound and 0 outbound after delete, got in=%d out=%d", len(afterDel.Inbound), len(afterDel.Outbound))
	}
}

func TestCommentsCloudEventMentionsAndResolve_PG17(t *testing.T) {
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
		t.Fatalf("bus.Subscribe failed: %v", err)
	}
	defer sub.Unsubscribe()

	svc := NewService(fx.pool, bus)
	baseURI := "fdb://" + fx.spaceSlug + "/vfs/file/" + uuid.NewString()
	anchoredURI := baseURI + "#page=3&bbox=120,340,480,390"

	// Empty list must return [] not null.
	empty, err := svc.ListComments(ctx, fx.spaceID, baseURI)
	if err != nil {
		t.Fatalf("ListComments empty failed: %v", err)
	}
	if empty == nil || len(empty) != 0 {
		t.Fatalf("expected non-nil empty slice, got %#v", empty)
	}

	// Reject non-fdb target_uri.
	if _, err := svc.CreateComment(ctx, CreateCommentInput{
		SpaceID:   fx.spaceID,
		TargetURI: "http://example.com/file.pdf",
		AuthorID:  fx.userA,
		Body:      "invalid uri",
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for invalid target_uri, got %v", err)
	}

	created, err := svc.CreateComment(ctx, CreateCommentInput{
		SpaceID:    fx.spaceID,
		TargetURI:  anchoredURI,
		AnchorJSON: map[string]any{"page": 3, "bbox": []int{120, 340, 480, 390}},
		AuthorID:   fx.userA,
		Body:       "@Bob please verify unit price on page 3",
		Mentions:   []string{fx.userB, fx.userB}, // duplicate should deduplicate
	})
	if err != nil {
		t.Fatalf("CreateComment failed: %v", err)
	}
	if created.OrgID != fx.orgID || created.AuthorID != fx.userA {
		t.Fatalf("unexpected org/author: %+v", created)
	}
	if len(created.Mentions) != 1 || created.Mentions[0] != fx.userB {
		t.Fatalf("expected deduplicated mention [%s], got %+v", fx.userB, created.Mentions)
	}
	if created.ResolvedAt != nil {
		t.Fatalf("expected unresolved comment initially")
	}

	// Querying base URI (without anchor) should return anchored comments on the same resource.
	listed, err := svc.ListComments(ctx, fx.spaceID, baseURI)
	if err != nil {
		t.Fatalf("ListComments by base URI failed: %v", err)
	}
	if len(listed) != 1 || listed[0].ID != created.ID {
		t.Fatalf("expected 1 comment matching base URI, got %+v", listed)
	}

	// Resolve comment and verify idempotency.
	resolved, err := svc.ResolveComment(ctx, created.ID)
	if err != nil {
		t.Fatalf("ResolveComment failed: %v", err)
	}
	if resolved.ResolvedAt == nil {
		t.Fatalf("expected resolved_at to be populated")
	}
	resolvedAgain, err := svc.ResolveComment(ctx, created.ID)
	if err != nil {
		t.Fatalf("second ResolveComment failed: %v", err)
	}
	if !resolvedAgain.ResolvedAt.Equal(*resolved.ResolvedAt) {
		t.Fatalf("expected idempotent resolved_at timestamp")
	}

	mu.Lock()
	defer mu.Unlock()
	if len(events) != 2 {
		t.Fatalf("expected 2 CloudEvents (created + resolved), got %d: %+v", len(events), events)
	}
	if events[0].Type != EventCommentCreated || events[0].Source != ModuleID || events[0].SubjectURI != anchoredURI {
		t.Fatalf("unexpected created CloudEvent: %+v", events[0])
	}
	if events[1].Type != EventCommentResolved {
		t.Fatalf("unexpected resolved CloudEvent: %+v", events[1])
	}
}

func TestDashboardWidgetsCRUD_PG17(t *testing.T) {
	fx := openCollabTestPG(t)
	ctx := context.Background()
	svc := NewService(fx.pool, nil)

	// Empty list returns non-nil [].
	initial, err := svc.ListWidgets(ctx, fx.orgID, fx.userA)
	if err != nil {
		t.Fatalf("ListWidgets empty failed: %v", err)
	}
	if initial == nil || len(initial) != 0 {
		t.Fatalf("expected empty non-nil slice, got %#v", initial)
	}
	raw, _ := json.Marshal(initial)
	if string(raw) != "[]" {
		t.Fatalf("expected JSON [], got %s", string(raw))
	}

	w1, err := svc.UpsertWidget(ctx, UpsertWidgetInput{
		OrgID:      fx.orgID,
		UserID:     fx.userA,
		Kind:       "kpi_metric",
		LayoutJSON: map[string]any{"x": 0, "y": 0, "w": 6, "h": 4},
		ConfigJSON: map[string]any{"title": "Q3 Margin", "metric": "gross_margin"},
		Position:   1,
	})
	if err != nil {
		t.Fatalf("UpsertWidget create failed: %v", err)
	}

	// Update existing widget by ID.
	w1Updated, err := svc.UpsertWidget(ctx, UpsertWidgetInput{
		ID:         w1.ID,
		OrgID:      fx.orgID,
		UserID:     fx.userA,
		Kind:       "kpi_metric",
		LayoutJSON: map[string]any{"x": 2, "y": 0, "w": 8, "h": 4},
		ConfigJSON: map[string]any{"title": "Q3 Margin Updated"},
		Position:   0,
	})
	if err != nil {
		t.Fatalf("UpsertWidget update failed: %v", err)
	}
	if w1Updated.ID != w1.ID || w1Updated.Position != 0 {
		t.Fatalf("unexpected updated widget: %+v", w1Updated)
	}

	// Another user must not overwrite userA's widget by ID.
	if _, err := svc.UpsertWidget(ctx, UpsertWidgetInput{
		ID:     w1.ID,
		OrgID:  fx.orgID,
		UserID: fx.userB,
		Kind:   "hijacked",
	}); !errors.Is(err, ErrConflict) {
		t.Fatalf("expected ErrConflict when another user upserts existing widget ID, got %v", err)
	}

	list, err := svc.ListWidgets(ctx, fx.orgID, fx.userA)
	if err != nil {
		t.Fatalf("ListWidgets failed: %v", err)
	}
	if len(list) != 1 || list[0].ID != w1.ID {
		t.Fatalf("expected 1 widget, got %+v", list)
	}

	if err := svc.DeleteWidget(ctx, fx.orgID, fx.userA, w1.ID); err != nil {
		t.Fatalf("DeleteWidget failed: %v", err)
	}
	if err := svc.DeleteWidget(ctx, fx.orgID, fx.userA, w1.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound on second delete, got %v", err)
	}
}

func TestCollabModuleSubscribesToVFSFileUpserted(t *testing.T) {
	bus := drivers.NewMemoryEventBus()
	defer func() { _ = bus.Close() }()

	mod := NewModule(nil, bus)
	manifest := mod.Manifest()
	found := false
	for _, s := range manifest.Events.Subscribes {
		if s == "vfs.file.upserted" {
			found = true
			break
		}
	}
	if !found {
		t.Fatalf("expected vfs.file.upserted in manifest.Events.Subscribes, got %v", manifest.Events.Subscribes)
	}
	if err := mod.Start(context.Background()); err != nil {
		t.Fatalf("Start: %v", err)
	}
	// Publishing a vfs.file.upserted event with nil pool must not panic.
	payload, _ := json.Marshal(map[string]any{
		"space_id":       "550e8400-e29b-41d4-a716-446655440000",
		"space_slug":     "eng",
		"file_id":        "doc-1",
		"extracted_uris": []string{"fdb://eng/kb/doc/doc-2"},
	})
	if err := bus.Publish(context.Background(), drivers.Event{
		Type:       "vfs.file.upserted",
		Source:     "/core/kb/vfs",
		SubjectURI: "fdb://eng/vfs/file/doc-1",
		Data:       payload,
	}); err != nil {
		t.Fatalf("Publish vfs.file.upserted: %v", err)
	}
	if err := mod.Stop(context.Background()); err != nil {
		t.Fatalf("Stop: %v", err)
	}
}
