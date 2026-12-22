package db

import (
	"context"
	"errors"
	"testing"
)

func TestConfigFromEnvPrecedence(t *testing.T) {
	t.Setenv("FDBASE_DATABASE_URL", "")
	t.Setenv("DATABASE_URL", "postgres://fallback@127.0.0.1:5432/db")
	t.Setenv("STELLQORE_DATABASE_URL", "postgres://legacy@127.0.0.1:5432/db")
	t.Setenv("FDBASE_DATABASE_DIRECT_URL", "")
	t.Setenv("DATABASE_DIRECT_URL", "")
	t.Setenv("STELLQORE_DATABASE_DIRECT_URL", "postgres://legacy-direct@127.0.0.1:5432/db")

	cfg := ConfigFromEnv()
	if cfg.PooledURL != "postgres://fallback@127.0.0.1:5432/db" {
		t.Fatalf("unexpected PooledURL: %q", cfg.PooledURL)
	}
	if cfg.DirectURL != "postgres://legacy-direct@127.0.0.1:5432/db" {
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
