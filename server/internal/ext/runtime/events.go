package runtime

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"strings"
	"sync"
	"sync/atomic"

	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

var (
	// ErrEventForbidden is returned when a plugin scope attempts to subscribe to or publish a host-reserved event pattern/type.
	ErrEventForbidden = errors.New("runtime: event pattern or type reserved for host scope")
)

// IsReservedEventPattern reports whether pattern/type targets host-reserved namespaces
// ("*", "core.*", "approval.*").
func IsReservedEventPattern(pattern string) bool {
	p := strings.ToLower(strings.TrimSpace(pattern))
	if p == "*" || p == "core" || strings.HasPrefix(p, "core.") || p == "approval" || strings.HasPrefix(p, "approval.") {
		return true
	}
	return false
}

type eventSubscription struct {
	id         uint64
	pluginSlug string
	pattern    string
	handler    extsdk.EventHandlerFunc
}

type wildcardSubscription struct {
	sub    eventSubscription
	prefix string
	isStar bool
}

type eventTable struct {
	count     int
	exact     map[string][]eventSubscription
	wildcards []wildcardSubscription
}

// EventBus dispatches immutable CloudEvents v1.0 DomainEvents lock-free using
// copy-on-write subscription snapshots.
type EventBus struct {
	mu          sync.Mutex
	nextID      uint64
	byID        map[uint64]eventSubscription
	table       atomic.Pointer[eventTable]
	bridges     []*EventBusBridge
	bridgesSnap atomic.Pointer[[]*EventBusBridge]
}

// NewEventBus creates an empty EventBus.
func NewEventBus() *EventBus {
	b := &EventBus{
		byID: make(map[uint64]eventSubscription),
	}
	b.table.Store(&eventTable{})
	return b
}

// Subscribe registers fn for events matching pattern (exact, prefix.*, or *).
// Returns 0 if the subscription is invalid or forbidden for pluginSlug.
func (b *EventBus) Subscribe(pluginSlug, pattern string, fn extsdk.EventHandlerFunc) uint64 {
	id, err := b.SubscribeE(pluginSlug, pattern, fn)
	if err != nil {
		return 0
	}
	return id
}

// SubscribeE registers fn for events matching pattern, rejecting host-reserved patterns
// ("*", "core.*", "approval.*") for non-host plugin scopes.
func (b *EventBus) SubscribeE(pluginSlug, pattern string, fn extsdk.EventHandlerFunc) (uint64, error) {
	if fn == nil || strings.TrimSpace(pattern) == "" {
		return 0, errors.New("runtime: event handler and pattern are required")
	}
	if pluginSlug != "" && IsReservedEventPattern(pattern) {
		return 0, fmt.Errorf("%w: plugin %q cannot subscribe to %q", ErrEventForbidden, pluginSlug, pattern)
	}
	b.mu.Lock()
	defer b.mu.Unlock()

	b.nextID++
	id := b.nextID
	b.byID[id] = eventSubscription{
		id:         id,
		pluginSlug: pluginSlug,
		pattern:    pattern,
		handler:    fn,
	}
	b.rebuildLocked()
	return id, nil
}

// Unsubscribe removes a subscription by ID. Safe and idempotent.
func (b *EventBus) Unsubscribe(id uint64) {
	if id == 0 {
		return
	}
	b.mu.Lock()
	defer b.mu.Unlock()

	if _, ok := b.byID[id]; !ok {
		return
	}
	delete(b.byID, id)
	b.rebuildLocked()
}

// SubscriberCount returns the number of active subscriptions.
func (b *EventBus) SubscriberCount() int {
	tbl := b.table.Load()
	if tbl == nil {
		return 0
	}
	return tbl.count
}

// Publish validates and delivers evt to every matching active subscriber and bridged driver EventBus.
func (b *EventBus) Publish(ctx context.Context, evt *extsdk.DomainEvent) error {
	if err := evt.Validate(); err != nil {
		return err
	}
	tbl := b.table.Load()
	bridges := b.bridgesSnap.Load()
	if (tbl == nil || tbl.count == 0) && bridges == nil {
		return nil
	}
	var errs []error
	if tbl != nil && tbl.count > 0 {
		if exactSubs := tbl.exact[evt.Type]; len(exactSubs) > 0 {
			for i := range exactSubs {
				if err := invokeEventHandlerSafe(ctx, exactSubs[i], evt); err != nil {
					errs = append(errs, err)
				}
			}
		}
		evtType := evt.Type
		for i := range tbl.wildcards {
			w := tbl.wildcards[i]
			if w.isStar {
				if evtType == "" {
					continue
				}
			} else if !strings.HasPrefix(evtType, w.prefix) || len(evtType) <= len(w.prefix) {
				continue
			}
			if err := invokeEventHandlerSafe(ctx, w.sub, evt); err != nil {
				errs = append(errs, err)
			}
		}
	}
	if bridges != nil {
		for _, br := range *bridges {
			if err := br.forwardToDriver(ctx, evt); err != nil {
				errs = append(errs, err)
			}
		}
	}
	if len(errs) == 0 {
		return nil
	}
	return errors.Join(errs...)
}

func invokeEventHandlerSafe(ctx context.Context, sub eventSubscription, evt *extsdk.DomainEvent) (err error) {
	defer func() {
		if r := recover(); r != nil {
			err = fmt.Errorf("runtime: event subscriber %q (pattern %q) panicked: %v", sub.pluginSlug, sub.pattern, r)
		}
	}()
	return sub.handler(ctx, evt)
}

func (b *EventBus) rebuildLocked() {
	subs := make([]eventSubscription, 0, len(b.byID))
	for _, s := range b.byID {
		subs = append(subs, s)
	}
	sort.Slice(subs, func(i, j int) bool {
		return subs[i].id < subs[j].id
	})

	exact := make(map[string][]eventSubscription, len(subs))
	var wildcards []wildcardSubscription
	for _, s := range subs {
		if s.pattern == "*" {
			wildcards = append(wildcards, wildcardSubscription{sub: s, isStar: true})
		} else if strings.HasSuffix(s.pattern, ".*") {
			wildcards = append(wildcards, wildcardSubscription{
				sub:    s,
				prefix: strings.TrimSuffix(s.pattern, "*"),
			})
		} else {
			exact[s.pattern] = append(exact[s.pattern], s)
		}
	}
	b.table.Store(&eventTable{
		count:     len(b.byID),
		exact:     exact,
		wildcards: wildcards,
	})
}
