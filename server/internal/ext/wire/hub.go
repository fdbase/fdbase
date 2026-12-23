package wire

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

var reWirePluginSlug = regexp.MustCompile(`^[a-z][a-z0-9-]{0,46}[a-z0-9]$|^[a-z]$`)

func isValidWireSlug(slug string) bool {
	return slug != "" && !strings.Contains(slug, "--") && reWirePluginSlug.MatchString(slug)
}

var (
	// ErrPluginOffline is returned when no active wire Peer is connected for the target slug.
	ErrPluginOffline = errors.New("wire: plugin peer is not connected")
)

// HubOptions configures a unified ext/wire v2 Hub.
type HubOptions struct {
	// Handler handles incoming plugin -> host RPC calls (after plugin.register handling).
	Handler HandlerFunc
	// OnConnect is invoked whenever a plugin completes registration (or connects with an authenticated slug).
	OnConnect func(slug string, peer *Peer, params *RegisterParams)
	// OnHealth is invoked whenever a plugin sends a `plugin.health` (or channel.health/node.health) heartbeat.
	OnHealth func(slug string, peer *Peer, status extsdk.HealthStatus)
	// OnDisconnect is invoked when a registered plugin peer disconnects.
	OnDisconnect func(slug string, peer *Peer)
}

// Hub is the single unified out-of-process plugin hub supporting both Reverse WS
// and Unix Domain Socket (UDS) transports under Framed JSON-RPC 2.0 wire v2.
type Hub struct {
	handler      HandlerFunc
	onConnect    func(slug string, peer *Peer, params *RegisterParams)
	onHealth     func(slug string, peer *Peer, status extsdk.HealthStatus)
	onDisconnect func(slug string, peer *Peer)

	mu         sync.RWMutex
	peers      map[string]*Peer // pluginSlug -> active Peer
	allPeers   map[*Peer]struct{}
	peerMeta   map[*Peer]*RegisterParams
	lastHealth map[string]extsdk.HealthStatus
	binding    *runtimeBinding
	closed     bool
}

// NewHub creates a unified wire v2 Hub.
func NewHub(opts HubOptions) *Hub {
	return &Hub{
		handler:      opts.Handler,
		onConnect:    opts.OnConnect,
		onHealth:     opts.OnHealth,
		onDisconnect: opts.OnDisconnect,
		peers:        make(map[string]*Peer),
		allPeers:     make(map[*Peer]struct{}),
		peerMeta:     make(map[*Peer]*RegisterParams),
		lastHealth:   make(map[string]extsdk.HealthStatus),
	}
}

// AttachTransport wraps a newly accepted UDS or Reverse WS transport into a managed Peer.
func (h *Hub) AttachTransport(tr Transport, opts PeerOptions) *Peer {
	var peerRef *Peer
	userHandler := opts.Handler
	if userHandler == nil {
		userHandler = h.handler
	}

	peerOpts := opts
	peerOpts.Handler = func(ctx context.Context, method string, params json.RawMessage, attachments []AttachmentRef) (json.RawMessage, []AttachmentRef, error) {
		norm := NormalizeMethod(method)
		if norm == MethodPluginRegister {
			return h.handleRegister(peerRef, params)
		}
		if norm == MethodPluginHealth {
			return h.handleHealthReport(peerRef, params)
		}
		if userHandler != nil {
			return userHandler(ctx, method, params, attachments)
		}
		return nil, nil, &RPCError{Code: CodeMethodNotFound, Message: fmt.Sprintf("unhandled method %q", method)}
	}
	userOnClose := opts.OnClose
	peerOpts.OnClose = func(p *Peer) {
		h.detachPeer(p)
		if userOnClose != nil {
			userOnClose(p)
		}
	}

	peerRef = newPeer(tr, peerOpts)

	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		_ = peerRef.Close()
		return peerRef
	}
	h.allPeers[peerRef] = struct{}{}
	if opts.PluginSlug != "" {
		if prev, exists := h.peers[opts.PluginSlug]; exists && prev != peerRef {
			go func(old *Peer) { _ = old.Close() }(prev)
		}
		h.peers[opts.PluginSlug] = peerRef
	}
	h.mu.Unlock()

	peerRef.start()

	if opts.PluginSlug != "" && h.onConnect != nil {
		h.onConnect(opts.PluginSlug, peerRef, nil)
	}
	return peerRef
}

func (h *Hub) handleRegister(peer *Peer, rawParams json.RawMessage) (json.RawMessage, []AttachmentRef, error) {
	var params RegisterParams
	if len(rawParams) > 0 {
		if err := json.Unmarshal(rawParams, &params); err != nil {
			return nil, nil, &RPCError{Code: CodeInvalidParams, Message: "invalid register params"}
		}
	}

	reqSlug := params.ResolvedSlug()
	pinned := ""
	if peer != nil {
		pinned = strings.TrimSpace(peer.PinnedSlug())
	}

	var slug string
	if pinned != "" {
		if reqSlug != "" && reqSlug != pinned {
			return nil, nil, &RPCError{
				Code:    CodeInvalidParams,
				Message: fmt.Sprintf("plugin_slug %q does not match pinned slug %q", reqSlug, pinned),
			}
		}
		slug = pinned
	} else {
		slug = reqSlug
		if slug == "" && peer != nil {
			slug = strings.TrimSpace(peer.PluginSlug())
		}
	}
	if !isValidWireSlug(slug) {
		return nil, nil, &RPCError{Code: CodeInvalidParams, Message: fmt.Sprintf("invalid plugin_slug %q", slug)}
	}
	params.PluginSlug = slug

	h.mu.RLock()
	binding := h.binding
	h.mu.RUnlock()

	if err := validateRegisterParams(slug, &params, binding != nil); err != nil {
		return nil, nil, &RPCError{Code: CodeInvalidParams, Message: err.Error()}
	}
	if peer != nil && !peer.PinPluginSlug(slug) {
		return nil, nil, &RPCError{Code: CodeInvalidParams, Message: fmt.Sprintf("plugin_slug %q does not match pinned slug", slug)}
	}

	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		return nil, nil, &RPCError{Code: CodeInternalError, Message: "wire hub closed"}
	}
	var prev *Peer
	if old, exists := h.peers[slug]; exists && old != peer {
		prev = old
	}
	h.peers[slug] = peer
	paramsCopy := params
	h.peerMeta[peer] = &paramsCopy
	binding = h.binding
	h.mu.Unlock()

	if prev != nil {
		if binding != nil {
			binding.unmountPeer(prev)
		}
		go func(old *Peer) { _ = old.Close() }(prev)
	}

	if binding != nil {
		if err := binding.mountPeer(slug, peer, &paramsCopy); err != nil {
			h.mu.Lock()
			if h.peers[slug] == peer {
				delete(h.peers, slug)
			}
			delete(h.peerMeta, peer)
			h.mu.Unlock()
			return nil, nil, &RPCError{Code: CodeInvalidParams, Message: err.Error()}
		}
	}

	if h.onConnect != nil {
		h.onConnect(slug, peer, &params)
	}

	res, err := json.Marshal(RegisterResult{
		Accepted:        true,
		PluginSlug:      slug,
		ProtocolVersion: WireProtocolVersion,
	})
	return res, nil, err
}

func (h *Hub) handleHealthReport(peer *Peer, rawParams json.RawMessage) (json.RawMessage, []AttachmentRef, error) {
	var params HealthReportParams
	trimmed := bytes.TrimSpace(rawParams)
	if len(trimmed) > 0 && !bytes.Equal(trimmed, []byte("null")) {
		if err := json.Unmarshal(trimmed, &params); err != nil {
			return nil, nil, &RPCError{Code: CodeInvalidParams, Message: "invalid health params"}
		}
	}

	peerSlug := ""
	if peer != nil {
		peerSlug = strings.TrimSpace(peer.PluginSlug())
		if peerSlug == "" {
			peerSlug = strings.TrimSpace(peer.PinnedSlug())
		}
	}
	reqSlug := strings.TrimSpace(params.PluginSlug)
	if peerSlug != "" && reqSlug != "" && reqSlug != peerSlug {
		return nil, nil, &RPCError{Code: CodeInvalidParams, Message: fmt.Sprintf("health plugin_slug %q does not match registered slug %q", reqSlug, peerSlug)}
	}
	slug := peerSlug
	if slug == "" {
		slug = reqSlug
	}

	now := time.Now().UTC()
	healthy := true
	if params.Healthy != nil {
		healthy = *params.Healthy
	}
	state := strings.TrimSpace(params.State)
	if state == "" {
		if healthy {
			state = "ready"
		} else {
			state = "unhealthy"
		}
	}
	var details map[string]string
	if len(params.Details) > 0 {
		details = make(map[string]string, len(params.Details))
		for k, v := range params.Details {
			details[k] = v
		}
	}
	status := extsdk.HealthStatus{
		Healthy:   healthy,
		State:     state,
		Message:   strings.TrimSpace(params.Message),
		CheckedAt: now,
		Details:   details,
	}

	if slug != "" {
		h.mu.Lock()
		if !h.closed {
			h.lastHealth[slug] = status
		}
		h.mu.Unlock()
	}

	if h.onHealth != nil {
		h.onHealth(slug, peer, status)
	}

	res, err := json.Marshal(HealthAckResult{
		OK:         true,
		PluginSlug: slug,
		ReceivedAt: now,
	})
	return res, nil, err
}

// LastReportedHealth returns the latest health status pushed by slug via `plugin.health` heartbeat.
func (h *Hub) LastReportedHealth(slug string) (extsdk.HealthStatus, bool) {
	h.mu.RLock()
	st, ok := h.lastHealth[slug]
	h.mu.RUnlock()
	if ok && len(st.Details) > 0 {
		cp := make(map[string]string, len(st.Details))
		for k, v := range st.Details {
			cp[k] = v
		}
		st.Details = cp
	}
	return st, ok
}

func (h *Hub) detachPeer(peer *Peer) {
	slug := peer.PluginSlug()
	wasCurrent := false

	h.mu.Lock()
	delete(h.allPeers, peer)
	delete(h.peerMeta, peer)
	if slug != "" && h.peers[slug] == peer {
		delete(h.peers, slug)
		delete(h.lastHealth, slug)
		wasCurrent = true
	}
	binding := h.binding
	h.mu.Unlock()

	if binding != nil {
		binding.unmountPeer(peer)
	}

	if wasCurrent && h.onDisconnect != nil {
		h.onDisconnect(slug, peer)
	}
}

// PeerRegistration returns the last RegisterParams received for the active peer of slug.
func (h *Hub) PeerRegistration(slug string) (RegisterParams, bool) {
	h.mu.RLock()
	p, ok := h.peers[slug]
	if !ok {
		h.mu.RUnlock()
		return RegisterParams{}, false
	}
	meta, hasMeta := h.peerMeta[p]
	h.mu.RUnlock()
	if !hasMeta || meta == nil {
		return RegisterParams{PluginSlug: slug}, true
	}
	return *meta, true
}

// GetPeer returns the active Peer for slug, if connected.
func (h *Hub) GetPeer(slug string) (*Peer, bool) {
	h.mu.RLock()
	p, ok := h.peers[slug]
	h.mu.RUnlock()
	return p, ok
}

// ConnectedSlugs returns a sorted list of currently connected plugin slugs.
func (h *Hub) ConnectedSlugs() []string {
	h.mu.RLock()
	defer h.mu.RUnlock()
	out := make([]string, 0, len(h.peers))
	for slug := range h.peers {
		out = append(out, slug)
	}
	sort.Strings(out)
	return out
}

// Call invokes an RPC method on the connected plugin identified by slug.
func (h *Hub) Call(ctx context.Context, slug, method string, params json.RawMessage, attachments ...AttachmentRef) (json.RawMessage, []AttachmentRef, error) {
	p, ok := h.GetPeer(slug)
	if !ok {
		return nil, nil, fmt.Errorf("%w: %q", ErrPluginOffline, slug)
	}
	return p.Call(ctx, method, params, attachments...)
}

// Notify sends a one-way notification to the connected plugin identified by slug.
func (h *Hub) Notify(ctx context.Context, slug, method string, params json.RawMessage, attachments ...AttachmentRef) error {
	p, ok := h.GetPeer(slug)
	if !ok {
		return fmt.Errorf("%w: %q", ErrPluginOffline, slug)
	}
	return p.Notify(ctx, method, params, attachments...)
}

// CheckHealth probes `plugin.health` on slug and translates the response into extsdk.HealthStatus.
func (h *Hub) CheckHealth(ctx context.Context, slug string) extsdk.HealthStatus {
	now := time.Now().UTC()
	raw, _, err := h.Call(ctx, slug, MethodPluginHealth, nil)
	if err != nil {
		return extsdk.HealthStatus{
			Healthy:   false,
			State:     "unhealthy",
			Message:   err.Error(),
			CheckedAt: now,
		}
	}
	var st extsdk.HealthStatus
	if len(raw) > 0 {
		_ = json.Unmarshal(raw, &st)
	}
	if st.State == "" {
		st.Healthy = true
		st.State = "ready"
	}
	if st.CheckedAt.IsZero() {
		st.CheckedAt = now
	}
	return st
}

// Close closes every connected Peer managed by this Hub and disposes all bound Cordis Scopes.
func (h *Hub) Close() error {
	h.mu.Lock()
	h.closed = true
	peers := make([]*Peer, 0, len(h.allPeers))
	for p := range h.allPeers {
		peers = append(peers, p)
	}
	h.peers = make(map[string]*Peer)
	h.allPeers = make(map[*Peer]struct{})
	h.peerMeta = make(map[*Peer]*RegisterParams)
	h.lastHealth = make(map[string]extsdk.HealthStatus)
	binding := h.binding
	h.mu.Unlock()

	var errs []error
	for _, p := range peers {
		if err := p.Close(); err != nil {
			errs = append(errs, err)
		}
	}
	if binding != nil {
		if err := binding.closeAll(); err != nil {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}
