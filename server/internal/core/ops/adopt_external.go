package ops

import (
	"context"
	"strings"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fdbase/fdbase/server/internal/ext/overlay"
	"github.com/fdbase/fdbase/server/internal/storage"
)

// AdoptExternalPlugin executes (or dry-runs) zero-downtime PostgreSQL `SET SCHEMA`
// table adoption or rollback for an allowlisted extracted plugin. When DirectDSN is
// configured on BackupManager, it opens a direct PG17 connection to avoid pooler DDL issues.
func (m *BackupManager) AdoptExternalPlugin(ctx context.Context, opts overlay.AdoptExternalOptions, rollback bool) (*overlay.AdoptExternalResult, error) {
	if m == nil {
		return nil, ErrDatabaseRequired
	}
	var pool *pgxpool.Pool
	if dsn := strings.TrimSpace(m.directDSN); dsn != "" {
		directPool, err := storage.OpenDirectPool(ctx, dsn, false)
		if err != nil {
			return nil, err
		}
		defer directPool.Close()
		pool = directPool
	} else {
		pool = m.pool
	}
	if pool == nil {
		return nil, ErrDatabaseRequired
	}
	return runAdoptExternal(ctx, pool, opts, rollback)
}

// AdoptExternalPlugin executes (or dry-runs) zero-downtime external plugin table adoption
// or rollback using AuditService's backing PostgreSQL pool when BackupManager is not wired.
func (s *AuditService) AdoptExternalPlugin(ctx context.Context, opts overlay.AdoptExternalOptions, rollback bool) (*overlay.AdoptExternalResult, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	return runAdoptExternal(ctx, s.pool, opts, rollback)
}

func runAdoptExternal(ctx context.Context, pool *pgxpool.Pool, opts overlay.AdoptExternalOptions, rollback bool) (*overlay.AdoptExternalResult, error) {
	if rollback {
		return overlay.RollbackExternalPluginTables(ctx, pool, opts)
	}
	return overlay.AdoptExternalPluginTables(ctx, pool, opts)
}
