package tables_test

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	apitables "github.com/fdbase/fdbase/server/internal/api/tables"
	coretables "github.com/fdbase/fdbase/server/internal/modules/tables"
	"github.com/fdbase/fdbase/server/internal/testkernel"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestTakeoverHTTP_DiscoverReconcileCutover_E2E(t *testing.T) {
	ctx := context.Background()
	h := &apitables.Handler{}
	tk := testkernel.NewTestKernel(t, testkernel.WithExtraRegistrars(h))
	if err := coretables.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("tables.Migrate: %v", err)
	}

	tblStore := coretables.NewStoreWithPools(tk.Pool, tk.Pool, coretables.WithEventBus(tk.EventBus))
	h.Auth = tk.Auth
	h.Store = tk.Store
	h.Tables = tblStore
	h.Gateway = tk.GatewayStore

	sp := tk.CreateSpace(t, "takeover-"+uuid.NewString()[:6], "Takeover Space")
	viewer := tk.CreateUser(t, "tkviewer", "tkviewer@test.local", "ViewerPass!2026", "member")
	editor := tk.CreateUser(t, "tkeditor", "tkeditor@test.local", "EditorPass!2026", "member")
	outsider := tk.CreateUser(t, "tkoutsider", "tkoutsider@test.local", "OutsiderPass!2026", "member")
	tk.GrantSpaceAccess(t, sp.Slug, viewer.User.ID, "read")
	tk.GrantSpaceAccess(t, sp.Slug, editor.User.ID, "write")

	// 1. Discover URL Mode WITHOUT sidecar -> HTTP 200 structured preflight_only with parsed tokens + 7 views.
	resp, raw := tk.AuthRequest(t, viewer, http.MethodPost, "/api/v1/tables/takeover/discover", map[string]any{
		"source_url": "https://demo.feishu.cn/base/bascnDemo01?table=tblOrders01&view=vewGrid01",
		"space_slug": sp.Slug,
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 preflight_only, got %d: %s", resp.StatusCode, raw)
	}
	var preflight coretables.DiscoverTakeoverResult
	if err := json.Unmarshal(raw, &preflight); err != nil {
		t.Fatalf("unmarshal preflight: %v", err)
	}
	if preflight.Status != coretables.TakeoverDiscoverStatusPreflight || preflight.SidecarAvailable ||
		preflight.ParsedRef == nil || preflight.ParsedRef.AppToken != "bascnDemo01" || preflight.ParsedRef.TableID != "tblOrders01" ||
		len(preflight.SuggestedViews) != 7 {
		t.Fatalf("unexpected preflight payload: %+v", preflight)
	}

	// 2. Discover rejects SSRF/invalid URL, plaintext secrets in config, and outsider space access.
	resp, raw = tk.AuthRequest(t, editor, http.MethodPost, "/api/v1/tables/takeover/discover", map[string]any{
		"source_url": "http://127.0.0.1/base/bascnLocal",
	})
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for SSRF URL, got %d: %s", resp.StatusCode, raw)
	}
	resp, raw = tk.AuthRequest(t, editor, http.MethodPost, "/api/v1/tables/takeover/discover", map[string]any{
		"source_url": "https://demo.feishu.cn/base/bascnDemo01",
		"config":     map[string]any{"app_secret": "plaintext-secret"},
	})
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for plaintext secret in config, got %d: %s", resp.StatusCode, raw)
	}
	resp, raw = tk.AuthRequest(t, outsider, http.MethodPost, "/api/v1/tables/takeover/discover", map[string]any{
		"source_url": "https://demo.feishu.cn/base/bascnDemo01",
		"space_slug": sp.Slug,
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for outsider space discovery, got %d: %s", resp.StatusCode, raw)
	}
	// connector_instance_id without sidecar -> 503 SIDECAR_UNAVAILABLE.
	resp, raw = tk.AuthRequest(t, editor, http.MethodPost, "/api/v1/tables/takeover/discover", map[string]any{
		"connector_instance_id": uuid.NewString(),
	})
	if resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 when sidecar unavailable in instance mode, got %d: %s", resp.StatusCode, raw)
	}

	// 3. Attach mock TakeoverSchemaDiscoverer -> HTTP 200 discovered with normalized types + shadow_stats.
	apitables.SetHandlerTakeoverDiscoverer(h, coretables.TakeoverSchemaDiscovererFunc(
		func(_ context.Context, req coretables.TakeoverDiscoveryRequest) (*extsdk.DiscoverSchemaResponse, error) {
			return &extsdk.DiscoverSchemaResponse{
				SourceSystem: "feishu_bitable",
				SourceAppID:  "bascnDemo01",
				DiscoveredAt: time.Now().UTC(),
				Tables: []extsdk.TableSchemaDescriptor{
					{
						SourceTable: "tblOrders01",
						SourceAppID: "bascnDemo01",
						Name:        "Orders",
						Fields: []extsdk.FieldSchemaDescriptor{
							{Key: "order_no", Name: "Order No", Type: "string", Primary: true},
							{Key: "status", Name: "Status", Type: "select"},
							{Key: "customer_ref", Name: "Customer", Type: "object_ref", Relation: &extsdk.FieldRelationMeta{TargetTableID: "tblCustomers"}},
						},
						Metadata: map[string]any{
							"shadow_stats": map[string]any{
								"record_count":     25,
								"attachment_count": 3,
							},
						},
					},
				},
			}, nil
		},
	))
	defer apitables.SetHandlerTakeoverDiscoverer(h, nil)

	resp, raw = tk.AuthRequest(t, editor, http.MethodPost, "/api/v1/tables/takeover/discover", map[string]any{
		"connector_instance_id": uuid.NewString(),
		"space_slug":            sp.Slug,
		"include_views":         true,
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 discovered, got %d: %s", resp.StatusCode, raw)
	}
	var discovered coretables.DiscoverTakeoverResult
	if err := json.Unmarshal(raw, &discovered); err != nil {
		t.Fatalf("unmarshal discovered: %v", err)
	}
	if discovered.Status != coretables.TakeoverDiscoverStatusDiscovered || !discovered.SidecarAvailable ||
		discovered.EstimatedRows != 25 || len(discovered.Fields) != 3 || discovered.Fields[1].Type != coretables.FieldTypeSingleSelect ||
		discovered.Fields[2].Type != coretables.FieldTypeLink || len(discovered.SuggestedViews) != 7 {
		t.Fatalf("unexpected discovered result: %+v", discovered)
	}

	// 4. Create external_projection table and test Reconcile & Cutover HTTP flows + RBAC.
	tws, err := tblStore.CreateTable(ctx, coretables.CreateTableInput{
		OrgID:   tk.Org.ID,
		SpaceID: sp.ID,
		Slug:    "feishu_orders",
		Name:    "Feishu Orders",
		Fields: []coretables.AddFieldInput{
			{FieldKey: "order_no", Name: "Order No", Type: coretables.FieldTypeText},
			{FieldKey: "attachment_doc", Name: "Doc", Type: coretables.FieldTypeAttachment},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable: %v", err)
	}
	bm := coretables.BackingModeExternalProjection
	if _, err := tblStore.UpdateTable(ctx, tws.Table.ID, coretables.UpdateTableInput{BackingMode: &bm}); err != nil {
		t.Fatalf("UpdateTable external_projection: %v", err)
	}
	if _, err := tblStore.UpsertRecord(ctx, tws.Table.ID, coretables.Actor{Type: coretables.ActorUser, ID: editor.User.ID}, coretables.UpsertRecordInput{
		Data: map[string]any{
			"order_no":       "ORD-100",
			"attachment_doc": []map[string]any{{"uri": "fdb://orders/files/ord-100.pdf"}},
		},
	}); err != nil {
		t.Fatalf("seed record: %v", err)
	}

	// RBAC: viewer gets 403 on reconcile & cutover.
	resp, raw = tk.AuthRequest(t, viewer, http.MethodPost, "/api/v1/tables/"+tws.Table.ID+"/takeover/reconcile", map[string]any{})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for viewer reconcile, got %d: %s", resp.StatusCode, raw)
	}
	resp, raw = tk.AuthRequest(t, viewer, http.MethodPost, "/api/v1/tables/"+tws.Table.ID+"/takeover/cutover", map[string]any{})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for viewer cutover, got %d: %s", resp.StatusCode, raw)
	}

	// Reconcile with mismatched source_stats -> ready_for_cutover=false -> cutover returns 409 TAKEOVER_NOT_READY.
	resp, raw = tk.AuthRequest(t, editor, http.MethodPost, "/api/v1/tables/"+tws.Table.ID+"/takeover/reconcile", map[string]any{
		"source_stats": map[string]any{"record_count": 50},
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 reconcile, got %d: %s", resp.StatusCode, raw)
	}
	var badReport coretables.ShadowDiffReport
	if err := json.Unmarshal(raw, &badReport); err != nil {
		t.Fatalf("unmarshal badReport: %v", err)
	}
	if badReport.ReadyForCutover || len(badReport.Checks) != 4 {
		t.Fatalf("expected not-ready 4-check report, got %+v", badReport)
	}

	resp, raw = tk.AuthRequest(t, editor, http.MethodPost, "/api/v1/tables/"+tws.Table.ID+"/takeover/cutover", map[string]any{})
	if resp.StatusCode != http.StatusConflict || !strings.Contains(string(raw), "TAKEOVER_NOT_READY") {
		t.Fatalf("expected 409 TAKEOVER_NOT_READY, got %d: %s", resp.StatusCode, raw)
	}

	// Reconcile with matching source_stats -> ready_for_cutover=true -> cutover succeeds + second call idempotent!
	resp, raw = tk.AuthRequest(t, editor, http.MethodPost, "/api/v1/tables/"+tws.Table.ID+"/takeover/reconcile", map[string]any{
		"source_stats": map[string]any{"record_count": 1, "attachment_count": 1},
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 ready reconcile, got %d: %s", resp.StatusCode, raw)
	}

	resp, raw = tk.AuthRequest(t, editor, http.MethodPost, "/api/v1/tables/"+tws.Table.ID+"/takeover/cutover", map[string]any{
		"connector_slug": "ext-conn-feishu-bitable",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 cutover, got %d: %s", resp.StatusCode, raw)
	}
	var cutRes coretables.CutoverTableResult
	if err := json.Unmarshal(raw, &cutRes); err != nil {
		t.Fatalf("unmarshal cutRes: %v", err)
	}
	if cutRes.Status != coretables.CutoverStatusCompleted || cutRes.AlreadyNative || cutRes.BackingMode != coretables.BackingModeNativeTable ||
		cutRes.Audit == nil || cutRes.Audit.PreviousConnectorSlug != "ext-conn-feishu-bitable" || cutRes.Audit.ActorID != editor.User.ID {
		t.Fatalf("unexpected cutover result: %+v", cutRes)
	}

	// Second cutover call -> idempotent already_native.
	resp, raw = tk.AuthRequest(t, editor, http.MethodPost, "/api/v1/tables/"+tws.Table.ID+"/takeover/cutover", map[string]any{})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 idempotent cutover, got %d: %s", resp.StatusCode, raw)
	}
	var cutRes2 coretables.CutoverTableResult
	if err := json.Unmarshal(raw, &cutRes2); err != nil {
		t.Fatalf("unmarshal cutRes2: %v", err)
	}
	if cutRes2.Status != coretables.CutoverStatusAlreadyNative || !cutRes2.AlreadyNative || cutRes2.Audit == nil {
		t.Fatalf("unexpected idempotent cutover result: %+v", cutRes2)
	}
}
