package gateway

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// ListAliases returns all configured model aliases for an organization.
func (s *Store) ListAliases(ctx context.Context, orgID string) ([]ModelAlias, error) {
	if _, err := uuid.Parse(strings.TrimSpace(orgID)); err != nil {
		return nil, fmt.Errorf("%w: invalid org_id", ErrInvalid)
	}
	rows, err := s.pool.Query(ctx, `
		SELECT ma.id::text, ma.org_id::text, ma.alias, ma.provider_id::text,
		       mp.slug, ma.upstream_model,
		       ma.fallback_provider_id::text, ma.fallback_model,
		       ma.fallback_chain, ma.routing_strategy,
		       ma.rate_limit_rpm, ma.rate_limit_tpm, ma.daily_budget_micros,
		       ma.pricing_currency, ma.pricing_overrides, ma.model_capabilities,
		       ma.embedding_dim,
		       ma.input_price_per_1m_cents::double precision,
		       ma.output_price_per_1m_cents::double precision,
		       ma.cached_input_price_per_1m_cents::double precision,
		       ma.created_at, ma.updated_at
		FROM model_aliases ma
		JOIN model_providers mp ON mp.id = ma.provider_id AND mp.org_id = ma.org_id
		WHERE ma.org_id = $1
		ORDER BY ma.alias ASC
	`, orgID)
	if err != nil {
		return nil, fmt.Errorf("gateway: list aliases: %w", err)
	}
	defer rows.Close()

	out := make([]ModelAlias, 0)
	for rows.Next() {
		a, err := scanAliasRow(rows)
		if err != nil {
			return nil, fmt.Errorf("gateway: scan alias: %w", err)
		}
		out = append(out, a)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("gateway: iterate aliases: %w", err)
	}
	return out, nil
}

// UpsertAlias inserts or updates a logical model alias (e.g. "default", "fast", "code", "embedding", "reasoning", "vision").
func (s *Store) UpsertAlias(ctx context.Context, in UpsertAliasInput) (ModelAlias, error) {
	if _, err := uuid.Parse(strings.TrimSpace(in.OrgID)); err != nil {
		return ModelAlias{}, fmt.Errorf("%w: invalid org_id", ErrInvalid)
	}
	if _, err := uuid.Parse(strings.TrimSpace(in.ProviderID)); err != nil {
		return ModelAlias{}, fmt.Errorf("%w: invalid provider_id", ErrInvalid)
	}
	alias := strings.TrimSpace(in.Alias)
	if alias == "" {
		return ModelAlias{}, fmt.Errorf("%w: alias is required", ErrInvalid)
	}
	upstreamModel := strings.TrimSpace(in.UpstreamModel)
	if upstreamModel == "" {
		return ModelAlias{}, NewGatewayError(ErrCodeInvalidModel, "upstream_model is required")
	}

	var fbProviderID any
	if in.FallbackProviderID != nil && strings.TrimSpace(*in.FallbackProviderID) != "" {
		if _, err := uuid.Parse(strings.TrimSpace(*in.FallbackProviderID)); err != nil {
			return ModelAlias{}, NewGatewayError(ErrCodeInvalidFallbackChain, "invalid fallback_provider_id")
		}
		fbProviderID = strings.TrimSpace(*in.FallbackProviderID)
	}

	// Enforce tenant ownership on primary, legacy fallback, and every fallback_chain provider_id.
	if ok, err := s.providerBelongsToOrg(ctx, in.OrgID, in.ProviderID); err != nil {
		return ModelAlias{}, mapPGError(err)
	} else if !ok {
		return ModelAlias{}, NewGatewayError(ErrCodeProviderNotFound, "provider not found in organization")
	}
	if fbStr, ok := fbProviderID.(string); ok && fbStr != "" {
		if belongs, err := s.providerBelongsToOrg(ctx, in.OrgID, fbStr); err != nil {
			return ModelAlias{}, mapPGError(err)
		} else if !belongs {
			return ModelAlias{}, NewGatewayError(ErrCodeInvalidFallbackChain, "fallback_provider_id not found in organization")
		}
	}

	chain := in.FallbackChain
	if chain == nil {
		chain = []FallbackTarget{}
	}
	for i, hop := range chain {
		if strings.TrimSpace(hop.Model) == "" {
			return ModelAlias{}, NewGatewayError(ErrCodeInvalidFallbackChain, fmt.Sprintf("fallback_chain[%d].model is required", i))
		}
		if strings.TrimSpace(hop.ProviderID) == "" && strings.TrimSpace(hop.ProviderSlug) == "" {
			return ModelAlias{}, NewGatewayError(ErrCodeInvalidFallbackChain, fmt.Sprintf("fallback_chain[%d] requires provider_id or provider_slug", i))
		}
		if strings.TrimSpace(hop.ProviderID) != "" {
			if _, err := uuid.Parse(strings.TrimSpace(hop.ProviderID)); err != nil {
				return ModelAlias{}, NewGatewayError(ErrCodeInvalidFallbackChain, fmt.Sprintf("fallback_chain[%d].provider_id must be a valid UUID", i))
			}
			if belongs, err := s.providerBelongsToOrg(ctx, in.OrgID, strings.TrimSpace(hop.ProviderID)); err != nil {
				return ModelAlias{}, mapPGError(err)
			} else if !belongs {
				return ModelAlias{}, NewGatewayError(ErrCodeInvalidFallbackChain, fmt.Sprintf("fallback_chain[%d].provider_id not found in organization", i))
			}
		}
	}
	chainJSON, err := json.Marshal(chain)
	if err != nil {
		return ModelAlias{}, NewGatewayError(ErrCodeInvalidFallbackChain, "invalid fallback_chain json").WithCause(err)
	}

	strategy := strings.ToLower(strings.TrimSpace(in.RoutingStrategy))
	if strategy == "" {
		strategy = RoutingStrategyPriority
	}
	if !IsValidRoutingStrategy(strategy) {
		return ModelAlias{}, fmt.Errorf("%w: unsupported routing_strategy %q", ErrInvalid, in.RoutingStrategy)
	}

	currency := normalizeLedgerCurrency(in.PricingCurrency)
	if strings.TrimSpace(in.PricingCurrency) != "" &&
		strings.ToUpper(strings.TrimSpace(in.PricingCurrency)) != "USD" &&
		strings.ToUpper(strings.TrimSpace(in.PricingCurrency)) != "CNY" {
		return ModelAlias{}, fmt.Errorf("%w: pricing_currency must be USD or CNY", ErrInvalid)
	}

	pricingOverrides := in.PricingOverrides
	if pricingOverrides == nil {
		pricingOverrides = map[string]any{}
	}
	pricingOverridesJSON, err := json.Marshal(pricingOverrides)
	if err != nil {
		return ModelAlias{}, fmt.Errorf("%w: invalid pricing_overrides json", ErrInvalid)
	}

	modelCaps := in.ModelCapabilities
	if modelCaps == nil {
		modelCaps = map[string]any{}
	}
	modelCapsJSON, err := json.Marshal(modelCaps)
	if err != nil {
		return ModelAlias{}, fmt.Errorf("%w: invalid model_capabilities json", ErrInvalid)
	}

	row := s.pool.QueryRow(ctx, `
		WITH upserted AS (
			INSERT INTO model_aliases (
				org_id, alias, provider_id, upstream_model,
				fallback_provider_id, fallback_model,
				fallback_chain, routing_strategy,
				rate_limit_rpm, rate_limit_tpm, daily_budget_micros,
				pricing_currency, pricing_overrides, model_capabilities,
				embedding_dim,
				input_price_per_1m_cents, output_price_per_1m_cents, cached_input_price_per_1m_cents
			) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
			ON CONFLICT (org_id, alias) DO UPDATE SET
				provider_id = EXCLUDED.provider_id,
				upstream_model = EXCLUDED.upstream_model,
				fallback_provider_id = EXCLUDED.fallback_provider_id,
				fallback_model = EXCLUDED.fallback_model,
				fallback_chain = EXCLUDED.fallback_chain,
				routing_strategy = EXCLUDED.routing_strategy,
				rate_limit_rpm = EXCLUDED.rate_limit_rpm,
				rate_limit_tpm = EXCLUDED.rate_limit_tpm,
				daily_budget_micros = EXCLUDED.daily_budget_micros,
				pricing_currency = EXCLUDED.pricing_currency,
				pricing_overrides = EXCLUDED.pricing_overrides,
				model_capabilities = EXCLUDED.model_capabilities,
				embedding_dim = EXCLUDED.embedding_dim,
				input_price_per_1m_cents = EXCLUDED.input_price_per_1m_cents,
				output_price_per_1m_cents = EXCLUDED.output_price_per_1m_cents,
				cached_input_price_per_1m_cents = EXCLUDED.cached_input_price_per_1m_cents,
				updated_at = now()
			RETURNING id, org_id, alias, provider_id, upstream_model,
			          fallback_provider_id, fallback_model,
			          fallback_chain, routing_strategy,
			          rate_limit_rpm, rate_limit_tpm, daily_budget_micros,
			          pricing_currency, pricing_overrides, model_capabilities,
			          embedding_dim,
			          input_price_per_1m_cents, output_price_per_1m_cents, cached_input_price_per_1m_cents,
			          created_at, updated_at
		)
		SELECT u.id::text, u.org_id::text, u.alias, u.provider_id::text,
		       mp.slug, u.upstream_model,
		       u.fallback_provider_id::text, u.fallback_model,
		       u.fallback_chain, u.routing_strategy,
		       u.rate_limit_rpm, u.rate_limit_tpm, u.daily_budget_micros,
		       u.pricing_currency, u.pricing_overrides, u.model_capabilities,
		       u.embedding_dim,
		       u.input_price_per_1m_cents::double precision,
		       u.output_price_per_1m_cents::double precision,
		       u.cached_input_price_per_1m_cents::double precision,
		       u.created_at, u.updated_at
		FROM upserted u
		JOIN model_providers mp ON mp.id = u.provider_id AND mp.org_id = u.org_id
	`, in.OrgID, alias, in.ProviderID, upstreamModel,
		fbProviderID, in.FallbackModel,
		chainJSON, strategy,
		in.RateLimitRPM, in.RateLimitTPM, in.DailyBudgetMicros,
		currency, pricingOverridesJSON, modelCapsJSON,
		in.EmbeddingDim,
		in.InputPricePer1MCents, in.OutputPricePer1MCents, in.CachedInputPricePer1MCents,
	)

	a, err := scanAliasRow(row)
	if err != nil {
		return ModelAlias{}, mapPGError(err)
	}
	s.InvalidateAliasCache(in.OrgID)
	return a, nil
}

func (s *Store) providerBelongsToOrg(ctx context.Context, orgID, providerID string) (bool, error) {
	var exists bool
	err := s.pool.QueryRow(ctx, `
		SELECT EXISTS(SELECT 1 FROM model_providers WHERE id = $1 AND org_id = $2)
	`, strings.TrimSpace(providerID), strings.TrimSpace(orgID)).Scan(&exists)
	if err != nil {
		return false, err
	}
	return exists, nil
}

// DeleteAlias removes a logical alias by name within an organization.
func (s *Store) DeleteAlias(ctx context.Context, orgID, alias string) error {
	if _, err := uuid.Parse(strings.TrimSpace(orgID)); err != nil {
		return fmt.Errorf("%w: invalid org_id", ErrInvalid)
	}
	tag, err := s.pool.Exec(ctx, `
		DELETE FROM model_aliases WHERE org_id = $1 AND alias = $2
	`, orgID, strings.TrimSpace(alias))
	if err != nil {
		return mapPGError(err)
	}
	if tag.RowsAffected() == 0 {
		return NewGatewayError(ErrCodeAliasNotFound, "model alias not found")
	}
	s.InvalidateAliasCache(orgID)
	return nil
}

// ResolveModel resolves an alias (e.g. "default"), "provider_slug/model", or upstream model name
// into a ResolvedModel containing the decrypted upstream provider credentials.
func (s *Store) ResolveModel(ctx context.Context, orgID, aliasOrModel string) (*ResolvedModel, error) {
	return s.ResolveModelForProtocol(ctx, orgID, "", aliasOrModel)
}

// ResolveModelForProtocol resolves a model or alias with an optional protocol preference
// when falling back to enabled organization providers.
func (s *Store) ResolveModelForProtocol(ctx context.Context, orgID, protocol, aliasOrModel string) (*ResolvedModel, error) {
	candidates, err := s.ResolveModelCandidates(ctx, orgID, protocol, aliasOrModel)
	if err != nil {
		return nil, err
	}
	if len(candidates) == 0 {
		return nil, ErrModelNotFound
	}
	return candidates[0], nil
}

// ResolveModelCandidates resolves the ordered candidate list (primary + fallback_chain + legacy fallback)
// for a requested alias or model so ProxyHandler can perform L2/L3 pre-first-chunk failover.
func (s *Store) ResolveModelCandidates(ctx context.Context, orgID, protocol, aliasOrModel string) ([]*ResolvedModel, error) {
	orgID = strings.TrimSpace(orgID)
	if _, err := uuid.Parse(orgID); err != nil {
		return nil, fmt.Errorf("%w: invalid org_id", ErrInvalid)
	}
	target := strings.TrimSpace(aliasOrModel)
	if target == "" {
		target = "default"
	}
	cacheKey := orgID + "\x00" + NormalizeProtocol(protocol) + "\x00" + target
	if s.cache != nil {
		if hit, ok := s.cache.aliasCandidates.get(cacheKey); ok {
			return cloneResolvedModelSlice(hit), nil
		}
	}

	cacheAndReturn := func(list []*ResolvedModel) ([]*ResolvedModel, error) {
		if s.cache != nil && len(list) > 0 {
			s.cache.aliasCandidates.put(cacheKey, cloneResolvedModelSlice(list))
		}
		return list, nil
	}

	// 1. Exact alias match (builds primary + fallback_chain + legacy fallback).
	if list, err := s.resolveCandidatesByAlias(ctx, orgID, target); err == nil && len(list) > 0 {
		return cacheAndReturn(list)
	} else if err != nil && !errors.Is(err, ErrNotFound) {
		return nil, err
	}

	// 2. Explicit "<provider_slug>/<model_name>" format.
	if slug, model, ok := strings.Cut(target, "/"); ok && slug != "" && model != "" {
		if res, err := s.resolveByProviderSlug(ctx, orgID, strings.ToLower(slug), model); err == nil {
			return cacheAndReturn([]*ResolvedModel{res})
		} else if !errors.Is(err, ErrNotFound) {
			return nil, err
		}
	}

	// 3. Exact upstream_model match in model_aliases with an enabled provider.
	if res, err := s.resolveByUpstreamModel(ctx, orgID, target); err == nil {
		return cacheAndReturn([]*ResolvedModel{res})
	} else if !errors.Is(err, ErrNotFound) {
		return nil, err
	}

	// 4. Fallback to first enabled provider matching protocol (or any enabled provider if protocol empty).
	if res, err := s.resolveFallbackProvider(ctx, orgID, protocol, target); err == nil {
		return cacheAndReturn([]*ResolvedModel{res})
	} else if !errors.Is(err, ErrNotFound) {
		return nil, err
	}

	return nil, ErrModelNotFound
}

func (s *Store) resolveCandidatesByAlias(ctx context.Context, orgID, alias string) ([]*ResolvedModel, error) {
	var (
		providerID     string
		upstreamModel  string
		fbProviderID   *string
		fbModel        *string
		chainRaw       []byte
		strategy       string
		rpm            *int
		tpm            *int
		dailyBudget    *int64
		pricingCurr    string
		overridesRaw   []byte
		embDim         *int
		inPrice        float64
		outPrice       float64
		cachedPrice    float64
		primaryEnabled bool
	)
	err := s.pool.QueryRow(ctx, `
		SELECT ma.provider_id::text, ma.upstream_model,
		       ma.fallback_provider_id::text, ma.fallback_model,
		       ma.fallback_chain, ma.routing_strategy,
		       ma.rate_limit_rpm, ma.rate_limit_tpm, ma.daily_budget_micros,
		       ma.pricing_currency, ma.pricing_overrides,
		       ma.embedding_dim,
		       ma.input_price_per_1m_cents::double precision,
		       ma.output_price_per_1m_cents::double precision,
		       ma.cached_input_price_per_1m_cents::double precision,
		       mp.enabled
		FROM model_aliases ma
		JOIN model_providers mp ON mp.id = ma.provider_id AND mp.org_id = ma.org_id
		WHERE ma.org_id = $1 AND ma.alias = $2
	`, orgID, alias).Scan(
		&providerID, &upstreamModel, &fbProviderID, &fbModel,
		&chainRaw, &strategy, &rpm, &tpm, &dailyBudget,
		&pricingCurr, &overridesRaw, &embDim,
		&inPrice, &outPrice, &cachedPrice, &primaryEnabled,
	)
	if err != nil {
		return nil, mapPGError(err)
	}

	dim := 0
	if embDim != nil && *embDim > 0 {
		dim = *embDim
	}
	rpmVal, tpmVal := 0, 0
	if rpm != nil && *rpm > 0 {
		rpmVal = *rpm
	}
	if tpm != nil && *tpm > 0 {
		tpmVal = *tpm
	}
	var budgetVal int64
	if dailyBudget != nil && *dailyBudget > 0 {
		budgetVal = *dailyBudget
	}
	var chain []FallbackTarget
	if len(chainRaw) > 0 {
		_ = json.Unmarshal(chainRaw, &chain)
	}
	overrides := map[string]any{}
	if len(overridesRaw) > 0 {
		_ = json.Unmarshal(overridesRaw, &overrides)
	}

	buildResolved := func(sec ProviderSecret, model string) *ResolvedModel {
		return &ResolvedModel{
			Alias:                      alias,
			UpstreamModel:              model,
			EmbeddingDim:               dim,
			Provider:                   sec.Provider,
			APIKey:                     sec.APIKey,
			ExtraHeaders:               sec.ExtraHeaders,
			FallbackChain:              append([]FallbackTarget(nil), chain...),
			RoutingStrategy:            strategy,
			RateLimitRPM:               rpmVal,
			RateLimitTPM:               tpmVal,
			DailyBudgetMicros:          budgetVal,
			PricingCurrency:            pricingCurr,
			PricingOverrides:           overrides,
			InputPricePer1MCents:       inPrice,
			OutputPricePer1MCents:      outPrice,
			CachedInputPricePer1MCents: cachedPrice,
		}
	}

	out := make([]*ResolvedModel, 0, 1+len(chain)+1)
	seen := make(map[string]struct{})
	addCandidate := func(sec ProviderSecret, model string) {
		if !sec.Provider.Enabled {
			return
		}
		key := sec.Provider.ID + "::" + model
		if _, dup := seen[key]; dup {
			return
		}
		seen[key] = struct{}{}
		out = append(out, buildResolved(sec, model))
	}

	if primaryEnabled {
		if sec, err := s.GetProviderDecrypted(ctx, orgID, providerID); err == nil {
			addCandidate(sec, upstreamModel)
		}
	}

	for _, hop := range chain {
		hopModel := strings.TrimSpace(hop.Model)
		if hopModel == "" {
			hopModel = upstreamModel
		}
		var sec ProviderSecret
		var sErr error
		if strings.TrimSpace(hop.ProviderID) != "" {
			sec, sErr = s.GetProviderDecrypted(ctx, orgID, hop.ProviderID)
		} else if strings.TrimSpace(hop.ProviderSlug) != "" {
			sec, sErr = s.getProviderDecryptedBySlug(ctx, orgID, hop.ProviderSlug)
		} else {
			continue
		}
		if sErr == nil {
			addCandidate(sec, hopModel)
		}
	}

	if fbProviderID != nil && strings.TrimSpace(*fbProviderID) != "" {
		if sec, err := s.GetProviderDecrypted(ctx, orgID, *fbProviderID); err == nil {
			model := upstreamModel
			if fbModel != nil && strings.TrimSpace(*fbModel) != "" {
				model = strings.TrimSpace(*fbModel)
			}
			addCandidate(sec, model)
		}
	}

	if len(out) == 0 {
		return nil, ErrNotFound
	}
	return out, nil
}

func (s *Store) getProviderDecryptedBySlug(ctx context.Context, orgID, slug string) (ProviderSecret, error) {
	orgID = strings.TrimSpace(orgID)
	normSlug := strings.ToLower(strings.TrimSpace(slug))
	cacheKey := orgID + ":" + normSlug
	if s.cache != nil {
		if hit, ok := s.cache.providersBySlug.get(cacheKey); ok {
			return cloneProviderSecret(hit), nil
		}
	}
	row := s.pool.QueryRow(ctx, `
		SELECT `+providerSelectCols+`
		FROM model_providers
		WHERE org_id = $1 AND slug = $2 AND enabled = true
	`, orgID, normSlug)
	p, plain, headers, err := s.scanProviderRow(row, true)
	if err != nil {
		return ProviderSecret{}, mapPGError(err)
	}
	sec := ProviderSecret{Provider: p, APIKey: plain, ExtraHeaders: headers}
	if s.cache != nil {
		s.cache.providersBySlug.put(cacheKey, cloneProviderSecret(sec))
		s.cache.providersByID.put(orgID+":"+p.ID, cloneProviderSecret(sec))
	}
	return sec, nil
}

func (s *Store) resolveByProviderSlug(ctx context.Context, orgID, slug, model string) (*ResolvedModel, error) {
	sec, err := s.getProviderDecryptedBySlug(ctx, orgID, slug)
	if err != nil {
		return nil, err
	}
	inPrice, outPrice, cachedPrice := s.lookupModelPricing(ctx, orgID, sec.Provider.ID, model)
	return &ResolvedModel{
		UpstreamModel:              model,
		Provider:                   sec.Provider,
		APIKey:                     sec.APIKey,
		ExtraHeaders:               sec.ExtraHeaders,
		PricingCurrency:            sec.Provider.PricingCurrency,
		InputPricePer1MCents:       inPrice,
		OutputPricePer1MCents:      outPrice,
		CachedInputPricePer1MCents: cachedPrice,
	}, nil
}

func (s *Store) resolveByUpstreamModel(ctx context.Context, orgID, upstreamModel string) (*ResolvedModel, error) {
	var alias string
	err := s.pool.QueryRow(ctx, `
		SELECT ma.alias
		FROM model_aliases ma
		JOIN model_providers mp ON mp.id = ma.provider_id AND mp.org_id = ma.org_id
		WHERE ma.org_id = $1 AND ma.upstream_model = $2 AND mp.enabled = true
		ORDER BY ma.created_at ASC
		LIMIT 1
	`, orgID, upstreamModel).Scan(&alias)
	if err != nil {
		return nil, mapPGError(err)
	}
	candidates, err := s.resolveCandidatesByAlias(ctx, orgID, alias)
	if err != nil || len(candidates) == 0 {
		return nil, ErrNotFound
	}
	return candidates[0], nil
}

func (s *Store) resolveFallbackProvider(ctx context.Context, orgID, protocol, model string) (*ResolvedModel, error) {
	normProto := NormalizeProtocol(protocol)
	var row pgx.Row
	if normProto != "" {
		row = s.pool.QueryRow(ctx, `
			SELECT `+providerSelectCols+`
			FROM model_providers
			WHERE org_id = $1 AND enabled = true AND protocol = $2
			ORDER BY created_at ASC
			LIMIT 1
		`, orgID, normProto)
	} else {
		row = s.pool.QueryRow(ctx, `
			SELECT `+providerSelectCols+`
			FROM model_providers
			WHERE org_id = $1 AND enabled = true
			ORDER BY created_at ASC
			LIMIT 1
		`, orgID)
	}
	p, plain, headers, err := s.scanProviderRow(row, true)
	if err != nil {
		return nil, mapPGError(err)
	}
	inPrice, outPrice, cachedPrice := s.lookupModelPricing(ctx, orgID, p.ID, model)
	return &ResolvedModel{
		UpstreamModel:              model,
		Provider:                   p,
		APIKey:                     plain,
		ExtraHeaders:               headers,
		PricingCurrency:            p.PricingCurrency,
		InputPricePer1MCents:       inPrice,
		OutputPricePer1MCents:      outPrice,
		CachedInputPricePer1MCents: cachedPrice,
	}, nil
}

func (s *Store) lookupModelPricing(ctx context.Context, orgID, providerID, model string) (inP, outP, cachedP float64) {
	_ = s.pool.QueryRow(ctx, `
		SELECT input_price_per_1m_cents::double precision,
		       output_price_per_1m_cents::double precision,
		       cached_input_price_per_1m_cents::double precision
		FROM model_aliases
		WHERE org_id = $1 AND provider_id = $2 AND (upstream_model = $3 OR alias = $3)
		LIMIT 1
	`, orgID, providerID, model).Scan(&inP, &outP, &cachedP)
	return inP, outP, cachedP
}

// SpaceModelPolicy returns the persisted model_policy ("any" or "local_only") for a space
// strictly scoped to orgID. Fails closed on invalid UUIDs, missing/cross-org space, or DB errors.
func (s *Store) SpaceModelPolicy(ctx context.Context, orgID, spaceID string) (string, error) {
	orgID = strings.TrimSpace(orgID)
	spaceID = strings.TrimSpace(spaceID)
	if _, err := uuid.Parse(orgID); err != nil {
		return "", fmt.Errorf("%w: invalid org_id", ErrInvalid)
	}
	if _, err := uuid.Parse(spaceID); err != nil {
		return "", fmt.Errorf("%w: invalid space_id", ErrInvalid)
	}
	cacheKey := orgID + ":" + spaceID
	if s.cache != nil {
		if hit, ok := s.cache.spaceModelPolicy.get(cacheKey); ok {
			return hit, nil
		}
	}
	var policy string
	err := s.pool.QueryRow(ctx, `SELECT model_policy FROM spaces WHERE id = $1 AND org_id = $2`, spaceID, orgID).Scan(&policy)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return "", ErrNotFound
		}
		return "", err
	}
	policy = strings.TrimSpace(policy)
	if policy != ModelPolicyAny && policy != ModelPolicyLocalOnly {
		return "", fmt.Errorf("%w: invalid space model_policy %q", ErrInvalid, policy)
	}
	if s.cache != nil {
		s.cache.spaceModelPolicy.put(cacheKey, policy)
	}
	return policy, nil
}

// SpacePIIPolicy returns the effective PII policy ("off" | "block" | "redact" | "route_local")
// parsed from spaces.pii_redaction_policy JSONB (e.g. {"enabled":true,"mode":"route_local"}).
func (s *Store) SpacePIIPolicy(ctx context.Context, spaceID string) (string, error) {
	spaceID = strings.TrimSpace(spaceID)
	if _, err := uuid.Parse(spaceID); err != nil {
		return PIIPolicyOff, nil
	}
	if s.cache != nil {
		if hit, ok := s.cache.spacePIIPolicy.get(spaceID); ok {
			return hit, nil
		}
	}
	var raw []byte
	err := s.pool.QueryRow(ctx, `SELECT pii_redaction_policy FROM spaces WHERE id = $1`, spaceID).Scan(&raw)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return PIIPolicyOff, nil
		}
		return PIIPolicyOff, err
	}
	policy := parseSpacePIIPolicyJSON(raw)
	if s.cache != nil {
		s.cache.spacePIIPolicy.put(spaceID, policy)
	}
	return policy, nil
}

func parseSpacePIIPolicyJSON(raw []byte) string {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed == "null" || trimmed == "{}" {
		return PIIPolicyOff
	}
	var strVal string
	if json.Unmarshal(raw, &strVal) == nil {
		return normalizePIIPolicy(strVal)
	}
	var obj struct {
		Enabled *bool  `json:"enabled"`
		Mode    string `json:"mode"`
		Action  string `json:"action"`
		Policy  string `json:"policy"`
	}
	if json.Unmarshal(raw, &obj) != nil {
		return PIIPolicyOff
	}
	if obj.Enabled != nil && !*obj.Enabled {
		return PIIPolicyOff
	}
	for _, candidate := range []string{obj.Mode, obj.Action, obj.Policy} {
		if norm := normalizePIIPolicy(candidate); norm != PIIPolicyOff {
			return norm
		}
	}
	if obj.Enabled != nil && *obj.Enabled {
		return PIIPolicyRedact
	}
	return PIIPolicyOff
}

func scanAliasRow(row rowScanner) (ModelAlias, error) {
	var (
		a            ModelAlias
		chainRaw     []byte
		overridesRaw []byte
		capsRaw      []byte
	)
	if err := row.Scan(
		&a.ID, &a.OrgID, &a.Alias, &a.ProviderID, &a.ProviderSlug, &a.UpstreamModel,
		&a.FallbackProviderID, &a.FallbackModel,
		&chainRaw, &a.RoutingStrategy,
		&a.RateLimitRPM, &a.RateLimitTPM, &a.DailyBudgetMicros,
		&a.PricingCurrency, &overridesRaw, &capsRaw,
		&a.EmbeddingDim,
		&a.InputPricePer1MCents, &a.OutputPricePer1MCents, &a.CachedInputPricePer1MCents,
		&a.CreatedAt, &a.UpdatedAt,
	); err != nil {
		return ModelAlias{}, err
	}
	a.FallbackChain = []FallbackTarget{}
	if len(chainRaw) > 0 {
		_ = json.Unmarshal(chainRaw, &a.FallbackChain)
	}
	a.PricingOverrides = map[string]any{}
	if len(overridesRaw) > 0 {
		_ = json.Unmarshal(overridesRaw, &a.PricingOverrides)
	}
	a.ModelCapabilities = map[string]any{}
	if len(capsRaw) > 0 {
		_ = json.Unmarshal(capsRaw, &a.ModelCapabilities)
	}
	return a, nil
}
