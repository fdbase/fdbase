package memory

import (
	"context"
	"errors"
	"testing"
	"time"
)

func TestMaintenanceWorkMemTiers(t *testing.T) {
	cases := []struct {
		hostMB  int
		wantMB  int
		wantSQL string
	}{
		{hostMB: 2048, wantMB: 128, wantSQL: "128MB"},
		{hostMB: 3072, wantMB: 128, wantSQL: "128MB"},
		{hostMB: 4096, wantMB: 256, wantSQL: "256MB"},
		{hostMB: 6144, wantMB: 256, wantSQL: "256MB"},
		{hostMB: 8192, wantMB: 512, wantSQL: "512MB"},
		{hostMB: 32768, wantMB: 512, wantSQL: "512MB"},
	}

	for _, tc := range cases {
		adm := NewAdmission(Config{HostMemoryMB: tc.hostMB})
		if adm.MaintenanceWorkMemMB() != tc.wantMB {
			t.Fatalf("host=%dMB: MaintenanceWorkMemMB=%d, want %d", tc.hostMB, adm.MaintenanceWorkMemMB(), tc.wantMB)
		}
		if adm.MaintenanceWorkMem() != tc.wantSQL {
			t.Fatalf("host=%dMB: MaintenanceWorkMem=%q, want %q", tc.hostMB, adm.MaintenanceWorkMem(), tc.wantSQL)
		}
	}

	// Admin override must be respected (no hard ceiling on big hardware).
	custom := NewAdmission(Config{HostMemoryMB: 65536, MaintenanceWorkMemMB: 2048, TotalBudgetMB: 32768})
	if custom.MaintenanceWorkMem() != "2048MB" || custom.TotalBudgetMB() != 32768 {
		t.Fatalf("admin overrides ignored: maint=%s budget=%d", custom.MaintenanceWorkMem(), custom.TotalBudgetMB())
	}
}

func TestDetectHostMemoryPositive(t *testing.T) {
	got := DetectHostMemoryMB()
	if got < 512 {
		t.Fatalf("expected detected host memory >= 512MB, got %dMB", got)
	}
}

func TestAdmissionAcquireReleaseAndOOMProtection(t *testing.T) {
	adm := NewAdmission(Config{
		HostMemoryMB:  4096,
		TotalBudgetMB: 1024,
	})

	ctx := context.Background()

	// Acquire pi (384MB) + duckdb (256MB) + excelize (256MB) = 896MB (128MB left)
	lPi, err := adm.Acquire(ctx, KindPi, 0)
	if err != nil {
		t.Fatalf("Acquire pi: %v", err)
	}
	lDuck, err := adm.Acquire(ctx, KindDuckDB, 0)
	if err != nil {
		t.Fatalf("Acquire duckdb: %v", err)
	}
	lExcel, err := adm.Acquire(ctx, KindExcelize, 0)
	if err != nil {
		t.Fatalf("Acquire excelize: %v", err)
	}

	snap := adm.Snapshot()
	if snap.UsedMB != 896 || snap.AvailableMB != 128 {
		t.Fatalf("unexpected snapshot: %+v", snap)
	}
	if snap.ActiveByKind[KindPi] != 1 || snap.ActiveByKind[KindDuckDB] != 1 || snap.ActiveByKind[KindExcelize] != 1 {
		t.Fatalf("unexpected active counts: %+v", snap.ActiveByKind)
	}

	// TryAcquire HNSW (256MB) must fail without blocking because only 128MB left
	if _, ok, err := adm.TryAcquire(KindHNSW, 0); err != nil || ok {
		t.Fatalf("expected TryAcquire HNSW to fail due to budget, ok=%v err=%v", ok, err)
	}

	// Blocking Acquire with short timeout must return DeadlineExceeded
	shortCtx, cancel := context.WithTimeout(ctx, 35*time.Millisecond)
	defer cancel()
	if _, err := adm.Acquire(shortCtx, KindRefinery, 512); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expected DeadlineExceeded, got %v", err)
	}

	// Start a waiter for HNSW (256MB); release DuckDB (256MB) so it immediately unblocks.
	acquiredCh := make(chan *Lease, 1)
	errCh := make(chan error, 1)
	go func() {
		l, err := adm.Acquire(ctx, KindHNSW, 256)
		if err != nil {
			errCh <- err
			return
		}
		acquiredCh <- l
	}()

	time.Sleep(15 * time.Millisecond)
	adm.Release(lDuck)
	// Double release must be idempotent and never corrupt accounting
	lDuck.Release()

	select {
	case err := <-errCh:
		t.Fatalf("HNSW waiter failed: %v", err)
	case lHNSW := <-acquiredCh:
		if lHNSW.Kind() != KindHNSW || lHNSW.WeightMB() != 256 {
			t.Fatalf("unexpected HNSW lease: %+v", lHNSW)
		}
		lHNSW.Release()
	case <-time.After(1 * time.Second):
		t.Fatalf("timed out waiting for HNSW lease after DuckDB release")
	}

	lPi.Release()
	lExcel.Release()

	finalSnap := adm.Snapshot()
	if finalSnap.UsedMB != 0 || finalSnap.AvailableMB != 1024 || len(finalSnap.ActiveByKind) != 0 {
		t.Fatalf("expected clean zero state after all releases, got %+v", finalSnap)
	}
}

func TestAdmissionValidationErrors(t *testing.T) {
	adm := NewAdmission(Config{HostMemoryMB: 4096, TotalBudgetMB: 512})

	if _, err := adm.Acquire(context.Background(), TaskKind("bogus"), 128); !errors.Is(err, ErrUnknownTaskKind) {
		t.Fatalf("expected ErrUnknownTaskKind, got %v", err)
	}
	if _, err := adm.Acquire(context.Background(), KindRefinery, 1024); !errors.Is(err, ErrExceedsBudget) {
		t.Fatalf("expected ErrExceedsBudget, got %v", err)
	}
}
