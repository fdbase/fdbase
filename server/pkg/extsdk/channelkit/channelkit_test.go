package channelkit

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
	"github.com/fdbase/fdbase/server/pkg/extsdk/wireclient"
)

type fakeChannelAdapter struct {
	sent   []SendCardParams
	edited []UpdateCardParams
}

func (f *fakeChannelAdapter) DriverName() string { return "slack" }

func (f *fakeChannelAdapter) SendCard(_ context.Context, p SendCardParams) (string, error) {
	f.sent = append(f.sent, p)
	return "msg-123", nil
}

func (f *fakeChannelAdapter) UpdateCard(_ context.Context, p UpdateCardParams) error {
	f.edited = append(f.edited, p)
	return nil
}

func (f *fakeChannelAdapter) HandleWebhook(_ context.Context, req wireclient.HTTPInvokeParams) (wireclient.HTTPInvokeResult, error) {
	return wireclient.JSONResponse(http.StatusOK, map[string]string{"path": req.Path}), nil
}

func TestChannelRuntime_SendUpdateWebhookAndTokenLimit(t *testing.T) {
	adapter := &fakeChannelAdapter{}
	rt, err := NewRuntime(Config{
		Wire:          wireclient.Config{Version: "0.12.0"},
		EgressDomains: []string{"slack.com", "*.slack.com"},
	}, adapter)
	if err != nil {
		t.Fatalf("NewRuntime failed: %v", err)
	}
	if rt.HTTPClient() == nil {
		t.Fatal("expected SSRF-hardened HTTPClient")
	}

	// 1. Valid card dispatch succeeds.
	validCard := &extsdk.AbstractCardIR{
		CardID:       "c1",
		Title:        "Approval",
		Summary:      "Approve PO-42?",
		FallbackText: "Approve PO-42?",
		Actions: []extsdk.CardAction{
			{ID: "approve", Label: "Approve", CallbackToken: "tok_ok_12345"},
		},
	}
	rawSend, _ := json.Marshal(SendCardParams{ThreadKey: "C001", Card: validCard})
	res, rpcErr := rt.Client().Dispatch(context.Background(), MethodChannelSendCard, rawSend)
	if rpcErr != nil || !strings.Contains(string(res), "msg-123") {
		t.Fatalf("channel.send_card failed: res=%s err=%v", res, rpcErr)
	}

	// 2. Callback token > 32B MUST be rejected before adapter runs!
	badCard := &extsdk.AbstractCardIR{
		CardID:       "c2",
		Title:        "Bad",
		FallbackText: "Bad",
		Actions: []extsdk.CardAction{
			{ID: "oops", Label: "Oops", CallbackToken: strings.Repeat("x", 33)},
		},
	}
	rawBad, _ := json.Marshal(SendCardParams{ThreadKey: "C001", Card: badCard})
	if _, rpcErr := rt.Client().Dispatch(context.Background(), MethodChannelSendCard, rawBad); rpcErr == nil {
		t.Fatal("expected >32B callback token to be rejected")
	}

	// 3. Update card succeeds.
	rawUpd, _ := json.Marshal(UpdateCardParams{ThreadKey: "C001", ExternalMessageID: "msg-123", Card: validCard})
	if _, rpcErr := rt.Client().Dispatch(context.Background(), MethodChannelUpdateCard, rawUpd); rpcErr != nil {
		t.Fatalf("channel.update_card failed: %v", rpcErr)
	}

	// 4. Webhook via http.invoke works.
	whRaw, _ := json.Marshal(wireclient.HTTPInvokeParams{Method: http.MethodPost, Path: "/events"})
	if out, rpcErr := rt.Client().Dispatch(context.Background(), wireclient.MethodHTTPInvoke, whRaw); rpcErr != nil || !strings.Contains(string(out), "/events") {
		t.Fatalf("webhook dispatch failed: out=%s err=%v", out, rpcErr)
	}

	// 5. EmitInbound rejects >32B callback token before hitting network.
	if err := rt.EmitInbound(context.Background(), InboundEventParams{
		ThreadKey:     "C001",
		SenderID:      "U1",
		CallbackToken: strings.Repeat("a", 33),
	}); err == nil {
		t.Fatal("expected >32B inbound callback_token to fail")
	}
}
