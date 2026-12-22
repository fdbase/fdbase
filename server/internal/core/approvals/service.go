package approvals

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/netip"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

// Service manages unified 0-memory HITL approval requests, atomic PG decision locking,
// partitioned audit logging, Impact ROI aggregation, and CloudEvents notifications.
type Service struct {
	pool  *pgxpool.Pool
	bus   drivers.EventBus
	nowFn func() time.Time
}

// NewService constructs an approvals Service backed directly by a pgxpool.Pool
// and an optional CloudEvents EventBus (may be nil).
func NewService(pool *pgxpool.Pool, bus drivers.EventBus) *Service {
	return &Service{
		pool:  pool,
		bus:   bus,
		nowFn: func() time.Time { return time.Now().UTC() },
	}
}

func (s *Service) now() time.Time {
	if s != nil && s.nowFn != nil {
		return s.nowFn().UTC()
	}
	return time.Now().UTC()
}

type queryExecer interface {
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
	Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error)
}

// Pool returns the underlying PG17 connection pool.
func (s *Service) Pool() *pgxpool.Pool {
	if s == nil {
		return nil
	}
	return s.pool
}

// Create validates and persists a new pending HITL approval request (default 7-day TTL),
// records an atomic audit_logs entry in the same transaction, and emits approval.created.
func (s *Service) Create(ctx context.Context, in CreateInput) (ApprovalRequest, error) {
	if s == nil || s.pool == nil {
		return ApprovalRequest{}, fmt.Errorf("%w: database pool is not configured", ErrInvalidInput)
	}
	kind := strings.TrimSpace(in.Kind)
	if !IsValidKind(kind) {
		return ApprovalRequest{}, fmt.Errorf("%w: unsupported approval kind %q", ErrInvalidInput, in.Kind)
	}

	orgID, spaceID, spaceSlug, err := s.resolveOrgAndSpace(ctx, s.pool, in.OrgID, in.SpaceID, in.SpaceSlug)
	if err != nil {
		return ApprovalRequest{}, err
	}

	convID, err := validateOptionalUUID("conversation_id", in.ConversationID)
	if err != nil {
		return ApprovalRequest{}, err
	}
	runID, err := validateOptionalUUID("run_id", in.RunID)
	if err != nil {
		return ApprovalRequest{}, err
	}
	requestedBy, err := validateOptionalUUID("requested_by", in.RequestedBy)
	if err != nil {
		return ApprovalRequest{}, err
	}

	ctxSummary, err := normalizeJSONObject("context_summary", in.ContextSummary)
	if err != nil {
		return ApprovalRequest{}, err
	}
	payload, err := normalizeJSONObject("payload", in.Payload)
	if err != nil {
		return ApprovalRequest{}, err
	}
	imRef, err := normalizeJSONObject("im_message_ref", in.IMMessageRef)
	if err != nil {
		return ApprovalRequest{}, err
	}

	now := s.now()
	var expiresAt time.Time
	switch {
	case in.ExpiresAt != nil:
		expiresAt = in.ExpiresAt.UTC()
	case in.TTL > 0:
		expiresAt = now.Add(in.TTL)
	default:
		expiresAt = now.Add(DefaultExpiration)
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return ApprovalRequest{}, fmt.Errorf("approvals: begin create tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	var req ApprovalRequest
	err = tx.QueryRow(ctx, `
		INSERT INTO approval_requests (
			org_id, space_id, conversation_id, run_id, kind, status,
			context_summary, payload, im_message_ref, requested_by, expires_at
		) VALUES (
			$1::uuid, $2::uuid, NULLIF($3, '')::uuid, NULLIF($4, '')::uuid, $5, $6,
			$7::jsonb, $8::jsonb, $9::jsonb, NULLIF($10, '')::uuid, $11
		)
		RETURNING
			id::text, org_id::text, space_id::text,
			COALESCE(conversation_id::text, ''), COALESCE(run_id::text, ''),
			kind, status, context_summary, payload, im_message_ref,
			COALESCE(requested_by::text, ''), COALESCE(decided_by::text, ''),
			decision_note, decided_at, expires_at, created_at, updated_at
	`, orgID, spaceID, convID, runID, kind, StatusPending,
		string(ctxSummary), string(payload), string(imRef), requestedBy, expiresAt,
	).Scan(
		&req.ID, &req.OrgID, &req.SpaceID,
		&req.ConversationID, &req.RunID,
		&req.Kind, &req.Status, &req.ContextSummary, &req.Payload, &req.IMMessageRef,
		&req.RequestedBy, &req.DecidedBy,
		&req.DecisionNote, &req.DecidedAt, &req.ExpiresAt, &req.CreatedAt, &req.UpdatedAt,
	)
	if err != nil {
		return ApprovalRequest{}, fmt.Errorf("approvals: insert approval_request: %w", err)
	}
	req.SpaceSlug = spaceSlug

	actorType := strings.TrimSpace(in.ActorType)
	actorID := strings.TrimSpace(in.ActorID)
	if actorID == "" {
		if requestedBy != "" {
			actorID = requestedBy
		} else {
			actorID = "system"
		}
	}
	if actorType == "" {
		if requestedBy != "" {
			actorType = "user"
		} else {
			actorType = "system"
		}
	}

	impact := map[string]any{
		"approvals_created": 1,
	}
	for k, v := range in.ImpactMetrics {
		impact[k] = v
	}
	detail := map[string]any{
		"kind":       req.Kind,
		"space_slug": req.SpaceSlug,
	}
	if req.RunID != "" {
		detail["run_id"] = req.RunID
	}
	if req.ConversationID != "" {
		detail["conversation_id"] = req.ConversationID
	}

	if err := insertAuditLog(ctx, tx, AuditEntry{
		OrgID:      req.OrgID,
		SpaceID:    req.SpaceID,
		ActorType:  actorType,
		ActorID:    actorID,
		Action:     EventApprovalCreated,
		TargetType: "approval_request",
		TargetID:   req.ID,
		ImpactMetrics: impact,
		Detail:     detail,
		IPAddr:     in.IPAddr,
	}); err != nil {
		return ApprovalRequest{}, err
	}

	if err := tx.Commit(ctx); err != nil {
		return ApprovalRequest{}, fmt.Errorf("approvals: commit create tx: %w", err)
	}

	s.publishApprovalEvent(ctx, EventApprovalCreated, req)
	return req, nil
}

// Decide atomically approves or rejects a pending approval request using a PostgreSQL
// conditional UPDATE lock (`WHERE id = $1 AND status = 'pending'`). Under concurrent
// multi-channel decisions, exactly one caller succeeds and all others receive ErrAlreadyDecided.
func (s *Service) Decide(ctx context.Context, id, actor, decision, note string) (ApprovalRequest, error) {
	if s == nil || s.pool == nil {
		return ApprovalRequest{}, fmt.Errorf("%w: database pool is not configured", ErrInvalidInput)
	}
	id = strings.TrimSpace(id)
	if _, err := uuid.Parse(id); err != nil {
		return ApprovalRequest{}, fmt.Errorf("%w: invalid approval id %q", ErrInvalidInput, id)
	}
	decision = strings.TrimSpace(decision)
	if !IsValidDecision(decision) {
		return ApprovalRequest{}, fmt.Errorf("%w: decision must be %q or %q, got %q", ErrInvalidInput, DecisionApproved, DecisionRejected, decision)
	}
	actor = strings.TrimSpace(actor)
	if actor == "" {
		return ApprovalRequest{}, fmt.Errorf("%w: actor is required", ErrInvalidInput)
	}
	note = strings.TrimSpace(note)

	var decidedByUUID string
	actorType := "system"
	if _, err := uuid.Parse(actor); err == nil {
		decidedByUUID = actor
		actorType = "user"
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return ApprovalRequest{}, fmt.Errorf("approvals: begin decide tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	var req ApprovalRequest
	err = tx.QueryRow(ctx, `
		UPDATE approval_requests
		SET status = $2,
		    decided_by = NULLIF($3, '')::uuid,
		    decision_note = $4,
		    decided_at = now(),
		    updated_at = now()
		WHERE id = $1::uuid
		  AND status = 'pending'
		  AND (expires_at IS NULL OR expires_at > now())
		RETURNING
			id::text, org_id::text, space_id::text,
			COALESCE(conversation_id::text, ''), COALESCE(run_id::text, ''),
			kind, status, context_summary, payload, im_message_ref,
			COALESCE(requested_by::text, ''), COALESCE(decided_by::text, ''),
			decision_note, decided_at, expires_at, created_at, updated_at
	`, id, decision, decidedByUUID, note).Scan(
		&req.ID, &req.OrgID, &req.SpaceID,
		&req.ConversationID, &req.RunID,
		&req.Kind, &req.Status, &req.ContextSummary, &req.Payload, &req.IMMessageRef,
		&req.RequestedBy, &req.DecidedBy,
		&req.DecisionNote, &req.DecidedAt, &req.ExpiresAt, &req.CreatedAt, &req.UpdatedAt,
	)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return s.classifyDecisionMiss(ctx, tx, id)
		}
		return ApprovalRequest{}, fmt.Errorf("approvals: atomic decide update: %w", err)
	}

	req.SpaceSlug = lookupSpaceSlug(ctx, tx, req.SpaceID)

	impact := map[string]any{
		"approvals_decided": 1,
	}
	if decision == DecisionApproved {
		impact["approvals_approved"] = 1
		impact["estimated_hours_saved"] = defaultHoursPerApproval
	} else {
		impact["approvals_rejected"] = 1
		impact["risk_blocked"] = 1
		impact["estimated_hours_saved"] = defaultHoursPerRiskBlocked
	}

	detail := map[string]any{
		"kind":          req.Kind,
		"decision":      decision,
		"decision_note": req.DecisionNote,
		"space_slug":    req.SpaceSlug,
	}
	if req.RunID != "" {
		detail["run_id"] = req.RunID
	}

	if err := insertAuditLog(ctx, tx, AuditEntry{
		OrgID:      req.OrgID,
		SpaceID:    req.SpaceID,
		ActorType:  actorType,
		ActorID:    actor,
		Action:     EventApprovalDecided,
		TargetType: "approval_request",
		TargetID:   req.ID,
		ImpactMetrics: impact,
		Detail:     detail,
	}); err != nil {
		return ApprovalRequest{}, err
	}

	if err := tx.Commit(ctx); err != nil {
		return ApprovalRequest{}, fmt.Errorf("approvals: commit decide tx: %w", err)
	}

	s.publishApprovalEvent(ctx, EventApprovalDecided, req)
	return req, nil
}

// Cancel transitions a pending approval request to cancelled atomically.
func (s *Service) Cancel(ctx context.Context, id, actor string) (ApprovalRequest, error) {
	if s == nil || s.pool == nil {
		return ApprovalRequest{}, fmt.Errorf("%w: database pool is not configured", ErrInvalidInput)
	}
	id = strings.TrimSpace(id)
	if _, err := uuid.Parse(id); err != nil {
		return ApprovalRequest{}, fmt.Errorf("%w: invalid approval id %q", ErrInvalidInput, id)
	}
	actor = strings.TrimSpace(actor)
	if actor == "" {
		actor = "system"
	}

	var decidedByUUID string
	actorType := "system"
	if _, err := uuid.Parse(actor); err == nil {
		decidedByUUID = actor
		actorType = "user"
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return ApprovalRequest{}, fmt.Errorf("approvals: begin cancel tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	var req ApprovalRequest
	err = tx.QueryRow(ctx, `
		UPDATE approval_requests
		SET status = 'cancelled',
		    decided_by = NULLIF($2, '')::uuid,
		    decided_at = now(),
		    updated_at = now()
		WHERE id = $1::uuid
		  AND status = 'pending'
		RETURNING
			id::text, org_id::text, space_id::text,
			COALESCE(conversation_id::text, ''), COALESCE(run_id::text, ''),
			kind, status, context_summary, payload, im_message_ref,
			COALESCE(requested_by::text, ''), COALESCE(decided_by::text, ''),
			decision_note, decided_at, expires_at, created_at, updated_at
	`, id, decidedByUUID).Scan(
		&req.ID, &req.OrgID, &req.SpaceID,
		&req.ConversationID, &req.RunID,
		&req.Kind, &req.Status, &req.ContextSummary, &req.Payload, &req.IMMessageRef,
		&req.RequestedBy, &req.DecidedBy,
		&req.DecisionNote, &req.DecidedAt, &req.ExpiresAt, &req.CreatedAt, &req.UpdatedAt,
	)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			var existingStatus string
			checkErr := tx.QueryRow(ctx, `SELECT status FROM approval_requests WHERE id = $1::uuid`, id).Scan(&existingStatus)
			if errors.Is(checkErr, pgx.ErrNoRows) {
				return ApprovalRequest{}, ErrNotFound
			}
			if checkErr != nil {
				return ApprovalRequest{}, fmt.Errorf("approvals: check status after cancel miss: %w", checkErr)
			}
			return ApprovalRequest{}, fmt.Errorf("%w: current status is %s", ErrAlreadyDecided, existingStatus)
		}
		return ApprovalRequest{}, fmt.Errorf("approvals: cancel update: %w", err)
	}

	req.SpaceSlug = lookupSpaceSlug(ctx, tx, req.SpaceID)

	if err := insertAuditLog(ctx, tx, AuditEntry{
		OrgID:      req.OrgID,
		SpaceID:    req.SpaceID,
		ActorType:  actorType,
		ActorID:    actor,
		Action:     "approval.cancelled",
		TargetType: "approval_request",
		TargetID:   req.ID,
		Detail: map[string]any{
			"kind":       req.Kind,
			"space_slug": req.SpaceSlug,
		},
	}); err != nil {
		return ApprovalRequest{}, err
	}

	if err := tx.Commit(ctx); err != nil {
		return ApprovalRequest{}, fmt.Errorf("approvals: commit cancel tx: %w", err)
	}

	s.publishApprovalEvent(ctx, EventApprovalDecided, req)
	return req, nil
}

// ExpirePending marks all overdue pending approval requests as expired in a single transaction,
// records audit entries, and emits approval.decided notifications for any waiting callers.
func (s *Service) ExpirePending(ctx context.Context) (int64, error) {
	if s == nil || s.pool == nil {
		return 0, fmt.Errorf("%w: database pool is not configured", ErrInvalidInput)
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return 0, fmt.Errorf("approvals: begin expire tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	rows, err := tx.Query(ctx, `
		UPDATE approval_requests
		SET status = 'expired',
		    updated_at = now()
		WHERE status = 'pending'
		  AND expires_at IS NOT NULL
		  AND expires_at <= now()
		RETURNING
			id::text, org_id::text, space_id::text,
			COALESCE(conversation_id::text, ''), COALESCE(run_id::text, ''),
			kind, status, context_summary, payload, im_message_ref,
			COALESCE(requested_by::text, ''), COALESCE(decided_by::text, ''),
			decision_note, decided_at, expires_at, created_at, updated_at
	`)
	if err != nil {
		return 0, fmt.Errorf("approvals: expire pending query: %w", err)
	}

	var expired []ApprovalRequest
	for rows.Next() {
		var req ApprovalRequest
		if err := rows.Scan(
			&req.ID, &req.OrgID, &req.SpaceID,
			&req.ConversationID, &req.RunID,
			&req.Kind, &req.Status, &req.ContextSummary, &req.Payload, &req.IMMessageRef,
			&req.RequestedBy, &req.DecidedBy,
			&req.DecisionNote, &req.DecidedAt, &req.ExpiresAt, &req.CreatedAt, &req.UpdatedAt,
		); err != nil {
			rows.Close()
			return 0, fmt.Errorf("approvals: scan expired row: %w", err)
		}
		expired = append(expired, req)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return 0, fmt.Errorf("approvals: iterate expired rows: %w", err)
	}
	rows.Close()

	for i := range expired {
		expired[i].SpaceSlug = lookupSpaceSlug(ctx, tx, expired[i].SpaceID)
		if err := insertAuditLog(ctx, tx, AuditEntry{
			OrgID:      expired[i].OrgID,
			SpaceID:    expired[i].SpaceID,
			ActorType:  "system",
			ActorID:    "expiry_sweeper",
			Action:     "approval.expired",
			TargetType: "approval_request",
			TargetID:   expired[i].ID,
			Detail: map[string]any{
				"kind":       expired[i].Kind,
				"space_slug": expired[i].SpaceSlug,
			},
		}); err != nil {
			return 0, err
		}
	}

	if err := tx.Commit(ctx); err != nil {
		return 0, fmt.Errorf("approvals: commit expire tx: %w", err)
	}

	for _, req := range expired {
		s.publishApprovalEvent(ctx, EventApprovalDecided, req)
	}
	return int64(len(expired)), nil
}

// Get retrieves a single approval request by ID.
func (s *Service) Get(ctx context.Context, id string) (ApprovalRequest, error) {
	if s == nil || s.pool == nil {
		return ApprovalRequest{}, fmt.Errorf("%w: database pool is not configured", ErrInvalidInput)
	}
	id = strings.TrimSpace(id)
	if _, err := uuid.Parse(id); err != nil {
		return ApprovalRequest{}, fmt.Errorf("%w: invalid approval id %q", ErrInvalidInput, id)
	}

	var req ApprovalRequest
	err := s.pool.QueryRow(ctx, `
		SELECT
			a.id::text, a.org_id::text, a.space_id::text, COALESCE(s.slug, ''),
			COALESCE(a.conversation_id::text, ''), COALESCE(a.run_id::text, ''),
			a.kind, a.status, a.context_summary, a.payload, a.im_message_ref,
			COALESCE(a.requested_by::text, ''), COALESCE(a.decided_by::text, ''),
			a.decision_note, a.decided_at, a.expires_at, a.created_at, a.updated_at
		FROM approval_requests a
		LEFT JOIN spaces s ON s.id = a.space_id
		WHERE a.id = $1::uuid
	`, id).Scan(
		&req.ID, &req.OrgID, &req.SpaceID, &req.SpaceSlug,
		&req.ConversationID, &req.RunID,
		&req.Kind, &req.Status, &req.ContextSummary, &req.Payload, &req.IMMessageRef,
		&req.RequestedBy, &req.DecidedBy,
		&req.DecisionNote, &req.DecidedAt, &req.ExpiresAt, &req.CreatedAt, &req.UpdatedAt,
	)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return ApprovalRequest{}, ErrNotFound
		}
		return ApprovalRequest{}, fmt.Errorf("approvals: get approval_request: %w", err)
	}
	return req, nil
}

// List queries approval requests matching filter. Empty results always return a non-nil []ApprovalRequest{}.
func (s *Service) List(ctx context.Context, filter ListFilter) ([]ApprovalRequest, error) {
	if s == nil || s.pool == nil {
		return nil, fmt.Errorf("%w: database pool is not configured", ErrInvalidInput)
	}

	conds := make([]string, 0, 6)
	args := make([]any, 0, 8)
	addCond := func(expr string, val any) {
		args = append(args, val)
		conds = append(conds, fmt.Sprintf(expr, len(args)))
	}

	if orgID := strings.TrimSpace(filter.OrgID); orgID != "" {
		if _, err := uuid.Parse(orgID); err != nil {
			return nil, fmt.Errorf("%w: invalid org_id %q", ErrInvalidInput, orgID)
		}
		addCond("a.org_id = $%d::uuid", orgID)
	}
	if spaceID := strings.TrimSpace(filter.SpaceID); spaceID != "" {
		if _, err := uuid.Parse(spaceID); err != nil {
			return nil, fmt.Errorf("%w: invalid space_id %q", ErrInvalidInput, spaceID)
		}
		addCond("a.space_id = $%d::uuid", spaceID)
	}
	if spaceSlug := strings.TrimSpace(filter.SpaceSlug); spaceSlug != "" {
		addCond("s.slug = $%d", spaceSlug)
	}
	if status := strings.TrimSpace(filter.Status); status != "" {
		if !IsValidStatus(status) {
			return nil, fmt.Errorf("%w: invalid status %q", ErrInvalidInput, status)
		}
		addCond("a.status = $%d", status)
	}
	if kind := strings.TrimSpace(filter.Kind); kind != "" {
		if !IsValidKind(kind) {
			return nil, fmt.Errorf("%w: invalid kind %q", ErrInvalidInput, kind)
		}
		addCond("a.kind = $%d", kind)
	}
	if runID := strings.TrimSpace(filter.RunID); runID != "" {
		if _, err := uuid.Parse(runID); err != nil {
			return nil, fmt.Errorf("%w: invalid run_id %q", ErrInvalidInput, runID)
		}
		addCond("a.run_id = $%d::uuid", runID)
	}

	limit := filter.Limit
	if limit <= 0 {
		limit = defaultListLimit
	}
	if limit > maxListLimit {
		limit = maxListLimit
	}
	offset := filter.Offset
	if offset < 0 {
		offset = 0
	}

	var qb strings.Builder
	qb.WriteString(`
		SELECT
			a.id::text, a.org_id::text, a.space_id::text, COALESCE(s.slug, ''),
			COALESCE(a.conversation_id::text, ''), COALESCE(a.run_id::text, ''),
			a.kind, a.status, a.context_summary, a.payload, a.im_message_ref,
			COALESCE(a.requested_by::text, ''), COALESCE(a.decided_by::text, ''),
			a.decision_note, a.decided_at, a.expires_at, a.created_at, a.updated_at
		FROM approval_requests a
		LEFT JOIN spaces s ON s.id = a.space_id
	`)
	if len(conds) > 0 {
		qb.WriteString(" WHERE ")
		qb.WriteString(strings.Join(conds, " AND "))
	}
	args = append(args, limit, offset)
	qb.WriteString(fmt.Sprintf(
		" ORDER BY CASE WHEN a.status = 'pending' THEN 0 ELSE 1 END ASC, a.created_at DESC LIMIT $%d OFFSET $%d",
		len(args)-1, len(args),
	))

	rows, err := s.pool.Query(ctx, qb.String(), args...)
	if err != nil {
		return nil, fmt.Errorf("approvals: list approval_requests: %w", err)
	}
	defer rows.Close()

	items := make([]ApprovalRequest, 0)
	for rows.Next() {
		var req ApprovalRequest
		if err := rows.Scan(
			&req.ID, &req.OrgID, &req.SpaceID, &req.SpaceSlug,
			&req.ConversationID, &req.RunID,
			&req.Kind, &req.Status, &req.ContextSummary, &req.Payload, &req.IMMessageRef,
			&req.RequestedBy, &req.DecidedBy,
			&req.DecisionNote, &req.DecidedAt, &req.ExpiresAt, &req.CreatedAt, &req.UpdatedAt,
		); err != nil {
			return nil, fmt.Errorf("approvals: scan approval_request: %w", err)
		}
		items = append(items, req)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("approvals: iterate approval_requests: %w", err)
	}
	return items, nil
}

// RecordAudit writes an immutable audit log entry (with optional Impact ROI metrics)
// into the monthly partitioned `audit_logs` table.
func (s *Service) RecordAudit(ctx context.Context, entry AuditEntry) error {
	if s == nil || s.pool == nil {
		return fmt.Errorf("%w: database pool is not configured", ErrInvalidInput)
	}
	return insertAuditLog(ctx, s.pool, entry)
}

// ImpactSummary aggregates the boss business-outcome ROI ledger (Business Impact)
// over the past `days` days (defaults to 7 when days <= 0).
func (s *Service) ImpactSummary(ctx context.Context, orgID string, days int) (ImpactSummary, error) {
	if s == nil || s.pool == nil {
		return ImpactSummary{}, fmt.Errorf("%w: database pool is not configured", ErrInvalidInput)
	}
	orgID = strings.TrimSpace(orgID)
	if _, err := uuid.Parse(orgID); err != nil {
		return ImpactSummary{}, fmt.Errorf("%w: invalid org_id %q", ErrInvalidInput, orgID)
	}
	if days <= 0 {
		days = defaultImpactDays
	}
	if days > maxImpactDays {
		days = maxImpactDays
	}

	since := s.now().AddDate(0, 0, -days)
	summary := ImpactSummary{
		OrgID: orgID,
		Days:  days,
		Since: since,
	}

	var (
		hoursSaved            float64
		blockedSecurityEvents int64
		auditWorkflowsDone    int64
	)
	const aggSQL = `
		SELECT
			COALESCE(SUM(CASE WHEN (impact_metrics->>'documents_processed') ~ '^[0-9]+$' THEN (impact_metrics->>'documents_processed')::bigint ELSE 0 END), 0) AS docs_processed,
			COALESCE(SUM(
				CASE WHEN (impact_metrics->>'risk_blocked') ~ '^[0-9]+$' THEN (impact_metrics->>'risk_blocked')::bigint ELSE 0 END
				+ CASE WHEN (impact_metrics->>'risks_blocked') ~ '^[0-9]+$' THEN (impact_metrics->>'risks_blocked')::bigint ELSE 0 END
			), 0) AS risks_blocked,
			COALESCE(SUM(CASE WHEN (impact_metrics->>'approvals_created') ~ '^[0-9]+$' THEN (impact_metrics->>'approvals_created')::bigint ELSE 0 END), 0) AS approvals_created,
			COALESCE(SUM(CASE WHEN (impact_metrics->>'approvals_decided') ~ '^[0-9]+$' THEN (impact_metrics->>'approvals_decided')::bigint ELSE 0 END), 0) AS approvals_decided,
			COALESCE(SUM(CASE WHEN (impact_metrics->>'approvals_approved') ~ '^[0-9]+$' THEN (impact_metrics->>'approvals_approved')::bigint ELSE 0 END), 0) AS approvals_approved,
			COALESCE(SUM(CASE WHEN (impact_metrics->>'approvals_rejected') ~ '^[0-9]+$' THEN (impact_metrics->>'approvals_rejected')::bigint ELSE 0 END), 0) AS approvals_rejected,
			COALESCE(SUM(CASE WHEN (impact_metrics->>'ai_drafts_accepted') ~ '^[0-9]+$' THEN (impact_metrics->>'ai_drafts_accepted')::bigint ELSE 0 END), 0) AS ai_drafts_accepted,
			COALESCE(SUM(CASE WHEN (impact_metrics->>'ai_drafts_edited') ~ '^[0-9]+$' THEN (impact_metrics->>'ai_drafts_edited')::bigint ELSE 0 END), 0) AS ai_drafts_edited,
			COALESCE(SUM(CASE WHEN (impact_metrics->>'workflows_completed') ~ '^[0-9]+$' THEN (impact_metrics->>'workflows_completed')::bigint ELSE 0 END), 0) AS workflows_completed,
			COALESCE(SUM(CASE WHEN (
				lower(action) LIKE 'gateway.blocked%'
				OR lower(action) LIKE 'gateway.local_only%'
				OR lower(action) LIKE 'budget.exceeded%'
				OR lower(action) LIKE 'kill_switch%'
				OR lower(action) LIKE 'skill.blocked%'
			) THEN 1 ELSE 0 END), 0)::bigint AS blocked_sec_events,
			COALESCE(SUM(
				CASE
					WHEN (impact_metrics->>'estimated_hours_saved') ~ '^[0-9]+(\.[0-9]+)?$'
						THEN (impact_metrics->>'estimated_hours_saved')::double precision
					ELSE
						(CASE WHEN (impact_metrics->>'documents_processed') ~ '^[0-9]+$' THEN (impact_metrics->>'documents_processed')::double precision * $3 ELSE 0 END)
						+ ((CASE WHEN (impact_metrics->>'risk_blocked') ~ '^[0-9]+$' THEN (impact_metrics->>'risk_blocked')::double precision ELSE 0 END)
						   + (CASE WHEN (impact_metrics->>'risks_blocked') ~ '^[0-9]+$' THEN (impact_metrics->>'risks_blocked')::double precision ELSE 0 END)) * $4
						+ (CASE WHEN (impact_metrics->>'approvals_decided') ~ '^[0-9]+$' THEN (impact_metrics->>'approvals_decided')::double precision * $5 ELSE 0 END)
						+ (CASE WHEN (impact_metrics->>'ai_drafts_accepted') ~ '^[0-9]+$' THEN (impact_metrics->>'ai_drafts_accepted')::double precision * $6 ELSE 0 END)
				END
			), 0)::double precision AS hours_saved,
			COUNT(*)::bigint AS total_events
		FROM audit_logs
		WHERE org_id = $1::uuid
		  AND created_at >= $2
	`

	if err := s.pool.QueryRow(
		ctx,
		aggSQL,
		orgID,
		since,
		defaultHoursPerDocument,
		defaultHoursPerRiskBlocked,
		defaultHoursPerApproval,
		defaultHoursPerDraftAccept,
	).Scan(
		&summary.DocumentsProcessed,
		&summary.RisksBlocked,
		&summary.ApprovalsCreated,
		&summary.ApprovalsDecided,
		&summary.ApprovalsApproved,
		&summary.ApprovalsRejected,
		&summary.AIDraftsAccepted,
		&summary.AIDraftsEdited,
		&auditWorkflowsDone,
		&blockedSecurityEvents,
		&hoursSaved,
		&summary.TotalAuditEvents,
	); err != nil {
		return ImpactSummary{}, fmt.Errorf("approvals: aggregate impact summary: %w", err)
	}

	// Reconcile live approval_requests counts so direct approvals are never missed.
	var tblPending, tblCreated, tblApproved, tblRejected int64
	if err := s.pool.QueryRow(ctx, `
		SELECT
			COALESCE(SUM(CASE WHEN status = 'pending' AND (expires_at IS NULL OR expires_at > now()) THEN 1 ELSE 0 END), 0)::bigint,
			COALESCE(SUM(CASE WHEN created_at >= $2 THEN 1 ELSE 0 END), 0)::bigint,
			COALESCE(SUM(CASE WHEN status = 'approved' AND COALESCE(decided_at, updated_at) >= $2 THEN 1 ELSE 0 END), 0)::bigint,
			COALESCE(SUM(CASE WHEN status = 'rejected' AND COALESCE(decided_at, updated_at) >= $2 THEN 1 ELSE 0 END), 0)::bigint
		FROM approval_requests
		WHERE org_id = $1::uuid
	`, orgID, since).Scan(&tblPending, &tblCreated, &tblApproved, &tblRejected); err != nil {
		return ImpactSummary{}, fmt.Errorf("approvals: reconcile approval_requests for impact: %w", err)
	}
	summary.PendingApprovals = tblPending
	if tblCreated > summary.ApprovalsCreated {
		summary.ApprovalsCreated = tblCreated
	}
	if tblApproved > summary.ApprovalsApproved {
		summary.ApprovalsApproved = tblApproved
	}
	if tblRejected > summary.ApprovalsRejected {
		summary.ApprovalsRejected = tblRejected
	}
	tblDecided := tblApproved + tblRejected
	if tblDecided > summary.ApprovalsDecided {
		delta := tblDecided - summary.ApprovalsDecided
		summary.ApprovalsDecided = tblDecided
		hoursSaved += float64(delta) * defaultHoursPerApproval
	}
	tblRisksBlocked := tblRejected + blockedSecurityEvents
	if tblRisksBlocked > summary.RisksBlocked {
		delta := tblRisksBlocked - summary.RisksBlocked
		summary.RisksBlocked = tblRisksBlocked
		hoursSaved += float64(delta) * defaultHoursPerRiskBlocked
	}

	// Reconcile processed documents & meetings and completed workflows via to_regclass for minimal microkernel safety.
	var liveDocs int64
	if tableExistsInPG(ctx, s.pool, "public.space_files") {
		var fileCnt int64
		if err := s.pool.QueryRow(ctx, `
			SELECT COUNT(*)::bigint
			FROM space_files sf
			JOIN spaces sp ON sp.id = sf.space_id
			WHERE sp.org_id = $1::uuid
			  AND sf.deleted_at IS NULL
			  AND sf.updated_at >= $2
			  AND sf.rel_path NOT LIKE '.meetings/%'
		`, orgID, since).Scan(&fileCnt); err == nil {
			liveDocs += fileCnt
		}
	}
	if tableExistsInPG(ctx, s.pool, "public.meetings") {
		var meetCnt int64
		if err := s.pool.QueryRow(ctx, `
			SELECT COUNT(*)::bigint
			FROM meetings
			WHERE org_id = $1::uuid
			  AND updated_at >= $2
		`, orgID, since).Scan(&meetCnt); err == nil {
			liveDocs += meetCnt
		}
	}
	if liveDocs > summary.DocumentsProcessed {
		delta := liveDocs - summary.DocumentsProcessed
		summary.DocumentsProcessed = liveDocs
		hoursSaved += float64(delta) * defaultHoursPerDocument
	}
	if tableExistsInPG(ctx, s.pool, "public.workflow_runs") {
		var wfDone int64
		if err := s.pool.QueryRow(ctx, `
			SELECT COUNT(*)::bigint
			FROM workflow_runs
			WHERE org_id = $1::uuid
			  AND status = 'succeeded'
			  AND COALESCE(finished_at, updated_at) >= $2
		`, orgID, since).Scan(&wfDone); err == nil && wfDone > auditWorkflowsDone {
			hoursSaved += float64(wfDone-auditWorkflowsDone) * defaultHoursPerApproval
		}
	}

	summary.EstimatedHoursSaved = math.Round(hoursSaved*100) / 100
	return summary, nil
}

func (s *Service) classifyDecisionMiss(ctx context.Context, tx pgx.Tx, id string) (ApprovalRequest, error) {
	var existingStatus string
	var existingExpiresAt *time.Time
	err := tx.QueryRow(ctx, `
		SELECT status, expires_at
		FROM approval_requests
		WHERE id = $1::uuid
	`, id).Scan(&existingStatus, &existingExpiresAt)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return ApprovalRequest{}, ErrNotFound
		}
		return ApprovalRequest{}, fmt.Errorf("approvals: inspect approval after decision miss: %w", err)
	}

	if existingStatus == StatusPending && existingExpiresAt != nil && !existingExpiresAt.After(time.Now().UTC()) {
		_, _ = tx.Exec(ctx, `
			UPDATE approval_requests
			SET status = 'expired', updated_at = now()
			WHERE id = $1::uuid AND status = 'pending'
		`, id)
		_ = tx.Commit(ctx)
		return ApprovalRequest{}, ErrExpired
	}

	return ApprovalRequest{}, fmt.Errorf("%w: current status is %s", ErrAlreadyDecided, existingStatus)
}

func (s *Service) resolveOrgAndSpace(ctx context.Context, q queryExecer, orgID, spaceID, spaceSlug string) (string, string, string, error) {
	orgID = strings.TrimSpace(orgID)
	spaceID = strings.TrimSpace(spaceID)
	spaceSlug = strings.TrimSpace(spaceSlug)

	if orgID != "" {
		if _, err := uuid.Parse(orgID); err != nil {
			return "", "", "", fmt.Errorf("%w: invalid org_id %q", ErrInvalidInput, orgID)
		}
	}

	if spaceID != "" {
		if _, err := uuid.Parse(spaceID); err != nil {
			return "", "", "", fmt.Errorf("%w: invalid space_id %q", ErrInvalidInput, spaceID)
		}
		var dbOrgID, dbSlug string
		err := q.QueryRow(ctx, `SELECT org_id::text, slug FROM spaces WHERE id = $1::uuid`, spaceID).Scan(&dbOrgID, &dbSlug)
		if err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return "", "", "", fmt.Errorf("%w: space %q", ErrNotFound, spaceID)
			}
			return "", "", "", fmt.Errorf("approvals: lookup space by id: %w", err)
		}
		if orgID == "" {
			orgID = dbOrgID
		} else if orgID != dbOrgID {
			return "", "", "", fmt.Errorf("%w: space does not belong to org %q", ErrInvalidInput, orgID)
		}
		return orgID, spaceID, dbSlug, nil
	}

	if spaceSlug != "" {
		var dbID, dbOrgID string
		var err error
		if orgID != "" {
			err = q.QueryRow(ctx, `SELECT id::text, org_id::text FROM spaces WHERE org_id = $1::uuid AND slug = $2 LIMIT 1`, orgID, spaceSlug).Scan(&dbID, &dbOrgID)
		} else {
			err = q.QueryRow(ctx, `SELECT id::text, org_id::text FROM spaces WHERE slug = $1 ORDER BY created_at ASC LIMIT 1`, spaceSlug).Scan(&dbID, &dbOrgID)
		}
		if err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return "", "", "", fmt.Errorf("%w: space %q", ErrNotFound, spaceSlug)
			}
			return "", "", "", fmt.Errorf("approvals: lookup space by slug: %w", err)
		}
		return dbOrgID, dbID, spaceSlug, nil
	}

	return "", "", "", fmt.Errorf("%w: space_id or space_slug is required", ErrInvalidInput)
}

func (s *Service) publishApprovalEvent(ctx context.Context, evtType string, req ApprovalRequest) {
	if s == nil || s.bus == nil {
		return
	}
	data, err := json.Marshal(ApprovalEventData{
		ApprovalID:     req.ID,
		OrgID:          req.OrgID,
		SpaceID:        req.SpaceID,
		SpaceSlug:      req.SpaceSlug,
		ConversationID: req.ConversationID,
		RunID:          req.RunID,
		Kind:           req.Kind,
		Status:         req.Status,
		RequestedBy:    req.RequestedBy,
		DecidedBy:      req.DecidedBy,
		DecisionNote:   req.DecisionNote,
		DecidedAt:      req.DecidedAt,
		ExpiresAt:      req.ExpiresAt,
	})
	if err != nil {
		return
	}

	spaceSeg := req.SpaceSlug
	if spaceSeg == "" {
		spaceSeg = "org"
	}
	subjectURI := extsdk.ResourceURI{
		Space:      spaceSeg,
		Provider:   "approvals",
		Kind:       "request",
		ResourceID: req.ID,
	}.Format()

	baseCtx := context.Background()
	if ctx != nil {
		baseCtx = context.WithoutCancel(ctx)
	}
	pubCtx, cancel := context.WithTimeout(baseCtx, 5*time.Second)
	defer cancel()

	_ = s.bus.Publish(pubCtx, drivers.Event{
		Type:       evtType,
		Source:     eventSourceApprovals,
		OrgID:      req.OrgID,
		SpaceID:    req.SpaceID,
		SubjectURI: subjectURI,
		Time:       s.now(),
		Data:       data,
	})
}

func tableExistsInPG(ctx context.Context, pool *pgxpool.Pool, qualifiedName string) bool {
	var reg *string
	if err := pool.QueryRow(ctx, `SELECT to_regclass($1)::text`, qualifiedName).Scan(&reg); err != nil {
		return false
	}
	return reg != nil && *reg != ""
}

func insertAuditLog(ctx context.Context, q queryExecer, entry AuditEntry) error {
	orgID := strings.TrimSpace(entry.OrgID)
	if _, err := uuid.Parse(orgID); err != nil {
		return fmt.Errorf("%w: audit entry requires valid org_id", ErrInvalidInput)
	}
	spaceID, err := validateOptionalUUID("space_id", entry.SpaceID)
	if err != nil {
		return err
	}
	actorType := strings.TrimSpace(entry.ActorType)
	actorID := strings.TrimSpace(entry.ActorID)
	action := strings.TrimSpace(entry.Action)
	if actorType == "" || actorID == "" || action == "" {
		return fmt.Errorf("%w: audit entry requires actor_type, actor_id, and action", ErrInvalidInput)
	}

	var impactJSON *string
	if len(entry.ImpactMetrics) > 0 {
		raw, err := json.Marshal(entry.ImpactMetrics)
		if err != nil {
			return fmt.Errorf("%w: marshal impact_metrics: %v", ErrInvalidInput, err)
		}
		s := string(raw)
		impactJSON = &s
	}

	var detailJSON *string
	if len(entry.Detail) > 0 {
		raw, err := json.Marshal(entry.Detail)
		if err != nil {
			return fmt.Errorf("%w: marshal detail: %v", ErrInvalidInput, err)
		}
		s := string(raw)
		detailJSON = &s
	}

	var ipParam *string
	if rawIP := strings.TrimSpace(entry.IPAddr); rawIP != "" {
		if addr, err := netip.ParseAddr(rawIP); err == nil {
			s := addr.String()
			ipParam = &s
		}
	}

	_, err = q.Exec(ctx, `
		INSERT INTO audit_logs (
			org_id, space_id, actor_type, actor_id, action,
			target_type, target_id, impact_metrics, detail, ip_addr
		) VALUES (
			$1::uuid, NULLIF($2, '')::uuid, $3, $4, $5,
			NULLIF($6, ''), NULLIF($7, ''), $8::jsonb, $9::jsonb, $10::inet
		)
	`, orgID, spaceID, actorType, actorID, action,
		strings.TrimSpace(entry.TargetType), strings.TrimSpace(entry.TargetID),
		impactJSON, detailJSON, ipParam,
	)
	if err != nil {
		return fmt.Errorf("approvals: insert audit_log: %w", err)
	}
	return nil
}

func lookupSpaceSlug(ctx context.Context, q queryExecer, spaceID string) string {
	if spaceID == "" {
		return ""
	}
	var slug string
	if err := q.QueryRow(ctx, `SELECT slug FROM spaces WHERE id = $1::uuid`, spaceID).Scan(&slug); err == nil {
		return slug
	}
	return ""
}

func validateOptionalUUID(field, raw string) (string, error) {
	v := strings.TrimSpace(raw)
	if v == "" {
		return "", nil
	}
	if _, err := uuid.Parse(v); err != nil {
		return "", fmt.Errorf("%w: invalid %s %q", ErrInvalidInput, field, raw)
	}
	return v, nil
}

func normalizeJSONObject(field string, raw json.RawMessage) (json.RawMessage, error) {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed == "null" {
		return json.RawMessage(`{}`), nil
	}
	if !json.Valid([]byte(trimmed)) {
		return nil, fmt.Errorf("%w: %s is not valid JSON", ErrInvalidInput, field)
	}
	return json.RawMessage(trimmed), nil
}
