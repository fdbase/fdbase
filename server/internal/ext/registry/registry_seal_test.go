package registry

import (
	"testing"

	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

func TestRegistry_SnapshotSliceCloneAndTrimmedIndexKeys(t *testing.T) {
	reg := New()
	m := &extsdk.Manifest{
		SchemaVersion: extsdk.SchemaVersionV1,
		ID:            "com.test.seal-reg",
		Slug:          "ext-seal-reg",
		Version:       "1.0.0",
		Name:          map[string]string{"en": "Seal Reg"},
		License:       "Apache-2.0",
		Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierInProcess, Transport: extsdk.TransportBuiltin},
		Events: &extsdk.EventHooks{
			Subscribes: []string{"seal.event.one"},
		},
		Contributes: extsdk.Contributes{
			Storages:  []extsdk.StorageContribution{{Provider: "  s3-seal  "}},
			Operators: []extsdk.OperatorContribution{{ID: "  op-seal  "}},
			Harnesses: []extsdk.HarnessContribution{{Engine: "  MyEngine  "}},
			Channels:  []extsdk.ChannelContribution{{Driver: "  MyDriver  "}},
		},
	}
	reg.mu.Lock()
	reg.bySlug[m.Slug] = &entry{
		manifest: m,
		slots:    m.ContributedSlots(),
	}
	reg.byID[m.ID] = m.Slug
	reg.rebuildSnapshotLocked()
	reg.mu.Unlock()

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

	// 2. Mutating returned EntrySnapshot.Slots (via Get, List, ListByTier, BySlot) must NOT corrupt cached snapshot.
	snap1, _, ok := reg.Get(m.Slug)
	if !ok || len(snap1.Slots) == 0 {
		t.Fatalf("Get(%s) failed", m.Slug)
	}
	origSlot := snap1.Slots[0]
	snap1.Slots[0] = extsdk.SlotType("MUTATED")

	snap2, _, _ := reg.Get(m.Slug)
	if snap2.Slots[0] != origSlot {
		t.Fatalf("Get EntrySnapshot.Slots aliased internal snapshot: got %q, want %q", snap2.Slots[0], origSlot)
	}
	listed := reg.List()
	listed[0].Slots[0] = extsdk.SlotType("MUTATED2")
	listed2 := reg.List()
	if listed2[0].Slots[0] != origSlot {
		t.Fatalf("List EntrySnapshot.Slots aliased internal snapshot: got %q, want %q", listed2[0].Slots[0], origSlot)
	}

	// 3. Trimmed indexed keys must match trimmed lookup queries.
	if _, ok := reg.StorageByProvider("s3-seal"); !ok {
		t.Fatal("StorageByProvider failed to find trimmed key 's3-seal'")
	}
	if _, ok := reg.OperatorByID("op-seal"); !ok {
		t.Fatal("OperatorByID failed to find trimmed key 'op-seal'")
	}
	if _, ok := reg.HarnessByEngine("myengine"); !ok {
		t.Fatal("HarnessByEngine failed to find trimmed key 'myengine'")
	}
	if _, ok := reg.ChannelByDriver("mydriver"); !ok {
		t.Fatal("ChannelByDriver failed to find trimmed key 'mydriver'")
	}
}
