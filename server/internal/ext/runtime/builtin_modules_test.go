package runtime

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

type toggleTestPlugin struct {
	slug    string
	applied atomic.Int32
	stopped atomic.Int32
	uiSlot  *extsdk.UISlotContribution
}

func (p *toggleTestPlugin) Manifest() extsdk.ManifestV2 {
	m := extsdk.ManifestV2{
		SchemaVersion: extsdk.SchemaVersionV2,
		ID:            "test.builtin." + p.slug,
		Slug:          p.slug,
		Version:       "1.0.0",
		Name:          map[string]string{"en": p.slug},
		License:       "Apache-2.0",
		Runtime: extsdk.RuntimeSpec{
			Tier:      extsdk.TierInProcess,
			Transport: extsdk.TransportBuiltin,
		},
	}
	if p.uiSlot != nil {
		m.UISlots = []extsdk.UISlotContribution{*p.uiSlot}
	}
	return m
}

func (p *toggleTestPlugin) Apply(s *Scope) error {
	p.applied.Add(1)
	s.Defer(func(context.Context) error {
		p.stopped.Add(1)
		return nil
	})
	return nil
}

func TestBuiltinModuleController_CatalogAliasesAndCoreLocked(t *testing.T) {
	ctrl := NewBuiltinModuleController(BuiltinModuleControllerConfig{})

	aliases := map[string]string{
		"gitkb":            "git-kb",
		"ext-git":          "git-kb",
		"calendar":         "mod-calendar",
		"ext-calendar":     "mod-calendar",
		"refinery":         "ext-refinery",
		"ragpgvector":      "rag-pgvector",
		"ext-rag-pgvector": "rag-pgvector",
		"hub":              "conversations",
		"hub-chat":         "conversations",
		"agentrooms":       "agent-rooms",
		"cloudassets":      "cloud-assets",
		"devstudio":        "dev-studio",
		"kbconnectors":     "kb-connectors",
		"ext-vfs":          "kb",
		"workflows":        "workflows",
	}
	for alias, want := range aliases {
		got, ok := ctrl.ResolveSlug(alias)
		if !ok || got != want {
			t.Fatalf("ResolveSlug(%q) = (%q, %v), want (%q, true)", alias, got, ok, want)
		}
	}

	ctx := context.Background()
	for _, coreSlug := range []string{"auth", "spaces", "gateway", "approvals", "brand", "ops"} {
		if _, err := ctrl.SetBuiltinModuleEnabled(ctx, coreSlug, false, "owner-1"); !errors.Is(err, ErrBuiltinModuleCoreLocked) {
			t.Fatalf("disable core_locked %q: got err=%v, want ErrBuiltinModuleCoreLocked", coreSlug, err)
		}
		st, err := ctrl.SetBuiltinModuleEnabled(ctx, coreSlug, true, "owner-1")
		if err != nil || !st.Enabled || !st.CoreLocked {
			t.Fatalf("enable core_locked %q: st=%+v err=%v", coreSlug, st, err)
		}
	}

	if _, err := ctrl.SetBuiltinModuleEnabled(ctx, "does-not-exist", true, "owner-1"); !errors.Is(err, ErrBuiltinModuleNotFound) {
		t.Fatalf("unknown slug: got err=%v, want ErrBuiltinModuleNotFound", err)
	}
	for _, retired := range []string{"samples", "ext-samples"} {
		if slug, ok := ctrl.ResolveSlug(retired); ok {
			t.Fatalf("retired slug %q must not exist in DefaultBuiltinModuleCatalog (resolved to %q)", retired, slug)
		}
	}
}

func TestBuiltinModuleController_ToggleLifecycleUIManifestAndEvents(t *testing.T) {
	ctx := context.Background()
	c := NewContainer()
	defer func() { _ = c.Shutdown(ctx) }()

	wfPlug := &toggleTestPlugin{
		slug: "workflows",
		uiSlot: &extsdk.UISlotContribution{
			ID:         "workflows-nav",
			Slot:       extsdk.UISlotSpacePreviewTab,
			RenderMode: extsdk.RenderModeBuiltin,
			Title:      map[string]string{"en": "Workflows"},
			Path:       "/workflows",
		},
	}
	calPlug := &toggleTestPlugin{slug: "mod-calendar"}
	if err := c.Register(wfPlug); err != nil {
		t.Fatalf("register workflows: %v", err)
	}
	if err := c.Register(calPlug); err != nil {
		t.Fatalf("register mod-calendar: %v", err)
	}
	if err := c.ActivatePlugin(ctx, "workflows"); err != nil {
		t.Fatalf("activate workflows: %v", err)
	}

	var migrated []string
	var changeCalls atomic.Int32
	ctrl := NewBuiltinModuleController(BuiltinModuleControllerConfig{
		Container: c,
		MigrateFn: func(_ context.Context, slug string) error {
			migrated = append(migrated, slug)
			return nil
		},
	})
	unsubChange := ctrl.OnChange(func() { changeCalls.Add(1) })
	defer unsubChange()

	if _, err := ctrl.LoadOrSeed(ctx, "fde", map[string]bool{"workflows": true}); err != nil {
		t.Fatalf("LoadOrSeed: %v", err)
	}

	evCh, unsubSSE := c.SubscribeUIManifestChanges()
	defer unsubSSE()

	var cloudEvents []string
	c.RootScope().OnEvent(EventUIManifestChanged, func(_ context.Context, evt *extsdk.DomainEvent) error {
		cloudEvents = append(cloudEvents, evt.Type)
		return nil
	})

	beforeMan := c.UIManifest(ctx, extsdk.Principal{Role: extsdk.RoleOwner})
	if len(beforeMan.Slots[extsdk.UISlotSpacePreviewTab]) != 1 {
		t.Fatalf("expected 1 sidebar slot before disable, got %+v", beforeMan.Slots)
	}

	// Disable workflows -> DeactivatePlugin, UI manifest ETag/slots change, SSE event broadcast.
	stOff, err := ctrl.SetBuiltinModuleEnabled(ctx, "workflows", false, "admin-1")
	if err != nil {
		t.Fatalf("disable workflows: %v", err)
	}
	if stOff.Enabled || stOff.Source != "manual" || stOff.UpdatedBy != "admin-1" {
		t.Fatalf("unexpected disabled state: %+v", stOff)
	}
	if c.IsActive("workflows") {
		t.Fatalf("expected workflows deactivated in container")
	}
	if wfPlug.stopped.Load() != 1 {
		t.Fatalf("expected workflows deferred cleanup called once, got %d", wfPlug.stopped.Load())
	}
	afterOffMan := c.UIManifest(ctx, extsdk.Principal{Role: extsdk.RoleOwner})
	if afterOffMan.ETag == beforeMan.ETag || len(afterOffMan.Slots[extsdk.UISlotSpacePreviewTab]) != 0 {
		t.Fatalf("expected ui-manifest updated after disable: before=%s after=%s slots=%+v", beforeMan.ETag, afterOffMan.ETag, afterOffMan.Slots)
	}
	select {
	case ev := <-evCh:
		if ev.Slug != "workflows" || ev.Enabled || ev.Reason != "module_disabled" || ev.Version == 0 {
			t.Fatalf("unexpected SSE event after disable: %+v", ev)
		}
	case <-time.After(time.Second):
		t.Fatalf("timed out waiting for ui_manifest_changed SSE event on disable")
	}

	// Enable calendar via alias "calendar" -> migrates & activates & bumps UIManifest version even with 0 slots.
	prevVer := c.UIManifestVersion()
	stCal, err := ctrl.SetBuiltinModuleEnabled(ctx, "calendar", true, "admin-1")
	if err != nil {
		t.Fatalf("enable calendar alias: %v", err)
	}
	if stCal.Slug != "mod-calendar" || !stCal.Enabled || !c.IsActive("mod-calendar") {
		t.Fatalf("unexpected enabled calendar state: %+v active=%v", stCal, c.IsActive("mod-calendar"))
	}
	if len(migrated) != 1 || migrated[0] != "mod-calendar" {
		t.Fatalf("expected single-module migrate for mod-calendar, got %v", migrated)
	}
	if c.UIManifestVersion() <= prevVer {
		t.Fatalf("expected UIManifestVersion to advance even for 0-slot module: prev=%d now=%d", prevVer, c.UIManifestVersion())
	}
	select {
	case ev := <-evCh:
		if ev.Slug != "mod-calendar" || !ev.Enabled || ev.Reason != "module_enabled" {
			t.Fatalf("unexpected SSE event after enable: %+v", ev)
		}
	case <-time.After(time.Second):
		t.Fatalf("timed out waiting for ui_manifest_changed SSE event on enable")
	}

	if changeCalls.Load() != 2 {
		t.Fatalf("expected 2 OnChange callbacks, got %d", changeCalls.Load())
	}
	if len(cloudEvents) < 2 {
		t.Fatalf("expected >= 2 CloudEvents %s, got %v", EventUIManifestChanged, cloudEvents)
	}
}

func TestBuiltinModuleController_ConcurrentRaceSafety(t *testing.T) {
	ctx := context.Background()
	c := NewContainer()
	defer func() { _ = c.Shutdown(ctx) }()

	for _, slug := range []string{"workflows", "meetings", "projects"} {
		if err := c.Register(&toggleTestPlugin{slug: slug}); err != nil {
			t.Fatalf("register %s: %v", slug, err)
		}
	}
	ctrl := NewBuiltinModuleController(BuiltinModuleControllerConfig{Container: c})
	_, _ = ctrl.LoadOrSeed(ctx, "fde", map[string]bool{"workflows": true})

	var wg sync.WaitGroup
	for i := 0; i < 6; i++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			slugs := []string{"workflows", "meetings", "projects"}
			for iter := 0; iter < 15; iter++ {
				s := slugs[(id+iter)%len(slugs)]
				_, _ = ctrl.SetBuiltinModuleEnabled(ctx, s, iter%2 == 0, "race-actor")
				_ = ctrl.IsModuleEnabled(s)
				_ = ctrl.DisabledModuleSlugs()
				_, _ = ctrl.ListBuiltinModules(ctx)
			}
		}(i)
	}
	wg.Wait()
}
