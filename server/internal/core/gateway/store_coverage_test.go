package gateway

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

func TestStoreHelpers_Unit(t *testing.T) {
	if _, err := NewStore(nil, nil); err == nil {
		t.Fatalf("expected error when vault is nil")
	}

	// Nil store network policy safety
	var nilStore *Store
	nilStore.SetNetworkPolicy(NetworkPolicyConfig{AllowPrivateLAN: true})
	if cfg := nilStore.NetworkPolicy(); cfg.AllowPrivateLAN {
		t.Fatalf("nil store should return zero policy")
	}

	vault := newTestVault(t)
	s, err := NewStore(nil, vault)
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	ports := []int{22, 6379}
	s.SetNetworkPolicy(NetworkPolicyConfig{AllowPrivateLAN: true, BlockedPorts: ports})
	got := s.NetworkPolicy()
	if !got.AllowPrivateLAN || len(got.BlockedPorts) != 2 || got.BlockedPorts[0] != 22 {
		t.Fatalf("unexpected network policy: %+v", got)
	}
	got.BlockedPorts[0] = 9999
	if s.NetworkPolicy().BlockedPorts[0] != 22 {
		t.Fatalf("NetworkPolicy did not copy BlockedPorts slice")
	}

	// DefaultFXRate
	if r := DefaultFXRate("", ""); r != 1.0 {
		t.Fatalf("empty FX rate = %v", r)
	}
	if r := DefaultFXRate("USD", "USD"); r != 1.0 {
		t.Fatalf("same currency FX rate = %v", r)
	}
	if r := DefaultFXRate("USD", "CNY"); r != 7.25 {
		t.Fatalf("USD->CNY = %v", r)
	}
	if r := DefaultFXRate("UNKNOWN", "USD"); r != 1.0 {
		t.Fatalf("unknown currency = %v", r)
	}

	// MaskAPIKey & maskSingleKey
	maskCases := map[string]string{
		"":                         "",
		"abc":                      "****",
		"sk-123":                   "sk-***",
		"sk-1234567890":            "sk-***7890",
		"abcde":                    "***",
		"secretvalue9999":          "***9999",
		"sk-keyone1111,sk-keytwo2": "sk-***1111",
	}
	for in, want := range maskCases {
		if got := MaskAPIKey(in); got != want {
			t.Fatalf("MaskAPIKey(%q) = %q, want %q", in, got, want)
		}
	}
	if maskSingleKey("") != "" {
		t.Fatalf("empty maskSingleKey should be empty")
	}

	// validateBaseURL
	if err := validateBaseURL(""); err == nil {
		t.Fatalf("empty baseURL should fail")
	}
	if err := validateBaseURL("ftp://example.com"); err == nil {
		t.Fatalf("ftp scheme should fail")
	}
	if err := validateBaseURL("not-a-url"); err == nil {
		t.Fatalf("missing host should fail")
	}
	if err := validateBaseURL("https://api.example.com/v1#"); err != nil {
		t.Fatalf("valid https with # failed: %v", err)
	}

	// nullableUUID
	if nullableUUID("") != nil || nullableUUID("not-uuid") != nil {
		t.Fatalf("expected nil for empty/invalid UUID")
	}
	uid := uuid.NewString()
	if nullableUUID(" "+uid+" ") != uid {
		t.Fatalf("expected trimmed UUID")
	}

	// mapPGError
	if mapPGError(nil) != nil {
		t.Fatalf("mapPGError(nil) should be nil")
	}
	if !errors.Is(mapPGError(pgx.ErrNoRows), ErrNotFound) {
		t.Fatalf("ErrNoRows should map to ErrNotFound")
	}
	if !errors.Is(mapPGError(&pgconn.PgError{Code: "23505", ConstraintName: "uq"}), ErrConflict) {
		t.Fatalf("23505 should map to ErrConflict")
	}
	if !errors.Is(mapPGError(&pgconn.PgError{Code: "23503", ConstraintName: "fk"}), ErrNotFound) {
		t.Fatalf("23503 should map to ErrNotFound")
	}
	if !errors.Is(mapPGError(&pgconn.PgError{Code: "22P02", Message: "bad syntax"}), ErrInvalid) {
		t.Fatalf("22P02 should map to ErrInvalid")
	}
	if !errors.Is(mapPGError(&pgconn.PgError{Code: "23514", Message: "check"}), ErrInvalid) {
		t.Fatalf("23514 should map to ErrInvalid")
	}
	otherErr := errors.New("other")
	if mapPGError(otherErr) != otherErr {
		t.Fatalf("unknown error should pass through")
	}

	// roundDivInt64 & pricingOverrideFloat
	if roundDivInt64(0, 10) != 0 || roundDivInt64(10, 0) != 0 || roundDivInt64(15, 10) != 2 {
		t.Fatalf("unexpected roundDivInt64 results")
	}
	if _, ok := pricingOverrideFloat(nil, "k"); ok {
		t.Fatalf("nil overrides should return false")
	}
	ov := map[string]any{
		"f": 1.5,
		"i": 3,
		"l": int64(4),
		"n": json.Number("2.5"),
		"s": "bad",
	}
	if v, ok := pricingOverrideFloat(ov, "f"); !ok || v != 1.5 {
		t.Fatalf("float64 override failed: %v %v", v, ok)
	}
	if v, ok := pricingOverrideFloat(ov, "i"); !ok || v != 3 {
		t.Fatalf("int override failed: %v %v", v, ok)
	}
	if v, ok := pricingOverrideFloat(ov, "l"); !ok || v != 4 {
		t.Fatalf("int64 override failed: %v %v", v, ok)
	}
	if v, ok := pricingOverrideFloat(ov, "n"); !ok || v != 2.5 {
		t.Fatalf("json.Number override failed: %v %v", v, ok)
	}
	if _, ok := pricingOverrideFloat(ov, "s"); ok {
		t.Fatalf("string override should return false")
	}
	if _, ok := pricingOverrideFloat(ov, "missing"); ok {
		t.Fatalf("missing key should return false")
	}

	// parseSpacePIIPolicyJSON
	piiCases := []struct {
		raw  string
		want string
	}{
		{"", PIIPolicyOff},
		{"null", PIIPolicyOff},
		{"{}", PIIPolicyOff},
		{`"block"`, PIIPolicyBlock},
		{`{invalid`, PIIPolicyOff},
		{`{"enabled":false,"mode":"block"}`, PIIPolicyOff},
		{`{"enabled":true,"mode":"route_local"}`, PIIPolicyRouteLocal},
		{`{"action":"block"}`, PIIPolicyBlock},
		{`{"policy":"redact"}`, PIIPolicyRedact},
		{`{"enabled":true}`, PIIPolicyRedact},
		{`{"other":"x"}`, PIIPolicyOff},
	}
	for _, tc := range piiCases {
		if got := parseSpacePIIPolicyJSON([]byte(tc.raw)); got != tc.want {
			t.Fatalf("parseSpacePIIPolicyJSON(%s) = %q, want %q", tc.raw, got, tc.want)
		}
	}

	// encryptExtraHeaders edge cases
	if enc, err := s.encryptExtraHeaders(uuid.NewString(), map[string]string{"  ": "v"}); err != nil || enc != nil {
		t.Fatalf("blank keys should return nil, nil; got %v, %v", enc, err)
	}

	// CalculateCostMicros with overrides & explicit CostMicros / EstimatedCostCents
	explicitMicros := int64(55000)
	explicitCents := int64(6)
	cm, cc := CalculateCostMicros(UsageRecord{
		CostMicros:         &explicitMicros,
		EstimatedCostCents: &explicitCents,
	}, 1.0)
	if cm != 55000 || cc != 6 {
		t.Fatalf("explicit overrides failed: %d, %d", cm, cc)
	}
	cm2, _ := CalculateCostMicros(UsageRecord{
		Protocol:             ProtocolAnthropic,
		PromptTokens:         1_000_000,
		CompletionTokens:     1_000_000,
		CachedTokens:         1_000_000,
		CacheWrite5mTokens:   1_000_000,
		CacheWrite1hTokens:   1_000_000,
		ReasoningTokens:      1_000_000,
		InputPricePer1MCents: 100,
		OutputPricePer1MCents: 200,
		PricingOverrides: map[string]any{
			"cache_write_5m_price_per_1m_cents": 125.0,
			"cache_write_1h_price_per_1m_cents": 200.0,
			"reasoning_price_per_1m_cents":      300.0,
		},
	}, 1.0)
	if cm2 <= 0 {
		t.Fatalf("expected positive micro cost with overrides, got %d", cm2)
	}
}

func TestStorePG17_UpdateProviderResolveBudgetAndPolicies(t *testing.T) {
	pool := openTestPGPool(t)
	ctx := context.Background()
	vault := newTestVault(t)
	store, err := NewStore(pool, vault)
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}

	orgID := uuid.NewString()
	otherOrgID := uuid.NewString()
	spaceID := uuid.NewString()
	userID := uuid.NewString()

	if _, err := pool.Exec(ctx, `
		INSERT INTO organizations (id, slug, name, mode, base_currency)
		VALUES
			($1, $2, 'GW Cov Org 1', 'enterprise', 'USD'),
			($3, $4, 'GW Cov Org 2', 'enterprise', 'USD')
	`, orgID, "gw-cov-"+orgID[:8], otherOrgID, "gw-cov2-"+otherOrgID[:8]); err != nil {
		t.Fatalf("insert test orgs: %v", err)
	}
	t.Cleanup(func() {
		cleanCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_, _ = pool.Exec(cleanCtx, `DELETE FROM llm_usage_logs WHERE org_id IN ($1, $2)`, orgID, otherOrgID)
		_, _ = pool.Exec(cleanCtx, `DELETE FROM organizations WHERE id IN ($1, $2)`, orgID, otherOrgID)
	})

	if _, err := pool.Exec(ctx, `
		INSERT INTO spaces (id, org_id, kind, slug, name, mount_path, model_policy, pii_redaction_policy, monthly_budget_cents)
		VALUES ($1, $2, 'enterprise', 'cov-space', 'Cov Space', 'spaces/cov-space', 'any', '{"enabled":true,"mode":"route_local"}'::jsonb, 100)
	`, spaceID, orgID); err != nil {
		t.Fatalf("insert space: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO users (id, org_id, username, email, display_name, password_hash, role, monthly_budget_cents)
		VALUES ($1, $2, $3, $4, 'Cov User', 'hash', 'member', 50)
	`, userID, orgID, "cov_"+userID[:8], "cov-"+userID[:8]+"@example.com"); err != nil {
		t.Fatalf("insert user: %v", err)
	}

	// Invalid UUID validation across Store methods
	if _, err := store.ListProviders(ctx, "bad"); !errors.Is(err, ErrInvalid) {
		t.Fatalf("ListProviders bad org = %v", err)
	}
	if _, err := store.GetProvider(ctx, "bad", uuid.NewString()); !errors.Is(err, ErrInvalid) {
		t.Fatalf("GetProvider bad org = %v", err)
	}
	if _, err := store.GetProvider(ctx, orgID, "bad"); !errors.Is(err, ErrInvalid) {
		t.Fatalf("GetProvider bad id = %v", err)
	}
	if _, err := store.GetProvider(ctx, orgID, uuid.NewString()); err == nil {
		t.Fatalf("GetProvider missing should fail")
	}
	if _, err := store.GetProviderDecrypted(ctx, "bad", uuid.NewString()); !errors.Is(err, ErrInvalid) {
		t.Fatalf("GetProviderDecrypted bad org = %v", err)
	}
	if _, err := store.GetProviderDecrypted(ctx, orgID, "bad"); !errors.Is(err, ErrInvalid) {
		t.Fatalf("GetProviderDecrypted bad id = %v", err)
	}
	if _, err := store.GetProviderDecrypted(ctx, orgID, uuid.NewString()); err == nil {
		t.Fatalf("GetProviderDecrypted missing should fail")
	}
	if _, err := store.ListLocalProviders(ctx, "bad"); !errors.Is(err, ErrInvalid) {
		t.Fatalf("ListLocalProviders bad org = %v", err)
	}
	if err := store.DeleteProvider(ctx, "bad", uuid.NewString()); !errors.Is(err, ErrInvalid) {
		t.Fatalf("DeleteProvider bad org = %v", err)
	}
	if err := store.DeleteProvider(ctx, orgID, "bad"); !errors.Is(err, ErrInvalid) {
		t.Fatalf("DeleteProvider bad id = %v", err)
	}
	if _, err := store.ListAliases(ctx, "bad"); !errors.Is(err, ErrInvalid) {
		t.Fatalf("ListAliases bad org = %v", err)
	}
	if err := store.DeleteAlias(ctx, "bad", "default"); !errors.Is(err, ErrInvalid) {
		t.Fatalf("DeleteAlias bad org = %v", err)
	}
	if err := store.DeleteAlias(ctx, orgID, "nonexistent"); err == nil {
		t.Fatalf("DeleteAlias missing should fail")
	}

	// Create providers: cloud OpenAI + local Ollama + other-org provider + disabled local
	pCloud, err := store.CreateProvider(ctx, CreateProviderInput{
		OrgID:        orgID,
		Slug:         "cloud-oai",
		Name:         "Cloud OpenAI",
		Protocol:     ProtocolOpenAI,
		BaseURL:      "https://api.openai.com/v1",
		APIKey:       "sk-cloud-1111",
		ExtraHeaders: map[string]string{"X-Init": "val1", "X-Keep": "keepval"},
		CompatFlags:  map[string]any{"supports_store": false, "max_tokens_field": "max_completion_tokens"},
	})
	if err != nil {
		t.Fatalf("CreateProvider cloud: %v", err)
	}
	pLocal, err := store.CreateProvider(ctx, CreateProviderInput{
		OrgID:          orgID,
		ProviderPreset: "ollama",
		Slug:           "local-ollama",
		APIKey:         "ollama-key",
	})
	if err != nil {
		t.Fatalf("CreateProvider local: %v", err)
	}
	_, err = store.CreateProvider(ctx, CreateProviderInput{
		OrgID:          orgID,
		ProviderPreset: "ollama",
		Slug:           "local-disabled",
		Enabled:        ptr(false),
	})
	if err != nil {
		t.Fatalf("CreateProvider local disabled: %v", err)
	}
	pOtherOrg, err := store.CreateProvider(ctx, CreateProviderInput{
		OrgID:    otherOrgID,
		Slug:     "other-oai",
		Protocol: ProtocolOpenAI,
		BaseURL:  "https://api.openai.com/v1",
	})
	if err != nil {
		t.Fatalf("CreateProvider otherOrg: %v", err)
	}

	// GetProvider happy path
	gotP, err := store.GetProvider(ctx, orgID, pCloud.ID)
	if err != nil || gotP.Slug != "cloud-oai" || len(gotP.ExtraHeaderKeys) != 2 {
		t.Fatalf("GetProvider failed: %+v err=%v", gotP, err)
	}

	// ListLocalProviders returns only enabled local provider
	locals, err := store.ListLocalProviders(ctx, orgID)
	if err != nil || len(locals) != 1 || locals[0].Provider.ID != pLocal.ID || locals[0].APIKey != "ollama-key" {
		t.Fatalf("ListLocalProviders unexpected: %+v err=%v", locals, err)
	}

	// UpdateProvider: validation errors & optimistic locking
	if _, err := store.UpdateProvider(ctx, UpdateProviderInput{OrgID: "bad", ID: pCloud.ID}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("UpdateProvider bad org = %v", err)
	}
	if _, err := store.UpdateProvider(ctx, UpdateProviderInput{OrgID: orgID, ID: "bad"}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("UpdateProvider bad id = %v", err)
	}
	if _, err := store.UpdateProvider(ctx, UpdateProviderInput{OrgID: orgID, ID: uuid.NewString()}); err == nil {
		t.Fatalf("UpdateProvider missing should fail")
	}
	wrongRev := int64(999)
	if _, err := store.UpdateProvider(ctx, UpdateProviderInput{OrgID: orgID, ID: pCloud.ID, ExpectedRevision: &wrongRev}); err == nil {
		t.Fatalf("expected revision conflict")
	}
	if _, err := store.UpdateProvider(ctx, UpdateProviderInput{OrgID: orgID, ID: pCloud.ID, Protocol: ptr("bogus")}); err == nil {
		t.Fatalf("expected invalid protocol error")
	}
	if _, err := store.UpdateProvider(ctx, UpdateProviderInput{OrgID: orgID, ID: pCloud.ID, AuthMode: ptr("bogus")}); err == nil {
		t.Fatalf("expected invalid auth_mode error")
	}
	if _, err := store.UpdateProvider(ctx, UpdateProviderInput{OrgID: orgID, ID: pCloud.ID, PricingCurrency: ptr("  ")}); err == nil {
		t.Fatalf("expected empty pricing_currency error")
	}
	if _, err := store.UpdateProvider(ctx, UpdateProviderInput{OrgID: orgID, ID: pCloud.ID, BaseURL: ptr("ftp://bad")}); err == nil {
		t.Fatalf("expected invalid base_url error")
	}

	// Full UpdateProvider with ExpectedRevision, protocol switch (sanitizes compat_flags), extra header merge/remove, capabilities, request_options, discovered_models
	curRev := pCloud.Revision
	upd, err := store.UpdateProvider(ctx, UpdateProviderInput{
		OrgID:                 orgID,
		ID:                    pCloud.ID,
		ExpectedRevision:      &curRev,
		Name:                  ptr("Cloud Anthropic"),
		Protocol:              ptr(ProtocolAnthropic),
		AuthMode:              ptr(AuthModeAPIKey),
		PricingCurrency:       ptr("CNY"),
		BaseURL:               ptr("https://api.anthropic.com/v1"),
		ExtraHeaders:          map[string]string{"X-New": "newval", "X-Init": ""},
		RemoveExtraHeaderKeys: []string{"X-Keep"},
		IsLocal:               ptr(false),
		GatewayRewriteProfile: ptr("anthropic"),
		Capabilities:          map[string]any{"vision": true},
		RequestOptions:        map[string]any{"timeout_s": 30},
		DiscoveredModels:      []DiscoveredModel{{ID: "claude-3-7"}},
		Enabled:               ptr(true),
	})
	if err != nil {
		t.Fatalf("UpdateProvider full: %v", err)
	}
	if upd.Revision != curRev+1 || upd.Protocol != ProtocolAnthropic || upd.PricingCurrency != "CNY" {
		t.Fatalf("unexpected updated provider: %+v", upd)
	}
	if len(upd.ExtraHeaderKeys) != 1 || upd.ExtraHeaderKeys[0] != "X-New" {
		t.Fatalf("expected only X-New header remaining, got %v", upd.ExtraHeaderKeys)
	}

	// ClearExtraHeaders + clear APIKey + set CompatFlags explicitly
	upd2, err := store.UpdateProvider(ctx, UpdateProviderInput{
		OrgID:             orgID,
		ID:                pCloud.ID,
		APIKey:            ptr(""),
		ClearExtraHeaders: true,
		CompatFlags:       map[string]any{"supports_prompt_cache": true},
	})
	if err != nil || upd2.HasAPIKey || len(upd2.ExtraHeaderKeys) != 0 {
		t.Fatalf("UpdateProvider clear failed: %+v err=%v", upd2, err)
	}
	// Restore APIKey & OpenAI protocol for resolution tests
	if _, err := store.UpdateProvider(ctx, UpdateProviderInput{
		OrgID:        orgID,
		ID:           pCloud.ID,
		Protocol:     ptr(ProtocolOpenAI),
		APIKey:       ptr("sk-restored-9999"),
		ExtraHeaders: map[string]string{}, // empty map clears
	}); err != nil {
		t.Fatalf("UpdateProvider restore: %v", err)
	}

	// UpdateProviderProbeHealth & UpdateProviderDiscoveredModels
	if err := store.UpdateProviderProbeHealth(ctx, "bad", pCloud.ID, HealthStatusHealthy, 10, ""); !errors.Is(err, ErrInvalid) {
		t.Fatalf("bad org probe health: %v", err)
	}
	if err := store.UpdateProviderProbeHealth(ctx, orgID, "bad", HealthStatusHealthy, 10, ""); !errors.Is(err, ErrInvalid) {
		t.Fatalf("bad id probe health: %v", err)
	}
	if err := store.UpdateProviderProbeHealth(ctx, orgID, uuid.NewString(), HealthStatusHealthy, 10, ""); err == nil {
		t.Fatalf("missing provider probe health should fail")
	}
	longErr := strings.Repeat("e", 1200)
	if err := store.UpdateProviderProbeHealth(ctx, orgID, pCloud.ID, "bogus-status", -5, longErr); err != nil {
		t.Fatalf("UpdateProviderProbeHealth: %v", err)
	}
	afterHealth, _ := store.GetProvider(ctx, orgID, pCloud.ID)
	if afterHealth.HealthStatus != HealthStatusUnknown || len(afterHealth.LastProbeError) != 1000 {
		t.Fatalf("unexpected health update: status=%q errLen=%d", afterHealth.HealthStatus, len(afterHealth.LastProbeError))
	}

	if err := store.UpdateProviderDiscoveredModels(ctx, "bad", pCloud.ID, nil); !errors.Is(err, ErrInvalid) {
		t.Fatalf("bad org discovered: %v", err)
	}
	if err := store.UpdateProviderDiscoveredModels(ctx, orgID, "bad", nil); !errors.Is(err, ErrInvalid) {
		t.Fatalf("bad id discovered: %v", err)
	}
	if err := store.UpdateProviderDiscoveredModels(ctx, orgID, uuid.NewString(), nil); err == nil {
		t.Fatalf("missing provider discovered should fail")
	}
	if err := store.UpdateProviderDiscoveredModels(ctx, orgID, pCloud.ID, nil); err != nil {
		t.Fatalf("UpdateProviderDiscoveredModels nil: %v", err)
	}

	// UpsertAlias validation error cases
	badAliases := []UpsertAliasInput{
		{OrgID: "bad", ProviderID: pCloud.ID, Alias: "a", UpstreamModel: "m"},
		{OrgID: orgID, ProviderID: "bad", Alias: "a", UpstreamModel: "m"},
		{OrgID: orgID, ProviderID: pCloud.ID, Alias: "", UpstreamModel: "m"},
		{OrgID: orgID, ProviderID: pCloud.ID, Alias: "a", UpstreamModel: ""},
		{OrgID: orgID, ProviderID: pCloud.ID, Alias: "a", UpstreamModel: "m", FallbackProviderID: ptr("bad")},
		{OrgID: orgID, ProviderID: pOtherOrg.ID, Alias: "a", UpstreamModel: "m"},
		{OrgID: orgID, ProviderID: pCloud.ID, Alias: "a", UpstreamModel: "m", FallbackProviderID: ptr(pOtherOrg.ID)},
		{OrgID: orgID, ProviderID: pCloud.ID, Alias: "a", UpstreamModel: "m", FallbackChain: []FallbackTarget{{ProviderID: pLocal.ID}}},
		{OrgID: orgID, ProviderID: pCloud.ID, Alias: "a", UpstreamModel: "m", FallbackChain: []FallbackTarget{{Model: "m2"}}},
		{OrgID: orgID, ProviderID: pCloud.ID, Alias: "a", UpstreamModel: "m", FallbackChain: []FallbackTarget{{ProviderID: "bad", Model: "m2"}}},
		{OrgID: orgID, ProviderID: pCloud.ID, Alias: "a", UpstreamModel: "m", FallbackChain: []FallbackTarget{{ProviderID: pOtherOrg.ID, Model: "m2"}}},
		{OrgID: orgID, ProviderID: pCloud.ID, Alias: "a", UpstreamModel: "m", RoutingStrategy: "invalid_strat"},
		{OrgID: orgID, ProviderID: pCloud.ID, Alias: "a", UpstreamModel: "m", PricingCurrency: "EUR"},
	}
	for i, tc := range badAliases {
		if _, err := store.UpsertAlias(ctx, tc); err == nil {
			t.Fatalf("badAliases[%d] unexpectedly succeeded", i)
		}
	}

	// UpsertAlias valid with fallback chain (both provider_id and provider_slug) + rate limits + daily budget
	rpm, tpm := 60, 100000
	dailyBudget := int64(500_000) // 50 cents in micros
	embDim := 1536
	alias, err := store.UpsertAlias(ctx, UpsertAliasInput{
		OrgID:             orgID,
		Alias:             "default",
		ProviderID:        pCloud.ID,
		UpstreamModel:     "gpt-5-upstream",
		FallbackChain:     []FallbackTarget{{ProviderID: pLocal.ID, Model: "qwen3:8b"}, {ProviderSlug: "local-ollama", Model: "qwen3:14b"}},
		RoutingStrategy:   RoutingStrategyPriority,
		RateLimitRPM:      &rpm,
		RateLimitTPM:      &tpm,
		DailyBudgetMicros: &dailyBudget,
		PricingCurrency:   "USD",
		EmbeddingDim:      &embDim,
	})
	if err != nil || alias.Alias != "default" {
		t.Fatalf("UpsertAlias default failed: %+v err=%v", alias, err)
	}

	// ResolveModelCandidates:
	// 1. invalid org
	if _, err := store.ResolveModelCandidates(ctx, "bad", "", "default"); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected invalid org error, got %v", err)
	}
	// 2. empty model defaults to "default" -> returns primary + 2 fallback hops
	cands, err := store.ResolveModelCandidates(ctx, orgID, "", "")
	if err != nil || len(cands) != 3 {
		t.Fatalf("expected 3 candidates for default alias, got %d err=%v", len(cands), err)
	}
	// 3. resolveByUpstreamModel: requesting "gpt-5-upstream" directly
	resUp, err := store.ResolveModel(ctx, orgID, "gpt-5-upstream")
	if err != nil || resUp.Provider.ID != pCloud.ID || resUp.UpstreamModel != "gpt-5-upstream" {
		t.Fatalf("resolveByUpstreamModel failed: %+v err=%v", resUp, err)
	}
	// 4. resolveFallbackProvider with protocol and without protocol
	resFBProto, err := store.ResolveModelForProtocol(ctx, orgID, ProtocolOpenAI, "some-unknown-model")
	if err != nil || resFBProto.UpstreamModel != "some-unknown-model" {
		t.Fatalf("resolveFallbackProvider with protocol failed: %+v err=%v", resFBProto, err)
	}
	resFBAny, err := store.ResolveModelForProtocol(ctx, orgID, "", "another-unknown-model")
	if err != nil || resFBAny.UpstreamModel != "another-unknown-model" {
		t.Fatalf("resolveFallbackProvider any protocol failed: %+v err=%v", resFBAny, err)
	}
	// 5. ErrModelNotFound for protocol with no provider
	if _, err := store.ResolveModelForProtocol(ctx, orgID, ProtocolGemini, "gemini-2.5"); !errors.Is(err, ErrModelNotFound) {
		t.Fatalf("expected ErrModelNotFound for unconfigured protocol, got %v", err)
	}

	// DeleteAlias happy path
	if err := store.DeleteAlias(ctx, orgID, "default"); err != nil {
		t.Fatalf("DeleteAlias: %v", err)
	}

	// SpaceModelPolicy & SpacePIIPolicy
	if _, err := store.SpaceModelPolicy(ctx, "bad", spaceID); !errors.Is(err, ErrInvalid) {
		t.Fatalf("SpaceModelPolicy bad org: %v", err)
	}
	if _, err := store.SpaceModelPolicy(ctx, orgID, "bad"); !errors.Is(err, ErrInvalid) {
		t.Fatalf("SpaceModelPolicy bad space: %v", err)
	}
	if _, err := store.SpaceModelPolicy(ctx, orgID, uuid.NewString()); !errors.Is(err, ErrNotFound) {
		t.Fatalf("SpaceModelPolicy missing: %v", err)
	}
	if pol, err := store.SpaceModelPolicy(ctx, orgID, spaceID); err != nil || pol != ModelPolicyAny {
		t.Fatalf("SpaceModelPolicy = %q, %v", pol, err)
	}
	if pii, err := store.SpacePIIPolicy(ctx, "not-uuid"); err != nil || pii != PIIPolicyOff {
		t.Fatalf("SpacePIIPolicy bad uuid = %q, %v", pii, err)
	}
	if pii, err := store.SpacePIIPolicy(ctx, uuid.NewString()); err != nil || pii != PIIPolicyOff {
		t.Fatalf("SpacePIIPolicy missing = %q, %v", pii, err)
	}
	if pii, err := store.SpacePIIPolicy(ctx, spaceID); err != nil || pii != PIIPolicyRouteLocal {
		t.Fatalf("SpacePIIPolicy = %q, %v", pii, err)
	}

	// CheckBudgetLimit validation & enforcement
	if err := store.CheckBudgetLimit(ctx, "bad", "", "", "", 0); !errors.Is(err, ErrInvalid) {
		t.Fatalf("CheckBudgetLimit bad org: %v", err)
	}
	if err := store.CheckBudgetLimit(ctx, orgID, "bad", "", "", 0); !errors.Is(err, ErrInvalid) {
		t.Fatalf("CheckBudgetLimit bad space: %v", err)
	}
	if err := store.CheckBudgetLimit(ctx, orgID, uuid.NewString(), "", "", 0); !errors.Is(err, ErrNotFound) {
		t.Fatalf("CheckBudgetLimit missing space: %v", err)
	}
	if err := store.CheckBudgetLimit(ctx, orgID, spaceID, "bad", "", 0); !errors.Is(err, ErrInvalid) {
		t.Fatalf("CheckBudgetLimit bad user: %v", err)
	}
	if err := store.CheckBudgetLimit(ctx, orgID, spaceID, uuid.NewString(), "", 0); !errors.Is(err, ErrNotFound) {
		t.Fatalf("CheckBudgetLimit missing user: %v", err)
	}
	// Under budget passes
	if err := store.CheckBudgetLimit(ctx, orgID, spaceID, userID, "gpt-5", 500_000); err != nil {
		t.Fatalf("CheckBudgetLimit under budget should pass: %v", err)
	}
	// Record 60 cents (600,000 micros): exceeds user budget (50 cents) & alias daily budget (500k micros), still under space budget (100 cents)
	spent60 := int64(600_000)
	if err := store.RecordUsage(ctx, UsageRecord{
		OrgID:        orgID,
		SpaceID:      spaceID,
		UserID:       userID,
		ProviderID:   pCloud.ID,
		Model:        "gpt-5",
		PromptTokens: 100,
		CachedTokens: 200, // exercises cached > prompt clamp
		CostMicros:   &spent60,
	}); err != nil {
		t.Fatalf("RecordUsage: %v", err)
	}
	if err := store.CheckBudgetLimit(ctx, orgID, spaceID, userID, "gpt-5", 0); err == nil {
		t.Fatalf("expected user monthly budget exceeded")
	}
	if err := store.CheckBudgetLimit(ctx, orgID, spaceID, "", "gpt-5", 500_000); err == nil {
		t.Fatalf("expected alias daily budget exceeded")
	}
	// Record another 50 cents -> exceeds space budget (100 cents)
	spent50 := int64(500_000)
	_ = store.RecordUsage(ctx, UsageRecord{OrgID: orgID, SpaceID: spaceID, Model: "gpt-5", CostMicros: &spent50})
	if err := store.CheckBudgetLimit(ctx, orgID, spaceID, "", "gpt-5", 0); err == nil {
		t.Fatalf("expected space monthly budget exceeded")
	}

	// RecordUsage bad org & UsageSummary clamping
	if err := store.RecordUsage(ctx, UsageRecord{OrgID: "bad"}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("RecordUsage bad org: %v", err)
	}
	if _, err := store.UsageSummary(ctx, "bad", 30); !errors.Is(err, ErrInvalid) {
		t.Fatalf("UsageSummary bad org: %v", err)
	}
	rep0, err := store.UsageSummary(ctx, orgID, 0)
	if err != nil || rep0.Days != 30 {
		t.Fatalf("UsageSummary days=0 -> %+v err=%v", rep0.Days, err)
	}
	repBig, err := store.UsageSummary(ctx, orgID, 9999)
	if err != nil || repBig.Days != 3650 {
		t.Fatalf("UsageSummary days=9999 -> %+v err=%v", repBig.Days, err)
	}
}
