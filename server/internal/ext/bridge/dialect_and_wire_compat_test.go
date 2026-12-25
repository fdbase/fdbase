package bridge

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/fdbase/fdbase/server/internal/ext/imcard"
	extwire "github.com/fdbase/fdbase/server/internal/ext/wire"
)

func TestReverseWSHub_WireV2CompatAndDynamicAdapterCaps(t *testing.T) {
	hub := NewReverseWSHub(WithRPCTimeout(2 * time.Second))
	defer func() { _ = hub.Close() }()

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		slug := strings.TrimSuffix(strings.TrimPrefix(r.URL.Path, "/api/v1/ext/channels/"), "/ws")
		_ = hub.AcceptPlugin(w, r, slug, nil)
	}))
	defer srv.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	client, err := DialTestPluginClient(ctx, srv.URL+"/api/v1/ext/channels/channel-custom-hub/ws", nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer func() { _ = client.Close() }()

	// Register using canonical wire v2 `plugin.register` with dynamic per-adapter capabilities.
	regResp, err := client.CallRPC(ctx, "reg-v2", extwire.MethodPluginRegister, ChannelRegisterParams{
		PluginSlug:   "channel-custom-hub",
		Version:      "2.0.0",
		Capabilities: []string{"native_card", "inline_buttons"},
		Adapters:     []string{"matrix", "sms-gateway"},
		AdapterCapabilities: map[string][]string{
			"matrix":      {"native_card", "update"},
			"sms-gateway": {"plaintext_command"},
		},
	})
	if err != nil || regResp.Error != nil {
		t.Fatalf("plugin.register on ReverseWSHub failed: resp=%+v err=%v", regResp, err)
	}
	var regRes ChannelRegisterResult
	if err := json.Unmarshal(regResp.Result, &regRes); err != nil || !regRes.OK || !regRes.Accepted || regRes.ProtocolVersion != extwire.WireProtocolVersion {
		t.Fatalf("unexpected wire v2 register ack: %+v err=%v", regRes, err)
	}

	t.Cleanup(func() {
		imcard.UnregisterAdapterCardCapability("matrix")
		imcard.UnregisterAdapterCardCapability("sms-gateway")
	})

	// Dynamic per-adapter capability resolution without any hardcoded list.
	if cap, ok := hub.PluginCapability("channel-matrix"); !ok || cap.ResolveTier() != imcard.TierNativeCard {
		t.Fatalf("expected dynamic matrix TierNativeCard, got ok=%v cap=%+v", ok, cap)
	}
	if cap, ok := hub.PluginCapability("channel-sms-gateway"); !ok || cap.ResolveTier() != imcard.TierPlaintextCommand {
		t.Fatalf("expected dynamic sms-gateway TierPlaintextCommand, got ok=%v cap=%+v", ok, cap)
	}

	// Wire v2 `plugin.health` heartbeat also acknowledged cleanly.
	hbResp, err := client.CallRPC(ctx, "hb-1", extwire.MethodPluginHealth, extwire.HealthReportParams{
		PluginSlug: "channel-custom-hub",
		State:      "ready",
	})
	if err != nil || hbResp.Error != nil {
		t.Fatalf("plugin.health failed: resp=%+v err=%v", hbResp, err)
	}
	var ack extwire.HealthAckResult
	if err := json.Unmarshal(hbResp.Result, &ack); err != nil || !ack.OK {
		t.Fatalf("unexpected health ack: %+v err=%v", ack, err)
	}
}
