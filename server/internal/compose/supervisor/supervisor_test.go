package supervisor

import (
	"context"
	"runtime"
	"testing"
	"time"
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
