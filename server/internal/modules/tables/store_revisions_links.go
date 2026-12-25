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

	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// ListRevisions returns revisions for a table (when recordID is empty) or a specific record, ordered newest-first.
// Internal callers receive all fields; HTTP/MCP handlers MUST call ListRevisionsFiltered with canViewSensitive.
func (s *Store) ListRevisions(ctx context.Context, tableID, recordID string, limit int) ([]RecordRevision, error) {
	return s.ListRevisionsFiltered(ctx, tableID, recordID, limit, true)
}

// ListRevisionsFiltered returns revisions joined with users.display_name/username for actor_name,
// and strictly strips all sensitive=true field diffs when canViewSensitive is false.
func (s *Store) ListRevisionsFiltered(
	ctx context.Context,
	tableID, recordID string,
	limit int,
	canViewSensitive bool,
) ([]RecordRevision, error) {
	if s.pooled == nil {
		return nil, fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	schema, err := s.GetTableWithSchema(ctx, tableID)
	if err != nil {
		return nil, err
	}
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	recordID = strings.TrimSpace(recordID)
	var rows pgx.Rows
	if recordID == "" {
		rows, err = s.pooled.Query(ctx, `
			SELECT r.id, r.table_id::text, r.record_id::text, r.batch_id::text, r.run_id::text,
			       r.data_version, r.before_diff, r.after_diff, r.actor_type, r.actor_id,
			       COALESCE(NULLIF(u.display_name, ''), NULLIF(u.username, ''), '') AS actor_name,
			       r.created_at
			FROM table_record_revisions r
			LEFT JOIN users u ON u.id = (
				CASE
					WHEN r.actor_id ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
					THEN r.actor_id::uuid
					ELSE NULL
				END
			)
			WHERE r.table_id = $1::uuid
			ORDER BY r.id DESC
			LIMIT $2
		`, tableID, limit)
	} else {
		rows, err = s.pooled.Query(ctx, `
			SELECT r.id, r.table_id::text, r.record_id::text, r.batch_id::text, r.run_id::text,
			       r.data_version, r.before_diff, r.after_diff, r.actor_type, r.actor_id,
			       COALESCE(NULLIF(u.display_name, ''), NULLIF(u.username, ''), '') AS actor_name,
			       r.created_at
			FROM table_record_revisions r
			LEFT JOIN users u ON u.id = (
				CASE
					WHEN r.actor_id ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
					THEN r.actor_id::uuid
					ELSE NULL
				END
			)
			WHERE r.table_id = $1::uuid AND r.record_id = $2::uuid
			ORDER BY r.id DESC
			LIMIT $3
		`, tableID, recordID, limit)
	}
	if err != nil {
		return nil, mapPGError(err)
	}
	defer rows.Close()

	out := make([]RecordRevision, 0)
	for rows.Next() {
		var rev RecordRevision
		var batchID, runID *string
		var beforeRaw, afterRaw []byte
		if err := rows.Scan(
			&rev.ID, &rev.TableID, &rev.RecordID, &batchID, &runID,
			&rev.DataVersion, &beforeRaw, &afterRaw, &rev.ActorType, &rev.ActorID,
			&rev.ActorName, &rev.CreatedAt,
		); err != nil {
			return nil, err
		}
		if batchID != nil {
			rev.BatchID = *batchID
		}
		if runID != nil {
			rev.RunID = *runID
		}
		rev.BeforeDiff = decodeJSONMap(beforeRaw)
		rev.AfterDiff = decodeJSONMap(afterRaw)
		out = append(out, rev)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return StripSensitiveRevisions(schema.Fields, out, canViewSensitive), nil
}

// StripSensitiveRevisions strictly strips all sensitive=true keys from revision BeforeDiff/AfterDiff.
func StripSensitiveRevisions(fields []Field, revs []RecordRevision, canViewSensitive bool) []RecordRevision {
	if revs == nil {
		return []RecordRevision{}
	}
	if canViewSensitive {
		return revs
	}
	sensitiveKeys := collectSensitiveKeys(fields)
	if len(sensitiveKeys) == 0 {
		return revs
	}
	out := make([]RecordRevision, len(revs))
	for i := range revs {
		rev := revs[i]
		rev.BeforeDiff = stripMapKeys(rev.BeforeDiff, sensitiveKeys)
		rev.AfterDiff = stripMapKeys(rev.AfterDiff, sensitiveKeys)
		out[i] = rev
	}
	return out
}

// StripSensitive strictly removes all keys belonging to sensitive=true fields from each record's
// data, computed, and cell_sources maps on the server side when canViewSensitive is false.
func StripSensitive(fields []Field, records []Record, canViewSensitive bool) []Record {
	if records == nil {
		return []Record{}
	}
	if canViewSensitive {
		return records
	}
	sensitiveKeys := collectSensitiveKeys(fields)
	if len(sensitiveKeys) == 0 {
		return records
	}
	out := make([]Record, len(records))
	for i := range records {
		rec := records[i]
		rec.Data = stripMapKeys(rec.Data, sensitiveKeys)
		rec.Computed = stripMapKeys(rec.Computed, sensitiveKeys)
		rec.CellSources = stripCellSourceKeys(rec.CellSources, sensitiveKeys)
		out[i] = rec
	}
	return out
}

// StripSensitiveRecord removes sensitive=true field keys from a single record in place.
func StripSensitiveRecord(fields []Field, rec *Record, canViewSensitive bool) {
	if rec == nil || canViewSensitive {
		return
	}
	sensitiveKeys := collectSensitiveKeys(fields)
	if len(sensitiveKeys) == 0 {
		return
	}
	rec.Data = stripMapKeys(rec.Data, sensitiveKeys)
	rec.Computed = stripMapKeys(rec.Computed, sensitiveKeys)
	rec.CellSources = stripCellSourceKeys(rec.CellSources, sensitiveKeys)
}

func collectSensitiveKeys(fields []Field) map[string]struct{} {
	keys := make(map[string]struct{})
	for _, f := range fields {
		if f.Sensitive {
			keys[f.FieldKey] = struct{}{}
			if f.Name != "" {
				keys[f.Name] = struct{}{}
			}
		}
	}
	return keys
}

func stripMapKeys(src map[string]any, forbidden map[string]struct{}) map[string]any {
	dst := make(map[string]any, len(src))
	for k, v := range src {
		if _, blocked := forbidden[k]; blocked {
			continue
		}
		dst[k] = v
	}
	return dst
}

func stripCellSourceKeys(src map[string]CellSource, forbidden map[string]struct{}) map[string]CellSource {
	dst := make(map[string]CellSource, len(src))
	for k, v := range src {
		if _, blocked := forbidden[k]; blocked {
			continue
		}
		dst[k] = v
	}
	return dst
}

func syncRecordLinksTx(ctx context.Context, tx pgx.Tx, schema TableWithSchema, fromRecordID string, data map[string]any) error {
	for _, f := range schema.Fields {
		if f.Type != FieldTypeLink {
			continue
		}
		targetTableID, _ := f.Options["target_table_id"].(string)
		targetTableID = strings.TrimSpace(targetTableID)
		if _, err := uuid.Parse(targetTableID); err != nil {
			continue
		}
		rawVal, exists := data[f.FieldKey]
		if !exists {
			continue
		}

		// Verify target table exists in the same space to prevent cross-space IDOR links.
		var targetSpaceID, targetTier string
		if err := tx.QueryRow(ctx, `SELECT space_id::text, storage_tier FROM tables WHERE id = $1::uuid`, targetTableID).Scan(&targetSpaceID, &targetTier); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				continue
			}
			return mapPGError(err)
		}
		if targetSpaceID != schema.Table.SpaceID {
			return fmt.Errorf("%w: linked target table %s does not belong to space %s", ErrForbidden, targetTableID, schema.Table.SpaceID)
		}

		if _, err := tx.Exec(ctx, `
			DELETE FROM table_record_links WHERE field_id = $1::uuid AND from_record_id = $2::uuid
		`, f.ID, fromRecordID); err != nil {
			return mapPGError(err)
		}

		targetIDs := extractStringSlice(rawVal)
		validUUIDs := make([]string, 0, len(targetIDs))
		for _, toID := range targetIDs {
			if _, err := uuid.Parse(toID); err == nil {
				validUUIDs = append(validUUIDs, toID)
			}
		}
		if len(validUUIDs) == 0 {
			continue
		}

		// Verify every target record actually belongs to targetTableID and is active (supports Tier-1 & Tier-2).
		var checkRows pgx.Rows
		var err error
		if targetTier == StorageTierPhysical {
			physName, pErr := PhysicalTableName(targetTableID)
			if pErr != nil {
				return pErr
			}
			checkRows, err = tx.Query(ctx, fmt.Sprintf(
				`SELECT id::text FROM %s WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL`, physName,
			), validUUIDs)
		} else {
			checkRows, err = tx.Query(ctx, `
				SELECT id::text
				FROM table_records
				WHERE table_id = $1::uuid AND id = ANY($2::uuid[]) AND deleted_at IS NULL
			`, targetTableID, validUUIDs)
		}
		if err != nil {
			return mapPGError(err)
		}
		allowedTargets := make(map[string]struct{}, len(validUUIDs))
		for checkRows.Next() {
			var tid string
			if checkRows.Scan(&tid) == nil {
				allowedTargets[tid] = struct{}{}
			}
		}
		checkRows.Close()

		toIDs := make([]string, 0, len(validUUIDs))
		positions := make([]int32, 0, len(validUUIDs))
		seenTarget := make(map[string]struct{}, len(validUUIDs))
		for _, toID := range validUUIDs {
			if _, ok := allowedTargets[toID]; !ok {
				continue
			}
			if _, dup := seenTarget[toID]; dup {
				continue
			}
			seenTarget[toID] = struct{}{}
			toIDs = append(toIDs, toID)
			positions = append(positions, int32(len(positions)))
		}
		if len(toIDs) > 0 {
			if _, err := tx.Exec(ctx, `
				INSERT INTO table_record_links (field_id, from_record_id, to_record_id, from_table_id, to_table_id, position)
				SELECT $1::uuid, $2::uuid, u.to_id, $3::uuid, $4::uuid, u.pos
				FROM UNNEST($5::uuid[], $6::int[]) AS u(to_id, pos)
				ON CONFLICT (field_id, from_record_id, to_record_id) DO UPDATE SET position = EXCLUDED.position
			`, f.ID, fromRecordID, schema.Table.ID, targetTableID, toIDs, positions); err != nil {
				return mapPGError(err)
			}
		}
	}
	return nil
}

func extractStringSlice(v any) []string {
	switch x := v.(type) {
	case string:
		if strings.TrimSpace(x) == "" {
			return nil
		}
		return []string{strings.TrimSpace(x)}
	case []string:
		return x
	case []any:
		out := make([]string, 0, len(x))
		for _, elem := range x {
			if s, ok := elem.(string); ok && strings.TrimSpace(s) != "" {
				out = append(out, strings.TrimSpace(s))
			}
		}
		return out
	default:
		return nil
	}
}

func (s *Store) publishRecordEvent(ctx context.Context, tbl Table, rec Record) {
	if s.bus == nil {
		return
	}
	spaceSlug := s.resolveSpaceSlug(ctx, tbl.SpaceID, "")
	subjectSpace := spaceSlug
	if subjectSpace == "" {
		subjectSpace = tbl.SpaceID
	}
	subjectTable := strings.TrimSpace(tbl.Slug)
	if subjectTable == "" {
		subjectTable = tbl.ID
	}
	op := "update"
	if rec.DataVersion <= 1 {
		op = "create"
	}
	title := ""
	if rec.Data != nil {
		for _, k := range []string{"title", "name"} {
			if v, ok := rec.Data[k].(string); ok && strings.TrimSpace(v) != "" {
				title = strings.TrimSpace(v)
				break
			}
		}
	}
	payload, _ := json.Marshal(extsdk.BaseRecordUpsertedPayload{
		TableID:     tbl.ID,
		TableSlug:   tbl.Slug,
		SpaceID:     tbl.SpaceID,
		SpaceSlug:   spaceSlug,
		RecordID:    rec.ID,
		Title:       title,
		Op:          op,
		Fields:      rec.Data,
		Data:        rec.Data,
		AutoNumber:  rec.AutoNumber,
		DataVersion: rec.DataVersion,
	})
	_ = s.bus.Publish(ctx, drivers.Event{
		SpecVersion: drivers.CloudEventsSpecVersion,
		ID:          uuid.NewString(),
		Source:      "fdbase://core/tables",
		Type:        extsdk.EventBaseRecordUpserted,
		OrgID:       tbl.OrgID,
		SpaceID:     tbl.SpaceID,
		SubjectURI:  fmt.Sprintf("fdb://%s/tables/record/%s/%s", subjectSpace, subjectTable, rec.ID),
		Time:        time.Now().UTC(),
		Data:        payload,
	})
}
