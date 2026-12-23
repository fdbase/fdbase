package main

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestUpdaterPgDumpScrubsCredentialsFromArgv(t *testing.T) {
	t.Setenv("FDBASE_MASTER_KEY", "updater-must-not-leak-master-key")
	t.Setenv("FDBASE_CLUSTER_SECRET", "updater-must-not-leak-cluster")

	backupDir := t.TempDir()
	outFile := filepath.Join(backupDir, "pre-upgrade.sql")
	dsn := "postgres://fdbase:UpdaterSecret%3APass%5C42@127.0.0.1:5435/fdbase?sslmode=require"

	cmd, cleanup, err := buildUpdaterPgDumpCommand(context.Background(), "/usr/bin/pg_dump", backupDir, outFile, dsn, 10001, 10001)
	if err != nil {
		t.Fatalf("buildUpdaterPgDumpCommand: %v", err)
	}
	defer cleanup()

	// 1. argv MUST contain zero passwords, usernames, or postgres:// URIs.
	for _, arg := range cmd.Args {
		if strings.Contains(arg, "UpdaterSecret") || strings.Contains(arg, "postgres://") || strings.Contains(arg, "fdbase:") {
			t.Fatalf("updater pg_dump argv leaked credentials: %q (args=%v)", arg, cmd.Args)
		}
	}

	// 2. PGPASSFILE must be 0600 with escaped password, and control-plane env secrets excluded.
	var pgPassFile, pgDatabase, pgUser string
	for _, kv := range cmd.Env {
		if strings.HasPrefix(kv, "FDBASE_MASTER_KEY=") || strings.HasPrefix(kv, "FDBASE_CLUSTER_SECRET=") {
			t.Fatalf("updater pg_dump env leaked control-plane secret: %s", kv)
		}
		if strings.HasPrefix(kv, "PGPASSWORD=") {
			t.Fatalf("expected PGPASSFILE instead of PGPASSWORD in cmd.Env")
		}
		if strings.HasPrefix(kv, "PGPASSFILE=") {
			pgPassFile = strings.TrimPrefix(kv, "PGPASSFILE=")
		}
		if strings.HasPrefix(kv, "PGDATABASE=") {
			pgDatabase = strings.TrimPrefix(kv, "PGDATABASE=")
		}
		if strings.HasPrefix(kv, "PGUSER=") {
			pgUser = strings.TrimPrefix(kv, "PGUSER=")
		}
	}
	if pgPassFile == "" || pgUser != "fdbase" {
		t.Fatalf("unexpected pg env: PGPASSFILE=%q PGUSER=%q", pgPassFile, pgUser)
	}
	if strings.Contains(pgDatabase, "UpdaterSecret") {
		t.Fatalf("PGDATABASE leaked password: %q", pgDatabase)
	}
	info, err := os.Lstat(pgPassFile)
	if err != nil {
		t.Fatalf("lstat PGPASSFILE: %v", err)
	}
	if perm := info.Mode().Perm(); perm != 0o600 {
		t.Fatalf("PGPASSFILE perm = %04o, want 0600", perm)
	}
	raw, err := os.ReadFile(pgPassFile)
	if err != nil {
		t.Fatalf("read PGPASSFILE: %v", err)
	}
	if !strings.Contains(string(raw), `UpdaterSecret\:Pass\\42`) {
		t.Fatalf("PGPASSFILE missing escaped password: %q", string(raw))
	}

	// 3. cleanup removes ephemeral PGPASSFILE.
	cleanup()
	if _, err := os.Lstat(pgPassFile); !os.IsNotExist(err) {
		t.Fatalf("expected cleanup() to remove PGPASSFILE %s, err=%v", pgPassFile, err)
	}
}
