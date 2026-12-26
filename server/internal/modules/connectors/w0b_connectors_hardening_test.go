package connectors

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/testkernel"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

type spyBatchParityDriver struct {
	lastIfMatchETag string
	lastOriginTag   string
	secretSnapshot  map[string]string
	callCount       atomic.Int32
	failWithSecret  bool
	nulInResult     bool
}

func (d *spyBatchParityDriver) Kind() extsdk.ConnectorDriverKind {
	return extsdk.ConnectorDriverMockERP
}

func (d *spyBatchParityDriver) SyncBatch(context.Context, *ConnectorSource, map[string]string, extsdk.Principal, extsdk.SyncBatchRequest) (*extsdk.SyncBatchResponse, error) {
	return &extsdk.SyncBatchResponse{}, nil
}

func (d *spyBatchParityDriver) Writeback(_ context.Context, _ *ConnectorSource, secrets map[string]string, _ extsdk.Principal, req extsdk.WritebackRequest) (*extsdk.WritebackResponse, error) {
	d.callCount.Add(1)
	d.lastIfMatchETag = req.IfMatchETag
	d.lastOriginTag = req.OriginTag
	d.secretSnapshot = secrets
	if d.failWithSecret {
		return nil, &DriverError{
			Retryable: false,
			Message:   "upstream auth failed with token=" + secrets["api_key"],
		}
	}
	res := map[string]any{
		"source_pk": "ORD-100",
		"status":    "approved",
	}
	if d.nulInResult {
		res["raw_note"] = "ok\x00trailing"
	}
	return &extsdk.WritebackResponse{
		RequestID:   req.RequestID,
		Status:      extsdk.WritebackStatusSucceeded,
		ExternalRef: "ERP-ORD-100",
		NewETag:     "etag-v2",
		OriginTag:   req.OriginTag,
		Result:      res,
	}, nil
}

func TestW0B_BatchWritebackParity_ETag_SecretScrub_NULSanitize_AndEchoPushForward(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()
	sp := tk.CreateSpace(t, "w0b-wb-parity-"+uuid.NewString()[:6], "W0B WB Parity")

	if err := Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("connectors.Migrate: %v", err)
	}

	svc := NewService(ServiceConfig{
		Pool:          tk.Pool,
		DirectPool:    tk.Pool,
		Vault:         tk.Vault,
		Approvals:     tk.Approvals,
		EnableMockERP: true,
	})
	drv := &spyBatchParityDriver{nulInResult: true}
	svc.RegisterDriver(drv)

	secretVal := "super-secret-erp-key-998877"
	src, err := svc.CreateSource(ctx, CreateSourceInput{
		OrgID:               tk.Org.ID,
		SpaceID:             sp.ID,
		Slug:                "sap-parity",
		Name:                "SAP Parity",
		Driver:              extsdk.ConnectorDriverMockERP,
		SourceTable:         "orders",
		SyncMode:            extsdk.SyncModeIncrementalCursor,
		SupportsWriteback:   true,
		WritebackOperations: []string{"approve_order"},
		Secrets:             map[string]string{"api_key": secretVal},
	})
	if err != nil {
		t.Fatalf("CreateSource: %v", err)
	}

	// Seed projection row at etag-v1.
	if _, _, err := svc.upsertProjectedBatch(ctx, src, uuid.NewString(), "orders", []extsdk.ProjectedRecord{{
		SourcePK: "ORD-100",
		Data:     map[string]any{"status": "draft", "amount": 500},
		Lineage: extsdk.RecordLineage{
			SourceSystem: "mock_erp:sap-parity",
			SourceTable:  "orders",
			SourcePK:     "ORD-100",
			SourceETag:   "etag-v1",
			SyncedAt:     time.Now().UTC(),
		},
	}}); err != nil {
		t.Fatalf("seed projection: %v", err)
	}

	// 1) Happy-path batch writeback with matching if_match_etag + NUL byte in response Result.
	app1 := createTestApproval(t, tk, sp.ID, sp.Slug, src.Slug, "approve_order")
	wb1, err := svc.EnqueueWriteback(ctx, extsdk.WritebackEnqueueInput{
		OrgID:          tk.Org.ID,
		SpaceID:        sp.ID,
		ConnectorID:    src.ID,
		IdempotencyKey: "idem-parity-1",
		Operation:      "approve_order",
		ApprovalID:     app1.ID,
		ActorID:        tk.Owner.User.ID,
		Payload: map[string]any{
			"source_pk":     "ORD-100",
			"if_match_etag": "etag-v1",
			"fields":        map[string]any{"status": "approved"},
		},
	})
	if err != nil {
		t.Fatalf("EnqueueWriteback 1: %v", err)
	}

	processed, err := svc.ProcessDueWritebacks(ctx, 10)
	if err != nil || processed != 1 {
		t.Fatalf("ProcessDueWritebacks 1: processed=%d err=%v", processed, err)
	}
	if drv.lastIfMatchETag != "etag-v1" || drv.lastOriginTag == "" {
		t.Fatalf("expected IfMatchETag=etag-v1 and non-empty OriginTag, got etag=%q origin=%q", drv.lastIfMatchETag, drv.lastOriginTag)
	}
	// Secrets map MUST be zeroed after batch group finishes.
	if got := drv.secretSnapshot["api_key"]; got != "" {
		t.Fatalf("expected secrets map cleared after batch writeback, still held %q", got)
	}

	got1, err := svc.GetWriteback(ctx, tk.Org.ID, wb1.ID)
	if err != nil || got1.Status != OutboxStatusSucceeded {
		t.Fatalf("expected wb1 succeeded despite NUL byte in Result, got status=%v err=%v", got1, err)
	}

	// Verify projection push-forward updated source_etag to etag-v2 and registered echo suppression cache!
	proj, err := svc.GetProjection(ctx, tk.Org.ID, sp.ID, src.Slug, "orders", "ORD-100")
	if err != nil {
		t.Fatalf("GetProjection after batch writeback: %v", err)
	}
	if proj.SourceETag != "etag-v2" {
		t.Fatalf("expected push-forward SourceETag=etag-v2, got %q", proj.SourceETag)
	}
	var echoCount int
	if err := tk.Pool.QueryRow(ctx,
		`SELECT COUNT(*) FROM connector_writeback_echo_cache WHERE connector_id = $1::uuid AND source_pk = 'ORD-100'`,
		src.ID,
	).Scan(&echoCount); err != nil || echoCount == 0 {
		t.Fatalf("expected echo cache entry registered by batch writeback, count=%d err=%v", echoCount, err)
	}

	// 2) Secret scrubbing on batch writeback failure.
	drv.failWithSecret = true
	app2 := createTestApproval(t, tk, sp.ID, sp.Slug, src.Slug, "approve_order")
	wb2, err := svc.EnqueueWriteback(ctx, extsdk.WritebackEnqueueInput{
		OrgID:          tk.Org.ID,
		SpaceID:        sp.ID,
		ConnectorID:    src.ID,
		IdempotencyKey: "idem-parity-2",
		Operation:      "approve_order",
		ApprovalID:     app2.ID,
		ActorID:        tk.Owner.User.ID,
		Payload: map[string]any{
			"source_pk":     "ORD-100",
			"if_match_etag": "etag-v2",
		},
	})
	if err != nil {
		t.Fatalf("EnqueueWriteback 2: %v", err)
	}
	if _, err := svc.ProcessDueWritebacks(ctx, 10); err != nil {
		t.Fatalf("ProcessDueWritebacks 2: %v", err)
	}
	got2, err := svc.GetWriteback(ctx, tk.Org.ID, wb2.ID)
	if err != nil {
		t.Fatalf("GetWriteback 2: %v", err)
	}
	if strings.Contains(got2.LastError, secretVal) {
		t.Fatalf("SECURITY LEAK: batch writeback persisted plaintext secret in last_error: %q", got2.LastError)
	}
}

func TestW0B_RestoreModeOutboundSafetyFence_QuarantinesInFlightDispatchedRows(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()
	sp := tk.CreateSpace(t, "w0b-restore-"+uuid.NewString()[:6], "W0B Restore Fence")
	if err := Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("connectors.Migrate: %v", err)
	}

	dataDir := t.TempDir()
	svc := NewService(ServiceConfig{
		Pool:          tk.Pool,
		Vault:         tk.Vault,
		Approvals:     tk.Approvals,
		DataDir:       dataDir,
		EnableMockERP: true,
	})
	drv := &spyBatchParityDriver{}
	svc.RegisterDriver(drv)

	src, err := svc.CreateSource(ctx, CreateSourceInput{
		OrgID:               tk.Org.ID,
		SpaceID:             sp.ID,
		Slug:                "erp-restore",
		Name:                "ERP Restore",
		Driver:              extsdk.ConnectorDriverMockERP,
		SourceTable:         "invoices",
		SupportsWriteback:   true,
		WritebackOperations: []string{"pay_invoice"},
	})
	if err != nil {
		t.Fatalf("CreateSource: %v", err)
	}

	appDispatched := createTestApproval(t, tk, sp.ID, sp.Slug, src.Slug, "pay_invoice")
	wbInFlight, err := svc.EnqueueWriteback(ctx, extsdk.WritebackEnqueueInput{
		OrgID: tk.Org.ID, SpaceID: sp.ID, ConnectorID: src.ID,
		IdempotencyKey: "idem-inflight-snapshot", Operation: "pay_invoice",
		ApprovalID: appDispatched.ID, ActorID: tk.Owner.User.ID,
	})
	if err != nil {
		t.Fatalf("EnqueueWriteback inflight: %v", err)
	}
	// Simulate pre-snapshot crash state: row was stuck in 'dispatched' 10 minutes ago when pg_dump ran.
	if _, err := tk.Pool.Exec(ctx,
		`UPDATE connector_writeback_outbox SET status = 'dispatched', updated_at = now() - interval '10 minutes' WHERE id = $1::uuid`,
		wbInFlight.ID,
	); err != nil {
		t.Fatalf("set dispatched: %v", err)
	}

	appPending := createTestApproval(t, tk, sp.ID, sp.Slug, src.Slug, "pay_invoice")
	wbPending, err := svc.EnqueueWriteback(ctx, extsdk.WritebackEnqueueInput{
		OrgID: tk.Org.ID, SpaceID: sp.ID, ConnectorID: src.ID,
		IdempotencyKey: "idem-pending-snapshot", Operation: "pay_invoice",
		ApprovalID: appPending.ID, ActorID: tk.Owner.User.ID,
	})
	if err != nil {
		t.Fatalf("EnqueueWriteback pending: %v", err)
	}

	// Activate restore safety fence via marker file inside DataDir.
	markerPath := filepath.Join(dataDir, ".restore-pause-outbound")
	if err := os.WriteFile(markerPath, []byte("restored"), 0o600); err != nil {
		t.Fatalf("write marker: %v", err)
	}

	if n, err := svc.ProcessDueWritebacks(ctx, 20); err != nil || n != 0 {
		t.Fatalf("expected 0 writebacks dispatched while paused, got n=%d err=%v", n, err)
	}
	if _, err := svc.DispatchWriteback(ctx, tk.Org.ID, sp.ID, wbPending.ID); !errors.Is(err, ErrOutboundPaused) {
		t.Fatalf("expected ErrOutboundPaused on explicit DispatchWriteback, got %v", err)
	}
	if drv.callCount.Load() != 0 {
		t.Fatalf("expected 0 external ERP mutations during restore fence, got %d", drv.callCount.Load())
	}

	// Pre-snapshot 'dispatched' row MUST be quarantined into dead_letter so lifting the fence won't replay it!
	gotInFlight, err := svc.GetWriteback(ctx, tk.Org.ID, wbInFlight.ID)
	if err != nil || gotInFlight.Status != OutboxStatusDeadLetter {
		t.Fatalf("expected pre-snapshot dispatched row quarantined to dead_letter, got %+v err=%v", gotInFlight, err)
	}

	// Remove fence -> pending row dispatches cleanly, quarantined row stays dead_letter until manual RetryWriteback.
	_ = os.Remove(markerPath)
	if n, err := svc.ProcessDueWritebacks(ctx, 20); err != nil || n != 1 {
		t.Fatalf("expected 1 pending row dispatched after lifting fence, got n=%d err=%v", n, err)
	}
	if drv.callCount.Load() != 1 {
		t.Fatalf("expected exactly 1 external call after lifting fence, got %d", drv.callCount.Load())
	}
}

func TestW0B_StaleSyncLeaseTakeover_AndFullRefreshTombstoneSweep(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()
	sp := tk.CreateSpace(t, "w0b-sync-"+uuid.NewString()[:6], "W0B Sync Tombstone")
	if err := Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("connectors.Migrate: %v", err)
	}

	svc := NewService(ServiceConfig{
		Pool:              tk.Pool,
		DirectPool:        tk.Pool,
		Vault:             tk.Vault,
		StaleSyncLeaseTTL: 5 * time.Second,
		EnableMockERP:     true,
	})

	makeRec := func(pk, title string) *extsdk.ProjectedRecord {
		return &extsdk.ProjectedRecord{
			SourcePK: pk,
			Data:     map[string]any{"title": title},
			Lineage: extsdk.RecordLineage{
				SourceSystem: "mock_erp:crm-full",
				SourceTable:  "accounts",
				SourcePK:     pk,
			},
		}
	}

	drv := &scriptedSessionDriver{
		batches: [][]*extsdk.ProjectedRecord{
			{makeRec("ACC-1", "Alpha"), makeRec("ACC-2", "Beta"), makeRec("ACC-3", "Gamma")},
		},
	}
	svc.RegisterDriver(drv)

	src, err := svc.CreateSource(ctx, CreateSourceInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		Slug:        "crm-full",
		Name:        "CRM Full Refresh",
		Driver:      extsdk.ConnectorDriverMockERP,
		SourceTable: "accounts",
		SyncMode:    extsdk.SyncModeFullRefresh,
	})
	if err != nil {
		t.Fatalf("CreateSource: %v", err)
	}

	// Run 1: materialize ACC-1, ACC-2, ACC-3.
	run1, err := svc.TriggerSync(ctx, TriggerSyncInput{
		OrgID: tk.Org.ID, SpaceID: sp.ID, ConnectorID: src.ID,
	})
	if err != nil || run1.RowsUpserted != 3 {
		t.Fatalf("run1 failed: run=%+v err=%v", run1, err)
	}

	// Simulate crashed replica leaving connector_sources in 'syncing' with stale updated_at + orphan 'running' sync_run.
	staleRunID := uuid.NewString()
	_, _ = tk.Pool.Exec(ctx, `
		INSERT INTO connector_sync_runs (id, org_id, space_id, connector_id, trigger, sync_mode, status, started_at)
		VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'scheduled', 'full_refresh', 'running', now() - interval '1 hour')
	`, staleRunID, tk.Org.ID, sp.ID, src.ID)
	_, _ = tk.Pool.Exec(ctx,
		`UPDATE connector_sources SET status = 'syncing', updated_at = now() - interval '1 hour' WHERE id = $1::uuid`,
		src.ID,
	)

	// Capture ACC-1 updated_at to prove unchanged rows are NOT rewritten during full_refresh tombstone sweep.
	var acc1UpdatedBefore time.Time
	if err := tk.Pool.QueryRow(ctx,
		`SELECT updated_at FROM connector_projections WHERE connector_id = $1::uuid AND source_pk = 'ACC-1'`,
		src.ID,
	).Scan(&acc1UpdatedBefore); err != nil {
		t.Fatalf("scan acc1 updated_at: %v", err)
	}

	// Run 2: ACC-2 was physically deleted upstream; stale 'syncing' lease must be reclaimed!
	time.Sleep(5 * time.Millisecond)
	drv2 := &scriptedSessionDriver{
		batches: [][]*extsdk.ProjectedRecord{
			{makeRec("ACC-1", "Alpha"), makeRec("ACC-3", "Gamma")},
		},
	}
	svc.RegisterDriver(drv2)

	run2, err := svc.TriggerSync(ctx, TriggerSyncInput{
		OrgID: tk.Org.ID, SpaceID: sp.ID, ConnectorID: src.ID,
	})
	if err != nil {
		t.Fatalf("TriggerSync takeover after crashed syncing failed: %v", err)
	}
	if run2.RowsUpserted != 0 || run2.RowsDeleted != 1 {
		t.Fatalf("expected 0 unchanged upserts and 1 tombstoned row, got upserted=%d deleted=%d", run2.RowsUpserted, run2.RowsDeleted)
	}

	// ACC-2 must now be soft-deleted (`deleted_at IS NOT NULL`), while ACC-1 updated_at stays untouched!
	if _, err := svc.GetProjection(ctx, tk.Org.ID, sp.ID, src.Slug, "accounts", "ACC-2"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ACC-2 tombstoned (ErrNotFound), got err=%v", err)
	}
	var acc1UpdatedAfter time.Time
	if err := tk.Pool.QueryRow(ctx,
		`SELECT updated_at FROM connector_projections WHERE connector_id = $1::uuid AND source_pk = 'ACC-1'`,
		src.ID,
	).Scan(&acc1UpdatedAfter); err != nil {
		t.Fatalf("scan acc1 updated_at after: %v", err)
	}
	if !acc1UpdatedAfter.Equal(acc1UpdatedBefore) {
		t.Fatalf("expected unchanged ACC-1 updated_at preserved (%v), got %v", acc1UpdatedBefore, acc1UpdatedAfter)
	}

	// Orphaned stale sync_run must be marked 'failed'.
	var staleStatus string
	if err := tk.Pool.QueryRow(ctx, `SELECT status FROM connector_sync_runs WHERE id = $1::uuid`, staleRunID).Scan(&staleStatus); err != nil || staleStatus != "failed" {
		t.Fatalf("expected stale sync_run reaped to failed, got %q err=%v", staleStatus, err)
	}
}
