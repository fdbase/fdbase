package bridge

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/fdbase/fdbase/server/internal/ext/imcard"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestExtractPluginToken(t *testing.T) {
	// 1. X-FDBase-Plugin-Token takes precedence.
	req := httptest.NewRequest(http.MethodGet, "/api/v1/ext/channels/channel-slack/ws", nil)
	req.Header.Set(HeaderPluginToken, "tok-header-1")
	req.Header.Set("Authorization", "Bearer tok-bearer-2")
	if got := ExtractPluginToken(req); got != "tok-header-1" {
		t.Fatalf("expected tok-header-1, got %q", got)
	}

	// 2. Authorization: Bearer fallback (case-insensitive).
	req2 := httptest.NewRequest(http.MethodGet, "/api/v1/ext/channels/channel-slack/ws", nil)
	req2.Header.Set("Authorization", "bearer tok-bearer-2")
	if got := ExtractPluginToken(req2); got != "tok-bearer-2" {
		t.Fatalf("expected tok-bearer-2, got %q", got)
	}

	// 3. Empty or non-Bearer header returns empty string.
	req3 := httptest.NewRequest(http.MethodGet, "/api/v1/ext/channels/channel-slack/ws", nil)
	req3.Header.Set("Authorization", "Basic abc")
	if got := ExtractPluginToken(req3); got != "" {
		t.Fatalf("expected empty token for Basic auth, got %q", got)
	}
	if got := ExtractPluginToken(nil); got != "" {
		t.Fatalf("expected empty token for nil request, got %q", got)
	}
}

func TestReverseWSHub_All5Methods_AuthModes_Timeout_AndDisconnectCleanup(t *testing.T) {
	var (
		regMu       sync.Mutex
		regEvents   []ConnectedPluginInfo
		discEvents  []string
		inboundSeen []ChannelInboundParams
	)

	hub := NewReverseWSHub(
		WithHeartbeatInterval(200*time.Millisecond),
		WithStaleTimeout(2*time.Second),
		WithRPCTimeout(300*time.Millisecond),
		WithInboundHandler(func(_ context.Context, _ string, params ChannelInboundParams) (ChannelInboundResult, error) {
			regMu.Lock()
			inboundSeen = append(inboundSeen, params)
			regMu.Unlock()
			return ChannelInboundResult{
				OK:             true,
				Status:         "recorded",
				ConversationID: "conv-slack-1",
				MessageSeq:     1,
			}, nil
		}),
		WithOnPluginRegister(func(_ context.Context, info ConnectedPluginInfo) {
			regMu.Lock()
			regEvents = append(regEvents, info)
			regMu.Unlock()
		}),
		WithOnPluginDisconnect(func(slug, reason string) {
			regMu.Lock()
			discEvents = append(discEvents, slug+":"+reason)
			regMu.Unlock()
		}),
	)
	defer func() { _ = hub.Close() }()

	const token = "secret-plugin-token-xyz"
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		slug := strings.TrimPrefix(r.URL.Path, "/api/v1/ext/channels/")
		slug = strings.TrimSuffix(slug, "/ws")
		_ = hub.AcceptPlugin(w, r, slug, func(_ context.Context, _ string, req *http.Request) error {
			if ExtractPluginToken(req) != token {
				return errors.New("invalid token")
			}
			return nil
		})
	}))
	defer srv.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	// Connect with Authorization: Bearer <token>.
	wsURL := "ws://" + strings.TrimPrefix(srv.URL, "http://") + "/api/v1/ext/channels/channel-slack/ws"
	conn, _, err := websocket.Dial(ctx, wsURL, &websocket.DialOptions{
		HTTPHeader: http.Header{"Authorization": []string{"Bearer " + token}},
	})
	if err != nil {
		t.Fatalf("websocket.Dial with Bearer failed: %v", err)
	}
	client := &TestPluginClient{conn: conn}

	// 1. channel.register
	regResp, err := client.CallRPC(ctx, "1", MethodChannelRegister, ChannelRegisterParams{
		Slug:         "channel-slack",
		Version:      "0.3.0",
		Capabilities: []string{"reverse_ws", "jsonrpc_2_0", "native_card", "buttons", "update"},
		Adapters:     []string{"slack"},
	})
	if err != nil || regResp.Error != nil {
		t.Fatalf("channel.register failed: resp=%+v err=%v", regResp, err)
	}
	var regRes ChannelRegisterResult
	if err := json.Unmarshal(regResp.Result, &regRes); err != nil || !regRes.OK || regRes.Slug != "channel-slack" {
		t.Fatalf("unexpected register result: %+v err=%v", regRes, err)
	}

	info, ok := hub.PluginInfo("channel-slack")
	if !ok || info.Version != "0.3.0" || len(info.Adapters) != 1 || info.Adapters[0] != "slack" || info.CardCap.ResolveTier() != imcard.TierNativeCard {
		t.Fatalf("unexpected PluginInfo: ok=%v info=%+v", ok, info)
	}

	// 2. channel.ping
	const pingTS int64 = 1766464800123
	pingResp, err := client.CallRPC(ctx, "2", MethodChannelPing, ChannelPingParams{TS: pingTS})
	if err != nil || pingResp.Error != nil {
		t.Fatalf("channel.ping failed: resp=%+v err=%v", pingResp, err)
	}
	var pongRes ChannelPingResult
	if err := json.Unmarshal(pingResp.Result, &pongRes); err != nil || !pongRes.Pong || pongRes.TS != pingTS {
		t.Fatalf("unexpected ping result: %+v err=%v", pongRes, err)
	}

	// 3. channel.inbound
	inResp, err := client.CallRPC(ctx, "3", MethodChannelInbound, ChannelInboundParams{
		ChannelID:        "ch-slack-01",
		ExternalThreadID: "C01ENG",
		ExternalUserID:   "U12345",
		SenderName:       "Alice",
		Text:             "Hello FDBase!",
		Attachments:      []InboundAttachment{{FileName: "spec.pdf", MimeType: "application/pdf", SizeBytes: 42}},
		RawEvent:         json.RawMessage(`{"event_type":"message","adapter":"slack"}`),
	})
	if err != nil || inResp.Error != nil {
		t.Fatalf("channel.inbound failed: resp=%+v err=%v", inResp, err)
	}
	var inRes ChannelInboundResult
	if err := json.Unmarshal(inResp.Result, &inRes); err != nil || !inRes.OK || inRes.ConversationID != "conv-slack-1" {
		t.Fatalf("unexpected inbound result: %+v err=%v", inRes, err)
	}

	// 4. channel.health (Control Plane -> Plugin)
	healthCh := make(chan struct {
		res ChannelHealthResult
		err error
	}, 1)
	go func() {
		r, e := hub.CheckHealth(ctx, "channel-slack")
		healthCh <- struct {
			res ChannelHealthResult
			err error
		}{r, e}
	}()

	healthReq, err := client.ReadRPC(ctx)
	if err != nil || healthReq.Method != MethodChannelHealth {
		t.Fatalf("expected channel.health request, got %+v err=%v", healthReq, err)
	}
	if err := client.RespondResult(ctx, healthReq.ID, ChannelHealthResult{
		OK:      true,
		Slug:    "channel-slack",
		Version: "0.3.0",
	}); err != nil {
		t.Fatalf("respond channel.health: %v", err)
	}
	hOut := <-healthCh
	if hOut.err != nil || !hOut.res.OK || hOut.res.Slug != "channel-slack" || hOut.res.Version != "0.3.0" {
		t.Fatalf("unexpected CheckHealth outcome: %+v err=%v", hOut.res, hOut.err)
	}

	// 5. channel.outbound timeout when plugin fails to answer within RPCTimeout.
	shortCtx, shortCancel := context.WithTimeout(ctx, 120*time.Millisecond)
	defer shortCancel()
	if _, err := hub.SendOutbound(shortCtx, "channel-slack", ChannelOutboundParams{
		Target: "C01ENG",
		Text:   "timeout test",
		Card: &extsdk.AbstractCardIR{
			CardID:       "card-to",
			Title:        "Timeout Card",
			FallbackText: "Timeout fallback",
		},
	}); !errors.Is(err, ErrPluginRPCTimeout) {
		t.Fatalf("expected ErrPluginRPCTimeout, got %v", err)
	}
	// Drain the timed-out outbound request from client buffer.
	_, _ = client.ReadRPC(ctx)

	// 6. Unknown method returns JSON-RPC -32601.
	unkResp, err := client.CallRPC(ctx, "unk-1", "channel.nonexistent", map[string]any{})
	if err != nil || unkResp.Error == nil || unkResp.Error.Code != rpcCodeMethodNotFound {
		t.Fatalf("expected -32601 method not found, got resp=%+v err=%v", unkResp, err)
	}

	// 7. Pending RPC fails immediately with ErrPluginNotConnected when plugin disconnects!
	pendingErrCh := make(chan error, 1)
	go func() {
		_, err := hub.CheckHealth(ctx, "channel-slack")
		pendingErrCh <- err
	}()
	// Wait until the health request arrives at the client, then abruptly close client without responding.
	_, err = client.ReadRPC(ctx)
	if err != nil {
		t.Fatalf("expected health request before disconnect: %v", err)
	}
	_ = client.Close()

	if err := <-pendingErrCh; !errors.Is(err, ErrPluginNotConnected) {
		t.Fatalf("expected ErrPluginNotConnected for in-flight RPC on disconnect, got %v", err)
	}

	// Wait briefly for hub cleanup and disconnect observer.
	deadline := time.Now().Add(2 * time.Second)
	for hub.IsConnected("channel-slack") && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if hub.IsConnected("channel-slack") {
		t.Fatal("expected channel-slack to be cleaned up after disconnect")
	}
	regMu.Lock()
	gotReg := len(regEvents)
	gotDisc := len(discEvents)
	gotIn := len(inboundSeen)
	regMu.Unlock()
	if gotReg != 1 || gotIn != 1 || gotDisc == 0 {
		t.Fatalf("expected register=1 inbound=1 disconnect>=1, got reg=%d in=%d disc=%d", gotReg, gotIn, gotDisc)
	}
}

func TestReverseWSHub_MultiAdapterRouting_AuthModes_4401_AndSyncRegister(t *testing.T) {
	const token = "multi-adapter-secret-token"

	var (
		regMu       sync.Mutex
		regObserved bool
	)

	hub := NewReverseWSHub(
		WithHeartbeatInterval(500*time.Millisecond),
		WithStaleTimeout(3*time.Second),
		WithRPCTimeout(2*time.Second),
		WithOnPluginRegister(func(_ context.Context, info ConnectedPluginInfo) {
			regMu.Lock()
			if info.Slug == "channel-all" && len(info.Adapters) == 7 {
				regObserved = true
			}
			regMu.Unlock()
		}),
	)
	defer func() { _ = hub.Close() }()

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		slug := strings.TrimPrefix(r.URL.Path, "/api/v1/ext/channels/")
		slug = strings.TrimSuffix(slug, "/ws")
		_ = hub.AcceptPlugin(w, r, slug, func(_ context.Context, _ string, req *http.Request) error {
			if ExtractPluginToken(req) != token {
				return errors.New("invalid token")
			}
			return nil
		})
	}))
	defer srv.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	// 1. Invalid token must be rejected with HTTP 401.
	wsBase := "ws://" + strings.TrimPrefix(srv.URL, "http://") + "/api/v1/ext/channels/"
	if _, resp, err := websocket.Dial(ctx, wsBase+"channel-all/ws", &websocket.DialOptions{
		HTTPHeader: http.Header{HeaderPluginToken: []string{"wrong-token"}},
	}); err == nil || resp == nil || resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected HTTP 401 for wrong token, got resp=%v err=%v", resp, err)
	}

	// 2. Connect channel-all using X-FDBase-Plugin-Token header only.
	conn, _, err := websocket.Dial(ctx, wsBase+"channel-all/ws", &websocket.DialOptions{
		HTTPHeader: http.Header{HeaderPluginToken: []string{token}},
	})
	if err != nil {
		t.Fatalf("dial channel-all with header token failed: %v", err)
	}
	client := &TestPluginClient{conn: conn}
	defer func() { _ = client.Close() }()

	allAdapters := []string{"dingtalk", "discord", "slack", "teams", "telegram", "wechat-clawbot", "whatsapp-cloud"}
	regResp, err := client.CallRPC(ctx, "reg-all", MethodChannelRegister, ChannelRegisterParams{
		Slug:         "channel-all",
		Version:      "0.3.0",
		Capabilities: []string{"reverse_ws", "jsonrpc_2_0", "native_card", "inline_buttons", "plaintext_command", "buttons", "update"},
		Adapters:     allAdapters,
		AdapterCapabilities: map[string][]string{
			"dingtalk":       {"native_card", "buttons", "update"},
			"discord":        {"native_card", "buttons", "update"},
			"slack":          {"native_card", "buttons", "update"},
			"teams":          {"native_card", "buttons", "update"},
			"telegram":       {"inline_buttons", "buttons", "update"},
			"whatsapp-cloud": {"inline_buttons", "buttons"},
			"wechat-clawbot": {"plaintext_command"},
		},
	})
	if err != nil || regResp.Error != nil {
		t.Fatalf("channel.register(channel-all) failed: resp=%+v err=%v", regResp, err)
	}

	// onRegister must already have completed synchronously before channel.register returned!
	regMu.Lock()
	observed := regObserved
	regMu.Unlock()
	if !observed {
		t.Fatalf("expected OnPluginRegister observer to run synchronously before channel.register ack")
	}

	// 3. Multi-adapter resolution: IsConnected & per-adapter 3-tier PluginCapability!
	tierExpect := map[string]imcard.CardTier{
		"channel-dingtalk":       imcard.TierNativeCard,
		"channel-discord":        imcard.TierNativeCard,
		"channel-slack":          imcard.TierNativeCard,
		"channel-teams":          imcard.TierNativeCard,
		"ms_teams":               imcard.TierNativeCard,
		"channel-telegram":       imcard.TierInlineButtons,
		"channel-whatsapp-cloud": imcard.TierInlineButtons,
		"whatsapp_cloud":         imcard.TierInlineButtons,
		"channel-wechat-clawbot": imcard.TierPlaintextCommand,
		"wechat_clawbot":         imcard.TierPlaintextCommand,
	}
	for slug, wantTier := range tierExpect {
		if !hub.IsConnected(slug) {
			t.Fatalf("expected IsConnected(%q)=true via channel-all", slug)
		}
		cap, ok := hub.PluginCapability(slug)
		if !ok || cap.ResolveTier() != wantTier {
			t.Fatalf("PluginCapability(%q) = ok=%v tier=%s, want %s", slug, ok, cap.ResolveTier(), wantTier)
		}
	}

	// 4. SendOutbound to "channel-slack" routes over channel-all and auto-populates ChannelID.
	outDone := make(chan error, 1)
	go func() {
		res, err := hub.SendOutbound(ctx, "channel-slack", ChannelOutboundParams{
			Target: "C01ENG",
			Text:   "routed via channel-all",
		})
		if err != nil {
			outDone <- err
			return
		}
		if !res.OK || res.Adapter != "slack" {
			outDone <- errors.New("unexpected outbound result")
			return
		}
		outDone <- nil
	}()

	reqFrame, err := client.ReadRPC(ctx)
	if err != nil || reqFrame.Method != MethodChannelOutbound {
		t.Fatalf("expected channel.outbound frame, got %+v err=%v", reqFrame, err)
	}
	var gotParams ChannelOutboundParams
	if err := json.Unmarshal(reqFrame.Params, &gotParams); err != nil {
		t.Fatalf("unmarshal outbound params: %v", err)
	}
	if gotParams.ChannelID != "channel-slack" || gotParams.Target != "C01ENG" {
		t.Fatalf("expected auto-populated ChannelID=channel-slack, got %+v", gotParams)
	}
	if err := client.RespondResult(ctx, reqFrame.ID, ChannelOutboundResult{
		OK:                true,
		ExternalMessageID: "slack-msg-1",
		Adapter:           "slack",
	}); err != nil {
		t.Fatalf("respond outbound: %v", err)
	}
	if err := <-outDone; err != nil {
		t.Fatalf("SendOutbound via channel-all failed: %v", err)
	}

	// 5. Disconnecting an alias ("channel-slack") must NOT drop channel-all; disconnecting "channel-all" with 4401 closes with 4401.
	if hub.DisconnectPlugin("channel-slack", 4401, "noop") {
		t.Fatalf("expected DisconnectPlugin(channel-slack) to return false when only channel-all is registered")
	}
	if !hub.IsConnected("channel-all") {
		t.Fatalf("channel-all should still be connected")
	}
	if !hub.DisconnectPlugin("channel-all", 4401, "auth revoked") {
		t.Fatalf("expected DisconnectPlugin(channel-all, 4401) to succeed")
	}
	_, readErr := client.ReadRPC(ctx)
	if gotCode := websocket.CloseStatus(readErr); gotCode != websocket.StatusCode(4401) {
		t.Fatalf("expected close code 4401 on client, got %d (err=%v)", gotCode, readErr)
	}
}
