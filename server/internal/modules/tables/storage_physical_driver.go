package tables

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/fdbase/fdbase/server/internal/platform/db"
)

// --- Tier-2 Physical Table Storage Driver ---

type physicalStorageDriver struct {
	store *Store
}

func (d *physicalStorageDriver) Tier() string { return StorageTierPhysical }

func physicalSelectList(fields []Field) (string, []Field) {
	cols := []string{
		`id::text`, `auto_number`, `computed`, `_extra`, `recalc_status`,
		`data_version`, `locked`, `created_by::text`, `updated_by::text`, `updated_by_type`,
		`created_at`, `updated_at`, `deleted_at`,
	}
	physFields := make([]Field, 0, len(fields))
	for _, f := range fields {
		if !isSafePhysicalColName(f.PhysicalCol) {
			continue
		}
		if !isPhysicalDataField(f) && !isPhysicalGeneratedFormulaField(f) {
			continue
		}
		cols = append(cols, quotePhysicalIdent(f.PhysicalCol))
		physFields = append(physFields, f)
	}
	return strings.Join(cols, ", "), physFields
}

func scanPhysicalRecord(row pgx.Row, schema TableWithSchema, physFields []Field) (Record, error) {
	var rec Record
	rec.TableID = schema.Table.ID
	rec.SpaceID = schema.Table.SpaceID
	var compRaw, extraRaw []byte
	var createdBy, updatedBy *string

	dynVals := make([]any, len(physFields))
	dest := make([]any, 0, 13+len(physFields))
	dest = append(dest,
		&rec.ID, &rec.AutoNumber, &compRaw, &extraRaw, &rec.RecalcStatus,
		&rec.DataVersion, &rec.Locked, &createdBy, &updatedBy, &rec.UpdatedByType,
		&rec.CreatedAt, &rec.UpdatedAt, &rec.DeletedAt,
	)
	for i := range physFields {
		dest = append(dest, &dynVals[i])
	}

	if err := row.Scan(dest...); err != nil {
		return Record{}, err
	}
	rec.Computed = decodeJSONMap(compRaw)
	rec.Data = decodeJSONMap(extraRaw)
	rec.CellSources = make(map[string]CellSource)
	if createdBy != nil {
		rec.CreatedBy = *createdBy
	}
	if updatedBy != nil {
		rec.UpdatedBy = *updatedBy
	}
	for i, f := range physFields {
		if isPhysicalGeneratedFormulaField(f) {
			if val, ok := decodeGeneratedFormulaColValue(dynVals[i]); ok {
				rec.Computed[f.FieldKey] = val
			} else {
				rec.Computed[f.FieldKey] = nil
			}
			continue
		}
		if val, ok := decodePhysicalColValue(f.Type, dynVals[i]); ok {
			rec.Data[f.FieldKey] = val
		}
	}
	for _, f := range schema.Fields {
		if f.Type == FieldTypeAutoNumber {
			rec.Data[f.FieldKey] = rec.AutoNumber
		}
	}
	return rec, nil
}

func (d *physicalStorageDriver) GetRecord(ctx context.Context, schema TableWithSchema, recordID string) (Record, error) {
	physName, err := PhysicalTableName(schema.Table.ID)
	if err != nil {
		return Record{}, err
	}
	selCols, physFields := physicalSelectList(schema.Fields)
	rec, err := scanPhysicalRecord(d.store.pooled.QueryRow(ctx, fmt.Sprintf(
		`SELECT %s FROM %s WHERE id = $1::uuid AND deleted_at IS NULL`,
		selCols, physName,
	), recordID), schema, physFields)
	if errors.Is(err, pgx.ErrNoRows) {
		return Record{}, fmt.Errorf("%w: record %s", ErrNotFound, recordID)
	}
	if err != nil {
		return Record{}, mapPGError(err)
	}
	recs := []Record{rec}
	if err := hydrateCellProvenance(ctx, d.store.pooled, schema.Table.ID, recs); err != nil {
		return Record{}, err
	}
	return recs[0], nil
}

func (d *physicalStorageDriver) LoadRecordForUpdateTx(
	ctx context.Context,
	tx pgx.Tx,
	schema TableWithSchema,
	recordID string,
	includeDeleted bool,
) (Record, error) {
	physName, err := PhysicalTableName(schema.Table.ID)
	if err != nil {
		return Record{}, err
	}
	selCols, physFields := physicalSelectList(schema.Fields)
	delClause := " AND deleted_at IS NULL"
	if includeDeleted {
		delClause = ""
	}
	rec, err := scanPhysicalRecord(tx.QueryRow(ctx, fmt.Sprintf(
		`SELECT %s FROM %s WHERE id = $1::uuid%s FOR UPDATE`,
		selCols, physName, delClause,
	), recordID), schema, physFields)
	if errors.Is(err, pgx.ErrNoRows) {
		return Record{}, fmt.Errorf("%w: record %s", ErrNotFound, recordID)
	}
	if err != nil {
		return Record{}, mapPGError(err)
	}
	recs := []Record{rec}
	if err := hydrateCellProvenance(ctx, tx, schema.Table.ID, recs); err != nil {
		return Record{}, err
	}
	return recs[0], nil
}

func (d *physicalStorageDriver) UpsertRecordTx(
	ctx context.Context,
	tx pgx.Tx,
	schema TableWithSchema,
	actor Actor,
	in UpsertRecordInput,
) (Record, error) {
	physName, err := PhysicalTableName(schema.Table.ID)
	if err != nil {
		return Record{}, err
	}
	recActorType := normalizeRecordActorType(actor.Type)
	revActorType := normalizeRevisionActorType(actor.Type)
	actorUUID := validUUIDOrEmpty(actor.ID)
	runUUID := validUUIDOrEmpty(actor.RunID)
	batchUUID := validUUIDOrEmpty(in.BatchID)
	selCols, physFields := physicalSelectList(schema.Fields)

	if strings.TrimSpace(in.RecordID) == "" {
		autoNum, err := d.store.nextAutoNumber(ctx, tx, schema.Table.ID)
		if err != nil {
			return Record{}, err
		}
		data := cloneMap(in.Data)
		for _, f := range schema.Fields {
			if f.Type == FieldTypeAutoNumber {
				data[f.FieldKey] = autoNum
			}
		}
		if err := ValidateCellSizes(data); err != nil {
			return Record{}, err
		}
		locked := false
		if in.Locked != nil {
			locked = *in.Locked
		}

		extraMap := make(map[string]any)
		fieldByKey := make(map[string]Field, len(schema.Fields))
		for _, f := range schema.Fields {
			fieldByKey[f.FieldKey] = f
		}
		for k, v := range data {
			f, ok := fieldByKey[k]
			if !ok || !isPhysicalDataField(f) || f.PhysicalCol == physicalOverflowCol || !isSafePhysicalColName(f.PhysicalCol) {
				extraMap[k] = v
			}
		}
		extraJSON, err := json.Marshal(extraMap)
		if err != nil {
			return Record{}, err
		}

		cols := []string{"auto_number", "computed", "_extra", "recalc_status", "data_version", "locked", "created_by", "updated_by", "updated_by_type"}
		var actorArg any
		if actorUUID != "" {
			actorArg = actorUUID
		}
		args := []any{autoNum, []byte("{}"), extraJSON, RecalcStatusIdle, 1, locked, actorArg, actorArg, recActorType}
		for _, f := range physFields {
			if !isPhysicalDataField(f) || isPhysicalGeneratedFormulaField(f) {
				continue
			}
			cols = append(cols, quotePhysicalIdent(f.PhysicalCol))
			args = append(args, coerceValueForPhysicalCol(f.Type, data[f.FieldKey]))
		}
		placeholders := make([]string, len(cols))
		for i := range cols {
			placeholders[i] = fmt.Sprintf("$%d", i+1)
		}

		rec, err := scanPhysicalRecord(tx.QueryRow(ctx, fmt.Sprintf(
			`INSERT INTO %s (%s) VALUES (%s) RETURNING %s`,
			physName, strings.Join(cols, ", "), strings.Join(placeholders, ", "), selCols,
		), args...), schema, physFields)
		if err != nil {
			return Record{}, mapPGError(err)
		}

		if len(in.CellSources) > 0 {
			sources := make(map[string]CellSource, len(in.CellSources))
			for k, v := range in.CellSources {
				sources[k] = NormalizeCellSource(v)
			}
			if err := upsertCellProvenanceTx(ctx, tx, schema.Table.ID, rec.ID, runUUID, sources); err != nil {
				return Record{}, err
			}
			rec.CellSources = sources
		}
		if err := syncRecordLinksTx(ctx, tx, schema, rec.ID, data); err != nil {
			return Record{}, err
		}
		dataJSON, _ := json.Marshal(data)
		if _, err := tx.Exec(ctx, `
			INSERT INTO table_record_revisions (
				table_id, record_id, batch_id, run_id, data_version,
				before_diff, after_diff, actor_type, actor_id
			)
			VALUES ($1::uuid, $2::uuid, NULLIF($3, '')::uuid, NULLIF($4, '')::uuid, $5, '{}'::jsonb, $6::jsonb, $7, $8)
		`, schema.Table.ID, rec.ID, batchUUID, runUUID, rec.DataVersion, dataJSON, revActorType, actor.ID); err != nil {
			return Record{}, mapPGError(err)
		}
		return rec, nil
	}

	existing, err := d.LoadRecordForUpdateTx(ctx, tx, schema, in.RecordID, false)
	if err != nil {
		return Record{}, err
	}
	if existing.Locked && (in.Locked == nil || *in.Locked) {
		return Record{}, fmt.Errorf("%w: record %s", ErrRecordLocked, existing.ID)
	}
	if in.ExpectedDataVersion > 0 && existing.DataVersion != in.ExpectedDataVersion {
		return Record{}, fmt.Errorf("%w: expected %d, actual %d", ErrVersionConflict, in.ExpectedDataVersion, existing.DataVersion)
	}

	var merged map[string]any
	if in.ReplaceData {
		merged = cloneMap(in.Data)
	} else {
		merged = cloneMap(existing.Data)
		maps.Copy(merged, in.Data)
	}
	for _, f := range schema.Fields {
		if f.Type == FieldTypeAutoNumber {
			merged[f.FieldKey] = existing.AutoNumber
		}
	}
	if err := ValidateCellSizes(merged); err != nil {
		return Record{}, err
	}

	beforeDiff, afterDiff := computeMapDiff(existing.Data, merged)
	dataChanged := len(beforeDiff) > 0 || len(afterDiff) > 0
	newVersion := existing.DataVersion
	if dataChanged {
		newVersion++
	}
	newLocked := existing.Locked
	if in.Locked != nil {
		newLocked = *in.Locked
	}

	extraMap := make(map[string]any)
	fieldByKey := make(map[string]Field, len(schema.Fields))
	for _, f := range schema.Fields {
		fieldByKey[f.FieldKey] = f
	}
	for k, v := range merged {
		f, ok := fieldByKey[k]
		if !ok || !isPhysicalDataField(f) || f.PhysicalCol == physicalOverflowCol || !isSafePhysicalColName(f.PhysicalCol) {
			extraMap[k] = v
		}
	}
	extraJSON, err := json.Marshal(extraMap)
	if err != nil {
		return Record{}, err
	}

	var actorArg any
	if actorUUID != "" {
		actorArg = actorUUID
	}
	sets := []string{"_extra = $1", "data_version = $2", "locked = $3", "updated_by = $4", "updated_by_type = $5", "updated_at = now()"}
	args := []any{extraJSON, newVersion, newLocked, actorArg, recActorType}
	for _, f := range physFields {
		if !isPhysicalDataField(f) || isPhysicalGeneratedFormulaField(f) {
			continue
		}
		args = append(args, coerceValueForPhysicalCol(f.Type, merged[f.FieldKey]))
		sets = append(sets, fmt.Sprintf("%s = $%d", quotePhysicalIdent(f.PhysicalCol), len(args)))
	}
	args = append(args, existing.ID)
	rec, err := scanPhysicalRecord(tx.QueryRow(ctx, fmt.Sprintf(
		`UPDATE %s SET %s WHERE id = $%d::uuid RETURNING %s`,
		physName, strings.Join(sets, ", "), len(args), selCols,
	), args...), schema, physFields)
	if err != nil {
		return Record{}, mapPGError(err)
	}

	mergedSources := cloneCellSources(existing.CellSources)
	if len(in.CellSources) > 0 {
		newSources := make(map[string]CellSource, len(in.CellSources))
		for k, v := range in.CellSources {
			norm := NormalizeCellSource(v)
			mergedSources[k] = norm
			newSources[k] = norm
		}
		if err := upsertCellProvenanceTx(ctx, tx, schema.Table.ID, rec.ID, runUUID, newSources); err != nil {
			return Record{}, err
		}
	}
	rec.CellSources = mergedSources

	if dataChanged {
		if err := syncRecordLinksTx(ctx, tx, schema, rec.ID, merged); err != nil {
			return Record{}, err
		}
		beforeJSON, _ := json.Marshal(beforeDiff)
		afterJSON, _ := json.Marshal(afterDiff)
		if _, err := tx.Exec(ctx, `
			INSERT INTO table_record_revisions (
				table_id, record_id, batch_id, run_id, data_version,
				before_diff, after_diff, actor_type, actor_id
			)
			VALUES ($1::uuid, $2::uuid, NULLIF($3, '')::uuid, NULLIF($4, '')::uuid, $5, $6::jsonb, $7::jsonb, $8, $9)
		`, schema.Table.ID, rec.ID, batchUUID, runUUID, rec.DataVersion, beforeJSON, afterJSON, revActorType, actor.ID); err != nil {
			return Record{}, mapPGError(err)
		}
	}
	return rec, nil
}

func (d *physicalStorageDriver) SoftDeleteRecordTx(
	ctx context.Context,
	tx pgx.Tx,
	schema TableWithSchema,
	recordID string,
	actor Actor,
) (Record, error) {
	physName, err := PhysicalTableName(schema.Table.ID)
	if err != nil {
		return Record{}, err
	}
	existing, err := d.LoadRecordForUpdateTx(ctx, tx, schema, recordID, false)
	if err != nil {
		return Record{}, err
	}
	if existing.Locked {
		return Record{}, fmt.Errorf("%w: record %s", ErrRecordLocked, recordID)
	}
	nextVer := existing.DataVersion + 1
	if _, err := tx.Exec(ctx, fmt.Sprintf(`
		UPDATE %s
		SET deleted_at = now(), data_version = $1, updated_by = NULLIF($2, '')::uuid,
		    updated_by_type = $3, updated_at = now()
		WHERE id = $4::uuid
	`, physName), nextVer, validUUIDOrEmpty(actor.ID), normalizeRecordActorType(actor.Type), recordID); err != nil {
		return Record{}, mapPGError(err)
	}
	beforeJSON, _ := json.Marshal(existing.Data)
	if _, err := tx.Exec(ctx, `
		INSERT INTO table_record_revisions (
			table_id, record_id, run_id, data_version, before_diff, after_diff, actor_type, actor_id
		)
		VALUES ($1::uuid, $2::uuid, NULLIF($3, '')::uuid, $4, $5::jsonb, '{}'::jsonb, $6, $7)
	`, schema.Table.ID, recordID, validUUIDOrEmpty(actor.RunID), nextVer, beforeJSON, normalizeRevisionActorType(actor.Type), actor.ID); err != nil {
		return Record{}, mapPGError(err)
	}
	return existing, nil
}

func (d *physicalStorageDriver) RestoreRecordTx(
	ctx context.Context,
	tx pgx.Tx,
	schema TableWithSchema,
	recordID string,
	data map[string]any,
	nextVer int,
	actor Actor,
) error {
	physName, err := PhysicalTableName(schema.Table.ID)
	if err != nil {
		return err
	}
	_, physFields := physicalSelectList(schema.Fields)
	extraMap := make(map[string]any)
	fieldByKey := make(map[string]Field, len(schema.Fields))
	for _, f := range schema.Fields {
		fieldByKey[f.FieldKey] = f
	}
	for k, v := range data {
		f, ok := fieldByKey[k]
		if !ok || !isPhysicalDataField(f) || f.PhysicalCol == physicalOverflowCol || !isSafePhysicalColName(f.PhysicalCol) {
			extraMap[k] = v
		}
	}
	extraJSON, err := json.Marshal(extraMap)
	if err != nil {
		return err
	}
	var actorArg any
	if u := validUUIDOrEmpty(actor.ID); u != "" {
		actorArg = u
	}
	sets := []string{"_extra = $1", "deleted_at = NULL", "data_version = $2", "updated_by = $3", "updated_by_type = $4", "updated_at = now()"}
	args := []any{extraJSON, nextVer, actorArg, normalizeRecordActorType(actor.Type)}
	for _, f := range physFields {
		if !isPhysicalDataField(f) || isPhysicalGeneratedFormulaField(f) {
			continue
		}
		args = append(args, coerceValueForPhysicalCol(f.Type, data[f.FieldKey]))
		sets = append(sets, fmt.Sprintf("%s = $%d", quotePhysicalIdent(f.PhysicalCol), len(args)))
	}
	args = append(args, recordID)
	_, err = tx.Exec(ctx, fmt.Sprintf(`UPDATE %s SET %s WHERE id = $%d::uuid`, physName, strings.Join(sets, ", "), len(args)), args...)
	return mapPGError(err)
}

func (d *physicalStorageDriver) BatchUpdateComputedTx(
	ctx context.Context,
	tx pgx.Tx,
	schema TableWithSchema,
	ids []string,
	computedJSONs []string,
) (int, error) {
	physName, err := PhysicalTableName(schema.Table.ID)
	if err != nil {
		return 0, err
	}
	tag, err := tx.Exec(ctx, fmt.Sprintf(`
		UPDATE %s AS tr
		SET computed = v.computed,
		    recalc_status = $1,
		    updated_at = now()
		FROM unnest($2::uuid[], $3::jsonb[]) AS v(id, computed)
		WHERE tr.id = v.id
	`, physName), RecalcStatusIdle, ids, computedJSONs)
	if err != nil {
		return 0, mapPGError(err)
	}
	return int(tag.RowsAffected()), nil
}

func (d *physicalStorageDriver) QueryRecords(ctx context.Context, schema TableWithSchema, in QueryRecordsInput) (QueryRecordsResult, error) {
	physName, err := PhysicalTableName(schema.Table.ID)
	if err != nil {
		return QueryRecordsResult{}, err
	}
	fieldByKey := make(map[string]Field, len(schema.Fields))
	for _, f := range schema.Fields {
		fieldByKey[f.FieldKey] = f
	}

	limit := in.Limit
	if limit <= 0 {
		limit = DefaultQueryLimit
	}
	if limit > MaxQueryLimit {
		limit = MaxQueryLimit
	}
	offset := in.Offset
	if offset < 0 {
		offset = 0
	}

	orderParts := make([]string, 0, len(in.Sorts)+2)
	hasAutoNumberSort := false
	for _, srt := range in.Sorts {
		if strings.TrimSpace(srt.Field) == "auto_number" {
			hasAutoNumberSort = true
		}
		clause, err := buildPhysicalSortClause(srt, fieldByKey, in.CanViewSensitive)
		if err != nil {
			return QueryRecordsResult{}, err
		}
		orderParts = append(orderParts, clause)
	}
	if !hasAutoNumberSort {
		orderParts = append(orderParts, `auto_number DESC`)
	}
	orderParts = append(orderParts, `id ASC`)
	orderSQL := strings.Join(orderParts, ", ")

	ksCursor, isKeyset, err := decodeKeysetCursor(in.Cursor)
	if err != nil {
		return QueryRecordsResult{}, err
	}
	queryIn := in
	if isKeyset {
		queryIn.Cursor = ""
	}

	whereB, err := buildPhysicalWhereSQL(schema.Fields, queryIn)
	if err != nil {
		return QueryRecordsResult{}, err
	}
	if isKeyset && ksCursor != nil {
		if err := appendPhysicalKeysetCursor(whereB, ksCursor, fieldByKey, in.CanViewSensitive); err != nil {
			return QueryRecordsResult{}, err
		}
	}
	whereSQL, whereArgs := whereB.Build()

	selCols, physFields := physicalSelectList(schema.Fields)
	fetchLimit := limit + 1
	dataArgs := make([]any, len(whereArgs)+2)
	copy(dataArgs, whereArgs)
	dataArgs[len(whereArgs)] = fetchLimit
	dataArgs[len(whereArgs)+1] = offset

	var (
		items   []Record
		hasMore bool
		total   int64
	)
	if err := d.store.WithRLSTx(ctx, schema.Table.SpaceID, func(tx pgx.Tx) error {
		rows, qErr := tx.Query(ctx, fmt.Sprintf(`
			SELECT %s FROM %s %s ORDER BY %s LIMIT $%d OFFSET $%d
		`, selCols, physName, whereSQL, orderSQL, len(whereArgs)+1, len(whereArgs)+2), dataArgs...)
		if qErr != nil {
			return mapPGError(qErr)
		}
		items = make([]Record, 0, limit)
		for rows.Next() {
			rec, scanErr := scanPhysicalRecord(rows, schema, physFields)
			if scanErr != nil {
				rows.Close()
				return scanErr
			}
			items = append(items, rec)
		}
		if rErr := rows.Err(); rErr != nil {
			rows.Close()
			return rErr
		}
		rows.Close()

		hasMore = len(items) > limit
		if hasMore {
			items = items[:limit]
		}

		if hErr := hydrateCellProvenance(ctx, tx, schema.Table.ID, items); hErr != nil {
			return hErr
		}

		if !hasMore && offset == 0 && strings.TrimSpace(in.Cursor) == "" {
			total = int64(len(items))
		} else if in.SkipTotal {
			total = -1
		} else {
			cntB, cErr := buildPhysicalWhereSQL(schema.Fields, queryIn)
			if cErr != nil {
				return cErr
			}
			cntWhere, cntArgs := cntB.Build()
			if cErr := tx.QueryRow(ctx, fmt.Sprintf(`SELECT COUNT(*) FROM %s %s`, physName, cntWhere), cntArgs...).Scan(&total); cErr != nil {
				return mapPGError(cErr)
			}
		}
		return nil
	}); err != nil {
		return QueryRecordsResult{}, err
	}

	items = StripSensitive(schema.Fields, items, in.CanViewSensitive)
	nextCursor := ""
	if len(items) > 0 && (hasMore || (!in.SkipTotal && len(items) == limit && int64(offset+len(items)) < total)) {
		nextCursor = buildKeysetCursorFromRecord(in.Sorts, fieldByKey, items[len(items)-1])
	}
	return QueryRecordsResult{
		Items:      items,
		Total:      total,
		Fields:     schema.Fields,
		NextCursor: nextCursor,
	}, nil
}

func physicalFieldExpr(f Field) (expr string, kind FieldSQLExprKind) {
	if f.Type == FieldTypeAutoNumber {
		return "auto_number", FieldSQLExprNumeric
	}
	if IsComputedFieldType(f.Type) {
		if isPhysicalGeneratedFormulaField(f) {
			return quotePhysicalIdent(f.PhysicalCol), physicalGeneratedFieldExprKind(f)
		}
		c := CompileFieldSQLExpr(f)
		return c.QueryExpr(), c.Kind
	}
	if isSafePhysicalColName(f.PhysicalCol) {
		qcol := quotePhysicalIdent(f.PhysicalCol)
		switch NormalizeFieldType(f.Type) {
		case FieldTypeNumber, FieldTypePercent:
			return qcol, FieldSQLExprNumeric
		case FieldTypeCurrency:
			return fmt.Sprintf("COALESCE(fdbase_jsonb_num(%s), fdbase_jsonb_num((%s) -> 'amount'))", qcol, qcol), FieldSQLExprNumeric
		case FieldTypeDate, FieldTypeDateTime:
			// Return raw typed DATE / TIMESTAMPTZ column directly so PG17 B-Tree indexes remain 100% usable.
			return qcol, FieldSQLExprDate
		case FieldTypeCheckbox:
			// Return raw typed BOOLEAN column directly so PG17 B-Tree indexes remain 100% usable.
			return qcol, FieldSQLExprText
		case FieldTypeText, FieldTypeLongText, FieldTypeSingleSelect, FieldTypeURL, FieldTypeEmail, FieldTypeUser, FieldTypeAI:
			return qcol, FieldSQLExprText
		default:
			return fmt.Sprintf("fdbase_jsonb_text(%s)", qcol), FieldSQLExprText
		}
	}
	// Overflow column in _extra JSONB.
	jsonAccess := fmt.Sprintf("_extra -> '%s'", f.FieldKey)
	switch NormalizeFieldType(f.Type) {
	case FieldTypeNumber, FieldTypePercent:
		return fmt.Sprintf("fdbase_jsonb_num(%s)", jsonAccess), FieldSQLExprNumeric
	case FieldTypeCurrency:
		return fmt.Sprintf("COALESCE(fdbase_jsonb_num(%s), fdbase_jsonb_num((%s) -> 'amount'))", jsonAccess, jsonAccess), FieldSQLExprNumeric
	case FieldTypeDate, FieldTypeDateTime:
		return fmt.Sprintf("fdbase_jsonb_iso_utc(%s)", jsonAccess), FieldSQLExprDate
	default:
		return fmt.Sprintf("fdbase_jsonb_text(%s)", jsonAccess), FieldSQLExprText
	}
}

func buildPhysicalWhereSQL(fields []Field, in QueryRecordsInput) (*db.Builder, error) {
	fieldByKey := make(map[string]Field, len(fields))
	for _, f := range fields {
		fieldByKey[f.FieldKey] = f
	}
	b := db.NewBuilder()
	b.WriteString(` WHERE 1=1 `)
	if !in.IncludeDeleted {
		b.WriteString(` AND deleted_at IS NULL `)
	}
	if len(in.RecordIDs) > 0 {
		validIDs := make([]string, 0, len(in.RecordIDs))
		for _, rid := range in.RecordIDs {
			t := strings.TrimSpace(rid)
			if t == "" {
				continue
			}
			if _, err := uuid.Parse(t); err != nil {
				return nil, fmt.Errorf("%w: invalid record_id %q", ErrInvalid, t)
			}
			validIDs = append(validIDs, t)
		}
		if len(validIDs) > 0 {
			b.WriteString(` AND id = ANY(`).WriteArg(validIDs).WriteString(`::uuid[]) `)
		}
	}
	if cur := strings.TrimSpace(in.Cursor); cur != "" {
		curNum, err := strconv.ParseInt(cur, 10, 64)
		if err != nil || curNum < 0 {
			return nil, fmt.Errorf("%w: invalid cursor %q", ErrInvalid, cur)
		}
		b.WriteString(` AND auto_number < `).WriteArg(curNum).WriteString(` `)
	}
	if len(in.Filters) > 0 {
		conj := "AND"
		if strings.EqualFold(strings.TrimSpace(in.FilterConjunction), "or") {
			conj = "OR"
		}
		b.WriteString(` AND (`)
		for i, flt := range in.Filters {
			if i > 0 {
				b.WriteString(" " + conj + " ")
			}
			b.WriteString("(")
			if err := appendPhysicalFilterSQL(b, flt, fieldByKey, in.CanViewSensitive); err != nil {
				return nil, err
			}
			b.WriteString(")")
		}
		b.WriteString(`) `)
	}
	if extraSQL := strings.TrimSpace(in.ExtraWhereSQL); extraSQL != "" {
		rewritten := rewriteJSONBExtraWhereForPhysical(extraSQL, fieldByKey)
		if err := appendExtraWherePredicateSQL(b, rewritten, in.ExtraWhereArgs); err != nil {
			return nil, err
		}
	}
	if kw := strings.TrimSpace(in.Search); kw != "" {
		likePattern := "%" + escapeLike(kw) + "%"
		b.WriteString(` AND (auto_number::text ILIKE `)
		b.WriteArg(likePattern)
		_, argsSoFar := b.Build()
		pat := fmt.Sprintf("$%d", len(argsSoFar))
		for _, f := range fields {
			if f.Sensitive && !in.CanViewSensitive {
				continue
			}
			expr, _ := physicalFieldExpr(f)
			b.WriteString(fmt.Sprintf(` OR (%s)::text ILIKE %s`, expr, pat))
		}
		b.WriteString(`) `)
	}
	return b, nil
}

func appendPhysicalFilterSQL(b *db.Builder, flt QueryFilter, fieldByKey map[string]Field, canViewSensitive bool) error {
	key := strings.TrimSpace(flt.Field)
	op := strings.ToLower(strings.TrimSpace(flt.Op))
	if key == "auto_number" {
		return appendFilterPredicateSQL(b, flt, fieldByKey, canViewSensitive)
	}
	f, ok := fieldByKey[key]
	if !ok {
		return fmt.Errorf("%w: unknown filter field %q", ErrInvalid, key)
	}
	if f.Sensitive && !canViewSensitive {
		return fmt.Errorf("%w: cannot filter on sensitive field %q", ErrForbidden, f.FieldKey)
	}
	expr, kind := physicalFieldExpr(f)
	nt := NormalizeFieldType(f.Type)
	isGenFormula := isPhysicalGeneratedFormulaField(f)
	hasNativeCol := (isPhysicalDataField(f) || isGenFormula) && isSafePhysicalColName(f.PhysicalCol)

	// Index-preserving native DATE / TIMESTAMPTZ / BOOLEAN / JSONB-array predicates on Tier-2 columns.
	if hasNativeCol {
		qcol := quotePhysicalIdent(f.PhysicalCol)
		if isGenFormula {
			if physicalGeneratedFieldPGType(f) == "BOOLEAN" {
				return appendPhysicalBoolFilterSQL(b, qcol, op, flt.Value)
			}
		} else {
			switch nt {
			case FieldTypeDate, FieldTypeDateTime:
				return appendPhysicalTemporalFilterSQL(b, qcol, nt == FieldTypeDate, op, flt.Value)
			case FieldTypeCheckbox:
				return appendPhysicalBoolFilterSQL(b, qcol, op, flt.Value)
			case FieldTypeMultiSelect, FieldTypeLink, FieldTypeAttachment:
				return appendPhysicalJSONBArrayFilterSQL(b, qcol, op, flt.Value)
			}
		}
	}

	switch op {
	case "is_empty":
		if hasNativeCol && (nt == FieldTypeNumber || nt == FieldTypePercent || (isGenFormula && kind == FieldSQLExprNumeric)) {
			b.WriteString(fmt.Sprintf(` (%s IS NULL) `, expr))
		} else {
			b.WriteString(fmt.Sprintf(` (%s IS NULL OR (%s)::text = '') `, expr, expr))
		}
		return nil
	case "not_empty", "is_not_empty":
		if hasNativeCol && (nt == FieldTypeNumber || nt == FieldTypePercent || (isGenFormula && kind == FieldSQLExprNumeric)) {
			b.WriteString(fmt.Sprintf(` (%s IS NOT NULL) `, expr))
		} else {
			b.WriteString(fmt.Sprintf(` (%s IS NOT NULL AND (%s)::text <> '') `, expr, expr))
		}
		return nil
	}
	if kind == FieldSQLExprNumeric && op != "in" && op != "not_in" {
		num, ok := toFloat64(flt.Value)
		if !ok {
			return fmt.Errorf("%w: numeric value required for field %q", ErrInvalid, f.FieldKey)
		}
		if op == "neq" || op == "!=" {
			b.WriteString(fmt.Sprintf(` (%s IS NULL OR %s <> `, expr, expr)).WriteArg(num).WriteString(`) `)
			return nil
		}
		sqlOp, err := mapComparisonOp(op)
		if err != nil {
			return err
		}
		b.WriteString(fmt.Sprintf(` %s %s `, expr, sqlOp)).WriteArg(num).WriteString(` `)
		return nil
	}
	valStr := toStringVal(flt.Value)
	if kind == FieldSQLExprDate {
		valStr = normalizeDateFilterValue(valStr)
	}
	switch op {
	case "eq", "=":
		b.WriteString(fmt.Sprintf(` %s = `, expr)).WriteArg(valStr).WriteString(` `)
	case "neq", "!=":
		b.WriteString(fmt.Sprintf(` (%s IS NULL OR %s <> `, expr, expr)).WriteArg(valStr).WriteString(`) `)
	case "contains":
		b.WriteString(fmt.Sprintf(` (%s)::text ILIKE `, expr)).WriteArg("%" + escapeLike(valStr) + "%").WriteString(` `)
	case "not_contains":
		b.WriteString(fmt.Sprintf(` (%s IS NULL OR (%s)::text NOT ILIKE `, expr, expr)).WriteArg("%" + escapeLike(valStr) + "%").WriteString(`) `)
	case "starts_with":
		b.WriteString(fmt.Sprintf(` (%s)::text ILIKE `, expr)).WriteArg(escapeLike(valStr) + "%").WriteString(` `)
	case "in":
		vals := extractFilterStringList(flt.Value)
		if len(vals) == 0 {
			b.WriteString(` FALSE `)
			return nil
		}
		b.WriteString(fmt.Sprintf(` (%s)::text = ANY(`, expr)).WriteArg(vals).WriteString(`::text[]) `)
	case "not_in":
		vals := extractFilterStringList(flt.Value)
		if len(vals) == 0 {
			b.WriteString(` TRUE `)
			return nil
		}
		b.WriteString(fmt.Sprintf(` (%s IS NULL OR NOT ((%s)::text = ANY(`, expr, expr)).WriteArg(vals).WriteString(`::text[]))) `)
	case "gt", ">", "gte", ">=", "lt", "<", "lte", "<=":
		sqlOp, _ := mapComparisonOp(op)
		b.WriteString(fmt.Sprintf(` %s %s `, expr, sqlOp)).WriteArg(valStr).WriteString(` `)
	default:
		return fmt.Errorf("%w: unsupported filter operator %q", ErrInvalid, flt.Op)
	}
	return nil
}

func buildPhysicalSortClause(srt QuerySort, fieldByKey map[string]Field, canViewSensitive bool) (string, error) {
	key := strings.TrimSpace(srt.Field)
	dir := "ASC"
	if srt.Desc {
		dir = "DESC"
	}
	switch key {
	case "auto_number":
		return "auto_number " + dir, nil
	case "created_at":
		return "created_at " + dir, nil
	case "updated_at":
		return "updated_at " + dir, nil
	}
	f, ok := fieldByKey[key]
	if !ok {
		return "", fmt.Errorf("%w: unknown sort field %q", ErrInvalid, key)
	}
	if f.Sensitive && !canViewSensitive {
		return "", fmt.Errorf("%w: cannot sort on sensitive field %q", ErrForbidden, f.FieldKey)
	}
	expr, _ := physicalFieldExpr(f)
	return fmt.Sprintf("%s %s NULLS LAST", expr, dir), nil
}

func appendPhysicalKeysetCursor(b *db.Builder, p *keysetCursorPayload, fieldByKey map[string]Field, canViewSensitive bool) error {
	return appendKeysetTuplePredicateSQL(b, p, func(sk keysetSortKey) (string, string, bool, error) {
		switch sk.Field {
		case "auto_number":
			return "auto_number", "::bigint", false, nil
		case "created_at":
			return "created_at", "::timestamptz", false, nil
		case "updated_at":
			return "updated_at", "::timestamptz", false, nil
		case "id":
			return "id", "::uuid", false, nil
		}
		f, ok := fieldByKey[sk.Field]
		if !ok {
			return "", "", false, fmt.Errorf("%w: unknown keyset cursor field %q", ErrInvalid, sk.Field)
		}
		if f.Sensitive && !canViewSensitive {
			return "", "", false, fmt.Errorf("%w: cannot paginate on sensitive field %q", ErrForbidden, f.FieldKey)
		}
		expr, kind := physicalFieldExpr(f)
		cast := ""
		if isPhysicalDataField(f) && isSafePhysicalColName(f.PhysicalCol) {
			switch NormalizeFieldType(f.Type) {
			case FieldTypeDate:
				cast = "::date"
			case FieldTypeDateTime:
				cast = "::timestamptz"
			case FieldTypeCheckbox:
				cast = "::boolean"
			case FieldTypeNumber, FieldTypePercent, FieldTypeCurrency:
				cast = "::double precision"
			}
		} else if isPhysicalGeneratedFormulaField(f) {
			switch physicalGeneratedFieldPGType(f) {
			case "BOOLEAN":
				cast = "::boolean"
			case "DOUBLE PRECISION":
				cast = "::double precision"
			}
		} else if kind == FieldSQLExprNumeric {
			cast = "::double precision"
		}
		return expr, cast, true, nil
	})
}

func parsePhysicalDateArg(raw any) (string, bool) {
	s := strings.TrimSpace(toStringVal(raw))
	if s == "" {
		return "", false
	}
	if len(s) >= 10 {
		if _, err := time.Parse("2006-01-02", s[:10]); err == nil {
			return s[:10], true
		}
	}
	if t, err := time.Parse(time.RFC3339Nano, s); err == nil {
		return t.UTC().Format("2006-01-02"), true
	}
	return "", false
}

func parsePhysicalTimestampArg(raw any) (string, bool) {
	s := strings.TrimSpace(toStringVal(raw))
	if s == "" {
		return "", false
	}
	if t, err := time.Parse(time.RFC3339Nano, s); err == nil {
		return t.UTC().Format(time.RFC3339Nano), true
	}
	if len(s) == 10 {
		if t, err := time.Parse("2006-01-02", s); err == nil {
			return t.UTC().Format(time.RFC3339), true
		}
	}
	return "", false
}

func parsePhysicalBoolArg(raw any) (bool, bool) {
	switch v := raw.(type) {
	case bool:
		return v, true
	case float64:
		return v != 0, true
	case int:
		return v != 0, true
	case string:
		switch strings.ToLower(strings.TrimSpace(v)) {
		case "true", "1", "yes":
			return true, true
		case "false", "0", "no":
			return false, true
		}
	}
	return false, false
}

func appendPhysicalTemporalFilterSQL(b *db.Builder, qcol string, isDateOnly bool, op string, raw any) error {
	castType := "timestamptz"
	textExpr := fmt.Sprintf("to_char(%s AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"')", qcol)
	parseFn := parsePhysicalTimestampArg
	if isDateOnly {
		castType = "date"
		textExpr = fmt.Sprintf("to_char(%s, 'YYYY-MM-DD')", qcol)
		parseFn = parsePhysicalDateArg
	}
	switch op {
	case "is_empty":
		b.WriteString(fmt.Sprintf(` (%s IS NULL) `, qcol))
		return nil
	case "not_empty", "is_not_empty":
		b.WriteString(fmt.Sprintf(` (%s IS NOT NULL) `, qcol))
		return nil
	case "contains":
		b.WriteString(fmt.Sprintf(` %s ILIKE `, textExpr)).WriteArg("%" + escapeLike(toStringVal(raw)) + "%").WriteString(` `)
		return nil
	case "not_contains":
		b.WriteString(fmt.Sprintf(` (%s IS NULL OR %s NOT ILIKE `, qcol, textExpr)).WriteArg("%" + escapeLike(toStringVal(raw)) + "%").WriteString(`) `)
		return nil
	case "starts_with":
		b.WriteString(fmt.Sprintf(` %s ILIKE `, textExpr)).WriteArg(escapeLike(toStringVal(raw)) + "%").WriteString(` `)
		return nil
	case "in", "not_in":
		rawVals := extractFilterStringList(raw)
		parsed := make([]string, 0, len(rawVals))
		for _, v := range rawVals {
			if pv, ok := parseFn(v); ok {
				parsed = append(parsed, pv)
			}
		}
		if len(parsed) == 0 {
			if op == "in" {
				b.WriteString(` FALSE `)
			} else {
				b.WriteString(` TRUE `)
			}
			return nil
		}
		if op == "in" {
			b.WriteString(fmt.Sprintf(` %s = ANY(`, qcol)).WriteArg(parsed).WriteString(fmt.Sprintf(`::%s[]) `, castType))
		} else {
			b.WriteString(fmt.Sprintf(` (%s IS NULL OR NOT (%s = ANY(`, qcol, qcol)).WriteArg(parsed).WriteString(fmt.Sprintf(`::%s[]))) `, castType))
		}
		return nil
	case "eq", "=", "neq", "!=", "gt", ">", "gte", ">=", "lt", "<", "lte", "<=":
		pv, ok := parseFn(raw)
		if !ok {
			if op == "neq" || op == "!=" {
				b.WriteString(` TRUE `)
			} else {
				b.WriteString(` FALSE `)
			}
			return nil
		}
		if op == "neq" || op == "!=" {
			b.WriteString(fmt.Sprintf(` (%s IS NULL OR %s <> `, qcol, qcol)).WriteArg(pv).WriteString(fmt.Sprintf(`::%s) `, castType))
			return nil
		}
		sqlOp, err := mapComparisonOp(op)
		if err != nil {
			return err
		}
		b.WriteString(fmt.Sprintf(` %s %s `, qcol, sqlOp)).WriteArg(pv).WriteString(fmt.Sprintf(`::%s `, castType))
		return nil
	default:
		return fmt.Errorf("%w: unsupported filter operator %q", ErrInvalid, op)
	}
}

func appendPhysicalBoolFilterSQL(b *db.Builder, qcol, op string, raw any) error {
	switch op {
	case "is_empty":
		b.WriteString(fmt.Sprintf(` (%s IS NULL) `, qcol))
		return nil
	case "not_empty", "is_not_empty":
		b.WriteString(fmt.Sprintf(` (%s IS NOT NULL) `, qcol))
		return nil
	case "eq", "=":
		bv, ok := parsePhysicalBoolArg(raw)
		if !ok {
			b.WriteString(` FALSE `)
			return nil
		}
		b.WriteString(fmt.Sprintf(` %s = `, qcol)).WriteArg(bv).WriteString(` `)
		return nil
	case "neq", "!=":
		bv, ok := parsePhysicalBoolArg(raw)
		if !ok {
			b.WriteString(` TRUE `)
			return nil
		}
		b.WriteString(fmt.Sprintf(` (%s IS NULL OR %s <> `, qcol, qcol)).WriteArg(bv).WriteString(`) `)
		return nil
	case "in", "not_in":
		rawVals := extractFilterStringList(raw)
		bools := make([]bool, 0, len(rawVals))
		for _, v := range rawVals {
			if bv, ok := parsePhysicalBoolArg(v); ok {
				bools = append(bools, bv)
			}
		}
		if len(bools) == 0 {
			if op == "in" {
				b.WriteString(` FALSE `)
			} else {
				b.WriteString(` TRUE `)
			}
			return nil
		}
		if op == "in" {
			b.WriteString(fmt.Sprintf(` %s = ANY(`, qcol)).WriteArg(bools).WriteString(`::boolean[]) `)
		} else {
			b.WriteString(fmt.Sprintf(` (%s IS NULL OR NOT (%s = ANY(`, qcol, qcol)).WriteArg(bools).WriteString(`::boolean[]))) `)
		}
		return nil
	case "contains":
		b.WriteString(fmt.Sprintf(` (%s)::text ILIKE `, qcol)).WriteArg("%" + escapeLike(toStringVal(raw)) + "%").WriteString(` `)
		return nil
	case "not_contains":
		b.WriteString(fmt.Sprintf(` (%s IS NULL OR (%s)::text NOT ILIKE `, qcol, qcol)).WriteArg("%" + escapeLike(toStringVal(raw)) + "%").WriteString(`) `)
		return nil
	case "starts_with":
		b.WriteString(fmt.Sprintf(` (%s)::text ILIKE `, qcol)).WriteArg(escapeLike(toStringVal(raw)) + "%").WriteString(` `)
		return nil
	default:
		return fmt.Errorf("%w: unsupported filter operator %q", ErrInvalid, op)
	}
}

func appendPhysicalJSONBArrayFilterSQL(b *db.Builder, qcol, op string, raw any) error {
	switch op {
	case "is_empty":
		b.WriteString(fmt.Sprintf(
			` (%s IS NULL OR %s = 'null'::jsonb OR (jsonb_typeof(%s) = 'array' AND jsonb_array_length(%s) = 0) OR (jsonb_typeof(%s) <> 'array' AND COALESCE(fdbase_jsonb_text(%s), '') = '')) `,
			qcol, qcol, qcol, qcol, qcol, qcol,
		))
		return nil
	case "not_empty", "is_not_empty":
		b.WriteString(fmt.Sprintf(
			` (%s IS NOT NULL AND %s <> 'null'::jsonb AND ((jsonb_typeof(%s) = 'array' AND jsonb_array_length(%s) > 0) OR (jsonb_typeof(%s) <> 'array' AND COALESCE(fdbase_jsonb_text(%s), '') <> ''))) `,
			qcol, qcol, qcol, qcol, qcol, qcol,
		))
		return nil
	case "eq", "=":
		valStr := strings.TrimSpace(toStringVal(raw))
		b.WriteString(fmt.Sprintf(` (%s ? `, qcol)).WriteArg(valStr).WriteString(fmt.Sprintf(` OR fdbase_jsonb_text(%s) = `, qcol)).WriteArg(valStr).WriteString(`) `)
		return nil
	case "neq", "!=":
		valStr := strings.TrimSpace(toStringVal(raw))
		b.WriteString(fmt.Sprintf(` (%s IS NULL OR NOT (%s ? `, qcol, qcol)).WriteArg(valStr).WriteString(fmt.Sprintf(` OR COALESCE(fdbase_jsonb_text(%s), '') = `, qcol)).WriteArg(valStr).WriteString(`)) `)
		return nil
	case "contains":
		pat := "%" + escapeLike(strings.TrimSpace(toStringVal(raw))) + "%"
		b.WriteString(fmt.Sprintf(` ((jsonb_typeof(%s) = 'array' AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(%s) elem WHERE elem ILIKE `, qcol, qcol)).WriteArg(pat).WriteString(fmt.Sprintf(`)) OR fdbase_jsonb_text(%s) ILIKE `, qcol)).WriteArg(pat).WriteString(`) `)
		return nil
	case "not_contains":
		pat := "%" + escapeLike(strings.TrimSpace(toStringVal(raw))) + "%"
		b.WriteString(fmt.Sprintf(` (%s IS NULL OR NOT ((jsonb_typeof(%s) = 'array' AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(%s) elem WHERE elem ILIKE `, qcol, qcol, qcol)).WriteArg(pat).WriteString(fmt.Sprintf(`)) OR COALESCE(fdbase_jsonb_text(%s), '') ILIKE `, qcol)).WriteArg(pat).WriteString(`)) `)
		return nil
	case "in", "not_in":
		vals := extractFilterStringList(raw)
		if len(vals) == 0 {
			if op == "in" {
				b.WriteString(` FALSE `)
			} else {
				b.WriteString(` TRUE `)
			}
			return nil
		}
		if op == "in" {
			b.WriteString(fmt.Sprintf(` (%s ?| `, qcol)).WriteArg(vals).WriteString(fmt.Sprintf(`::text[] OR fdbase_jsonb_text(%s) = ANY(`, qcol)).WriteArg(vals).WriteString(`::text[])) `)
		} else {
			b.WriteString(fmt.Sprintf(` (%s IS NULL OR NOT (%s ?| `, qcol, qcol)).WriteArg(vals).WriteString(fmt.Sprintf(`::text[] OR COALESCE(fdbase_jsonb_text(%s), '') = ANY(`, qcol)).WriteArg(vals).WriteString(`::text[]))) `)
		}
		return nil
	default:
		return fmt.Errorf("%w: unsupported filter operator %q", ErrInvalid, op)
	}
}

var (
	reJSONBDataAmountRef = regexp.MustCompile(`\bdata\s*->\s*'([a-zA-Z_][a-zA-Z0-9_]{0,62})'\s*->>\s*'amount'`)
	reJSONBDataTextRef   = regexp.MustCompile(`\bdata\s*->>\s*'([a-zA-Z_][a-zA-Z0-9_]{0,62})'`)
)

// rewriteJSONBExtraWhereForPhysical translates legacy Tier-1 JSONB `(data->>'<key>')` and
// `(data->'<key>'->>'amount')` predicates (e.g. from Ontology callers that did not inspect
// StorageTier) into valid Tier-2 physical column / `_extra` / `computed` expressions so
// Tier-2 tables never fail with PG 42703 `column "data" does not exist`.
func rewriteJSONBExtraWhereForPhysical(rawSQL string, fieldByKey map[string]Field) string {
	if !strings.Contains(rawSQL, "data") {
		return rawSQL
	}
	sqlStr := reJSONBDataAmountRef.ReplaceAllStringFunc(rawSQL, func(m string) string {
		sub := reJSONBDataAmountRef.FindStringSubmatch(m)
		if len(sub) != 2 {
			return m
		}
		key := sub[1]
		f, ok := fieldByKey[key]
		if !ok {
			return fmt.Sprintf("_extra->'%s'->>'amount'", key)
		}
		if IsComputedFieldType(f.Type) {
			return fmt.Sprintf("computed->'%s'->>'amount'", key)
		}
		if isPhysicalDataField(f) && isSafePhysicalColName(f.PhysicalCol) {
			qcol := quotePhysicalIdent(f.PhysicalCol)
			if NormalizeFieldType(f.Type) == FieldTypeCurrency {
				return fmt.Sprintf("(%s->>'amount')", qcol)
			}
			return fmt.Sprintf("(%s)::text", qcol)
		}
		return fmt.Sprintf("_extra->'%s'->>'amount'", key)
	})
	return reJSONBDataTextRef.ReplaceAllStringFunc(sqlStr, func(m string) string {
		sub := reJSONBDataTextRef.FindStringSubmatch(m)
		if len(sub) != 2 {
			return m
		}
		key := sub[1]
		f, ok := fieldByKey[key]
		if !ok {
			return fmt.Sprintf("_extra->>'%s'", key)
		}
		if f.Type == FieldTypeAutoNumber {
			return "(auto_number)::text"
		}
		if IsComputedFieldType(f.Type) {
			return fmt.Sprintf("computed->>'%s'", key)
		}
		if isPhysicalDataField(f) && isSafePhysicalColName(f.PhysicalCol) {
			qcol := quotePhysicalIdent(f.PhysicalCol)
			switch NormalizeFieldType(f.Type) {
			case FieldTypeText, FieldTypeLongText, FieldTypeSingleSelect, FieldTypeURL, FieldTypeEmail, FieldTypeUser, FieldTypeAI:
				return qcol
			case FieldTypeCurrency:
				return fmt.Sprintf("COALESCE(fdbase_jsonb_text(%s), %s->>'amount')", qcol, qcol)
			case FieldTypeDate:
				return fmt.Sprintf("to_char(%s, 'YYYY-MM-DD')", qcol)
			case FieldTypeDateTime:
				return fmt.Sprintf("to_char(%s AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"')", qcol)
			case FieldTypeNumber, FieldTypePercent, FieldTypeCheckbox:
				return fmt.Sprintf("(%s)::text", qcol)
			default:
				return fmt.Sprintf("fdbase_jsonb_text(%s)", qcol)
			}
		}
		return fmt.Sprintf("_extra->>'%s'", key)
	})
}
