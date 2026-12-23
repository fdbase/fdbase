package kb

import (
	"context"
	"embed"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/storage"
)

const (
	// ModuleSlug is the canonical extension slug and migration namespace key for mod-kb (VFS).
	ModuleSlug = "kb"
	// ModuleID is the globally unique extension ID for mod-kb.
	ModuleID = "fdbase.kb"
)

//go:embed migrations/*.sql
var migrationsFS embed.FS

// EmbeddedMigrations returns the sorted list of embedded SQL migration filenames for mod-kb.
func EmbeddedMigrations() []string {
	files, _ := storage.ListEmbeddedSQLFiles(migrationsFS, "migrations")
	return files
}

// Migrate idempotently applies mod-kb SQL migrations tracked in module_schema_migrations.
func Migrate(ctx context.Context, directPool *pgxpool.Pool) error {
	return storage.ApplyModuleMigrations(ctx, directPool, ModuleSlug, migrationsFS, "migrations")
}
