package workflows

import (
	"context"
	"encoding/json"
	"errors"
	"sync/atomic"
	"testing"
	"time"
)

func TestWorkflows_OutboundBlockedByRestoreFence(t *testing.T) {
	var paused atomic.Bool
	paused.Store(true)

	var notifyHits, webhookHits atomic.Int32
	svc := NewService(nil, ActionExecutorFuncs{
		NotifyFunc: func(context.Context, StepContext, json.RawMessage) (json.RawMessage, error) {
			notifyHits.Add(1)
			return json.RawMessage(`{"delivered":true}`), nil
		},
		HTTPWebhookFunc: func(context.Context, StepContext, json.RawMessage) (json.RawMessage, error) {
			webhookHits.Add(1)
			return json.RawMessage(`{"dispatched":true}`), nil
		},
	}, nil)
	svc.SetOutboundPauseChecker(func(context.Context) (bool, string) {
		if paused.Load() {
			return true, "pause_outbound_on_restore"
		}
		return false, ""
	})

	ctx := context.Background()
	if _, err := svc.ProcessDueSchedules(ctx, time.Now().UTC(), 10); !errors.Is(err, ErrOutboundPaused) {
		t.Fatalf("expected ProcessDueSchedules to fail with ErrOutboundPaused, got %v", err)
	}
	if _, err := svc.FlushDigests(ctx, false); !errors.Is(err, ErrOutboundPaused) {
		t.Fatalf("expected FlushDigests to fail with ErrOutboundPaused, got %v", err)
	}
	if _, err := svc.executeNotifyStep(ctx, StepContext{}, json.RawMessage(`{"channel":"slack","message":"hi"}`)); !errors.Is(err, ErrOutboundPaused) {
		t.Fatalf("expected executeNotifyStep to fail with ErrOutboundPaused, got %v", err)
	}
	if _, err := svc.executeHTTPRequestV2Node(ctx, Workflow{}, WorkflowNode{ID: "n1", Type: NodeTypeHTTPRequest}, StepContext{}, json.RawMessage(`{"url":"https://example.com/hook"}`), false); !errors.Is(err, ErrOutboundPaused) {
		t.Fatalf("expected executeHTTPRequestV2Node to fail with ErrOutboundPaused, got %v", err)
	}
	if notifyHits.Load() != 0 || webhookHits.Load() != 0 {
		t.Fatalf("expected 0 outbound executions while fenced, got notify=%d webhook=%d", notifyHits.Load(), webhookHits.Load())
	}

	// Clearing fence resumes execution.
	paused.Store(false)
	if _, err := svc.executeNotifyStep(ctx, StepContext{}, json.RawMessage(`{"channel":"slack","message":"hi"}`)); err != nil {
		t.Fatalf("expected executeNotifyStep to succeed after fence cleared, got %v", err)
	}
	if _, err := svc.executeHTTPRequestV2Node(ctx, Workflow{}, WorkflowNode{ID: "n1", Type: NodeTypeHTTPRequest}, StepContext{}, json.RawMessage(`{"url":"https://example.com/hook"}`), false); err != nil {
		t.Fatalf("expected executeHTTPRequestV2Node to succeed after fence cleared, got %v", err)
	}
	if notifyHits.Load() != 1 || webhookHits.Load() != 1 {
		t.Fatalf("expected 1 notify and 1 webhook after fence cleared, got notify=%d webhook=%d", notifyHits.Load(), webhookHits.Load())
	}
}
