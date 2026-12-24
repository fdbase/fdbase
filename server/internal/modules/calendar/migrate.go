package calendar

import (
	"context"
	"embed"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/storage"
)

const (
	// ModuleSlug is the canonical extension slug and migration namespace key for mod-calendar.
	ModuleSlug = "mod-calendar"
	// ModuleID is the globally unique extension ID declared in fdbase-extension.json.
	ModuleID = "fdbase.mod-calendar"
	// SourceProvider is the polymorphic provider identifier owned by mod-calendar.
	SourceProvider = "ext:calendar"
	// SourceKindCalendar is the polymorphic kind identifier for calendar containers.
	SourceKindCalendar = "calendar"
	// SourceKindEvent is the polymorphic kind identifier for calendar events.
	SourceKindEvent = "event"
)

//go:embed migrations/*.sql
var migrationsFS embed.FS

// EmbeddedMigrations returns the sorted list of embedded SQL migration filenames for mod-calendar.
func EmbeddedMigrations() []string {
	files, _ := storage.ListEmbeddedSQLFiles(migrationsFS, "migrations")
	return files
}

// Migrate idempotently applies mod-calendar SQL migrations tracked in the isolated
// `module_schema_migrations(module_slug='mod-calendar', version, applied_at)` table using
// the Direct() pool and per-module advisory locking.
func Migrate(ctx context.Context, directPool *pgxpool.Pool) error {
	return storage.ApplyModuleMigrations(ctx, directPool, ModuleSlug, migrationsFS, "migrations")
}
