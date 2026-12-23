package runtime_test

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

func TestScope_ManifestEventsFailClosed(t *testing.T) {
	ctx := context.Background()
	now := time.Now().UTC()

	// 1. Plugin with Events == nil must fail closed on OnEventE AND PublishEvent.
	c := runtime.NewContainer()
	pNoEvents := funcPlugin{
		manifest: baseManifest("ext-no-events"),
		apply: func(s *runtime.Scope) error {
			if _, err := s.OnEventE("resource.upserted", func(context.Context, *extsdk.DomainEvent) error { return nil }); !errors.Is(err, runtime.ErrEventForbidden) {
				return fmt.Errorf("expected ErrEventForbidden on undeclared subscribe (Events==nil), got %v", err)
			}
			evt := &extsdk.DomainEvent{
				SpecVersion: extsdk.CloudEventsSpecVersion,
				ID:          "evt-1",
				Source:      "ext:ext-no-events",
				Type:        "ext.no_events.ping",
				Time:        &now,
			}
			if err := s.PublishEvent(ctx, evt); !errors.Is(err, runtime.ErrEventForbidden) {
				return fmt.Errorf("expected ErrEventForbidden on undeclared emit (Events==nil), got %v", err)
			}
			return nil
		},
	}
	if err := c.Register(pNoEvents); err != nil {
		t.Fatalf("Register: %v", err)
	}
	if err := c.ActivatePlugin(ctx, "ext-no-events"); err != nil {
		t.Fatalf("ActivatePlugin(ext-no-events): %v", err)
	}

	// 2. Plugin declaring explicit Emits & Subscribes succeeds for declared and fails for undeclared.
	var received []string
	mDecl := baseManifest("ext-decl-events")
	mDecl.Events = &extsdk.EventHooks{
		Subscribes: []string{"ext.decl.allowed"},
		Emits:      []string{"ext.decl.allowed", "ext.decl.created"},
	}
	pDeclared := funcPlugin{
		manifest: mDecl,
		apply: func(s *runtime.Scope) error {
			if _, err := s.OnEventE("ext.decl.allowed", func(_ context.Context, e *extsdk.DomainEvent) error {
				received = append(received, e.Type)
				return nil
			}); err != nil {
				return fmt.Errorf("declared subscribe failed: %w", err)
			}
			if _, err := s.OnEventE("ext.decl.other", func(context.Context, *extsdk.DomainEvent) error { return nil }); !errors.Is(err, runtime.ErrEventForbidden) {
				return fmt.Errorf("undeclared subscribe err = %v, want ErrEventForbidden", err)
			}
			okEvt := &extsdk.DomainEvent{
				SpecVersion: extsdk.CloudEventsSpecVersion,
				ID:          "evt-ok",
				Source:      "ext:ext-decl-events",
				Type:        "ext.decl.allowed",
				Time:        &now,
			}
			if err := s.PublishEvent(ctx, okEvt); err != nil {
				return fmt.Errorf("declared exact emit failed: %w", err)
			}
			createdEvt := &extsdk.DomainEvent{
				SpecVersion: extsdk.CloudEventsSpecVersion,
				ID:          "evt-created",
				Source:      "ext:ext-decl-events",
				Type:        "ext.decl.created",
				Time:        &now,
			}
			if err := s.PublishEvent(ctx, createdEvt); err != nil {
				return fmt.Errorf("declared concrete emit failed: %w", err)
			}
			badEvt := &extsdk.DomainEvent{
				SpecVersion: extsdk.CloudEventsSpecVersion,
				ID:          "evt-bad",
				Source:      "ext:ext-decl-events",
				Type:        "ext.decl.forbidden",
				Time:        &now,
			}
			if err := s.PublishEvent(ctx, badEvt); !errors.Is(err, runtime.ErrEventForbidden) {
				return fmt.Errorf("undeclared emit err = %v, want ErrEventForbidden", err)
			}
			return nil
		},
	}
	if err := c.Register(pDeclared); err != nil {
		t.Fatalf("Register(decl): %v", err)
	}
	if err := c.ActivatePlugin(ctx, "ext-decl-events"); err != nil {
		t.Fatalf("ActivatePlugin(ext-decl-events): %v", err)
	}
	if len(received) != 1 || received[0] != "ext.decl.allowed" {
		t.Fatalf("unexpected received events: %v", received)
	}
}

func TestContainer_DeactivateVsConcurrentDependentActivate_NoOrphanActive(t *testing.T) {
	ctx := context.Background()
	for iter := 0; iter < 40; iter++ {
		c := runtime.NewContainer()
		mProv := baseManifest("ext-prov")
		mProv.Provides = []string{"cap.prov"}
		prov := funcPlugin{
			manifest: mProv,
			apply:    func(s *runtime.Scope) error { return nil },
		}
		mDep := baseManifest("ext-dep")
		mDep.Requires = []string{"cap.prov"}
		dep := funcPlugin{
			manifest: mDep,
			apply: func(s *runtime.Scope) error {
				time.Sleep(100 * time.Microsecond)
				return nil
			},
		}
		if err := c.Register(prov); err != nil {
			t.Fatalf("register prov: %v", err)
		}
		if err := c.Register(dep); err != nil {
			t.Fatalf("register dep: %v", err)
		}
		if err := c.ActivatePlugin(ctx, "ext-prov"); err != nil {
			t.Fatalf("activate prov: %v", err)
		}

		start := make(chan struct{})
		var wg sync.WaitGroup
		wg.Add(2)
		go func() {
			defer wg.Done()
			<-start
			_ = c.ActivatePlugin(ctx, "ext-dep")
		}()
		go func() {
			defer wg.Done()
			<-start
			_ = c.DeactivatePlugin(ctx, "ext-prov")
		}()
		close(start)
		wg.Wait()

		if c.IsActive("ext-prov") {
			t.Fatalf("iter %d: ext-prov still active after DeactivatePlugin", iter)
		}
		if c.IsActive("ext-dep") {
			t.Fatalf("iter %d: RACE VIOLATION! ext-dep remained active while required ext-prov is deactivated", iter)
		}
	}
}

func TestCapabilityToken_WithAtSignInID(t *testing.T) {
	c := runtime.NewContainer()
	tok := runtime.Token[string]{ID: "scope@org.feature", Version: "v2"}

	var injected string
	runtime.Inject(c.RootScope(), tok, func(_ *runtime.Scope, svc string) error {
		injected = svc
		return nil
	})
	runtime.Provide(c.RootScope(), tok, "ok-value")

	got, ok := runtime.LookupOne(c, tok)
	if !ok || got != "ok-value" {
		t.Fatalf("Use(tok with @ in ID) = (%q, %v), want (%q, true)", got, ok, "ok-value")
	}
	if injected != "ok-value" {
		t.Fatalf("Inject(tok with @ in ID) = %q, want %q", injected, "ok-value")
	}
}

func TestEventBus_DeterministicSubscriberOrder(t *testing.T) {
	now := time.Now().UTC()
	for iter := 0; iter < 20; iter++ {
		bus := runtime.NewEventBus()
		var exactOrder []int
		var wildOrder []int
		for i := 1; i <= 6; i++ {
			idx := i
			bus.Subscribe("", "demo.ping", func(context.Context, *extsdk.DomainEvent) error {
				exactOrder = append(exactOrder, idx)
				return nil
			})
			bus.Subscribe("", "demo.*", func(context.Context, *extsdk.DomainEvent) error {
				wildOrder = append(wildOrder, idx)
				return nil
			})
		}
		evt := &extsdk.DomainEvent{
			SpecVersion: extsdk.CloudEventsSpecVersion,
			ID:          "e1",
			Source:      "test",
			Type:        "demo.ping",
			Time:        &now,
		}
		if err := bus.Publish(context.Background(), evt); err != nil {
			t.Fatalf("Publish: %v", err)
		}
		want := []int{1, 2, 3, 4, 5, 6}
		for i := range want {
			if exactOrder[i] != want[i] {
				t.Fatalf("iter %d: exact subscriber order = %v, want %v", iter, exactOrder, want)
			}
			if wildOrder[i] != want[i] {
				t.Fatalf("iter %d: wildcard subscriber order = %v, want %v", iter, wildOrder, want)
			}
		}
	}
}
