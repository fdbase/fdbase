package gateway

import (
	"context"
	"fmt"
	"log/slog"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

const (
	defaultUsageFlushInterval = 100 * time.Millisecond
	maxGroupCommitCoalesce    = 2 * time.Millisecond
	defaultUsageFlushBatch    = 64
	defaultUsageQueueCap      = 2048
	usageFlushWriteTimeout    = 5 * time.Second

	insertUsageLogsBatchSQL = `
		INSERT INTO llm_usage_logs (
			created_at, org_id, user_id, space_id, conversation_id, run_id, provider_id, model, source,
			prompt_tokens, completion_tokens, cached_tokens, reasoning_tokens, cache_write_5m_tokens, cache_write_1h_tokens,
			original_currency, fx_rate_snapshot, cost_micros, estimated_cost_cents, is_estimated, latency_ms
		)
		SELECT
			t.created_at, t.org_id, NULLIF(t.user_id, '')::uuid, NULLIF(t.space_id, '')::uuid,
			NULLIF(t.conversation_id, '')::uuid, NULLIF(t.run_id, '')::uuid, NULLIF(t.provider_id, '')::uuid, t.model, t.source,
			t.prompt_tokens, t.completion_tokens, t.cached_tokens, t.reasoning_tokens, t.cache_write_5m_tokens, t.cache_write_1h_tokens,
			t.original_currency, t.fx_rate_snapshot, t.cost_micros, t.estimated_cost_cents, t.is_estimated, t.latency_ms
		FROM UNNEST(
			$1::timestamptz[], $2::uuid[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::text[],
			$10::int[], $11::int[], $12::int[], $13::bigint[], $14::bigint[], $15::bigint[],
			$16::text[], $17::numeric[], $18::bigint[], $19::bigint[], $20::boolean[], $21::int[]
		) AS t(
			created_at, org_id, user_id, space_id, conversation_id, run_id, provider_id, model, source,
			prompt_tokens, completion_tokens, cached_tokens, reasoning_tokens, cache_write_5m_tokens, cache_write_1h_tokens,
			original_currency, fx_rate_snapshot, cost_micros, estimated_cost_cents, is_estimated, latency_ms
		)`
)

// UsageFlusherConfig configures the atomic group-commit flusher for llm_budget_rollups + llm_usage_logs.
type UsageFlusherConfig struct {
	FlushInterval time.Duration
	MaxBatchSize  int
	QueueCapacity int
	Logger        *slog.Logger
}

type preparedUsageRow struct {
	createdAt, orgID, userID, spaceID, conversationID, runID, providerID, model, source, origCurrency string
	ts                                                                                                time.Time
	promptTokens, completionTokens, cachedTokens, latencyMS                                           int
	reasoningTokens, cacheWrite5mTokens, cacheWrite1hTokens, costMicros, preReservedMicros, costCents int64
	fxRate                                                                                            float64
	isEstimated                                                                                       bool
}

func (r preparedUsageRow) rollupArgs() (scopeTypes, scopeKeys, periodKeys []string) {
	ts := r.ts.UTC()
	monthKey, dayKey := ts.Format("2006-01"), ts.Format("2006-01-02")
	scopeTypes = []string{"org_total"}
	scopeKeys = []string{r.orgID}
	periodKeys = []string{"all"}
	if r.spaceID != "" {
		scopeTypes, scopeKeys, periodKeys = append(scopeTypes, "space_month"), append(scopeKeys, r.spaceID), append(periodKeys, monthKey)
	}
	if r.userID != "" {
		scopeTypes, scopeKeys, periodKeys = append(scopeTypes, "user_month"), append(scopeKeys, r.userID), append(periodKeys, monthKey)
	}
	if r.model != "" {
		scopeTypes, scopeKeys, periodKeys = append(scopeTypes, "alias_day"), append(scopeKeys, r.model), append(periodKeys, dayKey)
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
	promptTokens, completionTokens, cachedTokens := max(0, rec.PromptTokens), max(0, rec.CompletionTokens), max(0, rec.CachedTokens)
	reasoningTokens, cacheWrite5mTokens, cacheWrite1hTokens := max(0, rec.ReasoningTokens), max(0, rec.CacheWrite5mTokens), max(0, rec.CacheWrite1hTokens)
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
		ts: createdAt, orgID: orgID, userID: validUUIDOrEmpty(rec.UserID), spaceID: validUUIDOrEmpty(rec.SpaceID),
		conversationID: validUUIDOrEmpty(rec.ConversationID), runID: validUUIDOrEmpty(rec.RunID),
		providerID: validUUIDOrEmpty(rec.ProviderID), model: rec.Model, source: source, origCurrency: origCurrency,
		promptTokens: promptTokens, completionTokens: completionTokens, cachedTokens: cachedTokens,
		reasoningTokens: int64(reasoningTokens), cacheWrite5mTokens: int64(cacheWrite5mTokens), cacheWrite1hTokens: int64(cacheWrite1hTokens),
		fxRate: fxRate, costMicros: costMicros, preReservedMicros: max(int64(0), rec.PreReservedMicros), costCents: costCents,
		isEstimated: rec.IsEstimated, latencyMS: max(0, rec.LatencyMS),
	}, nil
}

type batchExecer interface {
	Exec(ctx context.Context, sql string, arguments ...any) (pgconn.CommandTag, error)
}

type rollupAggKey struct{ orgID, scopeType, scopeKey, periodKey string }
type rollupAggDelta struct{ reqCount, promptTokens, completionTokens, cachedTokens, costMicrosDelta, costCents int64 }

func upsertBudgetRollupsBatchExec(ctx context.Context, ex batchExecer, rows []preparedUsageRow) error {
	if len(rows) == 0 {
		return nil
	}
	agg := make(map[rollupAggKey]rollupAggDelta, len(rows)*4)
	for _, r := range rows {
		stList, skList, pkList := r.rollupArgs()
		deltaMicros := r.costMicros - r.preReservedMicros
		for i := range stList {
			k := rollupAggKey{r.orgID, stList[i], skList[i], pkList[i]}
			cur := agg[k]
			cur.reqCount++
			cur.promptTokens += int64(r.promptTokens)
			cur.completionTokens += int64(r.completionTokens)
			cur.cachedTokens += int64(r.cachedTokens)
			cur.costMicrosDelta += deltaMicros
			cur.costCents += r.costCents
			agg[k] = cur
		}
	}
	keys := make([]rollupAggKey, 0, len(agg))
	for k := range agg {
		keys = append(keys, k)
	}
	sort.Slice(keys, func(i, j int) bool {
		if keys[i].orgID != keys[j].orgID {
			return keys[i].orgID < keys[j].orgID
		}
		if keys[i].scopeType != keys[j].scopeType {
			return keys[i].scopeType < keys[j].scopeType
		}
		if keys[i].scopeKey != keys[j].scopeKey {
			return keys[i].scopeKey < keys[j].scopeKey
		}
		return keys[i].periodKey < keys[j].periodKey
	})
	n := len(keys)
	orgIDs, scopeTypes, scopeKeys, periodKeys := make([]string, n), make([]string, n), make([]string, n), make([]string, n)
	reqCounts, prompts, completions, cached, microDeltas, cents := make([]int64, n), make([]int64, n), make([]int64, n), make([]int64, n), make([]int64, n), make([]int64, n)
	for i, k := range keys {
		d := agg[k]
		orgIDs[i], scopeTypes[i], scopeKeys[i], periodKeys[i] = k.orgID, k.scopeType, k.scopeKey, k.periodKey
		reqCounts[i], prompts[i], completions[i], cached[i], microDeltas[i], cents[i] = d.reqCount, d.promptTokens, d.completionTokens, d.cachedTokens, d.costMicrosDelta, d.costCents
	}
	_, err := ex.Exec(ctx, `
		WITH incoming AS (
			SELECT t.org_id, t.scope_type, t.scope_key, t.period_key,
			       t.req_count, t.prompt_tokens, t.completion_tokens, t.cached_tokens, t.cost_micros_delta, t.cost_cents
			FROM UNNEST($1::uuid[], $2::text[], $3::text[], $4::text[], $5::bigint[], $6::bigint[], $7::bigint[], $8::bigint[], $9::bigint[], $10::bigint[])
			  AS t(org_id, scope_type, scope_key, period_key, req_count, prompt_tokens, completion_tokens, cached_tokens, cost_micros_delta, cost_cents)
		),
		updated AS (
			UPDATE llm_budget_rollups AS r
			SET request_count = r.request_count + inc.req_count, prompt_tokens = r.prompt_tokens + inc.prompt_tokens,
			    completion_tokens = r.completion_tokens + inc.completion_tokens, cached_tokens = r.cached_tokens + inc.cached_tokens,
			    cost_micros = GREATEST(0, r.cost_micros + inc.cost_micros_delta), cost_cents = r.cost_cents + inc.cost_cents, updated_at = now()
			FROM incoming inc
			WHERE r.org_id = inc.org_id AND r.scope_type = inc.scope_type AND r.scope_key = inc.scope_key AND r.period_key = inc.period_key
			RETURNING r.org_id, r.scope_type, r.scope_key, r.period_key
		)
		INSERT INTO llm_budget_rollups (
			org_id, scope_type, scope_key, period_key, request_count, prompt_tokens, completion_tokens, cached_tokens, cost_micros, cost_cents, updated_at
		)
		SELECT inc.org_id, inc.scope_type, inc.scope_key, inc.period_key,
		       inc.req_count, inc.prompt_tokens, inc.completion_tokens, inc.cached_tokens, GREATEST(0, inc.cost_micros_delta), inc.cost_cents, now()
		FROM incoming inc
		LEFT JOIN updated u ON u.org_id = inc.org_id AND u.scope_type = inc.scope_type AND u.scope_key = inc.scope_key AND u.period_key = inc.period_key
		WHERE u.org_id IS NULL
		ORDER BY inc.org_id, inc.scope_type, inc.scope_key, inc.period_key
		ON CONFLICT (org_id, scope_type, scope_key, period_key) DO UPDATE SET
			request_count = llm_budget_rollups.request_count + EXCLUDED.request_count, prompt_tokens = llm_budget_rollups.prompt_tokens + EXCLUDED.prompt_tokens,
			completion_tokens = llm_budget_rollups.completion_tokens + EXCLUDED.completion_tokens, cached_tokens = llm_budget_rollups.cached_tokens + EXCLUDED.cached_tokens,
			cost_micros = GREATEST(0, llm_budget_rollups.cost_micros + EXCLUDED.cost_micros), cost_cents = llm_budget_rollups.cost_cents + EXCLUDED.cost_cents, updated_at = now()
	`, orgIDs, scopeTypes, scopeKeys, periodKeys, reqCounts, prompts, completions, cached, microDeltas, cents)
	if err != nil {
		return fmt.Errorf("gateway: upsert llm_budget_rollups: %w", err)
	}
	return nil
}

func insertUsageLogsBatchExec(ctx context.Context, ex batchExecer, rows []preparedUsageRow) error {
	n := len(rows)
	if n == 0 {
		return nil
	}
	createdAts := make([]time.Time, n)
	orgIDs, userIDs, spaceIDs, convIDs, runIDs, provIDs, models, sources, currencies := make([]string, n), make([]string, n), make([]string, n), make([]string, n), make([]string, n), make([]string, n), make([]string, n), make([]string, n), make([]string, n)
	prompts, completions, cached, latencies := make([]int32, n), make([]int32, n), make([]int32, n), make([]int32, n)
	reasonings, w5ms, w1hs, micros, cents := make([]int64, n), make([]int64, n), make([]int64, n), make([]int64, n), make([]int64, n)
	fxRates := make([]float64, n)
	estimated := make([]bool, n)
	for i, r := range rows {
		createdAts[i], orgIDs[i], userIDs[i], spaceIDs[i] = r.ts, r.orgID, r.userID, r.spaceID
		convIDs[i], runIDs[i], provIDs[i], models[i], sources[i] = r.conversationID, r.runID, r.providerID, r.model, r.source
		prompts[i], completions[i], cached[i], latencies[i] = int32(r.promptTokens), int32(r.completionTokens), int32(r.cachedTokens), int32(r.latencyMS)
		reasonings[i], w5ms[i], w1hs[i], micros[i], cents[i] = r.reasoningTokens, r.cacheWrite5mTokens, r.cacheWrite1hTokens, r.costMicros, r.costCents
		currencies[i], fxRates[i], estimated[i] = r.origCurrency, r.fxRate, r.isEstimated
	}
	if _, err := ex.Exec(ctx, insertUsageLogsBatchSQL,
		createdAts, orgIDs, userIDs, spaceIDs, convIDs, runIDs, provIDs, models, sources,
		prompts, completions, cached, reasonings, w5ms, w1hs, currencies, fxRates, micros, cents, estimated, latencies,
	); err != nil {
		return fmt.Errorf("gateway: batch insert llm_usage_logs (%d rows): %w", n, err)
	}
	return nil
}

// recordUsageBatchAtomicTx persists BOTH llm_budget_rollups and llm_usage_logs inside a single PG transaction.
func recordUsageBatchAtomicTx(ctx context.Context, pool *pgxpool.Pool, rows []preparedUsageRow) error {
	if len(rows) == 0 {
		return nil
	}
	if pool == nil {
		return fmt.Errorf("gateway: database pool unavailable")
	}
	tx, err := pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("gateway: begin usage batch tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if err := upsertBudgetRollupsBatchExec(ctx, tx, rows); err != nil {
		return err
	}
	if err := insertUsageLogsBatchExec(ctx, tx, rows); err != nil {
		return err
	}
	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("gateway: commit usage batch tx: %w", err)
	}
	return nil
}

func recordUsageSyncBatch(ctx context.Context, pool *pgxpool.Pool, row preparedUsageRow) error {
	return recordUsageBatchAtomicTx(ctx, pool, []preparedUsageRow{row})
}

type usageFlushWorkItem struct {
	row  preparedUsageRow
	done chan error
}

type usageFlushBarrier struct{ done chan error }

type usageLogFlusher struct {
	pool                                         *pgxpool.Pool
	interval, coalesceWindow                     time.Duration
	maxBatch                                     int
	logger                                       *slog.Logger
	queue                                        chan usageFlushWorkItem
	flushCh                                      chan usageFlushBarrier
	stopCh                                       chan struct{}
	closed                                       atomic.Bool
	fallbackCount, flushedBatches, flushedRows   atomic.Int64
	mu                                           sync.RWMutex
	wg                                           sync.WaitGroup
}

func newUsageLogFlusher(pool *pgxpool.Pool, cfg UsageFlusherConfig) *usageLogFlusher {
	interval := cfg.FlushInterval
	if interval <= 0 {
		interval = defaultUsageFlushInterval
	}
	coalesce := min(interval, maxGroupCommitCoalesce)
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
		pool: pool, interval: interval, coalesceWindow: coalesce, maxBatch: maxBatch, logger: logger,
		queue: make(chan usageFlushWorkItem, qCap), flushCh: make(chan usageFlushBarrier, 16), stopCh: make(chan struct{}),
	}
	f.wg.Add(1)
	go f.run()
	return f
}

func (f *usageLogFlusher) submit(row preparedUsageRow) (<-chan error, bool) {
	if f == nil || f.closed.Load() {
		return nil, false
	}
	f.mu.RLock()
	defer f.mu.RUnlock()
	if f.closed.Load() {
		return nil, false
	}
	done := make(chan error, 1)
	select {
	case f.queue <- usageFlushWorkItem{row: row, done: done}:
		return done, true
	default:
		f.fallbackCount.Add(1)
		return nil, false
	}
}

func (f *usageLogFlusher) waitStopped(ctx context.Context) error {
	done := make(chan struct{})
	go func() { f.wg.Wait(); close(done) }()
	select {
	case <-done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (f *usageLogFlusher) flush(ctx context.Context) error {
	if f == nil {
		return nil
	}
	if f.closed.Load() {
		return f.waitStopped(ctx)
	}
	barrier := usageFlushBarrier{done: make(chan error, 1)}
	select {
	case f.flushCh <- barrier:
	case <-f.stopCh:
		return f.waitStopped(ctx)
	case <-ctx.Done():
		return ctx.Err()
	}
	select {
	case err := <-barrier.done:
		return err
	case <-f.stopCh:
		return f.waitStopped(ctx)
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
	return f.waitStopped(ctx)
}

func (f *usageLogFlusher) run() {
	defer f.wg.Done()
	var coalesceTimer *time.Timer
	var coalesceC <-chan time.Time
	stopTimer := func() {
		if coalesceTimer != nil {
			if !coalesceTimer.Stop() {
				select {
				case <-coalesceTimer.C:
				default:
				}
			}
			coalesceC = nil
		}
	}
	armTimer := func() {
		if coalesceC != nil {
			return
		}
		if coalesceTimer == nil {
			coalesceTimer = time.NewTimer(f.coalesceWindow)
		} else {
			coalesceTimer.Reset(f.coalesceWindow)
		}
		coalesceC = coalesceTimer.C
	}
	defer stopTimer()

	buf := make([]usageFlushWorkItem, 0, f.maxBatch)
	rowsScratch := make([]preparedUsageRow, 0, f.maxBatch)
	flushBuf := func() error {
		stopTimer()
		if len(buf) == 0 {
			return nil
		}
		rowsScratch = rowsScratch[:0]
		for _, it := range buf {
			rowsScratch = append(rowsScratch, it.row)
		}
		writeCtx, cancel := context.WithTimeout(context.Background(), usageFlushWriteTimeout)
		err := recordUsageBatchAtomicTx(writeCtx, f.pool, rowsScratch)
		cancel()
		if err != nil {
			f.logger.Error("gateway usage group-commit tx failed", "rows", len(buf), "error", err)
		} else {
			f.flushedBatches.Add(1)
			f.flushedRows.Add(int64(len(buf)))
		}
		for _, it := range buf {
			if it.done != nil {
				it.done <- err
			}
		}
		buf = buf[:0]
		return err
	}
	drainQueue := func() error {
		var lastErr error
		for {
			select {
			case item := <-f.queue:
				buf = append(buf, item)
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
		case item := <-f.queue:
			buf = append(buf, item)
			for len(buf) < f.maxBatch {
				select {
				case next := <-f.queue:
					buf = append(buf, next)
				default:
					goto ready
				}
			}
		ready:
			if len(buf) >= f.maxBatch {
				_ = flushBuf()
			} else {
				armTimer()
			}
		case <-coalesceC:
			coalesceC = nil
			_ = flushBuf()
		case barrier := <-f.flushCh:
			barrier.done <- drainQueue()
		case <-f.stopCh:
			_ = drainQueue()
			return
		}
	}
}

// EnableUsageFlusher starts the bounded atomic group-commit flusher for RecordUsageAsync.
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

// FlushUsage waits for any queued usage group-commit items to be flushed to PG17.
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

// CloseUsageFlusher gracefully drains all queued usage items to PG17 and stops the flusher.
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

// RecordUsageAsync commits BOTH llm_budget_rollups and llm_usage_logs atomically inside a
// single group-commit PostgreSQL transaction, falling back synchronously under backpressure.
func (s *Store) RecordUsageAsync(ctx context.Context, rec UsageRecord) error {
	row, err := s.prepareUsageRow(ctx, rec)
	if err != nil {
		return err
	}
	s.policyMu.RLock()
	fl := s.flusher
	s.policyMu.RUnlock()
	if fl == nil {
		return recordUsageBatchAtomicTx(ctx, s.pool, []preparedUsageRow{row})
	}
	if doneCh, ok := fl.submit(row); ok {
		select {
		case commitErr := <-doneCh:
			return commitErr
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	return recordUsageBatchAtomicTx(ctx, s.pool, []preparedUsageRow{row})
}
