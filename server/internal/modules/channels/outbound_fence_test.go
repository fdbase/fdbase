package channels

import (
	"context"
	"errors"
	"sync/atomic"
	"testing"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestChannels_OutboundBlockedByRestoreFence(t *testing.T) {
	var paused atomic.Bool
	paused.Store(true)

	svc := NewService(ServiceConfig{
		OutboundPauseChecker: func(context.Context) (bool, string) {
			if paused.Load() {
				return true, "pause_outbound_on_restore"
			}
			return false, ""
		},
	})

	card := &extsdk.AbstractCardIR{
		CardID:       "apv_test1",
		Title:        "Approval Required",
		Summary:      "Approve production deploy",
		FallbackText: "Approve production deploy",
	}

	if _, err := svc.BroadcastApprovalCard(context.Background(), card); !errors.Is(err, ErrOutboundPaused) {
		t.Fatalf("expected BroadcastApprovalCard to fail with ErrOutboundPaused, got %v", err)
	}
	if _, err := svc.SendCardToChannel(context.Background(), "", "slack", "C123", card); !errors.Is(err, ErrOutboundPaused) {
		t.Fatalf("expected SendCardToChannel to fail with ErrOutboundPaused, got %v", err)
	}

	// Clearing the fence resumes normal execution (no connected plugins -> nil error for broadcast).
	paused.Store(false)
	if _, err := svc.BroadcastApprovalCard(context.Background(), card); err != nil {
		t.Fatalf("expected BroadcastApprovalCard to proceed after fence cleared, got %v", err)
	}
	if _, err := svc.SendCardToChannel(context.Background(), "", "slack", "C123", card); errors.Is(err, ErrOutboundPaused) {
		t.Fatalf("expected SendCardToChannel not to be fenced after clearing, got %v", err)
	}
}
