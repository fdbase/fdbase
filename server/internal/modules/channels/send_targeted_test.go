package channels

import (
	"context"
	"testing"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestSendCardToChannel_ReverseWSAndUnknown(t *testing.T) {
	svc := NewService(ServiceConfig{})
	t.Cleanup(func() { _ = svc.Hub().Close() })
	plug := startMockReverseWSPlugin(t, svc, "feishu-ops", "oc_default_group", nil, "")

	card := &extsdk.AbstractCardIR{
		CardID:       "card-daily-1",
		Title:        "Daily AI Inspection",
		Summary:      "All services healthy.",
		FallbackText: "Daily AI Inspection: All services healthy.",
	}

	// Explicit thread_key overrides default target.
	res, err := svc.SendCardToChannel(context.Background(), "", "feishu-ops", "oc_custom_chat", card)
	if err != nil {
		t.Fatalf("SendCardToChannel returned unexpected error: %v", err)
	}
	if !res.OK || res.Transport != TransportReverseWS || res.ExternalMsgID == "" {
		t.Fatalf("unexpected BroadcastResult: %+v", res)
	}
	sent := plug.snapshot()
	if len(sent) != 1 || sent[0].Target != "oc_custom_chat" || sent[0].Card == nil || sent[0].Card.Title != "Daily AI Inspection" {
		t.Fatalf("plugin did not receive expected thread/card: %+v", sent)
	}

	// Empty thread_key falls back to registered defaultTarget.
	res2, err := svc.SendCardToChannel(context.Background(), "", "feishu-ops", "", card)
	if err != nil || !res2.OK {
		t.Fatalf("expected fallback defaultTarget send to succeed, got res=%+v err=%v", res2, err)
	}
	sent2 := plug.snapshot()
	if len(sent2) != 2 || sent2[1].Target != "oc_default_group" {
		t.Fatalf("expected default thread oc_default_group, got %+v", sent2)
	}

	// Missing channel slug returns validation error.
	if _, err := svc.SendCardToChannel(context.Background(), "", "", "", card); err == nil {
		t.Fatalf("expected error on empty channelSlug")
	}

	// Unknown channel slug without DB returns OK=false cleanly.
	unknownRes, err := svc.SendCardToChannel(context.Background(), "", "nonexistent-channel", "", card)
	if err != nil {
		t.Fatalf("expected graceful non-OK result for unknown channel, got err: %v", err)
	}
	if unknownRes.OK || unknownRes.Error == "" {
		t.Fatalf("expected OK=false with error for unknown channel, got %+v", unknownRes)
	}
}
