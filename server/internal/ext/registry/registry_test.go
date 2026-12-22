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

func makeAllOtherSlotsExt() *stubExt {
	return &stubExt{
		manifest: &extsdk.Manifest{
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
		},
		health: extsdk.HealthStatus{Healthy: true, State: "ready"},
	}
}

func TestRegistryRegisterSlotsQueryAndUnregister(t *testing.T) {
	reg := registry.New()

	gitKB := makeGitKBExt()
	omni := makeAllOtherSlotsExt()

	if err := reg.Register(gitKB); err != nil {
		t.Fatalf("Register git-kb failed: %v", err)
	}
	if err := reg.Register(omni); err != nil {
		t.Fatalf("Register omni-suite failed: %v", err)
	}

	// Duplicate slug rejected
	if err := reg.Register(makeGitKBExt()); !errors.Is(err, registry.ErrDuplicateSlug) {
		t.Fatalf("expected ErrDuplicateSlug, got %v", err)
	}

	// Duplicate ID with different slug rejected
	dupID := makeGitKBExt()
	dupID.manifest.Slug = "git-kb-copy"
	dupID.manifest.Contributes.Sources[0].Provider = "ext:git-kb-copy"
	if err := reg.Register(dupID); !errors.Is(err, registry.ErrDuplicateID) {
		t.Fatalf("expected ErrDuplicateID, got %v", err)
	}

	// Duplicate source provider rejected
	dupProv := makeGitKBExt()
	dupProv.manifest.ID = "fdbase.git-kb-2"
	dupProv.manifest.Slug = "git-kb-2"
	if err := reg.Register(dupProv); !errors.Is(err, registry.ErrDuplicateSourceProvider) {
		t.Fatalf("expected ErrDuplicateSourceProvider, got %v", err)
	}

	// List sorted deterministically
	list := reg.List()
	if len(list) != 2 || list[0].Slug != "git-kb" || list[1].Slug != "omni-suite" {
		t.Fatalf("unexpected List() output: %+v", list)
	}

	// Verify all 8 slots populated
	if len(reg.Storages()) != 1 || len(reg.Sources()) != 1 || len(reg.Operators()) != 1 ||
		len(reg.Channels()) != 1 || len(reg.Harnesses()) != 1 || len(reg.Tools()) != 1 ||
		len(reg.Apps()) != 1 || len(reg.BySlot(extsdk.SlotUI)) != 1 {
		t.Fatal("expected all 8 orthogonal slots to return registered entries")
	}

	src, ok := reg.SourceByProvider("ext:git-kb")
	if !ok || src.Impl == nil {
		t.Fatalf("expected SourceByProvider to resolve ext:git-kb with SourceExtension impl")
	}

	// PanelsForURI routing
	panels, err := reg.PanelsForURI("fdb://eng/ext:git-kb/code/repo1@main:server/main.go#L12-L45")
	if err != nil {
		t.Fatalf("PanelsForURI failed: %v", err)
	}
	if len(panels) != 1 || panels[0].Panel.ID != "code-viewer" {
		t.Fatalf("expected code-viewer panel match, got %+v", panels)
	}

	actions, err := reg.ActionsForURI("fdb://eng/ext:git-kb/issue/PROJ-99")
	if err != nil {
		t.Fatalf("ActionsForURI failed: %v", err)
	}
	if len(actions) != 1 || actions[0].Action.ID != "assign-ai" {
		t.Fatalf("expected assign-ai action match, got %+v", actions)
	}

	// SubscribersForEvent routing (exact + prefix wildcard + global *)
	subs := reg.SubscribersForEvent(extsdk.EventVFSFileUpserted)
	if len(subs) != 2 {
		t.Fatalf("expected 2 subscribers for vfs.file.upserted, got %+v", subs)
	}
	if subs[0].Slug != "git-kb" || subs[0].Handler == nil {
		t.Fatalf("expected git-kb EventHandler subscriber, got %+v", subs[0])
	}

	// Health tracking
	st, err := reg.CheckHealth(context.Background(), "git-kb")
	if err != nil || !st.Healthy || st.State != "ready" {
		t.Fatalf("unexpected CheckHealth result: %+v, err=%v", st, err)
	}
	if err := reg.SetHealth("git-kb", extsdk.HealthStatus{Healthy: false, State: "degraded", Message: "upstream timeout"}); err != nil {
		t.Fatalf("SetHealth failed: %v", err)
	}
	snap := reg.HealthSnapshot()
	if snap["git-kb"].Healthy || snap["git-kb"].State != "degraded" {
		t.Fatalf("expected degraded health snapshot, got %+v", snap["git-kb"])
	}

	// Unregister clears indices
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
			ext := &stubExt{
				manifest: &extsdk.Manifest{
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
				},
				health: extsdk.HealthStatus{Healthy: true, State: "ready"},
			}
			_ = reg.Register(ext)
			_ = reg.List()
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
