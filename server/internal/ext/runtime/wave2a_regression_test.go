package runtime

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

type wave2aPlugin struct {
	manifest extsdk.ManifestV2
	apply    func(s *Scope) error
}

func (p wave2aPlugin) Manifest() extsdk.ManifestV2 { return p.manifest }
func (p wave2aPlugin) Apply(s *Scope) error        { return p.apply(s) }

func wave2aManifest(slug string) extsdk.ManifestV2 {
	return extsdk.ManifestV2{
		SchemaVersion: extsdk.SchemaVersionV2,
		ID:            "test." + slug,
		Slug:          slug,
		Version:       "1.0.0",
		Name:          map[string]string{"en": slug},
		License:       "Apache-2.0",
		Runtime: extsdk.RuntimeSpec{
			Tier:      extsdk.TierInProcess,
			Transport: extsdk.TransportBuiltin,
		},
	}
}

func TestScopeDetachChild_ZeroLeakStressAndStrictLIFO(t *testing.T) {
	ctx := context.Background()
	c := NewContainer()
	defer func() { _ = c.Shutdown(ctx) }()

	parent := c.RootScope().Fork("long-lived-host", extsdk.ScopeLevelHost)

	// 1. 2,000 sequential Fork -> Dispose cycles must leave childOrd and children completely empty.
	for i := 0; i < 2000; i++ {
		ch := parent.Fork(fmt.Sprintf("session-%d", i), extsdk.ScopeLevelSession)
		if err := ch.Dispose(ctx); err != nil {
			t.Fatalf("cycle %d Dispose: %v", i, err)
		}
	}
	parent.mu.Lock()
	ordLen := parent.childOrd.Len()
	mapLen := len(parent.children)
	parent.mu.Unlock()
	if ordLen != 0 || mapLen != 0 || parent.ActiveChildCount() != 0 {
		t.Fatalf("expected 0 children after 2000 Fork/Dispose cycles, got ordLen=%d mapLen=%d active=%d", ordLen, mapLen, parent.ActiveChildCount())
	}

	// 2. Concurrent Fork/Dispose hammering under -race must leave 0 children.
	var wg sync.WaitGroup
	for g := 0; g < 8; g++ {
		wg.Add(1)
		go func(gid int) {
			defer wg.Done()
			for i := 0; i < 150; i++ {
				ch := parent.Fork(fmt.Sprintf("g%d-%d", gid, i), extsdk.ScopeLevelSession)
				_ = ch.Dispose(ctx)
			}
		}(g)
	}
	wg.Wait()
	if parent.ActiveChildCount() != 0 {
		t.Fatalf("expected 0 active children after concurrent stress, got %d", parent.ActiveChildCount())
	}

	// 3. Out-of-order disposal of middle children preserves strict LIFO order for remaining children.
	var orderMu sync.Mutex
	var order []string
	record := func(name string) {
		orderMu.Lock()
		order = append(order, name)
		orderMu.Unlock()
	}

	children := make([]*Scope, 5)
	for i := 0; i < 5; i++ {
		name := fmt.Sprintf("c%d", i+1)
		ch := parent.Fork(name, extsdk.ScopeLevelSession)
		ch.Defer(func(context.Context) error {
			record(name)
			return nil
		})
		children[i] = ch
	}

	// Dispose c2 and c4 early.
	if err := children[1].Dispose(ctx); err != nil {
		t.Fatalf("dispose c2: %v", err)
	}
	if err := children[3].Dispose(ctx); err != nil {
		t.Fatalf("dispose c4: %v", err)
	}
	if got := parent.ActiveChildCount(); got != 3 {
		t.Fatalf("expected 3 remaining active children, got %d", got)
	}

	// Reset recorded order and dispose parent -> must dispose c5, c3, c1 strictly in LIFO order.
	orderMu.Lock()
	order = nil
	orderMu.Unlock()

	if err := parent.Dispose(ctx); err != nil {
		t.Fatalf("parent.Dispose: %v", err)
	}
	want := []string{"c5", "c3", "c1"}
	if len(order) != len(want) {
		t.Fatalf("LIFO dispose order mismatch: got %v, want %v", order, want)
	}
	for i := range want {
		if order[i] != want[i] {
			t.Fatalf("LIFO dispose order mismatch at %d: got %v, want %v", i, order, want)
		}
	}
	if parent.ActiveChildCount() != 0 {
		t.Fatalf("expected 0 active children after parent dispose, got %d", parent.ActiveChildCount())
	}
}

func TestContainerLifecycle_PerSlugSerialization_NoConflictsRace(t *testing.T) {
	ctx := context.Background()
	c := NewContainer()
	defer func() { _ = c.Shutdown(ctx) }()

	const slug = "ext-cycle"
	const routePrefix = "/api/v1/ext/routes/" + slug
	const toolName = "ext_cycle_ping"

	if err := c.Register(wave2aPlugin{
		manifest: wave2aManifest(slug),
		apply: func(s *Scope) error {
			if _, err := s.MountRouteE(routePrefix, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.WriteHeader(http.StatusOK)
			})); err != nil {
				return err
			}
			if _, err := s.RegisterToolE(extsdk.ToolSpec{
				Name:        toolName,
				Description: "cycle ping",
				RiskLevel:   extsdk.RiskL0,
			}, func(_ context.Context, _ extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
				return &extsdk.ToolResult{Content: "pong"}, nil
			}); err != nil {
				return err
			}
			// LIFO: this Defer runs BEFORE route/tool unmounting during Scope.Dispose,
			// widening the race window if DeactivatePlugin failed to serialize per slug.
			s.Defer(func(context.Context) error {
				time.Sleep(3 * time.Millisecond)
				return nil
			})
			return nil
		},
	}); err != nil {
		t.Fatalf("Register: %v", err)
	}

	var errMu sync.Mutex
	var errs []error
	recordErr := func(err error) {
		if err == nil {
			return
		}
		errMu.Lock()
		errs = append(errs, err)
		errMu.Unlock()
	}

	var wg sync.WaitGroup
	for g := 0; g < 10; g++ {
		wg.Add(1)
		go func(gid int) {
			defer wg.Done()
			for i := 0; i < 12; i++ {
				if (gid+i)%2 == 0 {
					recordErr(c.ActivatePlugin(ctx, slug))
				} else {
					recordErr(c.DeactivatePlugin(ctx, slug))
				}
			}
		}(g)
	}
	wg.Wait()

	if len(errs) > 0 {
		t.Fatalf("concurrent ActivatePlugin/DeactivatePlugin produced %d errors (first: %v)", len(errs), errs[0])
	}

	// Final clean deactivate -> route 404, tool gone, Unregister succeeds.
	if err := c.DeactivatePlugin(ctx, slug); err != nil {
		t.Fatalf("final DeactivatePlugin: %v", err)
	}
	if c.IsActive(slug) {
		t.Fatal("expected plugin inactive after final DeactivatePlugin")
	}
	rec := httptest.NewRecorder()
	c.Router().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, routePrefix, nil))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("expected 404 after deactivate, got %d", rec.Code)
	}
	if _, ok := c.Tools().Lookup(toolName); ok {
		t.Fatal("expected tool unregistered after deactivate")
	}

	// Re-activate succeeds cleanly.
	if err := c.ActivatePlugin(ctx, slug); err != nil {
		t.Fatalf("re-ActivatePlugin: %v", err)
	}
	if _, ok := c.Tools().Lookup(toolName); !ok {
		t.Fatal("expected tool registered after re-activate")
	}
}

func TestContainerLifecycle_DeactivateWaitsForInFlightActivate(t *testing.T) {
	ctx := context.Background()
	c := NewContainer()
	defer func() { _ = c.Shutdown(ctx) }()

	inApply := make(chan struct{})
	releaseApply := make(chan struct{})
	var disposed atomic.Bool

	if err := c.Register(wave2aPlugin{
		manifest: wave2aManifest("ext-inflight"),
		apply: func(s *Scope) error {
			s.Defer(func(context.Context) error {
				disposed.Store(true)
				return nil
			})
			close(inApply)
			<-releaseApply
			return nil
		},
	}); err != nil {
		t.Fatalf("Register: %v", err)
	}

	actDone := make(chan error, 1)
	go func() { actDone <- c.ActivatePlugin(ctx, "ext-inflight") }()

	<-inApply
	// Unregister while transition in flight must be rejected.
	if err := c.Unregister("ext-inflight"); err == nil {
		t.Fatal("expected Unregister to fail while ActivatePlugin is in flight")
	}

	deactDone := make(chan error, 1)
	go func() { deactDone <- c.DeactivatePlugin(ctx, "ext-inflight") }()

	// Release Apply; DeactivatePlugin should wait for ActivatePlugin and then dispose the plugin cleanly.
	time.Sleep(15 * time.Millisecond)
	close(releaseApply)

	if err := <-actDone; err != nil {
		t.Fatalf("ActivatePlugin: %v", err)
	}
	if err := <-deactDone; err != nil {
		t.Fatalf("DeactivatePlugin: %v", err)
	}
	if c.IsActive("ext-inflight") {
		t.Fatal("expected ext-inflight to be inactive after DeactivatePlugin waited on ActivatePlugin")
	}
	if !disposed.Load() {
		t.Fatal("expected ext-inflight scope to be disposed")
	}
}

func TestEventBus_SubscriberTimeoutAndPanicIsolation(t *testing.T) {
	// Default timeout check.
	defBus := NewEventBus()
	if defBus.HandlerTimeout() != DefaultEventHandlerTimeout {
		t.Fatalf("expected default handler timeout %s, got %s", DefaultEventHandlerTimeout, defBus.HandlerTimeout())
	}

	bus := NewEventBus(WithEventHandlerTimeout(50 * time.Millisecond))
	if bus.HandlerTimeout() != 50*time.Millisecond {
		t.Fatalf("expected configured timeout 50ms, got %s", bus.HandlerTimeout())
	}

	releaseHung := make(chan struct{})
	defer close(releaseHung)

	var (
		hungCtxCanceled atomic.Bool
		healthyExact    atomic.Int32
		healthyWildcard atomic.Int32
	)

	// 1. Hung exact subscriber (ignores ctx to verify publisher still unblocks after timeout).
	bus.Subscribe("ext-hung", "ext.demo.ping", func(subCtx context.Context, _ *extsdk.DomainEvent) error {
		go func() {
			<-subCtx.Done()
			hungCtxCanceled.Store(true)
		}()
		<-releaseHung
		return nil
	})
	// 2. Panicking exact subscriber.
	bus.Subscribe("ext-panic", "ext.demo.ping", func(_ context.Context, _ *extsdk.DomainEvent) error {
		panic("exact subscriber boom")
	})
	// 3. Healthy sibling exact subscriber must STILL run synchronously before Publish returns.
	bus.Subscribe("ext-healthy", "ext.demo.ping", func(_ context.Context, _ *extsdk.DomainEvent) error {
		healthyExact.Add(1)
		return nil
	})
	// 4. Hung wildcard subscriber + healthy sibling wildcard subscriber.
	bus.Subscribe("ext-wild-hung", "ext.demo.*", func(_ context.Context, _ *extsdk.DomainEvent) error {
		<-releaseHung
		return nil
	})
	bus.Subscribe("ext-wild-ok", "ext.demo.*", func(_ context.Context, _ *extsdk.DomainEvent) error {
		healthyWildcard.Add(1)
		return nil
	})

	evt, err := extsdk.NewDomainEvent("evt-timeout-1", "ext.demo.ping", "test", "org-1", "sp-1", "", map[string]any{"ok": true})
	if err != nil {
		t.Fatal(err)
	}

	start := time.Now()
	pubErr := bus.Publish(context.Background(), evt)
	elapsed := time.Since(start)

	if pubErr == nil {
		t.Fatal("expected Publish to return timeout + panic errors")
	}
	if !errors.Is(pubErr, ErrEventHandlerTimeout) {
		t.Fatalf("expected ErrEventHandlerTimeout, got: %v", pubErr)
	}
	if !errors.Is(pubErr, context.DeadlineExceeded) {
		t.Fatalf("expected DeadlineExceeded wrapped, got: %v", pubErr)
	}
	if !strings.Contains(pubErr.Error(), "exact subscriber boom") {
		t.Fatalf("expected panic error preserved, got: %v", pubErr)
	}
	if elapsed > 2*time.Second {
		t.Fatalf("Publish took too long (%s); hung subscriber blocked publisher", elapsed)
	}
	if healthyExact.Load() != 1 || healthyWildcard.Load() != 1 {
		t.Fatalf("expected healthy siblings to execute synchronously, got exact=%d wildcard=%d", healthyExact.Load(), healthyWildcard.Load())
	}

	deadline := time.Now().Add(500 * time.Millisecond)
	for !hungCtxCanceled.Load() && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if !hungCtxCanceled.Load() {
		t.Fatal("expected timed-out subscriber context to be canceled")
	}

	// Timeout disabled (<0) runs synchronously inline without error on fast handler.
	busNoTimeout := NewEventBus(WithEventHandlerTimeout(-1))
	if busNoTimeout.HandlerTimeout() != 0 {
		t.Fatalf("expected 0 timeout when disabled, got %s", busNoTimeout.HandlerTimeout())
	}
	var ran atomic.Int32
	busNoTimeout.Subscribe("ext-ok", "ext.demo.ping", func(_ context.Context, _ *extsdk.DomainEvent) error {
		ran.Add(1)
		return nil
	})
	if err := busNoTimeout.Publish(context.Background(), evt); err != nil || ran.Load() != 1 {
		t.Fatalf("expected clean inline publish, err=%v ran=%d", err, ran.Load())
	}
}
