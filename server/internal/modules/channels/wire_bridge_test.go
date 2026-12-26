package channels

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/fdbase/fdbase/server/internal/ext/bridge"
	"github.com/fdbase/fdbase/server/internal/ext/registry"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	extwire "github.com/fdbase/fdbase/server/internal/ext/wire"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestWireChannelMethodsSupportedAndCanonical(t *testing.T) {
	want := []string{
		extwire.MethodChannelInbound,
		extwire.MethodChannelOutbound,
		extwire.MethodChannelPing,
	}
	canonical := make(map[string]bool)
	for _, m := range extwire.CanonicalPrimitives() {
		canonical[m] = true
	}
	for _, m := range want {
		if !extwire.IsSupportedMethod(m) {
			t.Fatalf("expected IsSupportedMethod(%q) == true", m)
		}
		if !canonical[m] {
			t.Fatalf("expected CanonicalPrimitives() to contain %q", m)
		}
	}
}

func TestWireBridgeBidirectionalPingInboundAndOutbound(t *testing.T) {
	c := extruntime.NewContainer()
	reg := registry.New()
	svc := NewService(ServiceConfig{})
	t.Cleanup(func() { _ = svc.Hub().Close() })

	hub := extwire.NewHub(extwire.HubOptions{})
	BindWireChannels(hub, func() (*Service, bool) { return svc, true })
	hub.BindRuntime(extwire.BindOptions{
		Container: c,
		Registry:  reg,
		OnMount: func(slug string, scope *extruntime.Scope, params *extwire.RegisterParams) {
			MountWireChannelDriver(hub, slug, scope, params)
		},
	})
	t.Cleanup(func() { _ = hub.Close() })

	mux := http.NewServeMux()
	mux.Handle("/api/v1/ext/wire/ws", extwire.WSHandler(hub, func(r *http.Request) (string, error) {
		if extwire.ExtractPluginToken(r) == "" {
			return "", extwire.ErrUnauthorized
		}
		return strings.TrimSpace(r.URL.Query().Get("slug")), nil
	}, extwire.PeerOptions{}))
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)

	var (
		outboundMu   sync.Mutex
		outboundReqs []bridge.ChannelOutboundParams
	)

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/api/v1/ext/wire/ws?slug=channel-feishu"
	peer, err := extwire.DialWS(context.Background(), wsURL, "tok-ch-1", extwire.PeerOptions{
		Handler: func(_ context.Context, method string, params json.RawMessage, _ []extwire.AttachmentRef) (json.RawMessage, []extwire.AttachmentRef, error) {
			if method != extwire.MethodChannelOutbound {
				return nil, nil, &extwire.RPCError{Code: extwire.CodeMethodNotFound, Message: "unexpected method: " + method}
			}
			var in bridge.ChannelOutboundParams
			if err := json.Unmarshal(params, &in); err != nil {
				return nil, nil, &extwire.RPCError{Code: extwire.CodeInvalidParams, Message: err.Error()}
			}
			outboundMu.Lock()
			outboundReqs = append(outboundReqs, in)
			outboundMu.Unlock()
			out, _ := json.Marshal(bridge.ChannelOutboundResult{
				OK:                true,
				ExternalMessageID: "om_wire_123",
			})
			return out, nil, nil
		},
	})
	if err != nil {
		t.Fatalf("DialWS failed: %v", err)
	}
	t.Cleanup(func() { _ = peer.Close() })

	regPayload, _ := json.Marshal(extwire.RegisterParams{
		PluginSlug:   "channel-feishu",
		Version:      "0.1.0",
		Transport:    string(extsdk.TransportReverseWS),
		Capabilities: []string{extwire.MethodChannelInbound, extwire.MethodChannelOutbound, extwire.MethodChannelPing},
		Manifest: &extsdk.ManifestV2{
			SchemaVersion: extsdk.SchemaVersionV2,
			ID:            "fdbase.channel-feishu",
			Slug:          "channel-feishu",
			Name:          map[string]string{"en": "Feishu Channel"},
			Version:       "0.1.0",
			License:       "Apache-2.0",
			Provides:      []string{"cap.channel.driver/v1"},
			Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierSidecar, Transport: extsdk.TransportReverseWS},
		},
	})
	if _, _, err := peer.Call(context.Background(), extwire.MethodPluginRegister, regPayload); err != nil {
		t.Fatalf("plugin.register failed: %v", err)
	}

	// 1. Plugin -> Host: channel.ping succeeds with zero -32601 / ErrInvalidMethod.
	pingParams, _ := json.Marshal(bridge.ChannelPingParams{TS: 1700000000123})
	pingRaw, _, err := peer.Call(context.Background(), extwire.MethodChannelPing, pingParams)
	if err != nil {
		t.Fatalf("channel.ping failed: %v", err)
	}
	var pingRes bridge.ChannelPingResult
	if err := json.Unmarshal(pingRaw, &pingRes); err != nil {
		t.Fatalf("unmarshal channel.ping result: %v", err)
	}
	if !pingRes.Pong || pingRes.TS != 1700000000123 {
		t.Fatalf("unexpected channel.ping result: %+v", pingRes)
	}

	// 2. Plugin -> Host: channel.inbound succeeds and routes through channels.Service.
	inboundParams, _ := json.Marshal(bridge.ChannelInboundParams{
		ChannelID:        "channel-feishu",
		ExternalUserID:   "ou_sender_1",
		ExternalThreadID: "oc_thread_1",
		SenderName:       "Alice",
		Text:             "hello from wire v2",
		RawEvent:         json.RawMessage(`{"delivery_id":"dlv-wire-1","adapter":"feishu"}`),
	})
	inboundRaw, _, err := peer.Call(context.Background(), extwire.MethodChannelInbound, inboundParams)
	if err != nil {
		t.Fatalf("channel.inbound failed: %v", err)
	}
	var inboundRes bridge.ChannelInboundResult
	if err := json.Unmarshal(inboundRaw, &inboundRes); err != nil {
		t.Fatalf("unmarshal channel.inbound result: %v", err)
	}
	if !inboundRes.OK || inboundRes.Status == "" {
		t.Fatalf("unexpected channel.inbound result: %+v", inboundRes)
	}

	// 3. Host -> Plugin: CapChannelDriver mounted via OnMount invokes channel.outbound end-to-end.
	drivers := extruntime.Lookup(c, extruntime.CapChannelDriver)
	if len(drivers) != 1 || drivers[0].DriverName() != "channel-feishu" {
		t.Fatalf("expected 1 CapChannelDriver(channel-feishu), got %d", len(drivers))
	}
	extMsgID, err := drivers[0].SendCard(context.Background(), "oc_thread_1", &extsdk.AbstractCardIR{
		CardID:       "card-1",
		Title:        "Wire Outbound Test",
		FallbackText: "Wire Outbound Test",
	})
	if err != nil {
		t.Fatalf("SendCard via channel.outbound failed: %v", err)
	}
	if extMsgID != "om_wire_123" {
		t.Fatalf("expected external msg id om_wire_123, got %q", extMsgID)
	}
	if err := drivers[0].UpdateCard(context.Background(), "oc_thread_1", "om_wire_123", &extsdk.AbstractCardIR{
		CardID:       "card-1",
		Title:        "Wire Outbound Updated",
		FallbackText: "Wire Outbound Updated",
	}); err != nil {
		t.Fatalf("UpdateCard via channel.outbound failed: %v", err)
	}

	outboundMu.Lock()
	defer outboundMu.Unlock()
	if len(outboundReqs) != 2 {
		t.Fatalf("expected 2 channel.outbound calls, got %d", len(outboundReqs))
	}
	if outboundReqs[0].Target != "oc_thread_1" || outboundReqs[1].ReplyTo != "om_wire_123" {
		t.Fatalf("unexpected outbound payloads: %+v", outboundReqs)
	}
}

func TestWireClusterBridgeRemoteChannelDriverMountAndUnmount(t *testing.T) {
	leaseStore := extwire.NewMemoryWireLeaseStore()
	const clusterSecret = "test-channel-ha-secret-0123456789"

	// Replica A holds the physical WebSocket connection.
	cA := extruntime.NewContainer()
	regA := registry.New()
	hubA := extwire.NewHub(extwire.HubOptions{})
	hubA.BindRuntime(extwire.BindOptions{
		Container: cA,
		Registry:  regA,
		OnMount: func(slug string, scope *extruntime.Scope, params *extwire.RegisterParams) {
			MountWireChannelDriver(hubA, slug, scope, params)
		},
	})
	muxA := http.NewServeMux()
	muxA.Handle("/api/v1/ext/wire/ws", extwire.WSHandler(hubA, func(r *http.Request) (string, error) {
		return strings.TrimSpace(r.URL.Query().Get("slug")), nil
	}, extwire.PeerOptions{}))
	muxA.HandleFunc(extwire.InternalClusterWireRPCPath, hubA.ClusterRPCHandler())
	srvA := httptest.NewServer(muxA)
	t.Cleanup(srvA.Close)

	cbA := extwire.AttachClusterBridge(context.Background(), extwire.WireClusterBridgeConfig{
		Hub:               hubA,
		LeaseStore:        leaseStore,
		NodeID:            "node-a",
		SelfPeerURL:       srvA.URL,
		ClusterSecret:     clusterSecret,
		LeaseTTL:          30 * time.Second,
		RenewInterval:     10 * time.Second,
		ReconcileInterval: 50 * time.Millisecond,
	})
	t.Cleanup(func() {
		_ = cbA.Close()
		_ = hubA.Close()
	})

	// Replica B has NO local WS peer; it mounts remote proxy scope via WireClusterBridge.
	cB := extruntime.NewContainer()
	regB := registry.New()
	hubB := extwire.NewHub(extwire.HubOptions{})
	var mountedB, unmountedB atomic.Int32
	hubB.BindRuntime(extwire.BindOptions{
		Container: cB,
		Registry:  regB,
		OnMount: func(slug string, scope *extruntime.Scope, params *extwire.RegisterParams) {
			mountedB.Add(1)
			MountWireChannelDriver(hubB, slug, scope, params)
		},
		OnUnmount: func(slug string) {
			if slug == "channel-slack" {
				unmountedB.Add(1)
			}
		},
	})
	srvB := httptest.NewServer(http.NotFoundHandler())
	t.Cleanup(srvB.Close)
	cbB := extwire.AttachClusterBridge(context.Background(), extwire.WireClusterBridgeConfig{
		Hub:               hubB,
		LeaseStore:        leaseStore,
		NodeID:            "node-b",
		SelfPeerURL:       srvB.URL,
		ClusterSecret:     clusterSecret,
		LeaseTTL:          30 * time.Second,
		RenewInterval:     10 * time.Second,
		ReconcileInterval: 50 * time.Millisecond,
	})
	t.Cleanup(func() {
		_ = cbB.Close()
		_ = hubB.Close()
	})

	var gotOutbound atomic.Int32
	wsURL := "ws" + strings.TrimPrefix(srvA.URL, "http") + "/api/v1/ext/wire/ws?slug=channel-slack"
	peer, err := extwire.DialWS(context.Background(), wsURL, "tok-slack", extwire.PeerOptions{
		Handler: func(_ context.Context, method string, _ json.RawMessage, _ []extwire.AttachmentRef) (json.RawMessage, []extwire.AttachmentRef, error) {
			if method == extwire.MethodChannelOutbound {
				gotOutbound.Add(1)
				out, _ := json.Marshal(bridge.ChannelOutboundResult{OK: true, ExternalMessageID: "slack_ts_99"})
				return out, nil, nil
			}
			return nil, nil, &extwire.RPCError{Code: extwire.CodeMethodNotFound, Message: "unexpected"}
		},
	})
	if err != nil {
		t.Fatalf("DialWS failed: %v", err)
	}
	regPayload, _ := json.Marshal(extwire.RegisterParams{
		PluginSlug:   "channel-slack",
		Version:      "0.1.0",
		Transport:    string(extsdk.TransportReverseWS),
		Capabilities: []string{extwire.MethodChannelOutbound},
		Manifest: &extsdk.ManifestV2{
			SchemaVersion: extsdk.SchemaVersionV2,
			ID:            "fdbase.channel-slack",
			Slug:          "channel-slack",
			Name:          map[string]string{"en": "Slack Channel"},
			Version:       "0.1.0",
			License:       "Apache-2.0",
			Provides:      []string{"cap.channel.driver/v1"},
			Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierSidecar, Transport: extsdk.TransportReverseWS},
		},
	})
	if _, _, err := peer.Call(context.Background(), extwire.MethodPluginRegister, regPayload); err != nil {
		t.Fatalf("plugin.register failed: %v", err)
	}

	// Reconcile on Replica B twice to confirm idempotency (no duplicate mount).
	if err := cbB.Reconcile(context.Background()); err != nil {
		t.Fatalf("cbB.Reconcile #1: %v", err)
	}
	if err := cbB.Reconcile(context.Background()); err != nil {
		t.Fatalf("cbB.Reconcile #2: %v", err)
	}
	if mountedB.Load() != 1 {
		t.Fatalf("expected OnMount on Replica B exactly once, got %d", mountedB.Load())
	}

	driversB := extruntime.Lookup(cB, extruntime.CapChannelDriver)
	if len(driversB) != 1 || driversB[0].DriverName() != "channel-slack" {
		t.Fatalf("expected 1 remote CapChannelDriver on Replica B, got %d", len(driversB))
	}

	// Calling SendCard on Replica B tunnels channel.outbound through WireClusterBridge to Replica A -> sidecar!
	msgID, err := driversB[0].SendCard(context.Background(), "C_GENERAL", &extsdk.AbstractCardIR{
		CardID:       "card-ha-1",
		Title:        "Cross-Replica Card",
		FallbackText: "Cross-Replica Card",
	})
	if err != nil {
		t.Fatalf("cross-replica SendCard failed: %v", err)
	}
	if msgID != "slack_ts_99" || gotOutbound.Load() != 1 {
		t.Fatalf("expected msgID=slack_ts_99 and gotOutbound=1, got msgID=%q count=%d", msgID, gotOutbound.Load())
	}

	// Disconnect peer on Replica A -> lease removed -> Replica B Reconcile triggers OnUnmount and removes CapChannelDriver.
	_ = peer.Close()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if _, ok := hubA.GetPeer("channel-slack"); !ok {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if err := cbB.Reconcile(context.Background()); err != nil {
		t.Fatalf("cbB.Reconcile after disconnect: %v", err)
	}
	if unmountedB.Load() != 1 {
		t.Fatalf("expected OnUnmount on Replica B once, got %d", unmountedB.Load())
	}
	if rem := extruntime.Lookup(cB, extruntime.CapChannelDriver); len(rem) != 0 {
		t.Fatalf("expected 0 CapChannelDriver on Replica B after unmount, got %d", len(rem))
	}
}
