package ops

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func buildTestTarGz(t *testing.T, entries map[string][]byte) []byte {
	t.Helper()
	var buf bytes.Buffer
	gzw := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gzw)
	for name, data := range entries {
		hdr := &tar.Header{
			Name:    name,
			Mode:    0o600,
			Size:    int64(len(data)),
			ModTime: time.Date(2026, 6, 1, 0, 0, 0, 0, time.UTC),
		}
		if err := tw.WriteHeader(hdr); err != nil {
			t.Fatalf("WriteHeader(%s): %v", name, err)
		}
		if _, err := tw.Write(data); err != nil {
			t.Fatalf("Write(%s): %v", name, err)
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gzw.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestBackupManager_NilAndConfigValidation(t *testing.T) {
	ctx := context.Background()

	if _, err := NewBackupManager(BackupConfig{DataDir: "   "}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("NewBackupManager empty DataDir: expected ErrInvalidInput, got %v", err)
	}
	mgr, err := NewBackupManager(BackupConfig{DataDir: t.TempDir(), KeepLastN: -5, ExternalDBBackup: true})
	if err != nil {
		t.Fatalf("NewBackupManager: %v", err)
	}
	if mgr.keepLastN != 0 || !mgr.ExternalDBBackup() {
		t.Fatalf("expected keepLastN=0 and ExternalDBBackup=true, got keep=%d ext=%v", mgr.keepLastN, mgr.ExternalDBBackup())
	}

	// Nil receiver guards across all exported methods.
	var nilMgr *BackupManager
	if nilMgr.ExternalDBBackup() || nilMgr.BackupDir() != "" {
		t.Fatalf("nil BackupManager should return false/empty")
	}
	if ok, reason := nilMgr.CanCreateFullDump(); ok || reason == "" {
		t.Fatalf("nil CanCreateFullDump: got ok=%v reason=%q", ok, reason)
	}
	if _, err := nilMgr.CreateBackup(ctx, BackupOptions{}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("nil CreateBackup: expected ErrInvalidInput, got %v", err)
	}
	if _, err := nilMgr.ListBackups(ctx); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("nil ListBackups: expected ErrInvalidInput, got %v", err)
	}
	if err := nilMgr.DeleteBackup(ctx, "bkp_1"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("nil DeleteBackup: expected ErrInvalidInput, got %v", err)
	}
	if _, err := nilMgr.VerifyBackup(ctx, "bkp_1"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("nil VerifyBackup: expected ErrInvalidInput, got %v", err)
	}
	if _, err := nilMgr.DryRunRestore(ctx, "bkp_1"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("nil DryRunRestore: expected ErrInvalidInput, got %v", err)
	}

	// Context cancellation guards.
	cCtx, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := mgr.ListBackups(cCtx); !errors.Is(err, context.Canceled) {
		t.Fatalf("ListBackups cancelled: expected Canceled, got %v", err)
	}
	if err := mgr.DeleteBackup(cCtx, "bkp_1"); !errors.Is(err, context.Canceled) {
		t.Fatalf("DeleteBackup cancelled: expected Canceled, got %v", err)
	}
	if _, err := mgr.VerifyBackup(cCtx, "bkp_1"); !errors.Is(err, context.Canceled) {
		t.Fatalf("VerifyBackup cancelled: expected Canceled, got %v", err)
	}
	if _, err := mgr.DryRunRestore(cCtx, "bkp_1"); !errors.Is(err, context.Canceled) {
		t.Fatalf("DryRunRestore cancelled: expected Canceled, got %v", err)
	}
}

func TestBackup_ParseLibpqAndScrubPgDSN(t *testing.T) {
	// Empty & invalid URL.
	if _, _, _, err := scrubPgDSNForEnv("   "); err == nil {
		t.Fatal("expected error for empty DSN")
	}
	if _, _, _, err := scrubPgDSNForEnv("postgres://[::1"); err == nil {
		t.Fatal("expected error for malformed postgres URL")
	}

	// URL with query-param user & password (no userinfo) must scrub both from safeConn.
	safe, user, pw, err := scrubPgDSNForEnv("postgresql://127.0.0.1:5435/fdbox?user=alice&password=p@ss123&sslmode=disable")
	if err != nil {
		t.Fatalf("scrubPgDSNForEnv query params: %v", err)
	}
	if user != "alice" || pw != "p@ss123" || strings.Contains(safe, "p@ss123") || strings.Contains(safe, "alice") || !strings.Contains(safe, "sslmode=disable") {
		t.Fatalf("unexpected scrubbed URL: safe=%q user=%q pw=%q", safe, user, pw)
	}

	// URL with userinfo AND query password prefers userinfo password and still strips query password.
	safe2, user2, pw2, err := scrubPgDSNForEnv("postgres://bob:urlpw@127.0.0.1:5435/fdbox?password=qpw&user=quser")
	if err != nil {
		t.Fatalf("scrubPgDSNForEnv userinfo+query: %v", err)
	}
	if user2 != "bob" || pw2 != "urlpw" || strings.Contains(safe2, "urlpw") || strings.Contains(safe2, "qpw") {
		t.Fatalf("unexpected scrubbed URL2: safe=%q user=%q pw=%q", safe2, user2, pw2)
	}

	// Keyword/value libpq DSN with single-quoted escapes, unquoted escapes, spaces, empty value, and trailing malformed token.
	libpq := "  host=127.0.0.1 port = 5435 user='fd_user' password='s\\'e\\c ret' dbname=my\\ db application_name='app one' emptyval='' sslmode=disable trailing_no_eq"
	safeKV, userKV, pwKV, err := scrubPgDSNForEnv(libpq)
	if err != nil {
		t.Fatalf("scrubPgDSNForEnv libpq: %v", err)
	}
	if userKV != "fd_user" || pwKV != `s'ec ret` {
		t.Fatalf("unexpected libpq user/pw: user=%q pw=%q", userKV, pwKV)
	}
	if strings.Contains(safeKV, "password=") || strings.Contains(safeKV, "user=") || strings.Contains(safeKV, "fd_user") {
		t.Fatalf("credentials leaked into safeKV: %q", safeKV)
	}
	if !strings.Contains(safeKV, "host=127.0.0.1") || !strings.Contains(safeKV, "port=5435") ||
		!strings.Contains(safeKV, "dbname='my db'") || !strings.Contains(safeKV, "application_name='app one'") ||
		!strings.Contains(safeKV, "emptyval=''") {
		t.Fatalf("unexpected reconstructed safeKV: %q", safeKV)
	}

	// Verify parseLibpqKeyValues handles whitespace-only tail.
	pairs := parseLibpqKeyValues("  a=1   b='x\\\\y'   ")
	if len(pairs) != 2 || pairs[0].key != "a" || pairs[0].val != "1" || pairs[1].key != "b" || pairs[1].val != `x\y` {
		t.Fatalf("unexpected parseLibpqKeyValues result: %+v", pairs)
	}
}

func TestBackup_BuildPgDumpCommandAndRunFailure(t *testing.T) {
	t.Setenv("FDBASE_MASTER_KEY", "must-not-leak-to-pgdump")
	t.Setenv("DATABASE_URL", "postgres://leak:secret@127.0.0.1/db")

	scratch := t.TempDir()
	ctx := context.Background()

	// Invalid DSN returns error.
	if _, _, err := buildPgDumpCommand(ctx, "pg_dump", scratch, ""); err == nil {
		t.Fatal("expected error for empty DSN")
	}

	// Normal password creates 0600 PGPASSFILE and removes it on cleanup.
	cmd, cleanup, err := buildPgDumpCommand(ctx, "pg_dump", scratch, "postgres://alice:p%3Aw%5C1@127.0.0.1:5435/fdbox")
	if err != nil {
		t.Fatalf("buildPgDumpCommand: %v", err)
	}
	var passFile string
	for _, kv := range cmd.Env {
		if strings.HasPrefix(kv, "FDBASE_MASTER_KEY=") || strings.HasPrefix(kv, "DATABASE_URL=") {
			t.Fatalf("unrelated secret leaked into pg_dump env: %q", kv)
		}
		if strings.HasPrefix(kv, "PGPASSFILE=") {
			passFile = strings.TrimPrefix(kv, "PGPASSFILE=")
		}
	}
	if passFile == "" {
		t.Fatalf("expected PGPASSFILE in env, got %v", cmd.Env)
	}
	fi, err := os.Stat(passFile)
	if err != nil || fi.Mode().Perm() != 0o600 {
		t.Fatalf("expected 0600 pgpass file, stat=%v err=%v", fi, err)
	}
	rawPass, _ := os.ReadFile(passFile)
	if string(rawPass) != "*:*:*:*:p\\:w\\\\1\n" {
		t.Fatalf("unexpected escaped pgpass contents: %q", string(rawPass))
	}
	cleanup()
	if _, err := os.Stat(passFile); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected cleanup to remove PGPASSFILE, stat err=%v", err)
	}

	// Password containing newline falls back to PGPASSWORD env (never PGPASSFILE).
	cmdNL, cleanupNL, err := buildPgDumpCommand(ctx, "pg_dump", scratch, "host=127.0.0.1 user=u password='line1\nline2' dbname=d")
	if err != nil {
		t.Fatalf("buildPgDumpCommand newline pw: %v", err)
	}
	defer cleanupNL()
	foundPGPassword := false
	for _, kv := range cmdNL.Env {
		if strings.HasPrefix(kv, "PGPASSFILE=") {
			t.Fatalf("newline password must not use PGPASSFILE")
		}
		if kv == "PGPASSWORD=line1\nline2" {
			foundPGPassword = true
		}
	}
	if !foundPGPassword {
		t.Fatalf("expected PGPASSWORD env for newline password, got %v", cmdNL.Env)
	}

	// Failing fake pg_dump script: stderr DSN is redacted and temp file cleaned up.
	failBin := filepath.Join(t.TempDir(), "fail-pg-dump.sh")
	if err := os.WriteFile(failBin, []byte("#!/bin/sh\necho 'fatal: postgres://admin:topsecret@127.0.0.1:5435/db' >&2\nexit 1\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	mgr, err := NewBackupManager(BackupConfig{
		DataDir:   t.TempDir(),
		DirectDSN: "postgres://admin:topsecret@127.0.0.1:5435/db",
		PgDumpBin: failBin,
	})
	if err != nil {
		t.Fatal(err)
	}
	_, dumpErr := mgr.runPgDumpToTemp(ctx, failBin)
	if dumpErr == nil {
		t.Fatal("expected runPgDumpToTemp error for failing pg_dump")
	}
	if strings.Contains(dumpErr.Error(), "topsecret") {
		t.Fatalf("DSN secret leaked in runPgDumpToTemp error: %v", dumpErr)
	}
}

func TestBackup_InspectArchiveTarGz_EdgeCases(t *testing.T) {
	// 1. Corrupt gzip stream.
	if _, err := inspectArchiveTarGz(bytes.NewReader([]byte("not-gzip"))); err == nil || !strings.Contains(err.Error(), "corrupt gzip") {
		t.Fatalf("expected corrupt gzip error, got %v", err)
	}

	// 2. Corrupt tar stream inside valid gzip.
	var badTar bytes.Buffer
	gzw := gzip.NewWriter(&badTar)
	_, _ = gzw.Write([]byte("definitely-not-a-valid-tar-header-payload-1234567890"))
	_ = gzw.Close()
	if _, err := inspectArchiveTarGz(&badTar); err == nil || !strings.Contains(err.Error(), "corrupt tar") {
		t.Fatalf("expected corrupt tar error, got %v", err)
	}

	// 3. Path traversal entry.
	trav := buildTestTarGz(t, map[string][]byte{"../evil.txt": []byte("x")})
	if _, err := inspectArchiveTarGz(bytes.NewReader(trav)); err == nil || !strings.Contains(err.Error(), "unsafe archive entry") {
		t.Fatalf("expected unsafe entry error, got %v", err)
	}

	// 4. Archive containing .master.key.
	withKey := buildTestTarGz(t, map[string][]byte{"nested/.master.key": []byte("secret")})
	if _, err := inspectArchiveTarGz(bytes.NewReader(withKey)); err == nil || !strings.Contains(err.Error(), ".master.key") {
		t.Fatalf("expected .master.key security violation error, got %v", err)
	}

	// 5. Invalid JSON in manifest.json.
	badJSON := buildTestTarGz(t, map[string][]byte{"manifest.json": []byte("{invalid")})
	if _, err := inspectArchiveTarGz(bytes.NewReader(badJSON)); err == nil || !strings.Contains(err.Error(), "invalid manifest.json") {
		t.Fatalf("expected invalid manifest.json error, got %v", err)
	}

	// 6. Missing manifest.json.
	noManifest := buildTestTarGz(t, map[string][]byte{"schema_snapshot.json": []byte("{}")})
	if _, err := inspectArchiveTarGz(bytes.NewReader(noManifest)); err == nil || !strings.Contains(err.Error(), "missing manifest.json") {
		t.Fatalf("expected missing manifest.json error, got %v", err)
	}

	// 7. Unsupported format.
	badFmtBytes, _ := json.Marshal(backupArchiveManifest{Format: "unknown/v99"})
	badFmt := buildTestTarGz(t, map[string][]byte{"manifest.json": badFmtBytes})
	if _, err := inspectArchiveTarGz(bytes.NewReader(badFmt)); err == nil || !strings.Contains(err.Error(), "unsupported backup format") {
		t.Fatalf("expected unsupported backup format error, got %v", err)
	}
}

func TestBackup_SafeFileDefensesAndVerifyDryRunEdges(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	mgr, err := NewBackupManager(BackupConfig{DataDir: dataDir, ExternalDBBackup: true})
	if err != nil {
		t.Fatal(err)
	}

	// validateSafeFilename rejects reserved names, traversal, slashes, NUL byte.
	for _, bad := range []string{"", "..", "a/b", `a\b`, "a\x00b", ".master.key", backupManifestFileName} {
		if _, err := mgr.validateSafeFilename(bad); !errors.Is(err, ErrInvalidInput) {
			t.Errorf("validateSafeFilename(%q): expected ErrInvalidInput, got %v", bad, err)
		}
		if _, err := mgr.resolveSafeFile(bad); !errors.Is(err, ErrInvalidInput) {
			t.Errorf("resolveSafeFile(%q): expected ErrInvalidInput, got %v", bad, err)
		}
		if err := mgr.removeSafeFile(bad); !errors.Is(err, ErrInvalidInput) {
			t.Errorf("removeSafeFile(%q): expected ErrInvalidInput, got %v", bad, err)
		}
	}

	// Symlink and directory inside backupDir must be rejected by openSafeFile.
	outsideFile := filepath.Join(t.TempDir(), "outside.txt")
	if err := os.WriteFile(outsideFile, []byte("secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outsideFile, filepath.Join(mgr.BackupDir(), "evil-link.tar.gz")); err != nil {
		t.Fatal(err)
	}
	if _, _, err := mgr.openSafeFile("evil-link.tar.gz"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected openSafeFile to reject symlink with ErrInvalidInput, got %v", err)
	}
	if err := os.Mkdir(filepath.Join(mgr.BackupDir(), "subdir.tar.gz"), 0o700); err != nil {
		t.Fatal(err)
	}
	if _, _, err := mgr.openSafeFile("subdir.tar.gz"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected openSafeFile to reject directory with ErrInvalidInput, got %v", err)
	}

	// Create an external_pitr backup and test DryRunRestore with nil pool + external_pitr warning.
	rec, err := mgr.CreateBackup(ctx, BackupOptions{
		Label:           strings.Repeat("a", 150) + "\x00\x07",
		RequireFullDump: true,
	})
	if err != nil {
		t.Fatalf("CreateBackup external_pitr: %v", err)
	}
	if rec.Mode != BackupModeExternalPITR || len(rec.Label) != maxBackupLabelLen {
		t.Fatalf("unexpected external_pitr record: mode=%q labelLen=%d", rec.Mode, len(rec.Label))
	}
	dryNoPool, err := mgr.DryRunRestore(ctx, rec.ID)
	if err != nil || !dryNoPool.Compatible {
		t.Fatalf("DryRunRestore external_pitr: report=%+v err=%v", dryNoPool, err)
	}
	warningsJoined := strings.Join(dryNoPool.Warnings, " | ")
	if !strings.Contains(warningsJoined, "external_pitr") || !strings.Contains(warningsJoined, "no live database pool") {
		t.Fatalf("expected external_pitr + no-pool warnings, got %+v", dryNoPool.Warnings)
	}

	// VerifyBackup: size mismatch with matching SHA256 (edit index SizeBytes).
	mgr.mu.Lock()
	idx, err := mgr.loadIndexLocked()
	if err != nil {
		mgr.mu.Unlock()
		t.Fatal(err)
	}
	origSize := idx.Backups[0].SizeBytes
	idx.Backups[0].SizeBytes = origSize + 10
	if err := mgr.saveIndexLocked(idx); err != nil {
		mgr.mu.Unlock()
		t.Fatal(err)
	}
	mgr.mu.Unlock()

	verSize, err := mgr.VerifyBackup(ctx, rec.ID)
	if err != nil || verSize.Valid || !strings.Contains(verSize.Error, "size mismatch") {
		t.Fatalf("expected size mismatch verification failure, got ver=%+v err=%v", verSize, err)
	}

	// VerifyBackup: valid SHA256 + matching size, but corrupt archive contents -> inspectArchiveTarGz fails.
	badBytes := []byte("corrupt-archive-bytes")
	badSum := sha256.Sum256(badBytes)
	if err := os.WriteFile(filepath.Join(mgr.BackupDir(), rec.Filename), badBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	mgr.mu.Lock()
	idx.Backups[0].SHA256 = hex.EncodeToString(badSum[:])
	idx.Backups[0].SizeBytes = int64(len(badBytes))
	if err := mgr.saveIndexLocked(idx); err != nil {
		mgr.mu.Unlock()
		t.Fatal(err)
	}
	mgr.mu.Unlock()

	verCorrupt, err := mgr.VerifyBackup(ctx, rec.ID)
	if err != nil || verCorrupt.Valid || !verCorrupt.SHA256Match || !strings.Contains(verCorrupt.Error, "corrupt gzip") {
		t.Fatalf("expected corrupt gzip failure after sha256 match, got ver=%+v err=%v", verCorrupt, err)
	}

	// VerifyBackup: missing archive file on disk.
	if err := os.Remove(filepath.Join(mgr.BackupDir(), rec.Filename)); err != nil {
		t.Fatal(err)
	}
	verMissing, err := mgr.VerifyBackup(ctx, rec.ID)
	if err != nil || verMissing.Valid || !strings.Contains(verMissing.Error, "open backup archive") {
		t.Fatalf("expected open backup archive failure, got ver=%+v err=%v", verMissing, err)
	}

	// DeleteBackup succeeds even when archive file is already gone, and removes index entry.
	if err := mgr.DeleteBackup(ctx, rec.ID); err != nil {
		t.Fatalf("DeleteBackup missing file: %v", err)
	}
	if err := mgr.DeleteBackup(ctx, rec.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("DeleteBackup second time: expected ErrNotFound, got %v", err)
	}

	// Corrupt backup-manifest.json surfaces parse error on ListBackups.
	if err := os.WriteFile(mgr.indexPath(), []byte("{not-json"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.ListBackups(ctx); err == nil {
		t.Fatal("expected error reading corrupt backup-manifest.json")
	}

	// sortBackupsNewestFirst tie-break on identical CreatedAt.
	ts := time.Date(2026, 6, 1, 0, 0, 0, 0, time.UTC)
	items := []BackupRecord{{ID: "bkp_a", CreatedAt: ts}, {ID: "bkp_z", CreatedAt: ts}}
	sortBackupsNewestFirst(items)
	if items[0].ID != "bkp_z" || items[1].ID != "bkp_a" {
		t.Fatalf("expected ID descending tie-break, got %+v", items)
	}
}

func TestBackup_PG17_DryRunRestoreVersionMismatchAndMissingTables(t *testing.T) {
	pool, _ := openTempAuditPG(t)
	ctx := context.Background()
	dataDir := t.TempDir()
	mgr, err := NewBackupManager(BackupConfig{DataDir: dataDir, Pool: pool})
	if err != nil {
		t.Fatal(err)
	}

	addArchive := func(id string, pgMajor int, tables []string) {
		t.Helper()
		tbls := make([]backupTableSnapshot, 0, len(tables))
		for _, name := range tables {
			tbls = append(tbls, backupTableSnapshot{Schema: "public", Name: name})
		}
		mBytes, err := json.Marshal(backupArchiveManifest{
			Format:         backupArchiveFormat,
			BackupID:       id,
			Mode:           BackupModePgDump,
			CreatedAt:      time.Now().UTC(),
			PGMajorVersion: pgMajor,
			Tables:         tbls,
		})
		if err != nil {
			t.Fatal(err)
		}
		archive := buildTestTarGz(t, map[string][]byte{"manifest.json": mBytes})
		sum := sha256.Sum256(archive)
		fname := id + ".tar.gz"
		if err := os.WriteFile(filepath.Join(mgr.BackupDir(), fname), archive, 0o600); err != nil {
			t.Fatal(err)
		}
		mgr.mu.Lock()
		idx, err := mgr.loadIndexLocked()
		if err != nil {
			mgr.mu.Unlock()
			t.Fatal(err)
		}
		idx.Backups = append(idx.Backups, BackupRecord{
			ID:             id,
			Filename:       fname,
			Format:         backupArchiveFormat,
			Mode:           BackupModePgDump,
			SHA256:         hex.EncodeToString(sum[:]),
			SizeBytes:      int64(len(archive)),
			PGMajorVersion: pgMajor,
			CreatedAt:      time.Now().UTC(),
		})
		if err := mgr.saveIndexLocked(idx); err != nil {
			mgr.mu.Unlock()
			t.Fatal(err)
		}
		mgr.mu.Unlock()
	}

	// Newer PG major (99 > 17) -> incompatible downgrade + missing table detected.
	addArchive("bkp_pg99_1", 99, []string{"organizations", "nonexistent_future_table"})
	repFuture, err := mgr.DryRunRestore(ctx, "bkp_pg99_1")
	if err != nil {
		t.Fatalf("DryRunRestore pg99: %v", err)
	}
	if repFuture.Compatible || !strings.Contains(strings.Join(repFuture.Warnings, " "), "cannot downgrade") {
		t.Fatalf("expected incompatible downgrade report, got %+v", repFuture)
	}
	if len(repFuture.MissingInTarget) != 1 || repFuture.MissingInTarget[0] != "nonexistent_future_table" {
		t.Fatalf("expected missing table reported, got %+v", repFuture.MissingInTarget)
	}

	// Older PG major (14 < 17) -> compatible with schema compatibility warning.
	addArchive("bkp_pg14_1", 14, []string{"organizations"})
	repOld, err := mgr.DryRunRestore(ctx, "bkp_pg14_1")
	if err != nil {
		t.Fatalf("DryRunRestore pg14: %v", err)
	}
	if !repOld.Compatible || !strings.Contains(strings.Join(repOld.Warnings, " "), "older than target") {
		t.Fatalf("expected compatible older-major warning, got %+v", repOld)
	}
}
