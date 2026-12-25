package connectors_test

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/modules/connectors"
	"github.com/fdbase/fdbase/server/internal/testkernel"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

type blockingTestDriver struct {
	kind    extsdk.ConnectorDriverKind
	started chan struct{}
	release chan struct{}
	once    sync.Once
}

func (d *blockingTestDriver) Kind() extsdk.ConnectorDriverKind { return d.kind }

func (d *blockingTestDriver) SyncBatch(
	ctx context.Context,
	src *connectors.ConnectorSource,
	_ map[string]string,
	_ extsdk.Principal,
	req extsdk.SyncBatchRequest,
) (*extsdk.SyncBatchResponse, error) {
	d.once.Do(func() { close(d.started) })
	select {
	case <-d.release:
		now := time.Now().UTC()
		return &extsdk.SyncBatchResponse{
			Records: []extsdk.ProjectedRecord{
				{
					SourcePK: "blk-1",
					Data:     map[string]any{"id": "blk-1", "updated_at": "2026-01-01T00:00:00Z"},
					Lineage: extsdk.RecordLineage{
						SourceSystem: "mock_erp:" + src.Slug,
						SourceTable:  req.SourceTable,
						SourcePK:     "blk-1",
						SyncedAt:     now,
					},
				},
			},
			NextCursor: &extsdk.SyncCursor{Column: "updated_at", Value: "2026-01-01T00:00:00Z", UpdatedAt: now},
			HasMore:    false,
		}, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func (d *blockingTestDriver) Writeback(
	_ context.Context,
	_ *connectors.ConnectorSource,
	_ map[string]string,
	_ extsdk.Principal,
	_ extsdk.WritebackRequest,
) (*extsdk.WritebackResponse, error) {
	return nil, connectors.ErrWritebackUnsupported
}

type largeBatchDriver struct {
	count int
}

func (d *largeBatchDriver) Kind() extsdk.ConnectorDriverKind { return extsdk.ConnectorDriverMockERP }

func (d *largeBatchDriver) SyncBatch(
	_ context.Context,
	src *connectors.ConnectorSource,
	_ map[string]string,
	_ extsdk.Principal,
	req extsdk.SyncBatchRequest,
) (*extsdk.SyncBatchResponse, error) {
	now := time.Now().UTC()
	recs := make([]extsdk.ProjectedRecord, 0, d.count)
	for i := 0; i < d.count; i++ {
		pk := fmt.Sprintf("rec-%04d", i)
		recs = append(recs, extsdk.ProjectedRecord{
			SourcePK: pk,
			Data:     map[string]any{"id": pk, "seq": i, "region": "APAC"},
			Deleted:  i%50 == 0,
			Lineage: extsdk.RecordLineage{
				SourceSystem: "mock_erp:" + src.Slug,
				SourceTable:  req.SourceTable,
				SourcePK:     pk,
				SyncedAt:     now,
			},
		})
	}
	return &extsdk.SyncBatchResponse{
		Records:    recs,
		NextCursor: &extsdk.SyncCursor{Column: "seq", Value: fmt.Sprintf("%d", d.count), UpdatedAt: now},
		HasMore:    false,
	}, nil
}

func (d *largeBatchDriver) Writeback(
	_ context.Context,
	_ *connectors.ConnectorSource,
	_ map[string]string,
	_ extsdk.Principal,
	_ extsdk.WritebackRequest,
) (*extsdk.WritebackResponse, error) {
	return nil, connectors.ErrWritebackUnsupported
}

type spySidecarDispatcher struct {
	mu       sync.Mutex
	lastSlug string
	calls    int
}

func (s *spySidecarDispatcher) SyncConnectorBatch(_ context.Context, slug string, _ extsdk.Principal, req extsdk.SyncBatchRequest) (*extsdk.SyncBatchResponse, error) {
	s.mu.Lock()
	s.lastSlug = slug
	s.calls++
	s.mu.Unlock()
	now := time.Now().UTC()
	return &extsdk.SyncBatchResponse{
		Records: []extsdk.ProjectedRecord{
			{
				SourcePK: "mysql-row-1",
				Data:     map[string]any{"id": "mysql-row-1", "name": "MySQL Sidecar Row"},
				Lineage: extsdk.RecordLineage{
					SourceSystem: "mysql:" + slug,
					SourceTable:  req.SourceTable,
					SourcePK:     "mysql-row-1",
					SyncedAt:     now,
				},
			},
		},
		HasMore: false,
	}, nil
}

func (s *spySidecarDispatcher) ExecuteConnectorWriteback(_ context.Context, _ string, _ extsdk.Principal, _ extsdk.WritebackRequest) (*extsdk.WritebackResponse, error) {
	return &extsdk.WritebackResponse{Status: extsdk.WritebackStatusSucceeded}, nil
}

func TestTriggerSync_ConcurrentMutexAndDBCAS_PreventsCursorOverwrite(t *testing.T) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)
	if err := connectors.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("connectors.Migrate: %v", err)
	}
	sp := tk.CreateSpace(t, "sync-cas-"+uuid.NewString()[:6], "Sync CAS Space")

	svc := connectors.NewService(connectors.ServiceConfig{
		Pool:       tk.Pool,
		DirectPool: tk.Pool,
		Vault:      tk.Vault,
	})
	drv := &blockingTestDriver{
		kind:    extsdk.ConnectorDriverMockERP,
		started: make(chan struct{}),
		release: make(chan struct{}),
	}
	svc.RegisterDriver(drv)

	src, err := svc.CreateSource(ctx, connectors.CreateSourceInput{
		OrgID:        tk.Org.ID,
		SpaceID:      sp.ID,
		Slug:         "erp-cas",
		Name:         "ERP CAS",
		Driver:       extsdk.ConnectorDriverMockERP,
		SourceTable:  "orders",
		SyncMode:     extsdk.SyncModeIncrementalCursor,
		CursorColumn: "updated_at",
	})
	if err != nil {
		t.Fatalf("CreateSource: %v", err)
	}

	errCh := make(chan error, 1)
	go func() {
		_, syncErr := svc.TriggerSync(ctx, connectors.TriggerSyncInput{
			OrgID:       tk.Org.ID,
			SpaceID:     sp.ID,
			ConnectorID: src.ID,
		})
		errCh <- syncErr
	}()

	<-drv.started

	// 1. Concurrent in-process TriggerSync MUST be rejected immediately with ErrConflict.
	if _, err := svc.TriggerSync(ctx, connectors.TriggerSyncInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		ConnectorID: src.ID,
	}); !errors.Is(err, connectors.ErrConflict) {
		t.Fatalf("expected ErrConflict for concurrent TriggerSync on same source, got %v", err)
	}

	// 2. Simulated second HA replica (fresh Service instance without in-memory lock) MUST be rejected by DB CAS!
	replicaSvc := connectors.NewService(connectors.ServiceConfig{
		Pool:          tk.Pool,
		DirectPool:    tk.Pool,
		Vault:         tk.Vault,
		EnableMockERP: true,
	})
	if _, err := replicaSvc.TriggerSync(ctx, connectors.TriggerSyncInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		ConnectorID: src.ID,
	}); !errors.Is(err, connectors.ErrConflict) {
		t.Fatalf("expected ErrConflict from DB status CAS on second HA replica, got %v", err)
	}

	close(drv.release)
	if syncErr := <-errCh; syncErr != nil {
		t.Fatalf("first TriggerSync failed: %v", syncErr)
	}

	updated, err := svc.GetSource(ctx, tk.Org.ID, src.ID)
	if err != nil || updated.Status != connectors.SourceStatusReady || updated.CursorState == nil || updated.CursorState.Value != "2026-01-01T00:00:00Z" {
		t.Fatalf("expected source ready with advanced cursor, got %+v err=%v", updated, err)
	}
}

func TestFailSyncRun_CanceledContext_ReliablyMarksFailedAndError(t *testing.T) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)
	if err := connectors.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("connectors.Migrate: %v", err)
	}
	sp := tk.CreateSpace(t, "sync-cancel-"+uuid.NewString()[:6], "Sync Cancel Space")

	svc := connectors.NewService(connectors.ServiceConfig{
		Pool:       tk.Pool,
		DirectPool: tk.Pool,
		Vault:      tk.Vault,
	})
	drv := &blockingTestDriver{
		kind:    extsdk.ConnectorDriverMockERP,
		started: make(chan struct{}),
		release: make(chan struct{}),
	}
	svc.RegisterDriver(drv)

	src, err := svc.CreateSource(ctx, connectors.CreateSourceInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		Slug:        "erp-cancel",
		Name:        "ERP Cancel",
		Driver:      extsdk.ConnectorDriverMockERP,
		SourceTable: "orders",
		SyncMode:    extsdk.SyncModeFullRefresh,
	})
	if err != nil {
		t.Fatalf("CreateSource: %v", err)
	}

	syncCtx, cancel := context.WithCancel(ctx)
	doneCh := make(chan error, 1)
	go func() {
		_, syncErr := svc.TriggerSync(syncCtx, connectors.TriggerSyncInput{
			OrgID:       tk.Org.ID,
			SpaceID:     sp.ID,
			ConnectorID: src.ID,
		})
		doneCh <- syncErr
	}()

	<-drv.started
	cancel()

	syncErr := <-doneCh
	if !errors.Is(syncErr, context.Canceled) {
		t.Fatalf("expected context.Canceled, got %v", syncErr)
	}

	// Verify DB was updated via context.WithoutCancel — NOT stuck in 'running' / 'syncing'!
	runs, err := svc.ListSyncRuns(ctx, tk.Org.ID, src.ID, 5)
	if err != nil || len(runs) != 1 || runs[0].Status != "failed" || runs[0].FinishedAt == nil {
		t.Fatalf("expected 1 failed sync run with finished_at set, got %+v err=%v", runs, err)
	}
	freshSrc, err := svc.GetSource(ctx, tk.Org.ID, src.ID)
	if err != nil || freshSrc.Status != connectors.SourceStatusError {
		t.Fatalf("expected source status='error' (not stuck in 'syncing'), got %+v err=%v", freshSrc, err)
	}
}

func TestUpsertProjectedBatch_LargeBatch500_PG17(t *testing.T) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)
	if err := connectors.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("connectors.Migrate: %v", err)
	}
	sp := tk.CreateSpace(t, "batch500-"+uuid.NewString()[:6], "Batch 500 Space")

	svc := connectors.NewService(connectors.ServiceConfig{
		Pool:       tk.Pool,
		DirectPool: tk.Pool,
		Vault:      tk.Vault,
	})
	svc.RegisterDriver(&largeBatchDriver{count: 500})

	src, err := svc.CreateSource(ctx, connectors.CreateSourceInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		Slug:        "erp-500",
		Name:        "ERP 500",
		Driver:      extsdk.ConnectorDriverMockERP,
		SourceTable: "items",
		SyncMode:    extsdk.SyncModeFullRefresh,
	})
	if err != nil {
		t.Fatalf("CreateSource: %v", err)
	}

	run, err := svc.TriggerSync(ctx, connectors.TriggerSyncInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		ConnectorID: src.ID,
		BatchSize:   500,
	})
	if err != nil {
		t.Fatalf("TriggerSync 500: %v", err)
	}
	if run.RowsFetched != 500 || run.RowsUpserted != 490 || run.RowsDeleted != 10 {
		t.Fatalf("unexpected counts for 500-row pgx.Batch upsert: %+v", run)
	}
	_, activeTotal, err := svc.QueryProjections(ctx, extsdk.ProjectionQueryFilter{
		OrgID:         tk.Org.ID,
		SpaceID:       sp.ID,
		ConnectorSlug: "erp-500",
		SourceTable:   "items",
		Limit:         10,
	})
	if err != nil || activeTotal != 490 {
		t.Fatalf("expected 490 active projections, got total=%d err=%v", activeTotal, err)
	}
}

func TestDeclaredNonBuiltinDrivers_ValidationAndSidecarRouting(t *testing.T) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)
	if err := connectors.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("connectors.Migrate: %v", err)
	}
	sp := tk.CreateSpace(t, "drv-route-"+uuid.NewString()[:6], "Driver Route Space")

	spyWire := &spySidecarDispatcher{}
	svc := connectors.NewService(connectors.ServiceConfig{
		Pool:       tk.Pool,
		DirectPool: tk.Pool,
		Vault:      tk.Vault,
		Wire:       spyWire,
	})

	// 1. Declared non-built-in drivers (and default-disabled mock_erp) without plugin_slug MUST fail fast at CreateSource with ErrUnsupportedDriver.
	for _, drv := range []extsdk.ConnectorDriverKind{
		extsdk.ConnectorDriverMySQL,
		extsdk.ConnectorDriverSQLServer,
		extsdk.ConnectorDriverLocalFS,
		extsdk.ConnectorDriverMockERP,
	} {
		if _, err := svc.CreateSource(ctx, connectors.CreateSourceInput{
			OrgID:       tk.Org.ID,
			SpaceID:     sp.ID,
			Slug:        "no-sidecar-" + string(drv),
			Name:        "No Sidecar " + string(drv),
			Driver:      drv,
			SourceTable: "tbl",
		}); !errors.Is(err, connectors.ErrUnsupportedDriver) {
			t.Fatalf("expected ErrUnsupportedDriver for %s without plugin_slug, got %v", drv, err)
		}
	}

	// 1b. Native built-in s3 and webdav drivers succeed WITHOUT plugin_slug when configured with valid endpoints.
	if _, err := svc.CreateSource(ctx, connectors.CreateSourceInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		Slug:        "native-s3",
		Name:        "Native S3",
		Driver:      extsdk.ConnectorDriverS3,
		SourceTable: "objects",
		Config: map[string]any{
			"endpoint": "https://s3.example.com",
			"bucket":   "enterprise-assets",
		},
	}); err != nil {
		t.Fatalf("expected built-in s3 driver without plugin_slug to succeed, got %v", err)
	}
	if _, err := svc.CreateSource(ctx, connectors.CreateSourceInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		Slug:        "native-webdav",
		Name:        "Native WebDAV",
		Driver:      extsdk.ConnectorDriverWebDAV,
		SourceTable: "files",
		Config: map[string]any{
			"endpoint": "https://dav.example.com/remote.php/dav",
		},
	}); err != nil {
		t.Fatalf("expected built-in webdav driver without plugin_slug to succeed, got %v", err)
	}

	// 2. Declared non-built-in driver WITH valid plugin_slug succeeds and routes cleanly through wire_sidecar!
	src, err := svc.CreateSource(ctx, connectors.CreateSourceInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		Slug:        "mysql-erp",
		Name:        "MySQL via Sidecar",
		Driver:      extsdk.ConnectorDriverMySQL,
		PluginSlug:  "ext-mysql-sidecar",
		SourceTable: "orders",
		SyncMode:    extsdk.SyncModeFullRefresh,
	})
	if err != nil {
		t.Fatalf("CreateSource mysql with plugin_slug: %v", err)
	}
	run, err := svc.TriggerSync(ctx, connectors.TriggerSyncInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		ConnectorID: src.ID,
	})
	if err != nil {
		t.Fatalf("TriggerSync mysql sidecar-routed: %v", err)
	}
	if run.RowsUpserted != 1 || spyWire.calls != 1 || spyWire.lastSlug != "ext-mysql-sidecar" {
		t.Fatalf("expected 1 wire_sidecar call to ext-mysql-sidecar, got run=%+v calls=%d slug=%q", run, spyWire.calls, spyWire.lastSlug)
	}
}
