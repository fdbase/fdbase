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

	"github.com/realchendahuang/fdbase/server/internal/core/conversations"
)

// JSON-RPC 2.0 methods exchanged over `/api/v1/compute-nodes/{slug}/ws`.
const (
	MethodNodeRegisterCapabilities = "node.register_capabilities"
	MethodRunDispatch              = "run.dispatch"
	MethodRunEvent                 = "run.event"
	MethodRunCancel                = "run.cancel"
	MethodRunPermissionRequest     = "run.permission_request"
	MethodLocalLLMProxy            = "local_llm.proxy"

	DefaultComputeNodeStaleTimeout = 15 * time.Second
	DefaultComputeNodePingInterval = 5 * time.Second
	DefaultComputeNodeWriteTimeout = 5 * time.Second
	defaultComputeNodeReadLimit    = 4 << 20 // 4 MiB max WS frame
	defaultComputeNodeQueueSize    = 128

	// Terminal WebSocket close codes signaling Desktop to stop reconnecting and wipe credentials.
	StatusCodeAuthRevoked  websocket.StatusCode = 4401
	StatusCodeUserDisabled websocket.StatusCode = 4403
)

var (
	ErrComputeNodeNotConnected = errors.New("bridge: compute node is not connected")
	ErrComputeNodeAuthFailed   = errors.New("bridge: compute node authentication failed")
	ErrComputeNodeQueueFull    = errors.New("bridge: compute node outbound frame queue is full")
	ErrComputeNodeStale        = errors.New("bridge: compute node heartbeat stale")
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
	InstalledAgents   []conversations.RemoteInstalledAgent `json:"installed_agents,omitempty"`
	LocalModels       []conversations.RemoteLocalModel     `json:"local_models,omitempty"`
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
		if d > 0 && d <= conversations.DefaultACPHITLTimeout {
			h.hitlTimeout = d
		}
	}
}

func WithOnNodeCapabilities(fn func(ctx context.Context, node conversations.OnlineComputeNode)) ComputeNodeHubOption {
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
	Event          conversations.RunEvent
	Payload        json.RawMessage
}

func WithOnExternalRunEvent(fn func(ev ExternalRunEvent)) ComputeNodeHubOption {
	return func(h *ComputeNodeWSHub) { h.onExternalRunEvent = fn }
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
	sess        *wsRPCSession

	metaMu sync.RWMutex
	info   conversations.OnlineComputeNode

	runsMu sync.Mutex
	runs   map[string]*nodeRunSession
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
	cp.ConnectedAt = nc.sess.connectedAt
	cp.LastSeenAt = nc.sess.lastSeen()
	return cp
}

func (nc *computeNodeConn) failAllRuns(reason string) {
	nc.runsMu.Lock()
	for id, rs := range nc.runs {
		rs.finish(conversations.RunResult{}, fmt.Errorf("%w: %s", ErrComputeNodeNotConnected, reason))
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
// compute nodes (`/api/v1/compute-nodes/{slug}/ws`), implementing conversations.NodeDispatchBridge.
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

var _ conversations.NodeDispatchBridge = (*ComputeNodeWSHub)(nil)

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

	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
	if err != nil {
		return fmt.Errorf("bridge: compute node ws accept for %q: %w", slug, err)
	}
	conn.SetReadLimit(defaultComputeNodeReadLimit)

	sess := newWSRPCSession(conn, defaultComputeNodeQueueSize, ErrComputeNodeNotConnected, ErrComputeNodeQueueFull)
	nc := &computeNodeConn{
		slug:        slug,
		ownerUserID: strings.TrimSpace(ownerUserID),
		sess:        sess,
		info: conversations.OnlineComputeNode{
			Slug:        slug,
			Name:        slug,
			ConnectedAt: sess.connectedAt,
			LastSeenAt:  sess.connectedAt,
		},
		runs: make(map[string]*nodeRunSession),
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

	reason, readErr := sess.serve(r.Context(), h.pingInterval, h.staleTimeout, h.writeTimeout,
		func(ctx context.Context, frame wsRPCFrame) {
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
			resRaw, _ := json.Marshal(map[string]any{"ok": true, "slug": nc.slug})
			_ = nc.sess.enqueue(ctx, wsRPCFrame{JSONRPC: JSONRPCVersion, ID: frame.ID, Result: resRaw})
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
			_ = nc.sess.enqueue(ctx, wsRPCFrame{
				JSONRPC: JSONRPCVersion,
				ID:      frame.ID,
				Error:   &wsRPCError{Code: rpcCodeMethodNotFound, Message: fmt.Sprintf("unknown method %q", frame.Method)},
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

	text := extractRunEventText(payloadMap, ev.Payload)
	builtEvent := buildBridgeRunEvent(kind, text, payloadMap, ev.Payload)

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
		obs(ExternalRunEvent{
			NodeSlug:       nc.slug,
			RunID:          strings.TrimSpace(ev.RunID),
			ConversationID: firstNonEmptyBridge(strings.TrimSpace(ev.ConversationID), mapStr(payloadMap, "conversation_id")),
			Seq:            ev.Seq,
			Kind:           kind,
			Event:          builtEvent,
			Payload:        ev.Payload,
		})
		return
	}

	switch kind {
	case "completed", "done":
		rs.finish(conversations.RunResult{ContentMD: text}, nil)
	case "failed", "error":
		msg := firstNonEmptyBridge(mapStr(payloadMap, "error", "message"), "remote compute node run failed")
		rs.finish(conversations.RunResult{}, errors.New(msg))
	default:
		if builtEvent.Type == conversations.RunEventTextDelta {
			if builtEvent.Delta == "" {
				return
			}
			rs.mu.Lock()
			rs.content.WriteString(builtEvent.Delta)
			rs.mu.Unlock()
		}
		if rs.emit != nil {
			rs.emit(builtEvent)
		}
	}
}

func extractRunEventText(payloadMap map[string]any, raw json.RawMessage) string {
	if payloadMap != nil {
		for _, k := range []string{"delta", "text", "content_md", "message"} {
			if s, ok := payloadMap[k].(string); ok && s != "" {
				return s
			}
		}
	}
	var plain string
	if json.Unmarshal(raw, &plain) == nil {
		return plain
	}
	return ""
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
		_ = nc.sess.enqueue(ctx, wsRPCFrame{JSONRPC: JSONRPCVersion, ID: id, Result: resRaw})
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
	type hitlOut struct {
		dec conversations.HITLPermissionDecision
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
		reply(conversations.HITLPermissionDecision{Approved: false, Note: "denied (timeout)"}, conversations.ErrHITLTimeout)
	}
}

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

	rs := &nodeRunSession{runID: runID, emit: emit, approve: approve, doneCh: make(chan struct{})}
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

	var ack struct {
		Status    string `json:"status"`
		ContentMD string `json:"content_md"`
		Text      string `json:"text"`
	}
	_ = json.Unmarshal(rawResult, &ack)
	if !strings.EqualFold(strings.TrimSpace(ack.Status), "dispatched") {
		rs.finish(conversations.RunResult{ContentMD: firstNonEmptyBridge(ack.ContentMD, ack.Text)}, nil)
	}

	select {
	case <-rs.doneCh:
		rs.mu.Lock()
		res, rErr := rs.result, rs.err
		rs.mu.Unlock()
		return res, rErr
	case <-nc.sess.doneCh:
		return conversations.RunResult{}, ErrComputeNodeNotConnected
	case <-ctx.Done():
		cancelCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		_ = h.CancelRun(cancelCtx, nc.slug, runID, "context canceled")
		cancel()
		return conversations.RunResult{}, ctx.Err()
	}
}

func (h *ComputeNodeWSHub) CancelRun(ctx context.Context, nodeSlug, runID, reason string) error {
	nc, err := h.getLiveConn(nodeSlug)
	if err != nil {
		return err
	}
	params := map[string]any{"run_id": strings.TrimSpace(runID)}
	if strings.TrimSpace(reason) != "" {
		params["reason"] = strings.TrimSpace(reason)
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

func (h *ComputeNodeWSHub) GetOnlineNode(slug string) (conversations.OnlineComputeNode, bool) {
	nc, err := h.getLiveConn(slug)
	if err != nil {
		return conversations.OnlineComputeNode{}, false
	}
	return nc.snapshot(), true
}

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
	if time.Since(nc.sess.lastSeen()) > h.staleTimeout {
		return nil, fmt.Errorf("%w: %s", ErrComputeNodeStale, slug)
	}
	return nc, nil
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
