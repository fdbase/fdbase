package gateway

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestStorePG17_FabricColumnsOptimisticLockProbeDiscoverAnd6DimLedger(t *testing.T) {
	pool := openTestPGPool(t)
	ctx := context.Background()

	vault := newTestVault(t)
	store, err := NewStore(pool, vault)
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}

	orgID := uuid.NewString()
	orgSlug := "gw-fabric-" + orgID[:8]
	spaceID := uuid.NewString()

	if _, err := pool.Exec(ctx, `
		INSERT INTO organizations (id, slug, name, mode, base_currency)
		VALUES ($1, $2, 'Fabric Test Org', 'enterprise', 'USD')
	`, orgID, orgSlug); err != nil {
		t.Fatalf("insert test org: %v", err)
	}
	t.Cleanup(func() {
		cleanCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_, _ = pool.Exec(cleanCtx, `DELETE FROM llm_usage_logs WHERE org_id = $1`, orgID)
		_, _ = pool.Exec(cleanCtx, `DELETE FROM organizations WHERE id = $1`, orgID)
	})

	if _, err := pool.Exec(ctx, `
		INSERT INTO spaces (id, org_id, kind, slug, name, mount_path, model_policy, pii_redaction_policy, monthly_budget_cents)
		VALUES ($1, $2, 'enterprise', 'fabric-space', 'Fabric Space', 'spaces/fabric', 'any', '{"enabled":true,"mode":"route_local"}'::jsonb, 500)
	`, spaceID, orgID); err != nil {
		t.Fatalf("insert test space: %v", err)
	}

	// Mock local upstream for real Store.ProbeModel & Store.DiscoverModels
	mockUpstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Org-Secret") != "super-header-secret-999" {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"error":{"message":"missing custom header"}}`))
			return
		}
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/v1/models":
			_, _ = w.Write([]byte(`{"data":[{"id":"claude-sonnet-4-6"},{"id":"claude-opus-4-6"}]}`))
		case "/v1/messages":
			_, _ = w.Write([]byte(`{"id":"msg_probe","content":[{"type":"text","text":"ok"}],"usage":{"input_tokens":5,"output_tokens":1}}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer mockUpstream.Close()

	// 1. CreateProvider with extra_headers, compat_flags, request_options, auth_mode, protocol=anthropic.
	isLocalTrue := true
	prov, err := store.CreateProvider(ctx, CreateProviderInput{
		OrgID:          orgID,
		Slug:           "anthro-local",
		Name:           "Anthropic Local Mock",
		ProviderPreset: "anthropic",
		Protocol:       ProtocolAnthropic,
		AuthMode:       AuthModeAPIKey,
		BaseURL:        mockUpstream.URL,
		APIKey:         "sk-ant-api03-key1,sk-ant-api03-key2",
		ExtraHeaders: map[string]string{
			"X-Org-Secret": "super-header-secret-999",
		},
		CompatFlags: map[string]any{
			"supportsPromptCaching": true,
			"supportsStore":         false, // openai-only flag must be stripped!
		},
		RequestOptions: map[string]any{
			"timeout_ms":     15000,
			"cacheRetention": "long",
		},
		IsLocal: &isLocalTrue,
	})
	if err != nil {
		t.Fatalf("CreateProvider: %v", err)
	}
	if prov.Revision != 1 || prov.KeyCount != 2 || prov.AuthMode != AuthModeAPIKey {
		t.Fatalf("unexpected created provider metadata: %+v", prov)
	}
	if len(prov.ExtraHeaderKeys) != 1 || prov.ExtraHeaderKeys[0] != "X-Org-Secret" {
		t.Fatalf("expected extra_header_keys=[X-Org-Secret], got %+v", prov.ExtraHeaderKeys)
	}
	if _, hasStaleOpenAIFlag := prov.CompatFlags["supportsStore"]; hasStaleOpenAIFlag {
		t.Fatalf("expected openai-only compat flag to be stripped for anthropic: %+v", prov.CompatFlags)
	}
	if prov.CompatFlags["supportsPromptCaching"] != true {
		t.Fatalf("expected anthropic compat flag preserved: %+v", prov.CompatFlags)
	}
	if prov.RequestOptions["cacheRetention"] != "long" {
		t.Fatalf("expected request_options persisted: %+v", prov.RequestOptions)
	}
	rawJSON, _ := json.Marshal(prov)
	if strings.Contains(string(rawJSON), "super-header-secret-999") || strings.Contains(string(rawJSON), "sk-ant-api03-key1") {
		t.Fatalf("Provider JSON leaked encrypted secrets: %s", string(rawJSON))
	}

	// Verify DB column extra_headers_enc holds enc:v1 ciphertext, never plaintext.
	var encHeaders string
	if err := pool.QueryRow(ctx, `SELECT extra_headers_enc FROM model_providers WHERE id = $1`, prov.ID).Scan(&encHeaders); err != nil {
		t.Fatalf("query extra_headers_enc: %v", err)
	}
	if !strings.HasPrefix(encHeaders, "enc:v1:") || strings.Contains(encHeaders, "super-header-secret-999") {
		t.Fatalf("expected encrypted extra_headers_enc, got %q", encHeaders)
	}

	// 2. Optimistic locking on UpdateProvider: revision=1 succeeds -> revision=2; stale revision=1 -> SETTINGS_CONFLICT!
	rev1 := int64(1)
	newName := "Anthropic Local Updated"
	updated, err := store.UpdateProvider(ctx, UpdateProviderInput{
		OrgID:            orgID,
		ID:               prov.ID,
		Name:             &newName,
		ExpectedRevision: &rev1,
	})
	if err != nil {
		t.Fatalf("UpdateProvider rev=1: %v", err)
	}
	if updated.Revision != 2 || updated.Name != newName {
		t.Fatalf("expected revision=2, got %+v", updated)
	}

	_, err = store.UpdateProvider(ctx, UpdateProviderInput{
		OrgID:            orgID,
		ID:               prov.ID,
		Name:             &newName,
		ExpectedRevision: &rev1, // stale!
	})
	if ge, ok := AsGatewayError(err); !ok || ge.Code != ErrCodeSettingsConflict {
		t.Fatalf("expected SETTINGS_CONFLICT on stale revision, got %v", err)
	}

	// 3. Store.DiscoverModels & Store.ProbeModel persist discovered_models and health_status.
	discRes, err := store.DiscoverModels(ctx, orgID, prov.ID)
	if err != nil {
		t.Fatalf("Store.DiscoverModels: %v", err)
	}
	if !discRes.OK || len(discRes.Models) != 2 {
		t.Fatalf("unexpected discover result: %+v", discRes)
	}

	probeRes, err := store.ProbeModel(ctx, orgID, prov.ID, "claude-sonnet-4-6")
	if err != nil {
		t.Fatalf("Store.ProbeModel: %v", err)
	}
	if !probeRes.OK || probeRes.HealthStatus != HealthStatusHealthy {
		t.Fatalf("unexpected probe result: %+v", probeRes)
	}

	reloaded, err := store.GetProvider(ctx, orgID, prov.ID)
	if err != nil {
		t.Fatalf("GetProvider: %v", err)
	}
	if reloaded.HealthStatus != HealthStatusHealthy || reloaded.LastProbeAt == nil || reloaded.LastProbeLatencyMS == nil || len(reloaded.DiscoveredModels) != 2 {
		t.Fatalf("expected persisted probe health & discovered_models, got %+v", reloaded)
	}

	// 4. UpsertAlias with 0005 fields (fallback_chain, routing_strategy, rpm/tpm, daily_budget_micros, currency, overrides, capabilities) & DeleteAlias.
	rpm := 60
	tpm := 100000
	dailyBudget := int64(5_000_000) // $5
	alias, err := store.UpsertAlias(ctx, UpsertAliasInput{
		OrgID:                 orgID,
		Alias:                 "reasoning",
		ProviderID:            prov.ID,
		UpstreamModel:         "claude-opus-4-6",
		FallbackChain:         []FallbackTarget{{ProviderID: prov.ID, Model: "claude-sonnet-4-6"}},
		RoutingStrategy:       RoutingStrategyLatency,
		RateLimitRPM:          &rpm,
		RateLimitTPM:          &tpm,
		DailyBudgetMicros:     &dailyBudget,
		PricingCurrency:       "USD",
		PricingOverrides:      map[string]any{"cache_write_1h_price_per_1m_cents": 600.0},
		ModelCapabilities:     map[string]any{"reasoning": true, "vision": true},
		InputPricePer1MCents:  300,
		OutputPricePer1MCents: 1500,
	})
	if err != nil {
		t.Fatalf("UpsertAlias: %v", err)
	}
	if alias.RoutingStrategy != RoutingStrategyLatency || len(alias.FallbackChain) != 1 || alias.RateLimitRPM == nil || *alias.RateLimitRPM != 60 {
		t.Fatalf("unexpected alias: %+v", alias)
	}

	candidates, err := store.ResolveModelCandidates(ctx, orgID, ProtocolAnthropic, "reasoning")
	if err != nil || len(candidates) != 2 {
		t.Fatalf("expected 2 candidates (primary + fallback_chain), got len=%d err=%v", len(candidates), err)
	}

	// 5. RecordUsage 6-dim tokens + cost_micros + BudgetCheck + SpacePIIPolicy.
	if err := store.RecordUsage(ctx, UsageRecord{
		OrgID:                 orgID,
		SpaceID:               spaceID,
		ProviderID:            prov.ID,
		Model:                 "claude-opus-4-6",
		Protocol:              ProtocolAnthropic,
		PromptTokens:          100_000,
		CacheWrite5mTokens:    200_000,
		CacheWrite1hTokens:    100_000,
		CachedTokens:          500_000,
		CompletionTokens:      50_000,
		ReasoningTokens:       20_000,
		OriginalCurrency:      "USD",
		InputPricePer1MCents:  300,
		OutputPricePer1MCents: 1500,
		LatencyMS:             420,
	}); err != nil {
		t.Fatalf("RecordUsage 6-dim: %v", err)
	}

	var gotReasoning, gotW5m, gotW1h, gotCostMicros, gotCostCents int64
	if err := pool.QueryRow(ctx, `
		SELECT reasoning_tokens, cache_write_5m_tokens, cache_write_1h_tokens, cost_micros, estimated_cost_cents
		FROM llm_usage_logs
		WHERE org_id = $1 AND model = 'claude-opus-4-6'
		LIMIT 1
	`, orgID).Scan(&gotReasoning, &gotW5m, &gotW1h, &gotCostMicros, &gotCostCents); err != nil {
		t.Fatalf("query 6-dim usage row: %v", err)
	}
	if gotReasoning != 20_000 || gotW5m != 200_000 || gotW1h != 100_000 || gotCostMicros != 2_550_000 || gotCostCents != 255 {
		t.Fatalf("unexpected 6-dim DB row: reasoning=%d w5m=%d w1h=%d micros=%d cents=%d", gotReasoning, gotW5m, gotW1h, gotCostMicros, gotCostCents)
	}

	// Verify SpacePIIPolicy & CheckBudgetLimit (spent 255 < 500 -> OK; dailyBudget 2_500_000 <= 2_550_000 -> QUOTA_EXCEEDED).
	piiPol, err := store.SpacePIIPolicy(ctx, spaceID)
	if err != nil || piiPol != PIIPolicyRouteLocal {
		t.Fatalf("expected route_local space PII policy, got %q err=%v", piiPol, err)
	}
	if err := store.CheckBudgetLimit(ctx, orgID, spaceID, "", "claude-opus-4-6", 5_000_000); err != nil {
		t.Fatalf("expected under-budget check to pass, got %v", err)
	}
	if err := store.CheckBudgetLimit(ctx, orgID, spaceID, "", "claude-opus-4-6", 2_500_000); err == nil {
		t.Fatalf("expected QUOTA_EXCEEDED when daily spent 2_550_000 >= 2_500_000")
	} else if ge, ok := AsGatewayError(err); !ok || ge.Code != ErrCodeQuotaExceeded {
		t.Fatalf("expected QUOTA_EXCEEDED, got %v", err)
	}

	// 6. DeleteAlias & repeat returns ALIAS_NOT_FOUND.
	if err := store.DeleteAlias(ctx, orgID, "reasoning"); err != nil {
		t.Fatalf("DeleteAlias: %v", err)
	}
	if err := store.DeleteAlias(ctx, orgID, "reasoning"); err == nil {
		t.Fatalf("expected error on repeat DeleteAlias")
	} else if ge, ok := AsGatewayError(err); !ok || ge.Code != ErrCodeAliasNotFound {
		t.Fatalf("expected ALIAS_NOT_FOUND, got %v", err)
	}
}
