package wire_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/fdbase/fdbase/server/internal/ext/wire"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func shortUDSSocketPath(t testing.TB) string {
	t.Helper()
	dir, err := os.MkdirTemp("/tmp", "fdbw-")
	if err != nil {
		t.Fatalf("mkdirtemp: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	return filepath.Join(dir, "p.sock")
}

func echoPluginHandler(ctx context.Context, method string, params json.RawMessage, attachments []wire.AttachmentRef) (json.RawMessage, []wire.AttachmentRef, error) {
	switch method {
	case wire.MethodPluginHealth:
		b, _ := json.Marshal(extsdk.HealthStatus{Healthy: true, State: "ready", Message: "ok"})
		return b, nil, nil
	case wire.MethodToolList:
		b, _ := json.Marshal([]extsdk.ToolSpec{{Name: "echo", Description: "echo tool", RiskLevel: extsdk.RiskL0}})
		return b, nil, nil
	case wire.MethodToolInvoke, wire.MethodResourceResolve, wire.MethodSearchQuery, wire.MethodEventDeliver:
		return params, attachments, nil
	default:
		return nil, nil, &wire.RPCError{Code: wire.CodeMethodNotFound, Message: "unknown: " + method}
	}
}

func TestWireV2_UDS_AllPrimitivesAndAttachments(t *testing.T) {
	ctx := context.Background()
	sock := shortUDSSocketPath(t)

	var connected atomic.Int32
	var disconnected atomic.Int32
	hub := wire.NewHub(wire.HubOptions{
		OnConnect:    func(string, *wire.Peer, *wire.RegisterParams) { connected.Add(1) },
		OnDisconnect: func(string, *wire.Peer) { disconnected.Add(1) },
	})
	defer func() { _ = hub.Close() }()

	srv, err := wire.ListenUDS(sock, hub, wire.PeerOptions{})
	if err != nil {
		t.Fatalf("ListenUDS: %v", err)
	}
	defer func() { _ = srv.Close() }()

	client, err := wire.DialUDS(ctx, sock, wire.PeerOptions{Handler: echoPluginHandler})
	if err != nil {
		t.Fatalf("DialUDS: %v", err)
	}
	defer func() { _ = client.Close() }()

	// 1. plugin.register handshake
	regPayload, _ := json.Marshal(wire.RegisterParams{
		PluginSlug: "sidecar-refinery",
		Version:    "2.0.0",
		Transport:  string(extsdk.TransportUnixSocket),
	})
	rawReg, _, err := client.Call(ctx, wire.MethodPluginRegister, regPayload)
	if err != nil {
		t.Fatalf("plugin.register failed: %v", err)
	}
	var regRes wire.RegisterResult
	if err := json.Unmarshal(rawReg, &regRes); err != nil || !regRes.Accepted || regRes.ProtocolVersion != wire.WireProtocolVersion {
		t.Fatalf("unexpected register result: %+v err=%v", regRes, err)
	}
	if connected.Load() != 1 {
		t.Fatalf("expected OnConnect count 1, got %d", connected.Load())
	}

	// 2. plugin.health
	st := hub.CheckHealth(ctx, "sidecar-refinery")
	if !st.Healthy || st.State != "ready" {
		t.Fatalf("unexpected health status: %+v", st)
	}

	// 3. Canonical wire v2 primitives: tool.list, tool.invoke, resource.resolve, search.query, event.deliver
	for _, method := range []string{
		wire.MethodToolList,
		wire.MethodToolInvoke,
		wire.MethodResourceResolve,
		wire.MethodSearchQuery,
		wire.MethodEventDeliver,
	} {
		payload := json.RawMessage(`{"ping":"pong"}`)
		att := wire.AttachmentRef{
			URI:       "fdb://sales/vfs/file/report.pdf",
			StreamURL: "https://internal.local/stream/tok_123",
			UDSPath:   "/var/run/fdbase/ro/report.pdf",
			MimeType:  "application/pdf",
			SizeBytes: 25 << 20, // 25 MiB passed by ref, zero Base64 bloat!
			SHA256:    "deadbeef",
		}
		res, gotAtt, err := hub.Call(ctx, "sidecar-refinery", method, payload, att)
		if err != nil {
			t.Fatalf("hub.Call(%s) failed: %v", method, err)
		}
		if method != wire.MethodToolList {
			if string(res) != string(payload) {
				t.Fatalf("method %s payload mismatch: got %s want %s", method, res, payload)
			}
			if len(gotAtt) != 1 || gotAtt[0].SizeBytes != 25<<20 || gotAtt[0].URI != att.URI {
				t.Fatalf("method %s attachment mismatch: %+v", method, gotAtt)
			}
		}
	}

	// Verify clean disconnect callback.
	_ = client.Close()
	deadline := time.Now().Add(2 * time.Second)
	for disconnected.Load() == 0 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if disconnected.Load() != 1 {
		t.Fatalf("expected OnDisconnect count 1, got %d", disconnected.Load())
	}
}

func TestWireV2_ReverseWS_CanonicalAndLegacyRejected(t *testing.T) {
	ctx := context.Background()
	hub := wire.NewHub(wire.HubOptions{})
	defer func() { _ = hub.Close() }()

	auth := func(r *http.Request) (string, error) {
		if wire.ExtractPluginToken(r) != "secret-tok" {
			return "", errors.New("unauthorized")
		}
		return "", nil
	}
	ts := httptest.NewServer(wire.WSHandler(hub, auth, wire.PeerOptions{}))
	defer ts.Close()

	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http")

	// Wrong token rejected.
	if _, err := wire.DialWS(ctx, wsURL, "wrong-tok", wire.PeerOptions{}); err == nil {
		t.Fatal("expected unauthorized DialWS to fail")
	}

	// Valid token connects; legacy channel.register/node.register aliases are rejected (-32601),
	// while canonical plugin.register + tool.invoke succeed.
	client, err := wire.DialWS(ctx, wsURL, "secret-tok", wire.PeerOptions{Handler: echoPluginHandler})
	if err != nil {
		t.Fatalf("DialWS failed: %v", err)
	}
	defer func() { _ = client.Close() }()

	regPayload, _ := json.Marshal(wire.RegisterParams{PluginSlug: "channel-feishu", Version: "1.0.0"})
	for _, legacy := range []string{"channel.register", "node.register"} {
		if _, _, err := client.Call(ctx, legacy, regPayload); err == nil {
			t.Fatalf("expected retired legacy alias %q to be rejected", legacy)
		}
	}
	if _, _, err := client.Call(ctx, wire.MethodPluginRegister, regPayload); err != nil {
		t.Fatalf("plugin.register failed: %v", err)
	}

	res, _, err := hub.Call(ctx, "channel-feishu", wire.MethodToolInvoke, json.RawMessage(`{"tool":"send_card"}`))
	if err != nil || string(res) != `{"tool":"send_card"}` {
		t.Fatalf("WS tool.invoke failed: res=%s err=%v", res, err)
	}
}

func TestWireV2_PluginHealthHeartbeat(t *testing.T) {
	ctx := context.Background()

	var (
		mu             sync.Mutex
		reportedSlugs  []string
		reportedStates []extsdk.HealthStatus
	)
	hub := wire.NewHub(wire.HubOptions{
		OnHealth: func(slug string, _ *wire.Peer, st extsdk.HealthStatus) {
			mu.Lock()
			reportedSlugs = append(reportedSlugs, slug)
			reportedStates = append(reportedStates, st)
			mu.Unlock()
		},
	})
	defer func() { _ = hub.Close() }()

	ts := httptest.NewServer(wire.WSHandler(hub, nil, wire.PeerOptions{}))
	defer ts.Close()
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http")

	client, err := wire.DialWS(ctx, wsURL, "", wire.PeerOptions{Handler: echoPluginHandler})
	if err != nil {
		t.Fatalf("DialWS failed: %v", err)
	}
	defer func() { _ = client.Close() }()

	// 1. Register plugin first.
	regPayload, _ := json.Marshal(wire.RegisterParams{PluginSlug: "ext-heartbeat", Version: "1.0.0"})
	if _, _, err := client.Call(ctx, wire.MethodPluginRegister, regPayload); err != nil {
		t.Fatalf("plugin.register failed: %v", err)
	}

	// 2. Plugin initiates `plugin.health` heartbeat with explicit payload.
	healthyTrue := true
	hbParams, _ := json.Marshal(wire.HealthReportParams{
		Healthy: &healthyTrue,
		State:   "ready",
		Message: "all checks green",
		Details: map[string]string{"queue_depth": "0"},
	})
	rawAck, _, err := client.Call(ctx, wire.MethodPluginHealth, hbParams)
	if err != nil {
		t.Fatalf("plugin.health heartbeat failed: %v", err)
	}
	var ack wire.HealthAckResult
	if err := json.Unmarshal(rawAck, &ack); err != nil {
		t.Fatalf("decode plugin.health ack: %v (raw=%s)", err, string(rawAck))
	}
	if !ack.OK || ack.PluginSlug != "ext-heartbeat" || ack.ReceivedAt.IsZero() {
		t.Fatalf("unexpected plugin.health ack: %+v", ack)
	}

	st, ok := hub.LastReportedHealth("ext-heartbeat")
	if !ok || !st.Healthy || st.State != "ready" || st.Message != "all checks green" || st.Details["queue_depth"] != "0" {
		t.Fatalf("unexpected LastReportedHealth: ok=%v st=%+v", ok, st)
	}

	// 3. Empty/nil params heartbeat also succeeds and defaults healthy=true, state="ready".
	rawEmptyAck, _, err := client.Call(ctx, wire.MethodPluginHealth, nil)
	if err != nil {
		t.Fatalf("empty plugin.health heartbeat failed: %v", err)
	}
	var emptyAck wire.HealthAckResult
	if err := json.Unmarshal(rawEmptyAck, &emptyAck); err != nil || !emptyAck.OK || emptyAck.ReceivedAt.IsZero() {
		t.Fatalf("unexpected empty plugin.health ack: %+v err=%v", emptyAck, err)
	}

	// 4. Retired legacy health aliases (`channel.health` / `node.health`) are rejected;
	// canonical `plugin.health` reports degraded status.
	healthyFalse := false
	degradedParams, _ := json.Marshal(wire.HealthReportParams{
		Healthy: &healthyFalse,
		State:   "degraded",
		Message: "upstream slow",
	})
	for _, legacy := range []string{"channel.health", "node.health"} {
		if _, _, err := client.Call(ctx, legacy, degradedParams); err == nil {
			t.Fatalf("expected retired legacy alias %q to be rejected", legacy)
		}
	}
	if _, _, err := client.Call(ctx, wire.MethodPluginHealth, degradedParams); err != nil {
		t.Fatalf("plugin.health degraded heartbeat failed: %v", err)
	}
	st, ok = hub.LastReportedHealth("ext-heartbeat")
	if !ok || st.Healthy || st.State != "degraded" || st.Message != "upstream slow" {
		t.Fatalf("expected degraded LastReportedHealth after plugin.health, got ok=%v st=%+v", ok, st)
	}

	// 5. Bidirectional host -> plugin CheckHealth still works.
	probed := hub.CheckHealth(ctx, "ext-heartbeat")
	if !probed.Healthy || probed.State != "ready" {
		t.Fatalf("expected host CheckHealth to succeed, got %+v", probed)
	}

	mu.Lock()
	gotCount := len(reportedSlugs)
	mu.Unlock()
	if gotCount != 3 {
		t.Fatalf("expected 3 OnHealth callbacks, got %d", gotCount)
	}

	// 6. After disconnect, cached health is cleaned up.
	_ = client.Close()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if _, exists := hub.LastReportedHealth("ext-heartbeat"); !exists {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	if _, exists := hub.LastReportedHealth("ext-heartbeat"); exists {
		t.Fatalf("expected LastReportedHealth to be cleared after peer disconnect")
	}
}

func TestWireV2_RPCCancelPropagation(t *testing.T) {
	ctx := context.Background()
	sock := shortUDSSocketPath(t)

	hub := wire.NewHub(wire.HubOptions{})
	defer func() { _ = hub.Close() }()

	srv, err := wire.ListenUDS(sock, hub, wire.PeerOptions{})
	if err != nil {
		t.Fatalf("ListenUDS: %v", err)
	}
	defer func() { _ = srv.Close() }()

	handlerStarted := make(chan struct{})
	handlerCanceled := make(chan struct{})

	client, err := wire.DialUDS(ctx, sock, wire.PeerOptions{
		Handler: func(reqCtx context.Context, method string, _ json.RawMessage, _ []wire.AttachmentRef) (json.RawMessage, []wire.AttachmentRef, error) {
			if method == wire.MethodToolInvoke {
				close(handlerStarted)
				<-reqCtx.Done()
				close(handlerCanceled)
				return nil, nil, reqCtx.Err()
			}
			return json.RawMessage(`{}`), nil, nil
		},
	})
	if err != nil {
		t.Fatalf("DialUDS: %v", err)
	}
	defer func() { _ = client.Close() }()

	regPayload, _ := json.Marshal(wire.RegisterParams{PluginSlug: "cancel-plug"})
	if _, _, err := client.Call(ctx, wire.MethodPluginRegister, regPayload); err != nil {
		t.Fatal(err)
	}

	callCtx, cancel := context.WithCancel(ctx)
	callDone := make(chan error, 1)
	go func() {
		_, _, err := hub.Call(callCtx, "cancel-plug", wire.MethodToolInvoke, json.RawMessage(`{"slow":true}`))
		callDone <- err
	}()

	<-handlerStarted
	cancel()

	select {
	case err := <-callDone:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("expected context.Canceled from hub.Call, got %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("hub.Call did not return after cancel")
	}

	select {
	case <-handlerCanceled:
	case <-time.After(2 * time.Second):
		t.Fatal("remote handler did not receive rpc.cancel propagation")
	}
}

type blockingTransport struct {
	gate     chan struct{}
	closed   chan struct{}
	mu       sync.Mutex
	written  [][]byte
	firstHit chan struct{}
	once     sync.Once
}

func (b *blockingTransport) Kind() extsdk.TransportType { return extsdk.TransportUnixSocket }
func (b *blockingTransport) ReadFrame(ctx context.Context) ([]byte, error) {
	select {
	case <-b.closed:
		return nil, errors.New("closed")
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}
func (b *blockingTransport) WriteFrame(ctx context.Context, payload []byte) error {
	b.once.Do(func() { close(b.firstHit) })
	select {
	case <-b.gate:
	case <-b.closed:
		return errors.New("closed")
	case <-ctx.Done():
		return ctx.Err()
	}
	cp := make([]byte, len(payload))
	copy(cp, payload)
	b.mu.Lock()
	b.written = append(b.written, cp)
	b.mu.Unlock()
	return nil
}
func (b *blockingTransport) Close() error {
	select {
	case <-b.closed:
	default:
		close(b.closed)
	}
	return nil
}

func TestWireV2_BlockingBackpressureNoSilentDrop(t *testing.T) {
	tr := &blockingTransport{
		gate:     make(chan struct{}),
		closed:   make(chan struct{}),
		firstHit: make(chan struct{}),
	}
	peer := wire.NewPeer(tr, wire.PeerOptions{
		OutboundQueueSize: 2,
		WriteTimeout:      5 * time.Second,
	})
	defer func() { _ = peer.Close() }()

	// First frame enters writerLoop and blocks on tr.gate.
	if err := peer.Notify(context.Background(), wire.MethodEventDeliver, json.RawMessage(`{"seq":1}`)); err != nil {
		t.Fatalf("notify 1: %v", err)
	}
	<-tr.firstHit

	// Next two frames fill the bounded queue (size 2).
	if err := peer.Notify(context.Background(), wire.MethodEventDeliver, json.RawMessage(`{"seq":2}`)); err != nil {
		t.Fatalf("notify 2: %v", err)
	}
	if err := peer.Notify(context.Background(), wire.MethodEventDeliver, json.RawMessage(`{"seq":3}`)); err != nil {
		t.Fatalf("notify 3: %v", err)
	}

	// Fourth frame MUST block on backpressure until ctx expires (never silently dropped!).
	shortCtx, cancel := context.WithTimeout(context.Background(), 40*time.Millisecond)
	defer cancel()
	err := peer.Notify(shortCtx, wire.MethodEventDeliver, json.RawMessage(`{"seq":4}`))
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expected DeadlineExceeded under full backpressure, got %v", err)
	}

	// Unblock writer and verify all 3 accepted frames arrive intact with zero loss.
	close(tr.gate)
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		tr.mu.Lock()
		n := len(tr.written)
		tr.mu.Unlock()
		if n == 3 {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	tr.mu.Lock()
	gotCount := len(tr.written)
	tr.mu.Unlock()
	if gotCount != 3 {
		t.Fatalf("expected all 3 queued frames delivered without drop, got %d", gotCount)
	}
}

func TestWireV2_UDS_P95Latency(t *testing.T) {
	ctx := context.Background()
	sock := shortUDSSocketPath(t)

	hub := wire.NewHub(wire.HubOptions{})
	defer func() { _ = hub.Close() }()
	srv, err := wire.ListenUDS(sock, hub, wire.PeerOptions{})
	if err != nil {
		t.Fatalf("ListenUDS: %v", err)
	}
	defer func() { _ = srv.Close() }()

	client, err := wire.DialUDS(ctx, sock, wire.PeerOptions{Handler: echoPluginHandler})
	if err != nil {
		t.Fatalf("DialUDS: %v", err)
	}
	defer func() { _ = client.Close() }()

	regPayload, _ := json.Marshal(wire.RegisterParams{PluginSlug: "lat-plug"})
	if _, _, err := client.Call(ctx, wire.MethodPluginRegister, regPayload); err != nil {
		t.Fatal(err)
	}

	payload := json.RawMessage(`{"tool":"vfs_grep","args":{"q":"func main"}}`)
	// Warmup
	for i := 0; i < 20; i++ {
		if _, _, err := hub.Call(ctx, "lat-plug", wire.MethodToolInvoke, payload); err != nil {
			t.Fatalf("warmup call: %v", err)
		}
	}

	const N = 500
	samples := make([]time.Duration, N)
	for i := 0; i < N; i++ {
		start := time.Now()
		if _, _, err := hub.Call(ctx, "lat-plug", wire.MethodToolInvoke, payload); err != nil {
			t.Fatalf("call %d: %v", i, err)
		}
		samples[i] = time.Since(start)
	}
	sort.Slice(samples, func(i, j int) bool { return samples[i] < samples[j] })
	p50 := samples[N/2]
	p95 := samples[(N*95)/100]
	t.Logf("wire v2 UDS tool.call RTT (N=%d): p50=%v p95=%v max=%v", N, p50, p95, samples[N-1])

	// Enforce a strict UDS roundtrip latency ceiling (accounts for -race overhead and CI jitter).
	maxP95 := 2 * time.Millisecond
	if p95 > maxP95 {
		t.Fatalf("UDS p95 latency %v exceeds ceiling %v", p95, maxP95)
	}
}

func makePayload(size int) json.RawMessage {
	if size < 16 {
		size = 16
	}
	pad := strings.Repeat("x", size-12)
	return json.RawMessage(`{"data":"` + pad + `"}`)
}

func BenchmarkWireV2_UDS_vs_WS(b *testing.B) {
	ctx := context.Background()

	runSuite := func(b *testing.B, name string, transport string, payloadSize int) {
		b.Run(name, func(b *testing.B) {
			hub := wire.NewHub(wire.HubOptions{})
			defer func() { _ = hub.Close() }()

			var client *wire.Peer
			var err error
			if transport == "uds" {
				sock := shortUDSSocketPath(b)
				srv, err := wire.ListenUDS(sock, hub, wire.PeerOptions{})
				if err != nil {
					b.Fatalf("ListenUDS: %v", err)
				}
				defer func() { _ = srv.Close() }()
				client, err = wire.DialUDS(ctx, sock, wire.PeerOptions{Handler: echoPluginHandler})
				if err != nil {
					b.Fatalf("DialUDS: %v", err)
				}
			} else {
				ts := httptest.NewServer(wire.WSHandler(hub, nil, wire.PeerOptions{}))
				defer ts.Close()
				wsURL := "ws" + strings.TrimPrefix(ts.URL, "http")
				client, err = wire.DialWS(ctx, wsURL, "", wire.PeerOptions{Handler: echoPluginHandler})
				if err != nil {
					b.Fatalf("DialWS: %v", err)
				}
			}
			defer func() { _ = client.Close() }()

			regPayload, _ := json.Marshal(wire.RegisterParams{PluginSlug: "bench-plug"})
			if _, _, err := client.Call(ctx, wire.MethodPluginRegister, regPayload); err != nil {
				b.Fatalf("register: %v", err)
			}

			payload := makePayload(payloadSize)
			// Warmup
			if _, _, err := hub.Call(ctx, "bench-plug", wire.MethodToolInvoke, payload); err != nil {
				b.Fatalf("warmup: %v", err)
			}

			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				if _, _, err := hub.Call(ctx, "bench-plug", wire.MethodToolInvoke, payload); err != nil {
					b.Fatalf("call: %v", err)
				}
			}
		})
	}

	runSuite(b, "UDS_1KB", "uds", 1024)
	runSuite(b, "WS_1KB", "ws", 1024)
	runSuite(b, "UDS_64KB", "uds", 64*1024)
	runSuite(b, "WS_64KB", "ws", 64*1024)
}
