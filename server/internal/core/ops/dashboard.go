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

// CostLedger represents the boss multi-currency cost & security ledger.
type CostLedger struct {
	TotalCostCents   int64           `json:"total_cost_cents"`
	TotalTokens      int64           `json:"total_tokens"`
	PromptTokens     int64           `json:"prompt_tokens"`
	CompletionTokens int64           `json:"completion_tokens"`
	CachedTokens     int64           `json:"cached_tokens"`
	TotalRequests    int64           `json:"total_requests"`
	CacheSavedCents  int64           `json:"cache_saved_cents"`
	LocalRequests    int64           `json:"local_requests"`
	LocalRatio       float64         `json:"local_ratio"`
	BySpace          []SpaceCostItem `json:"by_space"`
	ByModel          []ModelCostItem `json:"by_model"`
	SecurityEvents   int64           `json:"security_events"`
}

// ImpactLedger represents the boss business-outcome ROI (Business Impact) ledger.
type ImpactLedger struct {
	DocumentsProcessed  int64   `json:"documents_processed"`
	RisksBlocked        int64   `json:"risks_blocked"`
	ApprovalsCreated    int64   `json:"approvals_created"`
	ApprovalsDecided    int64   `json:"approvals_decided"`
	ApprovalsApproved   int64   `json:"approvals_approved"`
	ApprovalsRejected   int64   `json:"approvals_rejected"`
	PendingApprovals    int64   `json:"pending_approvals"`
	AIDraftsAccepted    int64   `json:"ai_drafts_accepted"`
	AIDraftsEdited      int64   `json:"ai_drafts_edited"`
	EstimatedHoursSaved float64 `json:"estimated_hours_saved"`
	TotalAuditEvents    int64   `json:"total_audit_events"`
}

// DualLedgerReport combines the Cost/Security Ledger and Business Outcome Impact Ledger.
type DualLedgerReport struct {
	OrgID        string     `json:"org_id"`
	BaseCurrency string     `json:"base_currency"`
	Days         int        `json:"days"`
	Since        time.Time  `json:"since"`
	GeneratedAt  time.Time  `json:"generated_at"`
	CostLedger   CostLedger `json:"cost_ledger"`
	ImpactLedger    ImpactLedger  `json:"impact_ledger"`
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
	if s == nil || s.pool == nil {
		return DualLedgerReport{}, ErrDatabaseRequired
	}
	orgID = strings.TrimSpace(orgID)
	if _, err := uuid.Parse(orgID); err != nil {
		return DualLedgerReport{}, fmt.Errorf("%w: invalid org_id %q", ErrInvalidInput, orgID)
	}
	if days <= 0 {
		days = defaultDualLedgerDays
	}
	if days > maxDualLedgerDays {
		days = maxDualLedgerDays
	}

	now := s.now()
	since := now.AddDate(0, 0, -days)

	baseCurrency := "USD"
	var dbCurrency string
	if err := s.pool.QueryRow(ctx, `SELECT base_currency FROM organizations WHERE id = $1::uuid`, orgID).Scan(&dbCurrency); err == nil {
		if trimmed := strings.ToUpper(strings.TrimSpace(dbCurrency)); trimmed != "" {
			baseCurrency = trimmed
		}
	}

	report := DualLedgerReport{
		OrgID:        orgID,
		BaseCurrency: baseCurrency,
		Days:         days,
		Since:        since,
		GeneratedAt:  now,
		CostLedger: CostLedger{
			BySpace: make([]SpaceCostItem, 0),
			ByModel: make([]ModelCostItem, 0),
		},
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
	`, orgID, since, topBreakdownLimit).Scan(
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
	if report.CostLedger.TotalRequests > 0 {
		ratio := float64(report.CostLedger.LocalRequests) / float64(report.CostLedger.TotalRequests)
		report.CostLedger.LocalRatio = math.Round(ratio*10000) / 10000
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
	`,
		orgID,
		since,
		impactHoursPerDocument,
		impactHoursPerRiskBlocked,
		impactHoursPerApproval,
		impactHoursPerDraftAccept,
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
	//    Optional module tables are guarded with to_regclass() for minimal microkernel safety.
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
		return DualLedgerReport{}, fmt.Errorf("ops: aggregate approval_requests for impact: %w", err)
	}

	report.ImpactLedger.PendingApprovals = tblPending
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
		`, orgID, since).Scan(&fileCount); err == nil {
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
		`, orgID, since).Scan(&meetingCount); err == nil {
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
		`, orgID, since).Scan(&wfSucceeded); err == nil && wfSucceeded > auditWorkflowsDone {
			hoursSaved += float64(wfSucceeded-auditWorkflowsDone) * impactHoursPerWorkflowRun
		}
	}

	report.ImpactLedger.EstimatedHoursSaved = math.Round(hoursSaved*100) / 100

	return report, nil
}

func tableExists(ctx context.Context, pool *pgxpool.Pool, qualifiedName string) bool {
	var reg *string
	if err := pool.QueryRow(ctx, `SELECT to_regclass($1)::text`, qualifiedName).Scan(&reg); err != nil {
		return false
	}
	return reg != nil && *reg != ""
}
