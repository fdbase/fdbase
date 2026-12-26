package ontologywire_test

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/compose/ontologywire"
	"github.com/fdbase/fdbase/server/internal/core/approvals"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/internal/modules/collab"
	"github.com/fdbase/fdbase/server/internal/modules/connectors"
	"github.com/fdbase/fdbase/server/internal/modules/kb"
	"github.com/fdbase/fdbase/server/internal/modules/ontology"
	"github.com/fdbase/fdbase/server/internal/modules/tables"
	"github.com/fdbase/fdbase/server/internal/testkernel"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestOntologyConnectorsBridge_ExternalProjectionAndWriteback_PG17(t *testing.T) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)

	if err := connectors.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("connectors.Migrate: %v", err)
	}
	if err := ontology.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("ontology.Migrate: %v", err)
	}

	capTables := extruntime.NewToken[*tables.Store]("test.tables", "v2")
	capKB := extruntime.NewToken[*kb.VFSService]("test.kb", "v2")
	capCollab := extruntime.NewToken[*collab.Service]("test.collab", "v2")

	// Register & activate real connectors plugin so it provides CapConnectorProjectionReader & CapConnectorWritebackEnqueuer.
	var connSvc *connectors.Service
	connPlug := connectors.NewPlugin(connectors.PluginConfig{
		SkipMigrate: true,
		ServiceConfig: connectors.ServiceConfig{
			Pool:          tk.Pool,
			DirectPool:    tk.Pool,
			Vault:         tk.Vault,
			EventBus:      tk.EventBus,
			Approvals:     tk.Approvals,
			EnableMockERP: true,
		},
		MountHTTP: func(_ *extruntime.Scope, svc *connectors.Service) error {
			connSvc = svc
			return nil
		},
	})
	if err := tk.Container.Register(connPlug); err != nil {
		t.Fatalf("register connectors plugin: %v", err)
	}
	if err := tk.Container.ActivatePlugin(ctx, connectors.ModuleSlug); err != nil {
		t.Fatalf("activate connectors plugin: %v", err)
	}
	if connSvc == nil {
		t.Fatal("expected connectors service to be initialized")
	}

	// Register & activate real ontology plugin wired through production ontologywire.BindScopeBackends.
	var ontSvc *ontology.Service
	ontPlug := ontology.NewPlugin(ontology.PluginConfig{
		Version:     "0.1.0-test",
		Pool:        tk.Pool,
		DirectPool:  tk.Pool,
		EventBus:    tk.EventBus,
		SkipMigrate: true,
		Approvals:   &ontologywire.ApprovalsAdapter{Approvals: tk.Approvals},
		Audit:       &ontologywire.AuditAdapter{Audit: tk.Audit},
		Spaces:      &ontologywire.SpaceStoreAdapter{Store: tk.Store, Auth: tk.Auth},
		MountHTTP: func(s *extruntime.Scope, svc *ontology.Service) error {
			ontSvc = svc
			ontologywire.BindScopeBackends(s, svc, capTables, capKB, capCollab, tk.Store, tk.Approvals)
			return nil
		},
	})
	if err := tk.Container.Register(ontPlug); err != nil {
		t.Fatalf("register ontology plugin: %v", err)
	}
	if err := tk.Container.ActivatePlugin(ctx, ontology.ModuleSlug); err != nil {
		t.Fatalf("activate ontology plugin: %v", err)
	}
	if ontSvc == nil {
		t.Fatal("expected ontology service to be initialized")
	}

	sp := tk.CreateSpace(t, "erp-ont-"+uuid.NewString()[:6], "ERP Ontology Space")

	// Create a real mock_erp connector source supporting writeback and sync projections into PG17.
	src, err := connSvc.CreateSource(ctx, connectors.CreateSourceInput{
		OrgID:               tk.Org.ID,
		SpaceID:             sp.ID,
		Slug:                "sap-erp",
		Name:                "SAP Mock ERP",
		Driver:              extsdk.ConnectorDriverMockERP,
		SourceTable:         "erp_orders",
		SyncMode:            extsdk.SyncModeFullRefresh,
		SupportsWriteback:   true,
		WritebackOperations: []string{"approve_order"},
		CreatedBy:           tk.Owner.User.ID,
	})
	if err != nil {
		t.Fatalf("CreateSource: %v", err)
	}
	syncRun, err := connSvc.TriggerSync(ctx, connectors.TriggerSyncInput{
		OrgID:       tk.Org.ID,
		ConnectorID: src.ID,
		Trigger:     "manual",
	})
	if err != nil {
		t.Fatalf("TriggerSync: %v", err)
	}
	if syncRun.RowsUpserted == 0 {
		t.Fatalf("expected mock_erp sync to upsert rows, got %+v", syncRun)
	}

	// Inspect synced projection rows to know a valid source PK and customer field.
	projRows, _, err := connSvc.QueryProjections(ctx, extsdk.ProjectionQueryFilter{
		OrgID:         tk.Org.ID,
		SpaceID:       sp.ID,
		ConnectorSlug: "sap-erp",
		SourceTable:   "erp_orders",
		Limit:         10,
	})
	if err != nil || len(projRows) == 0 {
		t.Fatalf("QueryProjections: len=%d err=%v", len(projRows), err)
	}
	firstPK := projRows[0].SourcePK

	// Deploy an Ontology schema backed by external_projection ("sap-erp" / "erp_orders") with a HITL writeback ActionType.
	schema := &extsdk.OntologySchema{
		SchemaVersion: extsdk.OntologySchemaVersionV1,
		Namespace:     "erp_bridge",
		ObjectTypes: []extsdk.ObjectTypeDef{
			{
				ID:            "erp_order",
				DisplayName:   map[string]string{"en": "ERP Order"},
				PrimaryKey:    "source_pk",
				TitleProperty: "source_pk",
				Backing: extsdk.BackingSourceDef{
					Kind:        extsdk.BackingKindExternalProjection,
					Connector:   "sap-erp",
					SourceTable: "erp_orders",
				},
				Properties: []extsdk.PropertyDef{
					{Key: "source_pk", Type: extsdk.PropTypeText},
					{Key: "status", Type: extsdk.PropTypeText},
				},
			},
		},
		ActionTypes: []extsdk.ActionTypeDef{
			{
				ID:          "approve_erp_order",
				DisplayName: map[string]string{"en": "Approve ERP Order"},
				RiskLevel:   extsdk.RiskL2,
				Parameters: []extsdk.ActionParamDef{
					{Name: "order_id", Type: extsdk.ActionParamText, Required: true},
				},
				HITL: &extsdk.ActionHITLDef{
					RequireApprovalWhen: "true",
					ApproverRoles:       []string{"owner"},
				},
				Effects: []extsdk.ActionEffectDef{
					{
						Kind:      extsdk.EffectConnectorWriteback,
						Connector: "sap-erp",
						Operation: "approve_order",
						Payload:   map[string]any{"order_id": "{{params.order_id}}"},
					},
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
		Role:   "owner",
	}

	// 1. QueryObjects against live external_projection (no mocks!).
	qRes, err := ontSvc.QueryObjects(ctx, sp.ID, sp.Slug, principal, ontology.QueryObjectsInput{
		Namespace:  "erp_bridge",
		ObjectType: "erp_order",
		Limit:      20,
	})
	if err != nil {
		t.Fatalf("QueryObjects external_projection failed (bridge broken?): %v", err)
	}
	if qRes.Total != len(projRows) || len(qRes.Items) != len(projRows) {
		t.Fatalf("expected %d ERP objects, got total=%d items=%d", len(projRows), qRes.Total, len(qRes.Items))
	}
	if qRes.Items[0].Lineage == nil || qRes.Items[0].Lineage.SourcePK == "" {
		t.Fatalf("expected lineage provenance on external_projection object, got %+v", qRes.Items[0])
	}

	// 2. GetObject single lookup via ConnectorsAdapter.GetProjection.
	single, err := ontSvc.GetObject(ctx, sp.ID, sp.Slug, principal, "erp_bridge", "erp_order", firstPK)
	if err != nil {
		t.Fatalf("GetObject(%s): %v", firstPK, err)
	}
	if single.ID != firstPK {
		t.Fatalf("GetObject ID = %q, want %q", single.ID, firstPK)
	}

	// 3. Execute HITL connector_writeback ActionType -> approve via L1 approvals -> verify outbox row created!
	execRes, err := ontSvc.ExecuteAction(ctx, tk.Org.ID, sp.ID, sp.Slug, principal, ontology.ActionExecuteInput{
		Namespace:  "erp_bridge",
		ActionType: "approve_erp_order",
		Parameters: map[string]any{"order_id": firstPK},
	})
	if err != nil {
		t.Fatalf("ExecuteAction: %v", err)
	}
	if execRes.Status != ontology.ActionStatusPendingApproval || execRes.ApprovalID == "" {
		t.Fatalf("expected pending_approval with approval_id, got %+v", execRes)
	}

	// Approve L1 request using an independent admin approver (SoD enforcement) and invoke Ontology ApprovalHook.
	coApprover := tk.CreateUser(t, "erp-coadmin", "erp-coadmin@example.com", "StrongPass!123", "admin")
	decided, err := tk.Approvals.Decide(ctx, execRes.ApprovalID, coApprover.User.ID, approvals.StatusApproved, "approved for writeback bridge test")
	if err != nil {
		t.Fatalf("Approvals.Decide: %v", err)
	}
	if err := ontSvc.OnApprovalDecided(ctx, extsdk.ApprovalEvent{
		ApprovalID: decided.ID,
		Kind:       decided.Kind,
		Status:     decided.Status,
		ActorID:    coApprover.User.ID,
	}); err != nil {
		t.Fatalf("OnApprovalDecided: %v", err)
	}

	outboxItems, err := connSvc.ListWritebacks(ctx, connectors.WritebackListFilter{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		ConnectorID: src.ID,
	})
	if err != nil {
		t.Fatalf("ListWritebacks: %v", err)
	}
	if len(outboxItems) != 1 || outboxItems[0].Operation != "approve_order" || outboxItems[0].ApprovalID != execRes.ApprovalID {
		raw, _ := json.Marshal(outboxItems)
		t.Fatalf("expected 1 enqueued connector writeback outbox item, got %s", string(raw))
	}

	// 4. Verify LIFO teardown cleanly unbinds ExternalProjectionBackend when connectors unloads.
	if err := tk.Container.DeactivatePlugin(ctx, connectors.ModuleSlug); err != nil {
		t.Fatalf("DeactivatePlugin(connectors): %v", err)
	}
	if _, err := ontSvc.QueryObjects(ctx, sp.ID, sp.Slug, principal, ontology.QueryObjectsInput{
		Namespace:  "erp_bridge",
		ObjectType: "erp_order",
	}); !errors.Is(err, ontology.ErrBackingUnavailable) {
		t.Fatalf("expected ErrBackingUnavailable after connectors unload, got %v", err)
	}
}

func TestTablesAdapter_OSPWherePushdown_And_ResolveSpaceSlugO1_PG17(t *testing.T) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)
	if err := tables.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("tables.Migrate: %v", err)
	}

	sp := tk.CreateSpace(t, "osp-push-"+uuid.NewString()[:6], "OSP Pushdown Space")
	tblStore := tables.NewStoreWithPools(tk.Pool, tk.Pool, tables.WithEventBus(tk.EventBus))

	tws, err := tblStore.CreateTable(ctx, tables.CreateTableInput{
		OrgID:   tk.Org.ID,
		SpaceID: sp.ID,
		Slug:    "deals",
		Name:    "Deals",
		Fields: []tables.AddFieldInput{
			{FieldKey: "fld_region", Name: "Region", Type: tables.FieldTypeText},
			{FieldKey: "fld_amount", Name: "Amount", Type: tables.FieldTypeNumber},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable: %v", err)
	}
	actor := tables.Actor{Type: "user", ID: tk.Owner.User.ID}
	for _, row := range []map[string]any{
		{"fld_region": "APAC", "fld_amount": 100},
		{"fld_region": "EMEA", "fld_amount": 200},
		{"fld_region": "APAC", "fld_amount": 350},
	} {
		if _, err := tblStore.UpsertRecord(ctx, tws.Table.ID, actor, tables.UpsertRecordInput{Data: row}); err != nil {
			t.Fatalf("UpsertRecord: %v", err)
		}
	}

	adapter := &ontologywire.TablesAdapter{Store: tblStore}
	// Verify OSP SQL pushdown filters rows inside PG17 (only APAC rows returned).
	rows, err := adapter.QueryTableRows(ctx, sp.ID, "deals", ontology.TableQueryRequest{
		SpaceSlug:    sp.Slug,
		OSPWhereSQL:  "((data->>'fld_region') = $1)",
		OSPWhereArgs: []any{"APAC"},
	})
	if err != nil {
		t.Fatalf("QueryTableRows with OSP pushdown: %v", err)
	}
	if len(rows) != 2 {
		t.Fatalf("expected 2 APAC rows via PG17 OSP pushdown, got %d", len(rows))
	}
	for _, r := range rows {
		if r.Properties["fld_region"] != "APAC" {
			t.Fatalf("unexpected non-APAC row leaked past OSP pushdown: %+v", r.Properties)
		}
	}

	// Verify SQL injection attempts in ExtraWhereSQL are rejected fail-closed.
	for _, badSQL := range []string{
		"TRUE; DROP TABLE table_records",
		"(SELECT count(*) FROM users) > 0",
		"(data->>'fld_region') = $1 -- comment",
		"(data->>'fld_region') = $2",
	} {
		if _, err := tblStore.QueryRecords(ctx, tws.Table.ID, tables.QueryRecordsInput{
			ExtraWhereSQL:  badSQL,
			ExtraWhereArgs: []any{"APAC"},
		}); err == nil {
			t.Fatalf("expected ExtraWhereSQL %q to be rejected, got nil error", badSQL)
		}
	}

	// Verify O(1) SpaceStoreAdapter.ResolveSpaceSlug.
	spaceAdapter := &ontologywire.SpaceStoreAdapter{Store: tk.Store, Auth: tk.Auth}
	slug, orgID, err := spaceAdapter.ResolveSpaceSlug(ctx, sp.ID)
	if err != nil {
		t.Fatalf("ResolveSpaceSlug: %v", err)
	}
	if slug != sp.Slug || orgID != tk.Org.ID {
		t.Fatalf("ResolveSpaceSlug = (%q, %q), want (%q, %q)", slug, orgID, sp.Slug, tk.Org.ID)
	}
	if _, _, err := spaceAdapter.ResolveSpaceSlug(ctx, uuid.NewString()); !errors.Is(err, ontology.ErrNotFound) {
		t.Fatalf("expected ErrNotFound for missing space, got %v", err)
	}
	if !strings.HasPrefix(rows[0].BackingURI, "fdb://"+sp.Slug+"/tables/record/") {
		t.Fatalf("unexpected backing URI %q", rows[0].BackingURI)
	}
}
