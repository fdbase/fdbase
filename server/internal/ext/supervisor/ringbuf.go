package supervisor

import (
	"sync"
)

const (
	// DefaultLogRingBytes bounds each managed plugin's captured stdout/stderr tail at 64 KiB.
	DefaultLogRingBytes = 64 << 10
)

// RingBuffer is a concurrency-safe fixed-capacity circular byte buffer used to capture
// bounded stdout/stderr diagnostics from supervised plugin child processes without
// unbounded heap growth or discarding crash diagnostics.
type RingBuffer struct {
	mu           sync.Mutex
	buf          []byte
	capacity     int
	writePos     int
	full         bool
	totalWritten int64
}

// NewRingBuffer creates a RingBuffer with capacity bytes (defaults to DefaultLogRingBytes).
func NewRingBuffer(capacity int) *RingBuffer {
	if capacity <= 0 {
		capacity = DefaultLogRingBytes
	}
	return &RingBuffer{
		buf:      make([]byte, capacity),
		capacity: capacity,
	}
}

// Write appends p into the circular buffer, overwriting the oldest bytes once capacity is exceeded.
func (r *RingBuffer) Write(p []byte) (int, error) {
	if r == nil || len(p) == 0 {
		return len(p), nil
	}
	r.mu.Lock()
	defer r.mu.Unlock()

	n := len(p)
	r.totalWritten += int64(n)
	if n >= r.capacity {
		copy(r.buf, p[n-r.capacity:])
		r.writePos = 0
		r.full = true
		return n, nil
	}

	first := r.capacity - r.writePos
	if n <= first {
		copy(r.buf[r.writePos:], p)
		r.writePos += n
		if r.writePos == r.capacity {
			r.writePos = 0
			r.full = true
		}
		return n, nil
	}

	copy(r.buf[r.writePos:], p[:first])
	rem := n - first
	copy(r.buf[:rem], p[first:])
	r.writePos = rem
	r.full = true
	return n, nil
}

// Bytes returns a chronological copy of the buffered bytes.
func (r *RingBuffer) Bytes() []byte {
	if r == nil {
		return nil
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if !r.full {
		out := make([]byte, r.writePos)
		copy(out, r.buf[:r.writePos])
		return out
	}
	out := make([]byte, r.capacity)
	first := r.capacity - r.writePos
	copy(out, r.buf[r.writePos:])
	copy(out[first:], r.buf[:r.writePos])
	return out
}

// String returns the buffered bytes as a UTF-8 string.
func (r *RingBuffer) String() string {
	return string(r.Bytes())
}

// TotalWritten returns the total number of bytes ever written to the ring buffer.
func (r *RingBuffer) TotalWritten() int64 {
	if r == nil {
		return 0
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.totalWritten
}

// Truncated reports whether older bytes were overwritten due to exceeding capacity.
func (r *RingBuffer) Truncated() bool {
	if r == nil {
		return false
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.totalWritten > int64(r.capacity)
}

// Reset clears the ring buffer contents while retaining its backing slice.
func (r *RingBuffer) Reset() {
	if r == nil {
		return
	}
	r.mu.Lock()
	r.writePos = 0
	r.full = false
	r.totalWritten = 0
	r.mu.Unlock()
}

// PluginDiagnostics exposes secret-scrubbed bounded stdout/stderr ring-buffer tails
// and process isolation metadata for a supervised Tier 2 plugin.
type PluginDiagnostics struct {
	Slug              string `json:"slug"`
	PID               int    `json:"pid,omitempty"`
	UID               int    `json:"uid,omitempty"`
	GID               int    `json:"gid,omitempty"`
	State             string `json:"state"`
	StdoutTail        string `json:"stdout_tail"`
	StderrTail        string `json:"stderr_tail"`
	StdoutTotalBytes  int64  `json:"stdout_total_bytes"`
	StderrTotalBytes  int64  `json:"stderr_total_bytes"`
	StdoutTruncated   bool   `json:"stdout_truncated"`
	StderrTruncated   bool   `json:"stderr_truncated"`
	PreviousVersion   string `json:"previous_version,omitempty"`
	RollbackAvailable bool   `json:"rollback_available"`
}
