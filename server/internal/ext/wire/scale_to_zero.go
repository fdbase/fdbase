package wire

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"golang.org/x/sync/singleflight"
)

const (
	// DefaultHibernateIdleTTL is the default inactivity duration before Scale-to-Zero gracefully hibernates an idle plugin.
	DefaultHibernateIdleTTL = 5 * time.Minute
	// DefaultWakeTimeout bounds how long EnsureAwake waits for a waking sidecar to connect & register.
	DefaultWakeTimeout = 10 * time.Second
)

// HibernatedPluginSpec registers a Scale-to-Zero plugin whose manifest/routes/tools stay resident
// while 0 OS processes run, waking on first RPC and hibernating cleanly after IdleTTL.
type HibernatedPluginSpec struct {
	Slug        string
	Meta        RegisterParams
	IdleTTL     time.Duration
	WakeTimeout time.Duration
	Wake        func(ctx context.Context, slug string) error
	Hibernate   func(ctx context.Context, slug string) error
}

type hibernatedEntry struct {
	spec       HibernatedPluginSpec
	hibernated bool
	waitCh     chan struct{} // closed when peer connects/registers
}

// DemandActivator coordinates Scale-to-Zero demand activation for a Hub:
//   - Keeps dormant plugin registrations known in memory with 0 OS processes.
//   - Coalesces concurrent wake-on-RPC bursts via singleflight so each plugin spawns at most once.
//   - Gracefully drains active RPCs and invokes Hibernate (SIGTERM) after IdleTTL inactivity.
type DemandActivator struct {
	hub *Hub

	mu      sync.Mutex
	entries map[string]*hibernatedEntry
	sf      singleflight.Group
}

// NewDemandActivator constructs a Scale-to-Zero DemandActivator attached to hub.
func NewDemandActivator(hub *Hub) *DemandActivator {
	return &DemandActivator{
		hub:     hub,
		entries: make(map[string]*hibernatedEntry),
	}
}

// RegisterHibernated registers or updates a Scale-to-Zero plugin descriptor.
func (d *DemandActivator) RegisterHibernated(spec HibernatedPluginSpec) error {
	if d == nil {
		return errors.New("wire: demand activator is nil")
	}
	slug := strings.TrimSpace(spec.Slug)
	if !isValidWireSlug(slug) {
		return fmt.Errorf("wire: invalid hibernated plugin slug %q", spec.Slug)
	}
	if spec.Wake == nil {
		return fmt.Errorf("wire: wake callback is required for %q", slug)
	}
	if spec.IdleTTL <= 0 {
		spec.IdleTTL = DefaultHibernateIdleTTL
	}
	if spec.WakeTimeout <= 0 {
		spec.WakeTimeout = DefaultWakeTimeout
	}
	spec.Slug = slug

	d.mu.Lock()
	_, existed := d.entries[slug]
	isOnline := d.hub != nil && func() bool { _, ok := d.hub.GetPeer(slug); return ok }()
	d.entries[slug] = &hibernatedEntry{
		spec:       spec,
		hibernated: !isOnline,
		waitCh:     make(chan struct{}),
	}
	if isOnline {
		close(d.entries[slug].waitCh)
	} else if !existed {
		DefaultMetrics.HibernatedPlugins.Add(1)
	}
	d.mu.Unlock()
	return nil
}

// Unregister removes a plugin from Scale-to-Zero tracking (e.g. on Uninstall).
func (d *DemandActivator) Unregister(slug string) {
	if d == nil {
		return
	}
	slug = strings.TrimSpace(slug)
	d.mu.Lock()
	if ent, ok := d.entries[slug]; ok {
		if ent.hibernated {
			DefaultMetrics.HibernatedPlugins.Add(-1)
		}
		delete(d.entries, slug)
	}
	d.mu.Unlock()
}

// NotifyConnected marks slug as awake and unblocks any callers waiting in EnsureAwake.
func (d *DemandActivator) NotifyConnected(slug string) {
	if d == nil {
		return
	}
	slug = strings.TrimSpace(slug)
	d.mu.Lock()
	if ent, ok := d.entries[slug]; ok {
		if ent.hibernated {
			ent.hibernated = false
			DefaultMetrics.HibernatedPlugins.Add(-1)
		}
		select {
		case <-ent.waitCh:
		default:
			close(ent.waitCh)
		}
	}
	d.mu.Unlock()
}

// IsHibernated reports whether slug is currently tracked in hibernated (0-process) state.
func (d *DemandActivator) IsHibernated(slug string) bool {
	if d == nil {
		return false
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	ent, ok := d.entries[strings.TrimSpace(slug)]
	return ok && ent.hibernated
}

// EnsureAwake returns the active *Peer for slug, transparently waking a hibernated plugin
// once via singleflight and waiting until it completes plugin.register.
func (d *DemandActivator) EnsureAwake(ctx context.Context, slug string) (*Peer, error) {
	if d == nil || d.hub == nil {
		return nil, fmt.Errorf("%w: %q", ErrPluginOffline, slug)
	}
	slug = strings.TrimSpace(slug)
	if peer, ok := d.hub.GetPeer(slug); ok && peer != nil && !peer.IsClosed() {
		return peer, nil
	}

	d.mu.Lock()
	ent, ok := d.entries[slug]
	if !ok {
		d.mu.Unlock()
		return nil, fmt.Errorf("%w: %q", ErrPluginOffline, slug)
	}
	spec := ent.spec
	d.mu.Unlock()

	if ctx == nil {
		ctx = context.Background()
	}
	wakeCtx, cancel := context.WithTimeout(ctx, spec.WakeTimeout)
	defer cancel()

	v, err, _ := d.sf.Do(slug, func() (any, error) {
		if peer, ok := d.hub.GetPeer(slug); ok && peer != nil && !peer.IsClosed() {
			return peer, nil
		}
		d.mu.Lock()
		cur := d.entries[slug]
		if cur == nil {
			d.mu.Unlock()
			return nil, fmt.Errorf("%w: %q", ErrPluginOffline, slug)
		}
		// Reset waitCh before triggering wake so NotifyConnected closes this generation's channel.
		select {
		case <-cur.waitCh:
			cur.waitCh = make(chan struct{})
		default:
		}
		waitCh := cur.waitCh
		d.mu.Unlock()

		DefaultMetrics.WakeupsTotal.Add(1)
		if err := spec.Wake(wakeCtx, slug); err != nil {
			return nil, fmt.Errorf("wire: wake hibernated plugin %q: %w", slug, err)
		}

		// Fast path if Wake already caused connection synchronously.
		if peer, ok := d.hub.GetPeer(slug); ok && peer != nil && !peer.IsClosed() {
			return peer, nil
		}
		select {
		case <-waitCh:
		case <-wakeCtx.Done():
			return nil, fmt.Errorf("wire: timed out waking plugin %q: %w", slug, wakeCtx.Err())
		}
		if peer, ok := d.hub.GetPeer(slug); ok && peer != nil && !peer.IsClosed() {
			return peer, nil
		}
		return nil, fmt.Errorf("%w: %q woke but peer did not register", ErrPluginOffline, slug)
	})
	if err != nil {
		return nil, err
	}
	return v.(*Peer), nil
}

// SweepIdle inspects all tracked Scale-to-Zero plugins, gracefully drains and hibernates any
// peer whose LastAppActivity exceeds its IdleTTL, and returns the list of hibernated slugs.
func (d *DemandActivator) SweepIdle(ctx context.Context, now time.Time) []string {
	if d == nil || d.hub == nil {
		return nil
	}
	if now.IsZero() {
		now = time.Now().UTC()
	}
	if ctx == nil {
		ctx = context.Background()
	}

	type candidate struct {
		slug string
		peer *Peer
		spec HibernatedPluginSpec
	}
	d.mu.Lock()
	var cands []candidate
	for slug, ent := range d.entries {
		if ent.hibernated {
			continue
		}
		peer, ok := d.hub.GetPeer(slug)
		if !ok || peer == nil || peer.IsClosed() {
			ent.hibernated = true
			DefaultMetrics.HibernatedPlugins.Add(1)
			continue
		}
		if peer.ActiveRPCs() == 0 && now.Sub(peer.LastAppActivity()) >= ent.spec.IdleTTL {
			cands = append(cands, candidate{slug: slug, peer: peer, spec: ent.spec})
		}
	}
	d.mu.Unlock()

	var hibernated []string
	for _, c := range cands {
		drainCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
		_ = c.peer.Drain(drainCtx)
		cancel()
		_ = c.peer.Close()
		if c.spec.Hibernate != nil {
			_ = c.spec.Hibernate(ctx, c.slug)
		}
		d.mu.Lock()
		if ent, ok := d.entries[c.slug]; ok && !ent.hibernated {
			ent.hibernated = true
			ent.waitCh = make(chan struct{})
			DefaultMetrics.HibernatedPlugins.Add(1)
		}
		d.mu.Unlock()
		hibernated = append(hibernated, c.slug)
	}
	return hibernated
}
