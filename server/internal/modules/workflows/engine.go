package workflows

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/ext/contracts"
	"github.com/realchendahuang/fdbase/server/internal/platform/crypto"
	"github.com/realchendahuang/fdbase/server/internal/platform/db"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

const (
	eventSourceWorkflows = "fdbase/modules/workflows"
	defaultStepTimeout   = 5 * time.Minute
)

// StepContext provides read-only execution metadata for an ActionExecutor step invocation.
type StepContext struct {
	OrgID                 string                     `json:"org_id"`
	SpaceID               string                     `json:"space_id"`
	SpaceSlug             string                     `json:"space_slug,omitempty"`
	WorkflowID            string                     `json:"workflow_id"`
	WorkflowName          string                     `json:"workflow_name"`
	RunID                 string                     `json:"run_id"`
	StepIndex             int                        `json:"step_index"`
	StepID                string                     `json:"step_id,omitempty"`
	StepName              string                     `json:"step_name,omitempty"`
	RunAsServicePrincipal bool                       `json:"run_as_service_principal"`
	Depth                 int                        `json:"depth"`
	TriggerEvent          json.RawMessage            `json:"trigger_event,omitempty"`
	PreviousOutputs       map[string]json.RawMessage `json:"previous_outputs,omitempty"`
}

// ApprovalCreateRequest carries the approval gate details passed to ActionExecutor.CreateApproval.
type ApprovalCreateRequest struct {
	OrgID          string          `json:"org_id"`
	SpaceID        string          `json:"space_id"`
	SpaceSlug      string          `json:"space_slug,omitempty"`
	WorkflowID     string          `json:"workflow_id"`
	RunID          string          `json:"run_id"`
	StepIndex      int             `json:"step_index"`
	Title          string          `json:"title"`
	Summary        string          `json:"summary"`
	ContextSummary json.RawMessage `json:"context_summary"`
	Payload        json.RawMessage `json:"payload"`
}

// ActionExecutor decouples mod-workflows from core domains (approvals, tables, channels, agent harness).
// Concrete implementations are wired at composition time in cmd/fdbased with zero cross-module imports.
type ActionExecutor interface {
	Notify(ctx context.Context, sc StepContext, config json.RawMessage) (json.RawMessage, error)
	HTTPWebhook(ctx context.Context, sc StepContext, config json.RawMessage) (json.RawMessage, error)
	TableUpsert(ctx context.Context, sc StepContext, config json.RawMessage) (json.RawMessage, error)
	CreateApproval(ctx context.Context, sc StepContext, req ApprovalCreateRequest) (approvalID string, output json.RawMessage, err error)
	AgentPrompt(ctx context.Context, sc StepContext, config json.RawMessage) (json.RawMessage, error)
}

// KBSearchExecutor is an optional extension interface that an ActionExecutor may implement
// to back `kb_search` workflow steps with hybrid FTS+vector search from the kernel KB service.
type KBSearchExecutor interface {
	KBSearch(ctx context.Context, sc StepContext, config json.RawMessage) (json.RawMessage, error)
}

// ActionExecutorFuncs is a convenient functional adapter implementing ActionExecutor and KBSearchExecutor.
// Any nil handler falls back to a safe deterministic no-op stub so composition roots
// only need to wire the capabilities they enable.
type ActionExecutorFuncs struct {
	NotifyFunc         func(ctx context.Context, sc StepContext, config json.RawMessage) (json.RawMessage, error)
	HTTPWebhookFunc    func(ctx context.Context, sc StepContext, config json.RawMessage) (json.RawMessage, error)
	TableUpsertFunc    func(ctx context.Context, sc StepContext, config json.RawMessage) (json.RawMessage, error)
	CreateApprovalFunc func(ctx context.Context, sc StepContext, req ApprovalCreateRequest) (string, json.RawMessage, error)
	AgentPromptFunc    func(ctx context.Context, sc StepContext, config json.RawMessage) (json.RawMessage, error)
	KBSearchFunc       func(ctx context.Context, sc StepContext, config json.RawMessage) (json.RawMessage, error)
}

func (f ActionExecutorFuncs) Notify(ctx context.Context, sc StepContext, config json.RawMessage) (json.RawMessage, error) {
	if f.NotifyFunc != nil {
		return f.NotifyFunc(ctx, sc, config)
	}
	return json.RawMessage(`{"delivered":true,"mode":"noop"}`), nil
}

func (f ActionExecutorFuncs) HTTPWebhook(ctx context.Context, sc StepContext, config json.RawMessage) (json.RawMessage, error) {
	if f.HTTPWebhookFunc != nil {
		return f.HTTPWebhookFunc(ctx, sc, config)
	}
	return json.RawMessage(`{"dispatched":true,"mode":"noop"}`), nil
}

func (f ActionExecutorFuncs) TableUpsert(ctx context.Context, sc StepContext, config json.RawMessage) (json.RawMessage, error) {
	if f.TableUpsertFunc != nil {
		return f.TableUpsertFunc(ctx, sc, config)
	}
	return json.RawMessage(`{"upserted":true,"mode":"noop"}`), nil
}

func (f ActionExecutorFuncs) CreateApproval(ctx context.Context, sc StepContext, req ApprovalCreateRequest) (string, json.RawMessage, error) {
	if f.CreateApprovalFunc != nil {
		return f.CreateApprovalFunc(ctx, sc, req)
	}
	id := uuid.NewString()
	out, _ := json.Marshal(map[string]any{
		"approval_id": id,
		"mode":        "stub",
	})
	return id, out, nil
}

func (f ActionExecutorFuncs) AgentPrompt(ctx context.Context, sc StepContext, config json.RawMessage) (json.RawMessage, error) {
	if f.AgentPromptFunc != nil {
		return f.AgentPromptFunc(ctx, sc, config)
	}
	return json.RawMessage(`{"completed":true,"mode":"noop"}`), nil
}

func (f ActionExecutorFuncs) KBSearch(ctx context.Context, sc StepContext, config json.RawMessage) (json.RawMessage, error) {
	if f.KBSearchFunc != nil {
		return f.KBSearchFunc(ctx, sc, config)
	}
	return nil, nil
}

// Service implements mod-workflows CRUD, holiday calendars, sequential state machine execution,
// 3 anti-storm guardrails (depth<=3, dedupe_window, digest_by_user), and 0-RAM approval_gate suspension/resume.
type Service struct {
	pool            *pgxpool.Pool
	executor        ActionExecutor
	bus             drivers.EventBus
	vault           *crypto.Vault
	digest          *DigestBuffer
	nowFn           func() time.Time
	stepTimeout     atomic.Int64
	getWorkflowHook func(ctx context.Context, id string) (Workflow, error)

	chunkMu       sync.RWMutex
	chunkIndex    contracts.ChunkIndexStore
	chunkIndexSet bool
}

// SetChunkIndex attaches (or detaches when nil) an optional ChunkIndexStore backend for kb_search steps.
func (s *Service) SetChunkIndex(store contracts.ChunkIndexStore) {
	if s == nil {
		return
	}
	s.chunkMu.Lock()
	s.chunkIndex = store
	s.chunkIndexSet = true
	s.chunkMu.Unlock()
}

func (s *Service) resolveChunkIndex() contracts.ChunkIndexStore {
	if s == nil {
		return nil
	}
	s.chunkMu.RLock()
	ci := s.chunkIndex
	s.chunkMu.RUnlock()
	return ci
}

// NewService constructs a workflows Service. If executor is nil, ActionExecutorFuncs{} is used.
func NewService(pool *pgxpool.Pool, executor ActionExecutor, bus drivers.EventBus) *Service {
	if executor == nil {
		executor = ActionExecutorFuncs{}
	}
	s := &Service{
		pool:     pool,
		executor: executor,
		bus:      bus,
		digest:   NewDigestBuffer(5 * time.Minute),
		nowFn:    func() time.Time { return time.Now().UTC() },
	}
	s.stepTimeout.Store(int64(defaultStepTimeout))
	return s
}

// SetStepTimeout configures the maximum duration allowed for a single workflow step executor
// invocation before canceling its context. Non-positive values reset to defaultStepTimeout (5m).
func (s *Service) SetStepTimeout(d time.Duration) {
	if s == nil {
		return
	}
	if d <= 0 {
		d = defaultStepTimeout
	}
	s.stepTimeout.Store(int64(d))
}

func (s *Service) withStepTimeout(ctx context.Context) (context.Context, context.CancelFunc, time.Duration) {
	timeout := defaultStepTimeout
	if s != nil {
		if d := time.Duration(s.stepTimeout.Load()); d > 0 {
			timeout = d
		}
	}
	stepCtx, cancel := context.WithTimeout(ctx, timeout)
	return stepCtx, cancel, timeout
}

// Digest exposes the built-in anti-storm guardrail #3 (`digest_by_user`) buffer.
func (s *Service) Digest() *DigestBuffer {
	if s == nil {
		return nil
	}
	return s.digest
}

// FlushDigests drains either expired or all recipient buckets from the DigestBuffer
// and dispatches each merged DigestCard as a single notification via ActionExecutor.Notify.
func (s *Service) FlushDigests(ctx context.Context, onlyExpired bool) ([]DigestCard, error) {
	if s == nil || s.digest == nil {
		return []DigestCard{}, nil
	}
	var cards []DigestCard
	if onlyExpired {
		cards = s.digest.FlushExpired(s.now())
	} else {
		cards = s.digest.FlushAll()
	}
	if len(cards) == 0 {
		return []DigestCard{}, nil
	}

	var firstErr error
	for _, card := range cards {
		payload, err := json.Marshal(map[string]any{
			"recipient":    card.Recipient,
			"digest":       true,
			"count":        card.Count,
			"title":        card.Title,
			"summary":      card.Summary,
			"items":        card.Items,
			"window_start": card.WindowStart,
			"window_end":   card.WindowEnd,
		})
		if err != nil {
			if firstErr == nil {
				firstErr = err
			}
			continue
		}
		if s.executor != nil {
			if _, err := s.executor.Notify(ctx, StepContext{
				RunAsServicePrincipal: true,
				StepName:              "digest_flush",
			}, payload); err != nil && firstErr == nil {
				firstErr = err
			}
		}
	}
	return cards, firstErr
}

func (s *Service) now() time.Time {
	if s != nil && s.nowFn != nil {
		return s.nowFn().UTC()
	}
	return time.Now().UTC()
}

// --- Workflow CRUD ---

// CreateWorkflow validates and creates a new space-scoped workflow (default run_as_service_principal=true).
func (s *Service) CreateWorkflow(ctx context.Context, in CreateWorkflowInput) (Workflow, error) {
	name := strings.TrimSpace(in.Name)
	if name == "" {
		return Workflow{}, fmt.Errorf("%w: name is required", ErrInvalidInput)
	}

	orgID, spaceID, spaceSlug, err := s.resolveOrgAndSpace(ctx, in.OrgID, in.SpaceID, in.SpaceSlug)
	if err != nil {
		return Workflow{}, err
	}

	triggerType := strings.TrimSpace(in.TriggerType)
	if triggerType == "" {
		triggerType = TriggerManual
	}
	if !IsValidTriggerType(triggerType) {
		return Workflow{}, fmt.Errorf("%w: unsupported trigger_type %q", ErrInvalidInput, triggerType)
	}

	triggerCfg, err := normalizeJSONObject("trigger_config", in.TriggerConfig)
	if err != nil {
		return Workflow{}, err
	}

	steps := in.Steps
	if steps == nil {
		steps = make([]WorkflowStep, 0)
	}
	if err := validateSteps(steps); err != nil {
		return Workflow{}, err
	}
	stepsJSON, err := json.Marshal(steps)
	if err != nil {
		return Workflow{}, fmt.Errorf("workflows: marshal steps: %w", err)
	}

	runAsSP := true
	if in.RunAsServicePrincipal != nil {
		runAsSP = *in.RunAsServicePrincipal
	}
	enabled := true
	if in.Enabled != nil {
		enabled = *in.Enabled
	}

	var (
		wf          Workflow
		rawSteps    []byte
		rawTrigCfg  []byte
	)
	err = s.pool.QueryRow(ctx, `
		INSERT INTO workflows (
			org_id, space_id, name, description,
			run_as_service_principal, trigger_type, trigger_config, steps, enabled, version
		) VALUES (
			$1::uuid, $2::uuid, $3, $4,
			$5, $6, $7::jsonb, $8::jsonb, $9, 1
		)
		RETURNING
			id::text, org_id::text, space_id::text, name, description,
			run_as_service_principal, trigger_type, trigger_config, steps, enabled, version,
			created_at, updated_at
	`, orgID, spaceID, name, strings.TrimSpace(in.Description),
		runAsSP, triggerType, string(triggerCfg), string(stepsJSON), enabled,
	).Scan(
		&wf.ID, &wf.OrgID, &wf.SpaceID, &wf.Name, &wf.Description,
		&wf.RunAsServicePrincipal, &wf.TriggerType, &rawTrigCfg, &rawSteps, &wf.Enabled, &wf.Version,
		&wf.CreatedAt, &wf.UpdatedAt,
	)
	if err != nil {
		return Workflow{}, fmt.Errorf("workflows: insert workflow: %w", err)
	}
	wf.SpaceSlug = spaceSlug
	wf.TriggerConfig = json.RawMessage(rawTrigCfg)
	wf.Steps = unmarshalStepsSafe(rawSteps)

	if in.Schedule != nil {
		schedIn := *in.Schedule
		schedIn.WorkflowID = wf.ID
		sched, err := s.UpsertSchedule(ctx, schedIn)
		if err != nil {
			return Workflow{}, err
		}
		wf.Schedule = &sched
	}

	return wf, nil
}

// ListWorkflows queries workflows matching filter. Empty results always return a non-nil []Workflow{}.
func (s *Service) ListWorkflows(ctx context.Context, filter ListWorkflowsFilter) ([]Workflow, error) {

	conds := make([]string, 0, 5)
	args := make([]any, 0, 5)
	addCond := func(expr string, val any) {
		args = append(args, val)
		conds = append(conds, fmt.Sprintf(expr, len(args)))
	}

	if orgID := strings.TrimSpace(filter.OrgID); orgID != "" {
		if _, err := uuid.Parse(orgID); err != nil {
			return nil, fmt.Errorf("%w: invalid org_id %q", ErrInvalidInput, orgID)
		}
		addCond("w.org_id = $%d::uuid", orgID)
	}
	if spaceID := strings.TrimSpace(filter.SpaceID); spaceID != "" {
		if _, err := uuid.Parse(spaceID); err != nil {
			return nil, fmt.Errorf("%w: invalid space_id %q", ErrInvalidInput, spaceID)
		}
		addCond("w.space_id = $%d::uuid", spaceID)
	}
	if spaceSlug := strings.TrimSpace(filter.SpaceSlug); spaceSlug != "" {
		addCond("sp.slug = $%d", spaceSlug)
	}
	if tt := strings.TrimSpace(filter.TriggerType); tt != "" {
		if !IsValidTriggerType(tt) {
			return nil, fmt.Errorf("%w: invalid trigger_type %q", ErrInvalidInput, tt)
		}
		addCond("w.trigger_type = $%d", tt)
	}
	if filter.EnabledOnly {
		conds = append(conds, "w.enabled = true")
	}

	var qb strings.Builder
	qb.WriteString(`
		SELECT
			w.id::text, w.org_id::text, w.space_id::text, COALESCE(sp.slug, ''),
			w.name, w.description, w.run_as_service_principal,
			w.trigger_type, w.trigger_config, w.steps, w.enabled, w.version,
			COALESCE(w.webhook_token, ''), (COALESCE(w.webhook_secret_enc, '') <> ''),
			w.created_at, w.updated_at,
			COALESCE(sc.id::text, ''), COALESCE(sc.cron_expr, ''), COALESCE(sc.timezone, ''),
			COALESCE(sc.holiday_country, ''), COALESCE(sc.workdays_only, false),
			COALESCE(sc.misfire_policy, ''), sc.next_run_at, sc.last_run_at,
			COALESCE(sc.enabled, false), sc.created_at, sc.updated_at,
			COALESCE(lr.id, ''), COALESCE(lr.status, ''), COALESCE(lr.current_step_index, 0),
			COALESCE(lr.waiting_approval_id, ''), COALESCE(lr.error, ''),
			lr.started_at, lr.finished_at, lr.updated_at
		FROM workflows w
		LEFT JOIN spaces sp ON sp.id = w.space_id
		LEFT JOIN workflow_schedules sc ON sc.workflow_id = w.id
		LEFT JOIN LATERAL (
			SELECT
				r.id::text AS id,
				r.status,
				r.current_step_index,
				r.waiting_approval_id,
				r.error,
				r.started_at,
				r.finished_at,
				r.updated_at
			FROM workflow_runs r
			WHERE r.workflow_id = w.id
			ORDER BY r.started_at DESC
			LIMIT 1
		) lr ON true
	`)
	if len(conds) > 0 {
		qb.WriteString(" WHERE ")
		qb.WriteString(strings.Join(conds, " AND "))
	}
	qb.WriteString(" ORDER BY w.created_at DESC")

	rows, err := s.pool.Query(ctx, qb.String(), args...)
	if err != nil {
		return nil, fmt.Errorf("workflows: list workflows: %w", err)
	}
	defer rows.Close()

	items := make([]Workflow, 0)
	for rows.Next() {
		wf, err := scanWorkflowRow(rows)
		if err != nil {
			return nil, fmt.Errorf("workflows: scan workflow: %w", err)
		}
		items = append(items, wf)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("workflows: iterate workflows: %w", err)
	}
	return items, nil
}

// GetWorkflow retrieves a single workflow and its optional attached schedule by ID.
func (s *Service) GetWorkflow(ctx context.Context, id string) (Workflow, error) {
	id = strings.TrimSpace(id)
	if _, err := uuid.Parse(id); err != nil {
		return Workflow{}, fmt.Errorf("%w: invalid workflow id %q", ErrInvalidInput, id)
	}

	row := s.pool.QueryRow(ctx, `
		SELECT
			w.id::text, w.org_id::text, w.space_id::text, COALESCE(sp.slug, ''),
			w.name, w.description, w.run_as_service_principal,
			w.trigger_type, w.trigger_config, w.steps, w.enabled, w.version,
			COALESCE(w.webhook_token, ''), (COALESCE(w.webhook_secret_enc, '') <> ''),
			w.created_at, w.updated_at,
			COALESCE(sc.id::text, ''), COALESCE(sc.cron_expr, ''), COALESCE(sc.timezone, ''),
			COALESCE(sc.holiday_country, ''), COALESCE(sc.workdays_only, false),
			COALESCE(sc.misfire_policy, ''), sc.next_run_at, sc.last_run_at,
			COALESCE(sc.enabled, false), sc.created_at, sc.updated_at,
			COALESCE(lr.id, ''), COALESCE(lr.status, ''), COALESCE(lr.current_step_index, 0),
			COALESCE(lr.waiting_approval_id, ''), COALESCE(lr.error, ''),
			lr.started_at, lr.finished_at, lr.updated_at
		FROM workflows w
		LEFT JOIN spaces sp ON sp.id = w.space_id
		LEFT JOIN workflow_schedules sc ON sc.workflow_id = w.id
		LEFT JOIN LATERAL (
			SELECT
				r.id::text AS id,
				r.status,
				r.current_step_index,
				r.waiting_approval_id,
				r.error,
				r.started_at,
				r.finished_at,
				r.updated_at
			FROM workflow_runs r
			WHERE r.workflow_id = w.id
			ORDER BY r.started_at DESC
			LIMIT 1
		) lr ON true
		WHERE w.id = $1::uuid
	`, id)

	wf, err := scanWorkflowRow(row)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return Workflow{}, ErrNotFound
		}
		return Workflow{}, fmt.Errorf("workflows: get workflow: %w", err)
	}
	return wf, nil
}

// UpdateWorkflow patches mutable fields of an existing workflow, bumps its version counter,
// and optionally upserts its attached cron schedule.
func (s *Service) UpdateWorkflow(ctx context.Context, id string, in UpdateWorkflowInput) (Workflow, error) {
	id = strings.TrimSpace(id)
	if _, err := uuid.Parse(id); err != nil {
		return Workflow{}, fmt.Errorf("%w: invalid workflow id %q", ErrInvalidInput, id)
	}

	cur, err := s.GetWorkflow(ctx, id)
	if err != nil {
		return Workflow{}, err
	}

	name := cur.Name
	if in.Name != nil {
		name = strings.TrimSpace(*in.Name)
		if name == "" {
			return Workflow{}, fmt.Errorf("%w: name cannot be empty", ErrInvalidInput)
		}
	}
	description := cur.Description
	if in.Description != nil {
		description = strings.TrimSpace(*in.Description)
	}
	runAsSP := cur.RunAsServicePrincipal
	if in.RunAsServicePrincipal != nil {
		runAsSP = *in.RunAsServicePrincipal
	}
	triggerType := cur.TriggerType
	if in.TriggerType != nil {
		triggerType = strings.TrimSpace(*in.TriggerType)
		if !IsValidTriggerType(triggerType) {
			return Workflow{}, fmt.Errorf("%w: unsupported trigger_type %q", ErrInvalidInput, triggerType)
		}
	}
	triggerCfg := cur.TriggerConfig
	if len(in.TriggerConfig) > 0 {
		triggerCfg, err = normalizeJSONObject("trigger_config", in.TriggerConfig)
		if err != nil {
			return Workflow{}, err
		}
	}
	steps := cur.Steps
	if in.Steps != nil {
		steps = *in.Steps
		if steps == nil {
			steps = make([]WorkflowStep, 0)
		}
		if err := validateSteps(steps); err != nil {
			return Workflow{}, err
		}
	}
	stepsJSON, err := json.Marshal(steps)
	if err != nil {
		return Workflow{}, fmt.Errorf("workflows: marshal steps: %w", err)
	}
	enabled := cur.Enabled
	if in.Enabled != nil {
		enabled = *in.Enabled
	}

	tag, err := s.pool.Exec(ctx, `
		UPDATE workflows
		SET name = $2,
		    description = $3,
		    run_as_service_principal = $4,
		    trigger_type = $5,
		    trigger_config = $6::jsonb,
		    steps = $7::jsonb,
		    enabled = $8,
		    version = version + 1,
		    updated_at = now()
		WHERE id = $1::uuid
	`, id, name, description, runAsSP, triggerType, string(triggerCfg), string(stepsJSON), enabled)
	if err != nil {
		return Workflow{}, fmt.Errorf("workflows: update workflow: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return Workflow{}, ErrNotFound
	}

	if triggerType != TriggerSchedule {
		// Prevent orphaned cron schedules from firing after switching away from schedule trigger.
		if _, err := s.pool.Exec(ctx, `
			UPDATE workflow_schedules
			SET enabled = false, next_run_at = NULL, updated_at = now()
			WHERE workflow_id = $1::uuid AND enabled = true
		`, id); err != nil {
			return Workflow{}, fmt.Errorf("workflows: disable orphan schedule: %w", err)
		}
	} else if in.Schedule != nil {
		schedIn := *in.Schedule
		schedIn.WorkflowID = id
		if _, err := s.UpsertSchedule(ctx, schedIn); err != nil {
			return Workflow{}, err
		}
	}

	return s.GetWorkflow(ctx, id)
}

// ToggleWorkflow enables or disables a workflow and bumps its version counter.
// When re-enabling a workflow with an active cron schedule whose next_run_at is stale or unset,
// it recomputes next_run_at immediately so the UI and scheduler stay in sync.
func (s *Service) ToggleWorkflow(ctx context.Context, id string, enabled bool) (Workflow, error) {
	id = strings.TrimSpace(id)
	if _, err := uuid.Parse(id); err != nil {
		return Workflow{}, fmt.Errorf("%w: invalid workflow id %q", ErrInvalidInput, id)
	}

	tag, err := s.pool.Exec(ctx, `
		UPDATE workflows
		SET enabled = $2,
		    version = version + 1,
		    updated_at = now()
		WHERE id = $1::uuid
	`, id, enabled)
	if err != nil {
		return Workflow{}, fmt.Errorf("workflows: toggle workflow: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return Workflow{}, ErrNotFound
	}

	wf, err := s.GetWorkflow(ctx, id)
	if err != nil {
		return Workflow{}, err
	}
	if enabled && wf.Schedule != nil && wf.Schedule.Enabled {
		now := s.now()
		if wf.Schedule.NextRunAt == nil || !wf.Schedule.NextRunAt.After(now) {
			if nextAt, nErr := s.NextScheduledRun(ctx, wf.OrgID, *wf.Schedule, now); nErr == nil {
				if _, uErr := s.pool.Exec(ctx, `
					UPDATE workflow_schedules
					SET next_run_at = $2,
					    updated_at = now()
					WHERE id = $1::uuid
				`, wf.Schedule.ID, nextAt); uErr == nil {
					wf.Schedule.NextRunAt = &nextAt
				}
			}
		}
	}
	return wf, nil
}

// DeleteWorkflow removes a workflow (cascading schedules, runs, and node runs).
func (s *Service) DeleteWorkflow(ctx context.Context, id string) error {
	id = strings.TrimSpace(id)
	if _, err := uuid.Parse(id); err != nil {
		return fmt.Errorf("%w: invalid workflow id %q", ErrInvalidInput, id)
	}

	tag, err := s.pool.Exec(ctx, `DELETE FROM workflows WHERE id = $1::uuid`, id)
	if err != nil {
		return fmt.Errorf("workflows: delete workflow: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	return nil
}

// UpsertSchedule creates or updates the holiday-aware cron schedule for a workflow
// and precomputes `next_run_at` using NextScheduledRun.
func (s *Service) UpsertSchedule(ctx context.Context, in UpsertScheduleInput) (WorkflowSchedule, error) {
	wfID := strings.TrimSpace(in.WorkflowID)
	if _, err := uuid.Parse(wfID); err != nil {
		return WorkflowSchedule{}, fmt.Errorf("%w: invalid workflow_id %q", ErrInvalidInput, in.WorkflowID)
	}
	cronExpr := strings.TrimSpace(in.CronExpr)
	if cronExpr == "" {
		return WorkflowSchedule{}, fmt.Errorf("%w: cron_expr is required", ErrInvalidInput)
	}
	if _, err := parseCronExpr(cronExpr); err != nil {
		return WorkflowSchedule{}, err
	}

	tz := strings.TrimSpace(in.Timezone)
	if tz == "" {
		tz = "UTC"
	}
	if _, err := time.LoadLocation(tz); err != nil {
		return WorkflowSchedule{}, fmt.Errorf("%w: invalid timezone %q", ErrInvalidInput, tz)
	}

	misfire := strings.TrimSpace(in.MisfirePolicy)
	if misfire == "" {
		misfire = MisfirePolicySkip
	}
	if !IsValidMisfirePolicy(misfire) {
		return WorkflowSchedule{}, fmt.Errorf("%w: invalid misfire_policy %q", ErrInvalidInput, misfire)
	}

	enabled := true
	if in.Enabled != nil {
		enabled = *in.Enabled
	}

	var orgID string
	if err := s.pool.QueryRow(ctx, `SELECT org_id::text FROM workflows WHERE id = $1::uuid`, wfID).Scan(&orgID); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return WorkflowSchedule{}, ErrNotFound
		}
		return WorkflowSchedule{}, fmt.Errorf("workflows: lookup workflow org for schedule: %w", err)
	}

	country := normalizeCountryCode(in.HolidayCountry)
	var nextRunPtr *time.Time
	if enabled {
		nextAt, err := s.NextScheduledRun(ctx, orgID, WorkflowSchedule{
			WorkflowID:     wfID,
			CronExpr:       cronExpr,
			Timezone:       tz,
			HolidayCountry: country,
			WorkdaysOnly:   in.WorkdaysOnly,
			MisfirePolicy:  misfire,
			Enabled:        enabled,
		}, s.now())
		if err != nil {
			return WorkflowSchedule{}, err
		}
		nextRunPtr = &nextAt
	}

	var countryArg any
	if country != "" {
		countryArg = country
	}

	var sched WorkflowSchedule
	err := s.pool.QueryRow(ctx, `
		INSERT INTO workflow_schedules (
			workflow_id, cron_expr, timezone, holiday_country,
			workdays_only, misfire_policy, next_run_at, enabled
		) VALUES (
			$1::uuid, $2, $3, $4, $5, $6, $7, $8
		)
		ON CONFLICT (workflow_id) DO UPDATE SET
			cron_expr       = EXCLUDED.cron_expr,
			timezone        = EXCLUDED.timezone,
			holiday_country = EXCLUDED.holiday_country,
			workdays_only   = EXCLUDED.workdays_only,
			misfire_policy  = EXCLUDED.misfire_policy,
			next_run_at     = EXCLUDED.next_run_at,
			enabled         = EXCLUDED.enabled,
			updated_at      = now()
		RETURNING
			id::text, workflow_id::text, cron_expr, timezone,
			COALESCE(holiday_country, ''), workdays_only, misfire_policy,
			next_run_at, last_run_at, enabled, created_at, updated_at
	`, wfID, cronExpr, tz, countryArg, in.WorkdaysOnly, misfire, nextRunPtr, enabled).Scan(
		&sched.ID, &sched.WorkflowID, &sched.CronExpr, &sched.Timezone,
		&sched.HolidayCountry, &sched.WorkdaysOnly, &sched.MisfirePolicy,
		&sched.NextRunAt, &sched.LastRunAt, &sched.Enabled, &sched.CreatedAt, &sched.UpdatedAt,
	)
	if err != nil {
		return WorkflowSchedule{}, fmt.Errorf("workflows: upsert schedule: %w", err)
	}
	return sched, nil
}

// ClaimDueSchedules transactionally claims up to `limit` due enabled schedules using
// PostgreSQL `FOR UPDATE SKIP LOCKED` (HA multi-node safe), advances each schedule's
// `next_run_at` & `last_run_at` before committing, and returns only schedules that should fire.
// Schedules with misfire_policy='skip' whose scheduled time is older than the 5-minute grace window
// are silently advanced without firing; 'fire_once' schedules fire once and advance to the next future slot.
func (s *Service) ClaimDueSchedules(ctx context.Context, now time.Time, limit int) ([]DueScheduleClaim, error) {
	if now.IsZero() {
		now = s.now()
	} else {
		now = now.UTC()
	}
	if limit <= 0 {
		limit = 20
	}
	if limit > 100 {
		limit = 100
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, fmt.Errorf("workflows: begin claim due schedules tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	rows, err := tx.Query(ctx, `
		SELECT
			sc.id::text, sc.workflow_id::text, w.org_id::text, w.space_id::text,
			sc.cron_expr, sc.timezone, COALESCE(sc.holiday_country, ''),
			sc.workdays_only, sc.misfire_policy, sc.next_run_at, sc.last_run_at,
			sc.enabled, sc.created_at, sc.updated_at
		FROM workflow_schedules sc
		JOIN workflows w ON w.id = sc.workflow_id
		WHERE sc.enabled = true
		  AND w.enabled = true
		  AND sc.next_run_at IS NOT NULL
		  AND sc.next_run_at <= $1
		ORDER BY sc.next_run_at ASC
		LIMIT $2
		FOR UPDATE OF sc SKIP LOCKED
	`, now, limit)
	if err != nil {
		return nil, fmt.Errorf("workflows: query due schedules: %w", err)
	}

	type lockedSchedule struct {
		sched   WorkflowSchedule
		orgID   string
		spaceID string
	}
	locked := make([]lockedSchedule, 0)
	for rows.Next() {
		var item lockedSchedule
		if err := rows.Scan(
			&item.sched.ID, &item.sched.WorkflowID, &item.orgID, &item.spaceID,
			&item.sched.CronExpr, &item.sched.Timezone, &item.sched.HolidayCountry,
			&item.sched.WorkdaysOnly, &item.sched.MisfirePolicy, &item.sched.NextRunAt, &item.sched.LastRunAt,
			&item.sched.Enabled, &item.sched.CreatedAt, &item.sched.UpdatedAt,
		); err != nil {
			rows.Close()
			return nil, fmt.Errorf("workflows: scan due schedule: %w", err)
		}
		locked = append(locked, item)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("workflows: iterate due schedules: %w", err)
	}

	const misfireGraceWindow = 5 * time.Minute
	claims := make([]DueScheduleClaim, 0, len(locked))
	for _, item := range locked {
		scheduledFor := now
		if item.sched.NextRunAt != nil {
			scheduledFor = item.sched.NextRunAt.UTC()
		}

		nextAt, err := s.NextScheduledRun(ctx, item.orgID, item.sched, now)
		if err != nil {
			// Invalid/unresolvable schedule: disable next_run_at so it does not spin forever.
			_, _ = tx.Exec(ctx, `
				UPDATE workflow_schedules
				SET next_run_at = NULL, updated_at = now()
				WHERE id = $1::uuid
			`, item.sched.ID)
			continue
		}

		misfireSkipped := item.sched.MisfirePolicy == MisfirePolicySkip && now.Sub(scheduledFor) > misfireGraceWindow
		if misfireSkipped {
			if _, err := tx.Exec(ctx, `
				UPDATE workflow_schedules
				SET next_run_at = $2, updated_at = now()
				WHERE id = $1::uuid
			`, item.sched.ID, nextAt); err != nil {
				return nil, fmt.Errorf("workflows: advance misfired schedule %s: %w", item.sched.ID, err)
			}
			continue
		}

		if _, err := tx.Exec(ctx, `
			UPDATE workflow_schedules
			SET last_run_at = $2,
			    next_run_at = $3,
			    updated_at = now()
			WHERE id = $1::uuid
		`, item.sched.ID, now, nextAt); err != nil {
			return nil, fmt.Errorf("workflows: claim schedule %s: %w", item.sched.ID, err)
		}

		item.sched.LastRunAt = &now
		item.sched.NextRunAt = &nextAt
		claims = append(claims, DueScheduleClaim{
			Schedule:     item.sched,
			WorkflowID:   item.sched.WorkflowID,
			OrgID:        item.orgID,
			SpaceID:      item.spaceID,
			ScheduledFor: scheduledFor,
			NextRunAt:    nextAt,
		})
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("workflows: commit claim due schedules tx: %w", err)
	}
	return claims, nil
}

// ProcessDueSchedules claims due schedules and triggers each workflow run with a deterministic
// schedule dedupe key. Returns the count of triggered runs and the first non-fatal trigger error if any.
func (s *Service) ProcessDueSchedules(ctx context.Context, now time.Time, limit int) (int, error) {
	claims, err := s.ClaimDueSchedules(ctx, now, limit)
	if err != nil {
		return 0, err
	}
	if len(claims) == 0 {
		return 0, nil
	}

	triggered := 0
	var firstErr error
	for _, c := range claims {
		evtPayload, _ := json.Marshal(map[string]any{
			"trigger_type":  TriggerSchedule,
			"schedule_id":   c.Schedule.ID,
			"cron_expr":     c.Schedule.CronExpr,
			"timezone":      c.Schedule.Timezone,
			"scheduled_for": c.ScheduledFor.UTC().Format(time.RFC3339),
			"next_run_at":   c.NextRunAt.UTC().Format(time.RFC3339),
		})
		dedupeKey := fmt.Sprintf("sched:%s:%d", c.WorkflowID, c.ScheduledFor.UTC().Unix())
		_, runErr := s.TriggerRun(ctx, c.WorkflowID, TriggerRunInput{
			Depth:        0,
			DedupeKey:    dedupeKey,
			TriggerEvent: evtPayload,
		})
		if runErr != nil {
			if errors.Is(runErr, ErrWorkflowDisabled) || errors.Is(runErr, ErrNotFound) {
				continue
			}
			if firstErr == nil {
				firstErr = runErr
			}
			continue
		}
		triggered++
	}
	return triggered, firstErr
}

// --- Execution State Machine, 3 Anti-Storm Guardrails, & 0-RAM Approval Gate ---

// TriggerRun initiates a workflow execution through the sequential state machine with all
// 3 anti-storm guardrails enforced:
//  1. Hard recursion cutoff: depth > 3 returns ErrMaxDepthExceeded.
//  2. Dedupe window: matching (workflow_id, dedupe_key) within window records status='deduped' without running steps.
//  3. Digest buffer: notify steps with digest_by_user=true coalesce into a single per-recipient summary card.
func (s *Service) TriggerRun(ctx context.Context, workflowID string, in TriggerRunInput) (WorkflowRunWithNodes, error) {
	if in.Depth < 0 {
		return WorkflowRunWithNodes{}, fmt.Errorf("%w: depth must be >= 0", ErrInvalidInput)
	}
	// Anti-storm guardrail #1: hard recursion depth ceiling (depth <= 3).
	if in.Depth > MaxDepth {
		return WorkflowRunWithNodes{}, fmt.Errorf("%w: depth=%d", ErrMaxDepthExceeded, in.Depth)
	}

	if in.DryRun {
		return s.DryRunWorkflow(ctx, workflowID, DryRunInput{TriggerEvent: in.TriggerEvent})
	}

	wf, err := s.GetWorkflow(ctx, workflowID)
	if err != nil {
		return WorkflowRunWithNodes{}, err
	}
	if !wf.Enabled && !in.Force {
		return WorkflowRunWithNodes{}, ErrWorkflowDisabled
	}

	triggerEvent, err := normalizeJSONObject("trigger_event", in.TriggerEvent)
	if err != nil {
		return WorkflowRunWithNodes{}, err
	}

	dedupeKey := strings.TrimSpace(in.DedupeKey)
	if dedupeKey == "" {
		dedupeKey = extractStringField(triggerEvent, "dedupe_key")
	}

	// Anti-storm guardrail #2: dedupe_window suppresses duplicate runs within the configured window.
	dedupeWindow := in.DedupeWindow
	if dedupeWindow <= 0 {
		dedupeWindow = parseDedupeWindow(wf.TriggerConfig)
	}
	if dedupeKey != "" && dedupeWindow > 0 {
		cutoff := s.now().Add(-dedupeWindow)
		var alreadyRan bool
		if err := s.pool.QueryRow(ctx, `
			SELECT EXISTS(
				SELECT 1 FROM workflow_runs
				WHERE workflow_id = $1::uuid
				  AND dedupe_key = $2
				  AND status <> 'deduped'
				  AND started_at >= $3
			)
		`, wf.ID, dedupeKey, cutoff).Scan(&alreadyRan); err != nil {
			return WorkflowRunWithNodes{}, fmt.Errorf("workflows: check dedupe window: %w", err)
		}
		if alreadyRan {
			dedupedRun, err := s.insertWorkflowRun(ctx, wf, RunStatusDeduped, in.Depth, dedupeKey, triggerEvent, true)
			if err != nil {
				return WorkflowRunWithNodes{}, err
			}
			return WorkflowRunWithNodes{
				WorkflowRun: dedupedRun,
				Nodes:       []WorkflowNodeRun{},
			}, nil
		}
	}

	run, err := s.insertWorkflowRun(ctx, wf, RunStatusRunning, in.Depth, dedupeKey, triggerEvent, false)
	if err != nil {
		return WorkflowRunWithNodes{}, err
	}

	s.publishRunEvent(ctx, "ext.workflows.run.started", wf, run)
	return s.executeFromStep(ctx, wf, run, 0, make(map[string]json.RawMessage))
}

// ResumeFromApproval wakes a 0-RAM suspended workflow run waiting on `approvalID`.
// If decision == "approved", execution resumes from current_step_index + 1;
// otherwise the gate node and workflow run transition to "failed".
func (s *Service) ResumeFromApproval(ctx context.Context, approvalID, decision string) (WorkflowRunWithNodes, error) {
	approvalID = strings.TrimSpace(approvalID)
	if approvalID == "" {
		return WorkflowRunWithNodes{}, fmt.Errorf("%w: approval_id is required", ErrInvalidInput)
	}
	decision = strings.ToLower(strings.TrimSpace(decision))
	switch decision {
	case DecisionApproved, DecisionRejected, DecisionExpired, DecisionCancelled:
	default:
		return WorkflowRunWithNodes{}, fmt.Errorf("%w: unsupported approval decision %q", ErrInvalidInput, decision)
	}

	// Atomically claim the waiting run in PostgreSQL so concurrent wakeups cannot double-execute.
	var run WorkflowRun
	var rawTrig, rawCtx []byte
	err := s.pool.QueryRow(ctx, `
		UPDATE workflow_runs
		SET status = 'running',
		    updated_at = now()
		WHERE waiting_approval_id = $1
		  AND status = 'waiting_approval'
		RETURNING
			id::text, workflow_id::text, org_id::text, space_id::text,
			status, depth, dedupe_key, current_step_index, waiting_approval_id,
			trigger_event, context_json, error, started_at, finished_at, updated_at
	`, approvalID).Scan(
		&run.ID, &run.WorkflowID, &run.OrgID, &run.SpaceID,
		&run.Status, &run.Depth, &run.DedupeKey, &run.CurrentStepIndex, &run.WaitingApprovalID,
		&rawTrig, &rawCtx, &run.Error, &run.StartedAt, &run.FinishedAt, &run.UpdatedAt,
	)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			var existingStatus string
			checkErr := s.pool.QueryRow(ctx, `
				SELECT status FROM workflow_runs WHERE waiting_approval_id = $1 ORDER BY started_at DESC LIMIT 1
			`, approvalID).Scan(&existingStatus)
			if errors.Is(checkErr, pgx.ErrNoRows) {
				return WorkflowRunWithNodes{}, ErrNotFound
			}
			if checkErr != nil {
				return WorkflowRunWithNodes{}, fmt.Errorf("workflows: inspect run after resume miss: %w", checkErr)
			}
			return WorkflowRunWithNodes{}, fmt.Errorf("%w: current status is %s", ErrRunNotWaiting, existingStatus)
		}
		return WorkflowRunWithNodes{}, fmt.Errorf("workflows: atomic claim waiting run: %w", err)
	}
	run.TriggerEvent = json.RawMessage(rawTrig)
	run.ContextJSON = json.RawMessage(rawCtx)

	var wf Workflow
	if s.getWorkflowHook != nil {
		wf, err = s.getWorkflowHook(ctx, run.WorkflowID)
	} else {
		wf, err = s.GetWorkflow(ctx, run.WorkflowID)
	}
	if err != nil {
		errMsg := fmt.Sprintf("resume failed: load workflow: %v", err)
		slog.Error("workflows: ResumeFromApproval failed to load workflow; marking run failed",
			"run_id", run.ID, "workflow_id", run.WorkflowID, "approval_id", approvalID, "error", err)
		s.markRunFailedBestEffort(ctx, run, nil, errMsg)
		return WorkflowRunWithNodes{}, fmt.Errorf("workflows: resume load workflow %s: %w", run.WorkflowID, err)
	}

	outputs := unmarshalOutputsMap(run.ContextJSON)
	gateOutput, _ := json.Marshal(map[string]any{
		"approval_id": approvalID,
		"decision":    decision,
		"resumed_at":  s.now().Format(time.RFC3339Nano),
	})

	if decision != DecisionApproved {
		errMsg := fmt.Sprintf("approval %s", decision)
		if err := s.persistRejectedGateTx(ctx, run.ID, run.CurrentStepIndex, gateOutput, errMsg); err != nil {
			slog.Error("workflows: ResumeFromApproval failed persisting rejected gate transition",
				"run_id", run.ID, "approval_id", approvalID, "error", err)
			s.markRunFailedBestEffort(ctx, run, &wf, fmt.Sprintf("resume failed: persist rejected gate: %v", err))
			return WorkflowRunWithNodes{}, err
		}

		run.Status = RunStatusFailed
		run.Error = errMsg
		s.publishRunEvent(ctx, "ext.workflows.run.failed", wf, run)
		return s.GetRunWithNodes(ctx, run.ID)
	}

	// Approved: atomically mark the gate node succeeded, persist gate output into step context,
	// clear waiting_approval_id, and continue sequentially from current_step_index + 1.
	if run.CurrentStepIndex >= 0 && run.CurrentStepIndex < len(wf.Steps) {
		outputs[stepOutputKey(wf.Steps[run.CurrentStepIndex], run.CurrentStepIndex)] = gateOutput
	}
	ctxBytes := marshalOutputsMap(outputs)
	if err := s.persistApprovedGateTx(ctx, run.ID, run.CurrentStepIndex, gateOutput, ctxBytes); err != nil {
		slog.Error("workflows: ResumeFromApproval failed persisting approved gate transition",
			"run_id", run.ID, "approval_id", approvalID, "error", err)
		s.markRunFailedBestEffort(ctx, run, &wf, fmt.Sprintf("resume failed: persist approved gate: %v", err))
		return WorkflowRunWithNodes{}, err
	}
	run.WaitingApprovalID = ""
	run.ContextJSON = ctxBytes

	return s.executeFromStep(ctx, wf, run, run.CurrentStepIndex+1, outputs)
}

func (s *Service) executeFromStep(
	ctx context.Context,
	wf Workflow,
	run WorkflowRun,
	startStep int,
	outputs map[string]json.RawMessage,
) (WorkflowRunWithNodes, error) {
	return s.executeFromStepEx(ctx, wf, run, startStep, outputs, false)
}

func (s *Service) executeFromStepEx(
	ctx context.Context,
	wf Workflow,
	run WorkflowRun,
	startStep int,
	outputs map[string]json.RawMessage,
	dryRun bool,
) (WorkflowRunWithNodes, error) {
	if outputs == nil {
		outputs = make(map[string]json.RawMessage)
	}

	for i := startStep; i < len(wf.Steps); i++ {
		step := wf.Steps[i]
		rawCfg, err := normalizeJSONObject("step.config", step.Config)
		if err != nil {
			return s.failRun(ctx, wf, run, i, "", err)
		}

		sc := StepContext{
			OrgID:                 wf.OrgID,
			SpaceID:               wf.SpaceID,
			SpaceSlug:             wf.SpaceSlug,
			WorkflowID:            wf.ID,
			WorkflowName:          wf.Name,
			RunID:                 run.ID,
			StepIndex:             i,
			StepID:                step.ID,
			StepName:              step.Name,
			RunAsServicePrincipal: wf.RunAsServicePrincipal,
			Depth:                 run.Depth,
			TriggerEvent:          run.TriggerEvent,
			PreviousOutputs:       cloneOutputsMap(outputs),
		}

		// Interpolate {{trigger.*}} and {{steps.<step_id>.*}} across step config before execution.
		stepCfg := InterpolateStepConfig(rawCfg, sc)

		if _, err := s.pool.Exec(ctx, `
			UPDATE workflow_runs
			SET current_step_index = $2, updated_at = now()
			WHERE id = $1::uuid
		`, run.ID, i); err != nil {
			s.markRunFailedBestEffort(ctx, run, &wf, fmt.Sprintf("update current_step_index: %v", err))
			return WorkflowRunWithNodes{}, fmt.Errorf("workflows: update current_step_index: %w", err)
		}
		run.CurrentStepIndex = i

		// Special case: 0-RAM HITL approval_gate suspension (never retried automatically).
		if step.Type == StepTypeApprovalGate && !dryRun {
			var nodeID string
			if err := s.pool.QueryRow(ctx, `
				INSERT INTO workflow_node_runs (run_id, step_index, step_type, status, input_json, output_json, attempt)
				VALUES ($1::uuid, $2, $3, 'running', $4::jsonb, '{}'::jsonb, 1)
				RETURNING id::text
			`, run.ID, i, step.Type, string(stepCfg)).Scan(&nodeID); err != nil {
				return WorkflowRunWithNodes{}, fmt.Errorf("workflows: insert node run step %d: %w", i, err)
			}

			req := buildApprovalCreateRequest(wf, run, i, step, stepCfg)
			stepCtx, stepCancel, stepDur := s.withStepTimeout(ctx)
			approvalID, out, execErr := s.executor.CreateApproval(stepCtx, sc, req)
			stepTimedOut := errors.Is(stepCtx.Err(), context.DeadlineExceeded) && ctx.Err() == nil
			stepCancel()
			if execErr != nil {
				if stepTimedOut {
					execErr = fmt.Errorf("step %d (%s) timed out after %s: %w", i, step.Type, stepDur, execErr)
				}
				return s.failRun(ctx, wf, run, i, nodeID, execErr)
			}
			if stepTimedOut {
				return s.failRun(ctx, wf, run, i, nodeID, fmt.Errorf("step %d (%s) timed out after %s: %w", i, step.Type, stepDur, context.DeadlineExceeded))
			}
			approvalID = strings.TrimSpace(approvalID)
			if approvalID == "" {
				return s.failRun(ctx, wf, run, i, nodeID, errors.New("approval executor returned empty approval_id"))
			}

			outNorm := normalizeApprovalGateOutput(approvalID, out)
			outputs[stepOutputKey(step, i)] = outNorm
			ctxBytes := marshalOutputsMap(outputs)

			if err := s.persistApprovalSuspensionTx(ctx, nodeID, run.ID, i, approvalID, outNorm, ctxBytes); err != nil {
				return WorkflowRunWithNodes{}, err
			}

			run.Status = RunStatusWaitingApproval
			run.WaitingApprovalID = approvalID
			run.ContextJSON = ctxBytes
			s.publishRunEvent(ctx, "ext.workflows.run.waiting_approval", wf, run)
			// Immediately exit state machine releasing all in-memory state (0 MB footprint while waiting).
			return s.GetRunWithNodes(ctx, run.ID)
		}

		// Special case: condition branching / skipping step.
		if step.Type == StepTypeCondition {
			var nodeID string
			if err := s.pool.QueryRow(ctx, `
				INSERT INTO workflow_node_runs (run_id, step_index, step_type, status, input_json, output_json, attempt)
				VALUES ($1::uuid, $2, $3, 'running', $4::jsonb, '{}'::jsonb, 1)
				RETURNING id::text
			`, run.ID, i, step.Type, string(stepCfg)).Scan(&nodeID); err != nil {
				return WorkflowRunWithNodes{}, fmt.Errorf("workflows: insert condition node run step %d: %w", i, err)
			}

			condRes, condErr := evaluateConditionStep(stepCfg)
			if condErr != nil {
				return s.failRun(ctx, wf, run, i, nodeID, condErr)
			}
			outputs[stepOutputKey(step, i)] = condRes.Output
			ctxBytes := marshalOutputsMap(outputs)

			if !condRes.Matched && condRes.OnFalse == "fail" {
				failMsg := condRes.FailMessage
				if failMsg == "" {
					failMsg = fmt.Sprintf("condition step %d evaluated to false", i)
				}
				return s.failRun(ctx, wf, run, i, nodeID, errors.New(failMsg))
			}

			if err := s.persistStepSucceededTx(ctx, nodeID, run.ID, condRes.Output, ctxBytes); err != nil {
				s.markRunFailedBestEffort(ctx, run, &wf, fmt.Sprintf("persist condition step transition: %v", err))
				return WorkflowRunWithNodes{}, err
			}

			if !condRes.Matched {
				switch condRes.OnFalse {
				case "stop":
					for skipIdx := i + 1; skipIdx < len(wf.Steps); skipIdx++ {
						s.recordSkippedNode(ctx, run.ID, skipIdx, wf.Steps[skipIdx], "condition evaluated to false (stop)")
					}
					i = len(wf.Steps) // exit loop cleanly and mark run succeeded
				case "skip_next":
					if i+1 < len(wf.Steps) {
						s.recordSkippedNode(ctx, run.ID, i+1, wf.Steps[i+1], "condition evaluated to false (skip_next)")
						i++ // loop increment advances past skipped step
					}
				case "jump":
					targetIdx := findStepIndexByID(wf.Steps, i+1, condRes.JumpToStepID)
					if targetIdx < 0 {
						for skipIdx := i + 1; skipIdx < len(wf.Steps); skipIdx++ {
							s.recordSkippedNode(ctx, run.ID, skipIdx, wf.Steps[skipIdx], "condition jump target not found; skipped remaining")
						}
						i = len(wf.Steps)
					} else {
						for skipIdx := i + 1; skipIdx < targetIdx; skipIdx++ {
							s.recordSkippedNode(ctx, run.ID, skipIdx, wf.Steps[skipIdx], fmt.Sprintf("condition jumped to %s", condRes.JumpToStepID))
						}
						i = targetIdx - 1 // loop increment lands on targetIdx
					}
				}
			}
			continue
		}

		// Standard executable step with bounded retry & backoff recording actual attempt count.
		maxRetries, baseBackoff := resolveStepRetryPolicy(step, stepCfg)
		var (
			nodeID  string
			stepOut json.RawMessage
			execErr error
		)
		for attempt := 1; attempt <= maxRetries+1; attempt++ {
			if err := s.pool.QueryRow(ctx, `
				INSERT INTO workflow_node_runs (run_id, step_index, step_type, status, input_json, output_json, attempt)
				VALUES ($1::uuid, $2, $3, 'running', $4::jsonb, '{}'::jsonb, $5)
				RETURNING id::text
			`, run.ID, i, step.Type, string(stepCfg), attempt).Scan(&nodeID); err != nil {
				return WorkflowRunWithNodes{}, fmt.Errorf("workflows: insert node run step %d attempt %d: %w", i, attempt, err)
			}

			if dryRun {
				stepOut, execErr = s.simulateStepDryRun(ctx, sc, step, stepCfg)
			} else {
				stepCtx, stepCancel, stepDur := s.withStepTimeout(ctx)
				switch step.Type {
				case StepTypeNotify:
					stepOut, execErr = s.executeNotifyStep(stepCtx, sc, stepCfg)
				case StepTypeHTTPWebhook:
					stepOut, execErr = s.executor.HTTPWebhook(stepCtx, sc, stepCfg)
				case StepTypeTableUpsert:
					stepOut, execErr = s.executor.TableUpsert(stepCtx, sc, stepCfg)
				case StepTypeAgentPrompt:
					stepOut, execErr = s.executor.AgentPrompt(stepCtx, sc, stepCfg)
				case StepTypeKBSearch:
					stepOut, execErr = s.executeKBSearchStep(stepCtx, sc, stepCfg)
				default:
					execErr = fmt.Errorf("unsupported step type %q", step.Type)
				}
				stepTimedOut := errors.Is(stepCtx.Err(), context.DeadlineExceeded) && ctx.Err() == nil
				stepCancel()
				if stepTimedOut {
					if execErr != nil {
						execErr = fmt.Errorf("step %d (%s) timed out after %s: %w", i, step.Type, stepDur, execErr)
					} else {
						execErr = fmt.Errorf("step %d (%s) timed out after %s: %w", i, step.Type, stepDur, context.DeadlineExceeded)
					}
				}
			}

			if execErr == nil {
				break
			}

			if attempt <= maxRetries {
				_, _ = s.pool.Exec(ctx, `
					UPDATE workflow_node_runs
					SET status = 'failed', error = $2, finished_at = now()
					WHERE id = $1::uuid
				`, nodeID, execErr.Error())

				delay := boundedRetryDelay(baseBackoff, attempt)
				timer := time.NewTimer(delay)
				select {
				case <-ctx.Done():
					timer.Stop()
					return s.failRun(ctx, wf, run, i, "", ctx.Err())
				case <-timer.C:
				}
				continue
			}

			return s.failRun(ctx, wf, run, i, nodeID, execErr)
		}

		stepOutNorm, err := normalizeJSONObject("step_output", stepOut)
		if err != nil {
			stepOutNorm = json.RawMessage(`{}`)
		}
		outputs[stepOutputKey(step, i)] = stepOutNorm
		ctxBytes := marshalOutputsMap(outputs)

		if err := s.persistStepSucceededTx(ctx, nodeID, run.ID, stepOutNorm, ctxBytes); err != nil {
			s.markRunFailedBestEffort(ctx, run, &wf, fmt.Sprintf("persist step transition: %v", err))
			return WorkflowRunWithNodes{}, err
		}
	}

	// All steps succeeded.
	ctxBytes := marshalOutputsMap(outputs)
	if _, err := s.pool.Exec(ctx, `
		UPDATE workflow_runs
		SET status = 'succeeded',
		    current_step_index = $2,
		    waiting_approval_id = '',
		    context_json = $3::jsonb,
		    finished_at = now(),
		    updated_at = now()
		WHERE id = $1::uuid
	`, run.ID, len(wf.Steps), string(ctxBytes)); err != nil {
		s.markRunFailedBestEffort(ctx, run, &wf, fmt.Sprintf("mark run succeeded: %v", err))
		return WorkflowRunWithNodes{}, fmt.Errorf("workflows: mark run succeeded: %w", err)
	}

	run.Status = RunStatusSucceeded
	run.CurrentStepIndex = len(wf.Steps)
	s.publishRunEvent(ctx, "ext.workflows.run.completed", wf, run)
	return s.GetRunWithNodes(ctx, run.ID)
}

func (s *Service) recordSkippedNode(ctx context.Context, runID string, stepIndex int, step WorkflowStep, reason string) {
	out, _ := json.Marshal(map[string]any{
		"skipped": true,
		"reason":  reason,
	})
	_, _ = s.pool.Exec(ctx, `
		INSERT INTO workflow_node_runs (run_id, step_index, step_type, status, input_json, output_json, attempt, finished_at)
		VALUES ($1::uuid, $2, $3, 'skipped', '{}'::jsonb, $4::jsonb, 1, now())
	`, runID, stepIndex, step.Type, string(out))
}

func findStepIndexByID(steps []WorkflowStep, fromIndex int, targetID string) int {
	targetID = strings.TrimSpace(targetID)
	if targetID == "" {
		return -1
	}
	for idx := fromIndex; idx < len(steps); idx++ {
		if strings.TrimSpace(steps[idx].ID) == targetID {
			return idx
		}
	}
	return -1
}

func resolveStepRetryPolicy(step WorkflowStep, stepCfg json.RawMessage) (int, time.Duration) {
	maxRetries := step.MaxRetries
	backoffMS := step.RetryBackoffMS

	if (maxRetries <= 0 || backoffMS <= 0) && len(stepCfg) > 0 {
		var cfg struct {
			MaxRetries     int `json:"max_retries"`
			RetryBackoffMS int `json:"retry_backoff_ms"`
		}
		if json.Unmarshal(stepCfg, &cfg) == nil {
			if maxRetries <= 0 && cfg.MaxRetries > 0 {
				maxRetries = cfg.MaxRetries
			}
			if backoffMS <= 0 && cfg.RetryBackoffMS > 0 {
				backoffMS = cfg.RetryBackoffMS
			}
		}
	}

	if maxRetries < 0 {
		maxRetries = 0
	}
	if maxRetries > 5 {
		maxRetries = 5
	}
	if backoffMS <= 0 {
		backoffMS = 100
	}
	if backoffMS > 5000 {
		backoffMS = 5000
	}
	return maxRetries, time.Duration(backoffMS) * time.Millisecond
}

func boundedRetryDelay(base time.Duration, attempt int) time.Duration {
	if base <= 0 {
		base = 100 * time.Millisecond
	}
	delay := base
	for i := 1; i < attempt; i++ {
		delay *= 2
		if delay >= 5*time.Second {
			return 5 * time.Second
		}
	}
	if delay > 5*time.Second {
		return 5 * time.Second
	}
	return delay
}

func (s *Service) executeKBSearchStep(ctx context.Context, sc StepContext, config json.RawMessage) (json.RawMessage, error) {
	if kbExec, ok := s.executor.(KBSearchExecutor); ok {
		out, err := kbExec.KBSearch(ctx, sc, config)
		if err != nil {
			return nil, err
		}
		if len(out) > 0 {
			return out, nil
		}
	}

	var cfg struct {
		Query string `json:"query"`
		TopK  int    `json:"top_k"`
	}
	if len(config) > 0 {
		if err := json.Unmarshal(config, &cfg); err != nil {
			return nil, fmt.Errorf("workflows kb_search: invalid config: %w", err)
		}
	}
	query := strings.TrimSpace(cfg.Query)
	if query == "" {
		return nil, fmt.Errorf("workflows kb_search: query is required")
	}
	topK := cfg.TopK
	if topK <= 0 {
		topK = 5
	}
	if topK > 20 {
		topK = 20
	}

	parts := db.SplitSearchQuery(query)
	if parts.IsEmpty() {
		out, _ := json.Marshal(map[string]any{
			"query": query,
			"count": 0,
			"hits":  []any{},
			"mode":  "fts_fallback",
		})
		return out, nil
	}

	ci := s.resolveChunkIndex()
	if ci == nil {
		out, _ := json.Marshal(map[string]any{
			"query":    query,
			"count":    0,
			"hits":     []any{},
			"snippets": "",
			"mode":     "rag_disabled",
		})
		return out, nil
	}

	rawHits, err := ci.Search(ctx, contracts.ChunkSearchQuery{
		AllowedSpaceIDs: []string{sc.SpaceID},
		Query:           query,
		TopK:            topK,
	})
	if err != nil {
		return nil, fmt.Errorf("workflows kb_search: %w", err)
	}

	hits := make([]map[string]any, 0, len(rawHits))
	var snippets []string
	for _, h := range rawHits {
		snippet := strings.TrimSpace(h.Content)
		if len(snippet) > 320 {
			snippet = snippet[:320] + "..."
		}
		hits = append(hits, map[string]any{
			"id":              h.ID,
			"source_provider": h.SourceProvider,
			"source_kind":     h.SourceKind,
			"source_uri":      h.SourceURI,
			"heading_path":    h.HeadingPath,
			"snippet":         snippet,
			"score":           h.Score,
		})
		snippets = append(snippets, fmt.Sprintf("[%s] %s", h.SourceURI, snippet))
	}

	out, _ := json.Marshal(map[string]any{
		"query":   query,
		"count":   len(hits),
		"hits":    hits,
		"summary": strings.Join(snippets, "\n"),
		"mode":    "fts_fallback",
	})
	return out, nil
}

func (s *Service) executeNotifyStep(ctx context.Context, sc StepContext, config json.RawMessage) (json.RawMessage, error) {
	var cfg struct {
		DigestByUser        bool           `json:"digest_by_user"`
		DigestWindowSeconds int            `json:"digest_window_seconds"`
		DigestWindow        string         `json:"digest_window"`
		Recipient           string         `json:"recipient"`
		UserID              string         `json:"user_id"`
		Title               string         `json:"title"`
		Message             string         `json:"message"`
		Body                string         `json:"body"`
		Metadata            map[string]any `json:"metadata"`
	}
	_ = json.Unmarshal(config, &cfg)

	// Anti-storm guardrail #3: digest_by_user coalesces multiple alerts to the same recipient.
	if cfg.DigestByUser && s.digest != nil {
		recipient := strings.TrimSpace(cfg.Recipient)
		if recipient == "" {
			recipient = strings.TrimSpace(cfg.UserID)
		}
		if recipient == "" {
			recipient = "default"
		}
		window := time.Duration(cfg.DigestWindowSeconds) * time.Second
		if window <= 0 && strings.TrimSpace(cfg.DigestWindow) != "" {
			if d, err := time.ParseDuration(strings.TrimSpace(cfg.DigestWindow)); err == nil && d > 0 {
				window = d
			}
		}
		title := strings.TrimSpace(cfg.Title)
		if title == "" {
			title = sc.WorkflowName
		}
		body := strings.TrimSpace(cfg.Body)
		if body == "" {
			body = strings.TrimSpace(cfg.Message)
		}
		count := s.digest.Add(DigestItem{
			WorkflowID:   sc.WorkflowID,
			WorkflowName: sc.WorkflowName,
			RunID:        sc.RunID,
			Recipient:    recipient,
			Title:        title,
			Body:         body,
			Metadata:     cfg.Metadata,
			QueuedAt:     s.now(),
		}, window)

		out, _ := json.Marshal(map[string]any{
			"buffered":       true,
			"digest_by_user": true,
			"recipient":      recipient,
			"pending_count":  count,
		})
		return out, nil
	}

	return s.executor.Notify(ctx, sc, config)
}

func (s *Service) persistStepSucceededTx(
	ctx context.Context,
	nodeID, runID string,
	nodeOut, ctxBytes json.RawMessage,
) error {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return fmt.Errorf("workflows: begin step advance tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	if _, err := tx.Exec(ctx, `
		UPDATE workflow_node_runs
		SET status = 'succeeded',
		    output_json = $2::jsonb,
		    finished_at = now()
		WHERE id = $1::uuid
	`, nodeID, string(nodeOut)); err != nil {
		return fmt.Errorf("workflows: mark node succeeded: %w", err)
	}

	if _, err := tx.Exec(ctx, `
		UPDATE workflow_runs
		SET context_json = $2::jsonb, updated_at = now()
		WHERE id = $1::uuid
	`, runID, string(ctxBytes)); err != nil {
		return fmt.Errorf("workflows: persist step context: %w", err)
	}

	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("workflows: commit step advance tx: %w", err)
	}
	return nil
}

func (s *Service) persistApprovalSuspensionTx(
	ctx context.Context,
	nodeID, runID string,
	stepIndex int,
	approvalID string,
	outNorm, ctxBytes json.RawMessage,
) error {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return fmt.Errorf("workflows: begin approval suspension tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	if _, err := tx.Exec(ctx, `
		UPDATE workflow_node_runs
		SET status = 'waiting_approval',
		    output_json = $2::jsonb
		WHERE id = $1::uuid
	`, nodeID, string(outNorm)); err != nil {
		return fmt.Errorf("workflows: mark node waiting_approval: %w", err)
	}

	if _, err := tx.Exec(ctx, `
		UPDATE workflow_runs
		SET status = 'waiting_approval',
		    current_step_index = $2,
		    waiting_approval_id = $3,
		    context_json = $4::jsonb,
		    updated_at = now()
		WHERE id = $1::uuid
	`, runID, stepIndex, approvalID, string(ctxBytes)); err != nil {
		return fmt.Errorf("workflows: mark run waiting_approval: %w", err)
	}

	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("workflows: commit approval suspension tx: %w", err)
	}
	return nil
}

func (s *Service) persistRejectedGateTx(
	ctx context.Context,
	runID string,
	stepIndex int,
	gateOutput json.RawMessage,
	errMsg string,
) error {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return fmt.Errorf("workflows: begin rejected gate tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	if _, err := tx.Exec(ctx, `
		UPDATE workflow_node_runs
		SET status = 'failed',
		    output_json = $3::jsonb,
		    error = $4,
		    finished_at = now()
		WHERE run_id = $1::uuid AND step_index = $2 AND status = 'waiting_approval'
	`, runID, stepIndex, string(gateOutput), errMsg); err != nil {
		return fmt.Errorf("workflows: update rejected gate node: %w", err)
	}

	if _, err := tx.Exec(ctx, `
		UPDATE workflow_runs
		SET status = 'failed',
		    waiting_approval_id = '',
		    error = $2,
		    finished_at = now(),
		    updated_at = now()
		WHERE id = $1::uuid
	`, runID, errMsg); err != nil {
		return fmt.Errorf("workflows: mark rejected run failed: %w", err)
	}

	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("workflows: commit rejected gate tx: %w", err)
	}
	return nil
}

func (s *Service) persistApprovedGateTx(
	ctx context.Context,
	runID string,
	stepIndex int,
	gateOutput, ctxBytes json.RawMessage,
) error {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return fmt.Errorf("workflows: begin approved gate tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	if _, err := tx.Exec(ctx, `
		UPDATE workflow_node_runs
		SET status = 'succeeded',
		    output_json = $3::jsonb,
		    finished_at = now()
		WHERE run_id = $1::uuid AND step_index = $2 AND status = 'waiting_approval'
	`, runID, stepIndex, string(gateOutput)); err != nil {
		return fmt.Errorf("workflows: update approved gate node: %w", err)
	}

	if _, err := tx.Exec(ctx, `
		UPDATE workflow_runs
		SET waiting_approval_id = '',
		    context_json = $2::jsonb,
		    updated_at = now()
		WHERE id = $1::uuid
	`, runID, string(ctxBytes)); err != nil {
		return fmt.Errorf("workflows: update resumed run context: %w", err)
	}

	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("workflows: commit approved gate tx: %w", err)
	}
	return nil
}

func (s *Service) failRun(
	ctx context.Context,
	wf Workflow,
	run WorkflowRun,
	stepIndex int,
	nodeID string,
	execErr error,
) (WorkflowRunWithNodes, error) {
	errMsg := execErr.Error()
	persistCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
	defer cancel()

	tx, err := s.pool.BeginTx(persistCtx, pgx.TxOptions{})
	if err != nil {
		slog.Error("workflows: failRun begin tx failed", "run_id", run.ID, "error", err)
	} else {
		defer func() { _ = tx.Rollback(persistCtx) }()
		txOK := true
		if nodeID != "" {
			if _, err := tx.Exec(persistCtx, `
				UPDATE workflow_node_runs
				SET status = 'failed', error = $2, finished_at = now()
				WHERE id = $1::uuid
			`, nodeID, errMsg); err != nil {
				txOK = false
				slog.Warn("workflows: failRun update node status failed", "run_id", run.ID, "node_id", nodeID, "error", err)
			}
		}
		if txOK {
			if _, err := tx.Exec(persistCtx, `
				UPDATE workflow_runs
				SET status = 'failed',
				    current_step_index = $2,
				    waiting_approval_id = '',
				    error = $3,
				    finished_at = now(),
				    updated_at = now()
				WHERE id = $1::uuid
			`, run.ID, stepIndex, errMsg); err != nil {
				txOK = false
				slog.Error("workflows: failRun update run status failed", "run_id", run.ID, "error", err)
			}
		}
		if txOK {
			if err := tx.Commit(persistCtx); err != nil {
				slog.Error("workflows: failRun commit tx failed", "run_id", run.ID, "error", err)
			}
		}
	}

	run.Status = RunStatusFailed
	run.Error = errMsg
	s.publishRunEvent(persistCtx, "ext.workflows.run.failed", wf, run)
	return s.GetRunWithNodes(persistCtx, run.ID)
}

// markRunFailedBestEffort guarantees a claimed run transitions to `failed` with a structured error
// even when the caller's context was canceled or an intermediate DB/metadata lookup failed.
func (s *Service) markRunFailedBestEffort(ctx context.Context, run WorkflowRun, wf *Workflow, errMsg string) {
	if s == nil || strings.TrimSpace(run.ID) == "" {
		return
	}
	baseCtx := context.Background()
	if ctx != nil {
		baseCtx = context.WithoutCancel(ctx)
	}
	persistCtx, cancel := context.WithTimeout(baseCtx, 10*time.Second)
	defer cancel()

	tx, err := s.pool.BeginTx(persistCtx, pgx.TxOptions{})
	if err != nil {
		slog.Error("workflows: markRunFailedBestEffort begin tx failed", "run_id", run.ID, "error", err)
		return
	}
	defer func() { _ = tx.Rollback(persistCtx) }()

	if _, err := tx.Exec(persistCtx, `
		UPDATE workflow_node_runs
		SET status = 'failed',
		    error = $3,
		    finished_at = now()
		WHERE run_id = $1::uuid AND step_index = $2 AND status IN ('running', 'waiting_approval')
	`, run.ID, run.CurrentStepIndex, errMsg); err != nil {
		slog.Warn("workflows: markRunFailedBestEffort update node failed", "run_id", run.ID, "error", err)
		return
	}

	if _, err := tx.Exec(persistCtx, `
		UPDATE workflow_runs
		SET status = 'failed',
		    waiting_approval_id = '',
		    error = $2,
		    finished_at = now(),
		    updated_at = now()
		WHERE id = $1::uuid
	`, run.ID, errMsg); err != nil {
		slog.Error("workflows: markRunFailedBestEffort update run failed", "run_id", run.ID, "error", err)
		return
	}

	if err := tx.Commit(persistCtx); err != nil {
		slog.Error("workflows: markRunFailedBestEffort commit tx failed", "run_id", run.ID, "error", err)
		return
	}

	run.Status = RunStatusFailed
	run.WaitingApprovalID = ""
	run.Error = errMsg
	evtWf := Workflow{
		ID:      run.WorkflowID,
		OrgID:   run.OrgID,
		SpaceID: run.SpaceID,
	}
	if wf != nil {
		evtWf = *wf
	}
	s.publishRunEvent(persistCtx, "ext.workflows.run.failed", evtWf, run)
}

// --- Run Queries ---

// ListRuns lists execution runs for a workflow ordered newest first.
// Empty results always return a non-nil []WorkflowRun{}.
func (s *Service) ListRuns(ctx context.Context, workflowID string, limit int) ([]WorkflowRun, error) {
	workflowID = strings.TrimSpace(workflowID)
	if _, err := uuid.Parse(workflowID); err != nil {
		return nil, fmt.Errorf("%w: invalid workflow_id %q", ErrInvalidInput, workflowID)
	}
	if limit <= 0 {
		limit = defaultRunListLimit
	}
	if limit > maxRunListLimit {
		limit = maxRunListLimit
	}

	rows, err := s.pool.Query(ctx, `
		SELECT
			id::text, workflow_id::text, org_id::text, space_id::text,
			status, depth, dedupe_key, current_step_index, waiting_approval_id,
			COALESCE(is_dry_run, false), COALESCE(parent_run_id::text, ''),
			trigger_event, context_json, error, started_at, finished_at, updated_at
		FROM workflow_runs
		WHERE workflow_id = $1::uuid
		ORDER BY started_at DESC
		LIMIT $2
	`, workflowID, limit)
	if err != nil {
		return nil, fmt.Errorf("workflows: list runs: %w", err)
	}
	defer rows.Close()

	runs := make([]WorkflowRun, 0)
	for rows.Next() {
		var r WorkflowRun
		var rawTrig, rawCtx []byte
		if err := rows.Scan(
			&r.ID, &r.WorkflowID, &r.OrgID, &r.SpaceID,
			&r.Status, &r.Depth, &r.DedupeKey, &r.CurrentStepIndex, &r.WaitingApprovalID,
			&r.IsDryRun, &r.ParentRunID,
			&rawTrig, &rawCtx, &r.Error, &r.StartedAt, &r.FinishedAt, &r.UpdatedAt,
		); err != nil {
			return nil, fmt.Errorf("workflows: scan run: %w", err)
		}
		r.TriggerEvent = json.RawMessage(rawTrig)
		r.ContextJSON = json.RawMessage(rawCtx)
		runs = append(runs, r)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("workflows: iterate runs: %w", err)
	}
	return runs, nil
}

// GetRunWithNodesForOrg returns a single workflow run with its ordered node runs,
// enforcing strict organization ownership (returning ErrNotFound on org mismatch).
func (s *Service) GetRunWithNodesForOrg(ctx context.Context, orgID, runID string) (WorkflowRunWithNodes, error) {
	orgID = strings.TrimSpace(orgID)
	if _, err := uuid.Parse(orgID); err != nil {
		return WorkflowRunWithNodes{}, fmt.Errorf("%w: invalid org_id %q", ErrInvalidInput, orgID)
	}
	res, err := s.GetRunWithNodes(ctx, runID)
	if err != nil {
		return WorkflowRunWithNodes{}, err
	}
	if res.OrgID != orgID {
		return WorkflowRunWithNodes{}, ErrNotFound
	}
	return res, nil
}

// GetRunWithNodes returns a single workflow run together with all ordered step node runs.
// Empty node lists always return a non-nil []WorkflowNodeRun{}.
func (s *Service) GetRunWithNodes(ctx context.Context, runID string) (WorkflowRunWithNodes, error) {
	runID = strings.TrimSpace(runID)
	if _, err := uuid.Parse(runID); err != nil {
		return WorkflowRunWithNodes{}, fmt.Errorf("%w: invalid run_id %q", ErrInvalidInput, runID)
	}

	var out WorkflowRunWithNodes
	var rawTrig, rawCtx []byte
	err := s.pool.QueryRow(ctx, `
		SELECT
			id::text, workflow_id::text, org_id::text, space_id::text,
			status, depth, dedupe_key, current_step_index, waiting_approval_id,
			COALESCE(is_dry_run, false), COALESCE(parent_run_id::text, ''),
			trigger_event, context_json, error, started_at, finished_at, updated_at
		FROM workflow_runs
		WHERE id = $1::uuid
	`, runID).Scan(
		&out.ID, &out.WorkflowID, &out.OrgID, &out.SpaceID,
		&out.Status, &out.Depth, &out.DedupeKey, &out.CurrentStepIndex, &out.WaitingApprovalID,
		&out.IsDryRun, &out.ParentRunID,
		&rawTrig, &rawCtx, &out.Error, &out.StartedAt, &out.FinishedAt, &out.UpdatedAt,
	)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return WorkflowRunWithNodes{}, ErrNotFound
		}
		return WorkflowRunWithNodes{}, fmt.Errorf("workflows: get run: %w", err)
	}
	out.TriggerEvent = json.RawMessage(rawTrig)
	out.ContextJSON = json.RawMessage(rawCtx)

	rows, err := s.pool.Query(ctx, `
		SELECT
			id::text, run_id::text, step_index, step_type, status,
			input_json, output_json, attempt, error, started_at, finished_at
		FROM workflow_node_runs
		WHERE run_id = $1::uuid
		ORDER BY step_index ASC, attempt ASC
	`, runID)
	if err != nil {
		return WorkflowRunWithNodes{}, fmt.Errorf("workflows: list node runs: %w", err)
	}
	defer rows.Close()

	nodes := make([]WorkflowNodeRun, 0)
	for rows.Next() {
		var n WorkflowNodeRun
		var rawIn, rawOut []byte
		if err := rows.Scan(
			&n.ID, &n.RunID, &n.StepIndex, &n.StepType, &n.Status,
			&rawIn, &rawOut, &n.Attempt, &n.Error, &n.StartedAt, &n.FinishedAt,
		); err != nil {
			return WorkflowRunWithNodes{}, fmt.Errorf("workflows: scan node run: %w", err)
		}
		n.InputJSON = json.RawMessage(rawIn)
		n.OutputJSON = json.RawMessage(rawOut)
		nodes = append(nodes, n)
	}
	if err := rows.Err(); err != nil {
		return WorkflowRunWithNodes{}, fmt.Errorf("workflows: iterate node runs: %w", err)
	}
	out.Nodes = nodes
	return out, nil
}

// HandleDomainEvent processes subscribed CloudEvents v1.0 domain events:
//   - approval.decided -> wakes any workflow run suspended at an approval_gate
//   - vfs.file.upserted / base.record.upserted -> triggers matching event-driven workflows
func (s *Service) HandleDomainEvent(ctx context.Context, evt *extsdk.DomainEvent) error {
	if s == nil || evt == nil {
		return nil
	}

	switch evt.Type {
	case extsdk.EventApprovalDecided:
		var payload struct {
			ApprovalID string `json:"approval_id"`
			Status     string `json:"status"`
			Decision   string `json:"decision"`
		}
		if len(evt.Data) > 0 {
			_ = json.Unmarshal(evt.Data, &payload)
		}
		approvalID := strings.TrimSpace(payload.ApprovalID)
		decision := strings.TrimSpace(payload.Decision)
		if decision == "" {
			decision = strings.TrimSpace(payload.Status)
		}
		if approvalID == "" || decision == "" {
			return nil
		}
		_, err := s.ResumeFromApproval(ctx, approvalID, decision)
		if errors.Is(err, ErrNotFound) || errors.Is(err, ErrRunNotWaiting) {
			// Approval does not belong to a suspended workflow_gate; safely ignore.
			return nil
		}
		return err

	case extsdk.EventVFSFileUpserted, extsdk.EventBaseRecordUpserted,
		extsdk.EventKBSourceIndexed, extsdk.EventAgentRunFinished,
		"ext.meetings.ingested", "ext.meetings.enhanced", "ext.meetings.action_item.updated":
		if strings.TrimSpace(evt.SpaceID) == "" {
			return nil
		}
		wfs, err := s.ListWorkflows(ctx, ListWorkflowsFilter{
			SpaceID:     evt.SpaceID,
			TriggerType: TriggerEvent,
			EnabledOnly: true,
		})
		if err != nil {
			return err
		}

		eventDepth := extractIntField(evt.Data, "depth") + 1
		dedupeKey := extractStringField(evt.Data, "dedupe_key")
		if dedupeKey == "" && evt.ID != "" {
			dedupeKey = evt.ID
		}

		for _, wf := range wfs {
			expectedType := extractStringField(wf.TriggerConfig, "event_type")
			if expectedType != "" && !extsdk.MatchEventPattern(expectedType, evt.Type) {
				continue
			}
			if !matchTriggerFilters(wf.TriggerConfig, evt.Data) {
				continue
			}
			_, err := s.TriggerRun(ctx, wf.ID, TriggerRunInput{
				Depth:        eventDepth,
				DedupeKey:    dedupeKey,
				TriggerEvent: evt.Data,
			})
			if errors.Is(err, ErrMaxDepthExceeded) || errors.Is(err, ErrWorkflowDisabled) {
				continue
			}
			if err != nil {
				return err
			}
		}
		return nil
	}

	return nil
}

// --- Internal helpers ---

func (s *Service) insertWorkflowRun(
	ctx context.Context,
	wf Workflow,
	status string,
	depth int,
	dedupeKey string,
	triggerEvent json.RawMessage,
	finished bool,
) (WorkflowRun, error) {
	return s.insertWorkflowRunEx(ctx, wf, status, depth, dedupeKey, triggerEvent, finished, false, "")
}

func (s *Service) insertWorkflowRunEx(
	ctx context.Context,
	wf Workflow,
	status string,
	depth int,
	dedupeKey string,
	triggerEvent json.RawMessage,
	finished bool,
	isDryRun bool,
	parentRunID string,
) (WorkflowRun, error) {
	var finishedAt *time.Time
	if finished {
		now := s.now()
		finishedAt = &now
	}
	var parentArg any
	if strings.TrimSpace(parentRunID) != "" {
		parentArg = strings.TrimSpace(parentRunID)
	}
	var run WorkflowRun
	var rawTrig, rawCtx []byte
	err := s.pool.QueryRow(ctx, `
		INSERT INTO workflow_runs (
			workflow_id, org_id, space_id, status, depth,
			dedupe_key, current_step_index, waiting_approval_id,
			is_dry_run, parent_run_id,
			trigger_event, context_json, error, finished_at
		) VALUES (
			$1::uuid, $2::uuid, $3::uuid, $4, $5,
			$6, 0, '',
			$7, $8::uuid,
			$9::jsonb, '{}'::jsonb, '', $10
		)
		RETURNING
			id::text, workflow_id::text, org_id::text, space_id::text,
			status, depth, dedupe_key, current_step_index, waiting_approval_id,
			COALESCE(is_dry_run, false), COALESCE(parent_run_id::text, ''),
			trigger_event, context_json, error, started_at, finished_at, updated_at
	`, wf.ID, wf.OrgID, wf.SpaceID, status, depth, dedupeKey, isDryRun, parentArg, string(triggerEvent), finishedAt).Scan(
		&run.ID, &run.WorkflowID, &run.OrgID, &run.SpaceID,
		&run.Status, &run.Depth, &run.DedupeKey, &run.CurrentStepIndex, &run.WaitingApprovalID,
		&run.IsDryRun, &run.ParentRunID,
		&rawTrig, &rawCtx, &run.Error, &run.StartedAt, &run.FinishedAt, &run.UpdatedAt,
	)
	if err != nil {
		return WorkflowRun{}, fmt.Errorf("workflows: insert workflow run: %w", err)
	}
	run.TriggerEvent = json.RawMessage(rawTrig)
	run.ContextJSON = json.RawMessage(rawCtx)
	return run, nil
}

func (s *Service) resolveOrgAndSpace(ctx context.Context, orgID, spaceID, spaceSlug string) (string, string, string, error) {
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
		err := s.pool.QueryRow(ctx, `SELECT org_id::text, slug FROM spaces WHERE id = $1::uuid`, spaceID).Scan(&dbOrgID, &dbSlug)
		if err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return "", "", "", fmt.Errorf("%w: space %q", ErrNotFound, spaceID)
			}
			return "", "", "", fmt.Errorf("workflows: lookup space by id: %w", err)
		}
		if orgID != "" && orgID != dbOrgID {
			return "", "", "", fmt.Errorf("%w: space %q does not belong to org %q", ErrInvalidInput, spaceID, orgID)
		}
		return dbOrgID, spaceID, dbSlug, nil
	}

	if spaceSlug != "" {
		var dbID, dbOrgID string
		var err error
		if orgID != "" {
			err = s.pool.QueryRow(ctx, `SELECT id::text, org_id::text FROM spaces WHERE org_id = $1::uuid AND slug = $2 LIMIT 1`, orgID, spaceSlug).Scan(&dbID, &dbOrgID)
		} else {
			err = s.pool.QueryRow(ctx, `SELECT id::text, org_id::text FROM spaces WHERE slug = $1 ORDER BY created_at ASC LIMIT 1`, spaceSlug).Scan(&dbID, &dbOrgID)
		}
		if err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return "", "", "", fmt.Errorf("%w: space %q", ErrNotFound, spaceSlug)
			}
			return "", "", "", fmt.Errorf("workflows: lookup space by slug: %w", err)
		}
		return dbOrgID, dbID, spaceSlug, nil
	}

	return "", "", "", fmt.Errorf("%w: space_id or space_slug is required", ErrInvalidInput)
}

func (s *Service) publishRunEvent(ctx context.Context, eventType string, wf Workflow, run WorkflowRun) {
	if s == nil || s.bus == nil {
		return
	}
	payload, err := json.Marshal(map[string]any{
		"workflow_id":         wf.ID,
		"run_id":              run.ID,
		"space_id":            wf.SpaceID,
		"status":              run.Status,
		"current_step_index":  run.CurrentStepIndex,
		"waiting_approval_id": run.WaitingApprovalID,
		"depth":               run.Depth,
		"error":               run.Error,
	})
	if err != nil {
		return
	}
	subjectURI := ""
	if wf.SpaceSlug != "" {
		subjectURI = fmt.Sprintf("fdb://%s/ext:workflows/run/%s", wf.SpaceSlug, run.ID)
	}
	_ = s.bus.Publish(ctx, drivers.Event{
		SpecVersion: drivers.CloudEventsSpecVersion,
		Type:        eventType,
		Source:      eventSourceWorkflows,
		OrgID:       wf.OrgID,
		SpaceID:     wf.SpaceID,
		SubjectURI:  subjectURI,
		Time:        s.now(),
		Data:        payload,
	})
}

type rowScanner interface {
	Scan(dest ...any) error
}

func scanWorkflowRow(row rowScanner) (Workflow, error) {
	var (
		wf          Workflow
		rawTrig     []byte
		rawSteps    []byte
		schedID     string
		schedCron   string
		schedTZ     string
		schedCC     string
		schedWD     bool
		schedMis    string
		schedNext   *time.Time
		schedLast   *time.Time
		schedEn     bool
		schedCrAt   *time.Time
		schedUpAt   *time.Time
		lrID        string
		lrStatus    string
		lrStepIdx   int
		lrWaitApvID string
		lrErr       string
		lrStartAt   *time.Time
		lrFinishAt  *time.Time
		lrUpdAt     *time.Time
	)
	if err := row.Scan(
		&wf.ID, &wf.OrgID, &wf.SpaceID, &wf.SpaceSlug,
		&wf.Name, &wf.Description, &wf.RunAsServicePrincipal,
		&wf.TriggerType, &rawTrig, &rawSteps, &wf.Enabled, &wf.Version,
		&wf.WebhookToken, &wf.HasWebhookSecret,
		&wf.CreatedAt, &wf.UpdatedAt,
		&schedID, &schedCron, &schedTZ,
		&schedCC, &schedWD,
		&schedMis, &schedNext, &schedLast,
		&schedEn, &schedCrAt, &schedUpAt,
		&lrID, &lrStatus, &lrStepIdx,
		&lrWaitApvID, &lrErr,
		&lrStartAt, &lrFinishAt, &lrUpdAt,
	); err != nil {
		return Workflow{}, err
	}
	wf.TriggerConfig = json.RawMessage(rawTrig)
	wf.Steps = unmarshalStepsSafe(rawSteps)
	if schedID != "" {
		sc := &WorkflowSchedule{
			ID:             schedID,
			WorkflowID:     wf.ID,
			CronExpr:       schedCron,
			Timezone:       schedTZ,
			HolidayCountry: schedCC,
			WorkdaysOnly:   schedWD,
			MisfirePolicy:  schedMis,
			NextRunAt:      schedNext,
			LastRunAt:      schedLast,
			Enabled:        schedEn,
		}
		if schedCrAt != nil {
			sc.CreatedAt = *schedCrAt
		}
		if schedUpAt != nil {
			sc.UpdatedAt = *schedUpAt
		}
		wf.Schedule = sc
	}
	if lrID != "" {
		lr := &WorkflowRunSummary{
			ID:                lrID,
			Status:            lrStatus,
			CurrentStepIndex:  lrStepIdx,
			WaitingApprovalID: lrWaitApvID,
			Error:             lrErr,
			FinishedAt:        lrFinishAt,
		}
		if lrStartAt != nil {
			lr.StartedAt = *lrStartAt
		}
		if lrUpdAt != nil {
			lr.UpdatedAt = *lrUpdAt
		}
		wf.LatestRun = lr
	}
	return wf, nil
}

func unmarshalStepsSafe(raw []byte) []WorkflowStep {
	if len(raw) == 0 {
		return []WorkflowStep{}
	}
	var steps []WorkflowStep
	if err := json.Unmarshal(raw, &steps); err != nil || steps == nil {
		return []WorkflowStep{}
	}
	return steps
}

var dedupeWindowKeyBytes = []byte("dedupe_window")

func parseDedupeWindow(triggerConfig json.RawMessage) time.Duration {
	if len(triggerConfig) == 0 || !bytes.Contains(triggerConfig, dedupeWindowKeyBytes) {
		return 0
	}
	var cfg struct {
		DedupeWindowSeconds any `json:"dedupe_window_seconds"`
		DedupeWindow        any `json:"dedupe_window"`
	}
	if err := json.Unmarshal(triggerConfig, &cfg); err != nil {
		return 0
	}
	if cfg.DedupeWindowSeconds != nil {
		switch n := cfg.DedupeWindowSeconds.(type) {
		case float64:
			if n > 0 {
				return time.Duration(n * float64(time.Second))
			}
		case string:
			if f, err := strconv.ParseFloat(strings.TrimSpace(n), 64); err == nil && f > 0 {
				return time.Duration(f * float64(time.Second))
			}
		}
	}
	if cfg.DedupeWindow != nil {
		switch x := cfg.DedupeWindow.(type) {
		case string:
			if d, err := time.ParseDuration(strings.TrimSpace(x)); err == nil && d > 0 {
				return d
			}
		case float64:
			if x > 0 {
				return time.Duration(x * float64(time.Second))
			}
		}
	}
	return 0
}

func extractStringField(raw json.RawMessage, key string) string {
	if len(raw) == 0 || key == "" || !bytes.Contains(raw, []byte(key)) {
		return ""
	}
	var m map[string]json.RawMessage
	if err := json.Unmarshal(raw, &m); err != nil {
		return ""
	}
	valRaw, ok := m[key]
	if !ok {
		return ""
	}
	var s string
	if err := json.Unmarshal(valRaw, &s); err != nil {
		return ""
	}
	return strings.TrimSpace(s)
}

func extractIntField(raw json.RawMessage, key string) int {
	if len(raw) == 0 || key == "" || !bytes.Contains(raw, []byte(key)) {
		return 0
	}
	var m map[string]json.RawMessage
	if err := json.Unmarshal(raw, &m); err != nil {
		return 0
	}
	valRaw, ok := m[key]
	if !ok {
		return 0
	}
	var f float64
	if err := json.Unmarshal(valRaw, &f); err != nil {
		return 0
	}
	return int(f)
}

func stepOutputKey(step WorkflowStep, index int) string {
	if id := strings.TrimSpace(step.ID); id != "" {
		return id
	}
	if name := strings.TrimSpace(step.Name); name != "" {
		return name
	}
	return fmt.Sprintf("step_%d", index)
}

func unmarshalOutputsMap(raw json.RawMessage) map[string]json.RawMessage {
	out := make(map[string]json.RawMessage)
	if len(raw) == 0 {
		return out
	}
	_ = json.Unmarshal(raw, &out)
	return out
}

func marshalOutputsMap(outputs map[string]json.RawMessage) json.RawMessage {
	if len(outputs) == 0 {
		return json.RawMessage(`{}`)
	}
	b, err := json.Marshal(outputs)
	if err != nil {
		return json.RawMessage(`{}`)
	}
	return json.RawMessage(b)
}

func cloneOutputsMap(src map[string]json.RawMessage) map[string]json.RawMessage {
	dst := make(map[string]json.RawMessage, len(src))
	for k, v := range src {
		cp := make([]byte, len(v))
		copy(cp, v)
		dst[k] = json.RawMessage(cp)
	}
	return dst
}

func normalizeApprovalRiskLevel(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "low":
		return "low"
	case "medium":
		return "medium"
	case "high":
		return "high"
	case "critical":
		return "critical"
	default:
		return ""
	}
}

func buildApprovalCreateRequest(wf Workflow, run WorkflowRun, stepIndex int, step WorkflowStep, stepCfg json.RawMessage) ApprovalCreateRequest {
	var cfg struct {
		Title          string          `json:"title"`
		Summary        string          `json:"summary"`
		RiskLevel      string          `json:"risk_level"`
		ContextSummary json.RawMessage `json:"context_summary"`
		Payload        json.RawMessage `json:"payload"`
	}
	_ = json.Unmarshal(stepCfg, &cfg)

	title := strings.TrimSpace(cfg.Title)
	if title == "" {
		if strings.TrimSpace(step.Name) != "" {
			title = fmt.Sprintf("%s — %s", wf.Name, step.Name)
		} else {
			title = fmt.Sprintf("Workflow Approval Gate: %s", wf.Name)
		}
	}
	summary := strings.TrimSpace(cfg.Summary)
	if summary == "" {
		summary = fmt.Sprintf("Workflow %q paused at step %d awaiting human approval", wf.Name, stepIndex)
	}
	riskLevel := normalizeApprovalRiskLevel(cfg.RiskLevel)

	var ctxSummary json.RawMessage
	if len(cfg.ContextSummary) > 0 && json.Valid(cfg.ContextSummary) {
		var ctxMap map[string]any
		if err := json.Unmarshal(cfg.ContextSummary, &ctxMap); err == nil && ctxMap != nil {
			existingRisk, _ := ctxMap["risk_level"].(string)
			if normalizeApprovalRiskLevel(existingRisk) == "" && riskLevel != "" {
				ctxMap["risk_level"] = riskLevel
			}
			if marshaled, mErr := json.Marshal(ctxMap); mErr == nil {
				ctxSummary = marshaled
			} else {
				ctxSummary = cfg.ContextSummary
			}
		} else {
			ctxSummary = cfg.ContextSummary
		}
	}
	if len(ctxSummary) == 0 || !json.Valid(ctxSummary) {
		defaultCtx := map[string]any{
			"title":       title,
			"summary":     summary,
			"workflow_id": wf.ID,
			"run_id":      run.ID,
			"step_index":  stepIndex,
		}
		if riskLevel != "" {
			defaultCtx["risk_level"] = riskLevel
		}
		ctxSummary, _ = json.Marshal(defaultCtx)
	}
	payload := cfg.Payload
	if len(payload) == 0 || !json.Valid(payload) {
		payload, _ = json.Marshal(map[string]any{
			"workflow_id":   wf.ID,
			"run_id":        run.ID,
			"step_index":    stepIndex,
			"trigger_event": json.RawMessage(run.TriggerEvent),
		})
	}

	return ApprovalCreateRequest{
		OrgID:          wf.OrgID,
		SpaceID:        wf.SpaceID,
		SpaceSlug:      wf.SpaceSlug,
		WorkflowID:     wf.ID,
		RunID:          run.ID,
		StepIndex:      stepIndex,
		Title:          title,
		Summary:        summary,
		ContextSummary: ctxSummary,
		Payload:        payload,
	}
}

func normalizeApprovalGateOutput(approvalID string, out json.RawMessage) json.RawMessage {
	m := make(map[string]any)
	if len(out) > 0 && json.Valid(out) {
		_ = json.Unmarshal(out, &m)
	}
	m["approval_id"] = approvalID
	m["status"] = RunStatusWaitingApproval
	b, err := json.Marshal(m)
	if err != nil {
		return json.RawMessage(fmt.Sprintf(`{"approval_id":%q,"status":"waiting_approval"}`, approvalID))
	}
	return json.RawMessage(b)
}
