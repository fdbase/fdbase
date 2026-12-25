package tables

import (
	"context"
	"fmt"
	"strings"
	"sync"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

const (
	// DefaultSequenceSegmentSize pre-allocates 1,000 auto_number values per DB round-trip,
	// cutting single-row table_sequences lock contention by 1,000x under concurrent writes.
	DefaultSequenceSegmentSize int64 = 1000
)

type tableSeqSegment struct {
	mu   sync.Mutex
	next int64
	max  int64
}

// SequenceAllocator is a thread-safe per-table in-memory auto_number segment allocator
// backed by table_sequences.last_value. On restart unused segment tail values may be skipped
// (monotonic, strictly unique, never reused).
type SequenceAllocator struct {
	pool        *pgxpool.Pool
	segmentSize int64

	mu     sync.RWMutex
	tables map[string]*tableSeqSegment
}

// NewSequenceAllocator constructs a segment allocator with the given segment size.
// When segmentSize <= 0, DefaultSequenceSegmentSize (1000) is used.
func NewSequenceAllocator(pool *pgxpool.Pool, segmentSize int64) *SequenceAllocator {
	if segmentSize <= 0 {
		segmentSize = DefaultSequenceSegmentSize
	}
	return &SequenceAllocator{
		pool:        pool,
		segmentSize: segmentSize,
		tables:      make(map[string]*tableSeqSegment),
	}
}

// SegmentSize returns the configured allocation stride.
func (a *SequenceAllocator) SegmentSize() int64 {
	if a == nil || a.segmentSize <= 0 {
		return DefaultSequenceSegmentSize
	}
	return a.segmentSize
}

func (a *SequenceAllocator) getSegment(tableID string) *tableSeqSegment {
	a.mu.RLock()
	seg, ok := a.tables[tableID]
	a.mu.RUnlock()
	if ok {
		return seg
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	if seg, ok = a.tables[tableID]; ok {
		return seg
	}
	seg = &tableSeqSegment{}
	a.tables[tableID] = seg
	return seg
}

// Evict removes the cached segment for tableID (called on DeleteTable).
func (a *SequenceAllocator) Evict(tableID string) {
	if a == nil {
		return
	}
	a.mu.Lock()
	delete(a.tables, strings.TrimSpace(tableID))
	a.mu.Unlock()
}

// Next returns the next strictly unique auto_number for tableID.
func (a *SequenceAllocator) Next(ctx context.Context, tableID string) (int64, error) {
	start, err := a.NextBatch(ctx, tableID, 1)
	if err != nil {
		return 0, err
	}
	return start, nil
}

// NextBatch allocates count contiguous unique auto_number values for tableID, returning the first value.
// For small batches fitting inside the cached segment, this performs ZERO database round-trips.
func (a *SequenceAllocator) NextBatch(ctx context.Context, tableID string, count int64) (int64, error) {
	if a == nil || a.pool == nil {
		return 0, fmt.Errorf("%w: sequence allocator pool is nil", ErrInvalid)
	}
	if count <= 0 {
		return 0, fmt.Errorf("%w: sequence batch count must be positive", ErrInvalid)
	}
	tid := strings.TrimSpace(tableID)
	if _, err := uuid.Parse(tid); err != nil {
		return 0, fmt.Errorf("%w: invalid table_id %q", ErrInvalid, tableID)
	}

	seg := a.getSegment(tid)
	seg.mu.Lock()
	defer seg.mu.Unlock()

	if seg.next > 0 && seg.next+count-1 <= seg.max {
		start := seg.next
		seg.next += count
		return start, nil
	}

	// Refill from PostgreSQL outside any caller's business transaction so table_sequences
	// row locks are held only for microseconds and never roll back under concurrent writers.
	stride := a.segmentSize
	if stride <= 0 {
		stride = DefaultSequenceSegmentSize
	}
	if count > stride {
		stride = count
	}

	var endVal int64
	if err := a.pool.QueryRow(ctx, `
		INSERT INTO table_sequences (table_id, last_value)
		VALUES ($1::uuid, $2)
		ON CONFLICT (table_id) DO UPDATE
			SET last_value = table_sequences.last_value + $2
		RETURNING last_value
	`, tid, stride).Scan(&endVal); err != nil {
		return 0, mapPGError(err)
	}

	startVal := endVal - stride + 1
	// If we fetched a fresh segment larger than count, keep the remaining tail cached.
	if stride > count {
		seg.next = startVal + count
		seg.max = endVal
	} else {
		// Entire requested block consumed directly; preserve any previous remaining segment untouched.
		if seg.next == 0 || seg.next > seg.max {
			seg.next = endVal + 1
			seg.max = endVal
		}
	}
	return startVal, nil
}

// allocateAutoNumberCompat falls back to single-row transactional increment when no segment
// allocator is active or segment size is explicitly disabled (<= 1).
func allocateAutoNumberCompat(ctx context.Context, tx pgx.Tx, tableID string) (int64, error) {
	var autoNum int64
	if err := tx.QueryRow(ctx, `
		INSERT INTO table_sequences (table_id, last_value)
		VALUES ($1::uuid, 1)
		ON CONFLICT (table_id) DO UPDATE
			SET last_value = table_sequences.last_value + 1
		RETURNING last_value
	`, tableID).Scan(&autoNum); err != nil {
		return 0, mapPGError(err)
	}
	return autoNum, nil
}

// nextAutoNumber allocates one auto_number via the Store's segment allocator (or compat fallback).
func (s *Store) nextAutoNumber(ctx context.Context, tx pgx.Tx, tableID string) (int64, error) {
	if s != nil && s.seqAlloc != nil {
		return s.seqAlloc.Next(ctx, tableID)
	}
	return allocateAutoNumberCompat(ctx, tx, tableID)
}

// nextAutoNumberBatch allocates count contiguous auto_number values for bulk/CopyFrom inserts.
func (s *Store) nextAutoNumberBatch(ctx context.Context, tx pgx.Tx, tableID string, count int64) (int64, error) {
	if count <= 0 {
		return 0, nil
	}
	if s != nil && s.seqAlloc != nil {
		return s.seqAlloc.NextBatch(ctx, tableID, count)
	}
	var endVal int64
	if err := tx.QueryRow(ctx, `
		INSERT INTO table_sequences (table_id, last_value)
		VALUES ($1::uuid, $2)
		ON CONFLICT (table_id) DO UPDATE
			SET last_value = table_sequences.last_value + $2
		RETURNING last_value
	`, tableID, count).Scan(&endVal); err != nil {
		return 0, mapPGError(err)
	}
	return endVal - count + 1, nil
}
