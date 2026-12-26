package gateway

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync/atomic"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

const (
	defaultPreAuthOutputTokens = 256
	maxPreAuthOutputTokens     = 4096
	reservationReleaseTimeout  = 3 * time.Second
)

// BudgetReservationInput configures a pre-authorization streaming budget check and reservation.
type BudgetReservationInput struct {
	OrgID, SpaceID, UserID, Model    string
	DailyBudgetMicros, ReserveMicros int64
}

// BudgetReserver atomically checks configured space/user/alias budget ceilings and pre-reserves
// estimated in-flight streaming cost in PostgreSQL before upstream inference begins.
type BudgetReserver interface {
	ReserveBudget(ctx context.Context, in BudgetReservationInput) (*BudgetReservation, error)
	EstimateReservationMicros(ctx context.Context, orgID string, resolved *ResolvedModel, reqBody []byte) int64
}

// BudgetReservation tracks pre-authorized in-flight micros held in llm_budget_rollups.
type BudgetReservation struct {
	pool                              *pgxpool.Pool
	orgID                             string
	scopeTypes, scopeKeys, periodKeys []string
	reservedMicros                    int64
	reservedAt                        time.Time
	settled                           atomic.Bool
}

func (r *BudgetReservation) ReservedMicros() int64 {
	if r == nil {
		return 0
	}
	return r.reservedMicros
}

// Claim atomically transfers ownership of pre-reserved micros to the final UsageRecord group-commit write.
func (r *BudgetReservation) Claim() (int64, time.Time) {
	if r == nil || r.reservedMicros <= 0 || !r.settled.CompareAndSwap(false, true) {
		return 0, time.Time{}
	}
	return r.reservedMicros, r.reservedAt
}

// Release refunds an unclaimed pre-authorization reservation on pre-response abort/upstream error.
func (r *BudgetReservation) Release(ctx context.Context) error {
	if r == nil || r.reservedMicros <= 0 || r.pool == nil || !r.settled.CompareAndSwap(false, true) {
		return nil
	}
	baseCtx := context.Background()
	if ctx != nil {
		baseCtx = context.WithoutCancel(ctx)
	}
	relCtx, cancel := context.WithTimeout(baseCtx, reservationReleaseTimeout)
	defer cancel()
	_, err := r.pool.Exec(relCtx, `
		UPDATE llm_budget_rollups AS r
		SET cost_micros = GREATEST(0, r.cost_micros - $5), updated_at = now()
		FROM UNNEST($2::text[], $3::text[], $4::text[]) AS t(scope_type, scope_key, period_key)
		WHERE r.org_id = $1::uuid AND r.scope_type = t.scope_type AND r.scope_key = t.scope_key AND r.period_key = t.period_key
	`, r.orgID, r.scopeTypes, r.scopeKeys, r.periodKeys, r.reservedMicros)
	return err
}

// EstimateReservationMicros computes a conservative pre-authorization cost reservation.
func (s *Store) EstimateReservationMicros(ctx context.Context, orgID string, resolved *ResolvedModel, reqBody []byte) int64 {
	if resolved == nil || (resolved.InputPricePer1MCents <= 0 && resolved.OutputPricePer1MCents <= 0 && len(resolved.PricingOverrides) == 0) {
		return 0
	}
	promptTokens := max(1, (len(reqBody)+3)/4)
	outputTokens := extractRequestedMaxOutputTokens(reqBody)
	if outputTokens <= 0 {
		outputTokens = defaultPreAuthOutputTokens
	} else if outputTokens > maxPreAuthOutputTokens {
		outputTokens = maxPreAuthOutputTokens
	}
	origCurrency := resolved.PricingCurrency
	if origCurrency == "" {
		origCurrency = resolved.Provider.PricingCurrency
	}
	origCurrency = normalizeLedgerCurrency(origCurrency)
	baseCurrency := "USD"
	if s != nil && strings.TrimSpace(orgID) != "" {
		baseCurrency = s.orgBaseCurrency(ctx, orgID)
	}
	micros, _ := CalculateCostMicros(UsageRecord{
		Protocol: resolved.Provider.Protocol, PromptTokens: promptTokens, CompletionTokens: outputTokens,
		OriginalCurrency: origCurrency, InputPricePer1MCents: resolved.InputPricePer1MCents,
		OutputPricePer1MCents: resolved.OutputPricePer1MCents, CachedInputPricePer1MCents: resolved.CachedInputPricePer1MCents,
		PricingOverrides: resolved.PricingOverrides,
	}, DefaultFXRate(origCurrency, baseCurrency))
	return max(int64(1), micros)
}

func extractRequestedMaxOutputTokens(reqBody []byte) int {
	if len(reqBody) == 0 {
		return 0
	}
	var p struct {
		MaxTokens           int `json:"max_tokens"`
		MaxCompletionTokens int `json:"max_completion_tokens"`
		MaxOutputTokens     int `json:"max_output_tokens"`
		GenerationConfig    *struct {
			MaxOutputTokens int `json:"maxOutputTokens"`
		} `json:"generationConfig"`
	}
	if json.Unmarshal(reqBody, &p) != nil {
		return 0
	}
	for _, v := range []int{p.MaxCompletionTokens, p.MaxOutputTokens, p.MaxTokens} {
		if v > 0 {
			return v
		}
	}
	if p.GenerationConfig != nil && p.GenerationConfig.MaxOutputTokens > 0 {
		return p.GenerationConfig.MaxOutputTokens
	}
	return 0
}

// ReserveBudget atomically verifies space/user/alias budgets under a per-org advisory lock
// and pre-reserves in.ReserveMicros in llm_budget_rollups when any budget ceiling is active.
func (s *Store) ReserveBudget(ctx context.Context, in BudgetReservationInput) (*BudgetReservation, error) {
	if s == nil || s.pool == nil {
		return nil, errors.New("gateway: database pool unavailable")
	}
	orgID, spID, uID := strings.TrimSpace(in.OrgID), strings.TrimSpace(in.SpaceID), strings.TrimSpace(in.UserID)
	if _, err := uuid.Parse(orgID); err != nil {
		return nil, fmt.Errorf("%w: invalid org_id", ErrInvalid)
	}
	if spID != "" {
		if _, err := uuid.Parse(spID); err != nil {
			return nil, fmt.Errorf("%w: invalid space_id", ErrInvalid)
		}
	}
	if uID != "" {
		if _, err := uuid.Parse(uID); err != nil {
			return nil, fmt.Errorf("%w: invalid user_id", ErrInvalid)
		}
	}
	trimmedModel := strings.TrimSpace(in.Model)
	checkAlias := in.DailyBudgetMicros > 0 && trimmedModel != ""
	reserveMicros := max(int64(0), in.ReserveMicros)
	if spID == "" && uID == "" && !checkAlias {
		return nil, nil
	}

	nowUTC := time.Now().UTC()
	monthKey, dayKey := nowUTC.Format("2006-01"), nowUTC.Format("2006-01-02")
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, fmt.Errorf("gateway: begin budget reservation tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('fdbase_gw_budget:' || $1, 0))`, orgID); err != nil {
		return nil, fmt.Errorf("gateway: acquire budget reservation lock: %w", err)
	}

	hasActiveCeiling := false
	checkEntity := func(scope, msg, query, entityID string) error {
		var budgetCents *int64
		var spentMicros int64
		if qErr := tx.QueryRow(ctx, query, entityID, orgID, monthKey).Scan(&budgetCents, &spentMicros); qErr != nil {
			if errors.Is(qErr, pgx.ErrNoRows) {
				return fmt.Errorf("%w: %s not found in organization", ErrNotFound, scope)
			}
			return fmt.Errorf("gateway: query %s monthly budget: %w", scope, qErr)
		}
		if budgetCents != nil && *budgetCents > 0 {
			hasActiveCeiling = true
			budgetMicros := *budgetCents * 10_000
			if spentMicros >= budgetMicros || (reserveMicros > 0 && spentMicros+reserveMicros > budgetMicros) {
				return NewGatewayError(ErrCodeQuotaExceeded, msg).WithParams(map[string]any{
					"scope": scope, "spent_micros": spentMicros, "reserved_micros": reserveMicros,
					"budget_micros": budgetMicros, "spent_cents": spentMicros / 10_000, "budget_cents": *budgetCents,
				})
			}
		}
		return nil
	}

	if spID != "" {
		if err := checkEntity("space", "space monthly LLM budget exceeded", `
			SELECT s.monthly_budget_cents, COALESCE(r.cost_micros, 0)::bigint
			FROM spaces s LEFT JOIN llm_budget_rollups r
			  ON r.org_id = s.org_id AND r.scope_type = 'space_month' AND r.scope_key = s.id::text AND r.period_key = $3
			WHERE s.id = $1 AND s.org_id = $2`, spID); err != nil {
			return nil, err
		}
	}
	if uID != "" {
		if err := checkEntity("user", "user monthly LLM budget exceeded", `
			SELECT u.monthly_budget_cents, COALESCE(r.cost_micros, 0)::bigint
			FROM users u LEFT JOIN llm_budget_rollups r
			  ON r.org_id = u.org_id AND r.scope_type = 'user_month' AND r.scope_key = u.id::text AND r.period_key = $3
			WHERE u.id = $1 AND u.org_id = $2`, uID); err != nil {
			return nil, err
		}
	}
	if checkAlias {
		hasActiveCeiling = true
		var spentMicros int64
		if qErr := tx.QueryRow(ctx, `
			SELECT COALESCE(cost_micros, 0)::bigint FROM llm_budget_rollups
			WHERE org_id = $1 AND scope_type = 'alias_day' AND scope_key = $2 AND period_key = $3
		`, orgID, trimmedModel, dayKey).Scan(&spentMicros); qErr != nil && !errors.Is(qErr, pgx.ErrNoRows) {
			return nil, fmt.Errorf("gateway: query alias daily spend: %w", qErr)
		}
		if spentMicros >= in.DailyBudgetMicros || (reserveMicros > 0 && spentMicros+reserveMicros > in.DailyBudgetMicros) {
			return nil, NewGatewayError(ErrCodeQuotaExceeded, "model daily budget exceeded").WithParams(map[string]any{
				"scope": "alias", "spent_micros": spentMicros, "reserved_micros": reserveMicros, "budget_micros": in.DailyBudgetMicros,
			})
		}
	}

	if !hasActiveCeiling || reserveMicros <= 0 {
		return nil, nil
	}
	scopeTypes, scopeKeys, periodKeys := (preparedUsageRow{ts: nowUTC, orgID: orgID, spaceID: spID, userID: uID, model: trimmedModel}).rollupArgs()
	if _, err := tx.Exec(ctx, `
		INSERT INTO llm_budget_rollups (
			org_id, scope_type, scope_key, period_key, request_count, prompt_tokens, completion_tokens, cached_tokens, cost_micros, cost_cents, updated_at
		)
		SELECT $1::uuid, t.scope_type, t.scope_key, t.period_key, 0, 0, 0, 0, $5, 0, now()
		FROM UNNEST($2::text[], $3::text[], $4::text[]) AS t(scope_type, scope_key, period_key)
		ORDER BY t.scope_type, t.scope_key, t.period_key
		ON CONFLICT (org_id, scope_type, scope_key, period_key) DO UPDATE SET
			cost_micros = llm_budget_rollups.cost_micros + EXCLUDED.cost_micros, updated_at = now()
	`, orgID, scopeTypes, scopeKeys, periodKeys, reserveMicros); err != nil {
		return nil, fmt.Errorf("gateway: pre-reserve llm_budget_rollups: %w", err)
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("gateway: commit budget reservation tx: %w", err)
	}
	return &BudgetReservation{
		pool: s.pool, orgID: orgID, scopeTypes: scopeTypes, scopeKeys: scopeKeys, periodKeys: periodKeys,
		reservedMicros: reserveMicros, reservedAt: nowUTC,
	}, nil
}
