package jobs

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"net/url"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
)

func TestJobsNilGuardsAndBackoffValidation(t *testing.T) {
	ctx := context.Background()

	// CalculateBackoff default & edge cases.
	if d := CalculateBackoff(0, 0, 0); d != 2*DefaultBackoffBase {
		t.Fatalf("CalculateBackoff(0,0,0) = %v, want %v", d, 2*DefaultBackoffBase)
	}
	if d := CalculateBackoff(1, 5*time.Second, 3*time.Second); d != 3*time.Second {
		t.Fatalf("CalculateBackoff cap when base>max = %v, want 3s", d)
	}
	if _, err := validateChannel("1digit"); !errors.Is(err, ErrInvalidChannel) {
		t.Fatalf("leading digit channel expected ErrInvalidChannel, got %v", err)
	}
	if _, err := validateChannel(strings.Repeat("a", 64)); !errors.Is(err, ErrInvalidChannel) {
		t.Fatalf("64-char channel expected ErrInvalidChannel, got %v", err)
	}
	if err := EnsureSchema(ctx, nil); !errors.Is(err, ErrNilPool) {
		t.Fatalf("EnsureSchema(nil) expected ErrNilPool, got %v", err)
	}
	if _, err := NewWorkerPool(WorkerPoolConfig{}); !errors.Is(err, ErrNilPool) {
		t.Fatalf("NewWorkerPool(nil pool) expected ErrNilPool, got %v", err)
	}
	if _, err := NewWorkerPool(WorkerPoolConfig{Pool: new(pgxpool.Pool), Channel: "bad-ch!"}); !errors.Is(err, ErrInvalidChannel) {
		t.Fatalf("NewWorkerPool invalid channel: %v", err)
	}

	// Nil *WorkerPool guards.
	var nilWP *WorkerPool
	if nilWP.WorkerID() != "" || nilWP.Channel() != "" || nilWP.Connected() || nilWP.EffectivePollInterval() != DefaultPollInterval {
		t.Fatalf("unexpected nil WorkerPool accessors")
	}
	nilWP.Register("q", "k", func(context.Context, *Job) error { return nil })
	if err := nilWP.Start(ctx); err != nil {
		t.Fatalf("nil Start: %v", err)
	}
	if err := nilWP.WaitReady(ctx); err != nil {
		t.Fatalf("nil WaitReady: %v", err)
	}
	if err := nilWP.Stop(ctx); err != nil {
		t.Fatalf("nil Stop: %v", err)
	}
	if _, err := nilWP.Enqueue(ctx, JobInput{}); !errors.Is(err, ErrNilPool) {
		t.Fatalf("nil Enqueue: %v", err)
	}
	if _, err := nilWP.EnqueueTx(ctx, nil, JobInput{}); !errors.Is(err, ErrNilPool) {
		t.Fatalf("nil EnqueueTx: %v", err)
	}
	if _, err := nilWP.GetJob(ctx, uuid.NewString()); !errors.Is(err, ErrNilPool) {
		t.Fatalf("nil GetJob: %v", err)
	}
	if _, err := nilWP.ListJobs(ctx, ListFilter{}); !errors.Is(err, ErrNilPool) {
		t.Fatalf("nil ListJobs: %v", err)
	}
	if _, err := nilWP.RetryDiscarded(ctx, uuid.NewString()); !errors.Is(err, ErrNilPool) {
		t.Fatalf("nil RetryDiscarded: %v", err)
	}
	if _, err := nilWP.Stats(ctx); !errors.Is(err, ErrNilPool) {
		t.Fatalf("nil Stats: %v", err)
	}
}

func TestJobsPG17_LifecyclePanicRetryTimeoutAndReconnect(t *testing.T) {
	baseDSN := strings.TrimSpace(os.Getenv("FDBASE_DATABASE_URL"))
	if baseDSN == "" {
		baseDSN = strings.TrimSpace(os.Getenv("DATABASE_URL"))
	}
	if baseDSN == "" {
		t.Skip("DATABASE_URL not set; skipping PG17 jobs coverage test")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	adminPool, err := pgxpool.New(ctx, baseDSN)
	if err != nil {
		t.Fatalf("connect PG17: %v", err)
	}
	var rnd [4]byte
	_, _ = rand.Read(rnd[:])
	tempDB := "fdbase_jobscov_" + hex.EncodeToString(rnd[:])
	if _, err := adminPool.Exec(ctx, fmt.Sprintf(`CREATE DATABASE %s`, tempDB)); err != nil {
		adminPool.Close()
		t.Fatalf("CREATE DATABASE %s: %v", tempDB, err)
	}
	t.Cleanup(func() {
		defer adminPool.Close()
		cleanCtx, cleanCancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cleanCancel()
		_, _ = adminPool.Exec(cleanCtx, fmt.Sprintf(`DROP DATABASE IF EXISTS %s WITH (FORCE)`, tempDB))
	})

	u, err := url.Parse(baseDSN)
	if err != nil {
		t.Fatal(err)
	}
	u.Path = "/" + tempDB
	pool, err := pgxpool.New(ctx, u.String())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	if err := EnsureSchema(ctx, pool); err != nil {
		t.Fatalf("EnsureSchema: %v", err)
	}

	// Stop-before-Start + Start-after-Stop lifecycle check.
	wpClosed, err := NewWorkerPool(WorkerPoolConfig{Pool: pool, Channel: "fdbase_jobs_cov_closed"})
	if err != nil {
		t.Fatal(err)
	}
	if wpClosed.WorkerID() == "" || wpClosed.Channel() != "fdbase_jobs_cov_closed" {
		t.Fatalf("unexpected worker metadata: id=%q ch=%q", wpClosed.WorkerID(), wpClosed.Channel())
	}
	cCtx, cCancel := context.WithCancel(ctx)
	cCancel()
	if err := wpClosed.WaitReady(cCtx); !errors.Is(err, context.Canceled) {
		t.Fatalf("WaitReady before Start with canceled ctx: %v", err)
	}
	if err := wpClosed.Stop(ctx); err != nil {
		t.Fatalf("Stop before Start: %v", err)
	}
	if err := wpClosed.Stop(ctx); err != nil {
		t.Fatalf("second Stop idempotent: %v", err)
	}
	if err := wpClosed.Start(ctx); !errors.Is(err, ErrPoolClosed) {
		t.Fatalf("Start after Stop expected ErrPoolClosed, got %v", err)
	}

	// Queue validation & error paths: GetJob, ListJobs clamping, RetryDiscarded, EnqueueTx.
	if _, err := GetJob(ctx, pool, "not-a-uuid"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("GetJob invalid uuid: %v", err)
	}
	if _, err := GetJob(ctx, pool, uuid.NewString()); !errors.Is(err, ErrJobNotFound) {
		t.Fatalf("GetJob missing: %v", err)
	}
	if _, err := RetryDiscarded(ctx, pool, "bad"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("RetryDiscarded invalid uuid: %v", err)
	}
	if _, err := RetryDiscarded(ctx, pool, uuid.NewString()); !errors.Is(err, ErrJobNotFound) {
		t.Fatalf("RetryDiscarded missing: %v", err)
	}

	wp, err := NewWorkerPool(WorkerPoolConfig{
		Pool:                pool,
		Channel:             "fdbase_jobs_cov_live",
		PollInterval:        100 * time.Millisecond,
		HealthyPollInterval: 5 * time.Second,
		ReaperInterval:      150 * time.Millisecond,
		BackoffBase:         20 * time.Millisecond,
		BackoffMax:          100 * time.Millisecond,
		ShutdownTimeout:     2 * time.Second,
		Queues: map[string]QueueConfig{
			"q_main":  {MaxWorkers: 2},
			"q_empty": {MaxWorkers: 1},
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	// Register handlers: panic handler, wildcard handler, and slow cancelable handler.
	var wildcardHandled atomic.Int32
	slowStarted := make(chan struct{}, 1)
	slowCanceled := make(chan struct{}, 1)

	wp.Register("q_main", "panic_job", func(context.Context, *Job) error {
		panic("boom handler panic")
	})
	wp.Register("q_main", "slow_job", func(hCtx context.Context, _ *Job) error {
		select {
		case slowStarted <- struct{}{}:
		default:
		}
		<-hCtx.Done()
		select {
		case slowCanceled <- struct{}{}:
		default:
		}
		return hCtx.Err()
	})
	wp.Register("", "", func(context.Context, *Job) error {
		wildcardHandled.Add(1)
		return nil
	})
	wp.Register("q_dyn", "ok", func(context.Context, *Job) error {
		wildcardHandled.Add(1)
		return nil
	})

	// Test EnqueueTx through WorkerPool + RetryDiscarded on pending job (ErrNotDiscarded).
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	txJob, err := wp.EnqueueTx(ctx, tx, JobInput{Queue: "q_dyn", Kind: "ok", DedupeKey: "uk-cov-1"})
	if err != nil {
		_ = tx.Rollback(ctx)
		t.Fatalf("wp.EnqueueTx: %v", err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := RetryDiscarded(ctx, pool, txJob.ID); !errors.Is(err, ErrNotDiscarded) {
		t.Fatalf("RetryDiscarded on pending job expected ErrNotDiscarded, got %v", err)
	}
	// ListJobs limit clamping (0 -> default, >MaxListLimit -> MaxListLimit).
	if list, err := ListJobs(ctx, pool, ListFilter{Limit: 0}); err != nil || len(list) == 0 {
		t.Fatalf("ListJobs default limit: len=%d err=%v", len(list), err)
	}
	if list, err := ListJobs(ctx, pool, ListFilter{Limit: MaxListLimit + 50}); err != nil || len(list) == 0 {
		t.Fatalf("ListJobs clamped max limit: len=%d err=%v", len(list), err)
	}

	if err := wp.Start(ctx); err != nil {
		t.Fatalf("wp.Start: %v", err)
	}
	// Second Start is idempotent.
	if err := wp.Start(ctx); err != nil {
		t.Fatalf("second wp.Start: %v", err)
	}
	if err := wp.WaitReady(ctx); err != nil {
		t.Fatalf("wp.WaitReady: %v", err)
	}
	if !wp.Connected() {
		t.Fatalf("expected wp.Connected() == true")
	}

	// Enqueue panicking job with MaxAttempts=1 -> becomes discarded, then RetryDiscarded resets it!
	panicJob, err := wp.Enqueue(ctx, JobInput{Queue: "q_main", Kind: "panic_job", MaxAttempts: 1})
	if err != nil {
		t.Fatal(err)
	}
	// Enqueue unknown kind -> caught by global ("*", "*") wildcard handler!
	if _, err := wp.Enqueue(ctx, JobInput{Queue: "q_main", Kind: "any_unregistered_kind"}); err != nil {
		t.Fatal(err)
	}

	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		j, err := wp.GetJob(ctx, panicJob.ID)
		if err == nil && j.State == StateDiscarded && wildcardHandled.Load() >= 2 {
			break
		}
		time.Sleep(30 * time.Millisecond)
	}
	pj, err := wp.GetJob(ctx, panicJob.ID)
	if err != nil || pj.State != StateDiscarded || !strings.Contains(pj.LastError, "panic") {
		t.Fatalf("expected panicked job discarded with panic message, got (%+v, %v)", pj, err)
	}
	if wildcardHandled.Load() < 2 {
		t.Fatalf("expected both txJob and global wildcard job handled, got %d", wildcardHandled.Load())
	}

	// Package-level RetryDiscarded works on the discarded job.
	retried, err := RetryDiscarded(ctx, pool, panicJob.ID)
	if err != nil || retried.State != StatePending || retried.Attempt != 0 {
		t.Fatalf("RetryDiscarded failed: (%+v, %v)", retried, err)
	}

	// Stats includes zero-count configured queue ("q_empty").
	stats, err := wp.Stats(ctx)
	if err != nil {
		t.Fatalf("wp.Stats: %v", err)
	}
	if _, ok := stats.Queues["q_empty"]; !ok {
		t.Fatalf("expected zero-count configured queue q_empty in Stats: %+v", stats.Queues)
	}

	// Force-terminate LISTEN backend connection in PG17 -> verify runListenLoop reconnects!
	if _, err := adminPool.Exec(ctx, `
		SELECT pg_terminate_backend(pid)
		FROM pg_stat_activity
		WHERE datname = $1 AND query ILIKE 'LISTEN fdbase_jobs_cov_live%'
	`, tempDB); err != nil {
		t.Fatalf("terminate LISTEN backend: %v", err)
	}
	beforeRecon := wildcardHandled.Load()
	reconDeadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(reconDeadline) {
		if wp.Connected() {
			if _, err := wp.Enqueue(ctx, JobInput{Queue: "q_main", Kind: "after_reconnect"}); err == nil {
				break
			}
		}
		time.Sleep(50 * time.Millisecond)
	}
	for time.Now().Before(reconDeadline) && wildcardHandled.Load() == beforeRecon {
		time.Sleep(30 * time.Millisecond)
	}
	if wildcardHandled.Load() <= beforeRecon {
		t.Fatalf("WorkerPool did not recover and process job after LISTEN reconnect")
	}

	// Graceful Stop timeout path: enqueue slow_job, wait for it to start, Stop with 50ms deadline -> cancels in-flight ctx cleanly!
	if _, err := wp.Enqueue(ctx, JobInput{Queue: "q_main", Kind: "slow_job"}); err != nil {
		t.Fatal(err)
	}
	select {
	case <-slowStarted:
	case <-time.After(3 * time.Second):
		t.Fatalf("slow_job did not start")
	}
	stopCtx, stopCancel := context.WithTimeout(ctx, 50*time.Millisecond)
	defer stopCancel()
	if err := wp.Stop(stopCtx); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expected DeadlineExceeded on Stop with active slow_job, got %v", err)
	}
	select {
	case <-slowCanceled:
	case <-time.After(2 * time.Second):
		t.Fatalf("slow_job context was not canceled after Stop deadline")
	}
}
