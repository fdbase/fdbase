package supervisor

import (
	"context"
	"encoding/json"
	"log/slog"
	"runtime"
	"testing"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/core/approvals"
	"github.com/realchendahuang/fdbase/server/internal/modules/devstudio"
	"github.com/realchendahuang/fdbase/server/internal/modules/meetings"
	"github.com/realchendahuang/fdbase/server/internal/modules/workflows"
	"github.com/realchendahuang/fdbase/server/internal/testkernel"
)

func TestStartBackgroundSupervisor_IdempotentStopAndZeroLeak(t *testing.T) {
	baseGoroutines := runtime.NumGoroutine()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	stop := StartBackgroundSupervisor(ctx, Deps{
		WorkflowScheduleInterval: 20 * time.Millisecond,
		WorkflowDigestInterval:   20 * time.Millisecond,
		ApprovalExpireInterval:   20 * time.Millisecond,
		MeetingPurgeInterval:     20 * time.Millisecond,
		ComputeReapInterval:      20 * time.Millisecond,
	})

	// Calling stop multiple times must be strictly idempotent and never panic.
	stop()
	stop()
	stop()
	cancel()

	// Default intervals path with zero-value Deps.
	ctx2, cancel2 := context.WithCancel(context.Background())
	stop2 := StartBackgroundSupervisor(ctx2, Deps{})
	cancel2()
	stop2()
	stop2()

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		runtime.GC()
		if runtime.NumGoroutine() <= baseGoroutines+2 {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("possible goroutine leak: before=%d after=%d", baseGoroutines, runtime.NumGoroutine())
}

func TestStartBackgroundSupervisor_ActiveServicesSweepPG17(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()

	if err := workflows.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("workflows.Migrate: %v", err)
	}
	if err := meetings.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("meetings.Migrate: %v", err)
	}
	if err := devstudio.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("devstudio.Migrate: %v", err)
	}

	wfMod := workflows.NewModule(tk.Pool, nil, tk.EventBus)
	if err := wfMod.Init(ctx, map[string]any{"skip_migrate": true}); err != nil {
		t.Fatalf("wfMod.Init: %v", err)
	}
	if err := wfMod.Start(ctx); err != nil {
		t.Fatalf("wfMod.Start: %v", err)
	}
	t.Cleanup(func() { _ = wfMod.Stop(context.Background()) })

	meetMod := meetings.NewModule(tk.Pool, tk.EventBus)
	if err := meetMod.Init(ctx, map[string]any{"skip_migrate": true}); err != nil {
		t.Fatalf("meetMod.Init: %v", err)
	}
	if err := meetMod.Start(ctx); err != nil {
		t.Fatalf("meetMod.Start: %v", err)
	}
	t.Cleanup(func() { _ = meetMod.Stop(context.Background()) })

	dsSvc, err := devstudio.NewService(devstudio.ServiceConfig{
		Pool:         tk.Pool,
		DirectPool:   tk.Pool,
		Vault:        tk.Vault,
		EventBus:     tk.EventBus,
		ArtifactsDir: t.TempDir(),
		Compute:      tk.Compute,
	})
	if err != nil {
		t.Fatalf("devstudio.NewService: %v", err)
	}

	sp, err := tk.Store.GetSpaceBySlug(ctx, tk.Org.ID, "org-all")
	if err != nil {
		t.Fatalf("GetSpaceBySlug(org-all): %v", err)
	}

	// Create an already-expired approval so approvals.expire sweep expires n > 0.
	past := time.Now().UTC().Add(-2 * time.Minute)
	created, err := tk.Approvals.Create(ctx, approvals.CreateInput{
		OrgID:          tk.Org.ID,
		SpaceID:        sp.ID,
		SpaceSlug:      sp.Slug,
		Kind:           approvals.KindToolL3,
		ContextSummary: json.RawMessage(`{"action":"supervisor_expire_test"}`),
		Payload:        json.RawMessage(`{}`),
		ExpiresAt:      &past,
	})
	if err != nil {
		t.Fatalf("Approvals.Create: %v", err)
	}

	supCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	// Exercise all 5 scheduled jobs including DevStudio.Compute() fallback path when Compute is nil.
	stop := StartBackgroundSupervisor(supCtx, Deps{
		Workflows:                wfMod.Service(),
		Approvals:                tk.Approvals,
		Meetings:                 meetMod.Service(),
		DevStudio:                dsSvc,
		WorkflowScheduleInterval: 20 * time.Millisecond,
		WorkflowDigestInterval:   20 * time.Millisecond,
		ApprovalExpireInterval:   20 * time.Millisecond,
		MeetingPurgeInterval:     20 * time.Millisecond,
		ComputeReapInterval:      20 * time.Millisecond,
		Logger:                   slog.Default(),
	})

	// Wait until the expired approval is swept by approvals.expire.
	deadline := time.Now().Add(3 * time.Second)
	expired := false
	for time.Now().Before(deadline) {
		row, err := tk.Approvals.Get(ctx, created.ID)
		if err == nil && row.Status == approvals.StatusExpired {
			expired = true
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	stop()
	cancel()

	if !expired {
		t.Fatalf("expected supervisor approvals.expire sweep to expire pending approval %s", created.ID)
	}
}
