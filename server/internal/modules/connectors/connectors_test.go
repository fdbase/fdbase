package connectors_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/fdbase/fdbase/server/internal/core/approvals"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	extwire "github.com/fdbase/fdbase/server/internal/ext/wire"
	"github.com/fdbase/fdbase/server/internal/modules/connectors"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	platformjobs "github.com/fdbase/fdbase/server/internal/platform/jobs"
	"github.com/fdbase/fdbase/server/internal/platform/netsec"
	"github.com/fdbase/fdbase/server/internal/testkernel"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
	"github.com/fdbase/fdbase/server/pkg/extsdk/wireclient"
)

func setupConnectorsService(t *testing.T, tk *testkernel.TestKernel, pol netsec.Policy, wireDisp connectors.WireDispatcher) *connectors.Service {
	t.Helper()
	ctx := context.Background()
	if err := connectors.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("connectors.Migrate: %v", err)
	}
	return connectors.NewService(connectors.ServiceConfig{
		Pool:          tk.Pool,
		DirectPool:    tk.Pool,
		Vault:         tk.Vault,
		EventBus:      tk.EventBus,
		Approvals:     tk.Approvals,
		Wire:          wireDisp,
		NetsecPolicy:  pol,
		RetryBase:     10 * time.Millisecond,
		RetryMax:      50 * time.Millisecond,
		EnableMockERP: true,
	})
}

var approvalUserSeq atomic.Int64

func createApprovedRequest(t *testing.T, tk *testkernel.TestKernel, spaceID, spaceSlug, connectorSlug, operation string) approvals.ApprovalRequest {
	t.Helper()
	ctx := context.Background()
	seq := approvalUserSeq.Add(1)
	uname := fmt.Sprintf("approver-%d", seq)
	reviewer := tk.CreateUser(t, uname, uname+"@example.com", "StrongPass!123", "admin")
	payload, _ := json.Marshal(map[string]any{
		"connector_slug": connectorSlug,
		"operation":      operation,
	})
	req, err := tk.Approvals.Create(ctx, approvals.CreateInput{
		OrgID:       tk.Org.ID,
		SpaceID:     spaceID,
		SpaceSlug:   spaceSlug,
		Kind:        "ext.connectors.writeback",
		Payload:     payload,
		RequestedBy: tk.Owner.User.ID,
		ActorType:   "user",
		ActorID:     tk.Owner.User.ID,
	})
	if err != nil {
		t.Fatalf("Approvals.Create: %v", err)
	}
	decided, err := tk.Approvals.Decide(ctx, req.ID, reviewer.User.ID, approvals.DecisionApproved, "approved for ERP writeback")
	if err != nil {
		t.Fatalf("Approvals.Decide: %v", err)
	}
	return decided
}

func TestConnectors_IncrementalCursorSync_IdempotentUpsert_AndTombstone(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()
	sp := tk.CreateSpace(t, "trade-ops", "Trade Operations")
	svc := setupConnectorsService(t, tk, netsec.Policy{}, nil)

	var syncedEvents atomic.Int32
	unsub, err := tk.EventBus.Subscribe(connectors.EventProjectionSynced, func(_ context.Context, ev drivers.Event) {
		if ev.Type == connectors.EventProjectionSynced {
			syncedEvents.Add(1)
		}
	})
	if err != nil {
		t.Fatalf("subscribe eventbus: %v", err)
	}
	defer unsub.Unsubscribe()

	src, err := svc.CreateSource(ctx, connectors.CreateSourceInput{
		OrgID:        tk.Org.ID,
		SpaceID:      sp.ID,
		Slug:         "erp-customers",
		Name:         "Mock ERP Customers",
		Driver:       extsdk.ConnectorDriverMockERP,
		SourceTable:  "customers",
		SyncMode:     extsdk.SyncModeIncrementalCursor,
		CursorColumn: "updated_at",
		CreatedBy:    tk.Owner.User.ID,
	})
	if err != nil {
		t.Fatalf("CreateSource: %v", err)
	}

	// Run 1: multi-batch pagination (batch_size=2 across 3 built-in customer records).
	run1, err := svc.TriggerSync(ctx, connectors.TriggerSyncInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		SpaceSlug:   sp.Slug,
		ConnectorID: src.ID,
		BatchSize:   2,
	})
	if err != nil {
		t.Fatalf("TriggerSync run1: %v", err)
	}
	if run1.Status != "succeeded" || run1.RowsFetched != 3 || run1.RowsUpserted != 3 || run1.RowsDeleted != 0 {
		t.Fatalf("unexpected run1 telemetry: %+v", run1)
	}
	if run1.CursorAfter == nil || run1.CursorAfter.Value != "2026-01-03T00:00:01Z" {
		t.Fatalf("expected cursor watermark 2026-01-03T00:00:01Z, got %+v", run1.CursorAfter)
	}

	rows, total, err := svc.QueryProjections(ctx, extsdk.ProjectionQueryFilter{
		OrgID:         tk.Org.ID,
		SpaceID:       sp.ID,
		ConnectorSlug: "erp-customers",
		SourceTable:   "customers",
	})
	if err != nil || total != 3 || len(rows) != 3 {
		t.Fatalf("QueryProjections after run1: total=%d len=%d err=%v", total, len(rows), err)
	}
	for _, r := range rows {
		if r.SourceSystem == "" || r.SourceTable != "customers" || r.SourcePK == "" || r.SourceChecksum == "" || r.SyncedAt.IsZero() {
			t.Fatalf("projection missing mandatory lineage: %+v", r)
		}
	}

	// Run 2: idempotent incremental sync with no new rows.
	run2, err := svc.TriggerSync(ctx, connectors.TriggerSyncInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		SpaceSlug:   sp.Slug,
		ConnectorID: src.ID,
	})
	if err != nil {
		t.Fatalf("TriggerSync run2: %v", err)
	}
	if run2.RowsFetched != 0 || run2.RowsUpserted != 0 {
		t.Fatalf("expected 0 delta rows on idempotent run2, got %+v", run2)
	}

	// Run 3: add an updated record (CUST-001) + a soft-delete tombstone (CUST-003) with newer cursors.
	_, err = svc.UpdateSource(ctx, tk.Org.ID, src.ID, connectors.UpdateSourceInput{
		Config: map[string]any{
			"extra_records": []any{
				map[string]any{
					"source_pk": "CUST-001",
					"cursor":    "2026-02-01T00:00:01Z",
					"data": map[string]any{
						"customer_code": "CUST-001",
						"company_name":  "Nordic Solar GmbH (VIP)",
						"credit_tier":   "AAA",
					},
				},
				map[string]any{
					"source_pk": "CUST-003",
					"cursor":    "2026-02-02T00:00:01Z",
					"deleted":   true,
					"data":      map[string]any{"customer_code": "CUST-003"},
				},
			},
		},
	})
	if err != nil {
		t.Fatalf("UpdateSource extra_records: %v", err)
	}

	run3, err := svc.TriggerSync(ctx, connectors.TriggerSyncInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		SpaceSlug:   sp.Slug,
		ConnectorID: src.ID,
	})
	if err != nil {
		t.Fatalf("TriggerSync run3: %v", err)
	}
	if run3.RowsFetched != 2 || run3.RowsUpserted != 1 || run3.RowsDeleted != 1 {
		t.Fatalf("expected 2 fetched (1 upsert, 1 delete), got %+v", run3)
	}

	// Active projections exclude tombstoned CUST-003 -> 2 active rows; CUST-001 updated in place.
	activeRows, activeTotal, err := svc.QueryProjections(ctx, extsdk.ProjectionQueryFilter{
		OrgID:         tk.Org.ID,
		SpaceID:       sp.ID,
		ConnectorSlug: "erp-customers",
	})
	if err != nil || activeTotal != 2 || len(activeRows) != 2 {
		t.Fatalf("expected 2 active projections after tombstone, got total=%d len=%d err=%v", activeTotal, len(activeRows), err)
	}
	cust1, err := svc.GetProjection(ctx, tk.Org.ID, sp.ID, "erp-customers", "customers", "CUST-001")
	if err != nil || cust1.Payload["credit_tier"] != "AAA" {
		t.Fatalf("expected updated CUST-001 credit_tier=AAA, got %+v err=%v", cust1, err)
	}

	// IncludeDeleted exposes all 3 rows including tombstoned CUST-003.
	allRows, allTotal, err := svc.QueryProjections(ctx, extsdk.ProjectionQueryFilter{
		OrgID:          tk.Org.ID,
		SpaceID:        sp.ID,
		ConnectorSlug:  "erp-customers",
		IncludeDeleted: true,
	})
	if err != nil || allTotal != 3 || len(allRows) != 3 {
		t.Fatalf("expected 3 total rows with include_deleted=true, got total=%d err=%v", allTotal, err)
	}

	// JSONB filter backed by GIN index works cleanly.
	vipRows, vipTotal, err := svc.QueryProjections(ctx, extsdk.ProjectionQueryFilter{
		OrgID:         tk.Org.ID,
		SpaceID:       sp.ID,
		ConnectorSlug: "erp-customers",
		Filters:       map[string]any{"credit_tier": "AAA"},
	})
	if err != nil || vipTotal != 1 || len(vipRows) != 1 || vipRows[0].SourcePK != "CUST-001" {
		t.Fatalf("JSONB filter query mismatch: total=%d rows=%+v err=%v", vipTotal, vipRows, err)
	}

	runs, err := svc.ListSyncRuns(ctx, tk.Org.ID, src.ID, 10)
	if err != nil || len(runs) != 3 {
		t.Fatalf("expected 3 sync runs, got %d err=%v", len(runs), err)
	}
	if syncedEvents.Load() < 3 {
		t.Fatalf("expected >=3 %s CloudEvents, got %d", connectors.EventProjectionSynced, syncedEvents.Load())
	}
}

func TestConnectors_VaultSecretEncryption_ZeroLeakage(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()
	sp := tk.CreateSpace(t, "vault-check", "Vault Security")
	svc := setupConnectorsService(t, tk, netsec.Policy{}, nil)

	// Plaintext secrets in config_json MUST be rejected.
	if _, err := svc.CreateSource(ctx, connectors.CreateSourceInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		Slug:        "bad-plaintext",
		Name:        "Bad Plaintext",
		Driver:      extsdk.ConnectorDriverMockERP,
		SourceTable: "customers",
		Config:      map[string]any{"api_key": "plaintext-leak"},
	}); !errors.Is(err, connectors.ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for plaintext secret in config, got %v", err)
	}

	const secretToken = "sk-live-super-secret-erp-token-998877"
	const secretAPIKey = "ak-erp-zero-leak-445566"

	src, err := svc.CreateSource(ctx, connectors.CreateSourceInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		Slug:        "secure-erp",
		Name:        "Secure ERP",
		Driver:      extsdk.ConnectorDriverMockERP,
		SourceTable: "customers",
		Secrets: map[string]string{
			"bearer_token": secretToken,
			"api_key":      secretAPIKey,
		},
	})
	if err != nil {
		t.Fatalf("CreateSource with secrets: %v", err)
	}
	if !src.HasSecrets || len(src.SecretKeys) != 2 || src.SecretKeys[0] != "api_key" || src.SecretKeys[1] != "bearer_token" {
		t.Fatalf("unexpected secret metadata: has=%v keys=%v", src.HasSecrets, src.SecretKeys)
	}

	// Public JSON representation MUST NOT contain plaintext secrets.
	encoded, _ := json.Marshal(src)
	if strings.Contains(string(encoded), secretToken) || strings.Contains(string(encoded), secretAPIKey) {
		t.Fatalf("CRITICAL: plaintext secret leaked in ConnectorSource JSON: %s", string(encoded))
	}

	// Raw PG17 row MUST hold Vault ciphertext (`enc:v1:...`), NEVER plaintext.
	var rawEnc, rawCfg string
	if err := tk.Pool.QueryRow(ctx,
		`SELECT COALESCE(secrets_enc, ''), config_json::text FROM connector_sources WHERE id = $1::uuid`, src.ID,
	).Scan(&rawEnc, &rawCfg); err != nil {
		t.Fatalf("query raw connector_sources: %v", err)
	}
	if !strings.HasPrefix(rawEnc, "enc:v1:") {
		t.Fatalf("expected Vault enc:v1: envelope in DB, got %q", rawEnc)
	}
	if strings.Contains(rawEnc, secretToken) || strings.Contains(rawEnc, secretAPIKey) ||
		strings.Contains(rawCfg, secretToken) || strings.Contains(rawCfg, secretAPIKey) {
		t.Fatalf("CRITICAL: plaintext secret found in PostgreSQL storage")
	}

	// ClearSecrets wipes encrypted column cleanly.
	cleared, err := svc.UpdateSource(ctx, tk.Org.ID, src.ID, connectors.UpdateSourceInput{ClearSecrets: true})
	if err != nil || cleared.HasSecrets || len(cleared.SecretKeys) != 0 {
		t.Fatalf("expected cleared secrets, got has=%v keys=%v err=%v", cleared.HasSecrets, cleared.SecretKeys, err)
	}
}

func TestConnectors_RestAPI_SSRFBlocked_EgressGuard_AndVaultHeaderSyncWriteback(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()
	sp := tk.CreateSpace(t, "rest-sec", "REST Security")

	// 1) Strict default netsec policy MUST block private/loopback/metadata IPs (SSRF).
	strictSvc := setupConnectorsService(t, tk, netsec.Policy{}, nil)
	blockedEndpoints := []string{
		"http://127.0.0.1:8080/api/orders",
		"http://169.254.169.254/latest/meta-data/",
		"http://10.0.0.5/internal-erp",
		"http://192.168.1.10/erp",
		"http://[::1]:8080/erp",
		"http://metadata.google.internal/computeMetadata/v1/",
	}
	for i, ep := range blockedEndpoints {
		_, err := strictSvc.CreateSource(ctx, connectors.CreateSourceInput{
			OrgID:       tk.Org.ID,
			SpaceID:     sp.ID,
			Slug:        "ssrf-bad-" + string(rune('a'+i)),
			Name:        "SSRF Attempt",
			Driver:      extsdk.ConnectorDriverRestAPI,
			SourceTable: "orders",
			Config:      map[string]any{"endpoint": ep},
		})
		if !errors.Is(err, connectors.ErrSSRFBlocked) {
			t.Errorf("endpoint %q: expected ErrSSRFBlocked, got %v", ep, err)
		}
	}

	// 2) Egress domain allowlist denies non-matching domains.
	_, err := strictSvc.CreateSource(ctx, connectors.CreateSourceInput{
		OrgID:         tk.Org.ID,
		SpaceID:       sp.ID,
		Slug:          "egress-deny",
		Name:          "Egress Deny",
		Driver:        extsdk.ConnectorDriverRestAPI,
		SourceTable:   "orders",
		EgressDomains: []string{"*.erp.example.com"},
		Config:        map[string]any{"endpoint": "https://evil.attacker.invalid/api/orders"},
	})
	if !errors.Is(err, connectors.ErrEgressDenied) {
		t.Fatalf("expected ErrEgressDenied, got %v", err)
	}

	// 3) Loopback-permitted test policy exercises real paginated REST sync + Vault header injection + HTTP writeback.
	var (
		mu             sync.Mutex
		seenAuth       string
		seenAPIKey     string
		seenIdemKey    string
		seenApprovalID string
	)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		seenAuth = r.Header.Get("Authorization")
		seenAPIKey = r.Header.Get("X-ERP-Key")
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		if r.Method == http.MethodPost && strings.HasPrefix(r.URL.Path, "/writebacks/") {
			mu.Lock()
			seenIdemKey = r.Header.Get("Idempotency-Key")
			seenApprovalID = r.Header.Get("X-FDBase-Approval-ID")
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(map[string]any{"external_ref": "rest-erp-777", "ok": true})
			return
		}
		cursor := r.URL.Query().Get("cursor")
		if cursor == "" {
			_ = json.NewEncoder(w).Encode(map[string]any{
				"items": []map[string]any{
					{"id": "INV-1", "amount": 1200, "updated_at": "2026-03-01T00:00:00Z"},
				},
				"next_cursor": "page-2",
				"has_more":    true,
			})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"items": []map[string]any{
				{"id": "INV-2", "amount": 3400, "updated_at": "2026-03-02T00:00:00Z"},
			},
			"next_cursor": "2026-03-02T00:00:00Z",
			"has_more":    false,
		})
	}))
	defer upstream.Close()

	loopbackSvc := setupConnectorsService(t, tk, netsec.Policy{AllowLoopback: true}, nil)
	src, err := loopbackSvc.CreateSource(ctx, connectors.CreateSourceInput{
		OrgID:               tk.Org.ID,
		SpaceID:             sp.ID,
		Slug:                "rest-invoices",
		Name:                "REST ERP Invoices",
		Driver:              extsdk.ConnectorDriverRestAPI,
		SourceTable:         "invoices",
		SyncMode:            extsdk.SyncModeIncrementalCursor,
		CursorColumn:        "updated_at",
		SupportsWriteback:   true,
		WritebackOperations: []string{"approve_invoice"},
		EgressDomains:       []string{"127.0.0.1"},
		Config: map[string]any{
			"endpoint":       upstream.URL + "/invoices",
			"writeback_url":  upstream.URL + "/writebacks/approve_invoice",
			"api_key_header": "X-ERP-Key",
		},
		Secrets: map[string]string{
			"bearer_token": "vault-bearer-123",
			"api_key":      "vault-apikey-456",
		},
	})
	if err != nil {
		t.Fatalf("CreateSource rest_api: %v", err)
	}

	run, err := loopbackSvc.TriggerSync(ctx, connectors.TriggerSyncInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		SpaceSlug:   sp.Slug,
		ConnectorID: src.ID,
	})
	if err != nil {
		t.Fatalf("TriggerSync rest_api: %v", err)
	}
	if run.RowsFetched != 2 || run.RowsUpserted != 2 {
		t.Fatalf("expected 2 paginated rows from rest_api, got %+v", run)
	}
	mu.Lock()
	gotAuth, gotKey := seenAuth, seenAPIKey
	mu.Unlock()
	if gotAuth != "Bearer vault-bearer-123" || gotKey != "vault-apikey-456" {
		t.Fatalf("Vault credentials not injected properly: auth=%q key=%q", gotAuth, gotKey)
	}

	// Execute HITL-approved HTTP writeback.
	app := createApprovedRequest(t, tk, sp.ID, sp.Slug, src.Slug, "approve_invoice")
	wb, err := loopbackSvc.EnqueueWriteback(ctx, extsdk.WritebackEnqueueInput{
		OrgID:          tk.Org.ID,
		SpaceID:        sp.ID,
		ConnectorID:    src.ID,
		IdempotencyKey: "rest-wb-001",
		Operation:      "approve_invoice",
		ApprovalID:     app.ID,
		ActorID:        tk.Owner.User.ID,
		Payload:        map[string]any{"invoice_id": "INV-1"},
	})
	if err != nil {
		t.Fatalf("EnqueueWriteback rest_api: %v", err)
	}
	doneWB, err := loopbackSvc.DispatchWriteback(ctx, tk.Org.ID, sp.ID, wb.ID)
	if err != nil || doneWB.Status != connectors.OutboxStatusSucceeded || doneWB.ExternalRef != "rest-erp-777" {
		t.Fatalf("expected succeeded rest_api writeback, got %+v err=%v", doneWB, err)
	}
	mu.Lock()
	gotIdem, gotApp := seenIdemKey, seenApprovalID
	mu.Unlock()
	if gotIdem != "rest-wb-001" || gotApp != app.ID {
		t.Fatalf("expected Idempotency-Key & X-FDBase-Approval-ID headers, got idem=%q app=%q", gotIdem, gotApp)
	}
}

func TestConnectors_PostgresDriver_ReadOnlySyncAndParameterizedWriteback(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()
	sp := tk.CreateSpace(t, "pg-ext", "External PG Sync")
	svc := setupConnectorsService(t, tk, netsec.Policy{AllowLoopback: true}, nil)

	// Seed an isolated dummy external ERP table inside the temporary test PG17 DB.
	if _, err := tk.Pool.Exec(ctx, `
		CREATE TABLE ext_erp_orders (
			id TEXT PRIMARY KEY,
			customer TEXT NOT NULL,
			status TEXT NOT NULL,
			updated_seq TEXT NOT NULL,
			deleted_at TIMESTAMPTZ
		);
		INSERT INTO ext_erp_orders (id, customer, status, updated_seq) VALUES
			('ORD-1', 'Alpha GmbH', 'open', '0001'),
			('ORD-2', 'Beta Corp', 'open', '0002');
	`); err != nil {
		t.Fatalf("seed ext_erp_orders: %v", err)
	}

	src, err := svc.CreateSource(ctx, connectors.CreateSourceInput{
		OrgID:               tk.Org.ID,
		SpaceID:             sp.ID,
		Slug:                "ext-pg-erp",
		Name:                "External Postgres ERP",
		Driver:              extsdk.ConnectorDriverPostgres,
		SourceTable:         "ext_erp_orders",
		SyncMode:            extsdk.SyncModeIncrementalCursor,
		CursorColumn:        "updated_seq",
		SupportsWriteback:   true,
		WritebackOperations: []string{"update_order_status"},
		Config: map[string]any{
			"pk_column":      "id",
			"deleted_column": "deleted_at",
			"writeback_templates": map[string]any{
				"update_order_status": map[string]any{
					"sql":        "UPDATE ext_erp_orders SET status = $1 WHERE id = $2",
					"param_keys": []any{"status", "id"},
				},
			},
		},
		Secrets: map[string]string{
			"dsn": tk.DSN,
		},
	})
	if err != nil {
		t.Fatalf("CreateSource postgres: %v", err)
	}

	// Run 1: fetch initial 2 rows.
	run1, err := svc.TriggerSync(ctx, connectors.TriggerSyncInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		SpaceSlug:   sp.Slug,
		ConnectorID: src.ID,
		BatchSize:   1,
	})
	if err != nil || run1.RowsFetched != 2 || run1.RowsUpserted != 2 {
		t.Fatalf("postgres sync run1 failed: run=%+v err=%v", run1, err)
	}

	// Insert delta rows including TIED cursors ('0005') across batch boundaries + soft-delete -> zero dropped rows!
	if _, err := tk.Pool.Exec(ctx, `
		INSERT INTO ext_erp_orders (id, customer, status, updated_seq) VALUES
			('ORD-3', 'Gamma Ltd', 'draft', '0005'),
			('ORD-4', 'Delta Inc', 'draft', '0005');
		UPDATE ext_erp_orders SET deleted_at = now(), updated_seq = '0006' WHERE id = 'ORD-2';
	`); err != nil {
		t.Fatalf("mutate ext_erp_orders: %v", err)
	}
	run2, err := svc.TriggerSync(ctx, connectors.TriggerSyncInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		SpaceSlug:   sp.Slug,
		ConnectorID: src.ID,
		BatchSize:   1,
	})
	if err != nil || run2.RowsFetched != 3 || run2.RowsUpserted != 2 || run2.RowsDeleted != 1 {
		t.Fatalf("postgres delta sync with tied cursors failed: run=%+v err=%v", run2, err)
	}

	// Parameterized writeback updates ORD-1 status cleanly.
	app := createApprovedRequest(t, tk, sp.ID, sp.Slug, src.Slug, "update_order_status")
	wb, err := svc.EnqueueWriteback(ctx, extsdk.WritebackEnqueueInput{
		OrgID:          tk.Org.ID,
		SpaceID:        sp.ID,
		ConnectorID:    src.ID,
		IdempotencyKey: "pg-wb-1",
		Operation:      "update_order_status",
		ApprovalID:     app.ID,
		Payload:        map[string]any{"id": "ORD-1", "status": "approved"},
	})
	if err != nil {
		t.Fatalf("EnqueueWriteback postgres: %v", err)
	}
	res, err := svc.DispatchWriteback(ctx, tk.Org.ID, sp.ID, wb.ID)
	if err != nil || res.Status != connectors.OutboxStatusSucceeded {
		t.Fatalf("DispatchWriteback postgres failed: %+v err=%v", res, err)
	}
	var newStatus string
	if err := tk.Pool.QueryRow(ctx, `SELECT status FROM ext_erp_orders WHERE id = 'ORD-1'`).Scan(&newStatus); err != nil || newStatus != "approved" {
		t.Fatalf("expected ext_erp_orders ORD-1 status=approved, got %q err=%v", newStatus, err)
	}

	// Missing required param_key in payload -> dead_letter immediately (non-retryable ErrInvalidInput, NOT silent nil).
	appMissingParam := createApprovedRequest(t, tk, sp.ID, sp.Slug, src.Slug, "update_order_status")
	wbMissing, err := svc.EnqueueWriteback(ctx, extsdk.WritebackEnqueueInput{
		OrgID: tk.Org.ID, SpaceID: sp.ID, ConnectorID: src.ID,
		IdempotencyKey: "pg-wb-missing-param", Operation: "update_order_status",
		ApprovalID: appMissingParam.ID, Payload: map[string]any{"id": "ORD-1"}, // missing "status"
	})
	if err != nil {
		t.Fatalf("EnqueueWriteback missing param: %v", err)
	}
	resMissing, err := svc.DispatchWriteback(ctx, tk.Org.ID, sp.ID, wbMissing.ID)
	if err != nil || resMissing.Status != connectors.OutboxStatusDeadLetter || resMissing.AttemptCount != 1 {
		t.Fatalf("expected immediate dead_letter on missing param_key, got %+v err=%v", resMissing, err)
	}

	// Negative (Blocker 1): strict netsec policy blocks metadata, multi-host fallbacks, unix sockets, secrets["host"], and UpdateSource egress tightening.
	strictSvc := setupConnectorsService(t, tk, netsec.Policy{}, nil)
	if _, err := strictSvc.CreateSource(ctx, connectors.CreateSourceInput{
		OrgID: tk.Org.ID, SpaceID: sp.ID, Slug: "pg-ssrf", Name: "PG SSRF",
		Driver: extsdk.ConnectorDriverPostgres, SourceTable: "ext_erp_orders",
		Secrets: map[string]string{"dsn": "postgres://user:pass@169.254.169.254:5432/db"},
	}); !errors.Is(err, connectors.ErrSSRFBlocked) {
		t.Fatalf("expected ErrSSRFBlocked for metadata postgres host, got %v", err)
	}
	if _, err := strictSvc.CreateSource(ctx, connectors.CreateSourceInput{
		OrgID: tk.Org.ID, SpaceID: sp.ID, Slug: "pg-multihost", Name: "PG MultiHost",
		Driver: extsdk.ConnectorDriverPostgres, SourceTable: "ext_erp_orders",
		EgressDomains: []string{"allowed.example.com"},
		Secrets:       map[string]string{"dsn": "postgres://user:pass@allowed.example.com:5432,evil.example.com:5432/db"},
	}); !errors.Is(err, connectors.ErrSSRFBlocked) {
		t.Fatalf("expected ErrSSRFBlocked for multi-host DSN fallbacks, got %v", err)
	}
	if _, err := strictSvc.CreateSource(ctx, connectors.CreateSourceInput{
		OrgID: tk.Org.ID, SpaceID: sp.ID, Slug: "pg-unixsock", Name: "PG Unix Socket",
		Driver: extsdk.ConnectorDriverPostgres, SourceTable: "ext_erp_orders",
		Secrets: map[string]string{"host": "/var/run/postgresql", "database": "postgres"},
	}); !errors.Is(err, connectors.ErrSSRFBlocked) {
		t.Fatalf("expected ErrSSRFBlocked for unix socket secrets.host, got %v", err)
	}
	// UpdateSource tightening egress_domains MUST re-validate existing stored Vault DSN!
	if _, err := svc.UpdateSource(ctx, tk.Org.ID, src.ID, connectors.UpdateSourceInput{
		EgressDomains: []string{"only-remote.erp.example.com"},
	}); !errors.Is(err, connectors.ErrEgressDenied) {
		t.Fatalf("expected ErrEgressDenied when tightening egress_domains against stored Vault DSN, got %v", err)
	}

	// Negative (Blocker 2): dangerous writeback SQL templates rejected at CreateSource time.
	dangerousTemplates := []string{
		"DROP TABLE ext_erp_orders",
		"COPY ext_erp_orders TO PROGRAM 'id'",
		"UPDATE ext_erp_orders SET status = pg_read_file('/etc/passwd') WHERE id = $1",
		"UPDATE ext_erp_orders SET status = $1 -- comment bypass",
		"UPDATE ext_erp_orders SET status = $1 /* block */",
	}
	for i, badSQL := range dangerousTemplates {
		if _, err := svc.CreateSource(ctx, connectors.CreateSourceInput{
			OrgID: tk.Org.ID, SpaceID: sp.ID, Slug: "pg-bad-tpl-" + string(rune('a'+i)), Name: "PG Bad Tpl",
			Driver: extsdk.ConnectorDriverPostgres, SourceTable: "ext_erp_orders",
			SupportsWriteback: true, WritebackOperations: []string{"bad_op"},
			Config: map[string]any{
				"writeback_templates": map[string]any{
					"bad_op": map[string]any{"sql": badSQL},
				},
			},
			Secrets: map[string]string{"dsn": tk.DSN},
		}); !errors.Is(err, connectors.ErrInvalidInput) {
			t.Errorf("template %q: expected ErrInvalidInput, got %v", badSQL, err)
		}
	}

	// Negative: SQL injection in pk_column is rejected.
	badColSrc, err := svc.CreateSource(ctx, connectors.CreateSourceInput{
		OrgID: tk.Org.ID, SpaceID: sp.ID, Slug: "pg-bad-col", Name: "PG Bad Col",
		Driver: extsdk.ConnectorDriverPostgres, SourceTable: "ext_erp_orders",
		Config:  map[string]any{"pk_column": "id; DROP TABLE users"},
		Secrets: map[string]string{"dsn": tk.DSN},
	})
	if err != nil {
		t.Fatalf("CreateSource badColSrc: %v", err)
	}
	if _, err := svc.TriggerSync(ctx, connectors.TriggerSyncInput{
		OrgID: tk.Org.ID, SpaceID: sp.ID, ConnectorID: badColSrc.ID,
	}); !errors.Is(err, connectors.ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for SQLi pk_column, got %v", err)
	}
}

func TestConnectors_WireSidecarDriver_SyncAndWriteback(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	sp := tk.CreateSpace(t, "wire-erp", "Wire Sidecar ERP")

	dir, err := os.MkdirTemp("/tmp", "fdbconn-")
	if err != nil {
		t.Fatalf("mkdirtemp: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	sock := filepath.Join(dir, "erp.sock")

	hub := extwire.NewHub(extwire.HubOptions{})
	defer func() { _ = hub.Close() }()
	srv, err := extwire.ListenUDS(sock, hub, extwire.PeerOptions{})
	if err != nil {
		t.Fatalf("ListenUDS: %v", err)
	}
	defer func() { _ = srv.Close() }()

	cli := wireclient.New(wireclient.Config{Slug: "ext-jindie-erp", Version: "1.0.0"})
	cli.HandleConnectorSyncBatch(func(_ context.Context, _ extsdk.Principal, req extsdk.SyncBatchRequest) (*extsdk.SyncBatchResponse, error) {
		now := time.Now().UTC()
		return &extsdk.SyncBatchResponse{
			Records: []extsdk.ProjectedRecord{
				{
					SourcePK: "JD-CUST-100",
					Data:     map[string]any{"name": "Shenzhen Solar Tech", "credit_limit": 300000},
					Lineage: extsdk.RecordLineage{
						SourceSystem: "jindie-k3",
						SourceTable:  req.SourceTable,
						SourcePK:     "JD-CUST-100",
						SyncedAt:     now,
					},
				},
			},
			NextCursor: &extsdk.SyncCursor{Column: "modify_time", Value: "2026-04-01T00:00:00Z", UpdatedAt: now},
		}, nil
	})
	cli.HandleConnectorWriteback(func(_ context.Context, _ extsdk.Principal, req extsdk.WritebackRequest) (*extsdk.WritebackResponse, error) {
		return &extsdk.WritebackResponse{
			RequestID:   req.RequestID,
			Status:      extsdk.WritebackStatusSucceeded,
			ExternalRef: "jindie-doc-888",
			Result:      map[string]any{"synced": true},
			CompletedAt: time.Now().UTC(),
		}, nil
	})
	clientPeer, err := extwire.DialUDS(ctx, sock, extwire.PeerOptions{
		PluginSlug: "ext-jindie-erp",
		Handler: func(hCtx context.Context, method string, params json.RawMessage, _ []extwire.AttachmentRef) (json.RawMessage, []extwire.AttachmentRef, error) {
			res, rpcErr := cli.Dispatch(hCtx, method, params)
			if rpcErr != nil {
				return nil, nil, &extwire.RPCError{Code: rpcErr.Code, Message: rpcErr.Message, Data: rpcErr.Data}
			}
			return res, nil, nil
		},
	})
	if err != nil {
		t.Fatalf("DialUDS: %v", err)
	}
	defer func() { _ = clientPeer.Close() }()

	regPayload, _ := json.Marshal(extwire.RegisterParams{
		PluginSlug: "ext-jindie-erp",
		Version:    "1.0.0",
		Transport:  string(extsdk.TransportUnixSocket),
	})
	if _, _, err := clientPeer.Call(ctx, extwire.MethodPluginRegister, regPayload); err != nil {
		t.Fatalf("plugin.register failed: %v", err)
	}

	svc := setupConnectorsService(t, tk, netsec.Policy{}, hub)
	src, err := svc.CreateSource(ctx, connectors.CreateSourceInput{
		OrgID:               tk.Org.ID,
		SpaceID:             sp.ID,
		Slug:                "jindie-customers",
		Name:                "JinDie K3 Customers",
		Driver:              extsdk.ConnectorDriverWireSidecar,
		PluginSlug:          "ext-jindie-erp",
		SourceTable:         "t_bd_customer",
		SyncMode:            extsdk.SyncModeIncrementalCursor,
		CursorColumn:        "modify_time",
		SupportsWriteback:   true,
		WritebackOperations: []string{"create_sales_order"},
	})
	if err != nil {
		t.Fatalf("CreateSource wire_sidecar: %v", err)
	}

	run, err := svc.TriggerSync(ctx, connectors.TriggerSyncInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		SpaceSlug:   sp.Slug,
		ConnectorID: src.ID,
		Principal:   tk.PrincipalOf(tk.Owner),
	})
	if err != nil || run.RowsUpserted != 1 {
		t.Fatalf("wire_sidecar sync failed: run=%+v err=%v", run, err)
	}
	proj, err := svc.GetProjection(ctx, tk.Org.ID, sp.ID, "jindie-customers", "t_bd_customer", "JD-CUST-100")
	if err != nil || proj.SourceSystem != "jindie-k3" {
		t.Fatalf("expected materialized jindie projection, got %+v err=%v", proj, err)
	}

	app := createApprovedRequest(t, tk, sp.ID, sp.Slug, src.Slug, "create_sales_order")
	wb, err := svc.EnqueueWriteback(ctx, extsdk.WritebackEnqueueInput{
		OrgID:          tk.Org.ID,
		SpaceID:        sp.ID,
		ConnectorID:    src.ID,
		IdempotencyKey: "jd-wb-001",
		Operation:      "create_sales_order",
		ApprovalID:     app.ID,
		ActorID:        tk.Owner.User.ID,
		Payload:        map[string]any{"customer_id": "JD-CUST-100", "amount": 50000},
	})
	if err != nil {
		t.Fatalf("EnqueueWriteback wire_sidecar: %v", err)
	}
	done, err := svc.DispatchWriteback(ctx, tk.Org.ID, sp.ID, wb.ID)
	if err != nil || done.Status != connectors.OutboxStatusSucceeded || done.ExternalRef != "jindie-doc-888" {
		t.Fatalf("wire_sidecar writeback failed: %+v err=%v", done, err)
	}
}

func TestConnectors_WritebackOutbox_HITL_Idempotency_Retry_DeadLetter_Compensation(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()
	spA := tk.CreateSpace(t, "wb-space-a", "Writeback Space A")
	spB := tk.CreateSpace(t, "wb-space-b", "Writeback Space B")
	svc := setupConnectorsService(t, tk, netsec.Policy{}, nil)

	var (
		completedCount atomic.Int32
		failedCount    atomic.Int32
		compCount      atomic.Int32
	)
	u1, _ := tk.EventBus.Subscribe(connectors.EventWritebackCompleted, func(_ context.Context, _ drivers.Event) { completedCount.Add(1) })
	u2, _ := tk.EventBus.Subscribe(connectors.EventWritebackFailed, func(_ context.Context, _ drivers.Event) { failedCount.Add(1) })
	defer u1.Unsubscribe()
	defer u2.Unsubscribe()

	svc.SetCompensationHook(func(_ context.Context, _ extsdk.WritebackOutboxItem, _ error) error {
		compCount.Add(1)
		return nil
	})

	src, err := svc.CreateSource(ctx, connectors.CreateSourceInput{
		OrgID:               tk.Org.ID,
		SpaceID:             spA.ID,
		Slug:                "erp-orders-wb",
		Name:                "ERP Writeback Source",
		Driver:              extsdk.ConnectorDriverMockERP,
		SourceTable:         "sales_orders",
		SupportsWriteback:   true,
		WritebackOperations: []string{"apply_discount"},
		Config:              map[string]any{"fail_writeback_times": 2},
	})
	if err != nil {
		t.Fatalf("CreateSource: %v", err)
	}

	// Negative 1: missing approval_id -> ErrApprovalRequired.
	if _, err := svc.EnqueueWriteback(ctx, extsdk.WritebackEnqueueInput{
		OrgID: tk.Org.ID, SpaceID: spA.ID, ConnectorID: src.ID,
		IdempotencyKey: "no-app", Operation: "apply_discount",
	}); !errors.Is(err, connectors.ErrApprovalRequired) {
		t.Fatalf("expected ErrApprovalRequired, got %v", err)
	}

	// Negative 2: pending (unapproved) approval -> ErrApprovalNotApproved.
	pendingApp, err := tk.Approvals.Create(ctx, approvals.CreateInput{
		OrgID: tk.Org.ID, SpaceID: spA.ID, SpaceSlug: spA.Slug,
		Kind: "ext.connectors.writeback", RequestedBy: tk.Owner.User.ID,
	})
	if err != nil {
		t.Fatalf("create pending approval: %v", err)
	}
	if _, err := svc.EnqueueWriteback(ctx, extsdk.WritebackEnqueueInput{
		OrgID: tk.Org.ID, SpaceID: spA.ID, ConnectorID: src.ID,
		IdempotencyKey: "pend-app", Operation: "apply_discount", ApprovalID: pendingApp.ID,
	}); !errors.Is(err, connectors.ErrApprovalNotApproved) {
		t.Fatalf("expected ErrApprovalNotApproved for pending approval, got %v", err)
	}

	// Negative 3: approved request from DIFFERENT space -> ErrApprovalNotApproved.
	otherSpaceApp := createApprovedRequest(t, tk, spB.ID, spB.Slug, src.Slug, "apply_discount")
	if _, err := svc.EnqueueWriteback(ctx, extsdk.WritebackEnqueueInput{
		OrgID: tk.Org.ID, SpaceID: spA.ID, ConnectorID: src.ID,
		IdempotencyKey: "cross-space-app", Operation: "apply_discount", ApprovalID: otherSpaceApp.ID,
	}); !errors.Is(err, connectors.ErrApprovalNotApproved) {
		t.Fatalf("expected ErrApprovalNotApproved for cross-space approval, got %v", err)
	}

	// Negative 4 (Blocker 3): unrelated approval kind (tool_l3) -> ErrApprovalNotApproved.
	reviewer := tk.CreateUser(t, "reviewer-neg", "reviewer-neg@example.com", "StrongPass!123", "admin")
	wrongKindPayload, _ := json.Marshal(map[string]any{"connector_slug": src.Slug, "operation": "apply_discount"})
	wrongKindReq, _ := tk.Approvals.Create(ctx, approvals.CreateInput{
		OrgID: tk.Org.ID, SpaceID: spA.ID, SpaceSlug: spA.Slug,
		Kind: approvals.KindToolL3, Payload: wrongKindPayload, RequestedBy: tk.Owner.User.ID,
	})
	_, _ = tk.Approvals.Decide(ctx, wrongKindReq.ID, reviewer.User.ID, approvals.DecisionApproved, "ok")
	if _, err := svc.EnqueueWriteback(ctx, extsdk.WritebackEnqueueInput{
		OrgID: tk.Org.ID, SpaceID: spA.ID, ConnectorID: src.ID,
		IdempotencyKey: "wrong-kind-app", Operation: "apply_discount", ApprovalID: wrongKindReq.ID,
	}); !errors.Is(err, connectors.ErrApprovalNotApproved) {
		t.Fatalf("expected ErrApprovalNotApproved for unrelated kind tool_l3, got %v", err)
	}

	// Negative 5 (Blocker 3): approved writeback bound to a DIFFERENT operation -> ErrApprovalNotApproved.
	wrongOpApp := createApprovedRequest(t, tk, spA.ID, spA.Slug, src.Slug, "other_operation")
	if _, err := svc.EnqueueWriteback(ctx, extsdk.WritebackEnqueueInput{
		OrgID: tk.Org.ID, SpaceID: spA.ID, ConnectorID: src.ID,
		IdempotencyKey: "wrong-op-app", Operation: "apply_discount", ApprovalID: wrongOpApp.ID,
	}); !errors.Is(err, connectors.ErrApprovalNotApproved) {
		t.Fatalf("expected ErrApprovalNotApproved for wrong-operation approval, got %v", err)
	}

	// Positive + Idempotency: enqueue twice with same key returns same record.
	goodApp := createApprovedRequest(t, tk, spA.ID, spA.Slug, src.Slug, "apply_discount")
	item1, err := svc.EnqueueWriteback(ctx, extsdk.WritebackEnqueueInput{
		OrgID: tk.Org.ID, SpaceID: spA.ID, ConnectorID: src.ID,
		IdempotencyKey: "idem-discount-42", Operation: "apply_discount",
		ApprovalID: goodApp.ID, ActorID: tk.Owner.User.ID,
		Payload: map[string]any{"order_no": "SO-2026-0001", "discount_pct": 12},
	})
	if err != nil {
		t.Fatalf("EnqueueWriteback: %v", err)
	}
	item2, err := svc.EnqueueWriteback(ctx, extsdk.WritebackEnqueueInput{
		OrgID: tk.Org.ID, SpaceID: spA.ID, ConnectorID: src.ID,
		IdempotencyKey: "idem-discount-42", Operation: "apply_discount",
		ApprovalID: goodApp.ID, ActorID: tk.Owner.User.ID,
		Payload: map[string]any{"order_no": "SO-2026-0001", "discount_pct": 12},
	})
	if err != nil || item1.ID != item2.ID {
		t.Fatalf("expected idempotent writeback hit: id1=%s id2=%s err=%v", item1.ID, item2.ID, err)
	}

	// Negative 6 (Blocker 3): replaying consumed approval_id with a DIFFERENT idempotency_key MUST fail!
	if _, err := svc.EnqueueWriteback(ctx, extsdk.WritebackEnqueueInput{
		OrgID: tk.Org.ID, SpaceID: spA.ID, ConnectorID: src.ID,
		IdempotencyKey: "replay-different-key", Operation: "apply_discount",
		ApprovalID: goodApp.ID, ActorID: tk.Owner.User.ID,
	}); !errors.Is(err, connectors.ErrApprovalNotApproved) {
		t.Fatalf("expected ErrApprovalNotApproved when replaying consumed approval_id, got %v", err)
	}

	// Negative 7 (Blocker 4): DispatchWriteback with wrong spaceID MUST return ErrNotFound (zero cross-space leak).
	if _, err := svc.DispatchWriteback(ctx, tk.Org.ID, spB.ID, item1.ID); !errors.Is(err, connectors.ErrNotFound) {
		t.Fatalf("expected ErrNotFound for cross-space DispatchWriteback, got %v", err)
	}

	// Retry backoff: fails twice (attempt 1 & 2 -> pending), succeeds on attempt 3.
	for attempt := 1; attempt <= 2; attempt++ {
		n, err := svc.ProcessDueWritebacks(ctx, 10)
		if err != nil || n != 1 {
			t.Fatalf("attempt %d ProcessDueWritebacks: n=%d err=%v", attempt, n, err)
		}
		got, _ := svc.GetWriteback(ctx, tk.Org.ID, item1.ID)
		if got.Status != connectors.OutboxStatusPending || got.AttemptCount != attempt || got.LastError == "" {
			t.Fatalf("attempt %d expected pending retry state, got %+v", attempt, got)
		}
		time.Sleep(30 * time.Millisecond)
	}
	if _, err := svc.ProcessDueWritebacks(ctx, 10); err != nil {
		t.Fatalf("attempt 3 ProcessDueWritebacks: %v", err)
	}
	finalItem, err := svc.GetWriteback(ctx, tk.Org.ID, item1.ID)
	if err != nil || finalItem.Status != connectors.OutboxStatusSucceeded || finalItem.AttemptCount != 3 || !strings.HasPrefix(finalItem.ExternalRef, "erp-wb-") {
		t.Fatalf("expected succeeded after 3rd attempt, got %+v err=%v", finalItem, err)
	}
	if completedCount.Load() < 1 {
		t.Fatalf("expected %s CloudEvent", connectors.EventWritebackCompleted)
	}

	// Dead-letter + compensation + manual retry recovery (fresh bound approval).
	_, err = svc.UpdateSource(ctx, tk.Org.ID, src.ID, connectors.UpdateSourceInput{
		Config: map[string]any{"always_fail_writeback": true},
	})
	if err != nil {
		t.Fatalf("UpdateSource always_fail_writeback: %v", err)
	}
	dlqApp := createApprovedRequest(t, tk, spA.ID, spA.Slug, src.Slug, "apply_discount")
	dlqItem, err := svc.EnqueueWriteback(ctx, extsdk.WritebackEnqueueInput{
		OrgID: tk.Org.ID, SpaceID: spA.ID, ConnectorID: src.ID,
		IdempotencyKey: "dlq-test-01", Operation: "apply_discount",
		ApprovalID: dlqApp.ID, MaxAttempts: 2,
	})
	if err != nil {
		t.Fatalf("EnqueueWriteback dlq: %v", err)
	}
	_, _ = svc.ProcessDueWritebacks(ctx, 10)
	time.Sleep(25 * time.Millisecond)
	_, _ = svc.ProcessDueWritebacks(ctx, 10)

	gotDLQ, err := svc.GetWriteback(ctx, tk.Org.ID, dlqItem.ID)
	if err != nil || gotDLQ.Status != connectors.OutboxStatusDeadLetter || gotDLQ.AttemptCount != 2 {
		t.Fatalf("expected dead_letter after 2 failed attempts, got %+v err=%v", gotDLQ, err)
	}
	if failedCount.Load() < 1 || compCount.Load() < 1 {
		t.Fatalf("expected writeback.failed event and compensation hook: failed=%d comp=%d", failedCount.Load(), compCount.Load())
	}

	// Clear upstream fault and manually retry dead-letter item -> succeeds!
	_, _ = svc.UpdateSource(ctx, tk.Org.ID, src.ID, connectors.UpdateSourceInput{Config: map[string]any{}})
	recovered, err := svc.RetryWriteback(ctx, tk.Org.ID, spA.ID, dlqItem.ID, true)
	if err != nil || recovered.Status != connectors.OutboxStatusSucceeded {
		t.Fatalf("expected RetryWriteback recovery to succeed, got %+v err=%v", recovered, err)
	}

	// Non-retryable error MUST dead-letter immediately on attempt 1 even when max_attempts=5 (bound via ontology.action staging_diff!).
	_, _ = svc.UpdateSource(ctx, tk.Org.ID, src.ID, connectors.UpdateSourceInput{Config: map[string]any{"non_retryable_fail": true}})
	ontPayload, _ := json.Marshal(map[string]any{
		"staging_diff": []map[string]any{
			{"kind": "connector_writeback", "connector": src.Slug, "operation": "apply_discount"},
		},
	})
	ontAppReq, err := tk.Approvals.Create(ctx, approvals.CreateInput{
		OrgID: tk.Org.ID, SpaceID: spA.ID, SpaceSlug: spA.Slug,
		Kind: "ontology.action", Payload: ontPayload, RequestedBy: tk.Owner.User.ID,
	})
	if err != nil {
		t.Fatalf("create ontology.action approval: %v", err)
	}
	_, _ = tk.Approvals.Decide(ctx, ontAppReq.ID, reviewer.User.ID, approvals.DecisionApproved, "approved ontology action")
	nrItem, err := svc.EnqueueWriteback(ctx, extsdk.WritebackEnqueueInput{
		OrgID: tk.Org.ID, SpaceID: spA.ID, ConnectorID: src.ID,
		IdempotencyKey: "non-retryable-01", Operation: "apply_discount",
		ApprovalID: ontAppReq.ID, MaxAttempts: 5,
	})
	if err != nil {
		t.Fatalf("EnqueueWriteback non-retryable: %v", err)
	}
	gotNR, err := svc.DispatchWriteback(ctx, tk.Org.ID, spA.ID, nrItem.ID)
	if err != nil || gotNR.Status != connectors.OutboxStatusDeadLetter || gotNR.AttemptCount != 1 {
		t.Fatalf("expected immediate dead_letter on attempt 1 for non-retryable error, got %+v err=%v", gotNR, err)
	}
}

func TestConnectors_CordisPlugin_CapabilityTokens_AndLIFOUnloadCleanup(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()
	sp := tk.CreateSpace(t, "lifo-space", "LIFO Cleanup")

	plugin := connectors.NewPlugin(connectors.PluginConfig{
		DisableSchedulers: true,
		ServiceConfig: connectors.ServiceConfig{
			Pool:          tk.Pool,
			DirectPool:    tk.Pool,
			Vault:         tk.Vault,
			EventBus:      tk.EventBus,
			Approvals:     tk.Approvals,
			EnableMockERP: true,
		},
	})
	tk.MountPlugin(t, plugin)

	// Verify narrow L2 capability tokens are resolvable from Cordis Container without concrete module imports.
	reader, ok := extruntime.LookupOne(tk.Container, extruntime.CapConnectorProjectionReader)
	if !ok || reader == nil {
		t.Fatalf("expected CapConnectorProjectionReader capability to be provided")
	}
	enqueuer, ok := extruntime.LookupOne(tk.Container, extruntime.CapConnectorWritebackEnqueuer)
	if !ok || enqueuer == nil {
		t.Fatalf("expected CapConnectorWritebackEnqueuer capability to be provided")
	}

	// Smoke-check status route mounted by plugin.
	resp, _ := tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/ext/routes/connectors", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on /api/v1/ext/routes/connectors, got %d", resp.StatusCode)
	}

	// Sync a source and query via L2 ProjectionReader capability token.
	src, err := plugin.Service().CreateSource(ctx, connectors.CreateSourceInput{
		OrgID: tk.Org.ID, SpaceID: sp.ID, Slug: "cap-erp", Name: "Cap ERP",
		Driver: extsdk.ConnectorDriverMockERP, SourceTable: "customers",
		SupportsWriteback: true, WritebackOperations: []string{"sync_note"},
	})
	if err != nil {
		t.Fatalf("CreateSource: %v", err)
	}
	if _, err := plugin.Service().TriggerSync(ctx, connectors.TriggerSyncInput{
		OrgID: tk.Org.ID, SpaceID: sp.ID, SpaceSlug: sp.Slug, ConnectorID: src.ID,
	}); err != nil {
		t.Fatalf("TriggerSync: %v", err)
	}
	rows, total, err := reader.QueryProjections(ctx, extsdk.ProjectionQueryFilter{
		OrgID: tk.Org.ID, SpaceID: sp.ID, ConnectorSlug: "cap-erp",
	})
	if err != nil || total != 3 || len(rows) != 3 {
		t.Fatalf("ProjectionReader via L2 token failed: total=%d err=%v", total, err)
	}

	// Unmount plugin -> verify strict LIFO zero-residue cleanup!
	tk.UnmountPlugin(t, connectors.ModuleSlug)
	tk.AssertLIFOCleanup(t, connectors.ModuleSlug)

	if _, stillThere := extruntime.LookupOne(tk.Container, extruntime.CapConnectorProjectionReader); stillThere {
		t.Fatalf("CapConnectorProjectionReader leaked after plugin unload")
	}
	if _, stillThere := extruntime.LookupOne(tk.Container, extruntime.CapConnectorWritebackEnqueuer); stillThere {
		t.Fatalf("CapConnectorWritebackEnqueuer leaked after plugin unload")
	}
	if plugin.Service() != nil {
		t.Fatalf("expected plugin.Service() == nil after LIFO unload")
	}
	resp2, _ := tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/ext/routes/connectors", nil)
	if resp2.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 after plugin unload, got %d", resp2.StatusCode)
	}
}

func TestConnectors_PG17JobPool_AsyncSyncJob(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	sp := tk.CreateSpace(t, "jobs-space", "PG17 Jobs Sync")

	if err := platformjobs.EnsureSchema(ctx, tk.Pool); err != nil {
		t.Fatalf("EnsureSchema: %v", err)
	}
	if err := connectors.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("connectors.Migrate: %v", err)
	}
	wp, err := platformjobs.NewWorkerPool(platformjobs.WorkerPoolConfig{
		Pool:       tk.Pool,
		DirectPool: tk.Pool,
		WorkerID:   "test-conn-worker",
		Queues: map[string]platformjobs.QueueConfig{
			connectors.QueueConnectorSync: {MaxWorkers: 1},
		},
	})
	if err != nil {
		t.Fatalf("NewWorkerPool: %v", err)
	}
	svc := connectors.NewService(connectors.ServiceConfig{
		Pool:          tk.Pool,
		Vault:         tk.Vault,
		EventBus:      tk.EventBus,
		Approvals:     tk.Approvals,
		JobPool:       wp,
		EnableMockERP: true,
	})
	svc.RegisterJobHandlers(wp)
	if err := wp.Start(ctx); err != nil {
		t.Fatalf("wp.Start: %v", err)
	}
	t.Cleanup(func() { _ = wp.Stop(context.Background()) })

	src, err := svc.CreateSource(ctx, connectors.CreateSourceInput{
		OrgID: tk.Org.ID, SpaceID: sp.ID, Slug: "async-erp", Name: "Async ERP",
		Driver: extsdk.ConnectorDriverMockERP, SourceTable: "inventory_skus",
	})
	if err != nil {
		t.Fatalf("CreateSource: %v", err)
	}
	job, err := svc.EnqueueSyncJob(ctx, connectors.TriggerSyncInput{
		OrgID: tk.Org.ID, SpaceID: sp.ID, SpaceSlug: sp.Slug, ConnectorID: src.ID,
	})
	if err != nil || job == nil {
		t.Fatalf("EnqueueSyncJob: job=%+v err=%v", job, err)
	}

	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		_, total, qErr := svc.QueryProjections(ctx, extsdk.ProjectionQueryFilter{
			OrgID: tk.Org.ID, SpaceID: sp.ID, ConnectorSlug: "async-erp",
		})
		if qErr == nil && total == 2 {
			return
		}
		time.Sleep(30 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for async PG17 connector sync job to materialize projections")
}
