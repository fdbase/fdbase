package registry_test

import (
	"fmt"
	"testing"

	"github.com/fdbase/fdbase/server/internal/ext/registry"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func buildBenchRegistry(tb testing.TB, count int) *registry.Registry {
	tb.Helper()
	reg := registry.New()
	for i := 0; i < count; i++ {
		slug := fmt.Sprintf("bench-ext-%02d", i)
		m := &extsdk.ManifestV2{
			SchemaVersion: extsdk.SchemaVersionV2,
			ID:            fmt.Sprintf("com.example.%s", slug),
			Slug:          slug,
			Version:       "1.0.0",
			Name:          map[string]string{"en": slug},
			License:       "Apache-2.0",
			Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierSidecar, Transport: extsdk.TransportReverseWS},
			Provides:      []string{fmt.Sprintf("ext.%s.cap", slug)},
			UISlots: []extsdk.UISlotContribution{
				{
					ID:         fmt.Sprintf("panel-%02d", i),
					Slot:       extsdk.UISlotSpaceRightPanel,
					URIPattern: fmt.Sprintf("fdb://*/ext:%s/doc/*", slug),
					Entry:      "./panel.js",
				},
				{
					ID:         fmt.Sprintf("action-%02d", i),
					Slot:       extsdk.UISlotSpaceFileAction,
					URIPattern: fmt.Sprintf("fdb://*/ext:%s/doc/*", slug),
					Title:      map[string]string{"en": "Run"},
				},
			},
			Events: &extsdk.EventHooks{
				Subscribes: []string{fmt.Sprintf("ext.%s.changed", slug), "resource.*"},
			},
		}
		if err := reg.RegisterManifest(m, nil); err != nil {
			tb.Fatalf("RegisterManifest(%s): %v", slug, err)
		}
	}
	return reg
}

func BenchmarkRegistryPanelsForURI(b *testing.B) {
	reg := buildBenchRegistry(b, 20)
	uri := "fdb://sales/ext:bench-ext-10/doc/42"
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		panels, err := reg.PanelsForURI(uri)
		if err != nil || len(panels) != 1 {
			b.Fatalf("PanelsForURI failed: panels=%d err=%v", len(panels), err)
		}
	}
}

func BenchmarkRegistrySubscribersForEvent(b *testing.B) {
	reg := buildBenchRegistry(b, 20)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		subs := reg.SubscribersForEvent("ext.bench-ext-10.changed")
		if len(subs) == 0 {
			b.Fatal("expected subscribers")
		}
	}
}

func TestRegistrySnapshotOrderingAndEmptyEdgeCases(t *testing.T) {
	empty := registry.New()
	if empty.ByCapability("missing") != nil || empty.ListByTier(extsdk.TierContainer) != nil {
		t.Fatal("expected nil slices on empty registry filtered queries")
	}
	if panels, err := empty.PanelsForURI("fdb://s/vfs/file/a.md"); err != nil || len(panels) != 0 {
		t.Fatalf("empty PanelsForURI = (%v, %v)", panels, err)
	}
	if actions, err := empty.ActionsForURI("fdb://s/vfs/file/a.md"); err != nil || len(actions) != 0 {
		t.Fatalf("empty ActionsForURI = (%v, %v)", actions, err)
	}
}
