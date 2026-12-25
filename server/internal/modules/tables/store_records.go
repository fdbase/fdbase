package tables

import (
	"context"
	"encoding/json"
	"fmt"

	"github.com/jackc/pgx/v5"
)

// ValidateCellSizes enforces the 32KB single-cell hard limit to prevent 2KB TOAST write amplification in JSONB.
func ValidateCellSizes(data map[string]any) error {
	for k, v := range data {
		if v == nil {
			continue
		}
		if s, ok := v.(string); ok {
			if len(s) > MaxCellValueBytes {
				return fmt.Errorf("%w: field %q length %d bytes > %d", ErrCellValueTooLarge, k, len(s), MaxCellValueBytes)
			}
			continue
		}
		raw, err := json.Marshal(v)
		if err != nil {
			return fmt.Errorf("%w: field %q invalid json: %v", ErrInvalid, k, err)
		}
		if len(raw) > MaxCellValueBytes {
			return fmt.Errorf("%w: field %q encoded size %d bytes > %d", ErrCellValueTooLarge, k, len(raw), MaxCellValueBytes)
		}
	}
	return nil
}

// UpsertRecord atomically inserts or updates a record:
//   - Inserts allocate a concurrency-safe auto_number via table_sequences ON CONFLICT DO UPDATE;
//   - Updates verify expected_data_version optimistic lock and increment data_version ONLY when data changes;
//   - Revisions are recorded in table_record_revisions in the same transaction;
//   - Computed fields (formula/lookup/rollup) are recalculated afterward without incrementing data_version.
func (s *Store) UpsertRecord(ctx context.Context, tableID string, actor Actor, in UpsertRecordInput) (Record, error) {
	if s.pooled == nil {
		return Record{}, fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	if err := ValidateCellSizes(in.Data); err != nil {
		return Record{}, err
	}

	schema, err := s.GetTableWithSchema(ctx, tableID)
	if err != nil {
		return Record{}, err
	}

	tx, err := s.pooled.Begin(ctx)
	if err != nil {
		return Record{}, fmt.Errorf("begin upsert record tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	rec, err := s.upsertRecordTx(ctx, tx, schema, actor, in)
	if err != nil {
		return Record{}, err
	}

	if err := tx.Commit(ctx); err != nil {
		return Record{}, fmt.Errorf("commit upsert record tx: %w", err)
	}

	// Recompute formula/lookup/rollup fields without incrementing data_version.
	if !in.SkipRecalc && hasComputedFields(schema.Fields) {
		if _, err := s.RecalculateRecords(ctx, tableID, []string{rec.ID}); err != nil {
			return Record{}, err
		}
		refreshed, err := s.GetRecord(ctx, tableID, rec.ID, true)
		if err == nil {
			rec = refreshed
		}
	}

	if !in.SkipRecalc {
		s.recalculateReverseLinkedTables(ctx, schema.Table.ID, []string{rec.ID})
	}

	s.publishRecordEvent(ctx, schema.Table, rec)
	return rec, nil
}

func (s *Store) upsertRecordTx(
	ctx context.Context,
	tx pgx.Tx,
	schema TableWithSchema,
	actor Actor,
	in UpsertRecordInput,
) (Record, error) {
	return s.driverFor(schema.Table).UpsertRecordTx(ctx, tx, schema, actor, in)
}

// GetRecord loads a single record and enforces server-side StripSensitive when canViewSensitive is false.
func (s *Store) GetRecord(ctx context.Context, tableID, recordID string, canViewSensitive bool) (Record, error) {
	if s.pooled == nil {
		return Record{}, fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	schema, err := s.GetTableWithSchema(ctx, tableID)
	if err != nil {
		return Record{}, err
	}
	rec, err := s.driverFor(schema.Table).GetRecord(ctx, schema, recordID)
	if err != nil {
		return Record{}, err
	}
	StripSensitiveRecord(schema.Fields, &rec, canViewSensitive)
	return rec, nil
}

// SoftDeleteRecord marks a record deleted_at = now() and logs a revision.
func (s *Store) SoftDeleteRecord(ctx context.Context, tableID, recordID string, actor Actor) error {
	if s.pooled == nil {
		return fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	schema, err := s.GetTableWithSchema(ctx, tableID)
	if err != nil {
		return err
	}
	tx, err := s.pooled.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	if _, err := s.driverFor(schema.Table).SoftDeleteRecordTx(ctx, tx, schema, recordID, actor); err != nil {
		return err
	}

	if err := tx.Commit(ctx); err != nil {
		return err
	}
	s.recalculateReverseLinkedTables(ctx, tableID, []string{recordID})
	return nil
}

// QueryRecords executes paginated server-side filtering and sorting over Tier-1 JSONB or Tier-2
// physical tables, and strictly strips sensitive fields on the server side when CanViewSensitive is false.
func (s *Store) QueryRecords(ctx context.Context, tableID string, in QueryRecordsInput) (QueryRecordsResult, error) {
	if s.pooled == nil {
		return QueryRecordsResult{}, fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	schema, err := s.GetTableWithSchema(ctx, tableID)
	if err != nil {
		return QueryRecordsResult{}, err
	}
	return s.driverFor(schema.Table).QueryRecords(ctx, schema, in)
}
