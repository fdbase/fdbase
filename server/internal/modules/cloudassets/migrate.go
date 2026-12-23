package cloudassets

import (
	"context"
	"embed"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/storage"
)

const (
	// ModuleSlug is the canonical extension slug and migration namespace key for mod-cloud-assets.
	ModuleSlug = "cloud-assets"
	// ModuleID is the globally unique extension ID declared in fdbase-extension.json.
	ModuleID = "fdbase.cloud-assets"
)

//go:embed migrations/*.sql
var migrationsFS embed.FS

// EmbeddedMigrations returns the sorted list of embedded SQL migration filenames for mod-cloud-assets.
func EmbeddedMigrations() []string {
	files, _ := storage.ListEmbeddedSQLFiles(migrationsFS, "migrations")
	return files
}

// Migrate idempotently applies mod-cloud-assets SQL migrations tracked in the isolated
// `module_schema_migrations(module_slug, version, applied_at)` table using the Direct() pool,
// per-module advisory lock, lock/statement timeouts, and `-- fdbase:no-tx` directive support.
func Migrate(ctx context.Context, directPool *pgxpool.Pool) error {
	return storage.ApplyModuleMigrations(ctx, directPool, ModuleSlug, migrationsFS, "migrations")
}
