package runtime_test

import (
	"context"
	"encoding/json"
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	extruntime "github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

func TestEventBusBridge_BidirectionalLoopFreeAndZeroDuplicate(t *testing.T) {
	ctx := context.Background()
	driverBus := drivers.NewMemoryEventBus()
	t.Cleanup(func() { _ = driverBus.Close() })

	container := extruntime.NewContainer(extruntime.WithDriverEventBus(driverBus))
	t.Cleanup(func() { _ = container.Shutdown(ctx) })

	if !container.Events().IsBridgedTo(driverBus) {
		t.Fatalf("expected container.Events().IsBridgedTo(driverBus) == true")
	}
	// Bridge must NOT pollute Cordis SubscriberCount() (preserves TestKernel AssertLIFOCleanup invariant).
	if got := container.Events().SubscriberCount(); got != 0 {
		t.Fatalf("expected SubscriberCount() == 0 with 0 plugins active, got %d", got)
	}

	// Idempotent re-bridging must NOT duplicate deliveries.
	if _, err := container.Events().BridgeDriverBus(driverBus); err != nil {
		t.Fatalf("idempotent BridgeDriverBus failed: %v", err)
	}

	var driverSeen atomic.Int32
	var cordisSeen atomic.Int32
	var lastCordisEvt atomic.Pointer[extsdk.DomainEvent]
	var lastDriverEvt atomic.Pointer[drivers.Event]

	sub, err := driverBus.Subscribe("*", func(_ context.Context, evt drivers.Event) {
		driverSeen.Add(1)
		cp := evt
		lastDriverEvt.Store(&cp)
	})
	if err != nil {
		t.Fatalf("driverBus.Subscribe: %v", err)
	}
	defer sub.Unsubscribe()

	disp := container.RootScope().OnEvent("*", func(_ context.Context, evt *extsdk.DomainEvent) error {
		cordisSeen.Add(1)
		lastCordisEvt.Store(evt)
		return nil
	})
	defer disp()

	// 1. Publish on drivers.EventBus -> arrives ONCE on driverBus and ONCE on Cordis Events (zero echo).
	rawPayload, _ := json.Marshal(extsdk.BaseRecordUpsertedPayload{
		TableID:   "tbl-1",
		TableSlug: "orders",
		SpaceID:   "sp-1",
		SpaceSlug: "sales",
		RecordID:  "rec-1",
	})
	if err := driverBus.Publish(ctx, drivers.Event{
		SpecVersion: drivers.CloudEventsSpecVersion,
		ID:          "evt-driver-1",
		Type:        extsdk.EventBaseRecordUpserted,
		Source:      "fdbase://core/tables",
		OrgID:       "org-1",
		SpaceID:     "sp-1",
		SubjectURI:  "fdb://sales/tables/record/orders/rec-1",
		Time:        time.Now().UTC(),
		Data:        rawPayload,
	}); err != nil {
		t.Fatalf("driverBus.Publish: %v", err)
	}
	if driverSeen.Load() != 1 || cordisSeen.Load() != 1 {
		t.Fatalf("driver->cordis: want driver=1 cordis=1, got driver=%d cordis=%d", driverSeen.Load(), cordisSeen.Load())
	}
	gotC := lastCordisEvt.Load()
	if gotC == nil || gotC.ID != "evt-driver-1" || gotC.Type != extsdk.EventBaseRecordUpserted || gotC.DataSchema != extsdk.EventDataSchemaV1 || gotC.SubjectURI != "fdb://sales/tables/record/orders/rec-1" {
		t.Fatalf("unexpected bridged DomainEvent: %+v", gotC)
	}

	// 2. Publish on Cordis Container.Events() -> arrives ONCE on Cordis Events and ONCE on driverBus (zero echo).
	domEvt, err := extsdk.NewDomainEvent(
		"evt-cordis-1",
		extsdk.EventCoreAuthUserRevoked,
		"fdbase/core/auth",
		"org-1",
		"",
		"",
		extsdk.AuthUserRevokedPayload{OrgID: "org-1", UserID: "usr-42", Reason: "disabled"},
	)
	if err != nil {
		t.Fatalf("NewDomainEvent: %v", err)
	}
	if err := container.RootScope().PublishEvent(ctx, domEvt); err != nil {
		t.Fatalf("PublishEvent: %v", err)
	}
	if driverSeen.Load() != 2 || cordisSeen.Load() != 2 {
		t.Fatalf("cordis->driver: want driver=2 cordis=2, got driver=%d cordis=%d", driverSeen.Load(), cordisSeen.Load())
	}
	gotD := lastDriverEvt.Load()
	if gotD == nil || gotD.ID != "evt-cordis-1" || gotD.Type != extsdk.EventCoreAuthUserRevoked || gotD.OrgID != "org-1" {
		t.Fatalf("unexpected bridged driver Event: %+v", gotD)
	}
}

func TestEventBusBridge_CascadingReEmissionAndLegacySubjectAndZeroCordisSubs(t *testing.T) {
	ctx := context.Background()
	driverBus := drivers.NewMemoryEventBus()
	t.Cleanup(func() { _ = driverBus.Close() })

	container := extruntime.NewContainer(extruntime.WithDriverEventBus(driverBus))
	t.Cleanup(func() { _ = container.Shutdown(ctx) })

	// 1. Even with 0 Cordis subscribers, publishing to Cordis MUST still forward to driverBus.
	var drvOnly atomic.Int32
	sub0, err := driverBus.Subscribe("ext.demo.ping", func(_ context.Context, _ drivers.Event) {
		drvOnly.Add(1)
	})
	if err != nil {
		t.Fatalf("subscribe: %v", err)
	}
	defer sub0.Unsubscribe()

	pingEvt, _ := extsdk.NewDomainEvent("evt-ping-0", "ext.demo.ping", "test", "org-1", "", "", map[string]any{"ok": true})
	if err := container.Events().Publish(ctx, pingEvt); err != nil {
		t.Fatalf("Publish with 0 Cordis subs: %v", err)
	}
	if drvOnly.Load() != 1 {
		t.Fatalf("expected driverBus subscriber to receive event even with 0 Cordis subs, got %d", drvOnly.Load())
	}

	// 2. Cascading re-emission: driver publishes E1 -> Cordis subscriber receives E1 and
	// synchronously emits NEW event E2 using the SAME ctx -> E2 MUST reach driverBus ONCE!
	var cascadeReachedDriver atomic.Int32
	subCascade, _ := driverBus.Subscribe("ext.cascade.done", func(_ context.Context, ev drivers.Event) {
		if ev.ID == "evt-cascade-2" {
			cascadeReachedDriver.Add(1)
		}
	})
	defer subCascade.Unsubscribe()

	dispCascade := container.RootScope().OnEvent("ext.cascade.start", func(hCtx context.Context, _ *extsdk.DomainEvent) error {
		nextEvt, err := extsdk.NewDomainEvent("evt-cascade-2", "ext.cascade.done", "test", "org-1", "", "", map[string]any{"step": 2})
		if err != nil {
			return err
		}
		return container.RootScope().PublishEvent(hCtx, nextEvt)
	})
	defer dispCascade()

	if err := driverBus.Publish(ctx, drivers.Event{
		ID:     "evt-cascade-1",
		Type:   "ext.cascade.start",
		Source: "test",
		OrgID:  "org-1",
	}); err != nil {
		t.Fatalf("publish cascade start: %v", err)
	}
	if cascadeReachedDriver.Load() != 1 {
		t.Fatalf("expected cascading event E2 to reach driverBus once, got %d", cascadeReachedDriver.Load())
	}

	// 3. Detached-context echo suppression: re-publishing exact bridged event ID on opposite bus
	// using context.Background() must NOT bounce back.
	var detachedDriverHits atomic.Int32
	subDet, _ := driverBus.Subscribe("ext.detached.test", func(_ context.Context, _ drivers.Event) {
		detachedDriverHits.Add(1)
	})
	defer subDet.Unsubscribe()

	var rePubOnce atomic.Bool
	dispDet := container.RootScope().OnEvent("ext.detached.test", func(_ context.Context, evt *extsdk.DomainEvent) error {
		// Re-publish same ID once on Cordis with detached context (simulating broken async hop).
		if rePubOnce.CompareAndSwap(false, true) {
			_ = container.Events().Publish(context.Background(), evt)
		}
		return nil
	})
	defer dispDet()

	_ = driverBus.Publish(ctx, drivers.Event{
		ID:     "evt-detached-1",
		Type:   "ext.detached.test",
		Source: "test",
	})
	if detachedDriverHits.Load() != 1 {
		t.Fatalf("expected detached-context re-publish of bridged ID not to echo back to driverBus, got %d hits", detachedDriverHits.Load())
	}

	// 4. Legacy 3-segment SubjectURI on drivers.EventBus still bridges to Cordis (Subject preserved, SubjectURI cleared).
	var gotLegacy atomic.Pointer[extsdk.DomainEvent]
	dispLegacy := container.RootScope().OnEvent("auth.grant.updated", func(_ context.Context, evt *extsdk.DomainEvent) error {
		gotLegacy.Store(evt)
		return nil
	})
	defer dispLegacy()

	_ = driverBus.Publish(ctx, drivers.Event{
		ID:         "evt-legacy-1",
		Type:       "auth.grant.updated",
		Source:     "core/auth",
		SubjectURI: "fdb://space/sp-1/grants",
	})
	leg := gotLegacy.Load()
	if leg == nil || leg.Subject != "fdb://space/sp-1/grants" || leg.SubjectURI != "" {
		t.Fatalf("expected legacy 3-segment SubjectURI to bridge via Subject with empty SubjectURI, got %+v", leg)
	}
}

func TestUnifiedEventBus_ConcurrentRaceAndShutdownCleanup(t *testing.T) {
	ctx := context.Background()
	cordisBus := extruntime.NewEventBus()
	driverBus := drivers.NewMemoryEventBus()
	t.Cleanup(func() { _ = driverBus.Close() })

	unified, err := extruntime.NewUnifiedEventBus(driverBus, cordisBus)
	if err != nil {
		t.Fatalf("NewUnifiedEventBus: %v", err)
	}
	if !cordisBus.IsBridgedTo(unified) || !cordisBus.IsBridgedTo(driverBus) {
		t.Fatalf("expected cordisBus.IsBridgedTo to recognize both unified and underlying driverBus")
	}

	var driverCount, cordisCount atomic.Int32
	sub, err := unified.Subscribe("ext.race.*", func(_ context.Context, _ drivers.Event) {
		driverCount.Add(1)
	})
	if err != nil {
		t.Fatalf("unified.Subscribe: %v", err)
	}
	defer sub.Unsubscribe()

	cid := cordisBus.Subscribe("", "ext.race.*", func(_ context.Context, _ *extsdk.DomainEvent) error {
		cordisCount.Add(1)
		return nil
	})
	defer cordisBus.Unsubscribe(cid)

	const workers = 8
	const perWorker = 25
	var wg sync.WaitGroup
	for w := 0; w < workers; w++ {
		wg.Add(2)
		w := w
		go func() {
			defer wg.Done()
			for i := 0; i < perWorker; i++ {
				_ = unified.Publish(ctx, drivers.Event{
					ID:     fmt.Sprintf("drv-%d-%d", w, i),
					Type:   "ext.race.driver",
					Source: "test",
				})
			}
		}()
		go func() {
			defer wg.Done()
			for i := 0; i < perWorker; i++ {
				ev, _ := extsdk.NewDomainEvent(fmt.Sprintf("crd-%d-%d", w, i), "ext.race.cordis", "test", "", "", "", nil)
				_ = unified.PublishDomainEvent(ctx, ev)
			}
		}()
	}
	wg.Wait()

	want := int32(workers * perWorker * 2)
	if driverCount.Load() != want || cordisCount.Load() != want {
		t.Fatalf("concurrent race mismatch: want driver=%d cordis=%d, got driver=%d cordis=%d", want, want, driverCount.Load(), cordisCount.Load())
	}

	// Closing the unified bridge stops cross-bus forwarding cleanly and is idempotent.
	if err := unified.Close(); err != nil {
		t.Fatalf("unified.Close: %v", err)
	}
	if err := unified.Close(); err != nil {
		t.Fatalf("second unified.Close: %v", err)
	}
	if cordisBus.IsBridgedTo(driverBus) {
		t.Fatalf("expected IsBridgedTo == false after unified.Close")
	}
}
