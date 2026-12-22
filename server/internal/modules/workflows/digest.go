package workflows

import (
	"fmt"
	"sort"
	"strings"
	"sync"
	"time"
)

// DigestItem is a single buffered notification queued under anti-storm guardrail #3 (`digest_by_user`).
type DigestItem struct {
	WorkflowID   string         `json:"workflow_id"`
	WorkflowName string         `json:"workflow_name,omitempty"`
	RunID        string         `json:"run_id"`
	Recipient    string         `json:"recipient"`
	Title        string         `json:"title"`
	Body         string         `json:"body"`
	Metadata     map[string]any `json:"metadata,omitempty"`
	QueuedAt     time.Time      `json:"queued_at"`
}

// DigestCard is the merged single summary card produced for a recipient when flushing a digest window.
type DigestCard struct {
	Recipient   string       `json:"recipient"`
	Count       int          `json:"count"`
	Title       string       `json:"title"`
	Summary     string       `json:"summary"`
	Items       []DigestItem `json:"items"`
	WindowStart time.Time    `json:"window_start"`
	WindowEnd   time.Time    `json:"window_end"`
}

type digestBucket struct {
	recipient   string
	windowStart time.Time
	windowEnd   time.Time
	items       []DigestItem
}

// DigestBuffer implements anti-storm guardrail #3 (`digest_by_user`):
// multiple notifications targeting the same recipient within a time window are buffered
// and merged into a single structured DigestCard instead of flooding chat groups.
type DigestBuffer struct {
	mu            sync.Mutex
	defaultWindow time.Duration
	nowFn         func() time.Time
	buckets       map[string]*digestBucket
}

// NewDigestBuffer creates a concurrency-safe DigestBuffer with the given default aggregation window.
// When defaultWindow <= 0, it defaults to 5 minutes.
func NewDigestBuffer(defaultWindow time.Duration) *DigestBuffer {
	if defaultWindow <= 0 {
		defaultWindow = 5 * time.Minute
	}
	return &DigestBuffer{
		defaultWindow: defaultWindow,
		nowFn:         func() time.Time { return time.Now().UTC() },
		buckets:       make(map[string]*digestBucket),
	}
}

func (b *DigestBuffer) now() time.Time {
	if b != nil && b.nowFn != nil {
		return b.nowFn().UTC()
	}
	return time.Now().UTC()
}

// Add appends a notification item to the recipient's active digest window and returns
// the current buffered item count for that recipient.
func (b *DigestBuffer) Add(item DigestItem, window time.Duration) int {
	if b == nil {
		return 0
	}
	recipient := strings.TrimSpace(item.Recipient)
	if recipient == "" {
		recipient = "default"
	}
	item.Recipient = recipient
	now := item.QueuedAt
	if now.IsZero() {
		now = b.now()
		item.QueuedAt = now
	}
	if window <= 0 {
		window = b.defaultWindow
	}

	b.mu.Lock()
	defer b.mu.Unlock()

	bucket, exists := b.buckets[recipient]
	if !exists {
		bucket = &digestBucket{
			recipient:   recipient,
			windowStart: now,
			windowEnd:   now.Add(window),
			items:       make([]DigestItem, 0, 4),
		}
		b.buckets[recipient] = bucket
	}
	bucket.items = append(bucket.items, item)
	return len(bucket.items)
}

// PendingCount returns how many items are currently buffered for a recipient (or all recipients if empty).
func (b *DigestBuffer) PendingCount(recipient string) int {
	if b == nil {
		return 0
	}
	b.mu.Lock()
	defer b.mu.Unlock()

	recipient = strings.TrimSpace(recipient)
	if recipient != "" {
		if bucket, ok := b.buckets[recipient]; ok {
			return len(bucket.items)
		}
		return 0
	}
	total := 0
	for _, bucket := range b.buckets {
		total += len(bucket.items)
	}
	return total
}

// FlushUser merges and removes all buffered items for a single recipient into one DigestCard.
func (b *DigestBuffer) FlushUser(recipient string) (DigestCard, bool) {
	if b == nil {
		return DigestCard{}, false
	}
	recipient = strings.TrimSpace(recipient)
	if recipient == "" {
		recipient = "default"
	}

	b.mu.Lock()
	bucket, ok := b.buckets[recipient]
	if ok {
		delete(b.buckets, recipient)
	}
	b.mu.Unlock()

	if !ok || len(bucket.items) == 0 {
		return DigestCard{}, false
	}
	return buildDigestCard(bucket, b.now()), true
}

// FlushExpired merges and removes all buckets whose aggregation window has elapsed at `at`.
func (b *DigestBuffer) FlushExpired(at time.Time) []DigestCard {
	if b == nil {
		return []DigestCard{}
	}
	if at.IsZero() {
		at = b.now()
	}

	b.mu.Lock()
	expired := make([]*digestBucket, 0)
	for key, bucket := range b.buckets {
		if !at.Before(bucket.windowEnd) {
			expired = append(expired, bucket)
			delete(b.buckets, key)
		}
	}
	b.mu.Unlock()

	return buildDigestCardsSorted(expired, at)
}

// FlushAll merges and drains every active recipient bucket into one DigestCard per recipient.
func (b *DigestBuffer) FlushAll() []DigestCard {
	if b == nil {
		return []DigestCard{}
	}

	b.mu.Lock()
	buckets := make([]*digestBucket, 0, len(b.buckets))
	for _, bucket := range b.buckets {
		if len(bucket.items) > 0 {
			buckets = append(buckets, bucket)
		}
	}
	clear(b.buckets)
	b.mu.Unlock()

	return buildDigestCardsSorted(buckets, b.now())
}

func buildDigestCardsSorted(buckets []*digestBucket, flushedAt time.Time) []DigestCard {
	if len(buckets) == 0 {
		return []DigestCard{}
	}
	sort.Slice(buckets, func(i, j int) bool {
		return buckets[i].recipient < buckets[j].recipient
	})
	cards := make([]DigestCard, 0, len(buckets))
	for _, bucket := range buckets {
		cards = append(cards, buildDigestCard(bucket, flushedAt))
	}
	return cards
}

func buildDigestCard(bucket *digestBucket, flushedAt time.Time) DigestCard {
	items := make([]DigestItem, len(bucket.items))
	copy(items, bucket.items)

	title := fmt.Sprintf("Workflow Digest (%d notifications)", len(items))
	if len(items) == 1 && strings.TrimSpace(items[0].Title) != "" {
		title = items[0].Title
	}

	lines := make([]string, 0, len(items))
	for i, it := range items {
		label := strings.TrimSpace(it.Title)
		if label == "" {
			label = fmt.Sprintf("Item %d", i+1)
		}
		body := strings.TrimSpace(it.Body)
		if body != "" {
			lines = append(lines, fmt.Sprintf("%d. %s: %s", i+1, label, body))
		} else {
			lines = append(lines, fmt.Sprintf("%d. %s", i+1, label))
		}
	}

	end := bucket.windowEnd
	if flushedAt.After(bucket.windowStart) && flushedAt.Before(end) {
		end = flushedAt
	}
	return DigestCard{
		Recipient:   bucket.recipient,
		Count:       len(items),
		Title:       title,
		Summary:     strings.Join(lines, "\n"),
		Items:       items,
		WindowStart: bucket.windowStart,
		WindowEnd:   end,
	}
}
