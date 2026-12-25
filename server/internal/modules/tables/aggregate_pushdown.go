package tables

import (
	"context"
	"fmt"
	"strconv"
	"strings"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/platform/db"
)

const keyLookupChunkSize = 2000

// RowAggregateSpec describes one metric aggregation pushed down to PG17 over table_records.
type RowAggregateSpec struct {
	Alias    string
	Op       string // count | sum | avg | min | max
	Property string
}

// AggregateRowsInput configures single-RTT SQL aggregation over filtered table_records.
type AggregateRowsInput struct {
	Aggregates       []RowAggregateSpec
	ExtraWhereSQL    string
	ExtraWhereArgs   []any
	CanViewSensitive bool
}

// AggregateRowsResult returns the exact matching row count and computed SQL aggregations.
type AggregateRowsResult struct {
	Total        int64
	Aggregations map[string]any
}

// QueryRecordsByKeysInput configures a set-based semi-join lookup on table_records by
// record UUIDs and/or JSONB property values (`WHERE key = ANY($1)`).
type QueryRecordsByKeysInput struct {
	KeyProperty      string
	PrimaryKeyProp   string
	Keys             []string
	ExtraWhereSQL    string
	ExtraWhereArgs   []any
	CanViewSensitive bool
	Limit            int
}

// AggregateRows executes COUNT/SUM/AVG/MIN/MAX aggregations in a single PostgreSQL 17 RTT
// with zero row cap, reusing the table's numeric extraction expressions and strict ExtraWhereSQL validation.
func (s *Store) AggregateRows(ctx context.Context, tableID string, in AggregateRowsInput) (AggregateRowsResult, error) {
	if s.pooled == nil {
		return AggregateRowsResult{}, fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	schema, err := s.GetTableWithSchema(ctx, tableID)
	if err != nil {
		return AggregateRowsResult{}, err
	}

	fieldByKey := make(map[string]Field, len(schema.Fields))
	for _, f := range schema.Fields {
		fieldByKey[f.FieldKey] = f
	}

	whereB, err := buildRecordWhereSQL(schema.Table.ID, schema.Fields, QueryRecordsInput{
		CanViewSensitive: in.CanViewSensitive,
		ExtraWhereSQL:    in.ExtraWhereSQL,
		ExtraWhereArgs:   in.ExtraWhereArgs,
	})
	if err != nil {
		return AggregateRowsResult{}, err
	}
	whereSQL, whereArgs := whereB.Build()

	type compiledAgg struct {
		alias   string
		isCount bool
	}

	selectExprs := make([]string, 0, len(in.Aggregates)+1)
	selectExprs = append(selectExprs, `COUNT(*)::bigint`)
	specs := make([]compiledAgg, 0, len(in.Aggregates))

	for _, sp := range in.Aggregates {
		op := strings.ToLower(strings.TrimSpace(sp.Op))
		prop := strings.TrimSpace(sp.Property)
		alias := strings.TrimSpace(sp.Alias)
		if alias == "" {
			alias = op
			if prop != "" {
				alias += "_" + prop
			}
		}

		col := "data"
		if prop != "" {
			if !IsValidFieldKey(prop) {
				return AggregateRowsResult{}, fmt.Errorf("%w: invalid aggregate property %q", ErrInvalid, prop)
			}
			if f, exists := fieldByKey[prop]; exists {
				if f.Sensitive && !in.CanViewSensitive {
					return AggregateRowsResult{}, fmt.Errorf("%w: cannot aggregate sensitive field %q", ErrForbidden, f.FieldKey)
				}
				if IsComputedFieldType(f.Type) {
					col = "computed"
				}
			}
		}

		switch op {
		case "count":
			if prop == "" {
				selectExprs = append(selectExprs, `COUNT(*)::bigint`)
			} else if prop == "auto_number" {
				selectExprs = append(selectExprs, `COUNT(auto_number)::bigint`)
			} else {
				jsonExpr := fmt.Sprintf("%s -> '%s'", col, prop)
				selectExprs = append(selectExprs, fmt.Sprintf(
					`COUNT(*) FILTER (WHERE (%[1]s) IS NOT NULL AND (%[1]s) <> 'null'::jsonb)::bigint`,
					jsonExpr,
				))
			}
			specs = append(specs, compiledAgg{alias: alias, isCount: true})

		case "sum", "avg", "min", "max":
			if prop == "" {
				return AggregateRowsResult{}, fmt.Errorf("%w: %s aggregate requires property", ErrInvalid, op)
			}
			var numExpr string
			if prop == "auto_number" {
				numExpr = `auto_number::double precision`
			} else {
				jsonExpr := fmt.Sprintf("%s -> '%s'", col, prop)
				numExpr = sqlExtractNumericExpr(jsonExpr)
			}
			switch op {
			case "sum":
				selectExprs = append(selectExprs, fmt.Sprintf(`COALESCE(SUM(%s)::double precision, 0.0)`, numExpr))
			case "avg":
				selectExprs = append(selectExprs, fmt.Sprintf(`AVG(%s)::double precision`, numExpr))
			case "min":
				selectExprs = append(selectExprs, fmt.Sprintf(`MIN(%s)::double precision`, numExpr))
			case "max":
				selectExprs = append(selectExprs, fmt.Sprintf(`MAX(%s)::double precision`, numExpr))
			}
			specs = append(specs, compiledAgg{alias: alias, isCount: false})

		default:
			return AggregateRowsResult{}, fmt.Errorf("%w: unsupported aggregate op %q", ErrInvalid, sp.Op)
		}
	}

	query := fmt.Sprintf(`SELECT %s FROM table_records %s`, strings.Join(selectExprs, ", "), whereSQL)

	var totalCount int64
	countVals := make([]int64, len(specs))
	floatVals := make([]*float64, len(specs))
	dest := make([]any, len(specs)+1)
	dest[0] = &totalCount
	for i, sp := range specs {
		if sp.isCount {
			dest[i+1] = &countVals[i]
		} else {
			dest[i+1] = &floatVals[i]
		}
	}

	if err := s.pooled.QueryRow(ctx, query, whereArgs...).Scan(dest...); err != nil {
		return AggregateRowsResult{}, mapPGError(err)
	}

	aggs := make(map[string]any, len(specs))
	for i, sp := range specs {
		if sp.isCount {
			aggs[sp.alias] = int(countVals[i])
		} else if floatVals[i] != nil {
			aggs[sp.alias] = *floatVals[i]
		} else {
			aggs[sp.alias] = nil
		}
	}

	return AggregateRowsResult{
		Total:        totalCount,
		Aggregations: aggs,
	}, nil
}

// QueryRecordsByKeys fetches matching active table_records for a set of keys using indexed
// `WHERE id = ANY($1::uuid[])` or `WHERE fdbase_jsonb_text(col -> key) = ANY($1::text[])` semi-joins,
// eliminating full-table scans during multi-hop graph traversal.
func (s *Store) QueryRecordsByKeys(ctx context.Context, tableID string, in QueryRecordsByKeysInput) ([]Record, error) {
	if s.pooled == nil {
		return nil, fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	if len(in.Keys) == 0 {
		return []Record{}, nil
	}

	schema, err := s.GetTableWithSchema(ctx, tableID)
	if err != nil {
		return nil, err
	}

	fieldByKey := make(map[string]Field, len(schema.Fields))
	for _, f := range schema.Fields {
		fieldByKey[f.FieldKey] = f
	}

	keyProp := strings.TrimSpace(in.KeyProperty)
	pkProp := strings.TrimSpace(in.PrimaryKeyProp)
	if keyProp != "" {
		if !IsValidFieldKey(keyProp) {
			return nil, fmt.Errorf("%w: invalid key_property %q", ErrInvalid, keyProp)
		}
		if f, exists := fieldByKey[keyProp]; exists && f.Sensitive && !in.CanViewSensitive {
			return nil, fmt.Errorf("%w: cannot query by sensitive field %q", ErrForbidden, f.FieldKey)
		}
	}
	if pkProp != "" && !IsValidFieldKey(pkProp) {
		pkProp = ""
	}

	// Deduplicate lookup keys while preserving order.
	seenKey := make(map[string]struct{}, len(in.Keys))
	dedupKeys := make([]string, 0, len(in.Keys))
	for _, k := range in.Keys {
		if k == "" {
			continue
		}
		if _, dup := seenKey[k]; dup {
			continue
		}
		seenKey[k] = struct{}{}
		dedupKeys = append(dedupKeys, k)
	}
	if len(dedupKeys) == 0 {
		return []Record{}, nil
	}

	matchByID := keyProp == "" || (pkProp != "" && keyProp == pkProp)
	out := make([]Record, 0, min(len(dedupKeys), 256))
	seenRec := make(map[string]struct{}, len(dedupKeys))

	for start := 0; start < len(dedupKeys); start += keyLookupChunkSize {
		end := start + keyLookupChunkSize
		if end > len(dedupKeys) {
			end = len(dedupKeys)
		}
		chunk := dedupKeys[start:end]

		whereB := db.NewBuilder()
		whereB.WriteString(` WHERE table_id = `).WriteArg(schema.Table.ID).WriteString(`::uuid AND deleted_at IS NULL `)

		if matchByID {
			validUUIDs := make([]string, 0, len(chunk))
			for _, k := range chunk {
				if _, err := uuid.Parse(k); err == nil {
					validUUIDs = append(validUUIDs, k)
				}
			}
			switch {
			case len(validUUIDs) > 0 && pkProp != "":
				col := "data"
				if f, exists := fieldByKey[pkProp]; exists && IsComputedFieldType(f.Type) {
					col = "computed"
				}
				whereB.WriteString(` AND (id = ANY(`).WriteArg(validUUIDs).WriteString(`::uuid[]) OR `)
				whereB.WriteString(fmt.Sprintf(`fdbase_jsonb_text(%s -> '%s') = ANY(`, col, pkProp)).WriteArg(chunk).WriteString(`::text[])) `)
			case len(validUUIDs) > 0:
				whereB.WriteString(` AND id = ANY(`).WriteArg(validUUIDs).WriteString(`::uuid[]) `)
			case pkProp != "":
				col := "data"
				if f, exists := fieldByKey[pkProp]; exists && IsComputedFieldType(f.Type) {
					col = "computed"
				}
				whereB.WriteString(fmt.Sprintf(` AND fdbase_jsonb_text(%s -> '%s') = ANY(`, col, pkProp)).WriteArg(chunk).WriteString(`::text[]) `)
			default:
				continue
			}
		} else {
			col := "data"
			f, hasField := fieldByKey[keyProp]
			if hasField && IsComputedFieldType(f.Type) {
				col = "computed"
			}
			isNumeric := hasField && (f.Type == FieldTypeNumber || f.Type == FieldTypePercent || f.Type == FieldTypeAutoNumber)
			if isNumeric && allValidNumericStrings(chunk) {
				whereB.WriteString(fmt.Sprintf(` AND fdbase_jsonb_num(%s -> '%s') = ANY(`, col, keyProp)).WriteArg(chunk).WriteString(`::numeric[]) `)
			} else {
				whereB.WriteString(fmt.Sprintf(` AND fdbase_jsonb_text(%s -> '%s') = ANY(`, col, keyProp)).WriteArg(chunk).WriteString(`::text[]) `)
			}
		}

		if extraSQL := strings.TrimSpace(in.ExtraWhereSQL); extraSQL != "" {
			if err := appendExtraWherePredicateSQL(whereB, extraSQL, in.ExtraWhereArgs); err != nil {
				return nil, err
			}
		}

		whereSQL, args := whereB.Build()
		querySQL := `
			SELECT id::text, table_id::text, space_id::text, auto_number, data, computed,
			       cell_sources, recalc_status, data_version, locked,
			       created_by::text, updated_by::text, updated_by_type,
			       created_at, updated_at, deleted_at
			FROM table_records
			` + whereSQL + `
			ORDER BY auto_number ASC`

		if in.Limit > 0 {
			remaining := in.Limit - len(out)
			if remaining <= 0 {
				break
			}
			querySQL += fmt.Sprintf(` LIMIT $%d`, len(args)+1)
			args = append(args, remaining)
		}

		rows, err := s.pooled.Query(ctx, querySQL, args...)
		if err != nil {
			return nil, mapPGError(err)
		}
		for rows.Next() {
			rec, err := scanRecord(rows)
			if err != nil {
				rows.Close()
				return nil, err
			}
			if _, dup := seenRec[rec.ID]; dup {
				continue
			}
			seenRec[rec.ID] = struct{}{}
			out = append(out, rec)
		}
		if err := rows.Err(); err != nil {
			rows.Close()
			return nil, err
		}
		rows.Close()

		if in.Limit > 0 && len(out) >= in.Limit {
			break
		}
	}

	return StripSensitive(schema.Fields, out, in.CanViewSensitive), nil
}

// EnsureFieldsIndexed best-effort creates partial CONCURRENTLY B-Tree expression indexes on the
// requested field keys up to MaxIndexedFieldsPerTable, ignoring unknown fields or index-cap saturation.
func (s *Store) EnsureFieldsIndexed(ctx context.Context, tableID string, fieldKeys []string) error {
	if s.pooled == nil || len(fieldKeys) == 0 {
		return nil
	}
	schema, err := s.GetTableWithSchema(ctx, tableID)
	if err != nil {
		return err
	}
	byKey := make(map[string]Field, len(schema.Fields))
	indexedCount := 0
	for _, f := range schema.Fields {
		byKey[f.FieldKey] = f
		if f.Indexed {
			indexedCount++
		}
	}

	seen := make(map[string]struct{}, len(fieldKeys))
	for _, rawKey := range fieldKeys {
		k := strings.TrimSpace(rawKey)
		if k == "" {
			continue
		}
		if _, dup := seen[k]; dup {
			continue
		}
		seen[k] = struct{}{}

		f, exists := byKey[k]
		if !exists || f.Indexed {
			continue
		}
		if indexedCount >= MaxIndexedFieldsPerTable {
			break
		}
		if _, err := s.ToggleFieldIndex(ctx, nil, schema.Table.ID, f.ID, true); err != nil {
			// Best-effort: never fail callers if index cap or transient DDL lock timeout occurs.
			continue
		}
		indexedCount++
	}
	return nil
}

func allValidNumericStrings(xs []string) bool {
	if len(xs) == 0 {
		return false
	}
	for _, s := range xs {
		if _, err := strconv.ParseFloat(strings.TrimSpace(s), 64); err != nil {
			return false
		}
	}
	return true
}
