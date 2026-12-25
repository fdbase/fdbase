package bootstrap

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	"github.com/fdbase/fdbase/server/internal/compose"
	"github.com/fdbase/fdbase/server/internal/config"
	"github.com/fdbase/fdbase/server/internal/core/approvals"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/ext/bridge"
	"github.com/fdbase/fdbase/server/internal/ext/registry"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/internal/modules/channels"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/internal/modules/devstudio"
	"github.com/fdbase/fdbase/server/internal/modules/kb"
	"github.com/fdbase/fdbase/server/internal/modules/refinery"
	"github.com/fdbase/fdbase/server/internal/modules/tables"
	"github.com/fdbase/fdbase/server/internal/modules/workflows"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	platformha "github.com/fdbase/fdbase/server/internal/platform/ha"
	platformjobs "github.com/fdbase/fdbase/server/internal/platform/jobs"
	platformwebhooks "github.com/fdbase/fdbase/server/internal/platform/webhooks"
	"github.com/fdbase/fdbase/server/internal/runtime/agent"
	"github.com/fdbase/fdbase/server/internal/storage"
	"github.com/fdbase/fdbase/server/internal/testkernel"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// TestCoreAuthUserRevoked_EventFanout_ActiveAndAbsent verifies that `core.auth.user_revoked`:
//  1. Fans out to active plugin subscribers inside their Cordis Scope.
//  2. Auto-unsubscribes cleanly when the plugin deactivates.
//  3. Works cleanly with zero error/panic when no subscribers exist (minimal / bare kernel).
func TestCoreAuthUserRevoked_EventFanout_ActiveAndAbsent(t *testing.T) {
	ctx := context.Background()

	// Part A: Bare kernel / minimal profile (no plugin subscribers).
	minContainer := extruntime.NewContainer()
	minBus := drivers.NewMemoryEventBus()
	t.Cleanup(func() { _ = minBus.Close() })
	var busSeen atomic.Int32
	_, _ = minBus.Subscribe(extsdk.EventCoreAuthUserRevoked, func(_ context.Context, ev drivers.Event) {
		if ev.Type == extsdk.EventCoreAuthUserRevoked {
			busSeen.Add(1)
		}
	})
	if err := PublishCoreUserRevoked(ctx, minContainer, minBus, "org-min", "user-absent", "user_disabled"); err != nil {
		t.Fatalf("PublishCoreUserRevoked without subscribers failed: %v", err)
	}
	if err := PublishCoreUserRevoked(ctx, nil, nil, "org-min", "   ", "blank"); err != nil {
		t.Fatalf("PublishCoreUserRevoked blank user failed: %v", err)
	}
	if busSeen.Load() != 1 {
		t.Fatalf("expected drivers.EventBus to receive 1 core.auth.user_revoked event, got %d", busSeen.Load())
	}

	// Part B: Active plugin subscribes to `core.auth.user_revoked` inside its Scope.
	c := extruntime.NewContainer()
	aliceCh := make(chan string, 4)
	reg := NewModuleRegistrar(BuiltinSlice{
		Slug: "ext-revoked-listener",
		Manifest: func() extsdk.ManifestV2 {
			return extsdk.ManifestV2{
				SchemaVersion: extsdk.SchemaVersionV2,
				ID:            "fdbase.ext-revoked-listener",
				Slug:          "ext-revoked-listener",
				Version:       "1.0.0",
				Name:          map[string]string{"en": "Revoked Listener"},
				License:       "Apache-2.0",
				Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierInProcess, Transport: extsdk.TransportBuiltin},
				Events:        &extsdk.EventHooks{Subscribes: []string{extsdk.EventCoreAuthUserRevoked}},
			}
		},
		EventSubscribers: []SliceEventSubscriber{
			{
				Pattern: extsdk.EventCoreAuthUserRevoked,
				Handler: func(_ context.Context, ev *extsdk.DomainEvent) error {
					p, err := extsdk.DecodeEventData[extsdk.AuthUserRevokedPayload](ev)
					if err == nil && p.UserID == "user-alice" {
						aliceCh <- p.Reason
					}
					return nil
				},
			},
		},
	})
	if err := reg.BootEnabled(ctx, &BuiltinBootstrapState{Container: c}, map[string]bool{"ext-revoked-listener": true}); err != nil {
		t.Fatalf("activate listener plugin: %v", err)
	}

	if err := PublishCoreUserRevoked(ctx, c, nil, "org-1", "user-alice", "user_disabled"); err != nil {
		t.Fatalf("PublishCoreUserRevoked(active): %v", err)
	}
	select {
	case reason := <-aliceCh:
		if reason != "user_disabled" {
			t.Fatalf("expected reason user_disabled, got %q", reason)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for alice auth_revoked event")
	}

	// Bystander user does not match alice filter.
	if err := PublishCoreUserRevoked(ctx, c, nil, "org-1", "user-bob", "user_disabled"); err != nil {
		t.Fatalf("PublishCoreUserRevoked(bob): %v", err)
	}
	select {
	case r := <-aliceCh:
		t.Fatalf("bystander bob should not trigger alice notification, got %q", r)
	case <-time.After(50 * time.Millisecond):
	}

	// Deactivate plugin -> subscriber must be atomically disposed.
	if err := c.DeactivatePlugin(ctx, "ext-revoked-listener"); err != nil {
		t.Fatalf("DeactivatePlugin: %v", err)
	}
	if err := PublishCoreUserRevoked(ctx, c, nil, "org-1", "user-alice", "after_deactivate"); err != nil {
		t.Fatalf("PublishCoreUserRevoked after deactivate: %v", err)
	}
	select {
	case r := <-aliceCh:
		t.Fatalf("expected no delivery after plugin deactivation, got %q", r)
	case <-time.After(50 * time.Millisecond):
	}
}

// TestActivateCoreCapabilities_BareKernelPurity verifies ActivateCoreCapabilities mounts ONLY
// the Layer 1/2 core MCP tools (including core headless runtime lister) and zero Layer 3 services/tools,
// while enabling kb/tables dynamically mounts and cleanly unmounts their Layer 3 MCP tools.
func TestActivateCoreCapabilities_BareKernelPurity(t *testing.T) {
	ctx := context.Background()
	c := extruntime.NewContainer()
	pgStore := storage.NewPostgresStore(nil)

	ActivateCoreCapabilities(&BuiltinBootstrapState{
		Store:     pgStore,
		Container: c,
	})

	coreTools := []string{"fdbase_list_spaces", "fdbase_read_resource", "fdbase_get_approval"}
	l3Tools := []string{"fdbase_search", "fdbase_list_tables", "fdbase_query_table", "fdbase_propose_table_upsert"}

	for _, name := range coreTools {
		if _, ok := c.Tools().Lookup(name); !ok {
			t.Errorf("bare kernel missing Layer 1 core MCP tool %q", name)
		}
	}
	for _, name := range l3Tools {
		if _, ok := c.Tools().Lookup(name); ok {
			t.Errorf("bare kernel leaked Layer 3 MCP tool %q", name)
		}
	}
	if _, ok := extruntime.LookupOne(c, CapKBSearch); ok {
		t.Errorf("bare kernel leaked CapKBSearch")
	}
	if _, ok := extruntime.LookupOne(c, CapTablesStore); ok {
		t.Errorf("bare kernel leaked CapTablesStore")
	}

	// Core Agent Execution Kernel in Layer 1/2 provides CapRunnerRegistry, CapAgentService, and fdbase_list_runtimes.
	c2 := extruntime.NewContainer()
	coreBag := NewServiceBag()
	SetService(coreBag, CapRunnerRegistry, agent.NewRunnerRegistry())
	SetService(coreBag, CapAgentService, agent.NewService(nil, nil, nil))
	ActivateCoreCapabilities(&BuiltinBootstrapState{
		Store:     pgStore,
		Container: c2,
		Services:  coreBag,
	})
	if _, ok := c2.Tools().Lookup("fdbase_list_runtimes"); !ok {
		t.Errorf("core agent kernel missing fdbase_list_runtimes MCP tool")
	}
	if _, ok := extruntime.LookupOne(c2, CapAgentService); !ok {
		t.Errorf("core agent kernel missing CapAgentService")
	}

	// Activate kb + tables -> all 4 L3 MCP tools appear in c.Tools().
	vfs, err := kb.NewVFSService(kb.VFSConfig{DataDir: t.TempDir()})
	if err != nil {
		t.Fatalf("kb.NewVFSService: %v", err)
	}
	t.Cleanup(func() { _ = vfs.Close() })
	bag := NewServiceBag()
	SetService(bag, CapKBVFS, vfs)
	SetService(bag, CapKBSearch, kb.NewSearchService(nil))
	SetService(bag, CapTablesStore, tables.NewStore(nil))

	if err := RegisterAndBootBuiltinModules(ctx, &BuiltinBootstrapState{
		Cfg:       config.Config{DataDir: t.TempDir()},
		Store:     pgStore,
		Container: c,
		Services:  bag,
	}, map[string]bool{
		kb.ModuleSlug:     true,
		tables.ModuleSlug: true,
	}); err != nil {
		t.Fatalf("RegisterAndBootBuiltinModules: %v", err)
	}

	for _, name := range l3Tools {
		if _, ok := c.Tools().Lookup(name); !ok {
			t.Errorf("expected Layer 3 MCP tool %q after activating kb/tables", name)
		}
	}

	// Deactivate tables -> its 3 MCP tools vanish while kb/core tools stay active.
	if err := c.DeactivatePlugin(ctx, tables.ModuleSlug); err != nil {
		t.Fatalf("DeactivatePlugin(tables): %v", err)
	}
	for _, name := range []string{"fdbase_list_tables", "fdbase_query_table", "fdbase_propose_table_upsert"} {
		if _, ok := c.Tools().Lookup(name); ok {
			t.Errorf("tables MCP tool %q leaked after DeactivatePlugin(tables)", name)
		}
	}
	if _, ok := c.Tools().Lookup("fdbase_search"); !ok {
		t.Errorf("kb MCP tool fdbase_search should remain active after deactivating tables")
	}
}

type dummySearchProvider struct{ name string }

func (d dummySearchProvider) SearchProviderName() string { return d.name }
func (d dummySearchProvider) Search(_ context.Context, _ extsdk.Principal, _ extsdk.SearchQuery) (*extsdk.SearchResponse, error) {
	return &extsdk.SearchResponse{}, nil
}

type dummyToolProvider struct{}

func (dummyToolProvider) Name() string { return "dummy-tp" }
func (dummyToolProvider) ListTools(_ context.Context, _ contracts.RunRequest) []contracts.ToolDef {
	return nil
}
func (dummyToolProvider) Handles(_ string) bool { return false }
func (dummyToolProvider) Execute(_ context.Context, _ contracts.ToolInvocation) (contracts.ToolResult, error) {
	return contracts.ToolResult{}, nil
}

// TestServiceBagAndModuleRegistrar_DeclarativeSliceHooks exercises ServiceBag type safety and
// ModuleRegistrar's declarative RouteRegistrar, ToolProvider, SearchProvider, DeleteHook, and EventSubscribers.
func TestServiceBagAndModuleRegistrar_DeclarativeSliceHooks(t *testing.T) {
	ctx := context.Background()

	// ServiceBag nil-safety and wrong-type handling.
	tokA := extruntime.NewToken[string]("test.bag.a", "v2")
	tokB := extruntime.NewToken[int]("test.bag.a", "v2")
	SetService((*ServiceBag)(nil), tokA, "ignored")
	if _, ok := GetService((*ServiceBag)(nil), tokA); ok {
		t.Fatalf("nil ServiceBag must return ok=false")
	}
	bag := NewServiceBag()
	SetService(bag, tokA, "hello")
	if v, ok := GetService(bag, tokA); !ok || v != "hello" {
		t.Fatalf("GetService(tokA) = %q, %v", v, ok)
	}
	if _, ok := GetService(bag, tokB); ok {
		t.Fatalf("mismatched type lookup should return ok=false")
	}

	// Declarative BuiltinSlice with all hook fields populated.
	c := extruntime.NewContainer()
	pgStore := storage.NewPostgresStore(nil)
	toolReg := compose.NewCompositeToolRegistry()
	var customEvSeen, reservedEvSeen atomic.Int32

	reg := NewModuleRegistrar()
	reg.Register(BuiltinSlice{
		Slug: "demo-slice",
		Manifest: func() extsdk.ManifestV2 {
			return extsdk.ManifestV2{
				SchemaVersion: extsdk.SchemaVersionV2,
				ID:            "fdbase.demo-slice",
				Slug:          "demo-slice",
				Version:       "1.0.0",
				Name:          map[string]string{"en": "Demo"},
				License:       "Apache-2.0",
				Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierInProcess, Transport: extsdk.TransportBuiltin},
				Events:        &extsdk.EventHooks{Subscribes: []string{"ext.demo.ping", extsdk.EventCoreAuthUserRevoked}},
			}
		},
		OpenAPIRegistrar: func() httpx.RouteRegistrar { return nil },
		RouteRegistrar:   func(_ *extruntime.Scope, _ *BuiltinBootstrapState) httpx.RouteRegistrar { return nil },
		ToolProvider:     func(_ *extruntime.Scope, _ *BuiltinBootstrapState) compose.ToolProvider { return dummyToolProvider{} },
		SearchProvider: func(_ *extruntime.Scope, _ *BuiltinBootstrapState) (extsdk.SearchProvider, []extruntime.SearchOption) {
			return dummySearchProvider{name: "demo"}, []extruntime.SearchOption{extruntime.WithSearchKinds("demo")}
		},
		DeleteHook: func(_ *extruntime.Scope, _ *BuiltinBootstrapState) (string, storage.SpaceInUseGuard, storage.SpaceDeleteHook) {
			return "demo",
				func(context.Context, string) (bool, error) { return false, nil },
				func(context.Context, string, string) error { return nil }
		},
		EventSubscribers: []SliceEventSubscriber{
			{Pattern: "ext.demo.ping", Handler: func(_ context.Context, _ *extsdk.DomainEvent) error { customEvSeen.Add(1); return nil }},
			{Pattern: extsdk.EventCoreAuthUserRevoked, Handler: func(_ context.Context, _ *extsdk.DomainEvent) error { reservedEvSeen.Add(1); return nil }},
		},
	})

	if len(reg.Slices()) != 1 {
		t.Fatalf("expected 1 slice, got %d", len(reg.Slices()))
	}
	if len(OpenAPIRouteRegistrars()) < 9 {
		t.Fatalf("expected >= 9 OpenAPIRouteRegistrars, got %d", len(OpenAPIRouteRegistrars()))
	}

	if err := reg.BootEnabled(ctx, &BuiltinBootstrapState{
		Store:        pgStore,
		Container:    c,
		ToolRegistry: toolReg,
	}, map[string]bool{"demo-slice": true}); err != nil {
		t.Fatalf("BootEnabled(demo-slice): %v", err)
	}

	if !c.Search().Has("demo") {
		t.Errorf("expected demo SearchProvider registered")
	}
	if len(pgStore.RegisteredSpaceInUseGuards()) != 1 || len(pgStore.RegisteredSpaceDeleteHooks()) != 1 {
		t.Errorf("expected demo space guard + delete hook registered")
	}
	ev, _ := extsdk.NewDomainEvent("e1", "ext.demo.ping", "test", "org1", "", "", map[string]any{"ok": true})
	_ = c.RootScope().PublishEvent(ctx, ev)
	_ = PublishCoreUserRevoked(ctx, c, nil, "org1", "u1", "test")
	if customEvSeen.Load() != 1 || reservedEvSeen.Load() != 1 {
		t.Errorf("expected custom=1 reserved=1, got custom=%d reserved=%d", customEvSeen.Load(), reservedEvSeen.Load())
	}

	// Shutdown disposes everything cleanly.
	_ = c.Shutdown(ctx)
	if len(pgStore.RegisteredSpaceInUseGuards()) != 0 || len(pgStore.RegisteredSpaceDeleteHooks()) != 0 {
		t.Errorf("expected hooks disposed on Shutdown")
	}

	// Failing slice propagates error cleanly.
	errReg := NewModuleRegistrar(BuiltinSlice{
		Slug: "fail-slice",
		Manifest: func() extsdk.ManifestV2 {
			return extsdk.ManifestV2{
				SchemaVersion: extsdk.SchemaVersionV2,
				ID:            "fdbase.fail-slice",
				Slug:          "fail-slice",
				Version:       "1.0.0",
				Name:          map[string]string{"en": "Fail"},
				License:       "Apache-2.0",
				Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierInProcess, Transport: extsdk.TransportBuiltin},
			}
		},
		Apply: func(context.Context, *extruntime.Scope, *BuiltinBootstrapState) error {
			return errors.New("boom")
		},
	})
	if err := errReg.BootEnabled(ctx, &BuiltinBootstrapState{Container: extruntime.NewContainer()}, map[string]bool{"fail-slice": true}); err == nil {
		t.Fatalf("expected BootEnabled error for failing slice")
	}
}

// TestBootDaemon_MinimalAndEnterprise_PG17 exercises the full BootDaemon & Daemon.Close lifecycle
// in both minimal and enterprise profiles on isolated PG17 databases, plus error rollback paths.
func TestBootDaemon_MinimalAndEnterprise_PG17(t *testing.T) {
	ctx := context.Background()

	// Error rollback paths (fast, no DB required).
	if _, err := BootDaemon(ctx, config.Config{DataDir: t.TempDir(), RuntimeDriver: "invalid-driver"}); err == nil {
		t.Fatalf("expected BootDaemon to reject invalid runtime driver")
	}
	if _, err := BootDaemon(ctx, config.Config{DataDir: t.TempDir(), PatchFile: filepath.Join(t.TempDir(), "missing.yaml")}); err == nil {
		t.Fatalf("expected BootDaemon to reject missing patch file")
	}
	if _, err := BootDaemon(ctx, config.Config{DataDir: t.TempDir(), Profile: config.ProfileMinimal}); err == nil {
		t.Fatalf("expected BootDaemon to reject empty DATABASE_URL")
	}

	// 1. Minimal profile live BootDaemon.
	t.Run("minimal", func(t *testing.T) {
		tk := testkernel.NewTestKernel(t)
		d, err := BootDaemon(ctx, config.Config{
			Port:               "0",
			DataDir:            tk.DataDir,
			DatabaseURL:        tk.DSN,
			Profile:            config.ProfileMinimal,
			OfflineMode:        true,
			UpdateCheckEnabled: false,
			PublicURL:          "http://127.0.0.1:18080",
		})
		if err != nil {
			t.Fatalf("BootDaemon(minimal): %v", err)
		}
		defer d.Close(ctx)

		rec := httptest.NewRecorder()
		d.Router().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/health", nil))
		if rec.Code != http.StatusOK {
			t.Fatalf("GET /api/v1/health: want 200, got %d", rec.Code)
		}
		if len(d.Container().ActivePlugins()) != 0 {
			t.Fatalf("minimal daemon expected 0 active L3 plugins, got %v", d.Container().ActivePlugins())
		}

		// Fire auth.revoked on minimal daemon (conversations absent) -> clean no-op.
		raw, _ := json.Marshal(auth.AuthRevokedPayload{OrgID: tk.Org.ID, UserID: tk.Owner.User.ID, Reason: "user_disabled"})
		_ = d.EventBus().Publish(ctx, drivers.Event{
			SpecVersion: drivers.CloudEventsSpecVersion,
			Type:        auth.EventTypeAuthRevoked,
			Source:      "test",
			OrgID:       tk.Org.ID,
			Time:        time.Now().UTC(),
			Data:        raw,
		})
	})

	// 2. Enterprise profile (legacy compatibility) live BootDaemon + end-to-end auth.revoked -> core.auth.user_revoked fanout.
	t.Run("enterprise", func(t *testing.T) {
		tk := testkernel.NewTestKernel(t)
		d, err := BootDaemon(ctx, config.Config{
			Port:               "0",
			DataDir:            tk.DataDir,
			DatabaseURL:        tk.DSN,
			Profile:            config.ProfileEnterprise,
			OfflineMode:        true,
			UpdateCheckEnabled: false,
			PublicURL:          "http://127.0.0.1:18081",
		})
		if err != nil {
			t.Fatalf("BootDaemon(enterprise): %v", err)
		}
		defer d.Close(ctx)

		rec := httptest.NewRecorder()
		d.Router().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/health", nil))
		if rec.Code != http.StatusOK {
			t.Fatalf("GET /api/v1/health: want 200, got %d", rec.Code)
		}
		if !d.Container().IsActive(workflows.ModuleSlug) || !d.Container().IsActive(kb.ModuleSlug) {
			t.Fatalf("expected enterprise retained plugins active, got %v", d.Container().ActivePlugins())
		}
		if _, ok := extruntime.LookupOne(d.Container(), CapAgentService); !ok {
			t.Fatalf("expected core CapAgentService active in enterprise daemon")
		}

		// Subscribe to Cordis core.auth.user_revoked and fire auth.EventTypeAuthRevoked -> must fan out!
		revCh := make(chan string, 2)
		disp, err := d.Container().RootScope().OnEventE(extsdk.EventCoreAuthUserRevoked, func(_ context.Context, ev *extsdk.DomainEvent) error {
			p, err := extsdk.DecodeEventData[extsdk.AuthUserRevokedPayload](ev)
			if err == nil {
				revCh <- p.UserID
			}
			return nil
		})
		if err != nil {
			t.Fatalf("OnEventE(core.auth.user_revoked): %v", err)
		}
		defer disp()

		raw, _ := json.Marshal(auth.AuthRevokedPayload{OrgID: tk.Org.ID, UserID: tk.Owner.User.ID, Reason: "user_disabled"})
		_ = d.EventBus().Publish(ctx, drivers.Event{
			SpecVersion: drivers.CloudEventsSpecVersion,
			Type:        auth.EventTypeAuthRevoked,
			Source:      "test",
			OrgID:       tk.Org.ID,
			Time:        time.Now().UTC(),
			Data:        raw,
		})
		select {
		case gotUID := <-revCh:
			if gotUID != tk.Owner.User.ID {
				t.Fatalf("expected user_id=%q via EventBus->core.auth.user_revoked, got %q", tk.Owner.User.ID, gotUID)
			}
		case <-time.After(2 * time.Second):
			t.Fatalf("timed out waiting for core.auth.user_revoked event on enterprise daemon")
		}

		// Exercise impact audit event handlers on EventBus.
		_ = d.EventBus().Publish(ctx, drivers.Event{
			SpecVersion: drivers.CloudEventsSpecVersion,
			Type:        extsdk.EventVFSFileUpserted,
			Source:      "test",
			OrgID:       tk.Org.ID,
			Time:        time.Now().UTC(),
			Data:        json.RawMessage(`{"file_id":"f1","rel_path":"docs/readme.md"}`),
		})
		_ = d.EventBus().Publish(ctx, drivers.Event{
			SpecVersion: drivers.CloudEventsSpecVersion,
			Type:        "ext.workflows.run.completed",
			Source:      "test",
			OrgID:       tk.Org.ID,
			Time:        time.Now().UTC(),
			Data:        json.RawMessage(`{"workflow_id":"w1","run_id":"r1"}`),
		})
		time.Sleep(50 * time.Millisecond)

		// Exercise idempotent double Close.
		d.Close(ctx)
		d.Close(ctx)
	})
}

// TestRegisterJobHandlers_AllQueues_PG17 exercises all 4 PG17 job queues (success & validation paths).
func TestRegisterJobHandlers_AllQueues_PG17(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()

	if err := platformjobs.EnsureSchema(ctx, tk.Pool); err != nil {
		t.Fatalf("jobs.EnsureSchema: %v", err)
	}
	if err := kb.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("kb.Migrate: %v", err)
	}
	if err := tables.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("tables.Migrate: %v", err)
	}
	if err := workflows.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("workflows.Migrate: %v", err)
	}

	sp, err := tk.Store.GetSpaceBySlug(ctx, tk.Org.ID, "org-all")
	if err != nil {
		t.Fatalf("GetSpaceBySlug: %v", err)
	}
	vfs, err := kb.NewVFSService(kb.VFSConfig{DataDir: tk.DataDir, Pool: tk.Pool, EventBus: tk.EventBus, BlobStore: tk.BlobStore})
	if err != nil {
		t.Fatalf("NewVFSService: %v", err)
	}
	t.Cleanup(func() { _ = vfs.Close() })
	kbRef, err := refinery.NewRefineryService(refinery.RefineryConfig{DataDir: tk.DataDir, VFS: vfs, EventBus: tk.EventBus})
	if err != nil {
		t.Fatalf("NewRefineryService: %v", err)
	}
	t.Cleanup(func() { _ = kbRef.Close() })

	tblStore := tables.NewStoreWithPools(tk.Pool, tk.Pool, tables.WithEventBus(tk.EventBus))
	wfMod := workflows.NewModule(tk.Pool, nil, tk.EventBus)
	if err := wfMod.Init(ctx, map[string]any{"skip_migrate": true}); err != nil {
		t.Fatalf("wfMod.Init: %v", err)
	}

	jobPool, err := platformjobs.NewWorkerPool(platformjobs.WorkerPoolConfig{
		Pool: tk.Pool, DirectPool: tk.Pool, WorkerID: "test-jobs-worker", Channel: platformjobs.NotifyChannel,
		Queues: map[string]platformjobs.QueueConfig{
			platformjobs.QueueHITLResume:    {MaxWorkers: 1},
			platformjobs.QueueRefinery:      {MaxWorkers: 1},
			platformjobs.QueueWorkflowAsync: {MaxWorkers: 1},
			platformjobs.QueueTableRecalc:   {MaxWorkers: 1},
		},
	})
	if err != nil {
		t.Fatalf("NewWorkerPool: %v", err)
	}
	RegisterJobHandlers(jobPool, tk.Approvals, kbRef, wfMod.Service(), tblStore, tk.EventBus)

	// Enqueue one valid job per queue and let the worker pool execute them.
	createdApp, err := tk.Approvals.Create(ctx, approvals.CreateInput{
		OrgID: tk.Org.ID, SpaceID: sp.ID, SpaceSlug: sp.Slug, Kind: approvals.KindToolL3,
		ContextSummary: json.RawMessage(`{"action":"job_test"}`), Payload: json.RawMessage(`{}`),
	})
	if err != nil {
		t.Fatalf("Approvals.Create: %v", err)
	}
	var hitlEventSeen atomic.Int32
	_, _ = tk.EventBus.Subscribe("approval.hitl.resumed", func(_ context.Context, _ drivers.Event) {
		hitlEventSeen.Add(1)
	})

	hitlPayload, _ := json.Marshal(map[string]any{"approval_id": createdApp.ID, "decision": "approved"})
	if _, err := jobPool.Enqueue(ctx, platformjobs.JobInput{Queue: platformjobs.QueueHITLResume, Kind: "hitl", Payload: hitlPayload}); err != nil {
		t.Fatalf("enqueue hitl_resume: %v", err)
	}
	polyPayload, _ := json.Marshal(map[string]any{
		"space_id": sp.ID, "source_provider": "test", "source_kind": "doc",
		"source_uri": "fdb://org-all/test/doc/1", "source_rev": "r1",
	})
	if _, err := jobPool.Enqueue(ctx, platformjobs.JobInput{Queue: platformjobs.QueueRefinery, Kind: "poly", Payload: polyPayload}); err != nil {
		t.Fatalf("enqueue refinery: %v", err)
	}

	tbl, err := tblStore.CreateTable(ctx, tables.CreateTableInput{
		OrgID: tk.Org.ID, SpaceID: sp.ID, Slug: "jobs_recalc_tbl", Name: "Jobs Recalc",
	})
	if err != nil {
		t.Fatalf("CreateTable: %v", err)
	}
	recalcPayload, _ := json.Marshal(map[string]any{"table_id": tbl.Table.ID})
	if _, err := jobPool.Enqueue(ctx, platformjobs.JobInput{Queue: platformjobs.QueueTableRecalc, Kind: "recalc", Payload: recalcPayload}); err != nil {
		t.Fatalf("enqueue table_recalc: %v", err)
	}

	// Bad payloads (exercise error branches).
	_, _ = jobPool.Enqueue(ctx, platformjobs.JobInput{Queue: platformjobs.QueueHITLResume, Kind: "bad", Payload: json.RawMessage(`{}`), MaxAttempts: 1})
	_, _ = jobPool.Enqueue(ctx, platformjobs.JobInput{Queue: platformjobs.QueueRefinery, Kind: "bad", Payload: json.RawMessage(`{}`), MaxAttempts: 1})
	_, _ = jobPool.Enqueue(ctx, platformjobs.JobInput{Queue: platformjobs.QueueWorkflowAsync, Kind: "bad", Payload: json.RawMessage(`{}`), MaxAttempts: 1})
	_, _ = jobPool.Enqueue(ctx, platformjobs.JobInput{Queue: platformjobs.QueueTableRecalc, Kind: "bad", Payload: json.RawMessage(`{}`), MaxAttempts: 1})

	runCtx, cancel := context.WithCancel(ctx)
	if err := jobPool.Start(runCtx); err != nil {
		t.Fatalf("jobPool.Start: %v", err)
	}
	deadline := time.Now().Add(4 * time.Second)
	for hitlEventSeen.Load() == 0 && time.Now().Before(deadline) {
		time.Sleep(25 * time.Millisecond)
	}
	cancel()
	stopCtx, stopCancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer stopCancel()
	_ = jobPool.Stop(stopCtx)

	if hitlEventSeen.Load() == 0 {
		t.Fatalf("expected hitl_resume job to publish approval.hitl.resumed event")
	}
}

// TestRouterAndDaemonHelpers_Coverage exercises BuildControlPlaneRouter HA callbacks,
// channel/devstudio/tables/meetings Cordis adapter tokens, and ReverseWS/ComputeNode helpers.
func TestRouterAndDaemonHelpers_Coverage(t *testing.T) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)
	if err := channels.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("channels.Migrate: %v", err)
	}
	if err := tables.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("tables.Migrate: %v", err)
	}
	if err := devstudio.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("devstudio.Migrate: %v", err)
	}

	// Exercise buildChannelReverseWSHub & buildComputeNodeHub helpers directly.
	reg := registry.New()
	wsHub := buildChannelReverseWSHub(config.Config{Port: "18080"}, reg)
	t.Cleanup(func() { _ = wsHub.Close() })
	nodeHub := buildComputeNodeHub(tk.Compute, "test-node-1")
	t.Cleanup(func() { _ = nodeHub.Close() })
	if resolveDaemonNodeID("  custom-node  ") != "custom-node" || resolveDaemonNodeID("") == "" {
		t.Fatalf("resolveDaemonNodeID unexpected result")
	}

	// Exercise adapter builders directly.
	chSvc := channels.NewService(channels.ServiceConfig{
		Store: channels.NewStore(tk.Pool, tk.Vault),
		Hub:   wsHub,
	})
	if items, err := buildChannelStatusProbe(chSvc)(ctx, tk.Org.ID); err != nil || len(items) != 0 {
		t.Fatalf("buildChannelStatusProbe: items=%v err=%v", items, err)
	}
	if items, err := buildExtChannelLister(chSvc)(ctx, tk.Org.ID); err != nil || len(items) != 0 {
		t.Fatalf("buildExtChannelLister: items=%v err=%v", items, err)
	}

	tblStore := tables.NewStoreWithPools(tk.Pool, tk.Pool, tables.WithEventBus(tk.EventBus))
	if items := buildStagedBatchLister(tblStore)(ctx, tk.Org.ID, map[string]string{}, 0); len(items) != 0 {
		t.Fatalf("buildStagedBatchLister: expected 0, got %d", len(items))
	}

	dsMod, err := devstudio.NewModule(devstudio.ServiceConfig{
		Pool: tk.Pool, DirectPool: tk.Pool, Vault: tk.Vault, EventBus: tk.EventBus,
	})
	if err != nil {
		t.Fatalf("devstudio.NewModule: %v", err)
	}
	if err := dsMod.Init(ctx, map[string]any{"skip_migrate": true}); err != nil {
		t.Fatalf("dsMod.Init: %v", err)
	}
	if snap, err := buildExtDevStudioLister(dsMod.Service())(ctx, tk.Org.ID); err != nil || snap.AppsCount != 0 {
		t.Fatalf("buildExtDevStudioLister: snap=%+v err=%v", snap, err)
	}

	// Exercise buildHACallbacks (OnAuthRevoked -> core.auth.user_revoked, OnNodeRevoked, OnRunRevoked, OnRunCancel, OnKillSwitch).
	c := extruntime.NewContainer()
	haRevCh := make(chan string, 4)
	dispHA, err := c.RootScope().OnEventE(extsdk.EventCoreAuthUserRevoked, func(_ context.Context, ev *extsdk.DomainEvent) error {
		p, err := extsdk.DecodeEventData[extsdk.AuthUserRevokedPayload](ev)
		if err == nil {
			haRevCh <- p.UserID
		}
		return nil
	})
	if err != nil {
		t.Fatalf("OnEventE: %v", err)
	}
	defer dispHA()

	authEvents := auth.NewEventHub()
	cbs := buildHACallbacks(ControlPlaneRuntime{
		AuthSvc:         tk.Auth,
		RunTokens:       tk.RunTokens,
		CordisContainer: c,
		ComputeNodeHub:  bridge.NewComputeNodeWSHub(),
	}, authEvents, tk.Compute)

	cbs.OnAuthRevoked(platformha.ControlSignal{OrgID: tk.Org.ID, UserID: "ha-user", Reason: "role_updated"})
	cbs.OnAuthRevoked(platformha.ControlSignal{OrgID: tk.Org.ID, UserID: "ha-user", Reason: "user_disabled"})
	select {
	case uid := <-haRevCh:
		if uid != "ha-user" {
			t.Fatalf("expected ha-user via HA callback, got %q", uid)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for HA OnAuthRevoked -> core.auth.user_revoked fanout")
	}
	cbs.OnNodeRevoked(platformha.ControlSignal{NodeSlug: "n1", Reason: "rotated"})
	cbs.OnRunRevoked(platformha.ControlSignal{RunID: "run-1"})
	cbs.OnRunCancel(platformha.ControlSignal{ConvID: "conv-none"})
	cbs.OnKillSwitch(platformha.ControlSignal{OrgID: tk.Org.ID})
	time.Sleep(100 * time.Millisecond)

	// Exercise invalid FDBASE_FITOUT_TRUSTED_PUBKEYS warning branch in buildExtensionsHandler.
	t.Setenv("FDBASE_FITOUT_TRUSTED_PUBKEYS", "not-valid-base64,")
	if h := buildExtensionsHandler(ControlPlaneRuntime{Pool: tk.Pool, CordisContainer: c}, nil, nil); h == nil {
		t.Fatalf("buildExtensionsHandler returned nil")
	}

	// Ensure unused os import stays clean via temp check.
	if _, err := os.Stat(tk.DataDir); err != nil || !strings.HasPrefix(tk.DataDir, "/") {
		t.Fatalf("unexpected DataDir: %q err=%v", tk.DataDir, err)
	}
}

func TestResolveWebhookService_SharedInjectionAndBlockedPortsFallback(t *testing.T) {
	shared := platformwebhooks.NewService(platformwebhooks.Config{
		AllowPrivateWebhooks: true,
		BlockedPorts:         []int{8080},
	})
	bag := NewServiceBag()
	SetService(bag, CapWebhookService, shared)

	got := resolveWebhookService(&BuiltinBootstrapState{
		Cfg:      config.Config{Port: "8080", GatewayAllowPrivateLAN: true},
		Services: bag,
	})
	if got != shared {
		t.Fatalf("expected resolveWebhookService to reuse injected shared WebhookSvc, got %p != %p", got, shared)
	}

	// Fallback path without injected ServiceBag entry MUST still block daemon's own listen port.
	fallback := resolveWebhookService(&BuiltinBootstrapState{
		Cfg: config.Config{Port: "18080", GatewayAllowPrivateLAN: true},
	})
	if fallback == nil {
		t.Fatal("expected non-nil fallback webhook service")
	}
	if _, err := fallback.ValidateURL("http://127.0.0.1:18080/api/v1/healthz"); err == nil {
		t.Fatal("expected fallback resolveWebhookService to block self listen port 18080 even with GatewayAllowPrivateLAN=true")
	}
	if got := fallback.Policy().BlockedPorts; len(got) != 1 || got[0] != 18080 {
		t.Fatalf("expected fallback BlockedPorts=[18080], got %v", got)
	}
}
