package workflows

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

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
	schemaVersion := in.SchemaVersion
	if schemaVersion == 0 {
		if in.Graph != nil && len(in.Graph.Nodes) > 0 {
			schemaVersion = 2
		} else {
			schemaVersion = 1
		}
	}
	if schemaVersion != 1 && schemaVersion != 2 {
		return Workflow{}, fmt.Errorf("%w: unsupported schema_version %d", ErrInvalidInput, schemaVersion)
	}
	allowDAGStepTypes := schemaVersion == 2 || (in.Graph != nil && len(in.Graph.Nodes) > 0)
	if err := validateStepsForSchema(steps, allowDAGStepTypes); err != nil {
		return Workflow{}, err
	}
	stepsJSON, err := json.Marshal(steps)
	if err != nil {
		return Workflow{}, fmt.Errorf("workflows: marshal steps: %w", err)
	}

	graphJSON := json.RawMessage(`{}`)
	if in.Graph != nil && len(in.Graph.Nodes) > 0 {
		normGraph := NormalizeWorkflowGraph(*in.Graph)
		if err := ValidateWorkflowGraph(normGraph); err != nil {
			return Workflow{}, err
		}
		b, err := json.Marshal(normGraph)
		if err != nil {
			return Workflow{}, fmt.Errorf("workflows: marshal graph: %w", err)
		}
		graphJSON = b
	} else if schemaVersion == 2 {
		return Workflow{}, fmt.Errorf("%w: schema_version=2 requires non-empty graph.nodes", ErrInvalidGraph)
	}

	publishedAsTool := false
	if in.PublishedAsTool != nil {
		publishedAsTool = *in.PublishedAsTool
	}
	toolSchema, err := normalizeJSONObject("tool_schema", in.ToolSchema)
	if err != nil {
		return Workflow{}, err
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
		wf            Workflow
		rawSteps      []byte
		rawTrigCfg    []byte
		rawGraph      []byte
		rawToolSchema []byte
	)
	err = s.pool.QueryRow(ctx, `
		INSERT INTO workflows (
			org_id, space_id, name, description,
			run_as_service_principal, trigger_type, trigger_config, steps,
			schema_version, graph_json, published_as_tool, tool_schema_json,
			enabled, version
		) VALUES (
			$1::uuid, $2::uuid, $3, $4,
			$5, $6, $7::jsonb, $8::jsonb,
			$9, $10::jsonb, $11, $12::jsonb,
			$13, 1
		)
		RETURNING
			id::text, org_id::text, space_id::text, name, description,
			run_as_service_principal, trigger_type, trigger_config, steps,
			schema_version, graph_json, published_as_tool, tool_schema_json,
			enabled, version, created_at, updated_at
	`, orgID, spaceID, name, strings.TrimSpace(in.Description),
		runAsSP, triggerType, string(triggerCfg), string(stepsJSON),
		schemaVersion, string(graphJSON), publishedAsTool, string(toolSchema),
		enabled,
	).Scan(
		&wf.ID, &wf.OrgID, &wf.SpaceID, &wf.Name, &wf.Description,
		&wf.RunAsServicePrincipal, &wf.TriggerType, &rawTrigCfg, &rawSteps,
		&wf.SchemaVersion, &rawGraph, &wf.PublishedAsTool, &rawToolSchema,
		&wf.Enabled, &wf.Version, &wf.CreatedAt, &wf.UpdatedAt,
	)
	if err != nil {
		return Workflow{}, fmt.Errorf("workflows: insert workflow: %w", err)
	}
	wf.SpaceSlug = spaceSlug
	wf.TriggerConfig = json.RawMessage(rawTrigCfg)
	wf.Steps = unmarshalStepsSafe(rawSteps)
	wf.Graph = unmarshalGraphSafe(rawGraph)
	if len(rawToolSchema) > 2 {
		wf.ToolSchema = json.RawMessage(rawToolSchema)
	}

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
			w.trigger_type, w.trigger_config, w.steps,
			w.schema_version, w.graph_json, w.published_as_tool, w.tool_schema_json,
			w.enabled, w.version,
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
			w.trigger_type, w.trigger_config, w.steps,
			w.schema_version, w.graph_json, w.published_as_tool, w.tool_schema_json,
			w.enabled, w.version,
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
	schemaVersion := cur.SchemaVersion
	if schemaVersion <= 0 {
		schemaVersion = 1
	}
	if in.SchemaVersion != nil {
		if *in.SchemaVersion != 1 && *in.SchemaVersion != 2 {
			return Workflow{}, fmt.Errorf("%w: unsupported schema_version %d", ErrInvalidInput, *in.SchemaVersion)
		}
		schemaVersion = *in.SchemaVersion
	}
	graph := cur.Graph
	if in.Graph != nil {
		if len(in.Graph.Nodes) > 0 {
			norm := NormalizeWorkflowGraph(*in.Graph)
			if err := ValidateWorkflowGraph(norm); err != nil {
				return Workflow{}, err
			}
			graph = &norm
			if in.SchemaVersion == nil {
				schemaVersion = 2
			}
		} else {
			graph = nil
		}
	}
	steps := cur.Steps
	if in.Steps != nil {
		steps = *in.Steps
		if steps == nil {
			steps = make([]WorkflowStep, 0)
		}
		allowDAGStepTypes := schemaVersion == 2 || (graph != nil && len(graph.Nodes) > 0)
		if err := validateStepsForSchema(steps, allowDAGStepTypes); err != nil {
			return Workflow{}, err
		}
	}
	stepsJSON, err := json.Marshal(steps)
	if err != nil {
		return Workflow{}, fmt.Errorf("workflows: marshal steps: %w", err)
	}
	graphJSON := json.RawMessage(`{}`)
	if graph != nil && len(graph.Nodes) > 0 {
		b, err := json.Marshal(graph)
		if err != nil {
			return Workflow{}, fmt.Errorf("workflows: marshal graph: %w", err)
		}
		graphJSON = b
	}
	publishedAsTool := cur.PublishedAsTool
	if in.PublishedAsTool != nil {
		publishedAsTool = *in.PublishedAsTool
	}
	toolSchema := cur.ToolSchema
	if len(in.ToolSchema) > 0 {
		toolSchema, err = normalizeJSONObject("tool_schema", in.ToolSchema)
		if err != nil {
			return Workflow{}, err
		}
	}
	if len(toolSchema) == 0 {
		toolSchema = json.RawMessage(`{}`)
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
		    schema_version = $8,
		    graph_json = $9::jsonb,
		    published_as_tool = $10,
		    tool_schema_json = $11::jsonb,
		    enabled = $12,
		    version = version + 1,
		    updated_at = now()
		WHERE id = $1::uuid
	`, id, name, description, runAsSP, triggerType, string(triggerCfg), string(stepsJSON),
		schemaVersion, string(graphJSON), publishedAsTool, string(toolSchema), enabled)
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
	if len(locked) > 0 {
		ids := make([]string, 0, len(locked))
		nextRuns := make([]*time.Time, 0, len(locked))
		setLastRuns := make([]bool, 0, len(locked))

		for _, item := range locked {
			scheduledFor := now
			if item.sched.NextRunAt != nil {
				scheduledFor = item.sched.NextRunAt.UTC()
			}

			nextAt, err := s.NextScheduledRun(ctx, item.orgID, item.sched, now)
			if err != nil {
				// Invalid/unresolvable schedule: clear next_run_at so it does not spin forever.
				ids = append(ids, item.sched.ID)
				nextRuns = append(nextRuns, nil)
				setLastRuns = append(setLastRuns, false)
				continue
			}

			misfireSkipped := item.sched.MisfirePolicy == MisfirePolicySkip && now.Sub(scheduledFor) > misfireGraceWindow
			if misfireSkipped {
				nextCopy := nextAt
				ids = append(ids, item.sched.ID)
				nextRuns = append(nextRuns, &nextCopy)
				setLastRuns = append(setLastRuns, false)
				continue
			}

			nextCopy := nextAt
			ids = append(ids, item.sched.ID)
			nextRuns = append(nextRuns, &nextCopy)
			setLastRuns = append(setLastRuns, true)

			lastRunCopy := now
			item.sched.LastRunAt = &lastRunCopy
			item.sched.NextRunAt = &nextCopy
			claims = append(claims, DueScheduleClaim{
				Schedule:     item.sched,
				WorkflowID:   item.sched.WorkflowID,
				OrgID:        item.orgID,
				SpaceID:      item.spaceID,
				ScheduledFor: scheduledFor,
				NextRunAt:    nextAt,
			})
		}

		if len(ids) > 0 {
			if _, err := tx.Exec(ctx, `
				UPDATE workflow_schedules sc
				SET last_run_at = CASE WHEN u.set_last_run THEN $4::timestamptz ELSE sc.last_run_at END,
				    next_run_at = u.next_run_at,
				    updated_at  = now()
				FROM UNNEST($1::uuid[], $2::timestamptz[], $3::boolean[]) AS u(id, next_run_at, set_last_run)
				WHERE sc.id = u.id
			`, ids, nextRuns, setLastRuns, now); err != nil {
				return nil, fmt.Errorf("workflows: batch claim due schedules: %w", err)
			}
		}
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("workflows: commit claim due schedules tx: %w", err)
	}
	return claims, nil
}

// ProcessDueSchedules claims due schedules and triggers each workflow run with a deterministic
// schedule dedupe key. Returns the count of triggered runs and the first non-fatal trigger error if any.
func (s *Service) ProcessDueSchedules(ctx context.Context, now time.Time, limit int) (int, error) {
	if pauseErr := s.checkOutboundPaused(ctx); pauseErr != nil {
		return 0, pauseErr
	}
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
