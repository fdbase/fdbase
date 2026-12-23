package tables

import (
	"context"
	"encoding/json"
	"strings"
	"time"
	"unicode"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// TableRecordHit represents a federated search match against table_records.
type TableRecordHit struct {
	RecordID   string
	TableID    string
	SpaceID    string
	TableName  string
	TableSlug  string
	AutoNumber int64
	Data       map[string]any
	UpdatedAt  time.Time
}

// BuildTableRecordFTSPrefixQuery builds a safe PostgreSQL 'simple' prefix tsquery
// (e.g., "sku:* & 001:*") for GIN-indexed table_records JSONB value search.
// Returns "" when the query has no indexable tokens.
func BuildTableRecordFTSPrefixQuery(raw string) string {
	var tokens []string
	var cur strings.Builder
	flush := func() {
		if cur.Len() == 0 {
			return
		}
		tok := cur.String()
		cur.Reset()
		if len(tok) > 64 {
			tok = tok[:64]
		}
		tokens = append(tokens, tok+":*")
	}
	for _, r := range strings.ToLower(strings.TrimSpace(raw)) {
		if unicode.IsLetter(r) || unicode.IsDigit(r) {
			cur.WriteRune(r)
		} else {
			flush()
		}
		if len(tokens) >= 8 {
			break
		}
	}
	flush()
	return strings.Join(tokens, " & ")
}

// SearchRecords executes permission-scoped GIN FTS + bounded recent-window substring search
// across table_records owned by modules/tables, stripping sensitive columns when canSensitive is false.
func (s *Store) SearchRecords(
	ctx context.Context,
	allowedSpaceIDs []string,
	query string,
	limit int,
	canSensitive bool,
) ([]TableRecordHit, error) {
	if s == nil || s.pooled == nil {
		return nil, nil
	}
	return searchTableRecordsPG(ctx, s.pooled, allowedSpaceIDs, query, limit, canSensitive)
}

func searchTableRecordsPG(
	ctx context.Context,
	pool *pgxpool.Pool,
	allowedSpaceIDs []string,
	query string,
	limit int,
	canSensitive bool,
) ([]TableRecordHit, error) {
	trimmed := strings.TrimSpace(query)
	if pool == nil || len(allowedSpaceIDs) == 0 || trimmed == "" {
		return nil, nil
	}
	if limit <= 0 {
		limit = 12
	}

	type rawHit struct {
		recID     string
		tableID   string
		spaceID   string
		tableName string
		tableSlug string
		autoNum   int64
		dataRaw   []byte
		updatedAt time.Time
	}
	raws := make([]rawHit, 0, limit)
	seenRec := make(map[string]struct{}, limit)
	tableIDSet := make(map[string]struct{})

	appendRows := func(rows pgx.Rows) {
		defer rows.Close()
		for rows.Next() {
			var h rawHit
			if scanErr := rows.Scan(&h.recID, &h.tableID, &h.spaceID, &h.tableName, &h.tableSlug, &h.autoNum, &h.dataRaw, &h.updatedAt); scanErr != nil {
				continue
			}
			if _, dup := seenRec[h.recID]; dup {
				continue
			}
			seenRec[h.recID] = struct{}{}
			raws = append(raws, h)
			tableIDSet[h.tableID] = struct{}{}
		}
	}

	// Phase 1: Fast GIN FTS lookup over JSONB string/numeric/boolean values (hits idx_tr_search_tsv_gin).
	if tsQuery := BuildTableRecordFTSPrefixQuery(trimmed); tsQuery != "" {
		rows, err := pool.Query(ctx, `
			SELECT r.id::text, r.table_id::text, r.space_id::text, t.name, t.slug, r.auto_number, r.data, r.updated_at
			FROM table_records r
			JOIN tables t ON t.id = r.table_id
			WHERE r.space_id = ANY($1::uuid[])
			  AND r.deleted_at IS NULL
			  AND (
			      jsonb_to_tsvector('simple', r.data, '["string", "numeric", "boolean"]') ||
			      jsonb_to_tsvector('simple', r.computed, '["string", "numeric", "boolean"]')
			  ) @@ to_tsquery('simple', $2)
			ORDER BY r.updated_at DESC
			LIMIT $3
		`, allowedSpaceIDs, tsQuery, limit)
		if err == nil {
			appendRows(rows)
		}
	}

	// Phase 2: Bounded recent-window substring fallback (hits idx_tr_space_updated_active) for CJK
	// mid-word or suffix substrings that prefix FTS cannot match, without full-table LZ4 scans.
	if remaining := limit - len(raws); remaining > 0 {
		recentWindow := limit * 40
		if recentWindow < 500 {
			recentWindow = 500
		}
		if recentWindow > 4000 {
			recentWindow = 4000
		}
		likePattern := "%" + trimmed + "%"
		rows, err := pool.Query(ctx, `
			WITH recent AS (
				SELECT id, table_id, space_id, auto_number, data, computed, updated_at
				FROM table_records
				WHERE space_id = ANY($1::uuid[])
				  AND deleted_at IS NULL
				ORDER BY updated_at DESC
				LIMIT $4
			)
			SELECT r.id::text, r.table_id::text, r.space_id::text, t.name, t.slug, r.auto_number, r.data, r.updated_at
			FROM recent r
			JOIN tables t ON t.id = r.table_id
			WHERE (r.data::text ILIKE $2 OR r.computed::text ILIKE $2)
			ORDER BY r.updated_at DESC
			LIMIT $3
		`, allowedSpaceIDs, likePattern, limit, recentWindow)
		if err != nil {
			if len(raws) == 0 {
				return nil, err
			}
		} else {
			appendRows(rows)
			if len(raws) > limit {
				raws = raws[:limit]
			}
		}
	}

	sensitiveByTable := make(map[string]map[string]bool, len(tableIDSet))
	if !canSensitive && len(tableIDSet) > 0 {
		tableIDs := make([]string, 0, len(tableIDSet))
		for tid := range tableIDSet {
			tableIDs = append(tableIDs, tid)
		}
		if fRows, fErr := pool.Query(ctx, `
			SELECT table_id::text, field_key
			FROM table_fields
			WHERE table_id = ANY($1::uuid[])
			  AND sensitive = true
		`, tableIDs); fErr == nil {
			for fRows.Next() {
				var tid, fkey string
				if fRows.Scan(&tid, &fkey) == nil {
					if sensitiveByTable[tid] == nil {
						sensitiveByTable[tid] = make(map[string]bool)
					}
					sensitiveByTable[tid][fkey] = true
				}
			}
			fRows.Close()
		}
	}

	out := make([]TableRecordHit, 0, len(raws))
	for _, h := range raws {
		var dataMap map[string]any
		_ = json.Unmarshal(h.dataRaw, &dataMap)
		if !canSensitive && dataMap != nil {
			for k := range sensitiveByTable[h.tableID] {
				delete(dataMap, k)
			}
		}
		out = append(out, TableRecordHit{
			RecordID:   h.recID,
			TableID:    h.tableID,
			SpaceID:    h.spaceID,
			TableName:  h.tableName,
			TableSlug:  h.tableSlug,
			AutoNumber: h.autoNum,
			Data:       dataMap,
			UpdatedAt:  h.updatedAt,
		})
	}
	return out, nil
}
