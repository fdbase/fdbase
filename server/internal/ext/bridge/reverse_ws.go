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

	extwire "github.com/realchendahuang/fdbase/server/internal/ext/wire"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

// Unified JSON-RPC 2.0 over Reverse WebSocket channel plugin protocol constants.
// Control-plane endpoint: GET /api/v1/ext/channels/{slug}/ws.
const (
	JSONRPCVersion    = extwire.JSONRPCVersion
	HeaderPluginToken = extwire.HeaderPluginToken

	// Plugin -> Control Plane JSON-RPC 2.0 methods.
	MethodChannelRegister = extwire.MethodChannelRegister
	MethodChannelInbound  = extwire.MethodChannelInbound
	MethodChannelPing     = extwire.MethodChannelPing

	// Control Plane -> Plugin JSON-RPC 2.0 methods.
	MethodChannelOutbound = extwire.MethodChannelOutbound
	MethodChannelHealth   = extwire.MethodChannelHealth

	DefaultPluginHeartbeatInterval = 25 * time.Second
	DefaultPluginStaleTimeout      = 90 * time.Second
	DefaultPluginWriteTimeout      = 5 * time.Second
	DefaultPluginRPCTimeout        = 15 * time.Second

	defaultReadLimitBytes       = 4 << 20 // 4 MiB max WS frame size
	defaultOutboundQueueSize    = 128
	defaultMaxConcurrentInbound = 32

	rpcCodeParseError     = extwire.CodeParseError
	rpcCodeInvalidRequest = extwire.CodeInvalidRequest
	rpcCodeMethodNotFound = extwire.CodeMethodNotFound
	rpcCodeInvalidParams  = extwire.CodeInvalidParams
	rpcCodeInternalError  = extwire.CodeInternalError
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
func ExtractPluginToken(r *http.Request) string {
	return extwire.ExtractPluginToken(r)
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

// ChannelRegisterParams is sent by a plugin to the control plane via `channel.register` or `plugin.register`.
type ChannelRegisterParams struct {
	Slug                string              `json:"slug,omitempty"`
	PluginSlug          string              `json:"plugin_slug,omitempty"`
	Version             string              `json:"version,omitempty"`
	Capabilities        []string            `json:"capabilities,omitempty"`
	Adapters            []string            `json:"adapters,omitempty"`
	AdapterCapabilities map[string][]string `json:"adapter_capabilities,omitempty"`
}

// ChannelRegisterResult is returned by the control plane for `channel.register` / `plugin.register`.
type ChannelRegisterResult struct {
	OK              bool   `json:"ok"`
	Accepted        bool   `json:"accepted,omitempty"`
	Slug            string `json:"slug"`
	PluginSlug      string `json:"plugin_slug,omitempty"`
	ProtocolVersion string `json:"protocol_version,omitempty"`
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

// ResolveCardCapabilityFromTags translates capability tags advertised in registration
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
	cap := CardCapability{MaxCallbackBytes: extsdk.MaxCallbackTokenBytes}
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
		default:
			if d := CardDialect(tag); d != "" {
				if _, registered := defaultCardDialectRegistry.Lookup(d); registered {
					cap.Dialect = d
				}
			}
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

// PluginAuthVerifier authenticates an incoming Reverse WebSocket upgrade request before upgrading.
type PluginAuthVerifier func(ctx context.Context, slug string, r *http.Request) error

// ChannelInboundHandler processes `channel.inbound` JSON-RPC 2.0 requests received from a plugin.
type ChannelInboundHandler func(ctx context.Context, slug string, params ChannelInboundParams) (ChannelInboundResult, error)

// ChannelRegisterObserver is notified synchronously after a plugin completes registration.
type ChannelRegisterObserver func(ctx context.Context, info ConnectedPluginInfo)

// ChannelDisconnectObserver is notified when a plugin connection ends or is evicted as stale.
type ChannelDisconnectObserver func(slug, reason string)

// HubOption configures a ReverseWSHub.
type HubOption func(*ReverseWSHub)

func WithHeartbeatInterval(d time.Duration) HubOption {
	return func(h *ReverseWSHub) {
		if d > 0 {
			h.heartbeatInterval = d
		}
	}
}

func WithStaleTimeout(d time.Duration) HubOption {
	return func(h *ReverseWSHub) {
		if d > 0 {
			h.staleTimeout = d
		}
	}
}

func WithWriteTimeout(d time.Duration) HubOption {
	return func(h *ReverseWSHub) {
		if d > 0 {
			h.writeTimeout = d
		}
	}
}

func WithRPCTimeout(d time.Duration) HubOption {
	return func(h *ReverseWSHub) {
		if d > 0 {
			h.rpcTimeout = d
		}
	}
}

func WithInboundHandler(fn ChannelInboundHandler) HubOption {
	return func(h *ReverseWSHub) { h.inboundHandler = fn }
}

func WithOnPluginRegister(fn ChannelRegisterObserver) HubOption {
	return func(h *ReverseWSHub) { h.onRegister = fn }
}

func WithOnPluginDisconnect(fn ChannelDisconnectObserver) HubOption {
	return func(h *ReverseWSHub) { h.onDisconnect = fn }
}

type pluginConn struct {
	slug string
	sess *wsRPCSession

	inboundSem chan struct{}
	inFlightWG sync.WaitGroup

	metaMu      sync.RWMutex
	info        ConnectedPluginInfo
	adapterCaps map[string]CardCapability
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
	cp.ConnectedAt = pc.sess.connectedAt
	cp.LastSeenAt = pc.sess.lastSeen()
	return cp
}

func (pc *pluginConn) adapterCapability(adapter string) (CardCapability, bool) {
	key := NormalizeAdapterRouteKey(adapter)
	pc.metaMu.RLock()
	cap, ok := pc.adapterCaps[key]
	pc.metaMu.RUnlock()
	return cap, ok
}

func (pc *pluginConn) callRPC(ctx context.Context, method string, params any) (json.RawMessage, error) {
	res, rpcErr, err := pc.sess.callRPC(ctx, method, params, ErrPluginRPCTimeout)
	if err != nil {
		return nil, err
	}
	if rpcErr != nil {
		return nil, &PluginRPCError{Code: rpcErr.Code, Message: rpcErr.Message, Data: rpcErr.Data}
	}
	return res, nil
}

// ReverseWSHub manages persistent Mode A Reverse WebSocket connections from out-of-process
// FDBase Channel Plugins (`/api/v1/ext/channels/{slug}/ws`) supporting both legacy `channel.*`
// and unified `ext/wire v2` (`plugin.register` / `plugin.health`) methods over JSON-RPC 2.0.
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
	wg             sync.WaitGroup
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

func (h *ReverseWSHub) SetInboundHandler(fn ChannelInboundHandler) {
	if h == nil {
		return
	}
	h.mu.Lock()
	h.inboundHandler = fn
	h.mu.Unlock()
}

func (h *ReverseWSHub) SetOnPluginRegister(fn ChannelRegisterObserver) {
	if h == nil {
		return
	}
	h.mu.Lock()
	h.onRegister = fn
	h.mu.Unlock()
}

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

	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
	if err != nil {
		return fmt.Errorf("bridge: websocket accept for %q: %w", slug, err)
	}
	conn.SetReadLimit(defaultReadLimitBytes)

	sess := newWSRPCSession(conn, defaultOutboundQueueSize, ErrPluginNotConnected, ErrOutboundQueueFull)
	pc := &pluginConn{
		slug:       slug,
		sess:       sess,
		inboundSem: make(chan struct{}, defaultMaxConcurrentInbound),
		info: ConnectedPluginInfo{
			Slug:        slug,
			CardCap:     ResolveCardCapabilityFromTags(nil),
			ConnectedAt: sess.connectedAt,
			LastSeenAt:  sess.connectedAt,
		},
		adapterCaps: make(map[string]CardCapability),
	}

	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		sess.close(websocket.StatusGoingAway, "hub closed", nil)
		return ErrHubClosed
	}
	prev := h.conns[slug]
	h.conns[slug] = pc
	h.wg.Add(1)
	h.mu.Unlock()
	defer h.wg.Done()

	if prev != nil {
		prev.sess.close(websocket.StatusGoingAway, "replaced by new plugin connection", nil)
	}

	reason, readErr := sess.serve(r.Context(), h.heartbeatInterval, h.staleTimeout, h.writeTimeout,
		func(ctx context.Context, frame wsRPCFrame) {
			if frame.JSONRPC != "" && frame.JSONRPC != JSONRPCVersion {
				if hasRPCID(frame.ID) {
					_ = sess.enqueue(ctx, wsRPCFrame{
						JSONRPC: JSONRPCVersion,
						ID:      frame.ID,
						Error:   &wsRPCError{Code: rpcCodeInvalidRequest, Message: fmt.Sprintf("unsupported jsonrpc version %q", frame.JSONRPC)},
					})
				}
				return
			}
			h.handleInboundFrame(ctx, pc, frame)
		},
		nil,
	)

	// Drain all bounded in-flight inbound handler goroutines before finishing session teardown.
	pc.inFlightWG.Wait()

	removed := false
	h.mu.Lock()
	if cur, ok := h.conns[slug]; ok && cur == pc {
		delete(h.conns, slug)
		removed = true
	}
	onDisconnect := h.onDisconnect
	h.mu.Unlock()

	if removed && onDisconnect != nil {
		onDisconnect(slug, reason)
	}
	return readErr
}

func (h *ReverseWSHub) handleInboundFrame(ctx context.Context, pc *pluginConn, frame wsRPCFrame) {
	hasMethod := strings.TrimSpace(frame.Method) != ""
	hasID := hasRPCID(frame.ID)

	if !hasMethod && hasID {
		pc.sess.resolvePending(frame)
		return
	}
	if !hasMethod {
		return
	}

	switch frame.Method {
	case MethodChannelRegister, extwire.MethodPluginRegister:
		h.handleChannelRegister(ctx, pc, frame.ID, hasID, frame.Params)
	case MethodChannelPing:
		h.handleChannelPing(ctx, pc, frame.ID, hasID, frame.Params)
	case extwire.MethodPluginHealth:
		pc.sess.touch()
		if hasID {
			resRaw, _ := json.Marshal(extwire.HealthAckResult{OK: true, PluginSlug: pc.slug, ReceivedAt: time.Now().UTC()})
			_ = pc.sess.enqueue(ctx, wsRPCFrame{JSONRPC: JSONRPCVersion, ID: frame.ID, Result: resRaw})
		}
	case MethodChannelInbound:
		select {
		case pc.inboundSem <- struct{}{}:
			pc.inFlightWG.Add(1)
			go func() {
				defer pc.inFlightWG.Done()
				defer func() { <-pc.inboundSem }()
				h.handleChannelInbound(ctx, pc, frame.ID, hasID, frame.Params)
			}()
		default:
			if hasID {
				_ = pc.sess.enqueue(ctx, wsRPCFrame{
					JSONRPC: JSONRPCVersion,
					ID:      frame.ID,
					Error:   &wsRPCError{Code: rpcCodeInternalError, Message: "too many concurrent inbound requests"},
				})
			}
		}
	default:
		if hasID {
			_ = pc.sess.enqueue(ctx, wsRPCFrame{
				JSONRPC: JSONRPCVersion,
				ID:      frame.ID,
				Error:   &wsRPCError{Code: rpcCodeMethodNotFound, Message: fmt.Sprintf("method not found: %q", frame.Method)},
			})
		}
	}
}

func (h *ReverseWSHub) handleChannelRegister(ctx context.Context, pc *pluginConn, id json.RawMessage, hasID bool, params json.RawMessage) {
	var p ChannelRegisterParams
	if len(params) > 0 && string(params) != "null" {
		if err := json.Unmarshal(params, &p); err != nil {
			if hasID {
				_ = pc.sess.enqueue(ctx, wsRPCFrame{
					JSONRPC: JSONRPCVersion,
					ID:      id,
					Error:   &wsRPCError{Code: rpcCodeInvalidParams, Message: "invalid channel.register params: " + err.Error()},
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
	for adp, tags := range p.AdapterCapabilities {
		key := NormalizeAdapterRouteKey(adp)
		if key != "" {
			cap := ResolveCardCapabilityFromTags(tags)
			pc.adapterCaps[key] = cap
		}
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
			OK:              true,
			Accepted:        true,
			Slug:            pc.slug,
			PluginSlug:      pc.slug,
			ProtocolVersion: extwire.WireProtocolVersion,
		})
		_ = pc.sess.enqueue(ctx, wsRPCFrame{JSONRPC: JSONRPCVersion, ID: id, Result: resRaw})
	}
}

func (h *ReverseWSHub) handleChannelPing(ctx context.Context, pc *pluginConn, id json.RawMessage, hasID bool, params json.RawMessage) {
	var p ChannelPingParams
	if len(params) > 0 && string(params) != "null" {
		if err := json.Unmarshal(params, &p); err != nil {
			if hasID {
				_ = pc.sess.enqueue(ctx, wsRPCFrame{
					JSONRPC: JSONRPCVersion,
					ID:      id,
					Error:   &wsRPCError{Code: rpcCodeInvalidParams, Message: "invalid channel.ping params: " + err.Error()},
				})
			}
			return
		}
	}
	ts := p.TS
	if ts == 0 {
		ts = time.Now().UTC().UnixMilli()
	}
	pc.sess.touch()
	if hasID {
		resRaw, _ := json.Marshal(ChannelPingResult{Pong: true, TS: ts})
		_ = pc.sess.enqueue(ctx, wsRPCFrame{JSONRPC: JSONRPCVersion, ID: id, Result: resRaw})
	}
}

func (h *ReverseWSHub) handleChannelInbound(ctx context.Context, pc *pluginConn, id json.RawMessage, hasID bool, params json.RawMessage) {
	defer func() {
		if r := recover(); r != nil && hasID {
			_ = pc.sess.enqueue(ctx, wsRPCFrame{
				JSONRPC: JSONRPCVersion,
				ID:      id,
				Error:   &wsRPCError{Code: rpcCodeInternalError, Message: fmt.Sprintf("inbound handler panic: %v", r)},
			})
		}
	}()

	var p ChannelInboundParams
	if err := json.Unmarshal(params, &p); err != nil {
		if hasID {
			_ = pc.sess.enqueue(ctx, wsRPCFrame{
				JSONRPC: JSONRPCVersion,
				ID:      id,
				Error:   &wsRPCError{Code: rpcCodeInvalidParams, Message: "invalid channel.inbound params: " + err.Error()},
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
			_ = pc.sess.enqueue(ctx, wsRPCFrame{
				JSONRPC: JSONRPCVersion,
				ID:      id,
				Error:   &wsRPCError{Code: rpcCodeInternalError, Message: err.Error()},
			})
		}
		return
	}

	afterRespond := res.AfterRespond
	res.AfterRespond = nil
	if hasID {
		resRaw, _ := json.Marshal(res)
		_ = pc.sess.enqueue(ctx, wsRPCFrame{JSONRPC: JSONRPCVersion, ID: id, Result: resRaw})
	}
	if afterRespond != nil {
		pc.inFlightWG.Add(1)
		go func() {
			defer pc.inFlightWG.Done()
			defer func() { _ = recover() }()
			afterRespond()
		}()
	}
}

// SendOutbound dispatches a `channel.outbound` JSON-RPC 2.0 request to slug and waits for its response.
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

// CheckHealth probes a connected channel plugin via `channel.health`.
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

// CallRPC invokes an arbitrary JSON-RPC 2.0 method on a connected channel plugin.
func (h *ReverseWSHub) CallRPC(ctx context.Context, slug, method string, params any) (json.RawMessage, error) {
	pc, err := h.getLiveConn(slug)
	if err != nil {
		return nil, err
	}
	callCtx, cancel := h.withRPCTimeout(ctx)
	defer cancel()
	return pc.callRPC(callCtx, method, params)
}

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
		if now.Sub(pc.sess.lastSeen()) <= h.staleTimeout {
			out = append(out, pc.slug)
		}
	}
	sort.Strings(out)
	return out
}

func (h *ReverseWSHub) IsConnected(slug string) bool {
	_, err := h.getLiveConn(slug)
	return err == nil
}

// PluginCapability returns the CardCapability derived from the plugin's registration or adapter manifest.
func (h *ReverseWSHub) PluginCapability(slug string) (CardCapability, bool) {
	pc, err := h.getLiveConn(slug)
	if err != nil {
		return CardCapability{}, false
	}
	snap := pc.snapshot()
	if !strings.EqualFold(snap.Slug, strings.TrimSpace(slug)) && len(snap.Adapters) > 1 {
		if cap, ok := pc.adapterCapability(slug); ok {
			return cap, true
		}
		if cap, ok := ResolveAdapterCardCapability(slug); ok {
			return cap, true
		}
	}
	return snap.CardCap, true
}

func (h *ReverseWSHub) PluginInfo(slug string) (ConnectedPluginInfo, bool) {
	pc, err := h.getLiveConn(slug)
	if err != nil {
		return ConnectedPluginInfo{}, false
	}
	return pc.snapshot(), true
}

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
		if now.Sub(pc.sess.lastSeen()) <= h.staleTimeout {
			out = append(out, pc.snapshot())
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Slug < out[j].Slug })
	return out
}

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
	onDisconnect := h.onDisconnect
	h.mu.Unlock()
	if !ok || pc == nil {
		return false
	}
	go pc.sess.close(code, reason, nil)
	if onDisconnect != nil {
		onDisconnect(slug, reason)
	}
	return true
}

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
		pc.sess.close(websocket.StatusGoingAway, "hub shutting down", nil)
	}
	h.wg.Wait()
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
		if lower := strings.ToLower(slug); lower != slug {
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
		if time.Since(pc.sess.lastSeen()) > h.staleTimeout {
			return nil, fmt.Errorf("%w: %s", ErrPluginStale, slug)
		}
		return pc, nil
	}

	if targetKey := NormalizeAdapterRouteKey(slug); targetKey != "" {
		now := time.Now().UTC()
		for _, cand := range candidates {
			if now.Sub(cand.sess.lastSeen()) > h.staleTimeout {
				continue
			}
			for _, adp := range cand.snapshot().Adapters {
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

// TestPluginClient is a lightweight JSON-RPC 2.0 Reverse WebSocket client helper for tests.
type TestPluginClient struct {
	conn *websocket.Conn
}

func DialTestPluginClient(ctx context.Context, wsURL string, headers http.Header) (*TestPluginClient, error) {
	target := strings.TrimSpace(wsURL)
	if strings.HasPrefix(target, "http://") {
		target = "ws://" + strings.TrimPrefix(target, "http://")
	} else if strings.HasPrefix(target, "https://") {
		target = "wss://" + strings.TrimPrefix(target, "https://")
	}
	conn, _, err := websocket.Dial(ctx, target, &websocket.DialOptions{HTTPHeader: headers})
	if err != nil {
		return nil, fmt.Errorf("bridge: dial test plugin client: %w", err)
	}
	conn.SetReadLimit(defaultReadLimitBytes)
	return &TestPluginClient{conn: conn}, nil
}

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

func (c *TestPluginClient) SendRequest(ctx context.Context, id, method string, params any) error {
	if strings.TrimSpace(id) == "" {
		id = uuid.NewString()
	}
	idRaw, _ := json.Marshal(id)
	paramsRaw := json.RawMessage("{}")
	if params != nil {
		b, err := json.Marshal(params)
		if err != nil {
			return err
		}
		paramsRaw = b
	}
	return c.SendRPC(ctx, PluginRPCFrame{JSONRPC: JSONRPCVersion, ID: idRaw, Method: method, Params: paramsRaw})
}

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

func (c *TestPluginClient) CallRPC(ctx context.Context, id, method string, params any) (PluginRPCFrame, error) {
	if err := c.SendRequest(ctx, id, method, params); err != nil {
		return PluginRPCFrame{}, err
	}
	return c.ReadRPC(ctx)
}

func (c *TestPluginClient) RespondResult(ctx context.Context, id json.RawMessage, result any) error {
	raw, err := json.Marshal(result)
	if err != nil {
		return err
	}
	return c.SendRPC(ctx, PluginRPCFrame{JSONRPC: JSONRPCVersion, ID: id, Result: raw})
}

func (c *TestPluginClient) RespondError(ctx context.Context, id json.RawMessage, code int, message string) error {
	return c.SendRPC(ctx, PluginRPCFrame{JSONRPC: JSONRPCVersion, ID: id, Error: &PluginRPCError{Code: code, Message: message}})
}

func (c *TestPluginClient) Close() error {
	if c == nil || c.conn == nil {
		return nil
	}
	return c.conn.Close(websocket.StatusNormalClosure, "client closing")
}
