package ops

import (
	"archive/tar"
	"compress/gzip"
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestBackupManager_ListEmptyAndPathTraversalGuards(t *testing.T) {
	dataDir := t.TempDir()
	// Place a sentinel .master.key in DataDir to ensure backups never touch it.
	masterKeyPath := filepath.Join(dataDir, ".master.key")
	if err := os.WriteFile(masterKeyPath, []byte("SUPER_SECRET_MASTER_KEY_SENTINEL_32B"), 0o600); err != nil {
		t.Fatalf("write sentinel master key: %v", err)
	}

	mgr, err := NewBackupManager(BackupConfig{DataDir: dataDir})
	if err != nil {
		t.Fatalf("NewBackupManager: %v", err)
	}

	list, err := mgr.ListBackups(context.Background())
	if err != nil {
		t.Fatalf("ListBackups empty: %v", err)
	}
	if list == nil || len(list) != 0 {
		t.Fatalf("expected non-nil empty slice, got %#v", list)
	}

	// Path traversal and reserved names MUST be rejected with ErrInvalidInput.
	badIDs := []string{
		"",
		"../.master.key",
		"..\\..\\.master.key",
		"bkp_123/../../etc/passwd",
		".master.key",
		"sub/bkp_1",
	}
	for _, id := range badIDs {
		if _, err := mgr.VerifyBackup(context.Background(), id); !errors.Is(err, ErrInvalidInput) {
			t.Errorf("VerifyBackup(%q): expected ErrInvalidInput, got %v", id, err)
		}
		if _, err := mgr.DryRunRestore(context.Background(), id); !errors.Is(err, ErrInvalidInput) {
			t.Errorf("DryRunRestore(%q): expected ErrInvalidInput, got %v", id, err)
		}
		if err := mgr.DeleteBackup(context.Background(), id); !errors.Is(err, ErrInvalidInput) {
			t.Errorf("DeleteBackup(%q): expected ErrInvalidInput, got %v", id, err)
		}
	}

	if _, err := mgr.VerifyBackup(context.Background(), "bkp_nonexistent_1234"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for unknown backup id, got %v", err)
	}
}

func TestBackupManager_MockPgDumpMode_TamperAndRetention(t *testing.T) {
	dataDir := t.TempDir()
	sentinel := "MASTER_KEY_NEVER_IN_BACKUP_987654321"
	if err := os.WriteFile(filepath.Join(dataDir, ".master.key"), []byte(sentinel), 0o600); err != nil {
		t.Fatalf("write master key: %v", err)
	}

	// Create a tiny fake pg_dump executable script.
	fakePgDump := filepath.Join(t.TempDir(), "fake-pg-dump.sh")
	script := "#!/bin/sh\necho '-- PostgreSQL database dump'\necho 'CREATE TABLE demo (id int);'\n"
	if err := os.WriteFile(fakePgDump, []byte(script), 0o700); err != nil {
		t.Fatalf("write fake pg_dump: %v", err)
	}

	now := time.Date(2026, 12, 17, 11, 0, 0, 0, time.UTC)
	mgr, err := NewBackupManager(BackupConfig{
		DataDir:   dataDir,
		DirectDSN: "postgres://fdbase:secret@127.0.0.1:5435/fdbase?sslmode=disable",
		PgDumpBin: fakePgDump,
		Now:       func() time.Time { return now },
	})
	if err != nil {
		t.Fatalf("NewBackupManager: %v", err)
	}

	ctx := context.Background()
	rec1, err := mgr.CreateBackup(ctx, BackupOptions{Label: "nightly-1", KeepLastN: 2})
	if err != nil {
		t.Fatalf("CreateBackup #1: %v", err)
	}
	if rec1.Mode != backupModePgDump || rec1.SHA256 == "" || rec1.SizeBytes <= 0 {
		t.Fatalf("unexpected pg_dump backup record: %+v", rec1)
	}

	// Confirm archive has dump.sql + manifest.json and ZERO .master.key content.
	archiveBytes, err := os.ReadFile(filepath.Join(mgr.BackupDir(), rec1.Filename))
	if err != nil {
		t.Fatalf("read archive: %v", err)
	}
	if strings.Contains(string(archiveBytes), sentinel) {
		t.Fatalf("archive leaked .master.key sentinel!")
	}
	assertArchiveEntries(t, filepath.Join(mgr.BackupDir(), rec1.Filename), sentinel, []string{"manifest.json", "schema_snapshot.json", "dump.sql"})

	// Verify passes on clean archive.
	ver1, err := mgr.VerifyBackup(ctx, rec1.ID)
	if err != nil {
		t.Fatalf("VerifyBackup #1: %v", err)
	}
	if !ver1.Valid || !ver1.SHA256Match || ver1.SizeBytes != rec1.SizeBytes {
		t.Fatalf("expected valid verification, got %+v", ver1)
	}

	// Create 2 more backups with KeepLastN=2 -> rec1 must be pruned from disk and manifest.
	now = now.Add(time.Minute)
	rec2, err := mgr.CreateBackup(ctx, BackupOptions{Label: "nightly-2", KeepLastN: 2})
	if err != nil {
		t.Fatalf("CreateBackup #2: %v", err)
	}
	now = now.Add(time.Minute)
	rec3, err := mgr.CreateBackup(ctx, BackupOptions{Label: "nightly-3", KeepLastN: 2})
	if err != nil {
		t.Fatalf("CreateBackup #3: %v", err)
	}

	listed, err := mgr.ListBackups(ctx)
	if err != nil {
		t.Fatalf("ListBackups: %v", err)
	}
	if len(listed) != 2 || listed[0].ID != rec3.ID || listed[1].ID != rec2.ID {
		t.Fatalf("expected retention KeepLastN=2 keeping [%s, %s], got %+v", rec3.ID, rec2.ID, listed)
	}
	if _, err := os.Stat(filepath.Join(mgr.BackupDir(), rec1.Filename)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected pruned backup file %s to be deleted, stat err=%v", rec1.Filename, err)
	}

	// Tamper with rec2 on disk and confirm VerifyBackup + DryRunRestore detect corruption.
	rec2Path := filepath.Join(mgr.BackupDir(), rec2.Filename)
	raw, err := os.ReadFile(rec2Path)
	if err != nil {
		t.Fatalf("read rec2: %v", err)
	}
	raw[len(raw)-1] ^= 0xFF
	if err := os.WriteFile(rec2Path, raw, 0o600); err != nil {
		t.Fatalf("tamper rec2: %v", err)
	}
	verTampered, err := mgr.VerifyBackup(ctx, rec2.ID)
	if err != nil {
		t.Fatalf("VerifyBackup tampered: %v", err)
	}
	if verTampered.Valid || verTampered.SHA256Match || verTampered.Error == "" {
		t.Fatalf("expected tampered backup to fail SHA256 check, got %+v", verTampered)
	}
	dryTampered, err := mgr.DryRunRestore(ctx, rec2.ID)
	if err != nil {
		t.Fatalf("DryRunRestore tampered: %v", err)
	}
	if dryTampered.Compatible {
		t.Fatalf("expected tampered backup DryRunRestore Compatible=false, got %+v", dryTampered)
	}
}

func TestBackupManager_PG17_LogicalSnapshot_Verify_DryRun_Retention(t *testing.T) {
	pool := openTestPool(t)
	ctx := context.Background()

	dataDir := t.TempDir()
	sentinel := "PG17_TOP_SECRET_MASTER_KEY_DO_NOT_EXPORT"
	if err := os.WriteFile(filepath.Join(dataDir, ".master.key"), []byte(sentinel), 0o600); err != nil {
		t.Fatalf("write .master.key: %v", err)
	}

	now := time.Date(2026, 12, 17, 12, 0, 0, 0, time.UTC)
	mgr, err := NewBackupManager(BackupConfig{
		DataDir:   dataDir,
		Pool:      pool,
		PgDumpBin: "nonexistent-pg-dump-force-logical-snapshot",
		Now:       func() time.Time { return now },
	})
	if err != nil {
		t.Fatalf("NewBackupManager: %v", err)
	}

	rec1, err := mgr.CreateBackup(ctx, BackupOptions{Label: "pre-upgrade", KeepLastN: 2})
	if err != nil {
		t.Fatalf("CreateBackup logical snapshot: %v", err)
	}
	if rec1.Mode != backupModeLogical {
		t.Fatalf("expected mode=%s, got %s", backupModeLogical, rec1.Mode)
	}
	if rec1.TableCount < 10 {
		t.Fatalf("expected >= 10 kernel tables in snapshot, got %d", rec1.TableCount)
	}
	if rec1.PGMajorVersion < 15 {
		t.Fatalf("expected PG major version >= 15 (PG17), got %d (%s)", rec1.PGMajorVersion, rec1.PGVersion)
	}

	assertArchiveEntries(t, filepath.Join(mgr.BackupDir(), rec1.Filename), sentinel, []string{"manifest.json", "schema_snapshot.json"})

	ver, err := mgr.VerifyBackup(ctx, rec1.ID)
	if err != nil {
		t.Fatalf("VerifyBackup: %v", err)
	}
	if !ver.Valid || !ver.SHA256Match || ver.TableCount != rec1.TableCount {
		t.Fatalf("unexpected verify result: %+v", ver)
	}

	dry, err := mgr.DryRunRestore(ctx, rec1.ID)
	if err != nil {
		t.Fatalf("DryRunRestore: %v", err)
	}
	if !dry.Compatible {
		t.Fatalf("expected compatible dry-run restore, got %+v", dry)
	}
	if dry.TargetPGMajor != rec1.PGMajorVersion {
		t.Fatalf("expected TargetPGMajor=%d, got %d", rec1.PGMajorVersion, dry.TargetPGMajor)
	}
	if len(dry.TablesToRestore) != rec1.TableCount || len(dry.ExistingTables) != rec1.TableCount {
		t.Fatalf("unexpected table lists: restore=%d existing=%d missing=%d", len(dry.TablesToRestore), len(dry.ExistingTables), len(dry.MissingInTarget))
	}
	if !strings.Contains(dry.MasterKeyNotice, ".master.key") {
		t.Fatalf("expected master key notice, got %q", dry.MasterKeyNotice)
	}

	// Verify DeleteBackup cleans up cleanly.
	if err := mgr.DeleteBackup(ctx, rec1.ID); err != nil {
		t.Fatalf("DeleteBackup: %v", err)
	}
	remaining, err := mgr.ListBackups(ctx)
	if err != nil || len(remaining) != 0 {
		t.Fatalf("expected 0 remaining backups after delete, got len=%d err=%v", len(remaining), err)
	}
}

func TestBackupManager_RequireFullDump_HardGate(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 12, 23, 10, 0, 0, 0, time.UTC)

	t.Run("rejects missing DirectDSN when RequireFullDump=true and ExternalDBBackup=false", func(t *testing.T) {
		mgr, err := NewBackupManager(BackupConfig{
			DataDir: t.TempDir(),
			Now:     func() time.Time { return now },
		})
		if err != nil {
			t.Fatalf("NewBackupManager: %v", err)
		}
		if ok, _ := mgr.CanCreateFullDump(); ok {
			t.Fatalf("expected CanCreateFullDump=false when DirectDSN empty and ExternalDBBackup=false")
		}
		if _, err := mgr.CreateBackup(ctx, BackupOptions{
			Label:           "pre-upgrade",
			RequireFullDump: true,
		}); !errors.Is(err, ErrFullDumpRequired) {
			t.Fatalf("expected ErrFullDumpRequired, got %v", err)
		}
		// Must not write any fake logical_snapshot archive or manifest entry.
		listed, err := mgr.ListBackups(ctx)
		if err != nil || len(listed) != 0 {
			t.Fatalf("expected 0 backups recorded after hard gate failure, got len=%d err=%v", len(listed), err)
		}
	})

	t.Run("rejects missing pg_dump binary when RequireFullDump=true and ExternalDBBackup=false", func(t *testing.T) {
		mgr, err := NewBackupManager(BackupConfig{
			DataDir:   t.TempDir(),
			DirectDSN: "postgres://fdbase:secret@127.0.0.1:5435/fdbase?sslmode=disable",
			PgDumpBin: "nonexistent-pg-dump-bin-17",
			Now:       func() time.Time { return now },
		})
		if err != nil {
			t.Fatalf("NewBackupManager: %v", err)
		}
		if ok, _ := mgr.CanCreateFullDump(); ok {
			t.Fatalf("expected CanCreateFullDump=false when pg_dump missing")
		}
		_, err = mgr.CreateBackup(ctx, BackupOptions{
			Label:           "pre-upgrade",
			RequireFullDump: true,
		})
		if !errors.Is(err, ErrFullDumpRequired) {
			t.Fatalf("expected ErrFullDumpRequired, got %v", err)
		}
		if !strings.Contains(err.Error(), "logical_snapshot") || !strings.Contains(err.Error(), "FDBASE_EXTERNAL_DB_BACKUP") {
			t.Fatalf("expected actionable error mentioning logical_snapshot and FDBASE_EXTERNAL_DB_BACKUP, got: %v", err)
		}
		listed, listErr := mgr.ListBackups(ctx)
		if listErr != nil || len(listed) != 0 {
			t.Fatalf("expected 0 backups recorded, got len=%d err=%v", len(listed), listErr)
		}
	})

	t.Run("rejects failing pg_dump execution when RequireFullDump=true", func(t *testing.T) {
		failPgDump := filepath.Join(t.TempDir(), "fail-pg-dump.sh")
		script := "#!/bin/sh\necho 'pg_dump: error: server version: 17.2; pg_dump version: 15.8' >&2\nexit 1\n"
		if err := os.WriteFile(failPgDump, []byte(script), 0o700); err != nil {
			t.Fatalf("write failing pg_dump: %v", err)
		}
		mgr, err := NewBackupManager(BackupConfig{
			DataDir:   t.TempDir(),
			DirectDSN: "postgres://fdbase:secret@127.0.0.1:5435/fdbase?sslmode=disable",
			PgDumpBin: failPgDump,
			Now:       func() time.Time { return now },
		})
		if err != nil {
			t.Fatalf("NewBackupManager: %v", err)
		}
		_, err = mgr.CreateBackup(ctx, BackupOptions{
			Label:           "pre-upgrade",
			RequireFullDump: true,
		})
		if !errors.Is(err, ErrFullDumpRequired) {
			t.Fatalf("expected ErrFullDumpRequired on pg_dump failure, got %v", err)
		}
		if !strings.Contains(err.Error(), "server version: 17.2") {
			t.Fatalf("expected stderr diagnostic in error, got: %v", err)
		}
	})

	t.Run("succeeds with pg_dump when RequireFullDump=true", func(t *testing.T) {
		okPgDump := filepath.Join(t.TempDir(), "ok-pg-dump.sh")
		script := "#!/bin/sh\necho '-- PG17 dump'\necho 'SELECT 1;'\n"
		if err := os.WriteFile(okPgDump, []byte(script), 0o700); err != nil {
			t.Fatalf("write ok pg_dump: %v", err)
		}
		mgr, err := NewBackupManager(BackupConfig{
			DataDir:   t.TempDir(),
			DirectDSN: "postgres://fdbase:secret@127.0.0.1:5435/fdbase?sslmode=disable",
			PgDumpBin: okPgDump,
			Now:       func() time.Time { return now },
		})
		if err != nil {
			t.Fatalf("NewBackupManager: %v", err)
		}
		if ok, mode := mgr.CanCreateFullDump(); !ok || mode != BackupModePgDump {
			t.Fatalf("expected CanCreateFullDump=(true, pg_dump), got (%v, %q)", ok, mode)
		}
		rec, err := mgr.CreateBackup(ctx, BackupOptions{
			Label:           "pre-upgrade-0.4.0",
			RequireFullDump: true,
		})
		if err != nil {
			t.Fatalf("CreateBackup with valid pg_dump: %v", err)
		}
		if rec.Mode != BackupModePgDump || !rec.IsFullBackup() {
			t.Fatalf("expected full pg_dump record, got %+v", rec)
		}
	})

	t.Run("accepts external_pitr when ExternalDBBackup=true in config or options", func(t *testing.T) {
		// Case 1: configured on BackupConfig (e.g. FDBASE_EXTERNAL_DB_BACKUP=true).
		mgrCfg, err := NewBackupManager(BackupConfig{
			DataDir:          t.TempDir(),
			PgDumpBin:        "nonexistent-pg-dump-bin-17",
			ExternalDBBackup: true,
			Now:              func() time.Time { return now },
		})
		if err != nil {
			t.Fatalf("NewBackupManager: %v", err)
		}
		if !mgrCfg.ExternalDBBackup() {
			t.Fatalf("expected ExternalDBBackup()=true")
		}
		if ok, mode := mgrCfg.CanCreateFullDump(); !ok || mode != BackupModeExternalPITR {
			t.Fatalf("expected CanCreateFullDump=(true, external_pitr), got (%v, %q)", ok, mode)
		}
		rec, err := mgrCfg.CreateBackup(ctx, BackupOptions{
			Label:           "pre-upgrade-pitr",
			RequireFullDump: true,
		})
		if err != nil {
			t.Fatalf("CreateBackup external_pitr via config: %v", err)
		}
		if rec.Mode != BackupModeExternalPITR || !rec.IsFullBackup() {
			t.Fatalf("expected external_pitr record, got %+v", rec)
		}
		ver, err := mgrCfg.VerifyBackup(ctx, rec.ID)
		if err != nil || !ver.Valid {
			t.Fatalf("VerifyBackup external_pitr failed: %+v err=%v", ver, err)
		}
		dry, err := mgrCfg.DryRunRestore(ctx, rec.ID)
		if err != nil || !dry.Compatible {
			t.Fatalf("DryRunRestore external_pitr failed: %+v err=%v", dry, err)
		}
		foundPITRWarning := false
		for _, w := range dry.Warnings {
			if strings.Contains(w, "external_pitr") {
				foundPITRWarning = true
				break
			}
		}
		if !foundPITRWarning {
			t.Fatalf("expected external_pitr warning in DryRunRestore, got %v", dry.Warnings)
		}

		// Case 2: declared per-call via BackupOptions.ExternalDBBackup.
		mgrOpt, err := NewBackupManager(BackupConfig{
			DataDir:   t.TempDir(),
			PgDumpBin: "nonexistent-pg-dump-bin-17",
			Now:       func() time.Time { return now },
		})
		if err != nil {
			t.Fatalf("NewBackupManager: %v", err)
		}
		recOpt, err := mgrOpt.CreateBackup(ctx, BackupOptions{
			Label:            "pre-upgrade-pitr-opt",
			RequireFullDump:  true,
			ExternalDBBackup: true,
		})
		if err != nil {
			t.Fatalf("CreateBackup external_pitr via options: %v", err)
		}
		if recOpt.Mode != BackupModeExternalPITR || !recOpt.IsFullBackup() {
			t.Fatalf("expected external_pitr record via options, got %+v", recOpt)
		}
	})

	t.Run("legacy RequireFullDump=false still falls back to logical_snapshot", func(t *testing.T) {
		mgr, err := NewBackupManager(BackupConfig{
			DataDir:   t.TempDir(),
			PgDumpBin: "nonexistent-pg-dump-bin-17",
			Now:       func() time.Time { return now },
		})
		if err != nil {
			t.Fatalf("NewBackupManager: %v", err)
		}
		rec, err := mgr.CreateBackup(ctx, BackupOptions{Label: "manual-metadata-only"})
		if err != nil {
			t.Fatalf("CreateBackup legacy fallback failed: %v", err)
		}
		if rec.Mode != BackupModeLogicalSnapshot || rec.IsFullBackup() {
			t.Fatalf("expected logical_snapshot with IsFullBackup()=false, got %+v", rec)
		}
	})
}

func assertArchiveEntries(t *testing.T, archivePath, forbiddenSecret string, requiredEntries []string) {
	t.Helper()
	f, err := os.Open(archivePath)
	if err != nil {
		t.Fatalf("open archive %s: %v", archivePath, err)
	}
	defer f.Close()

	gzr, err := gzip.NewReader(f)
	if err != nil {
		t.Fatalf("gzip reader: %v", err)
	}
	defer gzr.Close()

	tr := tar.NewReader(gzr)
	found := make(map[string]bool)
	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			t.Fatalf("tar next: %v", err)
		}
		if strings.Contains(strings.ToLower(hdr.Name), ".master.key") {
			t.Fatalf("archive unexpectedly contains .master.key entry: %s", hdr.Name)
		}
		data, err := io.ReadAll(tr)
		if err != nil {
			t.Fatalf("read tar entry %s: %v", hdr.Name, err)
		}
		if forbiddenSecret != "" && strings.Contains(string(data), forbiddenSecret) {
			t.Fatalf("archive entry %s leaked forbidden master key material!", hdr.Name)
		}
		found[hdr.Name] = true
	}
	for _, req := range requiredEntries {
		if !found[req] {
			t.Fatalf("archive missing required entry %q; found=%v", req, found)
		}
	}
}

func TestBuildPgDumpCommandScrubsCredentialsFromArgv(t *testing.T) {
	t.Setenv("FDBASE_MASTER_KEY", "should-not-leak-to-pgdump")
	t.Setenv("FDBASE_S3_SECRET_KEY", "should-not-leak-s3")

	backupDir := t.TempDir()
	const secretPass = "SuperSecret_PgPass:99\\!"
	dsn := "postgres://fdbase:SuperSecret_PgPass%3A99%5C%21@pg-primary.internal:5432/fdbase_prod?sslmode=require"

	cmd, cleanup, err := buildPgDumpCommand(context.Background(), "/usr/bin/pg_dump", backupDir, dsn)
	if err != nil {
		t.Fatalf("buildPgDumpCommand: %v", err)
	}
	defer cleanup()

	// 1. argv MUST contain ZERO passwords or DSN credentials.
	for _, arg := range cmd.Args {
		if strings.Contains(arg, "SuperSecret") || strings.Contains(arg, "fdbase:") || strings.Contains(arg, "postgres://") {
			t.Fatalf("pg_dump argv leaked credentials or raw DSN: %q (all args: %v)", arg, cmd.Args)
		}
	}

	// 2. PGPASSFILE must exist with 0600 perms and hold escaped password; control-plane secrets must not be in cmd.Env.
	var pgPassFile string
	var pgDatabase string
	for _, kv := range cmd.Env {
		if strings.HasPrefix(kv, "FDBASE_MASTER_KEY=") || strings.HasPrefix(kv, "FDBASE_S3_SECRET_KEY=") {
			t.Fatalf("pg_dump env leaked control-plane secret: %s", kv)
		}
		if strings.HasPrefix(kv, "PGPASSWORD=") {
			t.Fatalf("expected PGPASSFILE instead of PGPASSWORD in env when password has no newlines")
		}
		if strings.HasPrefix(kv, "PGPASSFILE=") {
			pgPassFile = strings.TrimPrefix(kv, "PGPASSFILE=")
		}
		if strings.HasPrefix(kv, "PGDATABASE=") {
			pgDatabase = strings.TrimPrefix(kv, "PGDATABASE=")
		}
	}
	if pgPassFile == "" {
		t.Fatalf("expected PGPASSFILE in cmd.Env, got %v", cmd.Env)
	}
	if strings.Contains(pgDatabase, "SuperSecret") {
		t.Fatalf("PGDATABASE leaked password: %q", pgDatabase)
	}
	info, err := os.Lstat(pgPassFile)
	if err != nil {
		t.Fatalf("lstat PGPASSFILE: %v", err)
	}
	if perm := info.Mode().Perm(); perm != 0o600 {
		t.Fatalf("PGPASSFILE perm = %04o, want 0600", perm)
	}
	rawPass, err := os.ReadFile(pgPassFile)
	if err != nil {
		t.Fatalf("read PGPASSFILE: %v", err)
	}
	if !strings.Contains(string(rawPass), `SuperSecret_PgPass\:99\\!`) {
		t.Fatalf("PGPASSFILE content missing properly escaped password: %q", string(rawPass))
	}

	// 3. cleanup must remove the temp PGPASSFILE immediately.
	cleanup()
	if _, err := os.Lstat(pgPassFile); !os.IsNotExist(err) {
		t.Fatalf("expected cleanup() to remove PGPASSFILE %s, err=%v", pgPassFile, err)
	}
	_ = secretPass
}

func TestBackupCreatePgDumpExecHasZeroCredentialsInArgv(t *testing.T) {
	tmp := t.TempDir()
	argvLog := filepath.Join(tmp, "captured-argv.txt")
	fakePgDump := filepath.Join(tmp, "fake-pg-dump.sh")
	script := "#!/bin/sh\n" +
		"printf '%s\\n' \"$@\" > " + argvLog + "\n" +
		"test -n \"$PGPASSFILE\" && test -f \"$PGPASSFILE\" || exit 42\n" +
		"printf '%s\\n' '-- fake pg_dump ok'\n"
	if err := os.WriteFile(fakePgDump, []byte(script), 0o700); err != nil {
		t.Fatalf("write fake pg_dump: %v", err)
	}

	mgr, err := NewBackupManager(BackupConfig{
		DataDir:   filepath.Join(tmp, "data"),
		DirectDSN: "postgres://fdbase:TopSecretDBPass777@127.0.0.1:5435/fdbase?sslmode=disable",
		PgDumpBin: fakePgDump,
	})
	if err != nil {
		t.Fatalf("NewBackupManager: %v", err)
	}

	rec, err := mgr.CreateBackup(context.Background(), BackupOptions{
		Label:           "argv-scrub-test",
		RequireFullDump: true,
	})
	if err != nil {
		t.Fatalf("CreateBackup with fake pg_dump: %v", err)
	}
	if rec.Mode != BackupModePgDump {
		t.Fatalf("expected pg_dump mode, got %q", rec.Mode)
	}
	captured, err := os.ReadFile(argvLog)
	if err != nil {
		t.Fatalf("read captured argv: %v", err)
	}
	if strings.Contains(string(captured), "TopSecretDBPass777") || strings.Contains(string(captured), "postgres://") {
		t.Fatalf("fake pg_dump saw credentials in argv: %q", string(captured))
	}
}

func TestBackupVerifyAndDryRunRejectSymlinkEscape(t *testing.T) {
	dataDir := t.TempDir()
	mgr, err := NewBackupManager(BackupConfig{
		DataDir:   dataDir,
		PgDumpBin: "nonexistent-pg-dump-bin-17",
	})
	if err != nil {
		t.Fatalf("NewBackupManager: %v", err)
	}
	ctx := context.Background()
	rec, err := mgr.CreateBackup(ctx, BackupOptions{Label: "symlink-test"})
	if err != nil {
		t.Fatalf("CreateBackup: %v", err)
	}

	// Move the real backup outside backupDir and replace it with a symlink.
	origPath := filepath.Join(mgr.BackupDir(), rec.Filename)
	movedPath := filepath.Join(t.TempDir(), rec.Filename)
	rawArchive, err := os.ReadFile(origPath)
	if err != nil {
		t.Fatalf("read original archive: %v", err)
	}
	if err := os.WriteFile(movedPath, rawArchive, 0o600); err != nil {
		t.Fatalf("write moved archive: %v", err)
	}
	if err := os.Remove(origPath); err != nil {
		t.Fatalf("remove original archive: %v", err)
	}
	if err := os.Symlink(movedPath, origPath); err != nil {
		t.Fatalf("symlink archive: %v", err)
	}

	ver, err := mgr.VerifyBackup(ctx, rec.ID)
	if err != nil {
		t.Fatalf("VerifyBackup returned unexpected fatal err: %v", err)
	}
	if ver.Valid {
		t.Fatalf("VerifyBackup MUST reject symlinked archive outside os.Root, got Valid=true")
	}

	dry, err := mgr.DryRunRestore(ctx, rec.ID)
	if err != nil {
		t.Fatalf("DryRunRestore returned unexpected fatal err: %v", err)
	}
	if dry.Compatible {
		t.Fatalf("DryRunRestore MUST reject symlinked archive outside os.Root, got Compatible=true")
	}
}
