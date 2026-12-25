package bridge

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/fdbase/fdbase/server/internal/ext/imcard"
)

func TestWSRPCSession_TransportPongDoesNotResetAppStaleTimeout(t *testing.T) {
	offlineCh := make(chan string, 2)
	hub := NewReverseWSHub(
		WithHeartbeatInterval(40*time.Millisecond),
		WithStaleTimeout(160*time.Millisecond),
		WithWriteTimeout(80*time.Millisecond),
		WithOnPluginDisconnect(func(slug, reason string) {
			offlineCh <- slug + ":" + reason
		}),
	)
	defer func() { _ = hub.Close() }()

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = hub.AcceptPlugin(w, r, "channel-frozen", nil)
	}))
	defer srv.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/api/v1/ext/channels/channel-frozen/ws"
	conn, _, err := websocket.Dial(ctx, wsURL, nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer func() { _ = conn.CloseNow() }()

	// Keep reading from conn so coder/websocket AUTOMATICALLY responds to transport Pings with Pongs,
	// while never sending any application-level JSON-RPC heartbeat/frame.
	go func() {
		for {
			if _, _, rErr := conn.Read(ctx); rErr != nil {
				return
			}
		}
	}()

	select {
	case msg := <-offlineCh:
		if !strings.Contains(msg, "stale") {
			t.Fatalf("expected stale timeout eviction even when transport Pong succeeds, got %q", msg)
		}
	case <-time.After(1500 * time.Millisecond):
		t.Fatal("frozen plugin was NOT evicted because transport Pong erroneously refreshed app lastSeen")
	}
}

func TestReverseWSHub_AdapterCapabilitiesScopedToConnectionLifetime(t *testing.T) {
	hub := NewReverseWSHub(WithRPCTimeout(2 * time.Second))
	defer func() { _ = hub.Close() }()

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = hub.AcceptPlugin(w, r, "channel-ephemeral-hub", nil)
	}))
	defer srv.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()

	client, err := DialTestPluginClient(ctx, srv.URL+"/api/v1/ext/channels/channel-ephemeral-hub/ws", nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}

	const uniqueAdapter = "ephemeral-im-9912"
	regResp, err := client.CallRPC(ctx, "r1", MethodChannelRegister, ChannelRegisterParams{
		Slug:     "channel-ephemeral-hub",
		Adapters: []string{uniqueAdapter, "other-im-9912"},
		AdapterCapabilities: map[string][]string{
			uniqueAdapter: {"native_card"},
		},
	})
	if err != nil || regResp.Error != nil {
		t.Fatalf("register failed: resp=%+v err=%v", regResp, err)
	}

	// While connected, hub resolves per-connection adapter capability.
	if cap, ok := hub.PluginCapability("channel-" + uniqueAdapter); !ok || cap.ResolveTier() != imcard.TierNativeCard {
		t.Fatalf("expected TierNativeCard while connected, got ok=%v cap=%+v", ok, cap)
	}
	// Global registry MUST NOT have been polluted!
	if _, leaked := imcard.ResolveAdapterCardCapability(uniqueAdapter); leaked {
		t.Fatalf("RegisterAdapterCardCapability leaked %q into global defaultAdapterRegistry", uniqueAdapter)
	}

	_ = client.Close()
	deadline := time.Now().Add(2 * time.Second)
	for hub.IsConnected("channel-ephemeral-hub") && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if _, ok := hub.PluginCapability("channel-" + uniqueAdapter); ok {
		t.Fatalf("expected adapter capability cleared after disconnect")
	}
}

func TestReverseWSHub_InboundHandlersBoundedAndDrained(t *testing.T) {
	var inFlight atomic.Int32
	var maxSeen atomic.Int32
	var wg sync.WaitGroup
	release := make(chan struct{})
	firstEntered := make(chan struct{})
	var enterOnce sync.Once

	hub := NewReverseWSHub(
		WithInboundHandler(func(ctx context.Context, _ string, _ ChannelInboundParams) (ChannelInboundResult, error) {
			cur := inFlight.Add(1)
			for {
				prev := maxSeen.Load()
				if cur <= prev || maxSeen.CompareAndSwap(prev, cur) {
					break
				}
			}
			enterOnce.Do(func() { close(firstEntered) })
			select {
			case <-release:
			case <-ctx.Done():
			}
			inFlight.Add(-1)
			return ChannelInboundResult{OK: true}, nil
		}),
	)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = hub.AcceptPlugin(w, r, "channel-drain", nil)
	}))
	defer srv.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()

	client, err := DialTestPluginClient(ctx, srv.URL+"/api/v1/ext/channels/channel-drain/ws", nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer func() { _ = client.Close() }()

	// Send 50 concurrent channel.inbound requests.
	wg.Add(1)
	go func() {
		defer wg.Done()
		for i := 0; i < 50; i++ {
			_ = client.SendRequest(ctx, "", MethodChannelInbound, ChannelInboundParams{
				ExternalThreadID: "t1",
				ExternalUserID:   "u1",
				Text:             "flood",
			})
		}
	}()
	wg.Wait()
	<-firstEntered
	time.Sleep(40 * time.Millisecond)

	if m := maxSeen.Load(); m > defaultMaxConcurrentInbound {
		t.Fatalf("expected inbound handlers bounded to <= %d, observed %d", defaultMaxConcurrentInbound, m)
	}

	close(release)
	_ = hub.Close()
	if cur := inFlight.Load(); cur != 0 {
		t.Fatalf("expected all inbound handler goroutines drained after hub.Close(), got %d still running", cur)
	}
}
