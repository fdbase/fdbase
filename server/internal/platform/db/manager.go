package db

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

const (
	// DefaultMinMaxConns ensures enough connections for River queues + HTTP control plane.
	DefaultMinMaxConns = 20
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

	// MinMaxConns sets a floor on pgxpool.Config.MaxConns when not explicitly
	// raised by the DSN's pool_max_conns parameter. Defaults to DefaultMinMaxConns.
	MinMaxConns int32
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
		PooledURL:   pooled,
		DirectURL:   direct,
		MinMaxConns: DefaultMinMaxConns,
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

	minMax := cfg.MinMaxConns
	if minMax <= 0 {
		minMax = DefaultMinMaxConns
	}

	directDSN := strings.TrimSpace(cfg.DirectURL)
	split := directDSN != "" && directDSN != pooledDSN

	pooledCfg, err := parsePoolConfig(pooledDSN, minMax, split)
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

	directCfg, err := parsePoolConfig(directDSN, minMax, false)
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

// Close shuts down owned pools safely and idempotently.
func (m *Manager) Close() {
	if m == nil {
		return
	}
	m.closeOnce.Do(func() {
		if m.split && m.direct != nil {
			m.direct.Close()
		}
		if m.pooled != nil {
			m.pooled.Close()
		}
	})
}

func parsePoolConfig(dsn string, minMaxConns int32, pgbouncerSafe bool) (*pgxpool.Config, error) {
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
	if cfg.MaxConns < minMaxConns {
		cfg.MaxConns = minMaxConns
	}
	if cfg.HealthCheckPeriod == 0 {
		cfg.HealthCheckPeriod = 30 * time.Second
	}
	return cfg, nil
}

func hasExplicitQueryExecMode(dsn string) bool {
	trimmed := strings.TrimSpace(dsn)
	lower := strings.ToLower(trimmed)
	if strings.HasPrefix(lower, "postgres://") || strings.HasPrefix(lower, "postgresql://") {
		if u, err := url.Parse(trimmed); err == nil {
			for k := range u.Query() {
				if strings.EqualFold(strings.TrimSpace(k), "default_query_exec_mode") {
					return true
				}
			}
		}
		return false
	}
	for _, field := range strings.Fields(lower) {
		if strings.HasPrefix(field, "default_query_exec_mode=") {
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
