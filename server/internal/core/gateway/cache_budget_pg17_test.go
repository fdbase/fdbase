package gateway

import (
	"context"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	platformcrypto "github.com/fdbase/fdbase/server/internal/platform/crypto"
	platformha "github.com/fdbase/fdbase/server/internal/platform/ha"
)

func TestGatewayL1Cache_PG17_ControlBusInvalidationAndTTL(t *testing.T) {
	pool := openTestPGPool(t)
	ctx := context.Background()
	vault := newTestVault(t)

	orgID := uuid.NewString()
	spaceID := uuid.NewString()
	if _, err := pool.Exec(ctx, `
		INSERT INTO organizations (id, slug, name, mode, base_currency)
		VALUES ($1, $2, 'Cache Test Org', 'enterprise', 'CNY')
	`, orgID, "gw-cache-"+orgID[:8]); err != nil {
		t.Fatalf("insert org: %v", err)
	}
	t.Cleanup(func() {
		c, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_, _ = pool.Exec(c, `DELETE FROM llm_usage_logs WHERE org_id = $1`, orgID)
		_, _ = pool.Exec(c, `DELETE FROM organizations WHERE id = $1`, orgID)
	})
	if _, err := pool.Exec(ctx, `
		INSERT INTO spaces (id, org_id, kind, slug, name, mount_path, model_policy, pii_redaction_policy)
		VALUES ($1, $2, 'enterprise', $3, 'Cache Space', $4, 'any', '{"enabled":true,"mode":"redact"}'::jsonb)
	`, spaceID, orgID, "cache-sp-"+spaceID[:8], "spaces/cache-"+spaceID[:8]); err != nil {
		t.Fatalf("insert space: %v", err)
	}

	chName := "fdb_gw_" + strings.ReplaceAll(uuid.NewString()[:8], "-", "")
	busA, err := platformha.NewControlBus(platformha.BusConfig{DirectPool: pool, NodeID: "gw-node-a", Channel: chName})
	if err != nil {
		t.Fatalf("NewControlBus A: %v", err)
	}
	busB, err := platformha.NewControlBus(platformha.BusConfig{DirectPool: pool, NodeID: "gw-node-b", Channel: chName})
	if err != nil {
		t.Fatalf("NewControlBus B: %v", err)
	}
	if err := busA.Start(ctx); err != nil {
		t.Fatalf("start busA: %v", err)
	}
	defer func() { _ = busA.Close() }()
	if err := busB.Start(ctx); err != nil {
		t.Fatalf("start busB: %v", err)
	}
	defer func() { _ = busB.Close() }()

	readyCtx, readyCancel := context.WithTimeout(ctx, 5*time.Second)
	defer readyCancel()
	if err := busA.WaitReady(readyCtx); err != nil {
		t.Fatalf("busA WaitReady: %v", err)
	}
	if err := busB.WaitReady(readyCtx); err != nil {
		t.Fatalf("busB WaitReady: %v", err)
	}

	storeA, err := NewStore(pool, vault)
	if err != nil {
		t.Fatalf("NewStore A: %v", err)
	}
	storeB, err := NewStore(pool, vault)
	if err != nil {
		t.Fatalf("NewStore B: %v", err)
	}
	storeA.SetControlBus(busA)
	storeB.SetControlBus(busB)
	defer storeA.SetControlBus(nil)
	defer storeB.SetControlBus(nil)

	// 1. Seed provider + alias on replica A.
	prov, err := storeA.CreateProvider(ctx, CreateProviderInput{
		OrgID:          orgID,
		ProviderPreset: "openai",
		APIKey:         "sk-initial-key-1111",
	})
	if err != nil {
		t.Fatalf("CreateProvider: %v", err)
	}
	if _, err := storeA.UpsertAlias(ctx, UpsertAliasInput{
		OrgID:         orgID,
		Alias:         "default",
		ProviderID:    prov.ID,
		UpstreamModel: "gpt-5.4",
	}); err != nil {
		t.Fatalf("UpsertAlias: %v", err)
	}

	// 2. Warm replica B's L1 caches (provider secret, alias candidates, space policies, org currency).
	secB, err := storeB.GetProviderDecrypted(ctx, orgID, prov.ID)
	if err != nil || secB.APIKey != "sk-initial-key-1111" {
		t.Fatalf("replica B initial GetProviderDecrypted = (%q, %v)", secB.APIKey, err)
	}
	candsB, err := storeB.ResolveModelCandidates(ctx, orgID, ProtocolOpenAI, "default")
	if err != nil || len(candsB) != 1 || candsB[0].APIKey != "sk-initial-key-1111" {
		t.Fatalf("replica B initial ResolveModelCandidates = (%+v, %v)", candsB, err)
	}
	if pol, err := storeB.SpaceModelPolicy(ctx, orgID, spaceID); err != nil || pol != ModelPolicyAny {
		t.Fatalf("replica B SpaceModelPolicy = (%q, %v)", pol, err)
	}
	if pii, err := storeB.SpacePIIPolicy(ctx, spaceID); err != nil || pii != PIIPolicyRedact {
		t.Fatalf("replica B SpacePIIPolicy = (%q, %v)", pii, err)
	}
	if cur := storeB.orgBaseCurrency(ctx, orgID); cur != "CNY" {
		t.Fatalf("replica B orgBaseCurrency = %q, want CNY", cur)
	}

	// 3. Rotate API key on replica A -> ControlBus MUST invalidate replica B within 2 seconds!
	rotated := "sk-rotated-key-9999"
	if _, err := storeA.UpdateProvider(ctx, UpdateProviderInput{
		OrgID:  orgID,
		ID:     prov.ID,
		APIKey: &rotated,
	}); err != nil {
		t.Fatalf("UpdateProvider rotate key: %v", err)
	}

	deadline := time.Now().Add(3 * time.Second)
	var gotKey string
	for time.Now().Before(deadline) {
		cands, err := storeB.ResolveModelCandidates(ctx, orgID, ProtocolOpenAI, "default")
		if err == nil && len(cands) == 1 && cands[0].APIKey == rotated {
			gotKey = cands[0].APIKey
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if gotKey != rotated {
		t.Fatalf("SECURITY: replica B failed to invalidate rotated credential via ControlBus; got %q, want %q", gotKey, rotated)
	}

	// 4. Space policy tightening + cross-replica InvalidateSpacePolicyCache propagation.
	if _, err := pool.Exec(ctx, `UPDATE spaces SET model_policy = 'local_only' WHERE id = $1`, spaceID); err != nil {
		t.Fatalf("tighten space policy: %v", err)
	}
	storeA.InvalidateSpacePolicyCache(orgID, spaceID)

	deadline = time.Now().Add(3 * time.Second)
	var gotPolicy string
	for time.Now().Before(deadline) {
		pol, err := storeB.SpaceModelPolicy(ctx, orgID, spaceID)
		if err == nil && pol == ModelPolicyLocalOnly {
			gotPolicy = pol
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if gotPolicy != ModelPolicyLocalOnly {
		t.Fatalf("expected replica B to observe tightened local_only policy via ControlBus, got %q", gotPolicy)
	}

	// 5. Verify 60s TTL expiration bounds stale cache entries deterministically.
	now := time.Date(2026, 12, 25, 12, 0, 0, 0, time.UTC)
	var clkMu sync.Mutex
	cache := newGatewayL1Cache(DefaultGatewayCacheTTL, func() time.Time {
		clkMu.Lock()
		defer clkMu.Unlock()
		return now
	})
	cache.orgBaseCurrency.put(orgID, "EUR")
	if v, ok := cache.orgBaseCurrency.get(orgID); !ok || v != "EUR" {
		t.Fatalf("expected cache hit before TTL")
	}
	clkMu.Lock()
	now = now.Add(DefaultGatewayCacheTTL + time.Second)
	clkMu.Unlock()
	if _, ok := cache.orgBaseCurrency.get(orgID); ok {
		t.Fatalf("expected cache miss after 60s TTL expiry")
	}
}

func TestGatewayBudgetRollups_PG17_MultiReplicaFailClosedAndFlusherDrain(t *testing.T) {
	pool := openTestPGPool(t)
	ctx := context.Background()
	vault := newTestVault(t)

	orgID := uuid.NewString()
	spaceID := uuid.NewString()
	userID := uuid.NewString()
	if _, err := pool.Exec(ctx, `
		INSERT INTO organizations (id, slug, name, mode, base_currency)
		VALUES ($1, $2, 'Rollup Test Org', 'enterprise', 'USD')
	`, orgID, "gw-rollup-"+orgID[:8]); err != nil {
		t.Fatalf("insert org: %v", err)
	}
	t.Cleanup(func() {
		c, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_, _ = pool.Exec(c, `DELETE FROM llm_usage_logs WHERE org_id = $1`, orgID)
		_, _ = pool.Exec(c, `DELETE FROM organizations WHERE id = $1`, orgID)
	})
	if _, err := pool.Exec(ctx, `
		INSERT INTO spaces (id, org_id, kind, slug, name, mount_path, model_policy, monthly_budget_cents)
		VALUES ($1, $2, 'department', $3, 'Budget Space', $4, 'any', 2)
	`, spaceID, orgID, "budget-sp-"+spaceID[:8], "spaces/budget-"+spaceID[:8]); err != nil {
		t.Fatalf("insert space: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO users (id, org_id, username, display_name, role, monthly_budget_cents)
		VALUES ($1, $2, $3, 'Budget User', 'member', 3)
	`, userID, orgID, "budget_u_"+userID[:8]); err != nil {
		t.Fatalf("insert user: %v", err)
	}

	storeA, err := NewStore(pool, vault)
	if err != nil {
		t.Fatalf("NewStore A: %v", err)
	}
	storeB, err := NewStore(pool, vault)
	if err != nil {
		t.Fatalf("NewStore B: %v", err)
	}

	// Enable long-interval flusher on replica A so detail rows remain buffered while rollups MUST commit sync.
	storeA.EnableUsageFlusher(UsageFlusherConfig{
		FlushInterval: 10 * time.Second,
		MaxBatchSize:  32,
		QueueCapacity: 64,
	})
	defer func() {
		c, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = storeA.CloseUsageFlusher(c)
	}()

	// Record 5 calls * 4,000 micros = 20,000 micros (2 cents) via RecordUsageAsync on replica A.
	micros4k := int64(4_000)
	for i := 0; i < 5; i++ {
		if err := storeA.RecordUsageAsync(ctx, UsageRecord{
			OrgID:            orgID,
			SpaceID:          spaceID,
			UserID:           userID,
			Model:            "gpt-5.4-mini",
			PromptTokens:     100,
			CompletionTokens: 50,
			OriginalCurrency: "USD",
			CostMicros:       &micros4k,
		}); err != nil {
			t.Fatalf("RecordUsageAsync #%d: %v", i, err)
		}
	}

	// BEFORE flusher commits detail rows, replica B MUST immediately reject space budget (20,000 >= 20,000 micros)!
	if err := storeB.CheckBudgetLimit(ctx, orgID, spaceID, userID, "gpt-5.4-mini", 100_000); err == nil {
		t.Fatalf("SECURITY: replica B failed to enforce synchronous space budget rollup before flusher tick")
	} else if ge, ok := AsGatewayError(err); !ok || ge.Code != ErrCodeQuotaExceeded {
		t.Fatalf("expected ErrCodeQuotaExceeded, got %v", err)
	}

	// User budget (3 cents = 30,000 micros) is still under limit (20,000 < 30,000), alias daily budget 15,000 is exceeded!
	if err := storeB.CheckBudgetLimit(ctx, orgID, "", userID, "gpt-5.4-mini", 50_000); err != nil {
		t.Fatalf("expected user under budget (20k < 30k), got %v", err)
	}
	if err := storeB.CheckBudgetLimit(ctx, orgID, "", userID, "gpt-5.4-mini", 15_000); err == nil {
		t.Fatalf("expected alias daily budget exceeded (20k >= 15k)")
	} else if ge, ok := AsGatewayError(err); !ok || ge.Code != ErrCodeQuotaExceeded {
		t.Fatalf("expected ErrCodeQuotaExceeded for alias daily budget, got %v", err)
	}

	// Graceful shutdown drain MUST flush all 5 buffered detail rows into llm_usage_logs!
	if err := storeA.CloseUsageFlusher(ctx); err != nil {
		t.Fatalf("CloseUsageFlusher: %v", err)
	}

	// Subsequent RecordUsageAsync after close falls back synchronously without losing rows!
	if err := storeA.RecordUsageAsync(ctx, UsageRecord{
		OrgID:            orgID,
		SpaceID:          spaceID,
		UserID:           userID,
		Model:            "gpt-5.4-mini",
		PromptTokens:     100,
		CompletionTokens: 50,
		OriginalCurrency: "USD",
		CostMicros:       &micros4k,
	}); err != nil {
		t.Fatalf("RecordUsageAsync post-close sync fallback: %v", err)
	}

	var detailCount int64
	var detailMicros int64
	if err := pool.QueryRow(ctx, `
		SELECT COUNT(*)::bigint, COALESCE(SUM(cost_micros), 0)::bigint
		FROM llm_usage_logs
		WHERE org_id = $1
	`, orgID).Scan(&detailCount, &detailMicros); err != nil {
		t.Fatalf("count detail rows: %v", err)
	}
	if detailCount != 6 || detailMicros != 24_000 {
		t.Fatalf("detail llm_usage_logs = (count=%d, micros=%d), want (6, 24000)", detailCount, detailMicros)
	}

	// Verify backpressure sync fallback when QueueCapacity=1 under concurrent load.
	storeA.EnableUsageFlusher(UsageFlusherConfig{
		FlushInterval: 20 * time.Millisecond,
		MaxBatchSize:  4,
		QueueCapacity: 1,
	})
	var wg sync.WaitGroup
	const burst = 12
	errCh := make(chan error, burst)
	for i := 0; i < burst; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			errCh <- storeA.RecordUsageAsync(ctx, UsageRecord{
				OrgID:            orgID,
				SpaceID:          spaceID,
				UserID:           userID,
				Model:            fmt.Sprintf("gpt-burst-%d", idx%3),
				PromptTokens:     10,
				CompletionTokens: 5,
				OriginalCurrency: "USD",
				CostMicros:       &micros4k,
			})
		}(i)
	}
	wg.Wait()
	close(errCh)
	for e := range errCh {
		if e != nil {
			t.Fatalf("burst RecordUsageAsync: %v", e)
		}
	}
	if err := storeA.CloseUsageFlusher(ctx); err != nil {
		t.Fatalf("CloseUsageFlusher after burst: %v", err)
	}
	if err := pool.QueryRow(ctx, `SELECT COUNT(*)::bigint FROM llm_usage_logs WHERE org_id = $1`, orgID).Scan(&detailCount); err != nil {
		t.Fatalf("count detail rows after burst: %v", err)
	}
	if detailCount != 6+burst {
		t.Fatalf("detail rows after burst = %d, want %d (zero rows lost)", detailCount, 6+burst)
	}
}

func BenchmarkGateway_PG17_L1CacheAndRollupBudgetCheck(b *testing.B) {
	pool := openTestPGPoolTB(b)
	ctx := context.Background()
	vault := newTestVaultTB(b)

	orgID := uuid.NewString()
	spaceID := uuid.NewString()
	userID := uuid.NewString()
	if _, err := pool.Exec(ctx, `
		INSERT INTO organizations (id, slug, name, mode, base_currency)
		VALUES ($1, $2, 'Bench Org', 'enterprise', 'USD')
	`, orgID, "gw-bench-"+orgID[:8]); err != nil {
		b.Fatalf("insert org: %v", err)
	}
	b.Cleanup(func() {
		c, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_, _ = pool.Exec(c, `DELETE FROM llm_usage_logs WHERE org_id = $1`, orgID)
		_, _ = pool.Exec(c, `DELETE FROM organizations WHERE id = $1`, orgID)
	})
	if _, err := pool.Exec(ctx, `
		INSERT INTO spaces (id, org_id, kind, slug, name, mount_path, model_policy, monthly_budget_cents)
		VALUES ($1, $2, 'enterprise', $3, 'Bench Space', $4, 'any', 100000)
	`, spaceID, orgID, "bench-sp-"+spaceID[:8], "spaces/bench-"+spaceID[:8]); err != nil {
		b.Fatalf("insert space: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO users (id, org_id, username, display_name, role, monthly_budget_cents)
		VALUES ($1, $2, $3, 'Bench User', 'member', 50000)
	`, userID, orgID, "bench_u_"+userID[:8]); err != nil {
		b.Fatalf("insert user: %v", err)
	}

	store, err := NewStore(pool, vault)
	if err != nil {
		b.Fatalf("NewStore: %v", err)
	}
	prov, err := store.CreateProvider(ctx, CreateProviderInput{
		OrgID:          orgID,
		ProviderPreset: "openai",
		APIKey:         "sk-bench-key-1234",
	})
	if err != nil {
		b.Fatalf("CreateProvider: %v", err)
	}
	if _, err := store.UpsertAlias(ctx, UpsertAliasInput{
		OrgID:             orgID,
		Alias:             "default",
		ProviderID:        prov.ID,
		UpstreamModel:     "gpt-5.4",
		DailyBudgetMicros: ptr(int64(999_000_000)),
	}); err != nil {
		b.Fatalf("UpsertAlias: %v", err)
	}

	// Warm caches once.
	if _, err := store.ResolveModelCandidates(ctx, orgID, ProtocolOpenAI, "default"); err != nil {
		b.Fatalf("warm resolve: %v", err)
	}
	if _, err := store.SpaceModelPolicy(ctx, orgID, spaceID); err != nil {
		b.Fatalf("warm model policy: %v", err)
	}
	if _, err := store.SpacePIIPolicy(ctx, spaceID); err != nil {
		b.Fatalf("warm pii policy: %v", err)
	}
	if err := store.CheckBudgetLimit(ctx, orgID, spaceID, userID, "gpt-5.4", 999_000_000); err != nil {
		b.Fatalf("warm budget: %v", err)
	}

	b.Run("L1CachedResolveAndPolicies", func(b *testing.B) {
		for i := 0; i < b.N; i++ {
			if _, err := store.ResolveModelCandidates(ctx, orgID, ProtocolOpenAI, "default"); err != nil {
				b.Fatal(err)
			}
			if _, err := store.SpaceModelPolicy(ctx, orgID, spaceID); err != nil {
				b.Fatal(err)
			}
			if _, err := store.SpacePIIPolicy(ctx, spaceID); err != nil {
				b.Fatal(err)
			}
		}
	})

	b.Run("RollupCheckBudgetLimit_O1", func(b *testing.B) {
		for i := 0; i < b.N; i++ {
			if err := store.CheckBudgetLimit(ctx, orgID, spaceID, userID, "gpt-5.4", 999_000_000); err != nil {
				b.Fatal(err)
			}
		}
	})
}

func newTestVaultTB(tb testing.TB) *platformcrypto.Vault {
	tb.Helper()
	v, err := platformcrypto.NewVault(platformcrypto.VaultConfig{
		DataDir:    tb.TempDir(),
		DisableEnv: true,
	})
	if err != nil {
		tb.Fatalf("NewVault: %v", err)
	}
	return v
}
