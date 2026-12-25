package overlay

import (
	"fmt"
	"sync"
	"testing"
	"time"
)

func TestOverlayL1Cache_BoundedSIEVE_TTL_AndInvalidationHooks(t *testing.T) {
	now := time.Date(2026, 12, 24, 12, 0, 0, 0, time.UTC)
	var clockMu sync.Mutex
	clock := func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return now
	}
	advance := func(d time.Duration) {
		clockMu.Lock()
		now = now.Add(d)
		clockMu.Unlock()
	}

	s := NewStore(nil)
	s.SetCacheConfig(30*time.Second, 2)
	s.SetCacheClock(clock)

	var events []InvalidationEvent
	s.SetOnInvalidate(func(evt InvalidationEvent) {
		events = append(events, evt)
	})

	k1 := effectiveCacheKey{orgID: "org-1", spaceID: "sp-1", slug: "crm-fitout"}
	k2 := effectiveCacheKey{orgID: "org-1", spaceID: "sp-2", slug: "crm-fitout"}
	k3 := effectiveCacheKey{orgID: "org-2", spaceID: "sp-1", slug: "erp-fitout"}

	c1 := &EffectiveConfig{Slug: "crm-fitout", Version: "v1.0", OrgID: "org-1", SpaceID: "sp-1", Effective: map[string]any{"mode": "dark"}}
	c2 := &EffectiveConfig{Slug: "crm-fitout", Version: "v1.0", OrgID: "org-1", SpaceID: "sp-2", Effective: map[string]any{"mode": "light"}}
	c3 := &EffectiveConfig{Slug: "erp-fitout", Version: "v1.0", OrgID: "org-2", SpaceID: "sp-1", Effective: map[string]any{"mode": "auto"}}

	s.putCachedEffective(k1, c1)
	s.putCachedEffective(k2, c2)

	// Hit k1 so SIEVE marks it visited; k2 remains unvisited.
	if got, ok := s.getCachedEffective(k1); !ok || got != c1 {
		t.Fatalf("expected k1 cache hit, got ok=%v cfg=%+v", ok, got)
	}
	// Inserting k3 into cap=2 cache evicts unvisited k2 and preserves visited k1.
	s.putCachedEffective(k3, c3)
	if s.CacheLen() != 2 {
		t.Fatalf("CacheLen = %d, want 2", s.CacheLen())
	}
	if _, ok := s.getCachedEffective(k2); ok {
		t.Fatalf("expected unvisited k2 to be evicted")
	}
	if _, ok := s.getCachedEffective(k1); !ok {
		t.Fatalf("expected visited k1 to survive eviction")
	}

	// CloneEffectiveConfig returns an isolated mutable copy.
	cloned := CloneEffectiveConfig(c1)
	cloned.Effective["mode"] = "mutated"
	if c1.Effective["mode"] != "dark" {
		t.Fatalf("CloneEffectiveConfig aliased cached map")
	}

	// Targeted invalidation by tenant, org+bundle, bundle, and HA ApplyInvalidation.
	s.InvalidateTenantOverlay("org-1", "sp-1", "crm-fitout")
	if _, ok := s.getCachedEffective(k1); ok {
		t.Fatalf("expected k1 invalidated by InvalidateTenantOverlay")
	}
	if len(events) != 1 || events[0].Scope != "tenant" || events[0].Slug != "crm-fitout" {
		t.Fatalf("unexpected invalidation event: %+v", events)
	}

	// Remote HA ApplyInvalidation evicts without re-emitting outbound hook.
	s.ApplyInvalidation(InvalidationEvent{Scope: "bundle", Slug: "erp-fitout"})
	if _, ok := s.getCachedEffective(k3); ok {
		t.Fatalf("expected k3 invalidated by ApplyInvalidation(bundle)")
	}
	if len(events) != 1 {
		t.Fatalf("ApplyInvalidation must not re-fire onInvalidate hook, got %d events", len(events))
	}

	// TTL expiration lazily evicts stale entries.
	s.putCachedEffective(k1, c1)
	advance(31 * time.Second)
	if _, ok := s.getCachedEffective(k1); ok {
		t.Fatalf("expected expired k1 to miss after TTL")
	}
	if s.CacheLen() != 0 {
		t.Fatalf("expected CacheLen=0 after lazy TTL eviction, got %d", s.CacheLen())
	}

	// Disabling cache clears entries and skips caching.
	s.putCachedEffective(k1, c1)
	s.SetCacheConfig(0, 0)
	if s.CacheLen() != 0 {
		t.Fatalf("expected empty cache when disabled")
	}
	s.putCachedEffective(k1, c1)
	if s.CacheLen() != 0 {
		t.Fatalf("disabled cache must not store entries")
	}
}

func BenchmarkOverlayStore_L1CacheHit(b *testing.B) {
	s := NewStore(nil)
	for i := 0; i < 64; i++ {
		k := effectiveCacheKey{orgID: fmt.Sprintf("org-%d", i), spaceID: "sp-1", slug: "acme-fitout"}
		s.putCachedEffective(k, &EffectiveConfig{
			Slug:          "acme-fitout",
			Version:       "v1.1",
			OrgID:         k.orgID,
			SpaceID:       k.spaceID,
			OverlayActive: true,
			Effective:     map[string]any{"locale": "zh-CN", "theme": map[string]any{"mode": "dark"}},
		})
	}
	hotKey := effectiveCacheKey{orgID: "org-7", spaceID: "sp-1", slug: "acme-fitout"}
	// Warm visited bit.
	_, _ = s.getCachedEffective(hotKey)

	b.ReportAllocs()
	b.ResetTimer()
	b.RunParallel(func(pb *testing.PB) {
		for pb.Next() {
			cfg, ok := s.getCachedEffective(hotKey)
			if !ok || cfg == nil {
				b.Fatal("expected L1 cache hit")
			}
		}
	})
}
