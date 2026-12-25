package jobs

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

const (
	DefaultPollInterval        = 2 * time.Second
	DefaultHealthyPollInterval = 60 * time.Second
	DefaultLeaseDuration       = 60 * time.Second
	DefaultReaperInterval      = 10 * time.Second
	DefaultShutdownTimeout     = 15 * time.Second
	ackTimeout                 = 5 * time.Second
)

// HandlerFunc executes a claimed job. Returning a non-nil error triggers exponential
// backoff retry until max_attempts is reached, at which point the job is discarded.
type HandlerFunc func(ctx context.Context, job *Job) error

// QueueConfig defines per-queue concurrency isolation.
type QueueConfig struct {
	MaxWorkers int
}

// DefaultQueues returns the standard FDBase multi-queue concurrency layout.
func DefaultQueues() map[string]QueueConfig {
	return map[string]QueueConfig{
		QueueRefinery:           {MaxWorkers: 1},
		QueueTableRecalc:        {MaxWorkers: 2},
		QueueHITLResume:         {MaxWorkers: 4},
		QueueWorkflowAsync:      {MaxWorkers: 2},
		QueueMeetingsTranscribe: {MaxWorkers: 2},
		QueueKBGardener:         {MaxWorkers: 4},
	}
}

// WorkerPoolConfig configures a PG17 transactional WorkerPool.
type WorkerPoolConfig struct {
	// Pool executes transactional job claim/ack/nack/reap/stats queries.
	Pool *pgxpool.Pool
	// DirectPool holds the dedicated PG LISTEN connection (Direct DSN). Falls back to Pool if nil.
	DirectPool *pgxpool.Pool
	// WorkerID identifies this worker instance in fdbase_jobs.leased_by.
	WorkerID string
	// Channel is the PG LISTEN/NOTIFY channel name (default: "fdbase_jobs").
	Channel string
	// Queues configures isolated worker slots per queue. Defaults to DefaultQueues() when empty.
	Queues map[string]QueueConfig
	// PollInterval is the fallback polling period per queue when LISTEN is disconnected (default: 2s).
	PollInterval time.Duration
	// HealthyPollInterval is the idle fallback polling period per queue when PG LISTEN is healthy
	// (default: 60s when PollInterval is unset, preserving millisecond NOTIFY wakeup while slashing
	// idle DB polling by 30x).
	HealthyPollInterval time.Duration
	// LeaseDuration is how long a claimed job lease remains valid (default: 60s).
	LeaseDuration time.Duration
	// HeartbeatInterval refreshes active leases while handlers run (default: LeaseDuration/3).
	// Set to a negative duration to disable lease heartbeats.
	HeartbeatInterval time.Duration
	// ReaperInterval controls how often expired running leases are reclaimed (default: 10s).
	ReaperInterval time.Duration
	// ShutdownTimeout bounds Stop() when caller provides a context without deadline (default: 15s).
	ShutdownTimeout time.Duration
	// BackoffBase is the base duration for 2^attempt exponential backoff (default: 1s).
	BackoffBase time.Duration
	// BackoffMax caps exponential backoff delay (default: 5m).
	BackoffMax time.Duration
	// Logger for structured diagnostics (default: slog.Default()).
	Logger *slog.Logger
}

type handlerKey struct {
	queue string
	kind  string
}

// WorkerPool runs isolated per-queue workers backed by PostgreSQL FOR UPDATE SKIP LOCKED,
// dedicated Direct-DSN LISTEN/NOTIFY instant wakeup, fallback polling, and stale lease reaping.
type WorkerPool struct {
	pool              *pgxpool.Pool
	directPool        *pgxpool.Pool
	workerID            string
	channel             string
	pollInterval        time.Duration
	healthyPollInterval time.Duration
	leaseDuration       time.Duration
	heartbeatInterval time.Duration
	reaperInterval    time.Duration
	shutdownTimeout   time.Duration
	backoffBase       time.Duration
	backoffMax        time.Duration
	logger            *slog.Logger

	mu          sync.RWMutex
	queues      map[string]QueueConfig
	wakeChans   map[string]chan struct{}
	handlers    map[handlerKey]HandlerFunc
	started     bool
	stopped     bool
	claimCtx    context.Context
	cancelClaim context.CancelFunc
	cancelExec  context.CancelFunc
	execCtx     context.Context

	bgWG       sync.WaitGroup // listener + reaper + per-queue dispatchers
	inFlightWG sync.WaitGroup // actively executing job handlers

	connected atomic.Bool
	readyOnce sync.Once
	readyCh   chan struct{}
}

// NewWorkerPool constructs a WorkerPool without starting background goroutines yet.
func NewWorkerPool(cfg WorkerPoolConfig) (*WorkerPool, error) {
	if cfg.Pool == nil {
		return nil, ErrNilPool
	}
	directPool := cfg.DirectPool
	if directPool == nil {
		directPool = cfg.Pool
	}
	ch, err := validateChannel(cfg.Channel)
	if err != nil {
		return nil, err
	}
	workerID := strings.TrimSpace(cfg.WorkerID)
	if workerID == "" {
		workerID = defaultWorkerID()
	}

	queues := make(map[string]QueueConfig)
	srcQueues := cfg.Queues
	if len(srcQueues) == 0 {
		srcQueues = DefaultQueues()
	}
	for name, qc := range srcQueues {
		q := strings.TrimSpace(name)
		if q == "" {
			continue
		}
		mw := qc.MaxWorkers
		if mw <= 0 {
			mw = 1
		}
		queues[q] = QueueConfig{MaxWorkers: mw}
	}

	pollInterval := cfg.PollInterval
	if pollInterval <= 0 {
		pollInterval = DefaultPollInterval
	}
	healthyPollInterval := cfg.HealthyPollInterval
	if healthyPollInterval <= 0 {
		if cfg.PollInterval <= 0 {
			healthyPollInterval = DefaultHealthyPollInterval
		} else {
			healthyPollInterval = cfg.PollInterval
		}
	}
	leaseDuration := cfg.LeaseDuration
	if leaseDuration <= 0 {
		leaseDuration = DefaultLeaseDuration
	}
	heartbeatInterval := cfg.HeartbeatInterval
	if heartbeatInterval == 0 {
		heartbeatInterval = leaseDuration / 3
		if heartbeatInterval < 100*time.Millisecond {
			heartbeatInterval = 100 * time.Millisecond
		}
	}
	reaperInterval := cfg.ReaperInterval
	if reaperInterval <= 0 {
		reaperInterval = DefaultReaperInterval
	}
	shutdownTimeout := cfg.ShutdownTimeout
	if shutdownTimeout <= 0 {
		shutdownTimeout = DefaultShutdownTimeout
	}
	backoffBase := cfg.BackoffBase
	if backoffBase <= 0 {
		backoffBase = DefaultBackoffBase
	}
	backoffMax := cfg.BackoffMax
	if backoffMax <= 0 {
		backoffMax = DefaultBackoffMax
	}
	logger := cfg.Logger
	if logger == nil {
		logger = slog.Default()
	}

	return &WorkerPool{
		pool:              cfg.Pool,
		directPool:        directPool,
		workerID:            workerID,
		channel:             ch,
		pollInterval:        pollInterval,
		healthyPollInterval: healthyPollInterval,
		leaseDuration:       leaseDuration,
		heartbeatInterval: heartbeatInterval,
		reaperInterval:    reaperInterval,
		shutdownTimeout:   shutdownTimeout,
		backoffBase:       backoffBase,
		backoffMax:        backoffMax,
		logger:            logger,
		queues:            queues,
		wakeChans:         make(map[string]chan struct{}, len(queues)),
		handlers:          make(map[handlerKey]HandlerFunc),
		readyCh:           make(chan struct{}),
	}, nil
}

// WorkerID returns the identifier written to fdbase_jobs.leased_by.
func (w *WorkerPool) WorkerID() string {
	if w == nil {
		return ""
	}
	return w.workerID
}

// Channel returns the PostgreSQL LISTEN/NOTIFY channel name.
func (w *WorkerPool) Channel() string {
	if w == nil {
		return ""
	}
	return w.channel
}

// Connected reports whether the dedicated PG LISTEN connection is currently active.
func (w *WorkerPool) Connected() bool {
	if w == nil {
		return false
	}
	return w.connected.Load()
}

// EffectivePollInterval returns the active fallback polling interval:
// healthyPollInterval (default 60s) when PG LISTEN is connected and healthy,
// falling back immediately to pollInterval (default 2s) when LISTEN is disconnected.
func (w *WorkerPool) EffectivePollInterval() time.Duration {
	if w == nil {
		return DefaultPollInterval
	}
	if w.connected.Load() {
		return w.healthyPollInterval
	}
	return w.pollInterval
}

// Register binds handler to (queue, kind). Use kind="*" or "" for a queue-wide catch-all handler.
// If queue was not present in WorkerPoolConfig.Queues, Register adds it with MaxWorkers=1;
// when Start has already been called, a dedicated dispatcher goroutine is launched immediately
// so dynamically registered handlers can consume jobs without restarting the pool.
func (w *WorkerPool) Register(queue, kind string, handler HandlerFunc) {
	if w == nil || handler == nil {
		return
	}
	q := strings.TrimSpace(queue)
	k := strings.TrimSpace(kind)
	if q == "" {
		q = "*"
	}
	if k == "" {
		k = "*"
	}
	var (
		launchDispatcher bool
		wakeExisting     bool
		wakeAll          bool
		claimCtx         context.Context
		wakeCh           chan struct{}
	)
	w.mu.Lock()
	w.handlers[handlerKey{queue: q, kind: k}] = handler
	if q != "*" && !w.stopped {
		if _, exists := w.queues[q]; !exists {
			w.queues[q] = QueueConfig{MaxWorkers: 1}
			if w.started && w.claimCtx != nil {
				wakeCh = make(chan struct{}, 1)
				w.wakeChans[q] = wakeCh
				claimCtx = w.claimCtx
				w.bgWG.Add(1)
				launchDispatcher = true
			}
		} else if w.started {
			wakeExisting = true
		}
	} else if q == "*" && w.started && !w.stopped {
		wakeAll = true
	}
	w.mu.Unlock()

	if launchDispatcher {
		go func() {
			defer w.bgWG.Done()
			w.runQueueDispatcher(claimCtx, q, 1, wakeCh)
		}()
	} else if wakeExisting {
		w.signalQueue(q)
	} else if wakeAll {
		w.signalAllQueues()
	}
}

// RegisterQueue binds a queue-wide handler (kind="*") for queue.
func (w *WorkerPool) RegisterQueue(queue string, handler HandlerFunc) {
	w.Register(queue, "*", handler)
}

// Start launches the dedicated LISTEN loop, stale lease reaper, and per-queue dispatchers.
// Calling Start multiple times after already running is a no-op.
func (w *WorkerPool) Start(ctx context.Context) error {
	if w == nil {
		return nil
	}
	w.mu.Lock()
	if w.stopped {
		w.mu.Unlock()
		return ErrPoolClosed
	}
	if w.started {
		w.mu.Unlock()
		return nil
	}

	claimCtx, cancelClaim := context.WithCancel(ctx)
	execCtx, cancelExec := context.WithCancel(context.Background())
	w.claimCtx = claimCtx
	w.cancelClaim = cancelClaim
	w.cancelExec = cancelExec
	w.execCtx = execCtx
	w.started = true

	queueSnapshots := make(map[string]QueueConfig, len(w.queues))
	for q, qc := range w.queues {
		queueSnapshots[q] = qc
		w.wakeChans[q] = make(chan struct{}, 1)
	}
	w.mu.Unlock()

	// 1. Dedicated Direct-DSN LISTEN goroutine.
	w.bgWG.Add(1)
	go func() {
		defer w.bgWG.Done()
		w.runListenLoop(claimCtx)
	}()

	// 2. Stale lease reaper goroutine.
	w.bgWG.Add(1)
	go func() {
		defer w.bgWG.Done()
		w.runReaperLoop(claimCtx)
	}()

	// 3. Per-queue isolated dispatchers.
	for q, qc := range queueSnapshots {
		queueName := q
		maxWorkers := qc.MaxWorkers
		wakeCh := w.wakeChans[queueName]
		w.bgWG.Add(1)
		go func() {
			defer w.bgWG.Done()
			w.runQueueDispatcher(claimCtx, queueName, maxWorkers, wakeCh)
		}()
	}

	return nil
}

// WaitReady blocks until the dedicated PG LISTEN connection has executed LISTEN,
// or until ctx is canceled.
func (w *WorkerPool) WaitReady(ctx context.Context) error {
	if w == nil {
		return nil
	}
	select {
	case <-w.readyCh:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// Stop gracefully shuts down the WorkerPool:
// 1) Stops LISTEN, reaper, and all queue dispatchers (no new jobs claimed);
// 2) Waits for all in-flight job handlers to complete until ctx deadline (or ShutdownTimeout);
// 3) If deadline expires, cancels in-flight handler contexts and waits for clean exit (0 goroutine leaks).
func (w *WorkerPool) Stop(ctx context.Context) error {
	if w == nil {
		return nil
	}
	w.mu.Lock()
	if w.stopped {
		w.mu.Unlock()
		return nil
	}
	w.stopped = true
	started := w.started
	cancelClaim := w.cancelClaim
	cancelExec := w.cancelExec
	w.mu.Unlock()

	if !started {
		return nil
	}

	if ctx == nil {
		ctx = context.Background()
	}
	if _, hasDeadline := ctx.Deadline(); !hasDeadline {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, w.shutdownTimeout)
		defer cancel()
	}

	// Stop claiming new jobs and tear down LISTEN + reaper immediately.
	if cancelClaim != nil {
		cancelClaim()
	}
	w.bgWG.Wait()
	w.connected.Store(false)

	// Wait for in-flight handlers to finish within shutdown window.
	inFlightDone := make(chan struct{})
	go func() {
		w.inFlightWG.Wait()
		close(inFlightDone)
	}()

	var stopErr error
	select {
	case <-inFlightDone:
		if cancelExec != nil {
			cancelExec()
		}
	case <-ctx.Done():
		stopErr = ctx.Err()
		if cancelExec != nil {
			cancelExec()
		}
		<-inFlightDone
	}

	return stopErr
}

// Enqueue inserts a job on this pool's database and notifies this pool's channel.
func (w *WorkerPool) Enqueue(ctx context.Context, in JobInput) (*Job, error) {
	if w == nil {
		return nil, ErrNilPool
	}
	return enqueueWithChannel(ctx, w.pool, in, EnqueueOptions{}, w.channel)
}

// EnqueueWithOptions inserts (or updates when UpdatePendingOnConflict is set) a job
// on this pool's database and notifies this pool's channel.
func (w *WorkerPool) EnqueueWithOptions(ctx context.Context, in JobInput, opts EnqueueOptions) (*Job, error) {
	if w == nil {
		return nil, ErrNilPool
	}
	return enqueueWithChannel(ctx, w.pool, in, opts, w.channel)
}

// EnqueueDebounced enqueues a sliding-window debounced job on this pool's database.
func (w *WorkerPool) EnqueueDebounced(ctx context.Context, in JobInput) (*Job, error) {
	if w == nil {
		return nil, ErrNilPool
	}
	return enqueueWithChannel(ctx, w.pool, in, EnqueueOptions{UpdatePendingOnConflict: true}, w.channel)
}

// EnqueueTx inserts a job within tx and notifies this pool's channel on commit.
func (w *WorkerPool) EnqueueTx(ctx context.Context, tx pgx.Tx, in JobInput) (*Job, error) {
	if w == nil {
		return nil, ErrNilPool
	}
	return enqueueTxWithChannel(ctx, tx, in, EnqueueOptions{}, w.channel)
}

// EnqueueTxWithOptions inserts (or updates when UpdatePendingOnConflict is set) a job
// within tx and notifies this pool's channel on commit.
func (w *WorkerPool) EnqueueTxWithOptions(ctx context.Context, tx pgx.Tx, in JobInput, opts EnqueueOptions) (*Job, error) {
	if w == nil {
		return nil, ErrNilPool
	}
	return enqueueTxWithChannel(ctx, tx, in, opts, w.channel)
}

// EnqueueDebouncedTx enqueues a sliding-window debounced job within tx.
func (w *WorkerPool) EnqueueDebouncedTx(ctx context.Context, tx pgx.Tx, in JobInput) (*Job, error) {
	if w == nil {
		return nil, ErrNilPool
	}
	return enqueueTxWithChannel(ctx, tx, in, EnqueueOptions{UpdatePendingOnConflict: true}, w.channel)
}

// GetJob fetches a job by ID from this pool's database.
func (w *WorkerPool) GetJob(ctx context.Context, jobID string) (*Job, error) {
	if w == nil {
		return nil, ErrNilPool
	}
	return GetJob(ctx, w.pool, jobID)
}

// ListJobs returns recent jobs matching filter from this pool's database.
func (w *WorkerPool) ListJobs(ctx context.Context, filter ListFilter) ([]Job, error) {
	if w == nil {
		return nil, ErrNilPool
	}
	return ListJobs(ctx, w.pool, filter)
}

// RetryDiscarded retries a dead-letter job and wakes workers on this pool's channel.
func (w *WorkerPool) RetryDiscarded(ctx context.Context, jobID string) (*Job, error) {
	if w == nil {
		return nil, ErrNilPool
	}
	return retryDiscardedWithChannel(ctx, w.pool, jobID, w.channel)
}

// Stats returns the live per-queue snapshot, ensuring every configured queue is represented
// even when its current row count is zero.
func (w *WorkerPool) Stats(ctx context.Context) (*StatsSnapshot, error) {
	if w == nil {
		return nil, ErrNilPool
	}
	snap, err := Stats(ctx, w.pool)
	if err != nil {
		return nil, err
	}
	w.mu.RLock()
	for q := range w.queues {
		if _, ok := snap.Queues[q]; !ok {
			snap.Queues[q] = QueueStats{Queue: q}
		}
	}
	w.mu.RUnlock()
	return snap, nil
}

// ReapStaleLeases reclaims expired 'running' jobs whose leased_until <= now().
// Jobs with remaining attempts transition to 'retryable' (run_at = now()) and trigger NOTIFY;
// jobs that already exhausted max_attempts transition to 'discarded'.
// Returns the total number of reclaimed jobs.
func (w *WorkerPool) ReapStaleLeases(ctx context.Context) (int64, error) {

	const reapSQL = `
WITH reaped AS (
    UPDATE fdbase_jobs
    SET state = CASE
            WHEN attempt >= max_attempts THEN 'discarded'
            ELSE 'retryable'
        END,
        run_at = CASE
            WHEN attempt >= max_attempts THEN run_at
            ELSE now()
        END,
        leased_by = NULL,
        leased_until = NULL,
        last_error = CASE
            WHEN COALESCE(last_error, '') = '' THEN 'lease expired (worker crashed or timed out)'
            ELSE last_error
        END,
        updated_at = now()
    WHERE state = 'running'
      AND leased_until IS NOT NULL
      AND leased_until <= now()
    RETURNING queue, state
)
SELECT queue, state, COUNT(*)
FROM reaped
GROUP BY queue, state`

	rows, err := w.pool.Query(ctx, reapSQL)
	if err != nil {
		return 0, fmt.Errorf("jobs: reap stale leases: %w", err)
	}
	defer rows.Close()

	var total int64
	retryQueues := make([]string, 0)
	for rows.Next() {
		var queue, state string
		var count int64
		if err := rows.Scan(&queue, &state, &count); err != nil {
			return total, fmt.Errorf("jobs: scan reaped leases: %w", err)
		}
		total += count
		if state == StateRetryable {
			retryQueues = append(retryQueues, queue)
		}
	}
	if err := rows.Err(); err != nil {
		return total, fmt.Errorf("jobs: iterate reaped leases: %w", err)
	}

	for _, q := range retryQueues {
		if _, err := w.pool.Exec(ctx, "SELECT pg_notify($1, $2)", w.channel, q); err != nil {
			w.logger.Warn("jobs reaper failed to send pg_notify", "queue", q, "error", err)
		}
		w.signalQueue(q)
	}
	if total > 0 {
		w.logger.Warn("jobs reaper reclaimed stale running leases",
			"worker_id", w.workerID,
			"reclaimed_count", total,
			"retry_queues", retryQueues,
		)
	}
	return total, nil
}

func (w *WorkerPool) runListenLoop(ctx context.Context) {
	backoff := 100 * time.Millisecond
	const maxBackoff = 5 * time.Second

	for {
		if ctx.Err() != nil {
			w.connected.Store(false)
			return
		}

		connectedOnce, err := w.listenOnce(ctx)
		wasConnected := w.connected.Swap(false)
		if wasConnected {
			// Immediately wake queue dispatchers so any 60s healthy timer switches back to 2s fallback.
			w.signalAllQueues()
		}
		if ctx.Err() != nil {
			return
		}
		if connectedOnce {
			backoff = 100 * time.Millisecond
		}
		if err != nil {
			w.logger.Warn("jobs LISTEN connection interrupted; reconnecting",
				"worker_id", w.workerID,
				"channel", w.channel,
				"backoff", backoff.String(),
				"error", err,
			)
		}

		timer := time.NewTimer(backoff)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
		backoff *= 2
		if backoff > maxBackoff {
			backoff = maxBackoff
		}
	}
}

func (w *WorkerPool) listenOnce(ctx context.Context) (connectedOnce bool, retErr error) {
	conn, err := w.directPool.Acquire(ctx)
	if err != nil {
		return false, err
	}
	listened := false
	defer func() {
		cleanupCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		needClose := conn.Conn().IsClosed() ||
			(retErr != nil && !errors.Is(retErr, context.Canceled) && !errors.Is(retErr, context.DeadlineExceeded))
		if listened && !needClose {
			if _, unlistenErr := conn.Exec(cleanupCtx, "UNLISTEN *"); unlistenErr != nil {
				needClose = true
			}
		}
		if needClose {
			_ = conn.Conn().Close(cleanupCtx)
		}
		conn.Release()
	}()

	// w.channel is validated as a safe SQL identifier by validateChannel.
	if _, err := conn.Exec(ctx, "LISTEN "+w.channel); err != nil {
		return false, err
	}
	listened = true

	w.connected.Store(true)
	w.readyOnce.Do(func() { close(w.readyCh) })
	// Wake all queues once after (re)connect in case notifications were missed while disconnected.
	w.signalAllQueues()

	for {
		notif, err := conn.Conn().WaitForNotification(ctx)
		if err != nil {
			return true, err
		}
		if notif == nil {
			continue
		}
		targetQueue := strings.TrimSpace(notif.Payload)
		if targetQueue == "" || targetQueue == "*" {
			w.signalAllQueues()
		} else {
			w.signalQueue(targetQueue)
		}
	}
}

func (w *WorkerPool) runReaperLoop(ctx context.Context) {
	ticker := time.NewTicker(w.reaperInterval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if _, err := w.ReapStaleLeases(ctx); err != nil && ctx.Err() == nil {
				w.logger.Warn("jobs stale lease reaper tick failed",
					"worker_id", w.workerID,
					"error", err,
				)
			}
		}
	}
}

func (w *WorkerPool) runQueueDispatcher(ctx context.Context, queue string, maxWorkers int, wakeCh <-chan struct{}) {
	sem := make(chan struct{}, maxWorkers)
	timer := time.NewTimer(w.EffectivePollInterval())
	if !timer.Stop() {
		select {
		case <-timer.C:
		default:
		}
	}
	defer timer.Stop()

	sleepUntilWakeOrPoll := func() bool {
		timer.Reset(w.EffectivePollInterval())
		select {
		case <-ctx.Done():
			if !timer.Stop() {
				select {
				case <-timer.C:
				default:
				}
			}
			return false
		case <-wakeCh:
			if !timer.Stop() {
				select {
				case <-timer.C:
				default:
				}
			}
			return true
		case <-timer.C:
			return true
		}
	}

	// Immediate initial check on startup so pre-existing pending jobs don't wait for pollInterval.
	for {
		// Wait for a free concurrency slot (or shutdown).
		select {
		case <-ctx.Done():
			return
		case sem <- struct{}{}:
		}

		// Re-check shutdown right after acquiring slot.
		if ctx.Err() != nil {
			<-sem
			return
		}

		job, err := w.claimOne(ctx, queue)
		if err != nil {
			<-sem
			if ctx.Err() != nil {
				return
			}
			w.logger.Warn("jobs claim failed",
				"worker_id", w.workerID,
				"queue", queue,
				"error", err,
			)
			if !sleepUntilWakeOrPoll() {
				return
			}
			continue
		}

		if job == nil {
			// No ready job right now; release slot and sleep until NOTIFY or adaptive fallback poll.
			<-sem
			if !sleepUntilWakeOrPoll() {
				return
			}
			continue
		}

		// Dispatch claimed job on a tracked goroutine; immediately loop to fill remaining slots.
		w.inFlightWG.Add(1)
		go func(j *Job) {
			defer func() {
				<-sem
				w.signalQueue(queue)
				w.inFlightWG.Done()
			}()
			w.executeJob(j)
		}(job)
	}
}

func (w *WorkerPool) claimOne(ctx context.Context, queue string) (*Job, error) {
	leaseMS := w.leaseDuration.Milliseconds()
	if leaseMS <= 0 {
		leaseMS = 1000
	}

	const claimSQL = `
UPDATE fdbase_jobs
SET state = 'running',
    attempt = attempt + 1,
    leased_by = $1,
    leased_until = now() + ($3::bigint * interval '1 millisecond'),
    updated_at = now()
WHERE id = (
    SELECT id
    FROM fdbase_jobs
    WHERE queue = $2
      AND state IN ('pending', 'retryable')
      AND run_at <= now()
    ORDER BY priority DESC, run_at ASC
    LIMIT 1
    FOR UPDATE SKIP LOCKED
)
RETURNING ` + jobSelectColumns

	job, err := scanJob(w.pool.QueryRow(ctx, claimSQL, w.workerID, queue, leaseMS))
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return job, nil
}

func (w *WorkerPool) executeJob(job *Job) {
	w.mu.RLock()
	execCtx := w.execCtx
	w.mu.RUnlock()
	if execCtx == nil {
		execCtx = context.Background()
	}

	jobCtx, cancelJob := context.WithCancel(execCtx)
	defer cancelJob()

	handler := w.lookupHandler(job.Queue, job.Kind)

	// Start lease heartbeat while handler runs so long jobs never get falsely reaped,
	// and immediately cancel jobCtx if the lease row is lost or reclaimed (RowsAffected == 0).
	var leaseLost atomic.Bool
	hbStop := make(chan struct{})
	var hbWG sync.WaitGroup
	if w.heartbeatInterval > 0 && w.heartbeatInterval < w.leaseDuration {
		hbWG.Add(1)
		go func() {
			defer hbWG.Done()
			w.runLeaseHeartbeat(hbStop, job.ID, func() {
				leaseLost.Store(true)
				cancelJob()
			})
		}()
	}

	var runErr error
	if handler == nil {
		runErr = fmt.Errorf("jobs: no handler registered for queue=%q kind=%q", job.Queue, job.Kind)
	} else {
		runErr = w.safeInvoke(jobCtx, handler, job)
	}

	close(hbStop)
	hbWG.Wait()

	if leaseLost.Load() {
		return
	}

	// Always persist final state with a fresh bounded context so graceful shutdown commits ack/nack.
	ackCtx, cancel := context.WithTimeout(context.Background(), ackTimeout)
	defer cancel()

	if runErr == nil {
		if err := w.markCompleted(ackCtx, job.ID); err != nil {
			w.logger.Error("jobs failed to mark job completed",
				"worker_id", w.workerID,
				"job_id", job.ID,
				"queue", job.Queue,
				"error", err,
			)
		}
		return
	}

	if err := w.markFailed(ackCtx, job, runErr); err != nil {
		w.logger.Error("jobs failed to mark job retryable/discarded",
			"worker_id", w.workerID,
			"job_id", job.ID,
			"queue", job.Queue,
			"attempt", job.Attempt,
			"max_attempts", job.MaxAttempts,
			"error", err,
		)
	}
}

func (w *WorkerPool) runLeaseHeartbeat(stop <-chan struct{}, jobID string, onLeaseLost func()) {
	ticker := time.NewTicker(w.heartbeatInterval)
	defer ticker.Stop()

	leaseMS := w.leaseDuration.Milliseconds()
	if leaseMS <= 0 {
		leaseMS = 1000
	}

	const renewSQL = `
UPDATE fdbase_jobs
SET leased_until = now() + ($3::bigint * interval '1 millisecond'),
    updated_at = now()
WHERE id = $1
  AND state = 'running'
  AND leased_by = $2`

	for {
		select {
		case <-stop:
			return
		case <-ticker.C:
			hbCtx, cancel := context.WithTimeout(context.Background(), ackTimeout)
			tag, err := w.pool.Exec(hbCtx, renewSQL, jobID, w.workerID, leaseMS)
			cancel()
			if err != nil {
				w.logger.Warn("jobs lease heartbeat renewal failed",
					"worker_id", w.workerID,
					"job_id", jobID,
					"error", err,
				)
				continue
			}
			if tag.RowsAffected() == 0 {
				w.logger.Warn("jobs lease lost or reclaimed; cancelling in-flight execution",
					"worker_id", w.workerID,
					"job_id", jobID,
				)
				if onLeaseLost != nil {
					onLeaseLost()
				}
				return
			}
		}
	}
}

func (w *WorkerPool) markCompleted(ctx context.Context, jobID string) error {
	const sql = `
UPDATE fdbase_jobs
SET state = 'completed',
    leased_by = NULL,
    leased_until = NULL,
    last_error = NULL,
    completed_at = now(),
    updated_at = now()
WHERE id = $1
  AND state = 'running'
  AND leased_by = $2`

	_, err := w.pool.Exec(ctx, sql, jobID, w.workerID)
	return err
}

func (w *WorkerPool) markFailed(ctx context.Context, job *Job, runErr error) error {
	errMsg := strings.TrimSpace(runErr.Error())
	if len(errMsg) > 4096 {
		errMsg = errMsg[:4096]
	}

	if job.Attempt >= job.MaxAttempts {
		const discardSQL = `
UPDATE fdbase_jobs
SET state = 'discarded',
    leased_by = NULL,
    leased_until = NULL,
    last_error = $3,
    updated_at = now()
WHERE id = $1
  AND state = 'running'
  AND leased_by = $2`
		_, err := w.pool.Exec(ctx, discardSQL, job.ID, w.workerID, errMsg)
		return err
	}

	delay := CalculateBackoff(job.Attempt, w.backoffBase, w.backoffMax)
	delayMS := delay.Milliseconds()
	if delayMS <= 0 {
		delayMS = 1
	}

	const retrySQL = `
UPDATE fdbase_jobs
SET state = 'retryable',
    run_at = now() + ($4::bigint * interval '1 millisecond'),
    leased_by = NULL,
    leased_until = NULL,
    last_error = $3,
    updated_at = now()
WHERE id = $1
  AND state = 'running'
  AND leased_by = $2`

	_, err := w.pool.Exec(ctx, retrySQL, job.ID, w.workerID, errMsg, delayMS)
	if err == nil && delay < w.healthyPollInterval {
		q := job.Queue
		time.AfterFunc(delay+25*time.Millisecond, func() {
			w.mu.RLock()
			stopped := w.stopped
			w.mu.RUnlock()
			if !stopped {
				w.signalQueue(q)
			}
		})
	}
	return err
}

func (w *WorkerPool) lookupHandler(queue, kind string) HandlerFunc {
	w.mu.RLock()
	defer w.mu.RUnlock()

	if h, ok := w.handlers[handlerKey{queue: queue, kind: kind}]; ok {
		return h
	}
	if h, ok := w.handlers[handlerKey{queue: queue, kind: "*"}]; ok {
		return h
	}
	if h, ok := w.handlers[handlerKey{queue: "*", kind: kind}]; ok {
		return h
	}
	if h, ok := w.handlers[handlerKey{queue: "*", kind: "*"}]; ok {
		return h
	}
	return nil
}

func (w *WorkerPool) safeInvoke(ctx context.Context, h HandlerFunc, job *Job) (err error) {
	defer func() {
		if r := recover(); r != nil {
			err = fmt.Errorf("jobs: handler panic: %v", r)
		}
	}()
	return h(ctx, job)
}

func (w *WorkerPool) signalQueue(queue string) {
	w.mu.RLock()
	ch, ok := w.wakeChans[queue]
	w.mu.RUnlock()
	if !ok || ch == nil {
		return
	}
	select {
	case ch <- struct{}{}:
	default:
	}
}

func (w *WorkerPool) signalAllQueues() {
	w.mu.RLock()
	defer w.mu.RUnlock()
	for _, ch := range w.wakeChans {
		select {
		case ch <- struct{}{}:
		default:
		}
	}
}

func defaultWorkerID() string {
	host, err := os.Hostname()
	if err != nil || strings.TrimSpace(host) == "" {
		host = "fdbase"
	}
	var rnd [4]byte
	_, _ = rand.Read(rnd[:])
	return fmt.Sprintf("%s-%s", host, hex.EncodeToString(rnd[:]))
}
