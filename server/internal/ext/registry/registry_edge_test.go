package registry

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

type failingToolExt struct {
	m   *extsdk.ManifestV2
	err error
}

func (f *failingToolExt) Manifest() *extsdk.ManifestV2              { return f.m }
func (f *failingToolExt) Init(context.Context, map[string]any) error { return nil }
func (f *failingToolExt) Start(context.Context) error               { return nil }
func (f *failingToolExt) Stop(context.Context) error                { return nil }
func (f *failingToolExt) Health(context.Context) extsdk.HealthStatus {
	return extsdk.HealthStatus{Healthy: true, State: "ready"}
}
func (f *failingToolExt) Tools() []extsdk.ToolDefinition {
	return []extsdk.ToolDefinition{{Name: "fail_tool", Description: "fails", RiskLevel: extsdk.RiskL1}}
}
func (f *failingToolExt) Invoke(context.Context, extsdk.ToolCallRequest) (*extsdk.ToolCallResult, error) {
	if f.err != nil {
		return nil, f.err
	}
	return &extsdk.ToolCallResult{Content: "ok"}, nil
}

func makeValidManifest(id, slug string) *extsdk.ManifestV2 {
	return &extsdk.ManifestV2{
		SchemaVersion: extsdk.SchemaVersionV2,
		ID:            id,
		Slug:          slug,
		Version:       "1.0.0",
		Name:          map[string]string{"en": slug},
		License:       "Apache-2.0",
		Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierSidecar, Transport: extsdk.TransportReverseWS},
		Provides:      []string{"ext." + slug + ".tool"},
	}
}

func TestRegistryEdgeCasesErrorsAndEmptyLookups(t *testing.T) {
	ctx := context.Background()
	reg := New()

	// Empty registry lookups
	if got := reg.List(); len(got) != 0 {
		t.Fatalf("expected empty List, got %d", len(got))
	}
	if got := reg.ListExternal(); len(got) != 0 {
		t.Fatalf("expected empty ListExternal, got %d", len(got))
	}
	if got := reg.ByCapability("none"); len(got) != 0 {
		t.Fatalf("expected empty ByCapability, got %d", len(got))
	}
	if got := reg.SubscribersForEvent(""); got != nil {
		t.Fatalf("expected nil SubscribersForEvent(''), got %+v", got)
	}
	if _, err := reg.PanelsForURI("not-a-uri"); err == nil {
		t.Fatal("expected error for invalid URI in PanelsForURI")
	}
	if _, err := reg.ActionsForURI("not-a-uri"); err == nil {
		t.Fatal("expected error for invalid URI in ActionsForURI")
	}

	// Nil & invalid registration guards
	if err := reg.Register(nil); err == nil {
		t.Fatal("expected error registering nil extension")
	}
	if err := reg.RegisterManifest(nil, nil); err == nil {
		t.Fatal("expected error registering nil manifest")
	}
	if err := reg.RegisterManifest(&extsdk.ManifestV2{Slug: "bad"}, nil); err == nil || !strings.Contains(err.Error(), "invalid manifest") {
		t.Fatalf("expected invalid manifest error, got %v", err)
	}
	if err := reg.Unregister("missing"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound on Unregister, got %v", err)
	}
	if _, err := reg.CheckHealth(ctx, "missing"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound on CheckHealth, got %v", err)
	}
	if err := reg.SetHealth("missing", extsdk.HealthStatus{}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound on SetHealth, got %v", err)
	}

	// Scope bridge nil/error guards
	if err := reg.RegisterInScope(nil, nil); err == nil {
		t.Fatal("expected nil scope error")
	}
	if err := reg.RegisterManifestInScope(nil, makeValidManifest("a.b", "ab"), nil); err == nil {
		t.Fatal("expected nil scope error")
	}
	if err := reg.UpsertManifestInScope(nil, makeValidManifest("a.b", "ab"), nil); err == nil {
		t.Fatal("expected nil scope error")
	}

	container := runtime.NewContainer()
	defer func() { _ = container.Shutdown(ctx) }()
	scope := container.RootScope().Fork("edge", extsdk.ScopeLevelHost)

	if err := reg.RegisterManifestInScope(scope, &extsdk.ManifestV2{}, nil); err == nil {
		t.Fatal("expected invalid manifest error from RegisterManifestInScope")
	}
	if err := reg.UpsertManifestInScope(scope, &extsdk.ManifestV2{}, nil); err == nil {
		t.Fatal("expected invalid manifest error from UpsertManifestInScope")
	}

	failExt := &failingToolExt{
		m:   makeValidManifest("a.fail", "fail-ext"),
		err: errors.New("boom"),
	}
	if err := reg.RegisterInScope(scope, failExt); err != nil {
		t.Fatalf("RegisterInScope failExt: %v", err)
	}
	if _, err := container.Tools().Execute(ctx, extsdk.ToolInvocation{ToolName: "fail_tool"}); err == nil || !strings.Contains(err.Error(), "boom") {
		t.Fatalf("expected boom error from bridged tool, got %v", err)
	}
}
