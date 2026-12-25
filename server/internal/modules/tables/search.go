package tables

import (
	"context"
	"fmt"
	"sort"
	"strings"
	"time"
	"unicode"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
	"github.com/fdbase/fdbase/server/pkg/extsdk/policy"
)

// TableRecordHit represents a federated search match across Tier-1 JSONB and Tier-2 physical tables.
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

// SearchRecords executes zero-trust, permission-scoped substring search across both Tier-1 JSONB
// and Tier-2 physical tables in allowedSpaceIDs:
//   - Escapes `%`, `_`, and `\` LIKE wildcards explicitly (`ESCAPE '\'`);
//   - Enforces OSP rowFilter and PSP propertyMasks identically to QueryRecords;
//   - Eliminates blind-injection oracles by matching ONLY against fields visible and unmasked to the caller.
func (s *Store) SearchRecords(
	ctx context.Context,
	allowedSpaceIDs []string,
	query string,
	limit int,
	canSensitive bool,
) ([]TableRecordHit, error) {
	trimmed := strings.TrimSpace(query)
	if s == nil || s.pooled == nil || len(allowedSpaceIDs) == 0 || trimmed == "" {
		return nil, nil
	}
	if limit <= 0 {
		limit = 12
	}
	if limit > MaxQueryLimit {
		limit = MaxQueryLimit
	}

	const maxSearchTables = 200
	tblRows, err := s.pooled.Query(ctx, `
		SELECT id::text
		FROM tables
		WHERE space_id = ANY($1::uuid[])
		ORDER BY updated_at DESC, id DESC
		LIMIT $2
	`, allowedSpaceIDs, maxSearchTables)
	if err != nil {
		return nil, mapPGError(err)
	}
	tableIDs := make([]string, 0, 16)
	for tblRows.Next() {
		var tid string
		if tblRows.Scan(&tid) == nil && tid != "" {
			tableIDs = append(tableIDs, tid)
		}
	}
	tblRows.Close()
	if err := tblRows.Err(); err != nil {
		return nil, err
	}
	if len(tableIDs) == 0 {
		return nil, nil
	}

	escapedQuery := escapeLike(trimmed)
	likePattern := "%" + escapedQuery + "%"
	lowerNeedle := strings.ToLower(trimmed)

	hits := make([]TableRecordHit, 0, limit)
	for _, tid := range tableIDs {
		schema, sErr := s.GetTableWithSchema(ctx, tid)
		if sErr != nil {
			continue
		}
		pol, principal, govErr := s.resolveGovernance(ctx, schema)
		if govErr != nil {
			// Fail closed on governance policy resolution errors.
			continue
		}

		searchableFields := filterSearchableFields(schema.Fields, canSensitive, pol, principal)
		if len(searchableFields) == 0 {
			continue
		}

		searchSQL := buildFieldScopedSearchSQL(schema.Table.StorageTier, searchableFields)
		if searchSQL == "" {
			continue
		}

		qRes, qErr := s.QueryRecords(ctx, tid, QueryRecordsInput{
			Limit:            limit,
			Sorts:            []QuerySort{{Field: "updated_at", Desc: true}},
			CanViewSensitive: canSensitive,
			SkipTotal:        true,
			ExtraWhereSQL:    searchSQL,
			ExtraWhereArgs:   []any{likePattern},
		})
		if qErr != nil {
			continue
		}

		allowedKeySet := make(map[string]struct{}, len(searchableFields))
		for _, f := range searchableFields {
			allowedKeySet[f.FieldKey] = struct{}{}
		}

		for _, rec := range qRes.Items {
			// Secondary defense against blind-injection oracles (e.g. conditional row-dependent PSP masks):
			// confirm the query substring actually matches an unmasked visible field value.
			if !recordMatchesVisibleQuery(rec, allowedKeySet, pol, principal, lowerNeedle) {
				continue
			}
			hits = append(hits, TableRecordHit{
				RecordID:   rec.ID,
				TableID:    schema.Table.ID,
				SpaceID:    schema.Table.SpaceID,
				TableName:  schema.Table.Name,
				TableSlug:  schema.Table.Slug,
				AutoNumber: rec.AutoNumber,
				Data:       rec.Data,
				UpdatedAt:  rec.UpdatedAt,
			})
		}
	}

	sort.Slice(hits, func(i, j int) bool {
		if hits[i].UpdatedAt.Equal(hits[j].UpdatedAt) {
			return hits[i].RecordID > hits[j].RecordID
		}
		return hits[i].UpdatedAt.After(hits[j].UpdatedAt)
	})
	if len(hits) > limit {
		hits = hits[:limit]
	}
	return hits, nil
}

// filterSearchableFields excludes sensitive fields (when !canSensitive) and any field masked/stripped
// by PSP propertyMasks for principal so SQL search never creates a blind-injection oracle.
func filterSearchableFields(
	fields []Field,
	canSensitive bool,
	pol *contracts.TableGovernancePolicy,
	principal extsdk.Principal,
) []Field {
	var maskedByPSP map[string]policy.MaskAction
	if pol != nil && len(pol.PropertyMasks) > 0 {
		maskedByPSP = policy.EvaluatePSP(pol.PropertyMasks, principal, nil)
	}
	out := make([]Field, 0, len(fields))
	for _, f := range fields {
		if !IsValidFieldKey(f.FieldKey) {
			continue
		}
		if f.Sensitive && !canSensitive {
			continue
		}
		if act, masked := maskedByPSP[f.FieldKey]; masked && act.Masked {
			continue
		}
		out = append(out, f)
	}
	return out
}

// buildFieldScopedSearchSQL generates a parameterized predicate referencing ONLY `$1` (the escaped
// ILIKE pattern) across explicitly allowed fields for either Tier-1 JSONB or Tier-2 physical tables.
func buildFieldScopedSearchSQL(storageTier string, fields []Field) string {
	if len(fields) == 0 {
		return ""
	}
	clauses := make([]string, 0, len(fields))
	if storageTier == StorageTierPhysical {
		for _, f := range fields {
			expr, _ := physicalFieldExpr(f)
			if expr == "" {
				continue
			}
			clauses = append(clauses, fmt.Sprintf(`(%s)::text ILIKE $1 ESCAPE '\'`, expr))
		}
	} else {
		for _, f := range fields {
			if f.Type == FieldTypeAutoNumber {
				clauses = append(clauses, `auto_number::text ILIKE $1 ESCAPE '\'`)
				continue
			}
			col := "data"
			if IsComputedFieldType(f.Type) {
				col = "computed"
			}
			clauses = append(clauses, fmt.Sprintf(`COALESCE(fdbase_jsonb_text(%s -> '%s'), '') ILIKE $1 ESCAPE '\'`, col, f.FieldKey))
		}
	}
	if len(clauses) == 0 {
		return ""
	}
	return "(" + strings.Join(clauses, " OR ") + ")"
}

func recordMatchesVisibleQuery(
	rec Record,
	allowedKeys map[string]struct{},
	pol *contracts.TableGovernancePolicy,
	principal extsdk.Principal,
	lowerNeedle string,
) bool {
	if lowerNeedle == "" {
		return false
	}
	var rowPSP map[string]policy.MaskAction
	if pol != nil && len(pol.PropertyMasks) > 0 {
		rowPSP = policy.EvaluatePSPForObject(pol.PropertyMasks, principal, nil, rec.Data)
	}
	checkMap := func(m map[string]any) bool {
		for k, v := range m {
			if _, ok := allowedKeys[k]; !ok || v == nil {
				continue
			}
			if act, masked := rowPSP[k]; masked && act.Masked {
				continue
			}
			if strings.Contains(strings.ToLower(toStringVal(v)), lowerNeedle) {
				return true
			}
		}
		return false
	}
	return checkMap(rec.Data) || checkMap(rec.Computed)
}
