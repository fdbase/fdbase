package bootstrap

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/config"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	extruntime "github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	"github.com/realchendahuang/fdbase/server/internal/modules/conversations"
	platformjobs "github.com/realchendahuang/fdbase/server/internal/platform/jobs"
	"github.com/realchendahuang/fdbase/server/internal/testkernel"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

func makeWave2ASlice(slug string, provides, requires []string, onApply func(*extruntime.Scope) error) BuiltinSlice {
	return BuiltinSlice{
		Slug: slug,
		Manifest: func() extsdk.ManifestV2 {
			return extsdk.ManifestV2{
				SchemaVersion: extsdk.SchemaVersionV2,
				ID:            "fdbase.test." + slug,
				Slug:          slug,
				Version:       "1.0.0",
				Name:          map[string]string{"en": slug},
				License:       "Apache-2.0",
				Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierInProcess, Transport: extsdk.TransportBuiltin},
				Provides:      provides,
				Requires:      requires,
			}
		},
		Apply: func(_ context.Context, s *extruntime.Scope, _ *BuiltinBootstrapState) error {
			if onApply != nil {
				return onApply(s)
			}
			return nil
		},
	}
}

func TestModuleRegistrar_BootEnabled_UsesKahnDAGAndLIFOShutdown(t *testing.T) {
	ctx := context.Background()

	var mu sync.Mutex
	var bootOrder, disposeOrder []string
	recordBoot := func(slug string) {
		mu.Lock()
		bootOrder = append(bootOrder, slug)
		mu.Unlock()
	}
	recordDispose := func(slug string) {
		mu.Lock()
		disposeOrder = append(disposeOrder, slug)
		mu.Unlock()
	}

	// Register slices in REVERSE dependency order: C requires cap.b, B requires cap.a and provides cap.b, A provides cap.a.
	reg := NewModuleRegistrar(
		makeWave2ASlice("slice-c", nil, []string{"cap.b"}, func(s *extruntime.Scope) error {
			recordBoot("slice-c")
			s.Defer(func(context.Context) error { recordDispose("slice-c"); return nil })
			return nil
		}),
		makeWave2ASlice("slice-b", []string{"cap.b"}, []string{"cap.a"}, func(s *extruntime.Scope) error {
			recordBoot("slice-b")
			s.Defer(func(context.Context) error { recordDispose("slice-b"); return nil })
			return nil
		}),
		makeWave2ASlice("slice-a", []string{"cap.a"}, nil, func(s *extruntime.Scope) error {
			recordBoot("slice-a")
			s.Defer(func(context.Context) error { recordDispose("slice-a"); return nil })
			return nil
		}),
	)

	c := extruntime.NewContainer()
	st := &BuiltinBootstrapState{Container: c}
	if err := reg.BootEnabled(ctx, st, map[string]bool{"slice-a": true, "slice-b": true, "slice-c": true}); err != nil {
		t.Fatalf("BootEnabled Kahn DAG: %v", err)
	}
	wantBoot := []string{"slice-a", "slice-b", "slice-c"}
	if strings.Join(bootOrder, ",") != strings.Join(wantBoot, ",") {
		t.Fatalf("Kahn activation order mismatch: got %v, want %v", bootOrder, wantBoot)
	}

	if err := c.Shutdown(ctx); err != nil {
		t.Fatalf("Container.Shutdown: %v", err)
	}
	wantDispose := []string{"slice-c", "slice-b", "slice-a"}
	if strings.Join(disposeOrder, ",") != strings.Join(wantDispose, ",") {
		t.Fatalf("LIFO shutdown order mismatch: got %v, want %v", disposeOrder, wantDispose)
	}

	// Cyclic dependency must be rejected by Kahn topological sort.
	cycReg := NewModuleRegistrar(
		makeWave2ASlice("cyc-a", []string{"cap.cyc.a"}, []string{"cap.cyc.b"}, nil),
		makeWave2ASlice("cyc-b", []string{"cap.cyc.b"}, []string{"cap.cyc.a"}, nil),
	)
	cycErr := cycReg.BootEnabled(ctx, &BuiltinBootstrapState{Container: extruntime.NewContainer()}, map[string]bool{"cyc-a": true, "cyc-b": true})
	if !errors.Is(cycErr, extruntime.ErrCyclicDependency) {
		t.Fatalf("expected ErrCyclicDependency, got %v", cycErr)
	}

	// Failure in downstream slice rolls back previously activated upstream slices automatically.
	var rolledBack atomic.Bool
	rbReg := NewModuleRegistrar(
		makeWave2ASlice("rb-downstream", nil, []string{"cap.rb.up"}, func(*extruntime.Scope) error {
			return errors.New("downstream boom")
		}),
		makeWave2ASlice("rb-upstream", []string{"cap.rb.up"}, nil, func(s *extruntime.Scope) error {
			s.Defer(func(context.Context) error { rolledBack.Store(true); return nil })
			return nil
		}),
	)
	rbC := extruntime.NewContainer()
	if err := rbReg.BootEnabled(ctx, &BuiltinBootstrapState{Container: rbC}, map[string]bool{"rb-upstream": true, "rb-downstream": true}); err == nil {
		t.Fatal("expected BootEnabled error on downstream failure")
	}
	if !rolledBack.Load() || len(rbC.ActivePlugins()) != 0 {
		t.Fatalf("expected upstream rollback on downstream failure: rolledBack=%v active=%v", rolledBack.Load(), rbC.ActivePlugins())
	}
}

func TestBootDaemon_ProductionCordisKernelJobBackendAndUnifiedTools_PG17(t *testing.T) {
	ctx := context.Background()

	t.Run("minimal_profile_kernel_jobs_and_zero_phantom_l3_tools", func(t *testing.T) {
		tk := testkernel.NewTestKernel(t)
		d, err := BootDaemon(ctx, config.Config{
			Port: "0", DataDir: tk.DataDir, DatabaseURL: tk.DSN, Profile: config.ProfileMinimal,
			OfflineMode: true, UpdateCheckEnabled: false, PublicURL: "http://127.0.0.1:18090",
		})
		if err != nil {
			t.Fatalf("BootDaemon(minimal): %v", err)
		}
		defer d.Close(ctx)

		// 1. Production KernelFacade & JobBackend are wired into Cordis Container.
		kf := d.Container().RootScope().Kernel()
		if kf == nil {
			t.Fatal("expected BootDaemon Cordis RootScope().Kernel() != nil")
		}
		if !d.Container().Jobs().HasBackend() {
			t.Fatal("expected BootDaemon Cordis Jobs() wired to real WorkerPool JobBackend")
		}

		// Exercise production KernelFacade: ScopedDB, Secrets, SpaceRoot, Authorize, Audit, Approvals.
		sdb, err := kf.ScopedDB(ctx)
		if err != nil || sdb.SchemaName() != "public" {
			t.Fatalf("ScopedDB: sdb=%+v err=%v", sdb, err)
		}
		if err := kf.Secrets().SetSecret(ctx, "demo-api-key", "super-secret-value"); err != nil {
			t.Fatalf("SetSecret: %v", err)
		}
		if got, err := kf.Secrets().GetSecret(ctx, "demo-api-key"); err != nil || got != "super-secret-value" {
			t.Fatalf("GetSecret: got=%q err=%v", got, err)
		}
		if err := kf.Secrets().DeleteSecret(ctx, "demo-api-key"); err != nil {
			t.Fatalf("DeleteSecret: %v", err)
		}
		if _, err := kf.Secrets().GetSecret(ctx, "demo-api-key"); err == nil {
			t.Fatal("expected error after DeleteSecret")
		}
		if _, err := kf.SpaceRoot(ctx, "../escape"); err == nil {
			t.Fatal("expected SpaceRoot to reject path traversal")
		}
		if sfs, err := kf.SpaceRoot(ctx, "org-all"); err != nil || sfs == nil {
			t.Fatalf("SpaceRoot(org-all): sfs=%v err=%v", sfs, err)
		}
		if _, err := kf.Authorize(ctx, "org-all", "space:read"); !errors.Is(err, ErrKernelUnauthorized) {
			t.Fatalf("expected ErrKernelUnauthorized for anonymous ctx, got %v", err)
		}
		authCtx := auth.WithPrincipal(ctx, auth.Principal{User: tk.Owner.User, Org: tk.Org})
		if princ, err := kf.Authorize(authCtx, "org-all", "space:read"); err != nil || princ.UserID != tk.Owner.User.ID {
			t.Fatalf("Authorize(owner): princ=%+v err=%v", princ, err)
		}
		if err := kf.Audit().Record(authCtx, extsdk.AuditEntry{
			Action: "ext.test.ping", PluginSlug: "ext-test", ActorID: tk.Owner.User.ID, Outcome: "ok", OccurredAt: time.Now().UTC(),
		}); err != nil {
			t.Fatalf("Audit.Record: %v", err)
		}
		sp, err := tk.Store.GetSpaceBySlug(ctx, tk.Org.ID, "org-all")
		if err != nil {
			t.Fatalf("GetSpaceBySlug(org-all): %v", err)
		}
		apv, err := kf.Approvals().CreateApproval(authCtx, extsdk.ApprovalRequest{
			Kind: "ext-test:action", SpaceID: sp.ID, ActorID: tk.Owner.User.ID, Summary: "Wave 2A prod facade test", Payload: json.RawMessage(`{"ok":true}`),
		})
		if err != nil || apv == nil || apv.ApprovalID == "" {
			t.Fatalf("Approvals.CreateApproval: apv=%+v err=%v", apv, err)
		}
		if got, err := kf.Approvals().GetApproval(authCtx, apv.ApprovalID); err != nil || got.ApprovalID != apv.ApprovalID {
			t.Fatalf("Approvals.GetApproval: got=%+v err=%v", got, err)
		}

		// 2. Minimal profile must expose ZERO phantom kb/tables/conversations providers or tools.
		toolReg := d.ToolRegistry()
		if toolReg == nil {
			t.Fatal("expected non-nil Daemon.ToolRegistry()")
		}
		for _, disabled := range []string{"kb", "tables", "conversations"} {
			if toolReg.HasProvider(disabled) {
				t.Fatalf("minimal profile leaked phantom provider %q into CompositeToolRegistry", disabled)
			}
		}
		listed := toolReg.ListTools(ctx, conversations.RunRequest{})
		listedSet := map[string]int{}
		for _, td := range listed {
			listedSet[td.Name]++
		}
		for _, forbidden := range []string{
			"kb_search", "space_read_file",
			"table_list", "table_query", "table_aggregate", "table_propose_upsert",
			"conversations_list", "conversations_read_messages",
		} {
			if listedSet[forbidden] > 0 {
				t.Fatalf("minimal profile leaked disabled tool %q in CompositeToolRegistry.ListTools", forbidden)
			}
			if _, ok := d.Container().Tools().Lookup(forbidden); ok {
				t.Fatalf("minimal profile leaked disabled tool %q in Cordis Container.Tools()", forbidden)
			}
		}
		// Calling disabled kb_search / table_list must return unknown tool (not phantom provider error).
		if r, _ := toolReg.ExecuteTool(ctx, conversations.ToolInvocation{ToolName: "kb_search"}); !r.IsError || !strings.Contains(r.Content, "unknown tool") {
			t.Fatalf("expected unknown tool for kb_search in minimal profile, got %+v", r)
		}
		if r, _ := toolReg.ExecuteTool(ctx, conversations.ToolInvocation{ToolName: "table_list"}); !r.IsError || !strings.Contains(r.Content, "unknown tool") {
			t.Fatalf("expected unknown tool for table_list in minimal profile, got %+v", r)
		}

		// 3. Dynamically registered Cordis plugin tool resolves cleanly via unified CompositeToolRegistry without duplication.
		plugScope := d.Container().RootScope().ForkPlugin("plugin:ext-wave2a", "ext-wave2a", extsdk.ScopeLevelHost, nil)
		plugScope.RegisterTool(extsdk.ToolSpec{
			Name:        "wave2a_custom_tool",
			Description: "Dynamic Cordis plugin tool",
			RiskLevel:   extsdk.RiskL0,
		}, func(_ context.Context, _ extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
			return &extsdk.ToolResult{Content: "wave2a-ok"}, nil
		})
		res, err := toolReg.ExecuteTool(ctx, conversations.ToolInvocation{ToolName: "wave2a_custom_tool"})
		if err != nil || res.IsError || res.Content != "wave2a-ok" {
			t.Fatalf("expected Cordis plugin tool execution via CompositeToolRegistry, got res=%+v err=%v", res, err)
		}
		if err := plugScope.Dispose(ctx); err != nil {
			t.Fatalf("plugScope.Dispose: %v", err)
		}
		if r, _ := toolReg.ExecuteTool(ctx, conversations.ToolInvocation{ToolName: "wave2a_custom_tool"}); !r.IsError || !strings.Contains(r.Content, "unknown tool") {
			t.Fatalf("expected wave2a_custom_tool gone after Dispose, got %+v", r)
		}
	})

	t.Run("enterprise_profile_exposes_enabled_and_cordis_tools_without_duplication", func(t *testing.T) {
		tk := testkernel.NewTestKernel(t)
		d, err := BootDaemon(ctx, config.Config{
			Port: "0", DataDir: tk.DataDir, DatabaseURL: tk.DSN, Profile: config.ProfileEnterprise,
			OfflineMode: true, UpdateCheckEnabled: false, PublicURL: "http://127.0.0.1:18091",
		})
		if err != nil {
			t.Fatalf("BootDaemon(enterprise): %v", err)
		}
		defer d.Close(ctx)

		if d.Container().RootScope().Kernel() == nil || !d.Container().Jobs().HasBackend() {
			t.Fatal("enterprise daemon missing KernelFacade or JobBackend")
		}

		plugScope := d.Container().RootScope().ForkPlugin("plugin:ext-ent", "ext-ent", extsdk.ScopeLevelHost, nil)
		plugScope.RegisterTool(extsdk.ToolSpec{
			Name:        "ent_cordis_tool",
			Description: "Enterprise Cordis tool",
			RiskLevel:   extsdk.RiskL0,
		}, func(_ context.Context, _ extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
			return &extsdk.ToolResult{Content: "ent-cordis-ok"}, nil
		})
		defer func() { _ = plugScope.Dispose(ctx) }()

		toolReg := d.ToolRegistry()
		for _, wantProv := range []string{"kb", "tables", "conversations", "approvals", "resource_resolve", "workflows", "projects", "git", "meetings", "collab", "devstudio_mcp"} {
			if !toolReg.HasProvider(wantProv) {
				t.Fatalf("enterprise profile missing expected ToolProvider %q (have %v)", wantProv, toolReg.ProviderNames())
			}
		}

		defs := toolReg.ListTools(ctx, conversations.RunRequest{})
		counts := map[string]int{}
		for _, td := range defs {
			counts[td.Name]++
			if counts[td.Name] > 1 {
				t.Fatalf("duplicate tool %q in enterprise CompositeToolRegistry.ListTools", td.Name)
			}
		}
		for _, wantTool := range []string{"kb_search", "space_read_file", "table_list", "table_query", "conversations_list", "approval_request", "resource_resolve", "ent_cordis_tool"} {
			if counts[wantTool] != 1 {
				t.Fatalf("enterprise profile expected tool %q once, got count=%d", wantTool, counts[wantTool])
			}
		}
		if res, err := toolReg.ExecuteTool(ctx, conversations.ToolInvocation{ToolName: "ent_cordis_tool"}); err != nil || res.IsError || res.Content != "ent-cordis-ok" {
			t.Fatalf("enterprise Cordis tool dispatch failed: res=%+v err=%v", res, err)
		}
	})

	t.Run("worker_pool_job_backend_executes_and_unregisters_plugin_jobs_pg17", func(t *testing.T) {
		tk := testkernel.NewTestKernel(t)
		if err := platformjobs.EnsureSchema(ctx, tk.Pool); err != nil {
			t.Fatalf("jobs.EnsureSchema: %v", err)
		}
		jobPool, err := platformjobs.NewWorkerPool(platformjobs.WorkerPoolConfig{
			Pool: tk.Pool, DirectPool: tk.Pool, WorkerID: "wave2a-job-test", Channel: "fdbase_jobs_w2a",
			PollInterval: 50 * time.Millisecond,
		})
		if err != nil {
			t.Fatalf("NewWorkerPool: %v", err)
		}
		backend := newWorkerPoolJobBackend(jobPool)
		c := extruntime.NewContainer(extruntime.WithJobBackend(backend))
		defer func() { _ = c.Shutdown(ctx) }()

		gotPayload := make(chan string, 1)
		plugScope := c.RootScope().ForkPlugin("plugin:ext-worker", "ext-worker", extsdk.ScopeLevelHost, nil)
		_, queue, err := plugScope.RegisterJobE("tasks", "sync_item", func(_ context.Context, msg extsdk.JobMessage) error {
			gotPayload <- string(msg.Payload)
			return nil
		})
		if err != nil {
			t.Fatalf("RegisterJobE: %v", err)
		}
		if queue != "ext.ext-worker.tasks" {
			t.Fatalf("expected namespaced queue ext.ext-worker.tasks, got %q", queue)
		}

		runCtx, cancel := context.WithCancel(ctx)
		if err := jobPool.Start(runCtx); err != nil {
			t.Fatalf("jobPool.Start: %v", err)
		}
		defer func() {
			cancel()
			stopCtx, stopCancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer stopCancel()
			_ = jobPool.Stop(stopCtx)
		}()

		if _, err := jobPool.Enqueue(ctx, platformjobs.JobInput{
			Queue: queue, Kind: "sync_item", Payload: json.RawMessage(`{"item":"w2a"}`),
		}); err != nil {
			t.Fatalf("Enqueue plugin job: %v", err)
		}

		select {
		case got := <-gotPayload:
			var parsed struct {
				Item string `json:"item"`
			}
			if err := json.Unmarshal([]byte(got), &parsed); err != nil || parsed.Item != "w2a" {
				t.Fatalf("unexpected plugin job payload: %q (err=%v)", got, err)
			}
		case <-time.After(4 * time.Second):
			t.Fatal("timed out waiting for Cordis plugin job execution via WorkerPool")
		}

		// Dispose plugin Scope -> UnregisterHandler removes handler cleanly.
		if err := plugScope.Dispose(ctx); err != nil {
			t.Fatalf("plugScope.Dispose: %v", err)
		}
		if qs := c.Jobs().ListQueues(); len(qs) != 0 {
			t.Fatalf("expected 0 active job queues after Dispose, got %v", qs)
		}
		if err := c.Jobs().Dispatch(ctx, extsdk.JobMessage{Queue: queue, Kind: "sync_item"}); !errors.Is(err, extruntime.ErrJobHandlerNotFound) {
			t.Fatalf("expected ErrJobHandlerNotFound after Dispose, got %v", err)
		}
	})
}
