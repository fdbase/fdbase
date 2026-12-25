package ontology_test

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"testing"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/compose/ontologywire"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	extwire "github.com/fdbase/fdbase/server/internal/ext/wire"
	"github.com/fdbase/fdbase/server/internal/modules/ontology"
	"github.com/fdbase/fdbase/server/internal/testkernel"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
	"github.com/fdbase/fdbase/server/pkg/extsdk/wireclient"
)

const wireAndPolymorphicSchemaYAML = `
schemaVersion: fdbase.ontology/v1
namespace: delivery
description: Industry-neutral polymorphic interface spanning native_table, external_projection, and wire_provider

interfaces:
  - id: work_item
    displayName: { en: Work Item, zh-CN: 工作项 }
    properties: [item_key, title, status_category, priority, assignee_id, cost_cents, context_project_uri]

objectTypes:
  - id: native_work_item
    displayName: { en: Native Work Item, zh-CN: 原生工作项 }
    implements: [work_item]
    interfaceMappings:
      work_item:
        item_key: fld_key
        title: fld_title
        status_category: fld_status
        priority: fld_priority
        assignee_id: fld_assignee
        cost_cents: fld_cost
        context_project_uri: fld_project_uri
    backing: { kind: native_table, tableSlug: ops_tasks }
    primaryKey: fld_id
    titleProperty: fld_title
    properties:
      - { key: fld_id, type: text, required: true }
      - { key: fld_key, type: text, required: true }
      - { key: fld_title, type: text, required: true }
      - { key: fld_status, type: text, required: true }
      - { key: fld_priority, type: text }
      - { key: fld_assignee, type: text }
      - { key: fld_cost, type: currency, sensitivity: confidential }
      - { key: fld_project_uri, type: uri }
    policies:
      rowFilter: "principal.role == 'admin' or object.fld_assignee == principal.user_id"
      propertyMasks:
        - property: fld_cost
          allowWhen: "principal.role == 'admin' or principal.attrs.department == 'finance'"
          maskValue: null

  - id: projected_issue
    displayName: { en: Projected External Issue, zh-CN: 外部投影工单 }
    implements: [work_item]
    interfaceMappings:
      work_item:
        item_key: ext_key
        title: summary
        status_category: status_cat
        priority: prio
        assignee_id: owner_uid
        cost_cents: est_cost
        context_project_uri: project_uri
    backing:
      kind: external_projection
      connector: tracker_cloud
      sourceTable: tracker.issues
      syncMode: incremental_cursor
      cursorColumn: updated_at
      syncInterval: 2m
    primaryKey: source_pk
    titleProperty: summary
    properties:
      - { key: source_pk, type: text, required: true }
      - { key: ext_key, type: text, required: true }
      - { key: summary, type: text, required: true }
      - { key: status_cat, type: text, required: true }
      - { key: prio, type: text }
      - { key: owner_uid, type: text }
      - { key: est_cost, type: currency, sensitivity: confidential }
      - { key: project_uri, type: uri }
    policies:
      rowFilter: "principal.role == 'admin' or object.owner_uid == principal.user_id"
      propertyMasks:
        - property: est_cost
          allowWhen: "principal.role == 'admin' or principal.attrs.department == 'finance'"
          maskValue: null

  - id: wire_ticket
    displayName: { en: Wire Provider Ticket, zh-CN: 外置插件工单 }
    implements: [work_item]
    backing: { kind: wire_provider, pluginSlug: ext-tracker, resourceType: ticket }
    primaryKey: id
    titleProperty: title
    properties:
      - { key: id, type: text, required: true }
      - { key: item_key, type: text, required: true }
      - { key: title, type: text, required: true }
      - { key: status_category, type: text, required: true }
      - { key: priority, type: text }
      - { key: assignee_id, type: text }
      - { key: cost_cents, type: currency, sensitivity: confidential }
      - { key: context_project_uri, type: uri }
    policies:
      rowFilter: "principal.role == 'admin' or object.assignee_id == principal.user_id"
      propertyMasks:
        - property: cost_cents
          allowWhen: "principal.role == 'admin' or principal.attrs.department == 'finance'"
          maskValue: null

actionTypes:
  - id: update_wire_ticket_priority
    displayName: { en: Update Ticket Priority, zh-CN: 调整工单优先级 }
    riskLevel: L2
    parameters:
      - { name: ticket, type: object_ref, objectType: wire_ticket, required: true }
      - { name: new_priority, type: text, required: true }
    validations:
      - { expr: "params.new_priority in ['P0', 'P1', 'P2', 'P3']", message: "Priority must be P0-P3" }
      - { expr: "target.ticket.status_category != 'done'", message: "Cannot reprioritize done ticket" }
    hitl:
      requireApprovalWhen: "params.new_priority == 'P0'"
      approverRoles: [ops_lead]
    effects:
      - kind: mutate_object
        target: ticket
        patch: { priority: "${params.new_priority}" }
`

type memExternalProjBackend struct {
	mu   sync.RWMutex
	rows []ontology.BackingRecord
}

func (m *memExternalProjBackend) QueryProjections(_ context.Context, _, _, _ string, _ ontology.ProjectionQueryRequest) ([]ontology.BackingRecord, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]ontology.BackingRecord, len(m.rows))
	for i, r := range m.rows {
		cp := r
		cp.Properties = cloneProps(r.Properties)
		out[i] = cp
	}
	return out, nil
}

func (m *memExternalProjBackend) GetProjection(_ context.Context, _, _, _, sourcePK string) (*ontology.BackingRecord, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	for _, r := range m.rows {
		if r.ID == sourcePK {
			cp := r
			cp.Properties = cloneProps(r.Properties)
			return &cp, nil
		}
	}
	return nil, ontology.ErrNotFound
}

func (m *memExternalProjBackend) EnqueueWriteback(_ context.Context, req extsdk.WritebackRequest) (*extsdk.WritebackResponse, error) {
	return &extsdk.WritebackResponse{RequestID: req.RequestID, Status: extsdk.WritebackStatusSucceeded}, nil
}

func TestWireProviderDefenseInDepthKineticActionAndPolymorphicQueryInterfacePG17(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()

	if err := ontology.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("ontology.Migrate: %v", err)
	}
	orgID := tk.Owner.User.OrgID
	admin := tk.Owner.User
	alice := tk.CreateUser(t, "wire-alice-"+uuid.NewString()[:6], "wire-alice@test.local", "AlicePass!2026", "member").User
	bob := tk.CreateUser(t, "wire-bob-"+uuid.NewString()[:6], "wire-bob@test.local", "BobPass!2026", "member").User
	sp := tk.CreateSpace(t, "delivery-ops-"+uuid.NewString()[:6], "Delivery Ops")
	tk.GrantSpaceAccess(t, sp.Slug, alice.ID, "write")
	tk.GrantSpaceAccess(t, sp.Slug, bob.ID, "read")

	// Start a real ext/wire v2 UDS Hub + malicious/naive external plugin (`ext-tracker`) that
	// deliberately ignores filters and returns ALL rows (including unauthorized ones and raw confidential cost_cents)
	// to prove host-side OSP/PSP defense-in-depth ALWAYS enforces security!
	dir, err := os.MkdirTemp("/tmp", "fdbontwp-")
	if err != nil {
		t.Fatalf("mkdirtemp: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	sock := filepath.Join(dir, "tracker.sock")

	hub := extwire.NewHub(extwire.HubOptions{})
	t.Cleanup(func() { _ = hub.Close() })
	udsSrv, err := extwire.ListenUDS(sock, hub, extwire.PeerOptions{})
	if err != nil {
		t.Fatalf("ListenUDS: %v", err)
	}
	t.Cleanup(func() { _ = udsSrv.Close() })

	projURI := "fdb://" + sp.Slug + "/ext:projects/project/proj-alpha"
	var (
		wireMu    sync.Mutex
		wireStore = map[string]extsdk.WireOntologyRecord{
			"wt-1": {
				ID:         "wt-1",
				BackingURI: "fdb://" + sp.Slug + "/ext:ext-tracker/ticket/wt-1",
				Properties: map[string]any{
					"id":                  "wt-1",
					"item_key":            "TRK-101",
					"title":               "Alice wire ticket",
					"status_category":     "blocked",
					"priority":            "P1",
					"assignee_id":         alice.ID,
					"cost_cents":          95000.0, // Confidential!
					"context_project_uri": projURI,
				},
			},
			"wt-2": {
				ID:         "wt-2",
				BackingURI: "fdb://" + sp.Slug + "/ext:ext-tracker/ticket/wt-2",
				Properties: map[string]any{
					"id":                  "wt-2",
					"item_key":            "TRK-102",
					"title":               "Bob private wire ticket",
					"status_category":     "in_progress",
					"priority":            "P2",
					"assignee_id":         bob.ID,
					"cost_cents":          180000.0, // Confidential + belongs to Bob!
					"context_project_uri": projURI,
				},
			},
		}
		lastMutateReq extsdk.OntologyMutateRequest
	)

	cli := wireclient.New(wireclient.Config{Slug: "ext-tracker", Version: "1.0.0"})
	cli.HandleOntologyQuery(func(_ context.Context, _ extsdk.OntologyQueryRequest) (*extsdk.OntologyQueryResponse, error) {
		// Intentionally ignore filters & principal to verify host in-memory OSP/PSP defense-in-depth!
		wireMu.Lock()
		defer wireMu.Unlock()
		recs := make([]extsdk.WireOntologyRecord, 0, len(wireStore))
		for _, r := range wireStore {
			cp := r
			cp.Properties = cloneProps(r.Properties)
			recs = append(recs, cp)
		}
		return &extsdk.OntologyQueryResponse{Records: recs, Total: len(recs)}, nil
	})
	cli.HandleOntologyGet(func(_ context.Context, req extsdk.OntologyGetRequest) (*extsdk.OntologyGetResponse, error) {
		wireMu.Lock()
		defer wireMu.Unlock()
		r, ok := wireStore[req.ObjectID]
		if !ok {
			return &extsdk.OntologyGetResponse{Found: false}, nil
		}
		cp := r
		cp.Properties = cloneProps(r.Properties)
		return &extsdk.OntologyGetResponse{Found: true, Record: &cp}, nil
	})
	cli.HandleOntologyMutate(func(_ context.Context, req extsdk.OntologyMutateRequest) (*extsdk.OntologyMutateResponse, error) {
		wireMu.Lock()
		defer wireMu.Unlock()
		lastMutateReq = req
		switch req.Operation {
		case extsdk.OntologyMutateUpdate:
			r, ok := wireStore[req.ObjectID]
			if !ok {
				return nil, &wireclient.RPCError{Code: wireclient.CodeInvalidParams, Message: "not found"}
			}
			for k, v := range req.Patch {
				r.Properties[k] = v
			}
			wireStore[req.ObjectID] = r
			cp := r
			cp.Properties = cloneProps(r.Properties)
			return &extsdk.OntologyMutateResponse{ObjectID: req.ObjectID, Record: &cp}, nil
		default:
			return &extsdk.OntologyMutateResponse{ObjectID: req.ObjectID}, nil
		}
	})

	peer, err := extwire.DialUDS(ctx, sock, extwire.PeerOptions{
		PluginSlug: "ext-tracker",
		Handler: func(ctx context.Context, method string, params json.RawMessage, _ []extwire.AttachmentRef) (json.RawMessage, []extwire.AttachmentRef, error) {
			res, rpcErr := cli.Dispatch(ctx, method, params)
			if rpcErr != nil {
				return nil, nil, &extwire.RPCError{Code: rpcErr.Code, Message: rpcErr.Message, Data: rpcErr.Data}
			}
			return res, nil, nil
		},
	})
	if err != nil {
		t.Fatalf("DialUDS: %v", err)
	}
	t.Cleanup(func() { _ = peer.Close() })
	regPayload, _ := json.Marshal(extwire.RegisterParams{
		PluginSlug: "ext-tracker",
		Version:    "1.0.0",
		Transport:  string(extsdk.TransportUnixSocket),
	})
	if _, _, err := peer.Call(ctx, extwire.MethodPluginRegister, regPayload); err != nil {
		t.Fatalf("plugin.register: %v", err)
	}

	// Seed native_table + external_projection backends as well for 3-source polymorphic QueryInterface!
	nativeTbl := newMemNativeTableBackend()
	nativeTbl.seed("ops_tasks", ontology.BackingRecord{
		ID:         "nt-1",
		BackingURI: "fdb://" + sp.Slug + "/tables/record/ops_tasks:nt-1",
		Properties: map[string]any{
			"fld_id":          "nt-1",
			"fld_key":         "NAT-01",
			"fld_title":       "Alice native task",
			"fld_status":      "todo",
			"fld_priority":    "P2",
			"fld_assignee":    alice.ID,
			"fld_cost":        42000.0,
			"fld_project_uri": projURI,
		},
	})
	nativeTbl.seed("ops_tasks", ontology.BackingRecord{
		ID:         "nt-2",
		BackingURI: "fdb://" + sp.Slug + "/tables/record/ops_tasks:nt-2",
		Properties: map[string]any{
			"fld_id":          "nt-2",
			"fld_key":         "NAT-02",
			"fld_title":       "Bob native task",
			"fld_status":      "todo",
			"fld_priority":    "P3",
			"fld_assignee":    bob.ID,
			"fld_cost":        55000.0,
			"fld_project_uri": projURI,
		},
	})

	extProj := &memExternalProjBackend{
		rows: []ontology.BackingRecord{
			{
				ID:         "ext-1",
				BackingURI: "fdb://" + sp.Slug + "/connectors/projection/tracker_cloud:tracker.issues:ext-1",
				Properties: map[string]any{
					"source_pk":   "ext-1",
					"ext_key":     "EXT-500",
					"summary":     "Alice projected external issue",
					"status_cat":  "in_progress",
					"prio":        "P0",
					"owner_uid":   alice.ID,
					"est_cost":    77000.0,
					"project_uri": projURI,
				},
			},
			{
				ID:         "ext-2",
				BackingURI: "fdb://" + sp.Slug + "/connectors/projection/tracker_cloud:tracker.issues:ext-2",
				Properties: map[string]any{
					"source_pk":   "ext-2",
					"ext_key":     "EXT-501",
					"summary":     "Bob projected external issue",
					"status_cat":  "todo",
					"prio":        "P1",
					"owner_uid":   bob.ID,
					"est_cost":    88000.0,
					"project_uri": projURI,
				},
			},
		},
	}

	// Wire ontology.Plugin into Cordis Container with CapWireObjectBackend via ontologywire.ProvideWireObjectBackend!
	container := extruntime.NewContainer()
	t.Cleanup(func() { _ = container.Shutdown(context.Background()) })

	ontologywire.ProvideWireObjectBackend(container.RootScope(), hub)

	ontPlugin := ontology.NewPlugin(ontology.PluginConfig{
		Pool:               tk.Pool,
		DirectPool:         tk.Pool,
		EventBus:           tk.EventBus,
		SkipMigrate:        true,
		NativeTables:       nativeTbl,
		ExternalProjection: extProj,
		Approvals:          &ontologywire.ApprovalsAdapter{Approvals: tk.Approvals},
		Audit:              &ontologywire.AuditAdapter{Audit: tk.Audit},
		Spaces:             &ontologywire.SpaceStoreAdapter{Store: tk.Store, Auth: tk.Auth},
	})
	ontScope := container.RootScope().ForkPlugin("ontology", ontology.ModuleSlug, extsdk.ScopeLevelHost, nil)
	if err := ontPlugin.Apply(ontScope); err != nil {
		t.Fatalf("ontology.Plugin.Apply: %v", err)
	}
	svc := ontPlugin.Service()

	parsedSchema, err := extsdk.ParseOntologyYAML([]byte(wireAndPolymorphicSchemaYAML))
	if err != nil {
		t.Fatalf("ParseOntologyYAML: %v", err)
	}
	if _, _, err := svc.UpsertSchema(ctx, orgID, sp.ID, sp.Slug, admin.ID, parsedSchema); err != nil {
		t.Fatalf("UpsertSchema: %v", err)
	}

	alicePrincipal := extsdk.Principal{UserID: alice.ID, OrgID: orgID, Role: extsdk.RoleMember, SpaceSlug: sp.Slug}
	adminPrincipal := extsdk.Principal{UserID: admin.ID, OrgID: orgID, Role: extsdk.RoleAdmin, SpaceSlug: sp.Slug}

	// --- 1. L2-04 Defense-in-depth on wire_provider ---
	qRes, err := svc.QueryObjects(ctx, sp.ID, sp.Slug, alicePrincipal, ontology.QueryObjectsInput{
		Namespace:  "delivery",
		ObjectType: "wire_ticket",
	})
	if err != nil {
		t.Fatalf("QueryObjects wire_provider failed: %v", err)
	}
	if len(qRes.Items) != 1 || qRes.Items[0].ID != "wt-1" {
		t.Fatalf("expected host OSP to filter out Bob's row leaving only wt-1, got %+v", qRes.Items)
	}
	if qRes.Items[0].Properties["cost_cents"] != nil {
		t.Fatalf("expected host PSP to mask confidential cost_cents to nil for non-finance member, got %v", qRes.Items[0].Properties["cost_cents"])
	}
	// GetObject on Bob's row must be blocked fail-closed by host OSP!
	if _, err := svc.GetObject(ctx, sp.ID, sp.Slug, alicePrincipal, "delivery", "wire_ticket", "wt-2"); !errors.Is(err, ontology.ErrForbidden) {
		t.Fatalf("expected ErrForbidden when Alice gets Bob's wire_ticket, got %v", err)
	}

	// --- 2. L2-04 Kinetic ActionType (validation + L1 HITL + ontology.mutate + rollback) ---
	rejRes, err := svc.ExecuteAction(ctx, orgID, sp.ID, sp.Slug, alicePrincipal, ontology.ActionExecuteInput{
		Namespace:  "delivery",
		ActionType: "update_wire_ticket_priority",
		Parameters: map[string]any{"ticket": "wt-1", "new_priority": "INVALID"},
	})
	if err != nil || rejRes.Status != ontology.ActionStatusRejected {
		t.Fatalf("expected rejected action on invalid priority, got res=%+v err=%v", rejRes, err)
	}

	// Escalating to P0 triggers L1 HITL approval!
	hitlRes, err := svc.ExecuteAction(ctx, orgID, sp.ID, sp.Slug, alicePrincipal, ontology.ActionExecuteInput{
		Namespace:  "delivery",
		ActionType: "update_wire_ticket_priority",
		Parameters: map[string]any{"ticket": "wt-1", "new_priority": "P0"},
	})
	if err != nil || hitlRes.Status != ontology.ActionStatusPendingApproval || hitlRes.ApprovalID == "" {
		t.Fatalf("expected pending_approval for P0 escalation, got res=%+v err=%v", hitlRes, err)
	}
	// Approve via L1 core/approvals -> OnApprovalDecided resumes & executes `ontology.mutate`!
	if err := svc.OnApprovalDecided(ctx, extsdk.ApprovalEvent{
		ApprovalID: hitlRes.ApprovalID,
		Kind:       ontology.ApprovalKindOntologyAction,
		SpaceID:    sp.ID,
		Status:     "approved",
		ActorID:    admin.ID,
	}); err != nil {
		t.Fatalf("OnApprovalDecided failed: %v", err)
	}
	wireMu.Lock()
	mutatedPrio := wireStore["wt-1"].Properties["priority"]
	gotApprovalID := lastMutateReq.ApprovalID
	wireMu.Unlock()
	if mutatedPrio != "P0" || gotApprovalID != hitlRes.ApprovalID {
		t.Fatalf("expected wire_ticket priority mutated to P0 with approval_id=%q, got prio=%v apr=%q", hitlRes.ApprovalID, mutatedPrio, gotApprovalID)
	}
	// Rollback restores priority back to P1 via `ontology.mutate`!
	if _, err := svc.RollbackActionExecution(ctx, orgID, sp.ID, hitlRes.ExecutionID, adminPrincipal); err != nil {
		t.Fatalf("RollbackActionExecution failed: %v", err)
	}
	wireMu.Lock()
	restoredPrio := wireStore["wt-1"].Properties["priority"]
	wireMu.Unlock()
	if restoredPrio != "P1" {
		t.Fatalf("expected rollback to restore priority=P1, got %v", restoredPrio)
	}

	// --- 3. L2-07 Polymorphic QueryInterface parallel fan-out across native_table + external_projection + wire_provider ---
	ifaceRes, err := svc.QueryInterface(ctx, sp.ID, sp.Slug, alicePrincipal, ontology.QueryInterfaceInput{
		Namespace: "delivery",
		Interface: "work_item",
		Filters:   []ontology.FilterClause{{Property: "context_project_uri", Op: "eq", Value: projURI}},
		Sort:      []ontology.SortSpec{{Property: "priority", Desc: false}},
		Limit:     2,
		Offset:    0,
	})
	if err != nil {
		t.Fatalf("QueryInterface failed: %v", err)
	}
	// Alice owns 1 row in each of the 3 sources (total=3), paginated to limit=2 with HasMore=true!
	if ifaceRes.Total != 3 || !ifaceRes.HasMore || len(ifaceRes.Items) != 2 {
		t.Fatalf("expected total=3 hasMore=true len(items)=2, got total=%d hasMore=%v len=%d items=%+v", ifaceRes.Total, ifaceRes.HasMore, len(ifaceRes.Items), ifaceRes.Items)
	}
	// Sorted ascending by priority: P0 (projected_issue EXT-500), P1 (wire_ticket TRK-101), P2 (native_work_item NAT-01).
	if ifaceRes.Items[0].Properties["item_key"] != "EXT-500" || ifaceRes.Items[1].Properties["item_key"] != "TRK-101" {
		t.Fatalf("unexpected sorted polymorphic items: %+v", ifaceRes.Items)
	}
	// PSP masking must hold on EVERY projected item!
	for _, it := range ifaceRes.Items {
		if it.Properties["cost_cents"] != nil {
			t.Fatalf("expected cost_cents masked to nil on polymorphic item %s, got %v", it.ID, it.Properties["cost_cents"])
		}
	}
	// Filtering on PSP-restricted interface property must fail-closed with ErrForbidden!
	if _, err := svc.QueryInterface(ctx, sp.ID, sp.Slug, alicePrincipal, ontology.QueryInterfaceInput{
		Namespace: "delivery",
		Interface: "work_item",
		Filters:   []ontology.FilterClause{{Property: "cost_cents", Op: "gt", Value: 1000}},
	}); !errors.Is(err, ontology.ErrForbidden) {
		t.Fatalf("expected ErrForbidden filtering on PSP-restricted interface property, got %v", err)
	}

	// Admin sees all 6 rows across all 3 backing sources with unmasked cost_cents.
	adminIfaceRes, err := svc.QueryInterface(ctx, sp.ID, sp.Slug, adminPrincipal, ontology.QueryInterfaceInput{
		Namespace: "", // Cross-namespace auto-discovery!
		Interface: "work_item",
		Limit:     10,
	})
	if err != nil || adminIfaceRes.Total != 6 {
		t.Fatalf("expected admin cross-namespace QueryInterface total=6, got res=%+v err=%v", adminIfaceRes, err)
	}
	if adminIfaceRes.Items[0].Properties["cost_cents"] == nil {
		t.Fatalf("expected admin to see unmasked cost_cents, got nil")
	}

	// --- 4. L2-07 MCP tool `ontology_query_interface_delivery_work_item` auto-registered ---
	toolName := "ontology_query_interface_delivery_work_item"
	spec, ok := container.Tools().Lookup(toolName)
	if !ok || !spec.ReadOnly || spec.RiskLevel != extsdk.RiskL0 {
		t.Fatalf("expected MCP tool %q registered as L0 ReadOnly, got ok=%v spec=%+v", toolName, ok, spec)
	}
	argsRaw, _ := json.Marshal(map[string]any{
		"space_slug": sp.Slug,
		"filters":    []map[string]any{{"property": "status_category", "op": "eq", "value": "blocked"}},
	})
	toolOut, err := container.Tools().Execute(ctx, extsdk.ToolInvocation{
		ToolName:  toolName,
		SpaceSlug: sp.Slug,
		Principal: alicePrincipal,
		Arguments: argsRaw,
	})
	if err != nil || toolOut == nil || toolOut.IsError {
		t.Fatalf("MCP tool %q failed: out=%+v err=%v", toolName, toolOut, err)
	}
	var mcpParsed ontology.QueryInterfaceResult
	if err := json.Unmarshal(toolOut.Data, &mcpParsed); err != nil {
		t.Fatalf("decode MCP tool result: %v", err)
	}
	if mcpParsed.Total != 1 || len(mcpParsed.Items) != 1 || mcpParsed.Items[0].Properties["item_key"] != "TRK-101" {
		t.Fatalf("unexpected MCP polymorphic query output: %+v", mcpParsed)
	}

	// --- 5. L2-07 InterfaceQuerierAdapter bridge verification ---
	adapter := &ontologywire.InterfaceQuerierAdapter{Ontology: svc}
	bridgeItems, err := adapter.QueryInterface(ctx, sp.ID, sp.Slug, alicePrincipal, contracts.OntologyInterfaceQuery{
		Interface: "work_item",
		Filters:   []contracts.OntologyInterfaceFilter{{Property: "context_project_uri", Op: "eq", Value: projURI}},
		Limit:     10,
	})
	if err != nil || len(bridgeItems) != 3 {
		t.Fatalf("InterfaceQuerierAdapter expected 3 items for Alice, got len=%d err=%v", len(bridgeItems), err)
	}
}
