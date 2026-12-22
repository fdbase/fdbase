package ops

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
)

const (
	defaultDualLedgerDays = 7
	maxDualLedgerDays     = 365
	topBreakdownLimit     = 10

	// Default Impact time-saved weights matching approvals.Service conventions.
	impactHoursPerDocument    = 0.35
	impactHoursPerRiskBlocked = 0.50
	impactHoursPerApproval    = 0.25
	impactHoursPerDraftAccept = 0.20
	impactHoursPerWorkflowRun = 0.25
)

// SpaceCostItem summarizes LLM cost and token usage for a single workspace.
type SpaceCostItem struct {
	SpaceID         string `json:"space_id"`
	SpaceSlug       string `json:"space_slug"`
	SpaceName       string `json:"space_name"`
	LocalOnly       bool   `json:"local_only"`
	Requests        int64  `json:"requests"`
	TotalTokens     int64  `json:"total_tokens"`
	CostCents       int64  `json:"cost_cents"`
	CacheSavedCents int64  `json:"cache_saved_cents"`
}

// ModelCostItem summarizes LLM cost and token usage for a single model.
type ModelCostItem struct {
	Model            string `json:"model"`
	OriginalCurrency string `json:"original_currency"`
	IsLocal          bool   `json:"is_local"`
	Requests         int64  `json:"requests"`
	TotalTokens      int64  `json:"total_tokens"`
	CostCents        int64  `json:"cost_cents"`
	CacheSavedCents  int64  `json:"cache_saved_cents"`
}

// DailyMetricPoint captures a single day's cost, usage, and business outcome totals.
type DailyMetricPoint struct {
	Date               string `json:"date"`
	CostCents          int64  `json:"cost_cents"`
	CacheSavedCents    int64  `json:"cache_saved_cents"`
	TotalTokens        int64  `json:"total_tokens"`
	Requests           int64  `json:"requests"`
	DocumentsProcessed int64  `json:"documents_processed"`
	ApprovalsDecided   int64  `json:"approvals_decided"`
	SecurityEvents     int64  `json:"security_events"`
}

// PreviousPeriodSummary holds aggregate baseline metrics from the immediately preceding window.
type PreviousPeriodSummary struct {
	TotalCostCents      int64   `json:"total_cost_cents"`
	TotalTokens         int64   `json:"total_tokens"`
	CacheSavedCents     int64   `json:"cache_saved_cents"`
	DocumentsProcessed  int64   `json:"documents_processed"`
	RisksBlocked        int64   `json:"risks_blocked"`
	ApprovalsDecided    int64   `json:"approvals_decided"`
	EstimatedHoursSaved float64 `json:"estimated_hours_saved"`
	SecurityEvents      int64   `json:"security_events"`
}

// MetricDeltas stores percentage changes vs the immediately preceding window (nil when baseline is 0).
type MetricDeltas struct {
	TotalCostPct      *float64 `json:"total_cost_pct,omitempty"`
	TotalTokensPct    *float64 `json:"total_tokens_pct,omitempty"`
	CacheSavedPct     *float64 `json:"cache_saved_pct,omitempty"`
	DocumentsPct      *float64 `json:"documents_pct,omitempty"`
	RisksBlockedPct   *float64 `json:"risks_blocked_pct,omitempty"`
	ApprovalsPct      *float64 `json:"approvals_pct,omitempty"`
	HoursSavedPct     *float64 `json:"hours_saved_pct,omitempty"`
	SecurityEventsPct *float64 `json:"security_events_pct,omitempty"`
}

// CostLedger represents the boss multi-currency cost & security ledger.
type CostLedger struct {
	TotalCostCents   int64           `json:"total_cost_cents"`
	TotalTokens      int64           `json:"total_tokens"`
	PromptTokens     int64           `json:"prompt_tokens"`
	CompletionTokens int64           `json:"completion_tokens"`
	CachedTokens     int64           `json:"cached_tokens"`
	CacheHitRatio    float64         `json:"cache_hit_ratio"`
	TotalRequests    int64           `json:"total_requests"`
	CacheSavedCents  int64           `json:"cache_saved_cents"`
	LocalRequests    int64           `json:"local_requests"`
	LocalRatio       float64         `json:"local_ratio"`
	HasUsage         bool            `json:"has_usage"`
	BySpace          []SpaceCostItem `json:"by_space"`
	ByModel          []ModelCostItem `json:"by_model"`
	SecurityEvents   int64           `json:"security_events"`
}

// ImpactLedger represents the boss business-outcome ROI (Business Impact) ledger.
type ImpactLedger struct {
	DocumentsProcessed    int64   `json:"documents_processed"`
	RisksBlocked          int64   `json:"risks_blocked"`
	ApprovalsCreated      int64   `json:"approvals_created"`
	ApprovalsDecided      int64   `json:"approvals_decided"`
	ApprovalsApproved     int64   `json:"approvals_approved"`
	ApprovalsRejected     int64   `json:"approvals_rejected"`
	PendingApprovals      int64   `json:"pending_approvals"`
	ExpiringSoonApprovals int64   `json:"expiring_soon_approvals"`
	OverdueApprovals      int64   `json:"overdue_approvals"`
	AvgApprovalLatencyMin float64 `json:"avg_approval_latency_min"`
	AIDraftsAccepted      int64   `json:"ai_drafts_accepted"`
	AIDraftsEdited        int64   `json:"ai_drafts_edited"`
	EstimatedHoursSaved   float64 `json:"estimated_hours_saved"`
	TotalAuditEvents      int64   `json:"total_audit_events"`
}

// DualLedgerReport combines the Cost/Security Ledger and Business Outcome Impact Ledger.
type DualLedgerReport struct {
	OrgID          string                 `json:"org_id"`
	SpaceID        string                 `json:"space_id,omitempty"`
	SpaceSlug      string                 `json:"space_slug,omitempty"`
	BaseCurrency   string                 `json:"base_currency"`
	Days           int                    `json:"days"`
	Since          time.Time              `json:"since"`
	GeneratedAt    time.Time              `json:"generated_at"`
	CostLedger     CostLedger             `json:"cost_ledger"`
	ImpactLedger   ImpactLedger           `json:"impact_ledger"`
	PreviousPeriod *PreviousPeriodSummary `json:"previous_period,omitempty"`
	Deltas         *MetricDeltas          `json:"deltas,omitempty"`
	DailySeries    []DailyMetricPoint     `json:"daily_series,omitempty"`
}

// AuditEventRecord represents a single drill-down row from partitioned audit_logs.
type AuditEventRecord struct {
	ID            int64          `json:"id"`
	SpaceID       string         `json:"space_id,omitempty"`
	SpaceSlug     string         `json:"space_slug,omitempty"`
	ActorType     string         `json:"actor_type"`
	ActorID       string         `json:"actor_id"`
	ActorName     string         `json:"actor_name,omitempty"`
	Action        string         `json:"action"`
	Category      string         `json:"category"`
	TargetType    string         `json:"target_type,omitempty"`
	TargetID      string         `json:"target_id,omitempty"`
	ImpactMetrics map[string]any `json:"impact_metrics,omitempty"`
	Detail        map[string]any `json:"detail,omitempty"`
	CreatedAt     time.Time      `json:"created_at"`
}

// AuditEventsFilter scopes dashboard drill-down queries against audit_logs.
type AuditEventsFilter struct {
	OrgID    string
	SpaceID  string
	Category string // all | security | approval | impact
	Days     int
	Limit    int
	Offset   int
}

// GovernanceHealthSummary aggregates executive operational health signals across domains.
type GovernanceHealthSummary struct {
	Status                string     `json:"status"` // healthy | attention | critical
	PendingApprovals      int64      `json:"pending_approvals"`
	ExpiringSoonApprovals int64      `json:"expiring_soon_approvals"`
	OverdueApprovals      int64      `json:"overdue_approvals"`
	SecurityEvents7d      int64      `json:"security_events_7d"`
	DeadLetterJobs        int64      `json:"dead_letter_jobs"`
	FailedWorkflowRuns24h int64      `json:"failed_workflow_runs_24h"`
	LatestBackupAt        *time.Time `json:"latest_backup_at,omitempty"`
	BackupAgeHours        *float64   `json:"backup_age_hours,omitempty"`
	BackupStatus          string     `json:"backup_status"` // fresh | stale | none | unavailable
}

// ExecutiveBriefAlert highlights an actionable anomaly on the boss dashboard.
type ExecutiveBriefAlert struct {
	ID       string `json:"id"`
	Severity string `json:"severity"` // info | warning | critical
	TitleZH  string `json:"title_zh"`
	TitleEN  string `json:"title_en"`
	DetailZH string `json:"detail_zh"`
	DetailEN string `json:"detail_en"`
	ActionTo string `json:"action_to,omitempty"`
}

// ExecutiveBrief provides a deterministic zero-token executive readout plus an AI follow-up prompt.
type ExecutiveBrief struct {
	GeneratedAt   time.Time             `json:"generated_at"`
	Days          int                   `json:"days"`
	HeadlineZH    string                `json:"headline_zh"`
	HeadlineEN    string                `json:"headline_en"`
	HighlightsZH  []string              `json:"highlights_zh"`
	HighlightsEN  []string              `json:"highlights_en"`
	Alerts        []ExecutiveBriefAlert `json:"alerts"`
	AskAIPromptZH string                `json:"ask_ai_prompt_zh"`
	AskAIPromptEN string                `json:"ask_ai_prompt_en"`
}

// DualLedgerService aggregates the executive Cost & Security + Impact dual ledger from PG17.
type DualLedgerService struct {
	pool *pgxpool.Pool
	now  func() time.Time
}

// NewDualLedgerService initializes a DualLedgerService backed by pool.
func NewDualLedgerService(pool *pgxpool.Pool) *DualLedgerService {
	return &DualLedgerService{
		pool: pool,
		now:  func() time.Time { return time.Now().UTC() },
	}
}

// GetDualLedger aggregates multi-currency LLM costs, security events, and Impact business outcomes
// for orgID over the past N days (defaults to 7 when days <= 0).
func (s *DualLedgerService) GetDualLedger(ctx context.Context, orgID string, days int) (DualLedgerReport, error) {
	return s.GetDualLedgerFiltered(ctx, orgID, days, "")
}

// GetDualLedgerFiltered aggregates the executive dual ledger optionally scoped to a single spaceID,
// and enriches the report with previous-period deltas, daily time-series sparklines, cache hit ratio,
// and approval SLA urgency metrics.
func (s *DualLedgerService) GetDualLedgerFiltered(ctx context.Context, orgID string, days int, spaceID string) (DualLedgerReport, error) {
	if s == nil || s.pool == nil {
		return DualLedgerReport{}, ErrDatabaseRequired
	}
	orgID = strings.TrimSpace(orgID)
	if _, err := uuid.Parse(orgID); err != nil {
		return DualLedgerReport{}, fmt.Errorf("%w: invalid org_id %q", ErrInvalidInput, orgID)
	}
	spaceID = strings.TrimSpace(spaceID)
	var spaceParam any
	var spaceSlug string
	if spaceID != "" {
		if _, err := uuid.Parse(spaceID); err != nil {
			return DualLedgerReport{}, fmt.Errorf("%w: invalid space_id %q", ErrInvalidInput, spaceID)
		}
		spaceParam = spaceID
		_ = s.pool.QueryRow(ctx, `SELECT slug FROM spaces WHERE id = $1::uuid AND org_id = $2::uuid`, spaceID, orgID).Scan(&spaceSlug)
	}
	if days <= 0 {
		days = defaultDualLedgerDays
	}
	if days > maxDualLedgerDays {
		days = maxDualLedgerDays
	}

	now := s.now()
	since := now.AddDate(0, 0, -days)
	prevSince := since.AddDate(0, 0, -days)

	baseCurrency := "USD"
	var dbCurrency string
	if err := s.pool.QueryRow(ctx, `SELECT base_currency FROM organizations WHERE id = $1::uuid`, orgID).Scan(&dbCurrency); err == nil {
		if trimmed := strings.ToUpper(strings.TrimSpace(dbCurrency)); trimmed != "" {
			baseCurrency = trimmed
		}
	}

	report := DualLedgerReport{
		OrgID:        orgID,
		SpaceID:      spaceID,
		SpaceSlug:    spaceSlug,
		BaseCurrency: baseCurrency,
		Days:         days,
		Since:        since,
		GeneratedAt:  now,
		CostLedger: CostLedger{
			BySpace: make([]SpaceCostItem, 0),
			ByModel: make([]ModelCostItem, 0),
		},
		DailySeries: make([]DailyMetricPoint, 0, days),
	}

	// 1. Single-scan materialized cost ledger aggregation (totals + top spaces + top models).
	var bySpaceRaw, byModelRaw []byte
	if err := s.pool.QueryRow(ctx, `
		WITH scoped AS MATERIALIZED (
			SELECT
				u.space_id,
				COALESCE(sp.slug, '') AS space_slug,
				COALESCE(sp.name, '') AS space_name,
				COALESCE(sp.model_policy = 'local_only', false) AS space_local_only,
				u.model,
				u.original_currency,
				(COALESCE(mp.is_local, false) OR COALESCE(sp.model_policy = 'local_only', false)) AS is_local_call,
				COALESCE(mp.is_local, false) AS provider_is_local,
				u.prompt_tokens::bigint AS prompt_tokens,
				u.completion_tokens::bigint AS completion_tokens,
				u.cached_tokens::bigint AS cached_tokens,
				u.estimated_cost_cents::bigint AS estimated_cost_cents,
				CASE
					WHEN ma.input_price_per_1m_cents IS NOT NULL
					     AND ma.input_price_per_1m_cents > ma.cached_input_price_per_1m_cents
					     AND u.cached_tokens > 0 THEN
						GREATEST(
							0,
							ROUND(
								(u.cached_tokens::numeric * (ma.input_price_per_1m_cents - ma.cached_input_price_per_1m_cents) / 1000000.0)
								* u.fx_rate_snapshot
							)
						)::bigint
					WHEN u.cached_tokens > 0 AND u.prompt_tokens > 0 AND u.estimated_cost_cents > 0 THEN
						GREATEST(
							0,
							ROUND(
								u.estimated_cost_cents::numeric
								* (u.cached_tokens::numeric / GREATEST(u.prompt_tokens + u.completion_tokens, 1)::numeric)
								* 0.5
							)
						)::bigint
					ELSE 0::bigint
				END AS cache_saved_cents
			FROM llm_usage_logs u
			LEFT JOIN model_providers mp ON mp.id = u.provider_id
			LEFT JOIN spaces sp ON sp.id = u.space_id
			LEFT JOIN LATERAL (
				SELECT input_price_per_1m_cents, cached_input_price_per_1m_cents
				FROM model_aliases m
				WHERE m.org_id = u.org_id
				  AND (m.upstream_model = u.model OR m.alias = u.model)
				ORDER BY (m.provider_id = u.provider_id) DESC, m.updated_at DESC
				LIMIT 1
			) ma ON true
			WHERE u.org_id = $1::uuid
			  AND u.created_at >= $2
			  AND ($4::uuid IS NULL OR u.space_id = $4::uuid)
		),
		totals AS (
			SELECT
				COUNT(*)::bigint AS total_requests,
				COALESCE(SUM(CASE WHEN is_local_call THEN 1 ELSE 0 END), 0)::bigint AS local_requests,
				COALESCE(SUM(prompt_tokens), 0)::bigint AS prompt_tokens,
				COALESCE(SUM(completion_tokens), 0)::bigint AS completion_tokens,
				COALESCE(SUM(cached_tokens), 0)::bigint AS cached_tokens,
				COALESCE(SUM(prompt_tokens + completion_tokens), 0)::bigint AS total_tokens,
				COALESCE(SUM(estimated_cost_cents), 0)::bigint AS total_cost_cents,
				COALESCE(SUM(cache_saved_cents), 0)::bigint AS cache_saved_cents
			FROM scoped
		),
		by_space AS (
			SELECT
				COALESCE(space_id::text, '') AS space_id,
				space_slug,
				space_name,
				BOOL_OR(space_local_only) AS local_only,
				COUNT(*)::bigint AS requests,
				COALESCE(SUM(prompt_tokens + completion_tokens), 0)::bigint AS total_tokens,
				COALESCE(SUM(estimated_cost_cents), 0)::bigint AS cost_cents,
				COALESCE(SUM(cache_saved_cents), 0)::bigint AS cache_saved_cents
			FROM scoped
			GROUP BY COALESCE(space_id::text, ''), space_slug, space_name
			ORDER BY cost_cents DESC, total_tokens DESC, space_slug ASC
			LIMIT $3
		),
		by_model AS (
			SELECT
				model,
				original_currency,
				BOOL_OR(provider_is_local) AS is_local,
				COUNT(*)::bigint AS requests,
				COALESCE(SUM(prompt_tokens + completion_tokens), 0)::bigint AS total_tokens,
				COALESCE(SUM(estimated_cost_cents), 0)::bigint AS cost_cents,
				COALESCE(SUM(cache_saved_cents), 0)::bigint AS cache_saved_cents
			FROM scoped
			GROUP BY model, original_currency
			ORDER BY cost_cents DESC, total_tokens DESC, model ASC
			LIMIT $3
		)
		SELECT
			t.total_requests,
			t.local_requests,
			t.prompt_tokens,
			t.completion_tokens,
			t.cached_tokens,
			t.total_tokens,
			t.total_cost_cents,
			t.cache_saved_cents,
			COALESCE((SELECT jsonb_agg(to_jsonb(bs) ORDER BY bs.cost_cents DESC, bs.total_tokens DESC, bs.space_slug ASC) FROM by_space bs), '[]'::jsonb),
			COALESCE((SELECT jsonb_agg(to_jsonb(bm) ORDER BY bm.cost_cents DESC, bm.total_tokens DESC, bm.model ASC) FROM by_model bm), '[]'::jsonb)
		FROM totals t
	`, orgID, since, topBreakdownLimit, spaceParam).Scan(
		&report.CostLedger.TotalRequests,
		&report.CostLedger.LocalRequests,
		&report.CostLedger.PromptTokens,
		&report.CostLedger.CompletionTokens,
		&report.CostLedger.CachedTokens,
		&report.CostLedger.TotalTokens,
		&report.CostLedger.TotalCostCents,
		&report.CostLedger.CacheSavedCents,
		&bySpaceRaw,
		&byModelRaw,
	); err != nil {
		return DualLedgerReport{}, fmt.Errorf("ops: aggregate cost ledger: %w", err)
	}
	if len(bySpaceRaw) > 0 {
		var items []SpaceCostItem
		if err := json.Unmarshal(bySpaceRaw, &items); err != nil {
			return DualLedgerReport{}, fmt.Errorf("ops: decode space cost breakdown: %w", err)
		}
		if items != nil {
			report.CostLedger.BySpace = items
		}
	}
	if len(byModelRaw) > 0 {
		var items []ModelCostItem
		if err := json.Unmarshal(byModelRaw, &items); err != nil {
			return DualLedgerReport{}, fmt.Errorf("ops: decode model cost breakdown: %w", err)
		}
		if items != nil {
			report.CostLedger.ByModel = items
		}
	}
	report.CostLedger.HasUsage = report.CostLedger.TotalRequests > 0 || report.CostLedger.TotalTokens > 0
	if report.CostLedger.TotalRequests > 0 {
		ratio := float64(report.CostLedger.LocalRequests) / float64(report.CostLedger.TotalRequests)
		report.CostLedger.LocalRatio = math.Round(ratio*10000) / 10000
	}
	if report.CostLedger.PromptTokens > 0 {
		hitRatio := float64(report.CostLedger.CachedTokens) / float64(report.CostLedger.PromptTokens)
		if hitRatio > 1 {
			hitRatio = 1
		}
		report.CostLedger.CacheHitRatio = math.Round(hitRatio*10000) / 10000
	}

	// 2. Single-scan security audit events + business outcome Impact ledger from audit_logs.
	var (
		hoursSaved            float64
		blockedSecurityEvents int64
		auditWorkflowsDone    int64
	)
	if err := s.pool.QueryRow(ctx, `
		SELECT
			COALESCE(SUM(CASE WHEN (
				lower(action) LIKE 'security.%'
				OR lower(action) LIKE 'gdpr.%'
				OR lower(action) LIKE 'dsar.%'
				OR lower(action) LIKE 'auth.revoked%'
				OR lower(action) LIKE 'auth.disabled%'
				OR lower(action) LIKE 'auth.failed%'
				OR lower(action) LIKE 'gateway.blocked%'
				OR lower(action) LIKE 'gateway.local_only%'
				OR lower(action) LIKE 'budget.exceeded%'
				OR lower(action) LIKE 'kill_switch%'
				OR lower(action) LIKE 'skill.blocked%'
				OR lower(action) = 'approval.rejected'
				OR (lower(action) = 'approval.decided' AND lower(COALESCE(detail->>'decision', '')) = 'rejected')
				OR lower(COALESCE(detail->>'severity', '')) IN ('high', 'critical', 'security')
			) THEN 1 ELSE 0 END), 0)::bigint,
			COALESCE(SUM(CASE WHEN (
				lower(action) LIKE 'gateway.blocked%'
				OR lower(action) LIKE 'gateway.local_only%'
				OR lower(action) LIKE 'budget.exceeded%'
				OR lower(action) LIKE 'kill_switch%'
				OR lower(action) LIKE 'skill.blocked%'
			) THEN 1 ELSE 0 END), 0)::bigint,
			COALESCE(SUM(CASE WHEN (impact_metrics->>'documents_processed') ~ '^[0-9]+$' THEN (impact_metrics->>'documents_processed')::bigint ELSE 0 END), 0),
			COALESCE(SUM(
				CASE WHEN (impact_metrics->>'risk_blocked') ~ '^[0-9]+$' THEN (impact_metrics->>'risk_blocked')::bigint ELSE 0 END
				+ CASE WHEN (impact_metrics->>'risks_blocked') ~ '^[0-9]+$' THEN (impact_metrics->>'risks_blocked')::bigint ELSE 0 END
			), 0),
			COALESCE(SUM(CASE WHEN (impact_metrics->>'approvals_created') ~ '^[0-9]+$' THEN (impact_metrics->>'approvals_created')::bigint ELSE 0 END), 0),
			COALESCE(SUM(CASE WHEN (impact_metrics->>'approvals_decided') ~ '^[0-9]+$' THEN (impact_metrics->>'approvals_decided')::bigint ELSE 0 END), 0),
			COALESCE(SUM(CASE WHEN (impact_metrics->>'approvals_approved') ~ '^[0-9]+$' THEN (impact_metrics->>'approvals_approved')::bigint ELSE 0 END), 0),
			COALESCE(SUM(CASE WHEN (impact_metrics->>'approvals_rejected') ~ '^[0-9]+$' THEN (impact_metrics->>'approvals_rejected')::bigint ELSE 0 END), 0),
			COALESCE(SUM(CASE WHEN (impact_metrics->>'ai_drafts_accepted') ~ '^[0-9]+$' THEN (impact_metrics->>'ai_drafts_accepted')::bigint ELSE 0 END), 0),
			COALESCE(SUM(CASE WHEN (impact_metrics->>'ai_drafts_edited') ~ '^[0-9]+$' THEN (impact_metrics->>'ai_drafts_edited')::bigint ELSE 0 END), 0),
			COALESCE(SUM(CASE WHEN (impact_metrics->>'workflows_completed') ~ '^[0-9]+$' THEN (impact_metrics->>'workflows_completed')::bigint ELSE 0 END), 0),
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
			), 0)::double precision,
			COUNT(*)::bigint
		FROM audit_logs
		WHERE org_id = $1::uuid
		  AND created_at >= $2
		  AND ($7::uuid IS NULL OR space_id = $7::uuid)
	`,
		orgID,
		since,
		impactHoursPerDocument,
		impactHoursPerRiskBlocked,
		impactHoursPerApproval,
		impactHoursPerDraftAccept,
		spaceParam,
	).Scan(
		&report.CostLedger.SecurityEvents,
		&blockedSecurityEvents,
		&report.ImpactLedger.DocumentsProcessed,
		&report.ImpactLedger.RisksBlocked,
		&report.ImpactLedger.ApprovalsCreated,
		&report.ImpactLedger.ApprovalsDecided,
		&report.ImpactLedger.ApprovalsApproved,
		&report.ImpactLedger.ApprovalsRejected,
		&report.ImpactLedger.AIDraftsAccepted,
		&report.ImpactLedger.AIDraftsEdited,
		&auditWorkflowsDone,
		&hoursSaved,
		&report.ImpactLedger.TotalAuditEvents,
	); err != nil {
		return DualLedgerReport{}, fmt.Errorf("ops: aggregate audit & impact ledger: %w", err)
	}

	// 3. Reconcile live business tables so Impact counters stay accurate even when modules
	//    mutate core/module tables without writing explicit audit_logs.impact_metrics rows.
	var tblPending, tblExpiringSoon, tblOverdue, tblCreated, tblApproved, tblRejected int64
	var avgLatencyMin float64
	if err := s.pool.QueryRow(ctx, `
		SELECT
			COALESCE(SUM(CASE WHEN status = 'pending' AND (expires_at IS NULL OR expires_at > now()) THEN 1 ELSE 0 END), 0)::bigint,
			COALESCE(SUM(CASE WHEN status = 'pending' AND expires_at IS NOT NULL AND expires_at > now() AND expires_at <= now() + interval '24 hours' THEN 1 ELSE 0 END), 0)::bigint,
			COALESCE(SUM(CASE WHEN status = 'pending' AND expires_at IS NOT NULL AND expires_at <= now() THEN 1 ELSE 0 END), 0)::bigint,
			COALESCE(SUM(CASE WHEN created_at >= $2 THEN 1 ELSE 0 END), 0)::bigint,
			COALESCE(SUM(CASE WHEN status = 'approved' AND COALESCE(decided_at, updated_at) >= $2 THEN 1 ELSE 0 END), 0)::bigint,
			COALESCE(SUM(CASE WHEN status = 'rejected' AND COALESCE(decided_at, updated_at) >= $2 THEN 1 ELSE 0 END), 0)::bigint,
			COALESCE(AVG(EXTRACT(EPOCH FROM (decided_at - created_at)) / 60.0) FILTER (WHERE status IN ('approved', 'rejected') AND decided_at IS NOT NULL AND decided_at >= $2), 0)::double precision
		FROM approval_requests
		WHERE org_id = $1::uuid
		  AND ($3::uuid IS NULL OR space_id = $3::uuid)
	`, orgID, since, spaceParam).Scan(
		&tblPending, &tblExpiringSoon, &tblOverdue,
		&tblCreated, &tblApproved, &tblRejected, &avgLatencyMin,
	); err != nil {
		return DualLedgerReport{}, fmt.Errorf("ops: aggregate approval_requests for impact: %w", err)
	}

	report.ImpactLedger.PendingApprovals = tblPending
	report.ImpactLedger.ExpiringSoonApprovals = tblExpiringSoon
	report.ImpactLedger.OverdueApprovals = tblOverdue
	report.ImpactLedger.AvgApprovalLatencyMin = math.Round(avgLatencyMin*10) / 10
	if tblCreated > report.ImpactLedger.ApprovalsCreated {
		report.ImpactLedger.ApprovalsCreated = tblCreated
	}
	if tblApproved > report.ImpactLedger.ApprovalsApproved {
		report.ImpactLedger.ApprovalsApproved = tblApproved
	}
	if tblRejected > report.ImpactLedger.ApprovalsRejected {
		report.ImpactLedger.ApprovalsRejected = tblRejected
	}
	tblDecided := tblApproved + tblRejected
	if tblDecided > report.ImpactLedger.ApprovalsDecided {
		delta := tblDecided - report.ImpactLedger.ApprovalsDecided
		report.ImpactLedger.ApprovalsDecided = tblDecided
		hoursSaved += float64(delta) * impactHoursPerApproval
	}
	tblRisksBlocked := tblRejected + blockedSecurityEvents
	if tblRisksBlocked > report.ImpactLedger.RisksBlocked {
		delta := tblRisksBlocked - report.ImpactLedger.RisksBlocked
		report.ImpactLedger.RisksBlocked = tblRisksBlocked
		hoursSaved += float64(delta) * impactHoursPerRiskBlocked
	}

	var liveDocs int64
	if tableExists(ctx, s.pool, "public.space_files") {
		var fileCount int64
		if err := s.pool.QueryRow(ctx, `
			SELECT COUNT(*)::bigint
			FROM space_files sf
			JOIN spaces sp ON sp.id = sf.space_id
			WHERE sp.org_id = $1::uuid
			  AND sf.deleted_at IS NULL
			  AND sf.updated_at >= $2
			  AND sf.rel_path NOT LIKE '.meetings/%'
			  AND ($3::uuid IS NULL OR sf.space_id = $3::uuid)
		`, orgID, since, spaceParam).Scan(&fileCount); err == nil {
			liveDocs += fileCount
		}
	}
	if tableExists(ctx, s.pool, "public.meetings") {
		var meetingCount int64
		if err := s.pool.QueryRow(ctx, `
			SELECT COUNT(*)::bigint
			FROM meetings
			WHERE org_id = $1::uuid
			  AND updated_at >= $2
			  AND ($3::uuid IS NULL OR space_id = $3::uuid)
		`, orgID, since, spaceParam).Scan(&meetingCount); err == nil {
			liveDocs += meetingCount
		}
	}
	if liveDocs > report.ImpactLedger.DocumentsProcessed {
		delta := liveDocs - report.ImpactLedger.DocumentsProcessed
		report.ImpactLedger.DocumentsProcessed = liveDocs
		hoursSaved += float64(delta) * impactHoursPerDocument
	}

	if tableExists(ctx, s.pool, "public.workflow_runs") {
		var wfSucceeded int64
		if err := s.pool.QueryRow(ctx, `
			SELECT COUNT(*)::bigint
			FROM workflow_runs
			WHERE org_id = $1::uuid
			  AND status = 'succeeded'
			  AND COALESCE(finished_at, updated_at) >= $2
			  AND ($3::uuid IS NULL OR space_id = $3::uuid)
		`, orgID, since, spaceParam).Scan(&wfSucceeded); err == nil && wfSucceeded > auditWorkflowsDone {
			hoursSaved += float64(wfSucceeded-auditWorkflowsDone) * impactHoursPerWorkflowRun
		}
	}

	report.ImpactLedger.EstimatedHoursSaved = math.Round(hoursSaved*100) / 100

	// 4. Previous-period comparison + period-over-period percentage deltas.
	prev := s.aggregatePreviousPeriod(ctx, orgID, prevSince, since, spaceParam)
	report.PreviousPeriod = &prev
	report.Deltas = &MetricDeltas{
		TotalCostPct:      pctDeltaInt(report.CostLedger.TotalCostCents, prev.TotalCostCents),
		TotalTokensPct:    pctDeltaInt(report.CostLedger.TotalTokens, prev.TotalTokens),
		CacheSavedPct:     pctDeltaInt(report.CostLedger.CacheSavedCents, prev.CacheSavedCents),
		DocumentsPct:      pctDeltaInt(report.ImpactLedger.DocumentsProcessed, prev.DocumentsProcessed),
		RisksBlockedPct:   pctDeltaInt(report.ImpactLedger.RisksBlocked, prev.RisksBlocked),
		ApprovalsPct:      pctDeltaInt(report.ImpactLedger.ApprovalsDecided, prev.ApprovalsDecided),
		HoursSavedPct:     pctDeltaFloat(report.ImpactLedger.EstimatedHoursSaved, prev.EstimatedHoursSaved),
		SecurityEventsPct: pctDeltaInt(report.CostLedger.SecurityEvents, prev.SecurityEvents),
	}

	// 5. Daily time-series (for KPI sparklines & trend charts).
	report.DailySeries = s.aggregateDailySeries(ctx, orgID, since, now, days, spaceParam)

	return report, nil
}

func (s *DualLedgerService) aggregatePreviousPeriod(
	ctx context.Context,
	orgID string,
	prevSince, prevUntil time.Time,
	spaceParam any,
) PreviousPeriodSummary {
	var prev PreviousPeriodSummary
	_ = s.pool.QueryRow(ctx, `
		SELECT
			COALESCE(SUM(estimated_cost_cents), 0)::bigint,
			COALESCE(SUM(prompt_tokens + completion_tokens), 0)::bigint,
			COALESCE(SUM(
				CASE
					WHEN cached_tokens > 0 AND prompt_tokens > 0 AND estimated_cost_cents > 0 THEN
						GREATEST(0, ROUND(estimated_cost_cents::numeric * (cached_tokens::numeric / GREATEST(prompt_tokens + completion_tokens, 1)::numeric) * 0.5))::bigint
					ELSE 0::bigint
				END
			), 0)::bigint
		FROM llm_usage_logs
		WHERE org_id = $1::uuid
		  AND created_at >= $2
		  AND created_at < $3
		  AND ($4::uuid IS NULL OR space_id = $4::uuid)
	`, orgID, prevSince, prevUntil, spaceParam).Scan(
		&prev.TotalCostCents,
		&prev.TotalTokens,
		&prev.CacheSavedCents,
	)

	var prevHours float64
	_ = s.pool.QueryRow(ctx, `
		SELECT
			COALESCE(SUM(CASE WHEN (
				lower(action) LIKE 'security.%'
				OR lower(action) LIKE 'gdpr.%'
				OR lower(action) LIKE 'dsar.%'
				OR lower(action) LIKE 'auth.revoked%'
				OR lower(action) LIKE 'auth.disabled%'
				OR lower(action) LIKE 'auth.failed%'
				OR lower(action) LIKE 'gateway.blocked%'
				OR lower(action) LIKE 'gateway.local_only%'
				OR lower(action) LIKE 'budget.exceeded%'
				OR lower(action) LIKE 'kill_switch%'
				OR lower(action) LIKE 'skill.blocked%'
				OR lower(action) = 'approval.rejected'
				OR (lower(action) = 'approval.decided' AND lower(COALESCE(detail->>'decision', '')) = 'rejected')
			) THEN 1 ELSE 0 END), 0)::bigint,
			COALESCE(SUM(CASE WHEN (impact_metrics->>'documents_processed') ~ '^[0-9]+$' THEN (impact_metrics->>'documents_processed')::bigint ELSE 0 END), 0),
			COALESCE(SUM(
				CASE WHEN (impact_metrics->>'risk_blocked') ~ '^[0-9]+$' THEN (impact_metrics->>'risk_blocked')::bigint ELSE 0 END
				+ CASE WHEN (impact_metrics->>'risks_blocked') ~ '^[0-9]+$' THEN (impact_metrics->>'risks_blocked')::bigint ELSE 0 END
			), 0),
			COALESCE(SUM(CASE WHEN (impact_metrics->>'approvals_decided') ~ '^[0-9]+$' THEN (impact_metrics->>'approvals_decided')::bigint ELSE 0 END), 0),
			COALESCE(SUM(
				CASE
					WHEN (impact_metrics->>'estimated_hours_saved') ~ '^[0-9]+(\.[0-9]+)?$'
						THEN (impact_metrics->>'estimated_hours_saved')::double precision
					ELSE 0
				END
			), 0)::double precision
		FROM audit_logs
		WHERE org_id = $1::uuid
		  AND created_at >= $2
		  AND created_at < $3
		  AND ($4::uuid IS NULL OR space_id = $4::uuid)
	`, orgID, prevSince, prevUntil, spaceParam).Scan(
		&prev.SecurityEvents,
		&prev.DocumentsProcessed,
		&prev.RisksBlocked,
		&prev.ApprovalsDecided,
		&prevHours,
	)

	var prevApproved, prevRejected int64
	if err := s.pool.QueryRow(ctx, `
		SELECT
			COALESCE(SUM(CASE WHEN status = 'approved' THEN 1 ELSE 0 END), 0)::bigint,
			COALESCE(SUM(CASE WHEN status = 'rejected' THEN 1 ELSE 0 END), 0)::bigint
		FROM approval_requests
		WHERE org_id = $1::uuid
		  AND COALESCE(decided_at, updated_at) >= $2
		  AND COALESCE(decided_at, updated_at) < $3
		  AND ($4::uuid IS NULL OR space_id = $4::uuid)
	`, orgID, prevSince, prevUntil, spaceParam).Scan(&prevApproved, &prevRejected); err == nil {
		if d := prevApproved + prevRejected; d > prev.ApprovalsDecided {
			prev.ApprovalsDecided = d
		}
		if prevRejected > prev.RisksBlocked {
			prev.RisksBlocked = prevRejected
		}
	}

	var prevDocs int64
	if tableExists(ctx, s.pool, "public.space_files") {
		var fc int64
		if err := s.pool.QueryRow(ctx, `
			SELECT COUNT(*)::bigint
			FROM space_files sf
			JOIN spaces sp ON sp.id = sf.space_id
			WHERE sp.org_id = $1::uuid AND sf.deleted_at IS NULL
			  AND sf.updated_at >= $2 AND sf.updated_at < $3
			  AND sf.rel_path NOT LIKE '.meetings/%'
			  AND ($4::uuid IS NULL OR sf.space_id = $4::uuid)
		`, orgID, prevSince, prevUntil, spaceParam).Scan(&fc); err == nil {
			prevDocs += fc
		}
	}
	if tableExists(ctx, s.pool, "public.meetings") {
		var mc int64
		if err := s.pool.QueryRow(ctx, `
			SELECT COUNT(*)::bigint FROM meetings
			WHERE org_id = $1::uuid AND updated_at >= $2 AND updated_at < $3
			  AND ($4::uuid IS NULL OR space_id = $4::uuid)
		`, orgID, prevSince, prevUntil, spaceParam).Scan(&mc); err == nil {
			prevDocs += mc
		}
	}
	if prevDocs > prev.DocumentsProcessed {
		prev.DocumentsProcessed = prevDocs
	}
	if prevHours == 0 {
		prevHours = float64(prev.DocumentsProcessed)*impactHoursPerDocument +
			float64(prev.RisksBlocked)*impactHoursPerRiskBlocked +
			float64(prev.ApprovalsDecided)*impactHoursPerApproval
	}
	prev.EstimatedHoursSaved = math.Round(prevHours*100) / 100
	return prev
}

func (s *DualLedgerService) aggregateDailySeries(
	ctx context.Context,
	orgID string,
	since, now time.Time,
	days int,
	spaceParam any,
) []DailyMetricPoint {
	// Cap daily sparkline buckets to at most 30 points (for 90d window, show trailing 30 daily points for compact charts).
	bucketDays := days
	if bucketDays < 7 {
		bucketDays = 7
	}
	if bucketDays > 30 {
		bucketDays = 30
	}
	seriesStart := now.UTC().Truncate(24*time.Hour).AddDate(0, 0, -(bucketDays - 1))
	series := make([]DailyMetricPoint, bucketDays)
	indexByDate := make(map[string]int, bucketDays)
	for i := 0; i < bucketDays; i++ {
		d := seriesStart.AddDate(0, 0, i).Format("2006-01-02")
		series[i] = DailyMetricPoint{Date: d}
		indexByDate[d] = i
	}

	querySince := seriesStart
	if since.Before(querySince) {
		querySince = seriesStart
	}

	if rows, err := s.pool.Query(ctx, `
		SELECT
			to_char(date_trunc('day', created_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS day,
			COALESCE(SUM(estimated_cost_cents), 0)::bigint,
			COALESCE(SUM(prompt_tokens + completion_tokens), 0)::bigint,
			COUNT(*)::bigint,
			COALESCE(SUM(
				CASE
					WHEN cached_tokens > 0 AND prompt_tokens > 0 AND estimated_cost_cents > 0 THEN
						GREATEST(0, ROUND(estimated_cost_cents::numeric * (cached_tokens::numeric / GREATEST(prompt_tokens + completion_tokens, 1)::numeric) * 0.5))::bigint
					ELSE 0::bigint
				END
			), 0)::bigint
		FROM llm_usage_logs
		WHERE org_id = $1::uuid
		  AND created_at >= $2
		  AND ($3::uuid IS NULL OR space_id = $3::uuid)
		GROUP BY 1
	`, orgID, querySince, spaceParam); err == nil {
		defer rows.Close()
		for rows.Next() {
			var day string
			var cost, tokens, reqs, saved int64
			if rows.Scan(&day, &cost, &tokens, &reqs, &saved) == nil {
				if idx, ok := indexByDate[day]; ok {
					series[idx].CostCents = cost
					series[idx].TotalTokens = tokens
					series[idx].Requests = reqs
					series[idx].CacheSavedCents = saved
				}
			}
		}
	}

	if rows, err := s.pool.Query(ctx, `
		SELECT
			to_char(date_trunc('day', created_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS day,
			COALESCE(SUM(CASE WHEN (impact_metrics->>'documents_processed') ~ '^[0-9]+$' THEN (impact_metrics->>'documents_processed')::bigint ELSE 0 END), 0),
			COALESCE(SUM(CASE WHEN (impact_metrics->>'approvals_decided') ~ '^[0-9]+$' THEN (impact_metrics->>'approvals_decided')::bigint ELSE 0 END), 0),
			COALESCE(SUM(CASE WHEN (
				lower(action) LIKE 'security.%' OR lower(action) LIKE 'gateway.blocked%' OR lower(action) LIKE 'budget.exceeded%'
				OR lower(action) LIKE 'auth.failed%' OR lower(action) = 'approval.rejected'
				OR (lower(action) = 'approval.decided' AND lower(COALESCE(detail->>'decision', '')) = 'rejected')
			) THEN 1 ELSE 0 END), 0)::bigint
		FROM audit_logs
		WHERE org_id = $1::uuid
		  AND created_at >= $2
		  AND ($3::uuid IS NULL OR space_id = $3::uuid)
		GROUP BY 1
	`, orgID, querySince, spaceParam); err == nil {
		defer rows.Close()
		for rows.Next() {
			var day string
			var docs, apvs, sec int64
			if rows.Scan(&day, &docs, &apvs, &sec) == nil {
				if idx, ok := indexByDate[day]; ok {
					series[idx].DocumentsProcessed = docs
					series[idx].ApprovalsDecided = apvs
					series[idx].SecurityEvents = sec
				}
			}
		}
	}

	return series
}

// ListAuditEvents queries partitioned audit_logs for executive dashboard drill-downs.
func (s *DualLedgerService) ListAuditEvents(ctx context.Context, filter AuditEventsFilter) ([]AuditEventRecord, int64, error) {
	if s == nil || s.pool == nil {
		return nil, 0, ErrDatabaseRequired
	}
	orgID := strings.TrimSpace(filter.OrgID)
	if _, err := uuid.Parse(orgID); err != nil {
		return nil, 0, fmt.Errorf("%w: invalid org_id %q", ErrInvalidInput, orgID)
	}
	days := filter.Days
	if days <= 0 {
		days = 7
	}
	if days > maxDualLedgerDays {
		days = maxDualLedgerDays
	}
	limit := filter.Limit
	if limit <= 0 {
		limit = 30
	}
	if limit > 100 {
		limit = 100
	}
	offset := filter.Offset
	if offset < 0 {
		offset = 0
	}
	since := s.now().AddDate(0, 0, -days)

	conds := []string{"l.org_id = $1::uuid", "l.created_at >= $2"}
	args := []any{orgID, since}
	if sid := strings.TrimSpace(filter.SpaceID); sid != "" {
		if _, err := uuid.Parse(sid); err != nil {
			return nil, 0, fmt.Errorf("%w: invalid space_id %q", ErrInvalidInput, sid)
		}
		args = append(args, sid)
		conds = append(conds, fmt.Sprintf("l.space_id = $%d::uuid", len(args)))
	}

	cat := strings.ToLower(strings.TrimSpace(filter.Category))
	switch cat {
	case "security":
		conds = append(conds, `(
			lower(l.action) LIKE 'security.%'
			OR lower(l.action) LIKE 'gdpr.%'
			OR lower(l.action) LIKE 'dsar.%'
			OR lower(l.action) LIKE 'auth.revoked%'
			OR lower(l.action) LIKE 'auth.disabled%'
			OR lower(l.action) LIKE 'auth.failed%'
			OR lower(l.action) LIKE 'gateway.blocked%'
			OR lower(l.action) LIKE 'gateway.local_only%'
			OR lower(l.action) LIKE 'budget.exceeded%'
			OR lower(l.action) LIKE 'kill_switch%'
			OR lower(l.action) LIKE 'skill.blocked%'
			OR lower(l.action) = 'approval.rejected'
			OR (lower(l.action) = 'approval.decided' AND lower(COALESCE(l.detail->>'decision', '')) = 'rejected')
			OR lower(COALESCE(l.detail->>'severity', '')) IN ('high', 'critical', 'security')
		)`)
	case "approval":
		conds = append(conds, `(l.target_type = 'approval_request' OR lower(l.action) LIKE 'approval.%')`)
	case "impact":
		conds = append(conds, `(l.impact_metrics IS NOT NULL AND l.impact_metrics <> '{}'::jsonb)`)
	}

	whereSQL := strings.Join(conds, " AND ")
	var total int64
	if err := s.pool.QueryRow(ctx, "SELECT COUNT(*)::bigint FROM audit_logs l WHERE "+whereSQL, args...).Scan(&total); err != nil {
		return nil, 0, fmt.Errorf("ops: count audit events: %w", err)
	}

	args = append(args, limit, offset)
	rows, err := s.pool.Query(ctx, fmt.Sprintf(`
		SELECT
			l.id,
			COALESCE(l.space_id::text, ''),
			COALESCE(sp.slug, ''),
			l.actor_type,
			l.actor_id,
			COALESCE(NULLIF(u.display_name, ''), u.username, ''),
			l.action,
			COALESCE(l.target_type, ''),
			COALESCE(l.target_id, ''),
			l.impact_metrics,
			l.detail,
			l.created_at
		FROM audit_logs l
		LEFT JOIN spaces sp ON sp.id = l.space_id
		LEFT JOIN users u ON l.actor_type = 'user' AND l.actor_id ~ '^[0-9a-fA-F-]{36}$' AND u.id = l.actor_id::uuid
		WHERE %s
		ORDER BY l.created_at DESC, l.id DESC
		LIMIT $%d OFFSET $%d
	`, whereSQL, len(args)-1, len(args)), args...)
	if err != nil {
		return nil, 0, fmt.Errorf("ops: list audit events: %w", err)
	}
	defer rows.Close()

	items := make([]AuditEventRecord, 0)
	for rows.Next() {
		var rec AuditEventRecord
		var rawImpact, rawDetail []byte
		if err := rows.Scan(
			&rec.ID, &rec.SpaceID, &rec.SpaceSlug,
			&rec.ActorType, &rec.ActorID, &rec.ActorName,
			&rec.Action, &rec.TargetType, &rec.TargetID,
			&rawImpact, &rawDetail, &rec.CreatedAt,
		); err != nil {
			return nil, 0, fmt.Errorf("ops: scan audit event: %w", err)
		}
		if len(rawImpact) > 0 {
			_ = json.Unmarshal(rawImpact, &rec.ImpactMetrics)
		}
		if len(rawDetail) > 0 {
			_ = json.Unmarshal(rawDetail, &rec.Detail)
		}
		rec.Category = classifyAuditCategory(rec.Action, rec.Detail)
		items = append(items, rec)
	}
	if err := rows.Err(); err != nil {
		return nil, 0, fmt.Errorf("ops: iterate audit events: %w", err)
	}
	return items, total, nil
}

// CountFailedWorkflowRuns24h safely counts recent workflow run failures via to_regclass (AST-safe).
func (s *DualLedgerService) CountFailedWorkflowRuns24h(ctx context.Context, orgID string) int64 {
	if s == nil || s.pool == nil || !tableExists(ctx, s.pool, "public.workflow_runs") {
		return 0
	}
	var cnt int64
	_ = s.pool.QueryRow(ctx, `
		SELECT COUNT(*)::bigint
		FROM workflow_runs
		WHERE org_id = $1::uuid
		  AND status = 'failed'
		  AND COALESCE(finished_at, updated_at) >= now() - interval '24 hours'
	`, orgID).Scan(&cnt)
	return cnt
}

// BuildExecutiveBrief builds a deterministic zero-token executive briefing and anomaly radar.
func BuildExecutiveBrief(rep DualLedgerReport, gov GovernanceHealthSummary) ExecutiveBrief {
	brief := ExecutiveBrief{
		GeneratedAt:  rep.GeneratedAt,
		Days:         rep.Days,
		HighlightsZH: make([]string, 0, 4),
		HighlightsEN: make([]string, 0, 4),
		Alerts:       make([]ExecutiveBriefAlert, 0, 4),
	}

	costAmt := float64(rep.CostLedger.TotalCostCents) / 100.0
	savedAmt := float64(rep.CostLedger.CacheSavedCents) / 100.0
	brief.HeadlineZH = fmt.Sprintf(
		"近 %d 天累计处理 %d 份资料/会议、拦截 %d 次风险，预计节省 %.1f 小时；模型总消耗 %s %.2f。",
		rep.Days, rep.ImpactLedger.DocumentsProcessed, rep.ImpactLedger.RisksBlocked,
		rep.ImpactLedger.EstimatedHoursSaved, rep.BaseCurrency, costAmt,
	)
	brief.HeadlineEN = fmt.Sprintf(
		"Over the past %dd: %d docs/meetings processed, %d risks blocked, %.1f est. hours saved; total spend %s %.2f.",
		rep.Days, rep.ImpactLedger.DocumentsProcessed, rep.ImpactLedger.RisksBlocked,
		rep.ImpactLedger.EstimatedHoursSaved, rep.BaseCurrency, costAmt,
	)

	if rep.CostLedger.HasUsage {
		hitPct := math.Round(rep.CostLedger.CacheHitRatio * 100)
		localPct := math.Round(rep.CostLedger.LocalRatio * 100)
		brief.HighlightsZH = append(brief.HighlightsZH,
			fmt.Sprintf("缓存命中率 %.0f%%（已省 %s %.2f），本地算力占比 %.0f%%。", hitPct, rep.BaseCurrency, savedAmt, localPct),
		)
		brief.HighlightsEN = append(brief.HighlightsEN,
			fmt.Sprintf("Cache hit ratio %.0f%% (%s %.2f saved); local compute share %.0f%%.", hitPct, rep.BaseCurrency, savedAmt, localPct),
		)
	} else {
		brief.HighlightsZH = append(brief.HighlightsZH, "当前统计窗口内尚无模型调用消耗，系统处于零云端成本待命状态。")
		brief.HighlightsEN = append(brief.HighlightsEN, "No LLM usage recorded in this window; operating at zero cloud inference cost.")
	}

	if rep.ImpactLedger.ApprovalsDecided > 0 {
		brief.HighlightsZH = append(brief.HighlightsZH,
			fmt.Sprintf("已完成 %d 项拍板（批准 %d / 拒绝 %d），平均响应 %.1f 分钟。",
				rep.ImpactLedger.ApprovalsDecided, rep.ImpactLedger.ApprovalsApproved, rep.ImpactLedger.ApprovalsRejected, rep.ImpactLedger.AvgApprovalLatencyMin),
		)
		brief.HighlightsEN = append(brief.HighlightsEN,
			fmt.Sprintf("%d approvals decided (%d approved / %d rejected), avg latency %.1f min.",
				rep.ImpactLedger.ApprovalsDecided, rep.ImpactLedger.ApprovalsApproved, rep.ImpactLedger.ApprovalsRejected, rep.ImpactLedger.AvgApprovalLatencyMin),
		)
	}

	if gov.OverdueApprovals > 0 || gov.ExpiringSoonApprovals > 0 {
		sev := "warning"
		if gov.OverdueApprovals > 0 {
			sev = "critical"
		}
		brief.Alerts = append(brief.Alerts, ExecutiveBriefAlert{
			ID:       "approvals-sla",
			Severity: sev,
			TitleZH:  fmt.Sprintf("%d 项审批临近或超过 SLA", gov.OverdueApprovals+gov.ExpiringSoonApprovals),
			TitleEN:  fmt.Sprintf("%d approvals expiring or overdue", gov.OverdueApprovals+gov.ExpiringSoonApprovals),
			DetailZH: fmt.Sprintf("当前待拍板 %d 项（已逾期 %d / 24 小时内到期 %d），建议优先处理避免阻塞流程。", gov.PendingApprovals, gov.OverdueApprovals, gov.ExpiringSoonApprovals),
			DetailEN: fmt.Sprintf("%d pending (%d overdue / %d due within 24h). Review soon to unblock runs.", gov.PendingApprovals, gov.OverdueApprovals, gov.ExpiringSoonApprovals),
			ActionTo: "#/approvals",
		})
	} else if gov.PendingApprovals > 0 {
		brief.Alerts = append(brief.Alerts, ExecutiveBriefAlert{
			ID:       "approvals-pending",
			Severity: "info",
			TitleZH:  fmt.Sprintf("%d 项待我拍板等待处理", gov.PendingApprovals),
			TitleEN:  fmt.Sprintf("%d approvals awaiting review", gov.PendingApprovals),
			DetailZH: "可前往审批中心按风险与截止时间一键批复。",
			DetailEN: "Open Approvals to review by risk tier and SLA countdown.",
			ActionTo: "#/approvals",
		})
	}

	if rep.Deltas != nil && rep.Deltas.TotalCostPct != nil && *rep.Deltas.TotalCostPct >= 30 && rep.CostLedger.TotalCostCents > 0 {
		brief.Alerts = append(brief.Alerts, ExecutiveBriefAlert{
			ID:       "cost-spike",
			Severity: "warning",
			TitleZH:  fmt.Sprintf("模型成本环比上升 +%.0f%%", *rep.Deltas.TotalCostPct),
			TitleEN:  fmt.Sprintf("Model spend up +%.0f%% vs prior period", *rep.Deltas.TotalCostPct),
			DetailZH: "建议检查高频消耗空间与路由策略，或提升缓存与本地算力分流比例。",
			DetailEN: "Inspect top spaces and model routing, or increase caching and local compute routing.",
			ActionTo: "#/settings?tab=routing",
		})
	}

	if gov.DeadLetterJobs > 0 || gov.FailedWorkflowRuns24h > 0 {
		brief.Alerts = append(brief.Alerts, ExecutiveBriefAlert{
			ID:       "ops-failures",
			Severity: "critical",
			TitleZH:  fmt.Sprintf("后台任务/流程异常（死信 %d · 流程失败 %d）", gov.DeadLetterJobs, gov.FailedWorkflowRuns24h),
			TitleEN:  fmt.Sprintf("Background anomalies (%d dead-letter · %d failed runs)", gov.DeadLetterJobs, gov.FailedWorkflowRuns24h),
			DetailZH: "建议立即排查重试，保障自动化与索引链路稳定。",
			DetailEN: "Inspect and retry failed jobs or workflow runs to keep automations healthy.",
			ActionTo: "#/workflows",
		})
	}

	if gov.BackupStatus == "stale" || gov.BackupStatus == "none" {
		brief.Alerts = append(brief.Alerts, ExecutiveBriefAlert{
			ID:       "backup-freshness",
			Severity: "warning",
			TitleZH:  "PG17 数据备份待刷新",
			TitleEN:  "PG17 backup needs attention",
			DetailZH: "近期无最新备份记录，建议前往运维面板创建一次校验备份。",
			DetailEN: "No recent verified backup archive found. Create a backup from Ops settings.",
			ActionTo: "#/settings?tab=ops",
		})
	}

	brief.AskAIPromptZH = fmt.Sprintf(
		"请基于近 %d 天经营数据做一次深度诊断：处理文档/会议 %d 份，拦截风险 %d 次，已处理审批 %d 项（待审 %d 项），节省工时 %.1f 小时，总花费 %s %.2f（缓存省 %.2f，安全事件 %d 次，死信任务 %d 个）。请指出成本优化、治理提效和审批瓶颈 3 条具体行动建议。",
		rep.Days, rep.ImpactLedger.DocumentsProcessed, rep.ImpactLedger.RisksBlocked,
		rep.ImpactLedger.ApprovalsDecided, rep.ImpactLedger.PendingApprovals,
		rep.ImpactLedger.EstimatedHoursSaved, rep.BaseCurrency, costAmt, savedAmt,
		rep.CostLedger.SecurityEvents, gov.DeadLetterJobs,
	)
	brief.AskAIPromptEN = fmt.Sprintf(
		"Diagnose our last %dd executive ledger: %d docs/meetings processed, %d risks blocked, %d approvals decided (%d pending), %.1f est. hours saved, spend %s %.2f (cache saved %.2f), %d security events, %d dead-letter jobs. Give 3 concrete recommendations on cost optimization, governance, and approval throughput.",
		rep.Days, rep.ImpactLedger.DocumentsProcessed, rep.ImpactLedger.RisksBlocked,
		rep.ImpactLedger.ApprovalsDecided, rep.ImpactLedger.PendingApprovals,
		rep.ImpactLedger.EstimatedHoursSaved, rep.BaseCurrency, costAmt, savedAmt,
		rep.CostLedger.SecurityEvents, gov.DeadLetterJobs,
	)

	return brief
}

func pctDeltaInt(cur, prev int64) *float64 {
	if prev <= 0 {
		return nil
	}
	v := math.Round(((float64(cur)-float64(prev))/float64(prev))*1000) / 10
	return &v
}

func pctDeltaFloat(cur, prev float64) *float64 {
	if prev <= 0 {
		return nil
	}
	v := math.Round(((cur-prev)/prev)*1000) / 10
	return &v
}

func classifyAuditCategory(action string, detail map[string]any) string {
	lower := strings.ToLower(strings.TrimSpace(action))
	if strings.HasPrefix(lower, "security.") ||
		strings.HasPrefix(lower, "gdpr.") ||
		strings.HasPrefix(lower, "dsar.") ||
		strings.HasPrefix(lower, "auth.revoked") ||
		strings.HasPrefix(lower, "auth.disabled") ||
		strings.HasPrefix(lower, "auth.failed") ||
		strings.HasPrefix(lower, "gateway.blocked") ||
		strings.HasPrefix(lower, "gateway.local_only") ||
		strings.HasPrefix(lower, "budget.exceeded") ||
		strings.HasPrefix(lower, "kill_switch") ||
		strings.HasPrefix(lower, "skill.blocked") {
		return "security"
	}
	if strings.HasPrefix(lower, "approval.") {
		if lower == "approval.rejected" {
			return "security"
		}
		if detail != nil {
			if dec, ok := detail["decision"].(string); ok && strings.EqualFold(dec, "rejected") {
				return "security"
			}
		}
		return "approval"
	}
	return "impact"
}

func tableExists(ctx context.Context, pool *pgxpool.Pool, qualifiedName string) bool {
	var reg *string
	if err := pool.QueryRow(ctx, `SELECT to_regclass($1)::text`, qualifiedName).Scan(&reg); err != nil {
		return false
	}
	return reg != nil && *reg != ""
}
