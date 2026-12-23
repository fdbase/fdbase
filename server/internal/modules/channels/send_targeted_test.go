package channels

import (
	"context"
	"sync"
	"testing"

	"github.com/realchendahuang/fdbase/server/internal/ext/bridge"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

type stubTargetedBuiltinDriver struct {
	mu          sync.Mutex
	sentThread  string
	sentCard    *extsdk.AbstractCardIR
	returnedID  string
	returnedErr error
}

func (d *stubTargetedBuiltinDriver) DriverName() string { return "feishu_larkws" }
func (d *stubTargetedBuiltinDriver) Capability() bridge.CardCapability {
	return bridge.CardCapability{
		Tier:             bridge.TierNativeCard,
		Dialect:          bridge.DialectFeishu,
		MaxCallbackBytes: extsdk.MaxCallbackTokenBytes,
	}
}
func (d *stubTargetedBuiltinDriver) Start(context.Context, func(context.Context, DriverEvent)) error {
	return nil
}
func (d *stubTargetedBuiltinDriver) Stop(context.Context) error { return nil }
func (d *stubTargetedBuiltinDriver) SendCard(_ context.Context, threadKey string, card *extsdk.AbstractCardIR) (string, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.sentThread = threadKey
	d.sentCard = card
	if d.returnedErr != nil {
		return "", d.returnedErr
	}
	return d.returnedID, nil
}
func (d *stubTargetedBuiltinDriver) UpdateCard(context.Context, string, string, *extsdk.AbstractCardIR) error {
	return nil
}
func (d *stubTargetedBuiltinDriver) Health() DriverHealth {
	return DriverHealth{Driver: "feishu_larkws", State: "running", IsLeader: true}
}

func TestSendCardToChannel_BuiltinAndUnknown(t *testing.T) {
	svc := NewService(ServiceConfig{})
	drv := &stubTargetedBuiltinDriver{returnedID: "om_msg_123"}
	svc.RegisterBuiltin("feishu-ops", drv, "oc_default_group")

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
	if !res.OK || res.Transport != TransportBuiltin || res.ExternalMsgID != "om_msg_123" {
		t.Fatalf("unexpected BroadcastResult: %+v", res)
	}
	if drv.sentThread != "oc_custom_chat" || drv.sentCard == nil || drv.sentCard.Title != "Daily AI Inspection" {
		t.Fatalf("driver did not receive expected thread/card: thread=%q card=%+v", drv.sentThread, drv.sentCard)
	}

	// Empty thread_key falls back to registered defaultTarget.
	res2, err := svc.SendCardToChannel(context.Background(), "", "feishu-ops", "", card)
	if err != nil || !res2.OK {
		t.Fatalf("expected fallback defaultTarget send to succeed, got res=%+v err=%v", res2, err)
	}
	if drv.sentThread != "oc_default_group" {
		t.Fatalf("expected default thread oc_default_group, got %q", drv.sentThread)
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
