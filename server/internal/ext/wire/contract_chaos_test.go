package wire

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/ext/registry"
	extruntime "github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

func newShortSocketPath(t testing.TB) string {
	t.Helper()
	dir, err := os.MkdirTemp("/tmp", "fdbw-c-")
	if err != nil {
		t.Fatalf("mkdirtemp: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	return filepath.Join(dir, "w.sock")
}

func makeContractManifest(slug string, tr extsdk.TransportType) *extsdk.ManifestV2 {
	return &extsdk.ManifestV2{
		SchemaVersion: extsdk.SchemaVersionV2,
		ID:            "fdbase." + slug,
		Slug:          slug,
		Version:       "2.0.0",
		Name:          map[string]string{"en": slug, "zh-CN": slug},
		License:       "Apache-2.0",
		Runtime: extsdk.RuntimeSpec{
			Tier:      extsdk.TierSidecar,
			Transport: tr,
		},
		Events: &extsdk.EventHooks{
			Subscribes: []string{"resource.upserted"},
		},
	}
}

type transportHarness struct {
	name    string
	kind    extsdk.TransportType
	start   func(t *testing.T, hub *Hub, auth WSAuthFunc, serverOpts PeerOptions) (dial func(ctx context.Context, token string, clientOpts PeerOptions) (*Peer, error), shutdown func())
	hasAuth bool
	hasPing bool
}

func allThreeTransports() []transportHarness {
	return []transportHarness{
		{
			name:    "unix_socket",
			kind:    extsdk.TransportUnixSocket,
			hasAuth: false,
			hasPing: false,
			start: func(t *testing.T, hub *Hub, _ WSAuthFunc, serverOpts PeerOptions) (func(context.Context, string, PeerOptions) (*Peer, error), func()) {
				sock := newShortSocketPath(t)
				srv, err := ListenUDS(sock, hub, serverOpts)
				if err != nil {
					t.Fatalf("ListenUDS: %v", err)
				}
				dial := func(ctx context.Context, _ string, clientOpts PeerOptions) (*Peer, error) {
					return DialUDS(ctx, sock, clientOpts)
				}
				return dial, func() { _ = srv.Close() }
			},
		},
		{
			name:    "reverse_ws",
			kind:    extsdk.TransportReverseWS,
			hasAuth: true,
			hasPing: true,
			start: func(t *testing.T, hub *Hub, auth WSAuthFunc, serverOpts PeerOptions) (func(context.Context, string, PeerOptions) (*Peer, error), func()) {
				ts := httptest.NewServer(WSHandler(hub, auth, serverOpts))
				wsURL := "ws" + strings.TrimPrefix(ts.URL, "http")
				dial := func(ctx context.Context, token string, clientOpts PeerOptions) (*Peer, error) {
					return DialWS(ctx, wsURL, token, clientOpts)
				}
				return dial, ts.Close
			},
		},
		{
			name:    "streamable_http",
			kind:    extsdk.TransportStreamableHTTP,
			hasAuth: true,
			hasPing: true,
			start: func(t *testing.T, hub *Hub, auth WSAuthFunc, serverOpts PeerOptions) (func(context.Context, string, PeerOptions) (*Peer, error), func()) {
				ts := httptest.NewServer(HTTPStreamHandler(hub, auth, serverOpts))
				dial := func(ctx context.Context, token string, clientOpts PeerOptions) (*Peer, error) {
					return DialHTTPStream(ctx, ts.URL, token, clientOpts)
				}
				return dial, ts.Close
			},
		},
	}
}

func TestWireV2_CrossTransport_FullContractMatrix(t *testing.T) {
	const secretToken = "wire-v2-contract-secret"

	for _, th := range allThreeTransports() {
		th := th
		t.Run(th.name, func(t *testing.T) {
			ctx := context.Background()
			container := extruntime.NewContainer()
			reg := registry.New()

			var (
				disposeMu    sync.Mutex
				disposeOrder []string
				evMu         sync.Mutex
				events       []string
				unmounted    atomic.Int32
				slowStarted  = make(chan struct{}, 2)
				slowCanceled = make(chan struct{}, 2)
			)

			hub := NewHub(HubOptions{})
			hub.BindRuntime(BindOptions{
				Container: container,
				Registry:  reg,
				OnMount: func(slug string, scope *extruntime.Scope, _ *RegisterParams) {
					// Register LIFO dispose hooks to prove strict reverse teardown order.
					scope.Defer(func(context.Context) error {
						disposeMu.Lock()
						disposeOrder = append(disposeOrder, "first-registered")
						disposeMu.Unlock()
						return nil
					})
					scope.Defer(func(context.Context) error {
						disposeMu.Lock()
						disposeOrder = append(disposeOrder, "second-registered")
						disposeMu.Unlock()
						return nil
					})
					scope.Defer(func(context.Context) error {
						disposeMu.Lock()
						disposeOrder = append(disposeOrder, "third-registered")
						disposeMu.Unlock()
						return nil
					})
				},
				OnUnmount: func(string) { unmounted.Add(1) },
			})
			defer func() { _ = hub.Close() }()

			auth := func(r *http.Request) (string, error) {
				if ExtractPluginToken(r) != secretToken {
					return "", ErrUnauthorized
				}
				return "ext-contract", nil
			}
			dial, shutdown := th.start(t, hub, auth, PeerOptions{
				MaxFrameBytes: 64 * 1024,
			})
			defer shutdown()

			if th.hasAuth {
				if _, err := dial(ctx, "wrong-secret", PeerOptions{}); err == nil {
					t.Fatalf("%s: expected auth rejection for bad token", th.name)
				}
			}

			pluginHandler := func(reqCtx context.Context, method string, params json.RawMessage, att []AttachmentRef) (json.RawMessage, []AttachmentRef, error) {
				switch method {
				case MethodPluginHealth:
					b, _ := json.Marshal(extsdk.HealthStatus{Healthy: true, State: "ready", Message: "ok-" + th.name})
					return b, nil, nil
				case MethodToolList:
					b, _ := json.Marshal([]extsdk.ToolSpec{{Name: "ext_contract_echo", Description: "echo", RiskLevel: extsdk.RiskL0}})
					return b, nil, nil
				case MethodToolInvoke:
					var inv extsdk.ToolInvocation
					if err := json.Unmarshal(params, &inv); err != nil {
						return nil, nil, &RPCError{Code: CodeInvalidParams, Message: err.Error()}
					}
					if strings.Contains(string(inv.Arguments), `"slow":true`) {
						select {
						case slowStarted <- struct{}{}:
						default:
						}
						<-reqCtx.Done()
						select {
						case slowCanceled <- struct{}{}:
						default:
						}
						return nil, nil, reqCtx.Err()
					}
					b, _ := json.Marshal(extsdk.ToolResult{Content: "echo:" + inv.ToolName + ":" + string(inv.Arguments)})
					return b, att, nil
				case MethodSearchQuery:
					var sq SearchQueryParams
					_ = json.Unmarshal(params, &sq)
					b, _ := json.Marshal(extsdk.SearchResponse{
						Hits: []extsdk.SearchHit{{
							URI:       "fdb://ops/ext-contract/doc/d1",
							Title:     "Hit:" + sq.Query.Query,
							Kind:      "doc",
							Provider:  "ext-contract",
							SpaceSlug: "ops",
							Score:     0.99,
						}},
						TotalHint: 1,
					})
					return b, nil, nil
				case MethodResourceResolve:
					var rr ResourceResolveParams
					_ = json.Unmarshal(params, &rr)
					b, _ := json.Marshal(extsdk.ResolvedResource{
						URI:       rr.URI,
						Title:     "Doc D1",
						Kind:      "doc",
						Provider:  "ext-contract",
						SpaceSlug: "ops",
						Summary:   "resolved-" + th.name,
					})
					return b, nil, nil
				case MethodEventDeliver:
					var ed EventDeliverParams
					if err := json.Unmarshal(params, &ed); err == nil && ed.Event != nil {
						evMu.Lock()
						events = append(events, ed.Event.Type)
						evMu.Unlock()
					}
					return json.RawMessage(`{"ok":true}`), nil, nil
				case MethodHTTPInvoke:
					var hp HTTPInvokeParams
					if err := json.Unmarshal(params, &hp); err != nil {
						return nil, nil, &RPCError{Code: CodeInvalidParams, Message: err.Error()}
					}
					b, _ := json.Marshal(HTTPInvokeResult{
						StatusCode: http.StatusCreated,
						Headers:    map[string]string{"X-Transport": th.name},
						Body:       json.RawMessage(fmt.Sprintf(`{"method":%q,"path":%q,"query":%q}`, hp.Method, hp.Path, hp.Query)),
					})
					return b, nil, nil
				default:
					return nil, nil, &RPCError{Code: CodeMethodNotFound, Message: method}
				}
			}

			client, err := dial(ctx, secretToken, PeerOptions{
				MaxFrameBytes: 64 * 1024,
				Handler:       pluginHandler,
			})
			if err != nil {
				t.Fatalf("%s dial failed: %v", th.name, err)
			}
			defer func() { _ = client.Close() }()

			if client.TransportKind() != th.kind {
				t.Fatalf("TransportKind() = %q, want %q", client.TransportKind(), th.kind)
			}

			// 1. Handshake: plugin.register
			regPayload, _ := json.Marshal(RegisterParams{
				PluginSlug:        "ext-contract",
				Version:           "2.0.0",
				Transport:         string(th.kind),
				Capabilities:      []string{MethodToolInvoke, MethodSearchQuery, MethodResourceResolve, MethodEventDeliver, MethodHTTPInvoke},
				SearchProvider:    "ext-contract",
				ResourceProviders: []string{"ext-contract"},
				Tools: []extsdk.ToolSpec{{
					Name:        "ext_contract_echo",
					Description: "Echo over " + th.name,
					RiskLevel:   extsdk.RiskL0,
					ReadOnly:    true,
				}},
				Manifest: makeContractManifest("ext-contract", th.kind),
			})
			rawReg, _, err := client.Call(ctx, MethodPluginRegister, regPayload)
			if err != nil {
				t.Fatalf("%s plugin.register failed: %v", th.name, err)
			}
			var regRes RegisterResult
			if err := json.Unmarshal(rawReg, &regRes); err != nil || !regRes.Accepted || regRes.ProtocolVersion != WireProtocolVersion {
				t.Fatalf("%s unexpected register result: %+v err=%v", th.name, regRes, err)
			}

			// 2. Tool invoke via Cordis ToolRegistry
			tRes, err := container.Tools().Execute(ctx, extsdk.ToolInvocation{
				ToolName:  "ext_contract_echo",
				Arguments: json.RawMessage(`{"msg":"hi"}`),
			})
			if err != nil || tRes.Content != `echo:ext_contract_echo:{"msg":"hi"}` {
				t.Fatalf("%s tool.invoke mismatch: res=%+v err=%v", th.name, tRes, err)
			}

			// 3. Search invoke via Cordis SearchRegistry
			sResp, err := container.Search().Search(ctx, extsdk.Principal{UserID: "u1"}, extsdk.SearchQuery{Query: "wire"})
			if err != nil || len(sResp.Hits) != 1 || sResp.Hits[0].Title != "Hit:wire" {
				t.Fatalf("%s search.query mismatch: resp=%+v err=%v", th.name, sResp, err)
			}

			// 4. Resource resolver invoke via Cordis ResolverRegistry
			uri, _ := extsdk.ParseURI("fdb://ops/ext-contract/doc/d1")
			resolved, err := container.Resolvers().Resolve(ctx, extsdk.Principal{UserID: "u1"}, uri)
			if err != nil || resolved.Summary != "resolved-"+th.name {
				t.Fatalf("%s resource.resolve mismatch: res=%+v err=%v", th.name, resolved, err)
			}

			// 5. Event delivery via Cordis EventBus
			ev, _ := extsdk.NewDomainEvent("ev-c1", "resource.upserted", "test", "org-1", "ops", uri.String(), nil)
			if err := container.Events().Publish(ctx, ev); err != nil {
				t.Fatalf("%s event.deliver failed: %v", th.name, err)
			}
			evMu.Lock()
			gotEv := append([]string(nil), events...)
			evMu.Unlock()
			if len(gotEv) != 1 || gotEv[0] != "resource.upserted" {
				t.Fatalf("%s expected delivered event, got %v", th.name, gotEv)
			}

			// 6. HTTP route invoke via Hub.InvokeHTTP
			hRes, err := hub.InvokeHTTP(ctx, "ext-contract", HTTPInvokeParams{
				Method:  http.MethodPost,
				Path:    "/v1/items",
				Query:   "limit=5",
				Headers: map[string]string{"X-Req": "1"},
				Body:    json.RawMessage(`{"name":"demo"}`),
			})
			if err != nil || hRes.StatusCode != http.StatusCreated || hRes.Headers["X-Transport"] != th.name {
				t.Fatalf("%s http.invoke mismatch: res=%+v err=%v", th.name, hRes, err)
			}

			// 7. Bidirectional plugin.health heartbeat
			healthy := true
			hbRaw, _ := json.Marshal(HealthReportParams{Healthy: &healthy, State: "ready", Message: "alive"})
			if _, _, err := client.Call(ctx, MethodPluginHealth, hbRaw); err != nil {
				t.Fatalf("%s client plugin.health failed: %v", th.name, err)
			}
			if st, ok := hub.LastReportedHealth("ext-contract"); !ok || !st.Healthy {
				t.Fatalf("%s LastReportedHealth = (%+v, %v)", th.name, st, ok)
			}
			if st := hub.CheckHealth(ctx, "ext-contract"); !st.Healthy || st.Message != "ok-"+th.name {
				t.Fatalf("%s host CheckHealth = %+v", th.name, st)
			}

			// 8. Cancellation propagation (rpc.cancel)
			cancelCtx, cancelCall := context.WithCancel(ctx)
			errCh := make(chan error, 1)
			go func() {
				_, err := hub.InvokeTool(cancelCtx, "ext-contract", extsdk.ToolInvocation{
					ToolName:  "ext_contract_echo",
					Arguments: json.RawMessage(`{"slow":true}`),
				})
				errCh <- err
			}()
			select {
			case <-slowStarted:
			case <-time.After(2 * time.Second):
				t.Fatalf("%s slow tool did not start", th.name)
			}
			cancelCall()
			select {
			case err := <-errCh:
				if !errors.Is(err, context.Canceled) {
					t.Fatalf("%s expected context.Canceled, got %v", th.name, err)
				}
			case <-time.After(2 * time.Second):
				t.Fatalf("%s canceled call did not return", th.name)
			}
			select {
			case <-slowCanceled:
			case <-time.After(2 * time.Second):
				t.Fatalf("%s remote handler did not receive rpc.cancel", th.name)
			}

			// 9. Max-frame-size enforcement on oversized frame
			oversized := json.RawMessage(`{"blob":"` + strings.Repeat("Z", 70*1024) + `"}`)
			if _, _, err := hub.Call(ctx, "ext-contract", MethodToolInvoke, oversized); err == nil {
				t.Fatalf("%s expected oversized frame call to fail", th.name)
			}

			// Wait for disconnect + LIFO Cordis cleanup (oversized write fails transport & closes peer,
			// or explicit client close triggers teardown).
			_ = client.Close()
			deadline := time.Now().Add(3 * time.Second)
			for unmounted.Load() == 0 && time.Now().Before(deadline) {
				time.Sleep(10 * time.Millisecond)
			}
			if unmounted.Load() != 1 {
				t.Fatalf("%s expected OnUnmount=1, got %d", th.name, unmounted.Load())
			}

			// Verify strict LIFO dispose order: third -> second -> first!
			disposeMu.Lock()
			gotOrder := append([]string(nil), disposeOrder...)
			disposeMu.Unlock()
			wantOrder := []string{"third-registered", "second-registered", "first-registered"}
			if strings.Join(gotOrder, ",") != strings.Join(wantOrder, ",") {
				t.Fatalf("%s LIFO dispose order mismatch: got %v want %v", th.name, gotOrder, wantOrder)
			}
			if _, ok := container.Tools().Lookup("ext_contract_echo"); ok {
				t.Fatalf("%s tool leaked after unmount", th.name)
			}
			if _, _, ok := reg.Get("ext-contract"); ok {
				t.Fatalf("%s manifest leaked in registry after unmount", th.name)
			}
		})
	}
}

func TestWireV2_CrossTransport_ChaosAbruptDisconnectAndStaleEviction(t *testing.T) {
	for _, th := range allThreeTransports() {
		th := th
		t.Run(th.name+"/abrupt_disconnect_zero_leak", func(t *testing.T) {
			runtime.GC()
			time.Sleep(15 * time.Millisecond)
			baseG := runtime.NumGoroutine()

			ctx := context.Background()
			container := extruntime.NewContainer()
			hub := NewHub(HubOptions{})
			hub.BindRuntime(BindOptions{Container: container})

			dial, shutdown := th.start(t, hub, nil, PeerOptions{
				MaxConcurrentRequests: 16,
			})

			var inFlightCount atomic.Int32
			var canceledCount atomic.Int32
			allStarted := make(chan struct{})
			const burst = 6

			client, err := dial(ctx, "", PeerOptions{
				MaxConcurrentRequests: 16,
				Handler: func(reqCtx context.Context, method string, _ json.RawMessage, _ []AttachmentRef) (json.RawMessage, []AttachmentRef, error) {
					if method == MethodToolInvoke {
						if inFlightCount.Add(1) == burst {
							close(allStarted)
						}
						<-reqCtx.Done()
						canceledCount.Add(1)
						return nil, nil, reqCtx.Err()
					}
					return json.RawMessage(`{}`), nil, nil
				},
			})
			if err != nil {
				t.Fatalf("%s dial: %v", th.name, err)
			}

			regPayload, _ := json.Marshal(RegisterParams{
				PluginSlug: "ext-chaos",
				Manifest:   makeContractManifest("ext-chaos", th.kind),
			})
			if _, _, err := client.Call(ctx, MethodPluginRegister, regPayload); err != nil {
				t.Fatalf("%s register: %v", th.name, err)
			}

			var wg sync.WaitGroup
			errCh := make(chan error, burst)
			for i := 0; i < burst; i++ {
				wg.Add(1)
				go func() {
					defer wg.Done()
					_, _, callErr := hub.Call(ctx, "ext-chaos", MethodToolInvoke, json.RawMessage(`{"chaos":true}`))
					errCh <- callErr
				}()
			}

			select {
			case <-allStarted:
			case <-time.After(3 * time.Second):
				t.Fatalf("%s burst handlers did not all start (%d/%d)", th.name, inFlightCount.Load(), burst)
			}

			// Abrupt disconnect mid-burst!
			_ = client.Close()
			wg.Wait()
			close(errCh)

			for callErr := range errCh {
				if !errors.Is(callErr, ErrPeerClosed) {
					t.Fatalf("%s expected ErrPeerClosed during abrupt disconnect, got %v", th.name, callErr)
				}
			}

			deadline := time.Now().Add(2 * time.Second)
			for canceledCount.Load() < burst && time.Now().Before(deadline) {
				time.Sleep(10 * time.Millisecond)
			}
			if canceledCount.Load() != burst {
				t.Fatalf("%s expected %d remote handlers canceled, got %d", th.name, burst, canceledCount.Load())
			}

			_ = hub.Close()
			shutdown()

			// Verify zero goroutine leak.
			gDeadline := time.Now().Add(2 * time.Second)
			for time.Now().Before(gDeadline) {
				runtime.GC()
				if runtime.NumGoroutine() <= baseG+4 {
					break
				}
				time.Sleep(15 * time.Millisecond)
			}
			if after := runtime.NumGoroutine(); after > baseG+4 {
				t.Fatalf("%s goroutine leak: baseline=%d after=%d", th.name, baseG, after)
			}
		})

		if th.hasPing {
			t.Run(th.name+"/heartbeat_liveness_and_stale_eviction", func(t *testing.T) {
				ctx := context.Background()
				hub := NewHub(HubOptions{})
				defer func() { _ = hub.Close() }()

				var closed atomic.Int32
				dial, shutdown := th.start(t, hub, nil, PeerOptions{
					PingInterval: 25 * time.Millisecond,
					StaleTimeout: 90 * time.Millisecond,
					WriteTimeout: 50 * time.Millisecond,
					OnClose:      func(_ *Peer) { closed.Add(1) },
				})
				defer shutdown()

				client, err := dial(ctx, "", PeerOptions{})
				if err != nil {
					t.Fatalf("%s dial: %v", th.name, err)
				}

				// Healthy idle peer answering transport pings / receiving SSE heartbeats stays alive past StaleTimeout.
				time.Sleep(220 * time.Millisecond)
				if closed.Load() != 0 {
					t.Fatalf("%s healthy idle peer was erroneously evicted during active transport heartbeats", th.name)
				}

				// Disconnecting client triggers clean eviction on server side.
				_ = client.Close()
				deadline := time.Now().Add(2 * time.Second)
				for closed.Load() == 0 && time.Now().Before(deadline) {
					time.Sleep(10 * time.Millisecond)
				}
				if closed.Load() == 0 {
					t.Fatalf("%s closed peer was not evicted", th.name)
				}
			})
		}
	}
}

func TestWireV2_HTTPStreamEdgeCasesAndBugFixes(t *testing.T) {
	ctx := context.Background()

	// 1. Nil hub -> 503
	rec := httptest.NewRecorder()
	HTTPStreamHandler(nil, nil, PeerOptions{}).ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/stream", nil))
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 for nil hub, got %d", rec.Code)
	}

	// 2. Auth 401 / 403 / 405 / POST & DELETE validation errors
	hub := NewHub(HubOptions{})
	defer func() { _ = hub.Close() }()

	auth := func(r *http.Request) (string, error) {
		switch ExtractPluginToken(r) {
		case "tok-a":
			return "slug-a", nil
		case "tok-b":
			return "slug-b", nil
		case "tok-unpinned":
			return "", nil
		case "forbid":
			return "", ErrForbidden
		default:
			return "", ErrUnauthorized
		}
	}
	h := HTTPStreamHandler(hub, auth, PeerOptions{MaxFrameBytes: 512})

	for _, tc := range []struct {
		name   string
		method string
		tok    string
		sess   string
		body   string
		want   int
	}{
		{"unauth", http.MethodPost, "", "s1", `{}`, http.StatusUnauthorized},
		{"forbid", http.MethodPost, "forbid", "s1", `{}`, http.StatusForbidden},
		{"method_not_allowed", http.MethodPut, "tok-a", "s1", `{}`, http.StatusMethodNotAllowed},
		{"post_missing_session", http.MethodPost, "tok-a", "", `{}`, http.StatusBadRequest},
		{"post_unknown_session", http.MethodPost, "tok-a", "unknown", `{}`, http.StatusNotFound},
		{"delete_missing_session", http.MethodDelete, "tok-a", "", "", http.StatusBadRequest},
		{"delete_unknown_session", http.MethodDelete, "tok-a", "unknown", "", http.StatusNotFound},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(tc.method, "/stream", strings.NewReader(tc.body))
			if tc.tok != "" {
				req.Header.Set(HeaderPluginToken, tc.tok)
			}
			if tc.sess != "" {
				req.Header.Set(HeaderWireSession, tc.sess)
			}
			rr := httptest.NewRecorder()
			h.ServeHTTP(rr, req)
			if rr.Code != tc.want {
				t.Fatalf("%s: status=%d want=%d body=%s", tc.name, rr.Code, tc.want, rr.Body.String())
			}
		})
	}

	// 3. Cross-slug session hijack on POST & DELETE must return 403!
	ts := httptest.NewServer(h)
	defer ts.Close()

	clientA, err := DialHTTPStream(ctx, ts.URL, "tok-a", PeerOptions{})
	if err != nil {
		t.Fatalf("DialHTTPStream tok-a: %v", err)
	}
	defer func() { _ = clientA.Close() }()
	sessID := clientA.transport.(*httpStreamClientTransport).sessionID

	// Empty and oversized POST against an ACTIVE authorized session -> 400 and 413!
	emptyReq, _ := http.NewRequest(http.MethodPost, ts.URL, strings.NewReader("   "))
	emptyReq.Header.Set(HeaderPluginToken, "tok-a")
	emptyReq.Header.Set(HeaderWireSession, sessID)
	emptyResp, err := http.DefaultClient.Do(emptyReq)
	if err != nil {
		t.Fatalf("empty post: %v", err)
	}
	emptyResp.Body.Close()
	if emptyResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for empty POST on active session, got %d", emptyResp.StatusCode)
	}

	overReq, _ := http.NewRequest(http.MethodPost, ts.URL, strings.NewReader(strings.Repeat("x", 600)))
	overReq.Header.Set(HeaderPluginToken, "tok-a")
	overReq.Header.Set(HeaderWireSession, sessID)
	overResp, err := http.DefaultClient.Do(overReq)
	if err != nil {
		t.Fatalf("oversized post: %v", err)
	}
	overResp.Body.Close()
	if overResp.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("expected 413 for oversized POST on active session, got %d", overResp.StatusCode)
	}

	postHijack, _ := http.NewRequest(http.MethodPost, ts.URL, strings.NewReader(`{"jsonrpc":"2.0"}`))
	postHijack.Header.Set(HeaderPluginToken, "tok-b")
	postHijack.Header.Set(HeaderWireSession, sessID)
	resp, err := http.DefaultClient.Do(postHijack)
	if err != nil {
		t.Fatalf("post hijack: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 on cross-slug POST hijack, got %d", resp.StatusCode)
	}

	delHijack, _ := http.NewRequest(http.MethodDelete, ts.URL, nil)
	delHijack.Header.Set(HeaderPluginToken, "tok-b")
	delHijack.Header.Set(HeaderWireSession, sessID)
	resp2, err := http.DefaultClient.Do(delHijack)
	if err != nil {
		t.Fatalf("delete hijack: %v", err)
	}
	resp2.Body.Close()
	if resp2.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 on cross-slug DELETE hijack, got %d", resp2.StatusCode)
	}

	// Unpinned caller (authedSlug == "") must ALSO be rejected with 403 on pinned session POST & DELETE!
	unpinnedPost, _ := http.NewRequest(http.MethodPost, ts.URL, strings.NewReader(`{"jsonrpc":"2.0"}`))
	unpinnedPost.Header.Set(HeaderPluginToken, "tok-unpinned")
	unpinnedPost.Header.Set(HeaderWireSession, sessID)
	respUnp1, err := http.DefaultClient.Do(unpinnedPost)
	if err != nil {
		t.Fatalf("unpinned post hijack: %v", err)
	}
	respUnp1.Body.Close()
	if respUnp1.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for unpinned caller on pinned session POST, got %d", respUnp1.StatusCode)
	}

	unpinnedDel, _ := http.NewRequest(http.MethodDelete, ts.URL, nil)
	unpinnedDel.Header.Set(HeaderPluginToken, "tok-unpinned")
	unpinnedDel.Header.Set(HeaderWireSession, sessID)
	respUnp2, err := http.DefaultClient.Do(unpinnedDel)
	if err != nil {
		t.Fatalf("unpinned delete hijack: %v", err)
	}
	respUnp2.Body.Close()
	if respUnp2.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for unpinned caller on pinned session DELETE, got %d", respUnp2.StatusCode)
	}

	// 4. DialHTTPStream error cases: empty URL, missing session header, unreachable URL
	if _, err := DialHTTPStream(ctx, "", "", PeerOptions{}); err == nil {
		t.Fatal("expected error for empty endpointURL")
	}
	noSessSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	defer noSessSrv.Close()
	if _, err := DialHTTPStream(ctx, noSessSrv.URL, "", PeerOptions{}); err == nil || !strings.Contains(err.Error(), HeaderWireSession) {
		t.Fatalf("expected missing session header error, got %v", err)
	}

	// 5. SSE multiline payload + comments + maxBytes enforcement
	sseInput := ": keepalive comment\n\nevent: frame\ndata: {\"a\":\ndata: 1}\n\n"
	ev, data, err := readSSEFrame(bufio.NewReader(strings.NewReader(sseInput)), 1024)
	if err != nil || ev != "frame" || string(data) != "{\"a\":\n1}" {
		t.Fatalf("multiline readSSEFrame = (%q, %q, %v)", ev, string(data), err)
	}
	if _, _, err := readSSEFrame(bufio.NewReader(strings.NewReader("data: "+strings.Repeat("a", 100)+"\n\n")), 32); err == nil {
		t.Fatal("expected oversized SSE frame to fail")
	}

	// 6. Hub.InvokeHTTP offline error + decode error
	if _, err := hub.InvokeHTTP(ctx, "offline", HTTPInvokeParams{Method: http.MethodGet, Path: "/"}); !errors.Is(err, ErrPluginOffline) {
		t.Fatalf("expected ErrPluginOffline for InvokeHTTP, got %v", err)
	}

	// 7. Bug fix regression: handler returning invalid JSON result MUST return CodeInternalError instead of hanging caller!
	mt := newMockTransport(extsdk.TransportUnixSocket)
	replyCh := make(chan Frame, 2)
	mt.writeFn = func(_ context.Context, payload []byte) error {
		var f Frame
		if err := json.Unmarshal(payload, &f); err == nil {
			replyCh <- f
		}
		return nil
	}
	pBadRes := NewPeer(mt, PeerOptions{
		Handler: func(context.Context, string, json.RawMessage, []AttachmentRef) (json.RawMessage, []AttachmentRef, error) {
			return json.RawMessage(`{invalid-json`), nil, nil
		},
	})
	defer pBadRes.Close()

	// Also verify id-less error frame (Method=="" && ID==0) is ignored cleanly without spawning a request.
	mt.readCh <- []byte(`{"jsonrpc":"2.0","error":{"code":-32700,"message":"ignored"}}`)

	reqBytes, _ := json.Marshal(Frame{JSONRPC: JSONRPCVersion, ID: 42, Method: MethodToolInvoke})
	mt.readCh <- reqBytes
	select {
	case respFrame := <-replyCh:
		if respFrame.ID != 42 || respFrame.Error == nil || respFrame.Error.Code != CodeInternalError {
			t.Fatalf("expected CodeInternalError for invalid handler JSON result, got %+v", respFrame)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("caller hung when handler returned invalid JSON result")
	}

	// 8. Verify writeSSEEvent handles payloads with embedded newlines cleanly
	recSSE := httptest.NewRecorder()
	if err := writeSSEEvent(recSSE, recSSE, "frame", []byte("line1\r\nline2\nline3")); err != nil {
		t.Fatalf("writeSSEEvent multiline: %v", err)
	}
	ev2, data2, err := readSSEFrame(bufio.NewReader(bytes.NewReader(recSSE.Body.Bytes())), 1024)
	if err != nil || ev2 != "frame" || string(data2) != "line1\nline2\nline3" {
		t.Fatalf("writeSSEEvent roundtrip = (%q, %q, %v)", ev2, string(data2), err)
	}
	_ = io.Discard
}
