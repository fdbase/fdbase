package bootstrap

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/compose/aiwiring"
	"github.com/realchendahuang/fdbase/server/internal/config"
	"github.com/realchendahuang/fdbase/server/internal/core/approvals"
	"github.com/realchendahuang/fdbase/server/internal/ext/registry"
	extruntime "github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	"github.com/realchendahuang/fdbase/server/internal/modules/channels"
	"github.com/realchendahuang/fdbase/server/internal/modules/conversations"
	"github.com/realchendahuang/fdbase/server/internal/modules/devstudio"
	"github.com/realchendahuang/fdbase/server/internal/modules/kb"
	"github.com/realchendahuang/fdbase/server/internal/modules/ragpgvector"
	"github.com/realchendahuang/fdbase/server/internal/modules/refinery"
	"github.com/realchendahuang/fdbase/server/internal/modules/tables"
	platformdb "github.com/realchendahuang/fdbase/server/internal/platform/db"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	platformjobs "github.com/realchendahuang/fdbase/server/internal/platform/jobs"
	platformmem "github.com/realchendahuang/fdbase/server/internal/platform/memory"
	"github.com/realchendahuang/fdbase/server/internal/testkernel"
)

func TestProfiles_InvalidAndMissingPatchFiles(t *testing.T) {
	tmpDir := t.TempDir()
	badYAML := filepath.Join(tmpDir, "bad.yaml")
	if err := os.WriteFile(badYAML, []byte("profile: [unclosed\n"), 0o600); err != nil {
		t.Fatalf("write bad.yaml: %v", err)
	}
	overrideProfile := filepath.Join(tmpDir, "override.yaml")
	if err := os.WriteFile(overrideProfile, []byte("profile: minimal\n"), 0o600); err != nil {
		t.Fatalf("write override.yaml: %v", err)
	}
	missing := filepath.Join(tmpDir, "does-not-exist.yaml")

	if _, err := ResolveEnabledBuiltinModules(config.Config{Profile: "enterprise", PatchFile: badYAML}); err == nil {
		t.Fatalf("expected error on invalid YAML in ResolveEnabledBuiltinModules")
	}
	if _, err := ResolveRAGPluginEnabled(config.Config{Profile: "enterprise", PatchFile: missing}, true); err == nil {
		t.Fatalf("expected error on missing patch file in ResolveRAGPluginEnabled")
	}
	if _, err := ResolveRAGPluginEnabled(config.Config{Profile: "enterprise", PatchFile: badYAML}, true); err == nil {
		t.Fatalf("expected error on invalid YAML in ResolveRAGPluginEnabled")
	}
	if on, err := ResolveRAGPluginEnabled(config.Config{Profile: "enterprise", PatchFile: overrideProfile}, true); err != nil || on {
		t.Fatalf("override profile minimal in RAG: want false, got %v err=%v", on, err)
	}
	if _, err := ResolveRefineryPluginEnabled(config.Config{Profile: "enterprise", PatchFile: missing}, map[string]bool{kb.ModuleSlug: true}); err == nil {
		t.Fatalf("expected error on missing patch file in ResolveRefineryPluginEnabled")
	}
	if _, err := ResolveRefineryPluginEnabled(config.Config{Profile: "enterprise", PatchFile: badYAML}, map[string]bool{kb.ModuleSlug: true}); err == nil {
		t.Fatalf("expected error on invalid YAML in ResolveRefineryPluginEnabled")
	}
	if on, err := ResolveRefineryPluginEnabled(config.Config{Profile: "enterprise", PatchFile: overrideProfile}, map[string]bool{kb.ModuleSlug: true}); err != nil || on {
		t.Fatalf("override profile minimal in Refinery: want false, got %v err=%v", on, err)
	}
}

func TestNewCordisWireHubAndPluginStatusHandler(t *testing.T) {
	if hub := NewCordisWireHub(nil, nil); hub == nil {
		t.Fatalf("expected non-nil hub when container is nil")
	}
	container := extruntime.NewContainer()
	reg := registry.New()
	hub := NewCordisWireHub(container, reg)
	if hub == nil {
		t.Fatalf("expected non-nil hub bound to container")
	}

	rr := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/ext/routes/ext-vfs", nil)
	PluginStatusHandler("ext-vfs").ServeHTTP(rr, req)
	if rr.Code != http.StatusOK || !strings.Contains(rr.Body.String(), `"status":"active"`) {
		t.Fatalf("PluginStatusHandler unexpected response: %d %s", rr.Code, rr.Body.String())
	}
}

func TestInitRuntimeDriver_AllModes(t *testing.T) {
	dataDir := t.TempDir()
	cases := []struct {
		name      string
		cfg       config.Config
		wantLabel string
		wantErr   bool
	}{
		{"default_process", config.Config{DataDir: dataDir}, "process", false},
		{"explicit_process", config.Config{DataDir: dataDir, RuntimeDriver: "process"}, "process", false},
		{"supervisor_missing_sock", config.Config{DataDir: dataDir, RuntimeDriver: "supervisor"}, "", true},
		{"supervisor_with_sock", config.Config{DataDir: dataDir, RuntimeDriver: "supervisor", AgentSupervisorSocket: "/tmp/fdb-sup.sock"}, "process", false},
		{"docker", config.Config{DataDir: dataDir, RuntimeDriver: "docker", RunnerImage: "alpine:3.20"}, "docker", false},
		{"container_default", config.Config{DataDir: dataDir, RuntimeDriver: "container", RunnerImage: "alpine:3.20"}, "docker", false},
		{"podman", config.Config{DataDir: dataDir, RuntimeDriver: "podman", RunnerBinary: "docker", RunnerImage: "alpine:3.20"}, "podman", false},
		{"runsc", config.Config{DataDir: dataDir, RuntimeDriver: "runsc", RunnerImage: "alpine:3.20"}, "runsc", false},
		{"unsupported", config.Config{DataDir: dataDir, RuntimeDriver: "wasm-invalid"}, "", true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			drv, label, err := InitRuntimeDriver(tc.cfg)
			if tc.wantErr {
				if err == nil {
					t.Fatalf("expected error for %+v", tc.cfg)
				}
				return
			}
			if err != nil || drv == nil || label != tc.wantLabel {
				t.Fatalf("InitRuntimeDriver(%s): drv=%v label=%q err=%v (want label=%q)", tc.name, drv, label, err, tc.wantLabel)
			}
		})
	}
}

func TestInitStoreMigrateAndCLIsPG17(t *testing.T) {
	ctx := context.Background()

	// Empty URL errors.
	if _, _, _, err := InitStore(ctx, config.Config{}); err == nil {
		t.Fatalf("InitStore with empty URL must fail")
	}
	if _, err := OpenDirectDBForCLI(ctx, config.Config{}); err == nil {
		t.Fatalf("OpenDirectDBForCLI with empty URLs must fail")
	}
	if err := RunAllMigrationsLocked(ctx, nil, nil); err == nil {
		t.Fatalf("RunAllMigrationsLocked with nil pool must fail")
	}

	var outBuf, errBuf bytes.Buffer
	if code := RunMigrateCheckCLI(ctx, config.Config{}, &outBuf, &errBuf); code != 1 {
		t.Fatalf("RunMigrateCheckCLI empty URL: want 1, got %d", code)
	}
	if code := RunMigrateOnlyCLI(ctx, config.Config{}, &outBuf, &errBuf); code != 1 {
		t.Fatalf("RunMigrateOnlyCLI empty URL: want 1, got %d", code)
	}

	tk := testkernel.NewTestKernel(t)

	// InitStore + StartPartitionMaintainer on live temp PG17 DB.
	st, dbMgr, cleanup, err := InitStore(ctx, config.Config{DatabaseURL: tk.DSN})
	if err != nil || st == nil || dbMgr == nil {
		t.Fatalf("InitStore live PG17 failed: err=%v", err)
	}
	t.Cleanup(cleanup)

	maintCtx, maintCancel := context.WithCancel(ctx)
	maintDone := make(chan struct{})
	go func() {
		defer close(maintDone)
		StartPartitionMaintainer(maintCtx, dbMgr)
	}()
	maintCancel()
	select {
	case <-maintDone:
	case <-time.After(2 * time.Second):
		t.Fatalf("StartPartitionMaintainer did not exit on cancel")
	}

	// OpenDirectDBForCLI with direct-only URL fallback.
	cliMgr, err := OpenDirectDBForCLI(ctx, config.Config{DatabaseDirectURL: tk.DSN})
	if err != nil {
		t.Fatalf("OpenDirectDBForCLI direct-only failed: %v", err)
	}
	cliMgr.Close()

	// RunMigrateOnlyCLI + RunMigrateCheckCLI on minimal profile.
	outBuf.Reset()
	errBuf.Reset()
	if code := RunMigrateOnlyCLI(ctx, config.Config{DatabaseURL: tk.DSN, Profile: "minimal"}, &outBuf, &errBuf); code != 0 {
		t.Fatalf("RunMigrateOnlyCLI minimal failed: code=%d stderr=%s", code, errBuf.String())
	}
	if !strings.Contains(outBuf.String(), `"ok": true`) {
		t.Fatalf("RunMigrateOnlyCLI unexpected stdout: %s", outBuf.String())
	}

	outBuf.Reset()
	errBuf.Reset()
	if code := RunMigrateCheckCLI(ctx, config.Config{DatabaseURL: tk.DSN, Profile: "minimal"}, &outBuf, &errBuf); code != 0 {
		t.Fatalf("RunMigrateCheckCLI minimal failed: code=%d stdout=%s stderr=%s", code, outBuf.String(), errBuf.String())
	}
}

func TestRuntimeHelpersAndBootstrapWiringPG17(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()

	if err := kb.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("kb.Migrate: %v", err)
	}
	if err := tables.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("tables.Migrate: %v", err)
	}
	if err := conversations.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("conversations.Migrate: %v", err)
	}
	if err := platformjobs.EnsureSchema(ctx, tk.Pool); err != nil {
		t.Fatalf("jobs.EnsureSchema: %v", err)
	}

	sp, err := tk.Store.GetSpaceBySlug(ctx, tk.Org.ID, "org-all")
	if err != nil {
		t.Fatalf("GetSpaceBySlug: %v", err)
	}

	// 1. BuildPiRPCRunner + RegisterServerACPRunners.
	drv := drivers.NewProcessRuntime(0, 0)
	piRunner, err := BuildPiRPCRunner(config.Config{DataDir: tk.DataDir}, drv, tk.GatewayStore, tk.RunTokens)
	if err != nil || piRunner == nil {
		t.Fatalf("BuildPiRPCRunner: runner=%v err=%v", piRunner, err)
	}
	RegisterServerACPRunners(nil, config.Config{DataDir: tk.DataDir}, drv, nil)
	runnerReg := conversations.NewRunnerRegistry()
	RegisterServerACPRunners(runnerReg, config.Config{DataDir: tk.DataDir}, drv, nil)

	// 2. RegisterJobHandlers on a live WorkerPool (plus nil guard).
	RegisterJobHandlers(nil, nil, nil, nil, nil, nil)
	jobPool, err := platformjobs.NewWorkerPool(platformjobs.WorkerPoolConfig{
		Pool:       tk.Pool,
		DirectPool: tk.Pool,
		WorkerID:   "test-bootstrap-worker",
		Channel:    platformjobs.NotifyChannel,
	})
	if err != nil {
		t.Fatalf("NewWorkerPool: %v", err)
	}
	tblStore := tables.NewStoreWithPools(tk.Pool, tk.Pool, tables.WithEventBus(tk.EventBus))
	RegisterJobHandlers(jobPool, tk.Approvals, nil, nil, tblStore, tk.EventBus)

	// 3. ChannelApprovalAdapter: nil approvals error, short prefix match, not found.
	nilAdapter := &ChannelApprovalAdapter{}
	if _, err := nilAdapter.DecideByShortID(ctx, "abc", tk.Owner.User.ID, approvals.StatusApproved, "ok"); err == nil {
		t.Fatalf("expected error with nil Approvals")
	}
	createdApp, err := tk.Approvals.Create(ctx, approvals.CreateInput{
		OrgID:          tk.Org.ID,
		SpaceID:        sp.ID,
		SpaceSlug:      sp.Slug,
		Kind:           approvals.KindToolL3,
		ContextSummary: json.RawMessage(`{"action":"channel_test"}`),
		Payload:        json.RawMessage(`{}`),
	})
	if err != nil {
		t.Fatalf("Approvals.Create: %v", err)
	}
	appAdapter := &ChannelApprovalAdapter{Approvals: tk.Approvals, PublicURL: "https://example.invalid"}
	shortPrefix := strings.ReplaceAll(createdApp.ID, "-", "")[:8]
	decRes, err := appAdapter.DecideByShortID(ctx, shortPrefix, tk.Owner.User.ID, approvals.StatusApproved, "lgtm")
	if err != nil || decRes.ApprovalID != createdApp.ID || decRes.Status != approvals.StatusApproved {
		t.Fatalf("DecideByShortID prefix match failed: res=%+v err=%v", decRes, err)
	}
	if _, err := appAdapter.DecideByShortID(ctx, "ffffffff", tk.Owner.User.ID, approvals.StatusApproved, ""); err == nil {
		t.Fatalf("expected ErrNotFound for unknown short prefix")
	}

	// 4. ChannelInboundAdapter: writes attachment to VFS + creates conversation & user message.
	vfs, err := kb.NewVFSService(kb.VFSConfig{DataDir: tk.DataDir, Pool: tk.Pool, EventBus: tk.EventBus, BlobStore: tk.BlobStore})
	if err != nil {
		t.Fatalf("NewVFSService: %v", err)
	}
	t.Cleanup(func() { _ = vfs.Close() })
	if _, err := kb.EnsureSpaceRoot(tk.DataDir, sp.Slug, sp.Name, ""); err != nil {
		t.Fatalf("EnsureSpaceRoot: %v", err)
	}
	convStore := conversations.NewPGStore(tk.Pool)
	convHub := conversations.NewHub(0)
	memAdm := platformmem.NewAdmission(platformmem.Config{})
	convSvc := conversations.NewService(convStore, convHub, memAdm, conversations.RunnerFunc(func(_ context.Context, _ conversations.RunRequest, _ func(conversations.RunEvent)) (conversations.RunResult, error) {
		return conversations.RunResult{ContentMD: "ack"}, nil
	}))

	inbound := &ChannelInboundAdapter{VFS: vfs, Convs: convSvc}
	inRes, err := inbound.RecordInbound(ctx, channels.InboundRecordInput{
		OrgID:             tk.Org.ID,
		ChannelSlug:       "slack",
		SourceDriver:      "slack",
		ExternalThreadKey: "thread-42",
		SenderHandle:      "alice",
		SenderName:        "Alice",
		ContentMarkdown:   "Hello from Slack",
		Attachments: []channels.InboundAttachmentInput{
			{FileName: "report.md", MimeType: "text/markdown", Content: []byte("# Report")},
			{FileName: "empty.md"},
		},
	})
	if err != nil || inRes.ConversationID == "" || len(inRes.AttachmentURIs) != 1 || inRes.MessageSeq <= 0 {
		t.Fatalf("RecordInbound failed: res=%+v err=%v", inRes, err)
	}

	// Nil Convs still persists attachments cleanly.
	inboundNoConv := &ChannelInboundAdapter{VFS: vfs}
	inRes2, err := inboundNoConv.RecordInbound(ctx, channels.InboundRecordInput{
		ChannelSlug: "slack",
		Attachments: []channels.InboundAttachmentInput{{FileName: "note.txt", MimeType: "text/plain", Content: []byte("hi")}},
	})
	if err != nil || len(inRes2.AttachmentURIs) != 1 || inRes2.ConversationID != "" {
		t.Fatalf("RecordInbound nil Convs: res=%+v err=%v", inRes2, err)
	}

	// 5. ActivateCoreCapabilities, ActivateRefineryPluginIfEnabled, and BuildControlPlaneRouter.
	ActivateCoreCapabilities(nil)
	dbMgr, err := platformdb.NewManager(ctx, platformdb.Config{PooledURL: tk.DSN})
	if err != nil {
		t.Fatalf("platformdb.NewManager: %v", err)
	}
	t.Cleanup(dbMgr.Close)

	kbRef, err := refinery.NewRefineryService(refinery.RefineryConfig{
		DataDir:   tk.DataDir,
		VFS:       vfs,
		EventBus:  tk.EventBus,
		Admission: memAdm,
	})
	if err != nil {
		t.Fatalf("NewRefineryService: %v", err)
	}
	t.Cleanup(func() { _ = kbRef.Close() })

	bag := NewServiceBag()
	SetService(bag, CapConversationsService, convSvc)
	SetService(bag, CapConversationsHub, convHub)
	SetService(bag, CapRunnerRegistry, runnerReg)
	SetService(bag, CapKBVFS, vfs)
	SetService(bag, CapRefineryService, kbRef)
	SetService(bag, CapTablesStore, tblStore)

	st := &BuiltinBootstrapState{
		Cfg:            config.Config{DataDir: tk.DataDir, Profile: "minimal"},
		DBMgr:          dbMgr,
		Store:          tk.Store,
		Vault:          tk.Vault,
		EventBus:       tk.EventBus,
		ExtRegistry:    tk.ExtRegistry,
		Container:      tk.Container,
		AuthSvc:        tk.Auth,
		GWStore:        tk.GatewayStore,
		ComputeSvc:     tk.Compute,
		ApprovalSvc:    tk.Approvals,
		DualLedgerSvc:  tk.DualLedger,
		GDPRSvc:        tk.GDPR,
		AuditSvc:       tk.Audit,
		JobPool:        jobPool,
		MemAdmission:   memAdm,
		Services:       bag,
		RefineryActive: true,
	}
	ActivateCoreCapabilities(st)
	if err := ActivateRAGPluginIfEnabled(ctx, st); err != nil {
		t.Fatalf("ActivateRAGPluginIfEnabled(disabled): %v", err)
	}
	if err := ActivateRefineryPluginIfEnabled(ctx, st); err != nil {
		t.Fatalf("ActivateRefineryPluginIfEnabled(enabled): %v", err)
	}
	if err := RegisterAndBootBuiltinModules(ctx, nil, nil); err != nil {
		t.Fatalf("RegisterAndBootBuiltinModules(nil): %v", err)
	}
	if err := RegisterAndBootBuiltinModules(ctx, st, map[string]bool{
		kb.ModuleSlug:            true,
		tables.ModuleSlug:        true,
		conversations.ModuleSlug: true,
		"samples":                true,
	}); err != nil {
		t.Fatalf("RegisterAndBootBuiltinModules(foundational): %v", err)
	}
	// Verify nil-safety on scope registration helpers.
	RegisterDashboardCollectorInScope(nil, tk.DualLedger, tk.Approvals, nil)
	RegisterSpaceInUseGuardInScope(nil, tk.Store, "g", nil)
	RegisterSpaceDeleteHookInScope(nil, tk.Store, "h", nil)

	// BuildControlPlaneRouter with IncludeAllForOpenAPI=true and with live Cordis container.
	openAPIRouter, openAPI := BuildControlPlaneRouter(ControlPlaneRuntime{
		Cfg:                  config.Config{DataDir: tk.DataDir, Profile: "enterprise"},
		IncludeAllForOpenAPI: true,
	})
	if openAPIRouter == nil || openAPI == nil {
		t.Fatalf("BuildControlPlaneRouter(IncludeAllForOpenAPI) returned nil")
	}

	liveRouter, liveAPI := BuildControlPlaneRouter(ControlPlaneRuntime{
		Cfg:             config.Config{DataDir: tk.DataDir, Profile: "minimal"},
		Pool:            tk.Pool,
		Store:           tk.Store,
		AuthSvc:         tk.Auth,
		GWStore:         tk.GatewayStore,
		RunTokens:       tk.RunTokens,
		ComputeSvc:      tk.Compute,
		ComputeNodeHub:  tk.ComputeNodeHub,
		ApprovalSvc:     tk.Approvals,
		ExtRegistry:     tk.ExtRegistry,
		CordisContainer: tk.Container,
		WireHub:         tk.WireHub,
		DualLedger:      tk.DualLedger,
		GDPRSvc:         tk.GDPR,
		JobPool:         jobPool,
		EventBus:        tk.EventBus,
		RefineryEnabled: true,
	})
	if liveRouter == nil || liveAPI == nil {
		t.Fatalf("BuildControlPlaneRouter(live) returned nil")
	}
	healthRec := httptest.NewRecorder()
	liveRouter.ServeHTTP(healthRec, httptest.NewRequest(http.MethodGet, "/api/v1/healthz", nil))
	if healthRec.Code != http.StatusOK {
		t.Fatalf("live router /api/v1/healthz: want 200, got %d", healthRec.Code)
	}
}

func TestEnterpriseProfile_AllBuiltinModulesActivateCleanlyInCordisPG17(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()

	cfg := config.Config{
		DataDir:     tk.DataDir,
		DatabaseURL: tk.DSN,
		Profile:     "enterprise",
	}
	enabledModules, err := ResolveEnabledBuiltinModules(cfg)
	if err != nil {
		t.Fatalf("ResolveEnabledBuiltinModules(enterprise): %v", err)
	}
	migModules := make(map[string]bool, len(enabledModules)+1)
	for k, v := range enabledModules {
		migModules[k] = v
	}
	migModules[ragpgvector.ModuleSlug] = true

	if err := RunAllMigrationsLocked(ctx, tk.Pool, migModules); err != nil {
		t.Fatalf("RunAllMigrationsLocked(enterprise+rag): %v", err)
	}

	dbMgr, err := platformdb.NewManager(ctx, platformdb.Config{PooledURL: tk.DSN})
	if err != nil {
		t.Fatalf("platformdb.NewManager: %v", err)
	}
	t.Cleanup(dbMgr.Close)

	memAdm := platformmem.NewAdmission(platformmem.Config{})
	vfs, err := kb.NewVFSService(kb.VFSConfig{
		DataDir:   tk.DataDir,
		Pool:      tk.Pool,
		EventBus:  tk.EventBus,
		Admission: memAdm,
		BlobStore: tk.BlobStore,
	})
	if err != nil {
		t.Fatalf("NewVFSService: %v", err)
	}
	t.Cleanup(func() { _ = vfs.Close() })

	kbRef, err := refinery.NewRefineryService(refinery.RefineryConfig{
		DataDir:   tk.DataDir,
		VFS:       vfs,
		EventBus:  tk.EventBus,
		Admission: memAdm,
	})
	if err != nil {
		t.Fatalf("NewRefineryService: %v", err)
	}
	t.Cleanup(func() { _ = kbRef.Close() })

	kbSearch := kb.NewSearchService(tk.Pool)
	tblStore := tables.NewStoreWithPools(tk.Pool, tk.Pool, tables.WithEventBus(tk.EventBus))
	convStore := conversations.NewPGStore(tk.Pool)
	convHub := conversations.NewHub(0)
	convSvc := conversations.NewService(convStore, convHub, memAdm, conversations.RunnerFunc(func(_ context.Context, _ conversations.RunRequest, _ func(conversations.RunEvent)) (conversations.RunResult, error) {
		return conversations.RunResult{ContentMD: "ok"}, nil
	}))
	aiDeps := &aiwiring.Deps{
		DataDir:      tk.DataDir,
		GatewayStore: tk.GatewayStore,
		ConvStore:    convStore,
		ConvHub:      convHub,
		KBVFS:        vfs,
		KBSearch:     kbSearch,
		TablesStore:  tblStore,
		ApprovalsSvc: tk.Approvals,
		ExtRegistry:  tk.ExtRegistry,
		Container:    tk.Container,
		ToolRegistry: tk.Container.Tools(),
		EventBus:     tk.EventBus,
	}
	toolReg := aiwiring.BuildToolRegistry(aiDeps)

	bag := NewServiceBag()
	SetService(bag, CapConversationsService, convSvc)
	SetService(bag, CapConversationsHub, convHub)
	SetService(bag, CapKBVFS, vfs)
	SetService(bag, CapRefineryService, kbRef)
	SetService(bag, CapKBSearch, kbSearch)
	SetService(bag, CapTablesStore, tblStore)
	SetService(bag, CapDevLogHub, devstudio.NewLogHub(16))

	st := &BuiltinBootstrapState{
		Cfg:            cfg,
		DBMgr:          dbMgr,
		Store:          tk.Store,
		Vault:          tk.Vault,
		EventBus:       tk.EventBus,
		ExtRegistry:    tk.ExtRegistry,
		Container:      tk.Container,
		AuthSvc:        tk.Auth,
		GWStore:        tk.GatewayStore,
		ComputeSvc:     tk.Compute,
		ApprovalSvc:    tk.Approvals,
		DualLedgerSvc:  tk.DualLedger,
		GDPRSvc:        tk.GDPR,
		AuditSvc:       tk.Audit,
		MemAdmission:   memAdm,
		AIDeps:         aiDeps,
		ToolRegistry:   toolReg,
		Services:       bag,
		RAGEnabled:     true,
		RefineryActive: true,
	}

	ActivateCoreCapabilities(st)
	if err := ActivateRAGPluginIfEnabled(ctx, st); err != nil {
		t.Fatalf("ActivateRAGPluginIfEnabled(enterprise): %v", err)
	}
	if err := ActivateRefineryPluginIfEnabled(ctx, st); err != nil {
		t.Fatalf("ActivateRefineryPluginIfEnabled(enterprise): %v", err)
	}
	if err := RegisterAndBootBuiltinModules(ctx, st, enabledModules); err != nil {
		t.Fatalf("RegisterAndBootBuiltinModules(enterprise): %v", err)
	}

	// Verify all enterprise modules registered route registrars and activated without event-manifest errors.
	if regs := extruntime.Lookup(tk.Container, CapRouteRegistrar); len(regs) < 10 {
		t.Fatalf("expected >= 10 enterprise module route registrars, got %d", len(regs))
	}
	for _, slug := range []string{"projects", "workflows", "git-kb", "meetings", "collab", "dev-studio", ragpgvector.ModuleSlug, refinery.ModuleSlug} {
		if !tk.Container.IsActive(slug) {
			t.Fatalf("expected enterprise builtin plugin %q to be active in Cordis", slug)
		}
	}
	if err := tk.Container.Shutdown(ctx); err != nil {
		t.Fatalf("Container.Shutdown(enterprise): %v", err)
	}
	if active := tk.Container.ActivePlugins(); len(active) != 0 {
		t.Fatalf("expected 0 active plugins after Shutdown, got %v", active)
	}
}
