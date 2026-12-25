package tables

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"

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
	pol, principal, err := s.resolveGovernance(ctx, schema)
	if err != nil {
		return Record{}, err
	}
	if rid := strings.TrimSpace(in.RecordID); rid != "" {
		if err := s.ensureRecordVisibleByOSP(ctx, schema, pol, rid); err != nil {
			return Record{}, err
		}
	}

	// Enforce approval_lock_fields / Ontology HITL rules before mutating storage (including ReplaceData omissions).
	if err := s.checkAndStageApproval(ctx, schema, actor, []BatchRowInput{{
		RecordID:            in.RecordID,
		ExpectedDataVersion: in.ExpectedDataVersion,
		Data:                in.Data,
		CellSources:         in.CellSources,
	}}, approvalMutationOptions{ReplaceData: in.ReplaceData}); err != nil {
		return Record{}, err
	}

	var beforeData map[string]any
	if rid := strings.TrimSpace(in.RecordID); rid != "" {
		if prev, pErr := s.driverFor(schema.Table).GetRecord(ctx, schema, rid); pErr == nil {
			beforeData = prev.Data
		}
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

	beforeDiff, afterDiff := computeMapDiff(beforeData, rec.Data)
	notifyEnv, err := s.notifyTableChangeTx(ctx, tx, stripSensitiveFieldsFromNotifyEnvelope(schema.Fields, RealtimeEnvelope{
		TableID:       schema.Table.ID,
		Op:            RealtimeOpRecordUpsert,
		RecordID:      rec.ID,
		RowIDs:        []string{rec.ID},
		DataVersion:   rec.DataVersion,
		ChangedKeys:   collectSortedMapKeys(afterDiff),
		ChangedFields: afterDiff,
		ActorID:       actor.ID,
		BatchID:       in.BatchID,
	}))
	if err != nil {
		return Record{}, err
	}

	if err := tx.Commit(ctx); err != nil {
		return Record{}, fmt.Errorf("commit upsert record tx: %w", err)
	}

	s.dispatchRealtimeAfterCommit(notifyEnv)

	// Recompute formula/lookup/rollup fields without incrementing data_version.
	if !in.SkipRecalc && hasComputedFields(schema.Fields) {
		if _, err := s.RecalculateRecords(ctx, tableID, []string{rec.ID}); err != nil {
			return Record{}, err
		}
		refreshed, err := s.GetRecord(WithSystemGovernanceBypass(ctx), tableID, rec.ID, true)
		if err == nil {
			rec = refreshed
		}
	}

	if !in.SkipRecalc {
		s.recalculateReverseLinkedTables(ctx, schema.Table.ID, []string{rec.ID})
	}

	s.publishRecordUpsertedEvent(ctx, schema.Table, rec, actor, beforeDiff, afterDiff, in.BatchID)
	applyGovernancePSPToRecord(pol, principal, &rec)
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

// GetRecord loads a single record and enforces server-side StripSensitive, OSP rowFilter, and PSP masking.
func (s *Store) GetRecord(ctx context.Context, tableID, recordID string, canViewSensitive bool) (Record, error) {
	if s.pooled == nil {
		return Record{}, fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	schema, err := s.GetTableWithSchema(ctx, tableID)
	if err != nil {
		return Record{}, err
	}
	pol, principal, err := s.resolveGovernance(ctx, schema)
	if err != nil {
		return Record{}, err
	}
	if pol != nil && strings.TrimSpace(pol.RowFilter) != "" {
		res, qErr := s.QueryRecords(ctx, tableID, QueryRecordsInput{
			RecordIDs:        []string{recordID},
			Limit:            1,
			CanViewSensitive: canViewSensitive,
			SkipTotal:        true,
		})
		if qErr != nil {
			return Record{}, qErr
		}
		if len(res.Items) == 0 {
			return Record{}, fmt.Errorf("%w: record %s", ErrNotFound, recordID)
		}
		return res.Items[0], nil
	}

	rec, err := s.driverFor(schema.Table).GetRecord(ctx, schema, recordID)
	if err != nil {
		return Record{}, err
	}
	StripSensitiveRecord(schema.Fields, &rec, canViewSensitive)
	applyGovernancePSPToRecord(pol, principal, &rec)
	return rec, nil
}

// SoftDeleteRecord marks a record deleted_at = now(), logs a revision, emits pg_notify, and publishes base.record.deleted.
func (s *Store) SoftDeleteRecord(ctx context.Context, tableID, recordID string, actor Actor) error {
	if s.pooled == nil {
		return fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	schema, err := s.GetTableWithSchema(ctx, tableID)
	if err != nil {
		return err
	}
	pol, _, err := s.resolveGovernance(ctx, schema)
	if err != nil {
		return err
	}
	if err := s.ensureRecordVisibleByOSP(ctx, schema, pol, recordID); err != nil {
		return err
	}
	if err := s.checkAndStageDeleteApprovalIfRequired(ctx, schema, actor, []string{recordID}); err != nil {
		return err
	}
	tx, err := s.pooled.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	deletedRec, err := s.driverFor(schema.Table).SoftDeleteRecordTx(ctx, tx, schema, recordID, actor)
	if err != nil {
		return err
	}

	notifyEnv, err := s.notifyTableChangeTx(ctx, tx, RealtimeEnvelope{
		TableID:     schema.Table.ID,
		Op:          RealtimeOpRecordDelete,
		RecordID:    recordID,
		RowIDs:      []string{recordID},
		DataVersion: deletedRec.DataVersion + 1,
		ActorID:     actor.ID,
	})
	if err != nil {
		return err
	}

	if err := tx.Commit(ctx); err != nil {
		return err
	}
	s.dispatchRealtimeAfterCommit(notifyEnv)
	s.recalculateReverseLinkedTables(ctx, tableID, []string{recordID})
	s.publishRecordDeletedEvent(ctx, schema.Table, deletedRec, actor, "")
	return nil
}

// QueryRecords executes paginated server-side filtering and sorting over Tier-1 JSONB or Tier-2
// physical tables, strictly enforcing OSP row filtering, StripSensitive, and PSP property masking.
func (s *Store) QueryRecords(ctx context.Context, tableID string, in QueryRecordsInput) (QueryRecordsResult, error) {
	if s.pooled == nil {
		return QueryRecordsResult{}, fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	schema, err := s.GetTableWithSchema(ctx, tableID)
	if err != nil {
		return QueryRecordsResult{}, err
	}
	governedIn, pol, principal, err := s.applyGovernanceOSP(ctx, schema, in)
	if err != nil {
		return QueryRecordsResult{}, err
	}
	res, err := s.driverFor(schema.Table).QueryRecords(ctx, schema, governedIn)
	if err != nil {
		return QueryRecordsResult{}, err
	}
	res.Items = applyGovernancePSPToRecords(pol, principal, res.Items)
	return res, nil
}
