package storage

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

const (
	// MinSupportedPGMajor is the minimum supported PostgreSQL major version for FDBase.
	MinSupportedPGMajor = 17
	// DefaultBlockingQueryThresholdSeconds flags active/idle-in-tx queries running longer than 30s.
	DefaultBlockingQueryThresholdSeconds = 30
)

// AppliedMigrationRecord captures one applied migration row from schema_migrations or
// module_schema_migrations.
type AppliedMigrationRecord struct {
	Version             string    `json:"version"`
	AppliedAt           time.Time `json:"applied_at"`
	Risk                string    `json:"risk,omitempty"`
	MinServerVersion    string    `json:"min_server_version,omitempty"`
	Ownership           string    `json:"ownership,omitempty"`
	ExternalOwnerSchema string    `json:"external_owner_schema,omitempty"`
}

// SchemaStatusReport is a structured, JSON-serializable read-only snapshot of FDBase's
// PostgreSQL schema state across core and all built-in modules.
type SchemaStatusReport struct {
	DatabaseName               string                              `json:"database_name"`
	PGVersion                  string                              `json:"pg_version"`
	PGMajorVersion             int                                 `json:"pg_major_version"`
	MinCompatibleServerVersion string                              `json:"min_compatible_server_version,omitempty"`
	LastMigratedServerVersion  string                              `json:"last_migrated_server_version,omitempty"`
	CoreHead                   string                              `json:"core_head,omitempty"`
	CoreAppliedCount           int                                 `json:"core_applied_count"`
	CoreApplied                []AppliedMigrationRecord            `json:"core_applied"`
	CorePending                []string                            `json:"core_pending"`
	ModuleHeads                map[string]string                   `json:"module_heads"`
	Modules                    map[string][]AppliedMigrationRecord `json:"modules"`
	ExternalOwnedModules       map[string]string                   `json:"external_owned_modules,omitempty"`
	CheckedAt                  time.Time                           `json:"checked_at"`
}

// BlockingQuery describes a long-running PostgreSQL query or idle-in-transaction session
// (> 30s) that could block DDL migrations.
type BlockingQuery struct {
	PID             int32  `json:"pid"`
	Username        string `json:"username"`
	State           string `json:"state"`
	DurationSeconds int64  `json:"duration_seconds"`
	WaitEventType   string `json:"wait_event_type,omitempty"`
	QuerySnippet    string `json:"query_snippet,omitempty"`
}

// PreflightCheckItem records one individual read-only preflight check result.
type PreflightCheckItem struct {
	Name    string `json:"name"`
	Status  string `json:"status"` // "pass", "warn", "fail"
	Message string `json:"message"`
}

// DatabaseCapabilities describes optional PostgreSQL server capabilities detected at preflight
// or runtime so pure standard PG17 deployments (without pgvector) can boot cleanly.
type DatabaseCapabilities struct {
	PGVector          bool   `json:"pgvector"`
	PGVectorAvailable bool   `json:"pgvector_available"`
	PGVectorVersion   string `json:"pgvector_version,omitempty"`
}

// MigrateCheckOptions customizes MigrateCheck behavior.
type MigrateCheckOptions struct {
	// CurrentVersion optionally enables the Startup Schema Version Guard check during preflight.
	CurrentVersion string
	// KnownModuleMigrations optionally lists embedded migrations per module slug for guard checks.
	KnownModuleMigrations map[string][]string
	// BlockingQueryThresholdSeconds overrides the default 30s long-running query threshold.
	BlockingQueryThresholdSeconds int
	// CheckPGVector explicitly opts in to probing and reporting the optional `vector` (pgvector)
	// extension (e.g. when `ext-rag-pgvector` is enabled). Defaults to false so pure standard
	// PostgreSQL 17 bare-kernel deployments emit zero noisy pgvector warnings.
	CheckPGVector bool
	// RequirePGVector promotes missing pgvector from a non-blocking warning to a hard preflight error.
	// Implies CheckPGVector. Defaults to false so pure standard PostgreSQL 17 passes preflight without pgvector.
	RequirePGVector bool
}

// MigrateCheckReport is the structured JSON output of the pure read-only `MigrateCheck`
// preflight (`fdbased --migrate-check`).
type MigrateCheckReport struct {
	OK                       bool                       `json:"ok"`
	CheckedAt                time.Time                  `json:"checked_at"`
	DatabaseName             string                     `json:"database_name"`
	CurrentUser              string                     `json:"current_user"`
	PGVersion                string                     `json:"pg_version"`
	PGMajorVersion           int                        `json:"pg_major_version"`
	InRecovery               bool                       `json:"in_recovery"`
	Capabilities             DatabaseCapabilities       `json:"capabilities"`
	VectorExtensionInstalled bool                       `json:"vector_extension_installed"`
	VectorExtensionVersion   string                     `json:"vector_extension_version,omitempty"`
	VectorExtensionAvailable bool                       `json:"vector_extension_available"`
	HasCreatePrivilege       bool                       `json:"has_create_privilege"`
	BlockingQueries          []BlockingQuery            `json:"blocking_queries"`
	Schema                   SchemaStatusReport         `json:"schema"`
	Compatibility            *SchemaCompatibilityReport `json:"compatibility,omitempty"`
	Checks                   []PreflightCheckItem       `json:"checks"`
	Warnings                 []string                   `json:"warnings"`
	Errors                   []string                   `json:"errors"`
}

// HasPGVector reports whether the optional pgvector extension is installed and active.
func (r MigrateCheckReport) HasPGVector() bool {
	return r.VectorExtensionInstalled || r.Capabilities.PGVector
}

// DetectCapabilities performs a strictly read-only probe of optional PostgreSQL extensions.
func DetectCapabilities(ctx context.Context, pool *pgxpool.Pool) DatabaseCapabilities {
	var caps DatabaseCapabilities
	if pool == nil {
		return caps
	}
	var extVer string
	if err := pool.QueryRow(ctx, `SELECT extversion FROM pg_extension WHERE extname = 'vector'`).Scan(&extVer); err == nil && extVer != "" {
		caps.PGVector = true
		caps.PGVectorAvailable = true
		caps.PGVectorVersion = extVer
		return caps
	}
	var avail bool
	if err := pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM pg_available_extensions WHERE name = 'vector')`).Scan(&avail); err == nil {
		caps.PGVectorAvailable = avail
	}
	return caps
}

// HasPGVector reports whether the pgvector (`vector`) extension is installed in the target database.
func HasPGVector(ctx context.Context, pool *pgxpool.Pool) bool {
	return DetectCapabilities(ctx, pool).PGVector
}

// Err returns a non-nil error summarizing all failed preflight checks when !r.OK.
func (r MigrateCheckReport) Err() error {
	if r.OK {
		return nil
	}
	if len(r.Errors) == 0 {
		return errors.New("storage: migrate preflight check failed")
	}
	return fmt.Errorf("storage: migrate preflight check failed: %s", strings.Join(r.Errors, "; "))
}

// SchemaStatus performs a strictly read-only inspection of PostgreSQL version,
// `schema_metadata`, `schema_migrations`, and `module_schema_migrations`.
// Missing migration tables on a fresh database are handled gracefully without error.
func SchemaStatus(ctx context.Context, directPool *pgxpool.Pool) (SchemaStatusReport, error) {
	if directPool == nil {
		return SchemaStatusReport{}, errors.New("storage: direct pool is required for schema status")
	}

	report := SchemaStatusReport{
		CoreApplied: make([]AppliedMigrationRecord, 0),
		CorePending: make([]string, 0),
		ModuleHeads: make(map[string]string),
		Modules:     make(map[string][]AppliedMigrationRecord),
		CheckedAt:   time.Now().UTC(),
	}

	var versionNumStr string
	if err := directPool.QueryRow(ctx, `
		SELECT version(), current_setting('server_version_num'), current_database()
	`).Scan(&report.PGVersion, &versionNumStr, &report.DatabaseName); err != nil {
		return report, fmt.Errorf("storage: query postgres metadata: %w", err)
	}
	if vNum, err := strconv.Atoi(strings.TrimSpace(versionNumStr)); err == nil {
		report.PGMajorVersion = vNum / 10000
	}

	// 1. Read schema_metadata if present.
	if tableExists(ctx, directPool, "schema_metadata") {
		rows, err := directPool.Query(ctx, `SELECT key, value FROM schema_metadata`)
		if err != nil {
			return report, fmt.Errorf("storage: query schema_metadata: %w", err)
		}
		for rows.Next() {
			var k, v string
			if err := rows.Scan(&k, &v); err != nil {
				rows.Close()
				return report, fmt.Errorf("storage: scan schema_metadata: %w", err)
			}
			switch k {
			case metaKeyMinCompatibleVersion:
				report.MinCompatibleServerVersion = strings.TrimSpace(v)
			case metaKeyLastMigratedVersion:
				report.LastMigratedServerVersion = strings.TrimSpace(v)
			}
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return report, fmt.Errorf("storage: iterate schema_metadata: %w", err)
		}
	}

	// 2. Read core schema_migrations if present.
	appliedCoreSet := make(map[string]struct{})
	if tableExists(ctx, directPool, "schema_migrations") {
		hasMetaCols := tableHasColumn(ctx, directPool, "schema_migrations", "risk") &&
			tableHasColumn(ctx, directPool, "schema_migrations", "min_server_version")

		query := `SELECT version, applied_at, 'safe', '' FROM schema_migrations ORDER BY version ASC`
		if hasMetaCols {
			query = `SELECT version, applied_at, COALESCE(risk, 'safe'), COALESCE(min_server_version, '') FROM schema_migrations ORDER BY version ASC`
		}
		rows, err := directPool.Query(ctx, query)
		if err != nil {
			return report, fmt.Errorf("storage: query schema_migrations: %w", err)
		}
		for rows.Next() {
			var rec AppliedMigrationRecord
			if err := rows.Scan(&rec.Version, &rec.AppliedAt, &rec.Risk, &rec.MinServerVersion); err != nil {
				rows.Close()
				return report, fmt.Errorf("storage: scan schema_migrations: %w", err)
			}
			report.CoreApplied = append(report.CoreApplied, rec)
			appliedCoreSet[rec.Version] = struct{}{}
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return report, fmt.Errorf("storage: iterate schema_migrations: %w", err)
		}
		report.CoreAppliedCount = len(report.CoreApplied)
		if len(report.CoreApplied) > 0 {
			report.CoreHead = report.CoreApplied[len(report.CoreApplied)-1].Version
		}
	}

	for _, embedded := range EmbeddedCoreMigrations() {
		if _, ok := appliedCoreSet[embedded]; !ok {
			report.CorePending = append(report.CorePending, embedded)
		}
	}

	// 3. Read module_schema_migrations if present.
	if tableExists(ctx, directPool, "module_schema_migrations") {
		hasMetaCols := tableHasColumn(ctx, directPool, "module_schema_migrations", "risk") &&
			tableHasColumn(ctx, directPool, "module_schema_migrations", "min_server_version")
		hasOwnershipCol := tableHasColumn(ctx, directPool, "module_schema_migrations", "ownership")
		hasOwnerSchemaCol := tableHasColumn(ctx, directPool, "module_schema_migrations", "external_owner_schema")

		riskExpr := `'safe'`
		minVerExpr := `''`
		if hasMetaCols {
			riskExpr = `COALESCE(risk, 'safe')`
			minVerExpr = `COALESCE(min_server_version, '')`
		}
		ownershipExpr := `'builtin'`
		if hasOwnershipCol {
			ownershipExpr = `COALESCE(NULLIF(ownership, ''), 'builtin')`
		}
		ownerSchemaExpr := `''`
		if hasOwnerSchemaCol {
			ownerSchemaExpr = `COALESCE(external_owner_schema, '')`
		}

		query := fmt.Sprintf(
			`SELECT module_slug, version, applied_at, %s, %s, %s, %s FROM module_schema_migrations ORDER BY module_slug ASC, version ASC`,
			riskExpr, minVerExpr, ownershipExpr, ownerSchemaExpr,
		)
		rows, err := directPool.Query(ctx, query)
		if err != nil {
			return report, fmt.Errorf("storage: query module_schema_migrations: %w", err)
		}
		for rows.Next() {
			var slug string
			var rec AppliedMigrationRecord
			if err := rows.Scan(&slug, &rec.Version, &rec.AppliedAt, &rec.Risk, &rec.MinServerVersion, &rec.Ownership, &rec.ExternalOwnerSchema); err != nil {
				rows.Close()
				return report, fmt.Errorf("storage: scan module_schema_migrations: %w", err)
			}
			report.Modules[slug] = append(report.Modules[slug], rec)
			if rec.Version != ExternalOwnedSentinelVersion || report.ModuleHeads[slug] == "" {
				report.ModuleHeads[slug] = rec.Version
			}
			if strings.EqualFold(strings.TrimSpace(rec.Ownership), MigrationOwnershipExternalOwned) {
				if report.ExternalOwnedModules == nil {
					report.ExternalOwnedModules = make(map[string]string)
				}
				report.ExternalOwnedModules[slug] = strings.TrimSpace(rec.ExternalOwnerSchema)
			}
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return report, fmt.Errorf("storage: iterate module_schema_migrations: %w", err)
		}
	}

	return report, nil
}

// MigrateCheck executes a strictly read-only preflight check suitable for `fdbased --migrate-check`:
//  1. PostgreSQL major version >= 17 and primary (not hot-standby recovery)
//  2. `vector` (pgvector) extension installed or available
//  3. Direct DDL privilege (`CREATE` on `public` schema)
//  4. Long-running / blocking queries (> 30s) in `pg_stat_activity`
//  5. Current core & module schema heads and pending migrations
//  6. Optional Startup Schema Version Guard compatibility check when CurrentVersion is provided
func MigrateCheck(ctx context.Context, directPool *pgxpool.Pool, opts ...MigrateCheckOptions) (MigrateCheckReport, error) {
	if directPool == nil {
		return MigrateCheckReport{}, errors.New("storage: direct pool is required for migrate check")
	}

	var opt MigrateCheckOptions
	if len(opts) > 0 {
		opt = opts[0]
	}
	thresholdSecs := opt.BlockingQueryThresholdSeconds
	if thresholdSecs <= 0 {
		thresholdSecs = DefaultBlockingQueryThresholdSeconds
	}

	report := MigrateCheckReport{
		OK:              true,
		CheckedAt:       time.Now().UTC(),
		BlockingQueries: make([]BlockingQuery, 0),
		Checks:          make([]PreflightCheckItem, 0, 6),
		Warnings:        make([]string, 0),
		Errors:          make([]string, 0),
	}

	addFail := func(name, msg string) {
		report.OK = false
		report.Errors = append(report.Errors, msg)
		report.Checks = append(report.Checks, PreflightCheckItem{Name: name, Status: "fail", Message: msg})
	}
	addWarn := func(name, msg string) {
		report.Warnings = append(report.Warnings, msg)
		report.Checks = append(report.Checks, PreflightCheckItem{Name: name, Status: "warn", Message: msg})
	}
	addPass := func(name, msg string) {
		report.Checks = append(report.Checks, PreflightCheckItem{Name: name, Status: "pass", Message: msg})
	}

	// 1. Inspect schema status + PG version (read-only).
	schemaStatus, err := SchemaStatus(ctx, directPool)
	if err != nil {
		return report, err
	}
	report.Schema = schemaStatus
	report.DatabaseName = schemaStatus.DatabaseName
	report.PGVersion = schemaStatus.PGVersion
	report.PGMajorVersion = schemaStatus.PGMajorVersion

	if report.PGMajorVersion < MinSupportedPGMajor {
		addFail("pg_version", fmt.Sprintf("PostgreSQL major version %d is unsupported; FDBase requires PostgreSQL >= %d", report.PGMajorVersion, MinSupportedPGMajor))
	} else {
		addPass("pg_version", fmt.Sprintf("PostgreSQL %d detected (%s)", report.PGMajorVersion, report.DatabaseName))
	}

	// 2. Check current_user, pg_is_in_recovery(), and public schema CREATE privilege.
	if err := directPool.QueryRow(ctx, `
		SELECT current_user, pg_is_in_recovery(), has_schema_privilege(current_user, 'public', 'CREATE')
	`).Scan(&report.CurrentUser, &report.InRecovery, &report.HasCreatePrivilege); err != nil {
		return report, fmt.Errorf("storage: check direct ddl privileges: %w", err)
	}

	if report.InRecovery {
		addFail("primary_writable", "database is in read-only recovery mode (standby replica); migrations require a writable primary Direct DSN")
	} else {
		addPass("primary_writable", "database is writable primary")
	}

	if !report.HasCreatePrivilege {
		addFail("ddl_privilege", fmt.Sprintf("role %q lacks CREATE privilege on schema public required for DDL migrations", report.CurrentUser))
	} else {
		addPass("ddl_privilege", fmt.Sprintf("role %q holds CREATE privilege on schema public", report.CurrentUser))
	}

	// 3. Probe optional pgvector (`vector`) capability ONLY when explicitly opted in via
	// CheckPGVector or RequirePGVector (pure PG17 bare-kernel deployments emit 0 pgvector warnings).
	if opt.CheckPGVector || opt.RequirePGVector {
		caps := DetectCapabilities(ctx, directPool)
		report.Capabilities = caps
		report.VectorExtensionInstalled = caps.PGVector
		report.VectorExtensionVersion = caps.PGVectorVersion
		report.VectorExtensionAvailable = caps.PGVectorAvailable
		switch {
		case caps.PGVector:
			addPass("vector_extension", fmt.Sprintf("optional pgvector extension installed (v%s)", caps.PGVectorVersion))
		case caps.PGVectorAvailable:
			addWarn("vector_extension", "optional pgvector extension 'vector' is available on server but not yet installed in this database (will be created when ext-rag-pgvector migrates if permitted)")
		case opt.RequirePGVector:
			addFail("vector_extension", "required PostgreSQL extension 'vector' (pgvector) is neither installed nor available on the server")
		default:
			addWarn("vector_extension", "optional PostgreSQL extension 'vector' (pgvector) is not installed; core PG17 FTS and native knowledge tools remain active while semantic vector search is disabled")
		}
	}

	// 4. Inspect pg_stat_activity for long-running / blocking queries (> 30s).
	rows, err := directPool.Query(ctx, `
		SELECT pid,
		       COALESCE(usename, ''),
		       COALESCE(state, ''),
		       GREATEST(0, EXTRACT(EPOCH FROM (now() - COALESCE(query_start, xact_start, state_change, now())))::bigint) AS duration_secs,
		       COALESCE(wait_event_type, ''),
		       LEFT(regexp_replace(COALESCE(query, ''), '\s+', ' ', 'g'), 160)
		FROM pg_stat_activity
		WHERE datname = current_database()
		  AND pid <> pg_backend_pid()
		  AND state IS NOT NULL
		  AND state <> 'idle'
		  AND COALESCE(xact_start, query_start) IS NOT NULL
		  AND now() - COALESCE(xact_start, query_start) > make_interval(secs => $1)
		ORDER BY duration_secs DESC
		LIMIT 20
	`, thresholdSecs)
	if err != nil {
		addWarn("blocking_queries", fmt.Sprintf("could not inspect pg_stat_activity (insufficient privileges?): %v", err))
	} else {
		for rows.Next() {
			var bq BlockingQuery
			if scanErr := rows.Scan(&bq.PID, &bq.Username, &bq.State, &bq.DurationSeconds, &bq.WaitEventType, &bq.QuerySnippet); scanErr == nil {
				report.BlockingQueries = append(report.BlockingQueries, bq)
			}
		}
		rows.Close()
		if len(report.BlockingQueries) > 0 {
			addFail("blocking_queries", fmt.Sprintf("detected %d long-running/blocking transaction(s) exceeding %ds (longest pid=%d state=%s duration=%ds); wait or terminate before running DDL migrations",
				len(report.BlockingQueries), thresholdSecs, report.BlockingQueries[0].PID, report.BlockingQueries[0].State, report.BlockingQueries[0].DurationSeconds))
		} else {
			addPass("blocking_queries", fmt.Sprintf("no long-running/blocking queries exceeding %ds", thresholdSecs))
		}
	}

	// 5. Optional Startup Schema Version Guard check.
	if strings.TrimSpace(opt.CurrentVersion) != "" {
		compat := EvaluateSchemaCompatibility(
			opt.CurrentVersion,
			schemaStatus.MinCompatibleServerVersion,
			schemaStatus.CoreApplied,
			schemaStatus.Modules,
			EmbeddedCoreMigrations(),
			opt.KnownModuleMigrations,
		)
		compat.LastMigratedServerVersion = schemaStatus.LastMigratedServerVersion
		compat.CoreHead = schemaStatus.CoreHead
		compat.ModuleHeads = schemaStatus.ModuleHeads
		report.Compatibility = &compat
		if !compat.Compatible {
			addFail("schema_compatibility", compat.Reason+" "+compat.Remediation)
		} else {
			addPass("schema_compatibility", fmt.Sprintf("server %s is compatible with database schema (core_head=%s, modules=%d)",
				opt.CurrentVersion, nonEmptyOrDefault(schemaStatus.CoreHead, "<empty>"), len(schemaStatus.ModuleHeads)))
		}
	}

	// Summarize current schema heads cleanly.
	modKeys := make([]string, 0, len(schemaStatus.ModuleHeads))
	for k := range schemaStatus.ModuleHeads {
		modKeys = append(modKeys, k)
	}
	sort.Strings(modKeys)
	addPass("schema_heads", fmt.Sprintf("core=%s (%d applied, %d pending), modules=%d",
		nonEmptyOrDefault(schemaStatus.CoreHead, "<none>"),
		schemaStatus.CoreAppliedCount,
		len(schemaStatus.CorePending),
		len(modKeys),
	))

	return report, nil
}

func tableExists(ctx context.Context, pool *pgxpool.Pool, tableName string) bool {
	var reg *string
	if err := pool.QueryRow(ctx, `SELECT to_regclass($1)::text`, "public."+tableName).Scan(&reg); err != nil {
		return false
	}
	return reg != nil && *reg != ""
}

func tableHasColumn(ctx context.Context, pool *pgxpool.Pool, tableName, colName string) bool {
	var exists bool
	if err := pool.QueryRow(ctx, `
		SELECT EXISTS(
			SELECT 1
			FROM information_schema.columns
			WHERE table_schema = 'public'
			  AND table_name = $1
			  AND column_name = $2
		)
	`, tableName, colName).Scan(&exists); err != nil {
		return false
	}
	return exists
}
