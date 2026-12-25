package tables

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

type bulkInsertSpec struct {
	Data        map[string]any
	CellSources map[string]CellSource
}

type bulkUpdateSpec struct {
	RecordID            string
	ExpectedDataVersion int
	Data                map[string]any
}

// allocateAutoNumbersTx reserves `count` contiguous auto_number values for tableID in ONE PG17 RTT.
// Returns the first allocated auto_number (inclusive) so rows receive start..start+count-1.
func allocateAutoNumbersTx(ctx context.Context, tx pgx.Tx, tableID string, count int) (int64, error) {
	if count <= 0 {
		return 0, nil
	}
	var lastVal int64
	if err := tx.QueryRow(ctx, `
		INSERT INTO table_sequences (table_id, last_value)
		VALUES ($1::uuid, $2)
		ON CONFLICT (table_id) DO UPDATE
			SET last_value = table_sequences.last_value + $2
		RETURNING last_value
	`, tableID, int64(count)).Scan(&lastVal); err != nil {
		return 0, mapPGError(err)
	}
	return lastVal - int64(count) + 1, nil
}

// bulkInsertRecordsTx inserts N records and their creation revisions in 3 constant PG17 RTTs
// (1 table_sequences batch + 1 UNNEST table_records INSERT + 1 UNNEST table_record_revisions INSERT).
func (s *Store) bulkInsertRecordsTx(
	ctx context.Context,
	tx pgx.Tx,
	schema TableWithSchema,
	actor Actor,
	batchID string,
	specs []bulkInsertSpec,
) ([]Record, error) {
	if len(specs) == 0 {
		return nil, nil
	}
	recActorType := normalizeRecordActorType(actor.Type)
	revActorType := normalizeRevisionActorType(actor.Type)
	actorUUID := validUUIDOrEmpty(actor.ID)
	runUUID := validUUIDOrEmpty(actor.RunID)
	batchUUID := validUUIDOrEmpty(batchID)

	startAuto, err := allocateAutoNumbersTx(ctx, tx, schema.Table.ID, len(specs))
	if err != nil {
		return nil, err
	}

	autoNums := make([]int64, len(specs))
	dataJSONs := make([]string, len(specs))
	srcJSONs := make([]string, len(specs))
	preparedData := make([]map[string]any, len(specs))

	hasLinkFields := schemaHasLinkFields(schema.Fields)

	for i, sp := range specs {
		autoNum := startAuto + int64(i)
		autoNums[i] = autoNum

		data := cloneMap(sp.Data)
		for _, f := range schema.Fields {
			if f.Type == FieldTypeAutoNumber {
				data[f.FieldKey] = autoNum
			}
		}
		if err := ValidateCellSizes(data); err != nil {
			return nil, err
		}
		preparedData[i] = data

		sources := make(map[string]CellSource, len(sp.CellSources))
		for k, v := range sp.CellSources {
			sources[k] = NormalizeCellSource(v)
		}
		dRaw, err := json.Marshal(data)
		if err != nil {
			return nil, err
		}
		sRaw, err := json.Marshal(sources)
		if err != nil {
			return nil, err
		}
		dataJSONs[i] = string(dRaw)
		srcJSONs[i] = string(sRaw)
	}

	rows, err := tx.Query(ctx, `
		INSERT INTO table_records (
			table_id, space_id, auto_number, data, computed, cell_sources,
			recalc_status, data_version, locked, created_by, updated_by, updated_by_type
		)
		SELECT $1::uuid, $2::uuid, u.auto_num, u.data, '{}'::jsonb, u.cell_sources,
		       $3, 1, false, NULLIF($4, '')::uuid, NULLIF($4, '')::uuid, $5
		FROM UNNEST($6::bigint[], $7::jsonb[], $8::jsonb[]) WITH ORDINALITY AS u(auto_num, data, cell_sources, ord)
		ORDER BY u.ord
		RETURNING id::text, table_id::text, space_id::text, auto_number, data, computed,
		          cell_sources, recalc_status, data_version, locked,
		          created_by::text, updated_by::text, updated_by_type,
		          created_at, updated_at, deleted_at
	`, schema.Table.ID, schema.Table.SpaceID, RecalcStatusIdle, actorUUID, recActorType, autoNums, dataJSONs, srcJSONs)
	if err != nil {
		return nil, mapPGError(err)
	}
	insertedBySlot := make([]Record, len(specs))
	seenSlots := make([]bool, len(specs))
	for rows.Next() {
		rec, err := scanRecord(rows)
		if err != nil {
			rows.Close()
			return nil, err
		}
		slot := int(rec.AutoNumber - startAuto)
		if slot < 0 || slot >= len(specs) {
			rows.Close()
			return nil, fmt.Errorf("bulk insert auto_number %d out of allocated range [%d, %d]", rec.AutoNumber, startAuto, startAuto+int64(len(specs))-1)
		}
		insertedBySlot[slot] = rec
		seenSlots[slot] = true
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return nil, err
	}
	rows.Close()

	inserted := make([]Record, 0, len(specs))
	recIDs := make([]string, 0, len(specs))
	revDataJSONs := make([]string, 0, len(specs))
	for i, ok := range seenSlots {
		if !ok {
			continue
		}
		rec := insertedBySlot[i]
		inserted = append(inserted, rec)
		recIDs = append(recIDs, rec.ID)
		revDataJSONs = append(revDataJSONs, dataJSONs[i])
		if hasLinkFields {
			if err := syncRecordLinksTx(ctx, tx, schema, rec.ID, preparedData[i]); err != nil {
				return nil, err
			}
		}
	}

	if len(recIDs) > 0 {
		if _, err := tx.Exec(ctx, `
			INSERT INTO table_record_revisions (
				table_id, record_id, batch_id, run_id, data_version,
				before_diff, after_diff, actor_type, actor_id
			)
			SELECT $1::uuid, u.rec_id, NULLIF($2, '')::uuid, NULLIF($3, '')::uuid, 1,
			       '{}'::jsonb, u.after_diff, $4, $5
			FROM UNNEST($6::uuid[], $7::jsonb[]) AS u(rec_id, after_diff)
		`, schema.Table.ID, batchUUID, runUUID, revActorType, actor.ID, recIDs, revDataJSONs); err != nil {
			return nil, mapPGError(err)
		}
	}

	return inserted, nil
}

// bulkUpdateExistingRecordsTx updates N distinct active records and inserts their audit revisions
// using set-based `FOR UPDATE` + `UPDATE ... FROM UNNEST(...)` + `INSERT ... FROM UNNEST(...)`.
func (s *Store) bulkUpdateExistingRecordsTx(
	ctx context.Context,
	tx pgx.Tx,
	schema TableWithSchema,
	actor Actor,
	batchID string,
	specs []bulkUpdateSpec,
) ([]Record, error) {
	if len(specs) == 0 {
		return nil, nil
	}
	recActorType := normalizeRecordActorType(actor.Type)
	revActorType := normalizeRevisionActorType(actor.Type)
	actorUUID := validUUIDOrEmpty(actor.ID)
	runUUID := validUUIDOrEmpty(actor.RunID)
	batchUUID := validUUIDOrEmpty(batchID)

	reqIDs := make([]string, len(specs))
	for i, sp := range specs {
		if _, err := uuid.Parse(sp.RecordID); err != nil {
			return nil, fmt.Errorf("%w: invalid record_id %q", ErrInvalid, sp.RecordID)
		}
		reqIDs[i] = sp.RecordID
	}

	// Lock all target rows in deterministic ID order to prevent deadlocks.
	rows, err := tx.Query(ctx, `
		SELECT id::text, table_id::text, space_id::text, auto_number, data, computed,
		       cell_sources, recalc_status, data_version, locked,
		       created_by::text, updated_by::text, updated_by_type,
		       created_at, updated_at, deleted_at
		FROM table_records
		WHERE table_id = $1::uuid AND id = ANY($2::uuid[]) AND deleted_at IS NULL
		ORDER BY id ASC
		FOR UPDATE
	`, schema.Table.ID, reqIDs)
	if err != nil {
		return nil, mapPGError(err)
	}
	existingByID := make(map[string]Record, len(specs))
	for rows.Next() {
		rec, err := scanRecord(rows)
		if err != nil {
			rows.Close()
			return nil, err
		}
		existingByID[rec.ID] = rec
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return nil, err
	}
	rows.Close()

	updIDs := make([]string, len(specs))
	updDataJSONs := make([]string, len(specs))
	updSrcJSONs := make([]string, len(specs))
	updVersions := make([]int32, len(specs))
	mergedByID := make(map[string]map[string]any, len(specs))

	var revIDs []string
	var revVersions []int32
	var revBeforeJSONs []string
	var revAfterJSONs []string
	var changedLinkIDs []string

	hasLinkFields := schemaHasLinkFields(schema.Fields)

	for i, sp := range specs {
		existing, ok := existingByID[sp.RecordID]
		if !ok {
			return nil, fmt.Errorf("%w: record %s", ErrNotFound, sp.RecordID)
		}
		if existing.Locked {
			return nil, fmt.Errorf("%w: record %s", ErrRecordLocked, existing.ID)
		}
		if sp.ExpectedDataVersion > 0 && existing.DataVersion != sp.ExpectedDataVersion {
			return nil, fmt.Errorf("%w: expected %d, actual %d", ErrVersionConflict, sp.ExpectedDataVersion, existing.DataVersion)
		}

		merged := cloneMap(existing.Data)
		maps.Copy(merged, sp.Data)
		for _, f := range schema.Fields {
			if f.Type == FieldTypeAutoNumber {
				merged[f.FieldKey] = existing.AutoNumber
			}
		}
		if err := ValidateCellSizes(merged); err != nil {
			return nil, err
		}

		beforeDiff, afterDiff := computeMapDiff(existing.Data, merged)
		dataChanged := len(beforeDiff) > 0 || len(afterDiff) > 0
		newVersion := existing.DataVersion
		if dataChanged {
			newVersion++
		}

		dataJSON, err := json.Marshal(merged)
		if err != nil {
			return nil, err
		}
		srcJSON, err := json.Marshal(existing.CellSources)
		if err != nil {
			return nil, err
		}

		updIDs[i] = existing.ID
		updDataJSONs[i] = string(dataJSON)
		updSrcJSONs[i] = string(srcJSON)
		updVersions[i] = int32(newVersion)
		mergedByID[existing.ID] = merged

		if dataChanged {
			bJSON, err := json.Marshal(beforeDiff)
			if err != nil {
				return nil, err
			}
			aJSON, err := json.Marshal(afterDiff)
			if err != nil {
				return nil, err
			}
			revIDs = append(revIDs, existing.ID)
			revVersions = append(revVersions, int32(newVersion))
			revBeforeJSONs = append(revBeforeJSONs, string(bJSON))
			revAfterJSONs = append(revAfterJSONs, string(aJSON))
			if hasLinkFields {
				changedLinkIDs = append(changedLinkIDs, existing.ID)
			}
		}
	}

	updRows, err := tx.Query(ctx, `
		UPDATE table_records AS tr
		SET data = u.data,
		    cell_sources = u.cell_sources,
		    data_version = u.data_version,
		    updated_by = NULLIF($1, '')::uuid,
		    updated_by_type = $2,
		    updated_at = now()
		FROM UNNEST($3::uuid[], $4::jsonb[], $5::jsonb[], $6::int[]) AS u(id, data, cell_sources, data_version)
		WHERE tr.id = u.id AND tr.table_id = $7::uuid
		RETURNING tr.id::text, tr.table_id::text, tr.space_id::text, tr.auto_number, tr.data, tr.computed,
		          tr.cell_sources, tr.recalc_status, tr.data_version, tr.locked,
		          tr.created_by::text, tr.updated_by::text, tr.updated_by_type,
		          tr.created_at, tr.updated_at, tr.deleted_at
	`, actorUUID, recActorType, updIDs, updDataJSONs, updSrcJSONs, updVersions, schema.Table.ID)
	if err != nil {
		return nil, mapPGError(err)
	}
	updatedByID := make(map[string]Record, len(specs))
	for updRows.Next() {
		rec, err := scanRecord(updRows)
		if err != nil {
			updRows.Close()
			return nil, err
		}
		updatedByID[rec.ID] = rec
	}
	if err := updRows.Err(); err != nil {
		updRows.Close()
		return nil, err
	}
	updRows.Close()

	if len(changedLinkIDs) > 0 {
		for _, rid := range changedLinkIDs {
			if err := syncRecordLinksTx(ctx, tx, schema, rid, mergedByID[rid]); err != nil {
				return nil, err
			}
		}
	}

	if len(revIDs) > 0 {
		if _, err := tx.Exec(ctx, `
			INSERT INTO table_record_revisions (
				table_id, record_id, batch_id, run_id, data_version,
				before_diff, after_diff, actor_type, actor_id
			)
			SELECT $1::uuid, u.rec_id, NULLIF($2, '')::uuid, NULLIF($3, '')::uuid, u.ver,
			       u.before_diff, u.after_diff, $4, $5
			FROM UNNEST($6::uuid[], $7::int[], $8::jsonb[], $9::jsonb[]) AS u(rec_id, ver, before_diff, after_diff)
		`, schema.Table.ID, batchUUID, runUUID, revActorType, actor.ID, revIDs, revVersions, revBeforeJSONs, revAfterJSONs); err != nil {
			return nil, mapPGError(err)
		}
	}

	// Preserve caller's input order.
	out := make([]Record, 0, len(specs))
	for _, sp := range specs {
		if rec, ok := updatedByID[sp.RecordID]; ok {
			out = append(out, rec)
		}
	}
	return out, nil
}

// bulkSoftDeleteRecordsTx soft-deletes N active records and logs their revisions in 3 constant PG17 RTTs.
func bulkSoftDeleteRecordsTx(
	ctx context.Context,
	tx pgx.Tx,
	schema TableWithSchema,
	actor Actor,
	batchID string,
	rawIDs []string,
) ([]string, []Record, error) {
	seen := make(map[string]struct{}, len(rawIDs))
	validIDs := make([]string, 0, len(rawIDs))
	for _, raw := range rawIDs {
		rid := strings.TrimSpace(raw)
		if rid == "" {
			continue
		}
		if _, err := uuid.Parse(rid); err != nil {
			return nil, nil, fmt.Errorf("%w: invalid record_id %q", ErrInvalid, rid)
		}
		if _, dup := seen[rid]; dup {
			continue
		}
		seen[rid] = struct{}{}
		validIDs = append(validIDs, rid)
	}
	if len(validIDs) == 0 {
		return nil, nil, nil
	}

	rows, err := tx.Query(ctx, `
		SELECT id::text, table_id::text, space_id::text, auto_number, data, computed,
		       cell_sources, recalc_status, data_version, locked,
		       created_by::text, updated_by::text, updated_by_type,
		       created_at, updated_at, deleted_at
		FROM table_records
		WHERE table_id = $1::uuid AND id = ANY($2::uuid[]) AND deleted_at IS NULL
		ORDER BY id ASC
		FOR UPDATE
	`, schema.Table.ID, validIDs)
	if err != nil {
		return nil, nil, mapPGError(err)
	}
	existingByID := make(map[string]Record, len(validIDs))
	for rows.Next() {
		rec, err := scanRecord(rows)
		if err != nil {
			rows.Close()
			return nil, nil, err
		}
		existingByID[rec.ID] = rec
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return nil, nil, err
	}
	rows.Close()

	delIDs := make([]string, 0, len(existingByID))
	delRecs := make([]Record, 0, len(existingByID))
	delVersions := make([]int32, 0, len(existingByID))
	beforeJSONs := make([]string, 0, len(existingByID))
	for _, rid := range validIDs {
		rec, ok := existingByID[rid]
		if !ok {
			continue
		}
		if rec.Locked {
			return nil, nil, fmt.Errorf("%w: record %s", ErrRecordLocked, rid)
		}
		delIDs = append(delIDs, rec.ID)
		delRecs = append(delRecs, rec)
		delVersions = append(delVersions, int32(rec.DataVersion+1))
		rawBefore, _ := json.Marshal(rec.Data)
		beforeJSONs = append(beforeJSONs, string(rawBefore))
	}
	if len(delIDs) == 0 {
		return nil, nil, nil
	}

	actorUUID := validUUIDOrEmpty(actor.ID)
	runUUID := validUUIDOrEmpty(actor.RunID)
	recActorType := normalizeRecordActorType(actor.Type)
	revActorType := normalizeRevisionActorType(actor.Type)

	if _, err := tx.Exec(ctx, `
		UPDATE table_records
		SET deleted_at = now(),
		    data_version = data_version + 1,
		    updated_by = NULLIF($1, '')::uuid,
		    updated_by_type = $2,
		    updated_at = now()
		WHERE table_id = $3::uuid AND id = ANY($4::uuid[]) AND deleted_at IS NULL
	`, actorUUID, recActorType, schema.Table.ID, delIDs); err != nil {
		return nil, nil, mapPGError(err)
	}

	if _, err := tx.Exec(ctx, `
		INSERT INTO table_record_revisions (
			table_id, record_id, batch_id, run_id, data_version,
			before_diff, after_diff, actor_type, actor_id
		)
		SELECT $1::uuid, u.rec_id, $2::uuid, NULLIF($3, '')::uuid, u.ver,
		       u.before_diff, '{}'::jsonb, $4, $5
		FROM UNNEST($6::uuid[], $7::int[], $8::jsonb[]) AS u(rec_id, ver, before_diff)
	`, schema.Table.ID, batchID, runUUID, revActorType, actor.ID, delIDs, delVersions, beforeJSONs); err != nil {
		return nil, nil, mapPGError(err)
	}

	return delIDs, delRecs, nil
}
