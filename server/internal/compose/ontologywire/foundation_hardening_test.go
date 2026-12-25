package ontologywire_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/compose/ontologywire"
	"github.com/fdbase/fdbase/server/internal/core/approvals"
	"github.com/fdbase/fdbase/server/internal/modules/collab"
	"github.com/fdbase/fdbase/server/internal/modules/connectors"
	"github.com/fdbase/fdbase/server/internal/modules/kb"
	"github.com/fdbase/fdbase/server/internal/modules/ontology"
	"github.com/fdbase/fdbase/server/internal/modules/tables"
	"github.com/fdbase/fdbase/server/internal/storage"
	"github.com/fdbase/fdbase/server/internal/testkernel"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

type spyWritebackEnqueuer struct {
	lastIn extsdk.WritebackEnqueueInput
	calls  int
}

func (s *spyWritebackEnqueuer) EnqueueWriteback(_ context.Context, in extsdk.WritebackEnqueueInput) (*extsdk.WritebackOutboxItem, error) {
	s.calls++
	s.lastIn = in
	return &extsdk.WritebackOutboxItem{
		ID:      uuid.NewString(),
		OrgID:   in.OrgID,
		SpaceID: in.SpaceID,
		Status:  string(extsdk.WritebackStatusPending),
	}, nil
}

type multiTenantSpaceStore struct {
	spaces        []storage.Space
	listCallCount atomic.Int32
}

func (m *multiTenantSpaceStore) ListSpaces(_ context.Context) ([]storage.Space, error) {
	m.listCallCount.Add(1)
	return append([]storage.Space(nil), m.spaces...), nil
}

func (m *multiTenantSpaceStore) GetSpaceBySlug(_ context.Context, orgID, slug string) (storage.Space, error) {
	for _, sp := range m.spaces {
		if sp.OrgID == orgID && sp.Slug == slug {
			return sp, nil
		}
	}
	return storage.Space{}, storage.ErrNotFound
}

func (m *multiTenantSpaceStore) GetSpaceByID(_ context.Context, spaceID string) (storage.Space, error) {
	for _, sp := range m.spaces {
		if sp.ID == spaceID {
			return sp, nil
		}
	}
	return storage.Space{}, storage.ErrNotFound
}

func (m *multiTenantSpaceStore) CreateSpace(_ context.Context, _ storage.CreateSpaceInput) (storage.Space, error) {
	return storage.Space{}, errors.New("not implemented")
}

func (m *multiTenantSpaceStore) BackendName() string { return "mem-multi-tenant" }

func TestConnectorsAdapter_EnqueueWriteback_MultiTenantOrgIsolation_PG17(t *testing.T) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)

	orgA := tk.Org.ID
	orgB := uuid.NewString()
	sharedSlug := "shared-erp"
	spaceA := tk.CreateSpace(t, sharedSlug, "Org A ERP")
	spaceB := storage.Space{
		ID:    uuid.NewString(),
		OrgID: orgB,
		Slug:  sharedSlug,
		Name:  "Org B ERP",
	}

	// Put Org A's space FIRST in ListSpaces so any buggy ListSpaces slug scan would leak into Org A!
	mtStore := &multiTenantSpaceStore{
		spaces: []storage.Space{
			{ID: spaceA.ID, OrgID: orgA, Slug: sharedSlug, Name: "Org A ERP"},
			spaceB,
		},
	}

	spy := &spyWritebackEnqueuer{}
	adapter := ontologywire.NewConnectorsAdapter(mtStore, tk.Approvals)
	adapter.SetEnqueuer(spy)

	// 1. Without tenant context and without approval: MUST fail closed (never scan ListSpaces across orgs!).
	if _, err := adapter.EnqueueWriteback(ctx, extsdk.WritebackRequest{
		RequestID:   "req-no-tenant",
		ConnectorID: "sap-erp",
		SpaceSlug:   sharedSlug,
		Operation:   "approve_order",
	}); !errors.Is(err, ontology.ErrForbidden) {
		t.Fatalf("expected ErrForbidden when tenant scope missing, got %v", err)
	}
	if mtStore.listCallCount.Load() != 0 || spy.calls != 0 {
		t.Fatalf("expected 0 ListSpaces calls and 0 enqueuer calls on fail-closed reject, got list=%d enq=%d",
			mtStore.listCallCount.Load(), spy.calls)
	}

	// 2. With orgB tenant context (spaceID omitted, slug collides with orgA): MUST resolve strictly to spaceB via GetSpaceBySlug(orgB)!
	ctxB := ontology.WithWritebackTenant(ctx, orgB, "")
	if _, err := adapter.EnqueueWriteback(ctxB, extsdk.WritebackRequest{
		RequestID:   "req-org-b",
		ConnectorID: "sap-erp",
		SpaceSlug:   sharedSlug,
		Operation:   "approve_order",
	}); err != nil {
		t.Fatalf("EnqueueWriteback orgB: %v", err)
	}
	if spy.lastIn.OrgID != orgB || spy.lastIn.SpaceID != spaceB.ID {
		t.Fatalf("CROSS-TENANT LEAK: got org=%q space=%q, want orgB=%q spaceB=%q (spaceA=%q)",
			spy.lastIn.OrgID, spy.lastIn.SpaceID, orgB, spaceB.ID, spaceA.ID)
	}
	if mtStore.listCallCount.Load() != 0 {
		t.Fatalf("expected 0 ListSpaces calls, got %d", mtStore.listCallCount.Load())
	}

	// 3. Cross-tenant approval spoofing: orgB context + orgA approval -> MUST fail closed with ErrForbidden!
	appA, err := tk.Approvals.Create(ctx, approvals.CreateInput{
		OrgID:          orgA,
		SpaceID:        spaceA.ID,
		SpaceSlug:      spaceA.Slug,
		Kind:           ontology.ApprovalKindOntologyAction,
		ContextSummary: json.RawMessage(`{"title":"Org A approval"}`),
		Payload:        json.RawMessage(`{}`),
		RequestedBy:    tk.Owner.User.ID,
		ActorType:      "user",
		ActorID:        tk.Owner.User.ID,
	})
	if err != nil {
		t.Fatalf("Approvals.Create orgA: %v", err)
	}
	if _, err := adapter.EnqueueWriteback(ontology.WithWritebackTenant(ctx, orgB, spaceB.ID), extsdk.WritebackRequest{
		RequestID:   "req-spoof",
		ConnectorID: "sap-erp",
		SpaceSlug:   sharedSlug,
		Operation:   "approve_order",
		ApprovalID:  appA.ID,
	}); !errors.Is(err, ontology.ErrForbidden) {
		t.Fatalf("expected ErrForbidden for cross-tenant approval mismatch, got %v", err)
	}
}

type seedProjectionsDriver struct {
	records []extsdk.ProjectedRecord
}

func (d *seedProjectionsDriver) Kind() extsdk.ConnectorDriverKind { return extsdk.ConnectorDriverMockERP }
func (d *seedProjectionsDriver) SyncBatch(_ context.Context, _ *connectors.ConnectorSource, _ map[string]string, _ extsdk.Principal, _ extsdk.SyncBatchRequest) (*extsdk.SyncBatchResponse, error) {
	return &extsdk.SyncBatchResponse{Records: d.records}, nil
}
func (d *seedProjectionsDriver) Writeback(_ context.Context, _ *connectors.ConnectorSource, _ map[string]string, _ extsdk.Principal, _ extsdk.WritebackRequest) (*extsdk.WritebackResponse, error) {
	return nil, connectors.ErrWritebackUnsupported
}

func TestOntologySQLPushdown_TablesAndProjections_OSPWhereSQL_RealPG17(t *testing.T) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)
	if err := tables.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("tables.Migrate: %v", err)
	}
	if err := connectors.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("connectors.Migrate: %v", err)
	}
	if err := ontology.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("ontology.Migrate: %v", err)
	}

	sp := tk.CreateSpace(t, "sql-push-"+uuid.NewString()[:6], "SQL Pushdown Space")

	// Seed 20 native_table deals in PG17.
	tblStore := tables.NewStoreWithPools(tk.Pool, tk.Pool, tables.WithEventBus(tk.EventBus))
	tws, err := tblStore.CreateTable(ctx, tables.CreateTableInput{
		OrgID:   tk.Org.ID,
		SpaceID: sp.ID,
		Slug:    "deals",
		Name:    "Deals",
		Fields: []tables.AddFieldInput{
			{FieldKey: "region", Name: "Region", Type: tables.FieldTypeText},
			{FieldKey: "amount", Name: "Amount", Type: tables.FieldTypeNumber},
			{FieldKey: "title", Name: "Title", Type: tables.FieldTypeText},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable: %v", err)
	}
	actor := tables.Actor{Type: "user", ID: tk.Owner.User.ID}
	for i := 1; i <= 20; i++ {
		reg := "APAC"
		if i%2 == 0 {
			reg = "EMEA"
		}
		if _, err := tblStore.UpsertRecord(ctx, tws.Table.ID, actor, tables.UpsertRecordInput{
			Data: map[string]any{
				"region": reg,
				"amount": float64(i * 100),
				"title":  fmt.Sprintf("Deal-%02d-%s", i, reg),
			},
		}); err != nil {
			t.Fatalf("UpsertRecord %d: %v", i, err)
		}
	}

	// Seed 20 external_projection rows in PG17 via connectors.Service.
	connSvc := connectors.NewService(connectors.ServiceConfig{
		Pool:       tk.Pool,
		DirectPool: tk.Pool,
		Vault:      tk.Vault,
	})
	now := time.Now().UTC()
	recs := make([]extsdk.ProjectedRecord, 0, 20)
	for i := 1; i <= 20; i++ {
		reg := "APAC"
		if i%2 == 0 {
			reg = "EMEA"
		}
		pk := fmt.Sprintf("ERP-%02d", i)
		recs = append(recs, extsdk.ProjectedRecord{
			SourcePK: pk,
			Data: map[string]any{
				"region": reg,
				"amount": float64(i * 100),
				"title":  fmt.Sprintf("Invoice-%02d-%s", i, reg),
			},
			Lineage: extsdk.RecordLineage{
				SourceSystem: "mock_erp:erp-push",
				SourceTable:  "invoices",
				SourcePK:     pk,
				SyncedAt:     now,
			},
		})
	}
	connSvc.RegisterDriver(&seedProjectionsDriver{records: recs})
	src, err := connSvc.CreateSource(ctx, connectors.CreateSourceInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		Slug:        "erp-push",
		Name:        "ERP Push",
		Driver:      extsdk.ConnectorDriverMockERP,
		SourceTable: "invoices",
		SyncMode:    extsdk.SyncModeFullRefresh,
	})
	if err != nil {
		t.Fatalf("CreateSource: %v", err)
	}
	if _, err := connSvc.TriggerSync(ctx, connectors.TriggerSyncInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		ConnectorID: src.ID,
	}); err != nil {
		t.Fatalf("TriggerSync: %v", err)
	}

	connAdapter := ontologywire.NewConnectorsAdapter(tk.Store, tk.Approvals)
	connAdapter.SetReader(connSvc)

	// 1. Directly test ConnectorsAdapter.QueryProjections EXECUTES OSPWhereSQL / OSPWhereArgs!
	ospOnly, err := connAdapter.QueryProjections(ctx, sp.ID, "erp-push", "invoices", ontology.ProjectionQueryRequest{
		OSPWhereSQL:  "((payload_jsonb->>'region') = $1)",
		OSPWhereArgs: []any{"APAC"},
	})
	if err != nil {
		t.Fatalf("ConnectorsAdapter.QueryProjections with OSPWhereSQL: %v", err)
	}
	if len(ospOnly) != 10 {
		t.Fatalf("expected 10 APAC projection rows after PG17 OSPWhereSQL pushdown, got %d", len(ospOnly))
	}
	for _, r := range ospOnly {
		if r.Properties["region"] != "APAC" {
			t.Fatalf("OSPWhereSQL leaked non-APAC row: %+v", r.Properties)
		}
	}

	// Verify SQL injection in ExtraWhereSQL is rejected fail-closed on connectors.Service.
	for _, badSQL := range []string{
		"TRUE; DROP TABLE connector_projections",
		"(SELECT count(*) FROM users) > 0",
		"(payload_jsonb->>'region') = $1 -- comment",
		"(payload_jsonb->>'region') = $9",
	} {
		if _, _, err := connSvc.QueryProjections(ctx, extsdk.ProjectionQueryFilter{
			OrgID:          tk.Org.ID,
			SpaceID:        sp.ID,
			ConnectorSlug:  "erp-push",
			SourceTable:    "invoices",
			ExtraWhereSQL:  badSQL,
			ExtraWhereArgs: []any{"APAC"},
		}); err == nil {
			t.Fatalf("expected bad ExtraWhereSQL %q to be rejected, got nil", badSQL)
		}
	}

	// 2. End-to-end Ontology QueryObjects SQL pushdown (Filter + Sort + Limit + Offset) on BOTH tables & projections.
	ontSvc := ontology.NewService(ontology.ServiceConfig{
		Pool:               tk.Pool,
		DirectPool:         tk.Pool,
		NativeTables:       &ontologywire.TablesAdapter{Store: tblStore},
		ExternalProjection: connAdapter,
	})
	schema := &extsdk.OntologySchema{
		SchemaVersion: extsdk.OntologySchemaVersionV1,
		Namespace:     "push_pg17",
		ObjectTypes: []extsdk.ObjectTypeDef{
			{
				ID:            "deal",
				DisplayName:   map[string]string{"en": "Deal"},
				PrimaryKey:    "title",
				TitleProperty: "title",
				Backing:       extsdk.BackingSourceDef{Kind: extsdk.BackingKindNativeTable, TableSlug: "deals"},
				Properties: []extsdk.PropertyDef{
					{Key: "region", Type: extsdk.PropTypeText},
					{Key: "amount", Type: extsdk.PropTypeNumber},
					{Key: "title", Type: extsdk.PropTypeText},
				},
				Policies: &extsdk.ObjectPoliciesDef{
					RowFilter: `object.region == principal.attrs.region`,
				},
			},
			{
				ID:            "invoice",
				DisplayName:   map[string]string{"en": "Invoice"},
				PrimaryKey:    "source_pk",
				TitleProperty: "title",
				Backing:       extsdk.BackingSourceDef{Kind: extsdk.BackingKindExternalProjection, Connector: "erp-push", SourceTable: "invoices"},
				Properties: []extsdk.PropertyDef{
					{Key: "source_pk", Type: extsdk.PropTypeText},
					{Key: "region", Type: extsdk.PropTypeText},
					{Key: "amount", Type: extsdk.PropTypeNumber},
					{Key: "title", Type: extsdk.PropTypeText},
				},
				Policies: &extsdk.ObjectPoliciesDef{
					RowFilter: `object.region == principal.attrs.region`,
				},
			},
		},
	}
	if _, _, err := ontSvc.UpsertSchema(ctx, tk.Org.ID, sp.ID, sp.Slug, tk.Owner.User.ID, schema); err != nil {
		t.Fatalf("UpsertSchema: %v", err)
	}

	principal := extsdk.Principal{
		OrgID:  tk.Org.ID,
		UserID: tk.Owner.User.ID,
		Role:   extsdk.RoleMember,
		Attrs:  map[string]any{"region": "APAC"},
	}
	// APAC rows have amounts: 100, 300, 500, 700, 900, 1100, 1300, 1500, 1700, 1900 (10 rows).
	// Filter amount >= 500 -> 8 rows (500..1900). Sort amount DESC -> 1900, 1700, 1500, 1300, 1100, 900, 700, 500.
	// Limit: 3, Offset: 2 -> [1500, 1300, 1100], Total: 8, HasMore: true!
	for _, objType := range []string{"deal", "invoice"} {
		res, err := ontSvc.QueryObjects(ctx, sp.ID, sp.Slug, principal, ontology.QueryObjectsInput{
			Namespace:  "push_pg17",
			ObjectType: objType,
			Filters:    []ontology.FilterClause{{Property: "amount", Op: "gte", Value: 500}},
			Sort:       []ontology.SortSpec{{Property: "amount", Desc: true}},
			Limit:      3,
			Offset:     2,
		})
		if err != nil {
			t.Fatalf("QueryObjects(%s): %v", objType, err)
		}
		if res.Total != 8 || !res.HasMore || len(res.Items) != 3 {
			t.Fatalf("%s: expected total=8 hasMore=true items=3, got total=%d hasMore=%v items=%d",
				objType, res.Total, res.HasMore, len(res.Items))
		}
		wantAmounts := []float64{1500, 1300, 1100}
		for i, want := range wantAmounts {
			if got := res.Items[i].Properties["amount"]; got != want {
				t.Fatalf("%s: item[%d].amount = %v, want %v", objType, i, got, want)
			}
		}
	}
}

func TestCollabAdapter_ListLinkedURIsBatch_And_VFSAdapter_WalkLimitsAndErrors_PG17(t *testing.T) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)
	if err := collab.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("collab.Migrate: %v", err)
	}
	sp := tk.CreateSpace(t, "batch-vfs-"+uuid.NewString()[:6], "Batch & VFS Space")

	// 1. Verify CollabAdapter.ListLinkedURIsBatch against real PG17 space_file_links.
	collabSvc := collab.NewService(tk.Pool, tk.EventBus)
	ca := &ontologywire.CollabAdapter{Collab: collabSvc}
	u1 := ontology.FormatObjectURI(sp.Slug, "ns1", "order", "o1")
	u2 := ontology.FormatObjectURI(sp.Slug, "ns1", "order", "o2")
	t1 := ontology.FormatObjectURI(sp.Slug, "ns1", "customer", "c1")
	t2 := ontology.FormatObjectURI(sp.Slug, "ns1", "customer", "c2")
	if err := ca.AddBacklink(ctx, sp.ID, u1, t1, "belongs_to", tk.Owner.User.ID); err != nil {
		t.Fatalf("AddBacklink 1: %v", err)
	}
	if err := ca.AddBacklink(ctx, sp.ID, u2, t2, "belongs_to", tk.Owner.User.ID); err != nil {
		t.Fatalf("AddBacklink 2: %v", err)
	}
	batchMap, err := ca.ListLinkedURIsBatch(ctx, sp.ID, []string{u1, u2}, "belongs_to")
	if err != nil {
		t.Fatalf("ListLinkedURIsBatch: %v", err)
	}
	if len(batchMap[u1]) != 1 || batchMap[u1][0] != t1 || len(batchMap[u2]) != 1 || batchMap[u2][0] != t2 {
		t.Fatalf("unexpected batch backlink map: %+v", batchMap)
	}

	// 2. Verify VFSAdapter.walkDir enforces MaxFiles cap and propagates errors explicitly (no silent swallow!).
	if err := kb.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("kb.Migrate: %v", err)
	}
	vfs, err := kb.NewVFSService(kb.VFSConfig{
		DataDir:  t.TempDir(),
		Pool:     tk.Pool,
		EventBus: tk.EventBus,
	})
	if err != nil {
		t.Fatalf("NewVFSService: %v", err)
	}
	for i := 1; i <= 5; i++ {
		relPath := fmt.Sprintf("docs/sub/file-%d.txt", i)
		if _, err := vfs.WriteFile(ctx, sp.Slug, relPath, []byte("hello"), "text/plain", tk.Owner.User.ID); err != nil {
			t.Fatalf("WriteFile %s: %v", relPath, err)
		}
	}

	// Within cap -> returns all 5 files.
	vfsOK := &ontologywire.VFSAdapter{VFS: vfs, MaxFiles: 10}
	assets, err := vfsOK.ListAssets(ctx, sp.ID, sp.Slug, "docs/**/*.txt")
	if err != nil || len(assets) != 5 {
		t.Fatalf("expected 5 VFS assets within cap, got len=%d err=%v", len(assets), err)
	}

	// Exceeding MaxFiles cap -> MUST return ErrVFSWalkLimitExceeded!
	vfsCapped := &ontologywire.VFSAdapter{VFS: vfs, MaxFiles: 3}
	if _, err := vfsCapped.ListAssets(ctx, sp.ID, sp.Slug, "docs/**/*.txt"); !errors.Is(err, ontologywire.ErrVFSWalkLimitExceeded) {
		t.Fatalf("expected ErrVFSWalkLimitExceeded when files exceed MaxFiles=3, got %v", err)
	}

	// Canceled context -> MUST propagate context.Canceled (never silently return empty slice)!
	canceledCtx, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := vfsOK.ListAssets(canceledCtx, sp.ID, sp.Slug, "docs/**/*.txt"); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled to propagate from VFSAdapter.ListAssets, got %v", err)
	}
}
