package channels

import (
	"context"
	"encoding/json"
	"sync"
	"testing"
	"time"

	"github.com/fdbase/fdbase/server/internal/ext/bridge"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

type countingBuiltinDriver struct {
	mu    sync.Mutex
	cards []*extsdk.AbstractCardIR
}

func (d *countingBuiltinDriver) DriverName() string { return "stub" }
func (d *countingBuiltinDriver) Capability() bridge.CardCapability {
	return bridge.CardCapability{SupportsNativeCard: true}
}
func (d *countingBuiltinDriver) Start(context.Context, func(context.Context, DriverEvent)) error {
	return nil
}
func (d *countingBuiltinDriver) Stop(context.Context) error { return nil }
func (d *countingBuiltinDriver) UpdateCard(context.Context, string, string, *extsdk.AbstractCardIR) error {
	return nil
}
func (d *countingBuiltinDriver) Health() DriverHealth { return DriverHealth{} }

func (d *countingBuiltinDriver) SendCard(_ context.Context, _ string, card *extsdk.AbstractCardIR) (string, error) {
	d.mu.Lock()
	d.cards = append(d.cards, card)
	d.mu.Unlock()
	return "msg-ok", nil
}

func (d *countingBuiltinDriver) count() int {
	d.mu.Lock()
	defer d.mu.Unlock()
	return len(d.cards)
}

func TestCardPosterAdapter_SendAndBroadcast(t *testing.T) {
	if NewCardPosterAdapter(nil) != nil {
		t.Fatalf("expected nil adapter for nil channels.Service")
	}

	svc := NewService(ServiceConfig{PublicBaseURL: "https://workspace.example.com"})
	drv := &countingBuiltinDriver{}
	svc.RegisterBuiltin("feishu-ops", drv, "oc_ops")

	poster := NewCardPosterAdapter(svc)
	card := &extsdk.AbstractCardIR{CardID: "c1", Title: "Deploy", Summary: "Ready", FallbackText: "Deploy: Ready"}

	res, err := poster.SendCardToChannel(context.Background(), "", "feishu-ops", "oc_ops", card)
	if err != nil || !res.OK || res.Slug != "feishu-ops" {
		t.Fatalf("SendCardToChannel: got res=%+v err=%v", res, err)
	}
	results, err := poster.BroadcastApprovalCard(context.Background(), card)
	if err != nil || len(results) != 1 || !results[0].OK {
		t.Fatalf("BroadcastApprovalCard: got results=%+v err=%v", results, err)
	}
	if drv.count() != 2 {
		t.Fatalf("expected 2 delivered cards, got %d", drv.count())
	}
}

func TestBindCloudEventSubscriptions_BridgedLIFOAndUnbridged(t *testing.T) {
	ctx := context.Background()

	// 1. Bridged Container + drivers.EventBus: delivers exactly once (no double delivery) and unsubscribes LIFO.
	bus := drivers.NewMemoryEventBus()
	t.Cleanup(func() { _ = bus.Close() })
	c := extruntime.NewContainer(extruntime.WithDriverEventBus(bus))

	svc := NewService(ServiceConfig{PublicBaseURL: "https://workspace.example.com"})
	drv := &countingBuiltinDriver{}
	svc.RegisterBuiltin("feishu", drv, "oc_admin")

	m := ManifestV2()
	pluginScope := c.RootScope().ForkPlugin("plugin:channels", ModuleSlug, extsdk.ScopeLevelHost, &m)
	BindCloudEventSubscriptions(pluginScope, bus, svc)

	noticeEvt, err := extsdk.NewDomainEvent("ev-notice-1", contracts.EventSystemUpdateNotice, "fdbase/core/ops/updater", "", "", "", contracts.SystemUpdateNoticeEvent{
		NoticeKey:      "update:0.9.0:info",
		Kind:           "update_available",
		Severity:       "info",
		Title:          "FDBase 0.9.0",
		Summary:        "New release available",
		CurrentVersion: "0.8.0",
		TargetVersion:  "0.9.0",
	})
	if err != nil {
		t.Fatalf("NewDomainEvent(notice): %v", err)
	}
	if err := c.RootScope().PublishEvent(ctx, noticeEvt); err != nil {
		t.Fatalf("PublishEvent(notice): %v", err)
	}

	cardEvt, err := extsdk.NewDomainEvent("ev-card-1", contracts.EventApprovalCardRequested, "fdbase/core/approvals", "org-1", "sp-1", "", contracts.ApprovalCardRequestedEvent{
		ApprovalID: "apv-1",
		Card:       &extsdk.AbstractCardIR{CardID: "apv-card-1", Title: "Approve Table Upsert", Summary: "Needs review", FallbackText: "Approve Table Upsert"},
	})
	if err != nil {
		t.Fatalf("NewDomainEvent(card): %v", err)
	}
	if err := c.RootScope().PublishEvent(ctx, cardEvt); err != nil {
		t.Fatalf("PublishEvent(card): %v", err)
	}

	if drv.count() != 2 {
		t.Fatalf("expected exactly 2 card deliveries (1 update notice + 1 approval card), got %d", drv.count())
	}

	// Dispose pluginScope (LIFO unsubscribe) -> subsequent events must produce 0 deliveries.
	if err := pluginScope.Dispose(ctx); err != nil {
		t.Fatalf("pluginScope.Dispose: %v", err)
	}

	noticeEvt2, _ := extsdk.NewDomainEvent("ev-notice-2", contracts.EventSystemUpdateNotice, "fdbase/core/ops/updater", "", "", "", contracts.SystemUpdateNoticeEvent{
		NoticeKey: "update:0.9.1:info",
		Kind:      "update_available",
		Title:     "FDBase 0.9.1",
		Summary:   "After dispose",
	})
	_ = c.RootScope().PublishEvent(ctx, noticeEvt2)

	cardEvt2, _ := extsdk.NewDomainEvent("ev-card-2", contracts.EventApprovalCardRequested, "fdbase/core/approvals", "org-1", "sp-1", "", contracts.ApprovalCardRequestedEvent{
		ApprovalID: "apv-2",
		Card:       &extsdk.AbstractCardIR{CardID: "apv-card-2", Title: "After Dispose", FallbackText: "After Dispose"},
	})
	_ = c.RootScope().PublishEvent(ctx, cardEvt2)

	if drv.count() != 2 {
		t.Fatalf("expected 0 deliveries after LIFO Dispose, got total %d", drv.count())
	}

	// 2. Unbridged drivers.EventBus fallback + LIFO unsubscribe.
	unbridgedBus := drivers.NewMemoryEventBus()
	t.Cleanup(func() { _ = unbridgedBus.Close() })
	c2 := extruntime.NewContainer()
	svc2 := NewService(ServiceConfig{PublicBaseURL: "https://workspace.example.com"})
	drv2 := &countingBuiltinDriver{}
	svc2.RegisterBuiltin("wecom", drv2, "wecom_group")
	scope2 := c2.RootScope().ForkPlugin("plugin:channels", ModuleSlug, extsdk.ScopeLevelHost, &m)
	BindCloudEventSubscriptions(scope2, unbridgedBus, svc2)

	rawCard, _ := json.Marshal(contracts.ApprovalCardRequestedEvent{
		ApprovalID: "apv-u1",
		Card:       &extsdk.AbstractCardIR{CardID: "apv-u1", Title: "Unbridged Approval", FallbackText: "Unbridged Approval"},
	})
	_ = unbridgedBus.Publish(ctx, drivers.Event{
		SpecVersion: drivers.CloudEventsSpecVersion,
		ID:          "u-1",
		Type:        contracts.EventApprovalCardRequested,
		Source:      "test",
		Time:        time.Now().UTC(),
		Data:        rawCard,
	})
	if drv2.count() != 1 {
		t.Fatalf("expected 1 unbridged delivery, got %d", drv2.count())
	}
	_ = scope2.Dispose(ctx)
	_ = unbridgedBus.Publish(ctx, drivers.Event{
		SpecVersion: drivers.CloudEventsSpecVersion,
		ID:          "u-2",
		Type:        contracts.EventApprovalCardRequested,
		Source:      "test",
		Time:        time.Now().UTC(),
		Data:        rawCard,
	})
	if drv2.count() != 1 {
		t.Fatalf("expected 0 unbridged deliveries after Dispose, got %d", drv2.count())
	}
}
