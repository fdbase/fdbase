package gateway

import (
	"context"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

const (
	defaultUsageFlushInterval = 100 * time.Millisecond
	defaultUsageFlushBatch    = 64
	defaultUsageQueueCap      = 2048
	usageFlushWriteTimeout    = 5 * time.Second

	upsertBudgetRollupsSQL = `
		INSERT INTO llm_budget_rollups (
			org_id, scope_type, scope_key, period_key,
			request_count, prompt_tokens, completion_tokens, cached_tokens,
			cost_micros, cost_cents, updated_at
		)
		SELECT
			$1::uuid, t.scope_type, t.scope_key, t.period_key,
			1, $5, $6, $7, $8, $9, now()
		FROM UNNEST($2::text[], $3::text[], $4::text[]) AS t(scope_type, scope_key, period_key)
		ORDER BY t.scope_type, t.scope_key, t.period_key
		ON CONFLICT (org_id, scope_type, scope_key, period_key) DO UPDATE SET
			request_count     = llm_budget_rollups.request_count + EXCLUDED.request_count,
			prompt_tokens     = llm_budget_rollups.prompt_tokens + EXCLUDED.prompt_tokens,
			completion_tokens = llm_budget_rollups.completion_tokens + EXCLUDED.completion_tokens,
			cached_tokens     = llm_budget_rollups.cached_tokens + EXCLUDED.cached_tokens,
			cost_micros       = llm_budget_rollups.cost_micros + EXCLUDED.cost_micros,
			cost_cents        = llm_budget_rollups.cost_cents + EXCLUDED.cost_cents,
			updated_at        = now()
	`

	insertUsageLogsBatchSQL = `
		INSERT INTO llm_usage_logs (
			created_at, org_id, user_id, space_id, conversation_id, run_id,
			provider_id, model, source,
			prompt_tokens, completion_tokens, cached_tokens,
			reasoning_tokens, cache_write_5m_tokens, cache_write_1h_tokens,
			original_currency, fx_rate_snapshot, cost_micros, estimated_cost_cents,
			is_estimated, latency_ms
		)
		SELECT
			t.created_at, t.org_id, NULLIF(t.user_id, '')::uuid, NULLIF(t.space_id, '')::uuid,
			NULLIF(t.conversation_id, '')::uuid, NULLIF(t.run_id, '')::uuid,
			NULLIF(t.provider_id, '')::uuid, t.model, t.source,
			t.prompt_tokens, t.completion_tokens, t.cached_tokens,
			t.reasoning_tokens, t.cache_write_5m_tokens, t.cache_write_1h_tokens,
			t.original_currency, t.fx_rate_snapshot, t.cost_micros, t.estimated_cost_cents,
			t.is_estimated, t.latency_ms
		FROM UNNEST(
			$1::timestamptz[], $2::uuid[], $3::text[], $4::text[], $5::text[], $6::text[],
			$7::text[], $8::text[], $9::text[],
			$10::int[], $11::int[], $12::int[],
			$13::bigint[], $14::bigint[], $15::bigint[],
			$16::text[], $17::numeric[], $18::bigint[], $19::bigint[],
			$20::boolean[], $21::int[]
		) AS t(
			created_at, org_id, user_id, space_id, conversation_id, run_id,
			provider_id, model, source,
			prompt_tokens, completion_tokens, cached_tokens,
			reasoning_tokens, cache_write_5m_tokens, cache_write_1h_tokens,
			original_currency, fx_rate_snapshot, cost_micros, estimated_cost_cents,
			is_estimated, latency_ms
		)
	`
)

// UsageFlusherConfig configures the batched async llm_usage_logs detail flusher.
// Budget rollups (llm_budget_rollups) are ALWAYS updated synchronously regardless of flusher mode.
type UsageFlusherConfig struct {
	FlushInterval time.Duration
	MaxBatchSize  int
	QueueCapacity int
	Logger        *slog.Logger
}

type preparedUsageRow struct {
	createdAt          time.Time
	orgID              string
	userID             string
	spaceID            string
	conversationID     string
	runID              string
	providerID         string
	model              string
	source             string
	promptTokens       int
	completionTokens   int
	cachedTokens       int
	reasoningTokens    int64
	cacheWrite5mTokens int64
	cacheWrite1hTokens int64
	origCurrency       string
	fxRate             float64
	costMicros         int64
	costCents          int64
	isEstimated        bool
	latencyMS          int
}

func (r preparedUsageRow) rollupArgs() (scopeTypes, scopeKeys, periodKeys []string) {
	ts := r.createdAt.UTC()
	monthKey := ts.Format("2006-01")
	dayKey := ts.Format("2006-01-02")

	scopeTypes = make([]string, 0, 4)
	scopeKeys = make([]string, 0, 4)
	periodKeys = make([]string, 0, 4)

	scopeTypes = append(scopeTypes, "org_total")
	scopeKeys = append(scopeKeys, r.orgID)
	periodKeys = append(periodKeys, "all")

	if r.spaceID != "" {
		scopeTypes = append(scopeTypes, "space_month")
		scopeKeys = append(scopeKeys, r.spaceID)
		periodKeys = append(periodKeys, monthKey)
	}
	if r.userID != "" {
		scopeTypes = append(scopeTypes, "user_month")
		scopeKeys = append(scopeKeys, r.userID)
		periodKeys = append(periodKeys, monthKey)
	}
	if r.model != "" {
		scopeTypes = append(scopeTypes, "alias_day")
		scopeKeys = append(scopeKeys, r.model)
		periodKeys = append(periodKeys, dayKey)
	}
	return scopeTypes, scopeKeys, periodKeys
}

func validUUIDOrEmpty(s string) string {
	trimmed := strings.TrimSpace(s)
	if trimmed == "" {
		return ""
	}
	if _, err := uuid.Parse(trimmed); err != nil {
		return ""
	}
	return trimmed
}

func (s *Store) prepareUsageRow(ctx context.Context, rec UsageRecord) (preparedUsageRow, error) {
	orgID := strings.TrimSpace(rec.OrgID)
	if _, err := uuid.Parse(orgID); err != nil {
		return preparedUsageRow{}, fmt.Errorf("%w: invalid org_id", ErrInvalid)
	}

	origCurrency := normalizeLedgerCurrency(rec.OriginalCurrency)
	baseCurrency := strings.ToUpper(strings.TrimSpace(rec.BaseCurrency))
	if baseCurrency == "" {
		baseCurrency = s.orgBaseCurrency(ctx, orgID)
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
	} else {
		createdAt = createdAt.UTC()
	}

	return preparedUsageRow{
		createdAt:          createdAt,
		orgID:              orgID,
		userID:             validUUIDOrEmpty(rec.UserID),
		spaceID:            validUUIDOrEmpty(rec.SpaceID),
		conversationID:     validUUIDOrEmpty(rec.ConversationID),
		runID:              validUUIDOrEmpty(rec.RunID),
		providerID:         validUUIDOrEmpty(rec.ProviderID),
		model:              rec.Model,
		source:             source,
		promptTokens:       promptTokens,
		completionTokens:   completionTokens,
		cachedTokens:       cachedTokens,
		reasoningTokens:    int64(reasoningTokens),
		cacheWrite5mTokens: int64(cacheWrite5mTokens),
		cacheWrite1hTokens: int64(cacheWrite1hTokens),
		origCurrency:       origCurrency,
		fxRate:             fxRate,
		costMicros:         costMicros,
		costCents:          costCents,
		isEstimated:        rec.IsEstimated,
		latencyMS:          max(0, rec.LatencyMS),
	}, nil
}

func upsertBudgetRollupsSync(ctx context.Context, pool *pgxpool.Pool, row preparedUsageRow) error {
	scopeTypes, scopeKeys, periodKeys := row.rollupArgs()
	_, err := pool.Exec(ctx, upsertBudgetRollupsSQL,
		row.orgID, scopeTypes, scopeKeys, periodKeys,
		int64(row.promptTokens), int64(row.completionTokens), int64(row.cachedTokens),
		row.costMicros, row.costCents,
	)
	if err != nil {
		return fmt.Errorf("gateway: upsert llm_budget_rollups: %w", err)
	}
	return nil
}

func insertUsageLogsBatch(ctx context.Context, pool *pgxpool.Pool, rows []preparedUsageRow) error {
	if len(rows) == 0 {
		return nil
	}
	if len(rows) == 1 {
		r := rows[0]
		_, err := pool.Exec(ctx, `
			INSERT INTO llm_usage_logs (
				created_at, org_id, user_id, space_id, conversation_id, run_id,
				provider_id, model, source,
				prompt_tokens, completion_tokens, cached_tokens,
				reasoning_tokens, cache_write_5m_tokens, cache_write_1h_tokens,
				original_currency, fx_rate_snapshot, cost_micros, estimated_cost_cents,
				is_estimated, latency_ms
			) VALUES (
				$1, $2, NULLIF($3, '')::uuid, NULLIF($4, '')::uuid, NULLIF($5, '')::uuid, NULLIF($6, '')::uuid,
				NULLIF($7, '')::uuid, $8, $9,
				$10, $11, $12,
				$13, $14, $15,
				$16, $17, $18, $19,
				$20, $21
			)
		`,
			r.createdAt, r.orgID, r.userID, r.spaceID, r.conversationID, r.runID,
			r.providerID, r.model, r.source,
			r.promptTokens, r.completionTokens, r.cachedTokens,
			r.reasoningTokens, r.cacheWrite5mTokens, r.cacheWrite1hTokens,
			r.origCurrency, r.fxRate, r.costMicros, r.costCents,
			r.isEstimated, r.latencyMS,
		)
		if err != nil {
			return fmt.Errorf("gateway: record llm usage: %w", err)
		}
		return nil
	}

	n := len(rows)
	createdAts := make([]time.Time, n)
	orgIDs := make([]string, n)
	userIDs := make([]string, n)
	spaceIDs := make([]string, n)
	convIDs := make([]string, n)
	runIDs := make([]string, n)
	provIDs := make([]string, n)
	models := make([]string, n)
	sources := make([]string, n)
	prompts := make([]int32, n)
	completions := make([]int32, n)
	cached := make([]int32, n)
	reasonings := make([]int64, n)
	w5ms := make([]int64, n)
	w1hs := make([]int64, n)
	currencies := make([]string, n)
	fxRates := make([]float64, n)
	micros := make([]int64, n)
	cents := make([]int64, n)
	estimated := make([]bool, n)
	latencies := make([]int32, n)

	for i, r := range rows {
		createdAts[i] = r.createdAt
		orgIDs[i] = r.orgID
		userIDs[i] = r.userID
		spaceIDs[i] = r.spaceID
		convIDs[i] = r.conversationID
		runIDs[i] = r.runID
		provIDs[i] = r.providerID
		models[i] = r.model
		sources[i] = r.source
		prompts[i] = int32(r.promptTokens)
		completions[i] = int32(r.completionTokens)
		cached[i] = int32(r.cachedTokens)
		reasonings[i] = r.reasoningTokens
		w5ms[i] = r.cacheWrite5mTokens
		w1hs[i] = r.cacheWrite1hTokens
		currencies[i] = r.origCurrency
		fxRates[i] = r.fxRate
		micros[i] = r.costMicros
		cents[i] = r.costCents
		estimated[i] = r.isEstimated
		latencies[i] = int32(r.latencyMS)
	}

	_, err := pool.Exec(ctx, insertUsageLogsBatchSQL,
		createdAts, orgIDs, userIDs, spaceIDs, convIDs, runIDs,
		provIDs, models, sources,
		prompts, completions, cached,
		reasonings, w5ms, w1hs,
		currencies, fxRates, micros, cents,
		estimated, latencies,
	)
	if err != nil {
		return fmt.Errorf("gateway: batch insert llm_usage_logs (%d rows): %w", n, err)
	}
	return nil
}

func recordUsageSyncBatch(ctx context.Context, pool *pgxpool.Pool, row preparedUsageRow) error {
	scopeTypes, scopeKeys, periodKeys := row.rollupArgs()
	batch := &pgx.Batch{}
	batch.Queue(upsertBudgetRollupsSQL,
		row.orgID, scopeTypes, scopeKeys, periodKeys,
		int64(row.promptTokens), int64(row.completionTokens), int64(row.cachedTokens),
		row.costMicros, row.costCents,
	)
	batch.Queue(`
		INSERT INTO llm_usage_logs (
			created_at, org_id, user_id, space_id, conversation_id, run_id,
			provider_id, model, source,
			prompt_tokens, completion_tokens, cached_tokens,
			reasoning_tokens, cache_write_5m_tokens, cache_write_1h_tokens,
			original_currency, fx_rate_snapshot, cost_micros, estimated_cost_cents,
			is_estimated, latency_ms
		) VALUES (
			$1, $2, NULLIF($3, '')::uuid, NULLIF($4, '')::uuid, NULLIF($5, '')::uuid, NULLIF($6, '')::uuid,
			NULLIF($7, '')::uuid, $8, $9,
			$10, $11, $12,
			$13, $14, $15,
			$16, $17, $18, $19,
			$20, $21
		)
	`,
		row.createdAt, row.orgID, row.userID, row.spaceID, row.conversationID, row.runID,
		row.providerID, row.model, row.source,
		row.promptTokens, row.completionTokens, row.cachedTokens,
		row.reasoningTokens, row.cacheWrite5mTokens, row.cacheWrite1hTokens,
		row.origCurrency, row.fxRate, row.costMicros, row.costCents,
		row.isEstimated, row.latencyMS,
	)

	br := pool.SendBatch(ctx, batch)
	defer br.Close()

	if _, err := br.Exec(); err != nil {
		return fmt.Errorf("gateway: upsert llm_budget_rollups: %w", err)
	}
	if _, err := br.Exec(); err != nil {
		return fmt.Errorf("gateway: record llm usage: %w", err)
	}
	return nil
}

type usageFlushBarrier struct {
	done chan error
}

type usageLogFlusher struct {
	pool          *pgxpool.Pool
	interval      time.Duration
	maxBatch      int
	logger        *slog.Logger
	queue         chan preparedUsageRow
	flushCh       chan usageFlushBarrier
	stopCh        chan struct{}
	closed        atomic.Bool
	fallbackCount atomic.Int64
	flushedBatches atomic.Int64
	flushedRows   atomic.Int64
	mu            sync.RWMutex
	wg            sync.WaitGroup
}

func newUsageLogFlusher(pool *pgxpool.Pool, cfg UsageFlusherConfig) *usageLogFlusher {
	interval := cfg.FlushInterval
	if interval <= 0 {
		interval = defaultUsageFlushInterval
	}
	maxBatch := cfg.MaxBatchSize
	if maxBatch <= 0 {
		maxBatch = defaultUsageFlushBatch
	}
	qCap := cfg.QueueCapacity
	if qCap <= 0 {
		qCap = defaultUsageQueueCap
	}
	logger := cfg.Logger
	if logger == nil {
		logger = slog.Default()
	}
	f := &usageLogFlusher{
		pool:     pool,
		interval: interval,
		maxBatch: maxBatch,
		logger:   logger,
		queue:    make(chan preparedUsageRow, qCap),
		flushCh:  make(chan usageFlushBarrier, 16),
		stopCh:   make(chan struct{}),
	}
	f.wg.Add(1)
	go f.run()
	return f
}

func (f *usageLogFlusher) enqueue(row preparedUsageRow) bool {
	if f == nil || f.closed.Load() {
		return false
	}
	f.mu.RLock()
	defer f.mu.RUnlock()
	if f.closed.Load() {
		return false
	}
	select {
	case f.queue <- row:
		return true
	default:
		f.fallbackCount.Add(1)
		return false
	}
}

func (f *usageLogFlusher) flush(ctx context.Context) error {
	if f == nil {
		return nil
	}
	waitStopped := func() error {
		done := make(chan struct{})
		go func() {
			f.wg.Wait()
			close(done)
		}()
		select {
		case <-done:
			return nil
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	if f.closed.Load() {
		return waitStopped()
	}
	barrier := usageFlushBarrier{done: make(chan error, 1)}
	select {
	case f.flushCh <- barrier:
	case <-f.stopCh:
		return waitStopped()
	case <-ctx.Done():
		return ctx.Err()
	}
	select {
	case err := <-barrier.done:
		return err
	case <-f.stopCh:
		return waitStopped()
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (f *usageLogFlusher) close(ctx context.Context) error {
	if f == nil {
		return nil
	}
	f.mu.Lock()
	if f.closed.Swap(true) {
		f.mu.Unlock()
		return nil
	}
	close(f.stopCh)
	f.mu.Unlock()

	done := make(chan struct{})
	go func() {
		f.wg.Wait()
		close(done)
	}()
	select {
	case <-done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (f *usageLogFlusher) run() {
	defer f.wg.Done()
	ticker := time.NewTicker(f.interval)
	defer ticker.Stop()

	buf := make([]preparedUsageRow, 0, f.maxBatch)
	flushBuf := func() error {
		if len(buf) == 0 {
			return nil
		}
		writeCtx, cancel := context.WithTimeout(context.Background(), usageFlushWriteTimeout)
		err := insertUsageLogsBatch(writeCtx, f.pool, buf)
		cancel()
		if err != nil {
			f.logger.Error("gateway usage flusher batch insert failed", "rows", len(buf), "error", err)
		} else {
			f.flushedBatches.Add(1)
			f.flushedRows.Add(int64(len(buf)))
		}
		buf = buf[:0]
		return err
	}

	drainQueue := func() error {
		var lastErr error
		for {
			select {
			case row := <-f.queue:
				buf = append(buf, row)
				if len(buf) >= f.maxBatch {
					if err := flushBuf(); err != nil {
						lastErr = err
					}
				}
			default:
				if err := flushBuf(); err != nil {
					lastErr = err
				}
				return lastErr
			}
		}
	}

	for {
		select {
		case row := <-f.queue:
			buf = append(buf, row)
			if len(buf) >= f.maxBatch {
				_ = flushBuf()
			}
		case <-ticker.C:
			_ = flushBuf()
		case barrier := <-f.flushCh:
			barrier.done <- drainQueue()
		case <-f.stopCh:
			_ = drainQueue()
			return
		}
	}
}

// EnableUsageFlusher starts the bounded 100ms UNNEST detail flusher for RecordUsageAsync.
// Safe to call once on daemon startup; calling repeatedly replaces any prior flusher cleanly.
func (s *Store) EnableUsageFlusher(cfg UsageFlusherConfig) {
	if s == nil || s.pool == nil {
		return
	}
	s.policyMu.Lock()
	prev := s.flusher
	s.flusher = newUsageLogFlusher(s.pool, cfg)
	s.policyMu.Unlock()
	if prev != nil {
		ctx, cancel := context.WithTimeout(context.Background(), usageFlushWriteTimeout)
		_ = prev.close(ctx)
		cancel()
	}
}

// FlushUsage waits for any queued llm_usage_logs detail rows to be flushed to PG17.
func (s *Store) FlushUsage(ctx context.Context) error {
	if s == nil {
		return nil
	}
	s.policyMu.RLock()
	fl := s.flusher
	s.policyMu.RUnlock()
	if fl == nil {
		return nil
	}
	return fl.flush(ctx)
}

// CloseUsageFlusher gracefully drains all queued detail rows to PG17 and stops the flusher.
func (s *Store) CloseUsageFlusher(ctx context.Context) error {
	if s == nil {
		return nil
	}
	s.policyMu.Lock()
	fl := s.flusher
	s.flusher = nil
	s.policyMu.Unlock()
	if fl == nil {
		return nil
	}
	return fl.close(ctx)
}

// RecordUsageAsync updates llm_budget_rollups synchronously (~0.2ms PK upsert, preserving
// strict multi-replica fail-closed budget enforcement) and enqueues the llm_usage_logs detail
// row to the batched UNNEST flusher, falling back synchronously if the flusher is inactive or full.
func (s *Store) RecordUsageAsync(ctx context.Context, rec UsageRecord) error {
	row, err := s.prepareUsageRow(ctx, rec)
	if err != nil {
		return err
	}
	s.policyMu.RLock()
	fl := s.flusher
	s.policyMu.RUnlock()
	if fl == nil {
		return recordUsageSyncBatch(ctx, s.pool, row)
	}
	// Always commit budget rollup synchronously before queuing detail row.
	if err := upsertBudgetRollupsSync(ctx, s.pool, row); err != nil {
		return err
	}
	if fl.enqueue(row) {
		return nil
	}
	// Backpressure / closed fallback: persist detail row synchronously so no row is ever lost.
	return insertUsageLogsBatch(ctx, s.pool, []preparedUsageRow{row})
}
