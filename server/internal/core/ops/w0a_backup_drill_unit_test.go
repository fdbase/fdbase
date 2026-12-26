package ops

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestDrillBackup_ReturnsErrMasterKeyMismatch_Unit(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dataDir, "brand"), 0o700); err != nil {
		t.Fatalf("mkdir brand: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dataDir, "brand", "logo.svg"), []byte("<svg/>"), 0o600); err != nil {
		t.Fatalf("write brand/logo.svg: %v", err)
	}

	mgr, err := NewBackupManager(BackupConfig{
		DataDir:    dataDir,
		PgDumpBin:  "/nonexistent/pg_dump",
		VaultKeyID: "k1_active_unit_key",
	})
	if err != nil {
		t.Fatalf("NewBackupManager: %v", err)
	}

	rec, err := mgr.CreateBackup(ctx, BackupOptions{Label: "unit-drill"})
	if err != nil {
		t.Fatalf("CreateBackup: %v", err)
	}

	okDrill, err := mgr.DrillBackup(ctx, rec.ID)
	if err != nil {
		t.Fatalf("DrillBackup with matching key returned error: %v", err)
	}
	if !okDrill.OK || !okDrill.MasterKeyVerified {
		t.Fatalf("expected OK drill with matching key, got %+v", okDrill)
	}

	mismatchMgr, err := NewBackupManager(BackupConfig{
		DataDir:    dataDir,
		PgDumpBin:  "/nonexistent/pg_dump",
		VaultKeyID: "k1_mismatched_unit_key",
	})
	if err != nil {
		t.Fatalf("NewBackupManager mismatch: %v", err)
	}

	res, err := mismatchMgr.DrillBackup(ctx, rec.ID)
	if !errors.Is(err, ErrMasterKeyMismatch) {
		t.Fatalf("expected errors.Is(err, ErrMasterKeyMismatch) == true, got err=%v res=%+v", err, res)
	}
	if res.OK {
		t.Fatalf("expected res.OK == false on master_key_kid mismatch, got %+v", res)
	}
}

func TestBackupManager_RestoreOutboundFenceStatusAndResume_Unit(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	mgr, err := NewBackupManager(BackupConfig{
		DataDir:   dataDir,
		PgDumpBin: "/nonexistent/pg_dump",
	})
	if err != nil {
		t.Fatalf("NewBackupManager: %v", err)
	}

	if st := mgr.RestoreOutboundFenceStatus(ctx); st.OutboundPaused {
		t.Fatalf("expected fence initially cleared, got %+v", st)
	}

	if err := SetRestoreOutboundFence(ctx, nil, dataDir, true, "bkp_test_1", "owner-1"); err != nil {
		t.Fatalf("SetRestoreOutboundFence(true): %v", err)
	}
	st := mgr.RestoreOutboundFenceStatus(ctx)
	if !st.OutboundPaused || st.BackupID != "bkp_test_1" {
		t.Fatalf("expected active fence for bkp_test_1, got %+v", st)
	}

	resumed, err := mgr.ResumeOutboundAfterRestore(ctx, "admin-2")
	if err != nil {
		t.Fatalf("ResumeOutboundAfterRestore: %v", err)
	}
	if resumed.OutboundPaused {
		t.Fatalf("expected resumed.OutboundPaused=false, got %+v", resumed)
	}
	if after := mgr.RestoreOutboundFenceStatus(ctx); after.OutboundPaused {
		t.Fatalf("expected fence cleared after resume, got %+v", after)
	}
}
