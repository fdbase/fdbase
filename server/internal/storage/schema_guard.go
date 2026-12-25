package storage

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"strconv"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// ErrIncompatibleSchema is returned by CheckSchemaCompatibility when the running FDBase binary
// is older than the PostgreSQL schema's min_compatible_server_version or encounters an unknown
// future breaking migration.
var ErrIncompatibleSchema = errors.New("storage: incompatible database schema version")

// BlockingMigration identifies a single core or module migration that prevents an older binary
// from safely starting against the database.
type BlockingMigration struct {
	Scope            string `json:"scope"` // "core" or "module:<slug>"
	Version          string `json:"version"`
	Risk             string `json:"risk,omitempty"`
	MinServerVersion string `json:"min_server_version,omitempty"`
}

// SchemaCompatibilityReport describes the result of the startup Schema Version Guard.
type SchemaCompatibilityReport struct {
	Compatible                 bool                `json:"compatible"`
	CurrentServerVersion       string              `json:"current_server_version"`
	MinCompatibleServerVersion string              `json:"min_compatible_server_version,omitempty"`
	LastMigratedServerVersion  string              `json:"last_migrated_server_version,omitempty"`
	CoreHead                   string              `json:"core_head,omitempty"`
	ModuleHeads                map[string]string   `json:"module_heads,omitempty"`
	ExternalOwnedModules       []string            `json:"external_owned_modules,omitempty"`
	BlockingMigrations         []BlockingMigration `json:"blocking_migrations,omitempty"`
	Reason                     string              `json:"reason,omitempty"`
	Remediation                string              `json:"remediation,omitempty"`
}

// CheckSchemaCompatibilityOptions lets callers supply the known embedded migrations for
// core and all 8 built-in modules. When KnownCoreMigrations is empty, EmbeddedCoreMigrations()
// is used automatically.
type CheckSchemaCompatibilityOptions struct {
	KnownCoreMigrations   []string
	KnownModuleMigrations map[string][]string
}

// CheckSchemaCompatibility implements the Startup Schema Version Guard across BOTH core
// `schema_migrations` AND all 8 modules' `module_schema_migrations` plus `schema_metadata`.
//
// It is strictly read-only: on a brand-new empty database where migration tables do not yet
// exist, it returns Compatible=true, nil. If the running binary (`currentVersion`) is older
// than the database's `min_compatible_server_version` or encounters an unknown future breaking
// migration, it refuses startup by returning an error wrapping ErrIncompatibleSchema with an
// explicit, actionable backup/restore remediation message.
func CheckSchemaCompatibility(
	ctx context.Context,
	pool *pgxpool.Pool,
	currentVersion string,
	opts ...CheckSchemaCompatibilityOptions,
) (SchemaCompatibilityReport, error) {
	if pool == nil {
		return SchemaCompatibilityReport{}, errors.New("storage: pool is required for schema compatibility check")
	}

	var opt CheckSchemaCompatibilityOptions
	if len(opts) > 0 {
		opt = opts[0]
	}
	knownCore := opt.KnownCoreMigrations
	if len(knownCore) == 0 {
		knownCore = EmbeddedCoreMigrations()
	}

	status, err := SchemaStatus(ctx, pool)
	if err != nil {
		return SchemaCompatibilityReport{}, fmt.Errorf("storage: inspect schema status for compatibility guard: %w", err)
	}

	report := EvaluateSchemaCompatibility(
		currentVersion,
		status.MinCompatibleServerVersion,
		status.CoreApplied,
		status.Modules,
		knownCore,
		opt.KnownModuleMigrations,
	)
	report.LastMigratedServerVersion = status.LastMigratedServerVersion
	report.CoreHead = status.CoreHead
	report.ModuleHeads = status.ModuleHeads

	if !report.Compatible {
		return report, fmt.Errorf("%w: %s %s", ErrIncompatibleSchema, report.Reason, report.Remediation)
	}
	return report, nil
}

// EvaluateSchemaCompatibility runs the pure, deterministic Startup Schema Version Guard check
// without requiring a live PostgreSQL connection.
func EvaluateSchemaCompatibility(
	currentVersion string,
	minCompatVersion string,
	appliedCore []AppliedMigrationRecord,
	appliedModules map[string][]AppliedMigrationRecord,
	knownCore []string,
	knownModules map[string][]string,
) SchemaCompatibilityReport {
	cur := strings.TrimSpace(currentVersion)
	minCompat := strings.TrimSpace(minCompatVersion)

	report := SchemaCompatibilityReport{
		Compatible:                 true,
		CurrentServerVersion:       cur,
		MinCompatibleServerVersion: minCompat,
		ModuleHeads:                make(map[string]string),
	}

	knownCoreSet := make(map[string]struct{}, len(knownCore))
	for _, v := range knownCore {
		knownCoreSet[v] = struct{}{}
	}

	// Track the highest required server version discovered across metadata + migrations.
	requiredVersion := minCompat
	var reasons []string

	// 1. Check global min_compatible_server_version from schema_metadata.
	if minCompat != "" && cur != "" {
		if cmp, err := CompareSemVer(cur, minCompat); err == nil && cmp < 0 {
			report.Compatible = false
			reasons = append(reasons, fmt.Sprintf("server binary %s is older than database min_compatible_server_version %s", cur, minCompat))
		}
	}

	// 2. Inspect applied core migrations for unknown future breaking / version-gated rows.
	for _, rec := range appliedCore {
		_, known := knownCoreSet[rec.Version]
		blocked := false

		if rec.MinServerVersion != "" && cur != "" {
			if cmp, err := CompareSemVer(cur, rec.MinServerVersion); err == nil && cmp < 0 {
				blocked = true
				requiredVersion = maxSemVer(requiredVersion, rec.MinServerVersion)
			}
		}
		if !known && strings.EqualFold(strings.TrimSpace(rec.Risk), "breaking") {
			blocked = true
		}

		if blocked {
			report.Compatible = false
			report.BlockingMigrations = append(report.BlockingMigrations, BlockingMigration{
				Scope:            "core",
				Version:          rec.Version,
				Risk:             rec.Risk,
				MinServerVersion: rec.MinServerVersion,
			})
		}
	}

	// 3. Inspect all built-in modules' applied migrations in module_schema_migrations.
	slugs := make([]string, 0, len(appliedModules))
	for slug := range appliedModules {
		slugs = append(slugs, slug)
	}
	sort.Strings(slugs)

	for _, slug := range slugs {
		records := appliedModules[slug]
		externalOwned := false
		for _, rec := range records {
			if rec.Version != ExternalOwnedSentinelVersion || report.ModuleHeads[slug] == "" {
				report.ModuleHeads[slug] = rec.Version
			}
			if strings.EqualFold(strings.TrimSpace(rec.Ownership), MigrationOwnershipExternalOwned) {
				externalOwned = true
			}
		}
		// Modules handed off to external plugins (ADR-0006 Option B) are marked external_owned:
		// core startup guard skips built-in version conflict checks and preserves all tables intact.
		if externalOwned {
			report.ExternalOwnedModules = append(report.ExternalOwnedModules, slug)
			continue
		}
		var knownSet map[string]struct{}
		if knownModules != nil {
			if list, ok := knownModules[slug]; ok {
				knownSet = make(map[string]struct{}, len(list))
				for _, v := range list {
					knownSet[v] = struct{}{}
				}
			}
		}

		for _, rec := range records {
			known := false
			if knownSet != nil {
				_, known = knownSet[rec.Version]
			}
			blocked := false

			if rec.MinServerVersion != "" && cur != "" {
				if cmp, err := CompareSemVer(cur, rec.MinServerVersion); err == nil && cmp < 0 {
					blocked = true
					requiredVersion = maxSemVer(requiredVersion, rec.MinServerVersion)
				}
			}
			// If knownModules was provided (or even if not, a breaking migration with higher version
			// or unknown to this binary blocks downgrade).
			if strings.EqualFold(strings.TrimSpace(rec.Risk), "breaking") && !known {
				// Only flag as unknown breaking if either knownModules is supplied (proving it's unknown
				// to this binary) OR rec.MinServerVersion was already older-checked above.
				if knownModules != nil {
					blocked = true
				}
			}

			if blocked {
				report.Compatible = false
				report.BlockingMigrations = append(report.BlockingMigrations, BlockingMigration{
					Scope:            "module:" + slug,
					Version:          rec.Version,
					Risk:             rec.Risk,
					MinServerVersion: rec.MinServerVersion,
				})
			}
		}
	}

	if !report.Compatible {
		if len(report.BlockingMigrations) > 0 {
			parts := make([]string, 0, len(report.BlockingMigrations))
			for _, bm := range report.BlockingMigrations {
				detail := bm.Scope + "/" + bm.Version
				if bm.Risk != "" && bm.Risk != "safe" {
					detail += fmt.Sprintf(" [risk=%s]", bm.Risk)
				}
				if bm.MinServerVersion != "" {
					detail += fmt.Sprintf(" [min_server=%s]", bm.MinServerVersion)
				}
				parts = append(parts, detail)
			}
			reasons = append(reasons, fmt.Sprintf("blocking future schema migrations detected: %s", strings.Join(parts, ", ")))
		}
		report.Reason = strings.Join(reasons, "; ") + "."
		targetVer := requiredVersion
		if targetVer == "" {
			targetVer = "the newer release that migrated this database"
		} else {
			targetVer = ">= " + targetVer
		}
		report.Remediation = fmt.Sprintf(
			"Refusing to start %s to prevent corrupting PostgreSQL data. Either upgrade the FDBase server binary to %s, or stop FDBase and restore a verified pre-upgrade pg_dump backup (e.g. extract dump.sql from <DATA_DIR>/backups/<backup_id>.tar.gz and run psql \"$FDBASE_DATABASE_DIRECT_URL\" -f dump.sql into a clean database) before running %s.",
			nonEmptyOrDefault(cur, "this older binary"),
			targetVer,
			nonEmptyOrDefault(cur, "this version"),
		)
	}

	return report
}

// RecordServerSchemaMetadata records the currently running server version in `schema_metadata`
// after migrations succeed and monotonically raises `min_compatible_server_version` if
// minCompatibleVersion is newer than the currently stored floor.
func RecordServerSchemaMetadata(ctx context.Context, pool *pgxpool.Pool, serverVersion, minCompatibleVersion string) error {
	if pool == nil {
		return errors.New("storage: pool is required to record schema metadata")
	}
	if err := ensureSchemaMetadataTable(ctx, pool); err != nil {
		return err
	}
	if v := strings.TrimSpace(serverVersion); v != "" {
		if err := upsertSchemaMetadata(ctx, pool, metaKeyLastMigratedVersion, v); err != nil {
			return err
		}
	}
	if mv := strings.TrimSpace(minCompatibleVersion); mv != "" {
		tx, err := pool.Begin(ctx)
		if err != nil {
			return fmt.Errorf("begin schema_metadata update: %w", err)
		}
		defer func() { _ = tx.Rollback(ctx) }()
		if err := bumpMinCompatibleServerVersionTx(ctx, tx, mv); err != nil {
			return err
		}
		if err := tx.Commit(ctx); err != nil {
			return fmt.Errorf("commit schema_metadata update: %w", err)
		}
	}
	return nil
}

func upsertSchemaMetadata(ctx context.Context, pool *pgxpool.Pool, key, value string) error {
	_, err := pool.Exec(ctx, `
		INSERT INTO schema_metadata (key, value, updated_at)
		VALUES ($1, $2, now())
		ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
	`, key, value)
	if err != nil {
		return fmt.Errorf("upsert schema_metadata[%s]: %w", key, err)
	}
	return nil
}

func bumpMinCompatibleServerVersionTx(ctx context.Context, tx pgx.Tx, candidate string) error {
	candidate = strings.TrimSpace(candidate)
	if candidate == "" {
		return nil
	}
	var current string
	err := tx.QueryRow(ctx, `SELECT value FROM schema_metadata WHERE key = $1 FOR UPDATE`, metaKeyMinCompatibleVersion).Scan(&current)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return err
	}
	if current != "" {
		if cmp, cmpErr := CompareSemVer(candidate, current); cmpErr == nil && cmp <= 0 {
			return nil
		}
	}
	_, err = tx.Exec(ctx, `
		INSERT INTO schema_metadata (key, value, updated_at)
		VALUES ($1, $2, now())
		ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
	`, metaKeyMinCompatibleVersion, candidate)
	return err
}

func bumpMinCompatibleServerVersionConn(ctx context.Context, conn *pgxpool.Conn, candidate string) error {
	candidate = strings.TrimSpace(candidate)
	if candidate == "" {
		return nil
	}
	var current string
	err := conn.QueryRow(ctx, `SELECT value FROM schema_metadata WHERE key = $1`, metaKeyMinCompatibleVersion).Scan(&current)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return err
	}
	if current != "" {
		if cmp, cmpErr := CompareSemVer(candidate, current); cmpErr == nil && cmp <= 0 {
			return nil
		}
	}
	_, err = conn.Exec(ctx, `
		INSERT INTO schema_metadata (key, value, updated_at)
		VALUES ($1, $2, now())
		ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
	`, metaKeyMinCompatibleVersion, candidate)
	return err
}

type parsedSemVer struct {
	major int
	minor int
	patch int
	pre   string
}

func parseSemVer(raw string) (parsedSemVer, error) {
	s := strings.TrimSpace(raw)
	s = strings.TrimPrefix(strings.TrimPrefix(s, "v"), "V")
	if idx := strings.IndexByte(s, '+'); idx >= 0 {
		s = s[:idx]
	}
	var pre string
	if idx := strings.IndexByte(s, '-'); idx >= 0 {
		pre = s[idx+1:]
		s = s[:idx]
	}
	parts := strings.Split(s, ".")
	if len(parts) != 3 {
		return parsedSemVer{}, fmt.Errorf("invalid semver %q", raw)
	}
	maj, err := strconv.Atoi(parts[0])
	if err != nil || maj < 0 {
		return parsedSemVer{}, fmt.Errorf("invalid semver major %q", raw)
	}
	min, err := strconv.Atoi(parts[1])
	if err != nil || min < 0 {
		return parsedSemVer{}, fmt.Errorf("invalid semver minor %q", raw)
	}
	pat, err := strconv.Atoi(parts[2])
	if err != nil || pat < 0 {
		return parsedSemVer{}, fmt.Errorf("invalid semver patch %q", raw)
	}
	return parsedSemVer{major: maj, minor: min, patch: pat, pre: pre}, nil
}

// CompareSemVer compares two SemVer strings returning -1, 0, or +1.
// Local development builds suffixed with "-dev" (e.g. "0.3.0-dev") are treated as
// schema-equivalent to their base release ("0.3.0") so local dev boots are not blocked
// by the same minor release's schema floor, while remaining strictly older than "0.3.1"/"0.4.0".
func CompareSemVer(a, b string) (int, error) {
	va, err := parseSemVer(a)
	if err != nil {
		return 0, err
	}
	vb, err := parseSemVer(b)
	if err != nil {
		return 0, err
	}
	if va.major != vb.major {
		if va.major < vb.major {
			return -1, nil
		}
		return 1, nil
	}
	if va.minor != vb.minor {
		if va.minor < vb.minor {
			return -1, nil
		}
		return 1, nil
	}
	if va.patch != vb.patch {
		if va.patch < vb.patch {
			return -1, nil
		}
		return 1, nil
	}

	preA := normalizePreForCompat(va.pre)
	preB := normalizePreForCompat(vb.pre)
	if preA == preB {
		return 0, nil
	}
	if preA == "" {
		return 1, nil
	}
	if preB == "" {
		return -1, nil
	}
	if preA < preB {
		return -1, nil
	}
	return 1, nil
}

func normalizePreForCompat(pre string) string {
	p := strings.ToLower(strings.TrimSpace(pre))
	if p == "dev" || strings.HasPrefix(p, "dev.") {
		return ""
	}
	return p
}

func maxSemVer(a, b string) string {
	a = strings.TrimSpace(a)
	b = strings.TrimSpace(b)
	if a == "" {
		return b
	}
	if b == "" {
		return a
	}
	if cmp, err := CompareSemVer(a, b); err == nil && cmp < 0 {
		return b
	}
	return a
}

func nonEmptyOrDefault(s, fallback string) string {
	if strings.TrimSpace(s) != "" {
		return strings.TrimSpace(s)
	}
	return fallback
}
