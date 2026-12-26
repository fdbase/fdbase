package gateway

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestBudgetReservation_PG17_ConcurrentPreAuthAndAtomicSettlement(t *testing.T) {
	pool := openTestPGPool(t)
	ctx := context.Background()
	vault := newTestVault(t)

	orgID := uuid.NewString()
	spaceID := uuid.NewString()
	if _, err := pool.Exec(ctx, `
		INSERT INTO organizations (id, slug, name, mode, base_currency)
		VALUES ($1, $2, 'W0A Budget Org', 'enterprise', 'USD')
	`, orgID, "w0a-bgt-"+orgID[:8]); err != nil {
		t.Fatalf("insert org: %v", err)
	}
	t.Cleanup(func() {
		c, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_, _ = pool.Exec(c, `DELETE FROM llm_usage_logs WHERE org_id = $1`, orgID)
		_, _ = pool.Exec(c, `DELETE FROM llm_budget_rollups WHERE org_id = $1`, orgID)
		_, _ = pool.Exec(c, `DELETE FROM organizations WHERE id = $1`, orgID)
	})
	if _, err := pool.Exec(ctx, `
		INSERT INTO spaces (id, org_id, kind, slug, name, mount_path, model_policy, monthly_budget_cents)
		VALUES ($1, $2, 'enterprise', $3, 'W0A Budget Space', $4, 'any', 1)
	`, spaceID, orgID, "w0a-sp-"+spaceID[:8], "spaces/w0a-"+spaceID[:8]); err != nil {
		t.Fatalf("insert space: %v", err)
	}

	store, err := NewStore(pool, vault)
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	store.EnableUsageFlusher(UsageFlusherConfig{})
	defer func() { _ = store.CloseUsageFlusher(ctx) }()

	// Space monthly budget is 1 cent = 10,000 micros (and alias daily budget = 10,000 micros).
	// Fire 5 concurrent streaming requests each pre-reserving 4,000 micros:
	// at most 2 (8,000 <= 10,000) may be admitted; the other 3 MUST fail closed with ErrCodeQuotaExceeded!
	const workers = 5
	var (
		wg        sync.WaitGroup
		succeeded atomic.Int32
		blocked   atomic.Int32
		resMu     sync.Mutex
		admitted  []*BudgetReservation
	)
	startGate := make(chan struct{})
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-startGate
			res, rErr := store.ReserveBudget(ctx, BudgetReservationInput{
				OrgID:             orgID,
				SpaceID:           spaceID,
				Model:             "fast",
				DailyBudgetMicros: 10_000,
				ReserveMicros:     4_000,
			})
			if rErr == nil {
				succeeded.Add(1)
				resMu.Lock()
				admitted = append(admitted, res)
				resMu.Unlock()
				return
			}
			var gwErr *GatewayError
			if errors.As(rErr, &gwErr) && gwErr.Code == ErrCodeQuotaExceeded {
				blocked.Add(1)
				return
			}
			t.Errorf("unexpected ReserveBudget error: %v", rErr)
		}()
	}
	close(startGate)
	wg.Wait()

	if succeeded.Load() != 2 || blocked.Load() != 3 {
		t.Fatalf("expected exactly 2 pre-auth admissions and 3 ErrCodeQuotaExceeded rejections under 10,000-micro ceiling, got admitted=%d blocked=%d", succeeded.Load(), blocked.Load())
	}

	// Stream 1 aborts upstream before completion -> Release() refunds its 4,000 pre-reserved micros.
	if err := admitted[0].Release(ctx); err != nil {
		t.Fatalf("admitted[0].Release: %v", err)
	}

	// Stream 2 finishes with actual cost = 5,500 micros -> Claim() + RecordUsage settles delta (+1,500) atomically with llm_usage_logs!
	preMicros, preAt := admitted[1].Claim()
	actualMicros := int64(5_500)
	if err := store.RecordUsage(ctx, UsageRecord{
		OrgID:             orgID,
		SpaceID:           spaceID,
		Model:             "fast",
		Protocol:          "openai",
		PromptTokens:      100,
		CompletionTokens:  50,
		OriginalCurrency:  "USD",
		BaseCurrency:      "USD",
		FXRate:            1.0,
		CostMicros:        &actualMicros,
		PreReservedMicros: preMicros,
		CreatedAt:         preAt,
	}); err != nil {
		t.Fatalf("RecordUsage: %v", err)
	}
	if err := store.CloseUsageFlusher(ctx); err != nil {
		t.Fatalf("CloseUsageFlusher: %v", err)
	}

	var rollupMicros int64
	if err := pool.QueryRow(ctx, `
		SELECT cost_micros
		FROM llm_budget_rollups
		WHERE org_id = $1::uuid AND scope_type = 'space_month' AND scope_key = $2
	`, orgID, spaceID).Scan(&rollupMicros); err != nil {
		t.Fatalf("query settled rollup: %v", err)
	}
	if rollupMicros != 5_500 {
		t.Fatalf("expected settled rollup cost_micros = 5500 (4000 reserved + 1500 delta, 0 leaked from released stream), got %d", rollupMicros)
	}

	var logRows int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM llm_usage_logs WHERE org_id = $1::uuid`, orgID).Scan(&logRows); err != nil {
		t.Fatalf("count llm_usage_logs: %v", err)
	}
	if logRows != 1 {
		t.Fatalf("expected 1 atomic llm_usage_logs row, got %d", logRows)
	}
}
