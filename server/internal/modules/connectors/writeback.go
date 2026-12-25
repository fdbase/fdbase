package connectors

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/fdbase/fdbase/server/internal/core/approvals"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// EnqueueWriteback verifies the caller's L1 HITL approval reference and transactionally enqueues
// an idempotent external writeback item into connector_writeback_outbox.
// Implements extsdk.WritebackEnqueuer.
func (s *Service) EnqueueWriteback(ctx context.Context, in extsdk.WritebackEnqueueInput) (*extsdk.WritebackOutboxItem, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	orgID := strings.TrimSpace(in.OrgID)
	spaceID := strings.TrimSpace(in.SpaceID)
	idemKey := strings.TrimSpace(in.IdempotencyKey)
	operation := strings.TrimSpace(in.Operation)
	approvalID := strings.TrimSpace(in.ApprovalID)
	approvalPolicy := strings.TrimSpace(in.ApprovalPolicy)

	if orgID == "" || spaceID == "" {
		return nil, fmt.Errorf("%w: org_id and space_id are required", ErrInvalidInput)
	}
	if idemKey == "" {
		return nil, fmt.Errorf("%w: idempotency_key is required", ErrInvalidInput)
	}
	if !extsdk.IsValidOntologyIdent(operation) {
		return nil, fmt.Errorf("%w: invalid writeback operation %q", ErrInvalidInput, operation)
	}

	autoL1Requested := approvalID == "" && approvalPolicy == ApprovalPolicyAutoL1
	if approvalID == "" && !autoL1Requested {
		if approvalPolicy != "" {
			return nil, fmt.Errorf("%w: unsupported approval_policy %q", ErrAutoApproveDenied, approvalPolicy)
		}
		return nil, ErrApprovalRequired
	}
	if approvalID != "" {
		if _, err := uuid.Parse(approvalID); err != nil {
			return nil, fmt.Errorf("%w: approval_id must be a valid UUID", ErrApprovalRequired)
		}
	}

	// Resolve target connector source (by ID or slug).
	var (
		src *ConnectorSource
		err error
	)
	if strings.TrimSpace(in.ConnectorID) != "" {
		src, err = s.GetSource(ctx, orgID, in.ConnectorID)
	} else if strings.TrimSpace(in.ConnectorSlug) != "" {
		src, err = s.GetSourceBySlug(ctx, orgID, spaceID, in.ConnectorSlug)
	} else {
		return nil, fmt.Errorf("%w: connector_id or connector_slug is required", ErrInvalidInput)
	}
	if err != nil {
		return nil, err
	}
	if src.SpaceID != spaceID {
		return nil, ErrNotFound
	}
	if !src.SupportsWriteback || !slices.Contains(src.WritebackOperations, operation) {
		return nil, fmt.Errorf("%w: connector %q does not allow operation %q", ErrWritebackUnsupported, src.Slug, operation)
	}

	// Enforce L1 HITL approval verification (fail closed when ApprovalVerifier is absent or unapproved).
	s.mu.RLock()
	verifier := s.approvals
	s.mu.RUnlock()
	if verifier == nil {
		return nil, fmt.Errorf("%w: approval verifier unavailable", ErrApprovalRequired)
	}

	payload := in.Payload
	if payload == nil {
		payload = map[string]any{}
	}

	// Pre-write ETag optimistic concurrency check (Tier-1 guard against stale writes) MUST run
	// BEFORE issuing any policy:auto_l1 approval or consuming rate-limit quota so stale writes
	// never create orphan approval_requests rows.
	if err := s.checkWritebackETagPrecondition(ctx, src, payload); err != nil {
		return nil, err
	}

	if autoL1Requested {
		// Return existing idempotent item before issuing a duplicate auto_l1 approval or consuming rate quota.
		if existing, getErr := s.getOutboxByIdempotencyKey(ctx, orgID, src.ID, idemKey); getErr == nil && existing != nil {
			existing.ConnectorSlug = src.Slug
			return existing, nil
		}
		issuedID, scrubbed, autoErr := s.issueAutoL1Approval(ctx, src, in, verifier)
		if autoErr != nil {
			return nil, autoErr
		}
		approvalID = issuedID
		payload = scrubbed
	}

	appReq, appErr := verifier.Get(ctx, approvalID)
	if appErr != nil {
		return nil, fmt.Errorf("%w: lookup approval %s: %v", ErrApprovalNotApproved, approvalID, appErr)
	}
	if appReq.Status != approvals.StatusApproved {
		return nil, fmt.Errorf("%w: approval %s has status %q (expected approved)", ErrApprovalNotApproved, approvalID, appReq.Status)
	}
	if appReq.OrgID != orgID || appReq.SpaceID != spaceID {
		return nil, fmt.Errorf("%w: approval %s belongs to a different org/space", ErrApprovalNotApproved, approvalID)
	}
	if err := validateWritebackApprovalBinding(appReq, src, operation); err != nil {
		return nil, err
	}

	// Prevent replaying a consumed approval_id across different writebacks / idempotency keys.
	if existingByApproval, findErr := s.findOutboxByApprovalID(ctx, orgID, approvalID); findErr == nil && len(existingByApproval) > 0 {
		for _, ex := range existingByApproval {
			if ex.ConnectorID == src.ID && ex.Operation == operation && ex.IdempotencyKey == idemKey {
				ex.ConnectorSlug = src.Slug
				return &ex, nil
			}
			// Direct writeback approvals are strictly single-use; ontology.action approvals
			// are single-use per (connector_id, operation).
			if appReq.Kind != "ontology.action" || (ex.ConnectorID == src.ID && ex.Operation == operation) {
				return nil, fmt.Errorf("%w: approval %s already consumed by writeback %s", ErrApprovalNotApproved, approvalID, ex.ID)
			}
		}
	}

	maxAttempts := in.MaxAttempts
	if maxAttempts <= 0 {
		maxAttempts = defaultMaxAttempts
	}
	if maxAttempts > 20 {
		maxAttempts = 20
	}
	payloadJSON, err := json.Marshal(payload)
	if err != nil {
		return nil, fmt.Errorf("%w: marshal writeback payload: %v", ErrInvalidInput, err)
	}

	id := uuid.NewString()
	auditRef := "audit:wb:" + id

	const insertSQL = `
		INSERT INTO connector_writeback_outbox (
			id, org_id, space_id, connector_id, idempotency_key, operation,
			payload_jsonb, status, attempt_count, max_attempts, next_retry_at,
			approval_id, action_id, actor_id, audit_ref
		) VALUES (
			$1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6,
			$7::jsonb, $8, 0, $9, now(),
			$10::uuid, $11, $12, $13
		)
		ON CONFLICT (connector_id, idempotency_key) DO NOTHING
		RETURNING id::text, org_id::text, space_id::text, connector_id::text,
		          idempotency_key, operation, payload_jsonb, status, attempt_count, max_attempts,
		          next_retry_at, last_error, external_ref, result_jsonb,
		          approval_id::text, action_id, actor_id, audit_ref,
		          created_at, updated_at, completed_at
	`
	item, scanErr := scanOutboxItem(s.pool.QueryRow(ctx, insertSQL,
		id, orgID, spaceID, src.ID, idemKey, operation,
		payloadJSON, OutboxStatusPending, maxAttempts,
		approvalID, strings.TrimSpace(in.ActionID), strings.TrimSpace(in.ActorID), auditRef,
	))
	if scanErr != nil {
		if errors.Is(scanErr, pgx.ErrNoRows) {
			// Idempotent hit: return existing outbox item without duplicating.
			existing, getErr := s.getOutboxByIdempotencyKey(ctx, orgID, src.ID, idemKey)
			if getErr != nil {
				return nil, getErr
			}
			existing.ConnectorSlug = src.Slug
			return existing, nil
		}
		if isPGUniqueViolation(scanErr) {
			return nil, fmt.Errorf("%w: approval %s already consumed for connector %q operation %q", ErrApprovalNotApproved, approvalID, src.Slug, operation)
		}
		return nil, scanErr
	}
	item.ConnectorSlug = src.Slug

	// Wake event-driven writeback workers immediately via PostgreSQL NOTIFY (best-effort;
	// durable outbox row is already committed and fallback polling handles missed signals).
	s.notifyWriteback(ctx, item.ID)

	auditDetail := map[string]any{
		"connector_id":    src.ID,
		"connector_slug":  src.Slug,
		"operation":       operation,
		"idempotency_key": idemKey,
		"approval_id":     approvalID,
		"action_id":       in.ActionID,
		"audit_ref":       auditRef,
	}
	if autoL1Requested {
		auditDetail["approval_policy"] = ApprovalPolicyAutoL1
		auditDetail["decided_by"] = ApprovalPolicyAutoL1
	}
	_ = verifier.RecordAudit(ctx, approvals.AuditEntry{
		OrgID:      orgID,
		SpaceID:    spaceID,
		ActorType:  "user",
		ActorID:    firstNonEmpty(in.ActorID, appReq.DecidedBy, "system"),
		Action:     "connectors.writeback.enqueued",
		TargetType: "connector_writeback",
		TargetID:   item.ID,
		Detail:     auditDetail,
	})
	return item, nil
}

// GetWriteback fetches one writeback outbox item scoped by orgID and ID.
func (s *Service) GetWriteback(ctx context.Context, orgID, id string) (*extsdk.WritebackOutboxItem, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	if _, err := uuid.Parse(strings.TrimSpace(id)); err != nil {
		return nil, ErrNotFound
	}
	const q = `
		SELECT o.id::text, o.org_id::text, o.space_id::text, o.connector_id::text, cs.slug,
		       o.idempotency_key, o.operation, o.payload_jsonb, o.status, o.attempt_count, o.max_attempts,
		       o.next_retry_at, o.last_error, o.external_ref, o.result_jsonb,
		       o.approval_id::text, o.action_id, o.actor_id, o.audit_ref,
		       o.created_at, o.updated_at, o.completed_at
		FROM connector_writeback_outbox o
		JOIN connector_sources cs ON cs.id = o.connector_id
		WHERE o.id = $1::uuid AND ($2 = '' OR o.org_id = $2::uuid)
	`
	item, err := scanOutboxItemWithSlug(s.pool.QueryRow(ctx, q, strings.TrimSpace(id), strings.TrimSpace(orgID)))
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrNotFound
		}
		return nil, err
	}
	return item, nil
}

// ListWritebacks lists writeback outbox items for a space or connector.
func (s *Service) ListWritebacks(ctx context.Context, filter WritebackListFilter) ([]extsdk.WritebackOutboxItem, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	limit := filter.Limit
	if limit <= 0 {
		limit = 50
	}
	if limit > 200 {
		limit = 200
	}
	offset := filter.Offset
	if offset < 0 {
		offset = 0
	}

	conds := make([]string, 0, 4)
	args := make([]any, 0, 6)
	pos := 1

	if orgID := strings.TrimSpace(filter.OrgID); orgID != "" {
		conds = append(conds, fmt.Sprintf("o.org_id = $%d::uuid", pos))
		args = append(args, orgID)
		pos++
	}
	if spaceID := strings.TrimSpace(filter.SpaceID); spaceID != "" {
		conds = append(conds, fmt.Sprintf("o.space_id = $%d::uuid", pos))
		args = append(args, spaceID)
		pos++
	} else if filter.SpaceIDs != nil {
		cleanIDs := cleanUUIDSlice(filter.SpaceIDs)
		if len(cleanIDs) == 0 {
			return []extsdk.WritebackOutboxItem{}, nil
		}
		conds = append(conds, fmt.Sprintf("o.space_id = ANY($%d::uuid[])", pos))
		args = append(args, cleanIDs)
		pos++
	}
	if connID := strings.TrimSpace(filter.ConnectorID); connID != "" {
		if _, err := uuid.Parse(connID); err != nil {
			return []extsdk.WritebackOutboxItem{}, nil
		}
		conds = append(conds, fmt.Sprintf("o.connector_id = $%d::uuid", pos))
		args = append(args, connID)
		pos++
	}
	if st := strings.TrimSpace(filter.Status); st != "" {
		conds = append(conds, fmt.Sprintf("o.status = $%d", pos))
		args = append(args, st)
		pos++
	}
	whereClause := "TRUE"
	if len(conds) > 0 {
		whereClause = strings.Join(conds, " AND ")
	}
	q := fmt.Sprintf(`
		SELECT o.id::text, o.org_id::text, o.space_id::text, o.connector_id::text, cs.slug,
		       o.idempotency_key, o.operation, o.payload_jsonb, o.status, o.attempt_count, o.max_attempts,
		       o.next_retry_at, o.last_error, o.external_ref, o.result_jsonb,
		       o.approval_id::text, o.action_id, o.actor_id, o.audit_ref,
		       o.created_at, o.updated_at, o.completed_at
		FROM connector_writeback_outbox o
		JOIN connector_sources cs ON cs.id = o.connector_id
		WHERE %s
		ORDER BY o.created_at DESC
		LIMIT $%d OFFSET $%d
	`, whereClause, pos, pos+1)
	args = append(args, limit, offset)

	rows, err := s.pool.Query(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]extsdk.WritebackOutboxItem, 0)
	for rows.Next() {
		item, err := scanOutboxItemWithSlug(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, *item)
	}
	return out, rows.Err()
}

// ProcessDueWritebacks claims due `pending` outbox items with `FOR UPDATE SKIP LOCKED`,
// groups them by connector_id (1 GetSource + 1 Vault decrypt + 1 reused pooled client per connector),
// dispatches concurrently with bounded workers (4-8), and commits all final statuses in one UNNEST UPDATE.
func (s *Service) ProcessDueWritebacks(ctx context.Context, limit int) (int, error) {
	if s == nil || s.pool == nil {
		return 0, nil
	}
	if limit <= 0 {
		limit = 20
	}
	claimed, err := s.claimDueWritebacks(ctx, limit)
	if err != nil {
		return 0, err
	}
	if len(claimed) == 0 {
		return 0, nil
	}
	return s.executeWritebackBatch(ctx, claimed)
}

// notifyWriteback emits a PostgreSQL NOTIFY on WritebackNotifyChannel to wake listening workers.
func (s *Service) notifyWriteback(ctx context.Context, payload string) {
	if s == nil || s.pool == nil {
		return
	}
	_, _ = s.pool.Exec(ctx, `SELECT pg_notify($1, $2)`, WritebackNotifyChannel, payload)
}

// RunWritebackListener listens on PostgreSQL channel WritebackNotifyChannel (using DirectPool
// when configured, falling back to Pool) and invokes onWake on each notification and reconnect.
// Always executes UNLISTEN * before releasing connections back to the pool. Blocks until ctx is canceled.
func (s *Service) RunWritebackListener(ctx context.Context, onWake func()) {
	s.runWritebackListener(ctx, nil, onWake)
}

func (s *Service) runWritebackListener(ctx context.Context, onReady func(), onWake func()) {
	if s == nil {
		return
	}
	listenPool := s.directPool
	if listenPool == nil {
		listenPool = s.pool
	}
	if listenPool == nil {
		return
	}

	backoff := 100 * time.Millisecond
	const maxBackoff = 5 * time.Second
	var readyOnce sync.Once

	for {
		if ctx.Err() != nil {
			return
		}
		connectedOnce, err := s.listenWritebackOnce(ctx, func() {
			if onReady != nil {
				readyOnce.Do(onReady)
			}
		}, onWake)
		if ctx.Err() != nil {
			return
		}
		if connectedOnce {
			backoff = 100 * time.Millisecond
		}
		if err != nil {
			slog.Warn("connectors writeback LISTEN connection interrupted; reconnecting",
				"channel", WritebackNotifyChannel,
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

func (s *Service) listenWritebackOnce(ctx context.Context, onReady func(), onWake func()) (connectedOnce bool, retErr error) {
	listenPool := s.directPool
	if listenPool == nil {
		listenPool = s.pool
	}
	conn, err := listenPool.Acquire(ctx)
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

	if _, err := conn.Exec(ctx, "LISTEN "+WritebackNotifyChannel); err != nil {
		return false, err
	}
	listened = true
	if onReady != nil {
		onReady()
	}
	// Trigger an immediate catch-up sweep after (re)connect so nothing enqueued before LISTEN is missed.
	if onWake != nil {
		onWake()
	}

	for {
		notif, err := conn.Conn().WaitForNotification(ctx)
		if err != nil {
			return true, err
		}
		if notif != nil && onWake != nil {
			onWake()
		}
	}
}

// RunWritebackWorker runs an event-driven writeback outbox dispatcher backed by PG LISTEN/NOTIFY
// with fallbackInterval polling for retry backoffs and disconnect resilience. Blocks until ctx is canceled.
func (s *Service) RunWritebackWorker(ctx context.Context, fallbackInterval time.Duration, batchLimit int) {
	s.runWritebackWorkerWithReady(ctx, fallbackInterval, batchLimit, nil)
}

func (s *Service) runWritebackWorkerWithReady(ctx context.Context, fallbackInterval time.Duration, batchLimit int, onReady func()) {
	if s == nil || s.pool == nil {
		return
	}
	if fallbackInterval <= 0 {
		fallbackInterval = 10 * time.Second
	}
	if batchLimit <= 0 {
		batchLimit = 20
	}

	wakeCh := make(chan struct{}, 1)
	signalWake := func() {
		select {
		case wakeCh <- struct{}{}:
		default:
		}
	}

	var listenerWG sync.WaitGroup
	listenerWG.Add(1)
	go func() {
		defer listenerWG.Done()
		s.runWritebackListener(ctx, onReady, signalWake)
	}()
	defer listenerWG.Wait()

	drain := func() {
		for {
			if ctx.Err() != nil {
				return
			}
			tickCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
			n, err := s.ProcessDueWritebacks(tickCtx, batchLimit)
			cancel()
			if err != nil {
				if ctx.Err() == nil {
					slog.Warn("connectors writeback outbox sweep failed", "error", err)
				}
				return
			}
			if n > 0 {
				slog.Info("connectors writeback outbox processed", "count", n)
			}
			if n < batchLimit {
				return
			}
		}
	}

	ticker := time.NewTicker(fallbackInterval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-wakeCh:
			drain()
		case <-ticker.C:
			drain()
		}
	}
}

// DispatchWriteback immediately claims and executes one specific pending outbox item.
func (s *Service) DispatchWriteback(ctx context.Context, orgID, spaceID, outboxID string) (*extsdk.WritebackOutboxItem, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	if _, err := uuid.Parse(strings.TrimSpace(outboxID)); err != nil {
		return nil, ErrNotFound
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	const claimOne = `
		UPDATE connector_writeback_outbox
		SET status = $1, attempt_count = attempt_count + 1, updated_at = now()
		WHERE id = $2::uuid
		  AND ($3 = '' OR org_id = $3::uuid)
		  AND ($4 = '' OR space_id = $4::uuid)
		  AND status = $5
		RETURNING id::text, org_id::text, space_id::text, connector_id::text,
		          idempotency_key, operation, payload_jsonb, status, attempt_count, max_attempts,
		          next_retry_at, last_error, external_ref, result_jsonb,
		          approval_id::text, action_id, actor_id, audit_ref,
		          created_at, updated_at, completed_at
	`
	item, err := scanOutboxItem(tx.QueryRow(ctx, claimOne, OutboxStatusDispatched, strings.TrimSpace(outboxID), strings.TrimSpace(orgID), strings.TrimSpace(spaceID), OutboxStatusPending))
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			existing, getErr := s.GetWriteback(ctx, orgID, outboxID)
			if getErr != nil {
				return nil, getErr
			}
			if spaceID != "" && existing.SpaceID != spaceID {
				return nil, ErrNotFound
			}
			return existing, nil
		}
		return nil, err
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}
	_ = s.executeClaimedWriteback(ctx, item)
	return s.GetWriteback(ctx, orgID, item.ID)
}

// RetryWriteback resets a dead_letter (or pending) writeback outbox item for immediate retry,
// optionally dispatching it synchronously.
func (s *Service) RetryWriteback(ctx context.Context, orgID, spaceID, outboxID string, dispatchNow bool) (*extsdk.WritebackOutboxItem, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	existing, err := s.GetWriteback(ctx, orgID, outboxID)
	if err != nil {
		return nil, err
	}
	if spaceID != "" && existing.SpaceID != spaceID {
		return nil, ErrNotFound
	}
	if existing.Status == OutboxStatusSucceeded {
		return existing, nil
	}
	if existing.Status == OutboxStatusDispatched {
		return nil, fmt.Errorf("%w: writeback %s is currently dispatched/in-flight", ErrConflict, existing.ID)
	}

	newMaxAttempts := existing.MaxAttempts
	if existing.AttemptCount >= newMaxAttempts {
		newMaxAttempts = existing.AttemptCount + 1
	}
	_, err = s.pool.Exec(ctx, `
		UPDATE connector_writeback_outbox
		SET status = $1, max_attempts = $2, next_retry_at = now(), completed_at = NULL, updated_at = now()
		WHERE id = $3::uuid AND org_id = $4::uuid
	`, OutboxStatusPending, newMaxAttempts, existing.ID, existing.OrgID)
	if err != nil {
		return nil, err
	}
	if dispatchNow {
		return s.DispatchWriteback(ctx, existing.OrgID, existing.SpaceID, existing.ID)
	}
	s.notifyWriteback(ctx, existing.ID)
	return s.GetWriteback(ctx, existing.OrgID, existing.ID)
}

func (s *Service) claimDueWritebacks(ctx context.Context, limit int) ([]extsdk.WritebackOutboxItem, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	const q = `
		WITH due AS (
			SELECT id
			FROM connector_writeback_outbox
			WHERE (status = 'pending' AND next_retry_at <= now())
			   OR (status = 'dispatched' AND updated_at <= now() - interval '5 minutes')
			ORDER BY next_retry_at ASC, created_at ASC
			FOR UPDATE SKIP LOCKED
			LIMIT $1
		)
		UPDATE connector_writeback_outbox o
		SET status = 'dispatched', attempt_count = o.attempt_count + 1, updated_at = now()
		FROM due
		WHERE o.id = due.id
		RETURNING o.id::text, o.org_id::text, o.space_id::text, o.connector_id::text,
		          o.idempotency_key, o.operation, o.payload_jsonb, o.status, o.attempt_count, o.max_attempts,
		          o.next_retry_at, o.last_error, o.external_ref, o.result_jsonb,
		          o.approval_id::text, o.action_id, o.actor_id, o.audit_ref,
		          o.created_at, o.updated_at, o.completed_at
	`
	rows, err := tx.Query(ctx, q, limit)
	if err != nil {
		return nil, err
	}
	items := make([]extsdk.WritebackOutboxItem, 0, limit)
	for rows.Next() {
		item, scanErr := scanOutboxItem(rows)
		if scanErr != nil {
			rows.Close()
			return nil, scanErr
		}
		items = append(items, *item)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}
	return items, nil
}

func (s *Service) executeClaimedWriteback(ctx context.Context, item *extsdk.WritebackOutboxItem) error {
	src, err := s.GetSource(ctx, item.OrgID, item.ConnectorID)
	if err != nil {
		return s.handleWritebackFailure(ctx, nil, item, &DriverError{Retryable: false, Err: err}, nil)
	}
	item.ConnectorSlug = src.Slug

	driver, err := s.getDriverForSource(src)
	if err != nil {
		return s.handleWritebackFailure(ctx, src, item, &DriverError{Retryable: false, Err: err}, nil)
	}
	secrets, err := s.decryptSecrets(ctx, src.OrgID, src.ID)
	if err != nil {
		return s.handleWritebackFailure(ctx, src, item, &DriverError{Retryable: false, Err: err}, nil)
	}
	defer extsdk.ClearSecrets(secrets)

	// Re-verify if_match_etag right before dispatch (TOCTOU protection against stale writes).
	if etagErr := s.checkWritebackETagPrecondition(ctx, src, item.Payload); etagErr != nil {
		return s.handleWritebackFailure(ctx, src, item, &DriverError{Retryable: false, Err: etagErr}, secrets)
	}

	ifMatchETag := extractIfMatchETag(item.Payload)
	originTag := generateOriginTag(item.ID)
	sourcePK := extractPayloadString(item.Payload, "source_pk")
	sourceTable := firstNonEmpty(extractPayloadString(item.Payload, "source_table"), src.SourceTable)

	spaceSlug := "space-" + src.SpaceID[:8]
	wbReq := extsdk.WritebackRequest{
		RequestID:   item.IdempotencyKey,
		ConnectorID: src.ID,
		SpaceSlug:   spaceSlug,
		Operation:   item.Operation,
		ApprovalID:  item.ApprovalID,
		ActionID:    item.ActionID,
		ActorID:     item.ActorID,
		IfMatchETag: ifMatchETag,
		OriginTag:   originTag,
		Payload:     item.Payload,
	}
	principal := extsdk.Principal{
		OrgID:  item.OrgID,
		UserID: item.ActorID,
	}

	resp, wbErr := driver.Writeback(ctx, src, secrets, principal, wbReq)
	if wbErr != nil {
		return s.handleWritebackFailure(ctx, src, item, wbErr, secrets)
	}
	if resp == nil || resp.Status != extsdk.WritebackStatusSucceeded {
		retryable := resp == nil || resp.Retryable
		msg := "writeback did not succeed"
		if resp != nil && resp.Message != "" {
			msg = scrubSecrets(resp.Message, secrets)
		}
		return s.handleWritebackFailure(ctx, src, item, &DriverError{Retryable: retryable, Message: msg}, secrets)
	}

	now := s.now()
	resJSON, _ := json.Marshal(resp.Result)
	if len(resJSON) == 0 || string(resJSON) == "null" {
		resJSON = []byte(`{}`)
	}
	_, err = s.pool.Exec(ctx, `
		UPDATE connector_writeback_outbox
		SET status = $1, external_ref = $2, result_jsonb = $3::jsonb,
		    last_error = '', completed_at = $4, updated_at = now()
		WHERE id = $5::uuid
	`, OutboxStatusSucceeded, resp.ExternalRef, resJSON, now, item.ID)
	if err != nil {
		return err
	}
	item.Status = OutboxStatusSucceeded
	item.ExternalRef = resp.ExternalRef
	item.Result = resp.Result
	item.CompletedAt = &now

	// L2-09: Immediate projection push-forward + 10-minute echo suppression cache registration.
	newETag := firstNonEmpty(
		resp.NewETag,
		extractPayloadString(resp.Result, "new_etag"),
		extractPayloadString(resp.Result, "source_etag"),
	)
	if sourcePK == "" {
		sourcePK = extractPayloadString(resp.Result, "source_pk")
	}
	effectiveOrigin := firstNonEmpty(resp.OriginTag, originTag)
	if sourcePK != "" {
		patch := extractWritebackProjectionPatch(item.Payload, resp)
		var expectedChecksum string
		if len(patch) > 0 || newETag != "" {
			if csum, pfErr := s.pushForwardProjection(ctx, src, sourceTable, sourcePK, newETag, patch); pfErr == nil {
				expectedChecksum = csum
			}
		}
		_ = s.recordWritebackEcho(ctx, src, sourceTable, sourcePK, effectiveOrigin, newETag, expectedChecksum, item.ID)
	}

	s.recordWritebackAudit(ctx, item, "connectors.writeback.succeeded", map[string]any{
		"connector_slug": src.Slug,
		"operation":      item.Operation,
		"external_ref":   resp.ExternalRef,
		"attempt_count":  item.AttemptCount,
	})
	s.emitCloudEvent(ctx, EventWritebackCompleted, item.OrgID, item.SpaceID, "", map[string]any{
		"outbox_id":       item.ID,
		"connector_id":    item.ConnectorID,
		"connector_slug":  src.Slug,
		"idempotency_key": item.IdempotencyKey,
		"operation":       item.Operation,
		"approval_id":     item.ApprovalID,
		"external_ref":    resp.ExternalRef,
		"attempt_count":   item.AttemptCount,
	})
	return nil
}

func (s *Service) handleWritebackFailure(ctx context.Context, src *ConnectorSource, item *extsdk.WritebackOutboxItem, cause error, secrets map[string]string) error {
	errMsg := scrubSecrets(cause.Error(), secrets)
	if len(errMsg) > 1024 {
		errMsg = errMsg[:1024]
	}
	retryable := IsRetryableDriverError(cause)
	if retryable && item.AttemptCount < item.MaxAttempts {
		delay := s.computeBackoff(item.AttemptCount)
		nextRetry := time.Now().UTC().Add(delay)
		_, _ = s.pool.Exec(ctx, `
			UPDATE connector_writeback_outbox
			SET status = $1, next_retry_at = $2, last_error = $3, updated_at = now()
			WHERE id = $4::uuid
		`, OutboxStatusPending, nextRetry, errMsg, item.ID)
		item.Status = OutboxStatusPending
		item.NextRetryAt = nextRetry
		item.LastError = errMsg
		return cause
	}

	// Exhausted attempts or non-retryable error -> dead_letter + optional compensation hook.
	now := time.Now().UTC()
	finalStatus := OutboxStatusDeadLetter
	s.mu.RLock()
	compHook := s.compensationHook
	s.mu.RUnlock()

	item.Status = finalStatus
	item.LastError = errMsg
	item.CompletedAt = &now

	_, _ = s.pool.Exec(ctx, `
		UPDATE connector_writeback_outbox
		SET status = $1, last_error = $2, completed_at = $3, updated_at = now()
		WHERE id = $4::uuid
	`, finalStatus, errMsg, now, item.ID)

	if compHook != nil {
		if compErr := compHook(ctx, *item, cause); compErr == nil {
			// Leave dead_letter status unless compensation explicitly completed; record in audit.
			s.recordWritebackAudit(ctx, item, "connectors.writeback.compensation_triggered", map[string]any{
				"operation":     item.Operation,
				"attempt_count": item.AttemptCount,
			})
		}
	}

	slug := item.ConnectorSlug
	if src != nil {
		slug = src.Slug
	}
	s.recordWritebackAudit(ctx, item, "connectors.writeback.dead_letter", map[string]any{
		"connector_slug": slug,
		"operation":      item.Operation,
		"attempt_count":  item.AttemptCount,
		"error":          errMsg,
	})
	s.emitCloudEvent(ctx, EventWritebackFailed, item.OrgID, item.SpaceID, "", map[string]any{
		"outbox_id":       item.ID,
		"connector_id":    item.ConnectorID,
		"connector_slug":  slug,
		"idempotency_key": item.IdempotencyKey,
		"operation":       item.Operation,
		"approval_id":     item.ApprovalID,
		"status":          finalStatus,
		"attempt_count":   item.AttemptCount,
		"error":           errMsg,
	})
	return cause
}

func (s *Service) computeBackoff(attempt int) time.Duration {
	if attempt <= 1 {
		return s.retryBase
	}
	shift := attempt - 1
	if shift > 10 {
		shift = 10
	}
	d := s.retryBase * time.Duration(1<<shift)
	if d > s.retryMax {
		return s.retryMax
	}
	return d
}

func (s *Service) recordWritebackAudit(ctx context.Context, item *extsdk.WritebackOutboxItem, action string, detail map[string]any) {
	s.mu.RLock()
	verifier := s.approvals
	s.mu.RUnlock()
	if verifier == nil || item == nil {
		return
	}
	_ = verifier.RecordAudit(ctx, approvals.AuditEntry{
		OrgID:      item.OrgID,
		SpaceID:    item.SpaceID,
		ActorType:  "system",
		ActorID:    firstNonEmpty(item.ActorID, "connectors-outbox"),
		Action:     action,
		TargetType: "connector_writeback",
		TargetID:   item.ID,
		Detail:     detail,
	})
}

func validateWritebackApprovalBinding(appReq approvals.ApprovalRequest, src *ConnectorSource, operation string) error {
	switch appReq.Kind {
	case "ext.connectors.writeback", "connector.writeback", "ontology.action":
	default:
		return fmt.Errorf("%w: approval kind %q is not authorized for connector writeback", ErrApprovalNotApproved, appReq.Kind)
	}
	var payload map[string]any
	if len(appReq.Payload) > 0 {
		if err := json.Unmarshal(appReq.Payload, &payload); err != nil {
			return fmt.Errorf("%w: approval %s has malformed payload", ErrApprovalNotApproved, appReq.ID)
		}
	}
	if payload == nil {
		return fmt.Errorf("%w: approval %s payload does not bind connector/operation", ErrApprovalNotApproved, appReq.ID)
	}

	matchesConnector := func(m map[string]any) bool {
		if m == nil {
			return false
		}
		cid := strings.TrimSpace(fmt.Sprintf("%v", m["connector_id"]))
		cslug := strings.ToLower(strings.TrimSpace(fmt.Sprintf("%v", m["connector_slug"])))
		conn := strings.ToLower(strings.TrimSpace(fmt.Sprintf("%v", m["connector"])))
		if cid == "<nil>" {
			cid = ""
		}
		if cslug == "<nil>" {
			cslug = ""
		}
		if conn == "<nil>" {
			conn = ""
		}
		return cid == src.ID || cslug == src.Slug || conn == src.ID || conn == src.Slug
	}
	matchesOp := func(m map[string]any) bool {
		if m == nil {
			return false
		}
		op, _ := m["operation"].(string)
		return strings.TrimSpace(op) == operation
	}

	// 1) Direct writeback approval binding: payload.{connector_id|connector_slug|connector, operation}.
	if matchesConnector(payload) && matchesOp(payload) {
		return nil
	}

	// 2) Ontology action approval binding: inspect staging_diff / effects / writebacks entries.
	if appReq.Kind == "ontology.action" {
		for _, listKey := range []string{"writebacks", "effects", "staging_diff"} {
			rawList, ok := payload[listKey].([]any)
			if !ok {
				continue
			}
			for _, rawItem := range rawList {
				item, ok := rawItem.(map[string]any)
				if !ok {
					continue
				}
				if kind, _ := item["kind"].(string); kind != "" && kind != string(extsdk.EffectConnectorWriteback) {
					continue
				}
				if matchesConnector(item) && matchesOp(item) {
					return nil
				}
			}
		}
	}

	return fmt.Errorf("%w: approval %s is not bound to connector %q operation %q", ErrApprovalNotApproved, appReq.ID, src.Slug, operation)
}

func (s *Service) findOutboxByApprovalID(ctx context.Context, orgID, approvalID string) ([]extsdk.WritebackOutboxItem, error) {
	const q = `
		SELECT id::text, org_id::text, space_id::text, connector_id::text,
		       idempotency_key, operation, payload_jsonb, status, attempt_count, max_attempts,
		       next_retry_at, last_error, external_ref, result_jsonb,
		       approval_id::text, action_id, actor_id, audit_ref,
		       created_at, updated_at, completed_at
		FROM connector_writeback_outbox
		WHERE approval_id = $1::uuid AND ($2 = '' OR org_id = $2::uuid)
	`
	rows, err := s.pool.Query(ctx, q, approvalID, orgID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]extsdk.WritebackOutboxItem, 0, 2)
	for rows.Next() {
		item, scanErr := scanOutboxItem(rows)
		if scanErr != nil {
			return nil, scanErr
		}
		out = append(out, *item)
	}
	return out, rows.Err()
}

func (s *Service) getOutboxByIdempotencyKey(ctx context.Context, orgID, connectorID, idemKey string) (*extsdk.WritebackOutboxItem, error) {
	const q = `
		SELECT id::text, org_id::text, space_id::text, connector_id::text,
		       idempotency_key, operation, payload_jsonb, status, attempt_count, max_attempts,
		       next_retry_at, last_error, external_ref, result_jsonb,
		       approval_id::text, action_id, actor_id, audit_ref,
		       created_at, updated_at, completed_at
		FROM connector_writeback_outbox
		WHERE connector_id = $1::uuid AND idempotency_key = $2 AND ($3 = '' OR org_id = $3::uuid)
	`
	item, err := scanOutboxItem(s.pool.QueryRow(ctx, q, connectorID, idemKey, orgID))
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrNotFound
		}
		return nil, err
	}
	return item, nil
}

func scanOutboxItem(row pgx.Row) (*extsdk.WritebackOutboxItem, error) {
	var (
		item       extsdk.WritebackOutboxItem
		payloadRaw []byte
		resultRaw  []byte
	)
	err := row.Scan(
		&item.ID, &item.OrgID, &item.SpaceID, &item.ConnectorID,
		&item.IdempotencyKey, &item.Operation, &payloadRaw, &item.Status, &item.AttemptCount, &item.MaxAttempts,
		&item.NextRetryAt, &item.LastError, &item.ExternalRef, &resultRaw,
		&item.ApprovalID, &item.ActionID, &item.ActorID, &item.AuditRef,
		&item.CreatedAt, &item.UpdatedAt, &item.CompletedAt,
	)
	if err != nil {
		return nil, err
	}
	_ = json.Unmarshal(payloadRaw, &item.Payload)
	if item.Payload == nil {
		item.Payload = map[string]any{}
	}
	if len(resultRaw) > 0 && string(resultRaw) != "{}" && string(resultRaw) != "null" {
		_ = json.Unmarshal(resultRaw, &item.Result)
	}
	return &item, nil
}

func scanOutboxItemWithSlug(row pgx.Row) (*extsdk.WritebackOutboxItem, error) {
	var (
		item       extsdk.WritebackOutboxItem
		payloadRaw []byte
		resultRaw  []byte
	)
	err := row.Scan(
		&item.ID, &item.OrgID, &item.SpaceID, &item.ConnectorID, &item.ConnectorSlug,
		&item.IdempotencyKey, &item.Operation, &payloadRaw, &item.Status, &item.AttemptCount, &item.MaxAttempts,
		&item.NextRetryAt, &item.LastError, &item.ExternalRef, &resultRaw,
		&item.ApprovalID, &item.ActionID, &item.ActorID, &item.AuditRef,
		&item.CreatedAt, &item.UpdatedAt, &item.CompletedAt,
	)
	if err != nil {
		return nil, err
	}
	_ = json.Unmarshal(payloadRaw, &item.Payload)
	if item.Payload == nil {
		item.Payload = map[string]any{}
	}
	if len(resultRaw) > 0 && string(resultRaw) != "{}" && string(resultRaw) != "null" {
		_ = json.Unmarshal(resultRaw, &item.Result)
	}
	return &item, nil
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if t := strings.TrimSpace(v); t != "" {
			return t
		}
	}
	return ""
}
