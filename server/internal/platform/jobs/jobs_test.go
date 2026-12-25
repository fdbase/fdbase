package jobs

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
)

func TestCalculateBackoffAndValidation(t *testing.T) {
	cases := []struct {
		attempt int
		want    time.Duration
	}{
		{1, 2 * time.Second},
		{2, 4 * time.Second},
		{3, 8 * time.Second},
		{4, 16 * time.Second},
		{8, 256 * time.Second},
		{9, 5 * time.Minute},
		{30, 5 * time.Minute},
	}
	for _, tc := range cases {
		got := CalculateBackoff(tc.attempt, DefaultBackoffBase, DefaultBackoffMax)
		if got != tc.want {
			t.Errorf("CalculateBackoff(%d) = %v, want %v", tc.attempt, got, tc.want)
		}
	}

	if _, err := EnqueueTx(context.Background(), nil, JobInput{Queue: QueueHITLResume, Kind: "test"}); !errors.Is(err, ErrNilTx) {
		t.Fatalf("expected ErrNilTx, got %v", err)
	}
	if _, err := validateChannel("bad;DROP TABLE fdbase_jobs"); !errors.Is(err, ErrInvalidChannel) {
		t.Fatalf("expected ErrInvalidChannel, got %v", err)
	}
	if ch, err := validateChannel(""); err != nil || ch != NotifyChannel {
		t.Fatalf("validateChannel('') = (%q, %v), want (%q, nil)", ch, err, NotifyChannel)
	}
	if _, err := normalizeJobInput(JobInput{Queue: "", Kind: "k"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for empty queue, got %v", err)
	}
	if _, err := normalizeJobInput(JobInput{Queue: "q", Kind: ""}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for empty kind, got %v", err)
	}
	if _, err := normalizeJobInput(JobInput{Queue: "q", Kind: "k", Payload: json.RawMessage(`{invalid`)}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for invalid JSON payload, got %v", err)
	}
}

func TestAdaptiveHealthyPollInterval(t *testing.T) {
	// Default configuration: 2s fallback when LISTEN is disconnected, 60s when LISTEN is healthy.
	wp := &WorkerPool{
		pollInterval:        DefaultPollInterval,
		healthyPollInterval: DefaultHealthyPollInterval,
	}
	if got := wp.EffectivePollInterval(); got != 2*time.Second {
		t.Fatalf("disconnected EffectivePollInterval = %v, want 2s", got)
	}
	wp.connected.Store(true)
	if got := wp.EffectivePollInterval(); got != 60*time.Second {
		t.Fatalf("healthy LISTEN EffectivePollInterval = %v, want 60s", got)
	}
	wp.connected.Store(false)
	if got := wp.EffectivePollInterval(); got != 2*time.Second {
		t.Fatalf("post-disconnect EffectivePollInterval = %v, want 2s", got)
	}

	// Verify NewWorkerPool defaults with a dummy non-nil pool pointer.
	wpDef, err := NewWorkerPool(WorkerPoolConfig{
		Pool: new(pgxpool.Pool),
	})
	if err != nil {
		t.Fatalf("NewWorkerPool default: %v", err)
	}
	if wpDef.EffectivePollInterval() != DefaultPollInterval {
		t.Fatalf("default disconnected poll = %v, want %v", wpDef.EffectivePollInterval(), DefaultPollInterval)
	}
	wpDef.connected.Store(true)
	if wpDef.EffectivePollInterval() != DefaultHealthyPollInterval {
		t.Fatalf("default healthy poll = %v, want %v", wpDef.EffectivePollInterval(), DefaultHealthyPollInterval)
	}

	// Explicit HealthyPollInterval override is honored alongside custom fallback PollInterval.
	wpCustom, err := NewWorkerPool(WorkerPoolConfig{
		Pool:                new(pgxpool.Pool),
		PollInterval:        3 * time.Second,
		HealthyPollInterval: 45 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewWorkerPool custom: %v", err)
	}
	if wpCustom.EffectivePollInterval() != 3*time.Second {
		t.Fatalf("custom disconnected poll = %v, want 3s", wpCustom.EffectivePollInterval())
	}
	wpCustom.connected.Store(true)
	if wpCustom.EffectivePollInterval() != 45*time.Second {
		t.Fatalf("custom healthy poll = %v, want 45s", wpCustom.EffectivePollInterval())
	}
}

// openTempJobsDB creates an isolated temporary PG17 database and registers LIFO cleanup
// via DROP DATABASE ... WITH (FORCE) so tests leave zero database leaks.
func openTempJobsDB(t *testing.T) (*pgxpool.Pool, *pgxpool.Pool) {
	t.Helper()
	baseDSN := strings.TrimSpace(os.Getenv("FDBASE_DATABASE_URL"))
	if baseDSN == "" {
		baseDSN = strings.TrimSpace(os.Getenv("DATABASE_URL"))
	}
	if baseDSN == "" {
		t.Skip("DATABASE_URL not set; skipping PG17 jobs integration test")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	adminPool, err := pgxpool.New(ctx, baseDSN)
	if err != nil {
		t.Fatalf("connect base PG17: %v", err)
	}
	var rnd [4]byte
	_, _ = rand.Read(rnd[:])
	tempDB := "fdbase_jobs_" + hex.EncodeToString(rnd[:])
	if _, err := adminPool.Exec(ctx, fmt.Sprintf(`CREATE DATABASE %s`, tempDB)); err != nil {
		adminPool.Close()
		t.Fatalf("create isolated db %s: %v", tempDB, err)
	}
	t.Cleanup(func() {
		defer adminPool.Close()
		cleanCtx, cleanCancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cleanCancel()
		if _, err := adminPool.Exec(cleanCtx, fmt.Sprintf(`DROP DATABASE IF EXISTS %s WITH (FORCE)`, tempDB)); err != nil {
			t.Errorf("drop isolated db %s: %v", tempDB, err)
		}
	})

	u, err := url.Parse(baseDSN)
	if err != nil {
		t.Fatalf("parse DATABASE_URL: %v", err)
	}
	u.Path = "/" + tempDB
	testDSN := u.String()

	pool, err := pgxpool.New(ctx, testDSN)
	if err != nil {
		t.Fatalf("open pooled pgxpool: %v", err)
	}
	t.Cleanup(pool.Close)

	directPool, err := pgxpool.New(ctx, testDSN)
	if err != nil {
		t.Fatalf("open direct pgxpool: %v", err)
	}
	t.Cleanup(directPool.Close)

	if err := EnsureSchema(ctx, directPool); err != nil {
		t.Fatalf("EnsureSchema: %v", err)
	}
	return pool, directPool
}

func TestSchemaIdempotency(t *testing.T) {
	_, directPool := openTempJobsDB(t)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	// Second call must be completely idempotent.
	if err := EnsureSchema(ctx, directPool); err != nil {
		t.Fatalf("second EnsureSchema failed: %v", err)
	}

	var indexCount int
	err := directPool.QueryRow(ctx, `
SELECT COUNT(*)
FROM pg_indexes
WHERE tablename = 'fdbase_jobs'
  AND indexname IN ('idx_fdbase_jobs_queue_ready', 'uq_fdbase_jobs_queue_dedupe_active')`).Scan(&indexCount)
	if err != nil {
		t.Fatalf("query pg_indexes: %v", err)
	}
	if indexCount != 2 {
		t.Fatalf("expected 2 core indexes on fdbase_jobs, got %d", indexCount)
	}
}

func TestEnqueueTxRollbackAndNotifyWakeup(t *testing.T) {
	pool, directPool := openTempJobsDB(t)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	wp, err := NewWorkerPool(WorkerPoolConfig{
		Pool:         pool,
		DirectPool:   directPool,
		WorkerID:     "worker-notify-test",
		Queues:       map[string]QueueConfig{QueueHITLResume: {MaxWorkers: 2}},
		PollInterval: 30 * time.Second, // deliberately huge so consumption MUST come from PG NOTIFY
	})
	if err != nil {
		t.Fatalf("NewWorkerPool: %v", err)
	}

	handled := make(chan *Job, 4)
	wp.Register(QueueHITLResume, "approval.resume", func(_ context.Context, job *Job) error {
		handled <- job
		return nil
	})

	if err := wp.Start(ctx); err != nil {
		t.Fatalf("wp.Start: %v", err)
	}
	t.Cleanup(func() {
		stopCtx, stopCancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer stopCancel()
		_ = wp.Stop(stopCtx)
	})
	if err := wp.WaitReady(ctx); err != nil {
		t.Fatalf("wp.WaitReady: %v", err)
	}

	// 1. EnqueueTx inside a rolled-back transaction MUST leave 0 rows and trigger 0 notifications.
	tx1, err := pool.Begin(ctx)
	if err != nil {
		t.Fatalf("begin tx1: %v", err)
	}
	rolledJob, err := EnqueueTx(ctx, tx1, JobInput{
		Queue:   QueueHITLResume,
		Kind:    "approval.resume",
		Payload: json.RawMessage(`{"approval_id":"rolled-back"}`),
	})
	if err != nil {
		_ = tx1.Rollback(ctx)
		t.Fatalf("EnqueueTx(tx1): %v", err)
	}
	if rolledJob == nil || rolledJob.ID == "" {
		_ = tx1.Rollback(ctx)
		t.Fatalf("expected job ID inside uncommitted tx")
	}
	if err := tx1.Rollback(ctx); err != nil {
		t.Fatalf("rollback tx1: %v", err)
	}

	var count int
	if err := pool.QueryRow(ctx, `SELECT COUNT(*) FROM fdbase_jobs`).Scan(&count); err != nil {
		t.Fatalf("count jobs after rollback: %v", err)
	}
	if count != 0 {
		t.Fatalf("expected 0 jobs after rollback, got %d", count)
	}
	select {
	case unexpected := <-handled:
		t.Fatalf("rolled-back job must never be consumed, got %+v", unexpected)
	case <-time.After(150 * time.Millisecond):
	}

	// 2. EnqueueTx inside a committed transaction MUST wake worker via NOTIFY within <= 1s.
	tx2, err := pool.Begin(ctx)
	if err != nil {
		t.Fatalf("begin tx2: %v", err)
	}
	committedJob, err := EnqueueTx(ctx, tx2, JobInput{
		Queue:   QueueHITLResume,
		Kind:    "approval.resume",
		Payload: json.RawMessage(`{"approval_id":"committed-1"}`),
	})
	if err != nil {
		_ = tx2.Rollback(ctx)
		t.Fatalf("EnqueueTx(tx2): %v", err)
	}

	commitAt := time.Now()
	if err := tx2.Commit(ctx); err != nil {
		t.Fatalf("commit tx2: %v", err)
	}

	select {
	case got := <-handled:
		elapsed := time.Since(commitAt)
		if got.ID != committedJob.ID {
			t.Fatalf("consumed job ID = %s, want %s", got.ID, committedJob.ID)
		}
		if elapsed > time.Second {
			t.Fatalf("expected NOTIFY delivery <= 1s, took %v", elapsed)
		}
	case <-time.After(time.Second):
		t.Fatalf("timed out (>1s) waiting for NOTIFY wakeup after tx commit")
	}

	// Wait briefly for markCompleted to persist.
	waitUntil(t, 2*time.Second, func() bool {
		j, err := GetJob(ctx, pool, committedJob.ID)
		return err == nil && j.State == StateCompleted && j.CompletedAt != nil
	})
}

func TestHighConcurrencySkipLocked(t *testing.T) {
	pool, directPool := openTempJobsDB(t)
	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	defer cancel()

	const totalJobs = 20
	expectedIDs := make(map[string]struct{}, totalJobs)
	for i := 0; i < totalJobs; i++ {
		j, err := Enqueue(ctx, pool, JobInput{
			Queue:    QueueHITLResume,
			Kind:     "batch.item",
			Priority: i % 3,
			Payload:  json.RawMessage(fmt.Sprintf(`{"seq":%d}`, i)),
		})
		if err != nil {
			t.Fatalf("enqueue job %d: %v", i, err)
		}
		expectedIDs[j.ID] = struct{}{}
	}

	var mu sync.Mutex
	execCounts := make(map[string]int, totalJobs)
	var totalExecs atomic.Int64

	handler := func(_ context.Context, job *Job) error {
		// Brief sleep creates real overlap across all 4 concurrent workers.
		time.Sleep(15 * time.Millisecond)
		mu.Lock()
		execCounts[job.ID]++
		mu.Unlock()
		totalExecs.Add(1)
		return nil
	}

	// Launch 2 independent WorkerPool instances x 2 slots = 4 concurrent workers competing on SKIP LOCKED.
	pools := make([]*WorkerPool, 0, 2)
	for i := 0; i < 2; i++ {
		wp, err := NewWorkerPool(WorkerPoolConfig{
			Pool:         pool,
			DirectPool:   directPool,
			WorkerID:     fmt.Sprintf("node-%d", i+1),
			Queues:       map[string]QueueConfig{QueueHITLResume: {MaxWorkers: 2}},
			PollInterval: 500 * time.Millisecond,
		})
		if err != nil {
			t.Fatalf("NewWorkerPool %d: %v", i, err)
		}
		wp.Register(QueueHITLResume, "batch.item", handler)
		if err := wp.Start(ctx); err != nil {
			t.Fatalf("wp[%d].Start: %v", i, err)
		}
		pools = append(pools, wp)
	}
	t.Cleanup(func() {
		for _, wp := range pools {
			stopCtx, stopCancel := context.WithTimeout(context.Background(), 5*time.Second)
			_ = wp.Stop(stopCtx)
			stopCancel()
		}
	})

	waitUntil(t, 10*time.Second, func() bool {
		snap, err := Stats(ctx, pool)
		if err != nil {
			return false
		}
		return snap.Queues[QueueHITLResume].Completed == totalJobs &&
			snap.Queues[QueueHITLResume].Running == 0 &&
			snap.Queues[QueueHITLResume].Pending == 0
	})

	if got := totalExecs.Load(); got != totalJobs {
		t.Fatalf("total handler executions = %d, want exactly %d", got, totalJobs)
	}

	mu.Lock()
	defer mu.Unlock()
	if len(execCounts) != totalJobs {
		t.Fatalf("unique executed jobs = %d, want %d", len(execCounts), totalJobs)
	}
	for id := range expectedIDs {
		if c := execCounts[id]; c != 1 {
			t.Fatalf("job %s executed %d times, want exactly 1", id, c)
		}
	}
}

func TestDedupeKeyPreventsDuplicate(t *testing.T) {
	pool, _ := openTempJobsDB(t)
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	first, err := Enqueue(ctx, pool, JobInput{
		Queue:     QueueRefinery,
		Kind:      "file.refine",
		DedupeKey: "sha256:abc123",
		Payload:   json.RawMessage(`{"file":"a.pdf"}`),
	})
	if err != nil {
		t.Fatalf("first Enqueue: %v", err)
	}

	// Duplicate Enqueue in same queue while active MUST return existing job + ErrDuplicateJob.
	dup, err := Enqueue(ctx, pool, JobInput{
		Queue:     QueueRefinery,
		Kind:      "file.refine",
		DedupeKey: "sha256:abc123",
		Payload:   json.RawMessage(`{"file":"a-copy.pdf"}`),
	})
	if !errors.Is(err, ErrDuplicateJob) {
		t.Fatalf("expected ErrDuplicateJob, got %v", err)
	}
	if dup == nil || dup.ID != first.ID {
		t.Fatalf("expected existing job ID %s on duplicate, got %+v", first.ID, dup)
	}

	// Duplicate EnqueueTx inside a caller transaction MUST NOT abort the transaction.
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatalf("begin tx: %v", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	dupTx, err := EnqueueTx(ctx, tx, JobInput{
		Queue:     QueueRefinery,
		Kind:      "file.refine",
		DedupeKey: "sha256:abc123",
	})
	if !errors.Is(err, ErrDuplicateJob) || dupTx == nil || dupTx.ID != first.ID {
		t.Fatalf("EnqueueTx duplicate = (%+v, %v), want (%s, ErrDuplicateJob)", dupTx, err, first.ID)
	}
	var alive int
	if err := tx.QueryRow(ctx, `SELECT 1`).Scan(&alive); err != nil || alive != 1 {
		t.Fatalf("caller transaction was aborted after dedupe conflict: alive=%d err=%v", alive, err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatalf("commit healthy tx after dedupe conflict: %v", err)
	}

	// Same dedupe_key in a different queue is allowed.
	otherQueue, err := Enqueue(ctx, pool, JobInput{
		Queue:     QueueWorkflowAsync,
		Kind:      "wf.run",
		DedupeKey: "sha256:abc123",
	})
	if err != nil {
		t.Fatalf("same dedupe_key in different queue should succeed, got %v", err)
	}
	if otherQueue.ID == first.ID {
		t.Fatalf("expected distinct job in different queue")
	}

	// Once the active job finishes (completed), the same dedupe_key may be enqueued again.
	if _, err := pool.Exec(ctx, `UPDATE fdbase_jobs SET state='completed', completed_at=now() WHERE id=$1`, first.ID); err != nil {
		t.Fatalf("mark first completed: %v", err)
	}
	requeued, err := Enqueue(ctx, pool, JobInput{
		Queue:     QueueRefinery,
		Kind:      "file.refine",
		DedupeKey: "sha256:abc123",
	})
	if err != nil {
		t.Fatalf("re-enqueue after completion should succeed, got %v", err)
	}
	if requeued.ID == first.ID {
		t.Fatalf("expected new job ID after previous completed")
	}
}

func TestRetryBackoffDiscardedAndRetryDiscarded(t *testing.T) {
	pool, directPool := openTempJobsDB(t)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	wp, err := NewWorkerPool(WorkerPoolConfig{
		Pool:         pool,
		DirectPool:   directPool,
		WorkerID:     "worker-retry-test",
		Queues:       map[string]QueueConfig{QueueWorkflowAsync: {MaxWorkers: 1}},
		PollInterval: 30 * time.Millisecond,
		BackoffBase:  35 * time.Millisecond,
		BackoffMax:   500 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("NewWorkerPool: %v", err)
	}

	var shouldSucceed atomic.Bool
	var mu sync.Mutex
	var attempts []int
	var attemptTimes []time.Time

	wp.Register(QueueWorkflowAsync, "flaky.step", func(_ context.Context, job *Job) error {
		mu.Lock()
		attempts = append(attempts, job.Attempt)
		attemptTimes = append(attemptTimes, time.Now())
		mu.Unlock()

		if !shouldSucceed.Load() {
			return fmt.Errorf("upstream 503 on attempt %d", job.Attempt)
		}
		return nil
	})

	if err := wp.Start(ctx); err != nil {
		t.Fatalf("wp.Start: %v", err)
	}
	t.Cleanup(func() {
		stopCtx, stopCancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer stopCancel()
		_ = wp.Stop(stopCtx)
	})
	if err := wp.WaitReady(ctx); err != nil {
		t.Fatalf("wp.WaitReady: %v", err)
	}

	job, err := wp.Enqueue(ctx, JobInput{
		Queue:       QueueWorkflowAsync,
		Kind:        "flaky.step",
		MaxAttempts: 3,
		Payload:     json.RawMessage(`{"run":"r-1"}`),
	})
	if err != nil {
		t.Fatalf("Enqueue: %v", err)
	}

	// Wait until all 3 attempts fail and job enters dead-letter 'discarded' state.
	waitUntil(t, 8*time.Second, func() bool {
		j, err := wp.GetJob(ctx, job.ID)
		return err == nil && j.State == StateDiscarded
	})

	discarded, err := wp.GetJob(ctx, job.ID)
	if err != nil {
		t.Fatalf("GetJob discarded: %v", err)
	}
	if discarded.Attempt != 3 {
		t.Fatalf("discarded attempt = %d, want 3", discarded.Attempt)
	}
	if !strings.Contains(discarded.LastError, "upstream 503 on attempt 3") {
		t.Fatalf("unexpected discarded last_error: %q", discarded.LastError)
	}

	mu.Lock()
	if len(attempts) != 3 || attempts[0] != 1 || attempts[1] != 2 || attempts[2] != 3 {
		mu.Unlock()
		t.Fatalf("unexpected attempt sequence: %v", attempts)
	}
	gap1 := attemptTimes[1].Sub(attemptTimes[0])
	gap2 := attemptTimes[2].Sub(attemptTimes[1])
	mu.Unlock()
	// attempt 1 backoff = 2*35ms = 70ms, attempt 2 backoff = 4*35ms = 140ms.
	if gap1 < 50*time.Millisecond || gap2 < 100*time.Millisecond {
		t.Fatalf("expected exponential backoff delays (gap1=%v, gap2=%v)", gap1, gap2)
	}

	// RetryDiscarded on nonexistent UUID returns ErrJobNotFound.
	if _, err := wp.RetryDiscarded(ctx, uuid.NewString()); !errors.Is(err, ErrJobNotFound) {
		t.Fatalf("expected ErrJobNotFound, got %v", err)
	}

	// Flip handler to succeed and recover the dead-letter job via RetryDiscarded.
	shouldSucceed.Store(true)
	retried, err := wp.RetryDiscarded(ctx, job.ID)
	if err != nil {
		t.Fatalf("RetryDiscarded: %v", err)
	}
	if retried.State != StatePending || retried.Attempt != 0 {
		t.Fatalf("retried job = (%s, attempt=%d), want (pending, 0)", retried.State, retried.Attempt)
	}

	waitUntil(t, 5*time.Second, func() bool {
		j, err := wp.GetJob(ctx, job.ID)
		return err == nil && j.State == StateCompleted
	})

	completed, err := wp.GetJob(ctx, job.ID)
	if err != nil {
		t.Fatalf("GetJob completed: %v", err)
	}
	if completed.Attempt != 1 || completed.CompletedAt == nil || completed.LastError != "" {
		t.Fatalf("unexpected completed job state after RetryDiscarded: %+v", completed)
	}

	// Calling RetryDiscarded on a completed job MUST fail with ErrNotDiscarded.
	if _, err := wp.RetryDiscarded(ctx, job.ID); !errors.Is(err, ErrNotDiscarded) {
		t.Fatalf("expected ErrNotDiscarded, got %v", err)
	}
}

func TestStaleLeaseReaperRecovery(t *testing.T) {
	pool, directPool := openTempJobsDB(t)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	// Seed two stale 'running' jobs left behind by a crashed worker node.
	var recoverableID, exhaustedID string
	err := pool.QueryRow(ctx, `
INSERT INTO fdbase_jobs (queue, kind, payload, state, attempt, max_attempts, run_at, leased_by, leased_until)
VALUES ($1, 'recalc.table', '{"table":"orders"}'::jsonb, 'running', 1, 3, now() - interval '1 minute', 'dead-node-1', now() - interval '30 seconds')
RETURNING id::text`, QueueTableRecalc).Scan(&recoverableID)
	if err != nil {
		t.Fatalf("seed recoverable stale job: %v", err)
	}
	err = pool.QueryRow(ctx, `
INSERT INTO fdbase_jobs (queue, kind, payload, state, attempt, max_attempts, run_at, leased_by, leased_until)
VALUES ($1, 'recalc.table', '{"table":"exhausted"}'::jsonb, 'running', 3, 3, now() - interval '1 minute', 'dead-node-1', now() - interval '30 seconds')
RETURNING id::text`, QueueTableRecalc).Scan(&exhaustedID)
	if err != nil {
		t.Fatalf("seed exhausted stale job: %v", err)
	}

	wp, err := NewWorkerPool(WorkerPoolConfig{
		Pool:           pool,
		DirectPool:     directPool,
		WorkerID:       "healthy-node-2",
		Queues:         map[string]QueueConfig{QueueTableRecalc: {MaxWorkers: 2}},
		PollInterval:   30 * time.Second, // rely on reaper's NOTIFY/signal to wake dispatcher immediately
		ReaperInterval: 80 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("NewWorkerPool: %v", err)
	}

	recoveredCh := make(chan string, 2)
	wp.Register(QueueTableRecalc, "recalc.table", func(_ context.Context, job *Job) error {
		recoveredCh <- job.ID
		return nil
	})

	if err := wp.Start(ctx); err != nil {
		t.Fatalf("wp.Start: %v", err)
	}
	t.Cleanup(func() {
		stopCtx, stopCancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer stopCancel()
		_ = wp.Stop(stopCtx)
	})

	select {
	case gotID := <-recoveredCh:
		if gotID != recoverableID {
			t.Fatalf("recovered wrong job ID %s, want %s", gotID, recoverableID)
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for stale lease reaper to recover job %s", recoverableID)
	}

	waitUntil(t, 3*time.Second, func() bool {
		j1, err1 := GetJob(ctx, pool, recoverableID)
		j2, err2 := GetJob(ctx, pool, exhaustedID)
		return err1 == nil && err2 == nil && j1.State == StateCompleted && j2.State == StateDiscarded
	})

	j1, err := GetJob(ctx, pool, recoverableID)
	if err != nil {
		t.Fatalf("GetJob recoverable: %v", err)
	}
	if j1.Attempt != 2 || j1.LeasedBy != "" {
		t.Fatalf("unexpected recovered job: attempt=%d leased_by=%q", j1.Attempt, j1.LeasedBy)
	}
	j2, err := GetJob(ctx, pool, exhaustedID)
	if err != nil {
		t.Fatalf("GetJob exhausted: %v", err)
	}
	if j2.State != StateDiscarded || !strings.Contains(j2.LastError, "lease expired") {
		t.Fatalf("unexpected exhausted stale job: %+v", j2)
	}
}

func TestStatsSnapshotAndListJobs(t *testing.T) {
	pool, directPool := openTempJobsDB(t)
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	// Seed jobs across queues and all 5 lifecycle states.
	seeds := []struct {
		queue string
		kind  string
		state string
	}{
		{QueueRefinery, "refine.pdf", StatePending},
		{QueueRefinery, "refine.pdf", StateRunning},
		{QueueTableRecalc, "recalc.col", StateRetryable},
		{QueueTableRecalc, "recalc.col", StateCompleted},
		{QueueTableRecalc, "recalc.col", StateCompleted},
		{QueueHITLResume, "hitl.resume", StateDiscarded},
	}
	for _, s := range seeds {
		_, err := pool.Exec(ctx, `
INSERT INTO fdbase_jobs (queue, kind, state) VALUES ($1, $2, $3)`, s.queue, s.kind, s.state)
		if err != nil {
			t.Fatalf("seed %+v: %v", s, err)
		}
	}

	wp, err := NewWorkerPool(WorkerPoolConfig{
		Pool:       pool,
		DirectPool: directPool,
		Queues:     DefaultQueues(),
	})
	if err != nil {
		t.Fatalf("NewWorkerPool: %v", err)
	}

	snap, err := wp.Stats(ctx)
	if err != nil {
		t.Fatalf("wp.Stats: %v", err)
	}

	// All 4 default queues must exist in snapshot (including empty workflow_async).
	for _, q := range []string{QueueRefinery, QueueTableRecalc, QueueHITLResume, QueueWorkflowAsync} {
		if _, ok := snap.Queues[q]; !ok {
			t.Fatalf("expected queue %q in StatsSnapshot", q)
		}
	}
	if got := snap.Queues[QueueRefinery]; got.Pending != 1 || got.Running != 1 || got.Total != 2 {
		t.Fatalf("unexpected refinery stats: %+v", got)
	}
	if got := snap.Queues[QueueTableRecalc]; got.Retryable != 1 || got.Completed != 2 || got.Total != 3 {
		t.Fatalf("unexpected table_recalc stats: %+v", got)
	}
	if got := snap.Queues[QueueHITLResume]; got.Discarded != 1 || got.Total != 1 {
		t.Fatalf("unexpected hitl_resume stats: %+v", got)
	}
	if got := snap.Queues[QueueWorkflowAsync]; got.Total != 0 {
		t.Fatalf("unexpected workflow_async stats: %+v", got)
	}
	if tot := snap.Total; tot.Pending != 1 || tot.Running != 1 || tot.Retryable != 1 || tot.Completed != 2 || tot.Discarded != 1 || tot.Total != 6 {
		t.Fatalf("unexpected total stats: %+v", tot)
	}

	allJobs, err := wp.ListJobs(ctx, ListFilter{Limit: 20})
	if err != nil {
		t.Fatalf("ListJobs all: %v", err)
	}
	if len(allJobs) != 6 {
		t.Fatalf("ListJobs all len = %d, want 6", len(allJobs))
	}
	recalcCompleted, err := wp.ListJobs(ctx, ListFilter{Queue: QueueTableRecalc, State: StateCompleted})
	if err != nil {
		t.Fatalf("ListJobs filtered: %v", err)
	}
	if len(recalcCompleted) != 2 {
		t.Fatalf("ListJobs filtered len = %d, want 2", len(recalcCompleted))
	}
}

func TestGracefulShutdownAndNoGoroutineLeak(t *testing.T) {
	pool, directPool := openTempJobsDB(t)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	// Warm pools and record baseline goroutines.
	if err := pool.Ping(ctx); err != nil {
		t.Fatalf("ping pool: %v", err)
	}
	if err := directPool.Ping(ctx); err != nil {
		t.Fatalf("ping directPool: %v", err)
	}
	runtime.GC()
	time.Sleep(50 * time.Millisecond)
	baselineGoroutines := runtime.NumGoroutine()

	wp, err := NewWorkerPool(WorkerPoolConfig{
		Pool:              pool,
		DirectPool:        directPool,
		WorkerID:          "worker-shutdown-test",
		Queues:            map[string]QueueConfig{QueueRefinery: {MaxWorkers: 1}},
		PollInterval:      500 * time.Millisecond,
		ReaperInterval:    500 * time.Millisecond,
		HeartbeatInterval: 60 * time.Millisecond,
		LeaseDuration:     300 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("NewWorkerPool: %v", err)
	}

	startedCh := make(chan struct{}, 1)
	var handlerFinished atomic.Bool
	wp.RegisterQueue(QueueRefinery, func(handlerCtx context.Context, _ *Job) error {
		startedCh <- struct{}{}
		select {
		case <-time.After(150 * time.Millisecond):
			handlerFinished.Store(true)
			return nil
		case <-handlerCtx.Done():
			return handlerCtx.Err()
		}
	})

	if err := wp.Start(ctx); err != nil {
		t.Fatalf("wp.Start: %v", err)
	}
	if err := wp.WaitReady(ctx); err != nil {
		t.Fatalf("wp.WaitReady: %v", err)
	}

	job, err := wp.Enqueue(ctx, JobInput{
		Queue: QueueRefinery,
		Kind:  "slow.refine",
	})
	if err != nil {
		t.Fatalf("Enqueue: %v", err)
	}

	select {
	case <-startedCh:
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for handler to start")
	}

	// Trigger graceful shutdown while handler is mid-flight.
	stopCtx, stopCancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer stopCancel()
	if err := wp.Stop(stopCtx); err != nil {
		t.Fatalf("wp.Stop returned error: %v", err)
	}
	if !handlerFinished.Load() {
		t.Fatalf("graceful Stop did not wait for in-flight handler to finish")
	}

	got, err := GetJob(ctx, pool, job.ID)
	if err != nil {
		t.Fatalf("GetJob after stop: %v", err)
	}
	if got.State != StateCompleted {
		t.Fatalf("expected job completed after graceful Stop, got %q", got.State)
	}
	if wp.Connected() {
		t.Fatalf("expected LISTEN connection to be closed after Stop")
	}

	// Verify 0 WorkerPool goroutine leak (allow tiny pgxpool idle conn variance <= 2).
	waitUntil(t, 2*time.Second, func() bool {
		runtime.GC()
		return runtime.NumGoroutine() <= baselineGoroutines+2
	})
}

func TestDelayedRunAtAndPriorityOrder(t *testing.T) {
	pool, directPool := openTempJobsDB(t)
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	// Enqueue low priority, high priority, and a delayed job (250ms in future).
	lowJob, err := Enqueue(ctx, pool, JobInput{
		Queue:    QueueRefinery,
		Kind:     "order.check",
		Priority: 1,
		Payload:  json.RawMessage(`{"tag":"low"}`),
	})
	if err != nil {
		t.Fatalf("enqueue low: %v", err)
	}
	highJob, err := Enqueue(ctx, pool, JobInput{
		Queue:    QueueRefinery,
		Kind:     "order.check",
		Priority: 10,
		Payload:  json.RawMessage(`{"tag":"high"}`),
	})
	if err != nil {
		t.Fatalf("enqueue high: %v", err)
	}
	delayedRunAt := time.Now().UTC().Add(220 * time.Millisecond)
	delayedJob, err := Enqueue(ctx, pool, JobInput{
		Queue:    QueueRefinery,
		Kind:     "order.check",
		Priority: 100, // higher priority, but future run_at must hold it back
		RunAt:    delayedRunAt,
		Payload:  json.RawMessage(`{"tag":"delayed"}`),
	})
	if err != nil {
		t.Fatalf("enqueue delayed: %v", err)
	}

	wp, err := NewWorkerPool(WorkerPoolConfig{
		Pool:         pool,
		DirectPool:   directPool,
		WorkerID:     "worker-priority-test",
		Queues:       map[string]QueueConfig{QueueRefinery: {MaxWorkers: 1}},
		PollInterval: 40 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("NewWorkerPool: %v", err)
	}

	var mu sync.Mutex
	var order []string
	var delayedRanAt time.Time
	wp.Register(QueueRefinery, "order.check", func(_ context.Context, job *Job) error {
		mu.Lock()
		order = append(order, job.ID)
		if job.ID == delayedJob.ID {
			delayedRanAt = time.Now().UTC()
		}
		mu.Unlock()
		return nil
	})

	if err := wp.Start(ctx); err != nil {
		t.Fatalf("wp.Start: %v", err)
	}
	t.Cleanup(func() {
		stopCtx, stopCancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer stopCancel()
		_ = wp.Stop(stopCtx)
	})

	waitUntil(t, 5*time.Second, func() bool {
		mu.Lock()
		defer mu.Unlock()
		return len(order) == 3
	})

	mu.Lock()
	defer mu.Unlock()
	if order[0] != highJob.ID || order[1] != lowJob.ID || order[2] != delayedJob.ID {
		t.Fatalf("unexpected execution order: got %v, want [%s, %s, %s]", order, highJob.ID, lowJob.ID, delayedJob.ID)
	}
	if delayedRanAt.Before(delayedRunAt.Add(-20 * time.Millisecond)) {
		t.Fatalf("delayed job ran too early: ranAt=%v, scheduled=%v", delayedRanAt, delayedRunAt)
	}
}

func TestJobLeaseReclaimCancelsExecCtx(t *testing.T) {
	pool, directPool := openTempJobsDB(t)
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	wp, err := NewWorkerPool(WorkerPoolConfig{
		Pool:              pool,
		DirectPool:        directPool,
		WorkerID:          "worker-lease-cancel-test",
		Queues:            map[string]QueueConfig{QueueRefinery: {MaxWorkers: 1}},
		LeaseDuration:     600 * time.Millisecond,
		HeartbeatInterval: 60 * time.Millisecond,
		PollInterval:      40 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("NewWorkerPool: %v", err)
	}

	started := make(chan string, 1)
	canceled := make(chan error, 1)
	wp.Register(QueueRefinery, "lease.cancel", func(execCtx context.Context, job *Job) error {
		started <- job.ID
		<-execCtx.Done()
		canceled <- execCtx.Err()
		return execCtx.Err()
	})

	if err := wp.Start(ctx); err != nil {
		t.Fatalf("wp.Start: %v", err)
	}
	t.Cleanup(func() {
		stopCtx, stopCancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer stopCancel()
		_ = wp.Stop(stopCtx)
	})

	job, err := Enqueue(ctx, pool, JobInput{
		Queue:   QueueRefinery,
		Kind:    "lease.cancel",
		Payload: json.RawMessage(`{"test":"reclaim"}`),
	})
	if err != nil {
		t.Fatalf("Enqueue: %v", err)
	}

	select {
	case gotID := <-started:
		if gotID != job.ID {
			t.Fatalf("started job %q, want %q", gotID, job.ID)
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for job to start")
	}

	// Simulate another worker / reaper reclaiming the lease row while handler is still running.
	if _, err := pool.Exec(ctx, `
		UPDATE fdbase_jobs
		SET leased_by = 'reclaimed-by-other-worker',
		    leased_until = now() + interval '5 minutes'
		WHERE id = $1
	`, job.ID); err != nil {
		t.Fatalf("simulate lease reclaim: %v", err)
	}

	select {
	case err := <-canceled:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("expected context.Canceled after lease reclaim, got %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for execCtx cancellation when lease heartbeat gets RowsAffected()==0")
	}
}

func TestWorkerPoolUnlistensConnectionOnStop(t *testing.T) {
	pool, directPool := openTempJobsDB(t)
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	// Create a dedicated 1-connection pool so releasing a dirty LISTEN conn is immediately observable.
	singleCfg := directPool.Config().Copy()
	singleCfg.MaxConns = 1
	singlePool, err := pgxpool.NewWithConfig(ctx, singleCfg)
	if err != nil {
		t.Fatalf("singlePool: %v", err)
	}
	t.Cleanup(singlePool.Close)

	wp, err := NewWorkerPool(WorkerPoolConfig{
		Pool:         pool,
		DirectPool:   singlePool,
		WorkerID:     "worker-unlisten-test",
		Channel:      "fdbase_jobs_unlisten_check",
		Queues:       map[string]QueueConfig{QueueRefinery: {MaxWorkers: 1}},
		PollInterval: 5 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewWorkerPool: %v", err)
	}
	if err := wp.Start(ctx); err != nil {
		t.Fatalf("wp.Start: %v", err)
	}
	if err := wp.WaitReady(ctx); err != nil {
		t.Fatalf("wp.WaitReady: %v", err)
	}

	stopCtx, stopCancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer stopCancel()
	if err := wp.Stop(stopCtx); err != nil {
		t.Fatalf("wp.Stop: %v", err)
	}

	var listeningCount int
	if err := singlePool.QueryRow(ctx, `SELECT count(*) FROM pg_listening_channels()`).Scan(&listeningCount); err != nil {
		t.Fatalf("query pg_listening_channels: %v", err)
	}
	if listeningCount != 0 {
		t.Fatalf("expected 0 lingering LISTEN channels on released pooled conn, got %d", listeningCount)
	}
}

func TestDefaultQueuesIncludesKBGardener(t *testing.T) {
	dq := DefaultQueues()
	qc, ok := dq[QueueKBGardener]
	if !ok {
		t.Fatalf("expected DefaultQueues() to include %q, got %+v", QueueKBGardener, dq)
	}
	if qc.MaxWorkers != 4 {
		t.Fatalf("DefaultQueues()[%q].MaxWorkers = %d, want 4", QueueKBGardener, qc.MaxWorkers)
	}
}

func TestEnqueueDebouncedSlidingWindowAndRunningConflict(t *testing.T) {
	pool, _ := openTempJobsDB(t)
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	t1 := time.Now().UTC().Add(5 * time.Minute).Truncate(time.Microsecond)
	first, err := EnqueueDebounced(ctx, pool, JobInput{
		Queue:     QueueKBGardener,
		Kind:      "kb.gardener.scan_folder",
		DedupeKey: "gardener:space-1:docs",
		RunAt:     t1,
		Payload:   json.RawMessage(`{"dirty_since":"2026-01-01T00:00:00Z","seq":1}`),
	})
	if err != nil {
		t.Fatalf("first EnqueueDebounced: %v", err)
	}

	// Second debounced enqueue with later RunAt extends run_at and refreshes payload in place.
	t2 := t1.Add(3 * time.Minute)
	second, err := EnqueueDebounced(ctx, pool, JobInput{
		Queue:     QueueKBGardener,
		Kind:      "kb.gardener.scan_folder",
		DedupeKey: "gardener:space-1:docs",
		RunAt:     t2,
		Payload:   json.RawMessage(`{"dirty_since":"2026-01-01T00:00:00Z","seq":2}`),
	})
	if err != nil {
		t.Fatalf("second EnqueueDebounced expected nil error on pending update, got %v", err)
	}
	if second.ID != first.ID {
		t.Fatalf("expected same job ID %s, got %s", first.ID, second.ID)
	}
	if !second.RunAt.Equal(t2) {
		t.Fatalf("expected run_at extended to %v, got %v", t2, second.RunAt)
	}
	var p2 struct {
		Seq int `json:"seq"`
	}
	if err := json.Unmarshal(second.Payload, &p2); err != nil || p2.Seq != 2 {
		t.Fatalf("expected updated payload with seq=2, got %s (err=%v)", string(second.Payload), err)
	}

	// Third debounced enqueue with EARLIER RunAt must keep GREATEST(run_at) while updating payload.
	tEarlier := t1.Add(1 * time.Minute)
	third, err := EnqueueWithOptions(ctx, pool, JobInput{
		Queue:     QueueKBGardener,
		Kind:      "kb.gardener.scan_folder",
		DedupeKey: "gardener:space-1:docs",
		RunAt:     tEarlier,
		Payload:   json.RawMessage(`{"dirty_since":"2026-01-01T00:00:00Z","seq":3}`),
	}, EnqueueOptions{UpdatePendingOnConflict: true})
	if err != nil {
		t.Fatalf("third EnqueueWithOptions: %v", err)
	}
	if third.ID != first.ID || !third.RunAt.Equal(t2) {
		t.Fatalf("expected GREATEST run_at=%v preserved, got id=%s run_at=%v", t2, third.ID, third.RunAt)
	}
	var p3 struct {
		Seq int `json:"seq"`
	}
	if err := json.Unmarshal(third.Payload, &p3); err != nil || p3.Seq != 3 {
		t.Fatalf("expected payload seq=3, got %s (err=%v)", string(third.Payload), err)
	}

	// Once running, EnqueueDebouncedTx must NOT overwrite the running job and must keep tx healthy.
	if _, err := pool.Exec(ctx, `UPDATE fdbase_jobs SET state='running', leased_by='w1' WHERE id=$1`, first.ID); err != nil {
		t.Fatalf("mark running: %v", err)
	}
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatalf("begin tx: %v", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	conflictJob, err := EnqueueDebouncedTx(ctx, tx, JobInput{
		Queue:     QueueKBGardener,
		Kind:      "kb.gardener.scan_folder",
		DedupeKey: "gardener:space-1:docs",
		RunAt:     t2.Add(5 * time.Minute),
		Payload:   json.RawMessage(`{"seq":4}`),
	})
	if !errors.Is(err, ErrDuplicateJob) || conflictJob == nil || conflictJob.ID != first.ID {
		t.Fatalf("expected (first, ErrDuplicateJob) while running, got (%+v, %v)", conflictJob, err)
	}
	var alive int
	if err := tx.QueryRow(ctx, `SELECT 1`).Scan(&alive); err != nil || alive != 1 {
		t.Fatalf("caller tx aborted after running conflict: alive=%d err=%v", alive, err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatalf("commit healthy tx: %v", err)
	}
}

func TestDynamicRegisterAfterStartConsumesQueue(t *testing.T) {
	pool, directPool := openTempJobsDB(t)
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	wp, err := NewWorkerPool(WorkerPoolConfig{
		Pool:         pool,
		DirectPool:   directPool,
		WorkerID:     "worker-dyn-register",
		Channel:      "fdbase_jobs_dyn_reg",
		Queues:       map[string]QueueConfig{QueueRefinery: {MaxWorkers: 1}},
		PollInterval: 5 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewWorkerPool: %v", err)
	}
	if err := wp.Start(ctx); err != nil {
		t.Fatalf("wp.Start: %v", err)
	}
	t.Cleanup(func() {
		stopCtx, stopCancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer stopCancel()
		_ = wp.Stop(stopCtx)
	})
	if err := wp.WaitReady(ctx); err != nil {
		t.Fatalf("wp.WaitReady: %v", err)
	}

	// Register a brand-new queue AFTER Start has already been called.
	handled := make(chan string, 1)
	wp.Register("ext.dynamic.queue", "dyn.task", func(_ context.Context, job *Job) error {
		handled <- job.ID
		return nil
	})

	job, err := wp.Enqueue(ctx, JobInput{
		Queue:   "ext.dynamic.queue",
		Kind:    "dyn.task",
		Payload: json.RawMessage(`{"ok":true}`),
	})
	if err != nil {
		t.Fatalf("wp.Enqueue dynamic queue: %v", err)
	}

	select {
	case gotID := <-handled:
		if gotID != job.ID {
			t.Fatalf("handled job %s, want %s", gotID, job.ID)
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for dynamically registered queue handler after Start()")
	}
}

func waitUntil(t *testing.T, timeout time.Duration, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("condition not met within %v", timeout)
}
