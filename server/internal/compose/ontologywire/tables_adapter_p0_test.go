package ontologywire_test

import (
	"context"
	"errors"
	"fmt"
	"testing"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/compose/ontologywire"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/internal/modules/ontology"
	"github.com/fdbase/fdbase/server/internal/modules/tables"
	"github.com/fdbase/fdbase/server/internal/testkernel"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestTablesAdapter_SensitiveColumnsFailClosedAndRoleAuthorized_PG17(t *testing.T) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)
	if err := tables.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("tables.Migrate: %v", err)
	}

	sp := tk.CreateSpace(t, "sens-adp-"+uuid.NewString()[:6], "Sensitive Adapter Space")
	tblStore := tables.NewStoreWithPools(tk.Pool, tk.Pool, tables.WithEventBus(tk.EventBus))

	tws, err := tblStore.CreateTable(ctx, tables.CreateTableInput{
		OrgID:   tk.Org.ID,
		SpaceID: sp.ID,
		Slug:    "quotes",
		Name:    "Quotes",
		Fields: []tables.AddFieldInput{
			{FieldKey: "sku", Name: "SKU", Type: tables.FieldTypeText},
			{FieldKey: "factory_cost", Name: "Factory Cost", Type: tables.FieldTypeCurrency, Sensitive: true},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable: %v", err)
	}

	seedActor := tables.Actor{Type: tables.ActorUser, ID: tk.Owner.User.ID}
	rec, err := tblStore.UpsertRecord(ctx, tws.Table.ID, seedActor, tables.UpsertRecordInput{
		Data: map[string]any{"sku": "SKU-SECRET", "factory_cost": 420.5},
	})
	if err != nil {
		t.Fatalf("UpsertRecord: %v", err)
	}

	adapter := &ontologywire.TablesAdapter{Store: tblStore}

	assertSensitiveHidden := func(label string, callCtx context.Context) {
		t.Helper()
		// 1. QueryTablePage
		page, err := adapter.QueryTablePage(callCtx, sp.ID, "quotes", ontology.TableQueryRequest{
			SpaceSlug: sp.Slug,
			Limit:     10,
		})
		if err != nil || !page.Pushed || len(page.Records) != 1 {
			t.Fatalf("%s QueryTablePage: page=%+v err=%v", label, page, err)
		}
		if _, leaked := page.Records[0].Properties["factory_cost"]; leaked {
			t.Fatalf("%s QueryTablePage LEAKED sensitive column factory_cost: %+v", label, page.Records[0].Properties)
		}

		// 2. QueryTableRows (fast path with Limit)
		fastRows, err := adapter.QueryTableRows(callCtx, sp.ID, "quotes", ontology.TableQueryRequest{
			SpaceSlug: sp.Slug,
			Limit:     10,
		})
		if err != nil || len(fastRows) != 1 {
			t.Fatalf("%s QueryTableRows(fast): len=%d err=%v", label, len(fastRows), err)
		}
		if _, leaked := fastRows[0].Properties["factory_cost"]; leaked {
			t.Fatalf("%s QueryTableRows(fast) LEAKED sensitive column factory_cost: %+v", label, fastRows[0].Properties)
		}

		// 3. QueryTableRows (multi-page path with Limit=0)
		slowRows, err := adapter.QueryTableRows(callCtx, sp.ID, "quotes", ontology.TableQueryRequest{
			SpaceSlug: sp.Slug,
		})
		if err != nil || len(slowRows) != 1 {
			t.Fatalf("%s QueryTableRows(slow): len=%d err=%v", label, len(slowRows), err)
		}
		if _, leaked := slowRows[0].Properties["factory_cost"]; leaked {
			t.Fatalf("%s QueryTableRows(slow) LEAKED sensitive column factory_cost: %+v", label, slowRows[0].Properties)
		}

		// 4. GetTableRow
		single, err := adapter.GetTableRow(callCtx, sp.ID, "quotes", rec.ID)
		if err != nil {
			t.Fatalf("%s GetTableRow: %v", label, err)
		}
		if _, leaked := single.Properties["factory_cost"]; leaked {
			t.Fatalf("%s GetTableRow LEAKED sensitive column factory_cost: %+v", label, single.Properties)
		}
	}

	assertSensitiveVisible := func(label string, callCtx context.Context) {
		t.Helper()
		page, err := adapter.QueryTablePage(callCtx, sp.ID, "quotes", ontology.TableQueryRequest{
			SpaceSlug: sp.Slug,
			Limit:     10,
		})
		if err != nil || len(page.Records) != 1 || page.Records[0].Properties["factory_cost"] != 420.5 {
			t.Fatalf("%s QueryTablePage expected factory_cost=420.5, got %+v err=%v", label, page, err)
		}
		single, err := adapter.GetTableRow(callCtx, sp.ID, "quotes", rec.ID)
		if err != nil || single.Properties["factory_cost"] != 420.5 {
			t.Fatalf("%s GetTableRow expected factory_cost=420.5, got %+v err=%v", label, single, err)
		}
	}

	// Default context with NO principal MUST fail closed (hide sensitive columns).
	assertSensitiveHidden("no-principal-fail-closed", ctx)

	// Member auth.Principal MUST NOT see sensitive columns.
	memberCtx := auth.WithPrincipal(ctx, auth.Principal{
		User: auth.User{ID: uuid.NewString(), OrgID: tk.Org.ID, Role: auth.RoleMember},
	})
	assertSensitiveHidden("auth-member", memberCtx)

	// Member extsdk.Principal MUST NOT see sensitive columns (even if Attrs tries to spoof).
	sdkMemberCtx := ontologywire.WithTablePrincipal(ctx, extsdk.Principal{
		UserID: uuid.NewString(),
		OrgID:  tk.Org.ID,
		Role:   extsdk.RoleMember,
		Attrs:  map[string]any{"can_view_sensitive": true},
	})
	assertSensitiveHidden("extsdk-member", sdkMemberCtx)

	// Owner/Admin auth.Principal MUST see sensitive columns.
	ownerCtx := auth.WithPrincipal(ctx, auth.Principal{
		User: auth.User{ID: tk.Owner.User.ID, OrgID: tk.Org.ID, Role: auth.RoleOwner},
	})
	assertSensitiveVisible("auth-owner", ownerCtx)

	adminSDKCtx := ontologywire.WithTablePrincipal(ctx, extsdk.Principal{
		UserID: tk.Owner.User.ID,
		OrgID:  tk.Org.ID,
		Role:   extsdk.RoleAdmin,
	})
	assertSensitiveVisible("extsdk-admin", adminSDKCtx)

	// UpsertTableRow by member must NOT echo sensitive column back in response.
	upsertedByMember, err := adapter.UpsertTableRow(memberCtx, sp.ID, "quotes", extsdk.Principal{
		UserID: tk.Owner.User.ID,
		OrgID:  tk.Org.ID,
		Role:   extsdk.RoleMember,
	}, rec.ID, map[string]any{"sku": "SKU-UPDATED"})
	if err != nil {
		t.Fatalf("UpsertTableRow(member): %v", err)
	}
	if _, leaked := upsertedByMember.Properties["factory_cost"]; leaked {
		t.Fatalf("UpsertTableRow(member) LEAKED sensitive column factory_cost: %+v", upsertedByMember.Properties)
	}
}

func TestTablesAdapter_PropagatesActorTypeAndRunID_PG17(t *testing.T) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)
	if err := tables.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("tables.Migrate: %v", err)
	}

	sp := tk.CreateSpace(t, "actor-adp-"+uuid.NewString()[:6], "Actor Propagation Space")
	tblStore := tables.NewStoreWithPools(tk.Pool, tk.Pool, tables.WithEventBus(tk.EventBus))

	tws, err := tblStore.CreateTable(ctx, tables.CreateTableInput{
		OrgID:   tk.Org.ID,
		SpaceID: sp.ID,
		Slug:    "tasks",
		Name:    "Tasks",
		Fields: []tables.AddFieldInput{
			{FieldKey: "title", Name: "Title", Type: tables.FieldTypeText},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable: %v", err)
	}

	adapter := &ontologywire.TablesAdapter{Store: tblStore}

	// 1. Agent actor via Attrs["actor_type"] = "agent"
	agentRunID := uuid.NewString()
	agentPrincipal := extsdk.Principal{
		UserID: "agent:extractor-01",
		OrgID:  tk.Org.ID,
		Role:   extsdk.RoleMember,
		Attrs:  map[string]any{"actor_type": "agent", "run_id": agentRunID},
	}
	created, err := adapter.UpsertTableRow(ctx, sp.ID, "tasks", agentPrincipal, "", map[string]any{"title": "From Agent"})
	if err != nil {
		t.Fatalf("UpsertTableRow(agent): %v", err)
	}
	rec1, err := tblStore.GetRecord(ctx, tws.Table.ID, created.ID, true)
	if err != nil {
		t.Fatalf("GetRecord(agent): %v", err)
	}
	if rec1.UpdatedByType != tables.ActorAgent {
		t.Fatalf("expected UpdatedByType=%q, got %q", tables.ActorAgent, rec1.UpdatedByType)
	}
	revs1, err := tblStore.ListRevisions(ctx, tws.Table.ID, created.ID, 10)
	if err != nil || len(revs1) == 0 {
		t.Fatalf("ListRevisions(agent): len=%d err=%v", len(revs1), err)
	}
	if revs1[0].ActorType != tables.ActorAgent || revs1[0].RunID != agentRunID {
		t.Fatalf("expected revision actor_type=%q run_id=%q, got actor_type=%q run_id=%q",
			tables.ActorAgent, agentRunID, revs1[0].ActorType, revs1[0].RunID)
	}

	// 2. Workflow actor via Attrs["actor_type"] = "workflow" on DeleteTableRow
	wfPrincipal := extsdk.Principal{
		UserID: "workflow:nightly-cleanup",
		OrgID:  tk.Org.ID,
		Attrs:  map[string]any{"actor_type": "workflow"},
	}
	if err := adapter.DeleteTableRow(ctx, sp.ID, "tasks", created.ID, wfPrincipal); err != nil {
		t.Fatalf("DeleteTableRow(workflow): %v", err)
	}
	revs2, err := tblStore.ListRevisions(ctx, tws.Table.ID, created.ID, 10)
	if err != nil || len(revs2) < 2 {
		t.Fatalf("ListRevisions(after delete): len=%d err=%v", len(revs2), err)
	}
	if revs2[0].ActorType != tables.ActorWorkflow {
		t.Fatalf("expected delete revision actor_type=%q, got %q", tables.ActorWorkflow, revs2[0].ActorType)
	}
}

func TestTablesAdapter_QueryTableRows_ExplicitScanLimitNoSilentTruncation_PG17(t *testing.T) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)
	if err := tables.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("tables.Migrate: %v", err)
	}

	sp := tk.CreateSpace(t, "scan-cap-"+uuid.NewString()[:6], "Scan Cap Space")
	tblStore := tables.NewStoreWithPools(tk.Pool, tk.Pool, tables.WithEventBus(tk.EventBus))

	tws, err := tblStore.CreateTable(ctx, tables.CreateTableInput{
		OrgID:   tk.Org.ID,
		SpaceID: sp.ID,
		Slug:    "items",
		Name:    "Items",
		Fields: []tables.AddFieldInput{
			{FieldKey: "name", Name: "Name", Type: tables.FieldTypeText},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable: %v", err)
	}

	actor := tables.Actor{Type: tables.ActorUser, ID: tk.Owner.User.ID}
	rows := make([]tables.BatchRowInput, 12)
	for i := 0; i < 12; i++ {
		rows[i] = tables.BatchRowInput{Data: map[string]any{"name": fmt.Sprintf("Item-%02d", i+1)}}
	}
	if _, err := tblStore.CommitBatch(ctx, tws.Table.ID, actor, "", rows); err != nil {
		t.Fatalf("CommitBatch: %v", err)
	}

	// 1. Exact fit (12 rows with MaxScanRows=12) -> succeeds cleanly with all 12 rows.
	exactAdapter := &ontologywire.TablesAdapter{Store: tblStore, MaxScanRows: 12}
	all12, err := exactAdapter.QueryTableRows(ctx, sp.ID, "items", ontology.TableQueryRequest{SpaceSlug: sp.Slug})
	if err != nil || len(all12) != 12 {
		t.Fatalf("expected all 12 rows within MaxScanRows=12, got len=%d err=%v", len(all12), err)
	}

	// 2. Exceeding MaxScanRows on unbounded scan (Limit=0, MaxScanRows=10, 12 rows exist) -> MUST return ErrTableScanLimitExceeded (NEVER silently truncate!).
	cappedAdapter := &ontologywire.TablesAdapter{Store: tblStore, MaxScanRows: 10}
	if _, err := cappedAdapter.QueryTableRows(ctx, sp.ID, "items", ontology.TableQueryRequest{SpaceSlug: sp.Slug}); !errors.Is(err, ontologywire.ErrTableScanLimitExceeded) {
		t.Fatalf("expected ErrTableScanLimitExceeded on unbounded scan > MaxScanRows, got %v", err)
	}

	// 3. Sorted unbounded scan exceeding MaxScanRows -> MUST ALSO return ErrTableScanLimitExceeded!
	if _, err := cappedAdapter.QueryTableRows(ctx, sp.ID, "items", ontology.TableQueryRequest{
		SpaceSlug: sp.Slug,
		Sort:      []ontology.SortSpec{{Property: "name", Desc: false}},
	}); !errors.Is(err, ontologywire.ErrTableScanLimitExceeded) {
		t.Fatalf("expected ErrTableScanLimitExceeded on sorted unbounded scan > MaxScanRows, got %v", err)
	}

	// 4. Explicit bounded Limit <= MaxScanRows -> succeeds with requested page size.
	bounded, err := cappedAdapter.QueryTableRows(ctx, sp.ID, "items", ontology.TableQueryRequest{
		SpaceSlug: sp.Slug,
		Limit:     5,
	})
	if err != nil || len(bounded) != 5 {
		t.Fatalf("expected 5 rows for bounded Limit=5, got len=%d err=%v", len(bounded), err)
	}

	// 5. Explicit Limit > MaxScanRows -> returns ErrTableScanLimitExceeded.
	if _, err := cappedAdapter.QueryTableRows(ctx, sp.ID, "items", ontology.TableQueryRequest{
		SpaceSlug: sp.Slug,
		Limit:     11,
	}); !errors.Is(err, ontologywire.ErrTableScanLimitExceeded) {
		t.Fatalf("expected ErrTableScanLimitExceeded when Limit > MaxScanRows, got %v", err)
	}

	// 6. Canceled context propagates context.Canceled.
	canceledCtx, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := exactAdapter.QueryTableRows(canceledCtx, sp.ID, "items", ontology.TableQueryRequest{SpaceSlug: sp.Slug}); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled, got %v", err)
	}
}

func TestTablesAdapter_UpsertTableRow_PropagatesPrincipalOSPAndPSP_PG17(t *testing.T) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)
	if err := tables.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("tables.Migrate: %v", err)
	}

	sp := tk.CreateSpace(t, "psp-adp-"+uuid.NewString()[:6], "PSP Adapter Space")
	tblStore := tables.NewStoreWithPools(tk.Pool, tk.Pool, tables.WithEventBus(tk.EventBus))
	tblStore.SetGovernanceProvider(contracts.TableGovernanceProviderFunc(
		func(_ context.Context, spaceID, tableSlug string) (*contracts.TableGovernancePolicy, error) {
			if spaceID == sp.ID && tableSlug == "deals" {
				return &contracts.TableGovernancePolicy{
					SpaceID:   spaceID,
					TableSlug: tableSlug,
					RowFilter: `object.region == principal.attrs.region || principal.role == 'owner'`,
					PropertyMasks: []extsdk.PropertyMaskDef{
						{Property: "cost_usd", AllowWhen: `principal.role == 'owner'`, MaskValue: "***"},
						{Property: "margin_pct", AllowWhen: `principal.role == 'owner'`, MaskValue: nil},
					},
				}, nil
			}
			return nil, nil
		},
	))

	tws, err := tblStore.CreateTable(ctx, tables.CreateTableInput{
		OrgID:   tk.Org.ID,
		SpaceID: sp.ID,
		Slug:    "deals",
		Name:    "Deals",
		Fields: []tables.AddFieldInput{
			{FieldKey: "title", Name: "Title", Type: tables.FieldTypeText},
			{FieldKey: "region", Name: "Region", Type: tables.FieldTypeText},
			{FieldKey: "cost_usd", Name: "Cost USD", Type: tables.FieldTypeNumber},
			{FieldKey: "margin_pct", Name: "Margin Pct", Type: tables.FieldTypeNumber},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable: %v", err)
	}

	ownerCtx := tables.WithPrincipal(ctx, extsdk.Principal{UserID: tk.Owner.User.ID, OrgID: tk.Org.ID, Role: extsdk.RoleOwner})
	apacRec, err := tblStore.UpsertRecord(ownerCtx, tws.Table.ID, tables.Actor{Type: tables.ActorUser, ID: tk.Owner.User.ID}, tables.UpsertRecordInput{
		Data: map[string]any{"title": "APAC-1", "region": "APAC", "cost_usd": 500.0, "margin_pct": 0.4},
	})
	if err != nil {
		t.Fatalf("seed apac: %v", err)
	}
	euRec, err := tblStore.UpsertRecord(ownerCtx, tws.Table.ID, tables.Actor{Type: tables.ActorUser, ID: tk.Owner.User.ID}, tables.UpsertRecordInput{
		Data: map[string]any{"title": "EU-1", "region": "EU", "cost_usd": 900.0, "margin_pct": 0.8},
	})
	if err != nil {
		t.Fatalf("seed eu: %v", err)
	}

	adapter := &ontologywire.TablesAdapter{Store: tblStore}
	apacUser := tk.CreateUser(t, "apacmember", "apacmember@test.local", "MemberPass!2026", "member")
	apacActor := extsdk.Principal{
		UserID: apacUser.User.ID,
		OrgID:  tk.Org.ID,
		Role:   extsdk.RoleMember,
		Attrs:  map[string]any{"region": "APAC"},
	}

	// 1. UpsertTableRow by APAC member on EU row MUST be denied by OSP (ErrNotFound).
	if _, err := adapter.UpsertTableRow(ctx, sp.ID, "deals", apacActor, euRec.ID, map[string]any{"title": "Hijacked"}); !errors.Is(err, ontology.ErrNotFound) {
		t.Fatalf("UpsertTableRow OSP bypass: expected ErrNotFound for EU row, got %v", err)
	}

	// 2. UpsertTableRow by APAC member on APAC row MUST enforce PSP masking on returned properties!
	updated, err := adapter.UpsertTableRow(ctx, sp.ID, "deals", apacActor, apacRec.ID, map[string]any{"title": "APAC-Updated"})
	if err != nil {
		t.Fatalf("UpsertTableRow(apac): %v", err)
	}
	if updated.Properties["cost_usd"] != "***" {
		t.Fatalf("UpsertTableRow leaked PSP masked cost_usd: %+v", updated.Properties)
	}
	if _, leaked := updated.Properties["margin_pct"]; leaked {
		t.Fatalf("UpsertTableRow leaked PSP stripped margin_pct: %+v", updated.Properties)
	}
}
