package registry_test

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/realchendahuang/fdbase/server/internal/ext/registry"
	"github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

type failingToolExt struct {
	m   *extsdk.Manifest
	err error
}

func (f *failingToolExt) Manifest() *extsdk.Manifest                         { return f.m }
func (f *failingToolExt) Init(context.Context, map[string]any) error         { return nil }
func (f *failingToolExt) Start(context.Context) error                        { return nil }
func (f *failingToolExt) Stop(context.Context) error                         { return nil }
func (f *failingToolExt) Health(context.Context) extsdk.HealthStatus         { return extsdk.HealthStatus{Healthy: true, State: "ready"} }
func (f *failingToolExt) Tools() []extsdk.ToolDefinition {
	return []extsdk.ToolDefinition{
		{Name: "ext.demo.run", Description: "run", RiskLevel: extsdk.RiskL1},
	}
}
func (f *failingToolExt) Invoke(_ context.Context, req extsdk.ToolCallRequest) (*extsdk.ToolCallResult, error) {
	if f.err != nil {
		return nil, f.err
	}
	return &extsdk.ToolCallResult{
		Content: "ok",
		Data:    map[string]any{"echo": req.Arguments["x"]},
	}, nil
}

func makeValidManifest(id, slug, provider string) *extsdk.Manifest {
	m := &extsdk.Manifest{
		SchemaVersion: extsdk.SchemaVersionV1,
		ID:            id,
		Slug:          slug,
		Version:       "1.0.0",
		Name:          map[string]string{"en": slug},
		License:       "Apache-2.0",
		Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierSidecar, Transport: extsdk.TransportReverseWS},
	}
	if provider != "" {
		m.Contributes.Sources = []extsdk.SourceContribution{{Provider: provider, Kinds: []string{"doc"}}}
	}
	return m
}

func TestRegistryEdgeCasesAndErrorPaths(t *testing.T) {
	reg := registry.New()

	if err := reg.Register(nil); err == nil || !strings.Contains(err.Error(), "nil extension") {
		t.Fatalf("expected nil extension error, got %v", err)
	}
	if err := reg.RegisterManifest(nil, nil); err == nil || !strings.Contains(err.Error(), "manifest is nil") {
		t.Fatalf("expected nil manifest error, got %v", err)
	}
	if err := reg.RegisterManifest(&extsdk.Manifest{Slug: "bad"}, nil); err == nil || !strings.Contains(err.Error(), "invalid manifest") {
		t.Fatalf("expected invalid manifest error, got %v", err)
	}

	// Register two manifests and verify UpsertManifest conflict detection & cleanup
	m1 := makeValidManifest("fdbase.alpha", "alpha", "ext:alpha")
	m2 := makeValidManifest("fdbase.beta", "beta", "ext:beta")
	if err := reg.RegisterManifest(m1, nil); err != nil {
		t.Fatalf("register alpha: %v", err)
	}
	if err := reg.RegisterManifest(m2, nil); err != nil {
		t.Fatalf("register beta: %v", err)
	}

	// Upsert alpha with beta's ID must fail with ErrDuplicateID
	if err := reg.UpsertManifest(makeValidManifest("fdbase.beta", "alpha", "ext:alpha"), nil); !errors.Is(err, registry.ErrDuplicateID) {
		t.Fatalf("expected ErrDuplicateID on cross-slug upsert, got %v", err)
	}
	// Upsert alpha with beta's source provider must fail with ErrDuplicateSourceProvider
	if err := reg.UpsertManifest(makeValidManifest("fdbase.alpha", "alpha", "ext:beta"), nil); !errors.Is(err, registry.ErrDuplicateSourceProvider) {
		t.Fatalf("expected ErrDuplicateSourceProvider on cross-slug upsert, got %v", err)
	}
	// Upsert alpha changing both ID and source provider must clean up old indices
	m1New := makeValidManifest("fdbase.alpha-v2", "alpha", "ext:alpha-v2")
	if err := reg.UpsertManifest(m1New, nil); err != nil {
		t.Fatalf("upsert alpha with new id/provider: %v", err)
	}
	if _, ok := reg.SourceByProvider("ext:alpha"); ok {
		t.Fatal("old source provider ext:alpha should have been cleaned up on upsert")
	}
	if src, ok := reg.SourceByProvider("ext:alpha-v2"); !ok || src.Slug != "alpha" {
		t.Fatalf("expected new source provider ext:alpha-v2, got (%+v, %v)", src, ok)
	}

	// Sorted List() check
	list := reg.List()
	if len(list) != 2 || list[0].Slug != "alpha" || list[1].Slug != "beta" {
		t.Fatalf("expected sorted [alpha beta], got %+v", list)
	}

	// Lookup miss & blank-key checks across all slot query methods
	if _, ok := reg.StorageByProvider("   "); ok {
		t.Fatal("expected blank StorageByProvider miss")
	}
	if _, ok := reg.StorageByProvider("nonexistent"); ok {
		t.Fatal("expected nonexistent StorageByProvider miss")
	}
	if _, ok := reg.OperatorByID("  "); ok {
		t.Fatal("expected blank OperatorByID miss")
	}
	if _, ok := reg.OperatorByID("nonexistent"); ok {
		t.Fatal("expected nonexistent OperatorByID miss")
	}
	if _, ok := reg.HarnessByEngine(" "); ok {
		t.Fatal("expected blank HarnessByEngine miss")
	}
	if _, ok := reg.HarnessByEngine("nonexistent"); ok {
		t.Fatal("expected nonexistent HarnessByEngine miss")
	}
	if _, ok := reg.ChannelByDriver(""); ok {
		t.Fatal("expected blank ChannelByDriver miss")
	}
	if _, ok := reg.ChannelByDriver("nonexistent"); ok {
		t.Fatal("expected nonexistent ChannelByDriver miss")
	}
	if _, err := reg.PanelsForURI("not-a-uri"); err == nil {
		t.Fatal("expected PanelsForURI invalid URI error")
	}
	if _, err := reg.ActionsForURI("not-a-uri"); err == nil {
		t.Fatal("expected ActionsForURI invalid URI error")
	}
	if subs := reg.SubscribersForEvent(""); subs != nil {
		t.Fatalf("expected nil SubscribersForEvent for empty event, got %v", subs)
	}

	// CheckHealth / SetHealth on unknown slug + zero CheckedAt auto-fill
	if _, err := reg.CheckHealth(context.Background(), "missing"); !errors.Is(err, registry.ErrNotFound) {
		t.Fatalf("expected ErrNotFound from CheckHealth, got %v", err)
	}
	if err := reg.SetHealth("missing", extsdk.HealthStatus{Healthy: false}); !errors.Is(err, registry.ErrNotFound) {
		t.Fatalf("expected ErrNotFound from SetHealth, got %v", err)
	}
	if err := reg.SetHealth("alpha", extsdk.HealthStatus{Healthy: false, State: "degraded"}); err != nil {
		t.Fatalf("SetHealth alpha failed: %v", err)
	}
	snap, _, ok := reg.Get("alpha")
	if !ok || snap.Health.CheckedAt.IsZero() || snap.Health.State != "degraded" {
		t.Fatalf("expected degraded health with populated CheckedAt, got %+v", snap.Health)
	}
}

func TestScopeBridgeManifestAndErrorPaths(t *testing.T) {
	ctx := context.Background()
	reg := registry.New()
	c := runtime.NewContainer()
	scope := c.RootScope().ForkPlugin("bridge-test", "bridge-test", extsdk.ScopeLevelHost, nil)

	// Nil scope rejections
	if err := reg.RegisterInScope(nil, nil); err == nil || !strings.Contains(err.Error(), "scope is nil") {
		t.Fatalf("expected nil scope error in RegisterInScope, got %v", err)
	}
	if err := reg.RegisterManifestInScope(nil, makeValidManifest("fdbase.m1", "m1", ""), nil); err == nil || !strings.Contains(err.Error(), "scope is nil") {
		t.Fatalf("expected nil scope error in RegisterManifestInScope, got %v", err)
	}
	if err := reg.UpsertManifestInScope(nil, makeValidManifest("fdbase.m1", "m1", ""), nil); err == nil || !strings.Contains(err.Error(), "scope is nil") {
		t.Fatalf("expected nil scope error in UpsertManifestInScope, got %v", err)
	}

	// RegisterInScope invalid ext error
	if err := reg.RegisterInScope(scope, nil); err == nil {
		t.Fatal("expected error registering nil ext in scope")
	}

	// RegisterManifestInScope invalid manifest error + valid lifecycle disposal
	if err := reg.RegisterManifestInScope(scope, &extsdk.Manifest{}, nil); err == nil {
		t.Fatal("expected invalid manifest error in RegisterManifestInScope")
	}
	if err := reg.UpsertManifestInScope(scope, &extsdk.Manifest{}, nil); err == nil {
		t.Fatal("expected invalid manifest error in UpsertManifestInScope")
	}

	mScope := c.RootScope().ForkPlugin("m1", "m1", extsdk.ScopeLevelHost, nil)
	if err := reg.RegisterManifestInScope(mScope, makeValidManifest("fdbase.m1", "m1", ""), nil); err != nil {
		t.Fatalf("RegisterManifestInScope failed: %v", err)
	}
	if _, _, ok := reg.Get("m1"); !ok {
		t.Fatal("expected m1 to be registered")
	}
	if err := mScope.Dispose(ctx); err != nil {
		t.Fatalf("dispose mScope: %v", err)
	}
	if _, _, ok := reg.Get("m1"); ok {
		t.Fatal("expected m1 unregistered after scope disposal")
	}

	// RegisterInScope tool data marshaling, invoke error propagation, and duplicate tool rejection
	extOK := &failingToolExt{
		m: &extsdk.Manifest{
			SchemaVersion: extsdk.SchemaVersionV1,
			ID:            "fdbase.tool-ok",
			Slug:          "tool-ok",
			Version:       "1.0.0",
			Name:          map[string]string{"en": "ToolOK"},
			License:       "MIT",
			Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierInProcess, Transport: extsdk.TransportBuiltin},
		},
	}
	tScope := c.RootScope().ForkPlugin("tool-ok", "tool-ok", extsdk.ScopeLevelHost, nil)
	if err := reg.RegisterInScope(tScope, extOK); err != nil {
		t.Fatalf("RegisterInScope tool-ok: %v", err)
	}
	res, err := c.Tools().Execute(ctx, extsdk.ToolInvocation{
		ToolName:  "ext.demo.run",
		Arguments: json.RawMessage(`{"x":"hello"}`),
		Principal: extsdk.Principal{UserID: "u1", Role: extsdk.RoleAdmin},
	})
	if err != nil || res.Content != "ok" || !strings.Contains(string(res.Data), `"hello"`) {
		t.Fatalf("unexpected tool result: res=%+v err=%v", res, err)
	}

	// Error from te.Invoke propagates through bridged tool handler
	extOK.err = errors.New("tool boom")
	if _, err := c.Tools().Execute(ctx, extsdk.ToolInvocation{
		ToolName:  "ext.demo.run",
		Principal: extsdk.Principal{UserID: "u1", Role: extsdk.RoleAdmin},
	}); err == nil || !strings.Contains(err.Error(), "tool boom") {
		t.Fatalf("expected tool boom error, got %v", err)
	}

	// Second extension declaring the same tool name triggers RegisterToolE failure
	extDup := &failingToolExt{
		m: &extsdk.Manifest{
			SchemaVersion: extsdk.SchemaVersionV1,
			ID:            "fdbase.tool-dup",
			Slug:          "tool-dup",
			Version:       "1.0.0",
			Name:          map[string]string{"en": "ToolDup"},
			License:       "MIT",
			Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierInProcess, Transport: extsdk.TransportBuiltin},
		},
	}
	dupScope := c.RootScope().ForkPlugin("tool-dup", "tool-dup", extsdk.ScopeLevelHost, nil)
	if err := reg.RegisterInScope(dupScope, extDup); err == nil {
		t.Fatal("expected duplicate tool registration error")
	}
	_ = dupScope.Dispose(ctx)
	_ = tScope.Dispose(ctx)
}
