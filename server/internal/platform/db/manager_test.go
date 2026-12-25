package db

import (
	"context"
	"errors"
	"testing"

	"github.com/jackc/pgx/v5"
)

func TestConfigFromEnvPrecedence(t *testing.T) {
	t.Setenv("FDBASE_DATABASE_URL", "")
	t.Setenv("DATABASE_URL", "postgres://fallback@127.0.0.1:5432/db")
	t.Setenv("FDBASE_DATABASE_DIRECT_URL", "")
	t.Setenv("DATABASE_DIRECT_URL", "postgres://fallback-direct@127.0.0.1:5432/db")

	cfg := ConfigFromEnv()
	if cfg.PooledURL != "postgres://fallback@127.0.0.1:5432/db" {
		t.Fatalf("unexpected PooledURL: %q", cfg.PooledURL)
	}
	if cfg.DirectURL != "postgres://fallback-direct@127.0.0.1:5432/db" {
		t.Fatalf("unexpected DirectURL: %q", cfg.DirectURL)
	}

	t.Setenv("FDBASE_DATABASE_URL", "postgres://primary@127.0.0.1:6432/fdbase")
	t.Setenv("FDBASE_DATABASE_DIRECT_URL", "postgres://direct@127.0.0.1:5432/fdbase")
	cfg = ConfigFromEnv()
	if cfg.PooledURL != "postgres://primary@127.0.0.1:6432/fdbase" {
		t.Fatalf("expected FDBASE_DATABASE_URL to win, got %q", cfg.PooledURL)
	}
	if cfg.DirectURL != "postgres://direct@127.0.0.1:5432/fdbase" {
		t.Fatalf("expected FDBASE_DATABASE_DIRECT_URL to win, got %q", cfg.DirectURL)
	}
}

func TestNewManagerValidationAndDualDSN(t *testing.T) {
	ctx := context.Background()

	if _, err := NewManager(ctx, Config{}); !errors.Is(err, ErrEmptyDSN) {
		t.Fatalf("expected ErrEmptyDSN, got %v", err)
	}

	if _, err := NewManager(ctx, Config{PooledURL: "://bad-dsn"}); err == nil {
		t.Fatalf("expected parse error for malformed pooled dsn")
	}

	// pgxpool.NewWithConfig creates pools lazily (does not dial until Acquire/Ping),
	// allowing offline verification of single-DSN reuse vs dual-DSN split.
	pooledDSN := "postgres://fdbase:secret@127.0.0.1:6432/fdbase?sslmode=disable"
	directDSN := "postgres://fdbase:secret@127.0.0.1:5432/fdbase?sslmode=disable"

	// 1. DirectURL omitted => Direct() reuses Pooled()
	mSingle, err := NewManager(ctx, Config{PooledURL: pooledDSN})
	if err != nil {
		t.Fatalf("NewManager single dsn: %v", err)
	}
	defer mSingle.Close()
	if mSingle.IsSplit() {
		t.Fatalf("expected IsSplit() == false when DirectURL is empty")
	}
	if mSingle.Pooled() == nil || mSingle.Direct() == nil {
		t.Fatalf("expected non-nil pools")
	}
	if mSingle.Pooled() != mSingle.Direct() {
		t.Fatalf("expected Direct() to reuse Pooled() when DirectURL is empty")
	}
	if got := mSingle.Pooled().Config().MaxConns; got < DefaultMinMaxConns {
		t.Fatalf("expected MaxConns >= %d, got %d", DefaultMinMaxConns, got)
	}

	// 2. DirectURL identical to PooledURL => still unsplit
	mSame, err := NewManager(ctx, Config{PooledURL: pooledDSN, DirectURL: pooledDSN})
	if err != nil {
		t.Fatalf("NewManager same dsn: %v", err)
	}
	defer mSame.Close()
	if mSame.IsSplit() || mSame.Pooled() != mSame.Direct() {
		t.Fatalf("expected identical DSNs to reuse single pool")
	}

	// 3. DirectURL distinct => split pools
	mSplit, err := NewManager(ctx, Config{PooledURL: pooledDSN, DirectURL: directDSN})
	if err != nil {
		t.Fatalf("NewManager split dsn: %v", err)
	}
	if !mSplit.IsSplit() {
		t.Fatalf("expected IsSplit() == true when DirectURL differs")
	}
	if mSplit.Pooled() == mSplit.Direct() {
		t.Fatalf("expected distinct Pooled() and Direct() pools")
	}
	// Close must be idempotent
	mSplit.Close()
	mSplit.Close()

	// 4. Invalid DirectURL cleans up pooled cleanly and returns error
	if _, err := NewManager(ctx, Config{PooledURL: pooledDSN, DirectURL: "://invalid"}); err == nil {
		t.Fatalf("expected error for invalid DirectURL")
	}
}

func TestNewManagerFromPoolsNilGuard(t *testing.T) {
	if _, err := NewManagerFromPools(nil, nil); err == nil {
		t.Fatalf("expected error for nil pooled pool")
	}
	var m *Manager
	if m.Pooled() != nil || m.Direct() != nil || m.IsSplit() {
		t.Fatalf("nil manager accessors should return zero values")
	}
	if err := m.Ping(context.Background()); err == nil {
		t.Fatalf("expected error pinging nil manager")
	}
	m.Close() // should not panic
}

func TestNewManagerPgBouncerDefaultQueryExecMode(t *testing.T) {
	ctx := context.Background()
	pooledDSN := "postgres://fdbase:secret@127.0.0.1:6432/fdbase?sslmode=disable"
	directDSN := "postgres://fdbase:secret@127.0.0.1:5432/fdbase?sslmode=disable"

	// 1. Split Pooled/Direct DSN must disable named prepared statements on Pooled() for PgBouncer transaction pooling.
	mSplit, err := NewManager(ctx, Config{PooledURL: pooledDSN, DirectURL: directDSN})
	if err != nil {
		t.Fatalf("NewManager split: %v", err)
	}
	defer mSplit.Close()

	pooledMode := mSplit.Pooled().Config().ConnConfig.DefaultQueryExecMode
	if pooledMode == pgx.QueryExecModeCacheStatement {
		t.Fatalf("split Pooled() DefaultQueryExecMode must not use named prepared statements (QueryExecModeCacheStatement); got %v", pooledMode)
	}
	if pooledMode != pgx.QueryExecModeCacheDescribe && pooledMode != pgx.QueryExecModeExec && pooledMode != pgx.QueryExecModeSimpleProtocol {
		t.Fatalf("unexpected split Pooled() DefaultQueryExecMode: %v", pooledMode)
	}
	if directMode := mSplit.Direct().Config().ConnConfig.DefaultQueryExecMode; directMode != pgx.QueryExecModeCacheStatement {
		t.Fatalf("split Direct() DefaultQueryExecMode = %v, want QueryExecModeCacheStatement", directMode)
	}

	// 2. Explicit default_query_exec_mode in Pooled DSN must be honored.
	explicitPooled := pooledDSN + "&default_query_exec_mode=simple_protocol"
	mExplicit, err := NewManager(ctx, Config{PooledURL: explicitPooled, DirectURL: directDSN})
	if err != nil {
		t.Fatalf("NewManager explicit mode: %v", err)
	}
	defer mExplicit.Close()
	if got := mExplicit.Pooled().Config().ConnConfig.DefaultQueryExecMode; got != pgx.QueryExecModeSimpleProtocol {
		t.Fatalf("explicit Pooled() DefaultQueryExecMode = %v, want QueryExecModeSimpleProtocol", got)
	}

	// 3. Unsplit single DSN keeps pgx default QueryExecModeCacheStatement.
	mSingle, err := NewManager(ctx, Config{PooledURL: directDSN})
	if err != nil {
		t.Fatalf("NewManager single: %v", err)
	}
	defer mSingle.Close()
	if got := mSingle.Pooled().Config().ConnConfig.DefaultQueryExecMode; got != pgx.QueryExecModeCacheStatement {
		t.Fatalf("single DSN DefaultQueryExecMode = %v, want QueryExecModeCacheStatement", got)
	}
}

func TestNewManagerDualPoolSizingAndOverrides(t *testing.T) {
	ctx := context.Background()
	pooledDSN := "postgres://fdbase:secret@127.0.0.1:6432/fdbase?sslmode=disable"
	directDSN := "postgres://fdbase:secret@127.0.0.1:5432/fdbase?sslmode=disable"

	// 1. Default split dual-pool sizing: pooled=12, direct=4 (16 total instead of 40).
	mSplit, err := NewManager(ctx, Config{PooledURL: pooledDSN, DirectURL: directDSN})
	if err != nil {
		t.Fatalf("NewManager split default: %v", err)
	}
	defer mSplit.Close()
	if got := mSplit.Pooled().Config().MaxConns; got != DefaultMinMaxConns {
		t.Fatalf("default split Pooled MaxConns = %d, want %d", got, DefaultMinMaxConns)
	}
	if got := mSplit.Direct().Config().MaxConns; got != DefaultDirectMaxConns {
		t.Fatalf("default split Direct MaxConns = %d, want %d", got, DefaultDirectMaxConns)
	}

	// 2. Explicit Config overrides are honored independently for pooled and direct pools.
	mCustom, err := NewManager(ctx, Config{
		PooledURL:         pooledDSN,
		DirectURL:         directDSN,
		MinMaxConns:       24,
		DirectMinMaxConns: 6,
	})
	if err != nil {
		t.Fatalf("NewManager custom: %v", err)
	}
	defer mCustom.Close()
	if got := mCustom.Pooled().Config().MaxConns; got != 24 {
		t.Fatalf("custom Pooled MaxConns = %d, want 24", got)
	}
	if got := mCustom.Direct().Config().MaxConns; got != 6 {
		t.Fatalf("custom Direct MaxConns = %d, want 6", got)
	}

	// 3. Explicit pool_max_conns in DSN always wins (both URL and keyword/value form).
	mDSN, err := NewManager(ctx, Config{
		PooledURL: pooledDSN + "&pool_max_conns=8",
		DirectURL: directDSN + "&pool_max_conns=2",
	})
	if err != nil {
		t.Fatalf("NewManager dsn override: %v", err)
	}
	defer mDSN.Close()
	if got := mDSN.Pooled().Config().MaxConns; got != 8 {
		t.Fatalf("DSN override Pooled MaxConns = %d, want 8", got)
	}
	if got := mDSN.Direct().Config().MaxConns; got != 2 {
		t.Fatalf("DSN override Direct MaxConns = %d, want 2", got)
	}
	if !hasExplicitPoolMaxConns("host=127.0.0.1 pool_max_conns=5 dbname=fdb") {
		t.Fatalf("expected keyword/value pool_max_conns to be detected")
	}
}
