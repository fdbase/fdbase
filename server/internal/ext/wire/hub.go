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

	"github.com/fdbase/fdbase/server/pkg/extsdk"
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
	// HostRPC optionally installs the security-gated Host-RPC gateway for event.emit and host.* primitives.
	HostRPC *HostRPCGateway
	// OnConnect is invoked whenever a plugin completes registration (or connects with an authenticated slug).
	OnConnect func(slug string, peer *Peer, params *RegisterParams)
	// OnHealth is invoked whenever a plugin sends a `plugin.health` heartbeat.
	OnHealth func(slug string, peer *Peer, status extsdk.HealthStatus)
	// OnDisconnect is invoked when a registered plugin peer disconnects.
	OnDisconnect func(slug string, peer *Peer)
	// EventPublisher optionally receives validated plugin -> host `event.publish` domain events
	// in addition to (or when unbound from) the Cordis Container EventBus.
	EventPublisher func(ctx context.Context, pluginSlug string, evt *extsdk.DomainEvent) error
	// ApprovalCreator creates persistent L1 `core/approvals` requests for plugin -> host `approval.create`.
	ApprovalCreator func(ctx context.Context, pluginSlug string, req extsdk.ApprovalCreateRequest) (*extsdk.ApprovalCreateResponse, error)
	// ApprovalOwnerResolver resolves originating (pluginSlug, orgID) from persistent storage (PG approval_requests.context_summary)
	// when the in-memory approvalOwners cache misses after host restart or cross-replica HA failover.
	ApprovalOwnerResolver func(ctx context.Context, approvalID string) (pluginSlug string, orgID string, ok bool)
	// ApprovalDecidedEnqueuer enqueues durable delivery (PG outbox / ha.ControlBus) when a plugin peer is offline.
	ApprovalDecidedEnqueuer func(ctx context.Context, pluginSlug string, note extsdk.ApprovalDecidedNotification) error
}

// PeerMethodHandler handles a specific plugin -> host RPC method while receiving the authenticated *Peer.
type PeerMethodHandler func(ctx context.Context, peer *Peer, params json.RawMessage, attachments []AttachmentRef) (json.RawMessage, []AttachmentRef, error)

// ApprovalOwnershipRecord persists the originating plugin slug and tenant org for a wire-created approval.
type ApprovalOwnershipRecord struct {
	ApprovalID string
	PluginSlug string
	OrgID      string
	Kind       string
}

// ApprovalOwnerStore persists wire approval ownership across control-plane restarts and HA replicas.
type ApprovalOwnerStore interface {
	SaveApprovalOwner(ctx context.Context, rec ApprovalOwnershipRecord) error
	LookupApprovalOwner(ctx context.Context, approvalID string) (ApprovalOwnershipRecord, bool, error)
	DeleteApprovalOwner(ctx context.Context, approvalID string) error
	DeleteApprovalOwnersByPlugin(ctx context.Context, pluginSlug string) error
}

// DefaultReconnectGraceWindow is the default HTTP 503 Retry-After window for known managed/bootstrapped sidecars.
const DefaultReconnectGraceWindow = 30 * time.Second

// Hub is the single unified out-of-process plugin hub supporting both Reverse WS
// and Unix Domain Socket (UDS) transports under Framed JSON-RPC 2.0 wire v2.
type Hub struct {
	handler      HandlerFunc
	onConnect    func(slug string, peer *Peer, params *RegisterParams)
	onHealth     func(slug string, peer *Peer, status extsdk.HealthStatus)
	onDisconnect func(slug string, peer *Peer)

	regMu                   sync.Mutex
	mu                      sync.RWMutex
	peers                   map[string]*Peer // pluginSlug -> active Peer
	allPeers                map[*Peer]struct{}
	peerMeta                map[*Peer]*RegisterParams
	lastHealth              map[string]extsdk.HealthStatus
	knownPlugins            map[string]time.Duration // slug -> reconnect 503 grace window
	peerMethodHandlers      map[string]PeerMethodHandler
	approvalOwners          map[string]string // approvalID -> originating pluginSlug
	approvalOrgs            map[string]string // approvalID -> originating orgID (optional)
	pendingApprovals        map[string][]extsdk.ApprovalDecidedNotification
	approvalStore           ApprovalOwnerStore
	clusterBridge           *ClusterBridge
	eventPublisher          func(ctx context.Context, pluginSlug string, evt *extsdk.DomainEvent) error
	approvalCreator         func(ctx context.Context, pluginSlug string, req extsdk.ApprovalCreateRequest) (*extsdk.ApprovalCreateResponse, error)
	approvalOwnerResolver   func(ctx context.Context, approvalID string) (string, string, bool)
	approvalDecidedEnqueuer func(ctx context.Context, pluginSlug string, note extsdk.ApprovalDecidedNotification) error
	binding                 *runtimeBinding
	hostRPC                 *HostRPCGateway
	activator               *DemandActivator
	closed                  bool

	publishRateMu sync.Mutex
	publishTimes  map[string][]time.Time
}

// NewHub creates a unified wire v2 Hub.
func NewHub(opts HubOptions) *Hub {
	return &Hub{
		handler:                 opts.Handler,
		onConnect:               opts.OnConnect,
		onHealth:                opts.OnHealth,
		onDisconnect:            opts.OnDisconnect,
		hostRPC:                 opts.HostRPC,
		peers:                   make(map[string]*Peer),
		allPeers:                make(map[*Peer]struct{}),
		peerMeta:                make(map[*Peer]*RegisterParams),
		lastHealth:              make(map[string]extsdk.HealthStatus),
		knownPlugins:            make(map[string]time.Duration),
		peerMethodHandlers:      make(map[string]PeerMethodHandler),
		approvalOwners:          make(map[string]string),
		approvalOrgs:            make(map[string]string),
		pendingApprovals:        make(map[string][]extsdk.ApprovalDecidedNotification),
		eventPublisher:          opts.EventPublisher,
		approvalCreator:         opts.ApprovalCreator,
		approvalOwnerResolver:   opts.ApprovalOwnerResolver,
		approvalDecidedEnqueuer: opts.ApprovalDecidedEnqueuer,
		publishTimes:            make(map[string][]time.Time),
	}
}

// SetMethodHandler registers (or clears when fn is nil) a peer-aware RPC method handler on Hub
// (used to bridge `channel.inbound` / `channel.ping` / `channel.health` onto unified WireHub).
func (h *Hub) SetMethodHandler(method string, fn PeerMethodHandler) {
	if h == nil {
		return
	}
	m := strings.TrimSpace(method)
	if m == "" {
		return
	}
	h.mu.Lock()
	if fn == nil {
		delete(h.peerMethodHandlers, m)
	} else {
		h.peerMethodHandlers[m] = fn
	}
	h.mu.Unlock()
}

// SetApprovalOwnerStore attaches persistent PG-backed approval ownership tracking.
func (h *Hub) SetApprovalOwnerStore(store ApprovalOwnerStore) {
	if h == nil {
		return
	}
	h.mu.Lock()
	h.approvalStore = store
	h.mu.Unlock()
}

// MarkKnownPlugin marks slug as an installed/provisioned sidecar so transient disconnects
// return `503 Service Unavailable` (`Retry-After: 2`) instead of `404 Not Found`.
func (h *Hub) MarkKnownPlugin(slug string, graceWindow time.Duration) {
	if h == nil {
		return
	}
	s := strings.TrimSpace(slug)
	if s == "" {
		return
	}
	if graceWindow <= 0 {
		graceWindow = DefaultReconnectGraceWindow
	}
	h.mu.Lock()
	h.knownPlugins[s] = graceWindow
	h.mu.Unlock()
}

// UnmarkKnownPlugin removes slug from known sidecars (e.g. on explicit uninstall/stop) and
// immediately clears any active reconnect 503 grace window so routes return 404.
func (h *Hub) UnmarkKnownPlugin(slug string) {
	if h == nil {
		return
	}
	s := strings.TrimSpace(slug)
	h.mu.Lock()
	delete(h.knownPlugins, s)
	for aid, owner := range h.approvalOwners {
		if owner == s {
			delete(h.approvalOwners, aid)
			delete(h.approvalOrgs, aid)
		}
	}
	binding := h.binding
	store := h.approvalStore
	h.mu.Unlock()
	if binding != nil && binding.container != nil && binding.container.Router() != nil {
		binding.container.Router().ClearReconnecting(s)
	}
	if store != nil && s != "" {
		_ = store.DeleteApprovalOwnersByPlugin(context.Background(), s)
	}
}

// SetDemandActivator attaches a Scale-to-Zero DemandActivator to Hub so hibernated plugins
// wake automatically on first RPC and notify activation upon plugin.register.
func (h *Hub) SetDemandActivator(a *DemandActivator) {
	if h == nil {
		return
	}
	h.mu.Lock()
	h.activator = a
	h.mu.Unlock()
}

// ResolvePeer returns an active *Peer for slug, transparently waking a Scale-to-Zero
// hibernated plugin if a DemandActivator is attached.
func (h *Hub) ResolvePeer(ctx context.Context, slug string) (*Peer, error) {
	if h == nil {
		return nil, fmt.Errorf("%w: %q", ErrPluginOffline, slug)
	}
	if p, ok := h.GetPeer(slug); ok && p != nil && !p.IsClosed() {
		return p, nil
	}
	h.mu.RLock()
	act := h.activator
	h.mu.RUnlock()
	if act != nil {
		return act.EnsureAwake(ctx, slug)
	}
	return nil, fmt.Errorf("%w: %q", ErrPluginOffline, slug)
}

// SetHostRPC attaches (or replaces) the security-gated HostRPCGateway for incoming event.emit and host.* RPCs.
func (h *Hub) SetHostRPC(gw *HostRPCGateway) {
	if h == nil {
		return
	}
	h.mu.Lock()
	h.hostRPC = gw
	h.mu.Unlock()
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
		if method == MethodPluginRegister {
			return h.handleRegister(ctx, peerRef, params)
		}
		if method == MethodPluginHealth {
			return h.handleHealthReport(peerRef, params)
		}
		if method == MethodEventPublish {
			return h.handleEventPublish(ctx, peerRef, params)
		}
		if method == MethodApprovalCreate {
			return h.handleApprovalCreate(ctx, peerRef, params)
		}
		if IsHostRPCMethod(method) {
			h.mu.RLock()
			gw := h.hostRPC
			h.mu.RUnlock()
			if gw != nil {
				return gw.HandlePeerRPC(ctx, h, peerRef, method, params, attachments)
			}
		}
		h.mu.RLock()
		pmh := h.peerMethodHandlers[method]
		h.mu.RUnlock()
		if pmh != nil {
			return pmh(ctx, peerRef, params, attachments)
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
	// Start reader/writer goroutines (and wg.Add) before releasing h.mu so a concurrent
	// Hub.Close() grabbing peerRef from h.allPeers can never race wg.Wait() against wg.Add().
	peerRef.start()
	h.mu.Unlock()

	if opts.PluginSlug != "" && h.onConnect != nil {
		h.onConnect(opts.PluginSlug, peerRef, nil)
	}
	return peerRef
}

func (h *Hub) handleRegister(ctx context.Context, peer *Peer, rawParams json.RawMessage) (json.RawMessage, []AttachmentRef, error) {
	if peer == nil || peer.IsClosed() || (ctx != nil && ctx.Err() != nil) {
		return nil, nil, &RPCError{Code: CodeCanceled, Message: "peer closed during registration"}
	}
	var params RegisterParams
	if len(rawParams) > 0 {
		if err := json.Unmarshal(rawParams, &params); err != nil {
			return nil, nil, &RPCError{Code: CodeInvalidParams, Message: "invalid register params"}
		}
	}

	reqSlug := params.ResolvedSlug()
	pinned := strings.TrimSpace(peer.PinnedSlug())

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
		if slug == "" {
			slug = strings.TrimSpace(peer.PluginSlug())
		}
	}
	if !isValidWireSlug(slug) {
		return nil, nil, &RPCError{Code: CodeInvalidParams, Message: fmt.Sprintf("invalid plugin_slug %q", slug)}
	}
	params.PluginSlug = slug

	h.mu.RLock()
	binding := h.binding
	closed := h.closed
	h.mu.RUnlock()
	if closed {
		return nil, nil, &RPCError{Code: CodeInternalError, Message: "wire hub closed"}
	}

	if err := validateRegisterParams(slug, &params, binding != nil); err != nil {
		return nil, nil, &RPCError{Code: CodeInvalidParams, Message: err.Error()}
	}

	// Discover tools (if needed) BEFORE acquiring regMu or disturbing any healthy existing peer.
	var tools []extsdk.ToolSpec
	if binding != nil {
		tools = collectPeerTools(ctx, peer, &params, binding.toolListTimeout)
		for i, spec := range tools {
			if err := spec.Validate(); err != nil {
				return nil, nil, &RPCError{Code: CodeInvalidParams, Message: fmt.Sprintf("tools[%d]: %v", i, err)}
			}
		}
	}

	if peer.IsClosed() || (ctx != nil && ctx.Err() != nil) {
		return nil, nil, &RPCError{Code: CodeCanceled, Message: "peer closed during registration"}
	}

	h.regMu.Lock()
	defer h.regMu.Unlock()

	if peer.IsClosed() || (ctx != nil && ctx.Err() != nil) {
		return nil, nil, &RPCError{Code: CodeCanceled, Message: "peer closed during registration"}
	}

	h.mu.RLock()
	if h.closed {
		h.mu.RUnlock()
		return nil, nil, &RPCError{Code: CodeInternalError, Message: "wire hub closed"}
	}
	binding = h.binding
	prev := h.peers[slug]
	if prev == peer {
		prev = nil
	}
	prevMeta := h.peerMeta[prev]
	h.mu.RUnlock()

	// Pre-flight conflict check against tools owned by OTHER plugins before unmounting healthy prev.
	if binding != nil && binding.container != nil {
		for _, spec := range tools {
			if existing, ok := binding.container.Tools().Lookup(spec.Name); ok && existing.PluginSlug != slug {
				return nil, nil, &RPCError{
					Code:    CodeInvalidParams,
					Message: fmt.Sprintf("wire: register tool %q: tool already owned by plugin %q", spec.Name, existing.PluginSlug),
				}
			}
		}
	}

	if !peer.PinPluginSlug(slug) {
		return nil, nil, &RPCError{Code: CodeInvalidParams, Message: fmt.Sprintf("plugin_slug %q does not match pinned slug", slug)}
	}

	paramsCopy := params

	// Mount replacement scope BEFORE killing prev so a failed mount never tears down a healthy prev peer.
	if binding != nil {
		var prevWasMounted bool
		if prev != nil {
			prevWasMounted = binding.unmountPeer(prev)
		}
		if err := binding.mountPeerWithTools(ctx, slug, peer, &paramsCopy, tools); err != nil {
			binding.unmountPeer(peer)
			if prev != nil && prevWasMounted && !prev.IsClosed() && prevMeta != nil {
				_ = binding.mountPeer(context.Background(), slug, prev, prevMeta)
			}
			return nil, nil, &RPCError{Code: CodeInvalidParams, Message: err.Error()}
		}
	}

	h.mu.Lock()
	hubClosed := h.closed
	if hubClosed || peer.IsClosed() || (ctx != nil && ctx.Err() != nil) {
		h.mu.Unlock()
		if binding != nil {
			binding.unmountPeer(peer)
			if !hubClosed && prev != nil && !prev.IsClosed() && prevMeta != nil {
				_ = binding.mountPeer(context.Background(), slug, prev, prevMeta)
			}
		}
		if hubClosed {
			return nil, nil, &RPCError{Code: CodeInternalError, Message: "wire hub closed"}
		}
		return nil, nil, &RPCError{Code: CodeCanceled, Message: "peer closed during registration"}
	}
	h.peers[slug] = peer
	h.peerMeta[peer] = &paramsCopy
	act := h.activator
	cb := h.clusterBridge
	DefaultMetrics.ActivePeers.Store(int64(len(h.peers)))
	h.mu.Unlock()

	if act != nil {
		act.NotifyConnected(slug)
	}

	if prev != nil {
		go func(old *Peer) { _ = old.Close() }(prev)
	}

	if cb != nil {
		cb.onLocalPeerRegistered(ctx, slug, &paramsCopy, tools)
	}
	if h.onConnect != nil {
		h.onConnect(slug, peer, &params)
	}
	go h.flushPendingApprovals(slug, peer)

	res, err := json.Marshal(RegisterResult{
		Accepted:        true,
		PluginSlug:      slug,
		ProtocolVersion: WireProtocolVersion,
	})
	return res, nil, err
}

func (h *Hub) handleHealthReport(peer *Peer, rawParams json.RawMessage) (json.RawMessage, []AttachmentRef, error) {
	if peer == nil {
		return nil, nil, &RPCError{Code: CodeInvalidRequest, Message: "plugin must register before reporting health"}
	}
	var params HealthReportParams
	trimmed := bytes.TrimSpace(rawParams)
	if len(trimmed) > 0 && !bytes.Equal(trimmed, []byte("null")) {
		if err := json.Unmarshal(trimmed, &params); err != nil {
			return nil, nil, &RPCError{Code: CodeInvalidParams, Message: "invalid health params"}
		}
	}

	peerSlug := strings.TrimSpace(peer.PluginSlug())
	if peerSlug == "" {
		return nil, nil, &RPCError{Code: CodeInvalidRequest, Message: "plugin must register before reporting health"}
	}
	reqSlug := strings.TrimSpace(params.PluginSlug)
	if reqSlug != "" && reqSlug != peerSlug {
		return nil, nil, &RPCError{Code: CodeInvalidParams, Message: fmt.Sprintf("health plugin_slug %q does not match registered slug %q", reqSlug, peerSlug)}
	}
	slug := peerSlug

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

	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		return nil, nil, &RPCError{Code: CodeInternalError, Message: "wire hub closed"}
	}
	if h.peers[slug] != peer {
		h.mu.Unlock()
		return nil, nil, &RPCError{Code: CodeInvalidRequest, Message: "unregistered peer cannot report health"}
	}
	h.lastHealth[slug] = status
	cb := h.clusterBridge
	h.mu.Unlock()

	if cb != nil {
		cb.onLocalPeerHealth(slug, status)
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
	var (
		meta        *RegisterParams
		graceWindow time.Duration
		hubClosed   bool
		cb          *ClusterBridge
	)

	h.mu.Lock()
	hubClosed = h.closed
	meta = h.peerMeta[peer]
	delete(h.allPeers, peer)
	delete(h.peerMeta, peer)
	if slug != "" && h.peers[slug] == peer {
		delete(h.peers, slug)
		delete(h.lastHealth, slug)
		wasCurrent = true
		graceWindow = h.knownPlugins[slug]
	}
	binding := h.binding
	cb = h.clusterBridge
	h.mu.Unlock()

	if binding != nil {
		binding.unmountPeer(peer)
		if wasCurrent && !hubClosed && graceWindow > 0 && binding.container != nil && binding.container.Router() != nil {
			if hasCapTag(meta, MethodHTTPInvoke, MethodHTTPStreamOpen, "http.route", "http") {
				binding.container.Router().MarkReconnecting(slug, "/api/v1/ext/routes/"+slug, graceWindow)
			}
			if hasStaticAssetsCapability(slug, meta) {
				binding.container.Router().MarkReconnecting(slug, "/apps/"+slug, graceWindow)
			}
		}
	}

	if wasCurrent && cb != nil && !hubClosed {
		cb.onLocalPeerDisconnected(slug)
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

// Call invokes an RPC method on the connected plugin identified by slug (or forwards via
// WireClusterBridge when the sidecar is connected to a peer HA replica).
func (h *Hub) Call(ctx context.Context, slug, method string, params json.RawMessage, attachments ...AttachmentRef) (json.RawMessage, []AttachmentRef, error) {
	p, ok := h.GetPeer(slug)
	if ok {
		return p.Call(ctx, method, params, attachments...)
	}
	h.mu.RLock()
	cb := h.clusterBridge
	h.mu.RUnlock()
	if cb != nil {
		if res, att, handled, err := cb.ForwardRPC(ctx, slug, method, params, attachments...); handled {
			return res, att, err
		}
	}
	return nil, nil, fmt.Errorf("%w: %q", ErrPluginOffline, slug)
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
	return decodeHealthStatus(raw, now)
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
	h.approvalOwners = make(map[string]string)
	binding := h.binding
	cb := h.clusterBridge
	h.mu.Unlock()

	var errs []error
	if cb != nil {
		if err := cb.Close(); err != nil {
			errs = append(errs, err)
		}
	}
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
