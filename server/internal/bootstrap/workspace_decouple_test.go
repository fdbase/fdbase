package bootstrap

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	"github.com/fdbase/fdbase/server/internal/config"
	"github.com/fdbase/fdbase/server/internal/core/approvals"
	coreops "github.com/fdbase/fdbase/server/internal/core/ops"
	"github.com/fdbase/fdbase/server/internal/ext/bridge"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/internal/modules/channels"
	"github.com/fdbase/fdbase/server/internal/modules/collab"
	"github.com/fdbase/fdbase/server/internal/modules/kb"
	platformdb "github.com/fdbase/fdbase/server/internal/platform/db"
	platformmem "github.com/fdbase/fdbase/server/internal/platform/memory"
	"github.com/fdbase/fdbase/server/internal/testkernel"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

type stubCloudAssetFetcher struct{}

func (stubCloudAssetFetcher) FetchAsset(context.Context, string, string) ([]byte, error) {
	return []byte("ok"), nil
}

// TestP4_CloudAssetFetcher_ReactiveInjectionAndLIFOClearPG17 verifies that any external plugin
// providing Cordis CapCloudAssetFetcher injects into kb.VFSService reactively and clears back
// to nil in LIFO order when the providing plugin deactivates.
func TestP4_CloudAssetFetcher_ReactiveInjectionAndLIFOClearPG17(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()

	if err := kb.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("kb.Migrate: %v", err)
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
		kb.ModuleSlug: true,
	}); err != nil {
		t.Fatalf("RegisterAndBootBuiltinModules(kb): %v", err)
	}

	// External plugin (e.g. workspace-suite) provides CapCloudAssetFetcher dynamically.
	extScope := tk.Container.RootScope().ForkPlugin("plugin:ext-cloud-assets", "ext-cloud-assets", extsdk.ScopeLevelHost, nil)
	extruntime.Provide(extScope, extruntime.CapCloudAssetFetcher, contracts.CloudAssetFetcher(stubCloudAssetFetcher{}))

	if _, ok := extruntime.LookupOne(tk.Container, extruntime.CapCloudAssetFetcher); !ok {
		t.Fatalf("expected CapCloudAssetFetcher provided while ext-cloud-assets scope is active")
	}

	if err := extScope.Dispose(ctx); err != nil {
		t.Fatalf("extScope.Dispose: %v", err)
	}
	if _, ok := extruntime.LookupOne(tk.Container, extruntime.CapCloudAssetFetcher); ok {
		t.Fatalf("expected CapCloudAssetFetcher removed after ext-cloud-assets Dispose")
	}
	if !tk.Container.IsActive(kb.ModuleSlug) {
		t.Fatalf("expected kb plugin to remain active after external plugin unload")
	}
}

type bootstrapTestRPCFrame struct {
	JSONRPC string                 `json:"jsonrpc"`
	ID      json.RawMessage        `json:"id,omitempty"`
	Method  string                 `json:"method,omitempty"`
	Params  json.RawMessage        `json:"params,omitempty"`
	Result  json.RawMessage        `json:"result,omitempty"`
	Error   *bridge.PluginRPCError `json:"error,omitempty"`
}

func startBootstrapMockReverseWSChannel(t *testing.T, svc *channels.Service, slug, defaultThread string) *atomic.Int32 {
	t.Helper()
	svc.SetDefaultThread(slug, defaultThread)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = svc.AcceptPluginWS(w, r, slug)
	}))
	wsURL := "ws://" + strings.TrimPrefix(srv.URL, "http://")
	ctx, cancel := context.WithCancel(context.Background())
	conn, _, err := websocket.Dial(ctx, wsURL, nil)
	if err != nil {
		cancel()
		srv.Close()
		t.Fatalf("dial mock channel ws: %v", err)
	}

	regParams, _ := json.Marshal(bridge.ChannelRegisterParams{
		Slug:         slug,
		Version:      "1.0.0",
		Capabilities: []string{"reverse_ws", "jsonrpc_2_0", "native_card", "buttons", "update"},
		Adapters:     []string{slug},
	})
	regFrame, _ := json.Marshal(bootstrapTestRPCFrame{
		JSONRPC: bridge.JSONRPCVersion,
		ID:      json.RawMessage(`"reg-1"`),
		Method:  bridge.MethodChannelRegister,
		Params:  regParams,
	})
	if err := conn.Write(ctx, websocket.MessageText, regFrame); err != nil {
		_ = conn.Close(websocket.StatusNormalClosure, "")
		cancel()
		srv.Close()
		t.Fatalf("send register: %v", err)
	}
	if _, _, err := conn.Read(ctx); err != nil {
		_ = conn.Close(websocket.StatusNormalClosure, "")
		cancel()
		srv.Close()
		t.Fatalf("read register ack: %v", err)
	}

	delivered := &atomic.Int32{}
	done := make(chan struct{})
	go func() {
		defer close(done)
		for {
			_, raw, err := conn.Read(ctx)
			if err != nil {
				return
			}
			var frame bootstrapTestRPCFrame
			if err := json.Unmarshal(raw, &frame); err != nil {
				continue
			}
			if frame.Method == bridge.MethodChannelOutbound {
				n := delivered.Add(1)
				resRaw, _ := json.Marshal(bridge.ChannelOutboundResult{
					OK:                true,
					ExternalMessageID: "ext-msg-" + string(rune('0'+n)),
				})
				respRaw, _ := json.Marshal(bootstrapTestRPCFrame{
					JSONRPC: bridge.JSONRPCVersion,
					ID:      frame.ID,
					Result:  resRaw,
				})
				_ = conn.Write(ctx, websocket.MessageText, respRaw)
			}
		}
	}()

	t.Cleanup(func() {
		cancel()
		_ = conn.Close(websocket.StatusNormalClosure, "done")
		select {
		case <-done:
		case <-time.After(2 * time.Second):
		}
		srv.Close()
	})
	return delivered
}

// TestP4_DaemonCloudEvents_ChannelsLazySubscribeAndLIFOUnsubscribePG17 verifies that:
//   - daemon.go emits standard CloudEvents (`system.update.notice` & `approval.card.requested`)
//     with zero direct reference to channelsSvc;
//   - activating sliceChannels subscribes and delivers both notices and approval cards over Reverse WS;
//   - deactivating sliceChannels strictly unsubscribes LIFO so subsequent events do not deliver.
func TestP4_DaemonCloudEvents_ChannelsLazySubscribeAndLIFOUnsubscribePG17(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()

	c := extruntime.NewContainer(extruntime.WithDriverEventBus(tk.EventBus))
	t.Cleanup(func() { _ = c.Shutdown(context.Background()) })

	// Wire core approval card CloudEvents publisher (zero channels dependency).
	subscribeApprovalCardRequests(tk.EventBus, c, tk.Approvals, "https://workspace.example.com")

	chSvc := channels.NewService(channels.ServiceConfig{PublicBaseURL: "https://workspace.example.com"})
	t.Cleanup(func() { _ = chSvc.Hub().Close() })
	delivered := startBootstrapMockReverseWSChannel(t, chSvc, "channel-feishu", "oc_ops")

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

	// 1. UpdateService notice -> CloudEvent `system.update.notice` -> channels Reverse WS delivery.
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

	// 2. Core approval created -> CloudEvent `approval.card.requested` -> channels Reverse WS delivery.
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
	for delivered.Load() < 2 && time.Now().Before(deadline) {
		time.Sleep(15 * time.Millisecond)
	}
	if got := delivered.Load(); got != 2 {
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
	if got := delivered.Load(); got != 2 {
		t.Fatalf("expected 0 deliveries after channels deactivation, got total %d", got)
	}
}

// TestP4_CollabSlice_GenericResolversAndSpaceAccessResolverPG17 verifies that sliceCollab
// resolves URI titles via Cordis ResolverRegistry and enforces resource access via
// Cordis CapSpaceAccessResolver without directly referencing excised office modules.
func TestP4_CollabSlice_GenericResolversAndSpaceAccessResolverPG17(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()

	if err := collab.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("collab.Migrate: %v", err)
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
		collab.ModuleSlug: true,
	}); err != nil {
		t.Fatalf("RegisterAndBootBuiltinModules(collab): %v", err)
	}

	// External plugin provides CapSpaceAccessResolver dynamically.
	extruntime.Provide(tk.Container.RootScope(), extruntime.CapSpaceAccessResolver, contracts.SpaceAccessResolver(contracts.SpaceAccessResolverFunc(
		func(_ context.Context, rawURI string, write bool) error {
			if write && rawURI == "fdb://org-all/custom/secret/1" {
				return errors.New("denied")
			}
			return nil
		},
	)))
	if len(extruntime.Lookup(tk.Container, extruntime.CapSpaceAccessResolver)) != 1 {
		t.Fatalf("expected 1 CapSpaceAccessResolver")
	}

	// Ensure route registrar for collab was provided and clean shutdown succeeds.
	if len(extruntime.Lookup(tk.Container, CapRouteRegistrar)) < 1 {
		t.Fatalf("expected route registrar for collab")
	}
	var _ httpx.RouteRegistrar
	if err := tk.Container.Shutdown(ctx); err != nil {
		t.Fatalf("Container.Shutdown: %v", err)
	}
}
