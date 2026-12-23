package registry_test

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/ext/registry"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

type stubExt struct {
	manifest *extsdk.Manifest
	health   extsdk.HealthStatus
	mu       sync.RWMutex
}

func (s *stubExt) Manifest() *extsdk.Manifest                     { return s.manifest }
func (s *stubExt) Init(context.Context, map[string]any) error     { return nil }
func (s *stubExt) Start(context.Context) error                    { return nil }
func (s *stubExt) Stop(context.Context) error                     { return nil }
func (s *stubExt) Health(context.Context) extsdk.HealthStatus     { s.mu.RLock(); defer s.mu.RUnlock(); return s.health }
func (s *stubExt) OnEvent(context.Context, *extsdk.DomainEvent) error { return nil }
func (s *stubExt) Sync(context.Context, extsdk.SourceSyncRequest) (*extsdk.SourceSyncResult, error) {
	return &extsdk.SourceSyncResult{}, nil
}

func makeGitKBExt() *stubExt {
	return &stubExt{
		manifest: &extsdk.Manifest{
			SchemaVersion: extsdk.SchemaVersionV1,
			ID:            "fdbase.git-kb",
			Slug:          "git-kb",
			Version:       "1.0.0",
			Name:          map[string]string{"en": "Git KB"},
			License:       "Apache-2.0",
			Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierInProcess, Transport: extsdk.TransportBuiltin},
			Contributes: extsdk.Contributes{
				Sources: []extsdk.SourceContribution{
					{Provider: "ext:git-kb", Kinds: []string{"code", "issue"}, SupportsIncremental: true},
				},
				Tools: []extsdk.ToolContribution{
					{Protocol: "mcp_streamable_http", Path: "/mcp", DefaultRiskLevel: extsdk.RiskL0},
				},
				UI: &extsdk.UIContributions{
					Panels: []extsdk.UIPanelContribution{
						{ID: "code-viewer", URIPattern: "fdb://*/ext:git-kb/code/*", Entry: "./dist/code.js"},
					},
					Actions: []extsdk.UIActionContribution{
						{ID: "assign-ai", Target: "fdb://*/ext:git-kb/issue/*", Label: map[string]string{"en": "Assign AI"}},
					},
				},
			},
			Events: &extsdk.EventHooks{
				Subscribes: []string{extsdk.EventSpaceDeleted, extsdk.EventApprovalDecided, "vfs.*"},
				Emits:      []string{"ext.git-kb.repo.synced"},
			},
		},
		health: extsdk.HealthStatus{Healthy: true, State: "ready", CheckedAt: time.Now().UTC()},
	}
}

func makeTelegramSidecarManifest(version string) *extsdk.Manifest {
	return &extsdk.Manifest{
		SchemaVersion: extsdk.SchemaVersionV1,
		ID:            "fdbase.channel-telegram",
		Slug:          "channel-telegram",
		Version:       version,
		Name:          map[string]string{"en": "Telegram Channel Plugin", "zh-CN": "Telegram 通道插件"},
		License:       "Apache-2.0",
		Runtime: extsdk.RuntimeSpec{
			Tier:        extsdk.TierSidecar,
			Transport:   extsdk.TransportReverseWS,
			Endpoint:    "ws://127.0.0.1:8080/api/v1/ext/channels/channel-telegram/ws",
			Healthcheck: "/healthz",
		},
		Contributes: extsdk.Contributes{
			Channels: []extsdk.ChannelContribution{
				{Driver: "telegram", SupportsButtons: true, MaxCallbackTokenBytes: 32},
			},
		},
		Events: &extsdk.EventHooks{
			Subscribes: []string{extsdk.EventApprovalCreated, extsdk.EventApprovalDecided},
		},
	}
}

func makeContainerSuiteManifest() *extsdk.Manifest {
	return &extsdk.Manifest{
		SchemaVersion: extsdk.SchemaVersionV1,
		ID:            "fdbase.omni-suite",
		Slug:          "omni-suite",
		Version:       "1.0.0",
		Name:          map[string]string{"en": "Omni Suite"},
		License:       "Apache-2.0",
		Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierContainer, Transport: extsdk.TransportContainer},
		Contributes: extsdk.Contributes{
			Storages:  []extsdk.StorageContribution{{Provider: "ext:omni-drive", SupportsDelta: true}},
			Operators: []extsdk.OperatorContribution{{ID: "pdf-ocr", InputKinds: []string{"file"}, OutputKinds: []string{"markdown"}}},
			Channels:  []extsdk.ChannelContribution{{Driver: "slack", SupportsCards: true, MaxCallbackTokenBytes: 32}},
			Harnesses: []extsdk.HarnessContribution{{Engine: "acp:codex", SupportsStreaming: true}},
			App:       &extsdk.AppContribution{BasePath: "/apps/omni-suite", SSOMode: "hmac_header"},
		},
		Events: &extsdk.EventHooks{
			Subscribes: []string{"*"},
		},
	}
}

func TestRegistryStandaloneManifestAndCompatSlots(t *testing.T) {
	reg := registry.New()

	// 1. Register standalone sidecar plugin directly via RegisterManifest + dynamic HealthProbe.
	probeHealthy := true
	if err := reg.RegisterManifest(makeTelegramSidecarManifest("0.3.0"), func(_ context.Context) extsdk.HealthStatus {
		return extsdk.HealthStatus{Healthy: probeHealthy, State: "connected"}
	}); err != nil {
		t.Fatalf("RegisterManifest channel-telegram failed: %v", err)
	}

	// 2. Register standalone container plugin via RegisterManifest without probe.
	if err := reg.RegisterManifest(makeContainerSuiteManifest(), nil); err != nil {
		t.Fatalf("RegisterManifest omni-suite failed: %v", err)
	}

	// 3. Register Go extsdk.Extension (in_process) for backward compatibility.
	if err := reg.Register(makeGitKBExt()); err != nil {
		t.Fatalf("Register git-kb failed: %v", err)
	}

	// Duplicate slug, ID, and source provider rejected.
	if err := reg.Register(makeGitKBExt()); !errors.Is(err, registry.ErrDuplicateSlug) {
		t.Fatalf("expected ErrDuplicateSlug, got %v", err)
	}
	dupID := makeGitKBExt()
	dupID.manifest.Slug = "git-kb-copy"
	dupID.manifest.Contributes.Sources[0].Provider = "ext:git-kb-copy"
	if err := reg.Register(dupID); !errors.Is(err, registry.ErrDuplicateID) {
		t.Fatalf("expected ErrDuplicateID, got %v", err)
	}
	dupProv := makeGitKBExt()
	dupProv.manifest.ID = "fdbase.git-kb-2"
	dupProv.manifest.Slug = "git-kb-2"
	if err := reg.Register(dupProv); !errors.Is(err, registry.ErrDuplicateSourceProvider) {
		t.Fatalf("expected ErrDuplicateSourceProvider, got %v", err)
	}

	// UpsertManifest updates sidecar plugin version in place.
	if err := reg.UpsertManifest(makeTelegramSidecarManifest("0.3.1"), func(_ context.Context) extsdk.HealthStatus {
		return extsdk.HealthStatus{Healthy: true, State: "connected", Message: "v0.3.1"}
	}); err != nil {
		t.Fatalf("UpsertManifest failed: %v", err)
	}
	snapTG, extTG, ok := reg.Get("channel-telegram")
	if !ok || extTG != nil || snapTG.Version != "0.3.1" || !snapTG.External || snapTG.Transport != extsdk.TransportReverseWS {
		t.Fatalf("unexpected channel-telegram snapshot: ok=%v ext=%v snap=%+v", ok, extTG, snapTG)
	}

	// ListExternal excludes in_process modules.
	extOnly := reg.ListExternal()
	if len(extOnly) != 2 || extOnly[0].Slug != "channel-telegram" || extOnly[1].Slug != "omni-suite" {
		t.Fatalf("unexpected ListExternal() output: %+v", extOnly)
	}
	if sidecars := reg.ListByTier(extsdk.TierSidecar); len(sidecars) != 1 || sidecars[0].Slug != "channel-telegram" {
		t.Fatalf("unexpected ListByTier(sidecar): %+v", sidecars)
	}

	// Verify all 8 orthogonal slots via BySlot and dedicated accessors.
	if len(reg.BySlot(extsdk.SlotStorage)) != 1 || len(reg.Sources()) != 1 ||
		len(reg.BySlot(extsdk.SlotOperator)) != 1 || len(reg.Channels()) != 2 ||
		len(reg.BySlot(extsdk.SlotHarness)) != 1 || len(reg.Tools()) != 1 ||
		len(reg.Apps()) != 1 || len(reg.BySlot(extsdk.SlotUI)) != 1 {
		t.Fatal("expected all 8 orthogonal slots to return registered entries")
	}

	ch, ok := reg.ChannelByDriver("telegram")
	if !ok || ch.Slug != "channel-telegram" || ch.Transport != extsdk.TransportReverseWS {
		t.Fatalf("expected ChannelByDriver(telegram) to resolve channel-telegram, got ok=%v ch=%+v", ok, ch)
	}

	src, ok := reg.SourceByProvider("ext:git-kb")
	if !ok || src.Impl == nil {
		t.Fatalf("expected SourceByProvider to resolve ext:git-kb with SourceExtension impl")
	}

	// PanelsForURI & ActionsForURI routing
	panels, err := reg.PanelsForURI("fdb://eng/ext:git-kb/code/repo1@main:server/main.go#L12-L45")
	if err != nil || len(panels) != 1 || panels[0].Panel.ID != "code-viewer" {
		t.Fatalf("unexpected PanelsForURI result: %+v err=%v", panels, err)
	}
	actions, err := reg.ActionsForURI("fdb://eng/ext:git-kb/issue/PROJ-99")
	if err != nil || len(actions) != 1 || actions[0].Action.ID != "assign-ai" {
		t.Fatalf("unexpected ActionsForURI result: %+v err=%v", actions, err)
	}

	// SubscribersForEvent routing
	subs := reg.SubscribersForEvent(extsdk.EventApprovalCreated)
	if len(subs) != 2 || subs[0].Slug != "channel-telegram" || subs[1].Slug != "omni-suite" {
		t.Fatalf("expected channel-telegram + omni-suite subscribers, got %+v", subs)
	}

	// Health probing works for both HealthProbe and Go Extension.
	stTG, err := reg.CheckHealth(context.Background(), "channel-telegram")
	if err != nil || !stTG.Healthy || stTG.Message != "v0.3.1" {
		t.Fatalf("unexpected CheckHealth(channel-telegram): %+v err=%v", stTG, err)
	}
	allHealth := reg.CheckAllHealth(context.Background())
	if len(allHealth) != 3 || !allHealth["git-kb"].Healthy || !allHealth["channel-telegram"].Healthy {
		t.Fatalf("unexpected CheckAllHealth: %+v", allHealth)
	}
	if err := reg.SetHealth("omni-suite", extsdk.HealthStatus{Healthy: false, State: "degraded", Message: "upstream timeout"}); err != nil {
		t.Fatalf("SetHealth failed: %v", err)
	}
	if snap := reg.HealthSnapshot(); snap["omni-suite"].Healthy || snap["omni-suite"].State != "degraded" {
		t.Fatalf("expected degraded health snapshot, got %+v", snap["omni-suite"])
	}

	// Unregister clears indices.
	if err := reg.Unregister("git-kb"); err != nil {
		t.Fatalf("Unregister failed: %v", err)
	}
	if _, ok := reg.SourceByProvider("ext:git-kb"); ok {
		t.Fatal("expected ext:git-kb source provider to be removed after Unregister")
	}
	if err := reg.Unregister("git-kb"); !errors.Is(err, registry.ErrNotFound) {
		t.Fatalf("expected ErrNotFound on second Unregister, got %v", err)
	}
}

func TestRegistryConcurrency(t *testing.T) {
	reg := registry.New()
	var wg sync.WaitGroup

	for i := 0; i < 20; i++ {
		i := i
		wg.Add(1)
		go func() {
			defer wg.Done()
			slug := fmt.Sprintf("worker-%d", i)
			m := &extsdk.Manifest{
				SchemaVersion: extsdk.SchemaVersionV1,
				ID:            "fdbase." + slug,
				Slug:          slug,
				Version:       "1.0.0",
				Name:          map[string]string{"en": slug},
				License:       "MIT",
				Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierSidecar, Transport: extsdk.TransportReverseWS},
				Contributes: extsdk.Contributes{
					Sources: []extsdk.SourceContribution{{Provider: "ext:" + slug, Kinds: []string{"doc"}}},
				},
				Events: &extsdk.EventHooks{Subscribes: []string{"vfs.*"}},
			}
			_ = reg.UpsertManifest(m, func(_ context.Context) extsdk.HealthStatus {
				return extsdk.HealthStatus{Healthy: true, State: "ready"}
			})
			_ = reg.ListExternal()
			_ = reg.Sources()
			_ = reg.SubscribersForEvent(extsdk.EventVFSFileUpserted)
			_, _ = reg.CheckHealth(context.Background(), slug)
			_ = reg.Unregister(slug)
		}()
	}
	wg.Wait()
	if got := len(reg.List()); got != 0 {
		t.Fatalf("expected empty registry after concurrent register/unregister, got %d", got)
	}
}
