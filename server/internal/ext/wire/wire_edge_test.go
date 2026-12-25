package wire

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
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

	"github.com/fdbase/fdbase/server/internal/ext/registry"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

type mockTransport struct {
	kind      extsdk.TransportType
	readCh    chan []byte
	readErrCh chan error
	writeFn   func(context.Context, []byte) error
	pingFn    func(context.Context) error
	closed    atomic.Bool
	closeCh   chan struct{}
	closeOnce sync.Once
}

func newMockTransport(kind extsdk.TransportType) *mockTransport {
	return &mockTransport{
		kind:      kind,
		readCh:    make(chan []byte, 32),
		readErrCh: make(chan error, 4),
		closeCh:   make(chan struct{}),
	}
}

func (m *mockTransport) Kind() extsdk.TransportType { return m.kind }
func (m *mockTransport) ReadFrame(ctx context.Context) ([]byte, error) {
	select {
	case b := <-m.readCh:
		return b, nil
	case err := <-m.readErrCh:
		return nil, err
	case <-m.closeCh:
		return nil, errors.New("mock transport closed")
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}
func (m *mockTransport) WriteFrame(ctx context.Context, payload []byte) error {
	if m.writeFn != nil {
		return m.writeFn(ctx, payload)
	}
	return nil
}
func (m *mockTransport) Ping(ctx context.Context) error {
	if m.pingFn != nil {
		return m.pingFn(ctx)
	}
	return nil
}
func (m *mockTransport) Close() error {
	m.closed.Store(true)
	m.closeOnce.Do(func() { close(m.closeCh) })
	return nil
}

func TestProtocolHelpersAndTokenExtraction(t *testing.T) {
	prims := CanonicalPrimitives()
	if len(prims) != 22 {
		t.Fatalf("expected 22 canonical primitives, got %d: %v", len(prims), prims)
	}
	for _, m := range prims {
		if !IsSupportedMethod(m) {
			t.Fatalf("expected primitive %q to be supported", m)
		}
	}
	if !IsSupportedMethod(MethodChannelInbound) || !IsSupportedMethod(MethodNodeExec) {
		t.Fatal("expected channel.* and node.* methods to be supported")
	}
	if IsSupportedMethod("channel.") || IsSupportedMethod("node.") || IsSupportedMethod("evil.exec") {
		t.Fatal("expected bare prefixes and unknown methods to be rejected")
	}

	// ExtractPluginToken
	if tok := ExtractPluginToken(nil); tok != "" {
		t.Fatalf("ExtractPluginToken(nil) = %q, want empty", tok)
	}
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	if tok := ExtractPluginToken(req); tok != "" {
		t.Fatalf("expected empty token without headers, got %q", tok)
	}
	req.Header.Set("Authorization", "Basic abc")
	if tok := ExtractPluginToken(req); tok != "" {
		t.Fatalf("expected empty token for Basic auth, got %q", tok)
	}
	req.Header.Set("Authorization", "Bearer bearer-secret")
	if tok := ExtractPluginToken(req); tok != "bearer-secret" {
		t.Fatalf("expected bearer-secret, got %q", tok)
	}
	req.Header.Set(HeaderPluginToken, "header-secret")
	if tok := ExtractPluginToken(req); tok != "header-secret" {
		t.Fatalf("X-FDBase-Plugin-Token should take precedence, got %q", tok)
	}

	var nilErr *RPCError
	if nilErr.Error() != "" {
		t.Fatalf("nil RPCError.Error() = %q", nilErr.Error())
	}
	if got := (&RPCError{Code: CodeCanceled, Message: "stop"}).Error(); !strings.Contains(got, "-32800") {
		t.Fatalf("unexpected RPCError.Error(): %q", got)
	}
	if s := (RegisterParams{Slug: "legacy-slug"}).ResolvedSlug(); s != "legacy-slug" {
		t.Fatalf("ResolvedSlug() = %q, want legacy-slug", s)
	}
}

func TestUDSTransportFramingLimitsLargePayloadAndErrors(t *testing.T) {
	// ListenUDS / DialUDS validation errors
	if _, err := ListenUDS("", NewHub(HubOptions{}), PeerOptions{}); err == nil {
		t.Fatal("expected error for empty socketPath")
	}
	if _, err := ListenUDS(filepath.Join(t.TempDir(), "s.sock"), nil, PeerOptions{}); err == nil {
		t.Fatal("expected error for nil hub")
	}
	if _, err := ListenUDS("/nonexistent-dir-xyz/s.sock", NewHub(HubOptions{}), PeerOptions{}); err == nil {
		t.Fatal("expected listen error for invalid dir")
	}
	if _, err := DialUDS(nil, filepath.Join(t.TempDir(), "missing.sock"), PeerOptions{}); err == nil {
		t.Fatal("expected dial error for missing socket")
	}

	// Verify SocketPath() (use short /tmp dir to stay under macOS 104-byte sun_path limit)
	sockDir, err := os.MkdirTemp("/tmp", "wire-*")
	if err != nil {
		t.Fatalf("MkdirTemp: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(sockDir) })
	sockPath := filepath.Join(sockDir, "w.sock")
	srv, err := ListenUDS(sockPath, NewHub(HubOptions{}), PeerOptions{})
	if err != nil {
		t.Fatalf("ListenUDS: %v", err)
	}
	if srv.SocketPath() != sockPath {
		t.Fatalf("SocketPath() = %q, want %q", srv.SocketPath(), sockPath)
	}
	_ = srv.Close()

	// Direct net.Pipe test for large frame (>64 KiB incremental copy path), maxBytes enforcement,
	// zero-size frame rejection, and ctx cancellation
	c1, c2 := net.Pipe()
	defer c1.Close()
	defer c2.Close()

	t1 := newUDSTransport(c1, 128*1024, 2*time.Second)
	t2 := newUDSTransport(c2, 128*1024, 2*time.Second)
	if t1.Kind() != extsdk.TransportUnixSocket {
		t.Fatalf("unexpected UDS kind %q", t1.Kind())
	}

	// Default zero maxBytes/timeout initialization
	tDef := newUDSTransport(c1, 0, 0)
	if tDef.maxBytes != DefaultMaxFrameBytes {
		t.Fatalf("expected default maxBytes, got %d", tDef.maxBytes)
	}

	// WriteFrame exceeding maxBytes
	oversized := make([]byte, 128*1024+1)
	if err := t1.WriteFrame(context.Background(), oversized); err == nil || !strings.Contains(err.Error(), "exceeds max bytes") {
		t.Fatalf("expected exceeds max bytes error, got %v", err)
	}

	// Large frame > 64 KiB roundtrip (exercises incremental io.CopyN path)
	largePayload := []byte(strings.Repeat("A", 80*1024))
	writeErrCh := make(chan error, 1)
	go func() {
		wCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		writeErrCh <- t1.WriteFrame(wCtx, largePayload)
	}()
	readCtx, readCancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer readCancel()
	got, err := t2.ReadFrame(readCtx)
	if err != nil {
		t.Fatalf("ReadFrame large failed: %v", err)
	}
	if err := <-writeErrCh; err != nil {
		t.Fatalf("WriteFrame large failed: %v", err)
	}
	if len(got) != len(largePayload) {
		t.Fatalf("large frame length = %d, want %d", len(got), len(largePayload))
	}

	// ReadFrame with already canceled context
	canceledCtx, cancelNow := context.WithCancel(context.Background())
	cancelNow()
	if _, err := t2.ReadFrame(canceledCtx); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled, got %v", err)
	}

	// ReadFrame with forged 0-length frame header
	go func() {
		var hdr [4]byte
		binary.BigEndian.PutUint32(hdr[:], 0)
		_, _ = c1.Write(hdr[:])
	}()
	if _, err := t2.ReadFrame(nil); err == nil || !strings.Contains(err.Error(), "invalid frame size") {
		t.Fatalf("expected invalid frame size error, got %v", err)
	}
}

func TestWSHandlerAndDialWSEdgeCases(t *testing.T) {
	// Nil hub -> 503
	rec := httptest.NewRecorder()
	WSHandler(nil, nil, PeerOptions{}).ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/ws", nil))
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 for nil hub, got %d", rec.Code)
	}

	// Auth ErrUnauthorized -> 401; ErrForbidden -> 403
	hub := NewHub(HubOptions{})
	defer hub.Close()

	rec401 := httptest.NewRecorder()
	WSHandler(hub, func(*http.Request) (string, error) {
		return "", ErrUnauthorized
	}, PeerOptions{}).ServeHTTP(rec401, httptest.NewRequest(http.MethodGet, "/ws", nil))
	if rec401.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401, got %d", rec401.Code)
	}

	rec403 := httptest.NewRecorder()
	WSHandler(hub, func(*http.Request) (string, error) {
		return "", ErrForbidden
	}, PeerOptions{}).ServeHTTP(rec403, httptest.NewRequest(http.MethodGet, "/ws", nil))
	if rec403.Code != http.StatusForbidden {
		t.Fatalf("expected 403, got %d", rec403.Code)
	}

	// DialWS validation & unreachable URL
	if _, err := DialWS(context.Background(), "", "", PeerOptions{}); err == nil {
		t.Fatal("expected error for empty wsURL")
	}
	if _, err := DialWS(nil, "ws://127.0.0.1:1/unreachable", "tok", PeerOptions{}); err == nil {
		t.Fatal("expected dial error for unreachable wsURL")
	}

	// Live WS connection check TransportKind()
	ts := httptest.NewServer(WSHandler(hub, func(*http.Request) (string, error) {
		return "ws-kind-ext", nil
	}, PeerOptions{}))
	defer ts.Close()
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http")
	client, err := DialWS(context.Background(), wsURL, "tok", PeerOptions{})
	if err != nil {
		t.Fatalf("DialWS: %v", err)
	}
	if client.TransportKind() != extsdk.TransportReverseWS {
		t.Fatalf("expected TransportReverseWS, got %q", client.TransportKind())
	}
	_ = client.Close()
}

func TestPeerLoopsBackpressurePingErrorsAndConcurrency(t *testing.T) {
	// 1. PingLoop success updates LastPong, then ping error triggers closeAsync
	var pingCount atomic.Int32
	mt := newMockTransport(extsdk.TransportReverseWS)
	mt.pingFn = func(context.Context) error {
		if pingCount.Add(1) == 1 {
			return nil
		}
		return errors.New("pong lost")
	}
	p := NewPeer(mt, PeerOptions{
		PingInterval:          10 * time.Millisecond,
		StaleTimeout:          500 * time.Millisecond,
		OutboundQueueSize:     1,
		MaxConcurrentRequests: 1,
	})
	if p.LastAppActivity().IsZero() || p.LastPong().IsZero() {
		t.Fatal("expected non-zero initial timestamps")
	}
	p.SetPluginSlug("demo-slug")
	if p.PluginSlug() != "demo-slug" {
		t.Fatalf("SetPluginSlug failed: %q", p.PluginSlug())
	}
	if !p.PinPluginSlug("demo-slug") {
		t.Fatal("PinPluginSlug should succeed on unpinned peer")
	}
	if p.PinPluginSlug("other-slug") {
		t.Fatal("PinPluginSlug must reject mismatching slug")
	}

	select {
	case <-p.Closed():
	case <-time.After(2 * time.Second):
		t.Fatal("expected peer to close after ping failure")
	}
	if pingCount.Load() < 2 {
		t.Fatalf("expected at least 2 pings, got %d", pingCount.Load())
	}

	// Closed peer Call & Notify & tryEnqueue errors
	if _, _, err := p.Call(context.Background(), "not.allowed", nil); !errors.Is(err, ErrInvalidMethod) {
		t.Fatalf("expected ErrInvalidMethod on Call, got %v", err)
	}
	if err := p.Notify(context.Background(), "not.allowed", nil); !errors.Is(err, ErrInvalidMethod) {
		t.Fatalf("expected ErrInvalidMethod on Notify, got %v", err)
	}
	if _, _, err := p.Call(nil, MethodPluginHealth, nil); !errors.Is(err, ErrPeerClosed) {
		t.Fatalf("expected ErrPeerClosed on closed Call, got %v", err)
	}
	if err := p.Notify(nil, MethodPluginHealth, nil); !errors.Is(err, ErrPeerClosed) {
		t.Fatalf("expected ErrPeerClosed on closed Notify, got %v", err)
	}
	if p.tryEnqueue([]byte(`{}`)) {
		t.Fatal("tryEnqueue on closed peer must return false")
	}

	// 2. PingLoop stale timeout closes peer when liveness expires without Pong or App activity
	mtStale := newMockTransport(extsdk.TransportReverseWS)
	pStale := NewPeer(mtStale, PeerOptions{
		PingInterval: 35 * time.Millisecond,
		StaleTimeout: 15 * time.Millisecond,
	})
	select {
	case <-pStale.Closed():
	case <-time.After(2 * time.Second):
		t.Fatal("expected stale peer to close automatically")
	}

	// 3. Backpressure blocking enqueue ctx cancel + writerLoop error
	blockWrite := make(chan struct{})
	mtBack := newMockTransport(extsdk.TransportUnixSocket)
	mtBack.writeFn = func(ctx context.Context, _ []byte) error {
		<-blockWrite
		return errors.New("broken pipe")
	}
	pBack := NewPeer(mtBack, PeerOptions{OutboundQueueSize: 1, WriteTimeout: 2 * time.Second})
	// First frame picked up by writerLoop (blocks), second fills sendCh buffer(1)
	_ = pBack.Notify(context.Background(), MethodPluginHealth, nil)
	time.Sleep(15 * time.Millisecond)
	_ = pBack.Notify(context.Background(), MethodPluginHealth, nil)
	// Third enqueue must honor ctx.Done()
	shortCtx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	if err := pBack.Notify(shortCtx, MethodPluginHealth, nil); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expected DeadlineExceeded under backpressure, got %v", err)
	}
	if pBack.tryEnqueue([]byte(`{}`)) {
		t.Fatal("expected tryEnqueue false when sendCh is full")
	}
	close(blockWrite)
	select {
	case <-pBack.Closed():
	case <-time.After(2 * time.Second):
		t.Fatal("expected peer to close on WriteFrame error")
	}

	// 4. ReaderLoop & handleRequest edge cases: malformed JSON, unknown response ID,
	// duplicate in-flight ID, unsupported method, nil handler, panic, context.Canceled, plain error,
	// notification (ID==0), reqSem saturation
	var outMu sync.Mutex
	var outFrames []Frame
	frameWritten := make(chan Frame, 16)

	blockHandler := make(chan struct{})
	var unblockOnce sync.Once
	unblockHandlers := func() { unblockOnce.Do(func() { close(blockHandler) }) }
	handlerStarted := make(chan struct{}, 4)
	notifDone := make(chan struct{}, 2)
	mtReq := newMockTransport(extsdk.TransportUnixSocket)
	mtReq.writeFn = func(_ context.Context, payload []byte) error {
		var f Frame
		if err := json.Unmarshal(payload, &f); err == nil {
			outMu.Lock()
			outFrames = append(outFrames, f)
			outMu.Unlock()
			frameWritten <- f
		}
		return nil
	}
	pReq := NewPeer(mtReq, PeerOptions{
		MaxConcurrentRequests: 2,
		Handler: func(ctx context.Context, method string, params json.RawMessage, _ []AttachmentRef) (json.RawMessage, []AttachmentRef, error) {
			switch method {
			case MethodToolInvoke:
				handlerStarted <- struct{}{}
				select {
				case <-blockHandler:
				case <-ctx.Done():
				}
				return nil, nil, context.Canceled
			case MethodSearchQuery:
				panic("search exploded")
			case MethodResourceResolve:
				return nil, nil, errors.New("plain failure")
			default:
				select {
				case notifDone <- struct{}{}:
				default:
				}
				return json.RawMessage(`{"ok":true}`), nil, nil
			}
		},
	})
	defer pReq.Close()
	defer unblockHandlers()

	// Malformed JSON -> CodeParseError
	mtReq.readCh <- []byte(`{broken`)
	fParse := <-frameWritten
	if fParse.Error == nil || fParse.Error.Code != CodeParseError {
		t.Fatalf("expected CodeParseError, got %+v", fParse)
	}

	// Unknown response ID (ignored silently)
	unknownResp, _ := json.Marshal(Frame{JSONRPC: JSONRPCVersion, ID: 99999, Result: json.RawMessage(`{}`)})
	mtReq.readCh <- unknownResp

	// Unsupported method -> CodeMethodNotFound
	unsup, _ := json.Marshal(Frame{JSONRPC: JSONRPCVersion, ID: 10, Method: "evil.method"})
	mtReq.readCh <- unsup
	fUnsup := <-frameWritten
	if fUnsup.Error == nil || fUnsup.Error.Code != CodeMethodNotFound {
		t.Fatalf("expected CodeMethodNotFound, got %+v", fUnsup)
	}

	// Panic -> CodeInternalError
	panReq, _ := json.Marshal(Frame{JSONRPC: JSONRPCVersion, ID: 11, Method: MethodSearchQuery})
	mtReq.readCh <- panReq
	fPan := <-frameWritten
	if fPan.Error == nil || fPan.Error.Code != CodeInternalError || !strings.Contains(fPan.Error.Message, "handler panic") {
		t.Fatalf("expected handler panic CodeInternalError, got %+v", fPan)
	}

	// Plain error -> CodeInternalError
	plainReq, _ := json.Marshal(Frame{JSONRPC: JSONRPCVersion, ID: 12, Method: MethodResourceResolve})
	mtReq.readCh <- plainReq
	fPlain := <-frameWritten
	if fPlain.Error == nil || fPlain.Error.Code != CodeInternalError {
		t.Fatalf("expected CodeInternalError, got %+v", fPlain)
	}

	// Notification (ID==0) -> executes, no response written
	notif, _ := json.Marshal(Frame{JSONRPC: JSONRPCVersion, Method: MethodPluginHealth})
	mtReq.readCh <- notif
	select {
	case <-notifDone:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for notification handler")
	}
	// Ensure notification & syncReq goroutines have released their reqSem slots before testing duplicate ID + reqSem=2
	syncReq, _ := json.Marshal(Frame{JSONRPC: JSONRPCVersion, ID: 13, Method: MethodPluginHealth})
	mtReq.readCh <- syncReq
	<-frameWritten
	drainDeadline := time.Now().Add(time.Second)
	for len(pReq.reqSem) > 0 && time.Now().Before(drainDeadline) {
		time.Sleep(time.Millisecond)
	}

	// Duplicate in-flight ID + reqSem saturation + context.Canceled
	inFlight1, _ := json.Marshal(Frame{JSONRPC: JSONRPCVersion, ID: 20, Method: MethodToolInvoke})
	mtReq.readCh <- inFlight1
	<-handlerStarted

	dupReq, _ := json.Marshal(Frame{JSONRPC: JSONRPCVersion, ID: 20, Method: MethodToolInvoke})
	mtReq.readCh <- dupReq
	fDup := <-frameWritten
	if fDup.Error == nil || fDup.Error.Code != CodeInvalidRequest {
		t.Fatalf("expected duplicate ID CodeInvalidRequest, got %+v", fDup)
	}

	// Hold 2nd slot and send 3rd to saturate reqSem=2
	inFlight2, _ := json.Marshal(Frame{JSONRPC: JSONRPCVersion, ID: 21, Method: MethodToolInvoke})
	mtReq.readCh <- inFlight2
	<-handlerStarted
	satReq, _ := json.Marshal(Frame{JSONRPC: JSONRPCVersion, ID: 22, Method: MethodPluginHealth})
	mtReq.readCh <- satReq
	fSat := <-frameWritten
	if fSat.Error == nil || !strings.Contains(fSat.Error.Message, "too many concurrent requests") {
		t.Fatalf("expected reqSem saturation error, got %+v", fSat)
	}

	unblockHandlers()
	f1 := <-frameWritten
	f2 := <-frameWritten
	if (f1.Error == nil || f1.Error.Code != CodeCanceled) || (f2.Error == nil || f2.Error.Code != CodeCanceled) {
		t.Fatalf("expected CodeCanceled for in-flight requests, got %+v and %+v", f1, f2)
	}

	// Nil handler Peer -> CodeMethodNotFound
	mtNil := newMockTransport(extsdk.TransportUnixSocket)
	nilCh := make(chan Frame, 2)
	mtNil.writeFn = func(_ context.Context, payload []byte) error {
		var f Frame
		_ = json.Unmarshal(payload, &f)
		nilCh <- f
		return nil
	}
	pNil := NewPeer(mtNil, PeerOptions{})
	defer pNil.Close()
	reqH, _ := json.Marshal(Frame{JSONRPC: JSONRPCVersion, ID: 1, Method: MethodPluginHealth})
	mtNil.readCh <- reqH
	fNil := <-nilCh
	if fNil.Error == nil || fNil.Error.Code != CodeMethodNotFound {
		t.Fatalf("expected CodeMethodNotFound for nil handler, got %+v", fNil)
	}
}

func TestHubAndLifecycleTypedRPCHelpersAndValidation(t *testing.T) {
	ctx := context.Background()

	// BindRuntime on nil hub is safe no-op
	var nilHub *Hub
	nilHub.BindRuntime(BindOptions{})

	var unmounted []string
	var mu sync.Mutex
	hub := NewHub(HubOptions{
		OnConnect: func(slug string, peer *Peer, params *RegisterParams) {},
		OnHealth:  func(slug string, peer *Peer, status extsdk.HealthStatus) {},
	})
	container := extruntime.NewContainer()
	reg := registry.New()
	hub.BindRuntime(BindOptions{
		Container: container,
		Registry:  reg,
		OnUnmount: func(slug string) {
			mu.Lock()
			unmounted = append(unmounted, slug)
			mu.Unlock()
		},
	})

	// Offline typed RPC helpers return ErrPluginOffline
	if _, err := hub.ListTools(ctx, "offline"); !errors.Is(err, ErrPluginOffline) {
		t.Fatalf("ListTools offline = %v", err)
	}
	if _, err := hub.InvokeTool(ctx, "offline", extsdk.ToolInvocation{}); !errors.Is(err, ErrPluginOffline) {
		t.Fatalf("InvokeTool offline = %v", err)
	}
	if _, err := hub.Search(ctx, "offline", extsdk.Principal{}, extsdk.SearchQuery{}); !errors.Is(err, ErrPluginOffline) {
		t.Fatalf("Search offline = %v", err)
	}
	if _, err := hub.ResolveResource(ctx, "offline", extsdk.Principal{}, extsdk.ResourceURI{}); !errors.Is(err, ErrPluginOffline) {
		t.Fatalf("ResolveResource offline = %v", err)
	}
	if err := hub.DeliverEvent(ctx, "offline", nil); !errors.Is(err, ErrPluginOffline) {
		t.Fatalf("DeliverEvent offline = %v", err)
	}
	if err := hub.Notify(ctx, "offline", MethodPluginHealth, nil); !errors.Is(err, ErrPluginOffline) {
		t.Fatalf("Notify offline = %v", err)
	}
	if _, ok := hub.PeerRegistration("offline"); ok {
		t.Fatal("expected offline PeerRegistration = false")
	}
	if st := hub.CheckHealth(ctx, "offline"); st.Healthy || st.State != "unhealthy" {
		t.Fatalf("expected unhealthy for offline CheckHealth, got %+v", st)
	}

	// Validate register params edge cases directly
	if err := validateRegisterParams("demo", nil, true); err == nil {
		t.Fatal("expected error for nil params")
	}
	badV2 := &extsdk.ManifestV2{SchemaVersion: "wrong"}
	if err := validateRegisterParams("demo", &RegisterParams{Manifest: badV2}, true); err == nil {
		t.Fatal("expected invalid manifest v2 error")
	}
	goodV2OtherSlug := &extsdk.ManifestV2{
		SchemaVersion: extsdk.SchemaVersionV2,
		ID:            "fdbase.other",
		Slug:          "other",
		Version:       "1.0.0",
		Name:          map[string]string{"en": "Other"},
		License:       "MIT",
		Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierSidecar, Transport: extsdk.TransportUnixSocket},
	}
	if err := validateRegisterParams("demo", &RegisterParams{Manifest: goodV2OtherSlug}, true); err == nil || !strings.Contains(err.Error(), "does not match") {
		t.Fatalf("expected v2 slug mismatch error, got %v", err)
	}
	if err := validateRegisterParams("demo", &RegisterParams{LegacyManifest: &extsdk.Manifest{}}, true); err == nil {
		t.Fatal("expected invalid legacy manifest error")
	}
	legacyMismatch := &extsdk.Manifest{
		SchemaVersion: extsdk.SchemaVersionV1,
		ID:            "fdbase.other",
		Slug:          "other",
		Version:       "1.0.0",
		Name:          map[string]string{"en": "Other"},
		License:       "MIT",
		Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierSidecar, Transport: extsdk.TransportUnixSocket},
	}
	if err := validateRegisterParams("demo", &RegisterParams{LegacyManifest: legacyMismatch}, true); err == nil || !strings.Contains(err.Error(), "does not match") {
		t.Fatalf("expected legacy slug mismatch error, got %v", err)
	}
	if !isAllowedWireProvider("ext-foo", "ext-foo") || isAllowedWireProvider("ext-foo", "") {
		t.Fatal("unexpected isAllowedWireProvider behavior")
	}

	// Start UDS server and connect a real sidecar plugin peer with:
	// - LegacyManifest (testing LegacyManifest + resolveV1Manifest + collectResourceProviders + tool.list wrapped envelope + tool.call fallback!)
	sockDir, err := os.MkdirTemp("/tmp", "wire-*")
	if err != nil {
		t.Fatalf("MkdirTemp: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(sockDir) })
	sockPath := filepath.Join(sockDir, "h.sock")
	srv, err := ListenUDS(sockPath, hub, PeerOptions{})
	if err != nil {
		t.Fatalf("ListenUDS: %v", err)
	}
	defer srv.Close()

	var toolCallUsed atomic.Bool
	var eventDelivered atomic.Bool
	pluginPeer, err := DialUDS(ctx, sockPath, PeerOptions{
		Handler: func(ctx context.Context, method string, params json.RawMessage, _ []AttachmentRef) (json.RawMessage, []AttachmentRef, error) {
			switch method {
			case MethodToolList:
				// Return wrapped {"tools": [...]} envelope
				b, err := json.Marshal(map[string]any{
					"tools": []extsdk.ToolSpec{{Name: "ext.legacy.echo", Description: "echo"}},
				})
				return b, nil, err
			case MethodToolInvoke:
				// Force fallback to legacy tool.call!
				return nil, nil, &RPCError{Code: CodeMethodNotFound, Message: "use tool.call"}
			case MethodToolCall:
				toolCallUsed.Store(true)
				b, err := json.Marshal(extsdk.ToolResult{Content: "via-tool-call"})
				return b, nil, err
			case MethodSearchQuery:
				b, err := json.Marshal(extsdk.SearchResponse{
					Hits: []extsdk.SearchHit{{URI: "fdb://sp/ext:legacy-ext/doc/1", Title: "Hit1"}},
				})
				return b, nil, err
			case MethodResourceResolve:
				b, err := json.Marshal(extsdk.ResolvedResource{URI: "fdb://sp/ext:legacy-ext/doc/1", Title: "Doc1"})
				return b, nil, err
			case MethodEventDeliver:
				eventDelivered.Store(true)
				return json.RawMessage(`{"ok":true}`), nil, nil
			case MethodPluginHealth:
				return json.RawMessage(`{}`), nil, nil // tests empty state default -> ready
			default:
				return nil, nil, &RPCError{Code: CodeMethodNotFound, Message: "unknown"}
			}
		},
	})
	if err != nil {
		t.Fatalf("DialUDS: %v", err)
	}
	defer pluginPeer.Close()

	legacyM := &extsdk.Manifest{
		SchemaVersion: extsdk.SchemaVersionV1,
		ID:            "fdbase.legacy-ext",
		Slug:          "legacy-ext",
		Version:       "1.0.0",
		Name:          map[string]string{"en": "Legacy"},
		License:       "MIT",
		Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierSidecar, Transport: extsdk.TransportUnixSocket},
		Contributes: extsdk.Contributes{
			Sources: []extsdk.SourceContribution{{Provider: "ext:legacy-ext", Kinds: []string{"doc"}}},
		},
		Events: &extsdk.EventHooks{Subscribes: []string{"ext.demo.ping"}},
	}

	// Register with Capabilities=["tools", "search"] so collectPeerTools invokes tool.list!
	regPayload, _ := json.Marshal(RegisterParams{
		PluginSlug:     "legacy-ext",
		Capabilities:   []string{"tools", "search"},
		LegacyManifest: legacyM,
	})
	if _, _, err := pluginPeer.Call(ctx, MethodPluginRegister, regPayload); err != nil {
		t.Fatalf("plugin.register failed: %v", err)
	}

	// Check ConnectedSlugs & PeerRegistration
	if slugs := hub.ConnectedSlugs(); len(slugs) != 1 || slugs[0] != "legacy-ext" {
		t.Fatalf("ConnectedSlugs = %v", slugs)
	}
	if meta, ok := hub.PeerRegistration("legacy-ext"); !ok || meta.PluginSlug != "legacy-ext" {
		t.Fatalf("PeerRegistration got (%+v, %v)", meta, ok)
	}

	// Exercise all typed Hub RPC helpers on live peer
	tools, err := hub.ListTools(ctx, "legacy-ext")
	if err != nil || len(tools) != 1 || tools[0].Name != "ext.legacy.echo" {
		t.Fatalf("ListTools = (%+v, %v)", tools, err)
	}
	tRes, err := hub.InvokeTool(ctx, "legacy-ext", extsdk.ToolInvocation{ToolName: "ext.legacy.echo"})
	if err != nil || tRes.Content != "via-tool-call" || !toolCallUsed.Load() {
		t.Fatalf("InvokeTool fallback failed: res=%+v err=%v used=%v", tRes, err, toolCallUsed.Load())
	}
	sRes, err := hub.Search(ctx, "legacy-ext", extsdk.Principal{}, extsdk.SearchQuery{Query: "q"})
	if err != nil || len(sRes.Hits) != 1 {
		t.Fatalf("Search = (%+v, %v)", sRes, err)
	}
	rRes, err := hub.ResolveResource(ctx, "legacy-ext", extsdk.Principal{}, extsdk.ResourceURI{Space: "sp", Provider: "ext:legacy-ext", Kind: "doc", ResourceID: "1"})
	if err != nil || rRes.Title != "Doc1" {
		t.Fatalf("ResolveResource = (%+v, %v)", rRes, err)
	}
	evt, _ := extsdk.NewDomainEvent("e1", "ext.demo.ping", "test", "", "", "", nil)
	if err := hub.DeliverEvent(ctx, "legacy-ext", evt); err != nil || !eventDelivered.Load() {
		t.Fatalf("DeliverEvent failed: err=%v delivered=%v", err, eventDelivered.Load())
	}
	if err := hub.Notify(ctx, "legacy-ext", MethodPluginHealth, nil); err != nil {
		t.Fatalf("hub.Notify failed: %v", err)
	}
	if st := hub.CheckHealth(ctx, "legacy-ext"); !st.Healthy || st.State != "ready" {
		t.Fatalf("expected default ready health, got %+v", st)
	}

	// Plugin pushes unhealthy heartbeat with details & invalid heartbeat error cases
	falseVal := false
	hbPayload, _ := json.Marshal(HealthReportParams{
		Healthy: &falseVal,
		Details: map[string]string{"queue": "full"},
	})
	if _, _, err := pluginPeer.Call(ctx, MethodPluginHealth, hbPayload); err != nil {
		t.Fatalf("health heartbeat failed: %v", err)
	}
	lastH, ok := hub.LastReportedHealth("legacy-ext")
	if !ok || lastH.Healthy || lastH.State != "unhealthy" || lastH.Details["queue"] != "full" {
		t.Fatalf("unexpected LastReportedHealth: %+v ok=%v", lastH, ok)
	}
	// Slug mismatch in health report rejected
	badHB, _ := json.Marshal(HealthReportParams{PluginSlug: "spoofed"})
	if _, _, err := pluginPeer.Call(ctx, MethodPluginHealth, badHB); err == nil {
		t.Fatal("expected health slug mismatch error")
	}

	// Hub.Close disposes all mounted scopes and invokes OnUnmount, and rejects subsequent AttachTransport
	if err := hub.Close(); err != nil {
		t.Fatalf("hub.Close: %v", err)
	}
	mu.Lock()
	gotUnmounted := append([]string(nil), unmounted...)
	mu.Unlock()
	if len(gotUnmounted) == 0 {
		t.Fatal("expected OnUnmount called on hub.Close")
	}

	mtAfterClose := newMockTransport(extsdk.TransportUnixSocket)
	pAfter := hub.AttachTransport(mtAfterClose, PeerOptions{})
	select {
	case <-pAfter.Closed():
	case <-time.After(time.Second):
		t.Fatal("AttachTransport on closed hub should immediately close peer")
	}
}

func TestHubRegisterReplacementRollbackAndDecodeErrors(t *testing.T) {
	ctx := context.Background()

	// Helper unit coverage for resolveV1Manifest fallback and collectResourceProviders cap-tag inference
	mtStub := newMockTransport(extsdk.TransportUnixSocket)
	pStub := newPeer(mtStub, PeerOptions{})
	syn := resolveV1Manifest("demo-syn", pStub, &RegisterParams{Version: "2.3.4"})
	if syn.Slug != "demo-syn" || syn.Version != "2.3.4" || syn.Runtime.Transport != extsdk.TransportUnixSocket {
		t.Fatalf("unexpected synthetic v1 manifest: %+v", syn)
	}
	rpExt := collectResourceProviders("ext-docs", &RegisterParams{Capabilities: []string{MethodResourceResolve}})
	if !rpExt["ext-docs"] {
		t.Fatalf("expected ext-docs provider, got %+v", rpExt)
	}
	rpPlain := collectResourceProviders("notes", &RegisterParams{Capabilities: []string{"resolver"}})
	if !rpPlain["ext:notes"] {
		t.Fatalf("expected ext:notes provider, got %+v", rpPlain)
	}

	// Hub with pre-set PluginSlug in AttachTransport (tests PeerRegistration without RegisterParams & peer replacement)
	var connected atomic.Int32
	hubRaw := NewHub(HubOptions{
		OnConnect: func(string, *Peer, *RegisterParams) { connected.Add(1) },
	})
	defer hubRaw.Close()

	p1 := hubRaw.AttachTransport(newMockTransport(extsdk.TransportUnixSocket), PeerOptions{PluginSlug: "pre-slug"})
	meta, ok := hubRaw.PeerRegistration("pre-slug")
	if !ok || meta.PluginSlug != "pre-slug" {
		t.Fatalf("PeerRegistration without meta = (%+v, %v)", meta, ok)
	}
	p2 := hubRaw.AttachTransport(newMockTransport(extsdk.TransportUnixSocket), PeerOptions{PluginSlug: "pre-slug"})
	select {
	case <-p1.Closed():
	case <-time.After(time.Second):
		t.Fatal("expected old peer p1 to be closed when replaced by p2")
	}
	if got, ok := hubRaw.GetPeer("pre-slug"); !ok || got != p2 {
		t.Fatal("expected p2 to be active peer for pre-slug")
	}
	if connected.Load() != 2 {
		t.Fatalf("expected 2 OnConnect callbacks, got %d", connected.Load())
	}

	// Live UDS Hub with runtime binding: test invalid register params, peer replacement via plugin.register,
	// mountPeer rollback on duplicate tool conflict, and decode error handling in typed RPC helpers.
	hub := NewHub(HubOptions{})
	defer hub.Close()
	container := extruntime.NewContainer()
	hub.BindRuntime(BindOptions{Container: container})

	sockDir, err := os.MkdirTemp("/tmp", "wire-*")
	if err != nil {
		t.Fatalf("MkdirTemp: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(sockDir) })
	sockPath := filepath.Join(sockDir, "rep.sock")

	srv, err := ListenUDS(sockPath, hub, PeerOptions{})
	if err != nil {
		t.Fatalf("ListenUDS: %v", err)
	}
	defer srv.Close()

	// Peer A returns malformed/error responses for decode-error coverage
	var mode atomic.Int32 // 0=bad JSON, 1=null, 2=rpc error
	peerA, err := DialUDS(ctx, sockPath, PeerOptions{
		Handler: func(ctx context.Context, method string, _ json.RawMessage, _ []AttachmentRef) (json.RawMessage, []AttachmentRef, error) {
			switch mode.Load() {
			case 0:
				return json.RawMessage(`"not-an-object"`), nil, nil
			case 1:
				return json.RawMessage(`null`), nil, nil
			default:
				return nil, nil, &RPCError{Code: CodeInternalError, Message: "remote boom"}
			}
		},
	})
	if err != nil {
		t.Fatalf("DialUDS peerA: %v", err)
	}
	defer peerA.Close()

	// Invalid JSON params & invalid slug rejected by handleRegister
	if _, _, err := peerA.Call(ctx, MethodPluginRegister, json.RawMessage(`"bad"`)); err == nil {
		t.Fatal("expected invalid register params error")
	}
	badSlug, _ := json.Marshal(RegisterParams{PluginSlug: "BAD_SLUG"})
	if _, _, err := peerA.Call(ctx, MethodPluginRegister, badSlug); err == nil {
		t.Fatal("expected invalid plugin_slug error")
	}

	// Register peerA validly with tool "shared.tool"
	manifestA := &extsdk.ManifestV2{
		SchemaVersion: extsdk.SchemaVersionV2,
		ID:            "fdbase.peer-a",
		Slug:          "peer-a",
		Version:       "1.0.0",
		Name:          map[string]string{"en": "Peer A"},
		License:       "MIT",
		Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierSidecar, Transport: extsdk.TransportUnixSocket},
	}
	regA, _ := json.Marshal(RegisterParams{
		PluginSlug: "peer-a",
		Manifest:   manifestA,
		Tools:      []extsdk.ToolSpec{{Name: "shared.tool", Description: "shared"}},
	})
	if _, _, err := peerA.Call(ctx, MethodPluginRegister, regA); err != nil {
		t.Fatalf("register peer-a: %v", err)
	}

	// Decode errors (mode=0)
	if _, err := hub.ListTools(ctx, "peer-a"); err == nil || !strings.Contains(err.Error(), "decode tool.list") {
		t.Fatalf("expected listPeerTools decode error, got %v", err)
	}
	if _, err := hub.InvokeTool(ctx, "peer-a", extsdk.ToolInvocation{ToolName: "shared.tool"}); err == nil || !strings.Contains(err.Error(), "decode tool result") {
		t.Fatalf("expected invokePeerTool decode error, got %v", err)
	}
	if _, err := hub.Search(ctx, "peer-a", extsdk.Principal{}, extsdk.SearchQuery{Query: "q"}); err == nil || !strings.Contains(err.Error(), "decode search.query") {
		t.Fatalf("expected searchPeer decode error, got %v", err)
	}
	if _, err := hub.ResolveResource(ctx, "peer-a", extsdk.Principal{}, extsdk.ResourceURI{Space: "s", Provider: "ext:peer-a", Kind: "doc", ResourceID: "1"}); err == nil || !strings.Contains(err.Error(), "decode resource.resolve") {
		t.Fatalf("expected resolvePeerResource decode error, got %v", err)
	}

	// Null result (mode=1)
	mode.Store(1)
	if specs, err := hub.ListTools(ctx, "peer-a"); err != nil || specs != nil {
		t.Fatalf("expected (nil, nil) for null tool.list, got (%v, %v)", specs, err)
	}

	// Remote RPC error (mode=2)
	mode.Store(2)
	if _, err := hub.ListTools(ctx, "peer-a"); err == nil {
		t.Fatal("expected rpc error from ListTools")
	}
	if _, err := hub.Search(ctx, "peer-a", extsdk.Principal{}, extsdk.SearchQuery{Query: "q"}); err == nil {
		t.Fatal("expected rpc error from Search")
	}
	if _, err := hub.ResolveResource(ctx, "peer-a", extsdk.Principal{}, extsdk.ResourceURI{Space: "s", Provider: "ext:peer-a", Kind: "doc", ResourceID: "1"}); err == nil {
		t.Fatal("expected rpc error from ResolveResource")
	}
	if st := checkPeerHealth(ctx, func() *Peer { p, _ := hub.GetPeer("peer-a"); return p }()); st.Healthy {
		t.Fatalf("expected unhealthy status on rpc error, got %+v", st)
	}

	// Peer B attempts to register with conflicting tool name "shared.tool" -> mountPeer fails & rolls back hub.peers!
	peerB, err := DialUDS(ctx, sockPath, PeerOptions{})
	if err != nil {
		t.Fatalf("DialUDS peerB: %v", err)
	}
	defer peerB.Close()
	manifestB := &extsdk.ManifestV2{
		SchemaVersion: extsdk.SchemaVersionV2,
		ID:            "fdbase.peer-b",
		Slug:          "peer-b",
		Version:       "1.0.0",
		Name:          map[string]string{"en": "Peer B"},
		License:       "MIT",
		Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierSidecar, Transport: extsdk.TransportUnixSocket},
	}
	regB, _ := json.Marshal(RegisterParams{
		PluginSlug: "peer-b",
		Manifest:   manifestB,
		Tools:      []extsdk.ToolSpec{{Name: "shared.tool", Description: "conflict"}},
	})
	if _, _, err := peerB.Call(ctx, MethodPluginRegister, regB); err == nil {
		t.Fatal("expected mountPeer tool conflict error for peer-b")
	}
	if _, ok := hub.GetPeer("peer-b"); ok {
		t.Fatal("peer-b must be rolled back from hub.peers after mountPeer failure")
	}

	// Peer A2 reconnects with same slug "peer-a" -> replaces old peerA and unmounts old scope cleanly!
	peerA2, err := DialUDS(ctx, sockPath, PeerOptions{})
	if err != nil {
		t.Fatalf("DialUDS peerA2: %v", err)
	}
	defer peerA2.Close()
	if _, _, err := peerA2.Call(ctx, MethodPluginRegister, regA); err != nil {
		t.Fatalf("peer-a reconnect register failed: %v", err)
	}
	select {
	case <-peerA.Closed():
	case <-time.After(2 * time.Second):
		t.Fatal("expected original peerA to close after peerA2 replaced it")
	}
}
