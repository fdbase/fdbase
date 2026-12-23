package drivers

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

var (
	ErrEmptyLockKey = errors.New("locker: lock key must not be empty")
	ErrNilPGPool    = errors.New("locker: direct pgxpool.Pool is required")
)

// LockLease represents an acquired distributed or process-local lock.
type LockLease interface {
	Key() string
	Unlock(ctx context.Context) error
}

// Locker is the decoupled L3 leader-election & mutual-exclusion lock abstraction.
type Locker interface {
	Name() string
	TryLock(ctx context.Context, key string) (LockLease, bool, error)
	Lock(ctx context.Context, key string) (LockLease, error)
}

// AdvisoryLockID deterministically hashes an arbitrary string lock key (e.g. "im:wecom:openws"
// or "git:<repo_id>") into a PostgreSQL bigint advisory lock key.
func AdvisoryLockID(key string) int64 {
	sum := sha256.Sum256([]byte("fdbase:advisory:v1:" + key))
	return int64(binary.BigEndian.Uint64(sum[:8]))
}

// MemoryLocker implements Locker in-process for single-node standalone deployments.
type MemoryLocker struct {
	mu    sync.Mutex
	locks map[string]chan struct{}
}

// NewMemoryLocker creates a zero-dependency process-local Locker.
func NewMemoryLocker() *MemoryLocker {
	return &MemoryLocker{
		locks: make(map[string]chan struct{}),
	}
}

func (l *MemoryLocker) Name() string { return "memory" }

func (l *MemoryLocker) TryLock(ctx context.Context, key string) (LockLease, bool, error) {
	if err := ctx.Err(); err != nil {
		return nil, false, err
	}
	if strings.TrimSpace(key) == "" {
		return nil, false, ErrEmptyLockKey
	}

	l.mu.Lock()
	defer l.mu.Unlock()

	if _, held := l.locks[key]; held {
		return nil, false, nil
	}
	ch := make(chan struct{})
	l.locks[key] = ch
	return &memoryLockLease{locker: l, key: key, released: ch}, true, nil
}

func (l *MemoryLocker) Lock(ctx context.Context, key string) (LockLease, error) {
	if strings.TrimSpace(key) == "" {
		return nil, ErrEmptyLockKey
	}
	for {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		l.mu.Lock()
		waitCh, held := l.locks[key]
		if !held {
			ch := make(chan struct{})
			l.locks[key] = ch
			l.mu.Unlock()
			return &memoryLockLease{locker: l, key: key, released: ch}, nil
		}
		l.mu.Unlock()

		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-waitCh:
		}
	}
}

type memoryLockLease struct {
	locker   *MemoryLocker
	key      string
	released chan struct{}
	once     sync.Once
}

func (m *memoryLockLease) Key() string { return m.key }

func (m *memoryLockLease) Unlock(_ context.Context) error {
	m.once.Do(func() {
		m.locker.mu.Lock()
		if cur, ok := m.locker.locks[m.key]; ok && cur == m.released {
			delete(m.locker.locks, m.key)
		}
		m.locker.mu.Unlock()
		close(m.released)
	})
	return nil
}

// pgAdvisorySession abstracts a dedicated PostgreSQL session connection for unit testing
// while wrapping *pgxpool.Conn in production.
type pgAdvisorySession interface {
	TryAdvisoryLock(ctx context.Context, lockID int64) (bool, error)
	AdvisoryUnlock(ctx context.Context, lockID int64) (bool, error)
	Release(ctx context.Context, broken bool)
}

type pgAdvisorySource interface {
	AcquireSession(ctx context.Context) (pgAdvisorySession, error)
}

type pgxPoolAdvisorySource struct {
	pool *pgxpool.Pool
}

func (s pgxPoolAdvisorySource) AcquireSession(ctx context.Context) (pgAdvisorySession, error) {
	conn, err := s.pool.Acquire(ctx)
	if err != nil {
		return nil, err
	}
	return &pgxAdvisorySession{conn: conn}, nil
}

type pgxAdvisorySession struct {
	conn *pgxpool.Conn
}

func (s *pgxAdvisorySession) TryAdvisoryLock(ctx context.Context, lockID int64) (bool, error) {
	var acquired bool
	err := s.conn.QueryRow(ctx, "SELECT pg_try_advisory_lock($1)", lockID).Scan(&acquired)
	return acquired, err
}

func (s *pgxAdvisorySession) AdvisoryUnlock(ctx context.Context, lockID int64) (bool, error) {
	var unlocked bool
	err := s.conn.QueryRow(ctx, "SELECT pg_advisory_unlock($1)", lockID).Scan(&unlocked)
	return unlocked, err
}

func (s *pgxAdvisorySession) Release(ctx context.Context, broken bool) {
	if s.conn == nil {
		return
	}
	if broken {
		// Force-close the backend connection so PostgreSQL immediately drops any session advisory lock.
		_ = s.conn.Conn().Close(ctx)
	}
	s.conn.Release()
	s.conn = nil
}

// PGAdvisoryLocker implements multi-node leader election and exclusive locks using
// PostgreSQL session-level pg_try_advisory_lock / pg_advisory_unlock over the Direct DSN.
// Each acquired lease pins its dedicated session connection until Unlock is called.
type PGAdvisoryLocker struct {
	source       pgAdvisorySource
	pollInterval time.Duration
}

// NewPGAdvisoryLocker creates a PostgreSQL session advisory locker backed by a Direct DSN pool.
func NewPGAdvisoryLocker(directPool *pgxpool.Pool) (*PGAdvisoryLocker, error) {
	if directPool == nil {
		return nil, ErrNilPGPool
	}
	return &PGAdvisoryLocker{
		source:       pgxPoolAdvisorySource{pool: directPool},
		pollInterval: 50 * time.Millisecond,
	}, nil
}

func newPGAdvisoryLockerWithSource(src pgAdvisorySource, pollInterval time.Duration) *PGAdvisoryLocker {
	if pollInterval <= 0 {
		pollInterval = 25 * time.Millisecond
	}
	return &PGAdvisoryLocker{
		source:       src,
		pollInterval: pollInterval,
	}
}

func (l *PGAdvisoryLocker) Name() string { return "pg-advisory" }

func (l *PGAdvisoryLocker) TryLock(ctx context.Context, key string) (LockLease, bool, error) {
	if err := ctx.Err(); err != nil {
		return nil, false, err
	}
	if strings.TrimSpace(key) == "" {
		return nil, false, ErrEmptyLockKey
	}
	lockID := AdvisoryLockID(key)

	sess, err := l.source.AcquireSession(ctx)
	if err != nil {
		return nil, false, fmt.Errorf("locker: acquire direct session: %w", err)
	}
	acquired, err := sess.TryAdvisoryLock(ctx, lockID)
	if err != nil {
		sess.Release(ctx, true)
		return nil, false, fmt.Errorf("locker: pg_try_advisory_lock: %w", err)
	}
	if !acquired {
		sess.Release(ctx, false)
		return nil, false, nil
	}
	return &pgAdvisoryLease{
		key:    key,
		lockID: lockID,
		sess:   sess,
	}, true, nil
}

func (l *PGAdvisoryLocker) Lock(ctx context.Context, key string) (LockLease, error) {
	if strings.TrimSpace(key) == "" {
		return nil, ErrEmptyLockKey
	}
	for {
		lease, ok, err := l.TryLock(ctx, key)
		if err != nil {
			return nil, err
		}
		if ok {
			return lease, nil
		}
		timer := time.NewTimer(l.pollInterval)
		select {
		case <-ctx.Done():
			timer.Stop()
			return nil, ctx.Err()
		case <-timer.C:
		}
	}
}

type pgAdvisoryLease struct {
	key    string
	lockID int64
	sess   pgAdvisorySession
	once   sync.Once
}

func (p *pgAdvisoryLease) Key() string { return p.key }

// LockID returns the hashed 64-bit PostgreSQL advisory lock key held by this lease.
func (p *pgAdvisoryLease) LockID() int64 { return p.lockID }

func (p *pgAdvisoryLease) Unlock(ctx context.Context) error {
	var unlockErr error
	p.once.Do(func() {
		if p.sess == nil {
			return
		}
		if ctx == nil {
			ctx = context.Background()
		}
		_, err := p.sess.AdvisoryUnlock(ctx, p.lockID)
		p.sess.Release(ctx, err != nil)
		p.sess = nil
		unlockErr = err
	})
	return unlockErr
}
