package approvals

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net"
	"net/netip"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/ext/contracts"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	platformjobs "github.com/realchendahuang/fdbase/server/internal/platform/jobs"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

// Service manages unified 0-memory HITL approval requests, atomic PG decision locking,
// partitioned audit logging, Impact ROI aggregation, and CloudEvents notifications.
type Service struct {
	pool  *pgxpool.Pool
	bus   drivers.EventBus
	nowFn func() time.Time

	collectorsMu      sync.RWMutex
	collectors        map[string]contracts.DashboardMetricCollector
	explicitOnly      bool
	riskClassifiersMu sync.RWMutex
	nextClassifierID  uint64
	riskClassifiers   []riskClassifierEntry
}

type riskClassifierEntry struct {
	id   uint64
	name string
	fn   RiskClassifier
}

// RegisterRiskClassifier attaches a pluggable Layer 3 RiskClassifier hook and returns
// an idempotent unregister callback suitable for Cordis Scope.Defer LIFO disposal.
func (s *Service) RegisterRiskClassifier(name string, fn RiskClassifier) func() {
	if s == nil || fn == nil {
		return func() {}
	}
	s.riskClassifiersMu.Lock()
	s.nextClassifierID++
	id := s.nextClassifierID
	s.riskClassifiers = append(s.riskClassifiers, riskClassifierEntry{
		id:   id,
		name: strings.TrimSpace(name),
		fn:   fn,
	})
	s.riskClassifiersMu.Unlock()

	var once sync.Once
	return func() {
		once.Do(func() {
			s.riskClassifiersMu.Lock()
			for i, e := range s.riskClassifiers {
				if e.id == id {
					s.riskClassifiers = append(s.riskClassifiers[:i], s.riskClassifiers[i+1:]...)
					break
				}
			}
			s.riskClassifiersMu.Unlock()
		})
	}
}

// ClassifyRisk evaluates risk for req using this service's registered RiskClassifier hooks.
func (s *Service) ClassifyRisk(req ApprovalRequest) string {
	if s == nil {
		return ClassifyRisk(req)
	}
	s.riskClassifiersMu.RLock()
	fns := make([]RiskClassifier, 0, len(s.riskClassifiers))
	for _, e := range s.riskClassifiers {
		if e.fn != nil {
			fns = append(fns, e.fn)
		}
	}
	s.riskClassifiersMu.RUnlock()
	return ClassifyRiskWith(req, fns...)
}

// CountPending returns the number of pending approvals visible to the caller in orgID.
func (s *Service) CountPending(ctx context.Context, orgID string, allowedSpaceIDs []string, isAdmin bool) (int64, error) {
	if s == nil || s.pool == nil {
		return 0, nil
	}
	var count int64
	if isAdmin {
		err := s.pool.QueryRow(ctx, `
			SELECT COUNT(*) FROM approval_requests
			WHERE org_id = $1::uuid AND status = 'pending'
		`, orgID).Scan(&count)
		return count, err
	}
	if len(allowedSpaceIDs) == 0 {
		return 0, nil
	}
	err := s.pool.QueryRow(ctx, `
		SELECT COUNT(*) FROM approval_requests
		WHERE org_id = $1::uuid AND status = 'pending' AND space_id = ANY($2::uuid[])
	`, orgID, allowedSpaceIDs).Scan(&count)
	return count, err
}

// NewService constructs an approvals Service backed directly by a pgxpool.Pool
// and an optional CloudEvents EventBus (may be nil).
func NewService(pool *pgxpool.Pool, bus drivers.EventBus) *Service {
	return &Service{
		pool:       pool,
		bus:        bus,
		nowFn:      func() time.Time { return time.Now().UTC() },
		collectors: make(map[string]contracts.DashboardMetricCollector),
	}
}

// RegisterMetricCollector attaches an optional module metric collector for Impact ROI reconciliation.
func (s *Service) RegisterMetricCollector(c contracts.DashboardMetricCollector) func() {
	if s == nil || c == nil {
		return func() {}
	}
	name := strings.TrimSpace(c.CollectorName())
	if name == "" {
		return func() {}
	}
	s.collectorsMu.Lock()
	if s.collectors == nil {
		s.collectors = make(map[string]contracts.DashboardMetricCollector)
	}
	s.collectors[name] = c
	s.collectorsMu.Unlock()
	return func() {
		s.collectorsMu.Lock()
		delete(s.collectors, name)
		s.collectorsMu.Unlock()
	}
}

// SetExplicitCollectorsOnly restricts Impact ROI reconciliation to explicitly registered collectors.
func (s *Service) SetExplicitCollectorsOnly(only bool) {
	if s == nil {
		return
	}
	s.collectorsMu.Lock()
	s.explicitOnly = only
	s.collectorsMu.Unlock()
}

func (s *Service) collectModuleMetrics(ctx context.Context, scope contracts.MetricScope) contracts.ModuleMetricSnapshot {
	if s == nil {
		return contracts.ModuleMetricSnapshot{}
	}
	s.collectorsMu.RLock()
	list := make([]contracts.DashboardMetricCollector, 0, len(s.collectors))
	for _, c := range s.collectors {
		list = append(list, c)
	}
	s.collectorsMu.RUnlock()
	var total contracts.ModuleMetricSnapshot
	for _, c := range list {
		if c == nil {
			continue
		}
		snap, err := c.CollectDashboardMetrics(ctx, scope)
		if err != nil {
			continue
		}
		total.DocumentsProcessed += snap.DocumentsProcessed
		total.WorkflowsSucceeded += snap.WorkflowsSucceeded
		total.FailedWorkflowRuns24h += snap.FailedWorkflowRuns24h
		total.ExtraHoursSaved += snap.ExtraHoursSaved
	}
	return total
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
		OrgID:         req.OrgID,
		SpaceID:       req.SpaceID,
		ActorType:     actorType,
		ActorID:       actorID,
		Action:        EventApprovalCreated,
		TargetType:    "approval_request",
		TargetID:      req.ID,
		ImpactMetrics: impact,
		Detail:        detail,
		IPAddr:        in.IPAddr,
	}); err != nil {
		return ApprovalRequest{}, err
	}

	if err := tx.Commit(ctx); err != nil {
		return ApprovalRequest{}, fmt.Errorf("approvals: commit create tx: %w", err)
	}

	s.publishApprovalEvent(ctx, EventApprovalCreated, req)
	s.enrichApprovalRequest(&req, s.now())
	return req, nil
}

// Decide atomically approves or rejects a pending approval request using a PostgreSQL
// conditional UPDATE lock (`WHERE id = $1 AND status = 'pending'`). Under concurrent
// multi-channel decisions, exactly one caller succeeds and all others receive ErrAlreadyDecided.
func (s *Service) Decide(ctx context.Context, id, actor, decision, note string) (ApprovalRequest, error) {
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

	now := s.now()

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
		    decided_at = $5,
		    updated_at = $5
		WHERE id = $1::uuid
		  AND status = 'pending'
		  AND (expires_at IS NULL OR expires_at > $5)
		RETURNING
			id::text, org_id::text, space_id::text,
			COALESCE(conversation_id::text, ''), COALESCE(run_id::text, ''),
			kind, status, context_summary, payload, im_message_ref,
			COALESCE(requested_by::text, ''), COALESCE(decided_by::text, ''),
			decision_note, decided_at, expires_at, created_at, updated_at
	`, id, decision, decidedByUUID, note, now).Scan(
		&req.ID, &req.OrgID, &req.SpaceID,
		&req.ConversationID, &req.RunID,
		&req.Kind, &req.Status, &req.ContextSummary, &req.Payload, &req.IMMessageRef,
		&req.RequestedBy, &req.DecidedBy,
		&req.DecisionNote, &req.DecidedAt, &req.ExpiresAt, &req.CreatedAt, &req.UpdatedAt,
	)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return s.classifyDecisionMiss(ctx, tx, id, now)
		}
		return ApprovalRequest{}, fmt.Errorf("approvals: atomic decide update: %w", err)
	}

	// Reject self-approval of high/critical-risk requests; rollback keeps the row pending for an independent reviewer.
	if decision == DecisionApproved && req.RequestedBy != "" && strings.EqualFold(req.RequestedBy, actor) && IsHighRisk(s.ClassifyRisk(req)) {
		return ApprovalRequest{}, ErrSelfApprovalForbidden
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
		OrgID:         req.OrgID,
		SpaceID:       req.SpaceID,
		ActorType:     actorType,
		ActorID:       actor,
		Action:        EventApprovalDecided,
		TargetType:    "approval_request",
		TargetID:      req.ID,
		ImpactMetrics: impact,
		Detail:        detail,
	}); err != nil {
		return ApprovalRequest{}, err
	}

	if err := enqueueHITLResumeTx(ctx, tx, req, decision); err != nil {
		return ApprovalRequest{}, err
	}

	if err := tx.Commit(ctx); err != nil {
		return ApprovalRequest{}, fmt.Errorf("approvals: commit decide tx: %w", err)
	}

	s.publishApprovalEvent(ctx, EventApprovalDecided, req)
	s.enrichApprovalRequest(&req, s.now())
	return req, nil
}

// Cancel transitions a pending approval request to cancelled atomically.
func (s *Service) Cancel(ctx context.Context, id, actor string) (ApprovalRequest, error) {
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

	now := s.now()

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
		    decided_at = $3,
		    updated_at = $3
		WHERE id = $1::uuid
		  AND status = 'pending'
		  AND (expires_at IS NULL OR expires_at > $3)
		RETURNING
			id::text, org_id::text, space_id::text,
			COALESCE(conversation_id::text, ''), COALESCE(run_id::text, ''),
			kind, status, context_summary, payload, im_message_ref,
			COALESCE(requested_by::text, ''), COALESCE(decided_by::text, ''),
			decision_note, decided_at, expires_at, created_at, updated_at
	`, id, decidedByUUID, now).Scan(
		&req.ID, &req.OrgID, &req.SpaceID,
		&req.ConversationID, &req.RunID,
		&req.Kind, &req.Status, &req.ContextSummary, &req.Payload, &req.IMMessageRef,
		&req.RequestedBy, &req.DecidedBy,
		&req.DecisionNote, &req.DecidedAt, &req.ExpiresAt, &req.CreatedAt, &req.UpdatedAt,
	)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return s.classifyDecisionMiss(ctx, tx, id, now)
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

	if err := enqueueHITLResumeTx(ctx, tx, req, StatusCancelled); err != nil {
		return ApprovalRequest{}, err
	}

	if err := tx.Commit(ctx); err != nil {
		return ApprovalRequest{}, fmt.Errorf("approvals: commit cancel tx: %w", err)
	}

	s.publishApprovalEvent(ctx, EventApprovalDecided, req)
	s.enrichApprovalRequest(&req, s.now())
	return req, nil
}

// ExpirePending marks all overdue pending approval requests as expired in a single transaction,
// records audit entries, enqueues hitl_resume jobs, and emits approval.decided notifications.
func (s *Service) ExpirePending(ctx context.Context) (int64, error) {
	now := s.now()

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return 0, fmt.Errorf("approvals: begin expire tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	rows, err := tx.Query(ctx, `
		UPDATE approval_requests
		SET status = 'expired',
		    updated_at = $1
		WHERE status = 'pending'
		  AND expires_at IS NOT NULL
		  AND expires_at <= $1
		RETURNING
			id::text, org_id::text, space_id::text,
			COALESCE(conversation_id::text, ''), COALESCE(run_id::text, ''),
			kind, status, context_summary, payload, im_message_ref,
			COALESCE(requested_by::text, ''), COALESCE(decided_by::text, ''),
			decision_note, decided_at, expires_at, created_at, updated_at
	`, now)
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
		if err := enqueueHITLResumeTx(ctx, tx, expired[i], StatusExpired); err != nil {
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
			COALESCE(a.requested_by::text, ''),
			COALESCE(NULLIF(ru.display_name, ''), ru.username, ''),
			COALESCE(a.decided_by::text, ''),
			COALESCE(NULLIF(du.display_name, ''), du.username, ''),
			a.decision_note, a.decided_at, a.expires_at, a.created_at, a.updated_at
		FROM approval_requests a
		LEFT JOIN spaces s ON s.id = a.space_id
		LEFT JOIN users ru ON ru.id = a.requested_by
		LEFT JOIN users du ON du.id = a.decided_by
		WHERE a.id = $1::uuid
	`, id).Scan(
		&req.ID, &req.OrgID, &req.SpaceID, &req.SpaceSlug,
		&req.ConversationID, &req.RunID,
		&req.Kind, &req.Status, &req.ContextSummary, &req.Payload, &req.IMMessageRef,
		&req.RequestedBy, &req.RequestedByName, &req.DecidedBy, &req.DecidedByName,
		&req.DecisionNote, &req.DecidedAt, &req.ExpiresAt, &req.CreatedAt, &req.UpdatedAt,
	)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return ApprovalRequest{}, ErrNotFound
		}
		return ApprovalRequest{}, fmt.Errorf("approvals: get approval_request: %w", err)
	}
	s.enrichApprovalRequest(&req, s.now())
	return req, nil
}

// List queries approval requests matching filter. Empty results always return a non-nil []ApprovalRequest{}.
func (s *Service) List(ctx context.Context, filter ListFilter) ([]ApprovalRequest, error) {
	items, _, _, err := s.ListWithMeta(ctx, filter)
	return items, err
}

// ListWithMeta queries approval requests with enriched requester/decider names, unified risk level,
// SLA countdown metadata, total count, and status breakdown counts.
func (s *Service) ListWithMeta(ctx context.Context, filter ListFilter) ([]ApprovalRequest, int64, ApprovalCounts, error) {

	baseConds := make([]string, 0, 6)
	baseArgs := make([]any, 0, 7)
	addBaseCond := func(expr string, val any) {
		baseArgs = append(baseArgs, val)
		baseConds = append(baseConds, fmt.Sprintf(expr, len(baseArgs)))
	}

	if orgID := strings.TrimSpace(filter.OrgID); orgID != "" {
		if _, err := uuid.Parse(orgID); err != nil {
			return nil, 0, ApprovalCounts{}, fmt.Errorf("%w: invalid org_id %q", ErrInvalidInput, orgID)
		}
		addBaseCond("a.org_id = $%d::uuid", orgID)
	}
	if spaceID := strings.TrimSpace(filter.SpaceID); spaceID != "" {
		if _, err := uuid.Parse(spaceID); err != nil {
			return nil, 0, ApprovalCounts{}, fmt.Errorf("%w: invalid space_id %q", ErrInvalidInput, spaceID)
		}
		addBaseCond("a.space_id = $%d::uuid", spaceID)
	}
	if spaceSlug := strings.TrimSpace(filter.SpaceSlug); spaceSlug != "" {
		addBaseCond("s.slug = $%d", spaceSlug)
	}
	if filter.RestrictSpaceAccess || len(filter.AllowedSpaceIDs) > 0 {
		allowed := make([]string, 0, len(filter.AllowedSpaceIDs))
		seenSpace := make(map[string]struct{}, len(filter.AllowedSpaceIDs))
		for _, rawID := range filter.AllowedSpaceIDs {
			spID := strings.TrimSpace(rawID)
			if spID == "" {
				continue
			}
			if _, err := uuid.Parse(spID); err != nil {
				return nil, 0, ApprovalCounts{}, fmt.Errorf("%w: invalid allowed_space_id %q", ErrInvalidInput, spID)
			}
			if _, dup := seenSpace[spID]; dup {
				continue
			}
			seenSpace[spID] = struct{}{}
			allowed = append(allowed, spID)
		}
		if len(allowed) == 0 {
			return []ApprovalRequest{}, 0, ApprovalCounts{}, nil
		}
		addBaseCond("a.space_id = ANY($%d::uuid[])", allowed)
	}
	if kind := strings.TrimSpace(filter.Kind); kind != "" {
		if !IsValidKind(kind) {
			return nil, 0, ApprovalCounts{}, fmt.Errorf("%w: invalid kind %q", ErrInvalidInput, kind)
		}
		addBaseCond("a.kind = $%d", kind)
	}
	if runID := strings.TrimSpace(filter.RunID); runID != "" {
		if _, err := uuid.Parse(runID); err != nil {
			return nil, 0, ApprovalCounts{}, fmt.Errorf("%w: invalid run_id %q", ErrInvalidInput, runID)
		}
		addBaseCond("a.run_id = $%d::uuid", runID)
	}
	if q := strings.TrimSpace(filter.Query); q != "" {
		like := "%" + q + "%"
		baseArgs = append(baseArgs, like)
		idx := len(baseArgs)
		baseConds = append(baseConds, fmt.Sprintf(
			"(a.context_summary::text ILIKE $%d OR a.decision_note ILIKE $%d OR a.kind ILIKE $%d OR COALESCE(s.slug, '') ILIKE $%d OR COALESCE(ru.display_name, '') ILIKE $%d OR COALESCE(ru.username, '') ILIKE $%d)",
			idx, idx, idx, idx, idx, idx,
		))
	}

	var counts ApprovalCounts
	var countQB strings.Builder
	countQB.WriteString(`
		SELECT
			COALESCE(SUM(CASE WHEN a.status = 'pending' THEN 1 ELSE 0 END), 0)::bigint,
			COALESCE(SUM(CASE WHEN a.status = 'approved' THEN 1 ELSE 0 END), 0)::bigint,
			COALESCE(SUM(CASE WHEN a.status = 'rejected' THEN 1 ELSE 0 END), 0)::bigint,
			COALESCE(SUM(CASE WHEN a.status = 'expired' THEN 1 ELSE 0 END), 0)::bigint,
			COALESCE(SUM(CASE WHEN a.status = 'cancelled' THEN 1 ELSE 0 END), 0)::bigint,
			COUNT(*)::bigint,
			COALESCE(SUM(CASE WHEN a.status = 'pending' AND a.expires_at IS NOT NULL AND a.expires_at > now() AND a.expires_at <= now() + interval '24 hours' THEN 1 ELSE 0 END), 0)::bigint,
			COALESCE(SUM(CASE WHEN a.status = 'pending' AND a.expires_at IS NOT NULL AND a.expires_at <= now() THEN 1 ELSE 0 END), 0)::bigint
		FROM approval_requests a
		LEFT JOIN spaces s ON s.id = a.space_id
		LEFT JOIN users ru ON ru.id = a.requested_by
	`)
	if len(baseConds) > 0 {
		countQB.WriteString(" WHERE ")
		countQB.WriteString(strings.Join(baseConds, " AND "))
	}
	if err := s.pool.QueryRow(ctx, countQB.String(), baseArgs...).Scan(
		&counts.Pending, &counts.Approved, &counts.Rejected, &counts.Expired, &counts.Cancelled,
		&counts.Total, &counts.ExpiringSoon, &counts.Overdue,
	); err != nil {
		return nil, 0, ApprovalCounts{}, fmt.Errorf("approvals: count approval_requests: %w", err)
	}

	conds := append([]string(nil), baseConds...)
	args := append([]any(nil), baseArgs...)
	if status := strings.TrimSpace(filter.Status); status != "" {
		if !IsValidStatus(status) {
			return nil, 0, ApprovalCounts{}, fmt.Errorf("%w: invalid status %q", ErrInvalidInput, status)
		}
		args = append(args, status)
		conds = append(conds, fmt.Sprintf("a.status = $%d", len(args)))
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

	riskFilter := strings.ToLower(strings.TrimSpace(filter.Risk))
	sortMode := strings.ToLower(strings.TrimSpace(filter.Sort))
	needMemoryPostProcess := riskFilter != "" || sortMode == "risk_desc"
	sqlLimit := limit
	sqlOffset := offset
	if needMemoryPostProcess {
		sqlLimit = maxListLimit
		sqlOffset = 0
	}

	var qb strings.Builder
	qb.WriteString(`
		SELECT
			a.id::text, a.org_id::text, a.space_id::text, COALESCE(s.slug, ''),
			COALESCE(a.conversation_id::text, ''), COALESCE(a.run_id::text, ''),
			a.kind, a.status, a.context_summary, a.payload, a.im_message_ref,
			COALESCE(a.requested_by::text, ''),
			COALESCE(NULLIF(ru.display_name, ''), ru.username, ''),
			COALESCE(a.decided_by::text, ''),
			COALESCE(NULLIF(du.display_name, ''), du.username, ''),
			a.decision_note, a.decided_at, a.expires_at, a.created_at, a.updated_at
		FROM approval_requests a
		LEFT JOIN spaces s ON s.id = a.space_id
		LEFT JOIN users ru ON ru.id = a.requested_by
		LEFT JOIN users du ON du.id = a.decided_by
	`)
	if len(conds) > 0 {
		qb.WriteString(" WHERE ")
		qb.WriteString(strings.Join(conds, " AND "))
	}
	args = append(args, sqlLimit, sqlOffset)
	orderClause := " ORDER BY CASE WHEN a.status = 'pending' THEN 0 ELSE 1 END ASC, a.created_at DESC"
	if sortMode == "sla_asc" {
		orderClause = " ORDER BY CASE WHEN a.status = 'pending' THEN 0 ELSE 1 END ASC, COALESCE(a.expires_at, '9999-12-31'::timestamptz) ASC, a.created_at DESC"
	}
	qb.WriteString(fmt.Sprintf("%s LIMIT $%d OFFSET $%d", orderClause, len(args)-1, len(args)))

	rows, err := s.pool.Query(ctx, qb.String(), args...)
	if err != nil {
		return nil, 0, ApprovalCounts{}, fmt.Errorf("approvals: list approval_requests: %w", err)
	}
	defer rows.Close()

	now := s.now()
	items := make([]ApprovalRequest, 0)
	for rows.Next() {
		var req ApprovalRequest
		if err := rows.Scan(
			&req.ID, &req.OrgID, &req.SpaceID, &req.SpaceSlug,
			&req.ConversationID, &req.RunID,
			&req.Kind, &req.Status, &req.ContextSummary, &req.Payload, &req.IMMessageRef,
			&req.RequestedBy, &req.RequestedByName, &req.DecidedBy, &req.DecidedByName,
			&req.DecisionNote, &req.DecidedAt, &req.ExpiresAt, &req.CreatedAt, &req.UpdatedAt,
		); err != nil {
			return nil, 0, ApprovalCounts{}, fmt.Errorf("approvals: scan approval_request: %w", err)
		}
		s.enrichApprovalRequest(&req, now)
		if riskFilter != "" && !matchesRiskFilter(req.RiskLevel, riskFilter) {
			continue
		}
		items = append(items, req)
	}
	if err := rows.Err(); err != nil {
		return nil, 0, ApprovalCounts{}, fmt.Errorf("approvals: iterate approval_requests: %w", err)
	}

	if sortMode == "risk_desc" {
		sort.SliceStable(items, func(i, j int) bool {
			pi := statusSortWeight(items[i].Status)
			pj := statusSortWeight(items[j].Status)
			if pi != pj {
				return pi < pj
			}
			ri := riskSortWeight(items[i].RiskLevel)
			rj := riskSortWeight(items[j].RiskLevel)
			if ri != rj {
				return ri > rj
			}
			return items[i].CreatedAt.After(items[j].CreatedAt)
		})
	}

	var total int64
	if needMemoryPostProcess {
		total = int64(len(items))
		if offset >= len(items) {
			items = []ApprovalRequest{}
		} else {
			end := offset + limit
			if end > len(items) {
				end = len(items)
			}
			items = items[offset:end]
		}
	} else {
		switch strings.TrimSpace(filter.Status) {
		case StatusPending:
			total = counts.Pending
		case StatusApproved:
			total = counts.Approved
		case StatusRejected:
			total = counts.Rejected
		case StatusExpired:
			total = counts.Expired
		case StatusCancelled:
			total = counts.Cancelled
		default:
			total = counts.Total
		}
	}

	return items, total, counts, nil
}

// GetTimeline returns the chronological audit trail for a single approval request.
func (s *Service) GetTimeline(ctx context.Context, orgID, approvalID string) ([]ApprovalTimelineEvent, error) {
	if _, err := uuid.Parse(strings.TrimSpace(approvalID)); err != nil {
		return nil, fmt.Errorf("%w: invalid approval id %q", ErrInvalidInput, approvalID)
	}

	rows, err := s.pool.Query(ctx, `
		SELECT
			l.id, l.action, l.actor_type, l.actor_id,
			COALESCE(NULLIF(u.display_name, ''), u.username, '') AS actor_name,
			l.detail, l.created_at
		FROM audit_logs l
		LEFT JOIN users u ON u.id = CASE
			WHEN l.actor_type = 'user' AND l.actor_id ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
			THEN l.actor_id::uuid
			ELSE NULL
		END
		WHERE l.org_id = $1::uuid
		  AND l.target_id = $2
		  AND (l.target_type = 'approval_request' OR l.action LIKE 'approval.%')
		ORDER BY l.created_at ASC, l.id ASC
		LIMIT 50
	`, strings.TrimSpace(orgID), strings.TrimSpace(approvalID))
	if err != nil {
		return nil, fmt.Errorf("approvals: query timeline: %w", err)
	}
	defer rows.Close()

	events := make([]ApprovalTimelineEvent, 0)
	for rows.Next() {
		var ev ApprovalTimelineEvent
		var rawDetail []byte
		if err := rows.Scan(&ev.ID, &ev.Action, &ev.ActorType, &ev.ActorID, &ev.ActorName, &rawDetail, &ev.CreatedAt); err != nil {
			return nil, fmt.Errorf("approvals: scan timeline event: %w", err)
		}
		if len(rawDetail) > 0 {
			var detail map[string]any
			if json.Unmarshal(rawDetail, &detail) == nil {
				ev.Detail = detail
			}
		}
		events = append(events, ev)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("approvals: iterate timeline: %w", err)
	}
	return events, nil
}

func (s *Service) enrichApprovalRequest(req *ApprovalRequest, now time.Time) {
	if req == nil {
		return
	}
	req.RiskLevel = s.ClassifyRisk(*req)
	if req.Title == "" && len(req.ContextSummary) > 0 {
		var ctxMap map[string]any
		if json.Unmarshal(req.ContextSummary, &ctxMap) == nil && ctxMap != nil {
			if t, ok := ctxMap["title"].(string); ok && strings.TrimSpace(t) != "" {
				req.Title = strings.TrimSpace(t)
			} else if s, ok := ctxMap["summary"].(string); ok && strings.TrimSpace(s) != "" {
				req.Title = strings.TrimSpace(s)
			}
		}
	}
	if req.Status == StatusPending && req.ExpiresAt != nil {
		rem := int64(req.ExpiresAt.Sub(now).Seconds())
		req.SLARemainingSec = &rem
		if rem <= 0 {
			req.IsOverdue = true
		} else if rem <= 24*3600 {
			req.IsExpiringSoon = true
		}
	}
}

func matchesRiskFilter(actual, filter string) bool {
	if filter == "" || filter == "all" {
		return true
	}
	if filter == "high_plus" {
		return actual == RiskHigh || actual == RiskCritical
	}
	return actual == filter
}

func riskSortWeight(risk string) int {
	switch risk {
	case RiskCritical:
		return 4
	case RiskHigh:
		return 3
	case RiskMedium:
		return 2
	case RiskLow:
		return 1
	default:
		return 0
	}
}

func statusSortWeight(status string) int {
	if status == StatusPending {
		return 0
	}
	return 1
}

// RecordAudit writes an immutable audit log entry (with optional Impact ROI metrics)
// into the monthly partitioned `audit_logs` table.
func (s *Service) RecordAudit(ctx context.Context, entry AuditEntry) error {
	return insertAuditLog(ctx, s.pool, entry)
}

// ImpactWeights defines the canonical per-unit hours-saved weights shared across
// core/approvals (ImpactSummary) and core/ops (DualLedgerService).
type ImpactWeights struct {
	HoursPerDocument    float64
	HoursPerRiskBlocked float64
	HoursPerApproval    float64
	HoursPerDraftAccept float64
	HoursPerWorkflowRun float64
}

// DefaultImpactWeights returns the canonical FDBase L1 ROI time-saved weights.
func DefaultImpactWeights() ImpactWeights {
	return ImpactWeights{
		HoursPerDocument:    defaultHoursPerDocument,
		HoursPerRiskBlocked: defaultHoursPerRiskBlocked,
		HoursPerApproval:    defaultHoursPerApproval,
		HoursPerDraftAccept: defaultHoursPerDraftAccept,
		HoursPerWorkflowRun: defaultHoursPerApproval,
	}
}

// ImpactReconcileInput carries raw audit-log counters, live approval_requests counters,
// and module-owned DashboardMetricCollector counters to reconcile into canonical ROI totals.
type ImpactReconcileInput struct {
	AuditDocumentsProcessed int64
	AuditRisksBlocked       int64
	AuditApprovalsCreated   int64
	AuditApprovalsDecided   int64
	AuditApprovalsApproved  int64
	AuditApprovalsRejected  int64
	AuditWorkflowsDone      int64
	AuditBlockedSecurity    int64
	AuditHoursSaved         float64

	TablePending  int64
	TableCreated  int64
	TableApproved int64
	TableRejected int64

	ModuleDocumentsProcessed int64
	ModuleWorkflowsSucceeded int64
	ModuleExtraHoursSaved    float64
}

// ImpactReconcileResult holds reconciled canonical ROI counts and rounded hours saved.
type ImpactReconcileResult struct {
	DocumentsProcessed  int64
	RisksBlocked        int64
	ApprovalsCreated    int64
	ApprovalsDecided    int64
	ApprovalsApproved   int64
	ApprovalsRejected   int64
	PendingApprovals    int64
	EstimatedHoursSaved float64
}

// RoundHoursSaved rounds hours to 2 decimal places using canonical ROI ledger precision.
func RoundHoursSaved(hours float64) float64 {
	return math.Round(hours*100) / 100
}

// EstimateImpactHours computes baseline estimated hours saved from unit counters using weights.
func EstimateImpactHours(docs, risksBlocked, approvalsDecided, draftsAccepted, workflowsSucceeded int64, w ImpactWeights) float64 {
	return RoundHoursSaved(
		float64(docs)*w.HoursPerDocument +
			float64(risksBlocked)*w.HoursPerRiskBlocked +
			float64(approvalsDecided)*w.HoursPerApproval +
			float64(draftsAccepted)*w.HoursPerDraftAccept +
			float64(workflowsSucceeded)*w.HoursPerWorkflowRun,
	)
}

// ReconcileImpactMetrics merges audit_logs impact aggregates with live approval_requests and
// module collector snapshots without double-counting, returning reconciled counts and rounded hours saved.
func ReconcileImpactMetrics(in ImpactReconcileInput, w ImpactWeights) ImpactReconcileResult {
	out := ImpactReconcileResult{
		DocumentsProcessed: in.AuditDocumentsProcessed,
		RisksBlocked:       in.AuditRisksBlocked,
		ApprovalsCreated:   in.AuditApprovalsCreated,
		ApprovalsDecided:   in.AuditApprovalsDecided,
		ApprovalsApproved:  in.AuditApprovalsApproved,
		ApprovalsRejected:  in.AuditApprovalsRejected,
		PendingApprovals:   in.TablePending,
	}
	hoursSaved := in.AuditHoursSaved

	if in.TableCreated > out.ApprovalsCreated {
		out.ApprovalsCreated = in.TableCreated
	}
	if in.TableApproved > out.ApprovalsApproved {
		out.ApprovalsApproved = in.TableApproved
	}
	if in.TableRejected > out.ApprovalsRejected {
		out.ApprovalsRejected = in.TableRejected
	}
	tblDecided := in.TableApproved + in.TableRejected
	if tblDecided > out.ApprovalsDecided {
		delta := tblDecided - out.ApprovalsDecided
		out.ApprovalsDecided = tblDecided
		hoursSaved += float64(delta) * w.HoursPerApproval
	}
	tblRisksBlocked := in.TableRejected + in.AuditBlockedSecurity
	if tblRisksBlocked > out.RisksBlocked {
		delta := tblRisksBlocked - out.RisksBlocked
		out.RisksBlocked = tblRisksBlocked
		hoursSaved += float64(delta) * w.HoursPerRiskBlocked
	}
	if in.ModuleDocumentsProcessed > out.DocumentsProcessed {
		delta := in.ModuleDocumentsProcessed - out.DocumentsProcessed
		out.DocumentsProcessed = in.ModuleDocumentsProcessed
		hoursSaved += float64(delta) * w.HoursPerDocument
	}
	if in.ModuleWorkflowsSucceeded > in.AuditWorkflowsDone {
		hoursSaved += float64(in.ModuleWorkflowsSucceeded-in.AuditWorkflowsDone) * w.HoursPerWorkflowRun
	}
	hoursSaved += in.ModuleExtraHoursSaved

	out.EstimatedHoursSaved = RoundHoursSaved(hoursSaved)
	return out
}

// ImpactSummary aggregates the boss business-outcome ROI ledger (Business Impact)
// over the past `days` days (defaults to 7 when days <= 0).
func (s *Service) ImpactSummary(ctx context.Context, orgID string, days int) (ImpactSummary, error) {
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

	weights := DefaultImpactWeights()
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
		weights.HoursPerDocument,
		weights.HoursPerRiskBlocked,
		weights.HoursPerApproval,
		weights.HoursPerDraftAccept,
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

	// Reconcile module-owned counters via registered DashboardMetricCollectors (zero foreign SQL).
	modSnap := s.collectModuleMetrics(ctx, contracts.MetricScope{
		OrgID: orgID,
		Since: since,
	})

	reconciled := ReconcileImpactMetrics(ImpactReconcileInput{
		AuditDocumentsProcessed:  summary.DocumentsProcessed,
		AuditRisksBlocked:        summary.RisksBlocked,
		AuditApprovalsCreated:    summary.ApprovalsCreated,
		AuditApprovalsDecided:    summary.ApprovalsDecided,
		AuditApprovalsApproved:   summary.ApprovalsApproved,
		AuditApprovalsRejected:   summary.ApprovalsRejected,
		AuditWorkflowsDone:       auditWorkflowsDone,
		AuditBlockedSecurity:     blockedSecurityEvents,
		AuditHoursSaved:          hoursSaved,
		TablePending:             tblPending,
		TableCreated:             tblCreated,
		TableApproved:            tblApproved,
		TableRejected:            tblRejected,
		ModuleDocumentsProcessed: modSnap.DocumentsProcessed,
		ModuleWorkflowsSucceeded: modSnap.WorkflowsSucceeded,
		ModuleExtraHoursSaved:    modSnap.ExtraHoursSaved,
	}, weights)

	summary.DocumentsProcessed = reconciled.DocumentsProcessed
	summary.RisksBlocked = reconciled.RisksBlocked
	summary.ApprovalsCreated = reconciled.ApprovalsCreated
	summary.ApprovalsDecided = reconciled.ApprovalsDecided
	summary.ApprovalsApproved = reconciled.ApprovalsApproved
	summary.ApprovalsRejected = reconciled.ApprovalsRejected
	summary.PendingApprovals = reconciled.PendingApprovals
	summary.EstimatedHoursSaved = reconciled.EstimatedHoursSaved
	return summary, nil
}

func (s *Service) classifyDecisionMiss(ctx context.Context, tx pgx.Tx, id string, now time.Time) (ApprovalRequest, error) {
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

	if existingStatus == StatusPending && existingExpiresAt != nil && !existingExpiresAt.After(now) {
		var expiredReq ApprovalRequest
		upErr := tx.QueryRow(ctx, `
			UPDATE approval_requests
			SET status = 'expired', updated_at = $2
			WHERE id = $1::uuid AND status = 'pending'
			RETURNING
				id::text, org_id::text, space_id::text,
				COALESCE(conversation_id::text, ''), COALESCE(run_id::text, ''),
				kind, status, context_summary, payload, im_message_ref,
				COALESCE(requested_by::text, ''), COALESCE(decided_by::text, ''),
				decision_note, decided_at, expires_at, created_at, updated_at
		`, id, now).Scan(
			&expiredReq.ID, &expiredReq.OrgID, &expiredReq.SpaceID,
			&expiredReq.ConversationID, &expiredReq.RunID,
			&expiredReq.Kind, &expiredReq.Status, &expiredReq.ContextSummary, &expiredReq.Payload, &expiredReq.IMMessageRef,
			&expiredReq.RequestedBy, &expiredReq.DecidedBy,
			&expiredReq.DecisionNote, &expiredReq.DecidedAt, &expiredReq.ExpiresAt, &expiredReq.CreatedAt, &expiredReq.UpdatedAt,
		)
		if upErr == nil {
			expiredReq.SpaceSlug = lookupSpaceSlug(ctx, tx, expiredReq.SpaceID)
			if auditErr := insertAuditLog(ctx, tx, AuditEntry{
				OrgID:      expiredReq.OrgID,
				SpaceID:    expiredReq.SpaceID,
				ActorType:  "system",
				ActorID:    "expiry_guard",
				Action:     "approval.expired",
				TargetType: "approval_request",
				TargetID:   expiredReq.ID,
				Detail: map[string]any{
					"kind":       expiredReq.Kind,
					"space_slug": expiredReq.SpaceSlug,
				},
			}); auditErr != nil {
				return ApprovalRequest{}, auditErr
			}
			if enqErr := enqueueHITLResumeTx(ctx, tx, expiredReq, StatusExpired); enqErr != nil {
				return ApprovalRequest{}, enqErr
			}
			if commitErr := tx.Commit(ctx); commitErr != nil {
				return ApprovalRequest{}, fmt.Errorf("approvals: commit lazy expire tx: %w", commitErr)
			}
			s.publishApprovalEvent(ctx, EventApprovalDecided, expiredReq)
			return ApprovalRequest{}, ErrExpired
		}
		if !errors.Is(upErr, pgx.ErrNoRows) {
			return ApprovalRequest{}, fmt.Errorf("approvals: lazy expire update: %w", upErr)
		}
		// Another concurrent caller transitioned it first; re-read status.
		_ = tx.QueryRow(ctx, `SELECT status FROM approval_requests WHERE id = $1::uuid`, id).Scan(&existingStatus)
		if existingStatus == StatusExpired {
			return ApprovalRequest{}, ErrExpired
		}
		return ApprovalRequest{}, fmt.Errorf("%w: current status is %s", ErrAlreadyDecided, existingStatus)
	}

	if existingStatus == StatusExpired {
		return ApprovalRequest{}, ErrExpired
	}
	return ApprovalRequest{}, fmt.Errorf("%w: current status is %s", ErrAlreadyDecided, existingStatus)
}

func enqueueHITLResumeTx(ctx context.Context, tx pgx.Tx, req ApprovalRequest, decision string) error {
	dec := strings.TrimSpace(decision)
	if dec == "" {
		dec = req.Status
	}
	hitlPayload, err := json.Marshal(map[string]any{
		"approval_id":   req.ID,
		"org_id":        req.OrgID,
		"space_id":      req.SpaceID,
		"space_slug":    req.SpaceSlug,
		"kind":          req.Kind,
		"status":        req.Status,
		"decision":      dec,
		"decided_by":    req.DecidedBy,
		"decision_note": req.DecisionNote,
		"run_id":        req.RunID,
	})
	if err != nil {
		return fmt.Errorf("approvals: marshal hitl_resume payload: %w", err)
	}
	_, enqErr := platformjobs.EnqueueTx(ctx, tx, platformjobs.JobInput{
		Queue:     platformjobs.QueueHITLResume,
		Kind:      "approval.resume",
		Payload:   hitlPayload,
		DedupeKey: fmt.Sprintf("hitl_resume:%s", req.ID),
	})
	if enqErr != nil && !errors.Is(enqErr, platformjobs.ErrDuplicateJob) {
		return fmt.Errorf("approvals: enqueue hitl_resume tx: %w", enqErr)
	}
	return nil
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
		if comma := strings.IndexByte(rawIP, ','); comma >= 0 {
			rawIP = strings.TrimSpace(rawIP[:comma])
		}
		if ap, err := netip.ParseAddrPort(rawIP); err == nil {
			s := ap.Addr().Unmap().String()
			ipParam = &s
		} else if addr, err := netip.ParseAddr(rawIP); err == nil {
			s := addr.Unmap().String()
			ipParam = &s
		} else if host, _, err := net.SplitHostPort(rawIP); err == nil {
			if addr, parseErr := netip.ParseAddr(strings.TrimSpace(host)); parseErr == nil {
				s := addr.Unmap().String()
				ipParam = &s
			}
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
