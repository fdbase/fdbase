package tables

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"strconv"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/fdbase/fdbase/server/internal/platform/db"
)

// RecordStorageDriver abstracts record CRUD, querying, and batch computed updates across
// Tier-1 (slim JSONB + sparse table_cell_provenance) and Tier-2 (mod_tables_data physical tables).
type RecordStorageDriver interface {
	Tier() string
	GetRecord(ctx context.Context, schema TableWithSchema, recordID string) (Record, error)
	QueryRecords(ctx context.Context, schema TableWithSchema, in QueryRecordsInput) (QueryRecordsResult, error)
	AggregateRows(ctx context.Context, schema TableWithSchema, in AggregateRowsInput) (AggregateRowsResult, error)
	QueryRecordsByKeys(ctx context.Context, schema TableWithSchema, in QueryRecordsByKeysInput) ([]Record, error)
	UpsertRecordTx(ctx context.Context, tx pgx.Tx, schema TableWithSchema, actor Actor, in UpsertRecordInput) (Record, error)
	SoftDeleteRecordTx(ctx context.Context, tx pgx.Tx, schema TableWithSchema, recordID string, actor Actor) (Record, error)
	LoadRecordForUpdateTx(ctx context.Context, tx pgx.Tx, schema TableWithSchema, recordID string, includeDeleted bool) (Record, error)
	RestoreRecordTx(ctx context.Context, tx pgx.Tx, schema TableWithSchema, recordID string, data map[string]any, nextVer int, actor Actor) error
	BatchUpdateComputedTx(ctx context.Context, tx pgx.Tx, schema TableWithSchema, ids []string, computedJSONs []string) (int, error)
}

func (s *Store) driverFor(tbl Table) RecordStorageDriver {
	if tbl.StorageTier == StorageTierPhysical {
		return &physicalStorageDriver{store: s}
	}
	return &jsonbStorageDriver{store: s}
}

// --- Sparse cell provenance sidecar helpers (table_cell_provenance) ---

func upsertCellProvenanceTx(
	ctx context.Context,
	tx pgx.Tx,
	tableID, recordID, runID string,
	sources map[string]CellSource,
) error {
	if len(sources) == 0 {
		return nil
	}
	runUUID := validUUIDOrEmpty(runID)
	for fieldKey, src := range sources {
		fk := strings.TrimSpace(fieldKey)
		if fk == "" {
			continue
		}
		norm := NormalizeCellSource(src)
		raw, err := json.Marshal(norm)
		if err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `
			INSERT INTO table_cell_provenance (table_id, record_id, field_key, source_json, confidence, run_id, updated_at)
			VALUES ($1::uuid, $2::uuid, $3, $4::jsonb, $5, NULLIF($6, '')::uuid, now())
			ON CONFLICT (table_id, record_id, field_key) DO UPDATE SET
				source_json = EXCLUDED.source_json,
				confidence = EXCLUDED.confidence,
				run_id = COALESCE(EXCLUDED.run_id, table_cell_provenance.run_id),
				updated_at = now()
		`, tableID, recordID, fk, raw, norm.Confidence, runUUID); err != nil {
			return mapPGError(err)
		}
	}
	return nil
}

func hydrateCellProvenance(ctx context.Context, q querier, tableID string, records []Record) error {
	if len(records) == 0 {
		return nil
	}
	ids := make([]string, len(records))
	idxByID := make(map[string]int, len(records))
	for i := range records {
		ids[i] = records[i].ID
		idxByID[records[i].ID] = i
		if records[i].CellSources == nil {
			records[i].CellSources = make(map[string]CellSource)
		}
	}
	rows, err := q.Query(ctx, `
		SELECT record_id::text, field_key, source_json
		FROM table_cell_provenance
		WHERE table_id = $1::uuid AND record_id = ANY($2::uuid[])
	`, tableID, ids)
	if err != nil {
		return mapPGError(err)
	}
	defer rows.Close()

	for rows.Next() {
		var rid, fk string
		var raw []byte
		if err := rows.Scan(&rid, &fk, &raw); err != nil {
			return err
		}
		idx, ok := idxByID[rid]
		if !ok {
			continue
		}
		var cs CellSource
		if err := json.Unmarshal(raw, &cs); err != nil {
			continue
		}
		records[idx].CellSources[fk] = NormalizeCellSource(cs)
	}
	return rows.Err()
}

// --- Universal Keyset Cursor (supports legacy numeric auto_number and arbitrary sort columns) ---

const keysetCursorPrefix = "ks:"

type keysetSortKey struct {
	Field  string `json:"f"`
	Desc   bool   `json:"d"`
	Kind   string `json:"k"` // numeric | date | text | auto_number | timestamp | id
	Val    any    `json:"v,omitempty"`
	IsNull bool   `json:"n,omitempty"`
}

type keysetCursorPayload struct {
	Keys    []keysetSortKey `json:"keys"`
	LastID  string          `json:"id"`
	AutoNum int64           `json:"an,omitempty"`
}

func encodeKeysetCursor(p keysetCursorPayload) string {
	raw, err := json.Marshal(p)
	if err != nil {
		return ""
	}
	return keysetCursorPrefix + base64.RawURLEncoding.EncodeToString(raw)
}

func decodeKeysetCursor(cur string) (*keysetCursorPayload, bool, error) {
	trimmed := strings.TrimSpace(cur)
	if !strings.HasPrefix(trimmed, keysetCursorPrefix) {
		return nil, false, nil
	}
	raw, err := base64.RawURLEncoding.DecodeString(strings.TrimPrefix(trimmed, keysetCursorPrefix))
	if err != nil {
		return nil, true, fmt.Errorf("%w: invalid keyset cursor encoding", ErrInvalid)
	}
	var p keysetCursorPayload
	if err := json.Unmarshal(raw, &p); err != nil {
		return nil, true, fmt.Errorf("%w: invalid keyset cursor payload", ErrInvalid)
	}
	if _, err := uuid.Parse(strings.TrimSpace(p.LastID)); err != nil {
		return nil, true, fmt.Errorf("%w: invalid keyset cursor id", ErrInvalid)
	}
	if len(p.Keys) == 0 {
		return nil, true, fmt.Errorf("%w: empty keyset cursor keys", ErrInvalid)
	}
	return &p, true, nil
}

func buildKeysetSortKey(srt QuerySort, fieldByKey map[string]Field, rec Record) (keysetSortKey, bool) {
	key := strings.TrimSpace(srt.Field)
	sk := keysetSortKey{
		Field: key,
		Desc:  srt.Desc,
	}
	switch key {
	case "auto_number":
		sk.Kind = "auto_number"
		sk.Val = rec.AutoNumber
		return sk, true
	case "created_at":
		sk.Kind = "timestamp"
		sk.Val = rec.CreatedAt.UTC().Format("2006-01-02T15:04:05.999999Z07:00")
		return sk, true
	case "updated_at":
		sk.Kind = "timestamp"
		sk.Val = rec.UpdatedAt.UTC().Format("2006-01-02T15:04:05.999999Z07:00")
		return sk, true
	default:
		f, ok := fieldByKey[key]
		if !ok {
			return keysetSortKey{}, false
		}
		compiled := CompileFieldSQLExpr(f)
		sk.Kind = string(compiled.Kind)
		var raw any
		if f.Type == FieldTypeAutoNumber {
			raw = rec.AutoNumber
		} else if IsComputedFieldType(f.Type) {
			raw = rec.Computed[f.FieldKey]
		} else {
			raw = rec.Data[f.FieldKey]
		}
		if raw == nil {
			sk.IsNull = true
			return sk, true
		}
		switch compiled.Kind {
		case FieldSQLExprNumeric:
			if num, ok := extractNumericForCursor(raw); ok {
				sk.Val = num
			} else {
				sk.IsNull = true
			}
		case FieldSQLExprDate:
			s := normalizeDateFilterValue(toStringVal(raw))
			if s == "" {
				sk.IsNull = true
			} else {
				sk.Val = s
			}
		default:
			sk.Val = toStringVal(raw)
		}
		return sk, true
	}
}

func buildKeysetCursorFromRecord(sorts []QuerySort, fieldByKey map[string]Field, rec Record) string {
	if len(sorts) == 0 || (len(sorts) == 1 && strings.TrimSpace(sorts[0].Field) == "auto_number" && sorts[0].Desc) {
		// Backward-compatible numeric cursor for default auto_number DESC sort.
		return strconv.FormatInt(rec.AutoNumber, 10)
	}
	keys := make([]keysetSortKey, 0, len(sorts)+2)
	hasAutoNumber := false
	for _, srt := range sorts {
		if strings.TrimSpace(srt.Field) == "auto_number" {
			hasAutoNumber = true
		}
		sk, ok := buildKeysetSortKey(srt, fieldByKey, rec)
		if !ok {
			return strconv.FormatInt(rec.AutoNumber, 10)
		}
		keys = append(keys, sk)
	}
	if !hasAutoNumber {
		keys = append(keys, keysetSortKey{
			Field: "auto_number",
			Desc:  true,
			Kind:  "auto_number",
			Val:   rec.AutoNumber,
		})
	}
	keys = append(keys, keysetSortKey{
		Field: "id",
		Desc:  false,
		Kind:  "id",
		Val:   rec.ID,
	})
	return encodeKeysetCursor(keysetCursorPayload{
		Keys:    keys,
		LastID:  rec.ID,
		AutoNum: rec.AutoNumber,
	})
}

func extractNumericForCursor(raw any) (float64, bool) {
	if n, ok := toFloat64(raw); ok {
		return n, true
	}
	if m, ok := raw.(map[string]any); ok {
		if amt, exists := m["amount"]; exists {
			return toFloat64(amt)
		}
	}
	return 0, false
}

type resolvedKeysetColumn struct {
	expr       string
	castSuffix string
	nullable   bool
	argVal     any
	isNull     bool
	desc       bool
}

func normalizeKeysetArgVal(sk keysetSortKey) any {
	switch sk.Kind {
	case "auto_number":
		if n, ok := toFloat64(sk.Val); ok {
			return int64(n)
		}
	case string(FieldSQLExprNumeric):
		if n, ok := toFloat64(sk.Val); ok {
			return n
		}
	}
	return sk.Val
}

// appendKeysetTuplePredicateSQL builds an exact lexicographic keyset predicate over the full
// ORDER BY key list (including NULLS LAST semantics, auto_number DESC, and id ASC tie-breakers):
//
//	OR_{i=0..m-1} ( (AND_{j=0..i-1} eq(col_j, val_j)) AND after(col_i, val_i) )
func appendKeysetTuplePredicateSQL(
	b *db.Builder,
	p *keysetCursorPayload,
	resolve func(sk keysetSortKey) (expr string, castSuffix string, nullable bool, err error),
) error {
	cols := make([]resolvedKeysetColumn, 0, len(p.Keys))
	for _, sk := range p.Keys {
		expr, castSuffix, nullable, err := resolve(sk)
		if err != nil {
			return err
		}
		cols = append(cols, resolvedKeysetColumn{
			expr:       expr,
			castSuffix: castSuffix,
			nullable:   nullable,
			argVal:     normalizeKeysetArgVal(sk),
			isNull:     sk.IsNull,
			desc:       sk.Desc,
		})
	}

	b.WriteString(` AND (`)
	wroteBranch := false
	for i, cur := range cols {
		// Under NULLS LAST, nothing strictly follows NULL in the same column; ties fall through to later keys.
		if cur.isNull {
			continue
		}
		if wroteBranch {
			b.WriteString(` OR `)
		}
		wroteBranch = true
		b.WriteString(`(`)
		for j := 0; j < i; j++ {
			prev := cols[j]
			if prev.isNull {
				b.WriteString(fmt.Sprintf(`%s IS NULL AND `, prev.expr))
			} else {
				b.WriteString(fmt.Sprintf(`%s = `, prev.expr))
				b.WriteArg(prev.argVal)
				b.WriteString(prev.castSuffix)
				b.WriteString(` AND `)
			}
		}
		cmp := ">"
		if cur.desc {
			cmp = "<"
		}
		if cur.nullable {
			b.WriteString(fmt.Sprintf(`(%s %s `, cur.expr, cmp))
			b.WriteArg(cur.argVal)
			b.WriteString(cur.castSuffix)
			b.WriteString(fmt.Sprintf(` OR %s IS NULL)`, cur.expr))
		} else {
			b.WriteString(fmt.Sprintf(`%s %s `, cur.expr, cmp))
			b.WriteArg(cur.argVal)
			b.WriteString(cur.castSuffix)
		}
		b.WriteString(`)`)
	}
	if !wroteBranch {
		b.WriteString(`FALSE`)
	}
	b.WriteString(`) `)
	return nil
}

// --- Tier-1 JSONB Storage Driver ---

type jsonbStorageDriver struct {
	store *Store
}

func (d *jsonbStorageDriver) Tier() string { return StorageTierJSONB }

func (d *jsonbStorageDriver) GetRecord(ctx context.Context, schema TableWithSchema, recordID string) (Record, error) {
	rec, err := scanRecord(d.store.pooled.QueryRow(ctx, `
		SELECT id::text, table_id::text, space_id::text, auto_number, data, computed,
		       cell_sources, recalc_status, data_version, locked,
		       created_by::text, updated_by::text, updated_by_type,
		       created_at, updated_at, deleted_at
		FROM table_records
		WHERE id = $1::uuid AND table_id = $2::uuid AND deleted_at IS NULL
	`, recordID, schema.Table.ID))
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

func (d *jsonbStorageDriver) LoadRecordForUpdateTx(
	ctx context.Context,
	tx pgx.Tx,
	schema TableWithSchema,
	recordID string,
	includeDeleted bool,
) (Record, error) {
	delClause := " AND deleted_at IS NULL"
	if includeDeleted {
		delClause = ""
	}
	rec, err := scanRecord(tx.QueryRow(ctx, `
		SELECT id::text, table_id::text, space_id::text, auto_number, data, computed,
		       cell_sources, recalc_status, data_version, locked,
		       created_by::text, updated_by::text, updated_by_type,
		       created_at, updated_at, deleted_at
		FROM table_records
		WHERE id = $1::uuid AND table_id = $2::uuid`+delClause+`
		FOR UPDATE
	`, recordID, schema.Table.ID))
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

func (d *jsonbStorageDriver) UpsertRecordTx(
	ctx context.Context,
	tx pgx.Tx,
	schema TableWithSchema,
	actor Actor,
	in UpsertRecordInput,
) (Record, error) {
	recActorType := normalizeRecordActorType(actor.Type)
	revActorType := normalizeRevisionActorType(actor.Type)
	actorUUID := validUUIDOrEmpty(actor.ID)
	runUUID := validUUIDOrEmpty(actor.RunID)
	batchUUID := validUUIDOrEmpty(in.BatchID)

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

		sources := make(map[string]CellSource, len(in.CellSources))
		for k, v := range in.CellSources {
			sources[k] = NormalizeCellSource(v)
		}
		dataJSON, err := json.Marshal(data)
		if err != nil {
			return Record{}, err
		}
		locked := false
		if in.Locked != nil {
			locked = *in.Locked
		}

		// Keep main-row cell_sources slim ('{}'); store provenance in sparse table_cell_provenance sidecar.
		rec, err := scanRecord(tx.QueryRow(ctx, `
			INSERT INTO table_records (
				table_id, space_id, auto_number, data, computed, cell_sources,
				recalc_status, data_version, locked, created_by, updated_by, updated_by_type
			)
			VALUES (
				$1::uuid, $2::uuid, $3, $4::jsonb, '{}'::jsonb, '{}'::jsonb,
				$5, 1, $6, NULLIF($7, '')::uuid, NULLIF($7, '')::uuid, $8
			)
			RETURNING id::text, table_id::text, space_id::text, auto_number, data, computed,
			          cell_sources, recalc_status, data_version, locked,
			          created_by::text, updated_by::text, updated_by_type,
			          created_at, updated_at, deleted_at
		`, schema.Table.ID, schema.Table.SpaceID, autoNum, dataJSON, RecalcStatusIdle, locked, actorUUID, recActorType))
		if err != nil {
			return Record{}, mapPGError(err)
		}
		if len(sources) > 0 {
			if err := upsertCellProvenanceTx(ctx, tx, schema.Table.ID, rec.ID, runUUID, sources); err != nil {
				return Record{}, err
			}
			rec.CellSources = sources
		}

		if err := syncRecordLinksTx(ctx, tx, schema, rec.ID, data); err != nil {
			return Record{}, err
		}

		if _, err := tx.Exec(ctx, `
			INSERT INTO table_record_revisions (
				table_id, record_id, batch_id, run_id, data_version,
				before_diff, after_diff, actor_type, actor_id
			)
			VALUES (
				$1::uuid, $2::uuid, NULLIF($3, '')::uuid, NULLIF($4, '')::uuid, $5,
				'{}'::jsonb, $6::jsonb, $7, $8
			)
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

	mergedSources := cloneCellSources(existing.CellSources)
	newSources := make(map[string]CellSource, len(in.CellSources))
	for k, v := range in.CellSources {
		norm := NormalizeCellSource(v)
		mergedSources[k] = norm
		newSources[k] = norm
	}

	newVersion := existing.DataVersion
	if dataChanged {
		newVersion++
	}
	newLocked := existing.Locked
	if in.Locked != nil {
		newLocked = *in.Locked
	}

	dataJSON, err := json.Marshal(merged)
	if err != nil {
		return Record{}, err
	}

	rec, err := scanRecord(tx.QueryRow(ctx, `
		UPDATE table_records
		SET data = $1::jsonb, cell_sources = '{}'::jsonb, data_version = $2,
		    locked = $3, updated_by = NULLIF($4, '')::uuid, updated_by_type = $5,
		    updated_at = now()
		WHERE id = $6::uuid AND table_id = $7::uuid
		RETURNING id::text, table_id::text, space_id::text, auto_number, data, computed,
		          cell_sources, recalc_status, data_version, locked,
		          created_by::text, updated_by::text, updated_by_type,
		          created_at, updated_at, deleted_at
	`, dataJSON, newVersion, newLocked, actorUUID, recActorType, existing.ID, schema.Table.ID))
	if err != nil {
		return Record{}, mapPGError(err)
	}

	if len(mergedSources) > 0 {
		if len(newSources) > 0 {
			if err := upsertCellProvenanceTx(ctx, tx, schema.Table.ID, rec.ID, runUUID, newSources); err != nil {
				return Record{}, err
			}
		} else if len(existing.CellSources) > 0 {
			// Ensure legacy inline sources are preserved in the sidecar when cleared from main row.
			if err := upsertCellProvenanceTx(ctx, tx, schema.Table.ID, rec.ID, runUUID, existing.CellSources); err != nil {
				return Record{}, err
			}
		}
		rec.CellSources = mergedSources
	}

	if dataChanged {
		if err := syncRecordLinksTx(ctx, tx, schema, rec.ID, merged); err != nil {
			return Record{}, err
		}
		beforeJSON, err := json.Marshal(beforeDiff)
		if err != nil {
			return Record{}, err
		}
		afterJSON, err := json.Marshal(afterDiff)
		if err != nil {
			return Record{}, err
		}
		if _, err := tx.Exec(ctx, `
			INSERT INTO table_record_revisions (
				table_id, record_id, batch_id, run_id, data_version,
				before_diff, after_diff, actor_type, actor_id
			)
			VALUES (
				$1::uuid, $2::uuid, NULLIF($3, '')::uuid, NULLIF($4, '')::uuid, $5,
				$6::jsonb, $7::jsonb, $8, $9
			)
		`, schema.Table.ID, rec.ID, batchUUID, runUUID, rec.DataVersion, beforeJSON, afterJSON, revActorType, actor.ID); err != nil {
			return Record{}, mapPGError(err)
		}
	}

	return rec, nil
}

func (d *jsonbStorageDriver) SoftDeleteRecordTx(
	ctx context.Context,
	tx pgx.Tx,
	schema TableWithSchema,
	recordID string,
	actor Actor,
) (Record, error) {
	existing, err := d.LoadRecordForUpdateTx(ctx, tx, schema, recordID, false)
	if err != nil {
		return Record{}, err
	}
	if existing.Locked {
		return Record{}, fmt.Errorf("%w: record %s", ErrRecordLocked, recordID)
	}

	nextVer := existing.DataVersion + 1
	if _, err := tx.Exec(ctx, `
		UPDATE table_records
		SET deleted_at = now(), data_version = $1, updated_by = NULLIF($2, '')::uuid,
		    updated_by_type = $3, updated_at = now()
		WHERE id = $4::uuid AND table_id = $5::uuid
	`, nextVer, validUUIDOrEmpty(actor.ID), normalizeRecordActorType(actor.Type), recordID, schema.Table.ID); err != nil {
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

func (d *jsonbStorageDriver) RestoreRecordTx(
	ctx context.Context,
	tx pgx.Tx,
	schema TableWithSchema,
	recordID string,
	data map[string]any,
	nextVer int,
	actor Actor,
) error {
	restoredJSON, err := json.Marshal(data)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `
		UPDATE table_records
		SET data = $1::jsonb, deleted_at = NULL, data_version = $2,
		    updated_by = NULLIF($3, '')::uuid, updated_by_type = $4, updated_at = now()
		WHERE id = $5::uuid AND table_id = $6::uuid
	`, restoredJSON, nextVer, validUUIDOrEmpty(actor.ID), normalizeRecordActorType(actor.Type), recordID, schema.Table.ID)
	return mapPGError(err)
}

func (d *jsonbStorageDriver) BatchUpdateComputedTx(
	ctx context.Context,
	tx pgx.Tx,
	schema TableWithSchema,
	ids []string,
	computedJSONs []string,
) (int, error) {
	tag, err := tx.Exec(ctx, `
		UPDATE table_records AS tr
		SET computed = v.computed,
		    recalc_status = $1,
		    updated_at = now()
		FROM unnest($2::uuid[], $3::jsonb[]) AS v(id, computed)
		WHERE tr.id = v.id
		  AND tr.table_id = $4::uuid
	`, RecalcStatusIdle, ids, computedJSONs, schema.Table.ID)
	if err != nil {
		return 0, mapPGError(err)
	}
	return int(tag.RowsAffected()), nil
}

func (d *jsonbStorageDriver) QueryRecords(ctx context.Context, schema TableWithSchema, in QueryRecordsInput) (QueryRecordsResult, error) {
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
		clause, err := buildSortClause(srt, fieldByKey, in.CanViewSensitive)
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

	// Parse universal keyset cursor if present; leave legacy numeric cursor to buildRecordWhereSQLMode.
	ksCursor, isKeyset, err := decodeKeysetCursor(in.Cursor)
	if err != nil {
		return QueryRecordsResult{}, err
	}
	queryIn := in
	if isKeyset {
		queryIn.Cursor = ""
	}

	// Since idx_tr_search_tsv_gin is dropped in 0003, use per-column ILIKE directly (no full-table tsvector scan).
	whereB, err := buildRecordWhereSQLMode(schema.Table.ID, schema.Fields, queryIn, false)
	if err != nil {
		return QueryRecordsResult{}, err
	}
	if isKeyset && ksCursor != nil {
		if err := appendJSONBKeysetCursor(whereB, ksCursor, fieldByKey, in.CanViewSensitive); err != nil {
			return QueryRecordsResult{}, err
		}
	}
	whereSQL, whereArgs := whereB.Build()

	fetchLimit := limit + 1
	dataArgs := make([]any, len(whereArgs)+2)
	copy(dataArgs, whereArgs)
	dataArgs[len(whereArgs)] = fetchLimit
	dataArgs[len(whereArgs)+1] = offset

	querySQL := fmt.Sprintf(`
		SELECT id::text, table_id::text, space_id::text, auto_number, data, computed,
		       cell_sources, recalc_status, data_version, locked,
		       created_by::text, updated_by::text, updated_by_type,
		       created_at, updated_at, deleted_at
		FROM table_records
		%s
		ORDER BY %s
		LIMIT $%d OFFSET $%d
	`, whereSQL, orderSQL, len(whereArgs)+1, len(whereArgs)+2)

	var (
		items   []Record
		hasMore bool
		total   int64
	)
	if err := d.store.WithRLSTx(ctx, schema.Table.SpaceID, func(tx pgx.Tx) error {
		rows, qErr := tx.Query(ctx, querySQL, dataArgs...)
		if qErr != nil {
			return mapPGError(qErr)
		}
		items = make([]Record, 0, limit)
		for rows.Next() {
			rec, sErr := scanRecord(rows)
			if sErr != nil {
				rows.Close()
				return sErr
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
			countWhereB, cErr := buildRecordWhereSQLMode(schema.Table.ID, schema.Fields, queryIn, false)
			if cErr != nil {
				return cErr
			}
			countWhereSQL, countWhereArgs := countWhereB.Build()
			if cErr := tx.QueryRow(ctx, `SELECT COUNT(*) FROM table_records `+countWhereSQL, countWhereArgs...).Scan(&total); cErr != nil {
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

func appendJSONBKeysetCursor(b *db.Builder, p *keysetCursorPayload, fieldByKey map[string]Field, canViewSensitive bool) error {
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
		compiled := CompileFieldSQLExpr(f)
		cast := ""
		if compiled.Kind == FieldSQLExprNumeric {
			cast = "::double precision"
		} else if compiled.Kind == FieldSQLExprDate {
			cast = ` COLLATE "C"`
		}
		return compiled.QueryExpr(), cast, true, nil
	})
}
