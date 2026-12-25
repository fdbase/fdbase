package tables

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

const (
	WritebackOutboxStatusPending    = "pending"
	WritebackOutboxStatusProcessing = "processing"
	WritebackOutboxStatusDone       = "done"
	WritebackOutboxStatusFailed     = "failed"

	WritebackWakeupNotifyChannel = "fdbase_writeback_wakeup"

	DefaultWritebackOutboxMaxAttempts   = 5
	DefaultWritebackOutboxConcurrency   = 2
	DefaultWritebackOutboxPollInterval  = 10 * time.Second
	DefaultWritebackOutboxJobTimeout    = 30 * time.Second
	DefaultWritebackOutboxLeaseDuration = 45 * time.Second
	DefaultWritebackOutboxBaseBackoff   = 500 * time.Millisecond
	DefaultWritebackOutboxMaxBackoff    = 5 * time.Minute
)

// WritebackOutboxItem maps to a durable row in `table_writeback_outbox`.
type WritebackOutboxItem struct {
	ID             string          `json:"id"`
	TableID        string          `json:"table_id"`
	BatchID        string          `json:"batch_id"`
	ConnectorSlug  string          `json:"connector_slug"`
	PayloadJSON    json.RawMessage `json:"payload_json"`
	Status         string          `json:"status"`
	Attempts       int             `json:"attempts"`
	MaxAttempts    int             `json:"max_attempts"`
	LockedUntil    *time.Time      `json:"locked_until,omitempty"`
	AvailableAt    time.Time       `json:"available_at"`
	IdempotencyKey string          `json:"idempotency_key"`
	LastError      string          `json:"last_error,omitempty"`
	CreatedAt      time.Time       `json:"created_at"`
	ProcessedAt    *time.Time      `json:"processed_at,omitempty"`
}

// WritebackOutboxPayload captures the durable writeback envelope stored inside `payload_json`.
type WritebackOutboxPayload struct {
	OrgID         string         `json:"org_id"`
	SpaceID       string         `json:"space_id"`
	SpaceSlug     string         `json:"space_slug,omitempty"`
	ConnectorSlug string         `json:"connector_slug"`
	Operation     string         `json:"operation"`
	ApprovalID    string         `json:"approval_id,omitempty"`
	ActionID      string         `json:"action_id"`
	ActorID       string         `json:"actor_id,omitempty"`
	Payload       map[string]any `json:"payload"`
}

// WritebackOutboxInsertInput defines parameters for transactional insertion into `table_writeback_outbox`.
type WritebackOutboxInsertInput struct {
	TableID        string
	BatchID        string
	ConnectorSlug  string
	IdempotencyKey string
	MaxAttempts    int
	Envelope       WritebackOutboxPayload
}

// enqueueWritebackOutboxTx atomically writes a durable outbox record inside an active PG transaction.
// Deduplicated by UNIQUE `idempotency_key` (`ON CONFLICT (idempotency_key) DO NOTHING`), so
// retries never create duplicate writeback jobs.
func enqueueWritebackOutboxTx(ctx context.Context, tx pgx.Tx, in WritebackOutboxInsertInput) (string, error) {
	key := strings.TrimSpace(in.IdempotencyKey)
	if key == "" {
		return "", fmt.Errorf("%w: writeback outbox idempotency_key is required", ErrInvalid)
	}
	maxAttempts := in.MaxAttempts
	if maxAttempts <= 0 {
		maxAttempts = DefaultWritebackOutboxMaxAttempts
	}
	payloadBytes, err := json.Marshal(in.Envelope)
	if err != nil {
		return "", fmt.Errorf("marshal writeback outbox payload: %w", err)
	}

	var id string
	err = tx.QueryRow(ctx, `
		INSERT INTO table_writeback_outbox (
			table_id, batch_id, connector_slug, payload_json,
			status, attempts, max_attempts, idempotency_key
		)
		VALUES ($1::uuid, $2::uuid, $3, $4::jsonb, 'pending', 0, $5, $6)
		ON CONFLICT (idempotency_key) DO NOTHING
		RETURNING id::text
	`, in.TableID, in.BatchID, strings.TrimSpace(in.ConnectorSlug), payloadBytes, maxAttempts, key).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", mapPGError(err)
	}
	return id, nil
}

// GetWritebackOutboxByKey fetches a single outbox row by its unique idempotency_key.
func (s *Store) GetWritebackOutboxByKey(ctx context.Context, idempotencyKey string) (WritebackOutboxItem, bool, error) {
	if s == nil || s.pooled == nil {
		return WritebackOutboxItem{}, false, fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	var it WritebackOutboxItem
	err := s.pooled.QueryRow(ctx, `
		SELECT id::text, table_id::text, batch_id::text, connector_slug, payload_json,
		       status, attempts, max_attempts, locked_until, available_at,
		       idempotency_key, last_error, created_at, processed_at
		FROM table_writeback_outbox
		WHERE idempotency_key = $1
	`, strings.TrimSpace(idempotencyKey)).Scan(
		&it.ID, &it.TableID, &it.BatchID, &it.ConnectorSlug, &it.PayloadJSON,
		&it.Status, &it.Attempts, &it.MaxAttempts, &it.LockedUntil, &it.AvailableAt,
		&it.IdempotencyKey, &it.LastError, &it.CreatedAt, &it.ProcessedAt,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return WritebackOutboxItem{}, false, nil
	}
	if err != nil {
		return WritebackOutboxItem{}, false, mapPGError(err)
	}
	return it, true, nil
}

// ListWritebackOutbox returns recent outbox entries for tableID (optionally filtered by status).
func (s *Store) ListWritebackOutbox(ctx context.Context, tableID, status string, limit int) ([]WritebackOutboxItem, error) {
	if s == nil || s.pooled == nil {
		return nil, fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	var (
		rows pgx.Rows
		err  error
	)
	st := strings.TrimSpace(status)
	if st != "" {
		rows, err = s.pooled.Query(ctx, `
			SELECT id::text, table_id::text, batch_id::text, connector_slug, payload_json,
			       status, attempts, max_attempts, locked_until, available_at,
			       idempotency_key, last_error, created_at, processed_at
			FROM table_writeback_outbox
			WHERE table_id = $1::uuid AND status = $2
			ORDER BY created_at DESC
			LIMIT $3
		`, tableID, st, limit)
	} else {
		rows, err = s.pooled.Query(ctx, `
			SELECT id::text, table_id::text, batch_id::text, connector_slug, payload_json,
			       status, attempts, max_attempts, locked_until, available_at,
			       idempotency_key, last_error, created_at, processed_at
			FROM table_writeback_outbox
			WHERE table_id = $1::uuid
			ORDER BY created_at DESC
			LIMIT $2
		`, tableID, limit)
	}
	if err != nil {
		return nil, mapPGError(err)
	}
	defer rows.Close()

	out := make([]WritebackOutboxItem, 0)
	for rows.Next() {
		var it WritebackOutboxItem
		if scanErr := rows.Scan(
			&it.ID, &it.TableID, &it.BatchID, &it.ConnectorSlug, &it.PayloadJSON,
			&it.Status, &it.Attempts, &it.MaxAttempts, &it.LockedUntil, &it.AvailableAt,
			&it.IdempotencyKey, &it.LastError, &it.CreatedAt, &it.ProcessedAt,
		); scanErr != nil {
			return nil, scanErr
		}
		out = append(out, it)
	}
	return out, rows.Err()
}

// WritebackOutboxDispatcherOptions tunes the transactional writeback outbox dispatcher.
type WritebackOutboxDispatcherOptions struct {
	Concurrency   int
	PollInterval  time.Duration
	JobTimeout    time.Duration
	LeaseDuration time.Duration
	BaseBackoff   time.Duration
	MaxBackoff    time.Duration
}

// WritebackOutboxDispatcher reliably delivers rows from `table_writeback_outbox` to the store's
// configured extsdk.WritebackEnqueuer using PG17 `FOR UPDATE SKIP LOCKED`, `locked_until` leases,
// exponential backoff retries, and PG17 `LISTEN fdbase_writeback_wakeup` zero-latency wakeup.
type WritebackOutboxDispatcher struct {
	store     *Store
	opts      WritebackOutboxDispatcherOptions
	wakeupCh  chan struct{}
	listening atomic.Bool
}

// NewWritebackOutboxDispatcher constructs a WritebackOutboxDispatcher backed by store.
func NewWritebackOutboxDispatcher(store *Store, opts WritebackOutboxDispatcherOptions) *WritebackOutboxDispatcher {
	if opts.Concurrency <= 0 {
		opts.Concurrency = DefaultWritebackOutboxConcurrency
	}
	if opts.PollInterval <= 0 {
		opts.PollInterval = DefaultWritebackOutboxPollInterval
	}
	if opts.JobTimeout <= 0 {
		opts.JobTimeout = DefaultWritebackOutboxJobTimeout
	}
	if opts.LeaseDuration <= 0 {
		if opts.JobTimeout >= 5*time.Second {
			opts.LeaseDuration = opts.JobTimeout + 15*time.Second
		} else {
			opts.LeaseDuration = opts.JobTimeout * 2
		}
	}
	if opts.BaseBackoff <= 0 {
		opts.BaseBackoff = DefaultWritebackOutboxBaseBackoff
	}
	if opts.MaxBackoff <= 0 {
		opts.MaxBackoff = DefaultWritebackOutboxMaxBackoff
	}
	return &WritebackOutboxDispatcher{
		store:    store,
		opts:     opts,
		wakeupCh: make(chan struct{}, max(1, opts.Concurrency)),
	}
}

// IsListening reports whether the PG17 LISTEN fdbase_writeback_wakeup loop is actively connected.
func (d *WritebackOutboxDispatcher) IsListening() bool {
	if d == nil {
		return false
	}
	return d.listening.Load()
}

// NotifyWakeup non-blockingly wakes waiting dispatcher worker goroutines.
func (d *WritebackOutboxDispatcher) NotifyWakeup() {
	if d == nil || d.wakeupCh == nil {
		return
	}
	for i := 0; i < cap(d.wakeupCh); i++ {
		select {
		case d.wakeupCh <- struct{}{}:
		default:
			return
		}
	}
}

// Run starts the PG17 LISTEN wakeup loop and `Concurrency` dispatcher goroutines until ctx is canceled.
func (d *WritebackOutboxDispatcher) Run(ctx context.Context) {
	if d == nil || d.store == nil || d.store.pooled == nil {
		return
	}
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		d.listenWakeupLoop(ctx)
	}()
	for i := 0; i < d.opts.Concurrency; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			d.workerLoop(ctx)
		}()
	}
	wg.Wait()
}

func (d *WritebackOutboxDispatcher) listenWakeupLoop(ctx context.Context) {
	defer d.listening.Store(false)
	directPool := d.store.directPool(nil)
	if directPool == nil {
		<-ctx.Done()
		return
	}
	for {
		if ctx.Err() != nil {
			return
		}
		err := d.listenOnce(ctx, directPool)
		d.listening.Store(false)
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

func (d *WritebackOutboxDispatcher) listenOnce(ctx context.Context, directPool *pgxpool.Pool) error {
	conn, err := directPool.Acquire(ctx)
	if err != nil {
		return err
	}
	defer conn.Release()

	if _, err := conn.Exec(ctx, `LISTEN `+WritebackWakeupNotifyChannel); err != nil {
		return err
	}
	d.listening.Store(true)
	d.NotifyWakeup()

	for {
		_, err := conn.Conn().WaitForNotification(ctx)
		if err != nil {
			return err
		}
		d.NotifyWakeup()
	}
}

func (d *WritebackOutboxDispatcher) workerLoop(ctx context.Context) {
	for {
		processed, _ := d.ClaimAndDispatchOne(ctx)
		if processed {
			select {
			case <-ctx.Done():
				return
			default:
				continue
			}
		}

		waitDur := d.opts.PollInterval
		if nextDelay, ok := d.nextPendingDelay(ctx); ok && nextDelay < waitDur {
			waitDur = nextDelay
		}
		timer := time.NewTimer(waitDur)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-d.wakeupCh:
			timer.Stop()
		case <-timer.C:
		}
	}
}

func (d *WritebackOutboxDispatcher) nextPendingDelay(ctx context.Context) (time.Duration, bool) {
	var sec *float64
	err := d.store.pooled.QueryRow(ctx, `
		SELECT EXTRACT(EPOCH FROM (MIN(available_at) - now()))
		FROM table_writeback_outbox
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

// ReclaimExpiredLeases recovers zombie `processing` outbox items whose `locked_until` lease has expired.
func (d *WritebackOutboxDispatcher) ReclaimExpiredLeases(ctx context.Context) (int, error) {
	if d == nil || d.store == nil || d.store.pooled == nil {
		return 0, fmt.Errorf("%w: outbox dispatcher store is nil", ErrInvalid)
	}
	tag, err := d.store.pooled.Exec(ctx, `
		UPDATE table_writeback_outbox
		SET status = CASE WHEN attempts >= max_attempts THEN 'failed' ELSE 'pending' END,
		    locked_until = NULL,
		    available_at = CASE WHEN attempts >= max_attempts THEN available_at ELSE now() END,
		    last_error = CASE WHEN last_error = '' THEN 'writeback outbox lease expired' ELSE last_error END
		WHERE status = 'processing'
		  AND locked_until IS NOT NULL
		  AND locked_until <= now()
	`)
	if err != nil {
		return 0, mapPGError(err)
	}
	return int(tag.RowsAffected()), nil
}

// ClaimAndDispatchOne atomically claims one ready pending outbox row via `FOR UPDATE SKIP LOCKED`
// and dispatches it to the store's WritebackEnqueuer.
func (d *WritebackOutboxDispatcher) ClaimAndDispatchOne(ctx context.Context) (bool, error) {
	return d.claimAndDispatch(ctx, "", false)
}

// ClaimAndDispatchOneImmediate claims one pending outbox row ignoring backoff `available_at`.
func (d *WritebackOutboxDispatcher) ClaimAndDispatchOneImmediate(ctx context.Context) (bool, error) {
	return d.claimAndDispatch(ctx, "", true)
}

// DispatchByIdempotencyKey claims and dispatches a specific pending outbox item by idempotency_key.
func (d *WritebackOutboxDispatcher) DispatchByIdempotencyKey(ctx context.Context, idempotencyKey string, ignoreBackoff bool) (bool, error) {
	key := strings.TrimSpace(idempotencyKey)
	if key == "" {
		return false, nil
	}
	return d.claimAndDispatch(ctx, key, ignoreBackoff)
}

// DrainAllImmediate drains all currently pending outbox rows up to maxItems.
func (d *WritebackOutboxDispatcher) DrainAllImmediate(ctx context.Context, maxItems int) (int, error) {
	if maxItems <= 0 {
		maxItems = 100
	}
	done := 0
	for done < maxItems {
		ok, err := d.ClaimAndDispatchOneImmediate(ctx)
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

func (d *WritebackOutboxDispatcher) claimAndDispatch(ctx context.Context, idempotencyKey string, ignoreBackoff bool) (bool, error) {
	if d == nil || d.store == nil || d.store.pooled == nil {
		return false, fmt.Errorf("%w: outbox dispatcher store is nil", ErrInvalid)
	}
	enq := d.store.resolveWritebackEnqueuer()
	if enq == nil {
		return false, nil
	}
	_, _ = d.ReclaimExpiredLeases(ctx)

	availCond := "AND available_at <= now()"
	if ignoreBackoff {
		availCond = ""
	}
	leaseMs := max(int64(1), d.opts.LeaseDuration.Milliseconds())

	var (
		item WritebackOutboxItem
		err  error
	)
	if idempotencyKey != "" {
		query := fmt.Sprintf(`
			WITH next_item AS (
				SELECT id
				FROM table_writeback_outbox
				WHERE idempotency_key = $1
				  AND status = 'pending' %s
				LIMIT 1
				FOR UPDATE SKIP LOCKED
			)
			UPDATE table_writeback_outbox AS o
			SET status = 'processing',
			    attempts = o.attempts + 1,
			    locked_until = now() + ($2::bigint * interval '1 millisecond')
			FROM next_item
			WHERE o.id = next_item.id
			RETURNING o.id::text, o.table_id::text, o.batch_id::text, o.connector_slug,
			          o.payload_json, o.status, o.attempts, o.max_attempts,
			          o.locked_until, o.available_at, o.idempotency_key,
			          o.last_error, o.created_at, o.processed_at
		`, availCond)
		err = d.store.pooled.QueryRow(ctx, query, idempotencyKey, leaseMs).Scan(
			&item.ID, &item.TableID, &item.BatchID, &item.ConnectorSlug,
			&item.PayloadJSON, &item.Status, &item.Attempts, &item.MaxAttempts,
			&item.LockedUntil, &item.AvailableAt, &item.IdempotencyKey,
			&item.LastError, &item.CreatedAt, &item.ProcessedAt,
		)
	} else {
		query := fmt.Sprintf(`
			WITH next_item AS (
				SELECT id
				FROM table_writeback_outbox
				WHERE status = 'pending' %s
				ORDER BY available_at ASC, created_at ASC
				LIMIT 1
				FOR UPDATE SKIP LOCKED
			)
			UPDATE table_writeback_outbox AS o
			SET status = 'processing',
			    attempts = o.attempts + 1,
			    locked_until = now() + ($1::bigint * interval '1 millisecond')
			FROM next_item
			WHERE o.id = next_item.id
			RETURNING o.id::text, o.table_id::text, o.batch_id::text, o.connector_slug,
			          o.payload_json, o.status, o.attempts, o.max_attempts,
			          o.locked_until, o.available_at, o.idempotency_key,
			          o.last_error, o.created_at, o.processed_at
		`, availCond)
		err = d.store.pooled.QueryRow(ctx, query, leaseMs).Scan(
			&item.ID, &item.TableID, &item.BatchID, &item.ConnectorSlug,
			&item.PayloadJSON, &item.Status, &item.Attempts, &item.MaxAttempts,
			&item.LockedUntil, &item.AvailableAt, &item.IdempotencyKey,
			&item.LastError, &item.CreatedAt, &item.ProcessedAt,
		)
	}
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, mapPGError(err)
	}

	var env WritebackOutboxPayload
	if uErr := json.Unmarshal(item.PayloadJSON, &env); uErr != nil {
		_ = d.markFailure(ctx, item, fmt.Errorf("invalid outbox payload_json: %w", uErr))
		return true, uErr
	}
	connSlug := strings.TrimSpace(env.ConnectorSlug)
	if connSlug == "" {
		connSlug = item.ConnectorSlug
	}

	jobCtx, cancel := context.WithTimeout(ctx, d.opts.JobTimeout)
	defer cancel()

	_, wbErr := enq.EnqueueWriteback(jobCtx, extsdk.WritebackEnqueueInput{
		OrgID:          env.OrgID,
		SpaceID:        env.SpaceID,
		SpaceSlug:      env.SpaceSlug,
		ConnectorSlug:  connSlug,
		IdempotencyKey: item.IdempotencyKey,
		Operation:      env.Operation,
		ApprovalID:     env.ApprovalID,
		ActionID:       env.ActionID,
		ActorID:        env.ActorID,
		Payload:        env.Payload,
	})
	if wbErr != nil {
		if markErr := d.markFailure(ctx, item, wbErr); markErr != nil {
			return true, errors.Join(wbErr, markErr)
		}
		return true, wbErr
	}

	if _, err := d.store.pooled.Exec(ctx, `
		UPDATE table_writeback_outbox
		SET status = 'done',
		    locked_until = NULL,
		    last_error = '',
		    processed_at = now()
		WHERE id = $1::uuid
	`, item.ID); err != nil {
		return true, mapPGError(err)
	}
	return true, nil
}

func (d *WritebackOutboxDispatcher) markFailure(ctx context.Context, item WritebackOutboxItem, runErr error) error {
	errMsg := runErr.Error()
	if len(errMsg) > 2000 {
		errMsg = errMsg[:2000]
	}
	if item.Attempts >= item.MaxAttempts {
		_, err := d.store.pooled.Exec(ctx, `
			UPDATE table_writeback_outbox
			SET status = 'failed',
			    locked_until = NULL,
			    last_error = $1
			WHERE id = $2::uuid
		`, errMsg, item.ID)
		return mapPGError(err)
	}
	backoff := computeOutboxBackoff(d.opts.BaseBackoff, d.opts.MaxBackoff, item.Attempts)
	nextAvail := time.Now().UTC().Add(backoff)
	_, err := d.store.pooled.Exec(ctx, `
		UPDATE table_writeback_outbox
		SET status = 'pending',
		    locked_until = NULL,
		    available_at = $1,
		    last_error = $2
		WHERE id = $3::uuid
	`, nextAvail, errMsg, item.ID)
	return mapPGError(err)
}

func computeOutboxBackoff(base, maxDur time.Duration, attempt int) time.Duration {
	if base <= 0 {
		base = DefaultWritebackOutboxBaseBackoff
	}
	if maxDur <= 0 {
		maxDur = DefaultWritebackOutboxMaxBackoff
	}
	if attempt <= 1 {
		if base > maxDur {
			return maxDur
		}
		return base
	}
	shift := attempt - 1
	if shift > 16 {
		shift = 16
	}
	dur := base * time.Duration(1<<shift)
	if dur <= 0 || dur > maxDur {
		return maxDur
	}
	return dur
}
