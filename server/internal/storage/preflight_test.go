package storage

import (
	"context"
	"io/fs"
	"strings"
	"testing"
)

func TestPreflightCapabilitiesAndHelpers(t *testing.T) {
	if HasPGVector(context.Background(), nil) {
		t.Fatalf("HasPGVector(nil) should be false")
	}
	caps := DetectCapabilities(context.Background(), nil)
	if caps.PGVector || caps.PGVectorAvailable || caps.PGVectorVersion != "" {
		t.Fatalf("unexpected nil capabilities: %+v", caps)
	}

	repNoVec := MigrateCheckReport{
		OK:           true,
		Capabilities: DatabaseCapabilities{PGVector: false},
	}
	if repNoVec.HasPGVector() {
		t.Fatalf("expected HasPGVector()=false when pgvector absent")
	}

	repWithVec := MigrateCheckReport{
		OK:           true,
		Capabilities: DatabaseCapabilities{PGVector: true, PGVectorVersion: "0.8.0"},
	}
	if !repWithVec.HasPGVector() {
		t.Fatalf("expected HasPGVector()=true when Capabilities.PGVector=true")
	}

	repLegacyFlag := MigrateCheckReport{
		OK:                       true,
		VectorExtensionInstalled: true,
	}
	if !repLegacyFlag.HasPGVector() {
		t.Fatalf("expected HasPGVector()=true when VectorExtensionInstalled=true")
	}
}

func TestMigrations0001And0002_PG17NoPGVectorAndNoTxDirectives(t *testing.T) {
	files := EmbeddedCoreMigrations()
	if len(files) < 2 {
		t.Fatalf("expected >= 2 embedded core migrations, got %v", files)
	}
	if files[0] != "0001_init.sql" || files[1] != "0002_perf_and_kernel_detach.sql" {
		t.Fatalf("unexpected core migrations order: %v", files)
	}

	initSQLBytes, err := fs.ReadFile(migrationsFS, "migrations/0001_init.sql")
	if err != nil {
		t.Fatalf("read 0001_init.sql: %v", err)
	}
	initSQL := string(initSQLBytes)
	if !strings.Contains(initSQL, "pg_available_extensions WHERE name = 'vector'") {
		t.Fatalf("0001_init.sql must guard pgvector extension creation against pg_available_extensions")
	}
	if !strings.Contains(initSQL, "pg_extension WHERE extname = 'vector'") {
		t.Fatalf("0001_init.sql must conditionally type document_chunks.embedding when pgvector is absent")
	}

	perfSQLBytes, err := fs.ReadFile(migrationsFS, "migrations/0002_perf_and_kernel_detach.sql")
	if err != nil {
		t.Fatalf("read 0002_perf_and_kernel_detach.sql: %v", err)
	}
	perfSQL := string(perfSQLBytes)
	directives := ParseMigrationDirectives(perfSQL)
	if !directives.NoTx {
		t.Fatalf("0002_perf_and_kernel_detach.sql must declare -- fdbase:no-tx")
	}
	if violations := LintMigrationSQL("0002_perf_and_kernel_detach.sql", perfSQL); len(violations) > 0 {
		t.Fatalf("0002_perf_and_kernel_detach.sql lint violations: %v", violations)
	}

	idxNames := extractConcurrentIndexNames(perfSQL)
	wantIndexes := map[string]bool{
		"idx_tr_space_updated_active":      false,
		"idx_tr_search_tsv_gin":            false,
		"idx_table_record_revisions_table": false,
	}
	for _, name := range idxNames {
		if _, ok := wantIndexes[name]; ok {
			wantIndexes[name] = true
		}
	}
	for name, seen := range wantIndexes {
		if !seen {
			t.Errorf("expected concurrent index %q in 0002_perf_and_kernel_detach.sql (found: %v)", name, idxNames)
		}
	}
}

func TestBuildTableRecordFTSPrefixQuery(t *testing.T) {
	cases := []struct {
		in   string
		want string
	}{
		{"SKU-001", "sku:* & 001:*"},
		{"  invoice   2026  ", "invoice:* & 2026:*"},
		{"!!!---", ""},
		{"出口报价单 2026", "出口报价单:* & 2026:*"},
	}
	for _, tc := range cases {
		if got := BuildTableRecordFTSPrefixQuery(tc.in); got != tc.want {
			t.Errorf("BuildTableRecordFTSPrefixQuery(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}
