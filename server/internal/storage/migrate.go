package storage

import (
	"context"
	"embed"
	"fmt"
	"io/fs"
	"sort"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

//go:embed migrations/*.sql
var migrationsFS embed.FS

// Migrate executes embedded SQL migrations idempotently in filename order and ensures
// default organization and starter spaces exist.
func Migrate(ctx context.Context, pool *pgxpool.Pool) error {
	if _, err := pool.Exec(ctx, `
		CREATE TABLE IF NOT EXISTS schema_migrations (
			version    TEXT PRIMARY KEY,
			applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
		)
	`); err != nil {
		return fmt.Errorf("create schema_migrations: %w", err)
	}

	entries, err := fs.ReadDir(migrationsFS, "migrations")
	if err != nil {
		return fmt.Errorf("read embedded migrations: %w", err)
	}

	var files []string
	for _, e := range entries {
		if !e.IsDir() && strings.HasSuffix(e.Name(), ".sql") {
			files = append(files, e.Name())
		}
	}
	sort.Strings(files)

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

		tx, err := pool.Begin(ctx)
		if err != nil {
			return fmt.Errorf("begin migration %s: %w", name, err)
		}
		if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtext('fdbase_schema_migrations'))`); err != nil {
			_ = tx.Rollback(ctx)
			return fmt.Errorf("lock migration %s: %w", name, err)
		}
		if err := tx.QueryRow(ctx,
			`SELECT EXISTS(SELECT 1 FROM schema_migrations WHERE version = $1)`, name,
		).Scan(&already); err != nil {
			_ = tx.Rollback(ctx)
			return fmt.Errorf("recheck migration %s: %w", name, err)
		}
		if already {
			_ = tx.Rollback(ctx)
			continue
		}
		if _, err := tx.Exec(ctx, string(sqlBytes)); err != nil {
			_ = tx.Rollback(ctx)
			return fmt.Errorf("apply migration %s: %w", name, err)
		}
		if _, err := tx.Exec(ctx, `INSERT INTO schema_migrations (version) VALUES ($1) ON CONFLICT (version) DO NOTHING`, name); err != nil {
			_ = tx.Rollback(ctx)
			return fmt.Errorf("record migration %s: %w", name, err)
		}
		if err := tx.Commit(ctx); err != nil {
			return fmt.Errorf("commit migration %s: %w", name, err)
		}
	}

	if err := seedDefaults(ctx, pool); err != nil {
		return err
	}
	return EnsureMonthlyPartitions(ctx, pool, time.Now().UTC())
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
