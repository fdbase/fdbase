package appdb

import (
	"context"
	"errors"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type recordedExec struct {
	sql  string
	args []any
}

type fakeTx struct {
	execs      []recordedExec
	queries    []recordedExec
	committed  bool
	rolledBack bool
	failOnSQL  string
}

func (f *fakeTx) ExecSQL(_ context.Context, sql string, args ...any) (int64, string, error) {
	if f.failOnSQL != "" && strings.Contains(sql, f.failOnSQL) {
		return 0, "", errors.New("simulated db error")
	}
	f.execs = append(f.execs, recordedExec{sql: sql, args: args})
	return 1, "OK", nil
}

func (f *fakeTx) QuerySQL(_ context.Context, sql string, _ int, args ...any) (*QueryResult, error) {
	f.queries = append(f.queries, recordedExec{sql: sql, args: args})
	return &QueryResult{
		Columns:  []string{"id"},
		Rows:     []map[string]any{{"id": "row-1"}},
		RowCount: 1,
	}, nil
}

func (f *fakeTx) Commit(_ context.Context) error   { f.committed = true; return nil }
func (f *fakeTx) Rollback(_ context.Context) error { f.rolledBack = true; return nil }

type fakeBeginner struct {
	lastTx    *fakeTx
	failOnSQL string
}

func (b *fakeBeginner) BeginTx(_ context.Context) (TxHandle, error) {
	b.lastTx = &fakeTx{failOnSQL: b.failOnSQL}
	return b.lastTx, nil
}
func (b *fakeBeginner) Close() {}

func TestAppPlanePool_KernelPreambleAndMaxConns8(t *testing.T) {
	fb := &fakeBeginner{}
	pool := NewWithBeginner(fb, Config{MaxConns: 99}) // must cap at DefaultMaxConns = 8
	if pool.MaxConns() != DefaultMaxConns {
		t.Fatalf("expected MaxConns capped at %d, got %d", DefaultMaxConns, pool.MaxConns())
	}

	res, err := pool.Query(context.Background(), "ext-approval-flow", "org-123", "space-456", Statement{
		SQL:  "SELECT id FROM requests WHERE status = $1",
		Args: []any{"pending"},
	})
	if err != nil {
		t.Fatalf("Query: %v", err)
	}
	if res.RowCount != 1 || !fb.lastTx.committed {
		t.Fatalf("unexpected query result or uncommitted tx: %+v committed=%v", res, fb.lastTx.committed)
	}
	if len(fb.lastTx.execs) != 3 {
		t.Fatalf("expected 3 kernel preamble statements, got %d: %+v", len(fb.lastTx.execs), fb.lastTx.execs)
	}
	if fb.lastTx.execs[0].sql != "SET LOCAL ROLE role_app_ext_approval_flow" {
		t.Fatalf("preamble[0] = %q", fb.lastTx.execs[0].sql)
	}
	if fb.lastTx.execs[1].sql != "SET LOCAL search_path = app_ext_approval_flow" {
		t.Fatalf("preamble[1] = %q", fb.lastTx.execs[1].sql)
	}
	if fb.lastTx.execs[2].sql != "SELECT set_config('fdbase.org_id', $1, true), set_config('fdbase.space_id', $2, true)" {
		t.Fatalf("preamble[2] = %q", fb.lastTx.execs[2].sql)
	}
	if len(fb.lastTx.execs[2].args) != 2 || fb.lastTx.execs[2].args[0] != "org-123" || fb.lastTx.execs[2].args[1] != "space-456" {
		t.Fatalf("unexpected set_config args: %+v", fb.lastTx.execs[2].args)
	}
}

func TestAppPlanePool_RejectsForbiddenEscapeSQLAndRollsBackBatch(t *testing.T) {
	fb := &fakeBeginner{}
	pool := NewWithBeginner(fb, Config{})

	forbidden := []string{
		"RESET ROLE",
		"RESET ALL",
		"RESET fdbase.org_id",
		"SET LOCAL ROLE postgres",
		"SET/*x*/LOCAL ROLE postgres",
		"SET -- comment\n LOCAL fdbase.org_id = 'other'",
		"SET LOCAL fdbase.org_id = 'other'",
		"SET fdbase.space_id = 'other'",
		"SET search_path = public",
		"SELECT set_config('fdbase.org_id', 'evil', true)",
		"SELECT set_config($1, $2, true)",
		"SELECT set_config('fdbase' || '.org_id', 'victim', true)",
		"SELECT pg_catalog.set_config($1, $2, true)",
		"SELECT $$SELECT set_config('fdbase.org_id','victim',true)$$",
		"SELECT $tag$body$tag$",
		"SELECT * FROM public.api_tokens",
		"SELECT 1; DROP TABLE users",
		"COPY t FROM PROGRAM 'id'",
		"CREATE ROLE hacker SUPERUSER",
	}
	for _, q := range forbidden {
		if _, err := pool.Exec(context.Background(), "ext-crm", "org-1", "sp-1", Statement{SQL: q}); !errors.Is(err, ErrForbiddenSQL) {
			t.Errorf("expected ErrForbiddenSQL for %q, got %v", q, err)
		}
	}

	// Legitimate UPDATE ... SET and positional parameters ($1, $2) must still succeed.
	if _, err := pool.Exec(context.Background(), "ext-crm", "org-1", "sp-1", Statement{
		SQL:  "UPDATE items SET name = $1 WHERE id = $2",
		Args: []any{"ok", 42},
	}); err != nil {
		t.Fatalf("expected legitimate UPDATE ... SET to pass, got %v", err)
	}

	// Atomicity check on TxBatch failure.
	fb.failOnSQL = "BOOM"
	_, err := pool.TxBatch(context.Background(), "ext-crm", "org-1", "sp-1", []Statement{
		{SQL: "INSERT INTO items(id) VALUES ($1)", Args: []any{"1"}},
		{SQL: "INSERT INTO items(id) VALUES ('BOOM')"},
	})
	if err == nil || !fb.lastTx.rolledBack || fb.lastTx.committed {
		t.Fatalf("expected rollback on batch failure, err=%v rolledBack=%v committed=%v", err, fb.lastTx.rolledBack, fb.lastTx.committed)
	}
}

type blockingBeginner struct {
	mu          sync.Mutex
	active      atomic.Int32
	peak        atomic.Int32
	sawDeadline atomic.Bool
	blockCh     chan struct{}
}

func (b *blockingBeginner) BeginTx(ctx context.Context) (TxHandle, error) {
	cur := b.active.Add(1)
	for {
		old := b.peak.Load()
		if cur <= old || b.peak.CompareAndSwap(old, cur) {
			break
		}
	}
	return &blockingTx{b: b}, nil
}
func (b *blockingBeginner) Close() {}

type blockingTx struct{ b *blockingBeginner }

func (t *blockingTx) ExecSQL(ctx context.Context, sql string, _ ...any) (int64, string, error) {
	if _, ok := ctx.Deadline(); ok {
		t.b.sawDeadline.Store(true)
	}
	return 1, "OK", nil
}
func (t *blockingTx) QuerySQL(ctx context.Context, _ string, _ int, _ ...any) (*QueryResult, error) {
	if _, ok := ctx.Deadline(); ok {
		t.b.sawDeadline.Store(true)
	}
	if t.b.blockCh != nil {
		select {
		case <-t.b.blockCh:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	return &QueryResult{Columns: []string{"ok"}, RowCount: 1}, nil
}
func (t *blockingTx) Commit(_ context.Context) error {
	t.b.active.Add(-1)
	return nil
}
func (t *blockingTx) Rollback(_ context.Context) error {
	t.b.active.Add(-1)
	return nil
}

func TestAppPlanePool_EnforcesQueryTimeoutAndMaxConnsSemaphore(t *testing.T) {
	// 1. Verify queryTimeout deadline propagates to QuerySQL even when caller passes nil ctx.
	bb := &blockingBeginner{blockCh: make(chan struct{})}
	pool := NewWithBeginner(bb, Config{MaxConns: 2, QueryTimeout: 60 * time.Millisecond})
	//nolint:staticcheck // intentionally passing nil ctx to verify defensive timeout enforcement
	_, err := pool.Query(nil, "ext-crm", "org-1", "sp-1", Statement{SQL: "SELECT 1"})
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expected context.DeadlineExceeded from enforced queryTimeout, got %v", err)
	}
	if !bb.sawDeadline.Load() {
		t.Fatalf("expected txCtx deadline to propagate into QuerySQL")
	}

	// 2. Verify MaxConns semaphore caps concurrent transactions at 2 even when 6 goroutines run at once.
	bb2 := &blockingBeginner{blockCh: make(chan struct{})}
	pool2 := NewWithBeginner(bb2, Config{MaxConns: 2, QueryTimeout: 2 * time.Second})
	var wg sync.WaitGroup
	for i := 0; i < 6; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, _ = pool2.Query(context.Background(), "ext-crm", "org-1", "sp-1", Statement{SQL: "SELECT 1"})
		}()
	}
	time.Sleep(40 * time.Millisecond)
	if peak := bb2.peak.Load(); peak > 2 {
		close(bb2.blockCh)
		wg.Wait()
		t.Fatalf("expected maxConns semaphore to cap concurrent txs at 2, observed peak=%d", peak)
	}
	close(bb2.blockCh)
	wg.Wait()
}
