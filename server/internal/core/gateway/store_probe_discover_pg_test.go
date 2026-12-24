package gateway

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestPickDefaultProbeModel(t *testing.T) {
	// pickDefaultProbeModel
	if got := pickDefaultProbeModel(Provider{DiscoveredModels: []DiscoveredModel{{ID: "dm-1"}}}); got != "dm-1" {
		t.Fatalf("discovered model = %q", got)
	}
	if got := pickDefaultProbeModel(Provider{ProviderPreset: "openai"}); got == "" {
		t.Fatalf("expected openai preset sample model")
	}
	if got := pickDefaultProbeModel(Provider{Slug: "anthropic"}); got == "" {
		t.Fatalf("expected anthropic slug sample model")
	}
	if got := pickDefaultProbeModel(Provider{Protocol: ProtocolAnthropic}); got != "claude-haiku-4-5" {
		t.Fatalf("anthropic fallback = %q", got)
	}
	if got := pickDefaultProbeModel(Provider{Protocol: ProtocolGemini}); got != "gemini-2.5-flash" {
		t.Fatalf("gemini fallback = %q", got)
	}
	if got := pickDefaultProbeModel(Provider{Protocol: ProtocolOpenAI}); got != "gpt-4.1-mini" {
		t.Fatalf("openai fallback = %q", got)
	}

}

func TestStorePG17_ProbeAliasTestProviderAndDiscoverOptions(t *testing.T) {
	pool := openTestPGPool(t)
	ctx := context.Background()
	vault := newTestVault(t)
	store, err := NewStore(pool, vault)
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}

	orgID := uuid.NewString()
	if _, err := pool.Exec(ctx, `
		INSERT INTO organizations (id, slug, name, mode, base_currency)
		VALUES ($1, $2, 'Probe Test Org', 'enterprise', 'USD')
	`, orgID, "gw-probe-"+orgID[:8]); err != nil {
		t.Fatalf("insert org: %v", err)
	}
	t.Cleanup(func() {
		cleanCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_, _ = pool.Exec(cleanCtx, `DELETE FROM organizations WHERE id = $1`, orgID)
	})

	okSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if strings.HasSuffix(r.URL.Path, "/models") {
			_, _ = w.Write([]byte(`{"data":[{"id":"gpt-4o-mini"}]}`))
			return
		}
		_, _ = w.Write([]byte(`{"id":"chatcmpl-1","choices":[{"message":{"content":"ok"}}]}`))
	}))
	defer okSrv.Close()

	failSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte(`{"error":{"message":"bad key"}}`))
	}))
	defer failSrv.Close()

	pOK, err := store.CreateProvider(ctx, CreateProviderInput{
		OrgID: orgID, Slug: "ok-local", Name: "OK Local", Protocol: ProtocolOpenAI,
		BaseURL: okSrv.URL + "/v1", APIKey: "sk-ok", IsLocal: ptr(true),
	})
	if err != nil {
		t.Fatalf("CreateProvider ok: %v", err)
	}
	pFail, err := store.CreateProvider(ctx, CreateProviderInput{
		OrgID: orgID, Slug: "fail-local", Name: "Fail Local", Protocol: ProtocolOpenAI,
		BaseURL: failSrv.URL + "/v1", APIKey: "sk-bad", IsLocal: ptr(true),
	})
	if err != nil {
		t.Fatalf("CreateProvider fail: %v", err)
	}

	// Store.TestProvider (healthy + unhealthy + missing)
	if _, err := store.TestProvider(ctx, orgID, uuid.NewString()); err == nil {
		t.Fatalf("TestProvider missing should fail")
	}
	trOK, err := store.TestProvider(ctx, orgID, pOK.ID)
	if err != nil || !trOK.OK {
		t.Fatalf("TestProvider ok failed: %+v err=%v", trOK, err)
	}
	trFail, err := store.TestProvider(ctx, orgID, pFail.ID)
	if err != nil || trFail.OK {
		t.Fatalf("TestProvider fail unexpected: %+v err=%v", trFail, err)
	}

	// Store.ProbeModel missing provider & failed probe persists error
	if _, err := store.ProbeModel(ctx, orgID, uuid.NewString(), "m"); err == nil {
		t.Fatalf("ProbeModel missing should fail")
	}
	pmFail, _ := store.ProbeModel(ctx, orgID, pFail.ID, "")
	if pmFail.OK {
		t.Fatalf("expected failed ProbeModel")
	}

	// Store.DiscoverModelsWithOptions(persist=false) & missing provider
	if _, err := store.DiscoverModelsWithOptions(ctx, orgID, uuid.NewString(), false); err == nil {
		t.Fatalf("DiscoverModels missing should fail")
	}
	discRes, err := store.DiscoverModelsWithOptions(ctx, orgID, pOK.ID, false)
	if err != nil || len(discRes.Models) != 1 {
		t.Fatalf("DiscoverModelsWithOptions(persist=false) failed: %+v err=%v", discRes, err)
	}

	// Store.ProbeAlias: empty alias, missing alias, multi-hop (primary OK + fallback by slug failing) + legacy fallback alias
	if _, err := store.ProbeAlias(ctx, orgID, ""); err == nil {
		t.Fatalf("ProbeAlias empty should fail")
	}
	if _, err := store.ProbeAlias(ctx, orgID, "missing"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("ProbeAlias missing = %v", err)
	}
	if _, err := store.UpsertAlias(ctx, UpsertAliasInput{
		OrgID:         orgID,
		Alias:         "chain-alias",
		ProviderID:    pOK.ID,
		UpstreamModel: "gpt-4o-mini",
		FallbackChain: []FallbackTarget{{ProviderSlug: "fail-local", Model: "gpt-4o-mini"}},
	}); err != nil {
		t.Fatalf("UpsertAlias chain: %v", err)
	}
	aliasRes, err := store.ProbeAlias(ctx, orgID, "chain-alias")
	if err != nil || !aliasRes.OK || aliasRes.TotalHops != 2 || aliasRes.ReachableCount != 1 {
		t.Fatalf("ProbeAlias chain unexpected: %+v err=%v", aliasRes, err)
	}

	// Legacy fallback_provider_id + fallback_model path
	if _, err := store.UpsertAlias(ctx, UpsertAliasInput{
		OrgID:              orgID,
		Alias:              "legacy-alias",
		ProviderID:         pOK.ID,
		UpstreamModel:      "gpt-4o-mini",
		FallbackProviderID: ptr(pFail.ID),
		FallbackModel:      ptr("gpt-4o-mini"),
	}); err != nil {
		t.Fatalf("UpsertAlias legacy: %v", err)
	}
	legRes, err := store.ProbeAlias(ctx, orgID, "legacy-alias")
	if err != nil || legRes.TotalHops != 2 || legRes.ReachableCount != 1 {
		t.Fatalf("ProbeAlias legacy unexpected: %+v err=%v", legRes, err)
	}
}
