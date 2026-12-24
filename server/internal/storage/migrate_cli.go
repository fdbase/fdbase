package storage

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

// OpenDirectPool connects directly to PostgreSQL 17 using the supplied DSN, pings it,
// and optionally runs core storage migrations.
func OpenDirectPool(ctx context.Context, dsn string, runCoreMigrate bool) (*pgxpool.Pool, error) {
	dsn = strings.TrimSpace(dsn)
	if dsn == "" {
		return nil, errors.New("FDBASE_DATABASE_DIRECT_URL or FDBASE_DATABASE_URL is required")
	}
	poolCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	pool, err := pgxpool.New(poolCtx, dsn)
	if err != nil {
		return nil, fmt.Errorf("connect postgres: %w", err)
	}
	if err := pool.Ping(poolCtx); err != nil {
		pool.Close()
		return nil, fmt.Errorf("ping postgres: %w", err)
	}
	if runCoreMigrate {
		if err := Migrate(poolCtx, pool); err != nil {
			pool.Close()
			return nil, fmt.Errorf("migrate postgres: %w", err)
		}
	}
	return pool, nil
}

// LookupSpaceSlugByID resolves a space's slug by UUID, returning "" if not found.
func LookupSpaceSlugByID(ctx context.Context, pool *pgxpool.Pool, spaceID string) string {
	if pool == nil || strings.TrimSpace(spaceID) == "" {
		return ""
	}
	var slug string
	if err := pool.QueryRow(ctx, `SELECT slug FROM spaces WHERE id = $1::uuid`, spaceID).Scan(&slug); err == nil {
		return slug
	}
	return ""
}

// SetSpaceModelPolicyPG updates a space's model_policy column directly.
func SetSpaceModelPolicyPG(ctx context.Context, pool *pgxpool.Pool, spaceID, policy string) error {
	if pool == nil {
		return errors.New("database pool is required")
	}
	_, err := pool.Exec(ctx, `UPDATE spaces SET model_policy = $2 WHERE id = $1::uuid`, spaceID, policy)
	return err
}
