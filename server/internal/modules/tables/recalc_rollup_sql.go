package tables

import (
	"context"
	"fmt"
	"strings"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/platform/db"
)

const maxRollupPushdownFieldsPerQuery = 40

// rollupSQLPlan describes one SQL-pushable cross-table Rollup field (SUM/COUNT/AVG/MIN/MAX).
type rollupSQLPlan struct {
	FieldKey         string
	LinkFieldID      string
	Aggregation      string // sum | count | avg | min | max
	TargetTableID    string
	TargetIsPhysical bool
	TargetPhysTable  string
	TargetNumExpr    string // safe SQL expression extracting numeric value from target alias "r"
}

// isSupportedSQLRollupAggregation reports whether agg can be evaluated natively in PG17 SQL
// with 100% semantic parity to aggregateRollup in formula.go.
func isSupportedSQLRollupAggregation(agg string) bool {
	switch agg {
	case "sum", "count", "avg", "min", "max":
		return true
	default:
		return false
	}
}

// buildRollupSQLPlans inspects sortedComputed for schema and returns SQL pushdown plans ONLY when:
//   - At least one Track B computed field exists (excluding Tier-2 Track A GENERATED columns);
//   - Every Track B computed field is an unconditional Rollup with aggregation in {sum,count,avg,min,max};
//   - Every referenced link & target table/field resolves cleanly to a safe PG17 SQL expression.
//
// Otherwise returns (nil, false) so callers fall back transparently to streaming Go VM recalculation.
func (s *Store) buildRollupSQLPlans(
	ctx context.Context,
	schema TableWithSchema,
	sortedComputed []Field,
) ([]rollupSQLPlan, bool) {
	if s == nil || s.pooled == nil || len(sortedComputed) == 0 {
		return nil, false
	}

	isPhys := schema.Table.StorageTier == StorageTierPhysical
	fieldByKey := make(map[string]Field, len(schema.Fields))
	for _, f := range schema.Fields {
		fieldByKey[f.FieldKey] = f
	}

	targetSchemaCache := make(map[string]TableWithSchema)
	plans := make([]rollupSQLPlan, 0, len(sortedComputed))

	for _, f := range sortedComputed {
		// Tier-2 Track A GENERATED columns are already materialized natively by PG17.
		if isPhys && isPhysicalGeneratedFormulaField(f) {
			continue
		}
		// Any non-rollup Track B computed field (formula, lookup) requires Go VM topological evaluation.
		if f.Type != FieldTypeRollup {
			return nil, false
		}
		if !IsValidFieldKey(f.FieldKey) || f.Options == nil {
			return nil, false
		}
		// Conditional / filtered rollups stay on Go fallback.
		if _, hasFilter := f.Options["filter"]; hasFilter {
			return nil, false
		}
		if _, hasCond := f.Options["condition"]; hasCond {
			return nil, false
		}

		agg := "sum"
		if rawAgg, ok := f.Options["aggregation"].(string); ok && strings.TrimSpace(rawAgg) != "" {
			agg = strings.ToLower(strings.TrimSpace(rawAgg))
		}
		if !isSupportedSQLRollupAggregation(agg) {
			return nil, false
		}

		linkFieldKey, _ := f.Options["link_field_key"].(string)
		targetFieldKey, _ := f.Options["target_field_key"].(string)
		linkFieldKey = strings.TrimSpace(linkFieldKey)
		targetFieldKey = strings.TrimSpace(targetFieldKey)
		if linkFieldKey == "" || targetFieldKey == "" || !IsValidFieldKey(targetFieldKey) {
			return nil, false
		}

		linkField, ok := fieldByKey[linkFieldKey]
		if !ok || linkField.Type != FieldTypeLink || linkField.Options == nil {
			return nil, false
		}
		if _, uErr := uuid.Parse(linkField.ID); uErr != nil {
			return nil, false
		}
		targetTableID, _ := linkField.Options["target_table_id"].(string)
		targetTableID = strings.TrimSpace(targetTableID)
		if _, uErr := uuid.Parse(targetTableID); uErr != nil {
			return nil, false
		}

		targetSchema, cached := targetSchemaCache[targetTableID]
		if !cached {
			ts, err := s.GetTableWithSchema(ctx, targetTableID)
			if err != nil {
				return nil, false
			}
			targetSchema = ts
			targetSchemaCache[targetTableID] = ts
		}

		// Guard against self-table rollups reading another Track B computed field in the same batch.
		if targetTableID == schema.Table.ID {
			for _, tf := range targetSchema.Fields {
				if tf.FieldKey == targetFieldKey && IsComputedFieldType(tf.Type) &&
					!(targetSchema.Table.StorageTier == StorageTierPhysical && isPhysicalGeneratedFormulaField(tf)) {
					return nil, false
				}
			}
		}

		targetIsPhys := targetSchema.Table.StorageTier == StorageTierPhysical
		var targetPhysTable string
		if targetIsPhys {
			var pErr error
			targetPhysTable, pErr = PhysicalTableName(targetSchema.Table.ID)
			if pErr != nil {
				return nil, false
			}
		}

		numExpr, ok := rollupTargetNumExpr(targetSchema, targetFieldKey)
		if !ok {
			return nil, false
		}

		plans = append(plans, rollupSQLPlan{
			FieldKey:         f.FieldKey,
			LinkFieldID:      linkField.ID,
			Aggregation:      agg,
			TargetTableID:    targetSchema.Table.ID,
			TargetIsPhysical: targetIsPhys,
			TargetPhysTable:  targetPhysTable,
			TargetNumExpr:    numExpr,
		})
	}

	if len(plans) == 0 || len(plans) > maxRollupPushdownFieldsPerQuery {
		return nil, false
	}
	return plans, true
}

// rollupTargetNumExpr produces the safe PG17 numeric extraction expression on target table alias `r`,
// matching Go's loadLookupValuesHybrid + toFloat64 semantics across both Tier-1 JSONB and Tier-2 physical tables.
func rollupTargetNumExpr(targetSchema TableWithSchema, targetFieldKey string) (string, bool) {
	if !IsValidFieldKey(targetFieldKey) {
		return "", false
	}
	var (
		targetField Field
		found       bool
	)
	for _, f := range targetSchema.Fields {
		if f.FieldKey == targetFieldKey {
			targetField = f
			found = true
			break
		}
	}

	if targetSchema.Table.StorageTier == StorageTierPhysical {
		if found {
			switch {
			case targetField.Type == FieldTypeAutoNumber:
				return "(r.auto_number)::double precision", true
			case isPhysicalGeneratedFormulaField(targetField):
				qcol := quotePhysicalIdent(targetField.PhysicalCol)
				if physicalGeneratedFieldPGType(targetField) == "DOUBLE PRECISION" {
					return fmt.Sprintf("(r.%s)::double precision", qcol), true
				}
				return fmt.Sprintf("(fdbase_jsonb_num(to_jsonb(r.%s)))::double precision", qcol), true
			case IsComputedFieldType(targetField.Type):
				return fmt.Sprintf(
					"(COALESCE(fdbase_jsonb_num(r.computed -> '%s'), fdbase_jsonb_num((r.computed -> '%s') -> 'amount')))::double precision",
					targetFieldKey, targetFieldKey,
				), true
			case isPhysicalDataField(targetField) && isSafePhysicalColName(targetField.PhysicalCol):
				qcol := quotePhysicalIdent(targetField.PhysicalCol)
				switch NormalizeFieldType(targetField.Type) {
				case FieldTypeNumber, FieldTypePercent:
					return fmt.Sprintf("(r.%s)::double precision", qcol), true
				case FieldTypeCurrency:
					return fmt.Sprintf(
						"(COALESCE(fdbase_jsonb_num(r.%s), fdbase_jsonb_num((r.%s) -> 'amount')))::double precision",
						qcol, qcol,
					), true
				case FieldTypeText, FieldTypeLongText, FieldTypeSingleSelect, FieldTypeURL, FieldTypeEmail, FieldTypeUser, FieldTypeAI:
					return fmt.Sprintf("(fdbase_jsonb_num(to_jsonb(r.%s)))::double precision", qcol), true
				case FieldTypeCheckbox, FieldTypeDate, FieldTypeDateTime:
					return "NULL::double precision", true
				default:
					return fmt.Sprintf(
						"(COALESCE(fdbase_jsonb_num(r.%s), fdbase_jsonb_num((r.%s) -> 'amount')))::double precision",
						qcol, qcol,
					), true
				}
			}
		}
		return fmt.Sprintf(
			"(COALESCE(fdbase_jsonb_num(r._extra -> '%s'), fdbase_jsonb_num((r._extra -> '%s') -> 'amount'), fdbase_jsonb_num(r.computed -> '%s')))::double precision",
			targetFieldKey, targetFieldKey, targetFieldKey,
		), true
	}

	// Tier-1 JSONB (`table_records AS r`).
	if found {
		if targetField.Type == FieldTypeAutoNumber {
			return "(r.auto_number)::double precision", true
		}
		if IsComputedFieldType(targetField.Type) {
			return fmt.Sprintf(
				"(COALESCE(fdbase_jsonb_num(r.computed -> '%s'), fdbase_jsonb_num((r.computed -> '%s') -> 'amount')))::double precision",
				targetFieldKey, targetFieldKey,
			), true
		}
	}
	return fmt.Sprintf(
		"(COALESCE(fdbase_jsonb_num(r.data -> '%s'), fdbase_jsonb_num((r.data -> '%s') -> 'amount'), fdbase_jsonb_num(r.computed -> '%s')))::double precision",
		targetFieldKey, targetFieldKey, targetFieldKey,
	), true
}

func rollupAggSelectExpr(plan rollupSQLPlan) string {
	switch plan.Aggregation {
	case "count":
		return "to_jsonb(COUNT(r.id))"
	case "sum":
		return fmt.Sprintf("to_jsonb(COALESCE(SUM(%s), 0::double precision))", plan.TargetNumExpr)
	case "avg":
		return fmt.Sprintf("to_jsonb(COALESCE(AVG(%s), 0::double precision))", plan.TargetNumExpr)
	case "min":
		return fmt.Sprintf("to_jsonb(MIN(%s))", plan.TargetNumExpr)
	case "max":
		return fmt.Sprintf("to_jsonb(MAX(%s))", plan.TargetNumExpr)
	default:
		return "NULL::jsonb"
	}
}

// buildRollupLateralUpdateSQL builds a single PG17 `WITH target_rows ... CROSS JOIN LATERAL ... UPDATE`
// statement that recomputes all planned Rollup fields in database kernel space without incrementing data_version.
func buildRollupLateralUpdateSQL(
	schema TableWithSchema,
	plans []rollupSQLPlan,
	recordIDs []string,
) (string, []any, error) {
	isPhys := schema.Table.StorageTier == StorageTierPhysical
	var srcPhysName string
	if isPhys {
		var err error
		srcPhysName, err = PhysicalTableName(schema.Table.ID)
		if err != nil {
			return "", nil, err
		}
	}

	b := db.NewBuilder()
	b.WriteString("WITH target_rows AS (\n\tSELECT id FROM ")
	if isPhys {
		b.WriteString(srcPhysName)
		b.WriteString(" WHERE deleted_at IS NULL")
	} else {
		b.WriteString("table_records WHERE table_id = ")
		b.WriteArg(schema.Table.ID)
		b.WriteString("::uuid AND deleted_at IS NULL")
	}
	if len(recordIDs) > 0 {
		b.WriteString(" AND id = ANY(")
		b.WriteArg(recordIDs)
		b.WriteString("::uuid[])")
	}
	type lateralGroup struct {
		linkFieldID      string
		targetIsPhysical bool
		targetPhysTable  string
		planIndexes      []int
	}
	groupIndexByKey := make(map[string]int, len(plans))
	groups := make([]lateralGroup, 0, len(plans))
	for i, p := range plans {
		gk := p.LinkFieldID + "|" + p.TargetTableID
		if gIdx, ok := groupIndexByKey[gk]; ok {
			groups[gIdx].planIndexes = append(groups[gIdx].planIndexes, i)
		} else {
			groupIndexByKey[gk] = len(groups)
			groups = append(groups, lateralGroup{
				linkFieldID:      p.LinkFieldID,
				targetIsPhysical: p.TargetIsPhysical,
				targetPhysTable:  p.TargetPhysTable,
				planIndexes:      []int{i},
			})
		}
	}

	b.WriteString("\n),\ncomputed_patch AS (\n\tSELECT tr.id, jsonb_build_object(")
	firstField := true
	for gIdx, g := range groups {
		for _, pIdx := range g.planIndexes {
			if !firstField {
				b.WriteString(", ")
			}
			firstField = false
			b.WriteString(fmt.Sprintf("'%s', lat_%d.v_%d", plans[pIdx].FieldKey, gIdx, pIdx))
		}
	}
	b.WriteString(") AS patch\n\tFROM target_rows AS tr")

	for gIdx, g := range groups {
		b.WriteString("\n\tCROSS JOIN LATERAL (\n\t\tSELECT ")
		for j, pIdx := range g.planIndexes {
			if j > 0 {
				b.WriteString(", ")
			}
			b.WriteString(fmt.Sprintf("%s AS v_%d", rollupAggSelectExpr(plans[pIdx]), pIdx))
		}
		b.WriteString("\n\t\tFROM table_record_links AS l\n\t\tJOIN ")
		if g.targetIsPhysical {
			b.WriteString(g.targetPhysTable)
			b.WriteString(" AS r ON r.id = l.to_record_id AND r.deleted_at IS NULL")
		} else {
			b.WriteString("table_records AS r ON r.id = l.to_record_id AND r.table_id = l.to_table_id AND r.deleted_at IS NULL")
		}
		b.WriteString("\n\t\tWHERE l.from_table_id = ")
		b.WriteArg(schema.Table.ID)
		b.WriteString("::uuid AND l.field_id = ")
		b.WriteArg(g.linkFieldID)
		b.WriteString("::uuid AND l.from_record_id = tr.id\n\t) AS ")
		b.WriteString(fmt.Sprintf("lat_%d", gIdx))
	}

	b.WriteString("\n)\nUPDATE ")
	if isPhys {
		b.WriteString(srcPhysName)
	} else {
		b.WriteString("table_records")
	}
	b.WriteString(" AS dst\nSET computed = COALESCE(dst.computed, '{}'::jsonb) || cp.patch,\n\trecalc_status = ")
	b.WriteArg(RecalcStatusIdle)
	b.WriteString(",\n\tupdated_at = now()\nFROM computed_patch AS cp\nWHERE dst.id = cp.id")
	if !isPhys {
		b.WriteString(" AND dst.table_id = ")
		b.WriteArg(schema.Table.ID)
		b.WriteString("::uuid")
	}

	query, args := b.Build()
	return query, args, nil
}

// executeRollupSQLPushdown executes a single-statement PG17 LATERAL CTE UPDATE to recompute
// all planned Rollup fields for either the full table (recordIDs == nil) or a dirty record subset.
// Strictly NEVER increments data_version.
func (s *Store) executeRollupSQLPushdown(
	ctx context.Context,
	schema TableWithSchema,
	plans []rollupSQLPlan,
	recordIDs []string,
) (int, error) {
	if len(plans) == 0 {
		return 0, nil
	}
	var scopedIDs []string
	if recordIDs != nil {
		scopedIDs = deduplicateValidUUIDs(recordIDs)
		if len(scopedIDs) == 0 {
			return 0, nil
		}
	}

	query, args, err := buildRollupLateralUpdateSQL(schema, plans, scopedIDs)
	if err != nil {
		return 0, err
	}

	tx, err := s.pooled.Begin(ctx)
	if err != nil {
		return 0, fmt.Errorf("begin rollup sql pushdown tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	tag, err := tx.Exec(ctx, query, args...)
	if err != nil {
		return 0, mapPGError(err)
	}
	if err := tx.Commit(ctx); err != nil {
		return 0, fmt.Errorf("commit rollup sql pushdown tx: %w", err)
	}
	return int(tag.RowsAffected()), nil
}

// RecalculateRollupsSQL attempts single-SQL PG17 LATERAL CTE pushdown recalculation for tableID
// (all active rows when recordIDs is nil, or the specified dirty recordIDs).
// Returns (rowsUpdated, usedSQLPushdown, error). When the table contains complex formulas/lookups
// or unsupported rollup options, returns (0, false, nil) so callers can use streaming Go recalculation.
func (s *Store) RecalculateRollupsSQL(ctx context.Context, tableID string, recordIDs []string) (int, bool, error) {
	if s == nil || s.pooled == nil {
		return 0, false, fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	schema, err := s.GetTableWithSchema(ctx, tableID)
	if err != nil {
		return 0, false, err
	}
	sortedComputed, _, err := s.formula.ValidateAndSortComputedFieldsCached(
		schema.Table.ID,
		ComputeSchemaVersion(schema.Fields),
		schema.Fields,
	)
	if err != nil {
		return 0, false, err
	}
	plans, ok := s.buildRollupSQLPlans(ctx, schema, sortedComputed)
	if !ok {
		return 0, false, nil
	}
	updated, err := s.executeRollupSQLPushdown(ctx, schema, plans, recordIDs)
	if err != nil {
		return 0, true, err
	}
	return updated, true, nil
}
