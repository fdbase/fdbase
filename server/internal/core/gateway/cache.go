package gateway

import (
	"container/list"
	"context"
	"encoding/json"
	"maps"
	"strings"
	"sync"
	"time"

	platformha "github.com/fdbase/fdbase/server/internal/platform/ha"
)

const (
	// DefaultGatewayCacheTTL bounds decrypted credentials and routing/policy snapshots in memory.
	DefaultGatewayCacheTTL = 60 * time.Second

	// EventGatewayCacheInvalidated is the low-frequency platform/ha ControlSignal broadcast
	// whenever provider credentials, model aliases, or tenant policies are rotated or updated.
	EventGatewayCacheInvalidated = "gateway.cache.invalidated"

	defaultProviderCacheCap = 512
	defaultAliasCacheCap    = 1024
	defaultSpaceCacheCap    = 1024
	defaultOrgCacheCap      = 256
)

// GatewayInvalidationBus is the minimal platform/ha.ControlBus contract for cross-replica
// gateway L1 cache invalidation on secret rotation and routing/policy mutations.
type GatewayInvalidationBus interface {
	Publish(ctx context.Context, sig platformha.ControlSignal) error
	Subscribe(eventType string, handler platformha.SignalHandler) func()
}

type gatewayCacheInvalidationPayload struct {
	Kind  string `json:"kind"` // "provider" | "alias" | "space" | "org" | "all"
	OrgID string `json:"org_id,omitempty"`
	ID    string `json:"id,omitempty"`
}

type lruEntry[V any] struct {
	key      string
	val      V
	cachedAt time.Time
}

type boundedLRU[V any] struct {
	mu       sync.Mutex
	capacity int
	ttl      time.Duration
	now      func() time.Time
	items    map[string]*list.Element
	order    *list.List
}

func newBoundedLRU[V any](capacity int, ttl time.Duration, now func() time.Time) *boundedLRU[V] {
	if capacity <= 0 {
		capacity = 256
	}
	if now == nil {
		now = func() time.Time { return time.Now().UTC() }
	}
	return &boundedLRU[V]{
		capacity: capacity,
		ttl:      ttl,
		now:      now,
		items:    make(map[string]*list.Element),
		order:    list.New(),
	}
}

func (c *boundedLRU[V]) get(key string) (V, bool) {
	var zero V
	if c == nil || c.ttl <= 0 || key == "" {
		return zero, false
	}
	now := c.now()
	c.mu.Lock()
	defer c.mu.Unlock()

	el, ok := c.items[key]
	if !ok {
		return zero, false
	}
	ent := el.Value.(*lruEntry[V])
	if now.Sub(ent.cachedAt) >= c.ttl {
		c.order.Remove(el)
		delete(c.items, key)
		return zero, false
	}
	c.order.MoveToFront(el)
	return ent.val, true
}

func (c *boundedLRU[V]) put(key string, val V) {
	if c == nil || c.ttl <= 0 || key == "" {
		return
	}
	now := c.now()
	c.mu.Lock()
	defer c.mu.Unlock()

	if el, ok := c.items[key]; ok {
		ent := el.Value.(*lruEntry[V])
		ent.val = val
		ent.cachedAt = now
		c.order.MoveToFront(el)
		return
	}
	for c.order.Len() >= c.capacity {
		back := c.order.Back()
		if back == nil {
			break
		}
		ev := back.Value.(*lruEntry[V])
		c.order.Remove(back)
		delete(c.items, ev.key)
	}
	el := c.order.PushFront(&lruEntry[V]{key: key, val: val, cachedAt: now})
	c.items[key] = el
}

func (c *boundedLRU[V]) delete(key string) {
	if c == nil || key == "" {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if el, ok := c.items[key]; ok {
		c.order.Remove(el)
		delete(c.items, key)
	}
}

func (c *boundedLRU[V]) deletePrefix(prefix string) {
	if c == nil || prefix == "" {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	for k, el := range c.items {
		if strings.HasPrefix(k, prefix) {
			c.order.Remove(el)
			delete(c.items, k)
		}
	}
}

func (c *boundedLRU[V]) clear() {
	if c == nil {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.items = make(map[string]*list.Element)
	c.order.Init()
}

type gatewayL1Cache struct {
	providersByID    *boundedLRU[ProviderSecret]
	providersBySlug  *boundedLRU[ProviderSecret]
	localProviders   *boundedLRU[[]ProviderSecret]
	aliasCandidates  *boundedLRU[[]*ResolvedModel]
	spaceModelPolicy *boundedLRU[string]
	spacePIIPolicy   *boundedLRU[string]
	orgBaseCurrency  *boundedLRU[string]

	busMu   sync.Mutex
	haBus   GatewayInvalidationBus
	haUnsub func()
}

func newGatewayL1Cache(ttl time.Duration, now func() time.Time) *gatewayL1Cache {
	if ttl <= 0 {
		ttl = DefaultGatewayCacheTTL
	}
	if now == nil {
		now = func() time.Time { return time.Now().UTC() }
	}
	return &gatewayL1Cache{
		providersByID:    newBoundedLRU[ProviderSecret](defaultProviderCacheCap, ttl, now),
		providersBySlug:  newBoundedLRU[ProviderSecret](defaultProviderCacheCap, ttl, now),
		localProviders:   newBoundedLRU[[]ProviderSecret](defaultOrgCacheCap, ttl, now),
		aliasCandidates:  newBoundedLRU[[]*ResolvedModel](defaultAliasCacheCap, ttl, now),
		spaceModelPolicy: newBoundedLRU[string](defaultSpaceCacheCap, ttl, now),
		spacePIIPolicy:   newBoundedLRU[string](defaultSpaceCacheCap, ttl, now),
		orgBaseCurrency:  newBoundedLRU[string](defaultOrgCacheCap, ttl, now),
	}
}

func (c *gatewayL1Cache) attachBus(bus GatewayInvalidationBus) func() {
	if c == nil {
		return func() {}
	}
	c.busMu.Lock()
	if c.haUnsub != nil {
		prev := c.haUnsub
		c.haUnsub = nil
		c.haBus = nil
		c.busMu.Unlock()
		prev()
		c.busMu.Lock()
	}
	if bus == nil {
		c.busMu.Unlock()
		return func() {}
	}
	c.haBus = bus
	unsub := bus.Subscribe(EventGatewayCacheInvalidated, c.handleRemoteInvalidation)
	c.haUnsub = unsub
	c.busMu.Unlock()

	var once sync.Once
	return func() {
		once.Do(func() {
			if unsub != nil {
				unsub()
			}
			c.busMu.Lock()
			if c.haBus == bus {
				c.haBus = nil
				c.haUnsub = nil
			}
			c.busMu.Unlock()
		})
	}
}

func (c *gatewayL1Cache) handleRemoteInvalidation(_ context.Context, sig platformha.ControlSignal) {
	if c == nil || len(sig.Data) == 0 {
		return
	}
	var p gatewayCacheInvalidationPayload
	if err := json.Unmarshal(sig.Data, &p); err != nil {
		return
	}
	c.applyInvalidationLocal(p)
}

func (c *gatewayL1Cache) applyInvalidationLocal(p gatewayCacheInvalidationPayload) {
	if c == nil {
		return
	}
	orgID := strings.TrimSpace(p.OrgID)
	id := strings.TrimSpace(p.ID)
	switch p.Kind {
	case "provider":
		if orgID != "" {
			if id != "" {
				c.providersByID.delete(orgID + ":" + id)
			} else {
				c.providersByID.deletePrefix(orgID + ":")
			}
			c.providersBySlug.deletePrefix(orgID + ":")
			c.localProviders.delete(orgID)
			c.aliasCandidates.deletePrefix(orgID + "\x00")
		} else {
			c.providersByID.clear()
			c.providersBySlug.clear()
			c.localProviders.clear()
			c.aliasCandidates.clear()
		}
	case "alias":
		if orgID != "" {
			c.aliasCandidates.deletePrefix(orgID + "\x00")
		} else {
			c.aliasCandidates.clear()
		}
	case "space":
		if orgID != "" && id != "" {
			c.spaceModelPolicy.delete(orgID + ":" + id)
		} else if orgID != "" {
			c.spaceModelPolicy.deletePrefix(orgID + ":")
		} else {
			c.spaceModelPolicy.clear()
		}
		if id != "" {
			c.spacePIIPolicy.delete(id)
		} else {
			c.spacePIIPolicy.clear()
		}
	case "org":
		if orgID != "" {
			c.providersByID.deletePrefix(orgID + ":")
			c.providersBySlug.deletePrefix(orgID + ":")
			c.localProviders.delete(orgID)
			c.aliasCandidates.deletePrefix(orgID + "\x00")
			c.spaceModelPolicy.deletePrefix(orgID + ":")
			c.orgBaseCurrency.delete(orgID)
		} else {
			c.clearAllLocal()
		}
	case "all":
		c.clearAllLocal()
	}
}

func (c *gatewayL1Cache) clearAllLocal() {
	if c == nil {
		return
	}
	c.providersByID.clear()
	c.providersBySlug.clear()
	c.localProviders.clear()
	c.aliasCandidates.clear()
	c.spaceModelPolicy.clear()
	c.spacePIIPolicy.clear()
	c.orgBaseCurrency.clear()
}

func (c *gatewayL1Cache) broadcast(p gatewayCacheInvalidationPayload) {
	if c == nil {
		return
	}
	c.busMu.Lock()
	bus := c.haBus
	c.busMu.Unlock()
	if bus == nil {
		return
	}
	raw, err := json.Marshal(p)
	if err != nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	_ = bus.Publish(ctx, platformha.ControlSignal{
		Type:  EventGatewayCacheInvalidated,
		OrgID: p.OrgID,
		Data:  raw,
	})
}

func (c *gatewayL1Cache) invalidate(p gatewayCacheInvalidationPayload) {
	if c == nil {
		return
	}
	c.applyInvalidationLocal(p)
	c.broadcast(p)
}

// SetControlBus wires a platform/ha.ControlBus for cross-replica gateway L1 cache invalidation
// on provider secret rotation, alias updates, and tenant policy changes. Pass nil to detach.
func (s *Store) SetControlBus(bus *platformha.ControlBus) {
	if s == nil || s.cache == nil {
		return
	}
	if bus == nil {
		s.cache.attachBus(nil)
		return
	}
	s.cache.attachBus(bus)
}

// AttachControlBus attaches any GatewayInvalidationBus implementation and returns an unsubscribe func.
func (s *Store) AttachControlBus(bus GatewayInvalidationBus) func() {
	if s == nil || s.cache == nil {
		return func() {}
	}
	return s.cache.attachBus(bus)
}

// InvalidateProviderCache purges cached decrypted secrets and routing candidates for providerID
// locally and broadcasts an invalidation signal to peer replicas over ControlBus.
func (s *Store) InvalidateProviderCache(orgID, providerID string) {
	if s == nil || s.cache == nil {
		return
	}
	s.cache.invalidate(gatewayCacheInvalidationPayload{Kind: "provider", OrgID: strings.TrimSpace(orgID), ID: strings.TrimSpace(providerID)})
}

// InvalidateAliasCache purges cached routing snapshots for orgID locally and across replicas.
func (s *Store) InvalidateAliasCache(orgID string) {
	if s == nil || s.cache == nil {
		return
	}
	s.cache.invalidate(gatewayCacheInvalidationPayload{Kind: "alias", OrgID: strings.TrimSpace(orgID)})
}

// InvalidateSpacePolicyCache purges cached SpaceModelPolicy & SpacePIIPolicy entries locally and across replicas.
func (s *Store) InvalidateSpacePolicyCache(orgID, spaceID string) {
	if s == nil || s.cache == nil {
		return
	}
	s.cache.invalidate(gatewayCacheInvalidationPayload{Kind: "space", OrgID: strings.TrimSpace(orgID), ID: strings.TrimSpace(spaceID)})
}

// InvalidateOrgCache purges all cached gateway metadata for orgID locally and across replicas.
func (s *Store) InvalidateOrgCache(orgID string) {
	if s == nil || s.cache == nil {
		return
	}
	s.cache.invalidate(gatewayCacheInvalidationPayload{Kind: "org", OrgID: strings.TrimSpace(orgID)})
}

// InvalidateAllCaches clears all L1 gateway snapshots locally and broadcasts a cluster-wide purge.
func (s *Store) InvalidateAllCaches() {
	if s == nil || s.cache == nil {
		return
	}
	s.cache.invalidate(gatewayCacheInvalidationPayload{Kind: "all"})
}

func cloneProvider(p Provider) Provider {
	cp := p
	if p.ExtraHeaderKeys != nil {
		cp.ExtraHeaderKeys = append([]string(nil), p.ExtraHeaderKeys...)
	}
	if p.ExtraHeadersMasked != nil {
		cp.ExtraHeadersMasked = maps.Clone(p.ExtraHeadersMasked)
	}
	if p.Capabilities != nil {
		cp.Capabilities = maps.Clone(p.Capabilities)
	}
	if p.CompatFlags != nil {
		cp.CompatFlags = maps.Clone(p.CompatFlags)
	}
	if p.RequestOptions != nil {
		cp.RequestOptions = maps.Clone(p.RequestOptions)
	}
	if p.DiscoveredModels != nil {
		cp.DiscoveredModels = append([]DiscoveredModel(nil), p.DiscoveredModels...)
	}
	if p.LastProbeAt != nil {
		t := *p.LastProbeAt
		cp.LastProbeAt = &t
	}
	if p.LastProbeLatencyMS != nil {
		v := *p.LastProbeLatencyMS
		cp.LastProbeLatencyMS = &v
	}
	return cp
}

func cloneProviderSecret(sec ProviderSecret) ProviderSecret {
	cp := ProviderSecret{
		Provider: cloneProvider(sec.Provider),
		APIKey:   sec.APIKey,
	}
	if sec.ExtraHeaders != nil {
		cp.ExtraHeaders = maps.Clone(sec.ExtraHeaders)
	}
	return cp
}

func cloneProviderSecretSlice(in []ProviderSecret) []ProviderSecret {
	if in == nil {
		return nil
	}
	out := make([]ProviderSecret, len(in))
	for i := range in {
		out[i] = cloneProviderSecret(in[i])
	}
	return out
}

func cloneResolvedModel(m *ResolvedModel) *ResolvedModel {
	if m == nil {
		return nil
	}
	cp := *m
	cp.Provider = cloneProvider(m.Provider)
	if m.ExtraHeaders != nil {
		cp.ExtraHeaders = maps.Clone(m.ExtraHeaders)
	}
	if m.FallbackChain != nil {
		cp.FallbackChain = make([]FallbackTarget, len(m.FallbackChain))
		for i, hop := range m.FallbackChain {
			ch := hop
			if hop.OnErrors != nil {
				ch.OnErrors = append([]string(nil), hop.OnErrors...)
			}
			cp.FallbackChain[i] = ch
		}
	}
	if m.PricingOverrides != nil {
		cp.PricingOverrides = maps.Clone(m.PricingOverrides)
	}
	return &cp
}

func cloneResolvedModelSlice(in []*ResolvedModel) []*ResolvedModel {
	if in == nil {
		return nil
	}
	out := make([]*ResolvedModel, len(in))
	for i := range in {
		out[i] = cloneResolvedModel(in[i])
	}
	return out
}
