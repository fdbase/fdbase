package gitkb

import (
	"context"
	"embed"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/storage"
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

// EmbeddedMigrations returns the sorted list of embedded SQL migration filenames for mod-git-kb.
func EmbeddedMigrations() []string {
	files, _ := storage.ListEmbeddedSQLFiles(migrationsFS, "migrations")
	return files
}

// Migrate idempotently applies mod-git-kb SQL migrations tracked in the isolated
// `module_schema_migrations(module_slug='git-kb', version, applied_at)` table using the Direct() pool,
// per-module advisory lock, lock/statement timeouts, and `-- fdbase:no-tx` directive support.
// It never alters microkernel tables such as document_chunks.
func Migrate(ctx context.Context, directPool *pgxpool.Pool) error {
	return storage.ApplyModuleMigrations(ctx, directPool, ModuleSlug, migrationsFS, "migrations")
}
