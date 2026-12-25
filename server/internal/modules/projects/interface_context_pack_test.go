package projects

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

type stubOntologyInterfaceQuerier struct {
	lastSpaceID   string
	lastSpaceSlug string
	lastQuery     contracts.OntologyInterfaceQuery
	items         []contracts.OntologyInterfaceItem
	err           error
}

func (s *stubOntologyInterfaceQuerier) QueryInterface(
	_ context.Context,
	spaceID, spaceSlug string,
	_ extsdk.Principal,
	query contracts.OntologyInterfaceQuery,
) ([]contracts.OntologyInterfaceItem, error) {
	s.lastSpaceID = spaceID
	s.lastSpaceSlug = spaceSlug
	s.lastQuery = query
	if s.err != nil {
		return nil, s.err
	}
	return s.items, nil
}

func TestCordisTokenInjectionAndSection7WorkItemsUnit(t *testing.T) {
	container := extruntime.NewContainer()
	defer func() { _ = container.Shutdown(context.Background()) }()

	svc := NewService(nil, nil)
	projScope := container.RootScope().Fork("projects-test", extsdk.ScopeLevelHost)
	svc.BindScope(projScope)

	if svc.resolveOntologyInterfaceQuerier() != nil {
		t.Fatal("expected nil querier before provider registers token")
	}

	now := time.Date(2026, 12, 25, 10, 0, 0, 0, time.UTC)
	stub := &stubOntologyInterfaceQuerier{
		items: []contracts.OntologyInterfaceItem{
			{
				URI:         "fdb://ops/ontology/wire_ticket/delivery:wt-1",
				OntologyURI: "ontology://delivery/wire_ticket",
				Namespace:   "delivery",
				ObjectType:  "wire_ticket",
				ID:          "wt-1",
				Title:       "Unblock API gateway rollout",
				BackingKind: string(extsdk.BackingKindWireProvider),
				Properties: map[string]any{
					"item_key":        "OPS-42",
					"title":           "Unblock API gateway rollout",
					"status_category": "blocked",
					"priority":        "P0",
					"due_date":        "2026-12-28",
					"source_system":   "tracker",
				},
				UpdatedAt: &now,
			},
		},
	}

	providerScope := container.RootScope().Fork("ontology-provider", extsdk.ScopeLevelHost)
	extruntime.Provide(providerScope, CapOntologyInterfaceQuerier, contracts.OntologyInterfaceQuerier(stub))

	if svc.resolveOntologyInterfaceQuerier() == nil {
		t.Fatal("expected CapOntologyInterfaceQuerier to be reactively injected via Cordis Token[T]")
	}

	project := &Project{
		ID:        "11111111-1111-1111-1111-111111111111",
		OrgID:     "org-1",
		SpaceID:   "sp-1",
		SpaceSlug: "ops",
		Name:      "Gateway Rollout",
	}
	revs := map[string]string{}
	items := svc.loadProjectInterfaceWorkItems(context.Background(), project, extsdk.Principal{UserID: "u-1", OrgID: "org-1", Role: extsdk.RoleMember}, "", revs)
	if len(items) != 1 {
		t.Fatalf("expected 1 Section 7 work item, got %d", len(items))
	}
	if stub.lastQuery.Interface != DefaultWorkItemInterface {
		t.Fatalf("expected default interface %q, got %q", DefaultWorkItemInterface, stub.lastQuery.Interface)
	}
	if len(stub.lastQuery.Filters) != 1 || stub.lastQuery.Filters[0].Property != "context_project_uri" ||
		stub.lastQuery.Filters[0].Value != projectResourceURI("ops", project.ID) {
		t.Fatalf("unexpected QueryInterface filter: %+v", stub.lastQuery.Filters)
	}
	if !strings.Contains(items[0].Title, "OPS-42") || !items[0].Pinned || items[0].Citation != "fdb://ops/ontology/wire_ticket/delivery:wt-1" {
		t.Fatalf("unexpected ContextItem: %+v", items[0])
	}
	if revs[items[0].Citation] == "" {
		t.Fatalf("expected source_revisions entry for %q", items[0].Citation)
	}

	// Graceful degradation on querier error.
	stub.err = errors.New("plugin temporarily offline")
	if degraded := svc.loadProjectInterfaceWorkItems(context.Background(), project, extsdk.Principal{UserID: "u-1"}, "", map[string]string{}); len(degraded) != 0 {
		t.Fatalf("expected graceful empty slice on querier error, got %+v", degraded)
	}

	// LIFO disposal detaches querier cleanly.
	_ = providerScope.Dispose(context.Background())
	if svc.resolveOntologyInterfaceQuerier() != nil {
		t.Fatal("expected CapOntologyInterfaceQuerier to be detached on provider scope disposal")
	}
}

func TestAssembleContextPackSection7AggregatesPolymorphicWorkItemsPG17(t *testing.T) {
	fx := openTestPG(t)
	ctx := context.Background()
	svc := NewService(fx.pool, nil)

	proj, err := svc.CreateProject(ctx, CreateProjectInput{
		OrgID:      fx.orgID,
		SpaceID:    fx.spaceID,
		Name:       "Alpha Delivery",
		Visibility: VisibilitySpace,
		OwnerID:    fx.ownerID,
	})
	if err != nil {
		t.Fatalf("CreateProject: %v", err)
	}

	// 1. Without any OntologyInterfaceQuerier wired, AssembleContextPack succeeds cleanly (zero errors).
	packNoQuerier, err := svc.AssembleContextPack(ctx, AssembleInput{ProjectID: proj.ID})
	if err != nil {
		t.Fatalf("AssembleContextPack without querier failed: %v", err)
	}
	if len(packNoQuerier.Sections) != len(OrderedContextSections) {
		t.Fatalf("expected %d sections, got %d", len(OrderedContextSections), len(packNoQuerier.Sections))
	}

	// 2. Wire a generic OntologyInterfaceQuerier via Cordis Token[T].
	container := extruntime.NewContainer()
	defer func() { _ = container.Shutdown(context.Background()) }()
	sc := container.RootScope().Fork("projects-pg", extsdk.ScopeLevelHost)
	svc.BindScope(sc)

	now := time.Date(2026, 12, 25, 12, 0, 0, 0, time.UTC)
	extruntime.Provide(container.RootScope(), CapOntologyInterfaceQuerier, contracts.OntologyInterfaceQuerier(&stubOntologyInterfaceQuerier{
		items: []contracts.OntologyInterfaceItem{
			{
				URI:         "fdb://" + fx.spaceSlug + "/ontology/wire_ticket/delivery:wt-1",
				Namespace:   "delivery",
				ObjectType:  "wire_ticket",
				ID:          "wt-1",
				Title:       "Complete security audit",
				BackingKind: string(extsdk.BackingKindWireProvider),
				Properties: map[string]any{
					"item_key":        "DEL-1",
					"title":           "Complete security audit",
					"status_category": "blocked",
					"priority":        "P0",
					"source_system":   "tracker",
				},
				UpdatedAt: &now,
			},
			{
				URI:         "fdb://" + fx.spaceSlug + "/ontology/projected_issue/delivery:ext-2",
				Namespace:   "delivery",
				ObjectType:  "projected_issue",
				ID:          "ext-2",
				Title:       "Sync external tracker webhook",
				BackingKind: string(extsdk.BackingKindExternalProjection),
				Properties: map[string]any{
					"item_key":        "EXT-9",
					"title":           "Sync external tracker webhook",
					"status_category": "in_progress",
					"priority":        "P1",
					"source_system":   "cloud_tracker",
				},
				UpdatedAt: &now,
			},
		},
	}))

	pack1, err := svc.AssembleContextPack(ctx, AssembleInput{
		ProjectID: proj.ID,
		Principal: extsdk.Principal{UserID: fx.ownerID, OrgID: fx.orgID, Role: extsdk.RoleOwner},
	})
	if err != nil {
		t.Fatalf("AssembleContextPack with querier failed: %v", err)
	}
	pack2, err := svc.AssembleContextPack(ctx, AssembleInput{
		ProjectID: proj.ID,
		Principal: extsdk.Principal{UserID: fx.ownerID, OrgID: fx.orgID, Role: extsdk.RoleOwner},
	})
	if err != nil {
		t.Fatalf("second AssembleContextPack failed: %v", err)
	}
	if pack1.Manifest.PackHash != pack2.Manifest.PackHash {
		t.Fatalf("expected deterministic PackHash with polymorphic Section 7 items: %q != %q", pack1.Manifest.PackHash, pack2.Manifest.PackHash)
	}

	var tasksSec *ContextSection
	for i := range pack1.Sections {
		if pack1.Sections[i].Key == SectionTasks {
			tasksSec = &pack1.Sections[i]
			break
		}
	}
	if tasksSec == nil {
		t.Fatal("SectionTasks missing from ContextPack")
	}
	if len(tasksSec.Items) != 2 {
		t.Fatalf("expected 2 polymorphic work items in Section 7 tasks, got %d: %+v", len(tasksSec.Items), tasksSec.Items)
	}
}
