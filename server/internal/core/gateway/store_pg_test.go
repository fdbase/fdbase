package gateway

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fdbase/fdbase/server/internal/storage"
)

func openTestPGPool(t *testing.T) *pgxpool.Pool {
	t.Helper()
	return openTestPGPoolTB(t)
}

func openTestPGPoolTB(t testing.TB) *pgxpool.Pool {
	t.Helper()
	dsn := strings.TrimSpace(os.Getenv("FDBASE_DATABASE_URL"))
	if dsn == "" {
		dsn = strings.TrimSpace(os.Getenv("DATABASE_URL"))
	}
	if dsn == "" {
		dsn = strings.TrimSpace(os.Getenv("FDBASE_DATABASE_URL"))
	}
	if dsn == "" {
		t.Skip("skipping PG17 integration test: DATABASE_URL not set")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatalf("connect pg17: %v", err)
	}
	if err := pool.Ping(ctx); err != nil {
		pool.Close()
		t.Fatalf("ping pg17: %v", err)
	}
	if err := storage.Migrate(ctx, pool); err != nil {
		pool.Close()
		t.Fatalf("migrate pg17: %v", err)
	}
	t.Cleanup(pool.Close)
	return pool
}

func TestStorePG17ProvidersAliasesUsageAndProxy(t *testing.T) {
	pool := openTestPGPool(t)
	ctx := context.Background()

	vault := newTestVault(t)
	store, err := NewStore(pool, vault)
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}

	// Create an isolated test organization (base_currency = CNY) and two spaces (any + local_only).
	orgID := uuid.NewString()
	orgSlug := "gw-test-" + orgID[:8]
	spaceAnyID := uuid.NewString()
	spaceLocalID := uuid.NewString()

	if _, err := pool.Exec(ctx, `
		INSERT INTO organizations (id, slug, name, mode, base_currency)
		VALUES ($1, $2, 'Gateway Test Org', 'enterprise', 'CNY')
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
		INSERT INTO spaces (id, org_id, kind, slug, name, mount_path, model_policy)
		VALUES
			($1, $3, 'enterprise', 'gw-any', 'Any Space', 'spaces/gw-any', 'any'),
			($2, $3, 'department', 'gw-local', 'Local Only Space', 'spaces/gw-local', 'local_only')
	`, spaceAnyID, spaceLocalID, orgID); err != nil {
		t.Fatalf("insert test spaces: %v", err)
	}

	// 1. CreateProvider with encryption & verify zero plaintext exposure.
	plainSecret := "sk-live-super-secret-9876"
	openaiProv, err := store.CreateProvider(ctx, CreateProviderInput{
		OrgID:          orgID,
		ProviderPreset: "openai",
		APIKey:         plainSecret,
	})
	if err != nil {
		t.Fatalf("CreateProvider openai: %v", err)
	}
	if !openaiProv.HasAPIKey || openaiProv.APIKeyMasked != "sk-***9876" {
		t.Fatalf("unexpected masked key: has=%v mask=%q", openaiProv.HasAPIKey, openaiProv.APIKeyMasked)
	}
	marshaled, _ := json.Marshal(openaiProv)
	if strings.Contains(string(marshaled), plainSecret) {
		t.Fatalf("serialized Provider leaked plaintext API key!")
	}

	// Verify raw DB column stores enc:v1: ciphertext and not plaintext.
	var rawEnc string
	if err := pool.QueryRow(ctx, `SELECT api_key_enc FROM model_providers WHERE id = $1`, openaiProv.ID).Scan(&rawEnc); err != nil {
		t.Fatalf("query raw api_key_enc: %v", err)
	}
	if !strings.HasPrefix(rawEnc, "enc:v1:") || strings.Contains(rawEnc, plainSecret) {
		t.Fatalf("expected enc:v1 ciphertext in DB, got %q", rawEnc)
	}

	// GetProviderDecrypted returns exact secret in memory.
	dec, err := store.GetProviderDecrypted(ctx, orgID, openaiProv.ID)
	if err != nil {
		t.Fatalf("GetProviderDecrypted: %v", err)
	}
	if dec.APIKey != plainSecret {
		t.Fatalf("decrypted key mismatch: got %q", dec.APIKey)
	}

	// Create local Ollama provider + DeepSeek provider.
	ollamaProv, err := store.CreateProvider(ctx, CreateProviderInput{
		OrgID:          orgID,
		ProviderPreset: "ollama",
	})
	if err != nil {
		t.Fatalf("CreateProvider ollama: %v", err)
	}
	if !ollamaProv.IsLocal || ollamaProv.HasAPIKey {
		t.Fatalf("unexpected ollama provider: %+v", ollamaProv)
	}

	// ListProviders returns both with masked keys only.
	list, err := store.ListProviders(ctx, orgID)
	if err != nil {
		t.Fatalf("ListProviders: %v", err)
	}
	if len(list) != 2 {
		t.Fatalf("expected 2 providers, got %d", len(list))
	}

	// UpdateProvider rotates key and updates name.
	newName := "OpenAI Primary"
	rotatedKey := "sk-live-rotated-key-4321"
	updated, err := store.UpdateProvider(ctx, UpdateProviderInput{
		OrgID:  orgID,
		ID:     openaiProv.ID,
		Name:   &newName,
		APIKey: &rotatedKey,
	})
	if err != nil {
		t.Fatalf("UpdateProvider: %v", err)
	}
	if updated.Name != newName || updated.APIKeyMasked != "sk-***4321" {
		t.Fatalf("unexpected updated provider: %+v", updated)
	}

	// 2. UpsertAlias, ListAliases, ResolveModel (alias + slug/model + fallback).
	aliasDefault, err := store.UpsertAlias(ctx, UpsertAliasInput{
		OrgID:                      orgID,
		Alias:                      "default",
		ProviderID:                 openaiProv.ID,
		UpstreamModel:              "gpt-5.4",
		FallbackProviderID:         &ollamaProv.ID,
		FallbackModel:              ptr("qwen3:32b"),
		InputPricePer1MCents:       1000, // $10 / 1M tokens
		OutputPricePer1MCents:      3000, // $30 / 1M tokens
		CachedInputPricePer1MCents: 100,  // $1 / 1M cached tokens
	})
	if err != nil {
		t.Fatalf("UpsertAlias default: %v", err)
	}
	if aliasDefault.ProviderSlug != "openai" || aliasDefault.UpstreamModel != "gpt-5.4" {
		t.Fatalf("unexpected alias: %+v", aliasDefault)
	}

	aliases, err := store.ListAliases(ctx, orgID)
	if err != nil || len(aliases) != 1 {
		t.Fatalf("ListAliases: len=%d err=%v", len(aliases), err)
	}

	resolved, err := store.ResolveModel(ctx, orgID, "default")
	if err != nil {
		t.Fatalf("ResolveModel default: %v", err)
	}
	if resolved.UpstreamModel != "gpt-5.4" || resolved.APIKey != rotatedKey {
		t.Fatalf("unexpected resolved model: %+v", resolved)
	}

	resolvedSlug, err := store.ResolveModel(ctx, orgID, "ollama/qwen3:32b")
	if err != nil || !resolvedSlug.Provider.IsLocal || resolvedSlug.UpstreamModel != "qwen3:32b" {
		t.Fatalf("ResolveModel ollama/qwen3:32b failed: %+v err=%v", resolvedSlug, err)
	}

	// 3. Multi-currency RecordUsage & UsageSummary (org base_currency = CNY).
	// Record 1: USD provider, 1,000,000 prompt tokens (500,000 cached, 500,000 non-cached), 100,000 completion.
	// Original USD cents: (500k*1000 + 500k*100 + 100k*3000)/1M = 500 + 50 + 300 = 850 USD cents.
	// Converted to CNY @ 7.25 = round(850 * 7.25) = 6163 CNY cents.
	// Cache savings: 500k * (1000 - 100) / 1M * 7.25 = 450 * 7.25 = 3263 CNY cents.
	if err := store.RecordUsage(ctx, UsageRecord{
		OrgID:                      orgID,
		SpaceID:                    spaceAnyID,
		ProviderID:                 openaiProv.ID,
		Model:                      "gpt-5.4",
		PromptTokens:               1_000_000,
		CompletionTokens:           100_000,
		CachedTokens:               500_000,
		OriginalCurrency:           "USD",
		InputPricePer1MCents:       1000,
		OutputPricePer1MCents:      3000,
		CachedInputPricePer1MCents: 100,
		LatencyMS:                  350,
	}); err != nil {
		t.Fatalf("RecordUsage USD: %v", err)
	}

	// Record 2: CNY provider with explicit FXRate=1.0, 200k prompt, 50k completion.
	// Cost = (200k*200 + 50k*800)/1M = 40 + 40 = 80 CNY cents.
	if err := store.RecordUsage(ctx, UsageRecord{
		OrgID:                 orgID,
		SpaceID:               spaceLocalID,
		ProviderID:            ollamaProv.ID,
		Model:                 "deepseek-chat",
		PromptTokens:          200_000,
		CompletionTokens:      50_000,
		CachedTokens:          0,
		OriginalCurrency:      "CNY",
		FXRate:                1.0,
		InputPricePer1MCents:  200,
		OutputPricePer1MCents: 800,
		LatencyMS:             120,
	}); err != nil {
		t.Fatalf("RecordUsage CNY: %v", err)
	}

	summary, err := store.UsageSummary(ctx, orgID, 30)
	if err != nil {
		t.Fatalf("UsageSummary: %v", err)
	}
	if summary.BaseCurrency != "CNY" {
		t.Fatalf("expected BaseCurrency CNY, got %q", summary.BaseCurrency)
	}
	if summary.TotalRequests != 2 || summary.TotalTokens != 1_350_000 || summary.TotalCachedTokens != 500_000 {
		t.Fatalf("unexpected totals: %+v", summary)
	}
	if summary.TotalCostCents != 6163+80 {
		t.Fatalf("expected TotalCostCents=%d, got %d", 6163+80, summary.TotalCostCents)
	}
	if summary.CacheSavedCents != 3263 {
		t.Fatalf("expected CacheSavedCents=3263, got %d", summary.CacheSavedCents)
	}
	if len(summary.BySpace) != 2 || len(summary.ByModel) != 2 || len(summary.ByCurrency) != 2 {
		t.Fatalf("unexpected summary breakdown counts: space=%d model=%d currency=%d",
			len(summary.BySpace), len(summary.ByModel), len(summary.ByCurrency))
	}

	// 4. End-to-end ProxyHandler wired to real PG17 Store + httptest SSE upstream.
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+rotatedKey {
			http.Error(w, "bad key", http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		flusher := w.(http.Flusher)
		_, _ = w.Write([]byte("data: {\"choices\":[{\"delta\":{\"content\":\"pg-e2e-ok\"}}]}\n\n"))
		flusher.Flush()
		_, _ = w.Write([]byte("data: {\"choices\":[],\"usage\":{\"prompt_tokens\":1000,\"completion_tokens\":250,\"prompt_tokens_details\":{\"cached_tokens\":400}}}\n\n"))
		flusher.Flush()
		_, _ = w.Write([]byte("data: [DONE]\n\n"))
		flusher.Flush()
	}))
	defer upstream.Close()

	// Point openaiProv at mock upstream for E2E proxy call.
	upstreamBase := upstream.URL + "/v1"
	if _, err := store.UpdateProvider(ctx, UpdateProviderInput{
		OrgID:   orgID,
		ID:      openaiProv.ID,
		BaseURL: &upstreamBase,
	}); err != nil {
		t.Fatalf("UpdateProvider baseURL: %v", err)
	}

	tokens, err := NewRunTokenManager(vault, 10*time.Minute)
	if err != nil {
		t.Fatalf("NewRunTokenManager: %v", err)
	}
	proxy, err := NewProxyHandler(tokens, store, WithSyncUsage(true), WithHTTPClient(upstream.Client()))
	if err != nil {
		t.Fatalf("NewProxyHandler: %v", err)
	}
	gw := httptest.NewServer(proxy)
	defer gw.Close()

	// Allowed space ("any") succeeds and writes row to PG17 llm_usage_logs.
	tokAny, _ := tokens.Issue(RunTokenClaims{
		RunID:       uuid.NewString(),
		OrgID:       orgID,
		SpaceID:     spaceAnyID,
		ModelPolicy: ModelPolicyAny,
	}, 10*time.Minute)
	req, _ := http.NewRequest(http.MethodPost, gw.URL+"/gateway/openai/v1/chat/completions",
		strings.NewReader(`{"model":"default","stream":true,"messages":[{"role":"user","content":"hi"}]}`))
	req.Header.Set("Authorization", "Bearer "+tokAny)
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("E2E proxy call: %v", err)
	}
	respBody, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(respBody), "pg-e2e-ok") {
		t.Fatalf("E2E proxy failed: status=%d body=%s", resp.StatusCode, string(respBody))
	}

	// Space marked local_only in PG17 blocks cloud provider even if token says "any"!
	tokLocalSpace, _ := tokens.Issue(RunTokenClaims{
		RunID:       uuid.NewString(),
		OrgID:       orgID,
		SpaceID:     spaceLocalID,
		ModelPolicy: ModelPolicyAny,
	}, 10*time.Minute)
	req2, _ := http.NewRequest(http.MethodPost, gw.URL+"/gateway/openai/v1/chat/completions",
		strings.NewReader(`{"model":"default","stream":true,"messages":[{"role":"user","content":"hi"}]}`))
	req2.Header.Set("Authorization", "Bearer "+tokLocalSpace)
	req2.Header.Set("Content-Type", "application/json")
	resp2, err := http.DefaultClient.Do(req2)
	if err != nil {
		t.Fatalf("E2E local_only call: %v", err)
	}
	resp2.Body.Close()
	if resp2.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for PG local_only space, got %d", resp2.StatusCode)
	}

	// Verify E2E proxy logged the 3rd row in PG17 llm_usage_logs.
	summaryAfter, err := store.UsageSummary(ctx, orgID, 30)
	if err != nil {
		t.Fatalf("UsageSummary after E2E: %v", err)
	}
	if summaryAfter.TotalRequests != 3 {
		t.Fatalf("expected 3 total requests after E2E proxy call, got %d", summaryAfter.TotalRequests)
	}

	// 5. DeleteProvider & verify ErrNotFound on second delete.
	if err := store.DeleteProvider(ctx, orgID, openaiProv.ID); err != nil {
		t.Fatalf("DeleteProvider: %v", err)
	}
	if err := store.DeleteProvider(ctx, orgID, openaiProv.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound on repeat delete, got %v", err)
	}
}

func ptr[T any](v T) *T {
	return &v
}
