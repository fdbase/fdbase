package storage

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
)

// pre030BaselineAllowlist lists pre-0.3.0 migration paths (relative to server/internal/)
// explicitly exempted from Expand-and-Contract lint checks if historical DDL ever required it.
// All existing 0.3.0 migrations are already compliant, so this allowlist starts empty.
var pre030BaselineAllowlist = map[string]bool{}

// TestExpandAndContractMigrationSQLLint is the CI gate (run by `make check`) scanning every
// embedded SQL migration across core storage AND all 8 built-in modules to enforce
// Expand-and-Contract backward compatibility unless annotated with `-- fdbase:risk=breaking`.
func TestExpandAndContractMigrationSQLLint(t *testing.T) {
	internalRoot, err := filepath.Abs("..")
	if err != nil {
		t.Fatalf("resolve internal root: %v", err)
	}

	var sqlFiles []string

	coreMigDir := filepath.Join(internalRoot, "storage", "migrations")
	if err := collectSQLFiles(coreMigDir, &sqlFiles); err != nil {
		t.Fatalf("scan core migrations %s: %v", coreMigDir, err)
	}

	modulesRoot := filepath.Join(internalRoot, "modules")
	modEntries, err := os.ReadDir(modulesRoot)
	if err != nil {
		t.Fatalf("read modules root %s: %v", modulesRoot, err)
	}
	for _, entry := range modEntries {
		if !entry.IsDir() {
			continue
		}
		migDir := filepath.Join(modulesRoot, entry.Name(), "migrations")
		if info, statErr := os.Stat(migDir); statErr == nil && info.IsDir() {
			if err := collectSQLFiles(migDir, &sqlFiles); err != nil {
				t.Fatalf("scan module migrations %s: %v", migDir, err)
			}
		}
	}

	sort.Strings(sqlFiles)
	if len(sqlFiles) < 15 {
		t.Fatalf("expected at least 15 embedded SQL migration files (core + 8 modules), found %d: %v", len(sqlFiles), sqlFiles)
	}

	var violations []string
	for _, absPath := range sqlFiles {
		relPath, err := filepath.Rel(internalRoot, absPath)
		if err != nil {
			t.Fatalf("rel path %s: %v", absPath, err)
		}
		relSlash := filepath.ToSlash(relPath)
		if pre030BaselineAllowlist[relSlash] {
			continue
		}

		raw, err := os.ReadFile(absPath)
		if err != nil {
			t.Fatalf("read %s: %v", relSlash, err)
		}
		for _, v := range LintMigrationSQL(relSlash, string(raw)) {
			violations = append(violations, v.String())
		}
	}

	if len(violations) > 0 {
		t.Fatalf("Expand-and-Contract SQL lint gate failed (%d violation(s)):\n  - %s",
			len(violations), strings.Join(violations, "\n  - "))
	}
}

func collectSQLFiles(dir string, out *[]string) error {
	return filepath.WalkDir(dir, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if !d.IsDir() && strings.HasSuffix(d.Name(), ".sql") {
			*out = append(*out, path)
		}
		return nil
	})
}

func TestLintMigrationSQL_RulesAndDirectives(t *testing.T) {
	tests := []struct {
		name      string
		sql       string
		wantRules []string
	}{
		{
			name: "safe expand add column with default and new table",
			sql: `
				CREATE TABLE IF NOT EXISTS system_update_state (
					id INT NOT NULL PRIMARY KEY
				);
				ALTER TABLE users
					ADD COLUMN IF NOT EXISTS last_seen_version TEXT NOT NULL DEFAULT '',
					ADD COLUMN IF NOT EXISTS optional_note TEXT;
			`,
			wantRules: nil,
		},
		{
			name: "rejects undeclared DROP TABLE",
			sql:  `DROP TABLE IF EXISTS legacy_tokens;`,
			wantRules: []string{
				"FORBIDDEN_DROP_TABLE",
			},
		},
		{
			name: "rejects undeclared DROP COLUMN",
			sql:  `ALTER TABLE users DROP COLUMN IF EXISTS legacy_flag;`,
			wantRules: []string{
				"FORBIDDEN_DROP_COLUMN",
			},
		},
		{
			name: "rejects undeclared ALTER COLUMN TYPE",
			sql:  `ALTER TABLE audit_logs ALTER COLUMN actor_id TYPE UUID USING actor_id::uuid;`,
			wantRules: []string{
				"FORBIDDEN_ALTER_COLUMN_TYPE",
			},
		},
		{
			name: "rejects undeclared ALTER COLUMN SET DATA TYPE",
			sql:  `ALTER TABLE audit_logs ALTER actor_id SET DATA TYPE BIGINT;`,
			wantRules: []string{
				"FORBIDDEN_ALTER_COLUMN_TYPE",
			},
		},
		{
			name: "rejects undeclared TRUNCATE",
			sql:  `TRUNCATE TABLE temp_jobs RESTART IDENTITY;`,
			wantRules: []string{
				"FORBIDDEN_TRUNCATE",
			},
		},
		{
			name: "rejects ADD COLUMN NOT NULL without DEFAULT",
			sql:  `ALTER TABLE spaces ADD COLUMN IF NOT EXISTS tenant_code TEXT NOT NULL;`,
			wantRules: []string{
				"ADD_COLUMN_NOT_NULL_WITHOUT_DEFAULT",
			},
		},
		{
			name: "catches second ADD COLUMN missing DEFAULT in multi-clause ALTER TABLE",
			sql: `
				ALTER TABLE spaces
					ADD COLUMN IF NOT EXISTS label TEXT NOT NULL DEFAULT '',
					ADD COLUMN IF NOT EXISTS strict_code TEXT NOT NULL;
			`,
			wantRules: []string{
				"ADD_COLUMN_NOT_NULL_WITHOUT_DEFAULT",
			},
		},
		{
			name: "allows breaking DDL when annotated with -- fdbase:risk=breaking",
			sql: `
				-- fdbase:risk=breaking
				-- fdbase:min-server-version=0.5.0
				DROP TABLE IF EXISTS legacy_tokens;
				ALTER TABLE users DROP COLUMN IF EXISTS legacy_flag;
				ALTER TABLE spaces ADD COLUMN strict_code TEXT NOT NULL;
				TRUNCATE TABLE legacy_cache;
			`,
			wantRules: nil,
		},
		{
			name: "ignores forbidden keywords inside comments and string/dollar literals",
			sql: `
				-- Never run DROP TABLE users or TRUNCATE audit_logs
				/* ALTER TABLE users DROP COLUMN email; */
				CREATE TABLE IF NOT EXISTS lint_notes (
					id INT NOT NULL PRIMARY KEY,
					doc TEXT NOT NULL DEFAULT 'DROP TABLE foo; TRUNCATE bar;',
					body TEXT NOT NULL DEFAULT $$ALTER TABLE x ALTER COLUMN y TYPE int;$$
				);
			`,
			wantRules: nil,
		},
		{
			name: "rejects CREATE INDEX CONCURRENTLY without -- fdbase:no-tx",
			sql:  `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_spaces_slug ON spaces (slug);`,
			wantRules: []string{
				"CONCURRENTLY_REQUIRES_NO_TX",
			},
		},
		{
			name: "allows CREATE INDEX CONCURRENTLY with -- fdbase:no-tx",
			sql: `
				-- fdbase:no-tx
				CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_spaces_slug ON spaces (slug);
			`,
			wantRules: nil,
		},
		{
			name: "rejects DROP TABLE hidden inside DO $$ block",
			sql: `
				DO $$
				BEGIN
					DROP TABLE IF EXISTS legacy_tokens;
				END $$;
			`,
			wantRules: []string{
				"FORBIDDEN_DROP_TABLE",
			},
		},
		{
			name: "rejects DROP COLUMN and TRUNCATE hidden inside tagged DO $tag$ block",
			sql: `
				DO $cleanup$
				BEGIN
					ALTER TABLE users DROP COLUMN IF EXISTS old_col;
					TRUNCATE TABLE audit_logs;
				END $cleanup$;
			`,
			wantRules: []string{
				"FORBIDDEN_DROP_COLUMN",
				"FORBIDDEN_TRUNCATE",
			},
		},
		{
			name: "rejects destructive DDL inside DO LANGUAGE plpgsql and EXECUTE $sql$",
			sql: `
				DO LANGUAGE plpgsql $body$
				BEGIN
					EXECUTE $sql$
						ALTER TABLE spaces ALTER COLUMN slug TYPE VARCHAR(64);
					$sql$;
				END $body$;
			`,
			wantRules: []string{
				"FORBIDDEN_ALTER_COLUMN_TYPE",
			},
		},
		{
			name: "ignores comments, single-quoted strings, and trigger BEFORE TRUNCATE inside DO $$ block",
			sql: `
				DO $$
				BEGIN
					-- DROP TABLE users; TRUNCATE audit_logs;
					/* ALTER TABLE users DROP COLUMN email; */
					PERFORM 'DROP TABLE fake; TRUNCATE fake;';
					CREATE TRIGGER trg_no_trunc
						BEFORE TRUNCATE ON audit_logs
						FOR EACH STATEMENT
						EXECUTE FUNCTION fdbase_audit_logs_immutable();
				END $$;
			`,
			wantRules: nil,
		},
		{
			name: "allows destructive DDL inside DO $$ when -- fdbase:risk=breaking is declared",
			sql: `
				-- fdbase:risk=breaking
				DO $$
				BEGIN
					DROP TABLE IF EXISTS legacy_tokens;
				END $$;
			`,
			wantRules: nil,
		},
		{
			name: "rejects non-concurrent CREATE INDEX on existing table",
			sql:  `CREATE INDEX IF NOT EXISTS idx_spaces_org ON spaces (org_id);`,
			wantRules: []string{
				"NON_CONCURRENT_INDEX_ON_EXISTING_TABLE",
			},
		},
		{
			name: "allows non-concurrent CREATE INDEX on brand-new table created in same migration",
			sql: `
				CREATE TABLE IF NOT EXISTS fresh_events (
					id UUID NOT NULL PRIMARY KEY,
					org_id UUID NOT NULL
				);
				CREATE INDEX IF NOT EXISTS idx_fresh_events_org ON fresh_events (org_id);
			`,
			wantRules: nil,
		},
		{
			name: "rejects ADD CONSTRAINT CHECK and FOREIGN KEY without NOT VALID on existing table",
			sql: `
				ALTER TABLE spaces
					ADD CONSTRAINT chk_spaces_slug_nonempty CHECK (slug <> ''),
					ADD CONSTRAINT fk_spaces_org FOREIGN KEY (org_id) REFERENCES organizations(id);
			`,
			wantRules: []string{
				"ADD_CONSTRAINT_WITHOUT_NOT_VALID",
				"ADD_CONSTRAINT_WITHOUT_NOT_VALID",
			},
		},
		{
			name: "allows ADD CONSTRAINT CHECK and FOREIGN KEY with NOT VALID on existing table",
			sql: `
				ALTER TABLE spaces
					ADD CONSTRAINT chk_spaces_slug_nonempty CHECK (slug <> '') NOT VALID,
					ADD CONSTRAINT fk_spaces_org FOREIGN KEY (org_id) REFERENCES organizations(id) NOT VALID;
			`,
			wantRules: nil,
		},
		{
			name: "allows table-locking index and constraint when -- fdbase:allow-table-lock is declared",
			sql: `
				-- fdbase:allow-table-lock
				CREATE INDEX IF NOT EXISTS idx_spaces_org ON spaces (org_id);
				ALTER TABLE spaces ADD CONSTRAINT chk_spaces_slug_nonempty CHECK (slug <> '');
			`,
			wantRules: nil,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got := LintMigrationSQL("test_migration.sql", tc.sql)
			if len(got) != len(tc.wantRules) {
				t.Fatalf("LintMigrationSQL got %d violation(s) (%v), want %d (%v)", len(got), got, len(tc.wantRules), tc.wantRules)
			}
			for i, wantRule := range tc.wantRules {
				if got[i].Rule != wantRule {
					t.Errorf("violation[%d].Rule = %q, want %q (full: %s)", i, got[i].Rule, wantRule, got[i])
				}
			}
		})
	}
}

func TestParseMigrationDirectivesAndSQLSplitter(t *testing.T) {
	sql := `
-- fdbase:no-tx
-- fdbase:risk=breaking
-- fdbase:min-server-version=0.5.0
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_users_org_email ON users (org_id, email);
CREATE UNIQUE INDEX CONCURRENTLY "Idx_Mixed_Case" ON spaces (slug);
CREATE OR REPLACE FUNCTION demo_fn() RETURNS TEXT LANGUAGE sql AS $fn$
	SELECT 'semi;colon inside dollar quote';
$fn$;
/* nested /* comment; with semicolon */ still comment */
SELECT 'literal;with;semicolons''escaped';
`
	d := ParseMigrationDirectives(sql)
	if !d.NoTx {
		t.Fatalf("expected NoTx=true")
	}
	if d.Risk != "breaking" {
		t.Fatalf("expected Risk=breaking, got %q", d.Risk)
	}
	if d.MinServerVersion != "0.5.0" {
		t.Fatalf("expected MinServerVersion=0.5.0, got %q", d.MinServerVersion)
	}

	stmts := SplitSQLStatements(sql)
	if len(stmts) != 4 {
		t.Fatalf("expected 4 statements, got %d: %#v", len(stmts), stmts)
	}

	idxNames := extractConcurrentIndexNames(sql)
	if len(idxNames) != 2 || idxNames[0] != "idx_users_org_email" || idxNames[1] != "Idx_Mixed_Case" {
		t.Fatalf("unexpected concurrent index names: %#v", idxNames)
	}
}

func TestCompareSemVer(t *testing.T) {
	cases := []struct {
		a, b string
		want int
	}{
		{"0.3.0", "0.3.0", 0},
		{"v0.3.0", "0.3.0", 0},
		{"0.3.0-dev", "0.3.0", 0},
		{"0.3.0-dev", "0.3.1", -1},
		{"0.3.0-dev", "0.4.0", -1},
		{"0.3.0-rc.1", "0.3.0", -1},
		{"0.4.0", "0.3.0", 1},
		{"0.10.0", "0.9.9", 1},
		{"1.0.0", "0.99.99", 1},
	}
	for _, tc := range cases {
		got, err := CompareSemVer(tc.a, tc.b)
		if err != nil {
			t.Fatalf("CompareSemVer(%q, %q) err: %v", tc.a, tc.b, err)
		}
		if got != tc.want {
			t.Errorf("CompareSemVer(%q, %q) = %d, want %d", tc.a, tc.b, got, tc.want)
		}
	}
}

func TestEvaluateSchemaCompatibility_GuardScenarios(t *testing.T) {
	knownCore := []string{"0001_init.sql"}
	knownModules := map[string][]string{
		"meetings":  {"0001_mod_meetings.sql", "0002_mod_meetings_v2.sql"},
		"workflows": {"0001_mod_workflows.sql", "0002_mod_workflows_v2.sql"},
	}

	t.Run("fresh empty DB is compatible", func(t *testing.T) {
		rep := EvaluateSchemaCompatibility("0.3.0", "", nil, nil, knownCore, knownModules)
		if !rep.Compatible {
			t.Fatalf("expected compatible on empty DB, got %+v", rep)
		}
	})

	t.Run("safe expand future migration allows rollback to older binary", func(t *testing.T) {
		appliedCore := []AppliedMigrationRecord{
			{Version: "0001_init.sql", Risk: "safe"},
			{Version: "0002_add_optional_col.sql", Risk: "safe"},
		}
		appliedMods := map[string][]AppliedMigrationRecord{
			"meetings": {
				{Version: "0001_mod_meetings.sql", Risk: "safe"},
				{Version: "0002_mod_meetings_v2.sql", Risk: "safe"},
				{Version: "0003_expand_nullable.sql", Risk: "safe"},
			},
		}
		rep := EvaluateSchemaCompatibility("0.3.0", "0.3.0", appliedCore, appliedMods, knownCore, knownModules)
		if !rep.Compatible {
			t.Fatalf("expected safe Expand migration to stay compatible with 0.3.0, got %+v", rep)
		}
	})

	t.Run("rejects older binary when min_compatible_server_version > currentVersion", func(t *testing.T) {
		rep := EvaluateSchemaCompatibility("0.3.0", "0.5.0", []AppliedMigrationRecord{{Version: "0001_init.sql"}}, nil, knownCore, knownModules)
		if rep.Compatible {
			t.Fatalf("expected incompatible when min_compatible_server_version=0.5.0 > 0.3.0")
		}
		if !strings.Contains(rep.Reason, "0.5.0") || !strings.Contains(rep.Remediation, "pg_dump") {
			t.Fatalf("expected actionable remediation referencing 0.5.0 and pg_dump, got reason=%q remediation=%q", rep.Reason, rep.Remediation)
		}
	})

	t.Run("rejects older binary on unknown future breaking core migration", func(t *testing.T) {
		appliedCore := []AppliedMigrationRecord{
			{Version: "0001_init.sql", Risk: "safe"},
			{Version: "0002_drop_legacy.sql", Risk: "breaking", MinServerVersion: "0.5.0"},
		}
		rep := EvaluateSchemaCompatibility("0.3.0", "", appliedCore, nil, knownCore, knownModules)
		if rep.Compatible || len(rep.BlockingMigrations) != 1 || rep.BlockingMigrations[0].Scope != "core" {
			t.Fatalf("expected core breaking migration to block 0.3.0, got %+v", rep)
		}
	})

	t.Run("rejects older binary on unknown future breaking module migration", func(t *testing.T) {
		appliedCore := []AppliedMigrationRecord{{Version: "0001_init.sql", Risk: "safe"}}
		appliedMods := map[string][]AppliedMigrationRecord{
			"meetings": {
				{Version: "0001_mod_meetings.sql", Risk: "safe"},
				{Version: "0002_mod_meetings_v2.sql", Risk: "safe"},
				{Version: "0003_drop_old_column.sql", Risk: "breaking"},
			},
		}
		rep := EvaluateSchemaCompatibility("0.3.0", "0.3.0", appliedCore, appliedMods, knownCore, knownModules)
		if rep.Compatible || len(rep.BlockingMigrations) != 1 || rep.BlockingMigrations[0].Scope != "module:meetings" {
			t.Fatalf("expected module:meetings breaking migration to block 0.3.0, got %+v", rep)
		}
	})
}

func TestWithGlobalMigrateLock_SchemaGuard_Preflight_PG17(t *testing.T) {
	pool := openTestPG(t)
	ctx := context.Background()

	// 1. WithGlobalMigrateLock serializes migration work cleanly.
	ran := false
	err := WithGlobalMigrateLock(ctx, pool, func(lockCtx context.Context) error {
		ran = true
		return Migrate(lockCtx, pool)
	})
	if err != nil {
		t.Fatalf("WithGlobalMigrateLock + Migrate failed: %v", err)
	}
	if !ran {
		t.Fatalf("expected callback to execute under global lock")
	}

	// 2. SchemaStatus & MigrateCheck must run purely read-only and pass on PG17.
	status, err := SchemaStatus(ctx, pool)
	if err != nil {
		t.Fatalf("SchemaStatus failed: %v", err)
	}
	if status.PGMajorVersion < MinSupportedPGMajor || status.CoreHead == "" {
		t.Fatalf("unexpected SchemaStatus: %+v", status)
	}

	checkRep, err := MigrateCheck(ctx, pool, MigrateCheckOptions{CurrentVersion: "0.3.0"})
	if err != nil {
		t.Fatalf("MigrateCheck failed: %v", err)
	}
	if !checkRep.OK || !checkRep.HasCreatePrivilege {
		t.Fatalf("expected healthy PG17 MigrateCheck, got %+v", checkRep)
	}
	for _, w := range checkRep.Warnings {
		if strings.Contains(strings.ToLower(w), "pgvector") || strings.Contains(strings.ToLower(w), "vector") {
			t.Fatalf("bare-kernel MigrateCheck must not emit pgvector warnings by default, got warnings=%v", checkRep.Warnings)
		}
	}

	// 3. Startup Schema Version Guard accepts 0.3.0 and rejects an older binary when floor is raised.
	if err := RecordServerSchemaMetadata(ctx, pool, "0.3.0", "0.3.0"); err != nil {
		t.Fatalf("RecordServerSchemaMetadata failed: %v", err)
	}
	if _, err := CheckSchemaCompatibility(ctx, pool, "0.3.0"); err != nil {
		t.Fatalf("expected 0.3.0 compatible, got %v", err)
	}
	if _, err := CheckSchemaCompatibility(ctx, pool, "0.2.0"); !errors.Is(err, ErrIncompatibleSchema) {
		t.Fatalf("expected ErrIncompatibleSchema for 0.2.0 against floor 0.3.0, got %v", err)
	}

	// 4. Formalized 0011_oidc_providers.sql must create oidc_providers + indexes cleanly via Migrate().
	var hasOIDCTable bool
	if err := pool.QueryRow(ctx, `SELECT to_regclass('public.oidc_providers') IS NOT NULL`).Scan(&hasOIDCTable); err != nil {
		t.Fatalf("check oidc_providers table: %v", err)
	}
	if !hasOIDCTable {
		t.Fatalf("expected 0011_oidc_providers.sql to create public.oidc_providers table")
	}
	var idxCount int
	if err := pool.QueryRow(ctx, `
		SELECT COUNT(*)
		FROM pg_indexes
		WHERE schemaname = 'public'
		  AND tablename = 'oidc_providers'
		  AND indexname IN ('uq_oidc_providers_slug', 'idx_oidc_providers_org')
	`).Scan(&idxCount); err != nil {
		t.Fatalf("check oidc_providers indexes: %v", err)
	}
	if idxCount != 2 {
		t.Fatalf("expected 2 oidc_providers indexes (uq_oidc_providers_slug, idx_oidc_providers_org), got %d", idxCount)
	}

	// 5. Formalized 0012_kernel_webhooks_and_single_track_schema.sql creates webhook_endpoints,
	// webhook_deliveries, auth_challenges, run_token_revocations, and fdbase_jobs via Migrate() alone.
	for _, tbl := range []string{"webhook_endpoints", "webhook_deliveries", "auth_challenges", "run_token_revocations", "fdbase_jobs"} {
		var exists bool
		if err := pool.QueryRow(ctx, `SELECT to_regclass('public.' || $1) IS NOT NULL`, tbl).Scan(&exists); err != nil {
			t.Fatalf("check table %s: %v", tbl, err)
		}
		if !exists {
			t.Fatalf("expected 0012 core migration to create public.%s", tbl)
		}
	}
}

func TestMigrationTimeoutPrecedesAdvisoryLock(t *testing.T) {
	raw, err := os.ReadFile("migrate.go")
	if err != nil {
		t.Fatalf("read migrate.go: %v", err)
	}
	src := string(raw)

	checkOrder := func(fnSig, timeoutCall, lockCall string) {
		t.Helper()
		fnIdx := strings.Index(src, fnSig)
		if fnIdx < 0 {
			t.Fatalf("function %q not found in migrate.go", fnSig)
		}
		body := src[fnIdx:]
		if nextFn := strings.Index(body[1:], "\nfunc "); nextFn > 0 {
			body = body[:nextFn+1]
		}
		tIdx := strings.Index(body, timeoutCall)
		lIdx := strings.Index(body, lockCall)
		if tIdx < 0 || lIdx < 0 {
			t.Fatalf("%s missing timeout (%d) or lock (%d)", fnSig, tIdx, lIdx)
		}
		if tIdx > lIdx {
			t.Fatalf("%s must set lock_timeout (%s) BEFORE acquiring advisory lock (%s)", fnSig, timeoutCall, lockCall)
		}
	}

	checkOrder("func applyCoreMigrationTx(", "migrationLocalTimeoutSQL()", "pg_advisory_xact_lock")
	checkOrder("func applyModuleMigrationTx(", "migrationLocalTimeoutSQL()", "pg_advisory_xact_lock")
	checkOrder("func applyCoreMigrationNoTx(", "setSessionMigrationTimeouts(", "pg_advisory_lock")
	checkOrder("func applyModuleMigrationNoTx(", "setSessionMigrationTimeouts(", "pg_advisory_lock")
}
