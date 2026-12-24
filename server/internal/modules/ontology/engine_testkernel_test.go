package ontology_test

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	apiontology "github.com/realchendahuang/fdbase/server/internal/api/ontology"
	"github.com/realchendahuang/fdbase/server/internal/compose/ontologywire"
	"github.com/realchendahuang/fdbase/server/internal/core/approvals"
	coreops "github.com/realchendahuang/fdbase/server/internal/core/ops"
	extruntime "github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	"github.com/realchendahuang/fdbase/server/internal/modules/ontology"
	"github.com/realchendahuang/fdbase/server/internal/testkernel"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

// --- Thread-safe test backing adapters (zero cross-module dependency) ---

type memNativeTableBackend struct {
	mu      sync.RWMutex
	rows    map[string]map[string]ontology.BackingRecord // tableSlug -> recordID -> record
	lastSQL string
}

func newMemNativeTableBackend() *memNativeTableBackend {
	return &memNativeTableBackend{rows: make(map[string]map[string]ontology.BackingRecord)}
}

func (m *memNativeTableBackend) seed(tableSlug string, rec ontology.BackingRecord) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.rows[tableSlug] == nil {
		m.rows[tableSlug] = make(map[string]ontology.BackingRecord)
	}
	m.rows[tableSlug][rec.ID] = rec
}

func (m *memNativeTableBackend) QueryTableRows(_ context.Context, _, tableSlug string, req ontology.TableQueryRequest) ([]ontology.BackingRecord, error) {
	m.mu.Lock()
	m.lastSQL = req.OSPWhereSQL
	m.mu.Unlock()

	m.mu.RLock()
	defer m.mu.RUnlock()
	tbl := m.rows[tableSlug]
	out := make([]ontology.BackingRecord, 0, len(tbl))
	for _, r := range tbl {
		cp := r
		cp.Properties = cloneProps(r.Properties)
		out = append(out, cp)
	}
	return out, nil
}

func (m *memNativeTableBackend) GetTableRow(_ context.Context, _, tableSlug, recordID string) (*ontology.BackingRecord, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	r, ok := m.rows[tableSlug][recordID]
	if !ok {
		return nil, ontology.ErrNotFound
	}
	cp := r
	cp.Properties = cloneProps(r.Properties)
	return &cp, nil
}

func (m *memNativeTableBackend) UpsertTableRow(_ context.Context, spaceID, tableSlug string, _ extsdk.Principal, recordID string, patch map[string]any) (*ontology.BackingRecord, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.rows[tableSlug] == nil {
		m.rows[tableSlug] = make(map[string]ontology.BackingRecord)
	}
	if recordID == "" {
		recordID = "rec_" + uuid.NewString()[:8]
	}
	rec, exists := m.rows[tableSlug][recordID]
	if !exists {
		now := time.Now().UTC()
		rec = ontology.BackingRecord{
			ID:         recordID,
			BackingURI: "fdb://" + spaceID + "/tables/record/" + tableSlug + ":" + recordID,
			Properties: map[string]any{},
			UpdatedAt:  &now,
		}
	}
	props := cloneProps(rec.Properties)
	for k, v := range patch {
		props[k] = v
	}
	now := time.Now().UTC()
	rec.Properties = props
	rec.UpdatedAt = &now
	m.rows[tableSlug][recordID] = rec
	cp := rec
	cp.Properties = cloneProps(rec.Properties)
	return &cp, nil
}

func (m *memNativeTableBackend) DeleteTableRow(_ context.Context, _, tableSlug, recordID string, _ extsdk.Principal) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.rows[tableSlug], recordID)
	return nil
}

type memVFSBackend struct {
	mu     sync.RWMutex
	assets map[string]ontology.BackingRecord
}

func (v *memVFSBackend) ListAssets(_ context.Context, _, _, _ string) ([]ontology.BackingRecord, error) {
	v.mu.RLock()
	defer v.mu.RUnlock()
	out := make([]ontology.BackingRecord, 0, len(v.assets))
	for _, a := range v.assets {
		cp := a
		cp.Properties = cloneProps(a.Properties)
		out = append(out, cp)
	}
	return out, nil
}

func (v *memVFSBackend) GetAsset(_ context.Context, _, _, id string) (*ontology.BackingRecord, error) {
	v.mu.RLock()
	defer v.mu.RUnlock()
	a, ok := v.assets[id]
	if !ok {
		return nil, ontology.ErrNotFound
	}
	cp := a
	cp.Properties = cloneProps(a.Properties)
	return &cp, nil
}

type memExternalProjectionBackend struct {
	mu         sync.RWMutex
	rows       map[string]ontology.BackingRecord
	writebacks []extsdk.WritebackRequest
}

func (e *memExternalProjectionBackend) QueryProjections(_ context.Context, _, _, _ string, _ ontology.ProjectionQueryRequest) ([]ontology.BackingRecord, error) {
	e.mu.RLock()
	defer e.mu.RUnlock()
	out := make([]ontology.BackingRecord, 0, len(e.rows))
	for _, r := range e.rows {
		cp := r
		cp.Properties = cloneProps(r.Properties)
		out = append(out, cp)
	}
	return out, nil
}

func (e *memExternalProjectionBackend) GetProjection(_ context.Context, _, _, _, sourcePK string) (*ontology.BackingRecord, error) {
	e.mu.RLock()
	defer e.mu.RUnlock()
	r, ok := e.rows[sourcePK]
	if !ok {
		return nil, ontology.ErrNotFound
	}
	cp := r
	cp.Properties = cloneProps(r.Properties)
	return &cp, nil
}

func (e *memExternalProjectionBackend) EnqueueWriteback(_ context.Context, req extsdk.WritebackRequest) (*extsdk.WritebackResponse, error) {
	e.mu.Lock()
	e.writebacks = append(e.writebacks, req)
	e.mu.Unlock()
	return &extsdk.WritebackResponse{
		RequestID:   req.RequestID,
		Status:      extsdk.WritebackStatusSucceeded,
		ExternalRef: "ERP-WB-" + req.RequestID[:8],
		CompletedAt: time.Now().UTC(),
	}, nil
}

func (e *memExternalProjectionBackend) writebackCount() int {
	e.mu.RLock()
	defer e.mu.RUnlock()
	return len(e.writebacks)
}

func (e *memExternalProjectionBackend) lastWriteback() extsdk.WritebackRequest {
	e.mu.RLock()
	defer e.mu.RUnlock()
	return e.writebacks[len(e.writebacks)-1]
}

type mockWireActionExec struct {
	mu    sync.Mutex
	calls []extsdk.ActionExecuteRequest
}

func (w *mockWireActionExec) ExecuteAction(_ context.Context, _ string, req extsdk.ActionExecuteRequest) (*extsdk.ActionExecuteResponse, error) {
	w.mu.Lock()
	w.calls = append(w.calls, req)
	w.mu.Unlock()
	return &extsdk.ActionExecuteResponse{
		ExecutionID: req.ExecutionID,
		Status:      "succeeded",
		Mutations: []extsdk.ActionMutation{
			{
				Kind:       extsdk.EffectMutateObject,
				ObjectType: "sales_order",
				ObjectID:   req.Parameters["order_id"].(string),
				Patch:      map[string]any{"fld_status": "synced_erp"},
			},
		},
		Output: map[string]any{"erp_synced": true},
	}, nil
}

func (w *mockWireActionExec) ExecuteConnectorWriteback(_ context.Context, _ string, _ extsdk.Principal, req extsdk.WritebackRequest) (*extsdk.WritebackResponse, error) {
	return &extsdk.WritebackResponse{RequestID: req.RequestID, Status: extsdk.WritebackStatusSucceeded}, nil
}

func cloneProps(in map[string]any) map[string]any {
	out := make(map[string]any, len(in))
	for k, v := range in {
		out[k] = v
	}
	return out
}

func tradeOntologyFixture() *extsdk.OntologySchema {
	return &extsdk.OntologySchema{
		SchemaVersion: extsdk.OntologySchemaVersionV1,
		Namespace:     "trade",
		Description:   "Foreign Trade Enterprise Ontology",
		ObjectTypes: []extsdk.ObjectTypeDef{
			{
				ID:            "customer",
				Backing:       extsdk.BackingSourceDef{Kind: extsdk.BackingKindExternalProjection, Connector: "erp-mock", SourceTable: "customers", SyncMode: extsdk.SyncModeFullRefresh},
				PrimaryKey:    "fld_cust_id",
				TitleProperty: "fld_name",
				Properties: []extsdk.PropertyDef{
					{Key: "fld_cust_id", Type: extsdk.PropTypeText, Required: true},
					{Key: "fld_name", Type: extsdk.PropTypeText, Required: true},
					{Key: "fld_region", Type: extsdk.PropTypeText},
				},
				Policies: &extsdk.ObjectPoliciesDef{
					RowFilter: "principal.role in ['owner', 'admin'] || object.fld_region in principal.attrs.regions",
				},
			},
			{
				ID:            "sales_order",
				Backing:       extsdk.BackingSourceDef{Kind: extsdk.BackingKindNativeTable, TableSlug: "sales_orders"},
				PrimaryKey:    "fld_order_no",
				TitleProperty: "fld_order_no",
				Properties: []extsdk.PropertyDef{
					{Key: "fld_order_no", Type: extsdk.PropTypeText, Required: true},
					{Key: "fld_cust_id", Type: extsdk.PropTypeText, Required: true},
					{Key: "fld_region", Type: extsdk.PropTypeText, Required: true},
					{Key: "fld_amount", Type: extsdk.PropTypeCurrency, Required: true},
					{Key: "fld_discount_pct", Type: extsdk.PropTypePercent},
					{Key: "fld_net_total", Type: extsdk.PropTypeFormula, Expr: "fld_amount * (1 - fld_discount_pct / 100.0)"},
					{Key: "fld_cost_price", Type: extsdk.PropTypeCurrency, Sensitivity: extsdk.SensitivityRestricted},
					{Key: "fld_status", Type: extsdk.PropTypeText},
				},
				Policies: &extsdk.ObjectPoliciesDef{
					RowFilter: "principal.role in ['owner', 'admin'] || object.fld_region in principal.attrs.regions",
					PropertyMasks: []extsdk.PropertyMaskDef{
						{
							Property:  "fld_cost_price",
							AllowWhen: "principal.role in ['owner', 'admin'] || principal.attrs.department == 'finance'",
						},
					},
				},
			},
			{
				ID:            "contract_pdf",
				Backing:       extsdk.BackingSourceDef{Kind: extsdk.BackingKindVFSAsset, PathGlob: "contracts/*.pdf"},
				TitleProperty: "name",
				Properties: []extsdk.PropertyDef{
					{Key: "path", Type: extsdk.PropTypeText},
					{Key: "name", Type: extsdk.PropTypeText},
					{Key: "mime_type", Type: extsdk.PropTypeText},
				},
			},
		},
		LinkTypes: []extsdk.LinkTypeDef{
			{
				ID:          "customer_orders",
				From:        "customer",
				To:          "sales_order",
				Cardinality: extsdk.CardinalityOneToMany,
				Storage:     extsdk.LinkStorageJoin,
				Join:        &extsdk.LinkJoinDef{FromProperty: "fld_cust_id", ToProperty: "fld_cust_id"},
			},
			{
				ID:          "order_contracts",
				From:        "sales_order",
				To:          "contract_pdf",
				Cardinality: extsdk.CardinalityOneToMany,
				Storage:     extsdk.LinkStorageLinkTable,
			},
		},
		ActionTypes: []extsdk.ActionTypeDef{
			{
				ID:          "request_special_discount",
				Description: "Apply a discount to a sales order with validation guardrails and conditional HITL approval",
				RiskLevel:   extsdk.RiskL2,
				Parameters: []extsdk.ActionParamDef{
					{Name: "order_id", Type: extsdk.ActionParamObjectRef, ObjectType: "sales_order", Required: true},
					{Name: "discount_pct", Type: extsdk.ActionParamPercent, Required: true},
					{Name: "reason", Type: extsdk.ActionParamText, Required: true},
				},
				Validations: []extsdk.ActionValidationDef{
					{Expr: "params.discount_pct >= 0 && params.discount_pct <= 30", Message: "Discount cannot exceed 30%"},
					{Expr: "target.order_id.fld_status != 'closed'", Message: "Cannot discount a closed order"},
				},
				HITL: &extsdk.ActionHITLDef{
					RequireApprovalWhen: "params.discount_pct > 10",
					ApproverRoles:       []string{"admin", "owner"},
				},
				Effects: []extsdk.ActionEffectDef{
					{
						Kind:   extsdk.EffectMutateObject,
						Target: "order_id",
						Patch: map[string]any{
							"fld_discount_pct": "params.discount_pct",
							"fld_status":       "discounted",
						},
					},
					{
						Kind:      extsdk.EffectConnectorWriteback,
						Connector: "erp-mock",
						Operation: "update_order_discount",
						Payload: map[string]any{
							"order_no":     "target.order_id.fld_order_no",
							"discount_pct": "params.discount_pct",
						},
					},
					{
						Kind: extsdk.EffectEmitEvent,
						Type: "trade.order.discounted",
						Payload: map[string]any{
							"order_no":     "target.order_id.fld_order_no",
							"discount_pct": "params.discount_pct",
						},
					},
				},
			},
			{
				ID:        "sync_erp_order",
				RiskLevel: extsdk.RiskL1,
				Parameters: []extsdk.ActionParamDef{
					{Name: "order_id", Type: extsdk.ActionParamObjectRef, ObjectType: "sales_order", Required: true},
				},
				Effects: []extsdk.ActionEffectDef{
					{
						Kind:         extsdk.EffectWireFunction,
						PluginSlug:   "ext-erp-sidecar",
						FunctionName: "push_order",
					},
				},
			},
		},
	}
}

func TestOntologyModule_NewTestKernel_FullLifecycleSecurityHITLAndMCP(t *testing.T) {
	ctx := context.Background()

	ontHandler := &apiontology.Handler{}
	tk := testkernel.NewTestKernel(t, testkernel.WithExtraRegistrars(ontHandler))

	tablesMock := newMemNativeTableBackend()
	vfsMock := &memVFSBackend{assets: map[string]ontology.BackingRecord{
		"contracts/eu-001.pdf": {
			ID:         "contracts/eu-001.pdf",
			BackingURI: "fdb://trade-space/vfs/file/contracts/eu-001.pdf",
			Properties: map[string]any{"path": "contracts/eu-001.pdf", "name": "eu-001.pdf", "mime_type": "application/pdf"},
		},
	}}
	now := time.Now().UTC()
	extProjMock := &memExternalProjectionBackend{rows: map[string]ontology.BackingRecord{
		"cust_eu": {
			ID:         "cust_eu",
			BackingURI: "fdb://trade-space/connectors/projection/erp-mock:cust_eu",
			Properties: map[string]any{"fld_cust_id": "cust_eu", "fld_name": "EuroTech GmbH", "fld_region": "EU"},
			Lineage:    &extsdk.RecordLineage{SourceSystem: "erp-mock", SourceTable: "customers", SourcePK: "cust_eu", SyncedAt: now},
		},
		"cust_us": {
			ID:         "cust_us",
			BackingURI: "fdb://trade-space/connectors/projection/erp-mock:cust_us",
			Properties: map[string]any{"fld_cust_id": "cust_us", "fld_name": "USCorp Inc", "fld_region": "US"},
			Lineage:    &extsdk.RecordLineage{SourceSystem: "erp-mock", SourceTable: "customers", SourcePK: "cust_us", SyncedAt: now},
		},
	}}
	wireMock := &mockWireActionExec{}

	tablesMock.seed("sales_orders", ontology.BackingRecord{
		ID: "ord_eu_1",
		Properties: map[string]any{
			"fld_order_no":     "SO-EU-001",
			"fld_cust_id":      "cust_eu",
			"fld_region":       "EU",
			"fld_amount":       10000.0,
			"fld_discount_pct": 0.0,
			"fld_cost_price":   6200.0,
			"fld_status":       "open",
		},
	})
	tablesMock.seed("sales_orders", ontology.BackingRecord{
		ID: "ord_us_1",
		Properties: map[string]any{
			"fld_order_no":     "SO-US-001",
			"fld_cust_id":      "cust_us",
			"fld_region":       "US",
			"fld_amount":       25000.0,
			"fld_discount_pct": 0.0,
			"fld_cost_price":   15000.0,
			"fld_status":       "open",
		},
	})

	ontPlugin := ontology.NewPlugin(ontology.PluginConfig{
		Pool:               tk.Pool,
		DirectPool:         tk.Pool,
		EventBus:           tk.EventBus,
		NativeTables:       tablesMock,
		VFSAssets:          vfsMock,
		ExternalProjection: extProjMock,
		WireActions:        wireMock,
		Approvals:          &ontologywire.ApprovalsAdapter{Approvals: tk.Approvals},
		Audit:              &ontologywire.AuditAdapter{Audit: tk.Audit},
		Spaces:             &ontologywire.SpaceStoreAdapter{Store: tk.Store, Auth: tk.Auth},
		MountHTTP: func(s *extruntime.Scope, svc *ontology.Service) error {
			ontHandler.Auth = tk.Auth
			ontHandler.Store = tk.Store
			ontHandler.Ontology = svc
			s.Defer(func(context.Context) error {
				ontHandler.Ontology = nil
				return nil
			})
			return nil
		},
	})

	tk.MountPlugin(t, ontPlugin)
	svc := ontPlugin.Service()

	// Create space + outsider user (no access) + euSales (read-only) + approver admin user.
	sp := tk.CreateSpace(t, "trade-space-"+uuid.NewString()[:6], "Trade Space")
	outsider := tk.CreateUser(t, "outsider", "outsider@test.local", "OutsiderPass!2026", "member")
	euSalesUser := tk.CreateUser(t, "eusales", "eusales@test.local", "EuSalesPass!2026", "member")
	tk.GrantSpaceAccess(t, sp.Slug, euSalesUser.User.ID, "read")
	approver := tk.CreateUser(t, "approver", "approver@test.local", "ApproverPass!2026", "admin")
	tk.GrantSpaceAccess(t, sp.Slug, approver.User.ID, "admin")

	// 1. Cross-space / unauthorized user MUST receive 403 on REST endpoints.
	resp, _ := tk.AuthRequest(t, outsider, http.MethodGet, "/api/v1/ontology/spaces/"+sp.Slug+"/schemas", nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for unauthorized outsider, got %d", resp.StatusCode)
	}

	// 2. Register v1 Ontology Schema via REST PUT.
	fixture := tradeOntologyFixture()
	resp, raw := tk.AuthRequest(t, tk.Owner, http.MethodPut, "/api/v1/ontology/spaces/"+sp.Slug+"/schemas", map[string]any{
		"schema": fixture,
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("PUT schema expected 200, got %d: %s", resp.StatusCode, raw)
	}

	// Create explicit link_table link: ord_eu_1 -> contracts/eu-001.pdf.
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/ontology/spaces/"+sp.Slug+"/namespaces/trade/links/order_contracts", map[string]any{
		"from_id": "ord_eu_1",
		"to_id":   "contracts/eu-001.pdf",
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("POST create link expected 201, got %d: %s", resp.StatusCode, raw)
	}

	// 3. L5 Tenant Overlay + Base Upgrade Plan + Upgrade Preservation + Rollback Preservation.
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPut, "/api/v1/ontology/spaces/"+sp.Slug+"/schemas/trade/overlay", map[string]any{
		"patch": map[string]any{
			"objectTypes": []any{
				map[string]any{
					"id": "sales_order",
					"properties": []any{
						map[string]any{"key": "fld_tenant_tag", "type": "text"},
					},
				},
			},
		},
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("PUT overlay expected 200, got %d: %s", resp.StatusCode, raw)
	}

	// Plan v2 upgrade adding fld_incoterms -> must preserve fld_tenant_tag!
	v2 := tradeOntologyFixture()
	v2.ObjectTypes[1].Properties = append(v2.ObjectTypes[1].Properties, extsdk.PropertyDef{Key: "fld_incoterms", Type: extsdk.PropTypeText})
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/ontology/spaces/"+sp.Slug+"/schemas/plan", map[string]any{
		"schema": v2,
	})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "fld_tenant_tag") || !strings.Contains(string(raw), "fld_incoterms") {
		t.Fatalf("POST plan expected preserved tenant overlay + new base prop, got %d: %s", resp.StatusCode, raw)
	}

	// 4. Unified Semantic Query across all 3 backing sources + Aggregations + Formula + OSP/PSP!
	euSalesPrincipal := extsdk.Principal{
		UserID: euSalesUser.User.ID,
		OrgID:  tk.Org.ID,
		Role:   "member",
		Attrs:  map[string]any{"regions": []string{"EU"}, "department": "sales"},
	}
	outsiderPrincipal := extsdk.Principal{
		UserID: outsider.User.ID,
		OrgID:  tk.Org.ID,
		Role:   "member",
		Attrs:  map[string]any{"regions": []string{"EU"}},
	}
	ownerPrincipal := tk.PrincipalOf(tk.Owner, "*")

	// 4a. Owner sees BOTH EU and US orders AND sees fld_cost_price.
	ownerQ, err := svc.QueryObjects(ctx, sp.ID, sp.Slug, ownerPrincipal, ontology.QueryObjectsInput{
		Namespace:  "trade",
		ObjectType: "sales_order",
		Aggregates: []ontology.AggregateSpec{
			{Alias: "order_count", Op: "count"},
			{Alias: "total_amount", Op: "sum", Property: "fld_amount"},
		},
	})
	if err != nil {
		t.Fatalf("owner QueryObjects: %v", err)
	}
	if ownerQ.Total != 2 || ownerQ.Aggregations["total_amount"] != 35000.0 {
		t.Fatalf("expected 2 orders totaling 35000 for owner, got %+v", ownerQ)
	}
	if _, hasCost := ownerQ.Items[0].Properties["fld_cost_price"]; !hasCost {
		t.Fatalf("expected owner to see fld_cost_price, got %+v", ownerQ.Items[0].Properties)
	}
	if !strings.HasPrefix(ownerQ.Items[0].URI, "fdb://"+sp.Slug+"/ontology/sales_order/trade:") {
		t.Fatalf("unexpected canonical fdb:// URI: %s", ownerQ.Items[0].URI)
	}

	// 4b. EU sales member: OSP filters out US order (zero row leakage!), PSP strips fld_cost_price!
	euQ, err := svc.QueryObjects(ctx, sp.ID, sp.Slug, euSalesPrincipal, ontology.QueryObjectsInput{
		Namespace:  "trade",
		ObjectType: "sales_order",
	})
	if err != nil {
		t.Fatalf("euSales QueryObjects: %v", err)
	}
	if euQ.Total != 1 || euQ.Items[0].ID != "ord_eu_1" {
		t.Fatalf("OSP FAILURE: expected only ord_eu_1 for EU sales rep, got %+v", euQ.Items)
	}
	if _, leaked := euQ.Items[0].Properties["fld_cost_price"]; leaked {
		t.Fatalf("PSP FAILURE: fld_cost_price leaked to sales member: %+v", euQ.Items[0].Properties)
	}
	if euQ.Items[0].Properties["fld_net_total"] != 10000.0 {
		t.Fatalf("expected computed formula fld_net_total=10000, got %v", euQ.Items[0].Properties["fld_net_total"])
	}

	// 4c. Direct single-object GetObject on US order by EU rep MUST return ErrForbidden (OSP fail-closed).
	if _, err := svc.GetObject(ctx, sp.ID, sp.Slug, euSalesPrincipal, "trade", "sales_order", "ord_us_1"); err == nil {
		t.Fatalf("OSP FAILURE: EU sales rep accessed US order directly via GetObject")
	}

	// 4d. Attempting to filter, aggregate, OR sort on PSP-restricted fld_cost_price MUST fail with ErrForbidden.
	if _, err := svc.QueryObjects(ctx, sp.ID, sp.Slug, euSalesPrincipal, ontology.QueryObjectsInput{
		Namespace:  "trade",
		ObjectType: "sales_order",
		Aggregates: []ontology.AggregateSpec{{Alias: "cost_sum", Op: "sum", Property: "fld_cost_price"}},
	}); err == nil {
		t.Fatalf("PSP FAILURE: sales member aggregated restricted fld_cost_price")
	}
	if _, err := svc.QueryObjects(ctx, sp.ID, sp.Slug, euSalesPrincipal, ontology.QueryObjectsInput{
		Namespace:  "trade",
		ObjectType: "sales_order",
		Sort:       []ontology.SortSpec{{Property: "fld_cost_price", Desc: true}},
	}); err == nil {
		t.Fatalf("PSP FAILURE: sales member sorted on restricted fld_cost_price")
	}

	// 4d2. Cross-space ResolveResource by unauthorized outsider MUST fail with ErrForbidden.
	euURI, _ := extsdk.ParseURI(ontology.FormatObjectURI(sp.Slug, "trade", "sales_order", "ord_eu_1"))
	if _, err := svc.ResolveResource(ctx, outsiderPrincipal, euURI); err == nil {
		t.Fatalf("ACL FAILURE: unauthorized outsider resolved object via ResolveResource")
	}

	// 4e. External Projection query returns lineage; VFS Asset query returns contract PDF.
	custQ, err := svc.QueryObjects(ctx, sp.ID, sp.Slug, euSalesPrincipal, ontology.QueryObjectsInput{
		Namespace:  "trade",
		ObjectType: "customer",
	})
	if err != nil || custQ.Total != 1 || custQ.Items[0].ID != "cust_eu" || custQ.Items[0].Lineage == nil || custQ.Items[0].Lineage.SourcePK != "cust_eu" {
		t.Fatalf("external_projection OSP/lineage mismatch: err=%v res=%+v", err, custQ)
	}
	vfsQ, err := svc.QueryObjects(ctx, sp.ID, sp.Slug, ownerPrincipal, ontology.QueryObjectsInput{
		Namespace:  "trade",
		ObjectType: "contract_pdf",
	})
	if err != nil || vfsQ.Total != 1 || vfsQ.Items[0].ID != "contracts/eu-001.pdf" {
		t.Fatalf("vfs_asset query mismatch: err=%v res=%+v", err, vfsQ)
	}

	// 5. Typed Multi-Hop Link Traversal: customer (external_projection) -> sales_order (native_table) -> contract_pdf (vfs_asset)!
	trav, err := svc.TraverseLinks(ctx, sp.ID, sp.Slug, euSalesPrincipal, ontology.TraverseLinksInput{
		Namespace: "trade",
		LinkPath:  []string{"customer_orders", "order_contracts"},
		FromIDs:   []string{"cust_eu", "cust_us"}, // cust_us MUST be dropped by OSP
	})
	if err != nil {
		t.Fatalf("multi-hop TraverseLinks: %v", err)
	}
	if len(trav.Items) != 1 || trav.Items[0].ID != "contracts/eu-001.pdf" || len(trav.Edges) != 2 {
		t.Fatalf("expected 2-hop traversal cust_eu -> ord_eu_1 -> eu-001.pdf, got %+v", trav)
	}

	// 6. Kinetic ActionType Engine: Validation Rejection, Dry-Run, Direct Commit + Rollback, HITL Approve & Reject, Wire Function!
	// 6a. Validation Guardrail Rejection (discount 45% > 30%).
	rejRes, err := svc.ExecuteAction(ctx, tk.Org.ID, sp.ID, sp.Slug, ownerPrincipal, ontology.ActionExecuteInput{
		Namespace:  "trade",
		ActionType: "request_special_discount",
		Parameters: map[string]any{"order_id": "ord_eu_1", "discount_pct": 45.0, "reason": "too huge"},
	})
	if err != nil || rejRes.Status != ontology.ActionStatusRejected || len(rejRes.ValidationErrors) == 0 {
		t.Fatalf("expected validation rejection, got err=%v res=%+v", err, rejRes)
	}

	// 6b. Dry-Run Staging Diff Preview (15% triggers HITL prediction, zero mutation).
	dryRes, err := svc.ExecuteAction(ctx, tk.Org.ID, sp.ID, sp.Slug, euSalesPrincipal, ontology.ActionExecuteInput{
		Namespace:  "trade",
		ActionType: "request_special_discount",
		Parameters: map[string]any{"order_id": "ord_eu_1", "discount_pct": 15.0, "reason": "VIP"},
		DryRun:     true,
	})
	if err != nil || dryRes.Status != ontology.ActionStatusDryRun || !dryRes.RequiresApproval || len(dryRes.StagingDiff) != 3 {
		t.Fatalf("unexpected dry_run result: err=%v res=%+v", err, dryRes)
	}
	if _, leaked := dryRes.StagingDiff[0].After["fld_cost_price"]; leaked {
		t.Fatalf("PSP FAILURE: staging diff leaked fld_cost_price to sales member")
	}

	// 6c. Direct Commit (5% <= 10% threshold, no HITL) + Reversible Rollback!
	dirRes, err := svc.ExecuteAction(ctx, tk.Org.ID, sp.ID, sp.Slug, ownerPrincipal, ontology.ActionExecuteInput{
		Namespace:  "trade",
		ActionType: "request_special_discount",
		Parameters: map[string]any{"order_id": "ord_eu_1", "discount_pct": 5.0, "reason": "promo"},
	})
	if err != nil || dirRes.Status != ontology.ActionStatusSucceeded {
		t.Fatalf("expected direct action commit succeeded, got err=%v res=%+v", err, dirRes)
	}
	rowAfter, _ := tablesMock.GetTableRow(ctx, sp.ID, "sales_orders", "ord_eu_1")
	if rowAfter.Properties["fld_discount_pct"] != 5.0 {
		t.Fatalf("expected fld_discount_pct=5.0 after direct commit, got %v", rowAfter.Properties["fld_discount_pct"])
	}
	// Rollback restores original 0.0 discount!
	rbRec, err := svc.RollbackActionExecution(ctx, tk.Org.ID, sp.ID, dirRes.ExecutionID, ownerPrincipal)
	if err != nil || rbRec.Status != ontology.ActionStatusRolledBack {
		t.Fatalf("RollbackActionExecution failed: err=%v rec=%+v", err, rbRec)
	}
	rowRolled, _ := tablesMock.GetTableRow(ctx, sp.ID, "sales_orders", "ord_eu_1")
	if rowRolled.Properties["fld_discount_pct"] != 0.0 {
		t.Fatalf("expected rollback to restore fld_discount_pct=0.0, got %v", rowRolled.Properties["fld_discount_pct"])
	}

	// 6d. Conditional L1 HITL Approval Gating (15% > 10%) -> Human Approves -> Auto-Resumes!
	wbBefore := extProjMock.writebackCount()
	hitlRes, err := svc.ExecuteAction(ctx, tk.Org.ID, sp.ID, sp.Slug, ownerPrincipal, ontology.ActionExecuteInput{
		Namespace:  "trade",
		ActionType: "request_special_discount",
		Parameters: map[string]any{"order_id": "ord_eu_1", "discount_pct": 15.0, "reason": "strategic deal"},
	})
	if err != nil || hitlRes.Status != ontology.ActionStatusPendingApproval || hitlRes.ApprovalID == "" || hitlRes.ExitCodeHint != 10 {
		t.Fatalf("expected pending_approval + approval_id + exit_code_hint=10, got err=%v res=%+v", err, hitlRes)
	}
	// Verify ZERO premature mutation before approval.
	rowPending, _ := tablesMock.GetTableRow(ctx, sp.ID, "sales_orders", "ord_eu_1")
	if rowPending.Properties["fld_discount_pct"] != 0.0 {
		t.Fatalf("HITL FAILURE: mutation occurred BEFORE human approval!")
	}
	// Human approver approves via L1 core/approvals!
	if _, err := tk.Approvals.Decide(ctx, hitlRes.ApprovalID, approver.User.ID, approvals.DecisionApproved, "Approved for strategic customer"); err != nil {
		t.Fatalf("L1 Approvals.Decide(approved): %v", err)
	}
	// Wait briefly for async EventBus -> ApprovalHook dispatch.
	deadline := time.Now().Add(3 * time.Second)
	var resumedExec *ontology.ActionExecutionRecord
	for time.Now().Before(deadline) {
		resumedExec, _ = svc.GetActionExecution(ctx, sp.ID, hitlRes.ExecutionID)
		if resumedExec != nil && resumedExec.Status == ontology.ActionStatusSucceeded {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if resumedExec == nil || resumedExec.Status != ontology.ActionStatusSucceeded {
		t.Fatalf("expected HITL-approved action to auto-commit to succeeded, got %+v", resumedExec)
	}
	rowCommitted, _ := tablesMock.GetTableRow(ctx, sp.ID, "sales_orders", "ord_eu_1")
	if rowCommitted.Properties["fld_discount_pct"] != 15.0 {
		t.Fatalf("expected fld_discount_pct=15.0 after HITL approval, got %v", rowCommitted.Properties["fld_discount_pct"])
	}
	if extProjMock.writebackCount() != wbBefore+1 || extProjMock.lastWriteback().ApprovalID != hitlRes.ApprovalID {
		t.Fatalf("expected connector_writeback dispatched with L1 approval_id %s", hitlRes.ApprovalID)
	}

	// 6e. HITL Rejection Path -> Human Rejects -> Zero Mutation!
	hitlRej, err := svc.ExecuteAction(ctx, tk.Org.ID, sp.ID, sp.Slug, ownerPrincipal, ontology.ActionExecuteInput{
		Namespace:  "trade",
		ActionType: "request_special_discount",
		Parameters: map[string]any{"order_id": "ord_eu_1", "discount_pct": 25.0, "reason": "aggressive"},
	})
	if err != nil || hitlRej.Status != ontology.ActionStatusPendingApproval {
		t.Fatalf("expected second pending_approval, got err=%v res=%+v", err, hitlRej)
	}
	if _, err := tk.Approvals.Decide(ctx, hitlRej.ApprovalID, approver.User.ID, approvals.DecisionRejected, "Margin too low"); err != nil {
		t.Fatalf("L1 Approvals.Decide(rejected): %v", err)
	}
	deadline = time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		rec, _ := svc.GetActionExecution(ctx, sp.ID, hitlRej.ExecutionID)
		if rec != nil && rec.Status == ontology.ActionStatusRejected {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	rowAfterRej, _ := tablesMock.GetTableRow(ctx, sp.ID, "sales_orders", "ord_eu_1")
	if rowAfterRej.Properties["fld_discount_pct"] != 15.0 {
		t.Fatalf("HITL REJECT FAILURE: rejected action mutated fld_discount_pct to %v", rowAfterRej.Properties["fld_discount_pct"])
	}

	// 6e2. HITL TOCTOU Guard: target order becomes 'closed' while approval is pending -> approval MUST reject!
	hitlToctou, err := svc.ExecuteAction(ctx, tk.Org.ID, sp.ID, sp.Slug, ownerPrincipal, ontology.ActionExecuteInput{
		Namespace:  "trade",
		ActionType: "request_special_discount",
		Parameters: map[string]any{"order_id": "ord_eu_1", "discount_pct": 22.0, "reason": "toctou check"},
	})
	if err != nil || hitlToctou.Status != ontology.ActionStatusPendingApproval {
		t.Fatalf("expected TOCTOU pending_approval, got err=%v res=%+v", err, hitlToctou)
	}
	// Close the order while approval is pending.
	_, _ = tablesMock.UpsertTableRow(ctx, sp.ID, "sales_orders", ownerPrincipal, "ord_eu_1", map[string]any{"fld_status": "closed"})
	if _, err := tk.Approvals.Decide(ctx, hitlToctou.ApprovalID, approver.User.ID, approvals.DecisionApproved, "Late approval"); err != nil {
		t.Fatalf("L1 Approvals.Decide(toctou): %v", err)
	}
	deadline = time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		rec, _ := svc.GetActionExecution(ctx, sp.ID, hitlToctou.ExecutionID)
		if rec != nil && rec.Status == ontology.ActionStatusRejected {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if rec, _ := svc.GetActionExecution(ctx, sp.ID, hitlToctou.ExecutionID); rec == nil || rec.Status != ontology.ActionStatusRejected {
		t.Fatalf("TOCTOU FAILURE: expected pending action on newly-closed order to reject on approval, got %+v", rec)
	}
	// Restore order status to open for subsequent wire_function test.
	_, _ = tablesMock.UpsertTableRow(ctx, sp.ID, "sales_orders", ownerPrincipal, "ord_eu_1", map[string]any{"fld_status": "open"})

	// 6f. Function-Backed Action (`wire_function` via ext/wire v2 `action.execute`).
	wireRes, err := svc.ExecuteAction(ctx, tk.Org.ID, sp.ID, sp.Slug, ownerPrincipal, ontology.ActionExecuteInput{
		Namespace:  "trade",
		ActionType: "sync_erp_order",
		Parameters: map[string]any{"order_id": "ord_eu_1"},
	})
	if err != nil || wireRes.Status != ontology.ActionStatusSucceeded {
		t.Fatalf("wire_function action failed: err=%v res=%+v", err, wireRes)
	}
	rowWire, _ := tablesMock.GetTableRow(ctx, sp.ID, "sales_orders", "ord_eu_1")
	if rowWire.Properties["fld_status"] != "synced_erp" {
		t.Fatalf("expected wire_function mutation fld_status=synced_erp, got %v", rowWire.Properties["fld_status"])
	}

	// 7. Ontology-as-MCP Dynamic Tool Registration, PSP Stripping on MCP Output, & LIFO Zero-Residue Unmount!
	expectedTools := []string{
		"ontology_query_trade_customer",
		"ontology_query_trade_sales_order",
		"ontology_query_trade_contract_pdf",
		"ontology_traverse_trade_customer_orders",
		"ontology_traverse_trade_order_contracts",
		"action_trade_request_special_discount",
		"action_trade_sync_erp_order",
	}
	for _, toolName := range expectedTools {
		if _, ok := tk.Container.Tools().Lookup(toolName); !ok {
			t.Fatalf("expected dynamic Ontology-as-MCP tool %q to be registered in Cordis ToolRegistry", toolName)
		}
	}

	// Invoke MCP query tool as restricted sales agent -> MUST strip fld_cost_price AND hide US order!
	mcpOut, err := tk.Container.Tools().Execute(ctx, extsdk.ToolInvocation{
		ToolName:  "ontology_query_trade_sales_order",
		Principal: euSalesPrincipal,
		SpaceSlug: sp.Slug,
		Arguments: json.RawMessage(`{}`),
	})
	if err != nil || mcpOut == nil || mcpOut.IsError {
		t.Fatalf("MCP ontology_query_trade_sales_order failed: err=%v out=%+v", err, mcpOut)
	}
	if strings.Contains(mcpOut.Content, "fld_cost_price") || strings.Contains(mcpOut.Content, "SO-US-001") {
		t.Fatalf("MCP SECURITY FAILURE: sensitive cost or unauthorized US row leaked to LLM tool output: %s", mcpOut.Content)
	}

	// Negative security check: unauthorized outsider invoking MCP query tool MUST fail closed!
	mcpDenied, err := tk.Container.Tools().Execute(ctx, extsdk.ToolInvocation{
		ToolName:  "ontology_query_trade_sales_order",
		Principal: outsiderPrincipal,
		SpaceSlug: sp.Slug,
		Arguments: json.RawMessage(`{}`),
	})
	if err != nil || mcpDenied == nil || !mcpDenied.IsError {
		t.Fatalf("MCP ACL FAILURE: unauthorized outsider queried space via MCP tool: err=%v out=%+v", err, mcpDenied)
	}

	// Negative security check: read-only member invoking mutating MCP action tool MUST fail closed!
	mcpWriteDenied, err := tk.Container.Tools().Execute(ctx, extsdk.ToolInvocation{
		ToolName:  "action_trade_request_special_discount",
		Principal: euSalesPrincipal,
		SpaceSlug: sp.Slug,
		Arguments: json.RawMessage(`{"order_id":"ord_eu_1","discount_pct":5,"reason":"unauthorized write"}`),
	})
	if err != nil || mcpWriteDenied == nil || !mcpWriteDenied.IsError {
		t.Fatalf("MCP ACL FAILURE: read-only member executed mutating MCP action: err=%v out=%+v", err, mcpWriteDenied)
	}

	// Invoke MCP action tool triggering HITL -> MUST return NeedsHITL=true + ApprovalID!
	mcpAct, err := tk.Container.Tools().Execute(ctx, extsdk.ToolInvocation{
		ToolName:  "action_trade_request_special_discount",
		Principal: ownerPrincipal,
		SpaceSlug: sp.Slug,
		Arguments: json.RawMessage(`{"order_id":"ord_eu_1","discount_pct":20,"reason":"agent quote"}`),
	})
	if err != nil || mcpAct == nil || !mcpAct.NeedsHITL || mcpAct.ApprovalID == "" {
		t.Fatalf("expected MCP action tool to surface NeedsHITL + ApprovalID, got err=%v out=%+v", err, mcpAct)
	}

	// Verify immutable L1 audit_logs recorded our ontology actions.
	auditRes, err := tk.Audit.List(ctx, coreops.AuditListFilter{OrgID: tk.Org.ID, Action: "ontology.", Limit: 50})
	if err != nil || len(auditRes.Items) == 0 {
		t.Fatalf("expected immutable L1 audit_logs entries for ontology actions, got err=%v len=%d", err, len(auditRes.Items))
	}

	// LIFO UnmountPlugin -> ALL dynamically registered Ontology-as-MCP tools, routes, resolvers & hooks MUST vanish (0 residue)!
	tk.UnmountPlugin(t, ontology.ModuleSlug)
	for _, toolName := range expectedTools {
		if _, ok := tk.Container.Tools().Lookup(toolName); ok {
			t.Fatalf("LIFO LEAK: Ontology-as-MCP tool %q remained registered after plugin unmount!", toolName)
		}
	}
}
