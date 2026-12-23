package jobs

import (
	"context"
	"fmt"

	"github.com/jackc/pgx/v5/pgxpool"
)

const schemaDDL = `
CREATE TABLE IF NOT EXISTS fdbase_jobs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    queue TEXT NOT NULL,
    kind TEXT NOT NULL,
    payload JSONB NOT NULL DEFAULT '{}'::jsonb,
    state TEXT NOT NULL CHECK (state IN ('pending','running','completed','retryable','discarded')),
    priority INT NOT NULL DEFAULT 0,
    attempt INT NOT NULL DEFAULT 0,
    max_attempts INT NOT NULL DEFAULT 5,
    run_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    leased_by TEXT,
    leased_until TIMESTAMPTZ,
    dedupe_key TEXT,
    last_error TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    completed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_fdbase_jobs_queue_ready
    ON fdbase_jobs (queue, state, priority DESC, run_at ASC)
    WHERE state IN ('pending', 'retryable');

CREATE UNIQUE INDEX IF NOT EXISTS uq_fdbase_jobs_queue_dedupe_active
    ON fdbase_jobs (queue, dedupe_key)
    WHERE dedupe_key IS NOT NULL AND state IN ('pending', 'running', 'retryable');

CREATE INDEX IF NOT EXISTS idx_fdbase_jobs_running_lease
    ON fdbase_jobs (leased_until ASC)
    WHERE state = 'running' AND leased_until IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_fdbase_jobs_created_at
    ON fdbase_jobs (created_at DESC);
`

// EnsureSchema idempotently creates the fdbase_jobs infrastructure table and its indexes.
// It never touches any business tables.
func EnsureSchema(ctx context.Context, pool *pgxpool.Pool) error {
	if pool == nil {
		return ErrNilPool
	}
	if _, err := pool.Exec(ctx, schemaDDL); err != nil {
		return fmt.Errorf("jobs: ensure schema: %w", err)
	}
	return nil
}
