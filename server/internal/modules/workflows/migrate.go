package workflows

import (
	"context"
	"embed"
	"fmt"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/storage"
)

const (
	// ModuleSlug is the canonical extension slug and migration namespace key for mod-workflows.
	ModuleSlug = "workflows"
	// ModuleID is the globally unique extension ID declared in fdbase-extension.json.
	ModuleID = "fdbase.workflows"
)

//go:embed migrations/*.sql
var migrationsFS embed.FS

// EmbeddedMigrations returns the sorted list of embedded SQL migration filenames for mod-workflows.
func EmbeddedMigrations() []string {
	files, _ := storage.ListEmbeddedSQLFiles(migrationsFS, "migrations")
	return files
}

// Migrate idempotently applies mod-workflows SQL migrations tracked in the isolated
// `module_schema_migrations(module_slug, version, applied_at)` table using the Direct() pool,
// per-module advisory lock, lock/statement timeouts, and `-- fdbase:no-tx` directive support,
// then seeds built-in 2026-2027 global holiday calendars (CN/US/GB/DE/JP/SG/HK).
func Migrate(ctx context.Context, directPool *pgxpool.Pool) error {
	if err := storage.ApplyModuleMigrations(ctx, directPool, ModuleSlug, migrationsFS, "migrations"); err != nil {
		return err
	}
	if err := SeedBuiltinHolidays(ctx, directPool); err != nil {
		return fmt.Errorf("workflows: seed builtin holidays: %w", err)
	}
	return nil
}
