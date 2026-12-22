package gitkb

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
	// ModuleSlug is the canonical extension slug and migration namespace key for mod-git-kb.
	ModuleSlug = "git-kb"
	// ModuleID is the globally unique extension ID declared in fdbase-extension.json.
	ModuleID = "fdbase.git-kb"

	// SourceProvider is the polymorphic source_provider value written to document_chunks.
	SourceProvider = "ext:git-kb"
	// SourceKindCode is the polymorphic source_kind value for indexed repository files/code.
	SourceKindCode = "code"
	// SourceKindIssue is the polymorphic source_kind value for indexed Git issues.
	SourceKindIssue = "issue"
)

//go:embed migrations/*.sql
var migrationsFS embed.FS

// Migrate idempotently applies mod-git-kb SQL migrations tracked in the isolated
// `module_schema_migrations(module_slug='git-kb', version, applied_at)` table.
// It never alters microkernel tables such as document_chunks.
func Migrate(ctx context.Context, pool *pgxpool.Pool) error {
	if pool == nil {
		return fmt.Errorf("%w: database pool is nil", ErrDatabaseRequired)
	}

	if _, err := pool.Exec(ctx, `
		CREATE TABLE IF NOT EXISTS module_schema_migrations (
			module_slug TEXT NOT NULL,
			version     TEXT NOT NULL,
			applied_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
			PRIMARY KEY (module_slug, version)
		)
	`); err != nil {
		return fmt.Errorf("gitkb: create module_schema_migrations: %w", err)
	}

	entries, err := fs.ReadDir(migrationsFS, "migrations")
	if err != nil {
		return fmt.Errorf("gitkb: read embedded migrations: %w", err)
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
			return fmt.Errorf("gitkb: check migration %s: %w", name, err)
		}
		if already {
			continue
		}

		sqlBytes, err := fs.ReadFile(migrationsFS, "migrations/"+name)
		if err != nil {
			return fmt.Errorf("gitkb: read migration %s: %w", name, err)
		}

		tx, err := pool.Begin(ctx)
		if err != nil {
			return fmt.Errorf("gitkb: begin migration %s: %w", name, err)
		}
		if _, err := tx.Exec(ctx, string(sqlBytes)); err != nil {
			_ = tx.Rollback(ctx)
			return fmt.Errorf("gitkb: apply migration %s: %w", name, err)
		}
		if _, err := tx.Exec(ctx, `
			INSERT INTO module_schema_migrations (module_slug, version)
			VALUES ($1, $2)
			ON CONFLICT (module_slug, version) DO NOTHING
		`, ModuleSlug, name); err != nil {
			_ = tx.Rollback(ctx)
			return fmt.Errorf("gitkb: record migration %s: %w", name, err)
		}
		if err := tx.Commit(ctx); err != nil {
			return fmt.Errorf("gitkb: commit migration %s: %w", name, err)
		}
	}

	return nil
}
