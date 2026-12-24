package runtime

import (
	"context"
	"errors"
	"fmt"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

const bridgeRecentIDCapacity = 4096

type bridgeDirection uint8

const (
	dirFromDriver bridgeDirection = 1
	dirFromCordis bridgeDirection = 2
)

type bridgeMarkerKey struct{}

type bridgeMarker struct {
	dir     bridgeDirection
	eventID string
	parent  *bridgeMarker
}

func withBridgeMarker(ctx context.Context, dir bridgeDirection, eventID string) context.Context {
	if ctx == nil {
		ctx = context.Background()
	}
	prev, _ := ctx.Value(bridgeMarkerKey{}).(*bridgeMarker)
	return context.WithValue(ctx, bridgeMarkerKey{}, &bridgeMarker{
		dir:     dir,
		eventID: eventID,
		parent:  prev,
	})
}

func hasBridgeMarker(ctx context.Context, dir bridgeDirection, eventID string) bool {
	if ctx == nil || eventID == "" {
		return false
	}
	for cur, _ := ctx.Value(bridgeMarkerKey{}).(*bridgeMarker); cur != nil; cur = cur.parent {
		if cur.dir == dir && cur.eventID == eventID {
			return true
		}
	}
	return false
}

// recentIDSet is a bounded O(1) ring-backed set of recently bridged event IDs
// guarding against echo loops even when an async handler detaches context.Context.
type recentIDSet struct {
	mu    sync.Mutex
	cap   int
	ring  []string
	next  int
	items map[string]struct{}
}

func newRecentIDSet(capacity int) *recentIDSet {
	if capacity <= 0 {
		capacity = bridgeRecentIDCapacity
	}
	return &recentIDSet{
		cap:   capacity,
		ring:  make([]string, capacity),
		items: make(map[string]struct{}, capacity),
	}
}

func (s *recentIDSet) Add(id string) {
	if s == nil || id == "" {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, exists := s.items[id]; exists {
		return
	}
	if old := s.ring[s.next]; old != "" {
		delete(s.items, old)
	}
	s.ring[s.next] = id
	s.next = (s.next + 1) % s.cap
	s.items[id] = struct{}{}
}

func (s *recentIDSet) Contains(id string) bool {
	if s == nil || id == "" {
		return false
	}
	s.mu.Lock()
	_, ok := s.items[id]
	s.mu.Unlock()
	return ok
}

var fallbackBridgeEventSeq atomic.Uint64

// DriverEventToDomainEvent converts a platform drivers.Event into a CloudEvents v1.0 DomainEvent.
// Legacy subject values that do not satisfy strict 4-segment fdb:// URI syntax are preserved
// on DomainEvent.Subject while leaving DomainEvent.SubjectURI empty so validation succeeds.
func DriverEventToDomainEvent(evt drivers.Event) *extsdk.DomainEvent {
	specVer := strings.TrimSpace(evt.SpecVersion)
	if specVer == "" {
		specVer = extsdk.CloudEventsSpecVersion
	}
	id := strings.TrimSpace(evt.ID)
	if id == "" {
		id = fmt.Sprintf("bridge-%d", fallbackBridgeEventSeq.Add(1))
	}
	ts := evt.Time.UTC()
	if ts.IsZero() {
		ts = time.Now().UTC()
	}
	tCopy := ts
	rawSubject := strings.TrimSpace(evt.SubjectURI)
	subjectURI := ""
	if rawSubject != "" {
		if _, err := extsdk.ParseURI(rawSubject); err == nil {
			subjectURI = rawSubject
		}
	}
	return &extsdk.DomainEvent{
		SpecVersion:     specVer,
		ID:              id,
		Type:            strings.TrimSpace(evt.Type),
		Source:          strings.TrimSpace(evt.Source),
		DataContentType: "application/json",
		DataSchema:      extsdk.EventDataSchemaV1,
		OrgID:           strings.TrimSpace(evt.OrgID),
		SpaceID:         strings.TrimSpace(evt.SpaceID),
		SubjectURI:      subjectURI,
		Subject:         rawSubject,
		OccurredAt:      ts,
		Time:            &tCopy,
		Data:            evt.Data,
	}
}

// DomainEventToDriverEvent converts a CloudEvents v1.0 DomainEvent into a platform drivers.Event.
func DomainEventToDriverEvent(evt *extsdk.DomainEvent) drivers.Event {
	if evt == nil {
		return drivers.Event{}
	}
	specVer := strings.TrimSpace(evt.SpecVersion)
	if specVer == "" {
		specVer = drivers.CloudEventsSpecVersion
	}
	ts := evt.OccurredAt.UTC()
	if ts.IsZero() && evt.Time != nil {
		ts = evt.Time.UTC()
	}
	if ts.IsZero() {
		ts = time.Now().UTC()
	}
	subjectURI := strings.TrimSpace(evt.SubjectURI)
	if subjectURI == "" {
		subjectURI = strings.TrimSpace(evt.Subject)
	}
	return drivers.Event{
		SpecVersion: specVer,
		ID:          strings.TrimSpace(evt.ID),
		Type:        strings.TrimSpace(evt.Type),
		Source:      strings.TrimSpace(evt.Source),
		OrgID:       strings.TrimSpace(evt.OrgID),
		SpaceID:     strings.TrimSpace(evt.SpaceID),
		SubjectURI:  subjectURI,
		Time:        ts,
		Data:        evt.Data,
	}
}

func unwrapDriverEventBus(bus drivers.EventBus) drivers.EventBus {
	if u, ok := bus.(*UnifiedEventBus); ok && u != nil && u.driverBus != nil {
		return u.driverBus
	}
	return bus
}

func sameDriverEventBus(a, b drivers.EventBus) bool {
	if a == nil || b == nil {
		return false
	}
	a = unwrapDriverEventBus(a)
	b = unwrapDriverEventBus(b)
	ta := reflect.TypeOf(a)
	tb := reflect.TypeOf(b)
	if ta != tb || !ta.Comparable() {
		return false
	}
	return a == b
}

// EventBusBridge bidirectionally connects a platform drivers.EventBus and a Cordis *EventBus
// without infinite echo loops or polluting Cordis SubscriberCount().
type EventBusBridge struct {
	driverBus drivers.EventBus
	cordisBus *EventBus
	driverSub drivers.Subscription

	closeOnce      sync.Once
	closed         atomic.Bool
	fromDriverRing *recentIDSet
	fromCordisRing *recentIDSet
}

func (br *EventBusBridge) forwardToCordis(ctx context.Context, evt drivers.Event) {
	if br == nil || br.closed.Load() || br.cordisBus == nil {
		return
	}
	id := strings.TrimSpace(evt.ID)
	if id != "" && (hasBridgeMarker(ctx, dirFromCordis, id) || br.fromCordisRing.Contains(id)) {
		return
	}
	domEvt := DriverEventToDomainEvent(evt)
	if err := domEvt.Validate(); err != nil {
		return
	}
	br.fromDriverRing.Add(domEvt.ID)
	fwdCtx := withBridgeMarker(ctx, dirFromDriver, domEvt.ID)
	_ = br.cordisBus.Publish(fwdCtx, domEvt)
}

func (br *EventBusBridge) forwardToDriver(ctx context.Context, evt *extsdk.DomainEvent) error {
	if br == nil || br.closed.Load() || br.driverBus == nil || evt == nil {
		return nil
	}
	id := strings.TrimSpace(evt.ID)
	if id != "" && (hasBridgeMarker(ctx, dirFromDriver, id) || br.fromDriverRing.Contains(id)) {
		return nil
	}
	br.fromCordisRing.Add(id)
	fwdCtx := withBridgeMarker(ctx, dirFromCordis, id)
	if err := br.driverBus.Publish(fwdCtx, DomainEventToDriverEvent(evt)); err != nil {
		if errors.Is(err, drivers.ErrBusClosed) {
			return nil
		}
		return err
	}
	return nil
}

// Close detaches both directions of the bridge cleanly and is idempotent.
func (br *EventBusBridge) Close() error {
	if br == nil {
		return nil
	}
	br.closeOnce.Do(func() {
		br.closed.Store(true)
		if br.cordisBus != nil {
			br.cordisBus.detachBridge(br)
		}
		if br.driverSub != nil {
			br.driverSub.Unsubscribe()
		}
	})
	return nil
}

// BridgeDriverBus attaches a loop-free bidirectional EventBusBridge between b and driverBus.
// Calling BridgeDriverBus multiple times for the same driverBus is idempotent and returns
// the existing bridge without duplicating deliveries.
func (b *EventBus) BridgeDriverBus(driverBus drivers.EventBus) (*EventBusBridge, error) {
	if b == nil || driverBus == nil {
		return nil, nil
	}
	rawBus := unwrapDriverEventBus(driverBus)

	b.mu.Lock()
	for _, existing := range b.bridges {
		if sameDriverEventBus(existing.driverBus, rawBus) && !existing.closed.Load() {
			b.mu.Unlock()
			return existing, nil
		}
	}

	br := &EventBusBridge{
		driverBus:      rawBus,
		cordisBus:      b,
		fromDriverRing: newRecentIDSet(bridgeRecentIDCapacity),
		fromCordisRing: newRecentIDSet(bridgeRecentIDCapacity),
	}
	sub, err := rawBus.Subscribe("*", br.forwardToCordis)
	if err != nil {
		b.mu.Unlock()
		return nil, fmt.Errorf("runtime: bridge driver event bus: %w", err)
	}
	br.driverSub = sub
	b.bridges = append(b.bridges, br)
	b.rebuildBridgesLocked()
	b.mu.Unlock()
	return br, nil
}

// IsBridgedTo reports whether b currently has an active bidirectional bridge to driverBus.
func (b *EventBus) IsBridgedTo(driverBus drivers.EventBus) bool {
	if b == nil || driverBus == nil {
		return false
	}
	snap := b.bridgesSnap.Load()
	if snap == nil {
		return false
	}
	for _, br := range *snap {
		if !br.closed.Load() && sameDriverEventBus(br.driverBus, driverBus) {
			return true
		}
	}
	return false
}

func (b *EventBus) detachBridge(target *EventBusBridge) {
	if b == nil || target == nil {
		return
	}
	b.mu.Lock()
	for i, br := range b.bridges {
		if br == target {
			b.bridges = append(b.bridges[:i], b.bridges[i+1:]...)
			b.rebuildBridgesLocked()
			break
		}
	}
	b.mu.Unlock()
}

func (b *EventBus) rebuildBridgesLocked() {
	if len(b.bridges) == 0 {
		b.bridgesSnap.Store(nil)
		return
	}
	snap := make([]*EventBusBridge, len(b.bridges))
	copy(snap, b.bridges)
	b.bridgesSnap.Store(&snap)
}

// UnifiedEventBus presents a single unified facade over a platform drivers.EventBus and
// a Cordis *EventBus connected by a loop-free EventBusBridge.
type UnifiedEventBus struct {
	driverBus      drivers.EventBus
	cordisBus      *EventBus
	bridge         *EventBusBridge
	ownedDriverBus bool
}

var _ drivers.EventBus = (*UnifiedEventBus)(nil)

// NewUnifiedEventBus wires driverBus (defaulting to a fresh MemoryEventBus if nil)
// and cordisBus (defaulting to a fresh Cordis EventBus if nil) via a loop-free bridge.
func NewUnifiedEventBus(driverBus drivers.EventBus, cordisBus *EventBus) (*UnifiedEventBus, error) {
	owned := false
	if driverBus == nil {
		driverBus = drivers.NewMemoryEventBus()
		owned = true
	}
	if cordisBus == nil {
		cordisBus = NewEventBus()
	}
	br, err := cordisBus.BridgeDriverBus(driverBus)
	if err != nil {
		if owned {
			_ = driverBus.Close()
		}
		return nil, err
	}
	return &UnifiedEventBus{
		driverBus:      unwrapDriverEventBus(driverBus),
		cordisBus:      cordisBus,
		bridge:         br,
		ownedDriverBus: owned,
	}, nil
}

func (u *UnifiedEventBus) Name() string {
	if u == nil || u.driverBus == nil {
		return "unified"
	}
	return "unified:" + u.driverBus.Name()
}

func (u *UnifiedEventBus) DriverBus() drivers.EventBus {
	if u == nil {
		return nil
	}
	return u.driverBus
}

func (u *UnifiedEventBus) CordisBus() *EventBus {
	if u == nil {
		return nil
	}
	return u.cordisBus
}

func (u *UnifiedEventBus) Publish(ctx context.Context, evt drivers.Event) error {
	if u == nil || u.driverBus == nil {
		return drivers.ErrBusClosed
	}
	return u.driverBus.Publish(ctx, evt)
}

func (u *UnifiedEventBus) Subscribe(pattern string, handler drivers.EventHandler) (drivers.Subscription, error) {
	if u == nil || u.driverBus == nil {
		return nil, drivers.ErrBusClosed
	}
	return u.driverBus.Subscribe(pattern, handler)
}

func (u *UnifiedEventBus) PublishDomainEvent(ctx context.Context, evt *extsdk.DomainEvent) error {
	if u == nil || u.cordisBus == nil {
		return drivers.ErrBusClosed
	}
	return u.cordisBus.Publish(ctx, evt)
}

func (u *UnifiedEventBus) Close() error {
	if u == nil {
		return nil
	}
	var errs []error
	if u.bridge != nil {
		if err := u.bridge.Close(); err != nil {
			errs = append(errs, err)
		}
	}
	if u.ownedDriverBus && u.driverBus != nil {
		if err := u.driverBus.Close(); err != nil {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}
