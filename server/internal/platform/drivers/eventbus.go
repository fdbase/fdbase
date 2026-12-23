package drivers

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"
)

const (
	// CloudEventsSpecVersion is the CNCF CloudEvents version implemented by FDBase.
	CloudEventsSpecVersion = "1.0"
)

var (
	ErrInvalidEvent = errors.New("eventbus: invalid CloudEvents v1.0 event")
	ErrBusClosed    = errors.New("eventbus: bus is closed")
)

// Event represents an immutable CloudEvents v1.0 domain event or control signal.
type Event struct {
	SpecVersion string          `json:"specversion"`
	ID          string          `json:"id"`
	Type        string          `json:"type"`
	Source      string          `json:"source"`
	OrgID       string          `json:"org_id,omitempty"`
	SpaceID     string          `json:"space_id,omitempty"`
	SubjectURI  string          `json:"subject_uri,omitempty"`
	Time        time.Time       `json:"time"`
	Data        json.RawMessage `json:"data,omitempty"`
}

// Normalize fills default CloudEvents metadata (SpecVersion, ID, Time) and validates required fields.
func (e Event) Normalize() (Event, error) {
	if strings.TrimSpace(e.Type) == "" {
		return Event{}, fmt.Errorf("%w: type is required", ErrInvalidEvent)
	}
	if strings.TrimSpace(e.Source) == "" {
		return Event{}, fmt.Errorf("%w: source is required", ErrInvalidEvent)
	}
	if e.SpecVersion == "" {
		e.SpecVersion = CloudEventsSpecVersion
	}
	if e.ID == "" {
		e.ID = uuid.NewString()
	}
	if e.Time.IsZero() {
		e.Time = time.Now().UTC()
	} else {
		e.Time = e.Time.UTC()
	}
	if len(e.Data) > 0 && !json.Valid(e.Data) {
		return Event{}, fmt.Errorf("%w: data must be valid JSON", ErrInvalidEvent)
	}
	return e, nil
}

// EventHandler processes a delivered Event.
type EventHandler func(ctx context.Context, evt Event)

// Subscription cancels an active EventBus subscription.
type Subscription interface {
	Unsubscribe()
}

// EventBus is the decoupled L3 domain event & control-signaling bus abstraction.
type EventBus interface {
	Name() string
	Publish(ctx context.Context, evt Event) error
	Subscribe(pattern string, handler EventHandler) (Subscription, error)
	Close() error
}

type subscriber struct {
	id      uint64
	pattern string
	handler EventHandler
}

type memSub struct {
	unsubscribe func()
	once        sync.Once
}

func (s *memSub) Unsubscribe() {
	s.once.Do(s.unsubscribe)
}

// MemoryEventBus is the zero-dependency standalone in-process CloudEvents bus.
type MemoryEventBus struct {
	mu     sync.RWMutex
	closed bool
	nextID atomic.Uint64
	subs   map[uint64]subscriber
}

// NewMemoryEventBus creates an in-process standalone EventBus.
func NewMemoryEventBus() *MemoryEventBus {
	return &MemoryEventBus{
		subs: make(map[uint64]subscriber),
	}
}

func (b *MemoryEventBus) Name() string { return "memory" }

func (b *MemoryEventBus) Publish(ctx context.Context, evt Event) error {
	norm, err := evt.Normalize()
	if err != nil {
		return err
	}

	b.mu.RLock()
	if b.closed {
		b.mu.RUnlock()
		return ErrBusClosed
	}
	matched := make([]EventHandler, 0, len(b.subs))
	for _, sub := range b.subs {
		if matchEventPattern(sub.pattern, norm.Type) {
			matched = append(matched, sub.handler)
		}
	}
	b.mu.RUnlock()

	for _, h := range matched {
		safeInvokeHandler(ctx, h, norm)
	}
	return nil
}

func (b *MemoryEventBus) Subscribe(pattern string, handler EventHandler) (Subscription, error) {
	if strings.TrimSpace(pattern) == "" || handler == nil {
		return nil, errors.New("eventbus: pattern and handler are required")
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.closed {
		return nil, ErrBusClosed
	}
	id := b.nextID.Add(1)
	b.subs[id] = subscriber{id: id, pattern: pattern, handler: handler}
	return &memSub{
		unsubscribe: func() {
			b.mu.Lock()
			delete(b.subs, id)
			b.mu.Unlock()
		},
	}, nil
}

func (b *MemoryEventBus) Close() error {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.closed = true
	clear(b.subs)
	return nil
}

func matchEventPattern(pattern, eventType string) bool {
	if pattern == "*" {
		return true
	}
	if strings.HasSuffix(pattern, ".*") {
		prefix := strings.TrimSuffix(pattern, "*")
		return strings.HasPrefix(eventType, prefix)
	}
	return pattern == eventType
}

func safeInvokeHandler(ctx context.Context, h EventHandler, evt Event) {
	defer func() {
		_ = recover()
	}()
	h(ctx, evt)
}
