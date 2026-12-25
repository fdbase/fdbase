package agent_test

import (
	"context"
	"encoding/json"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/internal/platform/memory"
	"github.com/fdbase/fdbase/server/internal/runtime/agent"
	"github.com/fdbase/fdbase/server/internal/testkernel"
)

func TestHeadlessService_PG17_RunLifecycleCancelSyncAndKillSwitch(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()

	// Confirm core TestKernel DB has agent_runs WITHOUT requiring mod-conversations migration.
	var convsExists bool
	if err := tk.Pool.QueryRow(ctx, `SELECT to_regclass('public.conversations') IS NOT NULL`).Scan(&convsExists); err != nil {
		t.Fatalf("probe conversations table: %v", err)
	}
	if convsExists {
		t.Fatalf("expected core testkernel DB not to have conversations table")
	}

	sp, err := tk.Store.GetSpaceBySlug(ctx, tk.Org.ID, "org-all")
	if err != nil {
		t.Fatalf("GetSpaceBySlug(org-all): %v", err)
	}

	store := agent.NewPGStore(tk.Pool)
	bus := drivers.NewMemoryEventBus()
	t.Cleanup(func() { _ = bus.Close() })

	var finishedMu sync.Mutex
	var finishedCount int
	_, _ = bus.Subscribe("agent.run.finished", func(_ context.Context, _ drivers.Event) {
		finishedMu.Lock()
		finishedCount++
		finishedMu.Unlock()
	})

	blockCh := make(chan struct{})
	svc := agent.NewService(
		store,
		memory.NewAdmission(memory.Config{}),
		agent.RunnerFunc(func(rCtx context.Context, req agent.RunRequest, emit func(agent.RunEvent)) (agent.RunResult, error) {
			if req.UserMessage.ContentMD == "block" {
				select {
				case <-blockCh:
					return agent.RunResult{ContentMD: "unblocked"}, nil
				case <-rCtx.Done():
					return agent.RunResult{}, rCtx.Err()
				}
			}
			reply := "headless-reply:" + req.UserMessage.ContentMD
			if emit != nil {
				emit(agent.RunEvent{Type: agent.RunEventTextDelta, Delta: reply})
			}
			return agent.RunResult{
				ContentMD:       reply,
				ContextManifest: json.RawMessage(`{"engine":"gateway","tools_count":2}`),
			}, nil
		}),
		agent.WithOwnerNode("test-node-1"),
		agent.WithEventBus(bus),
	)

	// 1. Synchronous headless run (Wait=true, ConversationID empty -> SQL NULL).
	res, err := svc.CreateRun(ctx, agent.StartRunInput{
		OrgID:     tk.Org.ID,
		SpaceID:   sp.ID,
		SpaceSlug: sp.Slug,
		Prompt:    "summarize Q4",
		Wait:      true,
		Timeout:   10 * time.Second,
		Actor:     agent.Actor{UserID: tk.Owner.User.ID, OrgID: tk.Org.ID},
	})
	if err != nil {
		t.Fatalf("CreateRun sync failed: %v", err)
	}
	if res.TimedOut || res.Run.Status != agent.RunStatusCompleted {
		t.Fatalf("expected completed non-timed-out run, got status=%q timedOut=%v", res.Run.Status, res.TimedOut)
	}
	if res.Run.ConversationID != "" {
		t.Fatalf("expected empty conversation_id for headless run, got %q", res.Run.ConversationID)
	}
	if res.Output != "headless-reply:summarize Q4" {
		t.Fatalf("unexpected output: %q", res.Output)
	}

	got, err := svc.GetRun(ctx, res.Run.ID)
	if err != nil {
		t.Fatalf("GetRun: %v", err)
	}
	if got.Status != agent.RunStatusCompleted || agent.ExtractOutputMD(got.RunnerMeta) != "headless-reply:summarize Q4" {
		t.Fatalf("persisted run mismatch: status=%q meta=%s", got.Status, string(got.RunnerMeta))
	}

	// 2. Async blocking run -> CancelRun transitions cleanly to aborted.
	asyncRes, err := svc.CreateRun(ctx, agent.StartRunInput{
		OrgID:     tk.Org.ID,
		SpaceID:   sp.ID,
		SpaceSlug: sp.Slug,
		Prompt:    "block",
		Wait:      false,
		Actor:     agent.Actor{UserID: tk.Owner.User.ID, OrgID: tk.Org.ID},
	})
	if err != nil {
		t.Fatalf("CreateRun async failed: %v", err)
	}
	canceled, err := svc.CancelRun(ctx, asyncRes.Run.ID, "user_canceled")
	if err != nil {
		t.Fatalf("CancelRun failed: %v", err)
	}
	if canceled.Status != agent.RunStatusAborted {
		t.Fatalf("expected aborted status after CancelRun, got %q", canceled.Status)
	}

	// 3. Desktop-local lease + checkpoint + stale lease 409 + final + idempotent deduplication.
	dlRes, err := svc.CreateRun(ctx, agent.StartRunInput{
		OrgID:             tk.Org.ID,
		SpaceID:           sp.ID,
		SpaceSlug:         sp.Slug,
		ExecutionLocality: agent.LocalityDesktopLocal,
		BillingMode:       agent.BillingModeBYOS,
		ComputeNodeSlug:   "macbook-pro",
		Actor:             agent.Actor{UserID: tk.Owner.User.ID, OrgID: tk.Org.ID},
	})
	if err != nil {
		t.Fatalf("CreateRun desktop_local failed: %v", err)
	}
	if dlRes.LeaseEpoch != 1 || dlRes.Run.Status != agent.RunStatusRunning {
		t.Fatalf("unexpected desktop_local lease: epoch=%d status=%q", dlRes.LeaseEpoch, dlRes.Run.Status)
	}

	// Stale lease must fail with ErrLeaseStale.
	if _, err := svc.SyncExternalRun(ctx, agent.SyncRunInput{
		RunID:      dlRes.Run.ID,
		LeaseEpoch: 99,
		Phase:      agent.SyncPhaseCheckpoint,
	}); !errors.Is(err, agent.ErrLeaseStale) {
		t.Fatalf("expected ErrLeaseStale for wrong lease_epoch, got %v", err)
	}

	// Valid checkpoint succeeds.
	cpRes, err := svc.SyncExternalRun(ctx, agent.SyncRunInput{
		RunID:             dlRes.Run.ID,
		LeaseEpoch:        1,
		Phase:             agent.SyncPhaseCheckpoint,
		Status:            agent.RunStatusRunning,
		ExternalSessionID: "desktop-sess-1",
		RunnerMeta:        json.RawMessage(`{"progress":50}`),
	})
	if err != nil || cpRes.Run.ExternalSessionID != "desktop-sess-1" {
		t.Fatalf("checkpoint sync failed: res=%+v err=%v", cpRes, err)
	}

	// Final sync succeeds and persists output_md.
	finalRes, err := svc.SyncExternalRun(ctx, agent.SyncRunInput{
		RunID:             dlRes.Run.ID,
		LeaseEpoch:        1,
		Phase:             agent.SyncPhaseFinal,
		Status:            agent.RunStatusCompleted,
		ContentMD:         "offline final answer",
		ExternalMessageID: "ext-msg-1",
		TokenUsage:        json.RawMessage(`{"prompt_tokens":10,"completion_tokens":20}`),
	})
	if err != nil || finalRes.Deduplicated || finalRes.Run.Status != agent.RunStatusCompleted {
		t.Fatalf("final sync failed: res=%+v err=%v", finalRes, err)
	}
	if agent.ExtractOutputMD(finalRes.Run.RunnerMeta) != "offline final answer" {
		t.Fatalf("expected output_md persisted, got %s", string(finalRes.Run.RunnerMeta))
	}

	// Duplicate final sync is idempotently deduplicated.
	dupRes, err := svc.SyncExternalRun(ctx, agent.SyncRunInput{
		RunID:             dlRes.Run.ID,
		LeaseEpoch:        1,
		Phase:             agent.SyncPhaseFinal,
		Status:            agent.RunStatusCompleted,
		ContentMD:         "offline final answer",
		ExternalMessageID: "ext-msg-1",
	})
	if err != nil || !dupRes.Deduplicated {
		t.Fatalf("expected deduplicated=true on duplicate final sync, got res=%+v err=%v", dupRes, err)
	}

	// 4. local_only space policy rejects non-local_free desktop_local runs.
	if _, err := svc.CreateRun(ctx, agent.StartRunInput{
		OrgID:             tk.Org.ID,
		SpaceID:           sp.ID,
		SpaceModelPolicy:  agent.SpaceModelPolicyLocalOnly,
		ExecutionLocality: agent.LocalityDesktopLocal,
		BillingMode:       agent.BillingModeBYOK,
	}); !errors.Is(err, agent.ErrLocalOnlyViolation) {
		t.Fatalf("expected ErrLocalOnlyViolation, got %v", err)
	}

	// 5. ListRunsByFilter enforces org/space/status filtering.
	listed, err := svc.ListRuns(ctx, agent.ListRunsFilter{
		OrgID:   tk.Org.ID,
		SpaceID: sp.ID,
		Status:  agent.RunStatusCompleted,
	})
	if err != nil || len(listed) < 2 {
		t.Fatalf("expected >=2 completed runs, got len=%d err=%v", len(listed), err)
	}
	otherListed, err := svc.ListRuns(ctx, agent.ListRunsFilter{
		OrgID: uuid.NewString(),
	})
	if err != nil || len(otherListed) != 0 {
		t.Fatalf("expected 0 runs for unknown org, got len=%d err=%v", len(otherListed), err)
	}

	// 6. KillSwitchAll aborts active runs in org.
	ksRun, err := svc.CreateRun(ctx, agent.StartRunInput{
		OrgID:     tk.Org.ID,
		SpaceID:   sp.ID,
		SpaceSlug: sp.Slug,
		Prompt:    "block",
		Wait:      false,
	})
	if err != nil {
		t.Fatalf("CreateRun for kill switch: %v", err)
	}
	ksRes, err := svc.KillSwitchAll(ctx, tk.Org.ID)
	if err != nil || ksRes.AbortedCount < 1 {
		t.Fatalf("KillSwitchAll failed: res=%+v err=%v", ksRes, err)
	}
	afterKS, err := svc.GetRun(ctx, ksRun.Run.ID)
	if err != nil || afterKS.Status != agent.RunStatusAborted {
		t.Fatalf("expected aborted status after KillSwitchAll, got %+v err=%v", afterKS, err)
	}
	close(blockCh)
}
