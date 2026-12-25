package approvals

import (
	"context"
	"encoding/json"
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestApprovals_PG17_ExpirePendingUNNESTBatchAndEndOfTxAudit(t *testing.T) {
	fx := openIsolatedHITLPG(t)
	ctx := context.Background()
	svc := NewService(fx.pool, nil)

	past := time.Now().UTC().Add(-2 * time.Minute)
	future := time.Now().UTC().Add(24 * time.Hour)

	const overdueCount = 20
	for i := 0; i < overdueCount; i++ {
		spaceID := fx.spacePublicID
		if i%2 == 1 {
			spaceID = fx.spacePrivateID
		}
		if _, err := svc.Create(ctx, CreateInput{
			OrgID:          fx.orgID,
			SpaceID:        spaceID,
			Kind:           KindWorkflowGate,
			ContextSummary: json.RawMessage(fmt.Sprintf(`{"title":"overdue-%d"}`, i)),
			RequestedBy:    fx.requesterID,
			ExpiresAt:      &past,
		}); err != nil {
			t.Fatalf("Create overdue #%d: %v", i, err)
		}
	}
	// Seed 2 non-overdue pending approvals that must remain pending.
	for i := 0; i < 2; i++ {
		if _, err := svc.Create(ctx, CreateInput{
			OrgID:          fx.orgID,
			SpaceID:        fx.spacePublicID,
			Kind:           KindExtractImport,
			ContextSummary: json.RawMessage(fmt.Sprintf(`{"title":"active-%d"}`, i)),
			RequestedBy:    fx.requesterID,
			ExpiresAt:      &future,
		}); err != nil {
			t.Fatalf("Create active #%d: %v", i, err)
		}
	}

	expiredCount, err := svc.ExpirePending(ctx)
	if err != nil {
		t.Fatalf("ExpirePending failed: %v", err)
	}
	if expiredCount != overdueCount {
		t.Fatalf("ExpirePending = %d, want %d", expiredCount, overdueCount)
	}

	// Second sweep must be a 0-row no-op.
	secondCount, err := svc.ExpirePending(ctx)
	if err != nil || secondCount != 0 {
		t.Fatalf("second ExpirePending = (%d, %v), want (0, nil)", secondCount, err)
	}

	// Verify 20 approval.expired audit entries exist with valid 16-shard hashes and non-empty space_slug.
	var expiredAuditCount int64
	var missingSlugCount int64
	if err := fx.pool.QueryRow(ctx, `
		SELECT COUNT(*)::bigint,
		       COALESCE(SUM(CASE WHEN COALESCE(detail->>'space_slug', '') = '' THEN 1 ELSE 0 END), 0)::bigint
		FROM audit_logs
		WHERE org_id = $1::uuid AND action = 'approval.expired' AND chain_seq > 0 AND entry_hash <> ''
	`, fx.orgID).Scan(&expiredAuditCount, &missingSlugCount); err != nil {
		t.Fatalf("query expired audit rows: %v", err)
	}
	if expiredAuditCount != overdueCount || missingSlugCount != 0 {
		t.Fatalf("expired audit rows=%d missingSlug=%d, want %d and 0", expiredAuditCount, missingSlugCount, overdueCount)
	}

	// Verify 20 hitl_resume jobs were enqueued atomically.
	var hitlJobs int64
	if err := fx.pool.QueryRow(ctx, `
		SELECT COUNT(*)::bigint FROM fdbase_jobs WHERE queue = 'hitl_resume' AND kind = 'approval.resume'
	`).Scan(&hitlJobs); err != nil {
		t.Fatalf("query hitl_resume jobs: %v", err)
	}
	if hitlJobs != overdueCount {
		t.Fatalf("hitl_resume jobs = %d, want %d", hitlJobs, overdueCount)
	}

	// Concurrent Create + Decide/Cancel must complete cleanly with zero deadlocks across 16 shards.
	const workers = 16
	var wg sync.WaitGroup
	errCh := make(chan error, workers*2)
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			req, err := svc.Create(ctx, CreateInput{
				OrgID:          fx.orgID,
				SpaceID:        fx.spacePublicID,
				Kind:           KindExtractImport,
				ContextSummary: json.RawMessage(fmt.Sprintf(`{"title":"conc-%d"}`, idx)),
				RequestedBy:    fx.requesterID,
			})
			if err != nil {
				errCh <- fmt.Errorf("create %d: %w", idx, err)
				return
			}
			if idx%2 == 0 {
				if _, err := svc.Decide(ctx, req.ID, fx.approverID, DecisionApproved, "ok"); err != nil {
					errCh <- fmt.Errorf("decide %d: %w", idx, err)
				}
			} else {
				if _, err := svc.Cancel(ctx, req.ID, fx.requesterID); err != nil {
					errCh <- fmt.Errorf("cancel %d: %w", idx, err)
				}
			}
		}(w)
	}
	wg.Wait()
	close(errCh)
	for e := range errCh {
		t.Fatalf("concurrent approval lifecycle failed: %v", e)
	}

	// Verify all audit rows (22 creates + 20 expires + 16 creates + 8 decides + 8 cancels = 74) are chained.
	var totalChained int64
	var activeShards int64
	if err := fx.pool.QueryRow(ctx, `
		SELECT COUNT(*)::bigint, COUNT(DISTINCT chain_shard)::bigint
		FROM audit_logs
		WHERE org_id = $1::uuid AND chain_seq > 0
	`, fx.orgID).Scan(&totalChained, &activeShards); err != nil {
		t.Fatalf("count chained audit rows: %v", err)
	}
	if totalChained != 74 {
		t.Fatalf("totalChained = %d, want 74", totalChained)
	}
	if activeShards < 8 {
		t.Fatalf("expected multi-shard distribution (>= 8 shards), got %d", activeShards)
	}
}

func BenchmarkApprovals_PG17_ConcurrentCreateDecide(b *testing.B) {
	fx := openIsolatedHITLPGTB(b)
	ctx := context.Background()
	svc := NewService(fx.pool, nil)
	var seq atomic.Int64

	b.SetParallelism(8)
	b.ResetTimer()
	b.RunParallel(func(pb *testing.PB) {
		for pb.Next() {
			n := seq.Add(1)
			req, err := svc.Create(ctx, CreateInput{
				OrgID:          fx.orgID,
				SpaceID:        fx.spacePublicID,
				Kind:           KindExtractImport,
				RequestedBy:    fx.requesterID,
				ContextSummary: json.RawMessage(fmt.Sprintf(`{"title":"b-%d"}`, n)),
			})
			if err != nil {
				b.Fatalf("Create: %v", err)
			}
			if _, err := svc.Decide(ctx, req.ID, fx.approverID, DecisionApproved, "bench"); err != nil {
				b.Fatalf("Decide: %v", err)
			}
		}
	})
	b.StopTimer()
	if elapsed := b.Elapsed().Seconds(); elapsed > 0 {
		b.ReportMetric(float64(b.N)/elapsed, "ops/s")
	}
}
