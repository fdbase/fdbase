package bridge

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/coder/websocket"
	"github.com/google/uuid"

	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
)

// JSON-RPC 2.0 methods exchanged over `/api/v1/compute-nodes/{slug}/ws`.
const (
	MethodNodeRegisterCapabilities = "node.register_capabilities"
	MethodRunDispatch              = "run.dispatch"
	MethodRunEvent                 = "run.event"
	MethodRunCancel                = "run.cancel"
	MethodRunPermissionRequest     = "run.permission_request"
	MethodLocalLLMProxy            = "local_llm.proxy"

	DefaultComputeNodeStaleTimeout            = 15 * time.Second
	DefaultComputeNodePingInterval            = 5 * time.Second
	DefaultComputeNodeWriteTimeout            = 5 * time.Second
	DefaultComputeNodeMaxRunContentBytes      = 4 << 20 // 4 MiB max accumulated run content
	DefaultComputeNodeMaxConcurrentPerms      = 16      // max concurrent permission_request handlers per conn
	defaultComputeNodeReadLimit               = 4 << 20 // 4 MiB max WS frame
	defaultComputeNodeQueueSize               = 128

	// Terminal WebSocket close codes signaling Desktop/Node to stop reconnecting and wipe credentials.
	StatusCodeAuthRevoked    websocket.StatusCode = 4401
	StatusCodeUserDisabled   websocket.StatusCode = 4403
	StatusCodeTLSPinMismatch websocket.StatusCode = 4495
)

var (
	ErrComputeNodeNotConnected   = errors.New("bridge: compute node is not connected")
	ErrComputeNodeAuthFailed     = errors.New("bridge: compute node authentication failed")
	ErrComputeNodeQueueFull      = errors.New("bridge: compute node outbound frame queue is full")
	ErrComputeNodeStale          = errors.New("bridge: compute node heartbeat stale")
	ErrComputeNodeDuplicateRunID = errors.New("bridge: compute node duplicate active run_id")
)

type ComputeNodeAuthVerifier func(ctx context.Context, slug string, r *http.Request) error
type ComputeNodeAuthWithOwnerVerifier func(ctx context.Context, slug string, r *http.Request) (ownerUserID string, err error)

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

type NodeRPCFrame struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method,omitempty"`
	Params  json.RawMessage `json:"params,omitempty"`
	Result  json.RawMessage `json:"result,omitempty"`
	Error   *NodeRPCError   `json:"error,omitempty"`
}

type NodeCapabilitiesPayload struct {
	Slug              string                               `json:"slug"`
	Name              string                               `json:"name,omitempty"`
	Kind              string                               `json:"kind,omitempty"`
	ProtocolVersion   string                               `json:"protocol_version,omitempty"`
	MaxSlots          int                                  `json:"max_slots,omitempty"`
	ActiveSlots       int                                  `json:"active_slots,omitempty"`
	LocalCapabilities map[string]bool                      `json:"local_capabilities,omitempty"`
	Capabilities      map[string]any                       `json:"capabilities,omitempty"`
	InstalledAgents   []drivers.RemoteInstalledAgent `json:"installed_agents,omitempty"`
	LocalModels       []drivers.RemoteLocalModel     `json:"local_models,omitempty"`
	AllowedRootsCount int                                  `json:"allowed_roots_count,omitempty"`
}

type LocalLLMProxyRequest struct {
	RequestID string `json:"request_id,omitempty"`
	Engine    string `json:"engine"`
	Method    string `json:"method"`
	Path      string `json:"path"`
	Body      any    `json:"body,omitempty"`
	TimeoutMs int64  `json:"timeout_ms,omitempty"`
}

type LocalLLMProxyResponse struct {
	Status      int             `json:"status"`
	ContentType string          `json:"content_type"`
	Body        json.RawMessage `json:"body"`
}

type ComputeNodeHubOption func(*ComputeNodeWSHub)

func WithComputeNodeStaleTimeout(d time.Duration) ComputeNodeHubOption {
	return func(h *ComputeNodeWSHub) {
		if d > 0 {
			h.staleTimeout = d
		}
	}
}

func WithComputeNodePingInterval(d time.Duration) ComputeNodeHubOption {
	return func(h *ComputeNodeWSHub) {
		if d > 0 {
			h.pingInterval = d
		}
	}
}

func WithComputeNodeWriteTimeout(d time.Duration) ComputeNodeHubOption {
	return func(h *ComputeNodeWSHub) {
		if d > 0 {
			h.writeTimeout = d
		}
	}
}

func WithComputeNodeHITLTimeout(d time.Duration) ComputeNodeHubOption {
	return func(h *ComputeNodeWSHub) {
		if d > 0 && d <= drivers.DefaultACPHITLTimeout {
			h.hitlTimeout = d
		}
	}
}

func WithComputeNodeMaxRunContentBytes(n int) ComputeNodeHubOption {
	return func(h *ComputeNodeWSHub) {
		if n > 0 {
			h.maxRunContentBytes = n
		}
	}
}

func WithComputeNodeMaxConcurrentPermissions(n int) ComputeNodeHubOption {
	return func(h *ComputeNodeWSHub) {
		if n > 0 {
			h.maxConcurrentPerms = n
		}
	}
}

func WithOnNodeCapabilities(fn func(ctx context.Context, node drivers.OnlineComputeNode)) ComputeNodeHubOption {
	return func(h *ComputeNodeWSHub) { h.onCapabilities = fn }
}

func WithOnNodeOffline(fn func(slug, reason string)) ComputeNodeHubOption {
	return func(h *ComputeNodeWSHub) { h.onOffline = fn }
}

type ExternalRunEvent struct {
	NodeSlug       string
	RunID          string
	ConversationID string
	Seq            int64
	Kind           string
	Event          drivers.RunEvent
	Payload        json.RawMessage
}

func WithOnExternalRunEvent(fn func(ev ExternalRunEvent)) ComputeNodeHubOption {
	return func(h *ComputeNodeWSHub) { h.onExternalRunEvent = fn }
}

type nodeRunSession struct {
	runID           string
	conversationID  string
	spaceID         string
	emit            func(drivers.RunEvent)
	approve         drivers.HITLApprovalFunc
	maxContentBytes int

	mu      sync.Mutex
	content strings.Builder
	done    bool
	doneCh  chan struct{}
	result  drivers.RunResult
	err     error
}

func (rs *nodeRunSession) finish(res drivers.RunResult, err error) {
	rs.mu.Lock()
	if rs.done {
		rs.mu.Unlock()
		return
	}
	rs.done = true
	if res.ContentMD == "" {
		res.ContentMD = rs.content.String()
	} else if rs.maxContentBytes > 0 && len(res.ContentMD) > rs.maxContentBytes {
		res.ContentMD = truncateUTF8Bytes(res.ContentMD, rs.maxContentBytes)
	}
	rs.result = res
	rs.err = err
	close(rs.doneCh)
	rs.mu.Unlock()
}

type computeNodeConn struct {
	slug        string
	ownerUserID string
	sess        *wsRPCSession

	metaMu sync.RWMutex
	info   drivers.OnlineComputeNode

	runsMu sync.RWMutex
	runs   map[string]*nodeRunSession

	// Bounded per-connection concurrency controls to prevent goroutine-flood DoS.
	capMu      sync.Mutex
	capRunning bool
	capPending *drivers.OnlineComputeNode
	permSem    chan struct{}
}

func (nc *computeNodeConn) snapshot() drivers.OnlineComputeNode {
	nc.metaMu.RLock()
	cp := nc.info
	if len(nc.info.InstalledAgents) > 0 {
		cp.InstalledAgents = append([]drivers.RemoteInstalledAgent(nil), nc.info.InstalledAgents...)
	}
	if len(nc.info.LocalModels) > 0 {
		cp.LocalModels = append([]drivers.RemoteLocalModel(nil), nc.info.LocalModels...)
	}
	if len(nc.info.LocalCapabilities) > 0 {
		lm := make(map[string]bool, len(nc.info.LocalCapabilities))
		for k, v := range nc.info.LocalCapabilities {
			lm[k] = v
		}
		cp.LocalCapabilities = lm
	}
	if len(nc.info.Capabilities) > 0 {
		m := make(map[string]any, len(nc.info.Capabilities))
		for k, v := range nc.info.Capabilities {
			m[k] = v
		}
		cp.Capabilities = m
	}
	nc.metaMu.RUnlock()
	cp.ConnectedAt = nc.sess.connectedAt
	cp.LastSeenAt = nc.sess.lastSeen()
	return cp
}

func (nc *computeNodeConn) failAllRuns(reason string) {
	nc.runsMu.Lock()
	for id, rs := range nc.runs {
		rs.finish(drivers.RunResult{}, fmt.Errorf("%w: %s", ErrComputeNodeNotConnected, reason))
		delete(nc.runs, id)
	}
	nc.runsMu.Unlock()
}

func (nc *computeNodeConn) close(code websocket.StatusCode, reason string) {
	nc.sess.close(code, reason, func() { nc.failAllRuns(reason) })
}

func (nc *computeNodeConn) callRPC(ctx context.Context, method string, params any) (json.RawMessage, error) {
	res, rpcErr, err := nc.sess.callRPC(ctx, method, params, nil)
	if err != nil {
		return nil, err
	}
	if rpcErr != nil {
		return nil, &NodeRPCError{Code: rpcErr.Code, Message: rpcErr.Message, Data: rpcErr.Data}
	}
	return res, nil
}

// ComputeNodeWSHub manages persistent Reverse WebSocket tunnels from distributed
// compute nodes (`/api/v1/compute-nodes/{slug}/ws`), implementing drivers.NodeDispatchBridge.
type ComputeNodeWSHub struct {
	staleTimeout       time.Duration
	pingInterval       time.Duration
	writeTimeout       time.Duration
	hitlTimeout        time.Duration
	maxRunContentBytes int
	maxConcurrentPerms int

	onCapabilities     func(ctx context.Context, node drivers.OnlineComputeNode)
	onOffline          func(slug, reason string)
	onExternalRunEvent func(ev ExternalRunEvent)

	mu     sync.RWMutex
	closed bool
	conns  map[string]*computeNodeConn
}

var _ drivers.NodeDispatchBridge = (*ComputeNodeWSHub)(nil)

func NewComputeNodeWSHub(opts ...ComputeNodeHubOption) *ComputeNodeWSHub {
	h := &ComputeNodeWSHub{
		staleTimeout:       DefaultComputeNodeStaleTimeout,
		pingInterval:       DefaultComputeNodePingInterval,
		writeTimeout:       DefaultComputeNodeWriteTimeout,
		hitlTimeout:        drivers.DefaultACPHITLTimeout,
		maxRunContentBytes: DefaultComputeNodeMaxRunContentBytes,
		maxConcurrentPerms: DefaultComputeNodeMaxConcurrentPerms,
		conns:              make(map[string]*computeNodeConn),
	}
	for _, opt := range opts {
		if opt != nil {
			opt(h)
		}
	}
	if h.pingInterval > h.staleTimeout/2 {
		if third := h.staleTimeout / 3; third > 0 {
			h.pingInterval = third
		}
	}
	return h
}

func (h *ComputeNodeWSHub) SetOnExternalRunEvent(fn func(ev ExternalRunEvent)) {
	if h == nil {
		return
	}
	h.mu.Lock()
	h.onExternalRunEvent = fn
	h.mu.Unlock()
}

func (h *ComputeNodeWSHub) AcceptNode(w http.ResponseWriter, r *http.Request, slug string, authVerifier ComputeNodeAuthVerifier) error {
	var withOwner ComputeNodeAuthWithOwnerVerifier
	if authVerifier != nil {
		withOwner = func(ctx context.Context, s string, req *http.Request) (string, error) {
			return "", authVerifier(ctx, s, req)
		}
	}
	return h.AcceptNodeWithOwner(w, r, slug, withOwner)
}

func (h *ComputeNodeWSHub) AcceptNodeWithOwner(w http.ResponseWriter, r *http.Request, slug string, authVerifier ComputeNodeAuthWithOwnerVerifier) error {
	slug = strings.ToLower(strings.TrimSpace(slug))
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

	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
	if err != nil {
		return fmt.Errorf("bridge: compute node ws accept for %q: %w", slug, err)
	}
	conn.SetReadLimit(defaultComputeNodeReadLimit)

	sess := newWSRPCSession(conn, defaultComputeNodeQueueSize, ErrComputeNodeNotConnected, ErrComputeNodeQueueFull)
	// Compute nodes maintain idle liveness via WebSocket Ping/Pong rather than periodic JSON-RPC frames.
	sess.pongRefreshesSeen = true
	permCap := h.maxConcurrentPerms
	if permCap <= 0 {
		permCap = DefaultComputeNodeMaxConcurrentPerms
	}
	nc := &computeNodeConn{
		slug:        slug,
		ownerUserID: strings.ToLower(strings.TrimSpace(ownerUserID)),
		sess:        sess,
		info: drivers.OnlineComputeNode{
			Slug:        slug,
			Name:        slug,
			ConnectedAt: sess.connectedAt,
			LastSeenAt:  sess.connectedAt,
		},
		runs:    make(map[string]*nodeRunSession),
		permSem: make(chan struct{}, permCap),
	}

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

	// Post-insert auth re-verification closes the Accept-vs-Delete/Revoke TOCTOU window:
	// if the node was deleted or rotated between pre-upgrade check and map insertion,
	// immediately evict and close with 4401.
	if authVerifier != nil {
		if _, err := authVerifier(r.Context(), slug, r); err != nil {
			removed := false
			h.mu.Lock()
			if cur, ok := h.conns[slug]; ok && cur == nc {
				delete(h.conns, slug)
				removed = true
			}
			onOffline := h.onOffline
			h.mu.Unlock()
			nc.close(StatusCodeAuthRevoked, "node_revoked")
			if removed && onOffline != nil {
				onOffline(slug, "node_revoked")
			}
			return fmt.Errorf("%w: %v", ErrComputeNodeAuthFailed, err)
		}
	}

	reason, readErr := sess.serve(r.Context(), h.pingInterval, h.staleTimeout, h.writeTimeout,
		func(ctx context.Context, frame wsRPCFrame) {
			if frame.JSONRPC != JSONRPCVersion {
				if hasRPCID(frame.ID) {
					_ = sess.enqueue(ctx, wsRPCFrame{
						JSONRPC: JSONRPCVersion,
						ID:      frame.ID,
						Error:   &wsRPCError{Code: rpcCodeInvalidRequest, Message: fmt.Sprintf("unsupported jsonrpc version %q", frame.JSONRPC)},
					})
				}
				return
			}
			h.handleInboundFrame(ctx, nc, frame)
		},
		func() { nc.failAllRuns("connection ended") },
	)

	removed := false
	h.mu.Lock()
	if cur, ok := h.conns[slug]; ok && cur == nc {
		delete(h.conns, slug)
		removed = true
	}
	h.mu.Unlock()
	if removed && h.onOffline != nil {
		h.onOffline(slug, reason)
	}
	return readErr
}

func (h *ComputeNodeWSHub) handleInboundFrame(ctx context.Context, nc *computeNodeConn, frame wsRPCFrame) {
	hasMethod := strings.TrimSpace(frame.Method) != ""
	hasID := hasRPCID(frame.ID)

	if !hasMethod && hasID {
		nc.sess.resolvePending(frame)
		return
	}

	switch frame.Method {
	case MethodNodeRegisterCapabilities:
		var payload NodeCapabilitiesPayload
		if err := json.Unmarshal(frame.Params, &payload); err != nil {
			if hasID {
				_ = nc.sess.enqueue(ctx, wsRPCFrame{
					JSONRPC: JSONRPCVersion,
					ID:      frame.ID,
					Error:   &wsRPCError{Code: rpcCodeInvalidParams, Message: "invalid capabilities payload"},
				})
			}
			return
		}
		nc.metaMu.Lock()
		nc.info.Slug = nc.slug
		if v := strings.TrimSpace(payload.Name); v != "" {
			nc.info.Name = v
		}
		if v := strings.TrimSpace(payload.Kind); v != "" {
			nc.info.Kind = v
		}
		if v := strings.TrimSpace(payload.ProtocolVersion); v != "" {
			nc.info.ProtocolVersion = v
		}
		if payload.MaxSlots > 0 {
			nc.info.MaxSlots = payload.MaxSlots
		}
		nc.info.ActiveSlots = payload.ActiveSlots
		if payload.LocalCapabilities != nil {
			nc.info.LocalCapabilities = payload.LocalCapabilities
		}
		if payload.Capabilities != nil {
			nc.info.Capabilities = payload.Capabilities
		}
		nc.info.InstalledAgents = payload.InstalledAgents
		nc.info.LocalModels = payload.LocalModels
		nc.info.AllowedRootsCount = payload.AllowedRootsCount
		nc.metaMu.Unlock()

		if hasID {
			resRaw, _ := json.Marshal(struct {
				OK   bool   `json:"ok"`
				Slug string `json:"slug"`
			}{OK: true, Slug: nc.slug})
			_ = nc.sess.enqueue(ctx, wsRPCFrame{JSONRPC: JSONRPCVersion, ID: frame.ID, Result: resRaw})
		}
		if h.onCapabilities != nil {
			h.enqueueCapabilitiesCallback(ctx, nc, nc.snapshot())
		}

	case MethodRunEvent:
		h.handleRunEvent(nc, frame.Params)

	case MethodRunPermissionRequest:
		if hasID {
			select {
			case nc.permSem <- struct{}{}:
				go func() {
					defer func() { <-nc.permSem }()
					h.handleRunPermissionRequest(ctx, nc, frame.ID, frame.Params)
				}()
			default:
				_ = nc.sess.enqueue(ctx, wsRPCFrame{
					JSONRPC: JSONRPCVersion,
					ID:      frame.ID,
					Result:  json.RawMessage(`{"approved":false,"note":"too many concurrent permission requests"}`),
				})
			}
		}

	default:
		if hasID {
			_ = nc.sess.enqueue(ctx, wsRPCFrame{
				JSONRPC: JSONRPCVersion,
				ID:      frame.ID,
				Error:   &wsRPCError{Code: rpcCodeMethodNotFound, Message: fmt.Sprintf("unknown method %q", frame.Method)},
			})
		}
	}
}

type runEventPayload struct {
	Delta           string `json:"delta"`
	Text            string `json:"text"`
	ContentMD       string `json:"content_md"`
	Message         string `json:"message"`
	Error           string `json:"error"`
	ConversationID  string `json:"conversation_id"`
	ToolCallID      string `json:"tool_call_id"`
	ToolCallIDCamel string `json:"toolCallId"`
	ToolName        string `json:"tool_name"`
	ToolNameCamel   string `json:"toolName"`
	Name            string `json:"name"`
	Title           string `json:"title"`
}

func (p *runEventPayload) text(raw json.RawMessage) string {
	if p.Delta != "" {
		return p.Delta
	}
	if p.Text != "" {
		return p.Text
	}
	if p.ContentMD != "" {
		return p.ContentMD
	}
	if p.Message != "" {
		return p.Message
	}
	if trimmed := bytes.TrimSpace(raw); len(trimmed) >= 2 && trimmed[0] == '"' {
		var plain string
		if json.Unmarshal(trimmed, &plain) == nil {
			return plain
		}
	}
	return ""
}

func (p *runEventPayload) toolCallID() string {
	return firstTrimmedNonEmpty(p.ToolCallID, p.ToolCallIDCamel)
}

func (p *runEventPayload) toolName() string {
	return firstTrimmedNonEmpty(p.ToolName, p.ToolNameCamel, p.Name, p.Title)
}

func firstTrimmedNonEmpty(vals ...string) string {
	for _, v := range vals {
		if trimmed := strings.TrimSpace(v); trimmed != "" {
			return trimmed
		}
	}
	return ""
}

func skipBridgeJSONWS(b []byte, i int) int {
	for i < len(b) {
		switch b[i] {
		case ' ', '\t', '\r', '\n':
			i++
		default:
			return i
		}
	}
	return i
}

// scanBridgeUnescapedString scans a JSON string literal with no backslash escapes.
// Multi-byte UTF-8 characters (>= 0x80) are accepted verbatim since valid UTF-8
// requires no JSON unescaping.
func scanBridgeUnescapedString(b []byte, i int) (val []byte, next int, ok bool) {
	if i >= len(b) || b[i] != '"' {
		return nil, 0, false
	}
	i++
	start := i
	for i < len(b) {
		c := b[i]
		if c == '"' {
			return b[start:i], i + 1, true
		}
		if c < 0x20 || c == '\\' {
			return nil, 0, false
		}
		i++
	}
	return nil, 0, false
}

func scanBridgeJSONInt64(b []byte, i int) (int64, int, bool) {
	if i >= len(b) {
		return 0, 0, false
	}
	neg := false
	if b[i] == '-' {
		neg = true
		i++
		if i >= len(b) {
			return 0, 0, false
		}
	}
	if b[i] < '0' || b[i] > '9' {
		return 0, 0, false
	}
	var n uint64
	for i < len(b) && b[i] >= '0' && b[i] <= '9' {
		d := uint64(b[i] - '0')
		if n > (1<<63-1-d)/10 {
			return 0, 0, false
		}
		n = n*10 + d
		i++
	}
	if i < len(b) && (b[i] == '.' || b[i] == 'e' || b[i] == 'E') {
		return 0, 0, false
	}
	if neg {
		return -int64(n), i, true
	}
	return int64(n), i, true
}

func skipBridgeJSONValue(b []byte, i int) (start, end int, ok bool) {
	if i >= len(b) {
		return 0, 0, false
	}
	start = i
	switch b[i] {
	case '{', '[':
		depth := 0
		for i < len(b) {
			switch b[i] {
			case '"':
				i++
				for i < len(b) {
					if b[i] == '"' {
						break
					}
					if b[i] == '\\' {
						i += 2
						continue
					}
					i++
				}
				if i >= len(b) {
					return 0, 0, false
				}
			case '{', '[':
				depth++
			case '}', ']':
				depth--
				if depth == 0 {
					return start, i + 1, true
				}
			}
			i++
		}
		return 0, 0, false
	case '"':
		i++
		for i < len(b) {
			if b[i] == '"' {
				return start, i + 1, true
			}
			if b[i] == '\\' {
				i += 2
				continue
			}
			i++
		}
		return 0, 0, false
	default:
		for i < len(b) {
			switch b[i] {
			case ',', '}', ']', ' ', '\t', '\r', '\n':
				if i == start {
					return 0, 0, false
				}
				return start, i, true
			}
			i++
		}
		return start, i, i > start
	}
}

func normalizeEventKindFast(raw []byte) string {
	b := bytes.TrimSpace(raw)
	switch string(b) {
	case "text_delta":
		return "text_delta"
	case "agent_message_chunk":
		return "agent_message_chunk"
	case "thinking_delta":
		return "thinking_delta"
	case "agent_thought_chunk":
		return "agent_thought_chunk"
	case "tool_start":
		return "tool_start"
	case "tool_call":
		return "tool_call"
	case "tool_update":
		return "tool_update"
	case "tool_call_update":
		return "tool_call_update"
	case "tool_end":
		return "tool_end"
	case "tool_result":
		return "tool_result"
	case "completed":
		return "completed"
	case "done":
		return "done"
	case "failed":
		return "failed"
	case "error":
		return "error"
	default:
		return strings.ToLower(string(b))
	}
}

type fastRunEventEnvelope struct {
	runID   []byte
	convID  []byte
	seq     int64
	kind    []byte
	payload []byte
}

func parseRunEventEnvelopeFast(raw []byte) (fastRunEventEnvelope, bool) {
	var out fastRunEventEnvelope
	n := len(raw)
	i := skipBridgeJSONWS(raw, 0)
	if i >= n || raw[i] != '{' {
		return out, false
	}
	i = skipBridgeJSONWS(raw, i+1)
	if i < n && raw[i] == '}' {
		i = skipBridgeJSONWS(raw, i+1)
		return out, i == n
	}
	for {
		key, next, ok := scanBridgeUnescapedString(raw, i)
		if !ok {
			return out, false
		}
		i = skipBridgeJSONWS(raw, next)
		if i >= n || raw[i] != ':' {
			return out, false
		}
		i = skipBridgeJSONWS(raw, i+1)
		if i >= n {
			return out, false
		}
		switch string(key) {
		case "run_id":
			v, np, ok := scanBridgeUnescapedString(raw, i)
			if !ok {
				return out, false
			}
			out.runID = v
			i = np
		case "conversation_id":
			v, np, ok := scanBridgeUnescapedString(raw, i)
			if !ok {
				return out, false
			}
			out.convID = v
			i = np
		case "seq":
			v, np, ok := scanBridgeJSONInt64(raw, i)
			if !ok {
				return out, false
			}
			out.seq = v
			i = np
		case "kind":
			v, np, ok := scanBridgeUnescapedString(raw, i)
			if !ok {
				return out, false
			}
			out.kind = v
			i = np
		case "payload":
			s, e, ok := skipBridgeJSONValue(raw, i)
			if !ok {
				return out, false
			}
			out.payload = raw[s:e]
			i = e
		default:
			_, e, ok := skipBridgeJSONValue(raw, i)
			if !ok {
				return out, false
			}
			i = e
		}
		i = skipBridgeJSONWS(raw, i)
		if i >= n {
			return out, false
		}
		if raw[i] == ',' {
			i = skipBridgeJSONWS(raw, i+1)
			continue
		}
		if raw[i] == '}' {
			i = skipBridgeJSONWS(raw, i+1)
			return out, i == n
		}
		return out, false
	}
}

type fastRunEventPayloadBytes struct {
	delta           []byte
	text            []byte
	contentMD       []byte
	message         []byte
	errMsg          []byte
	convID          []byte
	toolCallID      []byte
	toolCallIDCamel []byte
	toolName        []byte
	toolNameCamel   []byte
	name            []byte
	title           []byte
}

func parseRunEventPayloadFast(raw []byte) (fastRunEventPayloadBytes, bool) {
	var out fastRunEventPayloadBytes
	n := len(raw)
	i := skipBridgeJSONWS(raw, 0)
	if i >= n || raw[i] != '{' {
		return out, false
	}
	i = skipBridgeJSONWS(raw, i+1)
	if i < n && raw[i] == '}' {
		i = skipBridgeJSONWS(raw, i+1)
		return out, i == n
	}
	for {
		key, next, ok := scanBridgeUnescapedString(raw, i)
		if !ok {
			return out, false
		}
		i = skipBridgeJSONWS(raw, next)
		if i >= n || raw[i] != ':' {
			return out, false
		}
		i = skipBridgeJSONWS(raw, i+1)
		if i >= n {
			return out, false
		}
		switch string(key) {
		case "delta":
			v, np, ok := scanBridgeUnescapedString(raw, i)
			if !ok {
				return out, false
			}
			out.delta = v
			i = np
		case "text":
			v, np, ok := scanBridgeUnescapedString(raw, i)
			if !ok {
				return out, false
			}
			out.text = v
			i = np
		case "content_md":
			v, np, ok := scanBridgeUnescapedString(raw, i)
			if !ok {
				return out, false
			}
			out.contentMD = v
			i = np
		case "message":
			v, np, ok := scanBridgeUnescapedString(raw, i)
			if !ok {
				return out, false
			}
			out.message = v
			i = np
		case "error":
			v, np, ok := scanBridgeUnescapedString(raw, i)
			if !ok {
				return out, false
			}
			out.errMsg = v
			i = np
		case "conversation_id":
			v, np, ok := scanBridgeUnescapedString(raw, i)
			if !ok {
				return out, false
			}
			out.convID = v
			i = np
		case "tool_call_id":
			v, np, ok := scanBridgeUnescapedString(raw, i)
			if !ok {
				return out, false
			}
			out.toolCallID = v
			i = np
		case "toolCallId":
			v, np, ok := scanBridgeUnescapedString(raw, i)
			if !ok {
				return out, false
			}
			out.toolCallIDCamel = v
			i = np
		case "tool_name":
			v, np, ok := scanBridgeUnescapedString(raw, i)
			if !ok {
				return out, false
			}
			out.toolName = v
			i = np
		case "toolName":
			v, np, ok := scanBridgeUnescapedString(raw, i)
			if !ok {
				return out, false
			}
			out.toolNameCamel = v
			i = np
		case "name":
			v, np, ok := scanBridgeUnescapedString(raw, i)
			if !ok {
				return out, false
			}
			out.name = v
			i = np
		case "title":
			v, np, ok := scanBridgeUnescapedString(raw, i)
			if !ok {
				return out, false
			}
			out.title = v
			i = np
		default:
			_, e, ok := skipBridgeJSONValue(raw, i)
			if !ok {
				return out, false
			}
			i = e
		}
		i = skipBridgeJSONWS(raw, i)
		if i >= n {
			return out, false
		}
		if raw[i] == ',' {
			i = skipBridgeJSONWS(raw, i+1)
			continue
		}
		if raw[i] == '}' {
			i = skipBridgeJSONWS(raw, i+1)
			return out, i == n
		}
		return out, false
	}
}

func firstNonEmptyBytes(vals ...[]byte) []byte {
	for _, v := range vals {
		if len(v) > 0 {
			return v
		}
	}
	return nil
}

func firstTrimmedBytesString(vals ...[]byte) string {
	for _, v := range vals {
		if trimmed := bytes.TrimSpace(v); len(trimmed) > 0 {
			return string(trimmed)
		}
	}
	return ""
}

func (h *ComputeNodeWSHub) handleRunEvent(nc *computeNodeConn, params json.RawMessage) {
	if env, ok := parseRunEventEnvelopeFast(params); ok {
		if len(bytes.TrimSpace(env.runID)) == 0 {
			return
		}
		trimmedPayload := bytes.TrimSpace(env.payload)
		if len(trimmedPayload) == 0 || trimmedPayload[0] == '{' {
			var fp fastRunEventPayloadBytes
			payloadOK := len(trimmedPayload) == 0
			if !payloadOK {
				fp, payloadOK = parseRunEventPayloadFast(trimmedPayload)
			}
			if payloadOK {
				kind := normalizeEventKindFast(env.kind)

				nc.runsMu.RLock()
				rs, hasRun := nc.runs[string(env.runID)]
				nc.runsMu.RUnlock()

				if !hasRun {
					h.mu.RLock()
					obs := h.onExternalRunEvent
					h.mu.RUnlock()
					if obs == nil {
						return
					}
					text := string(firstNonEmptyBytes(fp.delta, fp.text, fp.contentMD, fp.message))
					builtEvent := buildBridgeRunEventFast(kind, text, &fp, env.payload)
					obs(ExternalRunEvent{
						NodeSlug:       nc.slug,
						RunID:          string(bytes.TrimSpace(env.runID)),
						ConversationID: firstTrimmedBytesString(env.convID, fp.convID),
						Seq:            env.seq,
						Kind:           kind,
						Event:          builtEvent,
						Payload:        env.payload,
					})
					return
				}

				switch kind {
				case "completed", "done":
					rs.finish(drivers.RunResult{ContentMD: string(firstNonEmptyBytes(fp.delta, fp.text, fp.contentMD, fp.message))}, nil)
				case "failed", "error":
					msg := firstTrimmedBytesString(fp.errMsg, fp.message)
					if msg == "" {
						msg = "remote compute node run failed"
					}
					rs.finish(drivers.RunResult{}, errors.New(msg))
				case "text_delta", "agent_message_chunk":
					deltaBytes := firstNonEmptyBytes(fp.delta, fp.text, fp.contentMD, fp.message)
					if len(deltaBytes) == 0 {
						return
					}
					delta := string(deltaBytes)
					rs.mu.Lock()
					if rs.maxContentBytes <= 0 {
						rs.content.WriteString(delta)
					} else if remaining := rs.maxContentBytes - rs.content.Len(); remaining > 0 {
						toWrite := delta
						if len(toWrite) > remaining {
							toWrite = truncateUTF8Bytes(toWrite, remaining)
						}
						rs.content.WriteString(toWrite)
					}
					rs.mu.Unlock()
					if rs.emit != nil {
						rs.emit(drivers.RunEvent{Type: drivers.RunEventTextDelta, Delta: delta, Payload: env.payload})
					}
				default:
					var text string
					if kind == "thinking_delta" || kind == "agent_thought_chunk" ||
						(kind != "tool_start" && kind != "tool_call" && kind != "tool_update" && kind != "tool_call_update" && kind != "tool_end" && kind != "tool_result") {
						text = string(firstNonEmptyBytes(fp.delta, fp.text, fp.contentMD, fp.message))
					}
					if rs.emit != nil {
						rs.emit(buildBridgeRunEventFast(kind, text, &fp, env.payload))
					}
				}
				return
			}
		}
	}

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
	var parsed runEventPayload
	if trimmed := bytes.TrimSpace(ev.Payload); len(trimmed) > 0 && trimmed[0] == '{' {
		_ = json.Unmarshal(trimmed, &parsed)
	}

	text := parsed.text(ev.Payload)
	builtEvent := buildBridgeRunEventParsed(kind, text, &parsed, ev.Payload)

	nc.runsMu.RLock()
	rs, ok := nc.runs[ev.RunID]
	nc.runsMu.RUnlock()
	if !ok {
		h.mu.RLock()
		obs := h.onExternalRunEvent
		h.mu.RUnlock()
		if obs == nil {
			return
		}
		obs(ExternalRunEvent{
			NodeSlug:       nc.slug,
			RunID:          strings.TrimSpace(ev.RunID),
			ConversationID: firstTrimmedNonEmpty(ev.ConversationID, parsed.ConversationID),
			Seq:            ev.Seq,
			Kind:           kind,
			Event:          builtEvent,
			Payload:        ev.Payload,
		})
		return
	}

	switch kind {
	case "completed", "done":
		rs.finish(drivers.RunResult{ContentMD: text}, nil)
	case "failed", "error":
		msg := firstTrimmedNonEmpty(parsed.Error, parsed.Message)
		if msg == "" {
			msg = "remote compute node run failed"
		}
		rs.finish(drivers.RunResult{}, errors.New(msg))
	default:
		if builtEvent.Type == drivers.RunEventTextDelta {
			if builtEvent.Delta == "" {
				return
			}
			rs.mu.Lock()
			if rs.maxContentBytes <= 0 {
				rs.content.WriteString(builtEvent.Delta)
			} else if remaining := rs.maxContentBytes - rs.content.Len(); remaining > 0 {
				delta := builtEvent.Delta
				if len(delta) > remaining {
					delta = truncateUTF8Bytes(delta, remaining)
				}
				rs.content.WriteString(delta)
			}
			rs.mu.Unlock()
		}
		if rs.emit != nil {
			rs.emit(builtEvent)
		}
	}
}

func buildBridgeRunEventFast(kind, text string, fp *fastRunEventPayloadBytes, rawPayload json.RawMessage) drivers.RunEvent {
	switch kind {
	case "text_delta", "agent_message_chunk":
		return drivers.RunEvent{Type: drivers.RunEventTextDelta, Delta: text, Payload: rawPayload}
	case "thinking_delta", "agent_thought_chunk":
		return drivers.RunEvent{Type: drivers.RunEventThinkingDelta, Delta: text, Payload: rawPayload}
	case "tool_start", "tool_call":
		return drivers.RunEvent{
			Type:       drivers.RunEventToolStart,
			ToolCallID: firstTrimmedBytesString(fp.toolCallID, fp.toolCallIDCamel),
			ToolName:   firstTrimmedBytesString(fp.toolName, fp.toolNameCamel, fp.name, fp.title),
			Payload:    rawPayload,
		}
	case "tool_update", "tool_call_update":
		return drivers.RunEvent{
			Type:       drivers.RunEventToolUpdate,
			ToolCallID: firstTrimmedBytesString(fp.toolCallID, fp.toolCallIDCamel),
			ToolName:   firstTrimmedBytesString(fp.toolName, fp.toolNameCamel, fp.name, fp.title),
			Payload:    rawPayload,
		}
	case "tool_end", "tool_result":
		return drivers.RunEvent{
			Type:       drivers.RunEventToolEnd,
			ToolCallID: firstTrimmedBytesString(fp.toolCallID, fp.toolCallIDCamel),
			ToolName:   firstTrimmedBytesString(fp.toolName, fp.toolNameCamel, fp.name, fp.title),
			Payload:    rawPayload,
		}
	default:
		return drivers.RunEvent{Type: drivers.RunEventStatus, Delta: text, Payload: rawPayload}
	}
}

func buildBridgeRunEventParsed(kind, text string, p *runEventPayload, rawPayload json.RawMessage) drivers.RunEvent {
	switch kind {
	case "text_delta", "agent_message_chunk":
		return drivers.RunEvent{Type: drivers.RunEventTextDelta, Delta: text, Payload: rawPayload}
	case "thinking_delta", "agent_thought_chunk":
		return drivers.RunEvent{Type: drivers.RunEventThinkingDelta, Delta: text, Payload: rawPayload}
	case "tool_start", "tool_call":
		return drivers.RunEvent{
			Type:       drivers.RunEventToolStart,
			ToolCallID: p.toolCallID(),
			ToolName:   p.toolName(),
			Payload:    rawPayload,
		}
	case "tool_update", "tool_call_update":
		return drivers.RunEvent{
			Type:       drivers.RunEventToolUpdate,
			ToolCallID: p.toolCallID(),
			ToolName:   p.toolName(),
			Payload:    rawPayload,
		}
	case "tool_end", "tool_result":
		return drivers.RunEvent{
			Type:       drivers.RunEventToolEnd,
			ToolCallID: p.toolCallID(),
			ToolName:   p.toolName(),
			Payload:    rawPayload,
		}
	default:
		return drivers.RunEvent{Type: drivers.RunEventStatus, Delta: text, Payload: rawPayload}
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

	nc.runsMu.RLock()
	rs := nc.runs[strings.TrimSpace(req.RunID)]
	nc.runsMu.RUnlock()

	var approve drivers.HITLApprovalFunc
	var fallbackConvID, fallbackSpaceID string
	if rs != nil {
		approve = rs.approve
		fallbackConvID = rs.conversationID
		fallbackSpaceID = rs.spaceID
	}

	reply := func(dec drivers.HITLPermissionDecision, err error) {
		approved := err == nil && dec.Approved
		note := dec.Note
		if !approved && note == "" {
			if err != nil {
				note = err.Error()
			} else {
				note = "denied"
			}
		}
		resRaw, _ := json.Marshal(struct {
			ApprovalID string `json:"approval_id"`
			Approved   bool   `json:"approved"`
			Note       string `json:"note"`
		}{
			ApprovalID: dec.ApprovalID,
			Approved:   approved,
			Note:       note,
		})
		_ = nc.sess.enqueue(ctx, wsRPCFrame{JSONRPC: JSONRPCVersion, ID: id, Result: resRaw})
	}

	if approve == nil {
		reply(drivers.HITLPermissionDecision{Approved: false, Note: "no HITL approval handler registered"}, nil)
		return
	}

	hctx, cancel := context.WithTimeout(ctx, h.hitlTimeout)
	defer cancel()

	hitlReq := drivers.HITLPermissionRequest{
		RunID:          req.RunID,
		ConversationID: firstTrimmedNonEmpty(req.ConversationID, fallbackConvID),
		SpaceID:        firstTrimmedNonEmpty(req.SpaceID, fallbackSpaceID),
		ToolName:       req.ToolName,
		Summary:        req.Summary,
		Payload:        req.Payload,
	}
	type hitlOut struct {
		dec drivers.HITLPermissionDecision
		err error
	}
	decCh := make(chan hitlOut, 1)
	go func() {
		dec, err := approve(hctx, hitlReq)
		decCh <- hitlOut{dec: dec, err: err}
	}()

	select {
	case out := <-decCh:
		reply(out.dec, out.err)
	case <-hctx.Done():
		reply(drivers.HITLPermissionDecision{Approved: false, Note: "denied (timeout)"}, drivers.ErrHITLTimeout)
	}
}

func (h *ComputeNodeWSHub) DispatchRun(
	ctx context.Context,
	req drivers.RemoteDispatchRequest,
	emit func(drivers.RunEvent),
	approve drivers.HITLApprovalFunc,
) (drivers.RunResult, error) {
	nc, err := h.getLiveConn(req.NodeSlug)
	if err != nil {
		return drivers.RunResult{}, err
	}
	runID := strings.TrimSpace(req.RunID)
	if runID == "" {
		runID = uuid.NewString()
	}

	maxBytes := h.maxRunContentBytes
	if maxBytes <= 0 {
		maxBytes = DefaultComputeNodeMaxRunContentBytes
	}
	rs := &nodeRunSession{
		runID:           runID,
		conversationID:  strings.TrimSpace(req.ConversationID),
		spaceID:         strings.TrimSpace(req.SpaceID),
		emit:            emit,
		approve:         approve,
		maxContentBytes: maxBytes,
		doneCh:          make(chan struct{}),
	}
	nc.runsMu.Lock()
	if _, exists := nc.runs[runID]; exists {
		nc.runsMu.Unlock()
		return drivers.RunResult{}, fmt.Errorf("%w: %s", ErrComputeNodeDuplicateRunID, runID)
	}
	nc.runs[runID] = rs
	nc.runsMu.Unlock()
	defer func() {
		nc.runsMu.Lock()
		if cur, ok := nc.runs[runID]; ok && cur == rs {
			delete(nc.runs, runID)
		}
		nc.runsMu.Unlock()
	}()

	type runDispatchRPCParams struct {
		RunID          string            `json:"run_id"`
		ConversationID string            `json:"conversation_id,omitempty"`
		SpaceID        string            `json:"space_id,omitempty"`
		Engine         string            `json:"engine"`
		Args           []string          `json:"args"`
		Cwd            string            `json:"cwd"`
		Prompt         string            `json:"prompt,omitempty"`
		Env            map[string]string `json:"env,omitempty"`
		TimeoutMs      int64             `json:"timeout_ms,omitempty"`
	}
	params := runDispatchRPCParams{
		RunID:          runID,
		ConversationID: strings.TrimSpace(req.ConversationID),
		SpaceID:        strings.TrimSpace(req.SpaceID),
		Engine:         req.Engine,
		Args:           nonNilStrings(req.Args),
		Cwd:            req.WorkDir,
		Prompt:         req.Prompt,
		Env:            req.Env,
	}
	if req.Timeout > 0 {
		params.TimeoutMs = req.Timeout.Milliseconds()
	}

	rawResult, err := nc.callRPC(ctx, MethodRunDispatch, params)
	if err != nil {
		if ctx.Err() != nil {
			cancelCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			_ = h.CancelRun(cancelCtx, nc.slug, runID, "context canceled")
			cancel()
			return drivers.RunResult{}, ctx.Err()
		}
		return drivers.RunResult{}, err
	}

	var ack struct {
		Status    string `json:"status"`
		ContentMD string `json:"content_md"`
		Text      string `json:"text"`
	}
	_ = json.Unmarshal(rawResult, &ack)
	if !strings.EqualFold(strings.TrimSpace(ack.Status), "dispatched") {
		rs.finish(drivers.RunResult{ContentMD: firstNonEmptyBridge(ack.ContentMD, ack.Text)}, nil)
	}

	select {
	case <-rs.doneCh:
		rs.mu.Lock()
		res, rErr := rs.result, rs.err
		rs.mu.Unlock()
		return res, rErr
	case <-nc.sess.doneCh:
		return drivers.RunResult{}, ErrComputeNodeNotConnected
	case <-ctx.Done():
		cancelCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		_ = h.CancelRun(cancelCtx, nc.slug, runID, "context canceled")
		cancel()
		return drivers.RunResult{}, ctx.Err()
	}
}

func (h *ComputeNodeWSHub) CancelRun(ctx context.Context, nodeSlug, runID, reason string) error {
	nc, err := h.getLiveConn(nodeSlug)
	if err != nil {
		return err
	}
	params := struct {
		RunID  string `json:"run_id"`
		Reason string `json:"reason,omitempty"`
	}{
		RunID:  strings.TrimSpace(runID),
		Reason: strings.TrimSpace(reason),
	}
	_, err = nc.callRPC(ctx, MethodRunCancel, params)
	return err
}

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

func (h *ComputeNodeWSHub) IsNodeOnline(slug string) bool {
	_, err := h.getLiveConn(slug)
	return err == nil
}

func (h *ComputeNodeWSHub) GetOnlineNode(slug string) (drivers.OnlineComputeNode, bool) {
	nc, err := h.getLiveConn(slug)
	if err != nil {
		return drivers.OnlineComputeNode{}, false
	}
	return nc.snapshot(), true
}

func (h *ComputeNodeWSHub) ListOnlineNodes() []drivers.OnlineComputeNode {
	h.mu.RLock()
	conns := make([]*computeNodeConn, 0, len(h.conns))
	for _, nc := range h.conns {
		conns = append(conns, nc)
	}
	h.mu.RUnlock()

	now := time.Now().UTC()
	out := make([]drivers.OnlineComputeNode, 0, len(conns))
	for _, nc := range conns {
		if now.Sub(nc.sess.lastSeen()) <= h.staleTimeout {
			out = append(out, nc.snapshot())
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Slug < out[j].Slug })
	return out
}

func (h *ComputeNodeWSHub) DisconnectNode(slug string, closeCode int, reason string) bool {
	if h == nil {
		return false
	}
	slug = strings.ToLower(strings.TrimSpace(slug))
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
	onOffline := h.onOffline
	h.mu.Unlock()
	if !ok || nc == nil {
		return false
	}
	nc.close(code, reason)
	if onOffline != nil {
		onOffline(slug, reason)
	}
	return true
}

func (h *ComputeNodeWSHub) DisconnectUser(userID string, closeCode int, reason string) int {
	if h == nil {
		return 0
	}
	userID = strings.ToLower(strings.TrimSpace(userID))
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
	onOffline := h.onOffline
	h.mu.Unlock()

	for _, nc := range targets {
		nc.close(code, reason)
		if onOffline != nil {
			onOffline(nc.slug, reason)
		}
	}
	return len(targets)
}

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
	slug = strings.ToLower(strings.TrimSpace(slug))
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
	if time.Since(nc.sess.lastSeen()) > h.staleTimeout {
		return nil, fmt.Errorf("%w: %s", ErrComputeNodeStale, slug)
	}
	return nc, nil
}

func firstNonEmptyBridge(vals ...string) string {
	for _, v := range vals {
		if strings.TrimSpace(v) != "" {
			return v
		}
	}
	return ""
}

func (h *ComputeNodeWSHub) enqueueCapabilitiesCallback(ctx context.Context, nc *computeNodeConn, snap drivers.OnlineComputeNode) {
	nc.capMu.Lock()
	if nc.capRunning {
		cp := snap
		nc.capPending = &cp
		nc.capMu.Unlock()
		return
	}
	nc.capRunning = true
	nc.capMu.Unlock()

	go func(cur drivers.OnlineComputeNode) {
		for {
			func() {
				defer func() { _ = recover() }()
				h.onCapabilities(ctx, cur)
			}()
			nc.capMu.Lock()
			if nc.capPending == nil {
				nc.capRunning = false
				nc.capMu.Unlock()
				return
			}
			cur = *nc.capPending
			nc.capPending = nil
			nc.capMu.Unlock()
		}
	}(snap)
}

func truncateUTF8Bytes(s string, maxBytes int) string {
	if maxBytes <= 0 {
		return ""
	}
	if len(s) <= maxBytes {
		return s
	}
	cut := maxBytes
	for cut > 0 && !utf8.RuneStart(s[cut]) {
		cut--
	}
	return s[:cut]
}

func nonNilStrings(in []string) []string {
	if in == nil {
		return []string{}
	}
	return in
}
