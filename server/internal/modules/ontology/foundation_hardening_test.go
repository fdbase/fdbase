package ontology_test

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/modules/ontology"
	"github.com/fdbase/fdbase/server/internal/testkernel"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

type failingWritebackBackend struct {
	memExternalProjectionBackend
	failErr error
}

func (f *failingWritebackBackend) EnqueueWriteback(_ context.Context, _ extsdk.WritebackRequest) (*extsdk.WritebackResponse, error) {
	return nil, f.failErr
}

func TestActionSagaCompensation_RollsBackAllPriorEffectsOnFailure(t *testing.T) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)
	if err := ontology.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("ontology.Migrate: %v", err)
	}
	sp := tk.CreateSpace(t, "saga-"+uuid.NewString()[:6], "Saga Space")

	tbl := newMemNativeTableBackend()
	tbl.seed("orders", ontology.BackingRecord{
		ID:         "ord-1",
		Properties: map[string]any{"order_id": "ord-1", "status": "draft", "amount": 100.0},
	})
	tbl.seed("orders", ontology.BackingRecord{
		ID:         "ord-del",
		Properties: map[string]any{"order_id": "ord-del", "status": "obsolete", "amount": 50.0},
	})
	tbl.seed("customers", ontology.BackingRecord{
		ID:         "cust-1",
		Properties: map[string]any{"customer_id": "cust-1", "name": "Acme"},
	})

	wbErr := errors.New("erp gateway 503 unavailable")
	extProj := &failingWritebackBackend{failErr: wbErr}

	svc := ontology.NewService(ontology.ServiceConfig{
		Pool:               tk.Pool,
		DirectPool:         tk.Pool,
		NativeTables:       tbl,
		ExternalProjection: extProj,
	})

	schema := &extsdk.OntologySchema{
		SchemaVersion: extsdk.OntologySchemaVersionV1,
		Namespace:     "saga_ns",
		ObjectTypes: []extsdk.ObjectTypeDef{
			{
				ID:            "order",
				DisplayName:   map[string]string{"en": "Order"},
				PrimaryKey:    "order_id",
				TitleProperty: "order_id",
				Backing:       extsdk.BackingSourceDef{Kind: extsdk.BackingKindNativeTable, TableSlug: "orders"},
				Properties: []extsdk.PropertyDef{
					{Key: "order_id", Type: extsdk.PropTypeText},
					{Key: "status", Type: extsdk.PropTypeText},
					{Key: "amount", Type: extsdk.PropTypeNumber},
				},
			},
			{
				ID:            "customer",
				DisplayName:   map[string]string{"en": "Customer"},
				PrimaryKey:    "customer_id",
				TitleProperty: "name",
				Backing:       extsdk.BackingSourceDef{Kind: extsdk.BackingKindNativeTable, TableSlug: "customers"},
				Properties: []extsdk.PropertyDef{
					{Key: "customer_id", Type: extsdk.PropTypeText},
					{Key: "name", Type: extsdk.PropTypeText},
				},
			},
		},
		LinkTypes: []extsdk.LinkTypeDef{
			{
				ID:          "order_to_customer",
				From:        "order",
				To:          "customer",
				Cardinality: extsdk.CardinalityManyToOne,
				Storage:     extsdk.LinkStorageLinkTable,
			},
		},
		ActionTypes: []extsdk.ActionTypeDef{
			{
				ID:          "atomic_multi_step",
				DisplayName: map[string]string{"en": "Atomic Multi Step"},
				RiskLevel:   extsdk.RiskL1,
				Parameters: []extsdk.ActionParamDef{
					{Name: "order", Type: extsdk.ActionParamObjectRef, ObjectType: "order", Required: true},
					{Name: "drop_order", Type: extsdk.ActionParamObjectRef, ObjectType: "order", Required: true},
					{Name: "customer_id", Type: extsdk.ActionParamText, Required: true},
				},
				Effects: []extsdk.ActionEffectDef{
					{Kind: extsdk.EffectMutateObject, Target: "order", Patch: map[string]any{"status": "approved", "amount": 999.0}},
					{Kind: extsdk.EffectCreateObject, ObjectType: "order", Patch: map[string]any{"status": "spawned", "amount": 42.0}},
					{Kind: extsdk.EffectCreateLink, LinkType: "order_to_customer", From: "params.order", To: "params.customer_id"},
					{Kind: extsdk.EffectDeleteLink, LinkType: "order_to_customer", From: "params.drop_order", To: "params.customer_id"},
					{Kind: extsdk.EffectDeleteObject, Target: "drop_order"},
					{Kind: extsdk.EffectConnectorWriteback, Connector: "erp", Operation: "sync_order", Payload: map[string]any{"id": "params.order"}},
				},
			},
		},
	}

	if _, _, err := svc.UpsertSchema(ctx, tk.Org.ID, sp.ID, sp.Slug, tk.Owner.User.ID, schema); err != nil {
		t.Fatalf("UpsertSchema: %v", err)
	}
	// Pre-seed the link that step 4 deletes so we verify Saga restores it!
	if _, err := svc.CreateLink(ctx, sp.ID, sp.Slug, "saga_ns", "order_to_customer", "ord-del", "cust-1", tk.Owner.User.ID, map[string]any{"origin": "legacy"}); err != nil {
		t.Fatalf("CreateLink seed: %v", err)
	}

	principal := extsdk.Principal{OrgID: tk.Org.ID, UserID: tk.Owner.User.ID, Role: extsdk.RoleOwner}
	_, err := svc.ExecuteAction(ctx, tk.Org.ID, sp.ID, sp.Slug, principal, ontology.ActionExecuteInput{
		Namespace:  "saga_ns",
		ActionType: "atomic_multi_step",
		Parameters: map[string]any{"order": "ord-1", "drop_order": "ord-del", "customer_id": "cust-1"},
	})
	if !errors.Is(err, wbErr) {
		t.Fatalf("expected writeback error %v, got %v", wbErr, err)
	}

	// 1. Mutated order must be restored to original draft / 100.
	ord1, err := tbl.GetTableRow(ctx, sp.ID, "orders", "ord-1")
	if err != nil {
		t.Fatalf("GetTableRow ord-1: %v", err)
	}
	if ord1.Properties["status"] != "draft" || ord1.Properties["amount"] != 100.0 {
		t.Fatalf("ord-1 not compensated after Saga failure: %+v", ord1.Properties)
	}

	// 2. Deleted order must be restored, and created order must be deleted (only 2 rows total).
	allOrders, _ := tbl.QueryTableRows(ctx, sp.ID, "orders", ontology.TableQueryRequest{})
	if len(allOrders) != 2 {
		t.Fatalf("expected exactly 2 orders after Saga compensation (created deleted, deleted restored), got %d: %+v", len(allOrders), allOrders)
	}
	ordDel, err := tbl.GetTableRow(ctx, sp.ID, "orders", "ord-del")
	if err != nil || ordDel.Properties["status"] != "obsolete" {
		t.Fatalf("ord-del not restored after Saga failure: row=%+v err=%v", ordDel, err)
	}

	// 3. Created link (ord-1 -> cust-1) must be removed, deleted link (ord-del -> cust-1) must be restored.
	trav1, err := svc.TraverseLinks(ctx, sp.ID, sp.Slug, principal, ontology.TraverseLinksInput{
		Namespace: "saga_ns",
		LinkType:  "order_to_customer",
		FromIDs:   []string{"ord-1"},
	})
	if err != nil {
		t.Fatalf("TraverseLinks ord-1: %v", err)
	}
	if len(trav1.Edges) != 0 {
		t.Fatalf("expected ord-1->cust-1 link to be compensated/removed, got %+v", trav1.Edges)
	}
	travDel, err := svc.TraverseLinks(ctx, sp.ID, sp.Slug, principal, ontology.TraverseLinksInput{
		Namespace: "saga_ns",
		LinkType:  "order_to_customer",
		FromIDs:   []string{"ord-del"},
	})
	if err != nil {
		t.Fatalf("TraverseLinks ord-del: %v", err)
	}
	if len(travDel.Edges) != 1 || travDel.Edges[0].ToID != "cust-1" {
		t.Fatalf("expected ord-del->cust-1 link to be restored, got %+v", travDel.Edges)
	}

	// 4. Execution ledger row must be marked failed.
	execs, err := svc.ListActionExecutions(ctx, sp.ID, "saga_ns", 10)
	if err != nil || len(execs) != 1 || execs[0].Status != ontology.ActionStatusFailed {
		t.Fatalf("expected 1 failed execution row, got %+v err=%v", execs, err)
	}
}

func TestRollbackActionExecution_AllFiveEffects_And_ConcurrentCASLock(t *testing.T) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)
	if err := ontology.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("ontology.Migrate: %v", err)
	}
	sp := tk.CreateSpace(t, "rb-cas-"+uuid.NewString()[:6], "Rollback CAS Space")

	tbl := newMemNativeTableBackend()
	tbl.seed("orders", ontology.BackingRecord{
		ID:         "ord-1",
		Properties: map[string]any{"order_id": "ord-1", "status": "open", "amount": 250.0},
	})
	tbl.seed("orders", ontology.BackingRecord{
		ID:         "ord-del",
		Properties: map[string]any{"order_id": "ord-del", "status": "archived", "amount": 10.0},
	})
	tbl.seed("customers", ontology.BackingRecord{
		ID:         "cust-1",
		Properties: map[string]any{"customer_id": "cust-1", "name": "Beta"},
	})

	svc := ontology.NewService(ontology.ServiceConfig{
		Pool:         tk.Pool,
		DirectPool:   tk.Pool,
		NativeTables: tbl,
	})

	schema := &extsdk.OntologySchema{
		SchemaVersion: extsdk.OntologySchemaVersionV1,
		Namespace:     "rb_ns",
		ObjectTypes: []extsdk.ObjectTypeDef{
			{
				ID:            "order",
				DisplayName:   map[string]string{"en": "Order"},
				PrimaryKey:    "order_id",
				TitleProperty: "order_id",
				Backing:       extsdk.BackingSourceDef{Kind: extsdk.BackingKindNativeTable, TableSlug: "orders"},
				Properties: []extsdk.PropertyDef{
					{Key: "order_id", Type: extsdk.PropTypeText},
					{Key: "status", Type: extsdk.PropTypeText},
					{Key: "amount", Type: extsdk.PropTypeNumber},
				},
			},
			{
				ID:            "customer",
				DisplayName:   map[string]string{"en": "Customer"},
				PrimaryKey:    "customer_id",
				TitleProperty: "name",
				Backing:       extsdk.BackingSourceDef{Kind: extsdk.BackingKindNativeTable, TableSlug: "customers"},
				Properties: []extsdk.PropertyDef{
					{Key: "customer_id", Type: extsdk.PropTypeText},
					{Key: "name", Type: extsdk.PropTypeText},
				},
			},
		},
		LinkTypes: []extsdk.LinkTypeDef{
			{
				ID:          "order_to_customer",
				From:        "order",
				To:          "customer",
				Cardinality: extsdk.CardinalityManyToOne,
				Storage:     extsdk.LinkStorageLinkTable,
			},
		},
		ActionTypes: []extsdk.ActionTypeDef{
			{
				ID:          "five_effects",
				DisplayName: map[string]string{"en": "Five Effects"},
				RiskLevel:   extsdk.RiskL1,
				Parameters: []extsdk.ActionParamDef{
					{Name: "order", Type: extsdk.ActionParamObjectRef, ObjectType: "order", Required: true},
					{Name: "drop_order", Type: extsdk.ActionParamObjectRef, ObjectType: "order", Required: true},
					{Name: "customer_id", Type: extsdk.ActionParamText, Required: true},
				},
				Effects: []extsdk.ActionEffectDef{
					{Kind: extsdk.EffectMutateObject, Target: "order", Patch: map[string]any{"status": "closed", "amount": 300.0}},
					{Kind: extsdk.EffectCreateObject, ObjectType: "order", Patch: map[string]any{"status": "created_row", "amount": 77.0}},
					{Kind: extsdk.EffectCreateLink, LinkType: "order_to_customer", From: "params.order", To: "params.customer_id"},
					{Kind: extsdk.EffectDeleteLink, LinkType: "order_to_customer", From: "params.drop_order", To: "params.customer_id"},
					{Kind: extsdk.EffectDeleteObject, Target: "drop_order"},
				},
			},
		},
	}

	if _, _, err := svc.UpsertSchema(ctx, tk.Org.ID, sp.ID, sp.Slug, tk.Owner.User.ID, schema); err != nil {
		t.Fatalf("UpsertSchema: %v", err)
	}
	if _, err := svc.CreateLink(ctx, sp.ID, sp.Slug, "rb_ns", "order_to_customer", "ord-del", "cust-1", tk.Owner.User.ID, map[string]any{"tag": "keep"}); err != nil {
		t.Fatalf("CreateLink seed: %v", err)
	}

	principal := extsdk.Principal{OrgID: tk.Org.ID, UserID: tk.Owner.User.ID, Role: extsdk.RoleOwner}
	res, err := svc.ExecuteAction(ctx, tk.Org.ID, sp.ID, sp.Slug, principal, ontology.ActionExecuteInput{
		Namespace:  "rb_ns",
		ActionType: "five_effects",
		Parameters: map[string]any{"order": "ord-1", "drop_order": "ord-del", "customer_id": "cust-1"},
	})
	if err != nil || res.Status != ontology.ActionStatusSucceeded {
		t.Fatalf("ExecuteAction: res=%+v err=%v", res, err)
	}

	// Verify all 5 effects happened before rollback.
	if ord1, _ := tbl.GetTableRow(ctx, sp.ID, "orders", "ord-1"); ord1.Properties["status"] != "closed" {
		t.Fatalf("expected ord-1 closed, got %+v", ord1)
	}
	if _, err := tbl.GetTableRow(ctx, sp.ID, "orders", "ord-del"); !errors.Is(err, ontology.ErrNotFound) {
		t.Fatalf("expected ord-del deleted, got err=%v", err)
	}

	// Launch 8 concurrent RollbackActionExecution calls -> CAS lock MUST allow exactly 1 winner and 7 ErrConflict!
	const workers = 8
	var (
		wg        sync.WaitGroup
		succeeded atomic.Int32
		conflicts atomic.Int32
		otherErrs atomic.Int32
	)
	start := make(chan struct{})
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			rec, rbErr := svc.RollbackActionExecution(ctx, tk.Org.ID, sp.ID, res.ExecutionID, principal)
			if rbErr == nil && rec != nil && rec.Status == ontology.ActionStatusRolledBack {
				succeeded.Add(1)
			} else if errors.Is(rbErr, ontology.ErrConflict) {
				conflicts.Add(1)
			} else {
				otherErrs.Add(1)
				t.Errorf("unexpected rollback error: %v", rbErr)
			}
		}()
	}
	close(start)
	wg.Wait()

	if succeeded.Load() != 1 || conflicts.Load() != workers-1 || otherErrs.Load() != 0 {
		t.Fatalf("expected 1 succeeded and %d ErrConflict from CAS lock, got succeeded=%d conflicts=%d other=%d",
			workers-1, succeeded.Load(), conflicts.Load(), otherErrs.Load())
	}

	// Verify ALL 5 effects were cleanly reversed!
	ord1, err := tbl.GetTableRow(ctx, sp.ID, "orders", "ord-1")
	if err != nil || ord1.Properties["status"] != "open" || ord1.Properties["amount"] != 250.0 {
		t.Fatalf("mutate_object not rolled back: %+v err=%v", ord1, err)
	}
	ordDel, err := tbl.GetTableRow(ctx, sp.ID, "orders", "ord-del")
	if err != nil || ordDel.Properties["status"] != "archived" {
		t.Fatalf("delete_object not rolled back: %+v err=%v", ordDel, err)
	}
	allOrders, _ := tbl.QueryTableRows(ctx, sp.ID, "orders", ontology.TableQueryRequest{})
	if len(allOrders) != 2 {
		t.Fatalf("create_object not rolled back; expected 2 orders, got %d", len(allOrders))
	}
	trav1, _ := svc.TraverseLinks(ctx, sp.ID, sp.Slug, principal, ontology.TraverseLinksInput{
		Namespace: "rb_ns", LinkType: "order_to_customer", FromIDs: []string{"ord-1"},
	})
	if len(trav1.Edges) != 0 {
		t.Fatalf("create_link not rolled back: %+v", trav1.Edges)
	}
	travDel, _ := svc.TraverseLinks(ctx, sp.ID, sp.Slug, principal, ontology.TraverseLinksInput{
		Namespace: "rb_ns", LinkType: "order_to_customer", FromIDs: []string{"ord-del"},
	})
	if len(travDel.Edges) != 1 || travDel.Edges[0].ToID != "cust-1" {
		t.Fatalf("delete_link not rolled back: %+v", travDel.Edges)
	}
}

type spyPagedTableBackend struct {
	*memNativeTableBackend
	pageCalls atomic.Int32
	fullCalls atomic.Int32
	lastReq   ontology.TableQueryRequest
}

func (s *spyPagedTableBackend) QueryTableRows(ctx context.Context, spaceID, tableSlug string, req ontology.TableQueryRequest) ([]ontology.BackingRecord, error) {
	s.fullCalls.Add(1)
	return s.memNativeTableBackend.QueryTableRows(ctx, spaceID, tableSlug, req)
}

func (s *spyPagedTableBackend) QueryTablePage(_ context.Context, _, tableSlug string, req ontology.TableQueryRequest) (*ontology.BackingQueryPage, error) {
	s.pageCalls.Add(1)
	s.lastReq = req
	// Return synthetic sorted subset honoring Limit & Offset to prove single-query pushdown.
	rows := []ontology.BackingRecord{
		{ID: "r1", Properties: map[string]any{"region": "APAC", "amount": 500.0}},
		{ID: "r2", Properties: map[string]any{"region": "APAC", "amount": 400.0}},
	}
	return &ontology.BackingQueryPage{
		Records: rows,
		Total:   42,
		Pushed:  true,
	}, nil
}

type spyBatchCollabBackend struct {
	singleCalls atomic.Int32
	batchCalls  atomic.Int32
	edges       map[string][]string
}

func (s *spyBatchCollabBackend) AddBacklink(_ context.Context, _, _, _, _, _ string) error { return nil }
func (s *spyBatchCollabBackend) DeleteBacklinkByURIs(_ context.Context, _, _, _, _ string) error {
	return nil
}
func (s *spyBatchCollabBackend) ListLinkedURIs(_ context.Context, _, fromURI, _ string) ([]string, error) {
	s.singleCalls.Add(1)
	return s.edges[fromURI], nil
}
func (s *spyBatchCollabBackend) ListLinkedURIsBatch(_ context.Context, _ string, fromURIs []string, _ string) (map[string][]string, error) {
	s.batchCalls.Add(1)
	out := make(map[string][]string, len(fromURIs))
	for _, u := range fromURIs {
		if targets, ok := s.edges[u]; ok {
			out[u] = targets
		}
	}
	return out, nil
}

func TestQueryObjects_SQLPushdown_And_TraverseLinksBatchCollab(t *testing.T) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)
	if err := ontology.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("ontology.Migrate: %v", err)
	}
	sp := tk.CreateSpace(t, "push-"+uuid.NewString()[:6], "Pushdown Space")

	memTbl := newMemNativeTableBackend()
	for i := 0; i < 15; i++ {
		id := fmt.Sprintf("ord-%02d", i)
		memTbl.seed("orders", ontology.BackingRecord{
			ID:         id,
			Properties: map[string]any{"order_id": id, "region": "APAC", "amount": float64(100 + i*10)},
		})
	}
	memTbl.seed("customers", ontology.BackingRecord{
		ID:         "cust-1",
		Properties: map[string]any{"customer_id": "cust-1", "name": "Global Corp"},
	})

	spyTbl := &spyPagedTableBackend{memNativeTableBackend: memTbl}
	spyCollab := &spyBatchCollabBackend{edges: map[string][]string{}}
	for i := 0; i < 15; i++ {
		fromURI := ontology.FormatObjectURI(sp.Slug, "push_ns", "order", fmt.Sprintf("ord-%02d", i))
		toURI := ontology.FormatObjectURI(sp.Slug, "push_ns", "customer", "cust-1")
		spyCollab.edges[fromURI] = []string{toURI}
	}

	svc := ontology.NewService(ontology.ServiceConfig{
		Pool:         tk.Pool,
		DirectPool:   tk.Pool,
		NativeTables: spyTbl,
		CollabLinks:  spyCollab,
	})

	schema := &extsdk.OntologySchema{
		SchemaVersion: extsdk.OntologySchemaVersionV1,
		Namespace:     "push_ns",
		ObjectTypes: []extsdk.ObjectTypeDef{
			{
				ID:            "order",
				DisplayName:   map[string]string{"en": "Order"},
				PrimaryKey:    "order_id",
				TitleProperty: "order_id",
				Backing:       extsdk.BackingSourceDef{Kind: extsdk.BackingKindNativeTable, TableSlug: "orders"},
				Properties: []extsdk.PropertyDef{
					{Key: "order_id", Type: extsdk.PropTypeText},
					{Key: "region", Type: extsdk.PropTypeText},
					{Key: "amount", Type: extsdk.PropTypeNumber},
				},
			},
			{
				ID:            "customer",
				DisplayName:   map[string]string{"en": "Customer"},
				PrimaryKey:    "customer_id",
				TitleProperty: "name",
				Backing:       extsdk.BackingSourceDef{Kind: extsdk.BackingKindNativeTable, TableSlug: "customers"},
				Properties: []extsdk.PropertyDef{
					{Key: "customer_id", Type: extsdk.PropTypeText},
					{Key: "name", Type: extsdk.PropTypeText},
				},
			},
		},
		LinkTypes: []extsdk.LinkTypeDef{
			{
				ID:          "order_to_customer",
				From:        "order",
				To:          "customer",
				Cardinality: extsdk.CardinalityManyToOne,
				Storage:     extsdk.LinkStorageLinkTable,
			},
		},
	}
	if _, _, err := svc.UpsertSchema(ctx, tk.Org.ID, sp.ID, sp.Slug, tk.Owner.User.ID, schema); err != nil {
		t.Fatalf("UpsertSchema: %v", err)
	}

	principal := extsdk.Principal{OrgID: tk.Org.ID, UserID: tk.Owner.User.ID, Role: extsdk.RoleOwner}
	qRes, err := svc.QueryObjects(ctx, sp.ID, sp.Slug, principal, ontology.QueryObjectsInput{
		Namespace:  "push_ns",
		ObjectType: "order",
		Filters:    []ontology.FilterClause{{Property: "region", Op: "eq", Value: "APAC"}},
		Sort:       []ontology.SortSpec{{Property: "amount", Desc: true}},
		Limit:      2,
		Offset:     4,
	})
	if err != nil {
		t.Fatalf("QueryObjects pushdown: %v", err)
	}
	if spyTbl.pageCalls.Load() != 1 || spyTbl.fullCalls.Load() != 0 {
		t.Fatalf("expected 1 paged pushdown call and 0 full scans, got page=%d full=%d", spyTbl.pageCalls.Load(), spyTbl.fullCalls.Load())
	}
	if spyTbl.lastReq.Limit != 2 || spyTbl.lastReq.Offset != 4 || spyTbl.lastReq.FilterWhereSQL == "" || len(spyTbl.lastReq.Sort) != 1 {
		t.Fatalf("unexpected pushed TableQueryRequest: %+v", spyTbl.lastReq)
	}
	if qRes.Total != 42 || !qRes.HasMore || len(qRes.Items) != 2 {
		t.Fatalf("unexpected paged result: total=%d hasMore=%v items=%d", qRes.Total, qRes.HasMore, len(qRes.Items))
	}

	// Verify TraverseLinks calls ListLinkedURIsBatch ONCE for all 15 source rows (zero N+1!).
	trav, err := svc.TraverseLinks(ctx, sp.ID, sp.Slug, principal, ontology.TraverseLinksInput{
		Namespace: "push_ns",
		LinkType:  "order_to_customer",
	})
	if err != nil {
		t.Fatalf("TraverseLinks: %v", err)
	}
	if spyCollab.batchCalls.Load() != 1 || spyCollab.singleCalls.Load() != 0 {
		t.Fatalf("expected 1 batch collab query and 0 single N+1 queries, got batch=%d single=%d",
			spyCollab.batchCalls.Load(), spyCollab.singleCalls.Load())
	}
	if len(trav.Edges) != 15 || len(trav.Items) != 1 {
		t.Fatalf("expected 15 edges to 1 customer, got edges=%d items=%d", len(trav.Edges), len(trav.Items))
	}
}
