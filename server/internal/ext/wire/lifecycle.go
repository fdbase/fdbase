package wire

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/ext/registry"
	extruntime "github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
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
}

type runtimeBinding struct {
	container       *extruntime.Container
	reg             *registry.Registry
	toolListTimeout time.Duration
	onMount         func(slug string, scope *extruntime.Scope, params *RegisterParams)
	onUnmount       func(slug string)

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
		container:       opts.Container,
		reg:             opts.Registry,
		toolListTimeout: timeout,
		onMount:         opts.OnMount,
		onUnmount:       opts.OnUnmount,
		scopes:          make(map[*Peer]*peerScopeEntry),
	}
	h.mu.Lock()
	h.binding = b
	h.mu.Unlock()
}

func (b *runtimeBinding) mountPeer(slug string, peer *Peer, params *RegisterParams) {
	if b == nil || b.container == nil || peer == nil || slug == "" {
		return
	}

	// Replace any previous scope on the same peer (e.g., re-register).
	b.unmountPeer(peer)

	scope := b.container.RootScope().Fork("wire:"+slug, extsdk.ScopeLevelHost)

	b.mu.Lock()
	b.scopes[peer] = &peerScopeEntry{slug: slug, scope: scope}
	b.mu.Unlock()

	// 1. Register manifest + live health probe into ext/registry (if configured).
	if b.reg != nil {
		m := resolveV1Manifest(slug, peer, params)
		if m != nil {
			_ = b.reg.UpsertManifestInScope(scope, m, func(ctx context.Context) extsdk.HealthStatus {
				return checkPeerHealth(ctx, peer)
			})
		}
	}

	// 2. Register static UI slots from ManifestV2 (if provided).
	if params != nil && params.Manifest != nil {
		for _, slot := range params.Manifest.UISlots {
			slotCopy := slot
			if slotCopy.PluginSlug == "" {
				slotCopy.PluginSlug = slug
			}
			_, _ = scope.RegisterUISlotE(slotCopy)
		}
	}

	// 3. Register remote tools (`tool.invoke` with automatic fallback to `tool.call`).
	tools := collectPeerTools(peer, params, b.toolListTimeout)
	for _, spec := range tools {
		toolSpec := spec
		if toolSpec.PluginSlug == "" {
			toolSpec.PluginSlug = slug
		}
		_, _ = scope.RegisterToolE(toolSpec, func(ctx context.Context, req extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
			return invokePeerTool(ctx, peer, req)
		})
	}

	// 4. Provide remote SearchProvider (`search.query`) on Cordis SearchRegistry & CapSearchProvider.
	if hasSearchCapability(params) {
		name := slug
		if params != nil && strings.TrimSpace(params.SearchProvider) != "" {
			name = strings.TrimSpace(params.SearchProvider)
		}
		sp := &RemoteSearchProvider{name: name, peer: peer}
		scope.RegisterSearchProvider(sp)
		extruntime.Provide(scope, extruntime.CapSearchProvider, extsdk.SearchProvider(sp))
	}

	// 5. Provide remote ResourceResolver (`resource.resolve`) on Cordis ResolverRegistry & CapResourceResolver.
	if providers := collectResourceProviders(slug, params); len(providers) > 0 {
		rr := &RemoteResourceResolver{providers: providers, peer: peer}
		providerList := make([]string, 0, len(providers))
		for p := range providers {
			providerList = append(providerList, p)
		}
		scope.RegisterResolver(providerList, rr)
		extruntime.Provide(scope, extruntime.CapResourceResolver, extsdk.ResourceResolver(rr))
	}

	// 6. Subscribe declared event patterns and forward via `event.deliver`.
	for _, pat := range collectEventSubscriptions(params) {
		scope.OnEvent(pat, func(ctx context.Context, evt *extsdk.DomainEvent) error {
			return deliverPeerEvent(ctx, peer, evt)
		})
	}

	if b.onMount != nil {
		b.onMount(slug, scope, params)
	}
}

func (b *runtimeBinding) unmountPeer(peer *Peer) {
	if b == nil || peer == nil {
		return
	}
	b.mu.Lock()
	entry, ok := b.scopes[peer]
	if ok {
		delete(b.scopes, peer)
	}
	b.mu.Unlock()
	if !ok || entry == nil {
		return
	}
	if entry.scope != nil {
		_ = entry.scope.Dispose(context.Background())
	}
	if b.onUnmount != nil {
		b.onUnmount(entry.slug)
	}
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
	return errors.Join(errs...)
}

// --- Typed Wire v2 Hub RPC Helpers ---

// ListTools queries `tool.list` on the connected plugin identified by slug.
func (h *Hub) ListTools(ctx context.Context, slug string) ([]extsdk.ToolSpec, error) {
	p, ok := h.GetPeer(slug)
	if !ok {
		return nil, fmt.Errorf("%w: %q", ErrPluginOffline, slug)
	}
	return listPeerTools(ctx, p)
}

// InvokeTool invokes a tool on slug via `tool.invoke` (falling back to `tool.call` if the peer
// only implements the legacy alias).
func (h *Hub) InvokeTool(ctx context.Context, slug string, req extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
	p, ok := h.GetPeer(slug)
	if !ok {
		return nil, fmt.Errorf("%w: %q", ErrPluginOffline, slug)
	}
	return invokePeerTool(ctx, p, req)
}

// Search executes `search.query` against the connected plugin identified by slug.
func (h *Hub) Search(ctx context.Context, slug string, principal extsdk.Principal, q extsdk.SearchQuery) (*extsdk.SearchResponse, error) {
	p, ok := h.GetPeer(slug)
	if !ok {
		return nil, fmt.Errorf("%w: %q", ErrPluginOffline, slug)
	}
	return searchPeer(ctx, p, principal, q)
}

// ResolveResource executes `resource.resolve` against the connected plugin identified by slug.
func (h *Hub) ResolveResource(ctx context.Context, slug string, principal extsdk.Principal, uri extsdk.ResourceURI) (*extsdk.ResolvedResource, error) {
	p, ok := h.GetPeer(slug)
	if !ok {
		return nil, fmt.Errorf("%w: %q", ErrPluginOffline, slug)
	}
	return resolvePeerResource(ctx, p, principal, uri)
}

// DeliverEvent pushes a CloudEvents v1.0 DomainEvent to slug via `event.deliver`.
func (h *Hub) DeliverEvent(ctx context.Context, slug string, evt *extsdk.DomainEvent) error {
	p, ok := h.GetPeer(slug)
	if !ok {
		return fmt.Errorf("%w: %q", ErrPluginOffline, slug)
	}
	return deliverPeerEvent(ctx, p, evt)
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
	return r.providers[strings.ToLower(strings.TrimSpace(uri.Provider))]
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
		var rpcErr *RPCError
		if errors.As(err, &rpcErr) && rpcErr.Code == CodeMethodNotFound {
			raw, _, err = peer.Call(ctx, MethodToolCall, payload)
		}
	}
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

func resolveV1Manifest(slug string, peer *Peer, params *RegisterParams) *extsdk.Manifest {
	if params != nil {
		if params.LegacyManifest != nil {
			return params.LegacyManifest
		}
		if params.Manifest != nil {
			m := params.Manifest.ToManifestV1()
			if m != nil {
				return m
			}
		}
	}
	version := "0.1.0"
	if params != nil && strings.TrimSpace(params.Version) != "" {
		version = strings.TrimSpace(params.Version)
	}
	return &extsdk.Manifest{
		SchemaVersion: extsdk.SchemaVersionV1,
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

func collectPeerTools(peer *Peer, params *RegisterParams, timeout time.Duration) []extsdk.ToolSpec {
	if params != nil && len(params.Tools) > 0 {
		return params.Tools
	}
	if !hasCapTag(params, MethodToolList, MethodToolInvoke, MethodToolCall, "tools", "tool") {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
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
	out := make(map[string]bool)
	for _, p := range params.ResourceProviders {
		if k := strings.ToLower(strings.TrimSpace(p)); k != "" {
			out[k] = true
		}
	}
	if params.LegacyManifest != nil {
		for _, src := range params.LegacyManifest.Contributes.Sources {
			if k := strings.ToLower(strings.TrimSpace(src.Provider)); k != "" {
				out[k] = true
			}
		}
	}
	if len(out) == 0 && hasCapTag(params, MethodResourceResolve, "resource.resolver", "resolver") {
		out[strings.ToLower(strings.TrimSpace(slug))] = true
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
	if params.LegacyManifest != nil && params.LegacyManifest.Events != nil {
		return params.LegacyManifest.Events.Subscribes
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
