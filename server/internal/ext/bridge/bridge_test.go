package bridge

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/fdbase/fdbase/server/internal/ext/imcard"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func sampleApprovalCard(shortID string) *extsdk.AbstractCardIR {
	return &extsdk.AbstractCardIR{
		CardID:  "apv_" + shortID,
		Title:   "Approve Quote Discount / 审批报价折扣",
		Summary: "Order #PO-2026-019 margin dropped to 11.4% (threshold 15%).",
		Sections: []extsdk.CardSection{
			{
				Heading: "Decision Context",
				Fields: map[string]string{
					"customer": "Acme GmbH",
					"margin":   "11.4%",
					"space":    "sales-ops",
				},
			},
		},
		Actions: []extsdk.CardAction{
			{
				ID:            "approve",
				Label:         "Approve / 批准",
				Style:         "primary",
				CallbackToken: "apv:ok:" + shortID,
			},
			{
				ID:            "reject",
				Label:         "Reject / 驳回",
				Style:         "danger",
				CallbackToken: "apv:no:" + shortID,
			},
		},
		FallbackText: "Approve quote discount? Reply /批准 " + shortID,
		FallbackURL:  "https://box.example.com/approvals/" + shortID,
	}
}

func TestReverseWSHub_EndToEnd_JSONRPC_Outbound_Inbound_AndHealth(t *testing.T) {
	hub := NewReverseWSHub(
		WithHeartbeatInterval(2*time.Second),
		WithRPCTimeout(3*time.Second),
	)
	defer func() { _ = hub.Close() }()

	card := sampleApprovalCard("e2e123456789")
	const expectedToken = "plugin-secret-token"

	hub.SetInboundHandler(func(ctx context.Context, slug string, params ChannelInboundParams) (ChannelInboundResult, error) {
		afterRespond := func() {
			terminal := &extsdk.AbstractCardIR{
				CardID:       card.CardID,
				Title:        "[APPROVED] " + card.Title,
				Summary:      "Approved by " + params.ExternalUserID,
				FallbackText: "Approved",
			}
			_, _ = hub.SendOutbound(context.Background(), slug, ChannelOutboundParams{
				DeliveryID: "term-dlv-1",
				ChannelID:  params.ChannelID,
				Target:     params.ExternalThreadID,
				Text:       "[APPROVED] " + card.Title,
				Card:       terminal,
				ReplyTo:    "tg-msg-100",
			})
		}
		return ChannelInboundResult{
			OK:           true,
			Status:       "decided",
			Message:      "approved",
			AfterRespond: afterRespond,
		}, nil
	})

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		slug := strings.TrimPrefix(r.URL.Path, "/api/v1/ext/channels/")
		slug = strings.TrimSuffix(slug, "/ws")
		_ = hub.AcceptPlugin(w, r, slug, func(_ context.Context, _ string, req *http.Request) error {
			if ExtractPluginToken(req) != expectedToken {
				return errors.New("bad plugin token")
			}
			return nil
		})
	}))
	defer srv.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	// 1. Unauthorized dial must fail.
	if _, err := DialTestPluginClient(ctx, srv.URL+"/api/v1/ext/channels/channel-telegram/ws", nil); err == nil {
		t.Fatal("expected unauthorized plugin connection to fail")
	}

	// 2. Authorized external plugin connects with X-FDBase-Plugin-Token.
	headers := http.Header{HeaderPluginToken: []string{expectedToken}}
	client, err := DialTestPluginClient(ctx, srv.URL+"/api/v1/ext/channels/channel-telegram/ws", headers)
	if err != nil {
		t.Fatalf("DialTestPluginClient failed: %v", err)
	}
	defer func() { _ = client.Close() }()

	// 3. Plugin calls channel.register and receives JSON-RPC 2.0 result.
	regResp, err := client.CallRPC(ctx, "reg-1", MethodChannelRegister, ChannelRegisterParams{
		Slug:         "channel-telegram",
		Version:      "0.3.0",
		Capabilities: []string{"reverse_ws", "jsonrpc_2_0", "inline_buttons", "buttons", "update"},
		Adapters:     []string{"telegram"},
	})
	if err != nil {
		t.Fatalf("channel.register failed: %v", err)
	}
	if regResp.Error != nil {
		t.Fatalf("channel.register returned RPC error: %v", regResp.Error)
	}
	var regResult ChannelRegisterResult
	if err := json.Unmarshal(regResp.Result, &regResult); err != nil || !regResult.OK || regResult.Slug != "channel-telegram" {
		t.Fatalf("unexpected channel.register result: %+v err=%v", regResult, err)
	}

	// Verify ConnectedSlugs & derived CardCapability.
	slugs := hub.ConnectedSlugs()
	if len(slugs) != 1 || slugs[0] != "channel-telegram" {
		t.Fatalf("expected connected slugs [channel-telegram], got %v", slugs)
	}
	cap, ok := hub.PluginCapability("channel-telegram")
	if !ok || cap.ResolveTier() != imcard.TierInlineButtons || !cap.SupportsUpdate {
		t.Fatalf("expected TierInlineButtons+SupportsUpdate capability, got ok=%v cap=%+v", ok, cap)
	}

	// 4. Control plane sends channel.outbound and waits for plugin JSON-RPC response.
	outErrCh := make(chan error, 1)
	var outRes ChannelOutboundResult
	go func() {
		var err error
		outRes, err = hub.SendOutbound(ctx, "channel-telegram", ChannelOutboundParams{
			DeliveryID: "dlv-card-1",
			ChannelID:  "ch-tg-1",
			Target:     "tg-chat-42",
			Text:       card.Title,
			Card:       card,
		})
		outErrCh <- err
	}()

	reqFrame, err := client.ReadRPC(ctx)
	if err != nil {
		t.Fatalf("read channel.outbound failed: %v", err)
	}
	if reqFrame.JSONRPC != JSONRPCVersion || reqFrame.Method != MethodChannelOutbound {
		t.Fatalf("expected channel.outbound JSON-RPC 2.0 request, got %+v", reqFrame)
	}
	if err := client.RespondResult(ctx, reqFrame.ID, ChannelOutboundResult{
		OK:                true,
		ExternalMessageID: "tg-msg-100",
	}); err != nil {
		t.Fatalf("respond channel.outbound failed: %v", err)
	}
	if err := <-outErrCh; err != nil {
		t.Fatalf("SendOutbound failed: %v", err)
	}
	if !outRes.OK || outRes.ExternalMessageID != "tg-msg-100" {
		t.Fatalf("unexpected outbound result: %+v", outRes)
	}

	// 5. Plugin sends channel.inbound -> receives fast JSON-RPC result + follow-up terminal channel.outbound.
	actionStart := time.Now()
	rawEvt, _ := json.Marshal(map[string]any{
		"event_type":     "card_action",
		"callback_token": card.Actions[0].CallbackToken,
		"card_id":        card.CardID,
		"action_id":      "approve",
	})
	if err := client.SendRequest(ctx, "in-1", MethodChannelInbound, ChannelInboundParams{
		ChannelID:        "ch-tg-1",
		ExternalThreadID: "tg-chat-42",
		ExternalUserID:   "@boss_alice",
		SenderName:       "Boss Alice",
		Text:             "approve",
		RawEvent:         rawEvt,
	}); err != nil {
		t.Fatalf("send channel.inbound failed: %v", err)
	}

	inResp, err := client.ReadRPC(ctx)
	if err != nil {
		t.Fatalf("read channel.inbound response failed: %v", err)
	}
	if elapsed := time.Since(actionStart); elapsed > 500*time.Millisecond {
		t.Fatalf("expected channel.inbound response within 500ms SLA, took %s", elapsed)
	}
	if inResp.Error != nil {
		t.Fatalf("unexpected channel.inbound RPC error: %v", inResp.Error)
	}
	var inRes ChannelInboundResult
	if err := json.Unmarshal(inResp.Result, &inRes); err != nil || !inRes.OK || inRes.Status != "decided" {
		t.Fatalf("unexpected channel.inbound result: %+v err=%v", inRes, err)
	}

	// Follow-up terminal channel.outbound triggered by AfterRespond.
	updReq, err := client.ReadRPC(ctx)
	if err != nil {
		t.Fatalf("read terminal channel.outbound failed: %v", err)
	}
	if updReq.Method != MethodChannelOutbound {
		t.Fatalf("expected channel.outbound for terminal card, got %+v", updReq)
	}
	var updParams ChannelOutboundParams
	if err := json.Unmarshal(updReq.Params, &updParams); err != nil {
		t.Fatalf("unmarshal terminal channel.outbound params: %v", err)
	}
	if updParams.Card == nil || !strings.HasPrefix(updParams.Card.Title, "[APPROVED]") || len(updParams.Card.Actions) != 0 {
		t.Fatalf("expected terminal approved card without actions, got %+v", updParams.Card)
	}
	_ = client.RespondResult(ctx, updReq.ID, ChannelOutboundResult{OK: true, ExternalMessageID: "tg-msg-101"})
}
