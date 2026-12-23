package ha

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

const (
	// DefaultChannel is the PostgreSQL LISTEN/NOTIFY channel dedicated to low-frequency
	// cluster control signals across fdbased instances.
	DefaultChannel = "fdbase_ctrl"

	// MaxPayloadBytes enforces a strict ceiling below PostgreSQL's 8000-byte NOTIFY limit.
	// High-frequency SSE token streams must NEVER be pushed over PG LISTEN/NOTIFY.
	MaxPayloadBytes = 7500

	// Canonical low-frequency control signal types.
	EventAuthRevoked     = "auth_revoked"
	EventNodeRevoked     = "node_revoked"
	EventRunRevoked      = "run_revoked"
	EventUserRevoked     = "user_revoked"
	EventRunCancel       = "run_cancel"
	EventApprovalDecided = "approval_decided"
	EventBrandReloaded   = "brand_reloaded"
	EventKillSwitch      = "kill_switch"
)

var (
	ErrNilPool               = errors.New("ha: direct pgxpool.Pool is required")
	ErrInvalidChannel        = errors.New("ha: invalid PG LISTEN/NOTIFY channel name")
	ErrBusClosed             = errors.New("ha: control bus is closed")
	ErrInvalidSignal         = errors.New("ha: invalid control signal")
	ErrPayloadTooLarge       = errors.New("ha: control signal payload exceeds 7500-byte PG NOTIFY limit")
	ErrHighFreqStreamBlocked = errors.New("ha: high-frequency SSE token stream events are forbidden on PG LISTEN/NOTIFY")
)

// ControlSignal is a compact low-frequency control-plane message broadcast over PG LISTEN/NOTIFY.
type ControlSignal struct {
	ID         string          `json:"id"`
	Type       string          `json:"type"`
	Origin     string          `json:"origin"`
	OrgID      string          `json:"org_id,omitempty"`
	UserID     string          `json:"user_id,omitempty"`
	ConvID     string          `json:"conversation_id,omitempty"`
	RunID      string          `json:"run_id,omitempty"`
	TargetNode string          `json:"target_node,omitempty"`
	NodeSlug   string          `json:"node_slug,omitempty"`
	ApprovalID string          `json:"approval_id,omitempty"`
	Decision   string          `json:"decision,omitempty"`
	Reason     string          `json:"reason,omitempty"`
	Data       json.RawMessage `json:"data,omitempty"`
	SentAt     time.Time       `json:"sent_at"`
}

// SignalHandler processes an incoming remote ControlSignal.
type SignalHandler func(ctx context.Context, sig ControlSignal)

// BusConfig configures a PG17 LISTEN/NOTIFY ControlBus.
type BusConfig struct {
	DirectPool    *pgxpool.Pool
	NodeID        string
	Channel       string
	Peers         *PeerRegistry
	ClusterSecret string
	Logger        *slog.Logger
}

type signalSubscription struct {
	id        uint64
	eventType string
	handler   SignalHandler
}

// ControlBus manages a dedicated Direct-DSN PostgreSQL LISTEN connection with exponential
// backoff reconnect and provides low-frequency control-signal fan-out across fdbased nodes.
type ControlBus struct {
	pool          *pgxpool.Pool
	nodeID        string
	channel       string
	peers         *PeerRegistry
	clusterSecret string
	logger        *slog.Logger

	mu         sync.RWMutex
	started    bool
	closed     bool
	nextSubID  atomic.Uint64
	subs       map[uint64]signalSubscription
	cancelLoop context.CancelFunc
	wg         sync.WaitGroup

	connected atomic.Bool
	readyOnce sync.Once
	readyCh   chan struct{}
}

// NewControlBus constructs a ControlBus bound to a Direct-DSN PostgreSQL pool.
func NewControlBus(cfg BusConfig) (*ControlBus, error) {
	if cfg.DirectPool == nil {
		return nil, ErrNilPool
	}
	ch, err := validateChannel(cfg.Channel)
	if err != nil {
		return nil, err
	}
	nodeID := strings.TrimSpace(cfg.NodeID)
	if nodeID == "" {
		nodeID = "fdbase-node-local"
	}
	logger := cfg.Logger
	if logger == nil {
		logger = slog.Default()
	}
	peers := cfg.Peers
	if peers == nil {
		peers = NewPeerRegistry(nodeID, "", nil)
	}
	return &ControlBus{
		pool:          cfg.DirectPool,
		nodeID:        nodeID,
		channel:       ch,
		peers:         peers,
		clusterSecret: strings.TrimSpace(cfg.ClusterSecret),
		logger:        logger,
		subs:          make(map[uint64]signalSubscription),
		readyCh:       make(chan struct{}),
	}, nil
}

// NodeID returns this node's unique cluster identifier.
func (b *ControlBus) NodeID() string {
	if b == nil {
		return ""
	}
	return b.nodeID
}

// Channel returns the PostgreSQL LISTEN/NOTIFY channel name.
func (b *ControlBus) Channel() string {
	if b == nil {
		return ""
	}
	return b.channel
}

// Peers returns the node peer registry attached to this ControlBus.
func (b *ControlBus) Peers() *PeerRegistry {
	if b == nil {
		return nil
	}
	return b.peers
}

// ClusterSecret returns the shared HMAC-SHA256 secret used for inter-node requests.
func (b *ControlBus) ClusterSecret() string {
	if b == nil {
		return ""
	}
	return b.clusterSecret
}

// ResolvePeerURL looks up the internal HTTP base URL for nodeID.
func (b *ControlBus) ResolvePeerURL(nodeID string) (string, bool) {
	if b == nil || b.peers == nil {
		return "", false
	}
	return b.peers.ResolvePeerURL(nodeID)
}

// Connected reports whether the dedicated PG LISTEN connection is currently active.
func (b *ControlBus) Connected() bool {
	if b == nil {
		return false
	}
	return b.connected.Load()
}

// ValidateAndEncode normalizes sig, rejects forbidden high-frequency token stream events,
// and enforces the <= 7500-byte PG NOTIFY payload ceiling.
func ValidateAndEncode(sig ControlSignal) ([]byte, error) {
	sig.Type = strings.TrimSpace(sig.Type)
	if sig.Type == "" {
		return nil, fmt.Errorf("%w: type is required", ErrInvalidSignal)
	}
	if isForbiddenHighFreqSignal(sig.Type) {
		return nil, fmt.Errorf("%w: %q", ErrHighFreqStreamBlocked, sig.Type)
	}
	if strings.TrimSpace(sig.ID) == "" {
		sig.ID = uuid.NewString()
	}
	if sig.SentAt.IsZero() {
		sig.SentAt = time.Now().UTC()
	} else {
		sig.SentAt = sig.SentAt.UTC()
	}
	if len(sig.Data) > 0 && !json.Valid(sig.Data) {
		return nil, fmt.Errorf("%w: data must be valid JSON", ErrInvalidSignal)
	}

	raw, err := json.Marshal(sig)
	if err != nil {
		return nil, fmt.Errorf("ha: marshal control signal: %w", err)
	}
	if len(raw) > MaxPayloadBytes {
		return nil, fmt.Errorf("%w: %d bytes > %d bytes", ErrPayloadTooLarge, len(raw), MaxPayloadBytes)
	}
	return raw, nil
}

// Publish validates and broadcasts a low-frequency ControlSignal over PG NOTIFY.
func (b *ControlBus) Publish(ctx context.Context, sig ControlSignal) error {
	if b == nil {
		return nil
	}
	b.mu.RLock()
	closed := b.closed
	b.mu.RUnlock()
	if closed {
		return ErrBusClosed
	}

	if strings.TrimSpace(sig.Origin) == "" {
		sig.Origin = b.nodeID
	}

	raw, err := ValidateAndEncode(sig)
	if err != nil {
		if errors.Is(err, ErrPayloadTooLarge) || errors.Is(err, ErrHighFreqStreamBlocked) {
			b.logger.Warn("ha control signal rejected before PG NOTIFY",
				"node_id", b.nodeID,
				"signal_type", sig.Type,
				"error", err,
			)
		}
		return err
	}

	if _, err := b.pool.Exec(ctx, "SELECT pg_notify($1, $2)", b.channel, string(raw)); err != nil {
		return fmt.Errorf("ha: pg_notify(%s): %w", b.channel, err)
	}
	return nil
}

// Subscribe registers handler for incoming signals matching eventType (or "*" for all).
// Returns an idempotent unsubscribe function.
func (b *ControlBus) Subscribe(eventType string, handler SignalHandler) func() {
	if b == nil || strings.TrimSpace(eventType) == "" || handler == nil {
		return func() {}
	}
	id := b.nextSubID.Add(1)
	b.mu.Lock()
	if b.closed {
		b.mu.Unlock()
		return func() {}
	}
	b.subs[id] = signalSubscription{
		id:        id,
		eventType: strings.TrimSpace(eventType),
		handler:   handler,
	}
	b.mu.Unlock()

	var once sync.Once
	return func() {
		once.Do(func() {
			b.mu.Lock()
			delete(b.subs, id)
			b.mu.Unlock()
		})
	}
}

// Start launches the dedicated background Direct-DSN LISTEN goroutine with exponential backoff.
// Calling Start multiple times is a no-op once already running.
func (b *ControlBus) Start(ctx context.Context) error {
	if b == nil {
		return nil
	}
	b.mu.Lock()
	if b.closed {
		b.mu.Unlock()
		return ErrBusClosed
	}
	if b.started {
		b.mu.Unlock()
		return nil
	}
	loopCtx, cancel := context.WithCancel(ctx)
	b.cancelLoop = cancel
	b.started = true
	b.wg.Add(1)
	b.mu.Unlock()

	go func() {
		defer b.wg.Done()
		b.runListenLoop(loopCtx)
	}()
	return nil
}

// WaitReady blocks until the dedicated LISTEN connection has successfully executed LISTEN,
// or until ctx is canceled.
func (b *ControlBus) WaitReady(ctx context.Context) error {
	if b == nil {
		return nil
	}
	select {
	case <-b.readyCh:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// Close gracefully stops the LISTEN loop, waits for clean shutdown, and clears subscribers.
func (b *ControlBus) Close() error {
	if b == nil {
		return nil
	}
	b.mu.Lock()
	if b.closed {
		b.mu.Unlock()
		return nil
	}
	b.closed = true
	cancel := b.cancelLoop
	clear(b.subs)
	b.mu.Unlock()

	if cancel != nil {
		cancel()
	}
	b.wg.Wait()
	b.connected.Store(false)
	return nil
}

func (b *ControlBus) runListenLoop(ctx context.Context) {
	backoff := 100 * time.Millisecond
	const maxBackoff = 5 * time.Second

	for {
		if ctx.Err() != nil {
			b.connected.Store(false)
			return
		}

		connectedOnce, err := b.listenOnce(ctx)
		b.connected.Store(false)
		if ctx.Err() != nil {
			return
		}
		if connectedOnce {
			backoff = 100 * time.Millisecond
		}
		if err != nil {
			b.logger.Warn("ha control bus LISTEN connection interrupted; reconnecting",
				"node_id", b.nodeID,
				"channel", b.channel,
				"backoff", backoff.String(),
				"error", err,
			)
		}

		timer := time.NewTimer(backoff)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
		backoff *= 2
		if backoff > maxBackoff {
			backoff = maxBackoff
		}
	}
}

func (b *ControlBus) listenOnce(ctx context.Context) (connectedOnce bool, retErr error) {
	conn, err := b.pool.Acquire(ctx)
	if err != nil {
		return false, err
	}
	listened := false
	defer func() {
		cleanupCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		needClose := conn.Conn().IsClosed() ||
			(retErr != nil && !errors.Is(retErr, context.Canceled) && !errors.Is(retErr, context.DeadlineExceeded))
		if listened && !needClose {
			if _, unlistenErr := conn.Exec(cleanupCtx, "UNLISTEN *"); unlistenErr != nil {
				needClose = true
			}
		}
		if needClose {
			_ = conn.Conn().Close(cleanupCtx)
		}
		conn.Release()
	}()

	// b.channel was strictly validated as an ASCII SQL identifier by validateChannel.
	if _, err := conn.Exec(ctx, "LISTEN "+b.channel); err != nil {
		return false, err
	}
	listened = true

	b.connected.Store(true)
	b.readyOnce.Do(func() { close(b.readyCh) })

	for {
		notif, err := conn.Conn().WaitForNotification(ctx)
		if err != nil {
			return true, err
		}
		b.handleNotification(ctx, notif)
	}
}

func (b *ControlBus) handleNotification(ctx context.Context, notif *pgconn.Notification) {
	if notif == nil || strings.TrimSpace(notif.Payload) == "" {
		return
	}
	var sig ControlSignal
	if err := json.Unmarshal([]byte(notif.Payload), &sig); err != nil {
		b.logger.Warn("ha control bus received malformed notification payload",
			"node_id", b.nodeID,
			"channel", b.channel,
			"error", err,
		)
		return
	}
	// Suppress self-originated loopback notifications.
	if sig.Origin != "" && sig.Origin == b.nodeID {
		return
	}

	b.dispatch(ctx, sig)
}

func (b *ControlBus) dispatch(ctx context.Context, sig ControlSignal) {
	b.mu.RLock()
	if b.closed {
		b.mu.RUnlock()
		return
	}
	matched := make([]SignalHandler, 0, len(b.subs))
	for _, sub := range b.subs {
		if sub.eventType == "*" || sub.eventType == sig.Type {
			matched = append(matched, sub.handler)
		}
	}
	b.mu.RUnlock()

	for _, h := range matched {
		b.safeInvoke(ctx, h, sig)
	}
}

func (b *ControlBus) safeInvoke(ctx context.Context, h SignalHandler, sig ControlSignal) {
	defer func() {
		if r := recover(); r != nil {
			b.logger.Error("ha control signal handler panicked",
				"node_id", b.nodeID,
				"signal_type", sig.Type,
				"panic", r,
			)
		}
	}()
	h(ctx, sig)
}

func validateChannel(channel string) (string, error) {
	ch := strings.TrimSpace(channel)
	if ch == "" {
		ch = DefaultChannel
	}
	if len(ch) > 63 {
		return "", fmt.Errorf("%w: %q", ErrInvalidChannel, ch)
	}
	for i, r := range ch {
		isAlpha := (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || r == '_'
		isDigit := r >= '0' && r <= '9'
		if i == 0 && !isAlpha {
			return "", fmt.Errorf("%w: %q", ErrInvalidChannel, ch)
		}
		if !isAlpha && !isDigit {
			return "", fmt.Errorf("%w: %q", ErrInvalidChannel, ch)
		}
	}
	return ch, nil
}

func isForbiddenHighFreqSignal(sigType string) bool {
	lower := strings.ToLower(strings.TrimSpace(sigType))
	for _, forbidden := range []string{
		"llm.token",
		"sse.token",
		"stream.delta",
		"message.delta",
		"token.delta",
		"text_delta",
		"thinking_delta",
	} {
		if lower == forbidden || strings.HasPrefix(lower, forbidden+".") {
			return true
		}
	}
	return false
}
