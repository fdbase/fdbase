package storage

import (
	"context"
	"io/fs"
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

func TestCoreMigrationsOrderAndPureKernelPlaceholders(t *testing.T) {
	files := EmbeddedCoreMigrations()
	if len(files) < 16 {
		t.Fatalf("expected >= 16 embedded core migrations, got %v", files)
	}
	if files[0] != "0001_init.sql" || files[1] != "0002_perf_and_kernel_detach.sql" || files[len(files)-1] < "0018_fitout_day2_ledger.sql" {
		t.Fatalf("unexpected core migrations order: %v", files)
	}
	for i := 1; i < len(files); i++ {
		if files[i] <= files[i-1] {
			t.Fatalf("non-monotonic core migrations order at %d: %q <= %q", i, files[i], files[i-1])
		}
	}

	for _, name := range files {
		raw, err := fs.ReadFile(migrationsFS, "migrations/"+name)
		if err != nil {
			t.Fatalf("read %s: %v", name, err)
		}
		if violations := LintMigrationSQL(name, string(raw)); len(violations) > 0 {
			t.Fatalf("%s lint violations: %v", name, violations)
		}
	}
}
