package registry_test

import (
	"fmt"
	"testing"

	"github.com/realchendahuang/fdbase/server/internal/ext/registry"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

func buildBenchRegistry(b *testing.B, n int) *registry.Registry {
	b.Helper()
	reg := registry.New()
	for i := 0; i < n; i++ {
		slug := fmt.Sprintf("ext-bench-%02d", i)
		m := &extsdk.Manifest{
			SchemaVersion: extsdk.SchemaVersionV1,
			ID:            fmt.Sprintf("com.example.%s", slug),
			Slug:          slug,
			Version:       "1.0.0",
			Name:          map[string]string{"en": slug},
			License:       "Apache-2.0",
			Runtime: extsdk.RuntimeSpec{
				Tier:      extsdk.TierSidecar,
				Transport: extsdk.TransportReverseWS,
			},
			Contributes: extsdk.Contributes{
				Storages:  []extsdk.StorageContribution{{Provider: fmt.Sprintf("store-%02d", i)}},
				Sources:   []extsdk.SourceContribution{{Provider: "ext:" + slug, Kinds: []string{"doc"}}},
				Operators: []extsdk.OperatorContribution{{ID: fmt.Sprintf("op-%02d", i)}},
				Channels:  []extsdk.ChannelContribution{{Driver: fmt.Sprintf("driver-%02d", i)}},
				Harnesses: []extsdk.HarnessContribution{{Engine: fmt.Sprintf("engine-%02d", i)}},
				UI: &extsdk.UIContributions{
					Panels: []extsdk.UIPanelContribution{
						{ID: "p-" + slug, URIPattern: fmt.Sprintf("fdb://*/ext:%s/doc/*", slug), Entry: "/panel.js"},
					},
					Actions: []extsdk.UIActionContribution{
						{ID: "a-" + slug, Target: fmt.Sprintf("fdb://*/ext:%s/doc/*", slug), Label: map[string]string{"en": "Open"}},
					},
				},
			},
			Events: &extsdk.EventHooks{
				Subscribes: []string{fmt.Sprintf("domain%02d.item.updated", i), "vfs.*"},
				Emits:      []string{fmt.Sprintf("domain%02d.item.done", i)},
			},
		}
		if err := reg.RegisterManifest(m, nil); err != nil {
			b.Fatalf("register %s: %v", slug, err)
		}
	}
	return reg
}

func BenchmarkRegistryGet(b *testing.B) {
	reg := buildBenchRegistry(b, 32)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		snap, _, ok := reg.Get("ext-bench-15")
		if !ok || snap.Slug != "ext-bench-15" {
			b.Fatal("Get failed")
		}
	}
}

func BenchmarkRegistryChannelByDriver(b *testing.B) {
	reg := buildBenchRegistry(b, 32)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		ch, ok := reg.ChannelByDriver("DRIVER-15")
		if !ok || ch.Slug != "ext-bench-15" {
			b.Fatal("ChannelByDriver failed")
		}
	}
}

func BenchmarkRegistryOperatorByID(b *testing.B) {
	reg := buildBenchRegistry(b, 32)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		op, ok := reg.OperatorByID("op-15")
		if !ok || op.Slug != "ext-bench-15" {
			b.Fatal("OperatorByID failed")
		}
	}
}

func BenchmarkRegistryPanelsForURI(b *testing.B) {
	reg := buildBenchRegistry(b, 32)
	const uri = "fdb://sales/ext:ext-bench-15/doc/reports/2026.pdf"
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		panels, err := reg.PanelsForURI(uri)
		if err != nil || len(panels) != 1 {
			b.Fatalf("PanelsForURI failed: len=%d err=%v", len(panels), err)
		}
	}
}

func BenchmarkRegistrySubscribersForEvent(b *testing.B) {
	reg := buildBenchRegistry(b, 32)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		subs := reg.SubscribersForEvent("domain15.item.updated")
		if len(subs) != 1 {
			b.Fatalf("SubscribersForEvent failed: len=%d", len(subs))
		}
	}
}

func TestRegistryOptimizedSnapshotEdgeCases(t *testing.T) {
	empty := registry.New()
	if empty.ListByTier(extsdk.TierSidecar) != nil ||
		empty.BySlot(extsdk.SlotUI) != nil ||
		empty.Storages() != nil ||
		empty.Operators() != nil ||
		empty.Harnesses() != nil ||
		empty.Sources() != nil ||
		empty.Channels() != nil ||
		empty.Tools() != nil ||
		empty.Apps() != nil {
		t.Fatal("expected nil slices on empty registry")
	}
	if _, ok := empty.ChannelByDriver(string(make([]byte, 70))); ok {
		t.Fatal("expected miss for long driver name")
	}
	if _, ok := empty.HarnessByEngine("引擎"); ok {
		t.Fatal("expected miss for non-ASCII engine")
	}
	if panels, err := empty.PanelsForURI("fdb://s/vfs/file/a"); err != nil || panels != nil {
		t.Fatalf("expected nil panels on empty registry, got (%v, %v)", panels, err)
	}
	if actions, err := empty.ActionsForURI("fdb://s/vfs/file/a"); err != nil || actions != nil {
		t.Fatalf("expected nil actions on empty registry, got (%v, %v)", actions, err)
	}
	if subs := empty.SubscribersForEvent("nonexistent.event"); subs != nil {
		t.Fatalf("expected nil subscribers on empty registry, got %v", subs)
	}

	// Mixed exact-provider and wildcard-provider panels/actions preserve deterministic slug order.
	reg := registry.New()
	mA := &extsdk.Manifest{
		SchemaVersion: extsdk.SchemaVersionV1,
		ID:            "com.example.a-wild",
		Slug:          "a-wild",
		Version:       "1.0.0",
		Name:          map[string]string{"en": "A Wild"},
		License:       "Apache-2.0",
		Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierSidecar, Transport: extsdk.TransportReverseWS},
		Contributes: extsdk.Contributes{
			UI: &extsdk.UIContributions{
				Panels:  []extsdk.UIPanelContribution{{ID: "p-wild-a", URIPattern: "fdb://*/*/file/*", Entry: "/a.js"}},
				Actions: []extsdk.UIActionContribution{{ID: "a-wild-a", Target: "fdb://*/*/file/*", Label: map[string]string{"en": "A"}}},
			},
		},
	}
	mB := &extsdk.Manifest{
		SchemaVersion: extsdk.SchemaVersionV1,
		ID:            "com.example.b-exact",
		Slug:          "b-exact",
		Version:       "1.0.0",
		Name:          map[string]string{"en": "B Exact"},
		License:       "Apache-2.0",
		Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierSidecar, Transport: extsdk.TransportReverseWS},
		Contributes: extsdk.Contributes{
			UI: &extsdk.UIContributions{
				Panels:  []extsdk.UIPanelContribution{{ID: "p-exact-b", URIPattern: "fdb://*/vfs/file/*", Entry: "/b.js"}},
				Actions: []extsdk.UIActionContribution{{ID: "a-exact-b", Target: "fdb://*/vfs/file/*", Label: map[string]string{"en": "B"}}},
			},
		},
	}
	mC := &extsdk.Manifest{
		SchemaVersion: extsdk.SchemaVersionV1,
		ID:            "com.example.c-wild",
		Slug:          "c-wild",
		Version:       "1.0.0",
		Name:          map[string]string{"en": "C Wild"},
		License:       "Apache-2.0",
		Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierSidecar, Transport: extsdk.TransportReverseWS},
		Contributes: extsdk.Contributes{
			UI: &extsdk.UIContributions{
				Panels:  []extsdk.UIPanelContribution{{ID: "p-wild-c", URIPattern: "fdb://*/vf*/file/*", Entry: "/c.js"}},
				Actions: []extsdk.UIActionContribution{{ID: "a-wild-c", Target: "fdb://*/vf*/file/*", Label: map[string]string{"en": "C"}}},
			},
		},
	}
	for _, m := range []*extsdk.Manifest{mC, mA, mB} {
		if err := reg.RegisterManifest(m, nil); err != nil {
			t.Fatalf("RegisterManifest(%s): %v", m.Slug, err)
		}
	}

	panels, err := reg.PanelsForURI("fdb://sales/vfs/file/doc.md")
	if err != nil || len(panels) != 3 || panels[0].Slug != "a-wild" || panels[1].Slug != "b-exact" || panels[2].Slug != "c-wild" {
		t.Fatalf("unexpected merged panel order: %+v err=%v", panels, err)
	}
	actions, err := reg.ActionsForURI("fdb://sales/vfs/file/doc.md")
	if err != nil || len(actions) != 3 || actions[0].Slug != "a-wild" || actions[1].Slug != "b-exact" || actions[2].Slug != "c-wild" {
		t.Fatalf("unexpected merged action order: %+v err=%v", actions, err)
	}
}
