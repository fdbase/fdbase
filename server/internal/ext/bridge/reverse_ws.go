package bridge

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/google/uuid"

	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

// FDBase Channel Plugin Protocol v1.0 Reverse WebSocket envelope frame types.
const (
	FrameHello          = "hello"
	FrameManifest       = "manifest"
	FrameInboundMessage = "inbound_message"
	FrameCardAction     = "card_action"
	FrameSendCard       = "send_card"
	FrameUpdateCard     = "update_card"
	FrameAck            = "ack"
	FramePing           = "ping"
	FramePong           = "pong"
)

const (
	defaultHeartbeatInterval = 25 * time.Second
	defaultWriteTimeout      = 5 * time.Second
	defaultReadLimitBytes    = 4 << 20 // 4 MiB max WS frame size
	defaultOutboundQueueSize = 64
)

var (
	ErrEmptySlug          = errors.New("bridge: plugin slug must not be empty")
	ErrPluginNotConnected = errors.New("bridge: plugin is not connected")
	ErrHubClosed          = errors.New("bridge: reverse websocket hub is closed")
	ErrPluginAuthFailed   = errors.New("bridge: plugin authentication failed")
	ErrOutboundQueueFull  = errors.New("bridge: plugin outbound frame queue is full")
)

// WSFrame is the canonical JSON envelope exchanged bidirectionally over Mode A Reverse WebSocket.
type WSFrame struct {
	ID        string          `json:"id"`
	Type      string          `json:"type"`
	Slug      string          `json:"slug,omitempty"`
	Timestamp time.Time       `json:"timestamp"`
	Payload   json.RawMessage `json:"payload,omitempty"`
}

// NewWSFrame constructs a WSFrame with a generated UUID and UTC timestamp.
func NewWSFrame(frameType, slug string, payload any) (WSFrame, error) {
	var raw json.RawMessage
	if payload != nil {
		switch v := payload.(type) {
		case json.RawMessage:
			raw = v
		case []byte:
			raw = json.RawMessage(v)
		default:
			b, err := json.Marshal(payload)
			if err != nil {
				return WSFrame{}, fmt.Errorf("bridge: marshal frame payload: %w", err)
			}
			raw = b
		}
	}
	return WSFrame{
		ID:        uuid.NewString(),
		Type:      frameType,
		Slug:      slug,
		Timestamp: time.Now().UTC(),
		Payload:   raw,
	}, nil
}

// HelloPayload is sent by an external channel plugin immediately after connecting (or on manifest update).
type HelloPayload struct {
	ProtocolVersion string          `json:"protocol_version"`
	Slug            string          `json:"slug"`
	DisplayName     string          `json:"display_name,omitempty"`
	RiskLevel       string          `json:"risk_level,omitempty"`
	Capabilities    CardCapability  `json:"capabilities"`
	ConfigSchema    map[string]any  `json:"config_schema,omitempty"`
	Manifest        json.RawMessage `json:"manifest,omitempty"`
}

// InboundAttachment carries an attachment sent by a channel plugin or builtin driver.
type InboundAttachment struct {
	FileName      string `json:"file_name"`
	MimeType      string `json:"mime_type,omitempty"`
	ContentBase64 string `json:"content_base64,omitempty"`
	ContentURL    string `json:"content_url,omitempty"`
	SizeBytes     int64  `json:"size_bytes,omitempty"`
}

// InboundMessagePayload carries an inbound IM/email message over Reverse WS.
type InboundMessagePayload struct {
	DeliveryID        string              `json:"delivery_id,omitempty"`
	SourceDriver      string              `json:"source_driver,omitempty"`
	SpaceSlug         string              `json:"space_slug,omitempty"`
	ExternalThreadKey string              `json:"external_thread_key"`
	ExternalMessageID string              `json:"external_message_id,omitempty"`
	SenderHandle      string              `json:"sender_handle"`
	SenderName        string              `json:"sender_name,omitempty"`
	IsGroup           bool                `json:"is_group,omitempty"`
	GroupSpaceID      string              `json:"group_space_id,omitempty"`
	ContentMarkdown   string              `json:"content_md"`
	Attachments       []InboundAttachment `json:"attachments,omitempty"`
	SentAt            time.Time           `json:"sent_at,omitempty"`
}

// CardActionPayload carries an interactive card button click from a plugin back to the microkernel.
type CardActionPayload struct {
	DeliveryID        string    `json:"delivery_id,omitempty"`
	CardID            string    `json:"card_id,omitempty"`
	ActionID          string    `json:"action_id,omitempty"`
	CallbackToken     string    `json:"callback_token"`
	ActorHandle       string    `json:"actor_handle"`
	ActorName         string    `json:"actor_name,omitempty"`
	ExternalThreadKey string    `json:"external_thread_key,omitempty"`
	ExternalMessageID string    `json:"external_message_id,omitempty"`
	Note              string    `json:"note,omitempty"`
	OccurredAt        time.Time `json:"occurred_at,omitempty"`
}

// SendCardPayload is dispatched by the microkernel to a connected plugin to deliver an AbstractCardIR.
type SendCardPayload struct {
	ThreadKey string                 `json:"thread_key,omitempty"`
	Card      *extsdk.AbstractCardIR `json:"card"`
	Rendered  *RenderedCard          `json:"rendered,omitempty"`
}

// UpdateCardPayload is dispatched by the microkernel to refresh an existing interactive card to a new/terminal state.
type UpdateCardPayload struct {
	ThreadKey         string                 `json:"thread_key,omitempty"`
	ExternalMessageID string                 `json:"external_message_id,omitempty"`
	Card              *extsdk.AbstractCardIR `json:"card"`
	Rendered          *RenderedCard          `json:"rendered,omitempty"`
}

// AckPayload acknowledges receipt and fast-path processing of a Reverse WS frame.
type AckPayload struct {
	RefID             string `json:"ref_id"`
	OK                bool   `json:"ok"`
	Status            string `json:"status,omitempty"`
	Message           string `json:"message,omitempty"`
	ExternalMessageID string `json:"external_message_id,omitempty"`
	ProcessingMS      int64  `json:"processing_ms,omitempty"`
}

// PluginAuthVerifier authenticates an incoming Reverse WebSocket upgrade request before upgrading.
type PluginAuthVerifier func(ctx context.Context, slug string, r *http.Request) error

// PluginFrameHandler handles inbound frames ("inbound_message", "card_action", "hello", "manifest")
// received from a connected plugin and returns an optional AckPayload plus an optional post-ack callback
// (executed immediately after the ACK frame is queued so plugins always receive ACK before update_card).
type PluginFrameHandler func(ctx context.Context, slug string, frame WSFrame) (ack *AckPayload, postAck func(), err error)

// HubOption configures a ReverseWSHub.
type HubOption func(*ReverseWSHub)

// WithHeartbeatInterval sets the WebSocket ping heartbeat interval (default 25s).
func WithHeartbeatInterval(d time.Duration) HubOption {
	return func(h *ReverseWSHub) {
		if d > 0 {
			h.heartbeatInterval = d
		}
	}
}

// WithWriteTimeout sets the per-frame write timeout (default 5s).
func WithWriteTimeout(d time.Duration) HubOption {
	return func(h *ReverseWSHub) {
		if d > 0 {
			h.writeTimeout = d
		}
	}
}

// WithFrameHandler sets the handler invoked for inbound plugin frames.
func WithFrameHandler(fn PluginFrameHandler) HubOption {
	return func(h *ReverseWSHub) {
		h.frameHandler = fn
	}
}

type pluginConn struct {
	slug   string
	conn   *websocket.Conn
	sendCh chan WSFrame
	doneCh chan struct{}
	once   sync.Once

	metaMu     sync.RWMutex
	hello      *HelloPayload
	capability CardCapability
}

func (pc *pluginConn) close(code websocket.StatusCode, reason string) {
	pc.once.Do(func() {
		close(pc.doneCh)
		_ = pc.conn.Close(code, reason)
	})
}

func (pc *pluginConn) enqueue(ctx context.Context, frame WSFrame) error {
	select {
	case <-pc.doneCh:
		return ErrPluginNotConnected
	default:
	}
	select {
	case pc.sendCh <- frame:
		return nil
	case <-pc.doneCh:
		return ErrPluginNotConnected
	case <-ctx.Done():
		return ctx.Err()
	default:
		return ErrOutboundQueueFull
	}
}

// ReverseWSHub manages Mode A Reverse WebSocket long-lived connections from out-of-process
// FDBase Channel Plugins (zero public IP required for on-prem/LAN boxes).
type ReverseWSHub struct {
	heartbeatInterval time.Duration
	writeTimeout      time.Duration

	mu           sync.RWMutex
	closed       bool
	conns        map[string]*pluginConn
	frameHandler PluginFrameHandler
}

// NewReverseWSHub constructs a Mode A Reverse WebSocket Hub.
func NewReverseWSHub(opts ...HubOption) *ReverseWSHub {
	h := &ReverseWSHub{
		heartbeatInterval: defaultHeartbeatInterval,
		writeTimeout:      defaultWriteTimeout,
		conns:             make(map[string]*pluginConn),
	}
	for _, opt := range opts {
		if opt != nil {
			opt(h)
		}
	}
	return h
}

// SetFrameHandler registers or replaces the inbound plugin frame handler.
func (h *ReverseWSHub) SetFrameHandler(fn PluginFrameHandler) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.frameHandler = fn
}

// AcceptPlugin authenticates an incoming Reverse WebSocket connection for slug, upgrades the
// HTTP connection using github.com/coder/websocket, maintains bidirectional JSON envelope
// framing and heartbeats, and blocks until the connection terminates or the hub closes.
func (h *ReverseWSHub) AcceptPlugin(w http.ResponseWriter, r *http.Request, slug string, authVerifier PluginAuthVerifier) error {
	slug = strings.TrimSpace(slug)
	if slug == "" {
		http.Error(w, "plugin slug is required", http.StatusBadRequest)
		return ErrEmptySlug
	}

	h.mu.RLock()
	closed := h.closed
	h.mu.RUnlock()
	if closed {
		http.Error(w, "reverse ws hub closed", http.StatusServiceUnavailable)
		return ErrHubClosed
	}

	if authVerifier != nil {
		if err := authVerifier(r.Context(), slug, r); err != nil {
			http.Error(w, "unauthorized plugin", http.StatusUnauthorized)
			return fmt.Errorf("%w: %v", ErrPluginAuthFailed, err)
		}
	}

	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{
		InsecureSkipVerify: true,
	})
	if err != nil {
		return fmt.Errorf("bridge: websocket accept for %q: %w", slug, err)
	}
	conn.SetReadLimit(defaultReadLimitBytes)

	pc := &pluginConn{
		slug:   slug,
		conn:   conn,
		sendCh: make(chan WSFrame, defaultOutboundQueueSize),
		doneCh: make(chan struct{}),
		capability: CardCapability{
			Tier:                  TierInlineButtons,
			SupportsInlineButtons: true,
			SupportsUpdate:        true,
			MaxCallbackBytes:      extsdk.MaxCallbackTokenBytes,
		},
	}

	// Register connection, replacing any stale connection for the same slug.
	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		pc.close(websocket.StatusGoingAway, "hub closed")
		return ErrHubClosed
	}
	prev := h.conns[slug]
	h.conns[slug] = pc
	h.mu.Unlock()

	if prev != nil {
		prev.close(websocket.StatusGoingAway, "replaced by new plugin connection")
	}

	defer func() {
		h.mu.Lock()
		if cur, ok := h.conns[slug]; ok && cur == pc {
			delete(h.conns, slug)
		}
		h.mu.Unlock()
		pc.close(websocket.StatusNormalClosure, "connection ended")
	}()

	loopCtx, cancel := context.WithCancel(r.Context())
	defer cancel()

	var wg sync.WaitGroup
	wg.Add(2)

	// Writer goroutine.
	go func() {
		defer wg.Done()
		defer cancel()
		for {
			select {
			case <-loopCtx.Done():
				return
			case <-pc.doneCh:
				return
			case frame := <-pc.sendCh:
				raw, err := json.Marshal(frame)
				if err != nil {
					continue
				}
				wctx, wcancel := context.WithTimeout(loopCtx, h.writeTimeout)
				err = conn.Write(wctx, websocket.MessageText, raw)
				wcancel()
				if err != nil {
					return
				}
			}
		}
	}()

	// Heartbeat ping goroutine.
	go func() {
		defer wg.Done()
		ticker := time.NewTicker(h.heartbeatInterval)
		defer ticker.Stop()
		for {
			select {
			case <-loopCtx.Done():
				return
			case <-pc.doneCh:
				return
			case <-ticker.C:
				pctx, pcancel := context.WithTimeout(loopCtx, h.writeTimeout)
				err := conn.Ping(pctx)
				pcancel()
				if err != nil {
					cancel()
					return
				}
			}
		}
	}()

	// Reader loop (runs on AcceptPlugin goroutine until closed or error).
	var readErr error
	for {
		msgType, data, err := conn.Read(loopCtx)
		if err != nil {
			readErr = err
			break
		}
		if msgType != websocket.MessageText && msgType != websocket.MessageBinary {
			continue
		}
		var frame WSFrame
		if err := json.Unmarshal(data, &frame); err != nil {
			ackFrame, _ := NewWSFrame(FrameAck, slug, AckPayload{
				OK:      false,
				Status:  "invalid_json",
				Message: err.Error(),
			})
			_ = pc.enqueue(loopCtx, ackFrame)
			continue
		}
		if frame.ID == "" {
			frame.ID = uuid.NewString()
		}
		if frame.Slug == "" {
			frame.Slug = slug
		}
		if frame.Timestamp.IsZero() {
			frame.Timestamp = time.Now().UTC()
		}

		h.dispatchInboundFrame(loopCtx, pc, frame)
	}

	cancel()
	pc.close(websocket.StatusNormalClosure, "read loop finished")
	wg.Wait()

	if errors.Is(readErr, context.Canceled) || websocket.CloseStatus(readErr) == websocket.StatusNormalClosure || websocket.CloseStatus(readErr) == websocket.StatusGoingAway {
		return nil
	}
	return readErr
}

func (h *ReverseWSHub) dispatchInboundFrame(ctx context.Context, pc *pluginConn, frame WSFrame) {
	started := time.Now()

	switch frame.Type {
	case FramePing:
		pong, _ := NewWSFrame(FramePong, pc.slug, map[string]string{"ref_id": frame.ID})
		_ = pc.enqueue(ctx, pong)
		return
	case FramePong, FrameAck:
		return
	case FrameHello, FrameManifest:
		if len(frame.Payload) > 0 {
			var hp HelloPayload
			if err := json.Unmarshal(frame.Payload, &hp); err == nil {
				if hp.Slug == "" {
					hp.Slug = pc.slug
				}
				pc.metaMu.Lock()
				pc.hello = &hp
				pc.capability = hp.Capabilities
				pc.metaMu.Unlock()
			}
		}
	}

	h.mu.RLock()
	handler := h.frameHandler
	h.mu.RUnlock()

	var ack *AckPayload
	var postAck func()
	if handler != nil {
		var err error
		ack, postAck, err = handler(ctx, pc.slug, frame)
		if err != nil {
			ack = &AckPayload{
				RefID:        frame.ID,
				OK:           false,
				Status:       "error",
				Message:      err.Error(),
				ProcessingMS: time.Since(started).Milliseconds(),
			}
		}
	}

	if ack == nil {
		ack = &AckPayload{
			RefID:        frame.ID,
			OK:           true,
			Status:       "accepted",
			ProcessingMS: time.Since(started).Milliseconds(),
		}
	} else {
		if ack.RefID == "" {
			ack.RefID = frame.ID
		}
		if ack.ProcessingMS == 0 {
			ack.ProcessingMS = time.Since(started).Milliseconds()
		}
	}

	ackFrame, err := NewWSFrame(FrameAck, pc.slug, ack)
	if err == nil {
		_ = pc.enqueue(ctx, ackFrame)
	}

	if postAck != nil {
		go func() {
			defer func() { _ = recover() }()
			postAck()
		}()
	}
}

// SendToPlugin queues a JSON envelope frame to a connected plugin identified by slug.
func (h *ReverseWSHub) SendToPlugin(ctx context.Context, slug string, frame WSFrame) error {
	slug = strings.TrimSpace(slug)
	if slug == "" {
		return ErrEmptySlug
	}
	h.mu.RLock()
	if h.closed {
		h.mu.RUnlock()
		return ErrHubClosed
	}
	pc, ok := h.conns[slug]
	h.mu.RUnlock()
	if !ok {
		return fmt.Errorf("%w: %s", ErrPluginNotConnected, slug)
	}
	if frame.ID == "" {
		frame.ID = uuid.NewString()
	}
	if frame.Slug == "" {
		frame.Slug = slug
	}
	if frame.Timestamp.IsZero() {
		frame.Timestamp = time.Now().UTC()
	}
	return pc.enqueue(ctx, frame)
}

// ConnectedSlugs returns a sorted snapshot of all currently connected plugin slugs.
func (h *ReverseWSHub) ConnectedSlugs() []string {
	h.mu.RLock()
	defer h.mu.RUnlock()
	out := make([]string, 0, len(h.conns))
	for slug := range h.conns {
		out = append(out, slug)
	}
	sort.Strings(out)
	return out
}

// IsConnected reports whether a plugin with slug currently has an active Reverse WS session.
func (h *ReverseWSHub) IsConnected(slug string) bool {
	h.mu.RLock()
	defer h.mu.RUnlock()
	_, ok := h.conns[strings.TrimSpace(slug)]
	return ok
}

// PluginCapability returns the CardCapability declared by a connected plugin via its hello/manifest frame.
func (h *ReverseWSHub) PluginCapability(slug string) (CardCapability, bool) {
	h.mu.RLock()
	pc, ok := h.conns[strings.TrimSpace(slug)]
	h.mu.RUnlock()
	if !ok {
		return CardCapability{}, false
	}
	pc.metaMu.RLock()
	defer pc.metaMu.RUnlock()
	return pc.capability, true
}

// PluginInfo returns a copy of the HelloPayload last sent by a connected plugin.
func (h *ReverseWSHub) PluginInfo(slug string) (*HelloPayload, bool) {
	h.mu.RLock()
	pc, ok := h.conns[strings.TrimSpace(slug)]
	h.mu.RUnlock()
	if !ok {
		return nil, false
	}
	pc.metaMu.RLock()
	defer pc.metaMu.RUnlock()
	if pc.hello == nil {
		return nil, false
	}
	cp := *pc.hello
	return &cp, true
}

// Close gracefully closes all active Reverse WebSocket plugin connections and marks the hub closed.
func (h *ReverseWSHub) Close() error {
	h.mu.Lock()
	h.closed = true
	conns := make([]*pluginConn, 0, len(h.conns))
	for _, pc := range h.conns {
		conns = append(conns, pc)
	}
	clear(h.conns)
	h.mu.Unlock()

	for _, pc := range conns {
		pc.close(websocket.StatusGoingAway, "hub shutting down")
	}
	return nil
}

// TestPluginClient is a lightweight Mode A Reverse WebSocket client helper that real external
// plugins and end-to-end integration tests can use to connect to ReverseWSHub.
type TestPluginClient struct {
	conn *websocket.Conn
}

// DialTestPluginClient dials wsURL (http:// -> ws:// conversion handled automatically) with
// optional HTTP headers (e.g. Authorization: Bearer <secret>).
func DialTestPluginClient(ctx context.Context, wsURL string, headers http.Header) (*TestPluginClient, error) {
	target := strings.TrimSpace(wsURL)
	if strings.HasPrefix(target, "http://") {
		target = "ws://" + strings.TrimPrefix(target, "http://")
	} else if strings.HasPrefix(target, "https://") {
		target = "wss://" + strings.TrimPrefix(target, "https://")
	}
	conn, _, err := websocket.Dial(ctx, target, &websocket.DialOptions{
		HTTPHeader: headers,
	})
	if err != nil {
		return nil, fmt.Errorf("bridge: dial test plugin client: %w", err)
	}
	conn.SetReadLimit(defaultReadLimitBytes)
	return &TestPluginClient{conn: conn}, nil
}

// SendFrame marshals and writes a WSFrame to the hub.
func (c *TestPluginClient) SendFrame(ctx context.Context, frame WSFrame) error {
	if frame.ID == "" {
		frame.ID = uuid.NewString()
	}
	if frame.Timestamp.IsZero() {
		frame.Timestamp = time.Now().UTC()
	}
	raw, err := json.Marshal(frame)
	if err != nil {
		return err
	}
	return c.conn.Write(ctx, websocket.MessageText, raw)
}

// ReadFrame reads and unmarshals the next WSFrame sent by the hub.
func (c *TestPluginClient) ReadFrame(ctx context.Context) (WSFrame, error) {
	_, raw, err := c.conn.Read(ctx)
	if err != nil {
		return WSFrame{}, err
	}
	var frame WSFrame
	if err := json.Unmarshal(raw, &frame); err != nil {
		return WSFrame{}, err
	}
	return frame, nil
}

// Close closes the underlying WebSocket connection.
func (c *TestPluginClient) Close() error {
	if c == nil || c.conn == nil {
		return nil
	}
	return c.conn.Close(websocket.StatusNormalClosure, "client closing")
}
