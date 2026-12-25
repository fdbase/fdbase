package workflows

import (
	"context"
	"encoding/json"
	"fmt"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/internal/storage"
	"github.com/fdbase/fdbase/server/internal/testkernel"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

type spyNotifyExecutor struct {
	ActionExecutorFuncs
	onNotify func(ctx context.Context, sc StepContext, cfg json.RawMessage) (json.RawMessage, error)
}

func (e *spyNotifyExecutor) Notify(ctx context.Context, sc StepContext, cfg json.RawMessage) (json.RawMessage, error) {
	if e.onNotify != nil {
		return e.onNotify(ctx, sc, cfg)
	}
	return json.RawMessage(`{"notified":true}`), nil
}

func TestHandleDomainEvent_ConsumesAllNineKBAndVFSMoveEvents(t *testing.T) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)
	if err := Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("workflows.Migrate: %v", err)
	}
	sp, err := tk.Store.CreateSpace(ctx, storage.CreateSpaceInput{
		OrgID:   tk.Org.ID,
		OwnerID: tk.Owner.User.ID,
		Slug:    "wf-kb-evts-" + uuid.NewString()[:6],
		Name:    "WF KB Events Space",
		Kind:    "department",
	})
	if err != nil {
		t.Fatalf("create space: %v", err)
	}

	var notifyCount atomic.Int32
	exec := &spyNotifyExecutor{
		onNotify: func(_ context.Context, _ StepContext, _ json.RawMessage) (json.RawMessage, error) {
			notifyCount.Add(1)
			return json.RawMessage(`{"sent":true}`), nil
		},
	}
	svc := NewService(tk.Pool, exec, nil)

	events := []string{
		"vfs.entry.moved",
		extsdk.EventKBDocDraftCreated,
		extsdk.EventKBDocReviewRequested,
		extsdk.EventKBDocPublished,
		extsdk.EventKBDocDeprecated,
		extsdk.EventKBDocACLChanged,
		extsdk.EventKBDocReviewDue,
		extsdk.EventKBDocReviewOverdue,
		extsdk.EventKBGapDetected,
	}

	enabled := true
	for _, evtType := range events {
		_, err := svc.CreateWorkflow(ctx, CreateWorkflowInput{
			OrgID:         tk.Org.ID,
			SpaceID:       sp.ID,
			Name:          "On " + evtType,
			TriggerType:   TriggerEvent,
			TriggerConfig: json.RawMessage(fmt.Sprintf(`{"event_type":%q}`, evtType)),
			Enabled:       &enabled,
			Steps: []WorkflowStep{
				{
					Name:   "notify",
					Type:   StepTypeNotify,
					Config: json.RawMessage(`{"channel":"inbox","message":"handled"}`),
				},
			},
		})
		if err != nil {
			t.Fatalf("CreateWorkflow(%s): %v", evtType, err)
		}
	}

	for i, evtType := range events {
		err := svc.HandleDomainEvent(ctx, &extsdk.DomainEvent{
			ID:      fmt.Sprintf("evt-%d-%s", i, uuid.NewString()[:6]),
			Type:    evtType,
			OrgID:   tk.Org.ID,
			SpaceID: sp.ID,
			Data:    json.RawMessage(fmt.Sprintf(`{"event_type":%q,"rel_path":"docs/guide.md"}`, evtType)),
		})
		if err != nil {
			t.Fatalf("HandleDomainEvent(%s): %v", evtType, err)
		}
	}

	if got := notifyCount.Load(); got != int32(len(events)) {
		t.Fatalf("expected all %d KB/VFS-move workflows to execute, got notifyCount=%d", len(events), got)
	}
}

func TestDispatchEventAsync_BoundedSemaphoreConcurrency(t *testing.T) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)
	if err := Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("workflows.Migrate: %v", err)
	}
	sp, err := tk.Store.CreateSpace(ctx, storage.CreateSpaceInput{
		OrgID:   tk.Org.ID,
		OwnerID: tk.Owner.User.ID,
		Slug:    "wf-sem-" + uuid.NewString()[:6],
		Name:    "WF Semaphore Space",
		Kind:    "department",
	})
	if err != nil {
		t.Fatalf("create space: %v", err)
	}

	var inFlight atomic.Int32
	var maxObserved atomic.Int32
	var completed atomic.Int32

	exec := &spyNotifyExecutor{
		onNotify: func(_ context.Context, _ StepContext, _ json.RawMessage) (json.RawMessage, error) {
			cur := inFlight.Add(1)
			for {
				prev := maxObserved.Load()
				if cur <= prev || maxObserved.CompareAndSwap(prev, cur) {
					break
				}
			}
			time.Sleep(25 * time.Millisecond)
			inFlight.Add(-1)
			completed.Add(1)
			return json.RawMessage(`{"ok":true}`), nil
		},
	}

	bus := drivers.NewMemoryEventBus()
	mod := NewModule(tk.Pool, exec, bus)
	mod.maxAsyncWorkers = 3
	mod.eventSem = make(chan struct{}, 3)

	enabled := true
	_, err = mod.Service().CreateWorkflow(ctx, CreateWorkflowInput{
		OrgID:         tk.Org.ID,
		SpaceID:       sp.ID,
		Name:          "On Gap Detected",
		TriggerType:   TriggerEvent,
		TriggerConfig: json.RawMessage(fmt.Sprintf(`{"event_type":%q}`, extsdk.EventKBGapDetected)),
		Enabled:       &enabled,
		Steps: []WorkflowStep{
			{
				Name:   "notify",
				Type:   StepTypeNotify,
				Config: json.RawMessage(`{"channel":"inbox","message":"gap"}`),
			},
		},
	})
	if err != nil {
		t.Fatalf("CreateWorkflow: %v", err)
	}

	if err := mod.Start(ctx); err != nil {
		t.Fatalf("mod.Start: %v", err)
	}

	const burst = 12
	for i := 0; i < burst; i++ {
		if err := bus.Publish(ctx, drivers.Event{
			SpecVersion: drivers.CloudEventsSpecVersion,
			ID:          fmt.Sprintf("burst-%d-%s", i, uuid.NewString()[:6]),
			Type:        extsdk.EventKBGapDetected,
			Source:      "test",
			OrgID:       tk.Org.ID,
			SpaceID:     sp.ID,
			Time:        time.Now().UTC(),
			Data:        json.RawMessage(fmt.Sprintf(`{"query":"q-%d"}`, i)),
		}); err != nil {
			t.Fatalf("Publish %d: %v", i, err)
		}
	}

	stopCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	if err := mod.Stop(stopCtx); err != nil {
		t.Fatalf("mod.Stop: %v", err)
	}

	if got := completed.Load(); got != burst {
		t.Fatalf("expected all %d burst events processed before Stop, got %d", burst, got)
	}
	if peak := maxObserved.Load(); peak > 3 {
		t.Fatalf("bounded semaphore violated: peak concurrent executions = %d, want <= 3", peak)
	}
	if peak := maxObserved.Load(); peak < 2 {
		t.Fatalf("expected real concurrency (>=2) within semaphore limit 3, got peak=%d", peak)
	}
}
