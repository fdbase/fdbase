package drivers

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"
)

func TestMemoryLockerTryLockLockAndUnlock(t *testing.T) {
	locker := NewMemoryLocker()
	ctx := context.Background()

	if _, _, err := locker.TryLock(ctx, ""); !errors.Is(err, ErrEmptyLockKey) {
		t.Fatalf("expected ErrEmptyLockKey, got %v", err)
	}

	lease1, ok, err := locker.TryLock(ctx, "im:wecom:openws")
	if err != nil || !ok || lease1 == nil {
		t.Fatalf("first TryLock failed: ok=%v err=%v", ok, err)
	}

	// Second TryLock on same key returns false without blocking
	lease2, ok, err := locker.TryLock(ctx, "im:wecom:openws")
	if err != nil || ok || lease2 != nil {
		t.Fatalf("expected second TryLock to fail, ok=%v err=%v", ok, err)
	}

	// Blocking Lock respects ctx deadline
	shortCtx, cancel := context.WithTimeout(ctx, 30*time.Millisecond)
	defer cancel()
	if _, err := locker.Lock(shortCtx, "im:wecom:openws"); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expected DeadlineExceeded, got %v", err)
	}

	// Blocking Lock wakes immediately once lease1 unlocks
	gotCh := make(chan LockLease, 1)
	go func() {
		l, err := locker.Lock(ctx, "im:wecom:openws")
		if err == nil {
			gotCh <- l
		}
	}()

	time.Sleep(15 * time.Millisecond)
	_ = lease1.Unlock(ctx)
	_ = lease1.Unlock(ctx) // idempotent

	select {
	case l := <-gotCh:
		if l.Key() != "im:wecom:openws" {
			t.Fatalf("unexpected key: %q", l.Key())
		}
		_ = l.Unlock(ctx)
	case <-time.After(1 * time.Second):
		t.Fatalf("timed out waiting for MemoryLocker.Lock")
	}
}

type fakePGAdvisoryServer struct {
	mu           sync.Mutex
	held         map[int64]*fakePGSession
	failUnlock   bool
	closedBroken int
}

type fakePGSession struct {
	srv    *fakePGAdvisoryServer
	active bool
}

func (s *fakePGAdvisoryServer) AcquireSession(_ context.Context) (pgAdvisorySession, error) {
	return &fakePGSession{srv: s, active: true}, nil
}

func (f *fakePGSession) TryAdvisoryLock(_ context.Context, lockID int64) (bool, error) {
	f.srv.mu.Lock()
	defer f.srv.mu.Unlock()
	if f.srv.held == nil {
		f.srv.held = make(map[int64]*fakePGSession)
	}
	if _, exists := f.srv.held[lockID]; exists {
		return false, nil
	}
	f.srv.held[lockID] = f
	return true, nil
}

func (f *fakePGSession) AdvisoryUnlock(_ context.Context, lockID int64) (bool, error) {
	f.srv.mu.Lock()
	defer f.srv.mu.Unlock()
	if f.srv.failUnlock {
		return false, errors.New("connection reset")
	}
	if holder, ok := f.srv.held[lockID]; ok && holder == f {
		delete(f.srv.held, lockID)
		return true, nil
	}
	return false, nil
}

func (f *fakePGSession) Release(_ context.Context, broken bool) {
	f.srv.mu.Lock()
	defer f.srv.mu.Unlock()
	f.active = false
	if broken {
		f.srv.closedBroken++
		// Simulates PostgreSQL releasing session advisory locks when backend disconnects
		for id, holder := range f.srv.held {
			if holder == f {
				delete(f.srv.held, id)
			}
		}
	}
}

func TestPGAdvisoryLockerSessionSemantics(t *testing.T) {
	if AdvisoryLockID("a") == AdvisoryLockID("b") {
		t.Fatalf("AdvisoryLockID collision for distinct keys")
	}
	if AdvisoryLockID("git:repo-1") != AdvisoryLockID("git:repo-1") {
		t.Fatalf("AdvisoryLockID must be deterministic")
	}
	if _, err := NewPGAdvisoryLocker(nil); !errors.Is(err, ErrNilPGPool) {
		t.Fatalf("expected ErrNilPGPool, got %v", err)
	}

	srv := &fakePGAdvisoryServer{}
	locker := newPGAdvisoryLockerWithSource(srv, 10*time.Millisecond)
	ctx := context.Background()

	lease1, ok, err := locker.TryLock(ctx, "scheduler:leader")
	if err != nil || !ok {
		t.Fatalf("first TryLock failed: ok=%v err=%v", ok, err)
	}

	// Second node cannot acquire while lease1 holds the session lock
	if _, ok2, err := locker.TryLock(ctx, "scheduler:leader"); err != nil || ok2 {
		t.Fatalf("expected second TryLock false, ok=%v err=%v", ok2, err)
	}

	// Waiter succeeds once lease1 unlocks
	waitCh := make(chan LockLease, 1)
	go func() {
		l, err := locker.Lock(ctx, "scheduler:leader")
		if err == nil {
			waitCh <- l
		}
	}()
	time.Sleep(20 * time.Millisecond)
	if err := lease1.Unlock(ctx); err != nil {
		t.Fatalf("Unlock lease1: %v", err)
	}
	// Idempotent double unlock
	if err := lease1.Unlock(ctx); err != nil {
		t.Fatalf("second Unlock lease1: %v", err)
	}

	var lease2 LockLease
	select {
	case lease2 = <-waitCh:
	case <-time.After(1 * time.Second):
		t.Fatalf("timed out waiting for PGAdvisoryLocker.Lock")
	}

	// If unlock fails (broken connection), session is forcefully closed so PG drops lock
	srv.mu.Lock()
	srv.failUnlock = true
	srv.mu.Unlock()
	if err := lease2.Unlock(ctx); err == nil {
		t.Fatalf("expected unlock error when connection fails")
	}
	srv.mu.Lock()
	broken := srv.closedBroken
	srv.failUnlock = false
	srv.mu.Unlock()
	if broken != 1 {
		t.Fatalf("expected broken connection close count=1, got %d", broken)
	}

	// Subsequent TryLock must succeed after broken session was closed
	lease3, ok, err := locker.TryLock(ctx, "scheduler:leader")
	if err != nil || !ok {
		t.Fatalf("expected lock to be free after broken session drop: ok=%v err=%v", ok, err)
	}
	_ = lease3.Unlock(ctx)
}
