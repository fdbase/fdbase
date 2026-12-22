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
