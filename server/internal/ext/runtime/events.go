package runtime

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"

	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

type eventSubscription struct {
	id         uint64
	pluginSlug string
	pattern    string
	handler    extsdk.EventHandlerFunc
}

type eventTable struct {
	subs []eventSubscription
}

// EventBus dispatches immutable CloudEvents v1.0 DomainEvents lock-free using
// copy-on-write subscription snapshots.
type EventBus struct {
	mu     sync.Mutex
	nextID uint64
	byID   map[uint64]eventSubscription
	table  atomic.Pointer[eventTable]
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
func (b *EventBus) Subscribe(pluginSlug, pattern string, fn extsdk.EventHandlerFunc) uint64 {
	if fn == nil || pattern == "" {
		return 0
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
	return id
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
	return len(tbl.subs)
}

// Publish validates and delivers evt to every matching active subscriber.
func (b *EventBus) Publish(ctx context.Context, evt *extsdk.DomainEvent) error {
	if err := evt.Validate(); err != nil {
		return err
	}
	tbl := b.table.Load()
	if tbl == nil || len(tbl.subs) == 0 {
		return nil
	}
	var errs []error
	for i := range tbl.subs {
		sub := tbl.subs[i]
		if !extsdk.MatchEventPattern(sub.pattern, evt.Type) {
			continue
		}
		if err := sub.handler(ctx, evt); err != nil {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

func (b *EventBus) rebuildLocked() {
	subs := make([]eventSubscription, 0, len(b.byID))
	for _, s := range b.byID {
		subs = append(subs, s)
	}
	b.table.Store(&eventTable{subs: subs})
}
