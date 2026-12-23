package testkernel

import (
	"context"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	extruntime "github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

type stubFatal struct{ msg string }

type spyTB struct {
	testing.TB
	failedMsg string
}

func (s *spyTB) Helper() {}
func (s *spyTB) Fatal(args ...any) {
	s.failedMsg = "fatal"
	panic(stubFatal{msg: s.failedMsg})
}
func (s *spyTB) Fatalf(format string, args ...any) {
	s.failedMsg = format
	panic(stubFatal{msg: format})
}
func (s *spyTB) Errorf(format string, args ...any) {
	s.failedMsg = format
}

func expectFatal(t *testing.T, fn func(tb testing.TB)) string {
	t.Helper()
	spy := &spyTB{TB: t}
	var caught string
	func() {
		defer func() {
			if r := recover(); r != nil {
				if sf, ok := r.(stubFatal); ok {
					caught = sf.msg
					return
				}
				panic(r)
			}
		}()
		fn(spy)
	}()
	if caught == "" {
		t.Fatal("expected Fatalf/Fatal to be called, but succeeded")
	}
	return caught
}

type noopResolver struct{}

func (noopResolver) CanResolve(extsdk.ResourceURI) bool { return true }
func (noopResolver) ResolveResource(context.Context, extsdk.Principal, extsdk.ResourceURI) (*extsdk.ResolvedResource, error) {
	return nil, nil
}

type noopSearch struct{ name string }

func (n noopSearch) SearchProviderName() string { return n.name }
func (noopSearch) Search(context.Context, extsdk.Principal, extsdk.SearchQuery) (*extsdk.SearchResponse, error) {
	return &extsdk.SearchResponse{}, nil
}

type noopApprovalHook struct{}

func (noopApprovalHook) HandlesApprovalKind(string) bool                  { return true }
func (noopApprovalHook) OnApprovalDecided(context.Context, extsdk.ApprovalEvent) error { return nil }

type inlinePlugin struct {
	manifest extsdk.ManifestV2
	applyFn  func(*extruntime.Scope) error
}

func (p inlinePlugin) Manifest() extsdk.ManifestV2 { return p.manifest }
func (p inlinePlugin) Apply(s *extruntime.Scope) error {
	if p.applyFn != nil {
		return p.applyFn(s)
	}
	return nil
}

func TestParseAndReadDotEnvDSN_AndResolvePGDSN(t *testing.T) {
	// Missing file returns empty.
	if got := parseDotEnvDSN(filepath.Join(t.TempDir(), "missing.env")); got != "" {
		t.Fatalf("expected empty for missing file, got %q", got)
	}

	dir := t.TempDir()
	envPath := filepath.Join(dir, ".env")
	content := strings.Join([]string{
		"# comment line",
		"",
		"MALFORMED_LINE_WITHOUT_EQ",
		`EMPTY_VAL=""`,
		`FDBOX_DATABASE_URL="postgres://u:p@127.0.0.1:5435/fdbox"`,
		`DATABASE_URL='postgres://u:p@127.0.0.1:5435/db'`,
		`FDBASE_DATABASE_URL=postgres://u:p@127.0.0.1:5435/fdbase`,
	}, "\n")
	if err := os.WriteFile(envPath, []byte(content), 0o600); err != nil {
		t.Fatalf("write .env: %v", err)
	}
	if got := parseDotEnvDSN(envPath); got != "postgres://u:p@127.0.0.1:5435/fdbase" {
		t.Fatalf("parseDotEnvDSN = %q", got)
	}

	// Fallback priority: DATABASE_URL when FDBASE_DATABASE_URL absent.
	env2 := filepath.Join(dir, "db2.env")
	_ = os.WriteFile(env2, []byte("DATABASE_URL=postgres://x/y\n"), 0o600)
	if got := parseDotEnvDSN(env2); got != "postgres://x/y" {
		t.Fatalf("parseDotEnvDSN fallback = %q", got)
	}

	// Empty .env returns "".
	env3 := filepath.Join(dir, "empty.env")
	_ = os.WriteFile(env3, []byte("# only comment\n"), 0o600)
	if got := parseDotEnvDSN(env3); got != "" {
		t.Fatalf("parseDotEnvDSN empty = %q", got)
	}

	// readNearestDotEnvDSN walks up from a nested directory to find dir/.env.
	nested := filepath.Join(dir, "a", "b")
	if err := os.MkdirAll(nested, 0o700); err != nil {
		t.Fatalf("mkdir nested: %v", err)
	}
	origWD, _ := os.Getwd()
	t.Cleanup(func() { _ = os.Chdir(origWD) })
	if err := os.Chdir(nested); err != nil {
		t.Fatalf("chdir: %v", err)
	}
	if got := readNearestDotEnvDSN(); got != "postgres://u:p@127.0.0.1:5435/fdbase" {
		t.Fatalf("readNearestDotEnvDSN = %q", got)
	}

	// Exercise resolvePGDSN fallback path (without env vars set) against local PG17.
	for _, k := range []string{"TEST_DATABASE_URL", "FDBASE_DATABASE_URL", "FDBASE_DATABASE_DIRECT_URL", "DATABASE_URL", "FDBOX_DATABASE_URL"} {
		t.Setenv(k, "")
	}
	if err := os.Chdir(origWD); err != nil {
		t.Fatalf("restore chdir: %v", err)
	}
	dsn := resolvePGDSN(t)
	if dsn == "" {
		t.Fatal("resolvePGDSN returned empty DSN")
	}

	// pingPG failure branch.
	if err := pingPG("postgres://invalid:invalid@127.0.0.1:1/nope?sslmode=disable"); err == nil {
		t.Fatal("expected pingPG to fail on closed port")
	}
}

func TestAssertLIFOCleanup_DetectsEveryResidueType(t *testing.T) {
	k := NewTestKernel(t)
	const slug = "ext-leak"

	// 1. Active plugin still running.
	p := inlinePlugin{
		manifest: extsdk.ManifestV2{
			SchemaVersion: extsdk.SchemaVersionV2,
			ID:            "com.test.ext-leak",
			Slug:          slug,
			Version:       "1.0.0",
			Name:          map[string]string{"en": "Leak"},
			License:       "Apache-2.0",
			Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierInProcess, Transport: extsdk.TransportBuiltin},
		},
	}
	k.MountPlugin(t, p)
	if msg := expectFatal(t, func(tb testing.TB) { k.AssertLIFOCleanup(tb, slug) }); !strings.Contains(msg, "still active") {
		t.Fatalf("unexpected fatal msg for active plugin: %q", msg)
	}
	// Deactivate directly (leaving registered in Container!) to also exercise MountPlugin inactive-duplicate re-mount path!
	if err := k.Container.DeactivatePlugin(context.Background(), slug); err != nil {
		t.Fatalf("DeactivatePlugin: %v", err)
	}
	k.MountPlugin(t, p)
	k.UnmountPlugin(t, slug)

	// 2. Zombie HTTP route.
	dispRoute := k.Container.RootScope().MountRoute("/api/v1/ext/routes/"+slug, http.NotFoundHandler())
	if msg := expectFatal(t, func(tb testing.TB) { k.AssertLIFOCleanup(tb, slug) }); !strings.Contains(msg, "zombie HTTP route") {
		t.Fatalf("expected zombie HTTP route failure, got %q", msg)
	}
	dispRoute()

	// 3. Zombie Tool.
	toolID, err := k.Container.Tools().Register(slug, extsdk.ToolSpec{Name: "leak_tool", Description: "d", RiskLevel: extsdk.RiskL0}, func(context.Context, extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
		return &extsdk.ToolResult{}, nil
	})
	if err != nil {
		t.Fatalf("register tool: %v", err)
	}
	if msg := expectFatal(t, func(tb testing.TB) { k.AssertLIFOCleanup(tb, slug) }); !strings.Contains(msg, "zombie tool") {
		t.Fatalf("expected zombie tool failure, got %q", msg)
	}
	k.Container.Tools().Unregister(toolID)

	// 4. Zombie SearchProvider.
	searchID, err := k.Container.Search().Register(slug, noopSearch{name: "leak-search"})
	if err != nil {
		t.Fatalf("register search: %v", err)
	}
	if msg := expectFatal(t, func(tb testing.TB) { k.AssertLIFOCleanup(tb, slug) }); !strings.Contains(msg, "zombie search") {
		t.Fatalf("expected zombie search failure, got %q", msg)
	}
	k.Container.Search().Unregister(searchID)

	// 5. Zombie Scheduler.
	schedID, err := k.Container.Schedulers().Register(context.Background(), slug, extruntime.ScheduledJobSpec{Name: "leak-sched", Interval: time.Hour}, func(context.Context) {})
	if err != nil {
		t.Fatalf("register scheduler: %v", err)
	}
	if msg := expectFatal(t, func(tb testing.TB) { k.AssertLIFOCleanup(tb, slug) }); !strings.Contains(msg, "zombie scheduler") {
		t.Fatalf("expected zombie scheduler failure, got %q", msg)
	}
	k.Container.Schedulers().Unregister(schedID)

	// 6. Zombie Resolver (slug-matched and zero-active fallback).
	resID, err := k.Container.Resolvers().Register(slug, []string{"ext:" + slug}, noopResolver{})
	if err != nil {
		t.Fatalf("register resolver: %v", err)
	}
	if msg := expectFatal(t, func(tb testing.TB) { k.AssertLIFOCleanup(tb, slug) }); !strings.Contains(msg, "zombie resolver") {
		t.Fatalf("expected zombie resolver failure, got %q", msg)
	}
	k.Container.Resolvers().Unregister(resID)

	resOtherID, _ := k.Container.Resolvers().Register("other", []string{"ext:other"}, noopResolver{})
	if msg := expectFatal(t, func(tb testing.TB) { k.AssertLIFOCleanup(tb, slug) }); !strings.Contains(msg, "Resolver providers") {
		t.Fatalf("expected 0-active resolver failure, got %q", msg)
	}
	k.Container.Resolvers().Unregister(resOtherID)

	// 7. Zombie UISlot.
	slotID, err := k.Container.RootScope().RegisterUISlotE(extsdk.UISlotContribution{
		ID:           "leak-slot",
		PluginSlug:   slug,
		Slot:         extsdk.UISlotSpacePreviewTab,
		Title:        map[string]string{"en": "Leak"},
		RequiredRole: extsdk.RoleMember,
	})
	if err != nil {
		t.Fatalf("register ui slot: %v", err)
	}
	if msg := expectFatal(t, func(tb testing.TB) { k.AssertLIFOCleanup(tb, slug) }); !strings.Contains(msg, "zombie UISlot") {
		t.Fatalf("expected zombie UISlot failure, got %q", msg)
	}
	slotID()

	// 8. Zombie Job queue (slug-matched and 0-active).
	jobID, _, err := k.Container.Jobs().Register(slug, "q", "k", func(context.Context, extsdk.JobMessage) error { return nil })
	if err != nil {
		t.Fatalf("register job: %v", err)
	}
	if msg := expectFatal(t, func(tb testing.TB) { k.AssertLIFOCleanup(tb, slug) }); !strings.Contains(msg, "zombie job queue") {
		t.Fatalf("expected zombie job queue failure, got %q", msg)
	}
	k.Container.Jobs().Unregister(jobID)

	jobOtherID, _, _ := k.Container.Jobs().Register("other", "q", "k", func(context.Context, extsdk.JobMessage) error { return nil })
	if msg := expectFatal(t, func(tb testing.TB) { k.AssertLIFOCleanup(tb, slug) }); !strings.Contains(msg, "Job queues") {
		t.Fatalf("expected 0-active job queue failure, got %q", msg)
	}
	k.Container.Jobs().Unregister(jobOtherID)

	// 9. Zombie DashboardMetric (slug-matched and 0-active).
	metID, err := k.Container.Metrics().Register(slug, extruntime.MetricProviderFunc{
		Name: slug,
		Fn:   func(context.Context, string, string) (extruntime.MetricSnapshot, error) { return nil, nil },
	})
	if err != nil {
		t.Fatalf("register metric: %v", err)
	}
	if msg := expectFatal(t, func(tb testing.TB) { k.AssertLIFOCleanup(tb, slug) }); !strings.Contains(msg, "zombie DashboardMetric") {
		t.Fatalf("expected zombie DashboardMetric failure, got %q", msg)
	}
	k.Container.Metrics().Unregister(metID)

	metOtherID, _ := k.Container.Metrics().Register("other", extruntime.MetricProviderFunc{
		Name: "other",
		Fn:   func(context.Context, string, string) (extruntime.MetricSnapshot, error) { return nil, nil },
	})
	if msg := expectFatal(t, func(tb testing.TB) { k.AssertLIFOCleanup(tb, slug) }); !strings.Contains(msg, "DashboardMetrics") {
		t.Fatalf("expected 0-active DashboardMetric failure, got %q", msg)
	}
	k.Container.Metrics().Unregister(metOtherID)

	// 10. Zombie SpaceDeleteHook (Container slug, Container 0-active, PostgresStore 0-active).
	sdhID, _ := k.Container.SpaceDeleteHooks().Register(slug, extsdk.SpaceDeleteHookFunc{
		Name: slug,
		Fn:   func(context.Context, string, string) error { return nil },
	})
	if msg := expectFatal(t, func(tb testing.TB) { k.AssertLIFOCleanup(tb, slug) }); !strings.Contains(msg, "zombie SpaceDeleteHook") {
		t.Fatalf("expected zombie SpaceDeleteHook failure, got %q", msg)
	}
	k.Container.SpaceDeleteHooks().Unregister(sdhID)

	sdhOtherID, _ := k.Container.SpaceDeleteHooks().Register("other", extsdk.SpaceDeleteHookFunc{
		Name: "other",
		Fn:   func(context.Context, string, string) error { return nil },
	})
	if msg := expectFatal(t, func(tb testing.TB) { k.AssertLIFOCleanup(tb, slug) }); !strings.Contains(msg, "Container SpaceDeleteHooks") {
		t.Fatalf("expected 0-active Container SpaceDeleteHooks failure, got %q", msg)
	}
	k.Container.SpaceDeleteHooks().Unregister(sdhOtherID)

	unregPG := k.Store.RegisterSpaceDeleteHook("stray-hook", func(context.Context, string, string) error { return nil })
	if msg := expectFatal(t, func(tb testing.TB) { k.AssertLIFOCleanup(tb, slug) }); !strings.Contains(msg, "PostgresStore SpaceDeleteHooks") {
		t.Fatalf("expected 0-active PostgresStore SpaceDeleteHooks failure, got %q", msg)
	}
	unregPG()

	// 11. Zombie EventBus subscriber & ApprovalHook.
	evID := k.Container.Events().Subscribe("", "stray.evt", func(context.Context, *extsdk.DomainEvent) error { return nil })
	if msg := expectFatal(t, func(tb testing.TB) { k.AssertLIFOCleanup(tb, slug) }); !strings.Contains(msg, "EventBus subscribers") {
		t.Fatalf("expected 0-active EventBus failure, got %q", msg)
	}
	k.Container.Events().Unsubscribe(evID)

	ahID, _ := k.Container.ApprovalHooks().Register("", noopApprovalHook{})
	if msg := expectFatal(t, func(tb testing.TB) { k.AssertLIFOCleanup(tb, slug) }); !strings.Contains(msg, "ApprovalHooks") {
		t.Fatalf("expected 0-active ApprovalHooks failure, got %q", msg)
	}
	k.Container.ApprovalHooks().Unregister(ahID)

	// Clean state passes!
	k.AssertLIFOCleanup(t, slug)
}

func TestGuardrailErrors_ZeroL3Tables_MountAndFacadeEdges(t *testing.T) {
	k := NewTestKernel(t, WithSkipBootstrap())
	ctx := context.Background()

	// CreateUser and CreateSpace require bootstrap.
	expectFatal(t, func(tb testing.TB) { k.CreateUser(tb, "u", "u@x.test", "Pass!1234", "member") })
	expectFatal(t, func(tb testing.TB) { k.CreateSpace(tb, "sp", "SP") })

	// MountPlugin(nil) and MountSDKPlugin(nil) fail fast.
	expectFatal(t, func(tb testing.TB) { k.MountPlugin(tb, nil) })
	expectFatal(t, func(tb testing.TB) { k.MountSDKPlugin(tb, nil) })

	// GetApproval on missing ID returns error; CreateApproval without space fails cleanly.
	if _, err := k.KernelFacade.Approvals().GetApproval(ctx, "00000000-0000-0000-0000-000000000000"); err == nil {
		t.Fatal("expected error for missing approval ID")
	}
	if _, err := k.KernelFacade.Approvals().CreateApproval(ctx, extsdk.ApprovalRequest{Kind: "k"}); err == nil {
		t.Fatal("expected error creating approval without space/org")
	}
	if facade, ok := k.KernelFacade.(*tkKernelFacade); ok {
		if org := facade.resolveOrgID(ctx); org != "" {
			t.Fatalf("expected empty orgID before bootstrap, got %q", org)
		}
	}

	// AssertZeroL3Tables detects unexpected L3 table in public schema.
	if _, err := k.Pool.Exec(ctx, `CREATE TABLE stray_l3_table (id INT PRIMARY KEY)`); err != nil {
		t.Fatalf("create stray table: %v", err)
	}
	if msg := expectFatal(t, func(tb testing.TB) { k.AssertZeroL3Tables(tb) }); !strings.Contains(msg, "unexpected non-Layer-1 tables") {
		t.Fatalf("expected AssertZeroL3Tables to reject stray table, got %q", msg)
	}
	_, _ = k.Pool.Exec(ctx, `DROP TABLE stray_l3_table`)
	k.AssertZeroL3Tables(t)

	// Invalid explicit database URL fails fast.
	expectFatal(t, func(tb testing.TB) {
		NewTestKernel(tb, WithDatabaseURL("postgres://bad:bad@127.0.0.1:1/bad?sslmode=disable"))
	})
	t.Setenv("TEST_DATABASE_URL", "postgres://bad:bad@127.0.0.1:1/bad?sslmode=disable")
	expectFatal(t, func(tb testing.TB) { resolvePGDSN(tb) })
	t.Setenv("TEST_DATABASE_URL", "")

	// DoRequest error paths: unmarshalable body & invalid method.
	expectFatal(t, func(tb testing.TB) { k.DoRequest(tb, http.MethodPost, "/api/v1/health", nil, "", nil, make(chan int)) })
	expectFatal(t, func(tb testing.TB) { k.DoRequest(tb, "BAD METHOD", "/api/v1/health", nil, "", nil, nil) })
	expectFatal(t, func(tb testing.TB) { k.DoRequest(tb, http.MethodGet, "http://127.0.0.1:1/unreachable", nil, "", nil, nil) })
}

func TestTestKernel_Probes_SpacePolicyUpdate_AndMountErrors(t *testing.T) {
	k := NewTestKernel(t)

	// Exercise liveness & readiness probes wired into opsProbe.
	for _, path := range []string{"/api/v1/health", "/api/v1/healthz", "/api/v1/readyz"} {
		resp, _ := k.DoRequest(t, http.MethodGet, path, nil, "", nil, nil)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET %s expected 200, got %d", path, resp.StatusCode)
		}
	}

	// Exercise SetSpaceModelPolicy callback on spaces handler + duplicate CreateSpace/CreateUser/GrantSpaceAccess error paths.
	sp := k.CreateSpace(t, "space-policy-upd", "Policy Upd")
	resp, raw := k.AuthRequest(t, k.Owner, http.MethodPatch, "/api/v1/spaces/"+sp.Slug, map[string]any{
		"model_policy": "local_only",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("PATCH space model_policy expected 200, got %d: %s", resp.StatusCode, raw)
	}
	expectFatal(t, func(tb testing.TB) { k.CreateSpace(tb, sp.Slug, "Dup Space") })
	expectFatal(t, func(tb testing.TB) { k.CreateUser(tb, k.Owner.User.Username, "dup@x.test", "Pass!2026", "member") })
	expectFatal(t, func(tb testing.TB) { k.GrantSpaceAccess(tb, "nonexistent-space", k.Owner.User.ID, "read") })

	// MountPlugin error branches: invalid manifest, failing Apply, and duplicate active plugin.
	badManifestPlug := inlinePlugin{manifest: extsdk.ManifestV2{Slug: ""}}
	expectFatal(t, func(tb testing.TB) { k.MountPlugin(tb, badManifestPlug) })

	failingPlug := inlinePlugin{
		manifest: extsdk.ManifestV2{
			SchemaVersion: extsdk.SchemaVersionV2,
			ID:            "com.test.ext-fail-apply",
			Slug:          "ext-fail-apply",
			Version:       "1.0.0",
			Name:          map[string]string{"en": "Fail"},
			License:       "Apache-2.0",
			Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierInProcess, Transport: extsdk.TransportBuiltin},
		},
		applyFn: func(*extruntime.Scope) error { return os.ErrInvalid },
	}
	expectFatal(t, func(tb testing.TB) { k.MountPlugin(tb, failingPlug) })

	okPlug := inlinePlugin{
		manifest: extsdk.ManifestV2{
			SchemaVersion: extsdk.SchemaVersionV2,
			ID:            "com.test.ext-dup-active",
			Slug:          "ext-dup-active",
			Version:       "1.0.0",
			Name:          map[string]string{"en": "Dup"},
			License:       "Apache-2.0",
			Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierInProcess, Transport: extsdk.TransportBuiltin},
		},
	}
	k.MountPlugin(t, okPlug)
	expectFatal(t, func(tb testing.TB) { k.MountPlugin(tb, okPlug) })
	k.UnmountPlugin(t, "ext-dup-active")
}
