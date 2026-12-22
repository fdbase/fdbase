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
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

const (
	// CloudEventsSpecVersion is the CNCF CloudEvents version implemented by FDBase.
	CloudEventsSpecVersion = "1.0"

	// MaxPGNotifyPayloadBytes enforces a strict ceiling below PostgreSQL's 8000-byte NOTIFY limit.
	// PG LISTEN/NOTIFY is strictly reserved for low-frequency control signals (auth_revoked,
	// approval.decided, run.abort, table.updated) — NEVER high-frequency LLM token streams.
	MaxPGNotifyPayloadBytes = 7500

	// DefaultPGControlChannel is the default PostgreSQL LISTEN/NOTIFY channel for control signals.
	DefaultPGControlChannel = "fdbase_control_events"
)

var (
	ErrInvalidEvent           = errors.New("eventbus: invalid CloudEvents v1.0 event")
	ErrBusClosed              = errors.New("eventbus: bus is closed")
	ErrPayloadTooLarge        = errors.New("eventbus: PG NOTIFY payload exceeds 7500-byte control-plane limit")
	ErrHighFreqStreamBlocked  = errors.New("eventbus: high-frequency token stream events are forbidden on PG LISTEN/NOTIFY")
	ErrInvalidChannelName     = errors.New("eventbus: invalid PG NOTIFY channel name")
	ErrNilPGPool              = errors.New("eventbus: direct pgxpool.Pool is required")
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

// ValidatePGControlEvent normalizes evt, blocks forbidden high-frequency token stream events,
// marshals to JSON, and enforces the strict <= 7500-byte PG NOTIFY payload limit.
func ValidatePGControlEvent(evt Event) ([]byte, error) {
	norm, err := evt.Normalize()
	if err != nil {
		return nil, err
	}
	if isForbiddenHighFreqEventType(norm.Type) {
		return nil, fmt.Errorf("%w: %q", ErrHighFreqStreamBlocked, norm.Type)
	}
	raw, err := json.Marshal(norm)
	if err != nil {
		return nil, fmt.Errorf("eventbus: marshal event: %w", err)
	}
	if len(raw) > MaxPGNotifyPayloadBytes {
		return nil, fmt.Errorf("%w: %d bytes > %d bytes", ErrPayloadTooLarge, len(raw), MaxPGNotifyPayloadBytes)
	}
	return raw, nil
}

func isForbiddenHighFreqEventType(evtType string) bool {
	lower := strings.ToLower(evtType)
	for _, forbidden := range []string{
		"llm.token",
		"sse.token",
		"stream.delta",
		"message.delta",
		"token.delta",
	} {
		if lower == forbidden || strings.HasPrefix(lower, forbidden+".") {
			return true
		}
	}
	return false
}

type pgNotifyExecer interface {
	Notify(ctx context.Context, channel, payload string) error
}

type pgxPoolNotifier struct {
	pool *pgxpool.Pool
}

func (n pgxPoolNotifier) Notify(ctx context.Context, channel, payload string) error {
	_, err := n.pool.Exec(ctx, "SELECT pg_notify($1, $2)", channel, payload)
	return err
}

// PGControlEventBus implements multi-node low-frequency control signaling over PostgreSQL
// LISTEN/NOTIFY via the Direct DSN. High-frequency SSE token streams are explicitly forbidden
// and payloads are hard-capped at 7500 bytes.
type PGControlEventBus struct {
	pool     *pgxpool.Pool
	notifier pgNotifyExecer
	channel  string

	local     *MemoryEventBus
	mu        sync.Mutex
	closed    bool
	cancelRun context.CancelFunc
}

// NewPGControlEventBus creates a PostgreSQL LISTEN/NOTIFY control bus using a Direct DSN pool.
func NewPGControlEventBus(directPool *pgxpool.Pool, channel string) (*PGControlEventBus, error) {
	if directPool == nil {
		return nil, ErrNilPGPool
	}
	ch, err := validatePGChannel(channel)
	if err != nil {
		return nil, err
	}
	return &PGControlEventBus{
		pool:     directPool,
		notifier: pgxPoolNotifier{pool: directPool},
		channel:  ch,
		local:    NewMemoryEventBus(),
	}, nil
}

func newPGControlEventBusWithNotifier(notifier pgNotifyExecer, channel string) (*PGControlEventBus, error) {
	ch, err := validatePGChannel(channel)
	if err != nil {
		return nil, err
	}
	return &PGControlEventBus{
		notifier: notifier,
		channel:  ch,
		local:    NewMemoryEventBus(),
	}, nil
}

func (b *PGControlEventBus) Name() string { return "pg-control-notify" }

// Channel returns the PostgreSQL LISTEN/NOTIFY channel name.
func (b *PGControlEventBus) Channel() string { return b.channel }

// Publish validates the CloudEvents payload against the <=7500B and control-only policy,
// then emits it via SELECT pg_notify(channel, payload).
func (b *PGControlEventBus) Publish(ctx context.Context, evt Event) error {
	b.mu.Lock()
	closed := b.closed
	b.mu.Unlock()
	if closed {
		return ErrBusClosed
	}

	raw, err := ValidatePGControlEvent(evt)
	if err != nil {
		return err
	}
	return b.notifier.Notify(ctx, b.channel, string(raw))
}

// Subscribe registers a local handler invoked when matching control events arrive on the channel.
func (b *PGControlEventBus) Subscribe(pattern string, handler EventHandler) (Subscription, error) {
	return b.local.Subscribe(pattern, handler)
}

// DispatchRawPayload unmarshals a raw PG NOTIFY payload and dispatches it to local subscribers.
func (b *PGControlEventBus) DispatchRawPayload(ctx context.Context, payload string) error {
	var evt Event
	if err := json.Unmarshal([]byte(payload), &evt); err != nil {
		return fmt.Errorf("eventbus: unmarshal notification: %w", err)
	}
	return b.local.Publish(ctx, evt)
}

// ListenLoop runs the dedicated Direct-DSN LISTEN loop until ctx is canceled or Close is called.
func (b *PGControlEventBus) ListenLoop(ctx context.Context) error {
	if b.pool == nil {
		return ErrNilPGPool
	}
	runCtx, cancel := context.WithCancel(ctx)
	b.mu.Lock()
	if b.closed {
		b.mu.Unlock()
		cancel()
		return ErrBusClosed
	}
	b.cancelRun = cancel
	b.mu.Unlock()
	defer cancel()

	backoff := 200 * time.Millisecond
	for {
		if err := runCtx.Err(); err != nil {
			return err
		}
		err := b.listenOnce(runCtx)
		if runCtx.Err() != nil {
			return runCtx.Err()
		}
		if err != nil {
			select {
			case <-runCtx.Done():
				return runCtx.Err()
			case <-time.After(backoff):
				if backoff < 3*time.Second {
					backoff *= 2
				}
			}
		}
	}
}

func (b *PGControlEventBus) listenOnce(ctx context.Context) error {
	conn, err := b.pool.Acquire(ctx)
	if err != nil {
		return err
	}
	defer conn.Release()

	// Channel was validated strictly as ASCII identifier by validatePGChannel.
	if _, err := conn.Exec(ctx, "LISTEN "+b.channel); err != nil {
		return err
	}
	for {
		notif, err := conn.Conn().WaitForNotification(ctx)
		if err != nil {
			return err
		}
		b.handleNotification(ctx, notif)
	}
}

func (b *PGControlEventBus) handleNotification(ctx context.Context, notif *pgconn.Notification) {
	if notif == nil || notif.Payload == "" {
		return
	}
	_ = b.DispatchRawPayload(ctx, notif.Payload)
}

func (b *PGControlEventBus) Close() error {
	b.mu.Lock()
	b.closed = true
	cancel := b.cancelRun
	b.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	return b.local.Close()
}

func validatePGChannel(channel string) (string, error) {
	ch := strings.TrimSpace(channel)
	if ch == "" {
		ch = DefaultPGControlChannel
	}
	if len(ch) > 63 {
		return "", fmt.Errorf("%w: %q", ErrInvalidChannelName, ch)
	}
	for i, r := range ch {
		isAlpha := (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || r == '_'
		isDigit := r >= '0' && r <= '9'
		if i == 0 && !isAlpha {
			return "", fmt.Errorf("%w: %q", ErrInvalidChannelName, ch)
		}
		if !isAlpha && !isDigit {
			return "", fmt.Errorf("%w: %q", ErrInvalidChannelName, ch)
		}
	}
	return ch, nil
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
