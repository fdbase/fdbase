package storage

import (
	"context"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

const (
	// MonthlyPartitionLookaheadMonths is the number of future months pre-created
	// in addition to the current month (current + 3 future months = 4 partitions).
	MonthlyPartitionLookaheadMonths = 3

	partitionAdvisoryLockKey = "fdbase_monthly_partitions_v1"
)

// PartitionedTables lists the microkernel tables governed by monthly RANGE partitions.
var PartitionedTables = []string{
	"audit_logs",
	"llm_usage_logs",
}

// MonthlyPartitionName returns the deterministic partition table name for parent and UTC month.
func MonthlyPartitionName(parent string, monthStart time.Time) string {
	u := monthStart.UTC()
	return fmt.Sprintf("%s_%04d_%02d", parent, u.Year(), int(u.Month()))
}

// EnsureMonthlyPartitions idempotently ensures that audit_logs and llm_usage_logs
// have their DEFAULT fallback partitions as well as monthly partitions for the
// month containing `now` and the next 3 months (UTC boundaries).
func EnsureMonthlyPartitions(ctx context.Context, pool *pgxpool.Pool, now time.Time) error {
	if now.IsZero() {
		now = time.Now().UTC()
	} else {
		now = now.UTC()
	}

	baseMonth := time.Date(now.Year(), now.Month(), 1, 0, 0, 0, 0, time.UTC)

	tx, err := pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("begin partition ensure tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	// Serialize concurrent startup / cron partition maintenance across HA nodes.
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtext($1))`, partitionAdvisoryLockKey); err != nil {
		return fmt.Errorf("acquire partition advisory lock: %w", err)
	}

	for _, parent := range PartitionedTables {
		parentIdent := pgx.Identifier{parent}.Sanitize()
		defaultIdent := pgx.Identifier{parent + "_default"}.Sanitize()

		if _, err := tx.Exec(ctx, fmt.Sprintf(
			`CREATE TABLE IF NOT EXISTS %s PARTITION OF %s DEFAULT`,
			defaultIdent, parentIdent,
		)); err != nil {
			return fmt.Errorf("ensure default partition for %s: %w", parent, err)
		}
		if parent == "audit_logs" {
			if err := ensureAuditPartitionNoTruncateTrigger(ctx, tx, parent+"_default"); err != nil {
				return err
			}
		}

		for offset := 0; offset <= MonthlyPartitionLookaheadMonths; offset++ {
			start := baseMonth.AddDate(0, offset, 0)
			end := start.AddDate(0, 1, 0)
			partName := MonthlyPartitionName(parent, start)
			partIdent := pgx.Identifier{partName}.Sanitize()

			ddl := fmt.Sprintf(
				`CREATE TABLE IF NOT EXISTS %s PARTITION OF %s FOR VALUES FROM ('%s') TO ('%s')`,
				partIdent,
				parentIdent,
				start.Format(time.RFC3339),
				end.Format(time.RFC3339),
			)
			if _, err := tx.Exec(ctx, ddl); err != nil {
				return fmt.Errorf("ensure partition %s: %w", partName, err)
			}
			if parent == "audit_logs" {
				if err := ensureAuditPartitionNoTruncateTrigger(ctx, tx, partName); err != nil {
					return err
				}
			}
		}
	}

	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("commit partition ensure tx: %w", err)
	}
	return nil
}

// ensureAuditPartitionNoTruncateTrigger idempotently attaches BEFORE TRUNCATE immutability
// protection to newly created audit_logs partitions (PostgreSQL does not propagate statement-level
// BEFORE TRUNCATE triggers from partitioned parent tables to dynamically created child partitions).
func ensureAuditPartitionNoTruncateTrigger(ctx context.Context, tx pgx.Tx, partName string) error {
	var fnExists bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'fdbase_audit_logs_immutable')`).Scan(&fnExists); err != nil {
		return fmt.Errorf("check audit immutability trigger function for %s: %w", partName, err)
	}
	if !fnExists {
		return nil
	}
	var trigExists bool
	if err := tx.QueryRow(ctx, `
		SELECT EXISTS (
			SELECT 1
			FROM pg_trigger t
			JOIN pg_class c ON c.oid = t.tgrelid
			JOIN pg_namespace n ON n.oid = c.relnamespace
			WHERE n.nspname = current_schema()
			  AND c.relname = $1
			  AND t.tgname = 'trg_audit_logs_no_truncate'
		)
	`, partName).Scan(&trigExists); err != nil {
		return fmt.Errorf("check trg_audit_logs_no_truncate on %s: %w", partName, err)
	}
	if trigExists {
		return nil
	}
	partIdent := pgx.Identifier{partName}.Sanitize()
	ddl := fmt.Sprintf(
		`CREATE TRIGGER trg_audit_logs_no_truncate BEFORE TRUNCATE ON %s FOR EACH STATEMENT EXECUTE FUNCTION fdbase_audit_logs_immutable()`,
		partIdent,
	)
	if _, err := tx.Exec(ctx, ddl); err != nil {
		return fmt.Errorf("attach trg_audit_logs_no_truncate to %s: %w", partName, err)
	}
	return nil
}
