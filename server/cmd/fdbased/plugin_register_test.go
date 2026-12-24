package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/api/httpx"
	apimeetings "github.com/realchendahuang/fdbase/server/internal/api/meetings"
	"github.com/realchendahuang/fdbase/server/internal/bootstrap"
	"github.com/realchendahuang/fdbase/server/internal/config"
	"github.com/realchendahuang/fdbase/server/internal/ext/contracts"
	"github.com/realchendahuang/fdbase/server/internal/ext/registry"
	extruntime "github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	extwire "github.com/realchendahuang/fdbase/server/internal/ext/wire"
	"github.com/realchendahuang/fdbase/server/internal/modules/agentrooms"
	"github.com/realchendahuang/fdbase/server/internal/modules/cloudassets"
	"github.com/realchendahuang/fdbase/server/internal/modules/collab"
	"github.com/realchendahuang/fdbase/server/internal/modules/conversations"
	"github.com/realchendahuang/fdbase/server/internal/modules/devstudio"
	"github.com/realchendahuang/fdbase/server/internal/modules/gitkb"
	"github.com/realchendahuang/fdbase/server/internal/modules/kb"
	"github.com/realchendahuang/fdbase/server/internal/modules/meetings"
	"github.com/realchendahuang/fdbase/server/internal/modules/projects"
	"github.com/realchendahuang/fdbase/server/internal/modules/refinery"
	"github.com/realchendahuang/fdbase/server/internal/modules/tables"
	"github.com/realchendahuang/fdbase/server/internal/modules/workflows"
	"github.com/realchendahuang/fdbase/server/internal/storage"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

func TestBuildReverseWSEndpointURL_ManifestValid(t *testing.T) {
	cases := []struct {
		name      string
		publicURL string
		port      string
		slug      string
		want      string
	}{
		{
			name:      "http public url converts to ws",
			publicURL: "http://127.0.0.1:18102",
			port:      "18102",
			slug:      "channel-all",
			want:      "ws://127.0.0.1:18102/api/v1/ext/channels/channel-all/ws",
		},
		{
			name:      "https public url with trailing slash converts to wss",
			publicURL: "https://box.fdbase.com/",
			port:      "8080",
			slug:      "channel-slack",
			want:      "wss://box.fdbase.com/api/v1/ext/channels/channel-slack/ws",
		},
		{
			name:      "empty public url falls back to loopback port",
			publicURL: "",
			port:      "18101",
			slug:      "channel-telegram",
			want:      "ws://127.0.0.1:18101/api/v1/ext/channels/channel-telegram/ws",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := bootstrap.BuildReverseWSEndpointURL(config.Config{
				PublicURL: tc.publicURL,
				Port:      tc.port,
			}, tc.slug)
			if got != tc.want {
				t.Fatalf("bootstrap.BuildReverseWSEndpointURL() = %q, want %q", got, tc.want)
			}
			m := &extsdk.Manifest{
				SchemaVersion: extsdk.SchemaVersionV1,
				ID:            "ext.channel." + tc.slug,
				Slug:          tc.slug,
				Version:       "0.3.0",
				Name:          map[string]string{"en": tc.slug},
				Description:   map[string]string{"en": "test"},
				License:       "Apache-2.0",
				Runtime: extsdk.RuntimeSpec{
					Tier:      extsdk.TierSidecar,
					Transport: extsdk.TransportReverseWS,
					Endpoint:  got,
				},
				Contributes: extsdk.Contributes{
					Channels: []extsdk.ChannelContribution{{Driver: "slack", SupportsCards: true, SupportsButtons: true}},
				},
			}
			if err := m.Validate(); err != nil {
				t.Fatalf("Manifest.Validate() rejected built endpoint %q: %v", got, err)
			}
		})
	}
}

func TestResolveEnabledBuiltinModules_ProfilesAndPatch(t *testing.T) {
	// minimal -> 0 business modules
	minMods, err := bootstrap.ResolveEnabledBuiltinModules(config.Config{Profile: config.ProfileMinimal})
	if err != nil {
		t.Fatalf("minimal profile: %v", err)
	}
	if len(minMods) != 0 {
		t.Fatalf("minimal profile expected 0 modules, got %+v", minMods)
	}

	// workspace -> projects + collab
	wsMods, err := bootstrap.ResolveEnabledBuiltinModules(config.Config{Profile: config.ProfileWorkspace})
	if err != nil {
		t.Fatalf("workspace profile: %v", err)
	}
	if !wsMods[projects.ModuleSlug] || !wsMods[collab.ModuleSlug] || wsMods[devstudio.ModuleSlug] {
		t.Fatalf("unexpected workspace modules: %+v", wsMods)
	}

	// enterprise -> all 17 builtin L3 modules (5 extracted foundation + 12 vertical bricks incl. kb-connectors, mod-calendar, ontology, connectors)
	entMods, err := bootstrap.ResolveEnabledBuiltinModules(config.Config{Profile: config.ProfileEnterprise})
	if err != nil {
		t.Fatalf("enterprise profile: %v", err)
	}
	if len(entMods) != 17 {
		t.Fatalf("enterprise profile expected 17 modules, got %d (%+v)", len(entMods), entMods)
	}

	// patch file overlay: minimal + enable ext-git
	patchPath := filepath.Join(t.TempDir(), "fdbase.patch.yaml")
	if err := os.WriteFile(patchPath, []byte("profile: minimal\nenable:\n  - ext-git\n"), 0o600); err != nil {
		t.Fatalf("write patch yaml: %v", err)
	}
	patched, err := bootstrap.ResolveEnabledBuiltinModules(config.Config{Profile: config.ProfileEnterprise, PatchFile: patchPath})
	if err != nil {
		t.Fatalf("patch overlay: %v", err)
	}
	if len(patched) != 1 || !patched[gitkb.ModuleSlug] {
		t.Fatalf("expected only git-kb enabled by patch, got %+v", patched)
	}
}

func TestCordisContainer_RegistersAndDisposesAll8Modules(t *testing.T) {
	c := extruntime.NewContainer()
	reg := registry.New()

	mods := []extsdk.Extension{
		agentrooms.NewModule(nil),
		workflows.NewModule(nil, nil, nil),
		projects.NewModule(nil, nil),
		collab.NewModule(nil, nil),
		meetings.NewModule(nil, nil),
		cloudassets.NewModule(cloudassets.ServiceConfig{}),
	}
	if g, err := gitkb.NewModule(gitkb.ServiceConfig{DataDir: t.TempDir()}); err == nil {
		mods = append(mods, g)
	} else {
		t.Fatalf("gitkb.NewModule: %v", err)
	}
	if d, err := devstudio.NewModule(devstudio.ServiceConfig{ArtifactsDir: t.TempDir()}); err == nil {
		mods = append(mods, d)
	} else {
		t.Fatalf("devstudio.NewModule: %v", err)
	}

	for _, mod := range mods {
		if err := mod.Init(context.Background(), map[string]any{"skip_migrate": true}); err != nil {
			t.Fatalf("module %s Init(skip_migrate=true) failed: %v", mod.Manifest().Slug, err)
		}
		sc := c.RootScope().Fork("module:"+mod.Manifest().Slug, extsdk.ScopeLevelHost)
		if err := reg.RegisterInScope(sc, mod); err != nil {
			t.Fatalf("RegisterInScope %s failed: %v", mod.Manifest().Slug, err)
		}
	}
	if got := len(reg.List()); got != 8 {
		t.Fatalf("expected 8 registered modules in extRegistry, got %d", got)
	}
	if err := c.Shutdown(context.Background()); err != nil {
		t.Fatalf("Container.Shutdown failed: %v", err)
	}
	if got := len(reg.List()); got != 0 {
		t.Fatalf("expected 0 modules in extRegistry after Cordis Shutdown LIFO dispose, got %d", got)
	}
}

func TestControlPlaneRouter_MinimalProfileReturns404ForDisabledModules(t *testing.T) {
	c := extruntime.NewContainer()
	reg := registry.New()

	router, _ := bootstrap.BuildControlPlaneRouter(bootstrap.ControlPlaneRuntime{
		Cfg:             config.Config{Profile: config.ProfileMinimal},
		ExtRegistry:     reg,
		CordisContainer: c,
	})

	// Core health endpoint is active.
	hRec := httptest.NewRecorder()
	router.ServeHTTP(hRec, httptest.NewRequest(http.MethodGet, "/api/v1/health", nil))
	if hRec.Code != http.StatusOK {
		t.Fatalf("expected 200 on /api/v1/health, got %d", hRec.Code)
	}

	// Disabled module routes (including extracted L3 foundation bricks) are genuinely NOT mounted and return 404.
	disabledPaths := []string{
		"/api/v1/tables",
		"/api/v1/conversations",
		"/api/v1/channels",
		"/api/v1/samples",
		"/api/v1/spaces/org-all/files",
		"/api/v1/spaces/org-all/meetings",
		"/api/v1/spaces/org-all/projects",
		"/api/v1/spaces/org-all/workflows",
		"/api/v1/agent-profiles",
		"/api/v1/spaces/org-all/git/repositories",
		"/api/v1/spaces/org-all/backlinks",
		"/api/v1/spaces/org-all/cloud-assets",
		"/api/v1/devstudio/apps",
		"/api/v1/ext/routes/mod-meetings",
	}
	for _, p := range disabledPaths {
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, p, nil))
		if rec.Code != http.StatusNotFound {
			t.Fatalf("minimal profile: expected 404 for disabled route %s, got %d (%s)", p, rec.Code, rec.Body.String())
		}
	}

	// /api/v1/system/info must expose ONLY core primitives (0 L3 modules in minimal mode).
	infoRec := httptest.NewRecorder()
	router.ServeHTTP(infoRec, httptest.NewRequest(http.MethodGet, "/api/v1/system/info", nil))
	if infoRec.Code != http.StatusOK {
		t.Fatalf("system/info status=%d (%s)", infoRec.Code, infoRec.Body.String())
	}
	var sysInfo struct {
		Modules []string `json:"modules"`
	}
	if err := json.Unmarshal(infoRec.Body.Bytes(), &sysInfo); err != nil {
		t.Fatalf("decode system/info: %v", err)
	}
	if len(sysInfo.Modules) != 6 {
		t.Fatalf("minimal profile /api/v1/system/info expected only 6 core modules, got %v", sysInfo.Modules)
	}

	// ui-manifest hides all disabled modules.
	mRec := httptest.NewRecorder()
	router.ServeHTTP(mRec, httptest.NewRequest(http.MethodGet, "/api/v1/extensions/ui-manifest", nil))
	if mRec.Code != http.StatusOK {
		t.Fatalf("ui-manifest status=%d", mRec.Code)
	}
	var payload httpx.UIManifestPayload
	if err := json.Unmarshal(mRec.Body.Bytes(), &payload); err != nil {
		t.Fatalf("decode ui-manifest: %v", err)
	}
	if len(payload.Extensions) != 0 {
		t.Fatalf("minimal profile expected 0 active extensions in ui-manifest, got %+v", payload.Extensions)
	}
}

func TestControlPlaneRouter_EnabledModuleMountsViaCordisScopeAndUnmounts404(t *testing.T) {
	c := extruntime.NewContainer()
	reg := registry.New()

	modScope := c.RootScope().Fork("plugin:mod-meetings", extsdk.ScopeLevelHost)
	modScope.MountRoute("/api/v1/ext/routes/mod-meetings", bootstrap.PluginStatusHandler("mod-meetings"))
	extruntime.Provide(modScope, bootstrap.CapRouteRegistrar, httpx.RouteRegistrar(&apimeetings.Handler{}))

	router, _ := bootstrap.BuildControlPlaneRouter(bootstrap.ControlPlaneRuntime{
		Cfg:             config.Config{Profile: config.ProfileEnterprise},
		ExtRegistry:     reg,
		CordisContainer: c,
	})

	// Active dynamic route returns 200.
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/ext/routes/mod-meetings", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"mod-meetings"`) {
		t.Fatalf("expected 200 on active plugin dynamic route, got %d: %s", rec.Code, rec.Body.String())
	}

	// Dispose scope -> dynamic route immediately returns 404.
	if err := modScope.Dispose(context.Background()); err != nil {
		t.Fatalf("modScope.Dispose: %v", err)
	}
	rec2 := httptest.NewRecorder()
	router.ServeHTTP(rec2, httptest.NewRequest(http.MethodGet, "/api/v1/ext/routes/mod-meetings", nil))
	if rec2.Code != http.StatusNotFound {
		t.Fatalf("expected 404 after dynamic route unmount, got %d", rec2.Code)
	}
}

func TestCordisWireHub_BindsAndDisposesExternalPlugin(t *testing.T) {
	c := extruntime.NewContainer()
	reg := registry.New()
	hub := bootstrap.NewCordisWireHub(c, reg)
	defer func() { _ = hub.Close() }()

	sockDir, err := os.MkdirTemp("/tmp", "fdbw-")
	if err != nil {
		t.Fatalf("MkdirTemp: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(sockDir) })
	sockPath := filepath.Join(sockDir, "w.sock")
	udsSrv, err := extwire.ListenUDS(sockPath, hub, extwire.PeerOptions{})
	if err != nil {
		t.Fatalf("ListenUDS: %v", err)
	}
	defer func() { _ = udsSrv.Close() }()

	clientPeer, err := extwire.DialUDS(context.Background(), sockPath, extwire.PeerOptions{
		Handler: func(_ context.Context, method string, _ json.RawMessage, _ []extwire.AttachmentRef) (json.RawMessage, []extwire.AttachmentRef, error) {
			switch method {
			case extwire.MethodToolInvoke:
				raw, _ := json.Marshal(extsdk.ToolResult{Content: "wire-pong"})
				return raw, nil, nil
			case extwire.MethodSearchQuery:
				raw, _ := json.Marshal(extsdk.SearchResponse{
					Hits: []extsdk.SearchHit{{URI: "fdb://org-all/ext:ext-ref/doc/1", Title: "Ref Doc", Provider: "ext:ext-ref", Kind: "doc", SpaceSlug: "org-all"}},
				})
				return raw, nil, nil
			case extwire.MethodResourceResolve:
				raw, _ := json.Marshal(extsdk.ResolvedResource{URI: "fdb://org-all/ext:ext-ref/doc/1", Title: "Ref Doc", Provider: "ext:ext-ref", Kind: "doc", SpaceSlug: "org-all"})
				return raw, nil, nil
			case extwire.MethodPluginHealth:
				raw, _ := json.Marshal(extsdk.HealthStatus{Healthy: true, State: "ready"})
				return raw, nil, nil
			default:
				return nil, nil, &extwire.RPCError{Code: -32601, Message: "unknown method"}
			}
		},
	})
	if err != nil {
		t.Fatalf("DialUDS: %v", err)
	}

	regPayload, _ := json.Marshal(extwire.RegisterParams{
		PluginSlug: "ext-ref",
		Version:    "1.0.0",
		Tools: []extsdk.ToolSpec{{
			Name:        "ref_ping",
			Description: "Wire v2 ping tool",
			RiskLevel:   extsdk.RiskL0,
		}},
		SearchProvider:    "ext:ext-ref",
		ResourceProviders: []string{"ext:ext-ref"},
		Manifest: &extsdk.ManifestV2{
			SchemaVersion: extsdk.SchemaVersionV2,
			ID:            "custom.ext-ref",
			Slug:          "ext-ref",
			Version:       "1.0.0",
			Name:          map[string]string{"en": "Ext Ref"},
			License:       "Apache-2.0",
			Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierSidecar, Transport: extsdk.TransportUnixSocket},
		},
	})
	if _, _, err := clientPeer.Call(context.Background(), extwire.MethodPluginRegister, regPayload); err != nil {
		t.Fatalf("plugin.register: %v", err)
	}

	// Wait briefly for OnConnect Scope binding to complete.
	deadline := time.Now().Add(500 * time.Millisecond)
	for !c.Search().Has("ext:ext-ref") && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}

	// Execute remote tool, search, and resource resolve through Cordis registries.
	tRes, err := c.Tools().Execute(context.Background(), extsdk.ToolInvocation{ToolName: "ref_ping"})
	if err != nil || tRes.Content != "wire-pong" {
		t.Fatalf("expected wire-pong from remote tool, got %+v err=%v", tRes, err)
	}
	sRes, err := c.Search().Search(context.Background(), extsdk.Principal{}, extsdk.SearchQuery{Query: "ref"})
	if err != nil || len(sRes.Hits) != 1 || sRes.Hits[0].Title != "Ref Doc" {
		t.Fatalf("expected 1 hit from remote search provider, got %+v err=%v", sRes, err)
	}
	rRes, err := c.Resolvers().Resolve(context.Background(), extsdk.Principal{}, extsdk.ResourceURI{Space: "org-all", Provider: "ext:ext-ref", Kind: "doc", ResourceID: "1"})
	if err != nil || rRes.Title != "Ref Doc" {
		t.Fatalf("expected Ref Doc from remote resolver, got %+v err=%v", rRes, err)
	}

	// Disconnect client -> Cordis Scope disposes atomically, removing tool/search/resolver.
	_ = clientPeer.Close()
	deadline = time.Now().Add(500 * time.Millisecond)
	for (c.Search().Has("ext:ext-ref") || c.Resolvers().HasProvider("ext:ext-ref")) && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if c.Search().Has("ext:ext-ref") {
		t.Fatalf("expected ext:ext-ref unregistered after disconnect")
	}
	if c.Resolvers().HasProvider("ext:ext-ref") {
		t.Fatalf("expected ext:ext-ref resolver unregistered after disconnect")
	}
	if _, ok := c.Tools().Lookup("ref_ping"); ok {
		t.Fatalf("expected ref_ping tool unregistered after disconnect")
	}
}

func TestResolveRAGPluginEnabled_ProfilesAndPatch(t *testing.T) {
	if on, err := bootstrap.ResolveRAGPluginEnabled(config.Config{Profile: config.ProfileMinimal}, true); err != nil || on {
		t.Fatalf("minimal profile must disable rag-pgvector even with pgvector: on=%v err=%v", on, err)
	}
	if on, err := bootstrap.ResolveRAGPluginEnabled(config.Config{Profile: config.ProfileEnterprise}, false); err != nil || on {
		t.Fatalf("enterprise without pgvector must not enable rag-pgvector by default: on=%v err=%v", on, err)
	}
	if on, err := bootstrap.ResolveRAGPluginEnabled(config.Config{Profile: config.ProfileEnterprise}, true); err != nil || !on {
		t.Fatalf("enterprise with pgvector must enable rag-pgvector: on=%v err=%v", on, err)
	}
	patchDisable := filepath.Join(t.TempDir(), "disable.yaml")
	_ = os.WriteFile(patchDisable, []byte("profile: enterprise\ndisable:\n  - ext-rag-pgvector\n"), 0o600)
	if on, err := bootstrap.ResolveRAGPluginEnabled(config.Config{Profile: config.ProfileEnterprise, PatchFile: patchDisable}, true); err != nil || on {
		t.Fatalf("patch disable must disable rag-pgvector: on=%v err=%v", on, err)
	}
	patchEnable := filepath.Join(t.TempDir(), "enable.yaml")
	_ = os.WriteFile(patchEnable, []byte("profile: minimal\nenable:\n  - rag-pgvector\n"), 0o600)
	if on, err := bootstrap.ResolveRAGPluginEnabled(config.Config{Profile: config.ProfileMinimal, PatchFile: patchEnable}, false); err != nil || !on {
		t.Fatalf("patch enable must enable rag-pgvector: on=%v err=%v", on, err)
	}
}

func TestResolveRefineryPluginEnabled_ProfilesAndPatch(t *testing.T) {
	kbOn := map[string]bool{kb.ModuleSlug: true}
	kbOff := map[string]bool{}

	if on, err := bootstrap.ResolveRefineryPluginEnabled(config.Config{Profile: config.ProfileMinimal}, kbOn); err != nil || on {
		t.Fatalf("minimal profile must disable ext-refinery: on=%v err=%v", on, err)
	}
	if on, err := bootstrap.ResolveRefineryPluginEnabled(config.Config{Profile: config.ProfileEnterprise}, kbOn); err != nil || !on {
		t.Fatalf("enterprise profile with kb must enable ext-refinery: on=%v err=%v", on, err)
	}
	if on, err := bootstrap.ResolveRefineryPluginEnabled(config.Config{Profile: config.ProfileEnterprise}, kbOff); err != nil || on {
		t.Fatalf("enterprise profile without kb must disable ext-refinery by default: on=%v err=%v", on, err)
	}
	patchDisable := filepath.Join(t.TempDir(), "disable-refinery.yaml")
	_ = os.WriteFile(patchDisable, []byte("profile: enterprise\ndisable:\n  - ext-refinery\n"), 0o600)
	if on, err := bootstrap.ResolveRefineryPluginEnabled(config.Config{Profile: config.ProfileEnterprise, PatchFile: patchDisable}, kbOn); err != nil || on {
		t.Fatalf("patch disable must disable ext-refinery: on=%v err=%v", on, err)
	}
	patchEnable := filepath.Join(t.TempDir(), "enable-refinery.yaml")
	_ = os.WriteFile(patchEnable, []byte("profile: minimal\nenable:\n  - ext-refinery\n"), 0o600)
	if on, err := bootstrap.ResolveRefineryPluginEnabled(config.Config{Profile: config.ProfileMinimal, PatchFile: patchEnable}, kbOff); err != nil || !on {
		t.Fatalf("patch enable must enable ext-refinery: on=%v err=%v", on, err)
	}
}

type noopChunkIndexStore struct {
	contracts.ChunkIndexStore
}

func TestRefineryPluginActivation_MinimalVsEnterpriseAndReactiveChunkIndex(t *testing.T) {
	ctx := context.Background()
	refSvc, err := refinery.NewRefineryService(refinery.RefineryConfig{DataDir: t.TempDir()})
	if err != nil {
		t.Fatalf("refinery.NewRefineryService: %v", err)
	}
	t.Cleanup(func() { _ = refSvc.Close() })

	// 1. Minimal profile (refineryActive=false) must NOT activate ext-refinery or provide bootstrap.CapRefineryService.
	minBag := bootstrap.NewServiceBag()
	bootstrap.SetService(minBag, bootstrap.CapRefineryService, refSvc)
	minContainer := extruntime.NewContainer()
	defer func() { _ = minContainer.Shutdown(ctx) }()
	if err := bootstrap.ActivateRefineryPluginIfEnabled(ctx, &bootstrap.BuiltinBootstrapState{
		Container:      minContainer,
		Services:       minBag,
		RefineryActive: false,
	}); err != nil {
		t.Fatalf("minimal activateRefineryPluginIfEnabled: %v", err)
	}
	if _, ok := extruntime.LookupOne(minContainer, bootstrap.CapRefineryService); ok {
		t.Fatalf("minimal profile must not provide bootstrap.CapRefineryService")
	}

	// 2. Enterprise profile activates ext-refinery, provides bootstrap.CapRefineryService, and reactively binds bootstrap.CapChunkIndex.
	entBag := bootstrap.NewServiceBag()
	bootstrap.SetService(entBag, bootstrap.CapRefineryService, refSvc)
	entContainer := extruntime.NewContainer()
	defer func() { _ = entContainer.Shutdown(ctx) }()
	if err := bootstrap.ActivateRefineryPluginIfEnabled(ctx, &bootstrap.BuiltinBootstrapState{
		Container:      entContainer,
		Services:       entBag,
		RefineryActive: true,
	}); err != nil {
		t.Fatalf("enterprise activateRefineryPluginIfEnabled: %v", err)
	}
	got, ok := extruntime.LookupOne(entContainer, bootstrap.CapRefineryService)
	if !ok || got != refSvc {
		t.Fatalf("expected bootstrap.CapRefineryService to resolve to refSvc, got ok=%v ptr=%p", ok, got)
	}

	// Provide bootstrap.CapChunkIndex from a sibling scope and verify reactive injection + LIFO teardown.
	ragScope := entContainer.RootScope().Fork("plugin:test-rag", extsdk.ScopeLevelHost)
	extruntime.Provide(ragScope, bootstrap.CapChunkIndex, contracts.ChunkIndexStore(noopChunkIndexStore{}))
	if ci, ok := extruntime.LookupOne(entContainer, bootstrap.CapChunkIndex); !ok || ci == nil {
		t.Fatalf("expected bootstrap.CapChunkIndex to be registered in Cordis container")
	}
	if err := ragScope.Dispose(ctx); err != nil {
		t.Fatalf("ragScope.Dispose: %v", err)
	}
	if _, ok := extruntime.LookupOne(entContainer, bootstrap.CapChunkIndex); ok {
		t.Fatalf("expected bootstrap.CapChunkIndex to be removed after scope dispose")
	}
}

func TestBuiltinModules_RegisterAndLIFODisposeStorageSpaceHooks(t *testing.T) {
	ctx := context.Background()
	c := extruntime.NewContainer()
	pgStore := storage.NewPostgresStore(nil)

	vfsSvc, err := kb.NewVFSService(kb.VFSConfig{DataDir: t.TempDir()})
	if err != nil {
		t.Fatalf("kb.NewVFSService: %v", err)
	}
	t.Cleanup(func() { _ = vfsSvc.Close() })
	convSvc := conversations.NewService(conversations.NewPGStore(nil), conversations.NewHub(0), nil, nil)
	tblStore := tables.NewStore(nil)

	// Bare core activation registers ZERO Layer 3 storage space hooks.
	bootstrap.ActivateCoreCapabilities(&bootstrap.BuiltinBootstrapState{
		Store:     pgStore,
		Container: c,
	})
	if guards := pgStore.RegisteredSpaceInUseGuards(); len(guards) != 0 {
		t.Fatalf("bare core activation expected 0 SpaceInUseGuards, got %v", guards)
	}
	if hooks := pgStore.RegisteredSpaceDeleteHooks(); len(hooks) != 0 {
		t.Fatalf("bare core activation expected 0 SpaceDeleteHooks, got %v", hooks)
	}

	// Register L3 foundation module hooks inside their own Cordis plugin scopes.
	kbScope := c.RootScope().Fork("plugin:"+kb.ModuleSlug, extsdk.ScopeLevelHost)
	bootstrap.RegisterSpaceInUseGuardInScope(kbScope, pgStore, "kb", vfsSvc.HasSpaceFiles)
	convScope := c.RootScope().Fork("plugin:"+conversations.ModuleSlug, extsdk.ScopeLevelHost)
	bootstrap.RegisterSpaceInUseGuardInScope(convScope, pgStore, "conversations", convSvc.HasSpaceConversations)
	tblScope := c.RootScope().Fork("plugin:"+tables.ModuleSlug, extsdk.ScopeLevelHost)
	bootstrap.RegisterSpaceInUseGuardInScope(tblScope, pgStore, "tables", tblStore.HasSpaceTables)
	bootstrap.RegisterSpaceDeleteHookInScope(tblScope, pgStore, "tables", tblStore.OnSpaceDelete)

	if guards := pgStore.RegisteredSpaceInUseGuards(); len(guards) != 3 {
		t.Fatalf("expected 3 foundation SpaceInUseGuards (kb, conversations, tables), got %v", guards)
	}
	if hooks := pgStore.RegisteredSpaceDeleteHooks(); len(hooks) != 1 || hooks[0] != "tables" {
		t.Fatalf("expected [tables] SpaceDeleteHook, got %v", hooks)
	}

	// Register optional Layer 3 brick guards in separate plugin scopes and verify deactivation unregisters only that brick.
	projScope := c.RootScope().Fork("plugin:"+projects.ModuleSlug, extsdk.ScopeLevelHost)
	bootstrap.RegisterSpaceInUseGuardInScope(projScope, pgStore, "projects", (&projects.Service{}).HasSpaceProjects)
	mtgScope := c.RootScope().Fork("plugin:"+meetings.ModuleSlug, extsdk.ScopeLevelHost)
	bootstrap.RegisterSpaceInUseGuardInScope(mtgScope, pgStore, "meetings", (&meetings.Service{}).HasSpaceMeetings)

	if guards := pgStore.RegisteredSpaceInUseGuards(); len(guards) != 5 {
		t.Fatalf("expected 5 SpaceInUseGuards after mounting projects+meetings, got %v", guards)
	}

	if err := mtgScope.Dispose(ctx); err != nil {
		t.Fatalf("mtgScope.Dispose: %v", err)
	}
	if guards := pgStore.RegisteredSpaceInUseGuards(); len(guards) != 4 {
		t.Fatalf("expected 4 SpaceInUseGuards after disposing meetings scope, got %v", guards)
	}

	// Full Cordis Shutdown disposes all remaining scopes (including coreScope) back to bare-kernel 0 hooks.
	if err := c.Shutdown(ctx); err != nil {
		t.Fatalf("Container.Shutdown: %v", err)
	}
	if guards := pgStore.RegisteredSpaceInUseGuards(); len(guards) != 0 {
		t.Fatalf("expected 0 SpaceInUseGuards after Container.Shutdown, got %v", guards)
	}
	if hooks := pgStore.RegisteredSpaceDeleteHooks(); len(hooks) != 0 {
		t.Fatalf("expected 0 SpaceDeleteHooks after Container.Shutdown, got %v", hooks)
	}
}
