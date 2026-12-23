package runtime

import (
	"context"
	"fmt"
	"testing"

	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

func TestHotPathOptimizations_RuntimeParity(t *testing.T) {
	// Default empty token version & nil container guards.
	var nilC *Container
	tokDefault := Token[string]{ID: "custom.empty.ver"}
	if got := Lookup(nilC, tokDefault); got != nil {
		t.Fatalf("expected nil lookup on nil container, got %v", got)
	}
	if _, ok := LookupOne(nilC, tokDefault); ok {
		t.Fatal("expected miss on nil container")
	}
	c := NewContainer()
	disp := Provide(c.RootScope(), tokDefault, "v1")
	if v, ok := LookupOne(c, tokDefault); !ok || v != "v1" {
		t.Fatalf("expected v1, got (%q, %v)", v, ok)
	}
	if all := Lookup(c, tokDefault); len(all) != 1 || all[0] != "v1" {
		t.Fatalf("expected [v1], got %v", all)
	}
	disp()
	if _, ok := LookupOne(c, tokDefault); ok {
		t.Fatal("expected miss after dispose")
	}

	// EventBus wildcard "*" + prefix + error propagation.
	bus := NewEventBus()
	var hits int
	bus.Subscribe("", "*", func(_ context.Context, _ *extsdk.DomainEvent) error {
		hits++
		return nil
	})
	bus.Subscribe("", "vfs.*", func(_ context.Context, _ *extsdk.DomainEvent) error {
		hits++
		return nil
	})
	bus.Subscribe("", "other.*", func(_ context.Context, _ *extsdk.DomainEvent) error {
		return fmt.Errorf("should not fire")
	})
	evt, err := extsdk.NewDomainEvent("e1", extsdk.EventVFSFileUpserted, "test", "", "", "", nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := bus.Publish(context.Background(), evt); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if hits != 2 {
		t.Fatalf("expected 2 wildcard hits, got %d", hits)
	}
}

func BenchmarkContainerLookupOne_Parallel(b *testing.B) {
	c := NewContainer()
	tok := NewToken[string]("bench.cap.service", "v2")
	Provide(c.RootScope(), tok, "active-service-impl")

	b.ReportAllocs()
	b.ResetTimer()
	b.RunParallel(func(pb *testing.PB) {
		for pb.Next() {
			v, ok := LookupOne(c, tok)
			if !ok || v != "active-service-impl" {
				b.Fatal("lookup failed")
			}
		}
	})
}

func BenchmarkEventBusPublish(b *testing.B) {
	bus := NewEventBus()
	for i := 0; i < 20; i++ {
		pattern := fmt.Sprintf("plugin.domain%d.updated", i)
		bus.Subscribe("", pattern, func(_ context.Context, _ *extsdk.DomainEvent) error {
			return nil
		})
	}
	bus.Subscribe("", "vfs.file.upserted", func(_ context.Context, _ *extsdk.DomainEvent) error {
		return nil
	})
	bus.Subscribe("", "vfs.*", func(_ context.Context, _ *extsdk.DomainEvent) error {
		return nil
	})

	evt, err := extsdk.NewDomainEvent("evt-bench-1", extsdk.EventVFSFileUpserted, "fdbase/vfs", "org-1", "space-1", "", map[string]string{"path": "/readme.md"})
	if err != nil {
		b.Fatal(err)
	}
	ctx := context.Background()

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if err := bus.Publish(ctx, evt); err != nil {
			b.Fatal(err)
		}
	}
}
