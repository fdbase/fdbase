package gateway

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"math/big"
	"math/bits"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// CheckBudgetLimit enforces persisted space/user monthly_budget_cents (in exact integer micro-units:
// SUM(cost_micros) >= budget_cents * 10000) and alias daily_budget_micros.
// Always scopes queries by org_id and fails closed on any database error or missing target entity.
// Returns *GatewayError with ErrCodeQuotaExceeded (HTTP 402) when a configured budget ceiling is reached.
func (s *Store) CheckBudgetLimit(ctx context.Context, orgID, spaceID, userID, model string, dailyBudgetMicros int64) error {
	orgID = strings.TrimSpace(orgID)
	if _, err := uuid.Parse(orgID); err != nil {
		return fmt.Errorf("%w: invalid org_id", ErrInvalid)
	}
	// 1. Space monthly budget (exact integer micro-units: 1 cent = 10,000 micros)
	if spID := strings.TrimSpace(spaceID); spID != "" {
		if _, err := uuid.Parse(spID); err != nil {
			return fmt.Errorf("%w: invalid space_id", ErrInvalid)
		}
		var (
			budgetCents *int64
			spentMicros int64
		)
		if err := s.pool.QueryRow(ctx, `
			SELECT s.monthly_budget_cents,
			       CASE WHEN s.monthly_budget_cents IS NOT NULL AND s.monthly_budget_cents > 0 THEN (
			           SELECT COALESCE(SUM(cost_micros), 0)::bigint
			           FROM llm_usage_logs
			           WHERE org_id = $2 AND space_id = $1
			             AND created_at >= date_trunc('month', now())
			       ) ELSE 0::bigint END
			FROM spaces s
			WHERE s.id = $1 AND s.org_id = $2
		`, spID, orgID).Scan(&budgetCents, &spentMicros); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return fmt.Errorf("%w: space not found in organization", ErrNotFound)
			}
			return fmt.Errorf("gateway: query space monthly budget: %w", err)
		}
		if budgetCents != nil && *budgetCents > 0 {
			budgetMicros := *budgetCents * 10_000
			if spentMicros >= budgetMicros {
				return NewGatewayError(ErrCodeQuotaExceeded, "space monthly LLM budget exceeded").
					WithParams(map[string]any{
						"scope":         "space",
						"spent_micros":  spentMicros,
						"budget_micros": budgetMicros,
						"spent_cents":   spentMicros / 10_000,
						"budget_cents":  *budgetCents,
					})
			}
		}
	}
	// 2. User monthly budget (exact integer micro-units: 1 cent = 10,000 micros)
	if uID := strings.TrimSpace(userID); uID != "" {
		if _, err := uuid.Parse(uID); err != nil {
			return fmt.Errorf("%w: invalid user_id", ErrInvalid)
		}
		var (
			budgetCents *int64
			spentMicros int64
		)
		if err := s.pool.QueryRow(ctx, `
			SELECT u.monthly_budget_cents,
			       CASE WHEN u.monthly_budget_cents IS NOT NULL AND u.monthly_budget_cents > 0 THEN (
			           SELECT COALESCE(SUM(cost_micros), 0)::bigint
			           FROM llm_usage_logs
			           WHERE org_id = $2 AND user_id = $1
			             AND created_at >= date_trunc('month', now())
			       ) ELSE 0::bigint END
			FROM users u
			WHERE u.id = $1 AND u.org_id = $2
		`, uID, orgID).Scan(&budgetCents, &spentMicros); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return fmt.Errorf("%w: user not found in organization", ErrNotFound)
			}
			return fmt.Errorf("gateway: query user monthly budget: %w", err)
		}
		if budgetCents != nil && *budgetCents > 0 {
			budgetMicros := *budgetCents * 10_000
			if spentMicros >= budgetMicros {
				return NewGatewayError(ErrCodeQuotaExceeded, "user monthly LLM budget exceeded").
					WithParams(map[string]any{
						"scope":         "user",
						"spent_micros":  spentMicros,
						"budget_micros": budgetMicros,
						"spent_cents":   spentMicros / 10_000,
						"budget_cents":  *budgetCents,
					})
			}
		}
	}
	// 3. Alias daily budget (in integer micro-units)
	if dailyBudgetMicros > 0 && strings.TrimSpace(model) != "" {
		var spentMicros int64
		if err := s.pool.QueryRow(ctx, `
			SELECT COALESCE(SUM(cost_micros), 0)::bigint
			FROM llm_usage_logs
			WHERE org_id = $1 AND model = $2
			  AND created_at >= date_trunc('day', now())
		`, orgID, model).Scan(&spentMicros); err != nil {
			return fmt.Errorf("gateway: query alias daily spend: %w", err)
		}
		if spentMicros >= dailyBudgetMicros {
			return NewGatewayError(ErrCodeQuotaExceeded, "model daily budget exceeded").
				WithParams(map[string]any{"scope": "alias", "spent_micros": spentMicros, "budget_micros": dailyBudgetMicros})
		}
	}
	return nil
}

// CalculateCostMicros computes exact integer micro-unit billing (1 USD/CNY = 1,000,000 micros;
// 1 cent = 10,000 micros) plus backward-compatible estimated_cost_cents.
//
// Formula invariants:
//   - BYOS runs (source = "byos_acp" | "byos_local") always record 0 micros / 0 cents.
//   - Anthropic non-overlapping input formula (Protocol == "anthropic" || PromptExcludesCache ||
//     CacheWrite5mTokens > 0 || CacheWrite1hTokens > 0):
//     prompt_tokens is uncached input; total input = prompt + cache_write_5m + cache_write_1h + cached.
//     cache_write_5m = 1.25x input rate (5/4), cache_write_1h = 2.0x input rate,
//     cache_read = cached_input rate (defaults to 0.1x input rate when unset).
//   - OpenAI / DeepSeek / Gemini overlapping formula:
//     non_cached_prompt = max(0, prompt_tokens - cached_tokens).
func CalculateCostMicros(rec UsageRecord, fxRate float64) (costMicros int64, costCents int64) {
	source := strings.ToLower(strings.TrimSpace(rec.Source))
	if source == "byos_acp" || source == "byos_local" {
		return 0, 0
	}
	if fxRate <= 0 {
		fxRate = 1.0
	}

	if rec.CostMicros != nil {
		cm := max(int64(0), *rec.CostMicros)
		cents := roundDivInt64(cm, 10_000)
		if rec.EstimatedCostCents != nil {
			cents = *rec.EstimatedCostCents
		}
		return cm, cents
	}

	promptTokens := int64(max(0, rec.PromptTokens))
	completionTokens := int64(max(0, rec.CompletionTokens))
	cachedTokens := int64(max(0, rec.CachedTokens))
	cacheWrite5m := int64(max(0, rec.CacheWrite5mTokens))
	cacheWrite1h := int64(max(0, rec.CacheWrite1hTokens))

	// Convert price_per_1m_cents -> micros_per_1m_tokens (1 cent = 10,000 micros).
	inputMicrosPer1M := int64(math.Round(rec.InputPricePer1MCents * 10_000.0))
	outputMicrosPer1M := int64(math.Round(rec.OutputPricePer1MCents * 10_000.0))
	cachedMicrosPer1M := int64(math.Round(rec.CachedInputPricePer1MCents * 10_000.0))

	if v, ok := pricingOverrideFloat(rec.PricingOverrides, "input_price_per_1m_cents"); ok {
		inputMicrosPer1M = int64(math.Round(v * 10_000.0))
	}
	if v, ok := pricingOverrideFloat(rec.PricingOverrides, "output_price_per_1m_cents"); ok {
		outputMicrosPer1M = int64(math.Round(v * 10_000.0))
	}
	if v, ok := pricingOverrideFloat(rec.PricingOverrides, "cached_input_price_per_1m_cents"); ok {
		cachedMicrosPer1M = int64(math.Round(v * 10_000.0))
	}

	isAnthropicFormula := strings.EqualFold(strings.TrimSpace(rec.Protocol), ProtocolAnthropic) ||
		rec.PromptExcludesCache || cacheWrite5m > 0 || cacheWrite1h > 0

	var (
		totalHi, totalLo uint64
		overflow128      bool
		totalBig         *big.Int
	)
	addTerm := func(tokens, rate int64) {
		if tokens <= 0 || rate <= 0 {
			return
		}
		if !overflow128 {
			hi, lo := bits.Mul64(uint64(tokens), uint64(rate))
			newLo, c1 := bits.Add64(totalLo, lo, 0)
			newHi, c2 := bits.Add64(totalHi, hi, c1)
			if c2 == 0 {
				totalHi, totalLo = newHi, newLo
				return
			}
			overflow128 = true
			totalBig = new(big.Int).SetUint64(totalHi)
			totalBig.Lsh(totalBig, 64)
			totalBig.Or(totalBig, new(big.Int).SetUint64(totalLo))
		}
		term := new(big.Int).Mul(big.NewInt(tokens), big.NewInt(rate))
		totalBig.Add(totalBig, term)
	}

	if isAnthropicFormula {
		// Anthropic: prompt_tokens excludes cache creation and cache read tokens by default.
		// If PromptIncludesCache is explicitly set (e.g. legacy proxy compatibility where PromptTokens
		// holds the sum), subtract cache write/read counts to recover uncached input without double-charging.
		uncachedPrompt := promptTokens
		if rec.PromptIncludesCache {
			uncachedPrompt = max(int64(0), promptTokens-cacheWrite5m-cacheWrite1h-cachedTokens)
		}
		write5mRate := roundDivInt64(inputMicrosPer1M*5, 4) // 1.25x
		write1hRate := inputMicrosPer1M * 2                 // 2.0x
		readRate := cachedMicrosPer1M
		if readRate <= 0 && inputMicrosPer1M > 0 {
			readRate = roundDivInt64(inputMicrosPer1M, 10) // 0.1x
		}
		if v, ok := pricingOverrideFloat(rec.PricingOverrides, "cache_write_5m_price_per_1m_cents"); ok {
			write5mRate = int64(math.Round(v * 10_000.0))
		}
		if v, ok := pricingOverrideFloat(rec.PricingOverrides, "cache_write_1h_price_per_1m_cents"); ok {
			write1hRate = int64(math.Round(v * 10_000.0))
		}

		addTerm(uncachedPrompt, inputMicrosPer1M)
		addTerm(cacheWrite5m, write5mRate)
		addTerm(cacheWrite1h, write1hRate)
		addTerm(cachedTokens, readRate)
		addTerm(completionTokens, outputMicrosPer1M)
	} else {
		if cachedTokens > promptTokens && promptTokens > 0 {
			cachedTokens = promptTokens
		}
		nonCachedPrompt := max(int64(0), promptTokens-cachedTokens)
		addTerm(nonCachedPrompt, inputMicrosPer1M)
		addTerm(cachedTokens, cachedMicrosPer1M)
		addTerm(completionTokens, outputMicrosPer1M)
	}

	// origMicros = round(totalWeighted / 1_000_000)
	const microDenom = uint64(1_000_000)
	var origMicros int64
	if !overflow128 {
		sumLo, c := bits.Add64(totalLo, microDenom/2, 0)
		sumHi, c2 := bits.Add64(totalHi, 0, c)
		if c2 == 0 && sumHi < microDenom {
			q, _ := bits.Div64(sumHi, sumLo, microDenom)
			origMicros = int64(q)
		} else {
			totalBig = new(big.Int).SetUint64(totalHi)
			totalBig.Lsh(totalBig, 64)
			totalBig.Or(totalBig, new(big.Int).SetUint64(totalLo))
			overflow128 = true
		}
	}
	if overflow128 {
		denom := big.NewInt(1_000_000)
		halfDenom := big.NewInt(500_000)
		origMicrosBig := new(big.Int).Add(totalBig, halfDenom)
		origMicrosBig.Quo(origMicrosBig, denom)
		origMicros = origMicrosBig.Int64()
	}

	// Apply FX rate cleanly via scaled integer arithmetic (1e8 precision matching NUMERIC(18,8)).
	if fxRate == 1.0 {
		costMicros = origMicros
	} else {
		const fxDenom = uint64(100_000_000)
		fxScaled := int64(math.Round(fxRate * 100_000_000.0))
		if origMicros >= 0 && fxScaled >= 0 {
			hi, lo := bits.Mul64(uint64(origMicros), uint64(fxScaled))
			sumLo, c := bits.Add64(lo, fxDenom/2, 0)
			sumHi, c2 := bits.Add64(hi, 0, c)
			if c2 == 0 && sumHi < fxDenom {
				q, _ := bits.Div64(sumHi, sumLo, fxDenom)
				costMicros = int64(q)
			} else {
				prod := new(big.Int).Mul(big.NewInt(origMicros), big.NewInt(fxScaled))
				prod.Add(prod, big.NewInt(50_000_000))
				prod.Quo(prod, big.NewInt(100_000_000))
				costMicros = prod.Int64()
			}
		} else {
			prod := new(big.Int).Mul(big.NewInt(origMicros), big.NewInt(fxScaled))
			prod.Add(prod, big.NewInt(50_000_000))
			prod.Quo(prod, big.NewInt(100_000_000))
			costMicros = prod.Int64()
		}
	}

	costCents = roundDivInt64(costMicros, 10_000)
	if rec.EstimatedCostCents != nil {
		costCents = *rec.EstimatedCostCents
	}
	return costMicros, costCents
}

func roundDivInt64(n, d int64) int64 {
	if d <= 0 || n <= 0 {
		return 0
	}
	return (n + d/2) / d
}

func pricingOverrideFloat(overrides map[string]any, key string) (float64, bool) {
	if len(overrides) == 0 {
		return 0, false
	}
	raw, ok := overrides[key]
	if !ok {
		return 0, false
	}
	switch v := raw.(type) {
	case float64:
		return v, true
	case int:
		return float64(v), true
	case int64:
		return float64(v), true
	case json.Number:
		if f, err := v.Float64(); err == nil {
			return f, true
		}
	}
	return 0, false
}

func normalizeLedgerCurrency(raw string) string {
	switch strings.ToUpper(strings.TrimSpace(raw)) {
	case "CNY":
		return "CNY"
	default:
		return "USD"
	}
}

// RecordUsage converts 6-dimensional token costs into integer micro-units + backward-compatible
// cents using FXRate (or DefaultFXRate when FXRate <= 0) and writes a row to llm_usage_logs.
func (s *Store) RecordUsage(ctx context.Context, rec UsageRecord) error {
	if _, err := uuid.Parse(strings.TrimSpace(rec.OrgID)); err != nil {
		return fmt.Errorf("%w: invalid org_id", ErrInvalid)
	}

	origCurrency := normalizeLedgerCurrency(rec.OriginalCurrency)

	baseCurrency := strings.ToUpper(strings.TrimSpace(rec.BaseCurrency))
	if baseCurrency == "" {
		baseCurrency = s.orgBaseCurrency(ctx, rec.OrgID)
	}

	fxRate := rec.FXRate
	if fxRate <= 0 {
		fxRate = DefaultFXRate(origCurrency, baseCurrency)
	}

	source := strings.TrimSpace(rec.Source)
	if source == "" {
		source = "gateway"
	}

	promptTokens := max(0, rec.PromptTokens)
	completionTokens := max(0, rec.CompletionTokens)
	cachedTokens := max(0, rec.CachedTokens)
	reasoningTokens := max(0, rec.ReasoningTokens)
	cacheWrite5mTokens := max(0, rec.CacheWrite5mTokens)
	cacheWrite1hTokens := max(0, rec.CacheWrite1hTokens)

	isAnthropicFormula := strings.EqualFold(strings.TrimSpace(rec.Protocol), ProtocolAnthropic) ||
		rec.PromptExcludesCache || cacheWrite5mTokens > 0 || cacheWrite1hTokens > 0
	if !isAnthropicFormula && cachedTokens > promptTokens && promptTokens > 0 {
		cachedTokens = promptTokens
	}

	costMicros, costCents := CalculateCostMicros(rec, fxRate)

	createdAt := rec.CreatedAt
	if createdAt.IsZero() {
		createdAt = time.Now().UTC()
	}

	_, err := s.pool.Exec(ctx, `
		INSERT INTO llm_usage_logs (
			created_at, org_id, user_id, space_id, conversation_id, run_id,
			provider_id, model, source,
			prompt_tokens, completion_tokens, cached_tokens,
			reasoning_tokens, cache_write_5m_tokens, cache_write_1h_tokens,
			original_currency, fx_rate_snapshot, cost_micros, estimated_cost_cents,
			is_estimated, latency_ms
		) VALUES (
			$1, $2, $3, $4, $5, $6,
			$7, $8, $9,
			$10, $11, $12,
			$13, $14, $15,
			$16, $17, $18, $19,
			$20, $21
		)
	`,
		createdAt,
		rec.OrgID,
		nullableUUID(rec.UserID),
		nullableUUID(rec.SpaceID),
		nullableUUID(rec.ConversationID),
		nullableUUID(rec.RunID),
		nullableUUID(rec.ProviderID),
		rec.Model,
		source,
		promptTokens,
		completionTokens,
		cachedTokens,
		reasoningTokens,
		cacheWrite5mTokens,
		cacheWrite1hTokens,
		origCurrency,
		fxRate,
		costMicros,
		costCents,
		rec.IsEstimated,
		max(0, rec.LatencyMS),
	)
	if err != nil {
		return fmt.Errorf("gateway: record llm usage: %w", err)
	}
	return nil
}

// UsageSummary aggregates cost, 6-dim token counts, and estimated prompt-cache savings over the past N days
// grouped by space, model, and original billing currency.
func (s *Store) UsageSummary(ctx context.Context, orgID string, days int) (UsageSummaryReport, error) {
	if _, err := uuid.Parse(strings.TrimSpace(orgID)); err != nil {
		return UsageSummaryReport{}, fmt.Errorf("%w: invalid org_id", ErrInvalid)
	}
	if days <= 0 {
		days = 30
	}
	if days > 3650 {
		days = 3650
	}

	report := UsageSummaryReport{
		OrgID:        orgID,
		BaseCurrency: s.orgBaseCurrency(ctx, orgID),
		Days:         days,
		BySpace:      make([]SpaceUsageSummary, 0),
		ByModel:      make([]ModelUsageSummary, 0),
		ByCurrency:   make([]CurrencyUsageSummary, 0),
	}

	const baseCTE = `
		WITH scoped AS (
			SELECT
				u.space_id,
				u.model,
				u.original_currency,
				u.prompt_tokens::bigint AS prompt_tokens,
				u.completion_tokens::bigint AS completion_tokens,
				u.cached_tokens::bigint AS cached_tokens,
				u.reasoning_tokens::bigint AS reasoning_tokens,
				u.cache_write_5m_tokens::bigint AS cache_write_5m_tokens,
				u.cache_write_1h_tokens::bigint AS cache_write_1h_tokens,
				u.cost_micros::bigint AS cost_micros,
				u.estimated_cost_cents::bigint AS estimated_cost_cents,
				COALESCE(
					GREATEST(
						0,
						ROUND(
							(u.cached_tokens::numeric * GREATEST(0, ma.input_price_per_1m_cents - ma.cached_input_price_per_1m_cents) / 1000000.0)
							* u.fx_rate_snapshot
						)
					)::bigint,
					0
				) AS cache_saved_cents
			FROM llm_usage_logs u
			LEFT JOIN LATERAL (
				SELECT input_price_per_1m_cents, cached_input_price_per_1m_cents
				FROM model_aliases m
				WHERE m.org_id = u.org_id
				  AND (m.upstream_model = u.model OR m.alias = u.model)
				ORDER BY (m.provider_id = u.provider_id) DESC, m.updated_at DESC
				LIMIT 1
			) ma ON true
			WHERE u.org_id = $1
			  AND u.created_at >= now() - make_interval(days => $2)
		)
	`

	// Totals
	if err := s.pool.QueryRow(ctx, baseCTE+`
		SELECT
			COUNT(*)::bigint,
			COALESCE(SUM(prompt_tokens), 0)::bigint,
			COALESCE(SUM(completion_tokens), 0)::bigint,
			COALESCE(SUM(cached_tokens), 0)::bigint,
			COALESCE(SUM(reasoning_tokens), 0)::bigint,
			COALESCE(SUM(prompt_tokens + completion_tokens), 0)::bigint,
			COALESCE(SUM(cost_micros), 0)::bigint,
			COALESCE(SUM(estimated_cost_cents), 0)::bigint,
			COALESCE(SUM(cache_saved_cents), 0)::bigint
		FROM scoped
	`, orgID, days).Scan(
		&report.TotalRequests,
		&report.TotalPromptTokens,
		&report.TotalCompletionTokens,
		&report.TotalCachedTokens,
		&report.TotalReasoningTokens,
		&report.TotalTokens,
		&report.TotalCostMicros,
		&report.TotalCostCents,
		&report.CacheSavedCents,
	); err != nil {
		return UsageSummaryReport{}, fmt.Errorf("gateway: usage summary totals: %w", err)
	}

	// By space
	spaceRows, err := s.pool.Query(ctx, baseCTE+`
		SELECT
			COALESCE(space_id::text, '') AS space_id,
			COUNT(*)::bigint,
			COALESCE(SUM(prompt_tokens), 0)::bigint,
			COALESCE(SUM(completion_tokens), 0)::bigint,
			COALESCE(SUM(cached_tokens), 0)::bigint,
			COALESCE(SUM(reasoning_tokens), 0)::bigint,
			COALESCE(SUM(cache_write_5m_tokens), 0)::bigint,
			COALESCE(SUM(cache_write_1h_tokens), 0)::bigint,
			COALESCE(SUM(prompt_tokens + completion_tokens), 0)::bigint,
			COALESCE(SUM(cost_micros), 0)::bigint,
			COALESCE(SUM(estimated_cost_cents), 0)::bigint,
			COALESCE(SUM(cache_saved_cents), 0)::bigint
		FROM scoped
		GROUP BY COALESCE(space_id::text, '')
		ORDER BY SUM(estimated_cost_cents) DESC, space_id ASC
	`, orgID, days)
	if err != nil {
		return UsageSummaryReport{}, fmt.Errorf("gateway: usage summary by space: %w", err)
	}
	defer spaceRows.Close()
	for spaceRows.Next() {
		var item SpaceUsageSummary
		if err := spaceRows.Scan(
			&item.SpaceID, &item.Requests, &item.PromptTokens, &item.CompletionTokens,
			&item.CachedTokens, &item.ReasoningTokens, &item.CacheWrite5mTokens, &item.CacheWrite1hTokens,
			&item.TotalTokens, &item.CostMicros, &item.CostCents, &item.CacheSavedCents,
		); err != nil {
			return UsageSummaryReport{}, err
		}
		report.BySpace = append(report.BySpace, item)
	}
	if err := spaceRows.Err(); err != nil {
		return UsageSummaryReport{}, err
	}

	// By model
	modelRows, err := s.pool.Query(ctx, baseCTE+`
		SELECT
			model,
			original_currency,
			COUNT(*)::bigint,
			COALESCE(SUM(prompt_tokens), 0)::bigint,
			COALESCE(SUM(completion_tokens), 0)::bigint,
			COALESCE(SUM(cached_tokens), 0)::bigint,
			COALESCE(SUM(reasoning_tokens), 0)::bigint,
			COALESCE(SUM(cache_write_5m_tokens), 0)::bigint,
			COALESCE(SUM(cache_write_1h_tokens), 0)::bigint,
			COALESCE(SUM(prompt_tokens + completion_tokens), 0)::bigint,
			COALESCE(SUM(cost_micros), 0)::bigint,
			COALESCE(SUM(estimated_cost_cents), 0)::bigint,
			COALESCE(SUM(cache_saved_cents), 0)::bigint
		FROM scoped
		GROUP BY model, original_currency
		ORDER BY SUM(estimated_cost_cents) DESC, model ASC
	`, orgID, days)
	if err != nil {
		return UsageSummaryReport{}, fmt.Errorf("gateway: usage summary by model: %w", err)
	}
	defer modelRows.Close()
	for modelRows.Next() {
		var item ModelUsageSummary
		if err := modelRows.Scan(
			&item.Model, &item.OriginalCurrency, &item.Requests, &item.PromptTokens,
			&item.CompletionTokens, &item.CachedTokens, &item.ReasoningTokens,
			&item.CacheWrite5mTokens, &item.CacheWrite1hTokens,
			&item.TotalTokens, &item.CostMicros, &item.CostCents, &item.CacheSavedCents,
		); err != nil {
			return UsageSummaryReport{}, err
		}
		report.ByModel = append(report.ByModel, item)
	}
	if err := modelRows.Err(); err != nil {
		return UsageSummaryReport{}, err
	}

	// By original currency
	currRows, err := s.pool.Query(ctx, baseCTE+`
		SELECT
			original_currency,
			COUNT(*)::bigint,
			COALESCE(SUM(prompt_tokens + completion_tokens), 0)::bigint,
			COALESCE(SUM(cost_micros), 0)::bigint,
			COALESCE(SUM(estimated_cost_cents), 0)::bigint
		FROM scoped
		GROUP BY original_currency
		ORDER BY SUM(estimated_cost_cents) DESC, original_currency ASC
	`, orgID, days)
	if err != nil {
		return UsageSummaryReport{}, fmt.Errorf("gateway: usage summary by currency: %w", err)
	}
	defer currRows.Close()
	for currRows.Next() {
		var item CurrencyUsageSummary
		if err := currRows.Scan(&item.OriginalCurrency, &item.Requests, &item.TotalTokens, &item.CostMicros, &item.CostCents); err != nil {
			return UsageSummaryReport{}, err
		}
		report.ByCurrency = append(report.ByCurrency, item)
	}
	if err := currRows.Err(); err != nil {
		return UsageSummaryReport{}, err
	}

	// Daily time-series (UTC date buckets) for Control Plane trend visualization
	dailyRows, dErr := s.pool.Query(ctx, `
		SELECT
			to_char(u.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day_key,
			COUNT(*)::bigint,
			COALESCE(SUM(u.prompt_tokens), 0)::bigint,
			COALESCE(SUM(u.completion_tokens), 0)::bigint,
			COALESCE(SUM(u.cached_tokens), 0)::bigint,
			COALESCE(SUM(u.prompt_tokens + u.completion_tokens), 0)::bigint,
			COALESCE(SUM(u.cost_micros), 0)::bigint,
			COALESCE(SUM(u.estimated_cost_cents), 0)::bigint
		FROM llm_usage_logs u
		WHERE u.org_id = $1
		  AND u.created_at >= now() - make_interval(days => $2)
		GROUP BY day_key
		ORDER BY day_key ASC
	`, orgID, days)
	if dErr == nil {
		series := make([]DailyUsagePoint, 0)
		for dailyRows.Next() {
			var pt DailyUsagePoint
			if err := dailyRows.Scan(
				&pt.Date, &pt.Requests, &pt.PromptTokens, &pt.CompletionTokens,
				&pt.CachedTokens, &pt.TotalTokens, &pt.CostMicros, &pt.CostCents,
			); err == nil {
				series = append(series, pt)
			}
		}
		dailyRows.Close()
		report.DailySeries = series
	}

	// Today's per-alias cost vs daily_budget_micros for Routing Control Plane meters
	aliasRows, aErr := s.pool.Query(ctx, `
		SELECT
			ma.alias,
			COUNT(u.id)::bigint,
			COALESCE(SUM(u.prompt_tokens + u.completion_tokens), 0)::bigint,
			COALESCE(SUM(u.cost_micros), 0)::bigint,
			ma.daily_budget_micros,
			COALESCE(ma.pricing_currency, '')
		FROM model_aliases ma
		LEFT JOIN llm_usage_logs u
			ON u.org_id = ma.org_id
			AND u.created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
			AND (u.model = ma.alias OR (u.provider_id = ma.provider_id AND u.model = ma.upstream_model))
		WHERE ma.org_id = $1
		GROUP BY ma.alias, ma.daily_budget_micros, ma.pricing_currency
		ORDER BY ma.alias ASC
	`, orgID)
	if aErr == nil {
		byAlias := make([]AliasTodayUsage, 0)
		for aliasRows.Next() {
			var item AliasTodayUsage
			if err := aliasRows.Scan(
				&item.Alias, &item.Requests, &item.TotalTokens, &item.CostMicros,
				&item.DailyBudgetMicros, &item.PricingCurrency,
			); err == nil {
				byAlias = append(byAlias, item)
			}
		}
		aliasRows.Close()
		report.ByAliasToday = byAlias
	}

	return report, nil
}

func (s *Store) orgBaseCurrency(ctx context.Context, orgID string) string {
	var cur string
	if err := s.pool.QueryRow(ctx, `SELECT base_currency FROM organizations WHERE id = $1`, orgID).Scan(&cur); err == nil {
		cur = strings.ToUpper(strings.TrimSpace(cur))
		if cur != "" {
			return cur
		}
	}
	return "USD"
}
