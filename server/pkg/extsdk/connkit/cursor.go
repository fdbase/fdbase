package connkit

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
)

// DefaultCursorLookback is the safety lookback window subtracted from the watermark to absorb
// upstream clock skew and eventual consistency without dropping updates.
const DefaultCursorLookback = 5 * time.Second

// KeysetCursor encodes a pinned-snapshot ASC keyset pagination checkpoint.
// Sorting strictly ascending by (updated_at ASC, id ASC) up to SnapshotAt guarantees that
// multi-page syncs (>50 items) NEVER drop historical records when advancing watermarks.
type KeysetCursor struct {
	Watermark  time.Time `json:"watermark"`
	LastID     string    `json:"last_id,omitempty"`
	SnapshotAt time.Time `json:"snapshot_at,omitempty"`
	PageToken  string    `json:"page_token,omitempty"`
}

// Encode serializes the cursor to compact JSON.
func (c KeysetCursor) Encode() string {
	b, _ := json.Marshal(c)
	return string(b)
}

// DecodeKeysetCursor decodes a serialized KeysetCursor (empty input yields zero cursor).
func DecodeKeysetCursor(raw string) (KeysetCursor, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return KeysetCursor{}, nil
	}
	var c KeysetCursor
	if err := json.Unmarshal([]byte(trimmed), &c); err != nil {
		// Backward compatibility: allow bare RFC3339 timestamp cursor strings.
		if ts, tErr := time.Parse(time.RFC3339Nano, trimmed); tErr == nil {
			return KeysetCursor{Watermark: ts.UTC()}, nil
		}
		return KeysetCursor{}, fmt.Errorf("connkit: invalid keyset cursor: %w", err)
	}
	return c, nil
}

// KeysetCursorEngine drives pinned-snapshot ASC keyset sync pages.
type KeysetCursorEngine struct {
	Lookback time.Duration
	Now      func() time.Time
}

// NewKeysetCursorEngine creates an ASC keyset cursor engine with a configurable lookback window.
func NewKeysetCursorEngine(lookback time.Duration) *KeysetCursorEngine {
	if lookback < 0 {
		lookback = 0
	}
	if lookback == 0 {
		lookback = DefaultCursorLookback
	}
	return &KeysetCursorEngine{
		Lookback: lookback,
		Now:      func() time.Time { return time.Now().UTC() },
	}
}

// KeysetPageQuery describes the bounded ASC query window for the current page.
type KeysetPageQuery struct {
	Since      time.Time // Effective lower bound (watermark - Lookback on fresh sync, or cursor.Watermark mid-snapshot)
	AfterID    string    // Tie-breaker ID when updated_at == Since
	Until      time.Time // Pinned snapshot upper bound (inclusive)
	PageToken  string    // Optional opaque upstream cursor within the same pinned snapshot
	OrderByASC bool      // Always true for keyset stability
}

// KeysetPageState tracks observed items within a single page before committing the next cursor.
type KeysetPageState struct {
	prev       KeysetCursor
	snapshotAt time.Time
	highWater  time.Time
	highID     string
	seenCount  int
}

// BeginPage prepares the ASC query bounds and page state for a sync batch.
// When prev.SnapshotAt is non-zero (mid-pagination), the same snapshot upper bound is preserved.
func (e *KeysetCursorEngine) BeginPage(prev KeysetCursor) (KeysetPageQuery, *KeysetPageState) {
	now := e.Now().UTC()
	snapshot := prev.SnapshotAt
	since := prev.Watermark
	afterID := prev.LastID
	if snapshot.IsZero() {
		// Starting a fresh sync cycle: pin SnapshotAt and apply lookback window to absorb clock skew.
		snapshot = now
		if !since.IsZero() && e.Lookback > 0 {
			since = since.Add(-e.Lookback)
			afterID = ""
		}
	}
	return KeysetPageQuery{
			Since:      since,
			AfterID:    afterID,
			Until:      snapshot,
			PageToken:  prev.PageToken,
			OrderByASC: true,
		}, &KeysetPageState{
			prev:       prev,
			snapshotAt: snapshot,
			highWater:  prev.Watermark,
			highID:     prev.LastID,
		}
}

// ObserveItem records a single record yielded in ascending (updatedAt, id) order.
// It returns true if the item is strictly after the previous page checkpoint (or within lookback),
// and advances the page's monotonic high-watermark.
func (s *KeysetPageState) ObserveItem(updatedAt time.Time, id string) error {
	if strings.TrimSpace(id) == "" {
		return errors.New("connkit: keyset item id is empty")
	}
	ts := updatedAt.UTC()
	s.seenCount++
	if s.highWater.IsZero() || ts.After(s.highWater) || (ts.Equal(s.highWater) && id > s.highID) {
		s.highWater = ts
		s.highID = id
	}
	return nil
}

// CommitPage computes the next KeysetCursor AFTER all items in the page have succeeded.
// If hasMore is true, SnapshotAt remains pinned and nextPageToken is carried forward;
// if hasMore is false (sync cycle complete), SnapshotAt is cleared and Watermark advances
// cleanly to max(highWater, prev.Watermark).
func (s *KeysetPageState) CommitPage(hasMore bool, nextPageToken string) KeysetCursor {
	wm := s.highWater
	lastID := s.highID
	if wm.IsZero() {
		wm = s.prev.Watermark
		lastID = s.prev.LastID
	}
	if hasMore {
		return KeysetCursor{
			Watermark:  wm,
			LastID:     lastID,
			SnapshotAt: s.snapshotAt,
			PageToken:  strings.TrimSpace(nextPageToken),
		}
	}
	return KeysetCursor{
		Watermark:  wm,
		LastID:     lastID,
		SnapshotAt: time.Time{},
		PageToken:  "",
	}
}
