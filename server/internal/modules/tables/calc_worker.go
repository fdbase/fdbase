package tables

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
)

const (
	DefaultCalcWorkerConcurrency  = 4
	DefaultCalcWorkerPollInterval = 150 * time.Millisecond
	DefaultCalcWorkerBatchSize    = 1000
	DefaultCalcWorkerJobTimeout   = 30 * time.Second
	DefaultCalcWorkerMaxAttempts  = 3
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

// CalcWorkerOptions tunes the PG17 SKIP LOCKED async recalculation worker pool.
type CalcWorkerOptions struct {
	Concurrency  int
	PollInterval time.Duration
	BatchSize    int
	JobTimeout   time.Duration
	MaxAttempts  int
}

// CalcWorker polls `table_calc_jobs` using PG17 `FOR UPDATE SKIP LOCKED`, recalculates dirty rows
// in bounded 1,000-row batches with structured `#ERROR` isolation, and relays multi-hop downstream
// dependencies up to MaxDAGHopDepth (10).
type CalcWorker struct {
	store *Store
	opts  CalcWorkerOptions
}

// NewCalcWorker constructs an async DAG recalculation worker pool backed by store.
func NewCalcWorker(store *Store, opts CalcWorkerOptions) *CalcWorker {
	if opts.Concurrency <= 0 {
		opts.Concurrency = DefaultCalcWorkerConcurrency
	}
	if opts.PollInterval <= 0 {
		opts.PollInterval = DefaultCalcWorkerPollInterval
	}
	if opts.BatchSize <= 0 {
		opts.BatchSize = DefaultCalcWorkerBatchSize
	}
	if opts.JobTimeout <= 0 {
		opts.JobTimeout = DefaultCalcWorkerJobTimeout
	}
	if opts.MaxAttempts <= 0 {
		opts.MaxAttempts = DefaultCalcWorkerMaxAttempts
	}
	return &CalcWorker{store: store, opts: opts}
}

// Run starts `Concurrency` worker goroutines and blocks until ctx is canceled.
func (w *CalcWorker) Run(ctx context.Context) {
	if w == nil || w.store == nil || w.store.pooled == nil {
		return
	}
	var wg sync.WaitGroup
	for i := 0; i < w.opts.Concurrency; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			w.workerLoop(ctx)
		}()
	}
	wg.Wait()
}

func (w *CalcWorker) workerLoop(ctx context.Context) {
	ticker := time.NewTicker(w.opts.PollInterval)
	defer ticker.Stop()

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
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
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
		_ = w.markJobFailure(ctx, job, runErr)
		return true, runErr
	}
	if err := w.markJobDone(ctx, job.ID); err != nil {
		return true, err
	}
	return true, nil
}

func (w *CalcWorker) claimNextJob(ctx context.Context, ignoreAvailableAt bool) (CalcJob, bool, error) {
	availCond := "AND available_at <= now()"
	if ignoreAvailableAt {
		availCond = ""
	}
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
		    updated_at = now()
		FROM next_job
		WHERE j.id = next_job.id
		RETURNING j.id::text, j.table_id::text, j.field_key,
		          COALESCE(j.dirty_record_ids::text[], '{}'::text[]),
		          j.full_table_scan, j.hop_count, j.attempts
	`, availCond)

	var job CalcJob
	err := w.store.pooled.QueryRow(ctx, query).Scan(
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
	if len(sortedComputed) > 0 {
		if job.FullTableScan {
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
		SET status = 'done', last_error = '', updated_at = now()
		WHERE id = $1::uuid
	`, jobID)
	return mapPGError(err)
}

func (w *CalcWorker) markJobFailure(ctx context.Context, job CalcJob, runErr error) error {
	nextStatus := "failed"
	if job.Attempts < w.opts.MaxAttempts {
		nextStatus = "pending"
	}
	errMsg := runErr.Error()
	if len(errMsg) > 2000 {
		errMsg = errMsg[:2000]
	}
	_, err := w.store.pooled.Exec(ctx, `
		UPDATE table_calc_jobs
		SET status = $1,
		    last_error = $2,
		    available_at = CASE WHEN $1 = 'pending' THEN now() + interval '1 second' ELSE available_at END,
		    updated_at = now()
		WHERE id = $3::uuid
	`, nextStatus, errMsg, job.ID)
	return mapPGError(err)
}
