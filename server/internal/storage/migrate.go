package storage

import (
	"context"
	"embed"
	"errors"
	"fmt"
	"io/fs"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

const (
	// MigrationOwnershipBuiltin indicates a module's migrations are owned by the core binary.
	MigrationOwnershipBuiltin = "builtin"

	// MigrationOwnershipExternalOwned indicates a module's schema ownership has been handed off
	// to an external plugin (ADR-0006 Option B). Core startup guards skip built-in version conflicts
	// for external_owned modules and NEVER execute DROP TABLE on their historical tables.
	MigrationOwnershipExternalOwned = "external_owned"

	// ExternalOwnedSentinelVersion is recorded in module_schema_migrations when an adopted module
	// had no prior rows in module_schema_migrations (e.g. legacy tables created in core migrations).
	ExternalOwnedSentinelVersion = "__external_owned__"

	// GlobalMigrateLockKey is the PostgreSQL session advisory lock key used to serialize
	// full startup migrations (core + auth/jobs + all 8 built-in modules) across HA nodes.
	GlobalMigrateLockKey = "fdbase_global_migrate_v1"

	// DefaultGlobalMigrateLockWait bounds how long a booting HA node waits to acquire
	// GlobalMigrateLockKey when ctx carries no deadline.
	DefaultGlobalMigrateLockWait = 2 * time.Minute

	// DefaultMigrateLockTimeout bounds DDL lock acquisition wait inside migration transactions
	// so migrations fail fast instead of queueing behind long-running traffic and starving pools.
	DefaultMigrateLockTimeout = "5s"

	// DefaultMigrateStmtTimeout bounds individual migration statement runtime.
	DefaultMigrateStmtTimeout = "5min"

	coreMigrateLockKey          = "fdbase_schema_migrations"
	moduleMigrateLockKeyPrefix  = "fdbase_module_migrations_"
	metaKeyMinCompatibleVersion = "min_compatible_server_version"
	metaKeyLastMigratedVersion  = "last_migrated_server_version"
	metaKeyCoreSchemaHead       = "core_schema_head"
)

//go:embed migrations/*.sql
var migrationsFS embed.FS

// MigrationDirectives holds structured `-- fdbase:...` directives parsed from a SQL migration file.
type MigrationDirectives struct {
	// NoTx runs the migration outside an explicit BEGIN/COMMIT block on a dedicated direct
	// connection, enabling non-transactional DDL such as CREATE INDEX CONCURRENTLY.
	NoTx bool
	// Risk records the declared migration risk ("safe", "backup_recommended", or "breaking").
	Risk string
	// MinServerVersion optionally declares the minimum FDBase server SemVer required to
	// operate safely against the schema produced by this migration.
	MinServerVersion string
}

var (
	reDirectiveRisk       = regexp.MustCompile(`(?i)\bfdbase:risk\s*=\s*([a-z0-9_-]+)`)
	reDirectiveMinVersion = regexp.MustCompile(`(?i)\bfdbase:min-server-version\s*=\s*([vV]?[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?)`)
	reDirectiveNoTx       = regexp.MustCompile(`(?i)\bfdbase:no-tx(?:\b|=true\b)`)
	reCreateIndexConcurr  = regexp.MustCompile(`(?i)\bCREATE\s+(?:UNIQUE\s+)?INDEX\s+CONCURRENTLY\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"([^"]+)"|([A-Za-z_][A-Za-z0-9_$]*))`)
)

// ParseMigrationDirectives extracts `-- fdbase:...` comment directives from migration SQL.
func ParseMigrationDirectives(sql string) MigrationDirectives {
	d := MigrationDirectives{
		Risk: "safe",
	}
	for _, rawLine := range strings.Split(sql, "\n") {
		line := strings.TrimSpace(rawLine)
		if !strings.HasPrefix(line, "--") {
			continue
		}
		comment := strings.TrimSpace(strings.TrimPrefix(line, "--"))
		if reDirectiveNoTx.MatchString(comment) {
			d.NoTx = true
		}
		if m := reDirectiveRisk.FindStringSubmatch(comment); len(m) == 2 {
			d.Risk = strings.ToLower(strings.TrimSpace(m[1]))
		}
		if m := reDirectiveMinVersion.FindStringSubmatch(comment); len(m) == 2 {
			d.MinServerVersion = strings.TrimSpace(m[1])
		}
	}
	return d
}

// WithGlobalMigrateLock acquires a session-level PostgreSQL advisory lock
// (`pg_try_advisory_lock(hashtext('fdbase_global_migrate_v1'))`) on a dedicated Direct
// connection, retries with bounded backoff until acquired or timed out, executes fn,
// and guarantees the advisory lock is unlocked on return.
//
// HA multi-node boots wrap core storage, auth/jobs, and all 8 built-in module migrations
// inside WithGlobalMigrateLock so concurrent boots serialize cleanly without DDL contention.
func WithGlobalMigrateLock(ctx context.Context, directPool *pgxpool.Pool, fn func(context.Context) error) error {
	if directPool == nil {
		return errors.New("storage: direct pool is required for global migration lock")
	}
	if fn == nil {
		return errors.New("storage: migration callback is nil")
	}

	lockCtx := ctx
	var cancel context.CancelFunc
	if _, hasDeadline := ctx.Deadline(); !hasDeadline {
		lockCtx, cancel = context.WithTimeout(ctx, DefaultGlobalMigrateLockWait)
		defer cancel()
	}

	conn, err := directPool.Acquire(lockCtx)
	if err != nil {
		return fmt.Errorf("storage: acquire direct connection for global migration lock: %w", err)
	}
	defer conn.Release()

	backoff := 100 * time.Millisecond
	const maxBackoff = 1 * time.Second
	for {
		var acquired bool
		if err := conn.QueryRow(lockCtx, `SELECT pg_try_advisory_lock(hashtext($1))`, GlobalMigrateLockKey).Scan(&acquired); err != nil {
			return fmt.Errorf("storage: try global migration lock %q: %w", GlobalMigrateLockKey, err)
		}
		if acquired {
			break
		}

		timer := time.NewTimer(backoff)
		select {
		case <-lockCtx.Done():
			timer.Stop()
			return fmt.Errorf("storage: timed out acquiring global migration lock %q (another node may be running migrations): %w", GlobalMigrateLockKey, lockCtx.Err())
		case <-timer.C:
		}
		backoff *= 2
		if backoff > maxBackoff {
			backoff = maxBackoff
		}
	}

	defer func() {
		unlockCtx, unlockCancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer unlockCancel()
		_, _ = conn.Exec(unlockCtx, `SELECT pg_advisory_unlock(hashtext($1))`, GlobalMigrateLockKey)
	}()

	return fn(ctx)
}

// EmbeddedCoreMigrations returns the sorted filenames of all embedded core SQL migrations.
func EmbeddedCoreMigrations() []string {
	files, err := ListEmbeddedSQLFiles(migrationsFS, "migrations")
	if err != nil {
		return nil
	}
	return files
}

// ListEmbeddedSQLFiles returns sorted `.sql` filenames directly inside dir of migrationsFS.
func ListEmbeddedSQLFiles(migrationsFS fs.FS, dir string) ([]string, error) {
	entries, err := fs.ReadDir(migrationsFS, dir)
	if err != nil {
		return nil, err
	}
	files := make([]string, 0, len(entries))
	for _, entry := range entries {
		if !entry.IsDir() && strings.HasSuffix(entry.Name(), ".sql") {
			files = append(files, entry.Name())
		}
	}
	sort.Strings(files)
	return files, nil
}

// Migrate executes embedded core SQL migrations idempotently in filename order, ensures
// default organization and starter spaces exist, and pre-creates monthly partitions.
// Callers in production should pass the Direct() PostgreSQL 17 pool.
func Migrate(ctx context.Context, pool *pgxpool.Pool) error {
	if pool == nil {
		return errors.New("storage: migration pool is nil")
	}
	if err := ensureCoreMigrationTables(ctx, pool); err != nil {
		return err
	}

	files, err := ListEmbeddedSQLFiles(migrationsFS, "migrations")
	if err != nil {
		return fmt.Errorf("read embedded migrations: %w", err)
	}

	for _, name := range files {
		var already bool
		if err := pool.QueryRow(ctx,
			`SELECT EXISTS(SELECT 1 FROM schema_migrations WHERE version = $1)`, name,
		).Scan(&already); err != nil {
			return fmt.Errorf("check migration %s: %w", name, err)
		}
		if already {
			continue
		}

		sqlBytes, err := fs.ReadFile(migrationsFS, "migrations/"+name)
		if err != nil {
			return fmt.Errorf("read migration %s: %w", name, err)
		}
		sqlText := string(sqlBytes)
		directives := ParseMigrationDirectives(sqlText)

		if directives.NoTx {
			if err := applyCoreMigrationNoTx(ctx, pool, name, sqlText, directives); err != nil {
				return err
			}
		} else {
			if err := applyCoreMigrationTx(ctx, pool, name, sqlText, directives); err != nil {
				return err
			}
		}
	}

	if len(files) > 0 {
		_ = upsertSchemaMetadata(ctx, pool, metaKeyCoreSchemaHead, files[len(files)-1])
	}

	if err := seedDefaults(ctx, pool); err != nil {
		return err
	}
	return EnsureMonthlyPartitions(ctx, pool, time.Now().UTC())
}

// ApplyModuleMigrations idempotently applies a built-in module's embedded SQL migrations
// tracked in `module_schema_migrations(module_slug, version, applied_at, risk, min_server_version)`.
//
// It acquires a per-module PostgreSQL advisory lock (`fdbase_module_migrations_<moduleSlug>`),
// injects `SET LOCAL lock_timeout = '5s'` and `SET LOCAL statement_timeout = '5min'` inside
// migration transactions, and supports `-- fdbase:no-tx` SQL directives for non-transactional
// DDL such as `CREATE INDEX CONCURRENTLY` (including post-DDL `pg_index.indisvalid` checks).
//
// Production callers MUST pass the Direct() PostgreSQL 17 pool.
func ApplyModuleMigrations(ctx context.Context, directPool *pgxpool.Pool, moduleSlug string, modFS fs.FS, dir string) error {
	slug := strings.TrimSpace(moduleSlug)
	if slug == "" {
		return errors.New("storage: module slug is required for module migrations")
	}
	if directPool == nil {
		return fmt.Errorf("%s: migration pool is nil", slug)
	}
	if dir == "" {
		dir = "migrations"
	}

	if err := ensureModuleMigrationTables(ctx, directPool, slug); err != nil {
		return err
	}

	// If this module has been handed off to an external plugin (ownership='external_owned'),
	// skip built-in migrations cleanly without touching or dropping any historical tables.
	extOwned, _, err := IsModuleExternalOwned(ctx, directPool, slug)
	if err != nil {
		return fmt.Errorf("%s: check external ownership: %w", slug, err)
	}
	if extOwned {
		return nil
	}

	files, err := ListEmbeddedSQLFiles(modFS, dir)
	if err != nil {
		return fmt.Errorf("%s: read embedded migrations: %w", slug, err)
	}

	lockKey := moduleMigrateLockKeyPrefix + slug
	for _, name := range files {
		var already bool
		if err := directPool.QueryRow(ctx, `
			SELECT EXISTS(
				SELECT 1 FROM module_schema_migrations
				WHERE module_slug = $1 AND version = $2
			)
		`, slug, name).Scan(&already); err != nil {
			return fmt.Errorf("%s: check migration %s: %w", slug, name, err)
		}
		if already {
			continue
		}

		sqlBytes, err := fs.ReadFile(modFS, dir+"/"+name)
		if err != nil {
			return fmt.Errorf("%s: read migration %s: %w", slug, name, err)
		}
		sqlText := string(sqlBytes)
		directives := ParseMigrationDirectives(sqlText)

		if directives.NoTx {
			if err := applyModuleMigrationNoTx(ctx, directPool, slug, lockKey, name, sqlText, directives); err != nil {
				return err
			}
		} else {
			if err := applyModuleMigrationTx(ctx, directPool, slug, lockKey, name, sqlText, directives); err != nil {
				return err
			}
		}
	}

	return nil
}

func ensureCoreMigrationTables(ctx context.Context, pool *pgxpool.Pool) error {
	if _, err := pool.Exec(ctx, `
		CREATE TABLE IF NOT EXISTS schema_migrations (
			version            TEXT PRIMARY KEY,
			applied_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
			risk               TEXT NOT NULL DEFAULT 'safe',
			min_server_version TEXT NOT NULL DEFAULT ''
		)
	`); err != nil {
		return fmt.Errorf("create schema_migrations: %w", err)
	}
	if _, err := pool.Exec(ctx, `
		ALTER TABLE schema_migrations
			ADD COLUMN IF NOT EXISTS risk TEXT NOT NULL DEFAULT 'safe',
			ADD COLUMN IF NOT EXISTS min_server_version TEXT NOT NULL DEFAULT ''
	`); err != nil {
		return fmt.Errorf("upgrade schema_migrations columns: %w", err)
	}
	return ensureSchemaMetadataTable(ctx, pool)
}

type pgExecQueryer interface {
	Exec(ctx context.Context, sql string, arguments ...any) (pgconn.CommandTag, error)
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

func ensureModuleMigrationTables(ctx context.Context, pool *pgxpool.Pool, slug string) error {
	if err := ensureModuleMigrationTablesExec(ctx, pool, slug); err != nil {
		return err
	}
	return ensureSchemaMetadataTable(ctx, pool)
}

func ensureModuleMigrationTablesExec(ctx context.Context, db pgExecQueryer, slug string) error {
	if _, err := db.Exec(ctx, `
		CREATE TABLE IF NOT EXISTS module_schema_migrations (
			module_slug           TEXT NOT NULL,
			version               TEXT NOT NULL,
			applied_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
			risk                  TEXT NOT NULL DEFAULT 'safe',
			min_server_version    TEXT NOT NULL DEFAULT '',
			ownership             TEXT NOT NULL DEFAULT 'builtin',
			external_owner_schema TEXT NOT NULL DEFAULT '',
			PRIMARY KEY (module_slug, version)
		)
	`); err != nil {
		return fmt.Errorf("%s: create module_schema_migrations: %w", slug, err)
	}
	if _, err := db.Exec(ctx, `
		ALTER TABLE module_schema_migrations
			ADD COLUMN IF NOT EXISTS risk TEXT NOT NULL DEFAULT 'safe',
			ADD COLUMN IF NOT EXISTS min_server_version TEXT NOT NULL DEFAULT '',
			ADD COLUMN IF NOT EXISTS ownership TEXT NOT NULL DEFAULT 'builtin',
			ADD COLUMN IF NOT EXISTS external_owner_schema TEXT NOT NULL DEFAULT ''
	`); err != nil {
		return fmt.Errorf("%s: upgrade module_schema_migrations columns: %w", slug, err)
	}
	return nil
}

// MarkModuleExternalOwnedTx marks all migration records for moduleSlug as `external_owned`
// inside an active PostgreSQL transaction, recording targetSchema (e.g. `app_workspace_calendar`).
// If moduleSlug has no existing rows in module_schema_migrations, an idempotent sentinel row
// (`__external_owned__`) is inserted so the startup schema guard and ApplyModuleMigrations both
// recognize the handoff without ever dropping historical tables.
func MarkModuleExternalOwnedTx(ctx context.Context, tx pgx.Tx, moduleSlug, targetSchema string) error {
	if tx == nil {
		return errors.New("storage: transaction is required to mark module external_owned")
	}
	slug := strings.TrimSpace(moduleSlug)
	if slug == "" {
		return errors.New("storage: module slug is required")
	}
	target := strings.TrimSpace(targetSchema)

	if err := ensureModuleMigrationTablesExec(ctx, tx, slug); err != nil {
		return err
	}

	tag, err := tx.Exec(ctx, `
		UPDATE module_schema_migrations
		SET ownership = $2,
		    external_owner_schema = $3
		WHERE module_slug = $1
	`, slug, MigrationOwnershipExternalOwned, target)
	if err != nil {
		return fmt.Errorf("storage: mark module %q external_owned: %w", slug, err)
	}
	if tag.RowsAffected() == 0 {
		if _, err := tx.Exec(ctx, `
			INSERT INTO module_schema_migrations (module_slug, version, risk, min_server_version, ownership, external_owner_schema)
			VALUES ($1, $2, 'safe', '', $3, $4)
			ON CONFLICT (module_slug, version) DO UPDATE
			SET ownership = EXCLUDED.ownership,
			    external_owner_schema = EXCLUDED.external_owner_schema
		`, slug, ExternalOwnedSentinelVersion, MigrationOwnershipExternalOwned, target); err != nil {
			return fmt.Errorf("storage: insert external_owned sentinel for module %q: %w", slug, err)
		}
	}
	return nil
}

// MarkModuleExternalOwned marks moduleSlug as external_owned in a dedicated transaction.
func MarkModuleExternalOwned(ctx context.Context, pool *pgxpool.Pool, moduleSlug, targetSchema string) error {
	if pool == nil {
		return errors.New("storage: pool is required to mark module external_owned")
	}
	tx, err := pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("storage: begin mark external_owned tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if err := MarkModuleExternalOwnedTx(ctx, tx, moduleSlug, targetSchema); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

// ClearModuleExternalOwnedTx restores a previously externalized module back to `builtin`
// ownership inside an active PostgreSQL transaction (used on rollback). It removes any
// synthetic `__external_owned__` sentinel row while preserving all real historical migration rows.
func ClearModuleExternalOwnedTx(ctx context.Context, tx pgx.Tx, moduleSlug string) error {
	if tx == nil {
		return errors.New("storage: transaction is required to clear module external_owned")
	}
	slug := strings.TrimSpace(moduleSlug)
	if slug == "" {
		return errors.New("storage: module slug is required")
	}

	var reg *string
	if err := tx.QueryRow(ctx, `SELECT to_regclass('public.module_schema_migrations')::text`).Scan(&reg); err != nil {
		return fmt.Errorf("storage: check module_schema_migrations existence: %w", err)
	}
	if reg == nil || *reg == "" {
		return nil
	}

	if err := ensureModuleMigrationTablesExec(ctx, tx, slug); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `
		DELETE FROM module_schema_migrations
		WHERE module_slug = $1 AND version = $2
	`, slug, ExternalOwnedSentinelVersion); err != nil {
		return fmt.Errorf("storage: delete external_owned sentinel for module %q: %w", slug, err)
	}
	if _, err := tx.Exec(ctx, `
		UPDATE module_schema_migrations
		SET ownership = $2,
		    external_owner_schema = ''
		WHERE module_slug = $1
	`, slug, MigrationOwnershipBuiltin); err != nil {
		return fmt.Errorf("storage: restore module %q builtin ownership: %w", slug, err)
	}
	return nil
}

// ClearModuleExternalOwned restores moduleSlug back to builtin ownership in a dedicated transaction.
func ClearModuleExternalOwned(ctx context.Context, pool *pgxpool.Pool, moduleSlug string) error {
	if pool == nil {
		return errors.New("storage: pool is required to clear module external_owned")
	}
	tx, err := pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("storage: begin clear external_owned tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if err := ClearModuleExternalOwnedTx(ctx, tx, moduleSlug); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

// IsModuleExternalOwned reports whether moduleSlug is currently marked `external_owned`
// in module_schema_migrations, returning its recorded target schema if set.
func IsModuleExternalOwned(ctx context.Context, pool *pgxpool.Pool, moduleSlug string) (bool, string, error) {
	if pool == nil {
		return false, "", errors.New("storage: pool is required to check module ownership")
	}
	slug := strings.TrimSpace(moduleSlug)
	if slug == "" {
		return false, "", nil
	}
	if !tableExists(ctx, pool, "module_schema_migrations") || !tableHasColumn(ctx, pool, "module_schema_migrations", "ownership") {
		return false, "", nil
	}
	hasTargetCol := tableHasColumn(ctx, pool, "module_schema_migrations", "external_owner_schema")
	var targetSchema string
	var err error
	if hasTargetCol {
		err = pool.QueryRow(ctx, `
			SELECT COALESCE(external_owner_schema, '')
			FROM module_schema_migrations
			WHERE module_slug = $1 AND lower(ownership) = $2
			ORDER BY version ASC
			LIMIT 1
		`, slug, MigrationOwnershipExternalOwned).Scan(&targetSchema)
	} else {
		var dummy int
		err = pool.QueryRow(ctx, `
			SELECT 1
			FROM module_schema_migrations
			WHERE module_slug = $1 AND lower(ownership) = $2
			LIMIT 1
		`, slug, MigrationOwnershipExternalOwned).Scan(&dummy)
	}
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return false, "", nil
		}
		return false, "", err
	}
	return true, strings.TrimSpace(targetSchema), nil
}

func ensureSchemaMetadataTable(ctx context.Context, pool *pgxpool.Pool) error {
	if _, err := pool.Exec(ctx, `
		CREATE TABLE IF NOT EXISTS schema_metadata (
			key        TEXT PRIMARY KEY,
			value      TEXT NOT NULL,
			updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
		)
	`); err != nil {
		return fmt.Errorf("create schema_metadata: %w", err)
	}
	return nil
}

func applyCoreMigrationTx(ctx context.Context, pool *pgxpool.Pool, name, sqlText string, directives MigrationDirectives) error {
	tx, err := pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("begin migration %s: %w", name, err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	if _, err := tx.Exec(ctx, migrationLocalTimeoutSQL()); err != nil {
		return fmt.Errorf("set timeouts for migration %s: %w", name, err)
	}
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtext($1))`, coreMigrateLockKey); err != nil {
		return fmt.Errorf("lock migration %s: %w", name, err)
	}

	var already bool
	if err := tx.QueryRow(ctx,
		`SELECT EXISTS(SELECT 1 FROM schema_migrations WHERE version = $1)`, name,
	).Scan(&already); err != nil {
		return fmt.Errorf("recheck migration %s: %w", name, err)
	}
	if already {
		return nil
	}

	if _, err := tx.Exec(ctx, sqlText); err != nil {
		return fmt.Errorf("apply migration %s: %w", name, err)
	}
	if _, err := tx.Exec(ctx, `
		INSERT INTO schema_migrations (version, risk, min_server_version)
		VALUES ($1, $2, $3)
		ON CONFLICT (version) DO NOTHING
	`, name, directives.Risk, directives.MinServerVersion); err != nil {
		return fmt.Errorf("record migration %s: %w", name, err)
	}
	if directives.MinServerVersion != "" {
		if err := bumpMinCompatibleServerVersionTx(ctx, tx, directives.MinServerVersion); err != nil {
			return fmt.Errorf("update min_compatible_server_version for %s: %w", name, err)
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("commit migration %s: %w", name, err)
	}
	return nil
}

func applyCoreMigrationNoTx(ctx context.Context, pool *pgxpool.Pool, name, sqlText string, directives MigrationDirectives) error {
	conn, err := pool.Acquire(ctx)
	if err != nil {
		return fmt.Errorf("acquire direct conn for no-tx migration %s: %w", name, err)
	}
	defer conn.Release()

	locked := false
	defer func() {
		unlockCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_, _ = conn.Exec(unlockCtx, `RESET lock_timeout`)
		_, _ = conn.Exec(unlockCtx, `RESET statement_timeout`)
		if locked {
			_, _ = conn.Exec(unlockCtx, `SELECT pg_advisory_unlock(hashtext($1))`, coreMigrateLockKey)
		}
	}()

	if err := setSessionMigrationTimeouts(ctx, conn, name); err != nil {
		return err
	}
	if _, err := conn.Exec(ctx, `SELECT pg_advisory_lock(hashtext($1))`, coreMigrateLockKey); err != nil {
		return fmt.Errorf("lock no-tx migration %s: %w", name, err)
	}
	locked = true

	var already bool
	if err := conn.QueryRow(ctx,
		`SELECT EXISTS(SELECT 1 FROM schema_migrations WHERE version = $1)`, name,
	).Scan(&already); err != nil {
		return fmt.Errorf("recheck no-tx migration %s: %w", name, err)
	}
	if already {
		return nil
	}

	if err := execNoTxStatements(ctx, conn, name, sqlText); err != nil {
		return err
	}

	if _, err := conn.Exec(ctx, `
		INSERT INTO schema_migrations (version, risk, min_server_version)
		VALUES ($1, $2, $3)
		ON CONFLICT (version) DO NOTHING
	`, name, directives.Risk, directives.MinServerVersion); err != nil {
		return fmt.Errorf("record no-tx migration %s: %w", name, err)
	}
	if directives.MinServerVersion != "" {
		if err := bumpMinCompatibleServerVersionConn(ctx, conn, directives.MinServerVersion); err != nil {
			return fmt.Errorf("update min_compatible_server_version for no-tx %s: %w", name, err)
		}
	}
	return nil
}

func applyModuleMigrationTx(ctx context.Context, pool *pgxpool.Pool, slug, lockKey, name, sqlText string, directives MigrationDirectives) error {
	tx, err := pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("%s: begin migration %s: %w", slug, name, err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	if _, err := tx.Exec(ctx, migrationLocalTimeoutSQL()); err != nil {
		return fmt.Errorf("%s: set timeouts for migration %s: %w", slug, name, err)
	}
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtext($1))`, lockKey); err != nil {
		return fmt.Errorf("%s: lock migration %s: %w", slug, name, err)
	}

	var already bool
	if err := tx.QueryRow(ctx, `
		SELECT EXISTS(
			SELECT 1 FROM module_schema_migrations
			WHERE module_slug = $1 AND version = $2
		)
	`, slug, name).Scan(&already); err != nil {
		return fmt.Errorf("%s: recheck migration %s: %w", slug, name, err)
	}
	if already {
		return nil
	}

	if _, err := tx.Exec(ctx, sqlText); err != nil {
		return fmt.Errorf("%s: apply migration %s: %w", slug, name, err)
	}
	if _, err := tx.Exec(ctx, `
		INSERT INTO module_schema_migrations (module_slug, version, risk, min_server_version)
		VALUES ($1, $2, $3, $4)
		ON CONFLICT (module_slug, version) DO NOTHING
	`, slug, name, directives.Risk, directives.MinServerVersion); err != nil {
		return fmt.Errorf("%s: record migration %s: %w", slug, name, err)
	}
	if directives.MinServerVersion != "" {
		if err := bumpMinCompatibleServerVersionTx(ctx, tx, directives.MinServerVersion); err != nil {
			return fmt.Errorf("%s: update min_compatible_server_version for %s: %w", slug, name, err)
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("%s: commit migration %s: %w", slug, name, err)
	}
	return nil
}

func applyModuleMigrationNoTx(ctx context.Context, pool *pgxpool.Pool, slug, lockKey, name, sqlText string, directives MigrationDirectives) error {
	conn, err := pool.Acquire(ctx)
	if err != nil {
		return fmt.Errorf("%s: acquire direct conn for no-tx migration %s: %w", slug, name, err)
	}
	defer conn.Release()

	locked := false
	defer func() {
		unlockCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_, _ = conn.Exec(unlockCtx, `RESET lock_timeout`)
		_, _ = conn.Exec(unlockCtx, `RESET statement_timeout`)
		if locked {
			_, _ = conn.Exec(unlockCtx, `SELECT pg_advisory_unlock(hashtext($1))`, lockKey)
		}
	}()

	if err := setSessionMigrationTimeouts(ctx, conn, slug+"/"+name); err != nil {
		return err
	}
	if _, err := conn.Exec(ctx, `SELECT pg_advisory_lock(hashtext($1))`, lockKey); err != nil {
		return fmt.Errorf("%s: lock no-tx migration %s: %w", slug, name, err)
	}
	locked = true

	var already bool
	if err := conn.QueryRow(ctx, `
		SELECT EXISTS(
			SELECT 1 FROM module_schema_migrations
			WHERE module_slug = $1 AND version = $2
		)
	`, slug, name).Scan(&already); err != nil {
		return fmt.Errorf("%s: recheck no-tx migration %s: %w", slug, name, err)
	}
	if already {
		return nil
	}

	if err := execNoTxStatements(ctx, conn, slug+"/"+name, sqlText); err != nil {
		return err
	}

	if _, err := conn.Exec(ctx, `
		INSERT INTO module_schema_migrations (module_slug, version, risk, min_server_version)
		VALUES ($1, $2, $3, $4)
		ON CONFLICT (module_slug, version) DO NOTHING
	`, slug, name, directives.Risk, directives.MinServerVersion); err != nil {
		return fmt.Errorf("%s: record no-tx migration %s: %w", slug, name, err)
	}
	if directives.MinServerVersion != "" {
		if err := bumpMinCompatibleServerVersionConn(ctx, conn, directives.MinServerVersion); err != nil {
			return fmt.Errorf("%s: update min_compatible_server_version for no-tx %s: %w", slug, name, err)
		}
	}
	return nil
}

func migrationLocalTimeoutSQL() string {
	return fmt.Sprintf("SET LOCAL lock_timeout = '%s'; SET LOCAL statement_timeout = '%s';",
		DefaultMigrateLockTimeout, DefaultMigrateStmtTimeout)
}

func setSessionMigrationTimeouts(ctx context.Context, conn *pgxpool.Conn, label string) error {
	if _, err := conn.Exec(ctx, fmt.Sprintf("SET lock_timeout = '%s'", DefaultMigrateLockTimeout)); err != nil {
		return fmt.Errorf("set lock_timeout for no-tx migration %s: %w", label, err)
	}
	if _, err := conn.Exec(ctx, fmt.Sprintf("SET statement_timeout = '%s'", DefaultMigrateStmtTimeout)); err != nil {
		return fmt.Errorf("set statement_timeout for no-tx migration %s: %w", label, err)
	}
	return nil
}

func execNoTxStatements(ctx context.Context, conn *pgxpool.Conn, label, sqlText string) error {
	if err := setSessionMigrationTimeouts(ctx, conn, label); err != nil {
		return err
	}

	stmts := SplitSQLStatements(sqlText)
	for i, stmt := range stmts {
		if _, err := conn.Exec(ctx, stmt); err != nil {
			return fmt.Errorf("apply no-tx migration %s (statement %d): %w", label, i+1, err)
		}
	}

	// Verify any CREATE [UNIQUE] INDEX CONCURRENTLY indexes built by this migration exist and are valid.
	indexNames := extractConcurrentIndexNames(sqlText)
	if len(indexNames) > 0 {
		for _, idxName := range indexNames {
			var valid bool
			err := conn.QueryRow(ctx, `
				SELECT i.indisvalid
				FROM pg_index i
				JOIN pg_class c ON c.oid = i.indexrelid
				JOIN pg_namespace n ON n.oid = c.relnamespace
				WHERE n.nspname = current_schema() AND c.relname = $1
			`, idxName).Scan(&valid)
			if err != nil {
				return fmt.Errorf("no-tx migration %s: verify concurrent index %q validity: %w", label, idxName, err)
			}
			if !valid {
				return fmt.Errorf("no-tx migration %s left invalid concurrent index %q (indisvalid=false); drop and rebuild index before retrying", label, idxName)
			}
		}
	}
	return nil
}

func extractConcurrentIndexNames(sqlText string) []string {
	stripped := stripSQLCommentsAndLiterals(sqlText)
	matches := reCreateIndexConcurr.FindAllStringSubmatch(stripped, -1)
	if len(matches) == 0 {
		return nil
	}
	seen := make(map[string]struct{}, len(matches))
	out := make([]string, 0, len(matches))
	for _, m := range matches {
		name := m[1]
		if name == "" {
			name = strings.ToLower(m[2])
		}
		if name == "" {
			continue
		}
		if _, ok := seen[name]; !ok {
			seen[name] = struct{}{}
			out = append(out, name)
		}
	}
	return out
}

// SplitSQLStatements splits a PostgreSQL script into individual top-level statements
// separated by semicolons, respecting single-quoted strings, double-quoted identifiers,
// dollar-quoted blocks ($$...$$ and $tag$...$tag$), line comments (--), and block comments (/* ... */).
// Empty/comment-only segments are omitted.
func SplitSQLStatements(sql string) []string {
	var stmts []string
	var cur strings.Builder
	n := len(sql)
	i := 0
	hasCode := false

	for i < n {
		ch := sql[i]

		// Line comment: -- ... \n
		if ch == '-' && i+1 < n && sql[i+1] == '-' {
			start := i
			i += 2
			for i < n && sql[i] != '\n' {
				i++
			}
			cur.WriteString(sql[start:i])
			continue
		}

		// Block comment (supports nesting in PostgreSQL): /* ... */
		if ch == '/' && i+1 < n && sql[i+1] == '*' {
			start := i
			depth := 1
			i += 2
			for i < n && depth > 0 {
				if sql[i] == '/' && i+1 < n && sql[i+1] == '*' {
					depth++
					i += 2
					continue
				}
				if sql[i] == '*' && i+1 < n && sql[i+1] == '/' {
					depth--
					i += 2
					continue
				}
				i++
			}
			cur.WriteString(sql[start:i])
			continue
		}

		// Single-quoted string literal: '...' (with '' escape)
		if ch == '\'' {
			hasCode = true
			start := i
			i++
			for i < n {
				if sql[i] == '\'' {
					if i+1 < n && sql[i+1] == '\'' {
						i += 2
						continue
					}
					i++
					break
				}
				i++
			}
			cur.WriteString(sql[start:i])
			continue
		}

		// Double-quoted identifier: "..." (with "" escape)
		if ch == '"' {
			hasCode = true
			start := i
			i++
			for i < n {
				if sql[i] == '"' {
					if i+1 < n && sql[i+1] == '"' {
						i += 2
						continue
					}
					i++
					break
				}
				i++
			}
			cur.WriteString(sql[start:i])
			continue
		}

		// Dollar-quoted string: $$...$$ or $tag$...$tag$
		if ch == '$' {
			if tag, ok := matchDollarTag(sql[i:]); ok {
				hasCode = true
				start := i
				i += len(tag)
				endIdx := strings.Index(sql[i:], tag)
				if endIdx < 0 {
					i = n
				} else {
					i += endIdx + len(tag)
				}
				cur.WriteString(sql[start:i])
				continue
			}
		}

		if ch == ';' {
			if hasCode {
				if trimmed := strings.TrimSpace(cur.String()); trimmed != "" {
					stmts = append(stmts, trimmed)
				}
			}
			cur.Reset()
			hasCode = false
			i++
			continue
		}

		if ch != ' ' && ch != '\t' && ch != '\n' && ch != '\r' {
			hasCode = true
		}
		cur.WriteByte(ch)
		i++
	}

	if hasCode {
		if trimmed := strings.TrimSpace(cur.String()); trimmed != "" {
			stmts = append(stmts, trimmed)
		}
	}
	return stmts
}

func matchDollarTag(s string) (string, bool) {
	if len(s) < 2 || s[0] != '$' {
		return "", false
	}
	if s[1] == '$' {
		return "$$", true
	}
	// First char after $ must be letter or underscore (cannot be digit, which is $1 param).
	if !isIdentStart(s[1]) {
		return "", false
	}
	for i := 2; i < len(s); i++ {
		if s[i] == '$' {
			return s[:i+1], true
		}
		if !isIdentPart(s[i]) {
			return "", false
		}
	}
	return "", false
}

func isIdentStart(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || b == '_'
}

func isIdentPart(b byte) bool {
	return isIdentStart(b) || (b >= '0' && b <= '9')
}

func seedDefaults(ctx context.Context, pool *pgxpool.Pool) error {
	const orgID = "00000000-0000-0000-0000-000000000010"
	const adminID = "00000000-0000-0000-0000-000000000011"

	if _, err := pool.Exec(ctx, `
		INSERT INTO organizations (id, slug, name)
		VALUES ($1, 'default', 'FDBase 默认组织')
		ON CONFLICT (slug) DO NOTHING
	`, orgID); err != nil {
		return fmt.Errorf("seed organization: %w", err)
	}

	if _, err := pool.Exec(ctx, `
		INSERT INTO users (id, org_id, username, email, display_name, role)
		VALUES ($1, $2, 'admin', 'admin@fdbase.local', '系统管理员', 'owner')
		ON CONFLICT DO NOTHING
	`, adminID, orgID); err != nil {
		return fmt.Errorf("seed admin user: %w", err)
	}

	for _, sp := range DefaultSpaces() {
		if _, err := pool.Exec(ctx, `
			INSERT INTO spaces (id, org_id, owner_id, kind, slug, name, description, mount_path)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
			ON CONFLICT (org_id, slug) DO NOTHING
		`, sp.ID, orgID, adminID, sp.Kind, sp.Slug, sp.Name, sp.Description, sp.MountPath); err != nil {
			return fmt.Errorf("seed space %s: %w", sp.Slug, err)
		}
	}
	return nil
}
