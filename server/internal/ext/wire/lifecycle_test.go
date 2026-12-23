package wire_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http/httptest"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/ext/registry"
	extruntime "github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	"github.com/realchendahuang/fdbase/server/internal/ext/wire"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

func TestWireV2_CordisScopeLifecycle_MountInvokeAndCleanUnmount(t *testing.T) {
	ctx := context.Background()

	runCase := func(t *testing.T, transport string) {
		container := extruntime.NewContainer()
		reg := registry.New()

		var (
			mounted   atomic.Int32
			unmounted atomic.Int32
			evMu      sync.Mutex
			events    []string
		)

		hub := wire.NewHub(wire.HubOptions{})
		hub.BindRuntime(wire.BindOptions{
			Container: container,
			Registry:  reg,
			OnMount: func(slug string, _ *extruntime.Scope, _ *wire.RegisterParams) {
				if slug == "ext-lifecycle" {
					mounted.Add(1)
				}
			},
			OnUnmount: func(slug string) {
				if slug == "ext-lifecycle" {
					unmounted.Add(1)
				}
			},
		})
		defer func() { _ = hub.Close() }()

		pluginHandler := func(reqCtx context.Context, method string, params json.RawMessage, _ []wire.AttachmentRef) (json.RawMessage, []wire.AttachmentRef, error) {
			switch method {
			case wire.MethodPluginHealth:
				b, _ := json.Marshal(extsdk.HealthStatus{Healthy: true, State: "ready", Message: "wire-ok"})
				return b, nil, nil
			case wire.MethodToolInvoke:
				var inv extsdk.ToolInvocation
				if err := json.Unmarshal(params, &inv); err != nil {
					return nil, nil, &wire.RPCError{Code: wire.CodeInvalidParams, Message: err.Error()}
				}
				b, _ := json.Marshal(extsdk.ToolResult{
					Content: "invoked:" + inv.ToolName + ":" + string(inv.Arguments),
				})
				return b, nil, nil
			case wire.MethodSearchQuery:
				var sq wire.SearchQueryParams
				_ = json.Unmarshal(params, &sq)
				b, _ := json.Marshal(extsdk.SearchResponse{
					Hits: []extsdk.SearchHit{{
						URI:       "fdb://ops/ext-lifecycle/doc/doc-1",
						Title:     "Hit for " + sq.Query.Query,
						Kind:      "doc",
						Provider:  "ext-lifecycle",
						SpaceSlug: "ops",
						Score:     0.98,
					}},
					TotalHint: 1,
				})
				return b, nil, nil
			case wire.MethodResourceResolve:
				var rr wire.ResourceResolveParams
				_ = json.Unmarshal(params, &rr)
				b, _ := json.Marshal(extsdk.ResolvedResource{
					URI:       rr.URI,
					Title:     "Resolved Doc 1",
					Kind:      "doc",
					Provider:  "ext-lifecycle",
					SpaceSlug: "ops",
					Summary:   "resolved over wire v2",
				})
				return b, nil, nil
			case wire.MethodEventDeliver:
				var ed wire.EventDeliverParams
				if err := json.Unmarshal(params, &ed); err == nil && ed.Event != nil {
					evMu.Lock()
					events = append(events, ed.Event.Type)
					evMu.Unlock()
				}
				return json.RawMessage(`{"ok":true}`), nil, nil
			default:
				return nil, nil, &wire.RPCError{Code: wire.CodeMethodNotFound, Message: method}
			}
		}

		var client *wire.Peer
		var err error
		if transport == "uds" {
			sock := shortUDSSocketPath(t)
			srv, err := wire.ListenUDS(sock, hub, wire.PeerOptions{})
			if err != nil {
				t.Fatalf("ListenUDS: %v", err)
			}
			defer func() { _ = srv.Close() }()
			client, err = wire.DialUDS(ctx, sock, wire.PeerOptions{Handler: pluginHandler})
			if err != nil {
				t.Fatalf("DialUDS: %v", err)
			}
		} else {
			ts := httptest.NewServer(wire.WSHandler(hub, nil, wire.PeerOptions{}))
			defer ts.Close()
			wsURL := "ws" + strings.TrimPrefix(ts.URL, "http")
			client, err = wire.DialWS(ctx, wsURL, "", wire.PeerOptions{Handler: pluginHandler})
			if err != nil {
				t.Fatalf("DialWS: %v", err)
			}
		}
		defer func() { _ = client.Close() }()

		regPayload, _ := json.Marshal(wire.RegisterParams{
			PluginSlug:        "ext-lifecycle",
			Version:           "1.0.0",
			Capabilities:      []string{wire.MethodToolInvoke, wire.MethodSearchQuery, wire.MethodResourceResolve, wire.MethodEventDeliver},
			SearchProvider:    "ext-lifecycle",
			ResourceProviders: []string{"ext-lifecycle"},
			Tools: []extsdk.ToolSpec{{
				Name:        "ext_lifecycle_echo",
				Description: "Echo via wire v2",
				RiskLevel:   extsdk.RiskL0,
				ReadOnly:    true,
			}},
			Manifest: &extsdk.ManifestV2{
				SchemaVersion: extsdk.SchemaVersionV2,
				ID:            "fdbase.ext-lifecycle",
				Slug:          "ext-lifecycle",
				Version:       "1.0.0",
				Name:          map[string]string{"en": "Lifecycle Reference", "zh-CN": "生命周期参考插件"},
				License:       "Apache-2.0",
				Runtime: extsdk.RuntimeSpec{
					Tier:      extsdk.TierSidecar,
					Transport: extsdk.TransportUnixSocket,
				},
				Events: &extsdk.EventHooks{
					Subscribes: []string{"resource.upserted"},
				},
			},
		})
		if _, _, err := client.Call(ctx, wire.MethodPluginRegister, regPayload); err != nil {
			t.Fatalf("plugin.register failed: %v", err)
		}
		if mounted.Load() != 1 {
			t.Fatalf("expected OnMount=1, got %d", mounted.Load())
		}

		// 1. Registry entry + live health probe.
		if _, _, ok := reg.Get("ext-lifecycle"); !ok {
			t.Fatalf("expected ext-lifecycle registered in ext/registry")
		}
		healthMap := reg.CheckAllHealth(ctx)
		if !healthMap["ext-lifecycle"].Healthy || healthMap["ext-lifecycle"].Message != "wire-ok" {
			t.Fatalf("unexpected health probe: %+v", healthMap["ext-lifecycle"])
		}

		// 2. Unified ToolRegistry executes `tool.invoke` over wire v2.
		toolRes, err := container.Tools().Execute(ctx, extsdk.ToolInvocation{
			ToolName:  "ext_lifecycle_echo",
			Arguments: json.RawMessage(`{"k":"v"}`),
		})
		if err != nil {
			t.Fatalf("Tools.Execute failed: %v", err)
		}
		if toolRes.Content != `invoked:ext_lifecycle_echo:{"k":"v"}` {
			t.Fatalf("unexpected tool result: %+v", toolRes)
		}

		// 3. Cordis CapSearchProvider invokes `search.query` over wire v2.
		searchProviders := extruntime.Lookup(container, extruntime.CapSearchProvider)
		if len(searchProviders) != 1 {
			t.Fatalf("expected 1 SearchProvider, got %d", len(searchProviders))
		}
		sResp, err := searchProviders[0].Search(ctx, extsdk.Principal{UserID: "u1"}, extsdk.SearchQuery{Query: "alpha"})
		if err != nil || len(sResp.Hits) != 1 || sResp.Hits[0].Title != "Hit for alpha" {
			t.Fatalf("unexpected search response: %+v err=%v", sResp, err)
		}

		// 4. Cordis CapResourceResolver invokes `resource.resolve` over wire v2.
		resolvers := extruntime.Lookup(container, extruntime.CapResourceResolver)
		if len(resolvers) != 1 {
			t.Fatalf("expected 1 ResourceResolver, got %d", len(resolvers))
		}
		uri, err := extsdk.ParseURI("fdb://ops/ext-lifecycle/doc/doc-1")
		if err != nil {
			t.Fatalf("parse uri: %v", err)
		}
		if !resolvers[0].CanResolve(uri) {
			t.Fatalf("expected CanResolve(uri)=true")
		}
		resolved, err := resolvers[0].ResolveResource(ctx, extsdk.Principal{UserID: "u1"}, uri)
		if err != nil || resolved.Title != "Resolved Doc 1" {
			t.Fatalf("unexpected resolved resource: %+v err=%v", resolved, err)
		}

		// 5. EventBus forwards matching event via `event.deliver`.
		ev, err := extsdk.NewDomainEvent("evt-1", "resource.upserted", "test", "org-1", "space-1", uri.String(), map[string]any{"id": "doc-1"})
		if err != nil {
			t.Fatalf("NewDomainEvent: %v", err)
		}
		if err := container.Events().Publish(ctx, ev); err != nil {
			t.Fatalf("Publish event failed: %v", err)
		}
		evMu.Lock()
		gotEvents := append([]string(nil), events...)
		evMu.Unlock()
		if len(gotEvents) != 1 || gotEvents[0] != "resource.upserted" {
			t.Fatalf("expected delivered event [resource.upserted], got %v", gotEvents)
		}

		// 6. Disconnect triggers immediate Cordis Scope.Dispose (unmounts tool, search, resolver, registry).
		_ = client.Close()
		deadline := time.Now().Add(2 * time.Second)
		for unmounted.Load() == 0 && time.Now().Before(deadline) {
			time.Sleep(5 * time.Millisecond)
		}
		if unmounted.Load() != 1 {
			t.Fatalf("expected OnUnmount=1 after disconnect, got %d", unmounted.Load())
		}
		if _, ok := container.Tools().Lookup("ext_lifecycle_echo"); ok {
			t.Fatalf("expected tool to be unmounted after disconnect")
		}
		if sp := extruntime.Lookup(container, extruntime.CapSearchProvider); len(sp) != 0 {
			t.Fatalf("expected SearchProvider unmounted after disconnect, got %d", len(sp))
		}
		if rr := extruntime.Lookup(container, extruntime.CapResourceResolver); len(rr) != 0 {
			t.Fatalf("expected ResourceResolver unmounted after disconnect, got %d", len(rr))
		}
		if _, _, ok := reg.Get("ext-lifecycle"); ok {
			t.Fatalf("expected ext-lifecycle removed from ext/registry after disconnect")
		}
	}

	t.Run("unix_socket", func(t *testing.T) { runCase(t, "uds") })
	t.Run("reverse_ws", func(t *testing.T) { runCase(t, "ws") })
}

func TestWireV2_DisconnectCancelsInFlightRPCsWithZeroGoroutineLeak(t *testing.T) {
	ctx := context.Background()
	sock := shortUDSSocketPath(t)

	// Stabilize baseline goroutine count.
	runtime.GC()
	time.Sleep(20 * time.Millisecond)
	baseGoroutines := runtime.NumGoroutine()

	hub := wire.NewHub(wire.HubOptions{})
	srv, err := wire.ListenUDS(sock, hub, wire.PeerOptions{})
	if err != nil {
		t.Fatalf("ListenUDS: %v", err)
	}

	started := make(chan struct{})
	canceled := make(chan struct{})
	client, err := wire.DialUDS(ctx, sock, wire.PeerOptions{
		Handler: func(reqCtx context.Context, method string, _ json.RawMessage, _ []wire.AttachmentRef) (json.RawMessage, []wire.AttachmentRef, error) {
			if method == wire.MethodToolInvoke {
				close(started)
				<-reqCtx.Done()
				close(canceled)
				return nil, nil, reqCtx.Err()
			}
			return json.RawMessage(`{}`), nil, nil
		},
	})
	if err != nil {
		t.Fatalf("DialUDS: %v", err)
	}

	regPayload, _ := json.Marshal(wire.RegisterParams{PluginSlug: "leak-check"})
	if _, _, err := client.Call(ctx, wire.MethodPluginRegister, regPayload); err != nil {
		t.Fatalf("register: %v", err)
	}

	callErrCh := make(chan error, 1)
	go func() {
		_, _, err := hub.Call(ctx, "leak-check", wire.MethodToolInvoke, json.RawMessage(`{}`))
		callErrCh <- err
	}()

	<-started
	// Abruptly close client while tool.invoke is in flight.
	_ = client.Close()

	select {
	case err := <-callErrCh:
		if !errors.Is(err, wire.ErrPeerClosed) {
			t.Fatalf("expected ErrPeerClosed on disconnect, got %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("in-flight hub.Call did not unblock on disconnect")
	}

	select {
	case <-canceled:
	case <-time.After(2 * time.Second):
		t.Fatal("remote handler context was not canceled on disconnect")
	}

	_ = srv.Close()
	_ = hub.Close()

	// Allow runtime scheduler to reap exited goroutines.
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		runtime.GC()
		if runtime.NumGoroutine() <= baseGoroutines+2 {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if after := runtime.NumGoroutine(); after > baseGoroutines+2 {
		t.Fatalf("goroutine leak detected: baseline=%d after=%d", baseGoroutines, after)
	}
}
