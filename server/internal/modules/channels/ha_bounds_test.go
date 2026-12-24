package channels

import (
	"context"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/ext/bridge"
	"github.com/realchendahuang/fdbase/server/internal/platform/ha"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

type fakeCardDriver struct {
	name string

	mu      sync.Mutex
	sent    []string
	updated []updatedCardCall
}

type updatedCardCall struct {
	threadKey     string
	externalMsgID string
	card          *extsdk.AbstractCardIR
}

func (d *fakeCardDriver) DriverName() string { return d.name }
func (d *fakeCardDriver) Capability() bridge.CardCapability {
	return bridge.CardCapability{
		Tier:             bridge.TierNativeCard,
		MaxCallbackBytes: extsdk.MaxCallbackTokenBytes,
	}
}
func (d *fakeCardDriver) Start(context.Context, func(context.Context, DriverEvent)) error { return nil }
func (d *fakeCardDriver) Stop(context.Context) error                                      { return nil }
func (d *fakeCardDriver) Health() DriverHealth                                            { return DriverHealth{} }
func (d *fakeCardDriver) SendCard(_ context.Context, threadKey string, card *extsdk.AbstractCardIR) (string, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	id := fmt.Sprintf("ext-%s-%d", d.name, len(d.sent)+1)
	d.sent = append(d.sent, id)
	return id, nil
}
func (d *fakeCardDriver) UpdateCard(_ context.Context, threadKey, externalMsgID string, card *extsdk.AbstractCardIR) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.updated = append(d.updated, updatedCardCall{
		threadKey:     threadKey,
		externalMsgID: externalMsgID,
		card:          card,
	})
	return nil
}
func (d *fakeCardDriver) updatedCalls() []updatedCardCall {
	d.mu.Lock()
	defer d.mu.Unlock()
	return append([]updatedCardCall(nil), d.updated...)
}

type fakeDecider struct{}

func (fakeDecider) DecideByShortID(_ context.Context, shortID, actor, decision, note string) (ApprovalDecisionResult, error) {
	return ApprovalDecisionResult{
		ApprovalID:   shortID,
		Status:       decision,
		DecidedBy:    actor,
		DecisionNote: note,
	}, nil
}

type memCardDeliveryStore struct {
	mu   sync.Mutex
	refs map[string][]CardDeliveryRef
}

func newMemCardDeliveryStore() *memCardDeliveryStore {
	return &memCardDeliveryStore{refs: make(map[string][]CardDeliveryRef)}
}

func (m *memCardDeliveryStore) RecordCardDelivery(_ context.Context, shortID string, ref CardDeliveryRef, _ time.Duration) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.refs[shortID] = append(m.refs[shortID], ref)
	return nil
}

func (m *memCardDeliveryStore) ConsumeCardDeliveries(_ context.Context, shortID string) ([]CardDeliveryRef, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := append([]CardDeliveryRef(nil), m.refs[shortID]...)
	delete(m.refs, shortID)
	return out, nil
}

// memClusterBus simulates PG LISTEN/NOTIFY across multiple replicas in-memory.
type memClusterBus struct {
	mu    sync.RWMutex
	nodes map[string]*memReplicaBus
}

type memReplicaBus struct {
	cluster *memClusterBus
	nodeID  string

	mu   sync.RWMutex
	subs map[string][]ha.SignalHandler
}

func newMemClusterBus() *memClusterBus {
	return &memClusterBus{nodes: make(map[string]*memReplicaBus)}
}

func (c *memClusterBus) Replica(nodeID string) *memReplicaBus {
	c.mu.Lock()
	defer c.mu.Unlock()
	r := &memReplicaBus{
		cluster: c,
		nodeID:  nodeID,
		subs:    make(map[string][]ha.SignalHandler),
	}
	c.nodes[nodeID] = r
	return r
}

func (r *memReplicaBus) Publish(ctx context.Context, sig ha.ControlSignal) error {
	if sig.Origin == "" {
		sig.Origin = r.nodeID
	}
	r.cluster.mu.RLock()
	peers := make([]*memReplicaBus, 0, len(r.cluster.nodes))
	for id, node := range r.cluster.nodes {
		if id == sig.Origin {
			continue // suppress self-loopback like ha.ControlBus
		}
		peers = append(peers, node)
	}
	r.cluster.mu.RUnlock()

	for _, peer := range peers {
		peer.mu.RLock()
		handlers := append([]ha.SignalHandler(nil), peer.subs[sig.Type]...)
		peer.mu.RUnlock()
		for _, h := range handlers {
			h(ctx, sig)
		}
	}
	return nil
}

func (r *memReplicaBus) Subscribe(eventType string, handler ha.SignalHandler) func() {
	r.mu.Lock()
	r.subs[eventType] = append(r.subs[eventType], handler)
	r.mu.Unlock()
	return func() {
		r.mu.Lock()
		delete(r.subs, eventType)
		r.mu.Unlock()
	}
}

func TestChannels_BoundedCapacityAndTTLSweeping(t *testing.T) {
	now := time.Date(2026, 12, 24, 10, 0, 0, 0, time.UTC)
	svc := NewService(ServiceConfig{
		IdempotencyTTL:    5 * time.Minute,
		MaxSeenDeliveries: 5,
		CardDeliveryTTL:   10 * time.Minute,
		MaxCardDeliveries: 4,
		SeenNoticeTTL:     30 * time.Minute,
		MaxSeenNotices:    3,
	})
	svc.nowFn = func() time.Time { return now }

	// 1. seenDeliveries enforces hard capacity cap even when all entries are fresh (non-expired).
	for i := 0; i < 12; i++ {
		if !svc.claimDelivery(fmt.Sprintf("dlv-%d", i), now.Add(time.Duration(i)*time.Second)) {
			t.Fatalf("expected fresh delivery dlv-%d to succeed", i)
		}
	}
	svc.mu.RLock()
	seenLen := len(svc.seenDeliveries)
	svc.mu.RUnlock()
	if seenLen > 5 {
		t.Fatalf("seenDeliveries len = %d, want <= 5", seenLen)
	}
	// Duplicate claim of newest entry must still be rejected.
	if svc.claimDelivery("dlv-11", now.Add(20*time.Second)) {
		t.Fatalf("expected duplicate claim of fresh dlv-11 to be rejected")
	}
	// Advance past IdempotencyTTL -> all expire and sweep cleanly.
	now = now.Add(10 * time.Minute)
	if !svc.claimDelivery("dlv-11", now) {
		t.Fatalf("expected expired dlv-11 to be re-claimable after TTL")
	}

	// 2. cardDeliveries enforces hard capacity cap and TTL expiry so unclicked cards never leak.
	for i := 0; i < 10; i++ {
		now = now.Add(1 * time.Second)
		svc.recordCardDelivery(fmt.Sprintf("apv-%d", i), CardDeliveryRef{
			Slug:          "feishu",
			IsBuiltin:     true,
			ThreadKey:     "oc_chat",
			ExternalMsgID: fmt.Sprintf("msg-%d", i),
		})
	}
	svc.mu.RLock()
	cardLen := len(svc.cardDeliveries)
	svc.mu.RUnlock()
	if cardLen > 4 {
		t.Fatalf("cardDeliveries len = %d, want <= 4", cardLen)
	}
	// Advance past CardDeliveryTTL -> unclicked cards expire and return nil on consume / sweep to 0.
	now = now.Add(15 * time.Minute)
	swept := svc.SweepExpiredState(now)
	if swept == 0 {
		t.Fatalf("expected SweepExpiredState to evict expired cardDeliveries")
	}
	svc.mu.RLock()
	cardLenAfter := len(svc.cardDeliveries)
	svc.mu.RUnlock()
	if cardLenAfter != 0 {
		t.Fatalf("cardDeliveries len after TTL sweep = %d, want 0", cardLenAfter)
	}

	// 3. seenNotices enforces hard capacity cap and TTL expiry.
	ctx := context.Background()
	for i := 0; i < 8; i++ {
		_, _, err := svc.BroadcastSystemNoticeCard(ctx, SystemNotice{
			NoticeKey: fmt.Sprintf("notice-%d", i),
			Kind:      "update_available",
			Title:     fmt.Sprintf("Notice %d", i),
			Summary:   "Summary",
		})
		if err != nil {
			t.Fatalf("BroadcastSystemNoticeCard(%d): %v", i, err)
		}
	}
	svc.mu.RLock()
	noticeLen := len(svc.seenNotices)
	svc.mu.RUnlock()
	if noticeLen > 3 {
		t.Fatalf("seenNotices len = %d, want <= 3", noticeLen)
	}
	// Simulate TTL expiry on seenNotices.
	svc.SweepExpiredState(time.Now().UTC().Add(2 * time.Hour))
	svc.mu.RLock()
	noticeLenAfter := len(svc.seenNotices)
	svc.mu.RUnlock()
	if noticeLenAfter != 0 {
		t.Fatalf("seenNotices len after TTL sweep = %d, want 0", noticeLenAfter)
	}
}

func TestChannels_HACardDeliveryStoreAndControlBusCoordination(t *testing.T) {
	ctx := context.Background()

	t.Run("shared CardDeliveryStore coordinates card updates across replicas", func(t *testing.T) {
		sharedStore := newMemCardDeliveryStore()
		drvA := &fakeCardDriver{name: "feishu"}
		drvB := &fakeCardDriver{name: "feishu"}

		svcA := NewService(ServiceConfig{
			CardDeliveryStore: sharedStore,
			ApprovalDecider:   fakeDecider{},
		})
		svcA.RegisterBuiltin("feishu", drvA, "chat-1")

		svcB := NewService(ServiceConfig{
			CardDeliveryStore: sharedStore,
			ApprovalDecider:   fakeDecider{},
		})
		svcB.RegisterBuiltin("feishu", drvB, "chat-1")

		card := &extsdk.AbstractCardIR{
			CardID:  "apv_apv100",
			Title:   "Approve Deploy",
			Summary: "Deploy v1.2",
			Actions: []extsdk.CardAction{
				{ID: "approve", Label: "Approve", Style: "primary", CallbackToken: "apv:ok:apv100"},
			},
			FallbackText: "Approve Deploy",
		}
		if _, err := svcA.BroadcastApprovalCard(ctx, card); err != nil {
			t.Fatalf("svcA.BroadcastApprovalCard: %v", err)
		}

		// Callback lands on Replica B (which never broadcast the card itself!).
		ack, err := svcB.HandlePluginEvent(ctx, "slack-plugin", PluginEvent{
			DeliveryID:    "cb-shared-1",
			Type:          EventTypeCardAction,
			CallbackToken: "apv:ok:apv100",
			SenderHandle:  "boss",
		})
		if err != nil || ack.Status != "decided" {
			t.Fatalf("svcB.HandlePluginEvent = %+v, err=%v", ack, err)
		}

		updates := drvB.updatedCalls()
		if len(updates) != 1 || updates[0].externalMsgID != "ext-feishu-1" {
			t.Fatalf("expected Replica B to update shared feishu card ext-feishu-1, got %+v", updates)
		}
	})

	t.Run("AttachHABus fans out terminal card updates to peer replica owning the channel", func(t *testing.T) {
		cluster := newMemClusterBus()
		drvA := &fakeCardDriver{name: "feishu-a"}

		svcA := NewService(ServiceConfig{
			ApprovalDecider: fakeDecider{},
		})
		svcA.RegisterBuiltin("feishu-a", drvA, "chat-ha")
		unsubA := svcA.AttachHABus(cluster.Replica("node-a"))
		defer unsubA()

		// Replica B does NOT have feishu-a registered locally!
		svcB := NewService(ServiceConfig{
			ApprovalDecider: fakeDecider{},
		})
		unsubB := svcB.AttachHABus(cluster.Replica("node-b"))
		defer unsubB()

		card := &extsdk.AbstractCardIR{
			CardID:  "apv_apv200",
			Title:   "Approve Budget",
			Summary: "Budget increase",
			Actions: []extsdk.CardAction{
				{ID: "approve", Label: "Approve", Style: "primary", CallbackToken: "apv:ok:apv200"},
			},
			FallbackText: "Approve Budget",
		}
		if _, err := svcA.BroadcastApprovalCard(ctx, card); err != nil {
			t.Fatalf("svcA.BroadcastApprovalCard: %v", err)
		}

		// Decision callback hits Replica B.
		ack, err := svcB.HandlePluginEvent(ctx, "web-callback", PluginEvent{
			DeliveryID:    "cb-ha-1",
			Type:          EventTypeCardAction,
			CallbackToken: "apv:ok:apv200",
			SenderHandle:  "cfo",
		})
		if err != nil || ack.Status != "decided" {
			t.Fatalf("svcB.HandlePluginEvent = %+v, err=%v", ack, err)
		}

		// Replica A must have received the HA ControlSignal and updated its local feishu-a card!
		updates := drvA.updatedCalls()
		if len(updates) != 1 || updates[0].externalMsgID != "ext-feishu-a-1" || updates[0].threadKey != "chat-ha" {
			t.Fatalf("expected Replica A feishu-a driver to receive terminal UpdateCard via HA bus, got %+v", updates)
		}
	})
}
