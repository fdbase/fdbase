package ontologywire_test

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/compose/ontologywire"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/modules/ontology"
	"github.com/fdbase/fdbase/server/internal/modules/tables"
	"github.com/fdbase/fdbase/server/internal/testkernel"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestP3_UnifiedZeroTrustAcrossTablesOntologyMCPAndImplicitProjection_PG17(t *testing.T) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)
	if err := tables.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("tables.Migrate: %v", err)
	}
	if err := ontology.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("ontology.Migrate: %v", err)
	}

	sp := tk.CreateSpace(t, "p3-unified-"+uuid.NewString()[:6], "P3 Unified Space")
	member := tk.CreateUser(t, "p3mem", "p3mem@test.local", "MemberPass!2026", auth.RoleMember)
	tk.GrantSpaceAccess(t, sp.Slug, member.User.ID, auth.PermWrite)

	tblStore := tables.NewStoreWithPools(tk.Pool, tk.Pool, tables.WithEventBus(tk.EventBus))
	tblAdapter := &ontologywire.TablesAdapter{Store: tblStore}

	ontPlug := ontology.NewPlugin(ontology.PluginConfig{
		Pool:         tk.Pool,
		DirectPool:   tk.Pool,
		EventBus:     tk.EventBus,
		SkipMigrate:  true,
		NativeTables: tblAdapter,
		Approvals:    &ontologywire.ApprovalsAdapter{Approvals: tk.Approvals},
		Audit:        &ontologywire.AuditAdapter{Audit: tk.Audit},
		Spaces:       &ontologywire.SpaceStoreAdapter{Store: tk.Store, Auth: tk.Auth},
	})
	tk.MountPlugin(t, ontPlug)
	ontSvc := ontPlug.Service()

	// Wire Layer 2 TableGovernanceProvider (zero cross-module import / zero cross-table SQL) + L1 Approvals!
	govBridge := ontologywire.NewTableGovernanceBridge(ontSvc, 0)
	tblStore.SetGovernanceProvider(govBridge)
	tblStore.SetApprovalRequester(&ontologywire.TablesApprovalRequester{Approvals: tk.Approvals})
	tblHook := tblStore.ApprovalHook()

	// 1. Create table and add a field -> verify EventBaseFieldSchemaChanged triggers implicit ObjectType projection!
	tws, err := tblStore.CreateTable(ctx, tables.CreateTableInput{
		OrgID:              tk.Org.ID,
		SpaceID:            sp.ID,
		Slug:               "sales_orders",
		Name:               "Sales Orders",
		ApprovalLockFields: []string{"discount_pct"},
		Fields: []tables.AddFieldInput{
			{FieldKey: "order_no", Name: "Order No", Type: tables.FieldTypeText},
			{FieldKey: "region", Name: "Region", Type: tables.FieldTypeText},
			{FieldKey: "cost_usd", Name: "Cost USD", Type: tables.FieldTypeNumber},
			{FieldKey: "discount_pct", Name: "Discount Pct", Type: tables.FieldTypeNumber},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable: %v", err)
	}
	if _, err := tblStore.AddField(ctx, tws.Table.ID, tables.AddFieldInput{
		FieldKey: "notes", Name: "Notes", Type: tables.FieldTypeText,
	}); err != nil {
		t.Fatalf("AddField: %v", err)
	}

	implicitNS := ontology.ImplicitNamespaceForSpace(sp.Slug)
	var implicitRec *ontology.OntologyRecord
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		implicitRec, err = ontSvc.GetSchema(ctx, sp.ID, implicitNS)
		if err == nil && implicitRec != nil {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if err != nil {
		t.Fatalf("expected implicit ObjectType schema in namespace %q after field schema change, got err=%v", implicitNS, err)
	}
	if len(implicitRec.Effective.ObjectTypes) != 1 || implicitRec.Effective.ObjectTypes[0].ID != "sales_orders" {
		t.Fatalf("unexpected implicit object types: %+v", implicitRec.Effective.ObjectTypes)
	}

	// Apply human RFC 7396 Tenant Overlay adding custom description & displayName, then add ANOTHER column
	// and verify the human Overlay is 100% preserved!
	_, err = ontSvc.UpsertTenantOverlay(ctx, tk.Org.ID, sp.ID, sp.Slug, implicitNS, tk.Owner.User.ID, map[string]any{
		"objectTypes": []any{
			map[string]any{
				"id":          "sales_orders",
				"description": "Human Curated Sales Orders Overlay",
			},
		},
	})
	if err != nil {
		t.Fatalf("UpsertTenantOverlay: %v", err)
	}
	if _, err := tblStore.AddField(ctx, tws.Table.ID, tables.AddFieldInput{
		FieldKey: "priority", Name: "Priority", Type: tables.FieldTypeText,
	}); err != nil {
		t.Fatalf("AddField priority: %v", err)
	}
	var reloadedImplicit *ontology.OntologyRecord
	var sawPriority bool
	deadline2 := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline2) {
		reloadedImplicit, err = ontSvc.GetSchema(ctx, sp.ID, implicitNS)
		if err == nil && reloadedImplicit != nil {
			for _, p := range reloadedImplicit.Effective.ObjectTypes[0].Properties {
				if p.Key == "priority" {
					sawPriority = true
					break
				}
			}
			if sawPriority {
				break
			}
		}
		time.Sleep(25 * time.Millisecond)
	}
	if err != nil {
		t.Fatalf("GetSchema after second field add: %v", err)
	}
	if reloadedImplicit.Effective.ObjectTypes[0].Description != "Human Curated Sales Orders Overlay" {
		t.Fatalf("human RFC 7396 overlay was clobbered! got description=%q", reloadedImplicit.Effective.ObjectTypes[0].Description)
	}
	if !sawPriority {
		t.Fatalf("expected new field 'priority' projected into implicit ObjectType")
	}

	// 2. Deploy business Ontology schema with OSP rowFilter & PSP propertyMasks bound to sales_orders.
	_, _, err = ontSvc.UpsertSchema(ctx, tk.Org.ID, sp.ID, sp.Slug, tk.Owner.User.ID, &extsdk.OntologySchema{
		SchemaVersion: extsdk.OntologySchemaVersionV1,
		Namespace:     "crm_gov",
		ObjectTypes: []extsdk.ObjectTypeDef{
			{
				ID:         "order",
				PrimaryKey: "order_no",
				Backing:    extsdk.BackingSourceDef{Kind: extsdk.BackingKindNativeTable, TableSlug: "sales_orders"},
				Properties: []extsdk.PropertyDef{
					{Key: "order_no", Type: extsdk.PropTypeText},
					{Key: "region", Type: extsdk.PropTypeText},
					{Key: "cost_usd", Type: extsdk.PropTypeNumber, Sensitivity: extsdk.SensitivityRestricted},
					{Key: "discount_pct", Type: extsdk.PropTypeNumber},
				},
				Policies: &extsdk.ObjectPoliciesDef{
					RowFilter: `object.region == principal.attrs.region || principal.role == 'owner'`,
					PropertyMasks: []extsdk.PropertyMaskDef{
						{Property: "cost_usd", AllowWhen: `principal.role == 'owner'`, MaskValue: nil},
					},
				},
			},
		},
	})
	if err != nil {
		t.Fatalf("UpsertSchema crm_gov: %v", err)
	}
	govBridge.InvalidateSpace(sp.ID)

	// Seed APAC & EU records as Owner.
	ownerSDK := extsdk.Principal{UserID: tk.Owner.User.ID, OrgID: tk.Org.ID, Role: auth.RoleOwner}
	apacMemberSDK := extsdk.Principal{
		UserID: member.User.ID,
		OrgID:  tk.Org.ID,
		Role:   auth.RoleMember,
		Attrs:  map[string]any{"region": "APAC"},
	}
	seedActor := tables.Actor{Type: tables.ActorUser, ID: tk.Owner.User.ID}
	apacRec, err := tblStore.UpsertRecord(tables.WithPrincipal(ctx, ownerSDK), tws.Table.ID, seedActor, tables.UpsertRecordInput{
		Data: map[string]any{"order_no": "SO-APAC-1", "region": "APAC", "cost_usd": 1500.0},
	})
	if err != nil {
		t.Fatalf("seed APAC: %v", err)
	}
	_, err = tblStore.UpsertRecord(tables.WithPrincipal(ctx, ownerSDK), tws.Table.ID, seedActor, tables.UpsertRecordInput{
		Data: map[string]any{"order_no": "SO-EU-1", "region": "EU", "cost_usd": 8800.0},
	})
	if err != nil {
		t.Fatalf("seed EU: %v", err)
	}

	// 3. Red-Team Check across BOTH direct /api/v1/tables/* path AND Ontology OSDK path!
	// Surface A: Direct tables.Store (backs /api/v1/tables/* and MCP tools)
	memAuthCtx := auth.WithPrincipal(ctx, auth.Principal{
		User:  member.User,
		Org:   tk.Org,
		Attrs: map[string]any{"region": "APAC"},
	})
	tblRes, err := tblStore.QueryRecords(memAuthCtx, tws.Table.ID, tables.QueryRecordsInput{Limit: 50, CanViewSensitive: true})
	if err != nil {
		t.Fatalf("tables.Store QueryRecords: %v", err)
	}
	if len(tblRes.Items) != 1 || tblRes.Items[0].Data["order_no"] != "SO-APAC-1" {
		t.Fatalf("tables surface OSP leak: %+v", tblRes.Items)
	}
	if _, leaked := tblRes.Items[0].Data["cost_usd"]; leaked {
		t.Fatalf("tables surface PSP leak: cost_usd present")
	}

	// Surface B: Ontology OSDK QueryObjects
	ontRes, err := ontSvc.QueryObjects(ontologywire.WithTablePrincipal(ctx, apacMemberSDK), sp.ID, sp.Slug, apacMemberSDK, ontology.QueryObjectsInput{
		Namespace:  "crm_gov",
		ObjectType: "order",
		Limit:      50,
	})
	if err != nil {
		t.Fatalf("ontology QueryObjects: %v", err)
	}
	if len(ontRes.Items) != 1 || ontRes.Items[0].Properties["order_no"] != "SO-APAC-1" {
		t.Fatalf("ontology surface OSP leak: %+v", ontRes.Items)
	}
	if _, leaked := ontRes.Items[0].Properties["cost_usd"]; leaked {
		t.Fatalf("ontology surface PSP leak: cost_usd present")
	}

	// 4. End-to-end real L1 core/approvals HITL lock gate on approval_lock_fields (`discount_pct`)!
	_, err = tblStore.UpsertRecord(memAuthCtx, tws.Table.ID, tables.Actor{Type: tables.ActorUser, ID: member.User.ID}, tables.UpsertRecordInput{
		RecordID: apacRec.ID,
		Data:     map[string]any{"discount_pct": 0.30},
	})
	var appErr *tables.ApprovalRequiredError
	if !errors.As(err, &appErr) || appErr.ApprovalID == "" {
		t.Fatalf("expected ApprovalRequiredError with real L1 approval_id, got %v", err)
	}

	// Approve the real L1 approval ticket and invoke TableApprovalHook -> atomic persistence!
	decided, err := tk.Approvals.Decide(ctx, appErr.ApprovalID, tk.Owner.User.ID, "approved", "approved by owner")
	if err != nil {
		t.Fatalf("Approvals.Decide: %v", err)
	}
	if err := tblHook.OnApprovalDecided(ctx, extsdk.ApprovalEvent{
		ApprovalID: decided.ID,
		Kind:       decided.Kind,
		SpaceID:    decided.SpaceID,
		Status:     decided.Status,
		ActorID:    tk.Owner.User.ID,
		Payload:    decided.Payload,
	}); err != nil {
		t.Fatalf("tblHook.OnApprovalDecided: %v", err)
	}

	finalRec, err := tblStore.GetRecord(tables.WithPrincipal(ctx, ownerSDK), tws.Table.ID, apacRec.ID, true)
	if err != nil {
		t.Fatalf("GetRecord after L1 approval: %v", err)
	}
	if finalRec.Data["discount_pct"] != 0.30 {
		t.Fatalf("expected approved discount_pct=0.30, got %+v", finalRec.Data)
	}
}
