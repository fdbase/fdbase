package bridge

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
	"github.com/google/uuid"

	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

// Unified JSON-RPC 2.0 over Reverse WebSocket channel plugin protocol constants.
// Control-plane endpoint: GET /api/v1/ext/channels/{slug}/ws.
const (
	JSONRPCVersion = "2.0"

	// HeaderPluginToken is the preferred authentication header for channel plugins.
	// Authorization: Bearer <token> is also accepted via ExtractPluginToken.
	HeaderPluginToken = "X-FDBase-Plugin-Token"

	// Plugin -> Control Plane JSON-RPC 2.0 methods.
	MethodChannelRegister = "channel.register"
	MethodChannelInbound  = "channel.inbound"
	MethodChannelPing     = "channel.ping"

	// Control Plane -> Plugin JSON-RPC 2.0 methods.
	MethodChannelOutbound = "channel.outbound"
	MethodChannelHealth   = "channel.health"

	DefaultPluginHeartbeatInterval = 25 * time.Second
	DefaultPluginStaleTimeout      = 90 * time.Second
	DefaultPluginWriteTimeout      = 5 * time.Second
	DefaultPluginRPCTimeout        = 15 * time.Second

	defaultReadLimitBytes    = 4 << 20 // 4 MiB max WS frame size
	defaultOutboundQueueSize = 128

	// JSON-RPC 2.0 standard error codes.
	rpcCodeParseError     = -32700
	rpcCodeInvalidRequest = -32600
	rpcCodeMethodNotFound = -32601
	rpcCodeInvalidParams  = -32602
	rpcCodeInternalError  = -32603
)

var (
	ErrEmptySlug          = errors.New("bridge: plugin slug must not be empty")
	ErrPluginNotConnected = errors.New("bridge: plugin is not connected")
	ErrHubClosed          = errors.New("bridge: reverse websocket hub is closed")
	ErrPluginAuthFailed   = errors.New("bridge: plugin authentication failed")
	ErrOutboundQueueFull  = errors.New("bridge: plugin outbound frame queue is full")
	ErrPluginStale        = errors.New("bridge: plugin heartbeat stale")
	ErrPluginRPCTimeout   = errors.New("bridge: plugin rpc request timed out")
)

// ExtractPluginToken extracts a channel plugin bearer secret from an HTTP request.
// It checks `X-FDBase-Plugin-Token` first and falls back to `Authorization: Bearer <token>`.
func ExtractPluginToken(r *http.Request) string {
	if r == nil {
		return ""
	}
	if tok := strings.TrimSpace(r.Header.Get(HeaderPluginToken)); tok != "" {
		return tok
	}
	if auth := strings.TrimSpace(r.Header.Get("Authorization")); auth != "" {
		if len(auth) > 7 && strings.EqualFold(auth[:7], "Bearer ") {
			return strings.TrimSpace(auth[7:])
		}
	}
	return ""
}

// PluginRPCError is a JSON-RPC 2.0 error object exchanged on `/api/v1/ext/channels/{slug}/ws`.
type PluginRPCError struct {
	Code    int             `json:"code"`
	Message string          `json:"message"`
	Data    json.RawMessage `json:"data,omitempty"`
}

func (e *PluginRPCError) Error() string {
	if e == nil {
		return ""
	}
	return fmt.Sprintf("plugin rpc error %d: %s", e.Code, e.Message)
}

// PluginRPCFrame is the canonical JSON-RPC 2.0 wire envelope exchanged bidirectionally
// over `/api/v1/ext/channels/{slug}/ws`.
type PluginRPCFrame struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method,omitempty"`
	Params  json.RawMessage `json:"params,omitempty"`
	Result  json.RawMessage `json:"result,omitempty"`
	Error   *PluginRPCError `json:"error,omitempty"`
}

// InboundAttachment carries an attachment sent by a channel plugin or builtin driver.
type InboundAttachment struct {
	FileName      string `json:"file_name,omitempty"`
	MimeType      string `json:"mime_type,omitempty"`
	ContentBase64 string `json:"content_base64,omitempty"`
	ContentURL    string `json:"content_url,omitempty"`
	SizeBytes     int64  `json:"size_bytes,omitempty"`
}

// ChannelRegisterParams is sent by a plugin to the control plane via `channel.register`.
type ChannelRegisterParams struct {
	Slug         string   `json:"slug"`
	Version      string   `json:"version,omitempty"`
	Capabilities []string `json:"capabilities,omitempty"`
	Adapters     []string `json:"adapters,omitempty"`
}

// ChannelRegisterResult is returned by the control plane for `channel.register`.
type ChannelRegisterResult struct {
	OK   bool   `json:"ok"`
	Slug string `json:"slug"`
}

// ChannelInboundParams is sent by a plugin to the control plane via `channel.inbound`.
type ChannelInboundParams struct {
	ChannelID        string              `json:"channel_id,omitempty"`
	ExternalThreadID string              `json:"external_thread_id"`
	ExternalUserID   string              `json:"external_user_id"`
	SenderName       string              `json:"sender_name,omitempty"`
	Text             string              `json:"text,omitempty"`
	Attachments      []InboundAttachment `json:"attachments,omitempty"`
	RawEvent         json.RawMessage     `json:"raw_event,omitempty"`
}

// ChannelInboundResult is returned by the control plane for `channel.inbound`.
// AfterRespond (never serialized) runs asynchronously right after the JSON-RPC response
// is enqueued, ensuring plugins always receive the inbound RPC ack before follow-up outbound calls.
type ChannelInboundResult struct {
	OK             bool     `json:"ok"`
	Status         string   `json:"status,omitempty"`
	Message        string   `json:"message,omitempty"`
	ConversationID string   `json:"conversation_id,omitempty"`
	MessageSeq     int64    `json:"message_seq,omitempty"`
	ApprovalID     string   `json:"approval_id,omitempty"`
	Decision       string   `json:"decision,omitempty"`
	AttachmentURIs []string `json:"attachment_uris,omitempty"`
	ProcessingMS   int64    `json:"processing_ms,omitempty"`
	AfterRespond   func()   `json:"-"`
}

// ChannelPingParams is sent by a plugin to the control plane via `channel.ping`.
type ChannelPingParams struct {
	TS int64 `json:"ts,omitempty"`
}

// ChannelPingResult is returned by the control plane for `channel.ping`.
type ChannelPingResult struct {
	Pong bool  `json:"pong"`
	TS   int64 `json:"ts"`
}

// ChannelOutboundParams is dispatched by the control plane to a plugin via `channel.outbound`.
type ChannelOutboundParams struct {
	DeliveryID string                 `json:"delivery_id"`
	ChannelID  string                 `json:"channel_id,omitempty"`
	Target     string                 `json:"target"`
	Text       string                 `json:"text,omitempty"`
	Card       *extsdk.AbstractCardIR `json:"card,omitempty"`
	ReplyTo    string                 `json:"reply_to,omitempty"`
}

// ChannelOutboundResult is returned by a plugin for `channel.outbound`.
type ChannelOutboundResult struct {
	OK                bool   `json:"ok"`
	ExternalMessageID string `json:"external_message_id,omitempty"`
	DeliveryID        string `json:"delivery_id,omitempty"`
	Adapter           string `json:"adapter,omitempty"`
	DryRun            bool   `json:"dry_run,omitempty"`
	HTTPStatus        int    `json:"http_status,omitempty"`
	Error             string `json:"error,omitempty"`
}

// ChannelHealthResult is returned by a plugin for `channel.health`.
type ChannelHealthResult struct {
	OK        bool     `json:"ok"`
	Slug      string   `json:"slug,omitempty"`
	Version   string   `json:"version,omitempty"`
	Adapters  []string `json:"adapters,omitempty"`
	Connected bool     `json:"connected"`
	UptimeMS  int64    `json:"uptime_ms,omitempty"`
	PingCount int64    `json:"ping_count,omitempty"`
}

// ConnectedPluginInfo is a concurrency-safe snapshot of an active channel plugin Reverse WS session.
type ConnectedPluginInfo struct {
	Slug         string         `json:"slug"`
	Version      string         `json:"version,omitempty"`
	Capabilities []string       `json:"capabilities,omitempty"`
	Adapters     []string       `json:"adapters,omitempty"`
	CardCap      CardCapability `json:"card_capability"`
	ConnectedAt  time.Time      `json:"connected_at"`
	LastSeenAt   time.Time      `json:"last_seen_at"`
}

// ResolveCardCapabilityFromTags translates capability tags advertised in `channel.register`
// into a concrete CardCapability for 3-tier degradation.
func ResolveCardCapabilityFromTags(tags []string) CardCapability {
	if len(tags) == 0 {
		return CardCapability{
			Tier:                  TierInlineButtons,
			SupportsInlineButtons: true,
			SupportsUpdate:        true,
			MaxCallbackBytes:      extsdk.MaxCallbackTokenBytes,
		}
	}
	cap := CardCapability{
		MaxCallbackBytes: extsdk.MaxCallbackTokenBytes,
	}
	hasPlaintextOnly := false
	for _, raw := range tags {
		tag := strings.ToLower(strings.TrimSpace(raw))
		switch tag {
		case "native_card", "cards":
			cap.SupportsNativeCard = true
			cap.Tier = TierNativeCard
		case "inline_buttons", "buttons":
			cap.SupportsInlineButtons = true
			if cap.Tier == "" {
				cap.Tier = TierInlineButtons
			}
		case "plaintext_command", "plaintext":
			hasPlaintextOnly = true
		case "update", "update_card", "supports_update":
			cap.SupportsUpdate = true
		case "feishu":
			cap.Dialect = DialectFeishu
		case "wecom":
			cap.Dialect = DialectWeCom
		}
	}
	if cap.Tier == "" {
		switch {
		case cap.SupportsNativeCard:
			cap.Tier = TierNativeCard
		case cap.SupportsInlineButtons:
			cap.Tier = TierInlineButtons
		case hasPlaintextOnly:
			cap.Tier = TierPlaintextCommand
		default:
			cap.Tier = TierInlineButtons
			cap.SupportsInlineButtons = true
		}
	}
	return cap
}

// NormalizeAdapterRouteKey normalizes a channel slug or adapter identifier (e.g.
// "channel-wechat-clawbot", "wechat_clawbot", "ms_teams") into its canonical adapter key.
func NormalizeAdapterRouteKey(raw string) string {
	s := strings.ToLower(strings.TrimSpace(raw))
	s = strings.TrimPrefix(s, "channel-")
	switch s {
	case "dingtalk":
		return "dingtalk"
	case "discord":
		return "discord"
	case "slack":
		return "slack"
	case "teams", "ms_teams", "ms-teams", "msteams":
		return "teams"
	case "telegram":
		return "telegram"
	case "wechat-clawbot", "wechat_clawbot":
		return "wechat-clawbot"
	case "whatsapp-cloud", "whatsapp_cloud":
		return "whatsapp-cloud"
	default:
		return s
	}
}

// ResolveAdapterCardCapability returns the canonical 3-tier CardCapability for a known official
// channel adapter key (used when routing per-adapter traffic through a multi-adapter sidecar).
func ResolveAdapterCardCapability(adapter string) (CardCapability, bool) {
	switch NormalizeAdapterRouteKey(adapter) {
	case "slack", "dingtalk", "discord", "teams":
		return CardCapability{
			Tier:                  TierNativeCard,
			SupportsNativeCard:    true,
			SupportsInlineButtons: true,
			SupportsUpdate:        true,
			MaxCallbackBytes:      extsdk.MaxCallbackTokenBytes,
		}, true
	case "telegram":
		return CardCapability{
			Tier:                  TierInlineButtons,
			SupportsInlineButtons: true,
			SupportsUpdate:        true,
			MaxCallbackBytes:      extsdk.MaxCallbackTokenBytes,
		}, true
	case "whatsapp-cloud":
		return CardCapability{
			Tier:                  TierInlineButtons,
			SupportsInlineButtons: true,
			SupportsUpdate:        false,
			MaxCallbackBytes:      extsdk.MaxCallbackTokenBytes,
		}, true
	case "wechat-clawbot":
		return CardCapability{
			Tier:             TierPlaintextCommand,
			MaxCallbackBytes: extsdk.MaxCallbackTokenBytes,
		}, true
	default:
		return CardCapability{}, false
	}
}

// PluginAuthVerifier authenticates an incoming Reverse WebSocket upgrade request before upgrading.
type PluginAuthVerifier func(ctx context.Context, slug string, r *http.Request) error

// ChannelInboundHandler processes `channel.inbound` JSON-RPC 2.0 requests received from a plugin.
type ChannelInboundHandler func(ctx context.Context, slug string, params ChannelInboundParams) (ChannelInboundResult, error)

// ChannelRegisterObserver is notified asynchronously after a plugin completes `channel.register`.
type ChannelRegisterObserver func(ctx context.Context, info ConnectedPluginInfo)

// ChannelDisconnectObserver is notified when a plugin connection ends or is evicted as stale.
type ChannelDisconnectObserver func(slug, reason string)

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

// WithStaleTimeout sets the maximum silence window before evicting a dead plugin session (default 90s).
func WithStaleTimeout(d time.Duration) HubOption {
	return func(h *ReverseWSHub) {
		if d > 0 {
			h.staleTimeout = d
		}
	}
}

// WithWriteTimeout sets the per-frame WebSocket write timeout (default 5s).
func WithWriteTimeout(d time.Duration) HubOption {
	return func(h *ReverseWSHub) {
		if d > 0 {
			h.writeTimeout = d
		}
	}
}

// WithRPCTimeout sets the default timeout for control-plane -> plugin JSON-RPC calls (default 15s).
func WithRPCTimeout(d time.Duration) HubOption {
	return func(h *ReverseWSHub) {
		if d > 0 {
			h.rpcTimeout = d
		}
	}
}

// WithInboundHandler sets the handler invoked for `channel.inbound` JSON-RPC 2.0 requests.
func WithInboundHandler(fn ChannelInboundHandler) HubOption {
	return func(h *ReverseWSHub) {
		h.inboundHandler = fn
	}
}

// WithOnPluginRegister registers an observer invoked when a plugin finishes `channel.register`.
func WithOnPluginRegister(fn ChannelRegisterObserver) HubOption {
	return func(h *ReverseWSHub) {
		h.onRegister = fn
	}
}

// WithOnPluginDisconnect registers an observer invoked when a plugin disconnects.
func WithOnPluginDisconnect(fn ChannelDisconnectObserver) HubOption {
	return func(h *ReverseWSHub) {
		h.onDisconnect = fn
	}
}

type pluginConn struct {
	slug        string
	conn        *websocket.Conn
	sendCh      chan PluginRPCFrame
	doneCh      chan struct{}
	closeOnce   sync.Once
	connectedAt time.Time
	lastSeenNS  atomic.Int64
	reqSeq      atomic.Int64

	metaMu sync.RWMutex
	info   ConnectedPluginInfo

	pendingMu sync.Mutex
	pending   map[string]chan PluginRPCFrame
}

func (pc *pluginConn) touch() {
	pc.lastSeenNS.Store(time.Now().UTC().UnixNano())
}

func (pc *pluginConn) lastSeen() time.Time {
	return time.Unix(0, pc.lastSeenNS.Load()).UTC()
}

func (pc *pluginConn) snapshot() ConnectedPluginInfo {
	pc.metaMu.RLock()
	cp := pc.info
	if len(pc.info.Capabilities) > 0 {
		cp.Capabilities = append([]string(nil), pc.info.Capabilities...)
	}
	if len(pc.info.Adapters) > 0 {
		cp.Adapters = append([]string(nil), pc.info.Adapters...)
	}
	pc.metaMu.RUnlock()
	cp.ConnectedAt = pc.connectedAt
	cp.LastSeenAt = pc.lastSeen()
	return cp
}

func (pc *pluginConn) close(code websocket.StatusCode, reason string) {
	pc.closeOnce.Do(func() {
		close(pc.doneCh)
		_ = pc.conn.Close(code, reason)

		pc.pendingMu.Lock()
		for k, ch := range pc.pending {
			close(ch)
			delete(pc.pending, k)
		}
		pc.pendingMu.Unlock()
	})
}

func (pc *pluginConn) enqueue(ctx context.Context, frame PluginRPCFrame) error {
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

func (pc *pluginConn) callRPC(ctx context.Context, method string, params any) (json.RawMessage, error) {
	idStr := fmt.Sprintf("srv-%d-%s", pc.reqSeq.Add(1), uuid.NewString()[:8])
	idRaw, _ := json.Marshal(idStr)
	key := "s:" + idStr

	var paramsRaw json.RawMessage
	if params != nil {
		b, err := json.Marshal(params)
		if err != nil {
			return nil, fmt.Errorf("bridge: marshal %s params: %w", method, err)
		}
		paramsRaw = b
	} else {
		paramsRaw = json.RawMessage("{}")
	}

	respCh := make(chan PluginRPCFrame, 1)
	pc.pendingMu.Lock()
	select {
	case <-pc.doneCh:
		pc.pendingMu.Unlock()
		return nil, ErrPluginNotConnected
	default:
		pc.pending[key] = respCh
	}
	pc.pendingMu.Unlock()

	if err := pc.enqueue(ctx, PluginRPCFrame{
		JSONRPC: JSONRPCVersion,
		ID:      idRaw,
		Method:  method,
		Params:  paramsRaw,
	}); err != nil {
		pc.pendingMu.Lock()
		delete(pc.pending, key)
		pc.pendingMu.Unlock()
		return nil, err
	}

	select {
	case resp, ok := <-respCh:
		if !ok {
			return nil, ErrPluginNotConnected
		}
		if resp.Error != nil {
			return nil, resp.Error
		}
		return resp.Result, nil
	case <-pc.doneCh:
		return nil, ErrPluginNotConnected
	case <-ctx.Done():
		pc.pendingMu.Lock()
		delete(pc.pending, key)
		pc.pendingMu.Unlock()
		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return nil, fmt.Errorf("%w: %s", ErrPluginRPCTimeout, method)
		}
		return nil, ctx.Err()
	}
}

// ReverseWSHub manages persistent Mode A Reverse WebSocket connections from out-of-process
// FDBase Channel Plugins (`/api/v1/ext/channels/{slug}/ws`) using standard JSON-RPC 2.0.
type ReverseWSHub struct {
	heartbeatInterval time.Duration
	staleTimeout      time.Duration
	writeTimeout      time.Duration
	rpcTimeout        time.Duration

	mu             sync.RWMutex
	closed         bool
	conns          map[string]*pluginConn
	inboundHandler ChannelInboundHandler
	onRegister     ChannelRegisterObserver
	onDisconnect   ChannelDisconnectObserver
}

// NewReverseWSHub constructs a JSON-RPC 2.0 Reverse WebSocket Hub with production defaults.
func NewReverseWSHub(opts ...HubOption) *ReverseWSHub {
	h := &ReverseWSHub{
		heartbeatInterval: DefaultPluginHeartbeatInterval,
		staleTimeout:      DefaultPluginStaleTimeout,
		writeTimeout:      DefaultPluginWriteTimeout,
		rpcTimeout:        DefaultPluginRPCTimeout,
		conns:             make(map[string]*pluginConn),
	}
	for _, opt := range opts {
		if opt != nil {
			opt(h)
		}
	}
	if h.heartbeatInterval > h.staleTimeout/2 {
		if third := h.staleTimeout / 3; third > 0 {
			h.heartbeatInterval = third
		}
	}
	return h
}

// SetInboundHandler registers or replaces the `channel.inbound` handler.
func (h *ReverseWSHub) SetInboundHandler(fn ChannelInboundHandler) {
	if h == nil {
		return
	}
	h.mu.Lock()
	h.inboundHandler = fn
	h.mu.Unlock()
}

// SetOnPluginRegister registers or replaces the `channel.register` observer.
func (h *ReverseWSHub) SetOnPluginRegister(fn ChannelRegisterObserver) {
	if h == nil {
		return
	}
	h.mu.Lock()
	h.onRegister = fn
	h.mu.Unlock()
}

// SetOnPluginDisconnect registers or replaces the plugin disconnect observer.
func (h *ReverseWSHub) SetOnPluginDisconnect(fn ChannelDisconnectObserver) {
	if h == nil {
		return
	}
	h.mu.Lock()
	h.onDisconnect = fn
	h.mu.Unlock()
}

// AcceptPlugin authenticates an incoming `/api/v1/ext/channels/{slug}/ws` upgrade request,
// runs bidirectional JSON-RPC 2.0 framing and heartbeats, and blocks until disconnected.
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

	now := time.Now().UTC()
	pc := &pluginConn{
		slug:        slug,
		conn:        conn,
		sendCh:      make(chan PluginRPCFrame, defaultOutboundQueueSize),
		doneCh:      make(chan struct{}),
		connectedAt: now,
		info: ConnectedPluginInfo{
			Slug:        slug,
			CardCap:     ResolveCardCapabilityFromTags(nil),
			ConnectedAt: now,
			LastSeenAt:  now,
		},
		pending: make(map[string]chan PluginRPCFrame),
	}
	pc.touch()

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

	var reasonMu sync.Mutex
	disconnectReason := "connection ended"
	setDisconnectReason := func(reason string) {
		reasonMu.Lock()
		disconnectReason = reason
		reasonMu.Unlock()
	}
	getDisconnectReason := func() string {
		reasonMu.Lock()
		defer reasonMu.Unlock()
		return disconnectReason
	}

	defer func() {
		reason := getDisconnectReason()
		removed := false
		h.mu.Lock()
		if cur, ok := h.conns[slug]; ok && cur == pc {
			delete(h.conns, slug)
			removed = true
		}
		onDisconnect := h.onDisconnect
		h.mu.Unlock()
		pc.close(websocket.StatusNormalClosure, reason)
		if removed && onDisconnect != nil {
			onDisconnect(slug, reason)
		}
	}()

	loopCtx, cancel := context.WithCancel(r.Context())
	defer cancel()

	var wg sync.WaitGroup
	wg.Add(2)

	// Writer goroutine.
	go func() {
		defer wg.Done()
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
					cancel()
					return
				}
			}
		}
	}()

	// Liveness ping & stale-timeout goroutine.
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
				if time.Since(pc.lastSeen()) > h.staleTimeout {
					setDisconnectReason("stale timeout exceeded")
					pc.close(websocket.StatusGoingAway, "stale timeout exceeded")
					cancel()
					return
				}
				pingTimeout := h.writeTimeout
				if h.staleTimeout < pingTimeout {
					pingTimeout = h.staleTimeout
				}
				pctx, pcancel := context.WithTimeout(loopCtx, pingTimeout)
				err := conn.Ping(pctx)
				pcancel()
				if err != nil {
					setDisconnectReason("ping failed")
					pc.close(websocket.StatusGoingAway, "ping failed")
					cancel()
					return
				}
				pc.touch()
			}
		}
	}()

	// Reader loop.
	var readErr error
	for {
		msgType, data, err := conn.Read(loopCtx)
		if err != nil {
			readErr = err
			break
		}
		pc.touch()
		if msgType != websocket.MessageText && msgType != websocket.MessageBinary {
			continue
		}
		var frame PluginRPCFrame
		if err := json.Unmarshal(data, &frame); err != nil {
			_ = pc.enqueue(loopCtx, PluginRPCFrame{
				JSONRPC: JSONRPCVersion,
				Error:   &PluginRPCError{Code: rpcCodeParseError, Message: "parse error: " + err.Error()},
			})
			continue
		}
		if frame.JSONRPC != "" && frame.JSONRPC != JSONRPCVersion {
			if hasRPCID(frame.ID) {
				_ = pc.enqueue(loopCtx, PluginRPCFrame{
					JSONRPC: JSONRPCVersion,
					ID:      frame.ID,
					Error:   &PluginRPCError{Code: rpcCodeInvalidRequest, Message: fmt.Sprintf("unsupported jsonrpc version %q", frame.JSONRPC)},
				})
			}
			continue
		}
		h.handleInboundFrame(loopCtx, pc, frame)
	}

	cancel()
	pc.close(websocket.StatusNormalClosure, getDisconnectReason())
	wg.Wait()

	if errors.Is(readErr, context.Canceled) ||
		websocket.CloseStatus(readErr) == websocket.StatusNormalClosure ||
		websocket.CloseStatus(readErr) == websocket.StatusGoingAway {
		return nil
	}
	return readErr
}

func (h *ReverseWSHub) handleInboundFrame(ctx context.Context, pc *pluginConn, frame PluginRPCFrame) {
	hasMethod := strings.TrimSpace(frame.Method) != ""
	hasID := hasRPCID(frame.ID)

	// Response to a control-plane initiated JSON-RPC request (`channel.outbound` / `channel.health`).
	if !hasMethod && hasID {
		key := canonicalPluginRPCID(frame.ID)
		pc.pendingMu.Lock()
		ch, ok := pc.pending[key]
		if ok {
			delete(pc.pending, key)
		}
		pc.pendingMu.Unlock()
		if ok {
			ch <- frame
			close(ch)
		}
		return
	}

	if !hasMethod {
		return
	}

	switch frame.Method {
	case MethodChannelRegister:
		h.handleChannelRegister(ctx, pc, frame.ID, hasID, frame.Params)

	case MethodChannelPing:
		h.handleChannelPing(ctx, pc, frame.ID, hasID, frame.Params)

	case MethodChannelInbound:
		// Dispatch asynchronously so inbound processing (and any follow-up outbound RPC)
		// never blocks the reader loop or deadlocks pending responses.
		go h.handleChannelInbound(ctx, pc, frame.ID, hasID, frame.Params)

	default:
		if hasID {
			_ = pc.enqueue(ctx, PluginRPCFrame{
				JSONRPC: JSONRPCVersion,
				ID:      frame.ID,
				Error:   &PluginRPCError{Code: rpcCodeMethodNotFound, Message: fmt.Sprintf("method not found: %q", frame.Method)},
			})
		}
	}
}

func (h *ReverseWSHub) handleChannelRegister(ctx context.Context, pc *pluginConn, id json.RawMessage, hasID bool, params json.RawMessage) {
	var p ChannelRegisterParams
	if len(params) > 0 && string(params) != "null" {
		if err := json.Unmarshal(params, &p); err != nil {
			if hasID {
				_ = pc.enqueue(ctx, PluginRPCFrame{
					JSONRPC: JSONRPCVersion,
					ID:      id,
					Error:   &PluginRPCError{Code: rpcCodeInvalidParams, Message: "invalid channel.register params: " + err.Error()},
				})
			}
			return
		}
	}

	pc.metaMu.Lock()
	pc.info.Slug = pc.slug
	if v := strings.TrimSpace(p.Version); v != "" {
		pc.info.Version = v
	}
	if len(p.Capabilities) > 0 {
		pc.info.Capabilities = append([]string(nil), p.Capabilities...)
		pc.info.CardCap = ResolveCardCapabilityFromTags(p.Capabilities)
	}
	if len(p.Adapters) > 0 {
		pc.info.Adapters = append([]string(nil), p.Adapters...)
	}
	pc.metaMu.Unlock()

	snap := pc.snapshot()

	h.mu.RLock()
	onRegister := h.onRegister
	h.mu.RUnlock()
	if onRegister != nil {
		func() {
			defer func() { _ = recover() }()
			onRegister(ctx, snap)
		}()
	}

	if hasID {
		resRaw, _ := json.Marshal(ChannelRegisterResult{
			OK:   true,
			Slug: pc.slug,
		})
		_ = pc.enqueue(ctx, PluginRPCFrame{
			JSONRPC: JSONRPCVersion,
			ID:      id,
			Result:  resRaw,
		})
	}
}

func (h *ReverseWSHub) handleChannelPing(ctx context.Context, pc *pluginConn, id json.RawMessage, hasID bool, params json.RawMessage) {
	var p ChannelPingParams
	if len(params) > 0 && string(params) != "null" {
		if err := json.Unmarshal(params, &p); err != nil {
			if hasID {
				_ = pc.enqueue(ctx, PluginRPCFrame{
					JSONRPC: JSONRPCVersion,
					ID:      id,
					Error:   &PluginRPCError{Code: rpcCodeInvalidParams, Message: "invalid channel.ping params: " + err.Error()},
				})
			}
			return
		}
	}
	ts := p.TS
	if ts == 0 {
		ts = time.Now().UTC().UnixMilli()
	}
	pc.touch()
	if hasID {
		resRaw, _ := json.Marshal(ChannelPingResult{
			Pong: true,
			TS:   ts,
		})
		_ = pc.enqueue(ctx, PluginRPCFrame{
			JSONRPC: JSONRPCVersion,
			ID:      id,
			Result:  resRaw,
		})
	}
}

func (h *ReverseWSHub) handleChannelInbound(ctx context.Context, pc *pluginConn, id json.RawMessage, hasID bool, params json.RawMessage) {
	defer func() {
		if r := recover(); r != nil && hasID {
			_ = pc.enqueue(ctx, PluginRPCFrame{
				JSONRPC: JSONRPCVersion,
				ID:      id,
				Error:   &PluginRPCError{Code: rpcCodeInternalError, Message: fmt.Sprintf("inbound handler panic: %v", r)},
			})
		}
	}()

	var p ChannelInboundParams
	if err := json.Unmarshal(params, &p); err != nil {
		if hasID {
			_ = pc.enqueue(ctx, PluginRPCFrame{
				JSONRPC: JSONRPCVersion,
				ID:      id,
				Error:   &PluginRPCError{Code: rpcCodeInvalidParams, Message: "invalid channel.inbound params: " + err.Error()},
			})
		}
		return
	}

	h.mu.RLock()
	handler := h.inboundHandler
	h.mu.RUnlock()

	var (
		res ChannelInboundResult
		err error
	)
	if handler != nil {
		res, err = handler(ctx, pc.slug, p)
	} else {
		res = ChannelInboundResult{OK: true, Status: "accepted"}
	}

	if err != nil {
		if hasID {
			_ = pc.enqueue(ctx, PluginRPCFrame{
				JSONRPC: JSONRPCVersion,
				ID:      id,
				Error:   &PluginRPCError{Code: rpcCodeInternalError, Message: err.Error()},
			})
		}
		return
	}

	afterRespond := res.AfterRespond
	res.AfterRespond = nil
	if hasID {
		resRaw, _ := json.Marshal(res)
		_ = pc.enqueue(ctx, PluginRPCFrame{
			JSONRPC: JSONRPCVersion,
			ID:      id,
			Result:  resRaw,
		})
	}
	if afterRespond != nil {
		go func() {
			defer func() { _ = recover() }()
			afterRespond()
		}()
	}
}

// SendOutbound dispatches a `channel.outbound` JSON-RPC 2.0 request to the connected plugin
// identified by slug and waits for its response (or timeout / disconnect).
func (h *ReverseWSHub) SendOutbound(ctx context.Context, slug string, params ChannelOutboundParams) (ChannelOutboundResult, error) {
	pc, err := h.getLiveConn(slug)
	if err != nil {
		return ChannelOutboundResult{}, err
	}
	if strings.TrimSpace(params.DeliveryID) == "" {
		params.DeliveryID = uuid.NewString()
	}
	if strings.TrimSpace(params.ChannelID) == "" {
		params.ChannelID = strings.TrimSpace(slug)
	}

	callCtx, cancel := h.withRPCTimeout(ctx)
	defer cancel()

	raw, err := pc.callRPC(callCtx, MethodChannelOutbound, params)
	if err != nil {
		return ChannelOutboundResult{}, err
	}

	var res ChannelOutboundResult
	if len(raw) > 0 && string(raw) != "null" {
		if err := json.Unmarshal(raw, &res); err != nil {
			return ChannelOutboundResult{}, fmt.Errorf("bridge: decode channel.outbound result: %w", err)
		}
	}
	if !res.OK {
		msg := strings.TrimSpace(res.Error)
		if msg == "" {
			msg = "plugin returned ok=false"
		}
		return res, fmt.Errorf("bridge: channel.outbound rejected by %q: %s", pc.slug, msg)
	}
	return res, nil
}

// CheckHealth probes a connected channel plugin via `channel.health` JSON-RPC 2.0 request.
func (h *ReverseWSHub) CheckHealth(ctx context.Context, slug string) (ChannelHealthResult, error) {
	pc, err := h.getLiveConn(slug)
	if err != nil {
		return ChannelHealthResult{}, err
	}

	callCtx, cancel := h.withRPCTimeout(ctx)
	defer cancel()

	raw, err := pc.callRPC(callCtx, MethodChannelHealth, map[string]any{})
	if err != nil {
		return ChannelHealthResult{}, err
	}

	var res ChannelHealthResult
	if len(raw) > 0 && string(raw) != "null" {
		if err := json.Unmarshal(raw, &res); err != nil {
			return ChannelHealthResult{}, fmt.Errorf("bridge: decode channel.health result: %w", err)
		}
	}
	return res, nil
}

// CallRPC invokes an arbitrary JSON-RPC 2.0 method on a connected channel plugin and waits for its result.
func (h *ReverseWSHub) CallRPC(ctx context.Context, slug, method string, params any) (json.RawMessage, error) {
	pc, err := h.getLiveConn(slug)
	if err != nil {
		return nil, err
	}
	callCtx, cancel := h.withRPCTimeout(ctx)
	defer cancel()
	return pc.callRPC(callCtx, method, params)
}

// ConnectedSlugs returns a sorted snapshot of all currently connected, non-stale plugin slugs.
func (h *ReverseWSHub) ConnectedSlugs() []string {
	h.mu.RLock()
	conns := make([]*pluginConn, 0, len(h.conns))
	for _, pc := range h.conns {
		conns = append(conns, pc)
	}
	h.mu.RUnlock()

	now := time.Now().UTC()
	out := make([]string, 0, len(conns))
	for _, pc := range conns {
		if now.Sub(pc.lastSeen()) > h.staleTimeout {
			continue
		}
		out = append(out, pc.slug)
	}
	sort.Strings(out)
	return out
}

// IsConnected reports whether a plugin with slug currently has a live Reverse WS session.
func (h *ReverseWSHub) IsConnected(slug string) bool {
	_, err := h.getLiveConn(slug)
	return err == nil
}

// PluginCapability returns the CardCapability derived from the plugin's `channel.register` capabilities.
// When slug resolves through a multi-adapter sidecar (e.g. `channel-all`), it returns the target
// adapter's specific 3-tier capability rather than the union of all adapters.
func (h *ReverseWSHub) PluginCapability(slug string) (CardCapability, bool) {
	pc, err := h.getLiveConn(slug)
	if err != nil {
		return CardCapability{}, false
	}
	snap := pc.snapshot()
	if !strings.EqualFold(snap.Slug, strings.TrimSpace(slug)) && len(snap.Adapters) > 1 {
		if cap, ok := ResolveAdapterCardCapability(slug); ok {
			return cap, true
		}
	}
	return snap.CardCap, true
}

// PluginInfo returns a concurrency-safe snapshot of a connected plugin's registration metadata.
func (h *ReverseWSHub) PluginInfo(slug string) (ConnectedPluginInfo, bool) {
	pc, err := h.getLiveConn(slug)
	if err != nil {
		return ConnectedPluginInfo{}, false
	}
	return pc.snapshot(), true
}

// ListConnectedPlugins returns a deterministic sorted snapshot of all live connected plugins.
func (h *ReverseWSHub) ListConnectedPlugins() []ConnectedPluginInfo {
	h.mu.RLock()
	conns := make([]*pluginConn, 0, len(h.conns))
	for _, pc := range h.conns {
		conns = append(conns, pc)
	}
	h.mu.RUnlock()

	now := time.Now().UTC()
	out := make([]ConnectedPluginInfo, 0, len(conns))
	for _, pc := range conns {
		if now.Sub(pc.lastSeen()) > h.staleTimeout {
			continue
		}
		out = append(out, pc.snapshot())
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Slug < out[j].Slug })
	return out
}

// DisconnectPlugin immediately closes the active Reverse WS session for slug and removes it from the hub.
func (h *ReverseWSHub) DisconnectPlugin(slug string, closeCode int, reason string) bool {
	if h == nil {
		return false
	}
	slug = strings.TrimSpace(slug)
	if slug == "" {
		return false
	}
	code := websocket.StatusCode(closeCode)
	if closeCode <= 0 {
		code = websocket.StatusGoingAway
	}
	if strings.TrimSpace(reason) == "" {
		reason = "plugin disconnected by control plane"
	}

	h.mu.Lock()
	pc, ok := h.conns[slug]
	if ok {
		delete(h.conns, slug)
	}
	h.mu.Unlock()
	if !ok || pc == nil {
		return false
	}
	go pc.close(code, reason)
	return true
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

func (h *ReverseWSHub) getLiveConn(slug string) (*pluginConn, error) {
	if h == nil {
		return nil, ErrHubClosed
	}
	slug = strings.TrimSpace(slug)
	if slug == "" {
		return nil, ErrEmptySlug
	}
	h.mu.RLock()
	if h.closed {
		h.mu.RUnlock()
		return nil, ErrHubClosed
	}
	pc, ok := h.conns[slug]
	if !ok {
		lower := strings.ToLower(slug)
		if lower != slug {
			pc, ok = h.conns[lower]
		}
	}
	var candidates []*pluginConn
	if !ok && len(h.conns) > 0 {
		keys := make([]string, 0, len(h.conns))
		for k := range h.conns {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		candidates = make([]*pluginConn, 0, len(keys))
		for _, k := range keys {
			candidates = append(candidates, h.conns[k])
		}
	}
	h.mu.RUnlock()

	if ok {
		if time.Since(pc.lastSeen()) > h.staleTimeout {
			return nil, fmt.Errorf("%w: %s", ErrPluginStale, slug)
		}
		return pc, nil
	}

	targetKey := NormalizeAdapterRouteKey(slug)
	if targetKey != "" {
		now := time.Now().UTC()
		for _, cand := range candidates {
			if now.Sub(cand.lastSeen()) > h.staleTimeout {
				continue
			}
			snap := cand.snapshot()
			for _, adp := range snap.Adapters {
				if NormalizeAdapterRouteKey(adp) == targetKey {
					return cand, nil
				}
			}
		}
	}

	return nil, fmt.Errorf("%w: %s", ErrPluginNotConnected, slug)
}

func (h *ReverseWSHub) withRPCTimeout(ctx context.Context) (context.Context, context.CancelFunc) {
	if _, hasDeadline := ctx.Deadline(); hasDeadline {
		return ctx, func() {}
	}
	timeout := h.rpcTimeout
	if timeout <= 0 {
		timeout = DefaultPluginRPCTimeout
	}
	return context.WithTimeout(ctx, timeout)
}

func hasRPCID(raw json.RawMessage) bool {
	trimmed := strings.TrimSpace(string(raw))
	return trimmed != "" && trimmed != "null"
}

func canonicalPluginRPCID(raw json.RawMessage) string {
	trimmed := strings.TrimSpace(string(raw))
	var s string
	if json.Unmarshal([]byte(trimmed), &s) == nil {
		return "s:" + s
	}
	var n int64
	if json.Unmarshal([]byte(trimmed), &n) == nil {
		return "n:" + strconv.FormatInt(n, 10)
	}
	return "r:" + trimmed
}

// TestPluginClient is a lightweight JSON-RPC 2.0 Reverse WebSocket client helper for
// integration tests against ReverseWSHub.
type TestPluginClient struct {
	conn *websocket.Conn
}

// DialTestPluginClient dials wsURL (http:// -> ws:// conversion handled automatically) with
// optional HTTP headers (e.g. X-FDBase-Plugin-Token or Authorization: Bearer <token>).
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

// SendRPC marshals and writes a PluginRPCFrame to the hub.
func (c *TestPluginClient) SendRPC(ctx context.Context, frame PluginRPCFrame) error {
	if frame.JSONRPC == "" {
		frame.JSONRPC = JSONRPCVersion
	}
	raw, err := json.Marshal(frame)
	if err != nil {
		return err
	}
	return c.conn.Write(ctx, websocket.MessageText, raw)
}

// SendRequest sends a JSON-RPC 2.0 request frame with the given id, method, and params.
func (c *TestPluginClient) SendRequest(ctx context.Context, id, method string, params any) error {
	if strings.TrimSpace(id) == "" {
		id = uuid.NewString()
	}
	idRaw, _ := json.Marshal(id)
	var paramsRaw json.RawMessage
	if params != nil {
		b, err := json.Marshal(params)
		if err != nil {
			return err
		}
		paramsRaw = b
	} else {
		paramsRaw = json.RawMessage("{}")
	}
	return c.SendRPC(ctx, PluginRPCFrame{
		JSONRPC: JSONRPCVersion,
		ID:      idRaw,
		Method:  method,
		Params:  paramsRaw,
	})
}

// ReadRPC reads and unmarshals the next PluginRPCFrame sent by the hub.
func (c *TestPluginClient) ReadRPC(ctx context.Context) (PluginRPCFrame, error) {
	_, raw, err := c.conn.Read(ctx)
	if err != nil {
		return PluginRPCFrame{}, err
	}
	var frame PluginRPCFrame
	if err := json.Unmarshal(raw, &frame); err != nil {
		return PluginRPCFrame{}, err
	}
	return frame, nil
}

// CallRPC sends a JSON-RPC 2.0 request and reads the immediate next response frame.
func (c *TestPluginClient) CallRPC(ctx context.Context, id, method string, params any) (PluginRPCFrame, error) {
	if err := c.SendRequest(ctx, id, method, params); err != nil {
		return PluginRPCFrame{}, err
	}
	return c.ReadRPC(ctx)
}

// RespondResult writes a JSON-RPC 2.0 result response for id.
func (c *TestPluginClient) RespondResult(ctx context.Context, id json.RawMessage, result any) error {
	raw, err := json.Marshal(result)
	if err != nil {
		return err
	}
	return c.SendRPC(ctx, PluginRPCFrame{
		JSONRPC: JSONRPCVersion,
		ID:      id,
		Result:  raw,
	})
}

// RespondError writes a JSON-RPC 2.0 error response for id.
func (c *TestPluginClient) RespondError(ctx context.Context, id json.RawMessage, code int, message string) error {
	return c.SendRPC(ctx, PluginRPCFrame{
		JSONRPC: JSONRPCVersion,
		ID:      id,
		Error:   &PluginRPCError{Code: code, Message: message},
	})
}

// Close closes the underlying WebSocket connection.
func (c *TestPluginClient) Close() error {
	if c == nil || c.conn == nil {
		return nil
	}
	return c.conn.Close(websocket.StatusNormalClosure, "client closing")
}
