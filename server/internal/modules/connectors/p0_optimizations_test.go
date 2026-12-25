package connectors

import (
	"context"
	"encoding/json"
	"fmt"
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

func createTestApproval(t *testing.T, tk *testkernel.TestKernel, spaceID, spaceSlug, connectorSlug, operation string) approvals.ApprovalRequest {
	t.Helper()
	ctx := context.Background()
	uname := "p0-approver-" + uuid.NewString()[:8]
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
	decided, err := tk.Approvals.Decide(ctx, req.ID, reviewer.User.ID, approvals.DecisionApproved, "approved for p0 test")
	if err != nil {
		t.Fatalf("Approvals.Decide: %v", err)
	}
	return decided
}

func TestComputeRecordChecksumRaw_MatchesLegacyAndScannerEdgeCases(t *testing.T) {
	data := map[string]any{
		"amount":   12345.67,
		"customer": "Nordic Solar GmbH",
		"region":   "EU",
	}
	canonical, err := json.Marshal(data)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}

	if got, want := ComputeRecordChecksumRaw(canonical, false), ComputeRecordChecksum(data, false); got != want {
		t.Fatalf("active checksum mismatch: got %q want %q", got, want)
	}
	if got, want := ComputeRecordChecksumRaw(canonical, true), ComputeRecordChecksum(data, true); got != want {
		t.Fatalf("deleted checksum mismatch: got %q want %q", got, want)
	}
	if ComputeRecordChecksumRaw(canonical, false) == ComputeRecordChecksumRaw(canonical, true) {
		t.Fatalf("active and deleted checksums must differ")
	}
	if got, want := ComputeRecordChecksumRaw([]byte("  "+string(canonical)+"\n"), false), ComputeRecordChecksum(data, false); got != want {
		t.Fatalf("whitespace-padded raw checksum mismatch: got %q want %q", got, want)
	}

	// Complex nested JSON object with escaped quotes, nested objects/arrays, unicode, numbers, and null.
	complexJSON := []byte(`{
		"nested": {"id": "WRONG-NESTED-ID", "arr": [1, {"updated_at": "1999-01-01"}, "a\"b\\c"]},
		"title": "Quote \"here\" and slash \\",
		"id": 9007199254740991,
		"updated\u005fat": "2026-04-05T10:20:30Z",
		"deleted": true,
		"empty": null
	}`)
	if got := extractTopLevelJSONString(complexJSON, "id"); got != "9007199254740991" {
		t.Fatalf("extractTopLevelJSONString(id) = %q, want 9007199254740991", got)
	}
	if got := extractTopLevelJSONString(complexJSON, "updated_at"); got != "2026-04-05T10:20:30Z" {
		t.Fatalf("extractTopLevelJSONString(updated_at with unicode escape) = %q, want 2026-04-05T10:20:30Z", got)
	}
	if got := extractTopLevelJSONString(complexJSON, "title"); got != `Quote "here" and slash \` {
		t.Fatalf("extractTopLevelJSONString(title) = %q", got)
	}
	if got := extractTopLevelJSONString(complexJSON, "empty"); got != "" {
		t.Fatalf("extractTopLevelJSONString(null) = %q, want empty", got)
	}
}

type scriptedSessionDriver struct {
	mu         sync.Mutex
	openCalls  int
	batchCalls int
	closeCalls int
	batches    [][]*extsdk.ProjectedRecord
	runIdx     int
}

func (d *scriptedSessionDriver) Kind() extsdk.ConnectorDriverKind { return extsdk.ConnectorDriverMockERP }

func (d *scriptedSessionDriver) SyncBatch(context.Context, *ConnectorSource, map[string]string, extsdk.Principal, extsdk.SyncBatchRequest) (*extsdk.SyncBatchResponse, error) {
	return nil, fmt.Errorf("expected OpenSyncSession to be used instead of per-batch SyncBatch")
}

func (d *scriptedSessionDriver) Writeback(context.Context, *ConnectorSource, map[string]string, extsdk.Principal, extsdk.WritebackRequest) (*extsdk.WritebackResponse, error) {
	return nil, ErrWritebackUnsupported
}

func (d *scriptedSessionDriver) OpenSyncSession(_ context.Context, _ *ConnectorSource, _ map[string]string, _ extsdk.Principal) (SyncSession, error) {
	d.mu.Lock()
	d.openCalls++
	d.mu.Unlock()
	return &scriptedSyncSession{drv: d}, nil
}

type scriptedSyncSession struct {
	drv      *scriptedSessionDriver
	batchIdx int
}

func (s *scriptedSyncSession) SyncBatch(_ context.Context, _ extsdk.SyncBatchRequest) (*extsdk.SyncBatchResponse, error) {
	s.drv.mu.Lock()
	s.drv.batchCalls++
	idx := s.batchIdx
	s.batchIdx++
	var recs []extsdk.ProjectedRecord
	hasMore := false
	if idx < len(s.drv.batches) {
		for _, r := range s.drv.batches[idx] {
			recs = append(recs, *r)
		}
		hasMore = idx+1 < len(s.drv.batches)
	}
	s.drv.mu.Unlock()
	return &extsdk.SyncBatchResponse{
		Records: recs,
		HasMore: hasMore,
		Stats:   &extsdk.SyncBatchStats{Fetched: len(recs)},
	}, nil
}

func (s *scriptedSyncSession) Close(_ context.Context) error {
	s.drv.mu.Lock()
	s.drv.closeCalls++
	s.drv.mu.Unlock()
	return nil
}

func TestUpsertProjectedBatch_UNNEST_ChangeSuppression_Dedup_AndResurrection_PG17(t *testing.T) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)
	if err := Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	sp := tk.CreateSpace(t, "unnest-"+uuid.NewString()[:6], "UNNEST Space")
	svc := NewService(ServiceConfig{Pool: tk.Pool, DirectPool: tk.Pool, Vault: tk.Vault})

	now := time.Now().UTC().Truncate(time.Microsecond)
	makeRawRec := func(pk, cur, status string, deleted bool) *extsdk.ProjectedRecord {
		raw := json.RawMessage(fmt.Sprintf(`{"id":%q,"updated_at":%q,"status":%q}`, pk, cur, status))
		return &extsdk.ProjectedRecord{
			SourcePK: pk,
			RawJSON:  raw,
			Deleted:  deleted,
			Lineage: extsdk.RecordLineage{
				SourceSystem:   "mock_erp:unnest-erp",
				SourceTable:    "orders",
				SourcePK:       pk,
				SyncedAt:       now,
				SourceChecksum: ComputeRecordChecksumRaw(raw, deleted),
			},
		}
	}

	// Build 100 unique records (90 active, 10 deleted) split across 2 batches,
	// plus an in-batch duplicate PK ("PK-0001") to prove last-write-wins dedup avoids PG 21000.
	batch1 := make([]*extsdk.ProjectedRecord, 0, 51)
	batch1 = append(batch1, makeRawRec("PK-0001", "2026-01-01T00:00:00Z", "stale-first", false))
	for i := 0; i < 50; i++ {
		pk := fmt.Sprintf("PK-%04d", i)
		batch1 = append(batch1, makeRawRec(pk, fmt.Sprintf("2026-01-01T00:00:%02dZ", i), "open", i%10 == 0))
	}
	batch2 := make([]*extsdk.ProjectedRecord, 0, 50)
	for i := 50; i < 100; i++ {
		pk := fmt.Sprintf("PK-%04d", i)
		batch2 = append(batch2, makeRawRec(pk, fmt.Sprintf("2026-01-01T00:01:%02dZ", i-50), "open", i%10 == 0))
	}

	drv := &scriptedSessionDriver{batches: [][]*extsdk.ProjectedRecord{batch1, batch2}}
	svc.RegisterDriver(drv)

	src, err := svc.CreateSource(ctx, CreateSourceInput{
		OrgID:        tk.Org.ID,
		SpaceID:      sp.ID,
		Slug:         "unnest-erp",
		Name:         "UNNEST ERP",
		Driver:       extsdk.ConnectorDriverMockERP,
		SourceTable:  "orders",
		SyncMode:     extsdk.SyncModeFullRefresh,
		CursorColumn: "updated_at",
	})
	if err != nil {
		t.Fatalf("CreateSource: %v", err)
	}

	// Run 1: Cold insert of 100 unique rows (90 active, 10 deleted) across 2 batches using 1 session.
	run1, err := svc.TriggerSync(ctx, TriggerSyncInput{
		OrgID: tk.Org.ID, SpaceID: sp.ID, ConnectorID: src.ID,
	})
	if err != nil {
		t.Fatalf("TriggerSync run1: %v", err)
	}
	if run1.RowsFetched != 101 || run1.RowsUpserted != 90 || run1.RowsDeleted != 10 {
		t.Fatalf("run1 unexpected counts: fetched=%d upserted=%d deleted=%d", run1.RowsFetched, run1.RowsUpserted, run1.RowsDeleted)
	}
	if drv.openCalls != 1 || drv.batchCalls != 2 || drv.closeCalls != 1 {
		t.Fatalf("expected 1 session for 2 batches, got open=%d batch=%d close=%d", drv.openCalls, drv.batchCalls, drv.closeCalls)
	}

	// Verify RawJSON last-write-wins & cursor_value extraction without rec.Data.
	p1, err := svc.GetProjection(ctx, tk.Org.ID, sp.ID, "unnest-erp", "orders", "PK-0001")
	if err != nil {
		t.Fatalf("GetProjection PK-0001: %v", err)
	}
	if p1.Payload["status"] != "open" || p1.CursorValue != "2026-01-01T00:00:01Z" {
		t.Fatalf("unexpected PK-0001 after RawJSON dedup: payload=%v cursor=%q", p1.Payload, p1.CursorValue)
	}

	// Capture updated_at & deleted_at before no-op re-sync.
	var beforeActiveUpdated, beforeDeletedAt time.Time
	if err := tk.Pool.QueryRow(ctx,
		`SELECT updated_at FROM connector_projections WHERE connector_id = $1::uuid AND source_pk = 'PK-0001'`, src.ID,
	).Scan(&beforeActiveUpdated); err != nil {
		t.Fatalf("read beforeActiveUpdated: %v", err)
	}
	if err := tk.Pool.QueryRow(ctx,
		`SELECT deleted_at FROM connector_projections WHERE connector_id = $1::uuid AND source_pk = 'PK-0000'`, src.ID,
	).Scan(&beforeDeletedAt); err != nil {
		t.Fatalf("read beforeDeletedAt: %v", err)
	}

	// Run 2: 100% No-Op Re-Sync (with newer synced_at timestamps!) -> IS DISTINCT FROM MUST suppress ALL 100 rows!
	time.Sleep(5 * time.Millisecond)
	later := time.Now().UTC()
	for _, b := range drv.batches {
		for _, r := range b {
			r.Lineage.SyncedAt = later
		}
	}
	run2, err := svc.TriggerSync(ctx, TriggerSyncInput{
		OrgID: tk.Org.ID, SpaceID: sp.ID, ConnectorID: src.ID,
	})
	if err != nil {
		t.Fatalf("TriggerSync run2 (no-op): %v", err)
	}
	if run2.RowsFetched != 101 || run2.RowsUpserted != 0 || run2.RowsDeleted != 0 {
		t.Fatalf("expected 0 upserted and 0 deleted on 100%% no-op re-sync, got %+v", run2)
	}

	var afterActiveUpdated, afterDeletedAt time.Time
	_ = tk.Pool.QueryRow(ctx, `SELECT updated_at FROM connector_projections WHERE connector_id = $1::uuid AND source_pk = 'PK-0001'`, src.ID).Scan(&afterActiveUpdated)
	_ = tk.Pool.QueryRow(ctx, `SELECT deleted_at FROM connector_projections WHERE connector_id = $1::uuid AND source_pk = 'PK-0000'`, src.ID).Scan(&afterDeletedAt)
	if !afterActiveUpdated.Equal(beforeActiveUpdated) || !afterDeletedAt.Equal(beforeDeletedAt) {
		t.Fatalf("no-op re-sync mutated unchanged rows: active %v->%v deleted %v->%v", beforeActiveUpdated, afterActiveUpdated, beforeDeletedAt, afterDeletedAt)
	}

	// Run 3: 5 modified active + 2 newly deleted + 2 resurrected (deleted -> active) = 7 upserted, 2 deleted!
	deltaBatch := []*extsdk.ProjectedRecord{
		makeRawRec("PK-0001", "2026-02-01T00:00:01Z", "closed", false), // modified
		makeRawRec("PK-0002", "2026-02-01T00:00:02Z", "closed", false), // modified
		makeRawRec("PK-0003", "2026-02-01T00:00:03Z", "closed", false), // modified
		makeRawRec("PK-0004", "2026-02-01T00:00:04Z", "closed", false), // modified
		makeRawRec("PK-0005", "2026-02-01T00:00:05Z", "closed", false), // modified
		makeRawRec("PK-0006", "2026-02-01T00:00:06Z", "open", true),    // active -> deleted
		makeRawRec("PK-0007", "2026-02-01T00:00:07Z", "open", true),    // active -> deleted
		makeRawRec("PK-0000", "2026-02-01T00:00:08Z", "open", false),   // deleted -> active (resurrected!)
		makeRawRec("PK-0010", "2026-02-01T00:00:09Z", "open", false),   // deleted -> active (resurrected!)
		makeRawRec("PK-0008", "2026-01-01T00:00:08Z", "open", false),   // unchanged (must be suppressed!)
	}
	drv.batches = [][]*extsdk.ProjectedRecord{deltaBatch}

	run3, err := svc.TriggerSync(ctx, TriggerSyncInput{
		OrgID: tk.Org.ID, SpaceID: sp.ID, ConnectorID: src.ID,
	})
	if err != nil {
		t.Fatalf("TriggerSync run3 (delta): %v", err)
	}
	if run3.RowsFetched != 10 || run3.RowsUpserted != 7 || run3.RowsDeleted != 2 {
		t.Fatalf("run3 delta mismatch: want fetched=10 upserted=7 deleted=2, got %+v", run3)
	}
	resurrected, err := svc.GetProjection(ctx, tk.Org.ID, sp.ID, "unnest-erp", "orders", "PK-0000")
	if err != nil || resurrected.DeletedAt != nil {
		t.Fatalf("expected PK-0000 resurrected active, got %+v err=%v", resurrected, err)
	}
}

func TestPostgresDriver_TypedKeysetCursor_IndexScan_AndSessionReuse_PG17(t *testing.T) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)
	if err := Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	sp := tk.CreateSpace(t, "pg-typed-"+uuid.NewString()[:6], "PG Typed Keyset")
	svc := NewService(ServiceConfig{
		Pool:         tk.Pool,
		DirectPool:   tk.Pool,
		Vault:        tk.Vault,
		NetsecPolicy: netsec.Policy{AllowLoopback: true},
	})

	// Seed an upstream PG table with BIGINT PK + TIMESTAMPTZ cursor + composite B-Tree index,
	// including tied timestamps across batch boundaries and numeric IDs (2 vs 10).
	if _, err := tk.Pool.Exec(ctx, `
		CREATE TABLE ext_typed_orders (
			id BIGINT PRIMARY KEY,
			region TEXT NOT NULL,
			amount NUMERIC(12,2) NOT NULL,
			updated_at TIMESTAMPTZ NOT NULL,
			deleted_at TIMESTAMPTZ
		);
		CREATE INDEX idx_ext_typed_orders_cur ON ext_typed_orders (updated_at, id);
		INSERT INTO ext_typed_orders (id, region, amount, updated_at, deleted_at)
		SELECT
			g,
			CASE WHEN g % 2 = 0 THEN 'APAC' ELSE 'EU' END,
			(g * 10.5)::numeric(12,2),
			-- Group 5 rows per identical timestamp to test tied keyset cursors across batch boundaries!
			TIMESTAMPTZ '2026-01-01 00:00:00+00' + ((g / 5) * INTERVAL '1 second'),
			CASE WHEN g % 50 = 0 THEN TIMESTAMPTZ '2026-02-01 00:00:00+00' ELSE NULL END
		FROM generate_series(1, 300) AS g;
		ANALYZE ext_typed_orders;
	`); err != nil {
		t.Fatalf("seed ext_typed_orders: %v", err)
	}

	// Verify column introspection & native typed query generation + EXPLAIN Index Scan!
	tx, err := tk.Pool.Begin(ctx)
	if err != nil {
		t.Fatalf("begin: %v", err)
	}
	cache := make(map[string]pgColumnTypeMeta)
	tableIdent, _ := sanitizePGTableIdent("ext_typed_orders")
	colTypes := introspectPGColumnTypes(ctx, tx, "", tableIdent, []string{"id", "updated_at"}, cache)
	if !colTypes["id"].supported || colTypes["id"].sqlType != "int8" {
		t.Fatalf("expected id=int8, got %+v", colTypes["id"])
	}
	if !colTypes["updated_at"].supported || colTypes["updated_at"].sqlType != "timestamptz" {
		t.Fatalf("expected updated_at=timestamptz, got %+v", colTypes["updated_at"])
	}

	reqWithCursor := extsdk.SyncBatchRequest{
		SourceTable: "ext_typed_orders",
		SyncMode:    extsdk.SyncModeIncrementalCursor,
		Cursor: &extsdk.SyncCursor{
			Column:      "updated_at",
			Value:       "2026-01-01 00:00:30+00",
			OpaqueToken: "150",
		},
		BatchSize: 50,
	}
	typedSQL, typedArgs, usedTyped := buildPGSyncQuery(tableIdent, "id", "updated_at", "deleted_at", colTypes, reqWithCursor, 50)
	if !usedTyped {
		t.Fatalf("expected typed keyset query, got legacy fallback: %s", typedSQL)
	}
	if !strings.Contains(typedSQL, `> ($1::timestamptz, $2::int8)`) || !strings.Contains(typedSQL, `ORDER BY t."updated_at" ASC, t."id" ASC`) {
		t.Fatalf("unexpected typed SQL: %s", typedSQL)
	}

	// Confirm PG17 plans an Index Scan (NOT Seq Scan) on idx_ext_typed_orders_cur!
	_, _ = tx.Exec(ctx, `SET LOCAL enable_seqscan = off`)
	var planJSON string
	if err := tx.QueryRow(ctx, "EXPLAIN (FORMAT JSON) "+typedSQL, typedArgs...).Scan(&planJSON); err != nil {
		t.Fatalf("EXPLAIN typed query: %v", err)
	}
	if !strings.Contains(planJSON, "idx_ext_typed_orders_cur") || !strings.Contains(planJSON, "Index Scan") {
		t.Fatalf("expected Index Scan on idx_ext_typed_orders_cur, got plan:\n%s", planJSON)
	}
	_ = tx.Rollback(ctx)

	// Verify safe fallback to legacy ::text comparison when cursor value is incompatible with int8/timestamptz.
	badCursorReq := reqWithCursor
	badCursorReq.Cursor = &extsdk.SyncCursor{Column: "updated_at", Value: "not-a-timestamp", OpaqueToken: "abc"}
	fallbackSQL, _, usedTypedBad := buildPGSyncQuery(tableIdent, "id", "updated_at", "deleted_at", colTypes, badCursorReq, 50)
	if usedTypedBad || !strings.Contains(fallbackSQL, `::text`) {
		t.Fatalf("expected safe ::text fallback for incompatible cursor value, got usedTyped=%v sql=%s", usedTypedBad, fallbackSQL)
	}

	// End-to-end multi-batch TriggerSync (batch_size=37 so batches split right in the middle of tied timestamps!).
	src, err := svc.CreateSource(ctx, CreateSourceInput{
		OrgID:        tk.Org.ID,
		SpaceID:      sp.ID,
		Slug:         "pg-typed-erp",
		Name:         "Typed PG ERP",
		Driver:       extsdk.ConnectorDriverPostgres,
		SourceTable:  "ext_typed_orders",
		SyncMode:     extsdk.SyncModeIncrementalCursor,
		CursorColumn: "updated_at",
		Config: map[string]any{
			"pk_column":      "id",
			"deleted_column": "deleted_at",
		},
		Secrets: map[string]string{"dsn": tk.DSN},
	})
	if err != nil {
		t.Fatalf("CreateSource: %v", err)
	}

	run1, err := svc.TriggerSync(ctx, TriggerSyncInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		SpaceSlug:   sp.Slug,
		ConnectorID: src.ID,
		BatchSize:   37,
	})
	if err != nil {
		t.Fatalf("TriggerSync typed pg run1: %v", err)
	}
	// 300 rows total: 6 rows divisible by 50 are soft-deleted, 294 active.
	if run1.RowsFetched != 300 || run1.RowsUpserted != 294 || run1.RowsDeleted != 6 {
		t.Fatalf("expected 300 fetched (294 upserted, 6 deleted), got %+v", run1)
	}
	if run1.CursorAfter == nil || run1.CursorAfter.OpaqueToken != "300" {
		t.Fatalf("expected final cursor OpaqueToken='300', got %+v", run1.CursorAfter)
	}

	// Incremental run 2 with 0 changes -> 0 rows fetched.
	run2, err := svc.TriggerSync(ctx, TriggerSyncInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		SpaceSlug:   sp.Slug,
		ConnectorID: src.ID,
		BatchSize:   37,
	})
	if err != nil || run2.RowsFetched != 0 || run2.RowsUpserted != 0 {
		t.Fatalf("expected 0 rows on incremental no-op run2, got %+v err=%v", run2, err)
	}

	// Add 2 new rows (including ID 301 with same timestamp as 300!) -> both must be picked up!
	if _, err := tk.Pool.Exec(ctx, `
		INSERT INTO ext_typed_orders (id, region, amount, updated_at) VALUES
			(301, 'NA', 999.00, (SELECT updated_at FROM ext_typed_orders WHERE id = 300)),
			(302, 'NA', 1000.00, (SELECT updated_at FROM ext_typed_orders WHERE id = 300) + INTERVAL '1 second');
	`); err != nil {
		t.Fatalf("insert delta rows: %v", err)
	}
	run3, err := svc.TriggerSync(ctx, TriggerSyncInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		SpaceSlug:   sp.Slug,
		ConnectorID: src.ID,
		BatchSize:   1,
	})
	if err != nil || run3.RowsFetched != 2 || run3.RowsUpserted != 2 {
		t.Fatalf("expected 2 delta rows including tied timestamp row 301, got %+v err=%v", run3, err)
	}

	// Regression test (SQLSTATE 25P02): a real PostgreSQL error during catalog introspection
	// MUST NOT abort the read-only sync transaction; it must fall back cleanly to ::text!
	failingIntrospectDrv := NewPostgresDriver(netsec.Policy{AllowLoopback: true})
	failingIntrospectDrv.introspectQueryOverride = "SELECT 1/0 WHERE $1 = $1 AND $2 = $2"
	session, err := failingIntrospectDrv.OpenSyncSession(ctx, src, map[string]string{"dsn": tk.DSN}, extsdk.Principal{})
	if err != nil {
		t.Fatalf("OpenSyncSession failingIntrospectDrv: %v", err)
	}
	defer func() { _ = session.Close(ctx) }()
	fallbackResp, err := session.SyncBatch(ctx, extsdk.SyncBatchRequest{
		ConnectorID: src.ID,
		SpaceSlug:   sp.Slug,
		SourceTable: "ext_typed_orders",
		SyncMode:    extsdk.SyncModeIncrementalCursor,
		BatchSize:   10,
	})
	if err != nil {
		t.Fatalf("expected clean ::text fallback on catalog introspection PG error (no 25P02), got error: %v", err)
	}
	if len(fallbackResp.Records) != 10 || !fallbackResp.HasMore {
		t.Fatalf("expected 10 fallback rows with HasMore=true, got len=%d hasMore=%v", len(fallbackResp.Records), fallbackResp.HasMore)
	}
}

func TestRestAPIDriver_SessionKeepAliveReuse_AndRawJSON_PG17(t *testing.T) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)
	if err := Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	sp := tk.CreateSpace(t, "rest-ka-"+uuid.NewString()[:6], "REST KeepAlive")

	var (
		mu          sync.Mutex
		remoteAddrs = make(map[string]int)
		pageCalls   atomic.Int32
	)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		remoteAddrs[r.RemoteAddr]++
		mu.Unlock()
		p := pageCalls.Add(1)
		w.Header().Set("Content-Type", "application/json")
		hasMore := p < 4
		nextCur := fmt.Sprintf("page-%d", p+1)
		if !hasMore {
			nextCur = fmt.Sprintf("2026-03-0%dT00:00:00Z", p)
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"items": []map[string]any{
				{
					"id":         fmt.Sprintf("REST-%d", p),
					"updated_at": fmt.Sprintf("2026-03-0%dT00:00:00Z", p),
					"nested":     map[string]any{"tag": "v1", "scores": []int{1, 2, 3}},
					"deleted":    p == 4,
				},
			},
			"next_cursor": nextCur,
			"has_more":    hasMore,
		})
	}))
	defer upstream.Close()

	svc := NewService(ServiceConfig{
		Pool:         tk.Pool,
		DirectPool:   tk.Pool,
		Vault:        tk.Vault,
		NetsecPolicy: netsec.Policy{AllowLoopback: true},
	})
	src, err := svc.CreateSource(ctx, CreateSourceInput{
		OrgID:         tk.Org.ID,
		SpaceID:       sp.ID,
		Slug:          "rest-ka-erp",
		Name:          "REST KeepAlive ERP",
		Driver:        extsdk.ConnectorDriverRestAPI,
		SourceTable:   "invoices",
		SyncMode:      extsdk.SyncModeIncrementalCursor,
		CursorColumn:  "updated_at",
		EgressDomains: []string{"127.0.0.1"},
		Config:        map[string]any{"endpoint": upstream.URL + "/invoices"},
	})
	if err != nil {
		t.Fatalf("CreateSource: %v", err)
	}

	run, err := svc.TriggerSync(ctx, TriggerSyncInput{
		OrgID: tk.Org.ID, SpaceID: sp.ID, ConnectorID: src.ID, BatchSize: 1,
	})
	if err != nil {
		t.Fatalf("TriggerSync rest keepalive: %v", err)
	}
	if run.RowsFetched != 4 || run.RowsUpserted != 3 || run.RowsDeleted != 1 {
		t.Fatalf("expected 4 fetched (3 active, 1 deleted), got %+v", run)
	}
	mu.Lock()
	uniqueConns := len(remoteAddrs)
	mu.Unlock()
	if uniqueConns != 1 {
		t.Fatalf("expected 1 reused HTTP keep-alive TCP connection across 4 batches, got %d (%v)", uniqueConns, remoteAddrs)
	}
}

func TestWriteback_NotifyEventDrivenWake_AndPartialIndexMigration_PG17(t *testing.T) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)
	if err := Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("Migrate: %v", err)
	}

	// 1. Verify additive migration 0003_writeback_dispatched_idx.sql is embedded & applied.
	migs := EmbeddedMigrations()
	found0003 := false
	for _, m := range migs {
		if m == "0003_writeback_dispatched_idx.sql" {
			found0003 = true
		}
	}
	if !found0003 {
		t.Fatalf("expected 0003_writeback_dispatched_idx.sql in EmbeddedMigrations(), got %v", migs)
	}
	var idxDef string
	if err := tk.Pool.QueryRow(ctx, `
		SELECT indexdef FROM pg_indexes
		WHERE tablename = 'connector_writeback_outbox' AND indexname = 'idx_connector_writeback_dispatched_stale'
	`).Scan(&idxDef); err != nil {
		t.Fatalf("expected partial index idx_connector_writeback_dispatched_stale: %v", err)
	}
	if !strings.Contains(idxDef, "dispatched") || !strings.Contains(idxDef, "updated_at") {
		t.Fatalf("unexpected partial index definition: %s", idxDef)
	}

	// 2. Start event-driven writeback worker with a LONG 30s fallback polling interval.
	sp := tk.CreateSpace(t, "wb-notify-"+uuid.NewString()[:6], "Writeback Notify")
	svc := NewService(ServiceConfig{
		Pool:          tk.Pool,
		DirectPool:    tk.Pool,
		Vault:         tk.Vault,
		EventBus:      tk.EventBus,
		Approvals:     tk.Approvals,
		EnableMockERP: true,
	})
	src, err := svc.CreateSource(ctx, CreateSourceInput{
		OrgID:               tk.Org.ID,
		SpaceID:             sp.ID,
		Slug:                "notify-erp",
		Name:                "Notify ERP",
		Driver:              extsdk.ConnectorDriverMockERP,
		SourceTable:         "orders",
		SupportsWriteback:   true,
		WritebackOperations: []string{"approve_order"},
	})
	if err != nil {
		t.Fatalf("CreateSource: %v", err)
	}

	workerCtx, cancelWorker := context.WithCancel(ctx)
	readyCh := make(chan struct{})
	doneCh := make(chan struct{})
	go func() {
		defer close(doneCh)
		svc.runWritebackWorkerWithReady(workerCtx, 30*time.Second, 20, func() {
			close(readyCh)
		})
	}()

	select {
	case <-readyCh:
	case <-time.After(5 * time.Second):
		cancelWorker()
		t.Fatalf("timed out waiting for LISTEN %s readiness", WritebackNotifyChannel)
	}

	app := createTestApproval(t, tk, sp.ID, sp.Slug, src.Slug, "approve_order")
	start := time.Now()
	wb, err := svc.EnqueueWriteback(ctx, extsdk.WritebackEnqueueInput{
		OrgID:          tk.Org.ID,
		SpaceID:        sp.ID,
		ConnectorID:    src.ID,
		IdempotencyKey: "notify-wb-001",
		Operation:      "approve_order",
		ApprovalID:     app.ID,
		ActorID:        tk.Owner.User.ID,
		Payload:        map[string]any{"order_no": "SO-9001"},
	})
	if err != nil {
		cancelWorker()
		t.Fatalf("EnqueueWriteback: %v", err)
	}

	// Must dispatch via PG NOTIFY well below the 30s fallback poll interval!
	deadline := time.Now().Add(2 * time.Second)
	dispatched := false
	for time.Now().Before(deadline) {
		got, gErr := svc.GetWriteback(ctx, tk.Org.ID, wb.ID)
		if gErr == nil && got.Status == OutboxStatusSucceeded {
			dispatched = true
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	elapsed := time.Since(start)
	cancelWorker()
	<-doneCh

	if !dispatched {
		t.Fatalf("writeback was NOT dispatched promptly via LISTEN/NOTIFY (waited %v)", elapsed)
	}
	t.Logf("event-driven writeback NOTIFY -> succeeded in %v (fallback poll=30s)", elapsed)

	// Verify UNLISTEN * cleanup left 0 lingering channels on pooled connections.
	var listeningCount int
	if err := tk.Pool.QueryRow(ctx, `SELECT count(*) FROM pg_listening_channels()`).Scan(&listeningCount); err != nil {
		t.Fatalf("check pg_listening_channels: %v", err)
	}
	if listeningCount != 0 {
		t.Fatalf("expected 0 lingering LISTEN channels after worker stop, got %d", listeningCount)
	}
}

func TestPlugin_EventDrivenWriteback_LIFOShutdown_PG17(t *testing.T) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)
	sp := tk.CreateSpace(t, "plug-wb-"+uuid.NewString()[:6], "Plugin Writeback LIFO")

	plugin := NewPlugin(PluginConfig{
		DisableSchedulers: false,
		SyncInterval:      60 * time.Second,
		WritebackInterval: 30 * time.Second,
		ServiceConfig: ServiceConfig{
			Pool:          tk.Pool,
			DirectPool:    tk.Pool,
			Vault:         tk.Vault,
			EventBus:      tk.EventBus,
			Approvals:     tk.Approvals,
			EnableMockERP: true,
		},
	})
	tk.MountPlugin(t, plugin)

	src, err := plugin.Service().CreateSource(ctx, CreateSourceInput{
		OrgID:               tk.Org.ID,
		SpaceID:             sp.ID,
		Slug:                "plug-notify-erp",
		Name:                "Plugin Notify ERP",
		Driver:              extsdk.ConnectorDriverMockERP,
		SourceTable:         "orders",
		SupportsWriteback:   true,
		WritebackOperations: []string{"sync_status"},
	})
	if err != nil {
		t.Fatalf("CreateSource: %v", err)
	}

	// Allow brief moment for background LISTEN to attach, then enqueue writeback.
	time.Sleep(50 * time.Millisecond)
	app := createTestApproval(t, tk, sp.ID, sp.Slug, src.Slug, "sync_status")
	wb, err := plugin.Service().EnqueueWriteback(ctx, extsdk.WritebackEnqueueInput{
		OrgID:          tk.Org.ID,
		SpaceID:        sp.ID,
		ConnectorID:    src.ID,
		IdempotencyKey: "plug-wb-1",
		Operation:      "sync_status",
		ApprovalID:     app.ID,
		ActorID:        tk.Owner.User.ID,
	})
	if err != nil {
		t.Fatalf("EnqueueWriteback: %v", err)
	}

	deadline := time.Now().Add(2 * time.Second)
	ok := false
	for time.Now().Before(deadline) {
		got, gErr := plugin.Service().GetWriteback(ctx, tk.Org.ID, wb.ID)
		if gErr == nil && got.Status == OutboxStatusSucceeded {
			ok = true
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if !ok {
		t.Fatalf("plugin event-driven writeback did not succeed promptly")
	}

	// Unmount must cleanly cancel worker goroutine & UNLISTEN with zero LIFO residue.
	tk.UnmountPlugin(t, ModuleSlug)
	tk.AssertLIFOCleanup(t, ModuleSlug)
}

func TestQueryProjections_SkipTotal_AndKeysetPagination_PG17(t *testing.T) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)
	if err := Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	sp := tk.CreateSpace(t, "keyset-"+uuid.NewString()[:6], "Keyset Space")
	svc := NewService(ServiceConfig{Pool: tk.Pool, DirectPool: tk.Pool, Vault: tk.Vault})

	now := time.Now().UTC()
	recs := make([]*extsdk.ProjectedRecord, 0, 15)
	for i := 1; i <= 15; i++ {
		pk := fmt.Sprintf("PK-%03d", i)
		raw := json.RawMessage(fmt.Sprintf(`{"id":%q,"seq":%d}`, pk, i))
		recs = append(recs, &extsdk.ProjectedRecord{
			SourcePK: pk,
			RawJSON:  raw,
			Lineage: extsdk.RecordLineage{
				SourceSystem: "mock_erp:ks-erp",
				SourceTable:  "items",
				SourcePK:     pk,
				SyncedAt:     now.Add(time.Duration(15-i) * time.Second), // deliberately reverse synced_at order!
			},
		})
	}
	svc.RegisterDriver(&scriptedSessionDriver{batches: [][]*extsdk.ProjectedRecord{recs}})

	src, err := svc.CreateSource(ctx, CreateSourceInput{
		OrgID: tk.Org.ID, SpaceID: sp.ID, Slug: "ks-erp", Name: "Keyset ERP",
		Driver: extsdk.ConnectorDriverMockERP, SourceTable: "items",
		SyncMode: extsdk.SyncModeFullRefresh,
	})
	if err != nil {
		t.Fatalf("CreateSource: %v", err)
	}
	if _, err := svc.TriggerSync(ctx, TriggerSyncInput{OrgID: tk.Org.ID, SpaceID: sp.ID, ConnectorID: src.ID}); err != nil {
		t.Fatalf("TriggerSync: %v", err)
	}

	// 1. Traverse all 15 rows via keyset pagination (Limit=4, SkipTotal=true) with zero skips/duplicates.
	var collected []string
	afterPK := ""
	for page := 0; page < 10; page++ {
		filter := extsdk.ProjectionQueryFilter{
			OrgID:         tk.Org.ID,
			SpaceID:       sp.ID,
			ConnectorSlug: "ks-erp",
			SourceTable:   "items",
			AfterSourcePK: afterPK,
			SkipTotal:     true,
			Limit:         4,
		}
		if page == 0 {
			filter.Sorts = []extsdk.ProjectionSort{{Property: "source_pk"}}
		}
		rows, total, err := svc.QueryProjections(ctx, filter)
		if err != nil {
			t.Fatalf("keyset page %d: %v", page, err)
		}
		if total != -1 {
			t.Fatalf("expected total=-1 when SkipTotal=true, got %d", total)
		}
		if len(rows) == 0 {
			break
		}
		for _, r := range rows {
			collected = append(collected, r.SourcePK)
		}
		afterPK = rows[len(rows)-1].SourcePK
	}
	if len(collected) != 15 {
		t.Fatalf("expected 15 keyset rows, got %d (%v)", len(collected), collected)
	}
	for i, pk := range collected {
		want := fmt.Sprintf("PK-%03d", i+1)
		if pk != want {
			t.Fatalf("keyset order[%d] = %q, want %q", i, pk, want)
		}
	}

	// 2. Backward compatibility: SkipTotal=false single page returns exact total=15 (via 1-RTT probe).
	allRows, exactTotal, err := svc.QueryProjections(ctx, extsdk.ProjectionQueryFilter{
		OrgID: tk.Org.ID, SpaceID: sp.ID, ConnectorSlug: "ks-erp", Limit: 50,
	})
	if err != nil || exactTotal != 15 || len(allRows) != 15 {
		t.Fatalf("single-page QueryProjections: total=%d len=%d err=%v", exactTotal, len(allRows), err)
	}

	// 3. Backward compatibility: SkipTotal=false multi-page with Offset returns exact total=15.
	offsetRows, offsetTotal, err := svc.QueryProjections(ctx, extsdk.ProjectionQueryFilter{
		OrgID: tk.Org.ID, SpaceID: sp.ID, ConnectorSlug: "ks-erp", Limit: 5, Offset: 5,
	})
	if err != nil || offsetTotal != 15 || len(offsetRows) != 5 {
		t.Fatalf("offset QueryProjections: total=%d len=%d err=%v", offsetTotal, len(offsetRows), err)
	}
}

func BenchmarkSyncRecordSerde_LegacyVsRawJSON(b *testing.B) {
	const numRows = 5000
	rawRows := make([][]byte, numRows)
	for i := 0; i < numRows; i++ {
		rawRows[i] = []byte(fmt.Sprintf(
			`{"id":"ORD-%06d","customer_code":"CUST-%04d","company_name":"Nordic Solar Industrial GmbH","region":"EU","country":"DE","currency":"EUR","total_amount":128450.50,"discount_pct":0.08,"status":"confirmed","updated_at":"2026-03-15T10:20:30.123456Z","tags":["vip","solar","q1"],"meta":{"warehouse":"SZ-01","incoterm":"CIF","sales_rep":"alice"}}`,
			i, i%500,
		))
	}

	b.Run("Legacy_TripleSerde_5k", func(b *testing.B) {
		b.ReportAllocs()
		for n := 0; n < b.N; n++ {
			for i := 0; i < numRows; i++ {
				var m map[string]any
				if err := json.Unmarshal(rawRows[i], &m); err != nil {
					b.Fatal(err)
				}
				_ = ComputeRecordChecksum(m, false)
				if _, err := json.Marshal(m); err != nil {
					b.Fatal(err)
				}
			}
		}
	})

	b.Run("Optimized_RawJSON_PassThrough_5k", func(b *testing.B) {
		b.ReportAllocs()
		for n := 0; n < b.N; n++ {
			for i := 0; i < numRows; i++ {
				_ = ComputeRecordChecksumRaw(rawRows[i], false)
				_ = extractTopLevelJSONString(rawRows[i], "updated_at")
			}
		}
	})
}

func BenchmarkRESTPayloadParse_RawJSON_1k(b *testing.B) {
	var sb strings.Builder
	sb.WriteString(`{"has_more":true,"next_cursor":"p2","items":[`)
	for i := 0; i < 1000; i++ {
		if i > 0 {
			sb.WriteByte(',')
		}
		fmt.Fprintf(&sb,
			`{"id":"INV-%05d","customer":"Nordic Solar GmbH","region":"APAC","amount":45200.25,"updated_at":"2026-03-15T10:20:30Z","deleted":false,"meta":{"warehouse":"SZ-01","incoterm":"FOB"}}`,
			i,
		)
	}
	sb.WriteString(`]}`)
	body := []byte(sb.String())
	src := &ConnectorSource{Slug: "bench-rest", CursorColumn: "updated_at", Config: map[string]any{}}
	req := extsdk.SyncBatchRequest{SourceTable: "invoices"}

	b.ReportAllocs()
	b.ResetTimer()
	for n := 0; n < b.N; n++ {
		resp, err := parseRESTSyncPayload(body, src, req)
		if err != nil || len(resp.Records) != 1000 {
			b.Fatalf("parseRESTSyncPayload failed: len=%d err=%v", len(resp.Records), err)
		}
	}
}
