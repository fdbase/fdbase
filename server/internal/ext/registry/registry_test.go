package registry_test

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/fdbase/fdbase/server/internal/ext/registry"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

type stubExt struct {
	manifest *extsdk.ManifestV2
	health   extsdk.HealthStatus
}

func (s *stubExt) Manifest() *extsdk.ManifestV2            { return s.manifest }
func (s *stubExt) Init(context.Context, map[string]any) error { return nil }
func (s *stubExt) Start(context.Context) error             { return nil }
func (s *stubExt) Stop(context.Context) error              { return nil }
func (s *stubExt) Health(context.Context) extsdk.HealthStatus {
	if s.health.State == "" {
		return extsdk.HealthStatus{Healthy: true, State: "ready"}
	}
	return s.health
}

func makeGitKBExt() *stubExt {
	return &stubExt{
		manifest: &extsdk.ManifestV2{
			SchemaVersion: extsdk.SchemaVersionV2,
			ID:            "fdbase.git-kb",
			Slug:          "git-kb",
			Version:       "1.0.0",
			Name:          map[string]string{"en": "Git KB", "zh-CN": "Git 知识库"},
			License:       "Apache-2.0",
			Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierInProcess, Transport: extsdk.TransportBuiltin},
			Provides:      []string{"ext.git-kb.source", "ext.git-kb.tool"},
			UISlots: []extsdk.UISlotContribution{
				{
					ID:         "git-code-panel",
					Slot:       extsdk.UISlotSpaceRightPanel,
					URIPattern: "fdb://*/ext:git-kb/code/*",
					Entry:      "./panel.js",
					Title:      map[string]string{"en": "Code Preview"},
				},
				{
					ID:         "git-issue-action",
					Slot:       extsdk.UISlotSpaceFileAction,
					URIPattern: "fdb://*/ext:git-kb/issue/*",
					Title:      map[string]string{"en": "Assign AI"},
					Icon:       "bot",
				},
			},
			Events: &extsdk.EventHooks{
				Subscribes: []string{"vfs.file.*", "space.deleted"},
				Emits:      []string{"ext.git-kb.synced"},
			},
		},
	}
}

func makeTelegramSidecarManifest(version string) *extsdk.ManifestV2 {
	return &extsdk.ManifestV2{
		SchemaVersion: extsdk.SchemaVersionV2,
		ID:            "fdbase.channel-telegram",
		Slug:          "channel-telegram",
		Version:       version,
		Name:          map[string]string{"en": "Telegram Bot"},
		License:       "Apache-2.0",
		Runtime: extsdk.RuntimeSpec{
			Tier:        extsdk.TierSidecar,
			Transport:   extsdk.TransportReverseWS,
			Endpoint:    "ws://127.0.0.1:8080/api/v1/ext/channels/channel-telegram/ws",
			Healthcheck: "/healthz",
		},
		Provides: []string{"channel.buttons", "channel.driver:telegram"},
		Events:   &extsdk.EventHooks{Subscribes: []string{"approval.created"}},
	}
}

func makeContainerSuiteManifest() *extsdk.ManifestV2 {
	return &extsdk.ManifestV2{
		SchemaVersion: extsdk.SchemaVersionV2,
		ID:            "acme.omni-suite",
		Slug:          "omni-suite",
		Version:       "1.0.0",
		Name:          map[string]string{"en": "Omni Suite"},
		License:       "Apache-2.0",
		Runtime: extsdk.RuntimeSpec{
			Tier:      extsdk.TierContainer,
			Transport: extsdk.TransportContainer,
		},
		Provides: []string{"ext.omni-suite.storage", "ext.omni-suite.operator", "ext.omni-suite.harness"},
		UISlots: []extsdk.UISlotContribution{
			{
				ID:         "omni-wild-panel",
				Slot:       extsdk.UISlotSpacePreviewTab,
				URIPattern: "fdb://*/*/doc/*",
				Entry:      "/apps/omni-suite/panel.html",
				Title:      map[string]string{"en": "Omni Preview"},
			},
		},
		Events: &extsdk.EventHooks{Subscribes: []string{"*"}},
	}
}

func TestRegistryStandaloneAndInProcessLifecycle(t *testing.T) {
	ctx := context.Background()
	reg := registry.New()

	var probeHits atomic.Int32
	if err := reg.RegisterManifest(makeTelegramSidecarManifest("1.0.0"), func(context.Context) extsdk.HealthStatus {
		probeHits.Add(1)
		return extsdk.HealthStatus{Healthy: true, State: "ready", Message: "ws ok"}
	}); err != nil {
		t.Fatalf("RegisterManifest telegram: %v", err)
	}
	if err := reg.RegisterManifest(makeContainerSuiteManifest(), nil); err != nil {
		t.Fatalf("RegisterManifest omni-suite: %v", err)
	}
	if err := reg.Register(makeGitKBExt()); err != nil {
		t.Fatalf("Register git-kb: %v", err)
	}

	if got := reg.List(); len(got) != 3 {
		t.Fatalf("expected 3 entries, got %d", len(got))
	}
	if got := reg.ListExternal(); len(got) != 2 {
		t.Fatalf("expected 2 external entries, got %d", len(got))
	}
	if got := reg.ListByTier(extsdk.TierSidecar); len(got) != 1 || got[0].Slug != "channel-telegram" {
		t.Fatalf("unexpected sidecar tier list: %+v", got)
	}
	if got := reg.ByCapability("channel.buttons"); len(got) != 1 || got[0].Slug != "channel-telegram" {
		t.Fatalf("unexpected ByCapability(channel.buttons): %+v", got)
	}

	// PanelsForURI & ActionsForURI
	panels, err := reg.PanelsForURI("fdb://eng/ext:git-kb/code/main.go")
	if err != nil || len(panels) != 1 || panels[0].Panel.ID != "git-code-panel" {
		t.Fatalf("PanelsForURI(code) = (%+v, %v)", panels, err)
	}
	docPanels, err := reg.PanelsForURI("fdb://eng/vfs/doc/spec.md")
	if err != nil || len(docPanels) != 1 || docPanels[0].Panel.ID != "omni-wild-panel" {
		t.Fatalf("PanelsForURI(doc) = (%+v, %v)", docPanels, err)
	}
	actions, err := reg.ActionsForURI("fdb://eng/ext:git-kb/issue/42")
	if err != nil || len(actions) != 1 || actions[0].Action.ID != "git-issue-action" {
		t.Fatalf("ActionsForURI(issue) = (%+v, %v)", actions, err)
	}

	// Event subscribers (exact + wildcard)
	if subs := reg.SubscribersForEvent("space.deleted"); len(subs) != 2 {
		t.Fatalf("expected 2 subscribers for space.deleted (git-kb + omni-suite *), got %+v", subs)
	}
	if subs := reg.SubscribersForEvent("vfs.file.upserted"); len(subs) != 2 {
		t.Fatalf("expected 2 subscribers for vfs.file.upserted, got %+v", subs)
	}

	// Health probing
	st, err := reg.CheckHealth(ctx, "channel-telegram")
	if err != nil || !st.Healthy || st.State != "ready" || probeHits.Load() != 1 {
		t.Fatalf("CheckHealth failed: st=%+v err=%v hits=%d", st, err, probeHits.Load())
	}
	allH := reg.CheckAllHealth(ctx)
	if len(allH) != 3 || !allH["git-kb"].Healthy {
		t.Fatalf("CheckAllHealth failed: %+v", allH)
	}
	if err := reg.SetHealth("omni-suite", extsdk.HealthStatus{Healthy: false, State: "degraded"}); err != nil {
		t.Fatalf("SetHealth: %v", err)
	}
	if snap := reg.HealthSnapshot(); snap["omni-suite"].State != "degraded" {
		t.Fatalf("HealthSnapshot mismatch: %+v", snap["omni-suite"])
	}

	// UpsertManifest replaces cleanly
	if err := reg.UpsertManifest(makeTelegramSidecarManifest("2.0.0"), nil); err != nil {
		t.Fatalf("UpsertManifest: %v", err)
	}
	gotSnap, _, ok := reg.Get("channel-telegram")
	if !ok || gotSnap.Version != "2.0.0" {
		t.Fatalf("expected updated version 2.0.0, got ok=%v snap=%+v", ok, gotSnap)
	}

	// Duplicate slug/id rejection
	if err := reg.RegisterManifest(makeTelegramSidecarManifest("3.0.0"), nil); !errors.Is(err, registry.ErrDuplicateSlug) {
		t.Fatalf("expected ErrDuplicateSlug, got %v", err)
	}
	dupID := makeTelegramSidecarManifest("3.0.0")
	dupID.Slug = "other-tg"
	if err := reg.RegisterManifest(dupID, nil); !errors.Is(err, registry.ErrDuplicateID) {
		t.Fatalf("expected ErrDuplicateID, got %v", err)
	}

	// Concurrent reads + SetHealth
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := 0; j < 20; j++ {
				_ = reg.List()
				_, _ = reg.PanelsForURI("fdb://eng/ext:git-kb/code/a.go")
				_ = reg.SubscribersForEvent("space.deleted")
			}
		}()
	}
	wg.Wait()

	// Unregister
	if err := reg.Unregister("channel-telegram"); err != nil {
		t.Fatalf("Unregister: %v", err)
	}
	if _, _, ok := reg.Get("channel-telegram"); ok {
		t.Fatal("expected channel-telegram unregistered")
	}
}
