package ops

import (
	"archive/tar"
	"compress/gzip"
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/fdbase/fdbase/server/internal/storage"
)

func TestW0A_AuditPartitionNoTruncateAndMerkleEpochImmutability_PG17(t *testing.T) {
	pool, _ := openTempAuditPG(t)
	ctx := context.Background()

	// EnsureMonthlyPartitions creates dynamic monthly audit_logs_YYYY_MM partitions and attaches trg_audit_logs_no_truncate.
	now := time.Date(2027, 4, 15, 0, 0, 0, 0, time.UTC)
	if err := storage.EnsureMonthlyPartitions(ctx, pool, now); err != nil {
		t.Fatalf("EnsureMonthlyPartitions: %v", err)
	}

	if _, err := pool.Exec(ctx, `TRUNCATE audit_logs_2027_04`); err == nil {
		t.Fatalf("expected TRUNCATE on dynamic monthly partition audit_logs_2027_04 to be blocked by trg_audit_logs_no_truncate")
	}
	if _, err := pool.Exec(ctx, `TRUNCATE audit_logs`); err == nil {
		t.Fatalf("expected TRUNCATE on partitioned audit_logs to be blocked")
	}

	orgID := seedTestOrg(t, pool, "USD")
	auditSvc := NewAuditService(pool)
	if err := auditSvc.RecordStrict(ctx, AuditWriteInput{
		OrgID:     orgID,
		ActorType: "system",
		ActorID:   "w0a-immutability-test",
		Action:    "security.merkle_epoch_seed",
	}); err != nil {
		t.Fatalf("RecordStrict seed: %v", err)
	}
	epoch, err := auditSvc.AnchorMerkleEpoch(ctx, orgID)
	if err != nil {
		t.Fatalf("AnchorMerkleEpoch: %v", err)
	}
	if epoch.EpochSeq != 1 {
		t.Fatalf("expected persisted epoch_seq=1, got %d", epoch.EpochSeq)
	}
	if _, err := pool.Exec(ctx, `UPDATE audit_merkle_epochs SET merkle_root = 'tampered' WHERE org_id = $1::uuid AND epoch_seq = $2`, orgID, epoch.EpochSeq); err == nil {
		t.Fatalf("expected UPDATE on audit_merkle_epochs to be blocked by trg_audit_merkle_epochs_immutable")
	}
	if _, err := pool.Exec(ctx, `UPDATE audit_merkle_epochs SET merkle_root = 'tampered' WHERE org_id = $1::uuid AND epoch_seq = 999`, orgID); err == nil {
		t.Fatalf("expected 0-row UPDATE on audit_merkle_epochs to be blocked by trg_audit_merkle_epochs_immutable_stmt")
	}
	if _, err := pool.Exec(ctx, `DELETE FROM audit_merkle_epochs WHERE org_id = $1::uuid`, orgID); err == nil {
		t.Fatalf("expected DELETE on audit_merkle_epochs to be blocked by trg_audit_merkle_epochs_immutable")
	}
	if _, err := pool.Exec(ctx, `TRUNCATE audit_merkle_epochs`); err == nil {
		t.Fatalf("expected TRUNCATE on audit_merkle_epochs to be blocked by trg_audit_merkle_epochs_no_truncate")
	}
}

func TestW0A_BackupFullSchemasMasterKeyGuardDataDirCASDrillFenceAndReconcile_PG17(t *testing.T) {
	pool, _ := openTempAuditPG(t)
	ctx := context.Background()

	// 1. Create an app_<slug> isolated plugin schema + table and verify full-schema backup discovery & privilege reconciliation.
	if _, err := pool.Exec(ctx, `
		CREATE SCHEMA app_crm;
		GRANT USAGE ON SCHEMA app_crm TO PUBLIC;
		CREATE TABLE app_crm.deals (id TEXT PRIMARY KEY, amount_cents BIGINT NOT NULL);
		INSERT INTO app_crm.deals (id, amount_cents) VALUES ('deal-1', 9900);
	`); err != nil {
		t.Fatalf("seed app_crm schema: %v", err)
	}

	rep, err := ReconcileAppSchemasPG(ctx, pool)
	if err != nil {
		t.Fatalf("ReconcileAppSchemasPG: %v", err)
	}
	if !slices.Contains(rep.ReconciledSchemas, "app_crm") {
		t.Fatalf("expected app_crm in ReconciledSchemas, got %+v", rep)
	}
	var publicHasUsage bool
	if err := pool.QueryRow(ctx, `SELECT has_schema_privilege('public', 'app_crm', 'USAGE')`).Scan(&publicHasUsage); err != nil {
		t.Fatalf("check PUBLIC schema privilege: %v", err)
	}
	if publicHasUsage {
		t.Fatalf("expected ReconcileAppSchemasPG to REVOKE ALL ON SCHEMA app_crm FROM PUBLIC")
	}

	// 2. Populate <DataDir> with non-secret state, a CAS blob, AND a sensitive .master.key that MUST NEVER enter the archive!
	dataDir := t.TempDir()
	for _, sub := range []string{"brand", "blobs/ab", "runtime"} {
		if err := os.MkdirAll(filepath.Join(dataDir, sub), 0o750); err != nil {
			t.Fatalf("mkdir %s: %v", sub, err)
		}
	}
	if err := os.WriteFile(filepath.Join(dataDir, ".master.key"), []byte("super-secret-32-byte-master-key!"), 0o600); err != nil {
		t.Fatalf("write .master.key: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dataDir, "brand", "logo.svg"), []byte("<svg>acme</svg>"), 0o640); err != nil {
		t.Fatalf("write brand/logo.svg: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dataDir, "blobs", "ab", "cd1234"), []byte("cas-payload-bytes"), 0o600); err != nil {
		t.Fatalf("write cas blob: %v", err)
	}

	mgr, err := NewBackupManager(BackupConfig{
		DataDir:    dataDir,
		Pool:       pool,
		PgDumpBin:  "/nonexistent/pg_dump", // deterministic logical_snapshot archive test without host pg_dump version coupling
		VaultKeyID: "k1_active_fingerprint",
	})
	if err != nil {
		t.Fatalf("NewBackupManager: %v", err)
	}

	rec, err := mgr.CreateBackup(ctx, BackupOptions{Label: "w0a-full-schema"})
	if err != nil {
		t.Fatalf("CreateBackup: %v", err)
	}
	if rec.MasterKeyKID != "k1_active_fingerprint" {
		t.Fatalf("expected MasterKeyKID=k1_active_fingerprint, got %q", rec.MasterKeyKID)
	}

	// Inspect tar.gz entries directly to prove .master.key is NEVER archived while datadir/brand/logo.svg & CAS manifest ARE present.
	archivePath := filepath.Join(dataDir, "backups", rec.Filename)
	f, err := os.Open(archivePath)
	if err != nil {
		t.Fatalf("open archive: %v", err)
	}
	defer f.Close()
	gz, err := gzip.NewReader(f)
	if err != nil {
		t.Fatalf("gzip reader: %v", err)
	}
	defer gz.Close()
	tr := tar.NewReader(gz)
	var sawBrandLogo, sawCASManifest bool
	for {
		hdr, tErr := tr.Next()
		if errors.Is(tErr, io.EOF) {
			break
		}
		if tErr != nil {
			t.Fatalf("tar next: %v", tErr)
		}
		if strings.Contains(hdr.Name, ".master.key") {
			t.Fatalf("CRITICAL: .master.key leaked into backup archive entry %q", hdr.Name)
		}
		if hdr.Name == "datadir/brand/logo.svg" {
			sawBrandLogo = true
		}
		if hdr.Name == backupCASManifestEntry {
			sawCASManifest = true
		}
	}
	if !sawBrandLogo || !sawCASManifest {
		t.Fatalf("expected datadir/brand/logo.svg (%v) and %s (%v) in archive", sawBrandLogo, backupCASManifestEntry, sawCASManifest)
	}

	// DryRunRestore & DrillBackup must include app_crm.deals and verify master_key_kid parity.
	dry, err := mgr.DryRunRestore(ctx, rec.ID)
	if err != nil {
		t.Fatalf("DryRunRestore: %v", err)
	}
	if !dry.Compatible || !slices.Contains(dry.TablesToRestore, "app_crm.deals") {
		t.Fatalf("expected DryRunRestore to include app_crm.deals, got compatible=%v tables=%v", dry.Compatible, dry.TablesToRestore)
	}

	drill, err := mgr.DrillBackup(ctx, rec.ID)
	if err != nil {
		t.Fatalf("DrillBackup: %v", err)
	}
	if !drill.OK || !drill.MasterKeyVerified || drill.AppSchemaTables < 1 || drill.DataDirFiles < 1 || drill.CASManifestBlobs != 1 {
		t.Fatalf("unexpected DrillBackup result: %+v", drill)
	}

	// Mismatched active VaultKeyID MUST fail closed on VerifyBackup, DryRunRestore, and DrillBackup!
	mismatchMgr, err := NewBackupManager(BackupConfig{
		DataDir:    dataDir,
		Pool:       pool,
		PgDumpBin:  "/nonexistent/pg_dump",
		VaultKeyID: "k1_different_wrong_key",
	})
	if err != nil {
		t.Fatalf("NewBackupManager mismatch: %v", err)
	}
	vRes, err := mismatchMgr.VerifyBackup(ctx, rec.ID)
	if err != nil {
		t.Fatalf("VerifyBackup mismatch: %v", err)
	}
	if vRes.Valid || (vRes.MasterKeyMatch != nil && *vRes.MasterKeyMatch) {
		t.Fatalf("expected VerifyBackup to fail on master_key_kid mismatch, got %+v", vRes)
	}
	if _, err := mismatchMgr.DrillBackup(ctx, rec.ID); !errors.Is(err, ErrMasterKeyMismatch) {
		t.Fatalf("expected DrillBackup to return ErrMasterKeyMismatch, got %v", err)
	}

	// 3. Persistent --pause-outbound-on-restore safety fence across PG + DataDir runtime file.
	if paused, _ := IsOutboundPausedOnRestore(ctx, pool, dataDir); paused {
		t.Fatalf("expected outbound fence initially false")
	}
	if err := SetRestoreOutboundFence(ctx, pool, dataDir, true, rec.ID, "admin"); err != nil {
		t.Fatalf("SetRestoreOutboundFence(true): %v", err)
	}
	pDB, _ := IsOutboundPausedOnRestore(ctx, pool, "")
	pFile, _ := IsOutboundPausedOnRestore(ctx, nil, dataDir)
	if !pDB || !pFile {
		t.Fatalf("expected outbound restore fence to persist in both PG (%v) and DataDir file (%v)", pDB, pFile)
	}
	if err := SetRestoreOutboundFence(ctx, pool, dataDir, false, rec.ID, "admin"); err != nil {
		t.Fatalf("SetRestoreOutboundFence(false): %v", err)
	}
	if paused, _ := IsOutboundPausedOnRestore(ctx, pool, dataDir); paused {
		t.Fatalf("expected outbound fence cleared after SetRestoreOutboundFence(false)")
	}
}
