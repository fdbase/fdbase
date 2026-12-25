package tables

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

const (
	CalcWakeupNotifyChannel = "fdbase_calc_wakeup"

	DefaultCalcWorkerConcurrency        = 4
	DefaultCalcWorkerPollInterval       = 150 * time.Millisecond
	DefaultCalcWorkerSafetyPollInterval = 15 * time.Second
	DefaultCalcWorkerBatchSize          = 1000
	DefaultCalcWorkerJobTimeout         = 30 * time.Second
	DefaultCalcWorkerMaxAttempts        = 3
	DefaultCalcWorkerLeaseBuffer        = 15 * time.Second
)

// CalcJob represents a single queued recalculation task in `table_calc_jobs`.
type CalcJob struct {
	ID             string
	TableID        string
	FieldKey       string
	DirtyRecordIDs []string
	FullTableScan  bool
	HopCount       int
	Attempts       int
}

// CalcWorkerOptions tunes the PG17 SKIP LOCKED + LISTEN/NOTIFY async recalculation worker pool.
type CalcWorkerOptions struct {
	Concurrency        int
	PollInterval       time.Duration // Optional explicit safety ticker override (legacy alias)
	SafetyPollInterval time.Duration // Safety fallback ticker while LISTEN fdbase_calc_wakeup is active (default 15s)
	BatchSize          int
	JobTimeout         time.Duration
	LeaseDuration      time.Duration
	MaxAttempts        int
}

// CalcWorker listens on PG17 `LISTEN fdbase_calc_wakeup` for zero-latency event-driven wakeup
// (with a low-frequency safety ticker fallback), claims jobs via `FOR UPDATE SKIP LOCKED`,
// recalculates dirty rows with SQL Rollup pushdown or bounded 1,000-row Go streaming with `#ERROR`
// isolation, and relays multi-hop downstream dependencies up to MaxDAGHopDepth (10).
type CalcWorker struct {
	store     *Store
	opts      CalcWorkerOptions
	wakeupCh  chan struct{}
	listening atomic.Bool
}

// NewCalcWorker constructs an async DAG recalculation worker pool backed by store.
func NewCalcWorker(store *Store, opts CalcWorkerOptions) *CalcWorker {
	if opts.Concurrency <= 0 {
		opts.Concurrency = DefaultCalcWorkerConcurrency
	}
	if opts.SafetyPollInterval <= 0 {
		if opts.PollInterval > 0 {
			opts.SafetyPollInterval = opts.PollInterval
		} else {
			opts.SafetyPollInterval = DefaultCalcWorkerSafetyPollInterval
		}
	}
	if opts.PollInterval <= 0 {
		opts.PollInterval = opts.SafetyPollInterval
	}
	if opts.BatchSize <= 0 {
		opts.BatchSize = DefaultCalcWorkerBatchSize
	}
	if opts.JobTimeout <= 0 {
		opts.JobTimeout = DefaultCalcWorkerJobTimeout
	}
	if opts.LeaseDuration <= 0 {
		if opts.JobTimeout >= 5*time.Second {
			opts.LeaseDuration = opts.JobTimeout + DefaultCalcWorkerLeaseBuffer
		} else {
			opts.LeaseDuration = opts.JobTimeout * 2
		}
	}
	if opts.MaxAttempts <= 0 {
		opts.MaxAttempts = DefaultCalcWorkerMaxAttempts
	}
	return &CalcWorker{
		store:    store,
		opts:     opts,
		wakeupCh: make(chan struct{}, max(1, opts.Concurrency)),
	}
}

// IsListening reports whether the PG17 `LISTEN fdbase_calc_wakeup` connection is actively listening.
func (w *CalcWorker) IsListening() bool {
	if w == nil {
		return false
	}
	return w.listening.Load()
}

// NotifyWakeup non-blockingly wakes waiting worker goroutines.
func (w *CalcWorker) NotifyWakeup() {
	if w == nil || w.wakeupCh == nil {
		return
	}
	for i := 0; i < cap(w.wakeupCh); i++ {
		select {
		case w.wakeupCh <- struct{}{}:
		default:
			return
		}
	}
}

// Run starts the PG17 `LISTEN fdbase_calc_wakeup` listener and `Concurrency` worker goroutines,
// blocking until ctx is canceled.
func (w *CalcWorker) Run(ctx context.Context) {
	if w == nil || w.store == nil || w.store.pooled == nil {
		return
	}
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		w.listenWakeupLoop(ctx)
	}()
	for i := 0; i < w.opts.Concurrency; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			w.workerLoop(ctx)
		}()
	}
	wg.Wait()
}

func (w *CalcWorker) listenWakeupLoop(ctx context.Context) {
	defer w.listening.Store(false)
	directPool := w.store.directPool(nil)
	if directPool == nil {
		<-ctx.Done()
		return
	}
	for {
		if ctx.Err() != nil {
			return
		}
		err := w.listenOnce(ctx, directPool)
		w.listening.Store(false)
		if ctx.Err() != nil {
			return
		}
		if err != nil {
			select {
			case <-ctx.Done():
				return
			case <-time.After(500 * time.Millisecond):
			}
		}
	}
}

func (w *CalcWorker) listenOnce(ctx context.Context, directPool *pgxpool.Pool) error {
	conn, err := directPool.Acquire(ctx)
	if err != nil {
		return err
	}
	defer conn.Release()

	if _, err := conn.Exec(ctx, `LISTEN `+CalcWakeupNotifyChannel); err != nil {
		return err
	}
	w.listening.Store(true)
	// Signal workers once on (re)connect in case a job arrived while reconnecting.
	w.NotifyWakeup()

	for {
		_, err := conn.Conn().WaitForNotification(ctx)
		if err != nil {
			return err
		}
		w.NotifyWakeup()
	}
}

func (w *CalcWorker) workerLoop(ctx context.Context) {
	for {
		processed, _ := w.ClaimAndProcessOne(ctx)
		if processed {
			// Immediately try next ready job without sleeping when queue is busy.
			select {
			case <-ctx.Done():
				return
			default:
				continue
			}
		}

		// Idle: sleep on PG17 LISTEN wakeup channel with safety ticker fallback (no 150ms busy polling!).
		// If a debounced pending job is scheduled in the near future, wake precisely at its available_at.
		waitDur := w.opts.SafetyPollInterval
		if nextDelay, ok := w.nextPendingDelay(ctx); ok && nextDelay < waitDur {
			waitDur = nextDelay
		}
		timer := time.NewTimer(waitDur)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-w.wakeupCh:
			timer.Stop()
		case <-timer.C:
		}
	}
}

func (w *CalcWorker) nextPendingDelay(ctx context.Context) (time.Duration, bool) {
	var sec *float64
	err := w.store.pooled.QueryRow(ctx, `
		SELECT EXTRACT(EPOCH FROM (MIN(available_at) - now()))
		FROM table_calc_jobs
		WHERE status = 'pending' AND available_at > now()
	`).Scan(&sec)
	if err != nil || sec == nil {
		return 0, false
	}
	if *sec <= 0 {
		return 10 * time.Millisecond, true
	}
	return time.Duration(*sec*float64(time.Second)) + 15*time.Millisecond, true
}

// ClaimAndProcessOne atomically claims one ready pending job via PG17 `FOR UPDATE SKIP LOCKED`
// and executes it. Returns (false, nil) if no ready job is available.
func (w *CalcWorker) ClaimAndProcessOne(ctx context.Context) (bool, error) {
	return w.claimAndProcess(ctx, false)
}

// ClaimAndProcessOneImmediate claims one pending job ignoring `available_at` debounce (useful for
// deterministic tests and explicit flush operations).
func (w *CalcWorker) ClaimAndProcessOneImmediate(ctx context.Context) (bool, error) {
	return w.claimAndProcess(ctx, true)
}

// DrainAllImmediate drains all currently queued pending jobs (including multi-hop relay jobs spawned
// during processing) up to maxJobs to prevent runaway loops in tests or maintenance runs.
func (w *CalcWorker) DrainAllImmediate(ctx context.Context, maxJobs int) (int, error) {
	if maxJobs <= 0 {
		maxJobs = 100
	}
	done := 0
	for done < maxJobs {
		ok, err := w.ClaimAndProcessOneImmediate(ctx)
		if err != nil {
			return done, err
		}
		if !ok {
			break
		}
		done++
	}
	return done, nil
}

func (w *CalcWorker) claimAndProcess(ctx context.Context, ignoreAvailableAt bool) (bool, error) {
	if w == nil || w.store == nil || w.store.pooled == nil {
		return false, fmt.Errorf("%w: calc worker store is nil", ErrInvalid)
	}
	job, found, err := w.claimNextJob(ctx, ignoreAvailableAt)
	if err != nil || !found {
		return false, err
	}

	jobCtx, cancel := context.WithTimeout(ctx, w.opts.JobTimeout)
	defer cancel()

	runErr := w.executeJob(jobCtx, job)
	if runErr != nil {
		if markErr := w.markJobFailure(ctx, job, runErr); markErr != nil {
			return true, errors.Join(runErr, markErr)
		}
		return true, runErr
	}
	if err := w.markJobDone(ctx, job.ID); err != nil {
		return true, err
	}
	return true, nil
}

// ReclaimExpiredJobs recovers zombie `running` jobs whose `locked_until` lease has expired
// (e.g. due to a crashed worker), safely merging dirty rows into any existing pending job
// for the same (table_id, field_key) without colliding on idx_table_calc_jobs_pending_unique.
func (w *CalcWorker) ReclaimExpiredJobs(ctx context.Context) (int, error) {
	if w == nil || w.store == nil || w.store.pooled == nil {
		return 0, fmt.Errorf("%w: calc worker store is nil", ErrInvalid)
	}
	leaseMs := max(int64(1), w.opts.LeaseDuration.Milliseconds())
	rows, err := w.store.pooled.Query(ctx, `
		SELECT id::text, table_id::text, field_key,
		       COALESCE(dirty_record_ids::text[], '{}'::text[]),
		       full_table_scan, hop_count, attempts
		FROM table_calc_jobs
		WHERE status = 'running'
		  AND (
		      (locked_until IS NOT NULL AND locked_until <= now())
		      OR (locked_until IS NULL AND updated_at <= now() - ($1::bigint * interval '1 millisecond'))
		  )
		ORDER BY updated_at ASC
		LIMIT 64
	`, leaseMs)
	if err != nil {
		return 0, mapPGError(err)
	}
	var expired []CalcJob
	for rows.Next() {
		var j CalcJob
		if scanErr := rows.Scan(&j.ID, &j.TableID, &j.FieldKey, &j.DirtyRecordIDs, &j.FullTableScan, &j.HopCount, &j.Attempts); scanErr != nil {
			rows.Close()
			return 0, scanErr
		}
		expired = append(expired, j)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return 0, err
	}
	reclaimed := 0
	for _, j := range expired {
		if err := w.requeueOrFailJob(ctx, j, time.Now(), "calc worker lease expired"); err != nil {
			return reclaimed, err
		}
		reclaimed++
	}
	return reclaimed, nil
}

func (w *CalcWorker) claimNextJob(ctx context.Context, ignoreAvailableAt bool) (CalcJob, bool, error) {
	_, _ = w.ReclaimExpiredJobs(ctx)

	availCond := "AND available_at <= now()"
	if ignoreAvailableAt {
		availCond = ""
	}
	leaseMs := max(int64(1), w.opts.LeaseDuration.Milliseconds())
	query := fmt.Sprintf(`
		WITH next_job AS (
			SELECT id
			FROM table_calc_jobs
			WHERE status = 'pending' %s
			ORDER BY available_at ASC, created_at ASC
			LIMIT 1
			FOR UPDATE SKIP LOCKED
		)
		UPDATE table_calc_jobs AS j
		SET status = 'running',
		    attempts = j.attempts + 1,
		    locked_until = now() + ($1::bigint * interval '1 millisecond'),
		    updated_at = now()
		FROM next_job
		WHERE j.id = next_job.id
		RETURNING j.id::text, j.table_id::text, j.field_key,
		          COALESCE(j.dirty_record_ids::text[], '{}'::text[]),
		          j.full_table_scan, j.hop_count, j.attempts
	`, availCond)

	var job CalcJob
	err := w.store.pooled.QueryRow(ctx, query, leaseMs).Scan(
		&job.ID, &job.TableID, &job.FieldKey,
		&job.DirtyRecordIDs, &job.FullTableScan, &job.HopCount, &job.Attempts,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return CalcJob{}, false, nil
	}
	if err != nil {
		return CalcJob{}, false, mapPGError(err)
	}
	return job, true, nil
}

func (w *CalcWorker) executeJob(ctx context.Context, job CalcJob) error {
	if job.HopCount > MaxDAGHopDepth {
		return nil
	}

	schema, err := w.store.GetTableWithSchema(ctx, job.TableID)
	if err != nil {
		if errors.Is(err, ErrNotFound) {
			return nil // Table deleted while job was pending.
		}
		return err
	}

	sortedComputed, programs, err := w.store.formula.ValidateAndSortComputedFieldsCached(
		schema.Table.ID,
		ComputeSchemaVersion(schema.Fields),
		schema.Fields,
	)
	if err != nil {
		return err
	}

	var affectedIDs []string
	if len(sortedComputed) > 0 && hasTrackBComputedFields(schema) {
		if job.FullTableScan {
			if plans, ok := w.store.buildRollupSQLPlans(ctx, schema, sortedComputed); ok {
				if _, err := w.store.executeRollupSQLPushdown(ctx, schema, plans, nil); err != nil {
					return err
				}
			} else {
				// Stream full table in bounded 1,000-row batches with structured #ERROR isolation.
				var cursorID string
				for {
					recs, err := w.store.loadNextRecalcBatch(ctx, schema, cursorID, w.opts.BatchSize)
					if err != nil {
						return err
					}
					if len(recs) == 0 {
						break
					}
					if _, err := w.store.evaluateAndWriteRecalcBatch(ctx, schema, sortedComputed, programs, recs, true); err != nil {
						return err
					}
					cursorID = recs[len(recs)-1].id
				}
			}
		} else if len(job.DirtyRecordIDs) > 0 {
			if _, err := w.store.recalculateRecordsChunked(ctx, job.TableID, job.DirtyRecordIDs, true); err != nil {
				return err
			}
			affectedIDs = job.DirtyRecordIDs
		}
	}

	// Multi-hop relay: enqueue downstream tables with hop_count + 1 (fixes A -> B -> C broken chains).
	nextHop := job.HopCount + 1
	if nextHop > MaxDAGHopDepth {
		return nil
	}

	if job.FullTableScan {
		// Propagate full_table_scan to all downstream tables linked to this table.
		rows, err := w.store.pooled.Query(ctx, `
			SELECT DISTINCT table_id::text, field_key
			FROM table_field_deps
			WHERE depends_on_table_id = $1::uuid
			  AND edge_type IN ('via_link', 'conditional_rollup')
		`, job.TableID)
		if err != nil {
			return mapPGError(err)
		}
		type depTarget struct{ tableID, fieldKey string }
		var deps []depTarget
		for rows.Next() {
			var dt depTarget
			if rows.Scan(&dt.tableID, &dt.fieldKey) == nil {
				deps = append(deps, dt)
			}
		}
		rows.Close()
		for _, dt := range deps {
			if err := w.store.EnqueueCalcJob(ctx, dt.tableID, dt.fieldKey, nil, true, nextHop); err != nil {
				return err
			}
		}
		return nil
	}

	if len(affectedIDs) > 0 {
		targets, err := w.store.FindAffectedDownstream(ctx, job.TableID, affectedIDs)
		if err != nil {
			return err
		}
		for _, target := range targets {
			if target.TableID == job.TableID {
				target.DirtyRecordIDs = subtractRecordIDs(target.DirtyRecordIDs, affectedIDs)
				if len(target.DirtyRecordIDs) == 0 && !target.FullTableScan {
					continue
				}
			}
			if err := w.store.EnqueueCalcJob(ctx, target.TableID, target.FieldKey, target.DirtyRecordIDs, target.FullTableScan, nextHop); err != nil {
				return err
			}
		}
	}
	return nil
}

func (w *CalcWorker) markJobDone(ctx context.Context, jobID string) error {
	_, err := w.store.pooled.Exec(ctx, `
		UPDATE table_calc_jobs
		SET status = 'done', locked_until = NULL, last_error = '', updated_at = now()
		WHERE id = $1::uuid
	`, jobID)
	return mapPGError(err)
}

func (w *CalcWorker) markJobFailure(ctx context.Context, job CalcJob, runErr error) error {
	return w.requeueOrFailJob(ctx, job, time.Now().Add(time.Second), runErr.Error())
}

// requeueOrFailJob transitions a `running` job to either `failed` (when attempts >= MaxAttempts)
// or back to `pending` with collision-safe coalescing into any existing `pending` job on the
// same (table_id, field_key), guaranteeing zero idx_table_calc_jobs_pending_unique violations
// and zero lost dirty_record_ids.
func (w *CalcWorker) requeueOrFailJob(ctx context.Context, job CalcJob, nextAvailAt time.Time, errMsg string) error {
	if len(errMsg) > 2000 {
		errMsg = errMsg[:2000]
	}

	tx, err := w.store.pooled.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	var cur CalcJob
	err = tx.QueryRow(ctx, `
		SELECT id::text, table_id::text, field_key,
		       COALESCE(dirty_record_ids::text[], '{}'::text[]),
		       full_table_scan, hop_count, attempts
		FROM table_calc_jobs
		WHERE id = $1::uuid AND status = 'running'
		FOR UPDATE
	`, job.ID).Scan(
		&cur.ID, &cur.TableID, &cur.FieldKey,
		&cur.DirtyRecordIDs, &cur.FullTableScan, &cur.HopCount, &cur.Attempts,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return tx.Commit(ctx)
	}
	if err != nil {
		return mapPGError(err)
	}

	if cur.Attempts >= w.opts.MaxAttempts {
		if _, err := tx.Exec(ctx, `
			UPDATE table_calc_jobs
			SET status = 'failed', locked_until = NULL, last_error = $1, updated_at = now()
			WHERE id = $2::uuid
		`, errMsg, cur.ID); err != nil {
			return mapPGError(err)
		}
		return tx.Commit(ctx)
	}

	dirtyIDs := deduplicateValidUUIDs(cur.DirtyRecordIDs)
	fullScan := cur.FullTableScan
	if fullScan || len(dirtyIDs) > CalcJobFullScanFoldThreshold {
		fullScan = true
		dirtyIDs = []string{}
	}

	for retry := 0; retry < 3; retry++ {
		var existingPendingID string
		qErr := tx.QueryRow(ctx, `
			SELECT id::text
			FROM table_calc_jobs
			WHERE table_id = $1::uuid AND field_key = $2 AND status = 'pending'
			FOR UPDATE
		`, cur.TableID, cur.FieldKey).Scan(&existingPendingID)
		if qErr != nil && !errors.Is(qErr, pgx.ErrNoRows) {
			return mapPGError(qErr)
		}

		if existingPendingID != "" {
			// Merge failed/expired running job's dirty rows safely into the existing pending row.
			if _, err := tx.Exec(ctx, `
				UPDATE table_calc_jobs
				SET dirty_record_ids = CASE
						WHEN full_table_scan
						  OR $1
						  OR cardinality(dirty_record_ids) + cardinality($2::uuid[]) > $3
						THEN '{}'::uuid[]
						ELSE (
							SELECT COALESCE(array_agg(DISTINCT u), '{}'::uuid[])
							FROM unnest(array_cat(dirty_record_ids, $2::uuid[])) AS u
						)
					END,
					full_table_scan = (
						full_table_scan
						OR $1
						OR cardinality(dirty_record_ids) + cardinality($2::uuid[]) > $3
					),
					hop_count = GREATEST(hop_count, $4),
					attempts = GREATEST(attempts, $5),
					last_error = $6,
					available_at = LEAST(available_at, $7),
					updated_at = now()
				WHERE id = $8::uuid
			`, fullScan, dirtyIDs, CalcJobFullScanFoldThreshold, cur.HopCount, cur.Attempts, errMsg, nextAvailAt, existingPendingID); err != nil {
				return mapPGError(err)
			}
			if _, err := tx.Exec(ctx, `
				UPDATE table_calc_jobs
				SET status = 'done', locked_until = NULL, last_error = $1, updated_at = now()
				WHERE id = $2::uuid
			`, errMsg, cur.ID); err != nil {
				return mapPGError(err)
			}
			return tx.Commit(ctx)
		}

		// No pending row existed: flip this job back to pending inside a savepoint so a concurrent
		// EnqueueCalcJob inserting a pending row triggers a clean merge on the next iteration.
		if _, err := tx.Exec(ctx, `SAVEPOINT sp_requeue_pending`); err != nil {
			return mapPGError(err)
		}
		_, uErr := tx.Exec(ctx, `
			UPDATE table_calc_jobs
			SET status = 'pending',
			    locked_until = NULL,
			    last_error = $1,
			    available_at = $2,
			    updated_at = now()
			WHERE id = $3::uuid
		`, errMsg, nextAvailAt, cur.ID)
		if uErr == nil {
			_, _ = tx.Exec(ctx, `RELEASE SAVEPOINT sp_requeue_pending`)
			return tx.Commit(ctx)
		}
		var pgErr *pgconn.PgError
		if errors.As(uErr, &pgErr) && pgErr.Code == "23505" {
			if _, rbErr := tx.Exec(ctx, `ROLLBACK TO SAVEPOINT sp_requeue_pending`); rbErr != nil {
				return mapPGError(rbErr)
			}
			continue
		}
		return mapPGError(uErr)
	}
	return fmt.Errorf("%w: could not requeue calc job %s after retries", ErrConflict, cur.ID)
}
