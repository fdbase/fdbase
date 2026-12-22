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

	"github.com/realchendahuang/fdbase/server/internal/core/conversations"
)

// JSON-RPC 2.0 methods exchanged over `/api/v1/compute-nodes/{slug}/ws`
// matching desktop/src/compute-node.ts ComputeNodeWSClient.
const (
	MethodNodeRegisterCapabilities = "node.register_capabilities"
	MethodRunDispatch              = "run.dispatch"
	MethodRunEvent                 = "run.event"
	MethodRunCancel                = "run.cancel"
	MethodRunPermissionRequest     = "run.permission_request"
	MethodLocalLLMProxy            = "local_llm.proxy"

	// DefaultComputeNodeStaleTimeout enforces >15s disconnect/lid-close draining per INTELLIGENCE_FABRIC.md §3.6.
	DefaultComputeNodeStaleTimeout = 15 * time.Second
	DefaultComputeNodePingInterval = 5 * time.Second
	DefaultComputeNodeWriteTimeout = 5 * time.Second
	defaultComputeNodeReadLimit    = 4 << 20 // 4 MiB max WS frame
	defaultComputeNodeQueueSize    = 128

	// Terminal WebSocket close codes signaling Desktop to stop reconnecting and wipe local credentials.
	StatusCodeAuthRevoked  websocket.StatusCode = 4401
	StatusCodeUserDisabled websocket.StatusCode = 4403
)

var (
	ErrComputeNodeNotConnected = errors.New("bridge: compute node is not connected")
	ErrComputeNodeAuthFailed   = errors.New("bridge: compute node authentication failed")
	ErrComputeNodeQueueFull    = errors.New("bridge: compute node outbound frame queue is full")
	ErrComputeNodeStale        = errors.New("bridge: compute node heartbeat stale")
)

// ComputeNodeAuthVerifier authenticates an inbound Reverse WS upgrade request for a compute node
// (typically verifying `Authorization: Bearer fdbnode_...` against mod-dev-studio).
type ComputeNodeAuthVerifier func(ctx context.Context, slug string, r *http.Request) error

// ComputeNodeAuthWithOwnerVerifier authenticates an inbound Reverse WS upgrade request and returns
// the owning user ID (empty for organization-wide shared nodes) for per-user disconnection cascades.
type ComputeNodeAuthWithOwnerVerifier func(ctx context.Context, slug string, r *http.Request) (ownerUserID string, err error)

// NodeRPCError is a JSON-RPC 2.0 error object.
type NodeRPCError struct {
	Code    int             `json:"code"`
	Message string          `json:"message"`
	Data    json.RawMessage `json:"data,omitempty"`
}

func (e *NodeRPCError) Error() string {
	if e == nil {
		return ""
	}
	return fmt.Sprintf("node rpc error %d: %s", e.Code, e.Message)
}

// NodeRPCFrame is the JSON-RPC 2.0 wire envelope exchanged over `/api/v1/compute-nodes/{slug}/ws`.
type NodeRPCFrame struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method,omitempty"`
	Params  json.RawMessage `json:"params,omitempty"`
	Result  json.RawMessage `json:"result,omitempty"`
	Error   *NodeRPCError   `json:"error,omitempty"`
}

// NodeCapabilitiesPayload matches `node.register_capabilities` params sent by ComputeNodeWSClient.
type NodeCapabilitiesPayload struct {
	Slug              string                               `json:"slug"`
	Name              string                               `json:"name,omitempty"`
	Kind              string                               `json:"kind,omitempty"`
	ProtocolVersion   string                               `json:"protocol_version,omitempty"`
	MaxSlots          int                                  `json:"max_slots,omitempty"`
	ActiveSlots       int                                  `json:"active_slots,omitempty"`
	LocalCapabilities   map[string]bool                      `json:"local_capabilities,omitempty"`
	Capabilities      map[string]any                       `json:"capabilities,omitempty"`
	InstalledAgents   []conversations.RemoteInstalledAgent `json:"installed_agents,omitempty"`
	LocalModels       []conversations.RemoteLocalModel     `json:"local_models,omitempty"`
	AllowedRootsCount int                                  `json:"allowed_roots_count,omitempty"`
}

// LocalLLMProxyRequest is sent to a connected compute node via `local_llm.proxy`
// to reach its loopback Ollama / LM Studio / MLX / vLLM inference engine.
type LocalLLMProxyRequest struct {
	RequestID string `json:"request_id,omitempty"`
	Engine    string `json:"engine"`
	Method    string `json:"method"`
	Path      string `json:"path"`
	Body      any    `json:"body,omitempty"`
	TimeoutMs int64  `json:"timeout_ms,omitempty"`
}

// LocalLLMProxyResponse is the result returned by a compute node for `local_llm.proxy`.
type LocalLLMProxyResponse struct {
	Status      int             `json:"status"`
	ContentType string          `json:"content_type"`
	Body        json.RawMessage `json:"body"`
}

// ComputeNodeHubOption configures a ComputeNodeWSHub.
type ComputeNodeHubOption func(*ComputeNodeWSHub)

// WithComputeNodeStaleTimeout overrides the >15s stale disconnect drain threshold.
func WithComputeNodeStaleTimeout(d time.Duration) ComputeNodeHubOption {
	return func(h *ComputeNodeWSHub) {
		if d > 0 {
			h.staleTimeout = d
		}
	}
}

// WithComputeNodePingInterval overrides the WebSocket ping interval (default 5s).
func WithComputeNodePingInterval(d time.Duration) ComputeNodeHubOption {
	return func(h *ComputeNodeWSHub) {
		if d > 0 {
			h.pingInterval = d
		}
	}
}

// WithComputeNodeWriteTimeout overrides the per-frame write timeout (default 5s).
func WithComputeNodeWriteTimeout(d time.Duration) ComputeNodeHubOption {
	return func(h *ComputeNodeWSHub) {
		if d > 0 {
			h.writeTimeout = d
		}
	}
}

// WithComputeNodeHITLTimeout overrides the hard ceiling for `run.permission_request` approval callbacks.
func WithComputeNodeHITLTimeout(d time.Duration) ComputeNodeHubOption {
	return func(h *ComputeNodeWSHub) {
		if d > 0 && d <= conversations.DefaultACPHITLTimeout {
			h.hitlTimeout = d
		}
	}
}

// WithOnNodeCapabilities registers an observer invoked when a compute node reports capabilities.
func WithOnNodeCapabilities(fn func(ctx context.Context, node conversations.OnlineComputeNode)) ComputeNodeHubOption {
	return func(h *ComputeNodeWSHub) {
		h.onCapabilities = fn
	}
}

// WithOnNodeOffline registers an observer invoked when a compute node disconnects or goes stale.
func WithOnNodeOffline(fn func(slug, reason string)) ComputeNodeHubOption {
	return func(h *ComputeNodeWSHub) {
		h.onOffline = fn
	}
}

// ExternalRunEvent represents a live `run.event` frame received from a compute node for a run
// not dispatched by the server (e.g. an `electron_local` direct run), forwarded in-memory to
// online SSE subscribers without writing to PostgreSQL.
type ExternalRunEvent struct {
	NodeSlug       string
	RunID          string
	ConversationID string
	Seq            int64
	Kind           string
	Event          conversations.RunEvent
	Payload        json.RawMessage
}

// WithOnExternalRunEvent registers an optional in-memory observer invoked when `run.event`
// arrives for a run not tracked in server-dispatched nc.runs (e.g. electron_local runs).
func WithOnExternalRunEvent(fn func(ev ExternalRunEvent)) ComputeNodeHubOption {
	return func(h *ComputeNodeWSHub) {
		h.onExternalRunEvent = fn
	}
}

type nodeRunSession struct {
	runID   string
	emit    func(conversations.RunEvent)
	approve conversations.HITLApprovalFunc

	mu      sync.Mutex
	content strings.Builder
	done    bool
	doneCh  chan struct{}
	result  conversations.RunResult
	err     error
}

func (rs *nodeRunSession) finish(res conversations.RunResult, err error) {
	rs.mu.Lock()
	if rs.done {
		rs.mu.Unlock()
		return
	}
	rs.done = true
	if res.ContentMD == "" {
		res.ContentMD = rs.content.String()
	}
	rs.result = res
	rs.err = err
	close(rs.doneCh)
	rs.mu.Unlock()
}

type computeNodeConn struct {
	slug        string
	ownerUserID string
	conn        *websocket.Conn
	sendCh      chan NodeRPCFrame
	doneCh      chan struct{}
	closeOnce   sync.Once
	connectedAt time.Time
	lastSeenNS  atomic.Int64
	reqSeq      atomic.Int64

	metaMu sync.RWMutex
	info   conversations.OnlineComputeNode

	pendingMu sync.Mutex
	pending   map[string]chan NodeRPCFrame

	runsMu sync.Mutex
	runs   map[string]*nodeRunSession
}

func (nc *computeNodeConn) touch() {
	nc.lastSeenNS.Store(time.Now().UTC().UnixNano())
}

func (nc *computeNodeConn) lastSeen() time.Time {
	return time.Unix(0, nc.lastSeenNS.Load()).UTC()
}

func (nc *computeNodeConn) snapshot() conversations.OnlineComputeNode {
	nc.metaMu.RLock()
	cp := nc.info
	if len(nc.info.InstalledAgents) > 0 {
		cp.InstalledAgents = append([]conversations.RemoteInstalledAgent(nil), nc.info.InstalledAgents...)
	}
	if len(nc.info.LocalModels) > 0 {
		cp.LocalModels = append([]conversations.RemoteLocalModel(nil), nc.info.LocalModels...)
	}
	if len(nc.info.Capabilities) > 0 {
		m := make(map[string]any, len(nc.info.Capabilities))
		for k, v := range nc.info.Capabilities {
			m[k] = v
		}
		cp.Capabilities = m
	}
	nc.metaMu.RUnlock()
	cp.ConnectedAt = nc.connectedAt
	cp.LastSeenAt = nc.lastSeen()
	return cp
}

func (nc *computeNodeConn) close(code websocket.StatusCode, reason string) {
	nc.closeOnce.Do(func() {
		close(nc.doneCh)
		_ = nc.conn.Close(code, reason)

		nc.pendingMu.Lock()
		for k, ch := range nc.pending {
			close(ch)
			delete(nc.pending, k)
		}
		nc.pendingMu.Unlock()

		nc.runsMu.Lock()
		for id, rs := range nc.runs {
			rs.finish(conversations.RunResult{}, fmt.Errorf("%w: %s", ErrComputeNodeNotConnected, reason))
			delete(nc.runs, id)
		}
		nc.runsMu.Unlock()
	})
}

func (nc *computeNodeConn) enqueue(ctx context.Context, frame NodeRPCFrame) error {
	select {
	case <-nc.doneCh:
		return ErrComputeNodeNotConnected
	default:
	}
	select {
	case nc.sendCh <- frame:
		return nil
	case <-nc.doneCh:
		return ErrComputeNodeNotConnected
	case <-ctx.Done():
		return ctx.Err()
	default:
		return ErrComputeNodeQueueFull
	}
}

func (nc *computeNodeConn) callRPC(ctx context.Context, method string, params any) (json.RawMessage, error) {
	idStr := fmt.Sprintf("srv-%d-%s", nc.reqSeq.Add(1), uuid.NewString()[:8])
	idRaw, _ := json.Marshal(idStr)
	key := "s:" + idStr

	paramsRaw, err := json.Marshal(params)
	if err != nil {
		return nil, err
	}

	respCh := make(chan NodeRPCFrame, 1)
	nc.pendingMu.Lock()
	select {
	case <-nc.doneCh:
		nc.pendingMu.Unlock()
		return nil, ErrComputeNodeNotConnected
	default:
		nc.pending[key] = respCh
	}
	nc.pendingMu.Unlock()

	if err := nc.enqueue(ctx, NodeRPCFrame{
		JSONRPC: "2.0",
		ID:      idRaw,
		Method:  method,
		Params:  paramsRaw,
	}); err != nil {
		nc.pendingMu.Lock()
		delete(nc.pending, key)
		nc.pendingMu.Unlock()
		return nil, err
	}

	select {
	case resp, ok := <-respCh:
		if !ok {
			return nil, ErrComputeNodeNotConnected
		}
		if resp.Error != nil {
			return nil, resp.Error
		}
		return resp.Result, nil
	case <-nc.doneCh:
		return nil, ErrComputeNodeNotConnected
	case <-ctx.Done():
		nc.pendingMu.Lock()
		delete(nc.pending, key)
		nc.pendingMu.Unlock()
		return nil, ctx.Err()
	}
}

// ComputeNodeWSHub manages persistent Reverse WebSocket tunnels from distributed
// compute nodes (`/api/v1/compute-nodes/{slug}/ws`), implementing conversations.NodeDispatchBridge
// with >15s stale draining, bidirectional HITL approval callbacks, and local LLM tunneling.
type ComputeNodeWSHub struct {
	staleTimeout time.Duration
	pingInterval time.Duration
	writeTimeout time.Duration
	hitlTimeout  time.Duration

	onCapabilities     func(ctx context.Context, node conversations.OnlineComputeNode)
	onOffline          func(slug, reason string)
	onExternalRunEvent func(ev ExternalRunEvent)

	mu     sync.RWMutex
	closed bool
	conns  map[string]*computeNodeConn
}

// Compile-time check proving *ComputeNodeWSHub implements conversations.NodeDispatchBridge.
var _ conversations.NodeDispatchBridge = (*ComputeNodeWSHub)(nil)

// NewComputeNodeWSHub constructs a ComputeNodeWSHub with safe production defaults.
func NewComputeNodeWSHub(opts ...ComputeNodeHubOption) *ComputeNodeWSHub {
	h := &ComputeNodeWSHub{
		staleTimeout: DefaultComputeNodeStaleTimeout,
		pingInterval: DefaultComputeNodePingInterval,
		writeTimeout: DefaultComputeNodeWriteTimeout,
		hitlTimeout:  conversations.DefaultACPHITLTimeout,
		conns:        make(map[string]*computeNodeConn),
	}
	for _, opt := range opts {
		if opt != nil {
			opt(h)
		}
	}
	if h.pingInterval > h.staleTimeout/2 {
		if half := h.staleTimeout / 3; half > 0 {
			h.pingInterval = half
		}
	}
	return h
}

// SetOnExternalRunEvent attaches or replaces the external run event observer after construction.
func (h *ComputeNodeWSHub) SetOnExternalRunEvent(fn func(ev ExternalRunEvent)) {
	if h == nil {
		return
	}
	h.mu.Lock()
	h.onExternalRunEvent = fn
	h.mu.Unlock()
}

// AcceptNode authenticates and upgrades an incoming `/api/v1/compute-nodes/{slug}/ws` connection,
// running bidirectional JSON-RPC 2.0 framing and >15s liveness enforcement until closed.
func (h *ComputeNodeWSHub) AcceptNode(w http.ResponseWriter, r *http.Request, slug string, authVerifier ComputeNodeAuthVerifier) error {
	var withOwner ComputeNodeAuthWithOwnerVerifier
	if authVerifier != nil {
		withOwner = func(ctx context.Context, s string, req *http.Request) (string, error) {
			return "", authVerifier(ctx, s, req)
		}
	}
	return h.AcceptNodeWithOwner(w, r, slug, withOwner)
}

// AcceptNodeWithOwner authenticates an incoming Reverse WS connection, binds its ownerUserID
// for instant DisconnectUser cascades, and runs bidirectional JSON-RPC 2.0 framing until closed.
func (h *ComputeNodeWSHub) AcceptNodeWithOwner(w http.ResponseWriter, r *http.Request, slug string, authVerifier ComputeNodeAuthWithOwnerVerifier) error {
	slug = strings.TrimSpace(slug)
	if slug == "" {
		http.Error(w, "compute node slug is required", http.StatusBadRequest)
		return ErrEmptySlug
	}

	h.mu.RLock()
	closed := h.closed
	h.mu.RUnlock()
	if closed {
		http.Error(w, "compute node hub closed", http.StatusServiceUnavailable)
		return ErrHubClosed
	}

	var ownerUserID string
	if authVerifier != nil {
		var err error
		ownerUserID, err = authVerifier(r.Context(), slug, r)
		if err != nil {
			http.Error(w, "unauthorized compute node", http.StatusUnauthorized)
			return fmt.Errorf("%w: %v", ErrComputeNodeAuthFailed, err)
		}
	}

	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{
		InsecureSkipVerify: true,
	})
	if err != nil {
		return fmt.Errorf("bridge: compute node ws accept for %q: %w", slug, err)
	}
	conn.SetReadLimit(defaultComputeNodeReadLimit)

	now := time.Now().UTC()
	nc := &computeNodeConn{
		slug:        slug,
		ownerUserID: strings.TrimSpace(ownerUserID),
		conn:        conn,
		sendCh:      make(chan NodeRPCFrame, defaultComputeNodeQueueSize),
		doneCh:      make(chan struct{}),
		connectedAt: now,
		info: conversations.OnlineComputeNode{
			Slug:        slug,
			Name:        slug,
			ConnectedAt: now,
			LastSeenAt:  now,
		},
		pending: make(map[string]chan NodeRPCFrame),
		runs:    make(map[string]*nodeRunSession),
	}
	nc.touch()

	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		nc.close(websocket.StatusGoingAway, "hub closed")
		return ErrHubClosed
	}
	prev := h.conns[slug]
	h.conns[slug] = nc
	h.mu.Unlock()

	if prev != nil {
		prev.close(websocket.StatusGoingAway, "replaced by new compute node connection")
	}

	disconnectReason := "connection ended"
	defer func() {
		removed := false
		h.mu.Lock()
		if cur, ok := h.conns[slug]; ok && cur == nc {
			delete(h.conns, slug)
			removed = true
		}
		h.mu.Unlock()
		nc.close(websocket.StatusNormalClosure, disconnectReason)
		if removed && h.onOffline != nil {
			h.onOffline(slug, disconnectReason)
		}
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
			case <-nc.doneCh:
				return
			case frame := <-nc.sendCh:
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

	// Liveness & >15s stale drain goroutine.
	go func() {
		defer wg.Done()
		ticker := time.NewTicker(h.pingInterval)
		defer ticker.Stop()
		for {
			select {
			case <-loopCtx.Done():
				return
			case <-nc.doneCh:
				return
			case <-ticker.C:
				if time.Since(nc.lastSeen()) > h.staleTimeout {
					disconnectReason = "stale timeout exceeded"
					nc.close(websocket.StatusGoingAway, disconnectReason)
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
					disconnectReason = "ping failed"
					nc.close(websocket.StatusGoingAway, disconnectReason)
					cancel()
					return
				}
				nc.touch()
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
		nc.touch()
		if msgType != websocket.MessageText && msgType != websocket.MessageBinary {
			continue
		}
		var frame NodeRPCFrame
		if err := json.Unmarshal(data, &frame); err != nil {
			_ = nc.enqueue(loopCtx, NodeRPCFrame{
				JSONRPC: "2.0",
				Error:   &NodeRPCError{Code: -32700, Message: "parse error: " + err.Error()},
			})
			continue
		}
		h.handleInboundFrame(loopCtx, nc, frame)
	}

	cancel()
	nc.close(websocket.StatusNormalClosure, disconnectReason)
	wg.Wait()

	if errors.Is(readErr, context.Canceled) ||
		websocket.CloseStatus(readErr) == websocket.StatusNormalClosure ||
		websocket.CloseStatus(readErr) == websocket.StatusGoingAway {
		return nil
	}
	return readErr
}

func (h *ComputeNodeWSHub) handleInboundFrame(ctx context.Context, nc *computeNodeConn, frame NodeRPCFrame) {
	hasMethod := strings.TrimSpace(frame.Method) != ""
	hasID := len(frame.ID) > 0 && strings.TrimSpace(string(frame.ID)) != "null"

	// Response to a server-initiated JSON-RPC request (run.dispatch, run.cancel, local_llm.proxy).
	if !hasMethod && hasID {
		key := canonicalNodeRPCID(frame.ID)
		nc.pendingMu.Lock()
		ch, ok := nc.pending[key]
		if ok {
			delete(nc.pending, key)
		}
		nc.pendingMu.Unlock()
		if ok {
			ch <- frame
			close(ch)
		}
		return
	}

	switch frame.Method {
	case MethodNodeRegisterCapabilities:
		var payload NodeCapabilitiesPayload
		if err := json.Unmarshal(frame.Params, &payload); err != nil {
			if hasID {
				_ = nc.enqueue(ctx, NodeRPCFrame{
					JSONRPC: "2.0",
					ID:      frame.ID,
					Error:   &NodeRPCError{Code: -32602, Message: "invalid capabilities payload"},
				})
			}
			return
		}
		nc.metaMu.Lock()
		nc.info.Slug = nc.slug
		if strings.TrimSpace(payload.Name) != "" {
			nc.info.Name = strings.TrimSpace(payload.Name)
		}
		if strings.TrimSpace(payload.Kind) != "" {
			nc.info.Kind = strings.TrimSpace(payload.Kind)
		}
		if payload.MaxSlots > 0 {
			nc.info.MaxSlots = payload.MaxSlots
		}
		nc.info.ActiveSlots = payload.ActiveSlots
		if payload.Capabilities != nil {
			nc.info.Capabilities = payload.Capabilities
		}
		nc.info.InstalledAgents = append([]conversations.RemoteInstalledAgent(nil), payload.InstalledAgents...)
		nc.info.LocalModels = append([]conversations.RemoteLocalModel(nil), payload.LocalModels...)
		nc.metaMu.Unlock()

		snap := nc.snapshot()
		if hasID {
			resRaw, _ := json.Marshal(map[string]any{
				"ok":   true,
				"slug": nc.slug,
			})
			_ = nc.enqueue(ctx, NodeRPCFrame{
				JSONRPC: "2.0",
				ID:      frame.ID,
				Result:  resRaw,
			})
		}
		if h.onCapabilities != nil {
			go func() {
				defer func() { _ = recover() }()
				h.onCapabilities(ctx, snap)
			}()
		}

	case MethodRunEvent:
		h.handleRunEvent(nc, frame.Params)

	case MethodRunPermissionRequest:
		if hasID {
			go h.handleRunPermissionRequest(ctx, nc, frame.ID, frame.Params)
		}

	default:
		if hasID {
			_ = nc.enqueue(ctx, NodeRPCFrame{
				JSONRPC: "2.0",
				ID:      frame.ID,
				Error:   &NodeRPCError{Code: -32601, Message: fmt.Sprintf("unknown method %q", frame.Method)},
			})
		}
	}
}

func (h *ComputeNodeWSHub) handleRunEvent(nc *computeNodeConn, params json.RawMessage) {
	var ev struct {
		RunID          string          `json:"run_id"`
		ConversationID string          `json:"conversation_id,omitempty"`
		Seq            int64           `json:"seq"`
		Kind           string          `json:"kind"`
		Payload        json.RawMessage `json:"payload"`
	}
	if err := json.Unmarshal(params, &ev); err != nil || strings.TrimSpace(ev.RunID) == "" {
		return
	}

	kind := strings.ToLower(strings.TrimSpace(ev.Kind))
	var payloadMap map[string]any
	_ = json.Unmarshal(ev.Payload, &payloadMap)

	extractText := func() string {
		if payloadMap != nil {
			for _, k := range []string{"delta", "text", "content_md", "message"} {
				if s, ok := payloadMap[k].(string); ok && s != "" {
					return s
				}
			}
		}
		var plain string
		if json.Unmarshal(ev.Payload, &plain) == nil {
			return plain
		}
		return ""
	}

	nc.runsMu.Lock()
	rs, ok := nc.runs[ev.RunID]
	nc.runsMu.Unlock()
	if !ok {
		h.mu.RLock()
		obs := h.onExternalRunEvent
		h.mu.RUnlock()
		if obs == nil {
			return
		}
		convID := firstNonEmptyBridge(strings.TrimSpace(ev.ConversationID), mapStr(payloadMap, "conversation_id"))
		obs(ExternalRunEvent{
			NodeSlug:       nc.slug,
			RunID:          strings.TrimSpace(ev.RunID),
			ConversationID: convID,
			Seq:            ev.Seq,
			Kind:           kind,
			Event:          buildBridgeRunEvent(kind, extractText(), payloadMap, ev.Payload),
			Payload:        ev.Payload,
		})
		return
	}

	switch kind {
	case "text_delta", "agent_message_chunk":
		delta := extractText()
		if delta != "" {
			rs.mu.Lock()
			rs.content.WriteString(delta)
			rs.mu.Unlock()
			if rs.emit != nil {
				rs.emit(conversations.RunEvent{Type: conversations.RunEventTextDelta, Delta: delta, Payload: ev.Payload})
			}
		}

	case "thinking_delta", "agent_thought_chunk":
		if rs.emit != nil {
			rs.emit(conversations.RunEvent{Type: conversations.RunEventThinkingDelta, Delta: extractText(), Payload: ev.Payload})
		}

	case "tool_start", "tool_call":
		if rs.emit != nil {
			rs.emit(conversations.RunEvent{
				Type:       conversations.RunEventToolStart,
				ToolCallID: mapStr(payloadMap, "tool_call_id", "toolCallId"),
				ToolName:   mapStr(payloadMap, "tool_name", "toolName", "name", "title"),
				Payload:    ev.Payload,
			})
		}

	case "tool_update", "tool_call_update":
		if rs.emit != nil {
			rs.emit(conversations.RunEvent{
				Type:       conversations.RunEventToolUpdate,
				ToolCallID: mapStr(payloadMap, "tool_call_id", "toolCallId"),
				ToolName:   mapStr(payloadMap, "tool_name", "toolName", "name", "title"),
				Payload:    ev.Payload,
			})
		}

	case "tool_end", "tool_result":
		if rs.emit != nil {
			rs.emit(conversations.RunEvent{
				Type:       conversations.RunEventToolEnd,
				ToolCallID: mapStr(payloadMap, "tool_call_id", "toolCallId"),
				ToolName:   mapStr(payloadMap, "tool_name", "toolName", "name", "title"),
				Payload:    ev.Payload,
			})
		}

	case "completed", "done":
		content := extractText()
		rs.finish(conversations.RunResult{ContentMD: content}, nil)

	case "failed", "error":
		msg := mapStr(payloadMap, "error", "message")
		if msg == "" {
			msg = "remote compute node run failed"
		}
		rs.finish(conversations.RunResult{}, errors.New(msg))

	default:
		if rs.emit != nil {
			rs.emit(conversations.RunEvent{Type: conversations.RunEventStatus, Payload: ev.Payload})
		}
	}
}

func buildBridgeRunEvent(kind, text string, payloadMap map[string]any, rawPayload json.RawMessage) conversations.RunEvent {
	switch kind {
	case "text_delta", "agent_message_chunk":
		return conversations.RunEvent{Type: conversations.RunEventTextDelta, Delta: text, Payload: rawPayload}
	case "thinking_delta", "agent_thought_chunk":
		return conversations.RunEvent{Type: conversations.RunEventThinkingDelta, Delta: text, Payload: rawPayload}
	case "tool_start", "tool_call":
		return conversations.RunEvent{
			Type:       conversations.RunEventToolStart,
			ToolCallID: mapStr(payloadMap, "tool_call_id", "toolCallId"),
			ToolName:   mapStr(payloadMap, "tool_name", "toolName", "name", "title"),
			Payload:    rawPayload,
		}
	case "tool_update", "tool_call_update":
		return conversations.RunEvent{
			Type:       conversations.RunEventToolUpdate,
			ToolCallID: mapStr(payloadMap, "tool_call_id", "toolCallId"),
			ToolName:   mapStr(payloadMap, "tool_name", "toolName", "name", "title"),
			Payload:    rawPayload,
		}
	case "tool_end", "tool_result":
		return conversations.RunEvent{
			Type:       conversations.RunEventToolEnd,
			ToolCallID: mapStr(payloadMap, "tool_call_id", "toolCallId"),
			ToolName:   mapStr(payloadMap, "tool_name", "toolName", "name", "title"),
			Payload:    rawPayload,
		}
	default:
		return conversations.RunEvent{Type: conversations.RunEventStatus, Delta: text, Payload: rawPayload}
	}
}

func (h *ComputeNodeWSHub) handleRunPermissionRequest(ctx context.Context, nc *computeNodeConn, id json.RawMessage, params json.RawMessage) {
	var req struct {
		RunID          string          `json:"run_id"`
		ConversationID string          `json:"conversation_id"`
		SpaceID        string          `json:"space_id"`
		ToolName       string          `json:"tool_name"`
		Summary        string          `json:"summary"`
		Payload        json.RawMessage `json:"payload"`
	}
	_ = json.Unmarshal(params, &req)

	nc.runsMu.Lock()
	rs := nc.runs[strings.TrimSpace(req.RunID)]
	nc.runsMu.Unlock()

	var approve conversations.HITLApprovalFunc
	if rs != nil {
		approve = rs.approve
	}

	reply := func(dec conversations.HITLPermissionDecision, err error) {
		approved := err == nil && dec.Approved
		note := dec.Note
		if !approved && note == "" {
			if err != nil {
				note = err.Error()
			} else {
				note = "denied"
			}
		}
		resRaw, _ := json.Marshal(map[string]any{
			"approval_id": dec.ApprovalID,
			"approved":    approved,
			"note":        note,
		})
		_ = nc.enqueue(ctx, NodeRPCFrame{
			JSONRPC: "2.0",
			ID:      id,
			Result:  resRaw,
		})
	}

	if approve == nil {
		reply(conversations.HITLPermissionDecision{Approved: false, Note: "no HITL approval handler registered"}, nil)
		return
	}

	hctx, cancel := context.WithTimeout(ctx, h.hitlTimeout)
	defer cancel()

	hitlReq := conversations.HITLPermissionRequest{
		RunID:          req.RunID,
		ConversationID: req.ConversationID,
		SpaceID:        req.SpaceID,
		ToolName:       req.ToolName,
		Summary:        req.Summary,
		Payload:        req.Payload,
	}
	decCh := make(chan struct {
		dec conversations.HITLPermissionDecision
		err error
	}, 1)
	go func() {
		dec, err := approve(hctx, hitlReq)
		decCh <- struct {
			dec conversations.HITLPermissionDecision
			err error
		}{dec: dec, err: err}
	}()

	select {
	case out := <-decCh:
		reply(out.dec, out.err)
	case <-hctx.Done():
		reply(conversations.HITLPermissionDecision{Approved: false, Note: "denied (timeout)"}, conversations.ErrHITLTimeout)
	}
}

// DispatchRun sends a `run.dispatch` JSON-RPC 2.0 frame to the target online compute node,
// streams inbound `run.event` frames via emit, handles `run.permission_request` via approve,
// and waits for completion or context cancellation.
func (h *ComputeNodeWSHub) DispatchRun(
	ctx context.Context,
	req conversations.RemoteDispatchRequest,
	emit func(conversations.RunEvent),
	approve conversations.HITLApprovalFunc,
) (conversations.RunResult, error) {
	nc, err := h.getLiveConn(req.NodeSlug)
	if err != nil {
		return conversations.RunResult{}, err
	}
	runID := strings.TrimSpace(req.RunID)
	if runID == "" {
		runID = uuid.NewString()
	}

	rs := &nodeRunSession{
		runID:   runID,
		emit:    emit,
		approve: approve,
		doneCh:  make(chan struct{}),
	}
	nc.runsMu.Lock()
	nc.runs[runID] = rs
	nc.runsMu.Unlock()
	defer func() {
		nc.runsMu.Lock()
		delete(nc.runs, runID)
		nc.runsMu.Unlock()
	}()

	params := map[string]any{
		"run_id": runID,
		"engine": req.Engine,
		"args":   nonNilStrings(req.Args),
		"cwd":    req.WorkDir,
	}
	if req.Prompt != "" {
		params["prompt"] = req.Prompt
	}
	if len(req.Env) > 0 {
		params["env"] = req.Env
	}
	if req.Timeout > 0 {
		params["timeout_ms"] = req.Timeout.Milliseconds()
	}

	rawResult, err := nc.callRPC(ctx, MethodRunDispatch, params)
	if err != nil {
		if ctx.Err() != nil {
			cancelCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			_ = h.CancelRun(cancelCtx, nc.slug, runID, "context canceled")
			cancel()
			return conversations.RunResult{}, ctx.Err()
		}
		return conversations.RunResult{}, err
	}

	// Inspect dispatch result: if the node returned status="dispatched", wait for terminal run.event;
	// if it already returned synchronous output, finalize immediately.
	var ack struct {
		Status    string `json:"status"`
		ContentMD string `json:"content_md"`
		Text      string `json:"text"`
	}
	_ = json.Unmarshal(rawResult, &ack)
	if !strings.EqualFold(strings.TrimSpace(ack.Status), "dispatched") {
		rs.finish(conversations.RunResult{
			ContentMD: firstNonEmptyBridge(ack.ContentMD, ack.Text),
		}, nil)
	}

	select {
	case <-rs.doneCh:
		rs.mu.Lock()
		res, rErr := rs.result, rs.err
		rs.mu.Unlock()
		return res, rErr
	case <-nc.doneCh:
		return conversations.RunResult{}, ErrComputeNodeNotConnected
	case <-ctx.Done():
		cancelCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		_ = h.CancelRun(cancelCtx, nc.slug, runID, "context canceled")
		cancel()
		return conversations.RunResult{}, ctx.Err()
	}
}

// CancelRun sends a `run.cancel` JSON-RPC 2.0 frame to nodeSlug for runID.
func (h *ComputeNodeWSHub) CancelRun(ctx context.Context, nodeSlug, runID, reason string) error {
	nc, err := h.getLiveConn(nodeSlug)
	if err != nil {
		return err
	}
	params := map[string]any{
		"run_id": strings.TrimSpace(runID),
	}
	if strings.TrimSpace(reason) != "" {
		params["reason"] = strings.TrimSpace(reason)
	}
	_, err = nc.callRPC(ctx, MethodRunCancel, params)
	return err
}

// ProxyLocalLLM tunnels an inference HTTP request through `local_llm.proxy` to a connected node's
// loopback local model server (Ollama / LM Studio / MLX / vLLM).
func (h *ComputeNodeWSHub) ProxyLocalLLM(ctx context.Context, nodeSlug string, req LocalLLMProxyRequest) (LocalLLMProxyResponse, error) {
	nc, err := h.getLiveConn(nodeSlug)
	if err != nil {
		return LocalLLMProxyResponse{}, err
	}
	if strings.TrimSpace(req.RequestID) == "" {
		req.RequestID = uuid.NewString()
	}
	raw, err := nc.callRPC(ctx, MethodLocalLLMProxy, req)
	if err != nil {
		return LocalLLMProxyResponse{}, err
	}
	var resp LocalLLMProxyResponse
	if err := json.Unmarshal(raw, &resp); err != nil {
		return LocalLLMProxyResponse{}, fmt.Errorf("bridge: decode local_llm.proxy response: %w", err)
	}
	return resp, nil
}

// IsNodeOnline reports whether slug has a live, non-stale Reverse WS connection.
func (h *ComputeNodeWSHub) IsNodeOnline(slug string) bool {
	_, err := h.getLiveConn(slug)
	return err == nil
}

// GetOnlineNode returns a snapshot of a connected compute node by slug.
func (h *ComputeNodeWSHub) GetOnlineNode(slug string) (conversations.OnlineComputeNode, bool) {
	nc, err := h.getLiveConn(slug)
	if err != nil {
		return conversations.OnlineComputeNode{}, false
	}
	return nc.snapshot(), true
}

// ListOnlineNodes returns a deterministic sorted snapshot of all live, non-stale compute nodes.
func (h *ComputeNodeWSHub) ListOnlineNodes() []conversations.OnlineComputeNode {
	h.mu.RLock()
	conns := make([]*computeNodeConn, 0, len(h.conns))
	for _, nc := range h.conns {
		conns = append(conns, nc)
	}
	h.mu.RUnlock()

	now := time.Now().UTC()
	out := make([]conversations.OnlineComputeNode, 0, len(conns))
	for _, nc := range conns {
		if now.Sub(nc.lastSeen()) > h.staleTimeout {
			continue
		}
		out = append(out, nc.snapshot())
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Slug < out[j].Slug })
	return out
}

// DisconnectNode immediately closes the active Reverse WS connection for slug with closeCode
// (e.g., 4401) and reason, removing it from the hub. Returns true if an active connection was closed.
func (h *ComputeNodeWSHub) DisconnectNode(slug string, closeCode int, reason string) bool {
	if h == nil {
		return false
	}
	slug = strings.TrimSpace(slug)
	if slug == "" {
		return false
	}
	code := websocket.StatusCode(closeCode)
	if closeCode <= 0 {
		code = StatusCodeAuthRevoked
	}
	if strings.TrimSpace(reason) == "" {
		reason = "node_revoked"
	}

	h.mu.Lock()
	nc, ok := h.conns[slug]
	if ok {
		delete(h.conns, slug)
	}
	h.mu.Unlock()
	if !ok || nc == nil {
		return false
	}
	nc.close(code, reason)
	return true
}

// DisconnectUser immediately closes all active Reverse WS connections owned by userID with
// closeCode (e.g., 4401 or 4403) and reason. Returns the number of connections terminated.
func (h *ComputeNodeWSHub) DisconnectUser(userID string, closeCode int, reason string) int {
	if h == nil {
		return 0
	}
	userID = strings.TrimSpace(userID)
	if userID == "" {
		return 0
	}
	code := websocket.StatusCode(closeCode)
	if closeCode <= 0 {
		code = StatusCodeAuthRevoked
	}
	if strings.TrimSpace(reason) == "" {
		reason = "auth_revoked"
	}

	h.mu.Lock()
	var targets []*computeNodeConn
	for slug, nc := range h.conns {
		if nc != nil && nc.ownerUserID == userID {
			targets = append(targets, nc)
			delete(h.conns, slug)
		}
	}
	h.mu.Unlock()

	for _, nc := range targets {
		nc.close(code, reason)
	}
	return len(targets)
}

// Close gracefully terminates all active compute node tunnels and marks the hub closed.
func (h *ComputeNodeWSHub) Close() error {
	h.mu.Lock()
	h.closed = true
	conns := make([]*computeNodeConn, 0, len(h.conns))
	for _, nc := range h.conns {
		conns = append(conns, nc)
	}
	clear(h.conns)
	h.mu.Unlock()

	for _, nc := range conns {
		nc.close(websocket.StatusGoingAway, "hub shutting down")
	}
	return nil
}

func (h *ComputeNodeWSHub) getLiveConn(slug string) (*computeNodeConn, error) {
	slug = strings.TrimSpace(slug)
	if slug == "" {
		return nil, ErrEmptySlug
	}
	h.mu.RLock()
	if h.closed {
		h.mu.RUnlock()
		return nil, ErrHubClosed
	}
	nc, ok := h.conns[slug]
	h.mu.RUnlock()
	if !ok {
		return nil, fmt.Errorf("%w: %s", ErrComputeNodeNotConnected, slug)
	}
	if time.Since(nc.lastSeen()) > h.staleTimeout {
		return nil, fmt.Errorf("%w: %s", ErrComputeNodeStale, slug)
	}
	return nc, nil
}

func canonicalNodeRPCID(raw json.RawMessage) string {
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

func mapStr(m map[string]any, keys ...string) string {
	if m == nil {
		return ""
	}
	for _, k := range keys {
		if v, ok := m[k].(string); ok && strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

func firstNonEmptyBridge(vals ...string) string {
	for _, v := range vals {
		if strings.TrimSpace(v) != "" {
			return v
		}
	}
	return ""
}

func nonNilStrings(in []string) []string {
	if in == nil {
		return []string{}
	}
	return in
}
