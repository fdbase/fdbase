package wire

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func shortWave2AUDSSock(t *testing.T) string {
	t.Helper()
	dir, err := os.MkdirTemp("/tmp", "fdbw2a-")
	if err != nil {
		t.Fatalf("mkdirtemp: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	return filepath.Join(dir, "w.sock")
}

func TestPeerInboundRequestTimeout_ReleasesSemaphoreSlot(t *testing.T) {
	ctx := context.Background()
	sock := shortWave2AUDSSock(t)

	started := make(chan struct{}, 4)
	var handlerTimeouts atomic.Int32
	hub := NewHub(HubOptions{
		Handler: func(reqCtx context.Context, method string, params json.RawMessage, _ []AttachmentRef) (json.RawMessage, []AttachmentRef, error) {
			if method == MethodToolInvoke && string(params) == `{"stall":true}` {
				started <- struct{}{}
				<-reqCtx.Done()
				if errors.Is(reqCtx.Err(), context.DeadlineExceeded) {
					handlerTimeouts.Add(1)
				}
				return nil, nil, reqCtx.Err()
			}
			return json.RawMessage(`{"ok":true}`), nil, nil
		},
	})
	defer func() { _ = hub.Close() }()

	opts := PeerOptions{
		MaxConcurrentRequests: 2,
	}.Apply(WithInboundRequestTimeout(70 * time.Millisecond))

	srv, err := ListenUDS(sock, hub, opts)
	if err != nil {
		t.Fatalf("ListenUDS: %v", err)
	}
	defer func() { _ = srv.Close() }()

	client, err := DialUDS(ctx, sock, PeerOptions{})
	if err != nil {
		t.Fatalf("DialUDS: %v", err)
	}
	defer func() { _ = client.Close() }()

	// Occupy both reqSem slots with stalled requests that do not send rpc.cancel from client.
	errCh := make(chan error, 2)
	for i := 0; i < 2; i++ {
		go func() {
			_, _, callErr := client.Call(ctx, MethodToolInvoke, json.RawMessage(`{"stall":true}`))
			errCh <- callErr
		}()
	}
	<-started
	<-started

	// While both slots are occupied, a 3rd concurrent request immediately hits overload error.
	if _, _, overloadErr := client.Call(ctx, MethodToolInvoke, json.RawMessage(`{"fast":true}`)); overloadErr == nil || !strings.Contains(overloadErr.Error(), "too many concurrent requests") {
		t.Fatalf("expected semaphore overload error while slots occupied, got %v", overloadErr)
	}

	// Both stalled requests must time out automatically on the server via InboundRequestTimeout.
	for i := 0; i < 2; i++ {
		select {
		case callErr := <-errCh:
			var rpcErr *RPCError
			if !errors.As(callErr, &rpcErr) || rpcErr.Code != CodeCanceled {
				t.Fatalf("expected CodeCanceled timeout RPC error, got %v", callErr)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for inbound request timeout")
		}
	}
	if handlerTimeouts.Load() != 2 {
		t.Fatalf("expected 2 handler DeadlineExceeded cancellations, got %d", handlerTimeouts.Load())
	}

	// Semaphore slots must now be fully released so fresh requests succeed immediately.
	for i := 0; i < 2; i++ {
		res, _, err := client.Call(ctx, MethodToolInvoke, json.RawMessage(`{"fast":true}`))
		if err != nil || string(res) != `{"ok":true}` {
			t.Fatalf("expected fresh request %d to succeed after timeout release, got res=%s err=%v", i, res, err)
		}
	}
}

func TestPeerSequentialRequests_MaxConcurrentOne_NeverHitsOverload(t *testing.T) {
	// 1. Deterministic happens-before invariant: reqSem slot and inFlight entry MUST
	//    be released BEFORE the response frame is written to the transport, so a peer
	//    that immediately pipelines the next request upon receiving a response can never
	//    observe a spurious "-32603: too many concurrent requests" or duplicate-ID error.
	mt := newMockTransport("mock")
	var peer atomic.Pointer[Peer]
	writeChecked := make(chan error, 1)
	mt.writeFn = func(_ context.Context, payload []byte) error {
		p := peer.Load()
		semUsed := len(p.reqSem)
		var f Frame
		if err := json.Unmarshal(payload, &f); err != nil {
			writeChecked <- err
			return nil
		}
		if f.ID >= 1 {
			p.inFlightMu.Lock()
			_, stillInFlight := p.inFlight[f.ID]
			p.inFlightMu.Unlock()
			if semUsed != 0 || stillInFlight {
				writeChecked <- fmt.Errorf("id=%d response written before cleanup: reqSem=%d stillInFlight=%v", f.ID, semUsed, stillInFlight)
			} else {
				writeChecked <- nil
			}
		}
		return nil
	}
	p := NewPeer(mt, PeerOptions{
		MaxConcurrentRequests: 1,
		Handler: func(_ context.Context, _ string, _ json.RawMessage, _ []AttachmentRef) (json.RawMessage, []AttachmentRef, error) {
			return json.RawMessage(`{"ok":true}`), nil, nil
		},
	})
	peer.Store(p)
	defer func() { _ = p.Close() }()

	for id := uint64(1); id <= 50; id++ {
		reqRaw, _ := json.Marshal(Frame{JSONRPC: JSONRPCVersion, ID: id, Method: MethodToolInvoke, Params: json.RawMessage(`{}`)})
		mt.readCh <- reqRaw
		select {
		case err := <-writeChecked:
			if err != nil {
				t.Fatal(err)
			}
		case <-time.After(2 * time.Second):
			t.Fatalf("timed out waiting for mock response write id=%d", id)
		}
	}

	// 2. End-to-end UDS sequential calls with MaxConcurrentRequests=1.
	ctx := context.Background()
	sock := shortWave2AUDSSock(t)

	hub := NewHub(HubOptions{
		Handler: func(_ context.Context, _ string, _ json.RawMessage, _ []AttachmentRef) (json.RawMessage, []AttachmentRef, error) {
			return json.RawMessage(`{"ok":true}`), nil, nil
		},
	})
	defer func() { _ = hub.Close() }()

	srv, err := ListenUDS(sock, hub, PeerOptions{MaxConcurrentRequests: 1})
	if err != nil {
		t.Fatalf("ListenUDS: %v", err)
	}
	defer func() { _ = srv.Close() }()

	client, err := DialUDS(ctx, sock, PeerOptions{})
	if err != nil {
		t.Fatalf("DialUDS: %v", err)
	}
	defer func() { _ = client.Close() }()

	for i := 0; i < 200; i++ {
		res, _, callErr := client.Call(ctx, MethodToolInvoke, json.RawMessage(`{"fast":true}`))
		if callErr != nil || string(res) != `{"ok":true}` {
			t.Fatalf("sequential request %d failed: res=%s err=%v", i, res, callErr)
		}
	}
}

func TestPeerPingLoop_IdleHealthyWSAndHTTPStreamNotEvicted(t *testing.T) {
	ctx := context.Background()

	t.Run("reverse_ws_idle_plugin_survives_past_stale_timeout", func(t *testing.T) {
		var serverClosed atomic.Int32
		hub := NewHub(HubOptions{
			Handler: func(_ context.Context, _ string, params json.RawMessage, _ []AttachmentRef) (json.RawMessage, []AttachmentRef, error) {
				return params, nil, nil
			},
		})
		defer func() { _ = hub.Close() }()

		ts := httptest.NewServer(WSHandler(hub, nil, PeerOptions{
			PingInterval: 25 * time.Millisecond,
			StaleTimeout: 90 * time.Millisecond,
			WriteTimeout: 50 * time.Millisecond,
			OnClose:      func(_ *Peer) { serverClosed.Add(1) },
		}))
		defer ts.Close()

		wsURL := "ws" + strings.TrimPrefix(ts.URL, "http")
		client, err := DialWS(ctx, wsURL, "", PeerOptions{})
		if err != nil {
			t.Fatalf("DialWS: %v", err)
		}
		defer func() { _ = client.Close() }()

		// Stay completely idle (zero app-layer frames) for >2.5x StaleTimeout while answering WS Pings.
		time.Sleep(240 * time.Millisecond)
		if serverClosed.Load() != 0 {
			t.Fatalf("idle healthy WS peer was falsely evicted (closed=%d)", serverClosed.Load())
		}
		// Verify RPC still succeeds after idle period.
		res, _, err := client.Call(ctx, MethodToolInvoke, json.RawMessage(`{"still":"alive"}`))
		if err != nil || string(res) != `{"still":"alive"}` {
			t.Fatalf("expected RPC after idle period to succeed, got res=%s err=%v", res, err)
		}
	})

	t.Run("http_stream_sse_ping_refreshes_liveness_without_false_eviction", func(t *testing.T) {
		var serverClosed atomic.Int32
		hub := NewHub(HubOptions{
			Handler: func(_ context.Context, _ string, params json.RawMessage, _ []AttachmentRef) (json.RawMessage, []AttachmentRef, error) {
				return params, nil, nil
			},
		})
		defer func() { _ = hub.Close() }()

		ts := httptest.NewServer(HTTPStreamHandler(hub, nil, PeerOptions{
			PingInterval: 25 * time.Millisecond,
			StaleTimeout: 90 * time.Millisecond,
			WriteTimeout: 50 * time.Millisecond,
			OnClose:      func(_ *Peer) { serverClosed.Add(1) },
		}))
		defer ts.Close()

		client, err := DialHTTPStream(ctx, ts.URL, "", PeerOptions{})
		if err != nil {
			t.Fatalf("DialHTTPStream: %v", err)
		}
		defer func() { _ = client.Close() }()

		initialPong := client.LastPong()
		initialApp := client.LastAppActivity()

		// Stay idle >2.5x StaleTimeout while server pushes SSE `event: ping` frames.
		time.Sleep(240 * time.Millisecond)
		if serverClosed.Load() != 0 {
			t.Fatalf("idle healthy HTTPStream peer was falsely evicted (closed=%d)", serverClosed.Load())
		}
		if !client.LastPong().After(initialPong) {
			t.Fatalf("expected client LastPong() to advance on SSE ping (initial=%v, now=%v)", initialPong, client.LastPong())
		}
		if !client.LastAlive().After(initialApp) {
			t.Fatalf("expected client LastAlive() to advance on SSE ping (app=%v, alive=%v)", initialApp, client.LastAlive())
		}

		// Verify RPC still succeeds after idle period.
		res, _, err := client.Call(ctx, MethodToolInvoke, json.RawMessage(`{"sse":"alive"}`))
		if err != nil || string(res) != `{"sse":"alive"}` {
			t.Fatalf("expected HTTPStream RPC after idle period to succeed, got res=%s err=%v", res, err)
		}
	})
}

func TestUDSServer_SecurePermissionsAndPeerUIDVerification(t *testing.T) {
	ctx := context.Background()

	// 1. Socket mode must be 0o600 and same-UID dialer must succeed via real kernel peercred.
	sockOK := shortWave2AUDSSock(t)
	hubOK := NewHub(HubOptions{
		Handler: func(_ context.Context, _ string, params json.RawMessage, _ []AttachmentRef) (json.RawMessage, []AttachmentRef, error) {
			return params, nil, nil
		},
	})
	defer func() { _ = hubOK.Close() }()

	srvOK, err := ListenUDS(sockOK, hubOK, PeerOptions{})
	if err != nil {
		t.Fatalf("ListenUDS: %v", err)
	}
	defer func() { _ = srvOK.Close() }()

	fi, err := os.Stat(sockOK)
	if err != nil {
		t.Fatalf("Stat(%s): %v", sockOK, err)
	}
	if perm := fi.Mode().Perm(); perm != 0o600 {
		t.Fatalf("expected UDS socket mode 0600, got %04o", perm)
	}

	clientOK, err := DialUDS(ctx, sockOK, PeerOptions{})
	if err != nil {
		t.Fatalf("DialUDS same-UID: %v", err)
	}
	defer func() { _ = clientOK.Close() }()

	res, _, err := clientOK.Call(ctx, MethodToolInvoke, json.RawMessage(`{"uid":"matched"}`))
	if err != nil || string(res) != `{"uid":"matched"}` {
		t.Fatalf("expected same-UID UDS RPC to succeed, got res=%s err=%v", res, err)
	}

	// 2. Mismatched AllowedPeerUID must reject & immediately close incoming UDS connections.
	sockDeny := shortWave2AUDSSock(t)
	hubDeny := NewHub(HubOptions{
		Handler: func(_ context.Context, _ string, params json.RawMessage, _ []AttachmentRef) (json.RawMessage, []AttachmentRef, error) {
			return params, nil, nil
		},
	})
	defer func() { _ = hubDeny.Close() }()

	srvDeny, err := ListenUDS(sockDeny, hubDeny, PeerOptions{}.Apply(WithAllowedPeerUID(os.Geteuid()+1)))
	if err != nil {
		t.Fatalf("ListenUDS deny: %v", err)
	}
	defer func() { _ = srvDeny.Close() }()

	clientDeny, err := DialUDS(ctx, sockDeny, PeerOptions{DefaultRPCTimeout: 500 * time.Millisecond})
	if err != nil {
		t.Fatalf("DialUDS: %v", err)
	}
	defer func() { _ = clientDeny.Close() }()

	select {
	case <-clientDeny.Closed():
	case <-time.After(1 * time.Second):
		t.Fatal("expected UDS server to reject and close peer with mismatched UID")
	}

	// 3. Peer credential lookup error must also reject the connection cleanly.
	sockCredErr := shortWave2AUDSSock(t)
	hubCredErr := NewHub(HubOptions{})
	defer func() { _ = hubCredErr.Close() }()

	srvCredErr, err := ListenUDS(sockCredErr, hubCredErr, PeerOptions{})
	if err != nil {
		t.Fatalf("ListenUDS credErr: %v", err)
	}
	defer func() { _ = srvCredErr.Close() }()

	c1, c2 := net.Pipe()
	defer c1.Close()
	defer c2.Close()
	if err := srvCredErr.verifyPeerCred(c1); !errors.Is(err, ErrPeerUIDMismatch) {
		t.Fatalf("expected ErrPeerUIDMismatch for non-UnixConn, got %v", err)
	}
}
