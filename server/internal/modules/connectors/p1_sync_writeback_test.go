package connectors

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/core/approvals"
	"github.com/fdbase/fdbase/server/internal/platform/netsec"
	"github.com/fdbase/fdbase/server/internal/testkernel"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func createTestApprovalFast(t *testing.T, tk *testkernel.TestKernel, reviewerID, spaceID, spaceSlug, connectorSlug, operation string) approvals.ApprovalRequest {
	t.Helper()
	ctx := context.Background()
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
	decided, err := tk.Approvals.Decide(ctx, req.ID, reviewerID, approvals.DecisionApproved, "approved for p1 test")
	if err != nil {
		t.Fatalf("Approvals.Decide: %v", err)
	}
	return decided
}

// ---------------------------------------------------------------------------
// 1. Double-Buffered Streaming Sync, Checkpointing, Ceiling Lift & COPY Path
// ---------------------------------------------------------------------------

type latencyBatchDriver struct {
	mu          sync.Mutex
	totalBatch  int
	rowsPer     int
	fetchDelay  time.Duration
	failAtBatch int // -1 = never fail
	openCalls   atomic.Int32
	closeCalls  atomic.Int32
	fetchStarts []time.Time
	fetchEnds   []time.Time
	stalled     bool // if true, returns non-advancing cursor with HasMore=true
}

func (d *latencyBatchDriver) Kind() extsdk.ConnectorDriverKind { return extsdk.ConnectorDriverMockERP }

func (d *latencyBatchDriver) SyncBatch(context.Context, *ConnectorSource, map[string]string, extsdk.Principal, extsdk.SyncBatchRequest) (*extsdk.SyncBatchResponse, error) {
	return nil, errors.New("expected OpenSyncSession")
}

func (d *latencyBatchDriver) Writeback(context.Context, *ConnectorSource, map[string]string, extsdk.Principal, extsdk.WritebackRequest) (*extsdk.WritebackResponse, error) {
	return nil, ErrWritebackUnsupported
}

func (d *latencyBatchDriver) OpenSyncSession(_ context.Context, _ *ConnectorSource, _ map[string]string, _ extsdk.Principal) (SyncSession, error) {
	d.openCalls.Add(1)
	return &latencyBatchSession{drv: d}, nil
}

type latencyBatchSession struct {
	drv   *latencyBatchDriver
	calls int
}

func (s *latencyBatchSession) SyncBatch(ctx context.Context, req extsdk.SyncBatchRequest) (*extsdk.SyncBatchResponse, error) {
	start := time.Now()
	if s.drv.fetchDelay > 0 {
		select {
		case <-time.After(s.drv.fetchDelay):
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}

	// Record fetchEnds upon return (after synthetic record/checksum assembly) so
	// gap measurements reflect actual producer channel handoff rather than test CPU work.
	defer func() {
		s.drv.mu.Lock()
		s.drv.fetchStarts = append(s.drv.fetchStarts, start)
		s.drv.fetchEnds = append(s.drv.fetchEnds, time.Now())
		s.drv.mu.Unlock()
	}()

	if s.drv.stalled {
		now := time.Now().UTC()
		raw := json.RawMessage(`{"id":"stall-1","updated_at":"c-stall"}`)
		return &extsdk.SyncBatchResponse{
			Records: []extsdk.ProjectedRecord{{
				SourcePK: "stall-1",
				RawJSON:  raw,
				Lineage: extsdk.RecordLineage{
					SourceSystem:   "mock_erp:stall",
					SourceTable:    req.SourceTable,
					SourcePK:       "stall-1",
					SyncedAt:       now,
					SourceChecksum: ComputeRecordChecksumRaw(raw, false),
				},
			}},
			NextCursor: &extsdk.SyncCursor{Column: "updated_at", Value: "c-stall", UpdatedAt: now},
			HasMore:    true,
		}, nil
	}

	// Determine next batch index from cursor (1-indexed cursor "b-0004" -> next batchIdx = 4).
	batchIdx := s.calls
	if req.SyncMode == extsdk.SyncModeIncrementalCursor && req.Cursor != nil && strings.HasPrefix(req.Cursor.Value, "b-") {
		var parsed int
		if _, err := fmt.Sscanf(req.Cursor.Value, "b-%04d", &parsed); err == nil {
			batchIdx = parsed
		}
	}
	s.calls++

	if s.drv.failAtBatch >= 0 && batchIdx == s.drv.failAtBatch {
		return nil, &DriverError{Retryable: true, Message: fmt.Sprintf("simulated upstream error at batch %d", batchIdx)}
	}
	if batchIdx >= s.drv.totalBatch {
		return &extsdk.SyncBatchResponse{Records: nil, HasMore: false}, nil
	}

	now := time.Now().UTC()
	recs := make([]extsdk.ProjectedRecord, 0, s.drv.rowsPer)
	curVal := fmt.Sprintf("b-%04d", batchIdx+1)
	for i := 0; i < s.drv.rowsPer; i++ {
		pk := fmt.Sprintf("B%04d-R%04d", batchIdx, i)
		raw := json.RawMessage(fmt.Sprintf(`{"id":%q,"batch":%d,"seq":%d,"updated_at":%q}`, pk, batchIdx, i, curVal))
		recs = append(recs, extsdk.ProjectedRecord{
			SourcePK: pk,
			RawJSON:  raw,
			Lineage: extsdk.RecordLineage{
				SourceSystem:   "mock_erp:pipe",
				SourceTable:    req.SourceTable,
				SourcePK:       pk,
				SyncedAt:       now,
				SourceChecksum: ComputeRecordChecksumRaw(raw, false),
			},
		})
	}
	return &extsdk.SyncBatchResponse{
		Records:    recs,
		NextCursor: &extsdk.SyncCursor{Column: "updated_at", Value: curVal, OpaqueToken: fmt.Sprintf("B%04d-R%04d", batchIdx, s.drv.rowsPer-1), UpdatedAt: now},
		HasMore:    batchIdx+1 < s.drv.totalBatch,
		Stats:      &extsdk.SyncBatchStats{Fetched: len(recs)},
	}, nil
}

func (s *latencyBatchSession) Close(_ context.Context) error {
	s.drv.closeCalls.Add(1)
	return nil
}

func TestSyncPipeline_DoubleBufferedOverlap_AndDefaults_PG17(t *testing.T) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)
	if err := Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	sp := tk.CreateSpace(t, "pipe-overlap-"+uuid.NewString()[:6], "Pipeline Overlap")
	svc := NewService(ServiceConfig{Pool: tk.Pool, DirectPool: tk.Pool, Vault: tk.Vault, EnableMockERP: true})

	// Verify tuned default batch size is 2,000 rows.
	if defaultSyncBatchSize != 2000 {
		t.Fatalf("expected defaultSyncBatchSize=2000, got %d", defaultSyncBatchSize)
	}

	drv := &latencyBatchDriver{
		totalBatch:  8,
		rowsPer:     250,
		fetchDelay:  15 * time.Millisecond,
		failAtBatch: -1,
	}
	svc.RegisterDriver(drv)

	src, err := svc.CreateSource(ctx, CreateSourceInput{
		OrgID:        tk.Org.ID,
		SpaceID:      sp.ID,
		Slug:         "pipe-overlap-erp",
		Name:         "Pipeline Overlap ERP",
		Driver:       extsdk.ConnectorDriverMockERP,
		SourceTable:  "orders",
		SyncMode:     extsdk.SyncModeIncrementalCursor,
		CursorColumn: "updated_at",
	})
	if err != nil {
		t.Fatalf("CreateSource: %v", err)
	}

	run, err := svc.TriggerSync(ctx, TriggerSyncInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		ConnectorID: src.ID,
		BatchSize:   250,
	})
	if err != nil {
		t.Fatalf("TriggerSync: %v", err)
	}
	if run.RowsFetched != 2000 || run.RowsUpserted != 2000 || run.RowsDeleted != 0 {
		t.Fatalf("unexpected counts: %+v", run)
	}
	if run.CursorAfter == nil || run.CursorAfter.Value != "b-0008" {
		t.Fatalf("expected final cursor b-0008, got %+v", run.CursorAfter)
	}
	if drv.openCalls.Load() != 1 || drv.closeCalls.Load() != 1 {
		t.Fatalf("expected 1 session open/close, got open=%d close=%d", drv.openCalls.Load(), drv.closeCalls.Load())
	}

	// Verify batch k+1 fetch started immediately after batch k fetch ended (overlapping with PG17 ingest).
	drv.mu.Lock()
	starts := append([]time.Time(nil), drv.fetchStarts...)
	ends := append([]time.Time(nil), drv.fetchEnds...)
	drv.mu.Unlock()
	if len(starts) != 8 {
		t.Fatalf("expected 8 fetch batches, got %d", len(starts))
	}
	// Because producer sends batch k into buffered channel (cap=2) and immediately starts batch k+1
	// without waiting for PG17 UNNEST commit, handoff gaps between ends[0]..starts[1] and
	// ends[1]..starts[2] are sub-millisecond (allowing modest headroom for -race GC/scheduler jitter).
	gap01 := starts[1].Sub(ends[0])
	if gap01 > 20*time.Millisecond {
		t.Fatalf("expected producer prefetch overlap (sub-20ms handoff gap between batch 0 end and batch 1 start), got %v", gap01)
	}
}

func TestSyncPipeline_Lifts100BatchCeiling_Checkpointing_AndLoopGuard_PG17(t *testing.T) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)
	if err := Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	sp := tk.CreateSpace(t, "pipe-cp-"+uuid.NewString()[:6], "Pipeline Checkpoint")
	svc := NewService(ServiceConfig{Pool: tk.Pool, DirectPool: tk.Pool, Vault: tk.Vault, EnableMockERP: true})

	// 1. Stream 125 batches (exceeding legacy maxSyncBatchesPerRun = 100 ceiling) in a single run!
	drv125 := &latencyBatchDriver{
		totalBatch:  125,
		rowsPer:     2,
		failAtBatch: -1,
	}
	svc.RegisterDriver(drv125)

	src125, err := svc.CreateSource(ctx, CreateSourceInput{
		OrgID:        tk.Org.ID,
		SpaceID:      sp.ID,
		Slug:         "erp-125-batches",
		Name:         "ERP 125 Batches",
		Driver:       extsdk.ConnectorDriverMockERP,
		SourceTable:  "ledger",
		SyncMode:     extsdk.SyncModeIncrementalCursor,
		CursorColumn: "updated_at",
	})
	if err != nil {
		t.Fatalf("CreateSource: %v", err)
	}
	run125, err := svc.TriggerSync(ctx, TriggerSyncInput{
		OrgID:                  tk.Org.ID,
		SpaceID:                sp.ID,
		ConnectorID:            src125.ID,
		BatchSize:              2,
		CheckpointEveryBatches: 25,
	})
	if err != nil {
		t.Fatalf("TriggerSync 125 batches: %v", err)
	}
	if run125.RowsFetched != 250 || run125.RowsUpserted != 250 {
		t.Fatalf("expected all 125 batches (250 rows) ingested past old 100-batch cap, got %+v", run125)
	}
	if run125.CursorAfter == nil || run125.CursorAfter.Value != "b-0125" {
		t.Fatalf("expected cursor b-0125, got %+v", run125.CursorAfter)
	}

	// 2. Streaming checkpoint recovery: fail at batch index 4 (5th batch) with checkpoint every 2 batches.
	//    Committed cursor_state MUST stop at b-0004 (last committed checkpoint), NOT prefetched batch 5/6!
	drvRecover := &latencyBatchDriver{
		totalBatch:  8,
		rowsPer:     5,
		failAtBatch: 4,
	}
	svc.RegisterDriver(drvRecover)
	srcRec, err := svc.CreateSource(ctx, CreateSourceInput{
		OrgID:        tk.Org.ID,
		SpaceID:      sp.ID,
		Slug:         "erp-recover",
		Name:         "ERP Recover",
		Driver:       extsdk.ConnectorDriverMockERP,
		SourceTable:  "events",
		SyncMode:     extsdk.SyncModeIncrementalCursor,
		CursorColumn: "updated_at",
	})
	if err != nil {
		t.Fatalf("CreateSource recover: %v", err)
	}

	failRun, failErr := svc.TriggerSync(ctx, TriggerSyncInput{
		OrgID:                  tk.Org.ID,
		SpaceID:                sp.ID,
		ConnectorID:            srcRec.ID,
		BatchSize:              5,
		CheckpointEveryBatches: 2,
	})
	if failErr == nil || failRun == nil || failRun.Status != "failed" {
		t.Fatalf("expected failed run at batch 4, got run=%+v err=%v", failRun, failErr)
	}
	if failRun.RowsUpserted != 20 {
		t.Fatalf("expected 4 committed batches (20 rows) before batch 4 failure, got %d", failRun.RowsUpserted)
	}
	afterFailSrc, err := svc.GetSource(ctx, tk.Org.ID, srcRec.ID)
	if err != nil {
		t.Fatalf("GetSource after fail: %v", err)
	}
	if afterFailSrc.Status != SourceStatusError {
		t.Fatalf("expected source status='error', got %q", afterFailSrc.Status)
	}
	if afterFailSrc.CursorState == nil || afterFailSrc.CursorState.Value != "b-0004" {
		t.Fatalf("expected checkpointed cursor_state='b-0004', got %+v", afterFailSrc.CursorState)
	}

	// Clear injected failure and resume -> MUST pick up at batch 4 and ingest only the remaining 4 batches (20 rows)!
	drvRecover.failAtBatch = -1
	resumeRun, err := svc.TriggerSync(ctx, TriggerSyncInput{
		OrgID:                  tk.Org.ID,
		SpaceID:                sp.ID,
		ConnectorID:            srcRec.ID,
		BatchSize:              5,
		CheckpointEveryBatches: 2,
	})
	if err != nil {
		t.Fatalf("TriggerSync resume: %v", err)
	}
	if resumeRun.CursorBefore == nil || resumeRun.CursorBefore.Value != "b-0004" {
		t.Fatalf("expected resume CursorBefore='b-0004', got %+v", resumeRun.CursorBefore)
	}
	if resumeRun.RowsFetched != 20 || resumeRun.RowsUpserted != 20 {
		t.Fatalf("expected exactly 20 resumed rows (batches 4..7), got %+v", resumeRun)
	}
	_, totalRows, err := svc.QueryProjections(ctx, extsdk.ProjectionQueryFilter{
		OrgID: tk.Org.ID, SpaceID: sp.ID, ConnectorSlug: "erp-recover", SourceTable: "events", Limit: 100,
	})
	if err != nil || totalRows != 40 {
		t.Fatalf("expected 40 total projections after checkpoint resume, got %d err=%v", totalRows, err)
	}

	// 3. Infinite-loop guard: non-advancing cursor in incremental_cursor mode stops safely.
	drvStall := &latencyBatchDriver{stalled: true, failAtBatch: -1}
	svc.RegisterDriver(drvStall)
	srcStall, err := svc.CreateSource(ctx, CreateSourceInput{
		OrgID:        tk.Org.ID,
		SpaceID:      sp.ID,
		Slug:         "erp-stall",
		Name:         "ERP Stall",
		Driver:       extsdk.ConnectorDriverMockERP,
		SourceTable:  "stalled",
		SyncMode:     extsdk.SyncModeIncrementalCursor,
		CursorColumn: "updated_at",
	})
	if err != nil {
		t.Fatalf("CreateSource stall: %v", err)
	}
	stallRun, err := svc.TriggerSync(ctx, TriggerSyncInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		ConnectorID: srcStall.ID,
		BatchSize:   10,
	})
	if err != nil {
		t.Fatalf("TriggerSync stall: %v", err)
	}
	// Batch 0 advances "" -> "c-stall", batch 1 sees "c-stall" -> "c-stall" and stops immediately!
	if stallRun.RowsFetched != 2 || stallRun.RowsUpserted != 1 {
		t.Fatalf("expected stalled cursor loop guard to stop after 2 batches (1 unique row), got %+v", stallRun)
	}
}

func TestSyncPipeline_DirectDSNCopyColdBackfill_AndFallback_PG17(t *testing.T) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)
	if err := Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	sp := tk.CreateSpace(t, "copy-bf-"+uuid.NewString()[:6], "Cold Backfill Space")

	now := time.Now().UTC().Truncate(time.Microsecond)
	makeRec := func(pk, status string, deleted bool) *extsdk.ProjectedRecord {
		raw := json.RawMessage(fmt.Sprintf(`{"id":%q,"status":%q,"amount":42.5}`, pk, status))
		return &extsdk.ProjectedRecord{
			SourcePK: pk,
			RawJSON:  raw,
			Deleted:  deleted,
			Lineage: extsdk.RecordLineage{
				SourceSystem:   "mock_erp:cold-bf",
				SourceTable:    "orders",
				SourcePK:       pk,
				SyncedAt:       now,
				SourceChecksum: ComputeRecordChecksumRaw(raw, deleted),
			},
		}
	}

	// Build 3 batches (150 unique rows + 1 in-batch duplicate PK-0001; 15 tombstones).
	var b0, b1, b2 []*extsdk.ProjectedRecord
	b0 = append(b0, makeRec("PK-0001", "stale", false))
	for i := 0; i < 50; i++ {
		b0 = append(b0, makeRec(fmt.Sprintf("PK-%04d", i), "open", i%10 == 0))
	}
	for i := 50; i < 100; i++ {
		b1 = append(b1, makeRec(fmt.Sprintf("PK-%04d", i), "open", i%10 == 0))
	}
	for i := 100; i < 150; i++ {
		b2 = append(b2, makeRec(fmt.Sprintf("PK-%04d", i), "open", i%10 == 0))
	}

	// 1. Direct-DSN COPY fast path (explicit ColdBackfill: true).
	svc := NewService(ServiceConfig{Pool: tk.Pool, DirectPool: tk.Pool, Vault: tk.Vault, EnableMockERP: true})
	drv := &scriptedSessionDriver{batches: [][]*extsdk.ProjectedRecord{b0, b1, b2}}
	svc.RegisterDriver(drv)
	src, err := svc.CreateSource(ctx, CreateSourceInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		Slug:        "cold-bf",
		Name:        "Cold Backfill ERP",
		Driver:      extsdk.ConnectorDriverMockERP,
		SourceTable: "orders",
		SyncMode:    extsdk.SyncModeFullRefresh,
	})
	if err != nil {
		t.Fatalf("CreateSource: %v", err)
	}

	run1, err := svc.TriggerSync(ctx, TriggerSyncInput{
		OrgID:        tk.Org.ID,
		SpaceID:      sp.ID,
		ConnectorID:  src.ID,
		ColdBackfill: true,
	})
	if err != nil {
		t.Fatalf("TriggerSync cold backfill COPY: %v", err)
	}
	if run1.RowsFetched != 151 || run1.RowsUpserted != 135 || run1.RowsDeleted != 15 {
		t.Fatalf("COPY cold backfill counts mismatch: %+v", run1)
	}

	// Verify last-write-wins dedup on PK-0001.
	p1, err := svc.GetProjection(ctx, tk.Org.ID, sp.ID, "cold-bf", "orders", "PK-0001")
	if err != nil || p1.Payload["status"] != "open" {
		t.Fatalf("expected PK-0001 status='open' after COPY dedup, got %+v err=%v", p1, err)
	}

	// Re-run exact same data via COPY -> IS DISTINCT FROM must suppress 100% of unchanged rows!
	run2, err := svc.TriggerSync(ctx, TriggerSyncInput{
		OrgID:        tk.Org.ID,
		SpaceID:      sp.ID,
		ConnectorID:  src.ID,
		ColdBackfill: true,
	})
	if err != nil {
		t.Fatalf("TriggerSync COPY no-op: %v", err)
	}
	if run2.RowsFetched != 151 || run2.RowsUpserted != 0 || run2.RowsDeleted != 0 {
		t.Fatalf("expected 0 writes on COPY no-op re-sync, got %+v", run2)
	}

	// Verify 0 leaked temp tables remain on the pool after copyColdBackfillSession.Close!
	var tempTblCount int
	if err := tk.Pool.QueryRow(ctx, `
		SELECT count(*) FROM pg_class
		WHERE relname = '_fdb_conn_proj_stage' AND relpersistence = 't'
	`).Scan(&tempTblCount); err != nil {
		t.Fatalf("check leaked temp tables: %v", err)
	}
	if tempTblCount != 0 {
		t.Fatalf("expected 0 leaked pg_temp._fdb_conn_proj_stage tables, got %d", tempTblCount)
	}

	// 2. Auto-promotion past ColdBackfillThreshold (80 rows) + fallback when DirectPool == nil.
	svcNoDirect := NewService(ServiceConfig{Pool: tk.Pool, DirectPool: nil, Vault: tk.Vault, EnableMockERP: true})
	svcNoDirect.RegisterDriver(&scriptedSessionDriver{batches: [][]*extsdk.ProjectedRecord{b0, b1}})
	srcFallback, err := svcNoDirect.CreateSource(ctx, CreateSourceInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		Slug:        "cold-bf-fallback",
		Name:        "Cold Backfill UNNEST Fallback",
		Driver:      extsdk.ConnectorDriverMockERP,
		SourceTable: "orders",
		SyncMode:    extsdk.SyncModeFullRefresh,
	})
	if err != nil {
		t.Fatalf("CreateSource fallback: %v", err)
	}
	runFallback, err := svcNoDirect.TriggerSync(ctx, TriggerSyncInput{
		OrgID:                 tk.Org.ID,
		SpaceID:               sp.ID,
		ConnectorID:           srcFallback.ID,
		ColdBackfill:          true,
		ColdBackfillThreshold: 40,
	})
	if err != nil {
		t.Fatalf("TriggerSync fallback when DirectPool==nil: %v", err)
	}
	if runFallback.RowsFetched != 101 || runFallback.RowsUpserted != 90 || runFallback.RowsDeleted != 10 {
		t.Fatalf("fallback UNNEST counts mismatch: %+v", runFallback)
	}
}

// ---------------------------------------------------------------------------
// 2. HOT-Friendly Migration 0003 & SQL-Pushed AggregateProjections
// ---------------------------------------------------------------------------

func TestMigration0003_HOTFriendlyDDL_AndHOTUpdates_PG17(t *testing.T) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)
	if err := Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	// Idempotency check: running Migrate twice must succeed cleanly.
	if err := Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("Migrate (2nd idempotent run): %v", err)
	}

	migs := EmbeddedMigrations()
	found0003 := false
	for _, m := range migs {
		if m == "0004_projections_hot_perf.sql" {
			found0003 = true
		}
	}
	if !found0003 {
		t.Fatalf("expected 0004_projections_hot_perf.sql in EmbeddedMigrations(), got %v", migs)
	}

	// 1. Check table reloptions: fillfactor=85, autovacuum_vacuum_scale_factor=0.05.
	var relOpts []string
	if err := tk.Pool.QueryRow(ctx, `
		SELECT COALESCE(reloptions, ARRAY[]::text[])
		FROM pg_class
		WHERE oid = 'connector_projections'::regclass
	`).Scan(&relOpts); err != nil {
		t.Fatalf("query reloptions: %v", err)
	}
	joinedOpts := strings.Join(relOpts, ",")
	if !strings.Contains(joinedOpts, "fillfactor=85") || !strings.Contains(joinedOpts, "autovacuum_vacuum_scale_factor=0.05") {
		t.Fatalf("expected fillfactor=85 and autovacuum_vacuum_scale_factor=0.05, got %v", relOpts)
	}

	// 2. Check payload_jsonb storage=EXTENDED ('x') and LZ4 compression ('l') when supported.
	var storageChar, compChar string
	if err := tk.Pool.QueryRow(ctx, `
		SELECT attstorage::text, attcompression::text
		FROM pg_attribute
		WHERE attrelid = 'connector_projections'::regclass AND attname = 'payload_jsonb'
	`).Scan(&storageChar, &compChar); err != nil {
		t.Fatalf("query pg_attribute payload_jsonb: %v", err)
	}
	if storageChar != "x" {
		t.Fatalf("expected payload_jsonb attstorage='x' (EXTENDED), got %q", storageChar)
	}
	t.Logf("connector_projections.payload_jsonb: attstorage=%q attcompression=%q", storageChar, compChar)

	// 3. Check indexes: old global GIN and synced_at index dropped; active partial GIN present with gin_pending_list_limit=8192.
	rows, err := tk.Pool.Query(ctx, `
		SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'connector_projections'
	`)
	if err != nil {
		t.Fatalf("query pg_indexes: %v", err)
	}
	defer rows.Close()
	idxMap := make(map[string]string)
	for rows.Next() {
		var name, def string
		if err := rows.Scan(&name, &def); err != nil {
			t.Fatalf("scan pg_indexes: %v", err)
		}
		idxMap[name] = def
	}
	if _, exists := idxMap["idx_connector_projections_payload_gin"]; exists {
		t.Fatalf("unscoped global idx_connector_projections_payload_gin should have been dropped")
	}
	if _, exists := idxMap["idx_connector_projections_synced"]; exists {
		t.Fatalf("HOT-blocking idx_connector_projections_synced should have been dropped")
	}
	activeGIN, ok := idxMap["idx_connector_projections_payload_gin_active"]
	if !ok {
		t.Fatalf("expected idx_connector_projections_payload_gin_active in %v", idxMap)
	}
	if !strings.Contains(activeGIN, "WHERE (deleted_at IS NULL)") || !strings.Contains(activeGIN, "gin_pending_list_limit='8192'") && !strings.Contains(activeGIN, "gin_pending_list_limit = '8192'") && !strings.Contains(activeGIN, "8192") {
		t.Fatalf("unexpected active partial GIN definition: %s", activeGIN)
	}

	// 4. Verify HOT updates actually fire on non-indexed column updates (e.g. synced_at / cursor_value)!
	// Use a single pinned connection and pg_stat_force_next_flush() so PG17 immediately flushes backend stats.
	sp := tk.CreateSpace(t, "hot-upd-"+uuid.NewString()[:6], "HOT Update Space")
	svc := NewService(ServiceConfig{Pool: tk.Pool, DirectPool: tk.Pool, Vault: tk.Vault, EnableMockERP: true})
	src, err := svc.CreateSource(ctx, CreateSourceInput{
		OrgID: tk.Org.ID, SpaceID: sp.ID, Slug: "hot-erp", Name: "HOT ERP",
		Driver: extsdk.ConnectorDriverMockERP, SourceTable: "orders",
	})
	if err != nil {
		t.Fatalf("CreateSource: %v", err)
	}
	if _, err := svc.TriggerSync(ctx, TriggerSyncInput{OrgID: tk.Org.ID, SpaceID: sp.ID, ConnectorID: src.ID}); err != nil {
		t.Fatalf("TriggerSync: %v", err)
	}
	statConn, err := tk.Pool.Acquire(ctx)
	if err != nil {
		t.Fatalf("acquire stat conn: %v", err)
	}
	defer statConn.Release()
	_, _ = statConn.Exec(ctx, `SELECT pg_stat_force_next_flush()`)
	_, _ = statConn.Exec(ctx, `SELECT pg_stat_clear_snapshot()`)
	var hotBefore int64
	_ = statConn.QueryRow(ctx, `SELECT pg_stat_get_tuples_hot_updated('connector_projections'::regclass)`).Scan(&hotBefore)
	for i := 0; i < 5; i++ {
		if _, err := statConn.Exec(ctx, `
			UPDATE connector_projections
			SET synced_at = now(), cursor_value = $1, updated_at = now()
			WHERE connector_id = $2::uuid
		`, fmt.Sprintf("hot-%d", i), src.ID); err != nil {
			t.Fatalf("HOT update %d: %v", i, err)
		}
	}
	// Force immediate backend pgstat report flush on the connection that executed the UPDATEs.
	_, _ = statConn.Exec(ctx, `SELECT pg_stat_force_next_flush()`)
	_, _ = statConn.Exec(ctx, `SELECT pg_stat_clear_snapshot()`)
	var hotAfter int64
	if err := statConn.QueryRow(ctx, `SELECT pg_stat_get_tuples_hot_updated('connector_projections'::regclass)`).Scan(&hotAfter); err != nil {
		t.Fatalf("query hotAfter: %v", err)
	}
	if hotAfter <= hotBefore {
		t.Fatalf("expected PG17 HOT updates on synced_at/cursor_value (n_tup_hot_upd before=%d after=%d)", hotBefore, hotAfter)
	}
	t.Logf("PG17 HOT updates verified on connector_projections: %d -> %d", hotBefore, hotAfter)
}

func TestAggregateProjections_SQLPushdown_OSP_Filter_GroupBy_AndSecurity_PG17(t *testing.T) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)
	if err := Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	sp := tk.CreateSpace(t, "agg-proj-"+uuid.NewString()[:6], "Agg Projections")
	svc := NewService(ServiceConfig{Pool: tk.Pool, DirectPool: tk.Pool, Vault: tk.Vault, EnableMockERP: true})

	now := time.Now().UTC()
	seedPayloads := []struct {
		pk      string
		raw     string
		deleted bool
	}{
		{"O-1", `{"region":"EU","amount":100.5,"tier":"A"}`, false},
		{"O-2", `{"region":"EU","amount":" 200.25 ","tier":"A"}`, false},     // numeric string parsed by fdbase_jsonb_num
		{"O-3", `{"region":"EU","amount":"not-a-num","tier":"B"}`, false},    // non-numeric ignored by sum/avg/min/max
		{"O-4", `{"region":"EU","amount":null,"tier":"B"}`, false},           // null ignored by count(amount)
		{"O-5", `{"region":"EU","amount":9999,"tier":"A"}`, true},            // deleted -> excluded by default
		{"O-6", `{"region":"APAC","amount":500,"tier":"A"}`, false},          // filtered out by OSP
		{"O-7", `{"region":"EU","amount":50.0,"tier":"B"}`, false},           // below FilterWhereSQL threshold
		{"O-8", `{"region":"EU","amount":300.25,"tier":"A"}`, false},         // active EU >= 100
		{"O-9", `{"region":"NA","amount":750.0,"tier":"A"}`, false},          // NA
	}
	recs := make([]*extsdk.ProjectedRecord, 0, len(seedPayloads))
	for _, s := range seedPayloads {
		raw := json.RawMessage(s.raw)
		recs = append(recs, &extsdk.ProjectedRecord{
			SourcePK: s.pk,
			RawJSON:  raw,
			Deleted:  s.deleted,
			Lineage: extsdk.RecordLineage{
				SourceSystem:   "mock_erp:agg-erp",
				SourceTable:    "orders",
				SourcePK:       s.pk,
				SyncedAt:       now,
				SourceChecksum: ComputeRecordChecksumRaw(raw, s.deleted),
			},
		})
	}
	svc.RegisterDriver(&scriptedSessionDriver{batches: [][]*extsdk.ProjectedRecord{recs}})
	src, err := svc.CreateSource(ctx, CreateSourceInput{
		OrgID: tk.Org.ID, SpaceID: sp.ID, Slug: "agg-erp", Name: "Agg ERP",
		Driver: extsdk.ConnectorDriverMockERP, SourceTable: "orders",
		SyncMode: extsdk.SyncModeFullRefresh,
	})
	if err != nil {
		t.Fatalf("CreateSource: %v", err)
	}
	if _, err := svc.TriggerSync(ctx, TriggerSyncInput{OrgID: tk.Org.ID, SpaceID: sp.ID, ConnectorID: src.ID}); err != nil {
		t.Fatalf("TriggerSync: %v", err)
	}

	// 1. Full EU OSP pushdown (matches O-1, O-2, O-3, O-4, O-7, O-8 = 6 active rows; numeric amounts: 100.5, 200.25, 50.0, 300.25).
	resEU, err := svc.AggregateProjections(ctx, ProjectionAggregateFilter{
		OrgID:         tk.Org.ID,
		SpaceID:       sp.ID,
		ConnectorSlug: "agg-erp",
		SourceTable:   "orders",
		OSPWhereSQL:   "(payload_jsonb->>'region') = $1",
		OSPWhereArgs:  []any{"EU"},
		Aggregates: []ProjectionAggregateSpec{
			{Alias: "cnt_all", Op: "count"},
			{Alias: "cnt_amt", Op: "count", Property: "amount"},
			{Alias: "sum_amt", Op: "sum", Property: "amount"},
			{Alias: "avg_amt", Op: "avg", Property: "amount"},
			{Alias: "min_amt", Op: "min", Property: "amount"},
			{Alias: "max_amt", Op: "max", Property: "amount"},
		},
	})
	if err != nil {
		t.Fatalf("AggregateProjections EU: %v", err)
	}
	if resEU.TotalRows != 6 || resEU.Values["cnt_all"] != int64(6) {
		t.Fatalf("expected 6 active EU rows, got %+v", resEU)
	}
	// Non-null amount keys in EU: O-1 (100.5), O-2 (" 200.25 "), O-3 ("not-a-num"), O-7 (50), O-8 (300.25) = 5.
	if resEU.Values["cnt_amt"] != int64(5) {
		t.Fatalf("expected cnt_amt=5 (excluding null O-4), got %v", resEU.Values["cnt_amt"])
	}
	wantSum := 100.5 + 200.25 + 50.0 + 300.25 // 651.0
	if got := resEU.Values["sum_amt"].(float64); math.Abs(got-wantSum) > 1e-6 {
		t.Fatalf("sum_amt = %v, want %v", got, wantSum)
	}
	if got := resEU.Values["avg_amt"].(float64); math.Abs(got-(wantSum/4.0)) > 1e-6 {
		t.Fatalf("avg_amt = %v, want %v", got, wantSum/4.0)
	}
	if got := resEU.Values["min_amt"].(float64); math.Abs(got-50.0) > 1e-6 {
		t.Fatalf("min_amt = %v, want 50.0", got)
	}
	if got := resEU.Values["max_amt"].(float64); math.Abs(got-300.25) > 1e-6 {
		t.Fatalf("max_amt = %v, want 300.25", got)
	}

	// 2. Combined OSPWhereSQL + FilterWhereSQL (EU AND amount >= 100 -> O-1, O-2, O-8: sum = 601.0).
	resFiltered, err := svc.AggregateProjections(ctx, ProjectionAggregateFilter{
		OrgID:           tk.Org.ID,
		SpaceID:         sp.ID,
		ConnectorSlug:   "agg-erp",
		SourceTable:     "orders",
		OSPWhereSQL:     "(payload_jsonb->>'region') = $1",
		OSPWhereArgs:    []any{"EU"},
		FilterWhereSQL:  "fdbase_jsonb_num(payload_jsonb -> 'amount') >= $1",
		FilterWhereArgs: []any{100.0},
		Aggregates: []ProjectionAggregateSpec{
			{Alias: "cnt", Op: "count"},
			{Alias: "sum", Op: "sum", Property: "amount"},
		},
	})
	if err != nil {
		t.Fatalf("AggregateProjections OSP+Filter: %v", err)
	}
	if resFiltered.TotalRows != 3 || math.Abs(resFiltered.Values["sum"].(float64)-601.0) > 1e-6 {
		t.Fatalf("expected 3 rows with sum=601.0, got %+v", resFiltered)
	}

	// 3. GROUP BY region across all active rows.
	resGrouped, err := svc.AggregateProjections(ctx, ProjectionAggregateFilter{
		OrgID:         tk.Org.ID,
		SpaceID:       sp.ID,
		ConnectorSlug: "agg-erp",
		SourceTable:   "orders",
		GroupBy:       []string{"region"},
		Aggregates: []ProjectionAggregateSpec{
			{Alias: "sum_amt", Op: "sum", Property: "amount"},
		},
	})
	if err != nil {
		t.Fatalf("AggregateProjections GroupBy: %v", err)
	}
	if resGrouped.TotalRows != 8 || len(resGrouped.Groups) != 3 {
		t.Fatalf("expected 3 region groups totaling 8 active rows, got %+v", resGrouped)
	}

	// 4. Empty match semantics: count=0, sum=0.0, avg/min/max=nil.
	resEmpty, err := svc.AggregateProjections(ctx, ProjectionAggregateFilter{
		OrgID:         tk.Org.ID,
		SpaceID:       sp.ID,
		ConnectorSlug: "agg-erp",
		SourceTable:   "orders",
		OSPWhereSQL:   "(payload_jsonb->>'region') = $1",
		OSPWhereArgs:  []any{"ANTARCTICA"},
		Aggregates: []ProjectionAggregateSpec{
			{Alias: "cnt", Op: "count"},
			{Alias: "sum", Op: "sum", Property: "amount"},
			{Alias: "avg", Op: "avg", Property: "amount"},
			{Alias: "min", Op: "min", Property: "amount"},
			{Alias: "max", Op: "max", Property: "amount"},
		},
	})
	if err != nil {
		t.Fatalf("AggregateProjections empty: %v", err)
	}
	if resEmpty.TotalRows != 0 || resEmpty.Values["cnt"] != int64(0) || resEmpty.Values["sum"] != 0.0 ||
		resEmpty.Values["avg"] != nil || resEmpty.Values["min"] != nil || resEmpty.Values["max"] != nil {
		t.Fatalf("unexpected empty aggregate result: %+v", resEmpty)
	}

	// 5. Security guards: reject SQL injection in OSPWhereSQL, FilterWhereSQL, Property, and GroupBy.
	if _, err := svc.AggregateProjections(ctx, ProjectionAggregateFilter{
		OrgID: tk.Org.ID, SpaceID: sp.ID,
		OSPWhereSQL: "1=1; DROP TABLE connector_projections",
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for SQLi in OSPWhereSQL, got %v", err)
	}
	if _, err := svc.AggregateProjections(ctx, ProjectionAggregateFilter{
		OrgID: tk.Org.ID, SpaceID: sp.ID,
		Aggregates: []ProjectionAggregateSpec{{Op: "sum", Property: "amount'; DROP TABLE x;--"}},
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad aggregate property, got %v", err)
	}
	if _, err := svc.AggregateProjections(ctx, ProjectionAggregateFilter{
		OrgID: tk.Org.ID, SpaceID: sp.ID,
		GroupBy: []string{"region; SELECT 1"},
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad group_by property, got %v", err)
	}
}

// ---------------------------------------------------------------------------
// 3. Connector-Grouped Concurrent Writeback Outbox + Single UNNEST Commit
// ---------------------------------------------------------------------------

type groupedTestWritebackDriver struct {
	delay           time.Duration
	sessionOpens    atomic.Int32
	sessionCloses   atomic.Int32
	inFlight        atomic.Int32
	peakConcurrency atomic.Int32
	totalDispatches atomic.Int32
}

var _ WritebackSessionDriver = (*groupedTestWritebackDriver)(nil)

func (d *groupedTestWritebackDriver) Kind() extsdk.ConnectorDriverKind {
	return extsdk.ConnectorDriverMockERP
}

func (d *groupedTestWritebackDriver) SyncBatch(context.Context, *ConnectorSource, map[string]string, extsdk.Principal, extsdk.SyncBatchRequest) (*extsdk.SyncBatchResponse, error) {
	return &extsdk.SyncBatchResponse{}, nil
}

func (d *groupedTestWritebackDriver) Writeback(context.Context, *ConnectorSource, map[string]string, extsdk.Principal, extsdk.WritebackRequest) (*extsdk.WritebackResponse, error) {
	return nil, errors.New("expected OpenWritebackSession to be used in grouped batch")
}

func (d *groupedTestWritebackDriver) OpenWritebackSession(_ context.Context, src *ConnectorSource, secrets map[string]string) (WritebackSession, error) {
	d.sessionOpens.Add(1)
	return &groupedTestWritebackSession{drv: d, src: src, token: secrets["api_token"]}, nil
}

type groupedTestWritebackSession struct {
	drv   *groupedTestWritebackDriver
	src   *ConnectorSource
	token string
}

func (s *groupedTestWritebackSession) Writeback(ctx context.Context, _ extsdk.Principal, req extsdk.WritebackRequest) (*extsdk.WritebackResponse, error) {
	cur := s.drv.inFlight.Add(1)
	for {
		prev := s.drv.peakConcurrency.Load()
		if cur <= prev || s.drv.peakConcurrency.CompareAndSwap(prev, cur) {
			break
		}
	}
	defer s.drv.inFlight.Add(-1)
	s.drv.totalDispatches.Add(1)

	if s.drv.delay > 0 {
		select {
		case <-time.After(s.drv.delay):
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}

	mode, _ := req.Payload["mode"].(string)
	switch mode {
	case "retryable_err":
		return &extsdk.WritebackResponse{
				RequestID: req.RequestID,
				Status:    extsdk.WritebackStatusFailed,
				Message:   "upstream 503 transient",
				Retryable: true,
			}, &DriverError{
				Retryable: true,
				Message:   "upstream 503 transient",
			}
	case "non_retryable_err":
		return &extsdk.WritebackResponse{
				RequestID: req.RequestID,
				Status:    extsdk.WritebackStatusFailed,
				Message:   "upstream 422 invalid payload",
				Retryable: false,
			}, &DriverError{
				Retryable: false,
				Message:   "upstream 422 invalid payload",
			}
	default:
		return &extsdk.WritebackResponse{
			RequestID:   req.RequestID,
			Status:      extsdk.WritebackStatusSucceeded,
			ExternalRef: fmt.Sprintf("ref-%s-%s", s.src.Slug, req.RequestID),
			Result:      map[string]any{"token_present": s.token != "", "connector": s.src.Slug},
			CompletedAt: time.Now().UTC(),
		}, nil
	}
}

func (s *groupedTestWritebackSession) Close(_ context.Context) error {
	s.drv.sessionCloses.Add(1)
	return nil
}

func TestWritebackBatch_ConnectorGrouped_Concurrent_UNNESTCommit_AndMixedSemantics_PG17(t *testing.T) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)
	if err := Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	sp := tk.CreateSpace(t, "wb-grp-"+uuid.NewString()[:6], "Writeback Grouped")

	svc := NewService(ServiceConfig{
		Pool:                 tk.Pool,
		DirectPool:           tk.Pool,
		Vault:                tk.Vault,
		EventBus:             tk.EventBus,
		Approvals:            tk.Approvals,
		RetryBase:            500 * time.Millisecond,
		WritebackConcurrency: 6,
	})
	drv := &groupedTestWritebackDriver{delay: 25 * time.Millisecond}
	svc.RegisterDriver(drv)

	var compCalls atomic.Int32
	svc.SetCompensationHook(func(_ context.Context, _ extsdk.WritebackOutboxItem, _ error) error {
		compCalls.Add(1)
		return nil
	})

	createConnector := func(slug string) *ConnectorSource {
		src, err := svc.CreateSource(ctx, CreateSourceInput{
			OrgID:               tk.Org.ID,
			SpaceID:             sp.ID,
			Slug:                slug,
			Name:                "ERP " + slug,
			Driver:              extsdk.ConnectorDriverMockERP,
			SourceTable:         "orders",
			SupportsWriteback:   true,
			WritebackOperations: []string{"sync_order"},
			Secrets:             map[string]string{"api_token": "secret-" + slug},
		})
		if err != nil {
			t.Fatalf("CreateSource %s: %v", slug, err)
		}
		return src
	}

	connA := createConnector("wb-conn-a")
	connB := createConnector("wb-conn-b")

	type itemSpec struct {
		src         *ConnectorSource
		key         string
		mode        string
		maxAttempts int
		wantStatus  string
	}
	specs := make([]itemSpec, 0, 18)
	// 12 items on connA: 8 ok, 2 transient retryable (maxAttempts=3 -> pending), 1 non-retryable -> dead_letter, 1 exhausted retryable (maxAttempts=1 -> dead_letter)
	for i := 0; i < 8; i++ {
		specs = append(specs, itemSpec{connA, fmt.Sprintf("a-ok-%d", i), "ok", 3, OutboxStatusSucceeded})
	}
	specs = append(specs,
		itemSpec{connA, "a-retry-1", "retryable_err", 3, OutboxStatusPending},
		itemSpec{connA, "a-retry-2", "retryable_err", 3, OutboxStatusPending},
		itemSpec{connA, "a-bad-1", "non_retryable_err", 3, OutboxStatusDeadLetter},
		itemSpec{connA, "a-exhaust-1", "retryable_err", 1, OutboxStatusDeadLetter},
	)
	// 6 items on connB: 4 ok, 1 non-retryable -> dead_letter, 1 exhausted -> dead_letter
	for i := 0; i < 4; i++ {
		specs = append(specs, itemSpec{connB, fmt.Sprintf("b-ok-%d", i), "ok", 3, OutboxStatusSucceeded})
	}
	specs = append(specs,
		itemSpec{connB, "b-bad-1", "non_retryable_err", 3, OutboxStatusDeadLetter},
		itemSpec{connB, "b-exhaust-1", "retryable_err", 1, OutboxStatusDeadLetter},
	)

	reviewer := tk.CreateUser(t, "p1-rev-"+uuid.NewString()[:6], "p1-rev-"+uuid.NewString()[:6]+"@example.com", "StrongPass!123", "admin")
	itemIDs := make([]string, len(specs))
	for i, spc := range specs {
		app := createTestApprovalFast(t, tk, reviewer.User.ID, sp.ID, sp.Slug, spc.src.Slug, "sync_order")
		wb, err := svc.EnqueueWriteback(ctx, extsdk.WritebackEnqueueInput{
			OrgID:          tk.Org.ID,
			SpaceID:        sp.ID,
			ConnectorID:    spc.src.ID,
			IdempotencyKey: spc.key,
			Operation:      "sync_order",
			ApprovalID:     app.ID,
			ActorID:        tk.Owner.User.ID,
			MaxAttempts:    spc.maxAttempts,
			Payload:        map[string]any{"mode": spc.mode},
		})
		if err != nil {
			t.Fatalf("EnqueueWriteback %s: %v", spc.key, err)
		}
		itemIDs[i] = wb.ID
	}

	start := time.Now()
	processed, err := svc.ProcessDueWritebacks(ctx, 50)
	elapsed := time.Since(start)
	if err != nil {
		t.Fatalf("ProcessDueWritebacks: %v", err)
	}
	if processed != 18 {
		t.Fatalf("expected 18 processed writebacks, got %d", processed)
	}

	// Verify grouping invariants: 2 connectors -> EXACTLY 2 GetSource, 2 decryptSecrets, 2 OpenWritebackSession, 1 UNNEST commit!
	if got := svc.wbGetSourceCalls.Load(); got != 2 {
		t.Fatalf("expected 2 grouped GetSource calls (1 per connector), got %d", got)
	}
	if got := svc.wbDecryptCalls.Load(); got != 2 {
		t.Fatalf("expected 2 grouped Vault decryptSecrets calls (1 per connector), got %d", got)
	}
	if got := svc.wbSessionOpenCalls.Load(); got != 2 {
		t.Fatalf("expected 2 grouped OpenWritebackSession calls (1 per connector), got %d", got)
	}
	if got := svc.wbBatchCommitCalls.Load(); got != 1 {
		t.Fatalf("expected 1 single set-based UNNEST commit for all 18 rows, got %d", got)
	}
	if drv.sessionOpens.Load() != 2 || drv.sessionCloses.Load() != 2 {
		t.Fatalf("expected 2 session opens and 2 closes, got open=%d close=%d", drv.sessionOpens.Load(), drv.sessionCloses.Load())
	}
	if peak := drv.peakConcurrency.Load(); peak < 4 || peak > 6 {
		t.Fatalf("expected bounded concurrency in [4, 6], got peak=%d", peak)
	}
	// Sequential 18 * 25ms = 450ms; 6-worker concurrent should finish well under 250ms.
	if elapsed >= 350*time.Millisecond {
		t.Fatalf("expected concurrent grouped speedup well below 350ms (seq >=450ms), took %v", elapsed)
	}
	if compCalls.Load() != 4 {
		t.Fatalf("expected 4 compensation hook calls for 4 dead_letter rows, got %d", compCalls.Load())
	}

	// Verify exact persisted PG17 state for every single item.
	for i, spc := range specs {
		got, err := svc.GetWriteback(ctx, tk.Org.ID, itemIDs[i])
		if err != nil {
			t.Fatalf("GetWriteback %s: %v", spc.key, err)
		}
		if got.Status != spc.wantStatus {
			t.Fatalf("item %s status=%q, want %q (last_error=%q)", spc.key, got.Status, spc.wantStatus, got.LastError)
		}
		switch spc.wantStatus {
		case OutboxStatusSucceeded:
			wantRef := fmt.Sprintf("ref-%s-%s", spc.src.Slug, spc.key)
			if got.ExternalRef != wantRef || got.CompletedAt == nil || got.LastError != "" || got.Result["token_present"] != true {
				t.Fatalf("item %s unexpected succeeded fields: %+v", spc.key, got)
			}
		case OutboxStatusPending:
			if !got.NextRetryAt.After(time.Now().UTC().Add(100*time.Millisecond)) || !strings.Contains(got.LastError, "503") || got.CompletedAt != nil {
				t.Fatalf("item %s unexpected retry fields: %+v", spc.key, got)
			}
		case OutboxStatusDeadLetter:
			if got.CompletedAt == nil || got.LastError == "" {
				t.Fatalf("item %s unexpected dead_letter fields: %+v", spc.key, got)
			}
		}
	}
	t.Logf("grouped concurrent writeback: 18 items across 2 connectors in %v (peak concurrency=%d, 2 decrypts, 1 UNNEST commit)", elapsed, drv.peakConcurrency.Load())
}

func TestWritebackBatch_RealRestAPI_AndPostgres_PooledSessionReuse_PG17(t *testing.T) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)
	if err := Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	sp := tk.CreateSpace(t, "wb-real-"+uuid.NewString()[:6], "Real Pooled Writeback")

	// 1. Real RestAPIDriver concurrent writeback batch reusing 1 pooled *http.Client.
	var (
		mu       sync.Mutex
		conns    = make(map[string]int)
		reqCount atomic.Int32
	)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		conns[r.RemoteAddr]++
		mu.Unlock()
		n := reqCount.Add(1)
		time.Sleep(5 * time.Millisecond)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"external_ref": fmt.Sprintf("rest-ok-%d", n)})
	}))
	defer upstream.Close()

	svc := NewService(ServiceConfig{
		Pool:                 tk.Pool,
		DirectPool:           tk.Pool,
		Vault:                tk.Vault,
		EnableMockERP:        true,
		Approvals:            tk.Approvals,
		NetsecPolicy:         netsec.Policy{AllowLoopback: true},
		WritebackConcurrency: 4,
	})
	restSrc, err := svc.CreateSource(ctx, CreateSourceInput{
		OrgID:               tk.Org.ID,
		SpaceID:             sp.ID,
		Slug:                "rest-wb-pool",
		Name:                "REST Pooled WB",
		Driver:              extsdk.ConnectorDriverRestAPI,
		SourceTable:         "orders",
		SupportsWriteback:   true,
		WritebackOperations: []string{"confirm"},
		EgressDomains:       []string{"127.0.0.1"},
		Config:              map[string]any{"endpoint": upstream.URL + "/orders"},
		Secrets:             map[string]string{"bearer_token": "tok-123"},
	})
	if err != nil {
		t.Fatalf("CreateSource rest: %v", err)
	}
	reviewer := tk.CreateUser(t, "p1-real-"+uuid.NewString()[:6], "p1-real-"+uuid.NewString()[:6]+"@example.com", "StrongPass!123", "admin")
	for i := 0; i < 10; i++ {
		app := createTestApprovalFast(t, tk, reviewer.User.ID, sp.ID, sp.Slug, restSrc.Slug, "confirm")
		if _, err := svc.EnqueueWriteback(ctx, extsdk.WritebackEnqueueInput{
			OrgID: tk.Org.ID, SpaceID: sp.ID, ConnectorID: restSrc.ID,
			IdempotencyKey: fmt.Sprintf("rest-k-%d", i), Operation: "confirm",
			ApprovalID: app.ID, ActorID: tk.Owner.User.ID,
			Payload: map[string]any{"order": i},
		}); err != nil {
			t.Fatalf("EnqueueWriteback rest %d: %v", i, err)
		}
	}

	// 2. Real PostgresDriver concurrent writeback batch reusing 1 bounded *pgxpool.Pool.
	if _, err := tk.Pool.Exec(ctx, `
		CREATE TABLE ext_wb_targets (
			id TEXT PRIMARY KEY,
			status TEXT NOT NULL
		);
		INSERT INTO ext_wb_targets (id, status)
		SELECT 'ORD-' || g, 'pending' FROM generate_series(1, 10) AS g;
	`); err != nil {
		t.Fatalf("seed ext_wb_targets: %v", err)
	}
	pgSrc, err := svc.CreateSource(ctx, CreateSourceInput{
		OrgID:               tk.Org.ID,
		SpaceID:             sp.ID,
		Slug:                "pg-wb-pool",
		Name:                "PG Pooled WB",
		Driver:              extsdk.ConnectorDriverPostgres,
		SourceTable:         "ext_wb_targets",
		SupportsWriteback:   true,
		WritebackOperations: []string{"mark_shipped"},
		Config: map[string]any{
			"writeback_templates": map[string]any{
				"mark_shipped": map[string]any{
					"sql":        "UPDATE ext_wb_targets SET status = $1 WHERE id = $2",
					"param_keys": []any{"status", "id"},
				},
			},
		},
		Secrets: map[string]string{"dsn": tk.DSN},
	})
	if err != nil {
		t.Fatalf("CreateSource pg: %v", err)
	}
	for i := 1; i <= 10; i++ {
		app := createTestApprovalFast(t, tk, reviewer.User.ID, sp.ID, sp.Slug, pgSrc.Slug, "mark_shipped")
		if _, err := svc.EnqueueWriteback(ctx, extsdk.WritebackEnqueueInput{
			OrgID: tk.Org.ID, SpaceID: sp.ID, ConnectorID: pgSrc.ID,
			IdempotencyKey: fmt.Sprintf("pg-k-%d", i), Operation: "mark_shipped",
			ApprovalID: app.ID, ActorID: tk.Owner.User.ID,
			Payload: map[string]any{"status": "shipped", "id": fmt.Sprintf("ORD-%d", i)},
		}); err != nil {
			t.Fatalf("EnqueueWriteback pg %d: %v", i, err)
		}
	}

	processed, err := svc.ProcessDueWritebacks(ctx, 50)
	if err != nil {
		t.Fatalf("ProcessDueWritebacks real drivers: %v", err)
	}
	if processed != 20 {
		t.Fatalf("expected 20 processed items across REST + PG, got %d", processed)
	}
	if svc.wbSessionOpenCalls.Load() != 2 || svc.wbBatchCommitCalls.Load() != 1 {
		t.Fatalf("expected 2 pooled sessions and 1 UNNEST commit, got sessions=%d commits=%d",
			svc.wbSessionOpenCalls.Load(), svc.wbBatchCommitCalls.Load())
	}

	var shippedCount int
	if err := tk.Pool.QueryRow(ctx, `SELECT count(*) FROM ext_wb_targets WHERE status = 'shipped'`).Scan(&shippedCount); err != nil {
		t.Fatalf("count shipped: %v", err)
	}
	if shippedCount != 10 {
		t.Fatalf("expected all 10 PG target rows updated to 'shipped', got %d", shippedCount)
	}
	mu.Lock()
	uniqueHTTPConns := len(conns)
	mu.Unlock()
	if uniqueHTTPConns > 4 || reqCount.Load() != 10 {
		t.Fatalf("expected <=4 pooled HTTP keep-alive conns across 10 requests, got conns=%d reqs=%d", uniqueHTTPConns, reqCount.Load())
	}
}

// ---------------------------------------------------------------------------
// 4. Live PG17 Benchmarks
// ---------------------------------------------------------------------------

func BenchmarkSyncPipeline_SequentialVsDoubleBuffered_PG17(b *testing.B) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(b)
	if err := Migrate(ctx, tk.Pool); err != nil {
		b.Fatalf("Migrate: %v", err)
	}
	sp := tk.CreateSpace(b, "bench-pipe-"+uuid.NewString()[:6], "Bench Pipeline")
	svc := NewService(ServiceConfig{Pool: tk.Pool, DirectPool: tk.Pool, Vault: tk.Vault, EnableMockERP: true})

	const (
		numBatches  = 6
		rowsPer     = 500
		fetchDelay  = 5 * time.Millisecond
		sourceTable = "bench_orders"
	)

	makeBatches := func(salt int) [][]extsdk.ProjectedRecord {
		now := time.Now().UTC()
		batches := make([][]extsdk.ProjectedRecord, numBatches)
		for bi := 0; bi < numBatches; bi++ {
			recs := make([]extsdk.ProjectedRecord, rowsPer)
			for i := 0; i < rowsPer; i++ {
				pk := fmt.Sprintf("BP-%02d-%04d", bi, i)
				raw := json.RawMessage(fmt.Sprintf(`{"id":%q,"salt":%d,"amount":%d.50,"region":"EU"}`, pk, salt, i))
				recs[i] = extsdk.ProjectedRecord{
					SourcePK: pk,
					RawJSON:  raw,
					Lineage: extsdk.RecordLineage{
						SourceSystem:   "mock_erp:bench",
						SourceTable:    sourceTable,
						SourcePK:       pk,
						SyncedAt:       now,
						SourceChecksum: ComputeRecordChecksumRaw(raw, false),
					},
				}
			}
			batches[bi] = recs
		}
		return batches
	}

	srcSeq, err := svc.CreateSource(ctx, CreateSourceInput{
		OrgID: tk.Org.ID, SpaceID: sp.ID, Slug: "bench-seq", Name: "Bench Seq",
		Driver: extsdk.ConnectorDriverMockERP, SourceTable: sourceTable, SyncMode: extsdk.SyncModeFullRefresh,
	})
	if err != nil {
		b.Fatalf("CreateSource seq: %v", err)
	}
	srcPipe, err := svc.CreateSource(ctx, CreateSourceInput{
		OrgID: tk.Org.ID, SpaceID: sp.ID, Slug: "bench-pipe", Name: "Bench Pipe",
		Driver: extsdk.ConnectorDriverMockERP, SourceTable: sourceTable, SyncMode: extsdk.SyncModeFullRefresh,
	})
	if err != nil {
		b.Fatalf("CreateSource pipe: %v", err)
	}

	b.Run("Sequential_FetchThenUNNEST_3kRows", func(b *testing.B) {
		for n := 0; n < b.N; n++ {
			batches := makeBatches(n)
			runID := uuid.NewString()
			for _, recs := range batches {
				time.Sleep(fetchDelay)
				if _, _, err := svc.upsertProjectedBatch(ctx, srcSeq, runID, sourceTable, recs); err != nil {
					b.Fatal(err)
				}
			}
		}
	})

	b.Run("DoubleBuffered_PipelineUNNEST_3kRows", func(b *testing.B) {
		for n := 0; n < b.N; n++ {
			batches := makeBatches(n)
			ptrBatches := make([][]*extsdk.ProjectedRecord, len(batches))
			for i := range batches {
				ptrBatches[i] = make([]*extsdk.ProjectedRecord, len(batches[i]))
				for j := range batches[i] {
					ptrBatches[i][j] = &batches[i][j]
				}
			}
			drv := &benchDelaySessionDriver{batches: ptrBatches, delay: fetchDelay}
			sess, _ := drv.OpenSyncSession(ctx, srcPipe, nil, extsdk.Principal{})
			_, err := svc.runSyncPipeline(ctx, syncPipelineConfig{
				src:            srcPipe,
				driver:         drv,
				session:        sess,
				runID:          uuid.NewString(),
				spaceSlug:      sp.Slug,
				sourceTable:    sourceTable,
				syncMode:       extsdk.SyncModeFullRefresh,
				batchSize:      rowsPer,
				maxBatches:     numBatches + 1,
				pipelineBuffer: 2,
			})
			_ = sess.Close(ctx)
			if err != nil {
				b.Fatal(err)
			}
		}
	})
}

type benchDelaySessionDriver struct {
	batches [][]*extsdk.ProjectedRecord
	delay   time.Duration
}

func (d *benchDelaySessionDriver) Kind() extsdk.ConnectorDriverKind { return extsdk.ConnectorDriverMockERP }
func (d *benchDelaySessionDriver) SyncBatch(context.Context, *ConnectorSource, map[string]string, extsdk.Principal, extsdk.SyncBatchRequest) (*extsdk.SyncBatchResponse, error) {
	return nil, errors.New("use session")
}
func (d *benchDelaySessionDriver) Writeback(context.Context, *ConnectorSource, map[string]string, extsdk.Principal, extsdk.WritebackRequest) (*extsdk.WritebackResponse, error) {
	return nil, ErrWritebackUnsupported
}
func (d *benchDelaySessionDriver) OpenSyncSession(context.Context, *ConnectorSource, map[string]string, extsdk.Principal) (SyncSession, error) {
	return &benchDelaySession{drv: d}, nil
}

type benchDelaySession struct {
	drv *benchDelaySessionDriver
	idx int
}

func (s *benchDelaySession) SyncBatch(ctx context.Context, _ extsdk.SyncBatchRequest) (*extsdk.SyncBatchResponse, error) {
	if s.drv.delay > 0 {
		select {
		case <-time.After(s.drv.delay):
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	if s.idx >= len(s.drv.batches) {
		return &extsdk.SyncBatchResponse{}, nil
	}
	raw := s.drv.batches[s.idx]
	s.idx++
	recs := make([]extsdk.ProjectedRecord, len(raw))
	for i, r := range raw {
		recs[i] = *r
	}
	return &extsdk.SyncBatchResponse{
		Records: recs,
		HasMore: s.idx < len(s.drv.batches),
	}, nil
}

func (s *benchDelaySession) Close(context.Context) error { return nil }

func BenchmarkWritebackBatch_SequentialVsGroupedConcurrent_PG17(b *testing.B) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(b)
	if err := Migrate(ctx, tk.Pool); err != nil {
		b.Fatalf("Migrate: %v", err)
	}
	sp := tk.CreateSpace(b, "bench-wb-"+uuid.NewString()[:6], "Bench WB")

	const (
		itemsPerBatch = 12
		remoteRTT     = 5 * time.Millisecond
	)

	svc := NewService(ServiceConfig{
		Pool:                 tk.Pool,
		DirectPool:           tk.Pool,
		Vault:                tk.Vault,
		EnableMockERP:        true,
		Approvals:            tk.Approvals,
		WritebackConcurrency: 6,
	})
	drv := &groupedTestWritebackDriver{delay: remoteRTT}
	svc.RegisterDriver(drv)
	src, err := svc.CreateSource(ctx, CreateSourceInput{
		OrgID:               tk.Org.ID,
		SpaceID:             sp.ID,
		Slug:                "bench-wb-erp",
		Name:                "Bench WB ERP",
		Driver:              extsdk.ConnectorDriverMockERP,
		SourceTable:         "orders",
		SupportsWriteback:   true,
		WritebackOperations: []string{"sync_order"},
		Secrets:             map[string]string{"api_token": "tok-bench"},
	})
	if err != nil {
		b.Fatalf("CreateSource: %v", err)
	}

	seedBatch := func(prefix string) []extsdk.WritebackOutboxItem {
		items := make([]extsdk.WritebackOutboxItem, 0, itemsPerBatch)
		for i := 0; i < itemsPerBatch; i++ {
			id := uuid.NewString()
			appID := uuid.NewString()
			idemKey := fmt.Sprintf("%s-%d", prefix, i)
			_, err := tk.Pool.Exec(ctx, `
				INSERT INTO connector_writeback_outbox (
					id, org_id, space_id, connector_id, idempotency_key, operation,
					payload_jsonb, status, attempt_count, max_attempts, next_retry_at,
					approval_id, actor_id, audit_ref
				) VALUES (
					$1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, 'sync_order',
					'{"mode":"ok"}'::jsonb, 'dispatched', 1, 3, now(),
					$6::uuid, $7, 'audit:bench'
				)
			`, id, tk.Org.ID, sp.ID, src.ID, idemKey, appID, tk.Owner.User.ID)
			if err != nil {
				b.Fatalf("seed outbox: %v", err)
			}
			items = append(items, extsdk.WritebackOutboxItem{
				ID:             id,
				OrgID:          tk.Org.ID,
				SpaceID:        sp.ID,
				ConnectorID:    src.ID,
				IdempotencyKey: idemKey,
				Operation:      "sync_order",
				Payload:        map[string]any{"mode": "ok"},
				Status:         OutboxStatusDispatched,
				AttemptCount:   1,
				MaxAttempts:    3,
				ApprovalID:     appID,
				ActorID:        tk.Owner.User.ID,
			})
		}
		return items
	}

	b.Run("Legacy_SequentialPerRow_12Items", func(b *testing.B) {
		for n := 0; n < b.N; n++ {
			b.StopTimer()
			items := seedBatch(fmt.Sprintf("seq-%s-%d", uuid.NewString()[:8], n))
			// Register a non-session wrapper so executeClaimedWriteback exercises legacy per-row path.
			svc.RegisterDriver(&legacyPerRowWBDriver{delay: remoteRTT})
			b.StartTimer()
			for i := range items {
				_ = svc.executeClaimedWriteback(ctx, &items[i])
			}
		}
	})

	b.Run("Grouped_Concurrent6Workers_SingleUNNEST_12Items", func(b *testing.B) {
		svc.RegisterDriver(drv)
		for n := 0; n < b.N; n++ {
			b.StopTimer()
			items := seedBatch(fmt.Sprintf("grp-%s-%d", uuid.NewString()[:8], n))
			b.StartTimer()
			if _, err := svc.executeWritebackBatch(ctx, items); err != nil {
				b.Fatal(err)
			}
		}
	})
}

func BenchmarkColdBackfill_UNNESTvsDirectCopy_PG17(b *testing.B) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(b)
	if err := Migrate(ctx, tk.Pool); err != nil {
		b.Fatalf("Migrate: %v", err)
	}
	sp := tk.CreateSpace(b, "bench-bf-"+uuid.NewString()[:6], "Bench Backfill")
	svc := NewService(ServiceConfig{Pool: tk.Pool, DirectPool: tk.Pool, Vault: tk.Vault, EnableMockERP: true})

	const batchSize = 2000
	makeBatch := func(prefix string) []extsdk.ProjectedRecord {
		now := time.Now().UTC()
		recs := make([]extsdk.ProjectedRecord, batchSize)
		for i := 0; i < batchSize; i++ {
			pk := fmt.Sprintf("%s-%05d", prefix, i)
			raw := json.RawMessage(fmt.Sprintf(`{"id":%q,"region":"EU","amount":%d.25,"status":"open"}`, pk, i))
			recs[i] = extsdk.ProjectedRecord{
				SourcePK: pk,
				RawJSON:  raw,
				Lineage: extsdk.RecordLineage{
					SourceSystem:   "mock_erp:bf",
					SourceTable:    "orders",
					SourcePK:       pk,
					SyncedAt:       now,
					SourceChecksum: ComputeRecordChecksumRaw(raw, false),
				},
			}
		}
		return recs
	}

	srcUnnest, err := svc.CreateSource(ctx, CreateSourceInput{
		OrgID: tk.Org.ID, SpaceID: sp.ID, Slug: "bf-unnest", Name: "BF UNNEST",
		Driver: extsdk.ConnectorDriverMockERP, SourceTable: "orders", SyncMode: extsdk.SyncModeFullRefresh,
	})
	if err != nil {
		b.Fatalf("CreateSource unnest: %v", err)
	}
	srcCopy, err := svc.CreateSource(ctx, CreateSourceInput{
		OrgID: tk.Org.ID, SpaceID: sp.ID, Slug: "bf-copy", Name: "BF COPY",
		Driver: extsdk.ConnectorDriverMockERP, SourceTable: "orders", SyncMode: extsdk.SyncModeFullRefresh,
	})
	if err != nil {
		b.Fatalf("CreateSource copy: %v", err)
	}

	b.Run("UNNEST_2kColdBatch", func(b *testing.B) {
		for n := 0; n < b.N; n++ {
			b.StopTimer()
			recs := makeBatch(fmt.Sprintf("u%s-%d", uuid.NewString()[:8], n))
			runID := uuid.NewString()
			b.StartTimer()
			if _, _, err := svc.upsertProjectedBatch(ctx, srcUnnest, runID, "orders", recs); err != nil {
				b.Fatal(err)
			}
		}
	})

	b.Run("DirectDSNCopy_SessionReused_2kColdBatch", func(b *testing.B) {
		sess, err := svc.openCopyColdBackfillSession(ctx)
		if err != nil {
			b.Fatalf("openCopyColdBackfillSession: %v", err)
		}
		defer sess.Close(ctx)
		for n := 0; n < b.N; n++ {
			b.StopTimer()
			recs := makeBatch(fmt.Sprintf("c%s-%d", uuid.NewString()[:8], n))
			runID := uuid.NewString()
			b.StartTimer()
			if _, _, err := sess.upsertBatch(ctx, srcCopy, runID, "orders", recs); err != nil {
				b.Fatal(err)
			}
		}
	})
}

type legacyPerRowWBDriver struct {
	delay time.Duration
}

func (d *legacyPerRowWBDriver) Kind() extsdk.ConnectorDriverKind { return extsdk.ConnectorDriverMockERP }
func (d *legacyPerRowWBDriver) SyncBatch(context.Context, *ConnectorSource, map[string]string, extsdk.Principal, extsdk.SyncBatchRequest) (*extsdk.SyncBatchResponse, error) {
	return &extsdk.SyncBatchResponse{}, nil
}
func (d *legacyPerRowWBDriver) Writeback(_ context.Context, _ *ConnectorSource, _ map[string]string, _ extsdk.Principal, req extsdk.WritebackRequest) (*extsdk.WritebackResponse, error) {
	time.Sleep(d.delay)
	return &extsdk.WritebackResponse{
		RequestID:   req.RequestID,
		Status:      extsdk.WritebackStatusSucceeded,
		ExternalRef: "legacy-" + req.RequestID,
		CompletedAt: time.Now().UTC(),
	}, nil
}
