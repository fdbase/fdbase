package wire

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/ext/registry"
	extruntime "github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

type failOnReadBody struct {
	readCalled atomic.Bool
}

func (b *failOnReadBody) Read(_ []byte) (int, error) {
	b.readCalled.Store(true)
	return 0, errors.New("body must not be read before session and slug authorization")
}

func (b *failOnReadBody) Close() error { return nil }

func TestSeal_HTTPStream_PreSessionBodyNotReadAndQueuedByteCap(t *testing.T) {
	hub := NewHub(HubOptions{})
	defer func() { _ = hub.Close() }()

	auth := func(r *http.Request) (string, error) {
		switch ExtractPluginToken(r) {
		case "tok-a":
			return "slug-a", nil
		case "tok-b":
			return "slug-b", nil
		default:
			return "", ErrUnauthorized
		}
	}
	h := HTTPStreamHandler(hub, auth, PeerOptions{MaxFrameBytes: 1024})

	// 1. Unknown session must return 404 WITHOUT reading request body.
	body1 := &failOnReadBody{}
	req1 := httptest.NewRequest(http.MethodPost, "/stream", body1)
	req1.Header.Set(HeaderPluginToken, "tok-a")
	req1.Header.Set(HeaderWireSession, "nonexistent-session")
	rec1 := httptest.NewRecorder()
	h.ServeHTTP(rec1, req1)
	if rec1.Code != http.StatusNotFound {
		t.Fatalf("unknown session expected 404, got %d", rec1.Code)
	}
	if body1.readCalled.Load() {
		t.Fatal("handlePost read request body before validating session existence")
	}

	// 2. Cross-slug POST must return 403 WITHOUT reading request body.
	ts := httptest.NewServer(h)
	defer ts.Close()
	clientA, err := DialHTTPStream(context.Background(), ts.URL, "tok-a", PeerOptions{MaxFrameBytes: 1024})
	if err != nil {
		t.Fatalf("DialHTTPStream: %v", err)
	}
	defer func() { _ = clientA.Close() }()
	sessID := clientA.transport.(*httpStreamClientTransport).sessionID

	body2 := &failOnReadBody{}
	req2 := httptest.NewRequest(http.MethodPost, "/stream", body2)
	req2.Header.Set(HeaderPluginToken, "tok-b")
	req2.Header.Set(HeaderWireSession, sessID)
	rec2 := httptest.NewRecorder()
	h.ServeHTTP(rec2, req2)
	if rec2.Code != http.StatusForbidden {
		t.Fatalf("cross-slug POST expected 403, got %d", rec2.Code)
	}
	if body2.readCalled.Load() {
		t.Fatal("handlePost read request body before verifying session slug authorization")
	}

	// 3. Per-session queued byte cap prevents unbounded RAM buffering.
	tr := newHTTPStreamServerTransport("s-cap", "slug-a", 1024, 500*time.Millisecond)
	tr.maxQueuedBytes = 2048
	defer func() { _ = tr.Close() }()
	chunk := bytes.Repeat([]byte("a"), 1000)
	if err := tr.pushInbound(context.Background(), chunk); err != nil {
		t.Fatalf("first push failed: %v", err)
	}
	if err := tr.pushInbound(context.Background(), chunk); err != nil {
		t.Fatalf("second push failed: %v", err)
	}
	if err := tr.pushInbound(context.Background(), chunk); !errors.Is(err, errHTTPStreamQueueFull) {
		t.Fatalf("third push should exceed queued byte cap, got %v", err)
	}
	// Draining releases byte budget.
	got, err := tr.ReadFrame(context.Background())
	if err != nil || len(got) != 1000 {
		t.Fatalf("ReadFrame = (%d, %v)", len(got), err)
	}
	if err := tr.pushInbound(context.Background(), chunk); err != nil {
		t.Fatalf("push after drain should succeed, got %v", err)
	}
}

func TestSeal_HTTPStream_PostRegisterPinnedSlugHijackAndOptsPinnedSlug(t *testing.T) {
	ctx := context.Background()
	hub := NewHub(HubOptions{})
	defer func() { _ = hub.Close() }()

	auth := func(r *http.Request) (string, error) {
		switch ExtractPluginToken(r) {
		case "tok-unpinned-a":
			return "", nil
		case "tok-unpinned-b":
			return "", nil
		case "tok-slug-b":
			return "plugin-b", nil
		default:
			return "", ErrUnauthorized
		}
	}
	h := HTTPStreamHandler(hub, auth, PeerOptions{})
	ts := httptest.NewServer(h)
	defer ts.Close()

	// Caller A connects with auth returning ("", nil), then registers "plugin-a".
	clientA, err := DialHTTPStream(ctx, ts.URL, "tok-unpinned-a", PeerOptions{})
	if err != nil {
		t.Fatalf("DialHTTPStream A: %v", err)
	}
	defer func() { _ = clientA.Close() }()
	regRaw, _ := json.Marshal(RegisterParams{PluginSlug: "plugin-a"})
	if _, _, err := clientA.Call(ctx, MethodPluginRegister, regRaw); err != nil {
		t.Fatalf("plugin.register A: %v", err)
	}
	sessID := clientA.transport.(*httpStreamClientTransport).sessionID

	// Caller A itself can still send frames (e.g. plugin.health) after registration.
	if _, _, err := clientA.Call(ctx, MethodPluginHealth, json.RawMessage(`{"state":"ready"}`)); err != nil {
		t.Fatalf("caller A post-register health failed: %v", err)
	}

	// Attacker with different pinned slug token MUST be rejected with 403 on POST & DELETE.
	for _, method := range []string{http.MethodPost, http.MethodDelete} {
		for _, tok := range []string{"tok-slug-b", "tok-unpinned-b"} {
			var body io.Reader
			if method == http.MethodPost {
				body = strings.NewReader(`{"jsonrpc":"2.0","id":99,"method":"plugin.health"}`)
			}
			req, _ := http.NewRequest(method, ts.URL, body)
			req.Header.Set(HeaderPluginToken, tok)
			req.Header.Set(HeaderWireSession, sessID)
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatalf("%s %s: %v", method, tok, err)
			}
			resp.Body.Close()
			if resp.StatusCode != http.StatusForbidden {
				t.Fatalf("post-register hijack %s with %s got %d, want 403", method, tok, resp.StatusCode)
			}
		}
	}

	// Also verify opts.PinnedSlug works for the legitimate shared-token caller (auth returns "", nil)
	// while rejecting both different-slug and different-unpinned callers with 403!
	hub2 := NewHub(HubOptions{})
	defer func() { _ = hub2.Close() }()
	ts2 := httptest.NewServer(HTTPStreamHandler(hub2, auth, PeerOptions{PinnedSlug: "fixed-slug"}))
	defer ts2.Close()
	clientFixed, err := DialHTTPStream(ctx, ts2.URL, "tok-unpinned-a", PeerOptions{})
	if err != nil {
		t.Fatalf("DialHTTPStream fixed: %v", err)
	}
	defer func() { _ = clientFixed.Close() }()
	// Legitimate caller with same shared token MUST succeed on POST (plugin.register + plugin.health).
	regFixed, _ := json.Marshal(RegisterParams{PluginSlug: "fixed-slug"})
	if _, _, err := clientFixed.Call(ctx, MethodPluginRegister, regFixed); err != nil {
		t.Fatalf("legitimate opts.PinnedSlug caller plugin.register failed: %v", err)
	}
	if _, _, err := clientFixed.Call(ctx, MethodPluginHealth, json.RawMessage(`{"state":"ready"}`)); err != nil {
		t.Fatalf("legitimate opts.PinnedSlug caller plugin.health failed: %v", err)
	}
	fixedSessID := clientFixed.transport.(*httpStreamClientTransport).sessionID
	for _, method := range []string{http.MethodPost, http.MethodDelete} {
		for _, badTok := range []string{"tok-slug-b", "tok-unpinned-b"} {
			var body io.Reader
			if method == http.MethodPost {
				body = strings.NewReader(`{"jsonrpc":"2.0"}`)
			}
			reqFix, _ := http.NewRequest(method, ts2.URL, body)
			reqFix.Header.Set(HeaderPluginToken, badTok)
			reqFix.Header.Set(HeaderWireSession, fixedSessID)
			respFix, err := http.DefaultClient.Do(reqFix)
			if err != nil {
				t.Fatalf("fixed %s hijack (%s): %v", method, badTok, err)
			}
			respFix.Body.Close()
			if respFix.StatusCode != http.StatusForbidden {
				t.Fatalf("opts.PinnedSlug %s hijack (%s) got %d, want 403", method, badTok, respFix.StatusCode)
			}
		}
	}
	// Legitimate caller can also DELETE its own session cleanly (204).
	delOwn, _ := http.NewRequest(http.MethodDelete, ts2.URL, nil)
	delOwn.Header.Set(HeaderPluginToken, "tok-unpinned-a")
	delOwn.Header.Set(HeaderWireSession, fixedSessID)
	respDelOwn, err := http.DefaultClient.Do(delOwn)
	if err != nil {
		t.Fatalf("legitimate opts.PinnedSlug DELETE: %v", err)
	}
	respDelOwn.Body.Close()
	if respDelOwn.StatusCode != http.StatusNoContent {
		t.Fatalf("legitimate opts.PinnedSlug DELETE got %d, want 204", respDelOwn.StatusCode)
	}
}

func TestSeal_HTTPStream_SlowlorisSSEWriteDeadlineUnblocksAndShutsDown(t *testing.T) {
	hub := NewHub(HubOptions{})
	defer func() { _ = hub.Close() }()

	handlerDone := make(chan struct{}, 1)
	baseH := HTTPStreamHandler(hub, nil, PeerOptions{
		WriteTimeout: 120 * time.Millisecond,
		PingInterval: 10 * time.Second,
	})
	srv := &http.Server{
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			defer func() {
				if r.Method == http.MethodGet {
					select {
					case handlerDone <- struct{}{}:
					default:
					}
				}
			}()
			baseH.ServeHTTP(w, r)
		}),
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	defer ln.Close()
	go func() { _ = srv.Serve(ln) }()

	// Open raw TCP connection, send GET SSE request, read response headers, then STOP READING completely!
	conn, err := net.Dial("tcp", ln.Addr().String())
	if err != nil {
		t.Fatalf("dial tcp: %v", err)
	}
	defer conn.Close()

	_, err = conn.Write([]byte("GET /stream HTTP/1.1\r\nHost: localhost\r\nAccept: text/event-stream\r\n\r\n"))
	if err != nil {
		t.Fatalf("write GET: %v", err)
	}

	// Read until end of HTTP headers to extract X-FDBase-Wire-Session, then stop reading so kernel recv buffer fills.
	hdrBuf := make([]byte, 0, 1024)
	tmp := make([]byte, 1)
	_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	for !bytes.Contains(hdrBuf, []byte("\r\n\r\n")) {
		n, err := conn.Read(tmp)
		if err != nil {
			t.Fatalf("read headers: %v", err)
		}
		hdrBuf = append(hdrBuf, tmp[:n]...)
	}
	var sessID string
	for _, line := range strings.Split(string(hdrBuf), "\r\n") {
		if strings.HasPrefix(strings.ToLower(line), strings.ToLower(HeaderWireSession)+":") {
			sessID = strings.TrimSpace(strings.SplitN(line, ":", 2)[1])
		}
	}
	if sessID == "" {
		t.Fatalf("missing session header in %q", string(hdrBuf))
	}

	// Register plugin via POST so Hub knows about the peer.
	regFrame, _ := json.Marshal(Frame{
		JSONRPC: JSONRPCVersion,
		ID:      1,
		Method:  MethodPluginRegister,
		Params:  json.RawMessage(`{"plugin_slug":"stalled-sse"}`),
	})
	postReq, _ := http.NewRequest(http.MethodPost, "http://"+ln.Addr().String()+"/stream", bytes.NewReader(regFrame))
	postReq.Header.Set(HeaderWireSession, sessID)
	resp, err := http.DefaultClient.Do(postReq)
	if err != nil {
		t.Fatalf("POST register: %v", err)
	}
	resp.Body.Close()

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if _, ok := hub.GetPeer("stalled-sse"); ok {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if _, ok := hub.GetPeer("stalled-sse"); !ok {
		t.Fatal("stalled-sse peer did not register")
	}

	// Flood large frames into the stalled TCP socket until kernel buffer fills -> write deadline MUST fire and exit handler!
	bigParams := json.RawMessage(`{"pad":"` + strings.Repeat("X", 256*1024) + `"}`)
	go func() {
		for i := 0; i < 64; i++ {
			nCtx, nCancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
			err := hub.Notify(nCtx, "stalled-sse", MethodEventDeliver, bigParams)
			nCancel()
			if err != nil {
				return
			}
		}
	}()

	select {
	case <-handlerDone:
	case <-time.After(4 * time.Second):
		t.Fatal("stalled SSE handler hung indefinitely instead of hitting write deadline")
	}

	shutCtx, shutCancel := context.WithTimeout(context.Background(), 1*time.Second)
	defer shutCancel()
	if err := srv.Shutdown(shutCtx); err != nil {
		t.Fatalf("http.Server.Shutdown stalled after slowloris SSE teardown: %v", err)
	}
}

func TestSeal_UnregisteredHealthSpoofingRejected(t *testing.T) {
	ctx := context.Background()
	var onHealthHits atomic.Int32
	hub := NewHub(HubOptions{
		OnHealth: func(string, *Peer, extsdk.HealthStatus) {
			onHealthHits.Add(1)
		},
	})
	defer func() { _ = hub.Close() }()

	sock := newShortSocketPath(t)
	srv, err := ListenUDS(sock, hub, PeerOptions{})
	if err != nil {
		t.Fatalf("ListenUDS: %v", err)
	}
	defer func() { _ = srv.Close() }()

	// Victim registers legitimately and reports healthy.
	victim, err := DialUDS(ctx, sock, PeerOptions{})
	if err != nil {
		t.Fatalf("DialUDS victim: %v", err)
	}
	defer func() { _ = victim.Close() }()
	regVictim, _ := json.Marshal(RegisterParams{PluginSlug: "victim-plugin"})
	if _, _, err := victim.Call(ctx, MethodPluginRegister, regVictim); err != nil {
		t.Fatalf("victim register: %v", err)
	}
	healthyTrue := true
	okHB, _ := json.Marshal(HealthReportParams{Healthy: &healthyTrue, State: "ready"})
	if _, _, err := victim.Call(ctx, MethodPluginHealth, okHB); err != nil {
		t.Fatalf("victim health: %v", err)
	}

	// Attacker connects WITHOUT registering and tries to spoof victim-plugin AND leak arbitrary keys.
	attacker, err := DialUDS(ctx, sock, PeerOptions{})
	if err != nil {
		t.Fatalf("DialUDS attacker: %v", err)
	}
	defer func() { _ = attacker.Close() }()

	healthyFalse := false
	spoofVictim, _ := json.Marshal(HealthReportParams{PluginSlug: "victim-plugin", Healthy: &healthyFalse, State: "pwned"})
	_, _, err = attacker.Call(ctx, MethodPluginHealth, spoofVictim)
	var rpcErr *RPCError
	if !errors.As(err, &rpcErr) || rpcErr.Code != CodeInvalidRequest {
		t.Fatalf("expected CodeInvalidRequest for unregistered health spoof, got %v", err)
	}

	spoofGhost, _ := json.Marshal(HealthReportParams{PluginSlug: "ghost-leak-1", Healthy: &healthyFalse})
	_, _, err = attacker.Call(ctx, MethodPluginHealth, spoofGhost)
	if !errors.As(err, &rpcErr) || rpcErr.Code != CodeInvalidRequest {
		t.Fatalf("expected CodeInvalidRequest for unregistered ghost health report, got %v", err)
	}

	// Victim health must remain untouched and ghost must not exist in lastHealth.
	st, ok := hub.LastReportedHealth("victim-plugin")
	if !ok || !st.Healthy || st.State != "ready" {
		t.Fatalf("victim health was corrupted: (%+v, %v)", st, ok)
	}
	if _, leaked := hub.LastReportedHealth("ghost-leak-1"); leaked {
		t.Fatal("unregistered peer leaked entry into Hub.lastHealth")
	}
	if onHealthHits.Load() != 1 {
		t.Fatalf("expected only 1 legitimate OnHealth callback, got %d", onHealthHits.Load())
	}
}

func TestSeal_DisconnectDuringRegisterNoZombieScopeAndHealthyPrevPreserved(t *testing.T) {
	ctx := context.Background()
	container := extruntime.NewContainer()
	reg := registry.New()
	hub := NewHub(HubOptions{})
	hub.BindRuntime(BindOptions{
		Container:       container,
		Registry:        reg,
		ToolListTimeout: 1 * time.Second,
	})
	defer func() { _ = hub.Close() }()

	sock := newShortSocketPath(t)
	srv, err := ListenUDS(sock, hub, PeerOptions{})
	if err != nil {
		t.Fatalf("ListenUDS: %v", err)
	}
	defer func() { _ = srv.Close() }()

	// 1. Disconnect right in the middle of tool.list during plugin.register -> zero zombie scope!
	toolListEntered := make(chan struct{}, 1)
	var client1 *Peer
	client1, err = DialUDS(ctx, sock, PeerOptions{
		Handler: func(reqCtx context.Context, method string, _ json.RawMessage, _ []AttachmentRef) (json.RawMessage, []AttachmentRef, error) {
			if method == MethodToolList {
				select {
				case toolListEntered <- struct{}{}:
				default:
				}
				// Simulate returning a tool right as we disconnect!
				go func() {
					time.Sleep(15 * time.Millisecond)
					_ = client1.Close()
				}()
				time.Sleep(25 * time.Millisecond)
				b, _ := json.Marshal([]extsdk.ToolSpec{{Name: "zombie_tool", Description: "must not leak"}})
				return b, nil, nil
			}
			return json.RawMessage(`{}`), nil, nil
		},
	})
	if err != nil {
		t.Fatalf("DialUDS client1: %v", err)
	}

	regGhost, _ := json.Marshal(RegisterParams{
		PluginSlug:   "ghost-plug",
		Capabilities: []string{MethodToolList},
		Manifest:     makeContractManifest("ghost-plug", extsdk.TransportUnixSocket),
	})
	_, _, _ = client1.Call(ctx, MethodPluginRegister, regGhost)
	_ = client1.Close()

	time.Sleep(120 * time.Millisecond)
	if _, ok := hub.GetPeer("ghost-plug"); ok {
		t.Fatal("ghost-plug still in hub.peers after disconnect during register")
	}
	if _, ok := container.Tools().Lookup("zombie_tool"); ok {
		t.Fatal("zombie_tool leaked in Cordis ToolRegistry after disconnect during register")
	}
	if _, _, ok := reg.Get("ghost-plug"); ok {
		t.Fatal("ghost-plug manifest leaked in ext/registry after disconnect during register")
	}

	// 2. Healthy prev peer MUST NOT be killed when replacement peer fails mountPeer!
	// First mount an unrelated plugin owning "occupied_tool".
	other, err := DialUDS(ctx, sock, PeerOptions{})
	if err != nil {
		t.Fatalf("DialUDS other: %v", err)
	}
	defer func() { _ = other.Close() }()
	regOther, _ := json.Marshal(RegisterParams{
		PluginSlug: "other-plug",
		Manifest:   makeContractManifest("other-plug", extsdk.TransportUnixSocket),
		Tools:      []extsdk.ToolSpec{{Name: "occupied_tool", Description: "owned by other-plug"}},
	})
	if _, _, err := other.Call(ctx, MethodPluginRegister, regOther); err != nil {
		t.Fatalf("register other-plug: %v", err)
	}

	// Now mount healthy primary peer "healthy-plug" owning "healthy_tool".
	primary, err := DialUDS(ctx, sock, PeerOptions{
		Handler: func(_ context.Context, method string, _ json.RawMessage, _ []AttachmentRef) (json.RawMessage, []AttachmentRef, error) {
			if method == MethodToolInvoke {
				b, _ := json.Marshal(extsdk.ToolResult{Content: "still-alive"})
				return b, nil, nil
			}
			return json.RawMessage(`{}`), nil, nil
		},
	})
	if err != nil {
		t.Fatalf("DialUDS primary: %v", err)
	}
	defer func() { _ = primary.Close() }()
	regPrimary, _ := json.Marshal(RegisterParams{
		PluginSlug: "healthy-plug",
		Manifest:   makeContractManifest("healthy-plug", extsdk.TransportUnixSocket),
		Tools:      []extsdk.ToolSpec{{Name: "healthy_tool", Description: "owned by healthy-plug"}},
	})
	if _, _, err := primary.Call(ctx, MethodPluginRegister, regPrimary); err != nil {
		t.Fatalf("register healthy-plug: %v", err)
	}

	// Replacement peer tries to register as "healthy-plug" but claims "occupied_tool" (conflict!).
	badReplacement, err := DialUDS(ctx, sock, PeerOptions{})
	if err != nil {
		t.Fatalf("DialUDS badReplacement: %v", err)
	}
	defer func() { _ = badReplacement.Close() }()
	regBadRepl, _ := json.Marshal(RegisterParams{
		PluginSlug: "healthy-plug",
		Manifest:   makeContractManifest("healthy-plug", extsdk.TransportUnixSocket),
		Tools:      []extsdk.ToolSpec{{Name: "occupied_tool", Description: "conflicting"}},
	})
	if _, _, err := badReplacement.Call(ctx, MethodPluginRegister, regBadRepl); err == nil {
		t.Fatal("expected replacement registration with conflicting tool to fail")
	}

	// Primary peer must STILL be alive and serving healthy_tool!
	select {
	case <-primary.Closed():
		t.Fatal("healthy primary peer was killed by failed replacement registration")
	default:
	}
	res, err := container.Tools().Execute(ctx, extsdk.ToolInvocation{ToolName: "healthy_tool"})
	if err != nil || res.Content != "still-alive" {
		t.Fatalf("healthy primary tool stopped working after failed replacement: res=%+v err=%v", res, err)
	}

	// 3. Concurrent handleRegister vs Hub.Close() MUST be data-race free under -race!
	for iter := 0; iter < 15; iter++ {
		cHub := NewHub(HubOptions{})
		cCont := extruntime.NewContainer()
		cHub.BindRuntime(BindOptions{Container: cCont})
		cSock := newShortSocketPath(t)
		cSrv, err := ListenUDS(cSock, cHub, PeerOptions{})
		if err != nil {
			t.Fatalf("iter %d ListenUDS: %v", iter, err)
		}
		cPeer, err := DialUDS(ctx, cSock, PeerOptions{})
		if err != nil {
			_ = cSrv.Close()
			t.Fatalf("iter %d DialUDS: %v", iter, err)
		}
		regPayload, _ := json.Marshal(RegisterParams{
			PluginSlug: "race-plug",
			Manifest:   makeContractManifest("race-plug", extsdk.TransportUnixSocket),
			Tools:      []extsdk.ToolSpec{{Name: "race_tool", Description: "race"}},
		})
		var wg sync.WaitGroup
		wg.Add(2)
		go func() {
			defer wg.Done()
			_, _, _ = cPeer.Call(ctx, MethodPluginRegister, regPayload)
		}()
		go func() {
			defer wg.Done()
			if iter%2 == 0 {
				time.Sleep(time.Duration(iter%4) * 500 * time.Microsecond)
			}
			_ = cHub.Close()
		}()
		wg.Wait()
		_ = cPeer.Close()
		_ = cSrv.Close()
	}
}

func TestSeal_UDS_ReadFrameCancelRaceAndNonSocketGuard(t *testing.T) {
	// 1. ListenUDS refuses to unlink a non-socket regular file.
	regFile := filepath.Join(t.TempDir(), "important.txt")
	if err := os.WriteFile(regFile, []byte("keep"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := ListenUDS(regFile, NewHub(HubOptions{}), PeerOptions{}); err == nil {
		t.Fatal("ListenUDS must refuse to overwrite a regular non-socket file")
	}
	if data, err := os.ReadFile(regFile); err != nil || string(data) != "keep" {
		t.Fatalf("regular file was corrupted: data=%q err=%v", string(data), err)
	}

	// 2. Hammer ReadFrame with concurrent context cancellation (must never hang!).
	c1, c2 := net.Pipe()
	defer c1.Close()
	defer c2.Close()
	tr := newUDSTransport(c2, 1024, 5*time.Second)

	for i := 0; i < 40; i++ {
		ctx, cancel := context.WithCancel(context.Background())
		done := make(chan error, 1)
		go func() {
			_, err := tr.ReadFrame(ctx)
			done <- err
		}()
		if i%2 == 0 {
			cancel()
		} else {
			time.Sleep(time.Duration(i%3) * 100 * time.Microsecond)
			cancel()
		}
		select {
		case err := <-done:
			if !errors.Is(err, context.Canceled) {
				t.Fatalf("iter %d: expected context.Canceled, got %v", i, err)
			}
		case <-time.After(1 * time.Second):
			t.Fatalf("iter %d: ReadFrame hung after context cancellation", i)
		}
	}
}

func TestSeal_ProtocolP2_HTTPInvokeValidation_JSONRPC2_HealthDecode_AndCancelSync(t *testing.T) {
	ctx := context.Background()

	// 1. Peer rejects invalid jsonrpc version with CodeInvalidRequest and registers inFlight synchronously.
	mt := newMockTransport(extsdk.TransportUnixSocket)
	replies := make(chan Frame, 8)
	mt.writeFn = func(_ context.Context, payload []byte) error {
		var f Frame
		if err := json.Unmarshal(payload, &f); err == nil {
			replies <- f
		}
		return nil
	}
	canceledImmediately := make(chan struct{}, 1)
	p := NewPeer(mt, PeerOptions{
		Handler: func(reqCtx context.Context, method string, _ json.RawMessage, _ []AttachmentRef) (json.RawMessage, []AttachmentRef, error) {
			if method == MethodToolInvoke {
				<-reqCtx.Done()
				canceledImmediately <- struct{}{}
				return nil, nil, reqCtx.Err()
			}
			return json.RawMessage(`{"ok":true}`), nil, nil
		},
	})
	defer func() { _ = p.Close() }()

	// Invalid jsonrpc version -> CodeInvalidRequest
	badVer, _ := json.Marshal(Frame{JSONRPC: "1.0", ID: 7, Method: MethodPluginHealth})
	mt.readCh <- badVer
	select {
	case resp := <-replies:
		if resp.ID != 7 || resp.Error == nil || resp.Error.Code != CodeInvalidRequest {
			t.Fatalf("expected CodeInvalidRequest for jsonrpc 1.0, got %+v", resp)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for invalid jsonrpc version reply")
	}

	// Send request + rpc.cancel back-to-back with ZERO sleep -> synchronous inFlight registration guarantees cancellation!
	reqF, _ := json.Marshal(Frame{JSONRPC: JSONRPCVersion, ID: 88, Method: MethodToolInvoke})
	cancelP, _ := json.Marshal(CancelParams{ID: 88, Reason: "instant"})
	cancelF, _ := json.Marshal(Frame{JSONRPC: JSONRPCVersion, Method: MethodRPCCancel, Params: cancelP})
	mt.readCh <- reqF
	mt.readCh <- cancelF
	select {
	case <-canceledImmediately:
	case <-time.After(2 * time.Second):
		t.Fatal("back-to-back rpc.cancel missed in-flight handler due to registration race")
	}
	select {
	case resp := <-replies:
		if resp.ID != 88 || resp.Error == nil || resp.Error.Code != CodeCanceled {
			t.Fatalf("expected CodeCanceled for id=88, got %+v", resp)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for canceled response")
	}

	// 2. CheckHealth / checkPeerHealth decode Healthy *bool and fail on bad JSON.
	var healthMode atomic.Int32
	hub := NewHub(HubOptions{})
	defer func() { _ = hub.Close() }()
	sock := newShortSocketPath(t)
	srv, err := ListenUDS(sock, hub, PeerOptions{})
	if err != nil {
		t.Fatalf("ListenUDS: %v", err)
	}
	defer func() { _ = srv.Close() }()

	var capturedHTTPParams HTTPInvokeParams
	var mu sync.Mutex
	var httpRespStatus atomic.Int32
	httpRespStatus.Store(200)
	client, err := DialUDS(ctx, sock, PeerOptions{
		Handler: func(_ context.Context, method string, params json.RawMessage, _ []AttachmentRef) (json.RawMessage, []AttachmentRef, error) {
			switch method {
			case MethodPluginHealth:
				switch healthMode.Load() {
				case 0:
					return json.RawMessage(`{"healthy":false}`), nil, nil
				case 1:
					return json.RawMessage(`"not-an-object"`), nil, nil
				default:
					return json.RawMessage(`{}`), nil, nil
				}
			case MethodHTTPInvoke:
				var hp HTTPInvokeParams
				_ = json.Unmarshal(params, &hp)
				mu.Lock()
				capturedHTTPParams = hp
				mu.Unlock()
				b, _ := json.Marshal(HTTPInvokeResult{
					StatusCode: int(httpRespStatus.Load()),
					Headers: map[string]string{
						"X-Safe":            "ok",
						"Host":              "evil.example",
						"Content-Length":    "9999",
						"Connection":        "keep-alive",
						"Transfer-Encoding": "chunked",
						"X-Injected":        "bad\r\nSet-Cookie: evil=1",
					},
					Body: json.RawMessage(`{"ok":true}`),
				})
				return b, nil, nil
			default:
				return json.RawMessage(`{}`), nil, nil
			}
		},
	})
	if err != nil {
		t.Fatalf("DialUDS: %v", err)
	}
	defer func() { _ = client.Close() }()
	regP, _ := json.Marshal(RegisterParams{PluginSlug: "p2-plug"})
	if _, _, err := client.Call(ctx, MethodPluginRegister, regP); err != nil {
		t.Fatalf("register p2-plug: %v", err)
	}

	// {"healthy":false} with empty State MUST be unhealthy!
	healthMode.Store(0)
	if st := hub.CheckHealth(ctx, "p2-plug"); st.Healthy || st.State != "unhealthy" {
		t.Fatalf("expected unhealthy for {\"healthy\":false}, got %+v", st)
	}
	// Bad JSON MUST be unhealthy!
	healthMode.Store(1)
	if st := hub.CheckHealth(ctx, "p2-plug"); st.Healthy || st.State != "unhealthy" {
		t.Fatalf("expected unhealthy for invalid health JSON, got %+v", st)
	}

	// 3. http.invoke validation: invalid paths, CRLF headers, hop-by-hop stripping, status code range.
	for _, badPath := range []string{"", "no-leading-slash", "/a/../secret", "/bad\r\npath", "/bad?query=1"} {
		if _, err := hub.InvokeHTTP(ctx, "p2-plug", HTTPInvokeParams{Method: http.MethodGet, Path: badPath}); err == nil {
			t.Fatalf("expected error for invalid http.invoke path %q", badPath)
		}
	}
	if _, err := hub.InvokeHTTP(ctx, "p2-plug", HTTPInvokeParams{
		Method:  http.MethodGet,
		Path:    "/ok",
		Headers: map[string]string{"X-Evil": "val\r\nInjected: 1"},
	}); err == nil {
		t.Fatal("expected error for CRLF in request header")
	}

	// Valid request strips hop-by-hop + smuggling (Host/Content-Length) request & response headers and CRLF response headers.
	res, err := hub.InvokeHTTP(ctx, "p2-plug", HTTPInvokeParams{
		Method: http.MethodPost,
		Path:   "/v1/ok",
		Headers: map[string]string{
			"X-Client":       "yes",
			"Host":           "spoof.local",
			"Content-Length": "42",
			"Connection":     "keep-alive, X-Custom-Hop",
			"Keep-Alive":     "timeout=5",
			"X-Custom-Hop":   "drop-me",
		},
	})
	if err != nil {
		t.Fatalf("valid InvokeHTTP failed: %v", err)
	}
	mu.Lock()
	gotReqHdrs := capturedHTTPParams.Headers
	mu.Unlock()
	if gotReqHdrs["X-Client"] != "yes" || gotReqHdrs["Host"] != "" || gotReqHdrs["Content-Length"] != "" || gotReqHdrs["Connection"] != "" || gotReqHdrs["Keep-Alive"] != "" || gotReqHdrs["X-Custom-Hop"] != "" {
		t.Fatalf("hop-by-hop/smuggling request headers not stripped: %+v", gotReqHdrs)
	}
	if res.Headers["X-Safe"] != "ok" || res.Headers["Host"] != "" || res.Headers["Content-Length"] != "" || res.Headers["Connection"] != "" || res.Headers["Transfer-Encoding"] != "" || res.Headers["X-Injected"] != "" {
		t.Fatalf("response hop-by-hop/smuggling/CRLF headers not stripped: %+v", res.Headers)
	}

	// Invalid status codes (0, 99, 600) must fail!
	for _, badCode := range []int32{0, 99, 600} {
		httpRespStatus.Store(badCode)
		if _, err := hub.InvokeHTTP(ctx, "p2-plug", HTTPInvokeParams{Method: http.MethodGet, Path: "/v1/ok"}); err == nil {
			t.Fatalf("expected error for invalid http.invoke status_code=%d", badCode)
		}
	}
}
