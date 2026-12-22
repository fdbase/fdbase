package agentrooms

import (
	"context"
	"embed"
	"fmt"
	"io/fs"
	"sort"
	"strings"

	"github.com/jackc/pgx/v5/pgxpool"
)

const (
	// ModuleSlug is the canonical extension slug and migration namespace key for mod-agent-rooms.
	ModuleSlug = "agent-rooms"
	// ModuleID is the globally unique extension ID declared in fdbase-extension.json.
	ModuleID = "fdbase.agent-rooms"
)

//go:embed migrations/*.sql
var migrationsFS embed.FS

// Migrate idempotently applies mod-agent-rooms SQL migrations tracked in the isolated
// `module_schema_migrations(module_slug, version, applied_at)` table.
func Migrate(ctx context.Context, pool *pgxpool.Pool) error {
	if pool == nil {
		return fmt.Errorf("%w: database pool is nil", ErrInvalidInput)
	}

	if _, err := pool.Exec(ctx, `
		CREATE TABLE IF NOT EXISTS module_schema_migrations (
			module_slug TEXT NOT NULL,
			version     TEXT NOT NULL,
			applied_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
			PRIMARY KEY (module_slug, version)
		)
	`); err != nil {
		return fmt.Errorf("agentrooms: create module_schema_migrations: %w", err)
	}

	entries, err := fs.ReadDir(migrationsFS, "migrations")
	if err != nil {
		return fmt.Errorf("agentrooms: read embedded migrations: %w", err)
	}

	files := make([]string, 0, len(entries))
	for _, entry := range entries {
		if !entry.IsDir() && strings.HasSuffix(entry.Name(), ".sql") {
			files = append(files, entry.Name())
		}
	}
	sort.Strings(files)

	for _, name := range files {
		var already bool
		if err := pool.QueryRow(ctx, `
			SELECT EXISTS(
				SELECT 1 FROM module_schema_migrations
				WHERE module_slug = $1 AND version = $2
			)
		`, ModuleSlug, name).Scan(&already); err != nil {
			return fmt.Errorf("agentrooms: check migration %s: %w", name, err)
		}
		if already {
			continue
		}

		sqlBytes, err := fs.ReadFile(migrationsFS, "migrations/"+name)
		if err != nil {
			return fmt.Errorf("agentrooms: read migration %s: %w", name, err)
		}

		tx, err := pool.Begin(ctx)
		if err != nil {
			return fmt.Errorf("agentrooms: begin migration %s: %w", name, err)
		}
		if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtext('fdbase_module_migrations_' || $1))`, ModuleSlug); err != nil {
			_ = tx.Rollback(ctx)
			return fmt.Errorf("agentrooms: lock migration %s: %w", name, err)
		}
		if err := tx.QueryRow(ctx, `
			SELECT EXISTS(
				SELECT 1 FROM module_schema_migrations
				WHERE module_slug = $1 AND version = $2
			)
		`, ModuleSlug, name).Scan(&already); err != nil {
			_ = tx.Rollback(ctx)
			return fmt.Errorf("agentrooms: recheck migration %s: %w", name, err)
		}
		if already {
			_ = tx.Rollback(ctx)
			continue
		}
		if _, err := tx.Exec(ctx, string(sqlBytes)); err != nil {
			_ = tx.Rollback(ctx)
			return fmt.Errorf("agentrooms: apply migration %s: %w", name, err)
		}
		if _, err := tx.Exec(ctx, `
			INSERT INTO module_schema_migrations (module_slug, version)
			VALUES ($1, $2)
			ON CONFLICT (module_slug, version) DO NOTHING
		`, ModuleSlug, name); err != nil {
			_ = tx.Rollback(ctx)
			return fmt.Errorf("agentrooms: record migration %s: %w", name, err)
		}
		if err := tx.Commit(ctx); err != nil {
			return fmt.Errorf("agentrooms: commit migration %s: %w", name, err)
		}
	}

	return nil
}
