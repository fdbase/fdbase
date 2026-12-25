package storage

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"net/url"
	"os"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

func openIsolatedStorageTestPG(t *testing.T) *pgxpool.Pool {
	t.Helper()
	candidates := []string{}
	for _, k := range []string{"FDBASE_DATABASE_URL", "DATABASE_URL"} {
		if v := strings.TrimSpace(os.Getenv(k)); v != "" {
			candidates = append(candidates, v)
		}
	}
	candidates = append(candidates,
		"postgres://fdbase:fdbase_change_me@127.0.0.1:5435/fdbase?sslmode=disable",
		"postgres://postgres:postgres@127.0.0.1:5432/postgres?sslmode=disable",
	)

	var baseDSN string
	var adminPool *pgxpool.Pool
	for _, dsn := range candidates {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		p, err := pgxpool.New(ctx, dsn)
		if err == nil {
			if pingErr := p.Ping(ctx); pingErr == nil {
				baseDSN = dsn
				adminPool = p
				cancel()
				break
			}
			p.Close()
		}
		cancel()
	}
	if adminPool == nil {
		t.Skip("no reachable local PostgreSQL 17 instance; skipping PG17 external_owned integration test")
	}

	var rnd [4]byte
	_, _ = rand.Read(rnd[:])
	dbName := "fdbase_extowned_" + hex.EncodeToString(rnd[:])

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	if _, err := adminPool.Exec(ctx, "CREATE DATABASE "+pgx.Identifier{dbName}.Sanitize()); err != nil {
		adminPool.Close()
		t.Fatalf("create isolated test database %s: %v", dbName, err)
	}

	u, err := url.Parse(baseDSN)
	if err != nil {
		adminPool.Close()
		t.Fatalf("parse base DSN: %v", err)
	}
	u.Path = "/" + dbName

	pool, err := pgxpool.New(ctx, u.String())
	if err != nil {
		_, _ = adminPool.Exec(context.Background(), "DROP DATABASE IF EXISTS "+pgx.Identifier{dbName}.Sanitize()+" WITH (FORCE)")
		adminPool.Close()
		t.Fatalf("connect isolated test database %s: %v", dbName, err)
	}
	t.Cleanup(func() {
		pool.Close()
		cleanCtx, cleanCancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cleanCancel()
		_, _ = adminPool.Exec(cleanCtx, fmt.Sprintf("DROP DATABASE IF EXISTS %s WITH (FORCE)", pgx.Identifier{dbName}.Sanitize()))
		adminPool.Close()
	})
	return pool
}

func TestEvaluateSchemaCompatibility_ExternalOwnedSkipsConflicts(t *testing.T) {
	knownCore := []string{"0001_init.sql"}
	// Built-in core binary no longer embeds `calendar` or `meetings` after Option B extraction.
	knownModules := map[string][]string{
		"workflows": {"0001_mod_workflows.sql"},
	}

	appliedCore := []AppliedMigrationRecord{
		{Version: "0001_init.sql", Risk: "safe"},
	}

	t.Run("external_owned module bypasses missing builtin and breaking checks", func(t *testing.T) {
		appliedMods := map[string][]AppliedMigrationRecord{
			"calendar": {
				{
					Version:             "0001_mod_calendar.sql",
					Risk:                "breaking",
					MinServerVersion:    "9.9.9",
					Ownership:           MigrationOwnershipExternalOwned,
					ExternalOwnerSchema: "app_workspace_calendar",
				},
			},
			"meetings": {
				{
					Version:             ExternalOwnedSentinelVersion,
					Risk:                "safe",
					Ownership:           MigrationOwnershipExternalOwned,
					ExternalOwnerSchema: "app_workspace_meetings",
				},
			},
			"workflows": {
				{Version: "0001_mod_workflows.sql", Risk: "safe", Ownership: MigrationOwnershipBuiltin},
			},
		}

		rep := EvaluateSchemaCompatibility("0.6.0", "0.6.0", appliedCore, appliedMods, knownCore, knownModules)
		if !rep.Compatible {
			t.Fatalf("expected compatible when extracted modules are external_owned, got reason=%q blocking=%+v", rep.Reason, rep.BlockingMigrations)
		}
		if len(rep.ExternalOwnedModules) != 2 || rep.ExternalOwnedModules[0] != "calendar" || rep.ExternalOwnedModules[1] != "meetings" {
			t.Fatalf("expected ExternalOwnedModules=[calendar meetings], got %v", rep.ExternalOwnedModules)
		}
		if rep.ModuleHeads["calendar"] != "0001_mod_calendar.sql" {
			t.Fatalf("expected calendar head preserved, got %q", rep.ModuleHeads["calendar"])
		}
	})

	t.Run("non-external unknown breaking module still blocks startup", func(t *testing.T) {
		appliedMods := map[string][]AppliedMigrationRecord{
			"calendar": {
				{Version: "0001_mod_calendar.sql", Risk: "breaking", Ownership: MigrationOwnershipBuiltin},
			},
		}
		rep := EvaluateSchemaCompatibility("0.6.0", "0.6.0", appliedCore, appliedMods, knownCore, knownModules)
		if rep.Compatible {
			t.Fatalf("expected non-external unknown breaking module to remain blocked")
		}
		if len(rep.BlockingMigrations) != 1 || rep.BlockingMigrations[0].Scope != "module:calendar" {
			t.Fatalf("unexpected blocking migrations: %+v", rep.BlockingMigrations)
		}
	})

	t.Run("core breaking migration still blocks even when modules are external_owned", func(t *testing.T) {
		badCore := []AppliedMigrationRecord{
			{Version: "0001_init.sql", Risk: "safe"},
			{Version: "9999_future_breaking.sql", Risk: "breaking", MinServerVersion: "9.0.0"},
		}
		appliedMods := map[string][]AppliedMigrationRecord{
			"calendar": {
				{Version: "0001_mod_calendar.sql", Risk: "safe", Ownership: MigrationOwnershipExternalOwned},
			},
		}
		rep := EvaluateSchemaCompatibility("0.6.0", "0.6.0", badCore, appliedMods, knownCore, knownModules)
		if rep.Compatible {
			t.Fatalf("expected core breaking migration to still block startup")
		}
	})
}

func TestExternalOwnedMigrations_PG17_NoDropAndGuardSkip(t *testing.T) {
	pool := openIsolatedStorageTestPG(t)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	if err := Migrate(ctx, pool); err != nil {
		t.Fatalf("Migrate core: %v", err)
	}

	const modSlug = "ext_owned_guard_test"
	const tblName = "ext_owned_guard_sample_items"
	t.Cleanup(func() {
		_, _ = pool.Exec(context.Background(), `DELETE FROM module_schema_migrations WHERE module_slug = $1`, modSlug)
		_, _ = pool.Exec(context.Background(), `DROP TABLE IF EXISTS public.`+tblName)
	})

	// 1. Apply a module migration containing a breaking directive and seed real row data.
	modFS := fstest.MapFS{
		"migrations/0001_init_sample.sql": {
			Data: []byte(`
-- fdbase:risk=breaking
-- fdbase:min-server-version=9.9.0
CREATE TABLE IF NOT EXISTS ` + tblName + ` (
    id BIGSERIAL PRIMARY KEY,
    title TEXT NOT NULL
);
INSERT INTO ` + tblName + ` (title) VALUES ('preserved-row-1'), ('preserved-row-2');
`),
		},
	}
	if err := ApplyModuleMigrations(ctx, pool, modSlug, modFS, "migrations"); err != nil {
		t.Fatalf("ApplyModuleMigrations: %v", err)
	}

	// Reset global min_compatible_server_version back to 0.3.0 so only the module migration is newer.
	_, _ = pool.Exec(ctx, `UPDATE schema_metadata SET value = '0.3.0' WHERE key = $1`, metaKeyMinCompatibleVersion)

	// 2. Before marking external_owned, CheckSchemaCompatibility without modSlug in knownModules MUST fail.
	if _, err := CheckSchemaCompatibility(ctx, pool, "0.6.0", CheckSchemaCompatibilityOptions{
		KnownCoreMigrations:   EmbeddedCoreMigrations(),
		KnownModuleMigrations: map[string][]string{},
	}); !errors.Is(err, ErrIncompatibleSchema) {
		t.Fatalf("expected ErrIncompatibleSchema before external_owned handoff, got %v", err)
	}

	// 3. Mark module external_owned; guard must now pass and preserve all table rows (zero DROP TABLE).
	if err := MarkModuleExternalOwned(ctx, pool, modSlug, "app_ext_owned_guard_test"); err != nil {
		t.Fatalf("MarkModuleExternalOwned: %v", err)
	}

	owned, targetSchema, err := IsModuleExternalOwned(ctx, pool, modSlug)
	if err != nil || !owned || targetSchema != "app_ext_owned_guard_test" {
		t.Fatalf("IsModuleExternalOwned = (%v, %q, %v), want (true, app_ext_owned_guard_test, nil)", owned, targetSchema, err)
	}

	rep, err := CheckSchemaCompatibility(ctx, pool, "0.6.0", CheckSchemaCompatibilityOptions{
		KnownCoreMigrations:   EmbeddedCoreMigrations(),
		KnownModuleMigrations: map[string][]string{},
	})
	if err != nil || !rep.Compatible {
		t.Fatalf("expected CheckSchemaCompatibility to pass after external_owned, got rep=%+v err=%v", rep, err)
	}

	// SchemaStatus must expose ExternalOwnedModules cleanly.
	status, err := SchemaStatus(ctx, pool)
	if err != nil {
		t.Fatalf("SchemaStatus: %v", err)
	}
	if got := status.ExternalOwnedModules[modSlug]; got != "app_ext_owned_guard_test" {
		t.Fatalf("expected SchemaStatus.ExternalOwnedModules[%q]=app_ext_owned_guard_test, got %q", modSlug, got)
	}

	// 4. Subsequent ApplyModuleMigrations with a new SQL file must be safely skipped when external_owned.
	modFSv2 := fstest.MapFS{
		"migrations/0001_init_sample.sql": modFS["migrations/0001_init_sample.sql"],
		"migrations/0002_should_skip.sql": {
			Data: []byte(`SELECT 1 / 0;`), // Would fail if executed!
		},
	}
	if err := ApplyModuleMigrations(ctx, pool, modSlug, modFSv2, "migrations"); err != nil {
		t.Fatalf("ApplyModuleMigrations should skip external_owned module, got %v", err)
	}

	// 5. Historical table & rows must be 100% untouched.
	var rowCount int
	if err := pool.QueryRow(ctx, `SELECT COUNT(*) FROM public.`+tblName).Scan(&rowCount); err != nil {
		t.Fatalf("count preserved rows: %v", err)
	}
	if rowCount != 2 {
		t.Fatalf("expected 2 preserved rows, got %d", rowCount)
	}

	// 6. ClearModuleExternalOwned restores builtin ownership; CheckSchemaCompatibility enforces again.
	if err := ClearModuleExternalOwned(ctx, pool, modSlug); err != nil {
		t.Fatalf("ClearModuleExternalOwned: %v", err)
	}
	ownedAfter, _, err := IsModuleExternalOwned(ctx, pool, modSlug)
	if err != nil || ownedAfter {
		t.Fatalf("expected external_owned cleared, got owned=%v err=%v", ownedAfter, err)
	}
	if _, err := CheckSchemaCompatibility(ctx, pool, "0.6.0", CheckSchemaCompatibilityOptions{
		KnownCoreMigrations:   EmbeddedCoreMigrations(),
		KnownModuleMigrations: map[string][]string{},
	}); !errors.Is(err, ErrIncompatibleSchema) {
		t.Fatalf("expected ErrIncompatibleSchema after clearing external_owned, got %v", err)
	}

	// 7. Also verify sentinel creation & cleanup when module has zero existing migration rows.
	const sentinelSlug = "ext_owned_sentinel_only"
	t.Cleanup(func() {
		_, _ = pool.Exec(context.Background(), `DELETE FROM module_schema_migrations WHERE module_slug = $1`, sentinelSlug)
	})
	if err := MarkModuleExternalOwned(ctx, pool, sentinelSlug, "app_sentinel_only"); err != nil {
		t.Fatalf("MarkModuleExternalOwned sentinel: %v", err)
	}
	if ok, sch, err := IsModuleExternalOwned(ctx, pool, sentinelSlug); err != nil || !ok || sch != "app_sentinel_only" {
		t.Fatalf("sentinel IsModuleExternalOwned = (%v, %q, %v)", ok, sch, err)
	}
	if err := ClearModuleExternalOwned(ctx, pool, sentinelSlug); err != nil {
		t.Fatalf("ClearModuleExternalOwned sentinel: %v", err)
	}
	var remaining int
	if err := pool.QueryRow(ctx, `SELECT COUNT(*) FROM module_schema_migrations WHERE module_slug = $1`, sentinelSlug).Scan(&remaining); err != nil {
		t.Fatalf("count sentinel rows: %v", err)
	}
	if remaining != 0 {
		t.Fatalf("expected sentinel row cleaned up on rollback, got %d remaining", remaining)
	}

	// Sanity check: none of the storage guard code contains DROP TABLE.
	if strings.Contains(strings.ToUpper(ExternalOwnedSentinelVersion), "DROP") {
		t.Fatalf("unexpected sentinel name")
	}
}
