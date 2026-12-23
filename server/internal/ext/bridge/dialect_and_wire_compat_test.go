package bridge

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	extwire "github.com/realchendahuang/fdbase/server/internal/ext/wire"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

func TestCardDialectRegistry_PluggableAndFallback(t *testing.T) {
	card := sampleApprovalCard("dial123456")
	const customDialect CardDialect = "custom-im"

	// Unregistered dialect cleanly falls back to universal AbstractCardIR generic schema.
	fallback, err := RenderCard(card, CardCapability{
		Tier:               TierNativeCard,
		Dialect:            customDialect,
		SupportsNativeCard: true,
	})
	if err != nil {
		t.Fatalf("fallback RenderCard failed: %v", err)
	}
	var genericObj map[string]any
	if err := json.Unmarshal(fallback.NativePayload, &genericObj); err != nil {
		t.Fatalf("unmarshal fallback payload: %v", err)
	}
	if genericObj["schema"] != "fdbase.card/v1" {
		t.Fatalf("expected universal fallback schema fdbase.card/v1, got %v", genericObj["schema"])
	}

	// Register custom dialect dynamically -> RenderCard dispatches to it.
	RegisterCardDialect(customDialect, func(c *extsdk.AbstractCardIR, pwaURL string) (json.RawMessage, error) {
		return json.Marshal(map[string]any{
			"dialect": "custom-im",
			"card_id": c.CardID,
			"pwa":     pwaURL,
		})
	})
	t.Cleanup(func() { UnregisterCardDialect(customDialect) })

	customRes, err := RenderCard(card, CardCapability{
		Tier:               TierNativeCard,
		Dialect:            customDialect,
		SupportsNativeCard: true,
	})
	if err != nil {
		t.Fatalf("custom RenderCard failed: %v", err)
	}
	var customObj map[string]any
	if err := json.Unmarshal(customRes.NativePayload, &customObj); err != nil {
		t.Fatalf("unmarshal custom payload: %v", err)
	}
	if customObj["dialect"] != "custom-im" || customObj["card_id"] != card.CardID {
		t.Fatalf("unexpected custom dialect payload: %+v", customObj)
	}

	// Unregister -> cleanly falls back again.
	UnregisterCardDialect(customDialect)
	afterUnreg, err := RenderCard(card, CardCapability{
		Tier:               TierNativeCard,
		Dialect:            customDialect,
		SupportsNativeCard: true,
	})
	if err != nil {
		t.Fatalf("post-unregister RenderCard failed: %v", err)
	}
	var genericObj2 map[string]any
	_ = json.Unmarshal(afterUnreg.NativePayload, &genericObj2)
	if genericObj2["schema"] != "fdbase.card/v1" {
		t.Fatalf("expected fallback after UnregisterCardDialect, got %v", genericObj2["schema"])
	}
}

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
		UnregisterAdapterCardCapability("matrix")
		UnregisterAdapterCardCapability("sms-gateway")
	})

	// Dynamic per-adapter capability resolution without any hardcoded list.
	if cap, ok := hub.PluginCapability("channel-matrix"); !ok || cap.ResolveTier() != TierNativeCard {
		t.Fatalf("expected dynamic matrix TierNativeCard, got ok=%v cap=%+v", ok, cap)
	}
	if cap, ok := hub.PluginCapability("channel-sms-gateway"); !ok || cap.ResolveTier() != TierPlaintextCommand {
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
