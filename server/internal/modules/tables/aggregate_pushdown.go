package tables

import (
	"context"
	"fmt"
	"strconv"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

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
// with zero row cap across both Tier-1 JSONB (`table_records`) and Tier-2 physical tables (`mod_tables_data.t_*`),
// enforcing transaction-local RLS context (`WithRLSTx`).
func (s *Store) AggregateRows(ctx context.Context, tableID string, in AggregateRowsInput) (AggregateRowsResult, error) {
	if s.pooled == nil {
		return AggregateRowsResult{}, fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	schema, err := s.GetTableWithSchema(ctx, tableID)
	if err != nil {
		return AggregateRowsResult{}, err
	}
	return s.driverFor(schema.Table).AggregateRows(ctx, schema, in)
}

func (d *jsonbStorageDriver) AggregateRows(ctx context.Context, schema TableWithSchema, in AggregateRowsInput) (AggregateRowsResult, error) {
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

	selectExprs := make([]string, 0, len(in.Aggregates)+1)
	selectExprs = append(selectExprs, `COUNT(*)::bigint`)
	specs := make([]compiledAggSpec, 0, len(in.Aggregates))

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
			specs = append(specs, compiledAggSpec{alias: alias, isCount: true})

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
			specs = append(specs, compiledAggSpec{alias: alias, isCount: false})

		default:
			return AggregateRowsResult{}, fmt.Errorf("%w: unsupported aggregate op %q", ErrInvalid, sp.Op)
		}
	}

	query := fmt.Sprintf(`SELECT %s FROM table_records %s`, strings.Join(selectExprs, ", "), whereSQL)
	return execAggregateSelectWithRLS(ctx, d.store, schema.Table.SpaceID, query, whereArgs, specs)
}

func (d *physicalStorageDriver) AggregateRows(ctx context.Context, schema TableWithSchema, in AggregateRowsInput) (AggregateRowsResult, error) {
	physName, err := PhysicalTableName(schema.Table.ID)
	if err != nil {
		return AggregateRowsResult{}, err
	}
	fieldByKey := make(map[string]Field, len(schema.Fields))
	for _, f := range schema.Fields {
		fieldByKey[f.FieldKey] = f
	}

	whereB, err := buildPhysicalWhereSQL(schema.Fields, QueryRecordsInput{
		CanViewSensitive: in.CanViewSensitive,
		ExtraWhereSQL:    in.ExtraWhereSQL,
		ExtraWhereArgs:   in.ExtraWhereArgs,
	})
	if err != nil {
		return AggregateRowsResult{}, err
	}
	whereSQL, whereArgs := whereB.Build()

	selectExprs := make([]string, 0, len(in.Aggregates)+1)
	selectExprs = append(selectExprs, `COUNT(*)::bigint`)
	specs := make([]compiledAggSpec, 0, len(in.Aggregates))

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

		var f Field
		var hasField bool
		if prop != "" {
			if !IsValidFieldKey(prop) {
				return AggregateRowsResult{}, fmt.Errorf("%w: invalid aggregate property %q", ErrInvalid, prop)
			}
			f, hasField = fieldByKey[prop]
			if hasField && f.Sensitive && !in.CanViewSensitive {
				return AggregateRowsResult{}, fmt.Errorf("%w: cannot aggregate sensitive field %q", ErrForbidden, f.FieldKey)
			}
		}

		switch op {
		case "count":
			if prop == "" {
				selectExprs = append(selectExprs, `COUNT(*)::bigint`)
			} else if prop == "auto_number" || (hasField && f.Type == FieldTypeAutoNumber) {
				selectExprs = append(selectExprs, `COUNT(auto_number)::bigint`)
			} else if hasField && (isPhysicalGeneratedFormulaField(f) || (isPhysicalDataField(f) && isSafePhysicalColName(f.PhysicalCol))) {
				qcol := quotePhysicalIdent(f.PhysicalCol)
				if !isPhysicalGeneratedFormulaField(f) && physicalColumnType(f.Type) == "JSONB" {
					selectExprs = append(selectExprs, fmt.Sprintf(`COUNT(*) FILTER (WHERE %[1]s IS NOT NULL AND %[1]s <> 'null'::jsonb)::bigint`, qcol))
				} else {
					selectExprs = append(selectExprs, fmt.Sprintf(`COUNT(%s)::bigint`, qcol))
				}
			} else {
				col := "_extra"
				if hasField && IsComputedFieldType(f.Type) {
					col = "computed"
				}
				jsonExpr := fmt.Sprintf("%s -> '%s'", col, prop)
				selectExprs = append(selectExprs, fmt.Sprintf(
					`COUNT(*) FILTER (WHERE (%[1]s) IS NOT NULL AND (%[1]s) <> 'null'::jsonb)::bigint`,
					jsonExpr,
				))
			}
			specs = append(specs, compiledAggSpec{alias: alias, isCount: true})

		case "sum", "avg", "min", "max":
			if prop == "" {
				return AggregateRowsResult{}, fmt.Errorf("%w: %s aggregate requires property", ErrInvalid, op)
			}
			var numExpr string
			if prop == "auto_number" || (hasField && f.Type == FieldTypeAutoNumber) {
				numExpr = `auto_number::double precision`
			} else if hasField {
				expr, kind := physicalFieldExpr(f)
				switch {
				case kind == FieldSQLExprNumeric:
					numExpr = fmt.Sprintf(`(%s)::double precision`, expr)
				case isSafePhysicalColName(f.PhysicalCol) && physicalColumnType(f.Type) == "TEXT":
					qcol := quotePhysicalIdent(f.PhysicalCol)
					numExpr = fmt.Sprintf(`(CASE WHEN %[1]s ~ '^-?[0-9]+(\.[0-9]+)?$' THEN (%[1]s)::double precision ELSE NULL END)`, qcol)
				case isSafePhysicalColName(f.PhysicalCol) && physicalColumnType(f.Type) == "JSONB":
					numExpr = sqlExtractNumericExpr(quotePhysicalIdent(f.PhysicalCol))
				default:
					numExpr = `NULL::double precision`
				}
			} else {
				numExpr = sqlExtractNumericExpr(fmt.Sprintf("_extra -> '%s'", prop))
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
			specs = append(specs, compiledAggSpec{alias: alias, isCount: false})

		default:
			return AggregateRowsResult{}, fmt.Errorf("%w: unsupported aggregate op %q", ErrInvalid, sp.Op)
		}
	}

	query := fmt.Sprintf(`SELECT %s FROM %s %s`, strings.Join(selectExprs, ", "), physName, whereSQL)
	return execAggregateSelectWithRLS(ctx, d.store, schema.Table.SpaceID, query, whereArgs, specs)
}

type compiledAggSpec = struct {
	alias   string
	isCount bool
}

func execAggregateSelectWithRLS(
	ctx context.Context,
	store *Store,
	spaceID string,
	query string,
	whereArgs []any,
	specs []compiledAggSpec,
) (AggregateRowsResult, error) {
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

	if err := store.WithRLSTx(ctx, spaceID, func(tx pgx.Tx) error {
		if err := tx.QueryRow(ctx, query, whereArgs...).Scan(dest...); err != nil {
			return mapPGError(err)
		}
		return nil
	}); err != nil {
		return AggregateRowsResult{}, err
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

// QueryRecordsByKeys fetches matching active records across Tier-1 JSONB (`table_records`) or
// Tier-2 physical tables (`mod_tables_data.t_*`) for a set of keys using indexed semi-joins,
// enforcing transaction-local RLS context (`WithRLSTx`).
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
	return s.driverFor(schema.Table).QueryRecordsByKeys(ctx, schema, in)
}

func normalizeKeyLookupInputs(schema TableWithSchema, in QueryRecordsByKeysInput) (map[string]Field, string, string, []string, error) {
	fieldByKey := make(map[string]Field, len(schema.Fields))
	for _, f := range schema.Fields {
		fieldByKey[f.FieldKey] = f
	}
	keyProp := strings.TrimSpace(in.KeyProperty)
	pkProp := strings.TrimSpace(in.PrimaryKeyProp)
	if keyProp != "" {
		if !IsValidFieldKey(keyProp) {
			return nil, "", "", nil, fmt.Errorf("%w: invalid key_property %q", ErrInvalid, keyProp)
		}
		if f, exists := fieldByKey[keyProp]; exists && f.Sensitive && !in.CanViewSensitive {
			return nil, "", "", nil, fmt.Errorf("%w: cannot query by sensitive field %q", ErrForbidden, f.FieldKey)
		}
	}
	if pkProp != "" && !IsValidFieldKey(pkProp) {
		pkProp = ""
	}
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
	return fieldByKey, keyProp, pkProp, dedupKeys, nil
}

func (d *jsonbStorageDriver) QueryRecordsByKeys(ctx context.Context, schema TableWithSchema, in QueryRecordsByKeysInput) ([]Record, error) {
	fieldByKey, keyProp, pkProp, dedupKeys, err := normalizeKeyLookupInputs(schema, in)
	if err != nil {
		return nil, err
	}
	if len(dedupKeys) == 0 {
		return []Record{}, nil
	}

	matchByID := keyProp == "" || (pkProp != "" && keyProp == pkProp)
	out := make([]Record, 0, min(len(dedupKeys), 256))
	seenRec := make(map[string]struct{}, len(dedupKeys))

	if err := d.store.WithRLSTx(ctx, schema.Table.SpaceID, func(tx pgx.Tx) error {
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
					return err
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

			rows, err := tx.Query(ctx, querySQL, args...)
			if err != nil {
				return mapPGError(err)
			}
			for rows.Next() {
				rec, err := scanRecord(rows)
				if err != nil {
					rows.Close()
					return err
				}
				if _, dup := seenRec[rec.ID]; dup {
					continue
				}
				seenRec[rec.ID] = struct{}{}
				out = append(out, rec)
			}
			if err := rows.Err(); err != nil {
				rows.Close()
				return err
			}
			rows.Close()

			if in.Limit > 0 && len(out) >= in.Limit {
				break
			}
		}
		return hydrateCellProvenance(ctx, tx, schema.Table.ID, out)
	}); err != nil {
		return nil, err
	}

	return StripSensitive(schema.Fields, out, in.CanViewSensitive), nil
}

func physicalKeyMatchSQL(whereB *db.Builder, fieldByKey map[string]Field, prop string, chunk []string) {
	f, hasField := fieldByKey[prop]
	if hasField && f.Type == FieldTypeAutoNumber {
		if allValidNumericStrings(chunk) {
			whereB.WriteString(`auto_number::numeric = ANY(`).WriteArg(chunk).WriteString(`::numeric[])`)
			return
		}
		whereB.WriteString(`auto_number::text = ANY(`).WriteArg(chunk).WriteString(`::text[])`)
		return
	}
	if hasField && (isPhysicalGeneratedFormulaField(f) || (isPhysicalDataField(f) && isSafePhysicalColName(f.PhysicalCol))) {
		qcol := quotePhysicalIdent(f.PhysicalCol)
		switch NormalizeFieldType(f.Type) {
		case FieldTypeNumber, FieldTypePercent:
			if allValidNumericStrings(chunk) {
				whereB.WriteString(fmt.Sprintf(`(%s)::numeric = ANY(`, qcol)).WriteArg(chunk).WriteString(`::numeric[])`)
				return
			}
			whereB.WriteString(fmt.Sprintf(`(%s)::text = ANY(`, qcol)).WriteArg(chunk).WriteString(`::text[])`)
			return
		case FieldTypeCurrency:
			if allValidNumericStrings(chunk) {
				whereB.WriteString(fmt.Sprintf(`COALESCE(fdbase_jsonb_num(%[1]s), fdbase_jsonb_num((%[1]s) -> 'amount')) = ANY(`, qcol)).WriteArg(chunk).WriteString(`::numeric[])`)
				return
			}
			whereB.WriteString(fmt.Sprintf(`COALESCE(fdbase_jsonb_text(%[1]s), fdbase_jsonb_text((%[1]s) -> 'amount')) = ANY(`, qcol)).WriteArg(chunk).WriteString(`::text[])`)
			return
		case FieldTypeText, FieldTypeLongText, FieldTypeSingleSelect, FieldTypeURL, FieldTypeEmail, FieldTypeUser, FieldTypeAI:
			whereB.WriteString(fmt.Sprintf(`%s = ANY(`, qcol)).WriteArg(chunk).WriteString(`::text[])`)
			return
		case FieldTypeCheckbox, FieldTypeDate, FieldTypeDateTime:
			whereB.WriteString(fmt.Sprintf(`(%s)::text = ANY(`, qcol)).WriteArg(chunk).WriteString(`::text[])`)
			return
		default:
			if isPhysicalGeneratedFormulaField(f) {
				whereB.WriteString(fmt.Sprintf(`(%s)::text = ANY(`, qcol)).WriteArg(chunk).WriteString(`::text[])`)
				return
			}
			whereB.WriteString(fmt.Sprintf(`(%[1]s ?| `, qcol)).WriteArg(chunk).WriteString(fmt.Sprintf(`::text[] OR fdbase_jsonb_text(%[1]s) = ANY(`, qcol)).WriteArg(chunk).WriteString(`::text[]))`)
			return
		}
	}
	col := "_extra"
	if hasField && IsComputedFieldType(f.Type) {
		col = "computed"
	}
	isNumeric := hasField && (f.Type == FieldTypeNumber || f.Type == FieldTypePercent)
	if isNumeric && allValidNumericStrings(chunk) {
		whereB.WriteString(fmt.Sprintf(`fdbase_jsonb_num(%s -> '%s') = ANY(`, col, prop)).WriteArg(chunk).WriteString(`::numeric[])`)
		return
	}
	whereB.WriteString(fmt.Sprintf(`fdbase_jsonb_text(%s -> '%s') = ANY(`, col, prop)).WriteArg(chunk).WriteString(`::text[])`)
}

func (d *physicalStorageDriver) QueryRecordsByKeys(ctx context.Context, schema TableWithSchema, in QueryRecordsByKeysInput) ([]Record, error) {
	physName, err := PhysicalTableName(schema.Table.ID)
	if err != nil {
		return nil, err
	}
	fieldByKey, keyProp, pkProp, dedupKeys, err := normalizeKeyLookupInputs(schema, in)
	if err != nil {
		return nil, err
	}
	if len(dedupKeys) == 0 {
		return []Record{}, nil
	}

	selCols, physFields := physicalSelectList(schema.Fields)
	matchByID := keyProp == "" || (pkProp != "" && keyProp == pkProp)
	out := make([]Record, 0, min(len(dedupKeys), 256))
	seenRec := make(map[string]struct{}, len(dedupKeys))

	if err := d.store.WithRLSTx(ctx, schema.Table.SpaceID, func(tx pgx.Tx) error {
		for start := 0; start < len(dedupKeys); start += keyLookupChunkSize {
			end := start + keyLookupChunkSize
			if end > len(dedupKeys) {
				end = len(dedupKeys)
			}
			chunk := dedupKeys[start:end]

			whereB := db.NewBuilder()
			whereB.WriteString(` WHERE deleted_at IS NULL `)

			if matchByID {
				validUUIDs := make([]string, 0, len(chunk))
				for _, k := range chunk {
					if _, err := uuid.Parse(k); err == nil {
						validUUIDs = append(validUUIDs, k)
					}
				}
				switch {
				case len(validUUIDs) > 0 && pkProp != "":
					whereB.WriteString(` AND (id = ANY(`).WriteArg(validUUIDs).WriteString(`::uuid[]) OR (`)
					physicalKeyMatchSQL(whereB, fieldByKey, pkProp, chunk)
					whereB.WriteString(`)) `)
				case len(validUUIDs) > 0:
					whereB.WriteString(` AND id = ANY(`).WriteArg(validUUIDs).WriteString(`::uuid[]) `)
				case pkProp != "":
					whereB.WriteString(` AND (`)
					physicalKeyMatchSQL(whereB, fieldByKey, pkProp, chunk)
					whereB.WriteString(`) `)
				default:
					continue
				}
			} else {
				whereB.WriteString(` AND (`)
				physicalKeyMatchSQL(whereB, fieldByKey, keyProp, chunk)
				whereB.WriteString(`) `)
			}

			if extraSQL := strings.TrimSpace(in.ExtraWhereSQL); extraSQL != "" {
				if err := appendExtraWherePredicateSQL(whereB, extraSQL, in.ExtraWhereArgs); err != nil {
					return err
				}
			}

			whereSQL, args := whereB.Build()
			querySQL := fmt.Sprintf(`SELECT %s FROM %s %s ORDER BY auto_number ASC`, selCols, physName, whereSQL)

			if in.Limit > 0 {
				remaining := in.Limit - len(out)
				if remaining <= 0 {
					break
				}
				querySQL += fmt.Sprintf(` LIMIT $%d`, len(args)+1)
				args = append(args, remaining)
			}

			rows, err := tx.Query(ctx, querySQL, args...)
			if err != nil {
				return mapPGError(err)
			}
			for rows.Next() {
				rec, scanErr := scanPhysicalRecord(rows, schema, physFields)
				if scanErr != nil {
					rows.Close()
					return scanErr
				}
				if _, dup := seenRec[rec.ID]; dup {
					continue
				}
				seenRec[rec.ID] = struct{}{}
				out = append(out, rec)
			}
			if err := rows.Err(); err != nil {
				rows.Close()
				return err
			}
			rows.Close()

			if in.Limit > 0 && len(out) >= in.Limit {
				break
			}
		}
		return hydrateCellProvenance(ctx, tx, schema.Table.ID, out)
	}); err != nil {
		return nil, err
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
