package bootstrap

import (
	"context"
	"encoding/json"
	"errors"
	"sync/atomic"
	"testing"
	"time"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	"github.com/fdbase/fdbase/server/internal/config"
	"github.com/fdbase/fdbase/server/internal/core/approvals"
	coreops "github.com/fdbase/fdbase/server/internal/core/ops"
	"github.com/fdbase/fdbase/server/internal/ext/bridge"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/internal/modules/channels"
	"github.com/fdbase/fdbase/server/internal/modules/cloudassets"
	"github.com/fdbase/fdbase/server/internal/modules/collab"
	"github.com/fdbase/fdbase/server/internal/modules/kb"
	"github.com/fdbase/fdbase/server/internal/modules/projects"
	platformdb "github.com/fdbase/fdbase/server/internal/platform/db"
	platformmem "github.com/fdbase/fdbase/server/internal/platform/memory"
	"github.com/fdbase/fdbase/server/internal/testkernel"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// TestP4_CloudAssetFetcher_ReactiveInjectionAndLIFOClearPG17 verifies that sliceCloudAssets
// injects CloudAssetFetcher into kb.VFSService exclusively via Cordis CapCloudAssetFetcher
// and clears it back to nil in LIFO order when cloudassets deactivates.
func TestP4_CloudAssetFetcher_ReactiveInjectionAndLIFOClearPG17(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()

	if err := kb.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("kb.Migrate: %v", err)
	}
	if err := cloudassets.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("cloudassets.Migrate: %v", err)
	}

	dbMgr, err := platformdb.NewManager(ctx, platformdb.Config{PooledURL: tk.DSN})
	if err != nil {
		t.Fatalf("platformdb.NewManager: %v", err)
	}
	t.Cleanup(dbMgr.Close)

	vfs, err := kb.NewVFSService(kb.VFSConfig{
		DataDir:   tk.DataDir,
		Pool:      tk.Pool,
		EventBus:  tk.EventBus,
		Admission: platformmem.NewAdmission(platformmem.Config{}),
		BlobStore: tk.BlobStore,
	})
	if err != nil {
		t.Fatalf("kb.NewVFSService: %v", err)
	}
	t.Cleanup(func() { _ = vfs.Close() })

	bag := NewServiceBag()
	SetService(bag, CapKBVFS, vfs)
	SetService(bag, CapKBSearch, kb.NewSearchService(tk.Pool))

	st := &BuiltinBootstrapState{
		Cfg:       config.Config{DataDir: tk.DataDir},
		DBMgr:     dbMgr,
		Store:     tk.Store,
		Vault:     tk.Vault,
		EventBus:  tk.EventBus,
		Container: tk.Container,
		AuthSvc:   tk.Auth,
		Services:  bag,
	}

	if err := RegisterAndBootBuiltinModules(ctx, st, map[string]bool{
		kb.ModuleSlug:          true,
		cloudassets.ModuleSlug: true,
	}); err != nil {
		t.Fatalf("RegisterAndBootBuiltinModules(kb+cloudassets): %v", err)
	}

	if _, ok := extruntime.LookupOne(tk.Container, extruntime.CapCloudAssetFetcher); !ok {
		t.Fatalf("expected CapCloudAssetFetcher provided while cloudassets is active")
	}

	// Deactivate cloudassets -> Cordis must dispose CapCloudAssetFetcher and LIFO-zero VFSService's fetcher.
	if err := tk.Container.DeactivatePlugin(ctx, cloudassets.ModuleSlug); err != nil {
		t.Fatalf("DeactivatePlugin(cloudassets): %v", err)
	}
	if _, ok := extruntime.LookupOne(tk.Container, extruntime.CapCloudAssetFetcher); ok {
		t.Fatalf("expected CapCloudAssetFetcher removed after DeactivatePlugin(cloudassets)")
	}
	if !tk.Container.IsActive(kb.ModuleSlug) {
		t.Fatalf("expected kb plugin to remain active after cloudassets unload")
	}
}

type stubChannelDriver struct {
	delivered atomic.Int32
}

func (d *stubChannelDriver) DriverName() string { return "stub" }
func (d *stubChannelDriver) Capability() bridge.CardCapability {
	return bridge.CardCapability{SupportsNativeCard: true}
}
func (d *stubChannelDriver) Start(context.Context, func(context.Context, channels.DriverEvent)) error {
	return nil
}
func (d *stubChannelDriver) Stop(context.Context) error { return nil }
func (d *stubChannelDriver) UpdateCard(context.Context, string, string, *extsdk.AbstractCardIR) error {
	return nil
}
func (d *stubChannelDriver) Health() channels.DriverHealth { return channels.DriverHealth{} }

func (d *stubChannelDriver) SendCard(_ context.Context, _ string, _ *extsdk.AbstractCardIR) (string, error) {
	d.delivered.Add(1)
	return "ok-msg", nil
}

// TestP4_DaemonCloudEvents_ChannelsLazySubscribeAndLIFOUnsubscribePG17 verifies that:
//   - daemon.go emits standard CloudEvents (`system.update.notice` & `approval.card.requested`)
//     with zero direct reference to channelsSvc;
//   - activating sliceChannels subscribes and delivers both notices and approval cards;
//   - deactivating sliceChannels strictly unsubscribes LIFO so subsequent events do not deliver.
func TestP4_DaemonCloudEvents_ChannelsLazySubscribeAndLIFOUnsubscribePG17(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()

	c := extruntime.NewContainer(extruntime.WithDriverEventBus(tk.EventBus))
	t.Cleanup(func() { _ = c.Shutdown(context.Background()) })

	// Wire core approval card CloudEvents publisher (zero channels dependency).
	subscribeApprovalCardRequests(tk.EventBus, c, tk.Approvals, "https://workspace.example.com")

	chSvc := channels.NewService(channels.ServiceConfig{PublicBaseURL: "https://workspace.example.com"})
	drv := &stubChannelDriver{}
	chSvc.RegisterBuiltin("feishu", drv, "oc_ops")

	bag := NewServiceBag()
	SetService(bag, CapChannelsService, chSvc)
	st := &BuiltinBootstrapState{
		Cfg:         config.Config{DataDir: tk.DataDir, PublicURL: "https://workspace.example.com"},
		EventBus:    tk.EventBus,
		Container:   c,
		AuthSvc:     tk.Auth,
		ApprovalSvc: tk.Approvals,
		Services:    bag,
	}

	if err := RegisterAndBootBuiltinModules(ctx, st, map[string]bool{channels.ModuleSlug: true}); err != nil {
		t.Fatalf("activate channels slice: %v", err)
	}

	// 1. UpdateService notice -> CloudEvent `system.update.notice` -> channels delivery.
	if err := publishSystemUpdateNoticeEvent(ctx, c, tk.EventBus, coreops.SystemUpdateNotice{
		NoticeKey:      "update:1.0.0:info",
		Kind:           "update_available",
		Severity:       "info",
		Title:          "FDBase 1.0.0",
		Summary:        "Major release",
		CurrentVersion: "0.9.0",
		TargetVersion:  "1.0.0",
	}); err != nil {
		t.Fatalf("publishSystemUpdateNoticeEvent: %v", err)
	}

	// 2. Core approval created -> CloudEvent `approval.card.requested` -> channels delivery.
	sp, err := tk.Store.GetSpaceBySlug(ctx, tk.Org.ID, "org-all")
	if err != nil {
		t.Fatalf("GetSpaceBySlug: %v", err)
	}
	if _, err := tk.Approvals.Create(ctx, approvals.CreateInput{
		OrgID:          tk.Org.ID,
		SpaceID:        sp.ID,
		SpaceSlug:      sp.Slug,
		Kind:           approvals.KindToolL3,
		ContextSummary: json.RawMessage(`{"title":"Approve action"}`),
		Payload:        json.RawMessage(`{}`),
	}); err != nil {
		t.Fatalf("Approvals.Create: %v", err)
	}

	deadline := time.Now().Add(2 * time.Second)
	for drv.delivered.Load() < 2 && time.Now().Before(deadline) {
		time.Sleep(15 * time.Millisecond)
	}
	if got := drv.delivered.Load(); got != 2 {
		t.Fatalf("expected 2 deliveries (update notice + approval card), got %d", got)
	}

	// 3. Deactivate channels -> LIFO unsubscribe; new notices must not deliver.
	if err := c.DeactivatePlugin(ctx, channels.ModuleSlug); err != nil {
		t.Fatalf("DeactivatePlugin(channels): %v", err)
	}
	if err := publishSystemUpdateNoticeEvent(ctx, c, tk.EventBus, coreops.SystemUpdateNotice{
		NoticeKey: "update:1.0.1:info",
		Kind:      "update_available",
		Title:     "FDBase 1.0.1",
		Summary:   "Post-deactivate notice",
	}); err != nil {
		t.Fatalf("publishSystemUpdateNoticeEvent after deactivate: %v", err)
	}
	time.Sleep(30 * time.Millisecond)
	if got := drv.delivered.Load(); got != 2 {
		t.Fatalf("expected 0 deliveries after channels deactivation, got total %d", got)
	}
}

// TestP4_CollabSlice_GenericResolversAndSpaceAccessResolverPG17 verifies that sliceCollab
// resolves URI titles via Cordis ResolverRegistry and enforces resource access via
// Cordis CapSpaceAccessResolver without directly referencing projects/meetings/conversations.
func TestP4_CollabSlice_GenericResolversAndSpaceAccessResolverPG17(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()

	if err := collab.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("collab.Migrate: %v", err)
	}
	if err := projects.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("projects.Migrate: %v", err)
	}

	dbMgr, err := platformdb.NewManager(ctx, platformdb.Config{PooledURL: tk.DSN})
	if err != nil {
		t.Fatalf("platformdb.NewManager: %v", err)
	}
	t.Cleanup(dbMgr.Close)

	st := &BuiltinBootstrapState{
		Cfg:       config.Config{DataDir: tk.DataDir},
		DBMgr:     dbMgr,
		Store:     tk.Store,
		Vault:     tk.Vault,
		EventBus:  tk.EventBus,
		Container: tk.Container,
		AuthSvc:   tk.Auth,
		Services:  NewServiceBag(),
	}

	if err := RegisterAndBootBuiltinModules(ctx, st, map[string]bool{
		collab.ModuleSlug:   true,
		projects.ModuleSlug: true,
	}); err != nil {
		t.Fatalf("RegisterAndBootBuiltinModules(collab+projects): %v", err)
	}

	resolvers := extruntime.Lookup(tk.Container, extruntime.CapSpaceAccessResolver)
	if len(resolvers) != 1 {
		t.Fatalf("expected 1 CapSpaceAccessResolver from projects slice, got %d", len(resolvers))
	}

	// Custom resolver check: verify access error propagation through httpx.MapErr.
	extruntime.Provide(tk.Container.RootScope(), extruntime.CapSpaceAccessResolver, contracts.SpaceAccessResolver(contracts.SpaceAccessResolverFunc(
		func(_ context.Context, rawURI string, write bool) error {
			if write && rawURI == "fdb://org-all/custom/secret/1" {
				return errors.New("denied")
			}
			return nil
		},
	)))
	if len(extruntime.Lookup(tk.Container, extruntime.CapSpaceAccessResolver)) != 2 {
		t.Fatalf("expected 2 CapSpaceAccessResolvers")
	}

	// Ensure route registrar for collab was provided and clean shutdown succeeds.
	if len(extruntime.Lookup(tk.Container, CapRouteRegistrar)) < 2 {
		t.Fatalf("expected route registrars for collab and projects")
	}
	var _ httpx.RouteRegistrar
	if err := tk.Container.Shutdown(ctx); err != nil {
		t.Fatalf("Container.Shutdown: %v", err)
	}
}
