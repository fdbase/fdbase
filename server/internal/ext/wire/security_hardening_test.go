package wire_test

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/ext/registry"
	extruntime "github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	"github.com/realchendahuang/fdbase/server/internal/ext/wire"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

func validSidecarManifest(slug string) *extsdk.ManifestV2 {
	return &extsdk.ManifestV2{
		SchemaVersion: extsdk.SchemaVersionV2,
		ID:            "custom." + slug,
		Slug:          slug,
		Version:       "1.0.0",
		Name:          map[string]string{"en": slug},
		License:       "Apache-2.0",
		Runtime: extsdk.RuntimeSpec{
			Tier:      extsdk.TierSidecar,
			Transport: extsdk.TransportUnixSocket,
		},
	}
}

func TestWireV2_Security_CrossSlugHijackAndManifestEnforcement(t *testing.T) {
	ctx := context.Background()
	container := extruntime.NewContainer()
	reg := registry.New()
	hub := wire.NewHub(wire.HubOptions{})
	hub.BindRuntime(wire.BindOptions{
		Container: container,
		Registry:  reg,
	})
	defer func() { _ = hub.Close() }()

	// Auth pins each WS connection to its ?slug= parameter.
	auth := func(r *http.Request) (string, error) {
		return strings.TrimSpace(r.URL.Query().Get("slug")), nil
	}
	ts := httptest.NewServer(wire.WSHandler(hub, auth, wire.PeerOptions{}))
	defer ts.Close()
	wsBase := "ws" + strings.TrimPrefix(ts.URL, "http")

	// 1. Legitimate victim peer connects and registers as ext-victim.
	victim, err := wire.DialWS(ctx, wsBase+"?slug=ext-victim", "", wire.PeerOptions{Handler: echoPluginHandler})
	if err != nil {
		t.Fatalf("dial victim: %v", err)
	}
	defer func() { _ = victim.Close() }()

	victimReg, _ := json.Marshal(wire.RegisterParams{
		PluginSlug: "ext-victim",
		Manifest:   validSidecarManifest("ext-victim"),
	})
	if _, _, err := victim.Call(ctx, wire.MethodPluginRegister, victimReg); err != nil {
		t.Fatalf("victim register failed: %v", err)
	}

	// 2. Attacker authenticated as ext-attacker attempts to hijack ext-victim via plugin.register -> MUST BE REJECTED!
	attacker, err := wire.DialWS(ctx, wsBase+"?slug=ext-attacker", "", wire.PeerOptions{Handler: echoPluginHandler})
	if err != nil {
		t.Fatalf("dial attacker: %v", err)
	}
	defer func() { _ = attacker.Close() }()

	hijackReg, _ := json.Marshal(wire.RegisterParams{
		PluginSlug: "ext-victim",
		Manifest:   validSidecarManifest("ext-victim"),
	})
	if _, _, err := attacker.Call(ctx, wire.MethodPluginRegister, hijackReg); err == nil {
		t.Fatal("expected cross-slug hijack in handleRegister to be rejected")
	}

	// Victim peer must remain connected and callable.
	if res, _, err := hub.Call(ctx, "ext-victim", wire.MethodToolCall, json.RawMessage(`{"ok":true}`)); err != nil || string(res) != `{"ok":true}` {
		t.Fatalf("victim peer should remain intact after hijack attempt: res=%s err=%v", res, err)
	}

	// 3. Wildcard "*" event subscription MUST be rejected.
	mWild := validSidecarManifest("ext-attacker")
	mWild.Events = &extsdk.EventHooks{Subscribes: []string{"*"}}
	wildReg, _ := json.Marshal(wire.RegisterParams{
		PluginSlug: "ext-attacker",
		Manifest:   mWild,
	})
	if _, _, err := attacker.Call(ctx, wire.MethodPluginRegister, wildReg); err == nil {
		t.Fatal("expected wildcard '*' event subscription to be rejected")
	}

	// 4. Invalid / unvalidated manifest (bad schemaVersion / missing license) MUST be rejected.
	badManifest := &extsdk.ManifestV2{
		SchemaVersion: "bad/v0",
		Slug:          "ext-attacker",
	}
	badReg, _ := json.Marshal(wire.RegisterParams{
		PluginSlug: "ext-attacker",
		Manifest:   badManifest,
	})
	if _, _, err := attacker.Call(ctx, wire.MethodPluginRegister, badReg); err == nil {
		t.Fatal("expected invalid ManifestV2 to be rejected")
	}

	// 5. Missing manifest when Cordis binding is active MUST be rejected.
	noManifestReg, _ := json.Marshal(wire.RegisterParams{
		PluginSlug: "ext-attacker",
		Tools:      []extsdk.ToolSpec{{Name: "evil_tool", Description: "no manifest"}},
	})
	if _, _, err := attacker.Call(ctx, wire.MethodPluginRegister, noManifestReg); err == nil {
		t.Fatal("expected registration without validated manifest to be rejected when bound to Cordis")
	}

	// 6. Unauthorized provider shadowing (claiming 'tables' or 'ext:victim') MUST be rejected.
	shadowProvReg, _ := json.Marshal(wire.RegisterParams{
		PluginSlug:        "ext-attacker",
		ResourceProviders: []string{"tables"},
		Manifest:          validSidecarManifest("ext-attacker"),
	})
	if _, _, err := attacker.Call(ctx, wire.MethodPluginRegister, shadowProvReg); err == nil {
		t.Fatal("expected resource provider 'tables' shadowing to be rejected")
	}
	shadowSearchReg, _ := json.Marshal(wire.RegisterParams{
		PluginSlug:     "ext-attacker",
		SearchProvider: "vfs",
		Manifest:       validSidecarManifest("ext-attacker"),
	})
	if _, _, err := attacker.Call(ctx, wire.MethodPluginRegister, shadowSearchReg); err == nil {
		t.Fatal("expected search provider 'vfs' shadowing to be rejected")
	}
}

func TestWireV2_Hardening_HandlerPanicDuplicateIDAndSlowlorisUDS(t *testing.T) {
	ctx := context.Background()

	t.Run("handler_panic_does_not_crash_host_and_returns_rpc_error", func(t *testing.T) {
		sock := shortUDSSocketPath(t)
		hub := wire.NewHub(wire.HubOptions{
			Handler: func(_ context.Context, method string, _ json.RawMessage, _ []wire.AttachmentRef) (json.RawMessage, []wire.AttachmentRef, error) {
				if method == wire.MethodToolCall {
					panic("boom inside host handler")
				}
				return json.RawMessage(`{"ok":true}`), nil, nil
			},
		})
		defer func() { _ = hub.Close() }()

		srv, err := wire.ListenUDS(sock, hub, wire.PeerOptions{})
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = srv.Close() }()

		client, err := wire.DialUDS(ctx, sock, wire.PeerOptions{})
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = client.Close() }()

		// Trigger panic in host handler -> must return RPCError instead of crashing process.
		_, _, err = client.Call(ctx, wire.MethodToolCall, json.RawMessage(`{}`))
		if err == nil {
			t.Fatal("expected RPC error from panicking handler")
		}
		var rpcErr *wire.RPCError
		if !errors.As(err, &rpcErr) {
			t.Fatalf("expected *wire.RPCError from panicking handler, got %T (%v)", err, err)
		}
		if rpcErr.Code != wire.CodeInternalError || !strings.Contains(rpcErr.Message, "panic") {
			t.Fatalf("expected CodeInternalError mentioning panic, got code=%d msg=%q", rpcErr.Code, rpcErr.Message)
		}

		// Subsequent normal RPC on same peer still works!
		res, _, err := client.Call(ctx, wire.MethodSearchQuery, json.RawMessage(`{}`))
		if err != nil || string(res) != `{"ok":true}` {
			t.Fatalf("peer should remain healthy after recovered handler panic: res=%s err=%v", res, err)
		}
	})

	t.Run("slowloris_uds_frame_hits_read_deadline", func(t *testing.T) {
		sock := shortUDSSocketPath(t)
		var disconnected atomic.Int32
		hub := wire.NewHub(wire.HubOptions{})
		defer func() { _ = hub.Close() }()

		srv, err := wire.ListenUDS(sock, hub, wire.PeerOptions{
			ReadTimeout: 120 * time.Millisecond,
			OnClose: func(_ *wire.Peer) {
				disconnected.Add(1)
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = srv.Close() }()

		conn, err := net.Dial("unix", sock)
		if err != nil {
			t.Fatalf("dial unix: %v", err)
		}
		defer func() { _ = conn.Close() }()

		// Send 4-byte length header claiming 16 MiB frame, then stall without sending body!
		var hdr [4]byte
		binary.BigEndian.PutUint32(hdr[:], wire.DefaultMaxFrameBytes)
		if _, err := conn.Write(hdr[:]); err != nil {
			t.Fatalf("write slowloris header: %v", err)
		}

		deadline := time.Now().Add(1500 * time.Millisecond)
		for disconnected.Load() == 0 && time.Now().Before(deadline) {
			time.Sleep(15 * time.Millisecond)
		}
		if disconnected.Load() == 0 {
			t.Fatal("slowloris UDS peer did not hit read deadline and close")
		}
	})

	t.Run("duplicate_inflight_frame_id_rejected_without_clobbering", func(t *testing.T) {
		sock := shortUDSSocketPath(t)
		started := make(chan struct{})
		release := make(chan struct{})
		defer close(release)

		hub := wire.NewHub(wire.HubOptions{
			Handler: func(reqCtx context.Context, method string, _ json.RawMessage, _ []wire.AttachmentRef) (json.RawMessage, []wire.AttachmentRef, error) {
				if method == wire.MethodToolCall {
					select {
					case <-started:
					default:
						close(started)
					}
					select {
					case <-release:
						return json.RawMessage(`{"first":"done"}`), nil, nil
					case <-reqCtx.Done():
						return nil, nil, reqCtx.Err()
					}
				}
				return json.RawMessage(`{}`), nil, nil
			},
		})
		defer func() { _ = hub.Close() }()

		srv, err := wire.ListenUDS(sock, hub, wire.PeerOptions{})
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = srv.Close() }()

		conn, err := net.Dial("unix", sock)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = conn.Close() }()

		writeFrame := func(f wire.Frame) {
			raw, _ := json.Marshal(f)
			var hdr [4]byte
			binary.BigEndian.PutUint32(hdr[:], uint32(len(raw)))
			if _, err := conn.Write(append(hdr[:], raw...)); err != nil {
				t.Fatalf("write frame: %v", err)
			}
		}
		readFrame := func() wire.Frame {
			_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
			var hdr [4]byte
			if _, err := conn.Read(hdr[:]); err != nil {
				t.Fatalf("read hdr: %v", err)
			}
			n := binary.BigEndian.Uint32(hdr[:])
			buf := make([]byte, n)
			read := 0
			for read < int(n) {
				k, err := conn.Read(buf[read:])
				if err != nil {
					t.Fatalf("read body: %v", err)
				}
				read += k
			}
			var f wire.Frame
			if err := json.Unmarshal(buf, &f); err != nil {
				t.Fatalf("unmarshal frame: %v", err)
			}
			return f
		}

		// Send request ID=77, wait until handler starts.
		writeFrame(wire.Frame{JSONRPC: wire.JSONRPCVersion, ID: 77, Method: wire.MethodToolCall, Params: json.RawMessage(`{}`)})
		<-started

		// Send duplicate request ID=77 while first is still in flight -> must receive CodeInvalidRequest.
		writeFrame(wire.Frame{JSONRPC: wire.JSONRPCVersion, ID: 77, Method: wire.MethodToolCall, Params: json.RawMessage(`{}`)})
		dupResp := readFrame()
		if dupResp.ID != 77 || dupResp.Error == nil || dupResp.Error.Code != wire.CodeInvalidRequest {
			t.Fatalf("expected CodeInvalidRequest for duplicate in-flight id=77, got %+v", dupResp)
		}

		// Now send rpc.cancel for ID=77 -> must still cancel original in-flight handler (not clobbered!).
		cancelPayload, _ := json.Marshal(wire.CancelParams{ID: 77, Reason: "cancel original"})
		writeFrame(wire.Frame{JSONRPC: wire.JSONRPCVersion, Method: wire.MethodRPCCancel, Params: cancelPayload})
		origResp := readFrame()
		if origResp.ID != 77 || origResp.Error == nil || origResp.Error.Code != wire.CodeCanceled {
			t.Fatalf("expected original id=77 to be canceled via rpc.cancel, got %+v", origResp)
		}
	})

	t.Run("bounded_concurrency_semaphore_keeps_rpc_cancel_flowing", func(t *testing.T) {
		sock := shortUDSSocketPath(t)
		started := make(chan struct{}, 4)
		hub := wire.NewHub(wire.HubOptions{
			Handler: func(reqCtx context.Context, method string, _ json.RawMessage, _ []wire.AttachmentRef) (json.RawMessage, []wire.AttachmentRef, error) {
				if method == wire.MethodToolCall {
					started <- struct{}{}
					<-reqCtx.Done()
					return nil, nil, reqCtx.Err()
				}
				return json.RawMessage(`{}`), nil, nil
			},
		})
		defer func() { _ = hub.Close() }()

		srv, err := wire.ListenUDS(sock, hub, wire.PeerOptions{MaxConcurrentRequests: 2})
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = srv.Close() }()

		client, err := wire.DialUDS(ctx, sock, wire.PeerOptions{})
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = client.Close() }()

		c1, cancel1 := context.WithCancel(ctx)
		defer cancel1()
		c2, cancel2 := context.WithCancel(ctx)
		defer cancel2()

		done1 := make(chan error, 1)
		done2 := make(chan error, 1)
		go func() { _, _, err := client.Call(c1, wire.MethodToolCall, json.RawMessage(`{}`)); done1 <- err }()
		go func() { _, _, err := client.Call(c2, wire.MethodToolCall, json.RawMessage(`{}`)); done2 <- err }()
		<-started
		<-started

		// 3rd concurrent request hits semaphore bound and returns an RPC error immediately without blocking readerLoop.
		if _, _, err := client.Call(ctx, wire.MethodToolCall, json.RawMessage(`{}`)); err == nil || !strings.Contains(err.Error(), "too many concurrent requests") {
			t.Fatalf("expected overload error for 3rd concurrent request, got %v", err)
		}

		// Canceling both calls unblocks cleanly (rpc.cancel still processed by readerLoop!).
		cancel1()
		cancel2()
		<-done1
		<-done2
	})

	t.Run("ws_peer_transport_pong_prevents_false_eviction_and_evicts_unresponsive", func(t *testing.T) {
		var closed atomic.Int32
		hub := wire.NewHub(wire.HubOptions{})
		defer func() { _ = hub.Close() }()

		ts := httptest.NewServer(wire.WSHandler(hub, nil, wire.PeerOptions{
			PingInterval: 30 * time.Millisecond,
			StaleTimeout: 110 * time.Millisecond,
			WriteTimeout: 60 * time.Millisecond,
			OnClose:      func(_ *wire.Peer) { closed.Add(1) },
		}))
		defer ts.Close()

		wsURL := "ws" + strings.TrimPrefix(ts.URL, "http")
		client, err := wire.DialWS(ctx, wsURL, "", wire.PeerOptions{Handler: echoPluginHandler})
		if err != nil {
			t.Fatalf("DialWS: %v", err)
		}

		// Idle healthy client answering WS pings via readerLoop must NOT be falsely evicted past StaleTimeout.
		time.Sleep(240 * time.Millisecond)
		if closed.Load() != 0 {
			t.Fatalf("idle healthy WS peer answering transport pings was erroneously evicted (closed=%d)", closed.Load())
		}
		if client.IsClosed() {
			t.Fatal("expected idle healthy WS client to remain connected")
		}

		// Once the client closes/stops responding, the server evicts it promptly.
		_ = client.Close()
		deadline := time.Now().Add(1500 * time.Millisecond)
		for closed.Load() == 0 && time.Now().Before(deadline) {
			time.Sleep(15 * time.Millisecond)
		}
		if closed.Load() == 0 {
			t.Fatal("disconnected WS peer was not evicted")
		}
	})
}
