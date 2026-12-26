package db

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/url"
	"os"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

const (
	// DefaultMinMaxConns sizes the primary/pooled pgxpool for 512 MB RAM density while
	// preserving concurrency for River queues + HTTP control plane.
	DefaultMinMaxConns = 12
	// DefaultDirectMaxConns sizes the dedicated session-capable Direct pool (migrations,
	// CONCURRENTLY indexes, multiplexed LISTEN/NOTIFY, advisory locks) with enough headroom
	// so background listeners and DDL/locks never starve each other.
	DefaultDirectMaxConns = 8
	// DefaultPingTimeout bounds health/readiness probes against PostgreSQL.
	DefaultPingTimeout = 5 * time.Second
)

var (
	ErrEmptyDSN = errors.New("db: pooled database URL is required")
)

// Config configures the dual-DSN PostgreSQL pool manager.
// PooledURL carries high-frequency transactional workload (e.g. PgBouncer :6432).
// DirectURL bypasses transaction pooling for migrations, CONCURRENTLY indexes,
// LISTEN/NOTIFY control signaling, and session-level advisory locks.
// When DirectURL is empty, Manager transparently reuses the Pooled pool.
type Config struct {
	PooledURL string
	DirectURL string

	// MinMaxConns configures pgxpool.Config.MaxConns for PooledURL when the DSN does
	// not explicitly specify pool_max_conns. Defaults to DefaultMinMaxConns (12).
	MinMaxConns int32

	// DirectMinMaxConns configures pgxpool.Config.MaxConns for DirectURL (when split)
	// when the DSN does not explicitly specify pool_max_conns. Defaults to DefaultDirectMaxConns (8).
	DirectMinMaxConns int32
}

// ConfigFromEnv loads dual-DSN configuration from standard FDBASE_* variables
// with fallback to DATABASE_URL / DATABASE_DIRECT_URL.
func ConfigFromEnv() Config {
	pooled := firstNonEmpty(
		os.Getenv("FDBASE_DATABASE_URL"),
		os.Getenv("DATABASE_URL"),
	)
	direct := firstNonEmpty(
		os.Getenv("FDBASE_DATABASE_DIRECT_URL"),
		os.Getenv("DATABASE_DIRECT_URL"),
	)
	return Config{
		PooledURL:         pooled,
		DirectURL:         direct,
		MinMaxConns:       DefaultMinMaxConns,
		DirectMinMaxConns: DefaultDirectMaxConns,
	}
}

// Manager owns the Pooled and Direct pgxpool.Pool pair for FDBase.
type Manager struct {
	pooled *pgxpool.Pool
	direct *pgxpool.Pool
	split  bool

	closeOnce sync.Once
}

// NewManager initializes the Pooled pool and optional Direct pool.
// If cfg.DirectURL is empty or identical to cfg.PooledURL, Direct() returns Pooled().
func NewManager(ctx context.Context, cfg Config) (*Manager, error) {
	pooledDSN := strings.TrimSpace(cfg.PooledURL)
	if pooledDSN == "" {
		return nil, ErrEmptyDSN
	}

	pooledMax := cfg.MinMaxConns
	if pooledMax <= 0 {
		pooledMax = DefaultMinMaxConns
	}
	directMax := cfg.DirectMinMaxConns
	if directMax <= 0 {
		directMax = DefaultDirectMaxConns
	}

	directDSN := strings.TrimSpace(cfg.DirectURL)
	split := directDSN != "" && directDSN != pooledDSN

	pooledCfg, err := parsePoolConfig(pooledDSN, pooledMax, split)
	if err != nil {
		return nil, fmt.Errorf("db: parse pooled dsn: %w", err)
	}
	pooled, err := pgxpool.NewWithConfig(ctx, pooledCfg)
	if err != nil {
		return nil, fmt.Errorf("db: create pooled pool: %w", err)
	}

	if !split {
		return &Manager{
			pooled: pooled,
			direct: pooled,
			split:  false,
		}, nil
	}

	directCfg, err := parsePoolConfig(directDSN, directMax, false)
	if err != nil {
		pooled.Close()
		return nil, fmt.Errorf("db: parse direct dsn: %w", err)
	}
	direct, err := pgxpool.NewWithConfig(ctx, directCfg)
	if err != nil {
		pooled.Close()
		return nil, fmt.Errorf("db: create direct pool: %w", err)
	}

	return &Manager{
		pooled: pooled,
		direct: direct,
		split:  true,
	}, nil
}

// NewManagerFromPools constructs a Manager from pre-created pools (useful for DI and tests).
// If direct is nil, pooled is reused for Direct().
func NewManagerFromPools(pooled, direct *pgxpool.Pool) (*Manager, error) {
	if pooled == nil {
		return nil, errors.New("db: pooled pool must not be nil")
	}
	if direct == nil || direct == pooled {
		return &Manager{
			pooled: pooled,
			direct: pooled,
			split:  false,
		}, nil
	}
	return &Manager{
		pooled: pooled,
		direct: direct,
		split:  true,
	}, nil
}

// Pooled returns the high-frequency connection pool (PgBouncer-compatible).
func (m *Manager) Pooled() *pgxpool.Pool {
	if m == nil {
		return nil
	}
	return m.pooled
}

// Direct returns the session-capable direct connection pool (falls back to Pooled when unsplit).
func (m *Manager) Direct() *pgxpool.Pool {
	if m == nil {
		return nil
	}
	return m.direct
}

// IsSplit reports whether Direct uses a distinct pool from Pooled.
func (m *Manager) IsSplit() bool {
	if m == nil {
		return false
	}
	return m.split
}

// Ping verifies connectivity on the Pooled pool and (when split) the Direct pool.
func (m *Manager) Ping(ctx context.Context) error {
	if m == nil || m.pooled == nil {
		return errors.New("db: manager is not initialized")
	}
	if _, hasDeadline := ctx.Deadline(); !hasDeadline {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, DefaultPingTimeout)
		defer cancel()
	}
	if err := m.pooled.Ping(ctx); err != nil {
		return fmt.Errorf("db: ping pooled: %w", err)
	}
	if m.split && m.direct != nil {
		if err := m.direct.Ping(ctx); err != nil {
			return fmt.Errorf("db: ping direct: %w", err)
		}
	}
	return nil
}

// NotificationMux returns the shared single-connection LISTEN/NOTIFY multiplexer
// bound to the Direct() session-capable pool.
func (m *Manager) NotificationMux() *PGNotificationMux {
	if m == nil {
		return nil
	}
	return SharedNotificationMux(m.Direct())
}

// Close shuts down owned notification multiplexers and pools safely and idempotently.
func (m *Manager) Close() {
	if m == nil {
		return
	}
	m.closeOnce.Do(func() {
		if m.direct != nil {
			CloseSharedNotificationMux(m.direct)
		}
		if m.pooled != nil {
			CloseSharedNotificationMux(m.pooled)
		}
		if m.split && m.direct != nil {
			m.direct.Close()
		}
		if m.pooled != nil {
			m.pooled.Close()
		}
	})
}

func parsePoolConfig(dsn string, defaultMaxConns int32, pgbouncerSafe bool) (*pgxpool.Config, error) {
	cfg, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		return nil, err
	}
	if pgbouncerSafe && !hasExplicitQueryExecMode(dsn) {
		// PgBouncer transaction pooling (pool_mode=transaction) breaks server-side named
		// prepared statements (stmtcache_* -> SQLSTATE 42P05/26000). Use CacheDescribe
		// (unnamed prepared statements with client-side describe cache) by default.
		cfg.ConnConfig.DefaultQueryExecMode = pgx.QueryExecModeCacheDescribe
	}
	if !hasExplicitPoolMaxConns(dsn) && defaultMaxConns > 0 {
		// Override pgxpool's NumCPU-derived default so 512 MB containers on high-core
		// hosts stay strictly bounded (pooled=12, direct=4) unless pool_max_conns is set.
		cfg.MaxConns = defaultMaxConns
	}
	if cfg.HealthCheckPeriod == 0 {
		cfg.HealthCheckPeriod = 30 * time.Second
	}
	return cfg, nil
}

func hasExplicitPoolMaxConns(dsn string) bool {
	return hasDSNParam(dsn, "pool_max_conns")
}

func hasExplicitQueryExecMode(dsn string) bool {
	return hasDSNParam(dsn, "default_query_exec_mode")
}

func hasDSNParam(dsn, param string) bool {
	trimmed := strings.TrimSpace(dsn)
	lower := strings.ToLower(trimmed)
	if strings.HasPrefix(lower, "postgres://") || strings.HasPrefix(lower, "postgresql://") {
		if u, err := url.Parse(trimmed); err == nil {
			for k := range u.Query() {
				if strings.EqualFold(strings.TrimSpace(k), param) {
					return true
				}
			}
		}
		return false
	}
	prefix := strings.ToLower(param) + "="
	for _, field := range strings.Fields(lower) {
		if strings.HasPrefix(field, prefix) {
			return true
		}
	}
	return false
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if trimmed := strings.TrimSpace(v); trimmed != "" {
			return trimmed
		}
	}
	return ""
}

var (
	ErrNilListenPool         = errors.New("db: listen pool is nil")
	ErrNotificationMuxClosed = errors.New("db: notification mux is closed")
	errMuxReconfigure        = errors.New("db: notification mux reconfigure")
	errMuxIdleStop           = errors.New("db: notification mux idle stop")
)

// NotificationHandler receives a PostgreSQL NOTIFY event for a subscribed channel.
type NotificationHandler func(channel, payload string)

// NotificationSubscriptionConfig configures a multiplexed LISTEN/NOTIFY subscription.
type NotificationSubscriptionConfig struct {
	Channel      string
	OnNotify     NotificationHandler
	OnConnect    func()
	OnDisconnect func()
}

type muxSubscriber struct {
	id           uint64
	channel      string
	onNotify     NotificationHandler
	onConnect    func()
	onDisconnect func()
	connected    bool
}

// PGNotificationMux multiplexes arbitrary PostgreSQL LISTEN/NOTIFY channels onto a single
// dedicated Direct-DSN connection per pool, releasing the connection and background loop
// completely whenever zero subscribers are active.
type PGNotificationMux struct {
	pool   *pgxpool.Pool
	logger *slog.Logger

	mu             sync.Mutex
	closed         bool
	nextID         uint64
	subsByChannel  map[string]map[uint64]*muxSubscriber
	listenedOnConn map[string]bool
	loopRunning    bool
	loopCancel     context.CancelFunc
	loopDone       chan struct{}
	waitCancel     context.CancelCauseFunc
	reconfigCh     chan struct{}

	connected atomic.Bool
}

var (
	sharedMuxMu       sync.Mutex
	sharedMuxRegistry = make(map[*pgxpool.Pool]*PGNotificationMux)
)

// NewPGNotificationMux creates a standalone single-connection LISTEN/NOTIFY multiplexer for pool.
func NewPGNotificationMux(pool *pgxpool.Pool, logger *slog.Logger) *PGNotificationMux {
	if logger == nil {
		logger = slog.Default()
	}
	return &PGNotificationMux{
		pool:           pool,
		logger:         logger,
		subsByChannel:  make(map[string]map[uint64]*muxSubscriber),
		listenedOnConn: make(map[string]bool),
		reconfigCh:     make(chan struct{}, 1),
	}
}

// SharedNotificationMux returns the process-wide shared PGNotificationMux for directPool,
// ensuring multiple modules (jobs, tables RealtimeHub/CalcWorker/WritebackOutbox, connectors)
// share a single Direct-DSN LISTEN session instead of pinning separate connections.
func SharedNotificationMux(directPool *pgxpool.Pool) *PGNotificationMux {
	if directPool == nil {
		return nil
	}
	sharedMuxMu.Lock()
	defer sharedMuxMu.Unlock()
	if mux, ok := sharedMuxRegistry[directPool]; ok && !mux.isClosed() {
		return mux
	}
	mux := NewPGNotificationMux(directPool, slog.Default())
	sharedMuxRegistry[directPool] = mux
	return mux
}

// CloseSharedNotificationMux stops and removes any shared PGNotificationMux registered for pool.
func CloseSharedNotificationMux(pool *pgxpool.Pool) {
	if pool == nil {
		return
	}
	sharedMuxMu.Lock()
	mux, ok := sharedMuxRegistry[pool]
	if ok {
		delete(sharedMuxRegistry, pool)
	}
	sharedMuxMu.Unlock()
	if ok && mux != nil {
		mux.Close()
	}
}

func (m *PGNotificationMux) isClosed() bool {
	if m == nil {
		return true
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.closed
}

// IsConnected reports whether the single underlying PG LISTEN session is currently active.
func (m *PGNotificationMux) IsConnected() bool {
	if m == nil {
		return false
	}
	return m.connected.Load()
}

// ActiveChannels returns the number of distinct channels with at least one active subscriber.
func (m *PGNotificationMux) ActiveChannels() int {
	if m == nil {
		return 0
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.subsByChannel)
}

// ActiveSubscribers returns the total number of registered subscribers across all channels.
func (m *PGNotificationMux) ActiveSubscribers() int {
	if m == nil {
		return 0
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	total := 0
	for _, subs := range m.subsByChannel {
		total += len(subs)
	}
	return total
}

// Subscribe registers a channel listener on the shared connection.
// When ctx is non-nil and canceled, the subscription is automatically removed.
// Calling the returned unsubscribe function is idempotent.
func (m *PGNotificationMux) Subscribe(ctx context.Context, cfg NotificationSubscriptionConfig) (func(), error) {
	if m == nil || m.pool == nil {
		return nil, ErrNilListenPool
	}
	ch := strings.TrimSpace(cfg.Channel)
	if err := ValidateIdentifier(ch); err != nil {
		return nil, fmt.Errorf("db: invalid LISTEN channel %q: %w", ch, err)
	}
	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
	}

	var immediateConnect func()

	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return nil, ErrNotificationMuxClosed
	}
	m.nextID++
	subID := m.nextID
	sub := &muxSubscriber{
		id:           subID,
		channel:      ch,
		onNotify:     cfg.OnNotify,
		onConnect:    cfg.OnConnect,
		onDisconnect: cfg.OnDisconnect,
	}
	chSubs, exists := m.subsByChannel[ch]
	if !exists {
		chSubs = make(map[uint64]*muxSubscriber)
		m.subsByChannel[ch] = chSubs
	}
	chSubs[subID] = sub

	if m.connected.Load() && m.listenedOnConn[ch] {
		sub.connected = true
		immediateConnect = sub.onConnect
	} else {
		m.ensureLoopLocked()
		m.signalReconfigureLocked()
	}
	m.mu.Unlock()

	if immediateConnect != nil {
		safeCallHook(immediateConnect)
	}

	var (
		unsubOnce sync.Once
		stopWatch chan struct{}
	)
	if ctx != nil && ctx != context.Background() {
		stopWatch = make(chan struct{})
	}

	unsubscribe := func() {
		unsubOnce.Do(func() {
			if stopWatch != nil {
				close(stopWatch)
			}
			m.removeSubscriber(ch, subID)
		})
	}

	if stopWatch != nil {
		go func() {
			select {
			case <-ctx.Done():
				unsubscribe()
			case <-stopWatch:
			}
		}()
	}

	return unsubscribe, nil
}

func (m *PGNotificationMux) removeSubscriber(channel string, subID uint64) {
	m.mu.Lock()
	chSubs, ok := m.subsByChannel[channel]
	if !ok {
		m.mu.Unlock()
		return
	}
	delete(chSubs, subID)
	channelDropped := false
	if len(chSubs) == 0 {
		delete(m.subsByChannel, channel)
		channelDropped = true
	}

	var stopCancel context.CancelFunc
	var waitDone chan struct{}
	if len(m.subsByChannel) == 0 {
		stopCancel = m.loopCancel
		waitDone = m.loopDone
		m.loopRunning = false
		m.loopCancel = nil
		m.loopDone = nil
		if m.waitCancel != nil {
			m.waitCancel(errMuxIdleStop)
		}
	} else if channelDropped {
		m.signalReconfigureLocked()
	}
	m.mu.Unlock()

	if stopCancel != nil {
		stopCancel()
		if waitDone != nil {
			<-waitDone
		}
	}
}

// Close permanently shuts down the multiplexer and releases its Direct connection.
func (m *PGNotificationMux) Close() {
	if m == nil {
		return
	}
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return
	}
	m.closed = true
	var disconnectHooks []func()
	for _, subs := range m.subsByChannel {
		for _, sub := range subs {
			if sub.connected && sub.onDisconnect != nil {
				disconnectHooks = append(disconnectHooks, sub.onDisconnect)
			}
			sub.connected = false
		}
	}
	m.subsByChannel = make(map[string]map[uint64]*muxSubscriber)
	m.listenedOnConn = make(map[string]bool)
	stopCancel := m.loopCancel
	waitDone := m.loopDone
	m.loopRunning = false
	m.loopCancel = nil
	m.loopDone = nil
	if m.waitCancel != nil {
		m.waitCancel(ErrNotificationMuxClosed)
	}
	m.connected.Store(false)
	m.mu.Unlock()

	if stopCancel != nil {
		stopCancel()
		if waitDone != nil {
			<-waitDone
		}
	}
	for _, fn := range disconnectHooks {
		safeCallHook(fn)
	}
}

func (m *PGNotificationMux) ensureLoopLocked() {
	if m.loopRunning || m.closed {
		return
	}
	loopCtx, loopCancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	m.loopRunning = true
	m.loopCancel = loopCancel
	m.loopDone = done
	go m.runLoop(loopCtx, done)
}

func (m *PGNotificationMux) signalReconfigureLocked() {
	select {
	case m.reconfigCh <- struct{}{}:
	default:
	}
	if m.waitCancel != nil {
		m.waitCancel(errMuxReconfigure)
	}
}

func (m *PGNotificationMux) runLoop(ctx context.Context, done chan struct{}) {
	defer close(done)
	backoff := 100 * time.Millisecond
	const maxBackoff = 5 * time.Second

	for {
		if ctx.Err() != nil || !m.hasDesiredChannels() {
			m.connected.Store(false)
			return
		}

		connectedOnce, reconfigRestart, err := m.listenSession(ctx)
		if ctx.Err() != nil || !m.hasDesiredChannels() {
			m.markAllDisconnected()
			return
		}
		if reconfigRestart {
			backoff = 100 * time.Millisecond
			continue
		}

		m.markAllDisconnected()
		if connectedOnce {
			backoff = 100 * time.Millisecond
		}
		if err != nil {
			m.logger.Warn("pg notification mux LISTEN session interrupted; reconnecting",
				"backoff", backoff.String(),
				"error", err,
			)
		}

		timer := time.NewTimer(backoff)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
		backoff *= 2
		if backoff > maxBackoff {
			backoff = maxBackoff
		}
	}
}

func (m *PGNotificationMux) hasDesiredChannels() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return !m.closed && len(m.subsByChannel) > 0
}

func (m *PGNotificationMux) desiredChannelsSnapshot() []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed || len(m.subsByChannel) == 0 {
		return nil
	}
	out := make([]string, 0, len(m.subsByChannel))
	for ch := range m.subsByChannel {
		out = append(out, ch)
	}
	sort.Strings(out)
	return out
}

func (m *PGNotificationMux) listenSession(ctx context.Context) (connectedOnce bool, reconfigRestart bool, retErr error) {
	conn, err := m.pool.Acquire(ctx)
	if err != nil {
		return false, false, err
	}
	activeOnConn := make(map[string]bool)
	defer func() {
		m.mu.Lock()
		m.listenedOnConn = make(map[string]bool)
		m.waitCancel = nil
		m.mu.Unlock()

		cleanupCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		needClose := conn.Conn().IsClosed() ||
			reconfigRestart ||
			(retErr != nil && !errors.Is(retErr, context.Canceled) && !errors.Is(retErr, context.DeadlineExceeded))
		if len(activeOnConn) > 0 && !needClose {
			if _, unlistenErr := conn.Exec(cleanupCtx, "UNLISTEN *"); unlistenErr != nil {
				needClose = true
			}
		}
		if needClose && !conn.Conn().IsClosed() {
			_ = conn.Conn().Close(cleanupCtx)
		}
		conn.Release()
	}()

	syncSubscriptions := func(isReconfig bool) error {
		select {
		case <-m.reconfigCh:
		default:
		}
		desired := m.desiredChannelsSnapshot()
		desiredSet := make(map[string]bool, len(desired))
		for _, ch := range desired {
			desiredSet[ch] = true
		}

		for ch := range activeOnConn {
			if !desiredSet[ch] {
				if _, execErr := conn.Exec(ctx, "UNLISTEN "+ch); execErr != nil {
					return execErr
				}
				delete(activeOnConn, ch)
			}
		}
		for _, ch := range desired {
			if !activeOnConn[ch] {
				if _, execErr := conn.Exec(ctx, "LISTEN "+ch); execErr != nil {
					return execErr
				}
				activeOnConn[ch] = true
			}
		}

		var connectHooks []func()
		m.mu.Lock()
		cp := make(map[string]bool, len(activeOnConn))
		for k, v := range activeOnConn {
			cp[k] = v
		}
		m.listenedOnConn = cp
		m.connected.Store(len(activeOnConn) > 0)
		for ch, subs := range m.subsByChannel {
			if !activeOnConn[ch] {
				continue
			}
			for _, sub := range subs {
				if !sub.connected {
					sub.connected = true
					if sub.onConnect != nil {
						connectHooks = append(connectHooks, sub.onConnect)
					}
				}
			}
		}
		m.mu.Unlock()

		for _, fn := range connectHooks {
			safeCallHook(fn)
		}
		_ = isReconfig
		return nil
	}

	if err := syncSubscriptions(false); err != nil {
		return false, false, err
	}
	connectedOnce = true

	for {
		if ctx.Err() != nil || !m.hasDesiredChannels() {
			return connectedOnce, false, ctx.Err()
		}

		waitCtx, waitCancel := context.WithCancelCause(ctx)
		m.mu.Lock()
		m.waitCancel = waitCancel
		pendingReconfig := false
		select {
		case <-m.reconfigCh:
			pendingReconfig = true
		default:
		}
		m.mu.Unlock()

		if pendingReconfig {
			waitCancel(nil)
			if conn.Conn().IsClosed() {
				return connectedOnce, true, nil
			}
			if syncErr := syncSubscriptions(true); syncErr != nil {
				return connectedOnce, true, syncErr
			}
			continue
		}

		notif, waitErr := conn.Conn().WaitForNotification(waitCtx)
		cause := context.Cause(waitCtx)
		waitCancel(nil)

		if waitErr != nil {
			if errors.Is(cause, errMuxReconfigure) {
				if conn.Conn().IsClosed() {
					return connectedOnce, true, nil
				}
				if syncErr := syncSubscriptions(true); syncErr != nil {
					return connectedOnce, true, syncErr
				}
				continue
			}
			if errors.Is(cause, errMuxIdleStop) || errors.Is(cause, ErrNotificationMuxClosed) || ctx.Err() != nil {
				return connectedOnce, false, nil
			}
			return connectedOnce, false, waitErr
		}

		if notif != nil {
			m.dispatchNotification(notif.Channel, notif.Payload)
		}
	}
}

func (m *PGNotificationMux) dispatchNotification(channel, payload string) {
	m.mu.Lock()
	subsMap := m.subsByChannel[channel]
	if len(subsMap) == 0 {
		m.mu.Unlock()
		return
	}
	handlers := make([]NotificationHandler, 0, len(subsMap))
	for _, sub := range subsMap {
		if sub.onNotify != nil {
			handlers = append(handlers, sub.onNotify)
		}
	}
	m.mu.Unlock()

	for _, h := range handlers {
		safeCallNotify(h, channel, payload)
	}
}

func (m *PGNotificationMux) markAllDisconnected() {
	m.connected.Store(false)
	var hooks []func()
	m.mu.Lock()
	m.listenedOnConn = make(map[string]bool)
	for _, subs := range m.subsByChannel {
		for _, sub := range subs {
			if sub.connected {
				sub.connected = false
				if sub.onDisconnect != nil {
					hooks = append(hooks, sub.onDisconnect)
				}
			}
		}
	}
	m.mu.Unlock()

	for _, fn := range hooks {
		safeCallHook(fn)
	}
}

func safeCallHook(fn func()) {
	if fn == nil {
		return
	}
	defer func() {
		_ = recover()
	}()
	fn()
}

func safeCallNotify(fn NotificationHandler, channel, payload string) {
	if fn == nil {
		return
	}
	defer func() {
		_ = recover()
	}()
	fn(channel, payload)
}
