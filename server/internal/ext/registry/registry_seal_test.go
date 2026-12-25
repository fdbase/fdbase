package registry

import (
	"testing"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestRegistry_SnapshotSliceClone(t *testing.T) {
	reg := New()
	m := &extsdk.ManifestV2{
		SchemaVersion: extsdk.SchemaVersionV2,
		ID:            "com.test.seal-reg",
		Slug:          "ext-seal-reg",
		Version:       "1.0.0",
		Name:          map[string]string{"en": "Seal Reg"},
		License:       "Apache-2.0",
		Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierInProcess, Transport: extsdk.TransportBuiltin},
		Provides:      []string{"ext.seal.storage", "ext.seal.operator"},
		Events: &extsdk.EventHooks{
			Subscribes: []string{"seal.event.one"},
		},
	}
	if err := reg.RegisterManifest(m, nil); err != nil {
		t.Fatalf("RegisterManifest: %v", err)
	}

	// 1. Mutating returned EventSubscriber.Patterns must NOT corrupt cached snapshot.
	subs1 := reg.SubscribersForEvent("seal.event.one")
	if len(subs1) != 1 || len(subs1[0].Patterns) != 1 {
		t.Fatalf("expected 1 subscriber, got %+v", subs1)
	}
	subs1[0].Patterns[0] = "MUTATED"
	subs2 := reg.SubscribersForEvent("seal.event.one")
	if subs2[0].Patterns[0] != "seal.event.one" {
		t.Fatalf("EventSubscriber.Patterns aliased internal snapshot: got %q", subs2[0].Patterns[0])
	}

	// 2. Mutating returned EntrySnapshot.Slots (via Get, List, ByCapability) must NOT corrupt cached snapshot.
	snap1, _, ok := reg.Get(m.Slug)
	if !ok || len(snap1.Slots) == 0 {
		t.Fatalf("Get(%s) failed", m.Slug)
	}
	origSlot := snap1.Slots[0]
	snap1.Slots[0] = "MUTATED"

	snap2, _, _ := reg.Get(m.Slug)
	if snap2.Slots[0] != origSlot {
		t.Fatalf("Get EntrySnapshot.Slots aliased internal snapshot: got %q, want %q", snap2.Slots[0], origSlot)
	}
	listed := reg.List()
	listed[0].Slots[0] = "MUTATED2"
	listed2 := reg.List()
	if listed2[0].Slots[0] != origSlot {
		t.Fatalf("List EntrySnapshot.Slots aliased internal snapshot: got %q, want %q", listed2[0].Slots[0], origSlot)
	}
}
