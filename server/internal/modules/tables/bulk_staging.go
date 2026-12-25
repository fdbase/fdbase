package tables

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// DuplicateRecord clones an existing active record's writable data and cell_sources into a new row,
// allocating a fresh auto_number, recording an audit revision, and recalculating computed fields.
func (s *Store) DuplicateRecord(ctx context.Context, tableID, recordID string, actor Actor) (Record, error) {
	if s.pooled == nil {
		return Record{}, fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	schema, err := s.GetTableWithSchema(ctx, tableID)
	if err != nil {
		return Record{}, err
	}
	existing, err := s.GetRecord(ctx, tableID, recordID, true)
	if err != nil {
		return Record{}, err
	}
	clonedData := cloneMap(existing.Data)
	for _, f := range schema.Fields {
		if f.Type == FieldTypeAutoNumber || IsComputedFieldType(f.Type) {
			delete(clonedData, f.FieldKey)
		}
	}
	return s.UpsertRecord(ctx, tableID, actor, UpsertRecordInput{
		Data:        clonedData,
		CellSources: cloneCellSources(existing.CellSources),
	})
}

// BulkRecords executes atomic multi-row update, soft-delete, or duplicate operations inside one
// transaction, tagging every revision with a shared batch_id for 1-click Undo.
func (s *Store) BulkRecords(ctx context.Context, tableID string, actor Actor, in BulkRecordsInput) (BulkRecordsResult, error) {
	if s.pooled == nil {
		return BulkRecordsResult{}, fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	action := strings.ToLower(strings.TrimSpace(in.Action))
	switch action {
	case "update", "delete", "duplicate":
	default:
		return BulkRecordsResult{}, fmt.Errorf("%w: unsupported bulk action %q (expected update|delete|duplicate)", ErrInvalid, in.Action)
	}

	schema, err := s.GetTableWithSchema(ctx, tableID)
	if err != nil {
		return BulkRecordsResult{}, err
	}
	pol, principal, err := s.resolveGovernance(ctx, schema)
	if err != nil {
		return BulkRecordsResult{}, err
	}

	// Enforce OSP rowFilter across all targeted existing records before staging or mutating.
	var visibleOSPSet map[string]struct{}
	if pol != nil && strings.TrimSpace(pol.RowFilter) != "" {
		targetIDs := make([]string, 0, len(in.RecordIDs)+len(in.ValuesList))
		for _, rid := range in.RecordIDs {
			if id := strings.TrimSpace(rid); id != "" {
				targetIDs = append(targetIDs, id)
			}
		}
		for _, item := range in.ValuesList {
			if id := strings.TrimSpace(item.RecordID); id != "" {
				targetIDs = append(targetIDs, id)
			}
		}
		visibleOSPSet, err = s.filterRecordIDsByOSP(ctx, schema, pol, targetIDs)
		if err != nil {
			return BulkRecordsResult{}, err
		}
		if action == "update" {
			for _, id := range targetIDs {
				if _, ok := visibleOSPSet[id]; !ok {
					return BulkRecordsResult{}, fmt.Errorf("%w: record %s", ErrNotFound, id)
				}
			}
		}
	}

	// Enforce approval_lock_fields / HITL rules before bulk updates or deletes.
	if action == "update" {
		var stagedRows []BatchRowInput
		if len(in.ValuesList) > 0 {
			stagedRows = make([]BatchRowInput, 0, len(in.ValuesList))
			for _, item := range in.ValuesList {
				stagedRows = append(stagedRows, BatchRowInput{
					RecordID:            strings.TrimSpace(item.RecordID),
					ExpectedDataVersion: item.ExpectedDataVersion,
					Data:                item.Data,
				})
			}
		} else if len(in.RecordIDs) > 0 && len(in.Patch) > 0 {
			stagedRows = make([]BatchRowInput, 0, len(in.RecordIDs))
			for _, rid := range in.RecordIDs {
				rid = strings.TrimSpace(rid)
				if rid != "" {
					stagedRows = append(stagedRows, BatchRowInput{RecordID: rid, Data: in.Patch})
				}
			}
		}
		if err := s.checkAndStageApprovalIfRequired(ctx, schema, actor, stagedRows); err != nil {
			return BulkRecordsResult{}, err
		}
	} else if action == "delete" {
		deleteIDs := make([]string, 0, len(in.RecordIDs))
		for _, rid := range in.RecordIDs {
			rid = strings.TrimSpace(rid)
			if rid == "" {
				continue
			}
			if visibleOSPSet != nil {
				if _, ok := visibleOSPSet[rid]; !ok {
					continue
				}
			}
			deleteIDs = append(deleteIDs, rid)
		}
		if err := s.checkAndStageDeleteApprovalIfRequired(ctx, schema, actor, deleteIDs); err != nil {
			return BulkRecordsResult{}, err
		}
	}

	batchID := uuid.NewString()
	res := BulkRecordsResult{
		BatchID:   batchID,
		Action:    action,
		RecordIDs: make([]string, 0),
		Records:   make([]Record, 0),
	}

	tx, err := s.pooled.Begin(ctx)
	if err != nil {
		return BulkRecordsResult{}, fmt.Errorf("begin bulk records tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	var recalcIDs []string
	var touchedIDs []string
	var deletedRecs []Record

	switch action {
	case "update":
		if len(in.ValuesList) > 0 {
			for _, item := range in.ValuesList {
				if err := ValidateCellSizes(item.Data); err != nil {
					return BulkRecordsResult{}, err
				}
				isInsert := strings.TrimSpace(item.RecordID) == ""
				rec, err := s.upsertRecordTx(ctx, tx, schema, actor, UpsertRecordInput{
					RecordID:            strings.TrimSpace(item.RecordID),
					ExpectedDataVersion: item.ExpectedDataVersion,
					Data:                item.Data,
					BatchID:             batchID,
					SkipRecalc:          true,
				})
				if err != nil {
					return BulkRecordsResult{}, err
				}
				if isInsert {
					res.Inserted++
				} else {
					res.Updated++
				}
				res.Affected++
				res.RecordIDs = append(res.RecordIDs, rec.ID)
				res.Records = append(res.Records, rec)
				recalcIDs = append(recalcIDs, rec.ID)
				touchedIDs = append(touchedIDs, rec.ID)
			}
		} else {
			if len(in.RecordIDs) == 0 {
				return BulkRecordsResult{}, fmt.Errorf("%w: record_ids or values_list is required for bulk update", ErrInvalid)
			}
			if len(in.Patch) == 0 {
				return BulkRecordsResult{}, fmt.Errorf("%w: patch is required for bulk update", ErrInvalid)
			}
			if err := ValidateCellSizes(in.Patch); err != nil {
				return BulkRecordsResult{}, err
			}
			for _, rid := range in.RecordIDs {
				rid = strings.TrimSpace(rid)
				if rid == "" {
					continue
				}
				rec, err := s.upsertRecordTx(ctx, tx, schema, actor, UpsertRecordInput{
					RecordID:   rid,
					Data:       in.Patch,
					BatchID:    batchID,
					SkipRecalc: true,
				})
				if err != nil {
					return BulkRecordsResult{}, err
				}
				res.Updated++
				res.Affected++
				res.RecordIDs = append(res.RecordIDs, rec.ID)
				res.Records = append(res.Records, rec)
				recalcIDs = append(recalcIDs, rec.ID)
				touchedIDs = append(touchedIDs, rec.ID)
			}
		}

	case "delete":
		if len(in.RecordIDs) == 0 {
			return BulkRecordsResult{}, fmt.Errorf("%w: record_ids is required for bulk delete", ErrInvalid)
		}
		driver := s.driverFor(schema.Table)
		runUUID := validUUIDOrEmpty(actor.RunID)
		revActorType := normalizeRevisionActorType(actor.Type)

		for _, rid := range in.RecordIDs {
			rid = strings.TrimSpace(rid)
			if rid == "" {
				continue
			}
			if visibleOSPSet != nil {
				if _, ok := visibleOSPSet[rid]; !ok {
					continue
				}
			}
			existing, err := driver.LoadRecordForUpdateTx(ctx, tx, schema, rid, false)
			if errors.Is(err, ErrNotFound) {
				continue
			}
			if err != nil {
				return BulkRecordsResult{}, err
			}
			if existing.Locked {
				return BulkRecordsResult{}, fmt.Errorf("%w: record %s", ErrRecordLocked, rid)
			}

			nextVer := existing.DataVersion + 1
			if schema.Table.StorageTier == StorageTierPhysical {
				physName, pErr := PhysicalTableName(schema.Table.ID)
				if pErr != nil {
					return BulkRecordsResult{}, pErr
				}
				if _, err := tx.Exec(ctx, fmt.Sprintf(`
					UPDATE %s
					SET deleted_at = now(), data_version = $1, updated_by = NULLIF($2, '')::uuid,
					    updated_by_type = $3, updated_at = now()
					WHERE id = $4::uuid
				`, physName), nextVer, validUUIDOrEmpty(actor.ID), normalizeRecordActorType(actor.Type), existing.ID); err != nil {
					return BulkRecordsResult{}, mapPGError(err)
				}
			} else {
				if _, err := tx.Exec(ctx, `
					UPDATE table_records
					SET deleted_at = now(), data_version = $1, updated_by = NULLIF($2, '')::uuid,
					    updated_by_type = $3, updated_at = now()
					WHERE id = $4::uuid AND table_id = $5::uuid
				`, nextVer, validUUIDOrEmpty(actor.ID), normalizeRecordActorType(actor.Type), existing.ID, schema.Table.ID); err != nil {
					return BulkRecordsResult{}, mapPGError(err)
				}
			}

			beforeJSON, _ := json.Marshal(existing.Data)
			if _, err := tx.Exec(ctx, `
				INSERT INTO table_record_revisions (
					table_id, record_id, batch_id, run_id, data_version,
					before_diff, after_diff, actor_type, actor_id
				)
				VALUES ($1::uuid, $2::uuid, $3::uuid, NULLIF($4, '')::uuid, $5, $6::jsonb, '{}'::jsonb, $7, $8)
			`, schema.Table.ID, existing.ID, batchID, runUUID, nextVer, beforeJSON, revActorType, actor.ID); err != nil {
				return BulkRecordsResult{}, mapPGError(err)
			}

			res.Deleted++
			res.Affected++
			res.RecordIDs = append(res.RecordIDs, existing.ID)
			touchedIDs = append(touchedIDs, existing.ID)
			deletedRecs = append(deletedRecs, existing)
		}

	case "duplicate":
		if len(in.RecordIDs) == 0 {
			return BulkRecordsResult{}, fmt.Errorf("%w: record_ids is required for bulk duplicate", ErrInvalid)
		}
		driver := s.driverFor(schema.Table)
		for _, rid := range in.RecordIDs {
			rid = strings.TrimSpace(rid)
			if rid == "" {
				continue
			}
			if visibleOSPSet != nil {
				if _, ok := visibleOSPSet[rid]; !ok {
					continue
				}
			}
			existing, err := driver.LoadRecordForUpdateTx(ctx, tx, schema, rid, false)
			if errors.Is(err, ErrNotFound) {
				continue
			}
			if err != nil {
				return BulkRecordsResult{}, err
			}
			cloned := cloneMap(existing.Data)
			for _, f := range schema.Fields {
				if f.Type == FieldTypeAutoNumber || IsComputedFieldType(f.Type) {
					delete(cloned, f.FieldKey)
				}
			}
			rec, err := s.upsertRecordTx(ctx, tx, schema, actor, UpsertRecordInput{
				Data:        cloned,
				CellSources: cloneCellSources(existing.CellSources),
				BatchID:     batchID,
				SkipRecalc:  true,
			})
			if err != nil {
				return BulkRecordsResult{}, err
			}
			res.Inserted++
			res.Affected++
			res.RecordIDs = append(res.RecordIDs, rec.ID)
			res.Records = append(res.Records, rec)
			recalcIDs = append(recalcIDs, rec.ID)
			touchedIDs = append(touchedIDs, rec.ID)
		}
	}

	notifyOp := RealtimeOpRecordUpsert
	if action == "delete" {
		notifyOp = RealtimeOpRecordDelete
	}
	var notifyEnv RealtimeEnvelope
	if len(touchedIDs) > 0 {
		notifyEnv, err = s.notifyTableChangeTx(ctx, tx, RealtimeEnvelope{
			TableID: schema.Table.ID,
			Op:      notifyOp,
			RowIDs:  touchedIDs,
			ActorID: actor.ID,
			BatchID: batchID,
		})
		if err != nil {
			return BulkRecordsResult{}, err
		}
	}

	if err := tx.Commit(ctx); err != nil {
		return BulkRecordsResult{}, fmt.Errorf("commit bulk records tx: %w", err)
	}

	if len(touchedIDs) > 0 {
		s.dispatchRealtimeAfterCommit(notifyEnv)
	}

	if hasComputedFields(schema.Fields) && len(recalcIDs) > 0 {
		if _, err := s.RecalculateRecords(ctx, schema.Table.ID, recalcIDs); err != nil {
			return BulkRecordsResult{}, err
		}
		// Refresh returned records with newly calculated computed fields.
		refreshed, err := s.QueryRecords(WithSystemGovernanceBypass(ctx), schema.Table.ID, QueryRecordsInput{
			RecordIDs:        recalcIDs,
			Limit:            len(recalcIDs),
			CanViewSensitive: true,
		})
		if err == nil && len(refreshed.Items) > 0 {
			byID := make(map[string]Record, len(refreshed.Items))
			for _, r := range refreshed.Items {
				byID[r.ID] = r
			}
			for i, r := range res.Records {
				if updated, ok := byID[r.ID]; ok {
					res.Records[i] = updated
				}
			}
		}
	}
	if len(touchedIDs) > 0 {
		s.recalculateReverseLinkedTables(ctx, schema.Table.ID, touchedIDs)
	}
	for _, delRec := range deletedRecs {
		s.publishRecordDeletedEvent(ctx, schema.Table, delRec, actor, batchID)
	}
	res.Records = applyGovernancePSPToRecords(pol, principal, res.Records)
	return res, nil
}

// recalculateReverseLinkedTables propagates upstream record changes across the persistent
// dependency DAG (threshold-routed between sync <=200 rows/depth<=2 and async table_calc_jobs).
func (s *Store) recalculateReverseLinkedTables(ctx context.Context, targetTableID string, touchedRecordIDs []string) {
	s.PropagateRecordChanges(ctx, targetTableID, touchedRecordIDs, 0)
}

// SearchLinkCandidates returns human-readable candidate target records for a link/relation column.
// Strictly enforces that target_table_id resides within the same space as tableID.
func (s *Store) SearchLinkCandidates(
	ctx context.Context,
	tableID, fieldID, query string,
	limit int,
	canViewSensitive bool,
) (LinkCandidatesResult, error) {
	if s.pooled == nil {
		return LinkCandidatesResult{}, fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	schema, err := s.GetTableWithSchema(ctx, tableID)
	if err != nil {
		return LinkCandidatesResult{}, err
	}

	var linkField *Field
	for i := range schema.Fields {
		if schema.Fields[i].ID == fieldID || schema.Fields[i].FieldKey == fieldID {
			linkField = &schema.Fields[i]
			break
		}
	}
	if linkField == nil {
		return LinkCandidatesResult{}, fmt.Errorf("%w: field %s", ErrNotFound, fieldID)
	}
	if linkField.Type != FieldTypeLink {
		return LinkCandidatesResult{}, fmt.Errorf("%w: field %s is not a link field", ErrInvalid, linkField.FieldKey)
	}
	targetTableID, _ := linkField.Options["target_table_id"].(string)
	targetTableID = strings.TrimSpace(targetTableID)
	if _, err := uuid.Parse(targetTableID); err != nil {
		return LinkCandidatesResult{}, fmt.Errorf("%w: link field %s has no valid target_table_id configured", ErrInvalid, linkField.FieldKey)
	}

	targetSchema, err := s.GetTableWithSchema(ctx, targetTableID)
	if err != nil {
		return LinkCandidatesResult{}, err
	}
	if targetSchema.Table.SpaceID != schema.Table.SpaceID {
		return LinkCandidatesResult{}, fmt.Errorf("%w: target table is in a different space", ErrForbidden)
	}

	if limit <= 0 || limit > 50 {
		limit = 25
	}
	qRes, err := s.QueryRecords(ctx, targetSchema.Table.ID, QueryRecordsInput{
		Limit:            limit,
		Search:           strings.TrimSpace(query),
		CanViewSensitive: canViewSensitive,
		Sorts:            []QuerySort{{Field: "auto_number", Desc: true}},
	})
	if err != nil {
		return LinkCandidatesResult{}, err
	}

	primaryKey := primaryDisplayFieldKey(targetSchema.Table, targetSchema.Fields)
	var subtitleKey string
	for _, f := range targetSchema.Fields {
		if f.FieldKey == primaryKey || (f.Sensitive && !canViewSensitive) || f.Type == FieldTypeAutoNumber {
			continue
		}
		if f.Type == FieldTypeText || f.Type == FieldTypeSingleSelect || f.Type == FieldTypeEmail || f.Type == FieldTypeNumber || f.Type == FieldTypeCurrency {
			subtitleKey = f.FieldKey
			break
		}
	}

	items := make([]LinkCandidate, 0, len(qRes.Items))
	for _, rec := range qRes.Items {
		title := fmt.Sprintf("#%d", rec.AutoNumber)
		if primaryKey != "" {
			if raw, ok := rec.Data[primaryKey]; ok && !isCellValueEmpty(raw) {
				title = strings.TrimSpace(toStringVal(raw))
			}
		}
		var sub string
		if subtitleKey != "" {
			if raw, ok := rec.Data[subtitleKey]; ok && !isCellValueEmpty(raw) {
				sub = strings.TrimSpace(toStringVal(raw))
			}
		}
		items = append(items, LinkCandidate{
			ID:           rec.ID,
			AutoNumber:   rec.AutoNumber,
			DisplayTitle: title,
			Subtitle:     sub,
		})
	}

	return LinkCandidatesResult{
		TargetTableID:   targetSchema.Table.ID,
		TargetTableName: targetSchema.Table.Name,
		Items:           items,
	}, nil
}

// --- Durable Staged Batches (table_staged_batches) ---

// SaveStagedBatch persists a pending AI/bulk diff proposal in PostgreSQL so it survives restarts
// and is visible across all nodes in HA deployments.
func (s *Store) SaveStagedBatch(ctx context.Context, rec StagedBatchRecord) error {
	if s.pooled == nil {
		return fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	if _, err := uuid.Parse(strings.TrimSpace(rec.ID)); err != nil {
		return fmt.Errorf("%w: invalid staged batch id", ErrInvalid)
	}
	rowsJSON, err := json.Marshal(rec.Rows)
	if err != nil {
		return err
	}
	propJSON, err := json.Marshal(rec.Proposal)
	if err != nil {
		return err
	}
	expiresAt := rec.ExpiresAt
	if expiresAt.IsZero() {
		expiresAt = time.Now().UTC().Add(24 * time.Hour)
	}

	_, err = s.pooled.Exec(ctx, `
		INSERT INTO table_staged_batches (
			id, table_id, space_id, summary_text, extract_mode,
			rows_json, proposal_json, created_by, expires_at
		)
		VALUES (
			$1::uuid, $2::uuid, $3::uuid, $4, $5,
			$6::jsonb, $7::jsonb, NULLIF($8, '')::uuid, $9
		)
		ON CONFLICT (id) DO UPDATE SET
			summary_text  = EXCLUDED.summary_text,
			extract_mode  = EXCLUDED.extract_mode,
			rows_json     = EXCLUDED.rows_json,
			proposal_json = EXCLUDED.proposal_json,
			expires_at    = EXCLUDED.expires_at
	`, rec.ID, rec.TableID, rec.SpaceID, strings.TrimSpace(rec.SummaryText), strings.TrimSpace(rec.ExtractMode),
		rowsJSON, propJSON, validUUIDOrEmpty(rec.CreatedBy), expiresAt)
	return mapPGError(err)
}

// ListStagedBatches lists non-expired pending staged proposals for a table (newest first).
func (s *Store) ListStagedBatches(ctx context.Context, tableID string) ([]StagedBatchRecord, error) {
	if s.pooled == nil {
		return nil, fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	_, _ = s.pooled.Exec(ctx, `DELETE FROM table_staged_batches WHERE table_id = $1::uuid AND expires_at < now()`, tableID)

	rows, err := s.pooled.Query(ctx, `
		SELECT id::text, table_id::text, space_id::text, summary_text, extract_mode,
		       rows_json, proposal_json, created_by::text, created_at, expires_at
		FROM table_staged_batches
		WHERE table_id = $1::uuid AND expires_at >= now()
		  AND extract_mode <> $2
		ORDER BY created_at DESC, id DESC
		LIMIT 50
	`, tableID, extractModeApprovalCommittedWritebck)
	if err != nil {
		return nil, mapPGError(err)
	}
	defer rows.Close()

	out := make([]StagedBatchRecord, 0)
	for rows.Next() {
		var rec StagedBatchRecord
		var rowsRaw, propRaw []byte
		var createdBy *string
		if err := rows.Scan(
			&rec.ID, &rec.TableID, &rec.SpaceID, &rec.SummaryText, &rec.ExtractMode,
			&rowsRaw, &propRaw, &createdBy, &rec.CreatedAt, &rec.ExpiresAt,
		); err != nil {
			return nil, err
		}
		if createdBy != nil {
			rec.CreatedBy = *createdBy
		}
		_ = json.Unmarshal(rowsRaw, &rec.Rows)
		_ = json.Unmarshal(propRaw, &rec.Proposal)
		if rec.Rows == nil {
			rec.Rows = []BatchRowInput{}
		}
		if rec.Proposal.Rows == nil {
			rec.Proposal.Rows = []ProposedRow{}
		}
		out = append(out, rec)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return out, nil
}

// GetStagedBatch loads a single pending staged proposal for tableID.
func (s *Store) GetStagedBatch(ctx context.Context, tableID, batchID string) (StagedBatchRecord, bool, error) {
	if s.pooled == nil {
		return StagedBatchRecord{}, false, fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	if _, err := uuid.Parse(strings.TrimSpace(batchID)); err != nil {
		return StagedBatchRecord{}, false, nil
	}
	var rec StagedBatchRecord
	var rowsRaw, propRaw []byte
	var createdBy *string
	err := s.pooled.QueryRow(ctx, `
		SELECT id::text, table_id::text, space_id::text, summary_text, extract_mode,
		       rows_json, proposal_json, created_by::text, created_at, expires_at
		FROM table_staged_batches
		WHERE id = $1::uuid AND table_id = $2::uuid AND expires_at >= now()
		  AND extract_mode <> $3
	`, batchID, tableID, extractModeApprovalCommittedWritebck).Scan(
		&rec.ID, &rec.TableID, &rec.SpaceID, &rec.SummaryText, &rec.ExtractMode,
		&rowsRaw, &propRaw, &createdBy, &rec.CreatedAt, &rec.ExpiresAt,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return StagedBatchRecord{}, false, nil
	}
	if err != nil {
		return StagedBatchRecord{}, false, mapPGError(err)
	}
	if createdBy != nil {
		rec.CreatedBy = *createdBy
	}
	_ = json.Unmarshal(rowsRaw, &rec.Rows)
	_ = json.Unmarshal(propRaw, &rec.Proposal)
	return rec, true, nil
}

// DeleteStagedBatch removes a staged proposal from PostgreSQL.
func (s *Store) DeleteStagedBatch(ctx context.Context, tableID, batchID string) (bool, error) {
	if s.pooled == nil {
		return false, fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	if _, err := uuid.Parse(strings.TrimSpace(batchID)); err != nil {
		return false, nil
	}
	tag, err := s.pooled.Exec(ctx, `
		DELETE FROM table_staged_batches
		WHERE id = $1::uuid AND table_id = $2::uuid
	`, batchID, tableID)
	if err != nil {
		return false, mapPGError(err)
	}
	return tag.RowsAffected() > 0, nil
}
