package bootstrap

import (
	"context"
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"testing"

	"github.com/fdbase/fdbase/server/internal/compose/aiwiring"
	"github.com/fdbase/fdbase/server/internal/config"
	"github.com/fdbase/fdbase/server/internal/modules/agentrooms"
	"github.com/fdbase/fdbase/server/internal/modules/calendar"
	"github.com/fdbase/fdbase/server/internal/modules/channels"
	"github.com/fdbase/fdbase/server/internal/modules/cloudassets"
	"github.com/fdbase/fdbase/server/internal/modules/collab"
	"github.com/fdbase/fdbase/server/internal/modules/connectors"
	"github.com/fdbase/fdbase/server/internal/modules/conversations"
	"github.com/fdbase/fdbase/server/internal/modules/devstudio"
	"github.com/fdbase/fdbase/server/internal/modules/gitkb"
	"github.com/fdbase/fdbase/server/internal/modules/kb"
	"github.com/fdbase/fdbase/server/internal/modules/kbconnectors"
	"github.com/fdbase/fdbase/server/internal/modules/meetings"
	"github.com/fdbase/fdbase/server/internal/modules/ontology"
	"github.com/fdbase/fdbase/server/internal/modules/projects"
	"github.com/fdbase/fdbase/server/internal/modules/ragpgvector"
	"github.com/fdbase/fdbase/server/internal/modules/refinery"
	"github.com/fdbase/fdbase/server/internal/modules/samples"
	"github.com/fdbase/fdbase/server/internal/modules/tables"
	"github.com/fdbase/fdbase/server/internal/modules/workflows"
	platformdb "github.com/fdbase/fdbase/server/internal/platform/db"
	platformmem "github.com/fdbase/fdbase/server/internal/platform/memory"
	"github.com/fdbase/fdbase/server/internal/runtime/agent"
	"github.com/fdbase/fdbase/server/internal/testkernel"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// TestBootstrapSlimmingRatchet permanently locks the Issue #66 (Audit 4.3) structural boundaries:
//   - BuiltinBootstrapState <= 24 fields with ZERO concrete L3 internal/modules/* fields (was 32 / 10 L3).
//   - ControlPlaneRuntime   <= 32 fields with ZERO concrete L3 internal/modules/* fields (was 46 / 16 L3).
//   - Zero duplicate `builtinPluginManifest` builder anywhere in internal/bootstrap/.
//   - router.go has zero `internal/modules/*` imports and zero direct `BroadcastAuthRevoked` calls.
//   - ActivateCoreCapabilities has zero L3 leakage (KBSearch, TablesStore, RunnerRegistry, RegisterMCPBuiltinToolsInScope).
//   - Non-test LOC caps on plugins.go, router.go, and total internal/bootstrap/.
func TestBootstrapSlimmingRatchet(t *testing.T) {
	const (
		maxBootstrapStateFields = 24
		maxControlPlaneFields   = 32
		maxPluginsLOC           = 550
		maxRouterLOC            = 500
		maxDaemonLOC            = 1100
		maxTotalNonTestLOC      = 4350
	)

	assertNoL3Fields := func(name string, rt reflect.Type, maxFields int) {
		t.Helper()
		if rt.NumField() > maxFields {
			t.Errorf("%s field count regressed: got %d, ratchet max %d", name, rt.NumField(), maxFields)
		}
		for i := 0; i < rt.NumField(); i++ {
			f := rt.Field(i)
			ft := f.Type
			for ft.Kind() == reflect.Ptr || ft.Kind() == reflect.Slice || ft.Kind() == reflect.Map {
				ft = ft.Elem()
			}
			if strings.Contains(ft.PkgPath(), "/internal/modules/") {
				t.Errorf("%s.%s leaks concrete Layer 3 module type %s.%s (must use Cordis tokens / ServiceBag)", name, f.Name, ft.PkgPath(), ft.Name())
			}
		}
	}

	assertNoL3Fields("BuiltinBootstrapState", reflect.TypeOf(BuiltinBootstrapState{}), maxBootstrapStateFields)
	assertNoL3Fields("ControlPlaneRuntime", reflect.TypeOf(ControlPlaneRuntime{}), maxControlPlaneFields)

	entries, err := os.ReadDir(".")
	if err != nil {
		t.Fatalf("read internal/bootstrap dir: %v", err)
	}
	fset := token.NewFileSet()
	totalNonTestLOC := 0

	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".go") || strings.HasSuffix(entry.Name(), "_test.go") {
			continue
		}
		raw, err := os.ReadFile(entry.Name())
		if err != nil {
			t.Fatalf("read %s: %v", entry.Name(), err)
		}
		src := string(raw)
		lines := strings.Count(src, "\n")
		if len(src) > 0 && src[len(src)-1] != '\n' {
			lines++
		}
		totalNonTestLOC += lines
		t.Logf("  %s: %d LOC", entry.Name(), lines)

		if entry.Name() == "plugins.go" && lines > maxPluginsLOC {
			t.Errorf("plugins.go LOC ratchet exceeded: got %d, max %d", lines, maxPluginsLOC)
		}
		if entry.Name() == "router.go" && lines > maxRouterLOC {
			t.Errorf("router.go LOC ratchet exceeded: got %d, max %d", lines, maxRouterLOC)
		}
		if entry.Name() == "daemon.go" && lines > maxDaemonLOC {
			t.Errorf("daemon.go LOC ratchet exceeded: got %d, max %d", lines, maxDaemonLOC)
		}
		if entry.Name() == "daemon.go" {
			for _, forbidden := range []string{
				"devstudio.NewLogHub",
				"conversations.NewRunnerRegistry",
				"RegisterServerACPRunners",
				"ProbePiRuntime",
				"subscribeDomainImpactAudits",
				".meetings/",
				"DetectCapabilities(ctx, dbMgr.Pooled())",
			} {
				if strings.Contains(src, forbidden) {
					t.Errorf("daemon.go must not leak disabled-module init or pooled capability probe %q", forbidden)
				}
			}
			if !strings.Contains(src, "AttachHABroadcaster(haBus)") {
				t.Errorf("daemon.go must wire tablesStore.AttachHABroadcaster(haBus) for HA schema cache invalidation")
			}
		}

		// Zero duplicate manifest builder anywhere in internal/bootstrap/.
		if strings.Contains(src, "builtinPluginManifest") {
			t.Errorf("%s must not contain duplicate builtinPluginManifest builder (SSOT lives in internal/modules/*)", entry.Name())
		}

		parsed, err := parser.ParseFile(fset, entry.Name(), raw, 0)
		if err != nil {
			t.Fatalf("parse %s: %v", entry.Name(), err)
		}

		if entry.Name() == "router.go" {
			for _, imp := range parsed.Imports {
				impPath, _ := strconv.Unquote(imp.Path.Value)
				if strings.Contains(impPath, "/internal/modules/") {
					t.Errorf("router.go must not directly import Layer 3 module %q", impPath)
				}
			}
			ast.Inspect(parsed, func(n ast.Node) bool {
				sel, ok := n.(*ast.SelectorExpr)
				if !ok || sel.Sel == nil || sel.Sel.Name != "BroadcastAuthRevoked" {
					return true
				}
				// Layer 1 authEvents.BroadcastAuthRevoked is allowed; any cross-brick ConvSvc call is forbidden.
				if id, ok := sel.X.(*ast.Ident); !ok || id.Name != "authEvents" {
					t.Errorf("router.go must not call %v.BroadcastAuthRevoked (use core.auth.user_revoked event)", sel.X)
				}
				return true
			})
		}

		if entry.Name() == "plugins.go" {
			for _, decl := range parsed.Decls {
				fn, ok := decl.(*ast.FuncDecl)
				if !ok || fn.Name == nil || fn.Name.Name != "ActivateCoreCapabilities" || fn.Body == nil {
					continue
				}
				ast.Inspect(fn.Body, func(n ast.Node) bool {
					if id, ok := n.(*ast.Ident); ok {
						switch id.Name {
						case "KBSearch", "TablesStore", "RunnerRegistry", "RegisterMCPBuiltinToolsInScope":
							t.Errorf("ActivateCoreCapabilities leaked Layer 3 identifier %q", id.Name)
						}
					}
					return true
				})
			}
		}
	}

	t.Logf("internal/bootstrap total non-test LOC: %d (ratchet max %d)", totalNonTestLOC, maxTotalNonTestLOC)
	if totalNonTestLOC > maxTotalNonTestLOC {
		t.Errorf("internal/bootstrap total non-test LOC ratchet exceeded: got %d, max %d", totalNonTestLOC, maxTotalNonTestLOC)
	}
}

// TestAllFirstPartyModules_AuthoritativeManifestSSOT verifies every single first-party
// module under server/internal/modules/* exposes valid, unique authoritative Manifest() and
// ManifestV2() definitions and that DefaultModuleRegistrar loads them with zero drift.
func TestAllFirstPartyModules_AuthoritativeManifestSSOT(t *testing.T) {
	modules := []struct {
		name string
		v1   func() extsdk.Manifest
		v2   func() extsdk.ManifestV2
	}{
		{"agentrooms", agentrooms.Manifest, agentrooms.ManifestV2},
		{"calendar", calendar.Manifest, calendar.ManifestV2},
		{"channels", channels.Manifest, channels.ManifestV2},
		{"cloudassets", cloudassets.Manifest, cloudassets.ManifestV2},
		{"collab", collab.Manifest, collab.ManifestV2},
		{"connectors", connectors.Manifest, connectors.ManifestV2},
		{"conversations", conversations.Manifest, conversations.ManifestV2},
		{"devstudio", devstudio.Manifest, devstudio.ManifestV2},
		{"gitkb", gitkb.Manifest, gitkb.ManifestV2},
		{"kb", kb.Manifest, kb.ManifestV2},
		{"kbconnectors", kbconnectors.Manifest, kbconnectors.ManifestV2},
		{"meetings", meetings.Manifest, meetings.ManifestV2},
		{"ontology", ontology.Manifest, ontology.ManifestV2},
		{"projects", projects.Manifest, projects.ManifestV2},
		{"ragpgvector", ragpgvector.Manifest, ragpgvector.ManifestV2},
		{"refinery", refinery.Manifest, refinery.ManifestV2},
		{"samples", samples.Manifest, samples.ManifestV2},
		{"tables", tables.Manifest, tables.ManifestV2},
		{"workflows", workflows.Manifest, workflows.ManifestV2},
	}

	// Verify the list covers every module directory under server/internal/modules/.
	modDirEntries, err := os.ReadDir(filepath.Join("..", "modules"))
	if err != nil {
		t.Fatalf("read ../modules: %v", err)
	}
	dirCount := 0
	for _, e := range modDirEntries {
		if e.IsDir() && !strings.HasPrefix(e.Name(), ".") {
			dirCount++
		}
	}
	if dirCount != len(modules) {
		t.Fatalf("module inventory mismatch: %d directories under internal/modules/, %d checked in SSOT test", dirCount, len(modules))
	}

	seenIDs := make(map[string]string, len(modules))
	seenSlugs := make(map[string]string, len(modules))
	bySlug := make(map[string]extsdk.ManifestV2, len(modules))

	for _, mod := range modules {
		m1 := mod.v1()
		if err := m1.Validate(); err != nil {
			t.Errorf("module %s Manifest().Validate() failed: %v", mod.name, err)
		}
		m2 := mod.v2()
		if err := m2.Validate(); err != nil {
			t.Errorf("module %s ManifestV2().Validate() failed: %v", mod.name, err)
		}
		if m1.ID != m2.ID || m1.Slug != m2.Slug {
			t.Errorf("module %s v1/v2 drift: v1=(%s,%s) v2=(%s,%s)", mod.name, m1.ID, m1.Slug, m2.ID, m2.Slug)
		}
		if prev, dup := seenIDs[m2.ID]; dup {
			t.Errorf("duplicate manifest ID %q shared by %s and %s", m2.ID, prev, mod.name)
		}
		seenIDs[m2.ID] = mod.name
		if prev, dup := seenSlugs[m2.Slug]; dup {
			t.Errorf("duplicate manifest Slug %q shared by %s and %s", m2.Slug, prev, mod.name)
		}
		seenSlugs[m2.Slug] = mod.name
		bySlug[m2.Slug] = m2
	}

	for _, sl := range DefaultModuleRegistrar().Slices() {
		want, ok := bySlug[sl.Slug]
		if !ok {
			t.Fatalf("registrar slice %q not found in authoritative first-party module set", sl.Slug)
		}
		got := sl.Manifest()
		if err := got.Validate(); err != nil {
			t.Errorf("slice %q Manifest().Validate() failed: %v", sl.Slug, err)
		}
		if got.ID != want.ID || got.Slug != want.Slug {
			t.Errorf("slice %q manifest drift: got (%s,%s), want (%s,%s)", sl.Slug, got.ID, got.Slug, want.ID, want.Slug)
		}
	}
}

// TestProfiles_MinimalWorkspaceEnterprise_BootCleanlyWithAuthoritativeManifestsPG17 boots every
// supported profile (`minimal`, `workspace`, `enterprise`) with zero manifest validation errors.
func TestProfiles_MinimalWorkspaceEnterprise_BootCleanlyWithAuthoritativeManifestsPG17(t *testing.T) {
	profiles := []struct {
		name           string
		expectActive   []string
		expectInactive []string
	}{
		{
			name:           config.ProfileMinimal,
			expectActive:   nil,
			expectInactive: []string{kb.ModuleSlug, tables.ModuleSlug, conversations.ModuleSlug, projects.ModuleSlug, devstudio.ModuleSlug, calendar.ModuleSlug},
		},
		{
			name:           config.ProfileWorkspace,
			expectActive:   []string{kb.ModuleSlug, tables.ModuleSlug, channels.ModuleSlug, conversations.ModuleSlug, samples.ModuleSlug, projects.ModuleSlug, collab.ModuleSlug},
			expectInactive: []string{devstudio.ModuleSlug, gitkb.ModuleSlug, calendar.ModuleSlug},
		},
		{
			name:         config.ProfileEnterprise,
			expectActive: []string{kb.ModuleSlug, tables.ModuleSlug, channels.ModuleSlug, conversations.ModuleSlug, samples.ModuleSlug, agentrooms.ModuleSlug, projects.ModuleSlug, devstudio.ModuleSlug, workflows.ModuleSlug, gitkb.ModuleSlug, meetings.ModuleSlug, calendar.ModuleSlug, collab.ModuleSlug, cloudassets.ModuleSlug, kbconnectors.ModuleSlug, connectors.ModuleSlug, ontology.ModuleSlug},
		},
	}

	for _, tc := range profiles {
		t.Run(tc.name, func(t *testing.T) {
			tk := testkernel.NewTestKernel(t)
			ctx := context.Background()
			cfg := config.Config{DataDir: tk.DataDir, DatabaseURL: tk.DSN, Profile: tc.name}

			enabled, err := ResolveEnabledBuiltinModules(cfg)
			if err != nil {
				t.Fatalf("ResolveEnabledBuiltinModules(%s): %v", tc.name, err)
			}
			if err := RunAllMigrationsLocked(ctx, tk.Pool, enabled); err != nil {
				t.Fatalf("RunAllMigrationsLocked(%s): %v", tc.name, err)
			}

			dbMgr, err := platformdb.NewManager(ctx, platformdb.Config{PooledURL: tk.DSN})
			if err != nil {
				t.Fatalf("platformdb.NewManager: %v", err)
			}
			t.Cleanup(dbMgr.Close)

			memAdm := platformmem.NewAdmission(platformmem.Config{})
			bag := NewServiceBag()
			aiDeps := &aiwiring.Deps{
				DataDir:      tk.DataDir,
				GatewayStore: tk.GatewayStore,
				ApprovalsSvc: tk.Approvals,
				ExtRegistry:  tk.ExtRegistry,
				Container:    tk.Container,
				ToolRegistry: tk.Container.Tools(),
				EventBus:     tk.EventBus,
			}

			if enabled[kb.ModuleSlug] {
				vfs, err := kb.NewVFSService(kb.VFSConfig{DataDir: tk.DataDir, Pool: tk.Pool, EventBus: tk.EventBus, Admission: memAdm, BlobStore: tk.BlobStore})
				if err != nil {
					t.Fatalf("kb.NewVFSService: %v", err)
				}
				t.Cleanup(func() { _ = vfs.Close() })
				SetService(bag, CapKBVFS, vfs)
				SetService(bag, CapKBSearch, kb.NewSearchService(tk.Pool))
			}
			if enabled[tables.ModuleSlug] {
				SetService(bag, CapTablesStore, tables.NewStoreWithPools(tk.Pool, tk.Pool, tables.WithEventBus(tk.EventBus)))
			}
			if enabled[conversations.ModuleSlug] {
				hub := conversations.NewHub(0)
				convSvc := conversations.NewService(conversations.NewPGStore(tk.Pool), hub, memAdm, nil)
				SetService(bag, CapConversationsService, convSvc)
				SetService(bag, CapConversationsHub, hub)
				SetService(bag, CapRunnerRegistry, agent.NewRunnerRegistry())
			}
			SetService(bag, CapDevLogHub, devstudio.NewLogHub(8))

			st := &BuiltinBootstrapState{
				Cfg:           cfg,
				DBMgr:         dbMgr,
				Store:         tk.Store,
				Vault:         tk.Vault,
				EventBus:      tk.EventBus,
				ExtRegistry:   tk.ExtRegistry,
				Container:     tk.Container,
				AuthSvc:       tk.Auth,
				GWStore:       tk.GatewayStore,
				ComputeSvc:    tk.Compute,
				ApprovalSvc:   tk.Approvals,
				DualLedgerSvc: tk.DualLedger,
				GDPRSvc:       tk.GDPR,
				AuditSvc:      tk.Audit,
				MemAdmission:  memAdm,
				AIDeps:        aiDeps,
				ToolRegistry:  aiwiring.BuildToolRegistry(aiDeps),
				Services:      bag,
			}

			ActivateCoreCapabilities(st)
			if err := RegisterAndBootBuiltinModules(ctx, st, enabled); err != nil {
				t.Fatalf("RegisterAndBootBuiltinModules(%s): %v", tc.name, err)
			}

			for _, slug := range tc.expectActive {
				if !tk.Container.IsActive(slug) {
					t.Errorf("profile %s: expected plugin %q active", tc.name, slug)
				}
			}
			for _, slug := range tc.expectInactive {
				if tk.Container.IsActive(slug) {
					t.Errorf("profile %s: expected plugin %q inactive", tc.name, slug)
				}
			}
			if err := tk.Container.Shutdown(ctx); err != nil {
				t.Fatalf("Container.Shutdown(%s): %v", tc.name, err)
			}
		})
	}
}
