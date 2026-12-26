package wire

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"path"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/ext/registry"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// BindOptions configures automatic Cordis Scope + ext/registry lifecycle integration
// for out-of-process plugins connecting to a wire v2 Hub.
type BindOptions struct {
	// Container is the Cordis runtime Container whose RootScope forks a per-peer Scope.
	Container *extruntime.Container
	// Registry optionally tracks connected external plugin manifests and health probes.
	Registry *registry.Registry
	// ToolListTimeout bounds the optional `tool.list` discovery RPC during registration.
	ToolListTimeout time.Duration
	// OnMount is invoked after a peer's Scope has registered its capabilities.
	OnMount func(slug string, scope *extruntime.Scope, params *RegisterParams)
	// OnUnmount is invoked after a disconnected peer's Scope has been disposed.
	OnUnmount func(slug string)
	// PrincipalResolver optionally resolves the authenticated extsdk.Principal for incoming
	// /api/v1/ext/routes/<slug> requests before forwarding via http.invoke. When nil or returning
	// ok=false, the proxy falls back to extsdk.PrincipalFromContext(r.Context()).
	PrincipalResolver func(r *http.Request) (extsdk.Principal, bool)
	// EventPublisher optionally receives validated plugin -> host `event.publish` domain events.
	EventPublisher func(ctx context.Context, pluginSlug string, evt *extsdk.DomainEvent) error
	// ApprovalCreator creates persistent L1 `core/approvals` requests for plugin -> host `approval.create`.
	ApprovalCreator func(ctx context.Context, pluginSlug string, req extsdk.ApprovalCreateRequest) (*extsdk.ApprovalCreateResponse, error)
}

type runtimeBinding struct {
	container         *extruntime.Container
	reg               *registry.Registry
	toolListTimeout   time.Duration
	onMount           func(slug string, scope *extruntime.Scope, params *RegisterParams)
	onUnmount         func(slug string)
	principalResolver func(r *http.Request) (extsdk.Principal, bool)
	hookScope         *extruntime.Scope

	mu     sync.Mutex
	scopes map[*Peer]*peerScopeEntry
}

type peerScopeEntry struct {
	slug  string
	scope *extruntime.Scope
}

// BindRuntime attaches Cordis Scope and ext/registry lifecycle management to Hub.
// When any external plugin completes `plugin.register` (over UDS or Reverse WS),
// Hub forks a dedicated Cordis Scope, mounts its manifest, tools (`tool.invoke` / `tool.call`),
// search provider (`search.query`), resource resolver (`resource.resolve`), UI slots,
// and event subscriptions (`event.deliver`).
// On disconnect or Hub.Close, the peer's Scope is immediately disposed in strict LIFO order.
func (h *Hub) BindRuntime(opts BindOptions) {
	if h == nil {
		return
	}
	timeout := opts.ToolListTimeout
	if timeout <= 0 {
		timeout = 2 * time.Second
	}
	b := &runtimeBinding{
		container:         opts.Container,
		reg:               opts.Registry,
		toolListTimeout:   timeout,
		onMount:           opts.OnMount,
		onUnmount:         opts.OnUnmount,
		principalResolver: opts.PrincipalResolver,
		scopes:            make(map[*Peer]*peerScopeEntry),
	}
	if opts.Container != nil {
		hookScope := opts.Container.RootScope().Fork(fmt.Sprintf("wire-hub-hooks:%p", h), extsdk.ScopeLevelHost)
		hookScope.RegisterApprovalHook(h)
		hookScope.RegisterSpaceDeleteHook(h)
		b.hookScope = hookScope
	}
	h.mu.Lock()
	prevBinding := h.binding
	h.binding = b
	if opts.EventPublisher != nil {
		h.eventPublisher = opts.EventPublisher
	}
	if opts.ApprovalCreator != nil {
		h.approvalCreator = opts.ApprovalCreator
	}
	h.mu.Unlock()
	if prevBinding != nil && prevBinding.hookScope != nil {
		_ = prevBinding.hookScope.Dispose(context.Background())
	}
}

var reservedCoreURIProviders = map[string]bool{
	"vfs":       true,
	"kb":        true,
	"tables":    true,
	"spaces":    true,
	"space":     true,
	"ontology":  true,
	"git":       true,
	"core":      true,
	"approvals": true,
	"approval":  true,
	"system":    true,
	"workflows": true,
	"workflow":  true,
	"agent":     true,
	"skills":    true,
	"skill":     true,
}

func isAllowedWireProvider(slug, provider string) bool {
	norm := strings.ToLower(strings.TrimSpace(provider))
	normSlug := strings.ToLower(strings.TrimSpace(slug))
	if norm == "" || normSlug == "" {
		return false
	}
	if norm == "ext:"+normSlug {
		return true
	}
	if norm == normSlug && !reservedCoreURIProviders[norm] {
		return true
	}
	return false
}

func validateRegisterParams(slug string, params *RegisterParams, requireManifest bool) error {
	if params == nil {
		return errors.New("register params are required")
	}
	if params.Manifest != nil {
		if err := params.Manifest.Validate(); err != nil {
			return fmt.Errorf("invalid manifest v2: %w", err)
		}
		if params.Manifest.Slug != slug {
			return fmt.Errorf("manifest slug %q does not match plugin_slug %q", params.Manifest.Slug, slug)
		}
	}
	if requireManifest && params.Manifest == nil {
		return errors.New("validated manifest v2 is required for runtime mounting")
	}

	if sp := strings.TrimSpace(params.SearchProvider); sp != "" {
		if !isAllowedWireProvider(slug, sp) {
			return fmt.Errorf("search_provider %q is outside allowed ext:%s namespace", sp, slug)
		}
	}
	for _, rp := range params.ResourceProviders {
		if k := strings.ToLower(strings.TrimSpace(rp)); k != "" && !isAllowedWireProvider(slug, k) {
			return fmt.Errorf("resource_provider %q is outside allowed ext:%s namespace", rp, slug)
		}
	}
	for i, spec := range params.Tools {
		if err := spec.Validate(); err != nil {
			return fmt.Errorf("tools[%d]: %w", i, err)
		}
	}
	for _, pat := range collectEventSubscriptions(params) {
		trimmed := strings.TrimSpace(pat)
		if trimmed == "" {
			continue
		}
		if strings.Contains(trimmed, "*") {
			return fmt.Errorf("wildcard event subscription %q is forbidden for out-of-process plugins", pat)
		}
		if extruntime.IsReservedEventPattern(trimmed) {
			return fmt.Errorf("event subscription %q targets host-reserved namespace", pat)
		}
	}
	return nil
}

func (b *runtimeBinding) mountPeer(ctx context.Context, slug string, peer *Peer, params *RegisterParams) error {
	if b == nil || b.container == nil || peer == nil || slug == "" {
		return nil
	}
	tools := collectPeerTools(ctx, peer, params, b.toolListTimeout)
	return b.mountPeerWithTools(ctx, slug, peer, params, tools)
}

func (b *runtimeBinding) mountPeerWithTools(ctx context.Context, slug string, peer *Peer, params *RegisterParams, tools []extsdk.ToolSpec) error {
	if b == nil || b.container == nil || peer == nil || slug == "" {
		return nil
	}
	if peer.IsClosed() || (ctx != nil && ctx.Err() != nil) {
		return ErrPeerClosed
	}
	if err := validateRegisterParams(slug, params, true); err != nil {
		return err
	}

	// Replace any previous scope on the same peer (e.g., re-register).
	b.unmountPeer(peer)

	// hostScope owns host-level CapSearchProvider/CapResourceResolver tokens while
	// pluginScope enforces pluginSlug stamping, ManifestV2 permissions, and containment.
	hostScope := b.container.RootScope().Fork("wire-host:"+slug, extsdk.ScopeLevelHost)
	var manifestV2 *extsdk.ManifestV2
	if params != nil && params.Manifest != nil {
		mCopy := *params.Manifest
		manifestV2 = &mCopy
	}
	pluginScope := hostScope.ForkPlugin("wire:"+slug, slug, extsdk.ScopeLevelHost, manifestV2)

	b.mu.Lock()
	b.scopes[peer] = &peerScopeEntry{slug: slug, scope: hostScope}
	b.mu.Unlock()

	rollback := func(err error) error {
		b.unmountPeer(peer)
		return err
	}

	// 1. Register manifest + live health probe into ext/registry (if configured).
	if b.reg != nil {
		m := resolveManifestV2(slug, peer, params)
		if m != nil {
			if err := b.reg.UpsertManifestInScope(pluginScope, m, func(ctx context.Context) extsdk.HealthStatus {
				return checkPeerHealth(ctx, peer)
			}); err != nil {
				return rollback(fmt.Errorf("wire: register manifest in registry: %w", err))
			}
		}
	}

	// 2. Register static UI slots from ManifestV2 (if provided).
	if params != nil && params.Manifest != nil {
		for _, slot := range params.Manifest.UISlots {
			slotCopy := slot
			slotCopy.PluginSlug = slug
			if slotCopy.RenderMode == "" {
				slotCopy.RenderMode = params.Manifest.EffectiveSlotRenderMode(slotCopy)
			}
			if _, err := pluginScope.RegisterUISlotE(slotCopy); err != nil {
				return rollback(fmt.Errorf("wire: register ui slot %q: %w", slotCopy.ID, err))
			}
		}
	}

	// 3. Register remote tools (`tool.invoke` with automatic fallback to `tool.call`).
	for _, spec := range tools {
		toolSpec := spec
		toolSpec.PluginSlug = slug
		if _, err := pluginScope.RegisterToolE(toolSpec, func(ctx context.Context, req extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
			return invokePeerTool(ctx, peer, req)
		}); err != nil {
			return rollback(fmt.Errorf("wire: register tool %q: %w", toolSpec.Name, err))
		}
	}

	// 4. Provide remote SearchProvider (`search.query`) on Cordis SearchRegistry & CapSearchProvider.
	if hasSearchCapability(params) {
		name := "ext:" + slug
		if !reservedCoreURIProviders[strings.ToLower(slug)] {
			name = slug
		}
		if params != nil && strings.TrimSpace(params.SearchProvider) != "" {
			name = strings.TrimSpace(params.SearchProvider)
		}
		sp := &RemoteSearchProvider{name: name, peer: peer}
		if _, err := pluginScope.RegisterSearchProviderE(sp); err != nil {
			return rollback(fmt.Errorf("wire: register search provider %q: %w", name, err))
		}
		if _, err := extruntime.ProvideE(hostScope, extruntime.CapSearchProvider, extsdk.SearchProvider(sp)); err != nil {
			return rollback(err)
		}
	}

	// 5. Provide remote ResourceResolver (`resource.resolve`) on Cordis ResolverRegistry & CapResourceResolver.
	if providers := collectResourceProviders(slug, params); len(providers) > 0 {
		rr := &RemoteResourceResolver{providers: providers, peer: peer}
		providerList := make([]string, 0, len(providers))
		for p := range providers {
			providerList = append(providerList, p)
		}
		if _, err := pluginScope.RegisterResolverE(providerList, rr); err != nil {
			return rollback(fmt.Errorf("wire: register resource resolver: %w", err))
		}
		if _, err := extruntime.ProvideE(hostScope, extruntime.CapResourceResolver, extsdk.ResourceResolver(rr)); err != nil {
			return rollback(err)
		}
	}

	// 6. Subscribe manifest-declared non-wildcard event patterns and forward via `event.deliver`.
	for _, pat := range collectEventSubscriptions(params) {
		trimmed := strings.TrimSpace(pat)
		if trimmed == "" {
			continue
		}
		if _, err := pluginScope.OnEventE(trimmed, func(ctx context.Context, evt *extsdk.DomainEvent) error {
			return deliverPeerEvent(ctx, peer, evt)
		}); err != nil {
			return rollback(fmt.Errorf("wire: subscribe event %q: %w", trimmed, err))
		}
	}

	// 7. Mount remote HTTP route proxy (/api/v1/ext/routes/<slug>) when plugin declares http.invoke,
	// and optional read-only static assets proxy (/apps/<slug>/*) when plugin declares UI assets.
	if hasCapTag(params, MethodHTTPInvoke, MethodHTTPStreamOpen, "http.route", "http") {
		routePrefix := "/api/v1/ext/routes/" + slug
		if _, err := pluginScope.MountRouteE(routePrefix, newPeerHTTPProxyWithMeta(routePrefix, peer, params, b.principalResolver)); err != nil {
			return rollback(fmt.Errorf("wire: mount http route %q: %w", routePrefix, err))
		}
	}
	if err := mountPeerStaticAssets(hostScope, slug, peer, params); err != nil {
		return rollback(err)
	}
	if err := mountPeerPublicRoutes(hostScope, slug, peer, params); err != nil {
		return rollback(err)
	}

	if peer.IsClosed() || (ctx != nil && ctx.Err() != nil) {
		return rollback(ErrPeerClosed)
	}

	if b.onMount != nil {
		b.onMount(slug, pluginScope, params)
	}
	return nil
}

func (b *runtimeBinding) unmountPeer(peer *Peer) bool {
	if b == nil || peer == nil {
		return false
	}
	b.mu.Lock()
	entry, ok := b.scopes[peer]
	if ok {
		delete(b.scopes, peer)
	}
	b.mu.Unlock()
	if !ok || entry == nil {
		return false
	}
	if entry.scope != nil {
		_ = entry.scope.Dispose(context.Background())
	}
	if b.onUnmount != nil {
		b.onUnmount(entry.slug)
	}
	return true
}

func (b *runtimeBinding) closeAll() error {
	if b == nil {
		return nil
	}
	b.mu.Lock()
	entries := make([]*peerScopeEntry, 0, len(b.scopes))
	for p, entry := range b.scopes {
		entries = append(entries, entry)
		delete(b.scopes, p)
	}
	b.mu.Unlock()

	var errs []error
	for _, entry := range entries {
		if entry != nil && entry.scope != nil {
			if err := entry.scope.Dispose(context.Background()); err != nil {
				errs = append(errs, err)
			}
			if b.onUnmount != nil {
				b.onUnmount(entry.slug)
			}
		}
	}
	if b.hookScope != nil {
		if err := b.hookScope.Dispose(context.Background()); err != nil {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

// --- Typed Wire v2 Hub RPC Helpers ---

// ListTools queries `tool.list` on the connected (or Scale-to-Zero waking) plugin identified by slug.
func (h *Hub) ListTools(ctx context.Context, slug string) ([]extsdk.ToolSpec, error) {
	p, err := h.ResolvePeer(ctx, slug)
	if err != nil {
		return nil, err
	}
	return listPeerTools(ctx, p)
}

// InvokeTool invokes a tool on slug via `tool.invoke` (waking a hibernated plugin on demand).
func (h *Hub) InvokeTool(ctx context.Context, slug string, req extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
	p, err := h.ResolvePeer(ctx, slug)
	if err != nil {
		return nil, err
	}
	return invokePeerTool(ctx, p, req)
}

// Search executes `search.query` against the plugin identified by slug (waking if hibernated).
func (h *Hub) Search(ctx context.Context, slug string, principal extsdk.Principal, q extsdk.SearchQuery) (*extsdk.SearchResponse, error) {
	p, err := h.ResolvePeer(ctx, slug)
	if err != nil {
		return nil, err
	}
	return searchPeer(ctx, p, principal, q)
}

// ResolveResource executes `resource.resolve` against slug (waking if hibernated).
func (h *Hub) ResolveResource(ctx context.Context, slug string, principal extsdk.Principal, uri extsdk.ResourceURI) (*extsdk.ResolvedResource, error) {
	p, err := h.ResolvePeer(ctx, slug)
	if err != nil {
		return nil, err
	}
	return resolvePeerResource(ctx, p, principal, uri)
}

// DeliverEvent pushes a CloudEvents v1.0 DomainEvent to slug via `event.deliver` (waking if hibernated).
func (h *Hub) DeliverEvent(ctx context.Context, slug string, evt *extsdk.DomainEvent) error {
	p, err := h.ResolvePeer(ctx, slug)
	if err != nil {
		return err
	}
	return deliverPeerEvent(ctx, p, evt)
}

// InvokeHTTP invokes a plugin-exposed HTTP route on slug via `http.invoke` (waking if hibernated,
// or forwarding via WireClusterBridge when hosted on another replica).
func (h *Hub) InvokeHTTP(ctx context.Context, slug string, params HTTPInvokeParams) (*HTTPInvokeResult, error) {
	if p, err := h.ResolvePeer(ctx, slug); err == nil {
		return invokePeerHTTP(ctx, p, params)
	}
	h.mu.RLock()
	cb := h.clusterBridge
	h.mu.RUnlock()
	if cb != nil {
		if res, handled, err := cb.ForwardInvokeHTTP(ctx, slug, params); handled {
			return res, err
		}
	}
	return nil, fmt.Errorf("%w: %q", ErrPluginOffline, slug)
}

// RemoteSearchProvider adapts a wire v2 Peer into an extsdk.SearchProvider.
type RemoteSearchProvider struct {
	name string
	peer *Peer
}

func (r *RemoteSearchProvider) SearchProviderName() string { return r.name }

func (r *RemoteSearchProvider) Search(ctx context.Context, principal extsdk.Principal, q extsdk.SearchQuery) (*extsdk.SearchResponse, error) {
	return searchPeer(ctx, r.peer, principal, q)
}

// RemoteResourceResolver adapts a wire v2 Peer into an extsdk.ResourceResolver.
type RemoteResourceResolver struct {
	providers map[string]bool
	peer      *Peer
}

func (r *RemoteResourceResolver) CanResolve(uri extsdk.ResourceURI) bool {
	prov := strings.ToLower(strings.TrimSpace(uri.Provider))
	if r.providers[prov] {
		return true
	}
	if strings.HasPrefix(prov, "ext:") {
		return r.providers[strings.TrimPrefix(prov, "ext:")]
	}
	return r.providers["ext:"+prov]
}

func (r *RemoteResourceResolver) ResolveResource(ctx context.Context, principal extsdk.Principal, uri extsdk.ResourceURI) (*extsdk.ResolvedResource, error) {
	return resolvePeerResource(ctx, r.peer, principal, uri)
}

func listPeerTools(ctx context.Context, peer *Peer) ([]extsdk.ToolSpec, error) {
	raw, _, err := peer.Call(ctx, MethodToolList, nil)
	if err != nil {
		return nil, err
	}
	var specs []extsdk.ToolSpec
	if len(raw) == 0 || string(raw) == "null" {
		return nil, nil
	}
	if err := json.Unmarshal(raw, &specs); err != nil {
		// Also accept {"tools": [...]} envelope.
		var wrapped struct {
			Tools []extsdk.ToolSpec `json:"tools"`
		}
		if err2 := json.Unmarshal(raw, &wrapped); err2 != nil {
			return nil, fmt.Errorf("wire: decode tool.list result: %w", err)
		}
		specs = wrapped.Tools
	}
	return specs, nil
}

func invokePeerTool(ctx context.Context, peer *Peer, req extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
	payload, err := json.Marshal(req)
	if err != nil {
		return nil, fmt.Errorf("wire: marshal tool invocation: %w", err)
	}
	raw, _, err := peer.Call(ctx, MethodToolInvoke, payload)
	if err != nil {
		return nil, err
	}
	var res extsdk.ToolResult
	if len(raw) > 0 && string(raw) != "null" {
		if err := json.Unmarshal(raw, &res); err != nil {
			return nil, fmt.Errorf("wire: decode tool result: %w", err)
		}
	}
	return &res, nil
}

func searchPeer(ctx context.Context, peer *Peer, principal extsdk.Principal, q extsdk.SearchQuery) (*extsdk.SearchResponse, error) {
	payload, err := json.Marshal(SearchQueryParams{Principal: principal, Query: q})
	if err != nil {
		return nil, fmt.Errorf("wire: marshal search.query: %w", err)
	}
	raw, _, err := peer.Call(ctx, MethodSearchQuery, payload)
	if err != nil {
		return nil, err
	}
	var resp extsdk.SearchResponse
	if len(raw) > 0 && string(raw) != "null" {
		if err := json.Unmarshal(raw, &resp); err != nil {
			return nil, fmt.Errorf("wire: decode search.query result: %w", err)
		}
	}
	return &resp, nil
}

func resolvePeerResource(ctx context.Context, peer *Peer, principal extsdk.Principal, uri extsdk.ResourceURI) (*extsdk.ResolvedResource, error) {
	payload, err := json.Marshal(ResourceResolveParams{Principal: principal, URI: uri.String()})
	if err != nil {
		return nil, fmt.Errorf("wire: marshal resource.resolve: %w", err)
	}
	raw, _, err := peer.Call(ctx, MethodResourceResolve, payload)
	if err != nil {
		return nil, err
	}
	var res extsdk.ResolvedResource
	if len(raw) > 0 && string(raw) != "null" {
		if err := json.Unmarshal(raw, &res); err != nil {
			return nil, fmt.Errorf("wire: decode resource.resolve result: %w", err)
		}
	}
	return &res, nil
}

func deliverPeerEvent(ctx context.Context, peer *Peer, evt *extsdk.DomainEvent) error {
	payload, err := json.Marshal(EventDeliverParams{Event: evt})
	if err != nil {
		return fmt.Errorf("wire: marshal event.deliver: %w", err)
	}
	_, _, err = peer.Call(ctx, MethodEventDeliver, payload)
	return err
}

var hopByHopHeaders = map[string]bool{
	"connection":          true,
	"content-length":      true,
	"host":                true,
	"keep-alive":          true,
	"proxy-authenticate":  true,
	"proxy-authorization": true,
	"proxy-connection":    true,
	"te":                  true,
	"trailer":             true,
	"transfer-encoding":   true,
	"upgrade":             true,
}

func containsHeaderCtl(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] == '\r' || s[i] == '\n' || s[i] == 0 {
			return true
		}
	}
	return false
}

func validateHTTPInvokePath(p string) error {
	if p == "" || p[0] != '/' {
		return fmt.Errorf("wire: invalid http.invoke path %q: must start with '/'", p)
	}
	if containsHeaderCtl(p) || strings.ContainsAny(p, "?#\\") || strings.Contains(p, "://") {
		return fmt.Errorf("wire: invalid http.invoke path %q", p)
	}
	for _, seg := range strings.Split(p, "/") {
		if seg == ".." {
			return fmt.Errorf("wire: invalid http.invoke path %q: path traversal forbidden", p)
		}
	}
	return nil
}

func sanitizeHTTPHeaders(headers map[string]string, rejectCRLF bool) (map[string]string, error) {
	if len(headers) == 0 {
		return nil, nil
	}
	extraHop := make(map[string]bool)
	for k, v := range headers {
		if rejectCRLF && (containsHeaderCtl(k) || containsHeaderCtl(v)) {
			return nil, fmt.Errorf("wire: http.invoke header %q contains forbidden control characters", k)
		}
		if strings.EqualFold(strings.TrimSpace(k), "Connection") {
			for _, tok := range strings.Split(v, ",") {
				if name := strings.ToLower(strings.TrimSpace(tok)); name != "" {
					extraHop[name] = true
				}
			}
		}
	}
	clean := make(map[string]string, len(headers))
	for k, v := range headers {
		if containsHeaderCtl(k) || containsHeaderCtl(v) {
			continue
		}
		lk := strings.ToLower(strings.TrimSpace(k))
		if lk == "" || hopByHopHeaders[lk] || extraHop[lk] {
			continue
		}
		clean[k] = v
	}
	if len(clean) == 0 {
		return nil, nil
	}
	return clean, nil
}

func invokePeerHTTP(ctx context.Context, peer *Peer, params HTTPInvokeParams) (*HTTPInvokeResult, error) {
	params.Method = strings.ToUpper(strings.TrimSpace(params.Method))
	if params.Method == "" || containsHeaderCtl(params.Method) {
		return nil, fmt.Errorf("wire: invalid http.invoke method %q", params.Method)
	}
	if err := validateHTTPInvokePath(params.Path); err != nil {
		return nil, err
	}
	if containsHeaderCtl(params.Query) {
		return nil, errors.New("wire: http.invoke query contains forbidden control characters")
	}
	cleanReqHdrs, err := sanitizeHTTPHeaders(params.Headers, true)
	if err != nil {
		return nil, err
	}
	params.Headers = cleanReqHdrs

	payload, err := json.Marshal(params)
	if err != nil {
		return nil, fmt.Errorf("wire: marshal http.invoke: %w", err)
	}
	raw, _, err := peer.Call(ctx, MethodHTTPInvoke, payload)
	if err != nil {
		return nil, err
	}
	var res HTTPInvokeResult
	if len(raw) > 0 && string(raw) != "null" {
		if err := json.Unmarshal(raw, &res); err != nil {
			return nil, fmt.Errorf("wire: decode http.invoke result: %w", err)
		}
	}
	if res.StatusCode < 100 || res.StatusCode > 599 {
		return nil, fmt.Errorf("wire: http.invoke returned invalid status_code %d", res.StatusCode)
	}
	res.Headers, _ = sanitizeHTTPHeaders(res.Headers, false)
	return &res, nil
}

func decodeHealthStatus(raw json.RawMessage, now time.Time) extsdk.HealthStatus {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return extsdk.HealthStatus{
			Healthy:   true,
			State:     "ready",
			CheckedAt: now,
		}
	}
	var wireSt struct {
		Healthy   *bool             `json:"healthy"`
		State     string            `json:"state"`
		Message   string            `json:"message"`
		CheckedAt time.Time         `json:"checked_at"`
		Details   map[string]string `json:"details"`
	}
	if err := json.Unmarshal(trimmed, &wireSt); err != nil {
		return extsdk.HealthStatus{
			Healthy:   false,
			State:     "unhealthy",
			Message:   fmt.Sprintf("invalid health response: %v", err),
			CheckedAt: now,
		}
	}
	state := strings.TrimSpace(wireSt.State)
	var healthy bool
	if wireSt.Healthy != nil {
		healthy = *wireSt.Healthy
		if state == "" {
			if healthy {
				state = "ready"
			} else {
				state = "unhealthy"
			}
		}
	} else {
		if state == "" {
			healthy = true
			state = "ready"
		} else {
			healthy = strings.EqualFold(state, "ready") || strings.EqualFold(state, "healthy") || strings.EqualFold(state, "ok")
		}
	}
	checkedAt := wireSt.CheckedAt
	if checkedAt.IsZero() {
		checkedAt = now
	}
	return extsdk.HealthStatus{
		Healthy:   healthy,
		State:     state,
		Message:   wireSt.Message,
		CheckedAt: checkedAt,
		Details:   wireSt.Details,
	}
}

func checkPeerHealth(ctx context.Context, peer *Peer) extsdk.HealthStatus {
	now := time.Now().UTC()
	raw, _, err := peer.Call(ctx, MethodPluginHealth, nil)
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

func resolveManifestV2(slug string, peer *Peer, params *RegisterParams) *extsdk.ManifestV2 {
	if params != nil && params.Manifest != nil {
		cp := *params.Manifest
		if len(cp.DeclaredScopes) > 0 {
			seen := make(map[string]struct{}, len(cp.Permissions.Scopes)+len(cp.DeclaredScopes))
			merged := make([]string, 0, len(cp.Permissions.Scopes)+len(cp.DeclaredScopes))
			for _, sc := range cp.Permissions.Scopes {
				if s := strings.TrimSpace(sc); s != "" {
					if _, dup := seen[s]; !dup {
						seen[s] = struct{}{}
						merged = append(merged, s)
					}
				}
			}
			for _, sc := range cp.DeclaredScopes {
				if s := strings.TrimSpace(sc); s != "" {
					if _, dup := seen[s]; !dup {
						seen[s] = struct{}{}
						merged = append(merged, s)
					}
				}
			}
			cp.Permissions.Scopes = merged
		}
		return &cp
	}
	version := "0.1.0"
	if params != nil && strings.TrimSpace(params.Version) != "" {
		version = strings.TrimSpace(params.Version)
	}
	return &extsdk.ManifestV2{
		SchemaVersion: extsdk.SchemaVersionV2,
		ID:            "wire." + slug,
		Slug:          slug,
		Version:       version,
		Name:          map[string]string{"en": slug, "zh-CN": slug},
		License:       "Apache-2.0",
		Runtime: extsdk.RuntimeSpec{
			Tier:      extsdk.TierSidecar,
			Transport: peer.TransportKind(),
		},
	}
}

func collectPeerTools(parentCtx context.Context, peer *Peer, params *RegisterParams, timeout time.Duration) []extsdk.ToolSpec {
	if params != nil && len(params.Tools) > 0 {
		return params.Tools
	}
	if !hasCapTag(params, MethodToolList, MethodToolInvoke, "tools", "tool") {
		return nil
	}
	if parentCtx == nil {
		parentCtx = context.Background()
	}
	ctx, cancel := context.WithTimeout(parentCtx, timeout)
	defer cancel()
	specs, err := listPeerTools(ctx, peer)
	if err != nil {
		return nil
	}
	return specs
}

func hasSearchCapability(params *RegisterParams) bool {
	if params == nil {
		return false
	}
	if strings.TrimSpace(params.SearchProvider) != "" {
		return true
	}
	return hasCapTag(params, MethodSearchQuery, "search", "search.provider")
}

func collectResourceProviders(slug string, params *RegisterParams) map[string]bool {
	if params == nil {
		return nil
	}
	normSlug := strings.ToLower(strings.TrimSpace(slug))
	out := make(map[string]bool)
	for _, p := range params.ResourceProviders {
		if k := strings.ToLower(strings.TrimSpace(p)); k != "" {
			out[k] = true
			if k == "ext:"+normSlug && !reservedCoreURIProviders[normSlug] {
				out[normSlug] = true
			} else if k == normSlug {
				out["ext:"+normSlug] = true
			}
		}
	}
	if len(out) == 0 && hasCapTag(params, MethodResourceResolve, "resource.resolver", "resolver") {
		out["ext:"+normSlug] = true
		if !reservedCoreURIProviders[normSlug] {
			out[normSlug] = true
		}
	}
	return out
}

func collectEventSubscriptions(params *RegisterParams) []string {
	if params == nil {
		return nil
	}
	if params.Manifest != nil && params.Manifest.Events != nil {
		return params.Manifest.Events.Subscribes
	}
	return nil
}

func hasCapTag(params *RegisterParams, targets ...string) bool {
	if params == nil {
		return false
	}
	match := func(val string) bool {
		v := strings.ToLower(strings.TrimSpace(val))
		for _, t := range targets {
			if v == t {
				return true
			}
		}
		return false
	}
	for _, c := range params.Capabilities {
		if match(c) {
			return true
		}
	}
	if params.Manifest != nil {
		for _, p := range params.Manifest.Provides {
			if match(p) {
				return true
			}
		}
	}
	return false
}

var (
	proxyStrippedRequestHeaders = map[string]bool{
		"authorization":         true,
		"cookie":                true,
		"x-fdbase-plugin-token": true,
		"x-fdbase-setup-token":  true,
		"x-fdbase-org-id":       true,
		"x-fdbase-user-id":      true,
		"x-fdbase-user-role":    true,
		"x-fdbase-space-slug":   true,
	}
	proxyStrippedResponseHeaders = map[string]bool{
		"set-cookie":                       true,
		"access-control-allow-origin":      true,
		"access-control-allow-credentials": true,
		"content-security-policy":          true,
		"x-frame-options":                  true,
	}
)

func cloneForwardedPrincipal(p extsdk.Principal) extsdk.Principal {
	out := extsdk.Principal{
		UserID:    strings.TrimSpace(p.UserID),
		OrgID:     strings.TrimSpace(p.OrgID),
		Role:      strings.TrimSpace(p.Role),
		SpaceSlug: strings.TrimSpace(p.SpaceSlug),
		Attrs:     p.CloneAttrs(),
	}
	if len(p.Scopes) > 0 {
		out.Scopes = append([]string(nil), p.Scopes...)
	}
	if len(p.SpaceRoles) > 0 {
		out.SpaceRoles = make(map[string]string, len(p.SpaceRoles))
		for k, v := range p.SpaceRoles {
			out.SpaceRoles[k] = v
		}
	}
	return out
}

func newPeerHTTPProxy(routePrefix string, peer *Peer, principalResolver func(*http.Request) (extsdk.Principal, bool)) http.Handler {
	return newPeerHTTPProxyWithMeta(routePrefix, peer, nil, principalResolver)
}

func isBinaryOrMultipartContentType(ct string) bool {
	lower := strings.ToLower(strings.TrimSpace(ct))
	if lower == "" {
		return false
	}
	return strings.HasPrefix(lower, "multipart/") ||
		strings.HasPrefix(lower, "application/octet-stream") ||
		strings.HasPrefix(lower, "audio/") ||
		strings.HasPrefix(lower, "video/") ||
		strings.HasPrefix(lower, "image/") ||
		strings.HasPrefix(lower, "application/pdf") ||
		strings.HasPrefix(lower, "application/zip") ||
		strings.HasPrefix(lower, "application/zstd")
}

func isWriteHTTPMethod(method string) bool {
	switch strings.ToUpper(strings.TrimSpace(method)) {
	case http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete:
		return true
	default:
		return false
	}
}

func resolvePeerHTTPTimeout(params *RegisterParams, relPath string) time.Duration {
	if params != nil && params.Manifest != nil {
		rt := params.Manifest.Runtime
		for pat, sec := range rt.RouteTimeouts {
			if sec > 0 && matchSimpleRoutePattern(pat, relPath) {
				return time.Duration(sec) * time.Second
			}
		}
		if rt.RPCTimeoutSec > 0 {
			return time.Duration(rt.RPCTimeoutSec) * time.Second
		}
	}
	lowerPath := strings.ToLower(relPath)
	if strings.HasSuffix(lowerPath, "/transcribe") ||
		strings.HasSuffix(lowerPath, "/enhance") ||
		strings.HasSuffix(lowerPath, "/export") ||
		strings.HasSuffix(lowerPath, "/import") ||
		strings.Contains(lowerPath, "/asr") {
		return 5 * time.Minute
	}
	return 0
}

func matchSimpleRoutePattern(pattern, target string) bool {
	pat := strings.TrimSpace(pattern)
	if pat == "" {
		return false
	}
	if pat == target {
		return true
	}
	if strings.HasSuffix(pat, "/*") {
		pfx := strings.TrimSuffix(pat, "/*")
		if target == pfx || strings.HasPrefix(target, pfx+"/") {
			return true
		}
	}
	if ok, err := path.Match(pat, target); err == nil && ok {
		return true
	}
	patSegs := strings.Split(strings.Trim(pat, "/"), "/")
	tgtSegs := strings.Split(strings.Trim(target, "/"), "/")
	if len(patSegs) != len(tgtSegs) {
		return false
	}
	for i := range patSegs {
		if patSegs[i] == "*" || (strings.HasPrefix(patSegs[i], "{") && strings.HasSuffix(patSegs[i], "}")) {
			continue
		}
		if patSegs[i] != tgtSegs[i] {
			return false
		}
	}
	return true
}

func wantsStreamingHTTPResponse(r *http.Request, relPath string) bool {
	if strings.Contains(strings.ToLower(r.Header.Get("Accept")), "text/event-stream") {
		return true
	}
	if strings.EqualFold(r.URL.Query().Get("format"), "json") {
		return false
	}
	lower := strings.ToLower(relPath)
	return strings.HasSuffix(lower, "/stream") || strings.HasSuffix(lower, "/sse")
}

func newPeerHTTPProxyWithMeta(routePrefix string, peer *Peer, regMeta *RegisterParams, principalResolver func(*http.Request) (extsdk.Principal, bool)) http.Handler {
	const maxProxyBodyBytes = 4 << 20
	supportsStream := hasCapTag(regMeta, MethodHTTPStreamOpen)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		relPath := strings.TrimPrefix(r.URL.Path, routePrefix)
		if relPath == "" {
			relPath = "/"
		} else if relPath[0] != '/' {
			relPath = "/" + relPath
		}
		var (
			bodyRaw    json.RawMessage
			bodyBase64 string
		)
		if r.Body != nil && r.Body != http.NoBody {
			limited := http.MaxBytesReader(w, r.Body, maxProxyBodyBytes)
			b, err := io.ReadAll(limited)
			if err != nil {
				var maxErr *http.MaxBytesError
				if errors.As(err, &maxErr) {
					writeProxyError(w, http.StatusRequestEntityTooLarge, fmt.Sprintf("request body exceeds %d byte limit", maxProxyBodyBytes))
					return
				}
				writeProxyError(w, http.StatusBadRequest, "failed to read request body")
				return
			}
			if len(b) > 0 {
				trimmed := bytes.TrimSpace(b)
				ct := r.Header.Get("Content-Type")
				if !isBinaryOrMultipartContentType(ct) && utf8.Valid(b) && len(trimmed) > 0 && json.Valid(trimmed) {
					bodyRaw = json.RawMessage(trimmed)
				} else {
					// Always carry lossless raw bytes in BodyBase64; never corrupt non-UTF-8 binary via string(b).
					bodyBase64 = base64.StdEncoding.EncodeToString(b)
					if !isBinaryOrMultipartContentType(ct) && utf8.Valid(b) {
						encoded, _ := json.Marshal(string(b))
						bodyRaw = json.RawMessage(encoded)
					}
				}
			}
		}
		hdrs := make(map[string]string, len(r.Header)+1)
		for k, vals := range r.Header {
			lk := strings.ToLower(strings.TrimSpace(k))
			if lk == "" || hopByHopHeaders[lk] || proxyStrippedRequestHeaders[lk] {
				continue
			}
			if len(vals) > 0 {
				hdrs[k] = vals[0]
			}
		}
		idemKey := strings.TrimSpace(r.Header.Get("X-Idempotency-Key"))
		if idemKey == "" {
			idemKey = strings.TrimSpace(r.Header.Get("Idempotency-Key"))
		}
		if idemKey == "" && isWriteHTTPMethod(r.Method) {
			idemKey = uuid.NewString()
		}
		if idemKey != "" {
			hdrs["X-Idempotency-Key"] = idemKey
			w.Header().Set("X-Idempotency-Key", idemKey)
		}

		var principal extsdk.Principal
		if principalResolver != nil {
			if resolved, ok := principalResolver(r); ok {
				principal = cloneForwardedPrincipal(resolved)
			} else if ctxPrincipal, ok := extsdk.PrincipalFromContext(r.Context()); ok {
				principal = cloneForwardedPrincipal(ctxPrincipal)
			}
		} else if ctxPrincipal, ok := extsdk.PrincipalFromContext(r.Context()); ok {
			principal = cloneForwardedPrincipal(ctxPrincipal)
		}

		if supportsStream && wantsStreamingHTTPResponse(r, relPath) {
			handled, streamErr := streamPeerHTTP(r.Context(), w, peer, HTTPStreamOpenParams{
				StreamID:       uuid.NewString(),
				Principal:      principal,
				Method:         r.Method,
				Path:           relPath,
				Query:          r.URL.RawQuery,
				Headers:        hdrs,
				Body:           bodyRaw,
				BodyBase64:     bodyBase64,
				IdempotencyKey: idemKey,
			})
			if handled {
				if streamErr != nil {
					writeProxyError(w, http.StatusBadGateway, streamErr.Error())
				}
				return
			}
		}

		callCtx := r.Context()
		var cancel context.CancelFunc
		if routeTimeout := resolvePeerHTTPTimeout(regMeta, relPath); routeTimeout > 0 {
			callCtx, cancel = context.WithTimeout(callCtx, routeTimeout)
			defer cancel()
		} else if wantsStreamingHTTPResponse(r, relPath) {
			// Ensure SSE requests without explicit deadline are not killed at 15s defaultRPCTimeout.
			callCtx, cancel = context.WithTimeout(callCtx, 30*time.Minute)
			defer cancel()
		}

		res, err := invokePeerHTTP(callCtx, peer, HTTPInvokeParams{
			Principal:      principal,
			Method:         r.Method,
			Path:           relPath,
			Query:          r.URL.RawQuery,
			Headers:        hdrs,
			Body:           bodyRaw,
			BodyBase64:     bodyBase64,
			IdempotencyKey: idemKey,
		})
		if err != nil {
			writeProxyError(w, http.StatusBadGateway, err.Error())
			return
		}
		writePeerHTTPInvokeResponse(w, res)
	})
}

// streamPeerHTTP executes a chunked streaming HTTP response over wire v2 (`http.stream.open` ->
// `http.stream.chunk` -> `http.stream.close`). If the remote peer returns CodeMethodNotFound,
// handled=false is returned before any response headers are written so the caller seamlessly
// falls back to single-frame `http.invoke`.
func streamPeerHTTP(ctx context.Context, w http.ResponseWriter, peer *Peer, params HTTPStreamOpenParams) (handled bool, err error) {
	if peer == nil {
		return true, ErrPluginOffline
	}
	params.Method = strings.ToUpper(strings.TrimSpace(params.Method))
	if err := validateHTTPInvokePath(params.Path); err != nil {
		return true, err
	}
	cleanHdrs, err := sanitizeHTTPHeaders(params.Headers, true)
	if err != nil {
		return true, err
	}
	params.Headers = cleanHdrs

	st := peer.registerHTTPStream(params.StreamID)
	defer peer.unregisterHTTPStream(params.StreamID, st)

	payload, err := json.Marshal(params)
	if err != nil {
		return true, err
	}
	openCtx, openCancel := context.WithTimeout(ctx, 30*time.Second)
	raw, _, callErr := peer.Call(openCtx, MethodHTTPStreamOpen, payload)
	openCancel()
	if callErr != nil {
		var rpcErr *RPCError
		if errors.As(callErr, &rpcErr) && rpcErr.Code == CodeMethodNotFound {
			return false, nil
		}
		return true, callErr
	}

	var openRes HTTPStreamOpenResult
	if len(raw) > 0 && string(raw) != "null" {
		if err := json.Unmarshal(raw, &openRes); err != nil {
			return true, fmt.Errorf("wire: decode http.stream.open result: %w", err)
		}
	}
	if !openRes.Accepted && openRes.StatusCode == 0 {
		return false, nil
	}
	statusCode := openRes.StatusCode
	if statusCode < 100 || statusCode > 599 {
		statusCode = http.StatusOK
	}
	openRes.Headers, _ = sanitizeHTTPHeaders(openRes.Headers, false)

	rawCT := lookupHeaderCaseInsensitive(openRes.Headers, "Content-Type")
	if rawCT == "" {
		rawCT = "text/event-stream; charset=utf-8"
	}
	normCT, mediaType, ok := IsAllowedTransparentMIME(rawCT)
	if !ok {
		return true, fmt.Errorf("wire: disallowed http.stream.open content-type %q", rawCT)
	}

	for k, v := range openRes.Headers {
		lk := strings.ToLower(strings.TrimSpace(k))
		if lk == "" || lk == "content-type" || hopByHopHeaders[lk] || proxyStrippedResponseHeaders[lk] || extraStrippedResponseHeaders[lk] {
			continue
		}
		w.Header().Set(k, v)
	}
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Type", normCT)
	if mediaType == "text/event-stream" {
		if w.Header().Get("Cache-Control") == "" {
			w.Header().Set("Cache-Control", "no-cache, no-transform")
		}
		w.Header().Set("X-Accel-Buffering", "no")
	}
	w.WriteHeader(statusCode)
	flusher, canFlush := w.(http.Flusher)

	if openRes.BodyBase64 != "" {
		if dec, decErr := base64.StdEncoding.DecodeString(openRes.BodyBase64); decErr == nil && len(dec) > 0 {
			_, _ = w.Write(dec)
		}
	} else if openRes.BodyText != "" {
		_, _ = w.Write([]byte(openRes.BodyText))
	}
	if canFlush {
		flusher.Flush()
	}
	if openRes.Done {
		return true, nil
	}

	for {
		select {
		case chunk := <-st.chunkCh:
			var bytesToWrite []byte
			if chunk.DataBase64 != "" {
				dec, decErr := base64.StdEncoding.DecodeString(chunk.DataBase64)
				if decErr != nil {
					continue
				}
				bytesToWrite = dec
			} else if chunk.DataText != "" {
				bytesToWrite = []byte(chunk.DataText)
			}
			if len(bytesToWrite) > 0 {
				if _, wErr := w.Write(bytesToWrite); wErr != nil {
					sendStreamCloseToPeer(peer, params.StreamID, wErr.Error())
					return true, nil
				}
			}
			if canFlush && (chunk.Flush || mediaType == "text/event-stream") {
				flusher.Flush()
			}
		case <-st.done:
			// Drain any buffered chunks that arrived just before http.stream.close.
			for {
				select {
				case chunk := <-st.chunkCh:
					if chunk.DataBase64 != "" {
						if dec, decErr := base64.StdEncoding.DecodeString(chunk.DataBase64); decErr == nil && len(dec) > 0 {
							_, _ = w.Write(dec)
						}
					} else if chunk.DataText != "" {
						_, _ = w.Write([]byte(chunk.DataText))
					}
					if canFlush {
						flusher.Flush()
					}
				default:
					return true, nil
				}
			}
		case <-peer.Closed():
			return true, nil
		case <-ctx.Done():
			sendStreamCloseToPeer(peer, params.StreamID, "client disconnected")
			return true, nil
		}
	}
}

func sendStreamCloseToPeer(peer *Peer, streamID, reason string) {
	if peer == nil || peer.IsClosed() || streamID == "" {
		return
	}
	closePayload, _ := json.Marshal(HTTPStreamCloseParams{
		StreamID: streamID,
		Error:    reason,
	})
	cCtx, cancel := context.WithTimeout(context.Background(), 250*time.Millisecond)
	_ = peer.Notify(cCtx, MethodHTTPStreamClose, closePayload)
	cancel()
}
