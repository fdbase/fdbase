package jobs

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

const (
	// NotifyChannel is the default PostgreSQL LISTEN/NOTIFY channel for job wakeups.
	NotifyChannel = "fdbase_jobs"

	// Canonical job states persisted in fdbase_jobs.state.
	StatePending   = "pending"
	StateRunning   = "running"
	StateCompleted = "completed"
	StateRetryable = "retryable"
	StateDiscarded = "discarded"

	// Standard FDBase background queue names.
	QueueRefinery           = "refinery"
	QueueTableRecalc        = "table_recalc"
	QueueHITLResume         = "hitl_resume"
	QueueWorkflowAsync      = "workflow_async"
	QueueMeetingsTranscribe = "meetings_transcribe"
	QueueKBGardener         = "ext.kb.gardener"

	DefaultMaxAttempts = 5
	DefaultBackoffBase = time.Second
	DefaultBackoffMax  = 5 * time.Minute
	DefaultListLimit   = 50
	MaxListLimit       = 500
)

var (
	ErrNilPool        = errors.New("jobs: pgxpool.Pool is required")
	ErrNilTx          = errors.New("jobs: pgx.Tx is required")
	ErrInvalidInput   = errors.New("jobs: invalid job input")
	ErrDuplicateJob   = errors.New("jobs: active job with same dedupe_key already exists")
	ErrJobNotFound    = errors.New("jobs: job not found")
	ErrNotDiscarded   = errors.New("jobs: job is not in discarded state")
	ErrPoolClosed     = errors.New("jobs: worker pool is closed")
	ErrInvalidChannel = errors.New("jobs: invalid PG LISTEN/NOTIFY channel")
)

// Job represents a persistent transactional job row in fdbase_jobs.
type Job struct {
	ID          string          `json:"id"`
	Queue       string          `json:"queue"`
	Kind        string          `json:"kind"`
	Payload     json.RawMessage `json:"payload"`
	State       string          `json:"state"`
	Priority    int             `json:"priority"`
	Attempt     int             `json:"attempt"`
	MaxAttempts int             `json:"max_attempts"`
	RunAt       time.Time       `json:"run_at"`
	LeasedBy    string          `json:"leased_by,omitempty"`
	LeasedUntil *time.Time      `json:"leased_until,omitempty"`
	DedupeKey   string          `json:"dedupe_key,omitempty"`
	LastError   string          `json:"last_error,omitempty"`
	CreatedAt   time.Time       `json:"created_at"`
	UpdatedAt   time.Time       `json:"updated_at"`
	CompletedAt *time.Time      `json:"completed_at,omitempty"`
}

// JobInput describes a new job to enqueue.
type JobInput struct {
	Queue       string          `json:"queue"`
	Kind        string          `json:"kind"`
	Payload     json.RawMessage `json:"payload,omitempty"`
	Priority    int             `json:"priority,omitempty"`
	MaxAttempts int             `json:"max_attempts,omitempty"`
	RunAt       time.Time       `json:"run_at,omitempty"`
	DedupeKey   string          `json:"dedupe_key,omitempty"`
}

// EnqueueOptions configures optional enqueue behavior such as sliding-window debounce.
type EnqueueOptions struct {
	// UpdatePendingOnConflict enables sliding-window debounce for jobs sharing (queue, dedupe_key):
	// when a conflicting row is still 'pending', it updates run_at = GREATEST(existing, new),
	// payload = new, and updated_at = now() in place without returning ErrDuplicateJob or
	// rolling back the transaction. If the existing row is already 'running' or 'retryable',
	// it is left untouched and (existingJob, ErrDuplicateJob) is returned.
	UpdatePendingOnConflict bool
}

// QueueStats aggregates job counts by state for a single queue (or global total).
type QueueStats struct {
	Queue     string `json:"queue"`
	Pending   int64  `json:"pending"`
	Running   int64  `json:"running"`
	Retryable int64  `json:"retryable"`
	Completed int64  `json:"completed"`
	Discarded int64  `json:"discarded"`
	Total     int64  `json:"total"`
}

// StatsSnapshot is a point-in-time snapshot of all queue depths and job states.
type StatsSnapshot struct {
	Queues      map[string]QueueStats `json:"queues"`
	Total       QueueStats            `json:"total"`
	CollectedAt time.Time             `json:"collected_at"`
}

// ListFilter filters jobs returned by ListJobs.
type ListFilter struct {
	Queue string
	State string
	Limit int
}

const jobSelectColumns = `id::text, queue, kind, payload, state, priority, attempt, max_attempts,
       run_at, COALESCE(leased_by, ''), leased_until, COALESCE(dedupe_key, ''),
       COALESCE(last_error, ''), created_at, updated_at, completed_at`

func scanJob(row pgx.Row) (*Job, error) {
	var j Job
	var payload []byte
	err := row.Scan(
		&j.ID,
		&j.Queue,
		&j.Kind,
		&payload,
		&j.State,
		&j.Priority,
		&j.Attempt,
		&j.MaxAttempts,
		&j.RunAt,
		&j.LeasedBy,
		&j.LeasedUntil,
		&j.DedupeKey,
		&j.LastError,
		&j.CreatedAt,
		&j.UpdatedAt,
		&j.CompletedAt,
	)
	if err != nil {
		return nil, err
	}
	if len(payload) == 0 {
		j.Payload = json.RawMessage(`{}`)
	} else {
		j.Payload = json.RawMessage(payload)
	}
	return &j, nil
}

func normalizeJobInput(in JobInput) (JobInput, error) {
	in.Queue = strings.TrimSpace(in.Queue)
	in.Kind = strings.TrimSpace(in.Kind)
	in.DedupeKey = strings.TrimSpace(in.DedupeKey)

	if in.Queue == "" {
		return in, fmt.Errorf("%w: queue is required", ErrInvalidInput)
	}
	if in.Kind == "" {
		return in, fmt.Errorf("%w: kind is required", ErrInvalidInput)
	}
	if in.MaxAttempts <= 0 {
		in.MaxAttempts = DefaultMaxAttempts
	}
	trimmedPayload := bytes.TrimSpace(in.Payload)
	if len(trimmedPayload) == 0 {
		in.Payload = json.RawMessage(`{}`)
	} else {
		if !json.Valid(trimmedPayload) {
			return in, fmt.Errorf("%w: payload must be valid JSON", ErrInvalidInput)
		}
		in.Payload = json.RawMessage(trimmedPayload)
	}
	if !in.RunAt.IsZero() {
		in.RunAt = in.RunAt.UTC()
	}
	return in, nil
}

// Enqueue inserts a job inside its own transaction and sends PG NOTIFY on commit.
// If an active job with the same (queue, dedupe_key) already exists, it returns
// (existingJob, ErrDuplicateJob).
func Enqueue(ctx context.Context, pool *pgxpool.Pool, in JobInput) (*Job, error) {
	return enqueueWithChannel(ctx, pool, in, EnqueueOptions{}, NotifyChannel)
}

// EnqueueWithOptions inserts (or updates when UpdatePendingOnConflict is set) a job
// inside its own transaction and sends PG NOTIFY on commit.
func EnqueueWithOptions(ctx context.Context, pool *pgxpool.Pool, in JobInput, opts EnqueueOptions) (*Job, error) {
	return enqueueWithChannel(ctx, pool, in, opts, NotifyChannel)
}

// EnqueueDebounced enqueues a job with sliding-window debounce enabled: if a 'pending'
// job with the same (queue, dedupe_key) exists, its run_at is extended via GREATEST(...)
// and its payload is refreshed in place without ROLLBACK or ErrDuplicateJob.
func EnqueueDebounced(ctx context.Context, pool *pgxpool.Pool, in JobInput) (*Job, error) {
	return enqueueWithChannel(ctx, pool, in, EnqueueOptions{UpdatePendingOnConflict: true}, NotifyChannel)
}

func enqueueWithChannel(ctx context.Context, pool *pgxpool.Pool, in JobInput, opts EnqueueOptions, channel string) (*Job, error) {
	if pool == nil {
		return nil, ErrNilPool
	}
	tx, err := pool.Begin(ctx)
	if err != nil {
		return nil, fmt.Errorf("jobs: begin enqueue tx: %w", err)
	}
	defer func() {
		_ = tx.Rollback(ctx)
	}()

	job, err := enqueueTxWithChannel(ctx, tx, in, opts, channel)
	if err != nil {
		return job, err
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("jobs: commit enqueue tx: %w", err)
	}
	return job, nil
}

// EnqueueTx inserts a job within the caller's PostgreSQL transaction so the job
// commits or rolls back atomically with business writes. PostgreSQL delivers the
// accompanying pg_notify('fdbase_jobs', queue) only when tx commits.
//
// When DedupeKey conflicts with an existing active job (pending/running/retryable),
// ON CONFLICT DO NOTHING keeps tx healthy (unaborted) and returns (existingJob, ErrDuplicateJob).
func EnqueueTx(ctx context.Context, tx pgx.Tx, in JobInput) (*Job, error) {
	return enqueueTxWithChannel(ctx, tx, in, EnqueueOptions{}, NotifyChannel)
}

// EnqueueTxWithOptions inserts (or updates when UpdatePendingOnConflict is set) a job
// within the caller's PostgreSQL transaction.
func EnqueueTxWithOptions(ctx context.Context, tx pgx.Tx, in JobInput, opts EnqueueOptions) (*Job, error) {
	return enqueueTxWithChannel(ctx, tx, in, opts, NotifyChannel)
}

// EnqueueDebouncedTx enqueues a sliding-window debounced job within the caller's transaction.
func EnqueueDebouncedTx(ctx context.Context, tx pgx.Tx, in JobInput) (*Job, error) {
	return enqueueTxWithChannel(ctx, tx, in, EnqueueOptions{UpdatePendingOnConflict: true}, NotifyChannel)
}

func enqueueTxWithChannel(ctx context.Context, tx pgx.Tx, in JobInput, opts EnqueueOptions, channel string) (*Job, error) {
	if tx == nil {
		return nil, ErrNilTx
	}
	norm, err := normalizeJobInput(in)
	if err != nil {
		return nil, err
	}
	ch, err := validateChannel(channel)
	if err != nil {
		return nil, err
	}

	var dedupeArg any
	if norm.DedupeKey != "" {
		dedupeArg = norm.DedupeKey
	}
	var runAtArg any
	if !norm.RunAt.IsZero() {
		runAtArg = norm.RunAt
	}

	const insertDoNothingSQL = `
INSERT INTO fdbase_jobs (
    queue, kind, payload, state, priority, attempt, max_attempts, run_at, dedupe_key
) VALUES (
    $1, $2, $3::jsonb, 'pending', $4, 0, $5, COALESCE($6::timestamptz, now()), $7
)
ON CONFLICT (queue, dedupe_key)
    WHERE dedupe_key IS NOT NULL AND state IN ('pending', 'running', 'retryable')
DO NOTHING
RETURNING ` + jobSelectColumns

	const insertUpdatePendingSQL = `
INSERT INTO fdbase_jobs (
    queue, kind, payload, state, priority, attempt, max_attempts, run_at, dedupe_key
) VALUES (
    $1, $2, $3::jsonb, 'pending', $4, 0, $5, COALESCE($6::timestamptz, now()), $7
)
ON CONFLICT (queue, dedupe_key)
    WHERE dedupe_key IS NOT NULL AND state IN ('pending', 'running', 'retryable')
DO UPDATE SET
    run_at = GREATEST(fdbase_jobs.run_at, EXCLUDED.run_at),
    payload = EXCLUDED.payload,
    updated_at = now()
WHERE fdbase_jobs.state = 'pending'
RETURNING ` + jobSelectColumns

	insertSQL := insertDoNothingSQL
	if opts.UpdatePendingOnConflict {
		insertSQL = insertUpdatePendingSQL
	}

	const lookupExistingSQL = `
SELECT ` + jobSelectColumns + `
FROM fdbase_jobs
WHERE queue = $1
  AND dedupe_key = $2
  AND state IN ('pending', 'running', 'retryable')
ORDER BY created_at DESC
LIMIT 1`

	for attempt := 0; attempt < 2; attempt++ {
		job, err := scanJob(tx.QueryRow(ctx, insertSQL,
			norm.Queue,
			norm.Kind,
			[]byte(norm.Payload),
			norm.Priority,
			norm.MaxAttempts,
			runAtArg,
			dedupeArg,
		))
		if err == nil {
			// Transactional NOTIFY: delivered atomically on tx.Commit, discarded on tx.Rollback.
			if _, notifyErr := tx.Exec(ctx, "SELECT pg_notify($1, $2)", ch, norm.Queue); notifyErr != nil {
				return nil, fmt.Errorf("jobs: pg_notify(%s): %w", ch, notifyErr)
			}
			return job, nil
		}
		if !errors.Is(err, pgx.ErrNoRows) {
			return nil, fmt.Errorf("jobs: insert job: %w", err)
		}

		// Conflict occurred on (queue, dedupe_key). Fetch existing active job without aborting tx.
		existing, lookupErr := scanJob(tx.QueryRow(ctx, lookupExistingSQL, norm.Queue, norm.DedupeKey))
		if lookupErr == nil {
			return existing, ErrDuplicateJob
		}
		if !errors.Is(lookupErr, pgx.ErrNoRows) {
			return nil, fmt.Errorf("jobs: lookup duplicate job: %w", lookupErr)
		}
		// Rare race: the conflicting job finished between INSERT and SELECT; retry once.
	}

	return nil, ErrDuplicateJob
}

// GetJob fetches a single job by UUID.
func GetJob(ctx context.Context, pool *pgxpool.Pool, jobID string) (*Job, error) {
	id := strings.TrimSpace(jobID)
	if _, err := uuid.Parse(id); err != nil {
		return nil, fmt.Errorf("%w: invalid job id %q", ErrInvalidInput, jobID)
	}

	const q = `SELECT ` + jobSelectColumns + ` FROM fdbase_jobs WHERE id = $1`
	job, err := scanJob(pool.QueryRow(ctx, q, id))
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, ErrJobNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("jobs: get job: %w", err)
	}
	return job, nil
}

// ListJobs returns recent jobs ordered by created_at DESC, filtered optionally by queue/state.
func ListJobs(ctx context.Context, pool *pgxpool.Pool, filter ListFilter) ([]Job, error) {
	limit := filter.Limit
	if limit <= 0 {
		limit = DefaultListLimit
	}
	if limit > MaxListLimit {
		limit = MaxListLimit
	}

	queueFilter := strings.TrimSpace(filter.Queue)
	stateFilter := strings.TrimSpace(filter.State)

	const q = `
SELECT ` + jobSelectColumns + `
FROM fdbase_jobs
WHERE ($1 = '' OR queue = $1)
  AND ($2 = '' OR state = $2)
ORDER BY created_at DESC, id DESC
LIMIT $3`

	rows, err := pool.Query(ctx, q, queueFilter, stateFilter, limit)
	if err != nil {
		return nil, fmt.Errorf("jobs: list jobs: %w", err)
	}
	defer rows.Close()

	out := make([]Job, 0, min(limit, 32))
	for rows.Next() {
		j, err := scanJob(rows)
		if err != nil {
			return nil, fmt.Errorf("jobs: scan listed job: %w", err)
		}
		out = append(out, *j)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("jobs: iterate listed jobs: %w", err)
	}
	return out, nil
}

// RetryDiscarded resets a dead-letter ('discarded') job back to 'pending' with attempt=0
// and emits PG NOTIFY so workers pick it up immediately.
func RetryDiscarded(ctx context.Context, pool *pgxpool.Pool, jobID string) (*Job, error) {
	return retryDiscardedWithChannel(ctx, pool, jobID, NotifyChannel)
}

func retryDiscardedWithChannel(ctx context.Context, pool *pgxpool.Pool, jobID, channel string) (*Job, error) {
	id := strings.TrimSpace(jobID)
	if _, err := uuid.Parse(id); err != nil {
		return nil, fmt.Errorf("%w: invalid job id %q", ErrInvalidInput, jobID)
	}
	ch, err := validateChannel(channel)
	if err != nil {
		return nil, err
	}

	tx, err := pool.Begin(ctx)
	if err != nil {
		return nil, fmt.Errorf("jobs: begin retry tx: %w", err)
	}
	defer func() {
		_ = tx.Rollback(ctx)
	}()

	const retrySQL = `
UPDATE fdbase_jobs
SET state = 'pending',
    attempt = 0,
    run_at = now(),
    leased_by = NULL,
    leased_until = NULL,
    last_error = NULL,
    completed_at = NULL,
    updated_at = now()
WHERE id = $1
  AND state = 'discarded'
RETURNING ` + jobSelectColumns

	job, err := scanJob(tx.QueryRow(ctx, retrySQL, id))
	if err != nil {
		var pgErr *pgconn.PgError
		if errors.As(err, &pgErr) && pgErr.Code == "23505" {
			return nil, ErrDuplicateJob
		}
		if errors.Is(err, pgx.ErrNoRows) {
			var state string
			checkErr := tx.QueryRow(ctx, `SELECT state FROM fdbase_jobs WHERE id = $1`, id).Scan(&state)
			if errors.Is(checkErr, pgx.ErrNoRows) {
				return nil, ErrJobNotFound
			}
			if checkErr != nil {
				return nil, fmt.Errorf("jobs: check job state: %w", checkErr)
			}
			return nil, fmt.Errorf("%w: current state is %q", ErrNotDiscarded, state)
		}
		return nil, fmt.Errorf("jobs: retry discarded job: %w", err)
	}

	if _, err := tx.Exec(ctx, "SELECT pg_notify($1, $2)", ch, job.Queue); err != nil {
		return nil, fmt.Errorf("jobs: pg_notify(%s) on retry: %w", ch, err)
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("jobs: commit retry tx: %w", err)
	}
	return job, nil
}

// Stats returns a real-time per-queue and global count snapshot across all job states.
func Stats(ctx context.Context, pool *pgxpool.Pool) (*StatsSnapshot, error) {

	const q = `
SELECT queue, state, COUNT(*)
FROM fdbase_jobs
GROUP BY queue, state`

	rows, err := pool.Query(ctx, q)
	if err != nil {
		return nil, fmt.Errorf("jobs: query stats: %w", err)
	}
	defer rows.Close()

	snap := &StatsSnapshot{
		Queues:      make(map[string]QueueStats),
		Total:       QueueStats{Queue: "_total"},
		CollectedAt: time.Now().UTC(),
	}

	for rows.Next() {
		var queue, state string
		var count int64
		if err := rows.Scan(&queue, &state, &count); err != nil {
			return nil, fmt.Errorf("jobs: scan stats row: %w", err)
		}
		qs := snap.Queues[queue]
		qs.Queue = queue
		switch state {
		case StatePending:
			qs.Pending += count
			snap.Total.Pending += count
		case StateRunning:
			qs.Running += count
			snap.Total.Running += count
		case StateRetryable:
			qs.Retryable += count
			snap.Total.Retryable += count
		case StateCompleted:
			qs.Completed += count
			snap.Total.Completed += count
		case StateDiscarded:
			qs.Discarded += count
			snap.Total.Discarded += count
		}
		qs.Total += count
		snap.Total.Total += count
		snap.Queues[queue] = qs
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("jobs: iterate stats rows: %w", err)
	}
	return snap, nil
}

// CalculateBackoff computes exponential backoff delay: base * 2^attempt, capped at maxDelay.
// With defaults (base=1s, maxDelay=5m), attempt=1 yields 2s, attempt=2 yields 4s, ..., capped at 5m.
func CalculateBackoff(attempt int, base, maxDelay time.Duration) time.Duration {
	if base <= 0 {
		base = DefaultBackoffBase
	}
	if maxDelay <= 0 {
		maxDelay = DefaultBackoffMax
	}
	if attempt < 1 {
		attempt = 1
	}
	delay := base
	for i := 0; i < attempt; i++ {
		if delay >= maxDelay/2 {
			return maxDelay
		}
		delay *= 2
	}
	if delay > maxDelay {
		return maxDelay
	}
	return delay
}

func validateChannel(channel string) (string, error) {
	ch := strings.TrimSpace(channel)
	if ch == "" {
		ch = NotifyChannel
	}
	if len(ch) > 63 {
		return "", fmt.Errorf("%w: %q", ErrInvalidChannel, ch)
	}
	for i, r := range ch {
		isAlpha := (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || r == '_'
		isDigit := r >= '0' && r <= '9'
		if i == 0 && !isAlpha {
			return "", fmt.Errorf("%w: %q", ErrInvalidChannel, ch)
		}
		if !isAlpha && !isDigit {
			return "", fmt.Errorf("%w: %q", ErrInvalidChannel, ch)
		}
	}
	return ch, nil
}
