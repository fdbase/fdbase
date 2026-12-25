package testkernel

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fdbase/fdbase/server/internal/core/approvals"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestMain(m *testing.M) {
	code := m.Run()
	CleanupTemplates()
	os.Exit(code)
}

type stubFatal struct{ msg string }

type spyTB struct {
	testing.TB
	failedMsg string
}

func (s *spyTB) Helper() {}
func (s *spyTB) Fatal(args ...any) {
	s.failedMsg = fmt.Sprint(args...)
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

	// UnmountPlugin fails fast when a plugin's Scope.Defer cleanup returns an error.
	badDisposePlug := inlinePlugin{
		manifest: extsdk.ManifestV2{
			SchemaVersion: extsdk.SchemaVersionV2,
			ID:            "com.test.ext-bad-dispose",
			Slug:          "ext-bad-dispose",
			Version:       "1.0.0",
			Name:          map[string]string{"en": "BadDispose"},
			License:       "Apache-2.0",
			Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierInProcess, Transport: extsdk.TransportBuiltin},
		},
		applyFn: func(s *extruntime.Scope) error {
			s.Defer(func(context.Context) error { return errors.New("dispose boom") })
			return nil
		},
	}
	k.MountPlugin(t, badDisposePlug)
	expectFatal(t, func(tb testing.TB) { k.UnmountPlugin(tb, "ext-bad-dispose") })
	_ = k.Container.Unregister("ext-bad-dispose")

	// Exercise bootstrapDefaultOwner (already bootstrapped -> 409) & loginActor (bad password -> 401).
	expectFatal(t, func(tb testing.TB) { k.bootstrapDefaultOwner(tb) })
	expectFatal(t, func(tb testing.TB) { k.loginActor(tb, k.Owner.User, "wrong-password-123") })

	// Exercise ApprovalHooks bridge edge paths: invalid JSON payload & nil DecidedAt.
	hookCh := make(chan struct{}, 1)
	ahID, _ := k.Container.ApprovalHooks().Register("ext-hook", hookFunc{
		fn: func(context.Context, extsdk.ApprovalEvent) error {
			select {
			case hookCh <- struct{}{}:
			default:
			}
			return nil
		},
	})
	_ = k.EventBus.Publish(context.Background(), drivers.Event{
		Type:   approvals.EventApprovalDecided,
		Source: "testkernel",
		Data:   json.RawMessage(`{invalid`),
	})
	_ = k.EventBus.Publish(context.Background(), drivers.Event{
		Type:   approvals.EventApprovalDecided,
		Source: "testkernel",
		Data:   json.RawMessage(`{"approval_id":"00000000-0000-0000-0000-000000000001","kind":"k","status":"approved"}`),
	})
	select {
	case <-hookCh:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for ApprovalHooks bridge dispatch")
	}
	k.Container.ApprovalHooks().Unregister(ahID)

	// Exercise GetSecret decrypt failure on corrupted ciphertext + Authorize DB error (canceled ctx) + SpaceRoot MkdirAll failure.
	if f, ok := k.KernelFacade.(*tkKernelFacade); ok {
		f.secMu.Lock()
		f.secrets["corrupt-key"] = "not-valid-ciphertext"
		f.secMu.Unlock()
		if _, err := f.GetSecret(context.Background(), "corrupt-key"); err == nil {
			t.Fatal("expected GetSecret decrypt error on corrupted ciphertext")
		}
		// Authorize error path when CanAccessSpace fails (canceled context for a non-owner member).
		cCtx, cCancel := context.WithCancel(context.Background())
		cCancel()
		cCtx = auth.WithPrincipal(cCtx, auth.Principal{User: auth.User{
			ID:       "00000000-0000-0000-0000-000000000001",
			OrgID:    k.Org.ID,
			Username: "member-canceled",
			Role:     auth.RoleMember,
		}})
		if _, err := f.Authorize(cCtx, sp.ID, "vfs:read"); err == nil {
			t.Fatal("expected Authorize error on canceled context")
		}
		// SpaceRoot MkdirAll error when dataDir is a regular file.
		blockerFile := filepath.Join(t.TempDir(), "not-a-dir")
		_ = os.WriteFile(blockerFile, []byte("x"), 0o600)
		badFSFacade := &tkKernelFacade{dataDir: blockerFile, roots: map[string]*os.Root{}}
		if _, err := badFSFacade.SpaceRoot(context.Background(), "sp-blocked"); err == nil {
			t.Fatal("expected SpaceRoot MkdirAll error when dataDir is a file")
		}
	}
}

type hookFunc struct {
	fn func(context.Context, extsdk.ApprovalEvent) error
}

func (h hookFunc) HandlesApprovalKind(string) bool { return true }
func (h hookFunc) OnApprovalDecided(ctx context.Context, e extsdk.ApprovalEvent) error {
	return h.fn(ctx, e)
}

func TestTemplateDB_ParallelBoots_Fallback_StaleReap_AndZeroLeaks(t *testing.T) {
	dsn := resolvePGDSN(t)
	ctx := context.Background()

	// 1. Helper edge branches: pgServerKey, isProcessAlive, connectDBPool, getOrCreate, cachedPing.
	if got := pgServerKey("://bad url"); got != "://bad url" {
		t.Fatalf("pgServerKey invalid = %q", got)
	}
	if !isProcessAlive(os.Getpid()) || isProcessAlive(0) || isProcessAlive(99999999) {
		t.Fatal("isProcessAlive mismatch")
	}
	if _, err := connectDBPool(ctx, "://bad", "db", 2); err == nil {
		t.Fatal("expected connectDBPool invalid URL error")
	}
	if _, err := connectDBPool(ctx, "postgres://user:pass@127.0.0.1:5435/db?sslmode=bogus", "db", 2); err == nil {
		t.Fatal("expected connectDBPool invalid sslmode error")
	}
	if _, err := tkTemplates.getOrCreate(ctx, "postgres://user:pass@127.0.0.1:5435/db?sslmode=bogus"); err == nil {
		t.Fatal("expected getOrCreate ParseConfig error")
	}
	if _, err := tkTemplates.getOrCreate(ctx, "postgres://bad:bad@127.0.0.1:1/nope?sslmode=disable"); err == nil {
		t.Fatal("expected getOrCreate ping error")
	}
	if err := pingPG("postgres://user:pass@127.0.0.1:5435/db?sslmode=bogus"); err == nil {
		t.Fatal("expected pingPG ParseConfig error")
	}
	if hit, _ := tkTemplates.cachedPing("postgres://uncached@127.0.0.1:1/x"); hit {
		t.Fatal("expected cachedPing miss for unknown server")
	}
	// Exercise dropped-entry error branches on ensureCoreTemplate, ensureBootstrappedTemplate, drop idempotency, cachedPing, and createTempPGDB.
	droppedEntry := &pgTemplateEntry{dropped: true}
	droppedEntry.drop() // idempotent when already dropped
	if _, err := droppedEntry.ensureCoreTemplate(ctx); err == nil {
		t.Fatal("expected ensureCoreTemplate error on dropped entry")
	}
	if _, _, err := (&pgTemplateEntry{dropped: true}).ensureBootstrappedTemplate(ctx); err == nil {
		t.Fatal("expected ensureBootstrappedTemplate error when core fails")
	}
	expectFatal(t, func(tb testing.TB) {
		createTempPGDB(tb, "postgres://bad:bad@127.0.0.1:1/nope?sslmode=disable", "fdbase_tk", false)
	})
	tkTemplates.mu.Lock()
	tkTemplates.entries["postgres://dropped-test@127.0.0.1:1"] = droppedEntry
	tkTemplates.mu.Unlock()
	if hit, _ := tkTemplates.cachedPing("postgres://dropped-test@127.0.0.1:1/x"); hit {
		t.Fatal("expected cachedPing miss for dropped entry")
	}
	expectFatal(t, func(tb testing.TB) {
		createTempPGDB(tb, "postgres://dropped-test@127.0.0.1:1/x", "fdbase_tk", false)
	})
	tkTemplates.mu.Lock()
	delete(tkTemplates.entries, "postgres://dropped-test@127.0.0.1:1")
	tkTemplates.mu.Unlock()

	// 2. Parallel NewTestKernel(t) boots under -race sharing the process-scoped PG17 templates.
	// Warm the template once first, then boot 4 kernels concurrently in parallel subtests.
	warmStart := time.Now()
	warmK := NewTestKernel(t)
	warmK.AssertZeroL3Tables(t)
	t.Logf("warm/initial NewTestKernel boot: %v", time.Since(warmStart))

	var (
		mu      sync.Mutex
		dbNames = map[string]bool{warmK.DBName: true}
		total   time.Duration
	)
	t.Run("parallel-group", func(t *testing.T) {
		for i := 0; i < 4; i++ {
			idx := i
			t.Run(fmt.Sprintf("worker-%d", idx), func(t *testing.T) {
				t.Parallel()
				start := time.Now()
				var k *TestKernel
				if idx == 3 {
					k = NewTestKernel(t, WithSkipBootstrap())
				} else {
					k = NewTestKernel(t)
				}
				elapsed := time.Since(start)
				k.AssertZeroL3Tables(t)
				if idx != 3 {
					sp := k.CreateSpace(t, fmt.Sprintf("par-sp-%d", idx), fmt.Sprintf("Parallel %d", idx))
					if sp.ID == "" {
						t.Fatal("expected created space ID")
					}
				}
				mu.Lock()
				if dbNames[k.DBName] {
					t.Errorf("duplicate DBName %q across parallel TestKernels", k.DBName)
				}
				dbNames[k.DBName] = true
				total += elapsed
				mu.Unlock()
			})
		}
	})
	t.Logf("4 parallel NewTestKernel boots avg wall time: %v", total/4)

	// 3. Clean fallback path when CREATE DATABASE ... TEMPLATE fails (exercises runCoreMigrations + bootstrapDefaultOwner).
	t.Run("template-fallback", func(t *testing.T) {
		tkTemplates.mu.Lock()
		tkTemplates.forceTemplateFail = true
		tkTemplates.mu.Unlock()
		defer func() {
			tkTemplates.mu.Lock()
			tkTemplates.forceTemplateFail = false
			tkTemplates.mu.Unlock()
		}()

		fbK := NewTestKernel(t)
		fbK.AssertZeroL3Tables(t)
		if fbK.Owner.Cookie == nil || fbK.Owner.BearerToken == "" {
			t.Fatal("fallback NewTestKernel missing bootstrapped Owner")
		}
		resp, _ := fbK.AuthRequest(t, fbK.Owner, http.MethodGet, "/api/v1/spaces", nil)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("fallback Owner GET /api/v1/spaces = %d", resp.StatusCode)
		}
	})

	// 4. Stale dead-PID template reaping + dropTempPGDB fallback + CleanupTemplates zero-leak verification.
	entry, err := tkTemplates.getOrCreate(ctx, dsn)
	if err != nil {
		t.Fatalf("getOrCreate: %v", err)
	}
	const staleDB = "fdbase_tk_tpl_99999999_deadbeef"
	_, _ = entry.adminPool.Exec(ctx, fmt.Sprintf(`DROP DATABASE IF EXISTS %s WITH (FORCE)`, staleDB))
	if _, err := entry.adminPool.Exec(ctx, fmt.Sprintf(`CREATE DATABASE %s`, staleDB)); err != nil {
		t.Fatalf("create synthetic stale template %s: %v", staleDB, err)
	}
	defer dropTempPGDB(nil, dsn, staleDB)
	reapStaleTemplates(ctx, nil) // nil-safe
	reapStaleTemplates(ctx, entry.adminPool)
	var staleExists bool
	if err := entry.adminPool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM pg_catalog.pg_database WHERE datname = $1)`, staleDB).Scan(&staleExists); err != nil {
		t.Fatalf("check stale template dropped: %v", err)
	}
	if staleExists {
		t.Fatalf("expected reapStaleTemplates to drop dead-PID template %s", staleDB)
	}

	// Exercise dropTempPGDB fallback connection path, buildTemplateDB auto-drop on populate error,
	// runCoreMigrations canceled-context error, and AssertZeroL3Tables + readyz on closed pool.
	dropTempPGDB(nil, dsn, "fdbase_tk_nonexistent_drop_check")
	dropTempPGDB(nil, "://bad-dsn", "fdbase_tk_nonexistent_drop_check")

	const failPopDB = "fdbase_tk_tpl_failpop_check"
	if err := entry.buildTemplateDB(ctx, failPopDB, fmt.Sprintf(`CREATE DATABASE %s`, failPopDB), func(*pgxpool.Pool) error {
		return errors.New("synthetic populate fail")
	}); err == nil {
		t.Fatal("expected buildTemplateDB populate error")
	}
	var failPopExists bool
	if err := entry.adminPool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM pg_catalog.pg_database WHERE datname = $1)`, failPopDB).Scan(&failPopExists); err != nil || failPopExists {
		t.Fatalf("expected failed buildTemplateDB to auto-drop %s (exists=%v err=%v)", failPopDB, failPopExists, err)
	}
	if err := (&pgTemplateEntry{dropped: true}).buildTemplateDB(ctx, "x", "CREATE DATABASE x", func(*pgxpool.Pool) error { return nil }); err == nil {
		t.Fatal("expected buildTemplateDB error on dropped entry")
	}
	canceledCtx, cancelNow := context.WithCancel(ctx)
	cancelNow()
	expectFatal(t, func(tb testing.TB) { runCoreMigrations(tb, canceledCtx, warmK.Pool) })
	if _, err := seedDefaultOwnerIntoDB(canceledCtx, warmK.Pool); err == nil {
		t.Fatal("expected seedDefaultOwnerIntoDB error on canceled ctx")
	}
	reapStaleTemplates(canceledCtx, entry.adminPool) // canceled query error path

	// Verify AssertZeroL3Tables rejects an empty public schema (0 tables).
	const emptyDB = "fdbase_tk_empty_schema_check"
	_, _ = entry.adminPool.Exec(ctx, fmt.Sprintf(`DROP DATABASE IF EXISTS %s WITH (FORCE)`, emptyDB))
	if _, err := entry.adminPool.Exec(ctx, fmt.Sprintf(`CREATE DATABASE %s`, emptyDB)); err != nil {
		t.Fatalf("create emptyDB: %v", err)
	}
	defer dropTempPGDB(nil, dsn, emptyDB)
	emptyPool, err := connectDBPool(ctx, dsn, emptyDB, 2)
	if err != nil {
		t.Fatalf("connect emptyDB: %v", err)
	}
	emptyTK := &TestKernel{Pool: emptyPool}
	if msg := expectFatal(t, func(tb testing.TB) { emptyTK.AssertZeroL3Tables(tb) }); !strings.Contains(msg, "found 0") {
		emptyPool.Close()
		t.Fatalf("expected AssertZeroL3Tables 0-table failure, got %q", msg)
	}
	emptyPool.Close()
	_, _ = entry.adminPool.Exec(ctx, fmt.Sprintf(`DROP DATABASE IF EXISTS %s WITH (FORCE)`, emptyDB))

	// Exercise ensureBootstrappedTemplate failure when core succeeds but boot clone fails on dropped entry.
	bootFailEntry := &pgTemplateEntry{dropped: true}
	bootFailEntry.coreOnce.Do(func() { bootFailEntry.coreName = "fake_core" })
	if _, _, err := bootFailEntry.ensureBootstrappedTemplate(ctx); err == nil {
		t.Fatal("expected ensureBootstrappedTemplate boot clone error")
	}

	// Verify /api/v1/readyz reports down & AssertZeroL3Tables fails cleanly when pool is closed.
	t.Run("closed-pool-probes", func(t *testing.T) {
		pk := NewTestKernel(t, WithSkipBootstrap())
		pk.Pool.Close()
		resp, _ := pk.DoRequest(t, http.MethodGet, "/api/v1/readyz", nil, "", nil, nil)
		if resp.StatusCode == http.StatusOK {
			t.Fatalf("expected /api/v1/readyz non-200 on closed pool, got %d", resp.StatusCode)
		}
		expectFatal(t, func(tb testing.TB) { pk.AssertZeroL3Tables(tb) })
	})

	// Facade nil defaultOrgID & SpaceRoot traversal + cache-hit edge branches.
	if f, ok := warmK.KernelFacade.(*tkKernelFacade); ok {
		emptyFacade := &tkKernelFacade{dataDir: warmK.DataDir, roots: map[string]*os.Root{}}
		if emptyFacade.resolveOrgID(ctx) != "" {
			t.Fatal("expected empty orgID when defaultOrgID nil")
		}
		for _, badSpace := range []string{"", " ", ".", "../evil", "a/b", `a\b`, "a\x00b"} {
			if _, err := f.SpaceRoot(ctx, badSpace); err == nil {
				t.Fatalf("expected SpaceRoot(%q) rejected", badSpace)
			}
		}
		if _, err := f.SpaceRoot(ctx, "valid-space-id"); err != nil {
			t.Fatalf("SpaceRoot first open: %v", err)
		}
		if _, err := f.SpaceRoot(ctx, "valid-space-id"); err != nil {
			t.Fatalf("SpaceRoot cached open: %v", err)
		}
	}

	// Verify CleanupTemplates() drops all fdbase_tk_tpl_* databases and leaves ZERO template leaks!
	CleanupTemplates()
	CleanupTemplates() // idempotent second call
	// Re-checking cachedPing after CleanupTemplates returns miss cleanly.
	if hit, _ := tkTemplates.cachedPing(dsn); hit {
		t.Fatal("expected cachedPing miss after CleanupTemplates")
	}

	checkPool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatalf("open verification pool: %v", err)
	}
	defer checkPool.Close()
	var tplRemaining int
	pidPrefix := fmt.Sprintf("fdbase_tk_tpl_%d_%%", os.Getpid())
	if err := checkPool.QueryRow(ctx, `SELECT count(*) FROM pg_catalog.pg_database WHERE datname LIKE $1`, pidPrefix).Scan(&tplRemaining); err != nil {
		t.Fatalf("count remaining template DBs: %v", err)
	}
	if tplRemaining != 0 {
		t.Fatalf("expected 0 remaining %s databases after CleanupTemplates, found %d", pidPrefix, tplRemaining)
	}
}
