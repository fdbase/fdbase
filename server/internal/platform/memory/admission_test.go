package memory

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime/debug"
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

func TestLowMemory512MBGuardrailAndProcessLimit(t *testing.T) {
	// 1. 512 MB container derives heavy-task headroom from cgroup - 160 MB = 352 MB.
	adm512 := NewAdmission(Config{HostMemoryMB: 512})
	if adm512.TotalBudgetMB() != 352 {
		t.Fatalf("512MB container TotalBudgetMB = %d, want 352", adm512.TotalBudgetMB())
	}
	if adm512.MaintenanceWorkMemMB() != 64 {
		t.Fatalf("512MB container MaintenanceWorkMemMB = %d, want 64", adm512.MaintenanceWorkMemMB())
	}
	// Default weight for Refinery is clamped to 352MB so 1 serial job can run, while blocking concurrent heavy tasks.
	lease, ok, err := adm512.TryAcquire(KindRefinery, 0)
	if err != nil || !ok || lease.WeightMB() != 352 {
		t.Fatalf("expected 512MB Refinery default lease (352MB), got ok=%v lease=%+v err=%v", ok, lease, err)
	}
	if _, ok2, err2 := adm512.TryAcquire(KindExcelize, 0); err2 != nil || ok2 {
		t.Fatalf("expected concurrent Excelize blocked while Refinery holds 512MB budget, ok=%v err=%v", ok2, err2)
	}
	lease.Release()
	// Explicit weight > 352MB still fails with ErrExceedsBudget.
	if _, err := adm512.Acquire(context.Background(), KindRefinery, 512); !errors.Is(err, ErrExceedsBudget) {
		t.Fatalf("expected ErrExceedsBudget for explicit 512MB on 352MB budget, got %v", err)
	}

	// 2. Tiny container floors at MinLowMemBudgetMB (128 MB); >=1 GiB preserves 50% rule.
	if got := ComputeDefaultBudgetMB(256); got != MinLowMemBudgetMB {
		t.Fatalf("ComputeDefaultBudgetMB(256) = %d, want %d", got, MinLowMemBudgetMB)
	}
	if got := ComputeDefaultBudgetMB(1024); got != 512 {
		t.Fatalf("ComputeDefaultBudgetMB(1024) = %d, want 512", got)
	}
	if got := ComputeDefaultBudgetMB(4096); got != 2048 {
		t.Fatalf("ComputeDefaultBudgetMB(4096) = %d, want 2048", got)
	}

	// 3. Cgroup v2/v1 parsing & 80% Go soft memory limit calculation.
	tmp := t.TempDir()
	v2 := filepath.Join(tmp, "memory.max")
	v1 := filepath.Join(tmp, "memory.limit_in_bytes")
	if err := os.WriteFile(v2, []byte("536870912\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := detectCgroupMemoryLimitBytesFromPaths(v2, v1); got != 512<<20 {
		t.Fatalf("cgroup v2 parse = %d, want %d", got, 512<<20)
	}
	if got := ComputeProcessMemoryLimitBytes(512<<20, 4096); got != (512<<20/5)*4 {
		t.Fatalf("ComputeProcessMemoryLimitBytes(512MiB cgroup) = %d, want %d", got, (512<<20/5)*4)
	}
	// cgroup v2 "max" falls through to v1.
	if err := os.WriteFile(v2, []byte("max\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(v1, []byte("1073741824\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := detectCgroupMemoryLimitBytesFromPaths(v2, v1); got != 1024<<20 {
		t.Fatalf("cgroup v1 fallback = %d, want %d", got, 1024<<20)
	}
	// No cgroup limit defaults to 400 MiB on standard hosts, or 80% on sub-500MB hosts.
	if got := ComputeProcessMemoryLimitBytes(0, 8192); got != DefaultGoMemLimitBytes {
		t.Fatalf("no-cgroup default = %d, want %d", got, DefaultGoMemLimitBytes)
	}
	if got := ComputeProcessMemoryLimitBytes(0, 256); got != (256<<20/5)*4 {
		t.Fatalf("sub-500MB host limit = %d, want %d", got, (256<<20/5)*4)
	}

	// 4. ApplyProcessMemoryLimit preserves operator GOMEMLIMIT override and sets default when unset.
	prevLimit := debug.SetMemoryLimit(-1)
	defer debug.SetMemoryLimit(prevLimit)

	t.Setenv("GOMEMLIMIT", "1GiB")
	if _, applied := ApplyProcessMemoryLimit(); applied {
		t.Fatalf("expected ApplyProcessMemoryLimit to honor explicit GOMEMLIMIT env var")
	}
	t.Setenv("GOMEMLIMIT", "")
	appliedLimit, applied := ApplyProcessMemoryLimit()
	if !applied || appliedLimit < MinGoMemLimitBytes {
		t.Fatalf("expected ApplyProcessMemoryLimit to apply default limit, got limit=%d applied=%v", appliedLimit, applied)
	}
}
