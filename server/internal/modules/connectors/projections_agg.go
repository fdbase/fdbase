package connectors

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"

	"github.com/google/uuid"
)

const (
	maxProjectionAggregates = 64
	maxProjectionGroupBy    = 8
)

// ProjectionAggregateSpec defines one SQL-pushed metric aggregation over connector_projections.
type ProjectionAggregateSpec struct {
	Alias    string `json:"alias"`
	Op       string `json:"op"` // count, sum, avg, min, max
	Property string `json:"property,omitempty"`
}

// ProjectionAggregateFilter scopes SQL-pushed aggregations over materialized external projections
// with full parity for Ontology OSPWhereSQL + FilterWhereSQL + structured JSONB containment filters.
type ProjectionAggregateFilter struct {
	OrgID           string
	SpaceID         string
	AllowedSpaceIDs []string
	ConnectorID     string
	ConnectorSlug   string
	SourceTable     string
	IncludeDeleted  bool
	Filters         map[string]any
	OSPWhereSQL     string
	OSPWhereArgs    []any
	FilterWhereSQL  string
	FilterWhereArgs []any
	ExtraWhereSQL   string
	ExtraWhereArgs  []any
	GroupBy         []string
	Aggregates      []ProjectionAggregateSpec
}

// ProjectionAggregateResult holds single-RTT PG17 aggregation results over connector_projections.
type ProjectionAggregateResult struct {
	TotalRows int64            `json:"total_rows"`
	Values    map[string]any   `json:"values"`
	Groups    []map[string]any `json:"groups,omitempty"`
}

type projectionWhereInput struct {
	orgID           string
	spaceID         string
	allowedSpaceIDs []string
	connectorID     string
	connectorSlug   string
	sourceTable     string
	sourcePK        string
	afterSourcePK   string
	includeDeleted  bool
	filters         map[string]any
	ospWhereSQL     string
	ospWhereArgs    []any
	filterWhereSQL  string
	filterWhereArgs []any
	extraWhereSQL   string
	extraWhereArgs  []any
}

// buildProjectionWhereClause compiles tenant, connector, keyset, JSONB containment, and safe
// parameterized OSP/Filter/Extra SQL predicates into a single WHERE clause.
// Returns emptyMatch=true when an invalid connector UUID guarantees zero rows.
func buildProjectionWhereClause(in projectionWhereInput) (whereClause string, args []any, nextArgPos int, emptyMatch bool, err error) {
	conds := make([]string, 0, 10)
	args = make([]any, 0, 10)
	argPos := 1

	if orgID := strings.TrimSpace(in.orgID); orgID != "" {
		conds = append(conds, fmt.Sprintf("p.org_id = $%d::uuid", argPos))
		args = append(args, orgID)
		argPos++
	}
	if spaceID := strings.TrimSpace(in.spaceID); spaceID != "" {
		conds = append(conds, fmt.Sprintf("p.space_id = $%d::uuid", argPos))
		args = append(args, spaceID)
		argPos++
	} else if len(in.allowedSpaceIDs) > 0 {
		conds = append(conds, fmt.Sprintf("p.space_id = ANY($%d::uuid[])", argPos))
		args = append(args, in.allowedSpaceIDs)
		argPos++
	}
	if connID := strings.TrimSpace(in.connectorID); connID != "" {
		if _, parseErr := uuid.Parse(connID); parseErr != nil {
			return "", nil, argPos, true, nil
		}
		conds = append(conds, fmt.Sprintf("p.connector_id = $%d::uuid", argPos))
		args = append(args, connID)
		argPos++
	}
	if connSlug := strings.ToLower(strings.TrimSpace(in.connectorSlug)); connSlug != "" {
		conds = append(conds, fmt.Sprintf("cs.slug = $%d", argPos))
		args = append(args, connSlug)
		argPos++
	}
	if tbl := strings.TrimSpace(in.sourceTable); tbl != "" {
		conds = append(conds, fmt.Sprintf("p.source_table = $%d", argPos))
		args = append(args, tbl)
		argPos++
	}
	if pk := strings.TrimSpace(in.sourcePK); pk != "" {
		conds = append(conds, fmt.Sprintf("p.source_pk = $%d", argPos))
		args = append(args, pk)
		argPos++
	}
	if afterPK := strings.TrimSpace(in.afterSourcePK); afterPK != "" {
		conds = append(conds, fmt.Sprintf("p.source_pk > $%d", argPos))
		args = append(args, afterPK)
		argPos++
	}
	if !in.includeDeleted {
		conds = append(conds, "p.deleted_at IS NULL")
	}
	if len(in.filters) > 0 {
		// Validate keys and use JSONB containment (@>) backed by active partial GIN jsonb_path_ops index.
		cleanFilter := make(map[string]any, len(in.filters))
		for k, v := range in.filters {
			if !reFilterFieldKey.MatchString(k) {
				return "", nil, argPos, false, fmt.Errorf("%w: invalid projection filter key %q", ErrInvalidInput, k)
			}
			cleanFilter[k] = v
		}
		rawFilter, mErr := json.Marshal(cleanFilter)
		if mErr != nil {
			return "", nil, argPos, false, fmt.Errorf("%w: invalid filters: %v", ErrInvalidInput, mErr)
		}
		conds = append(conds, fmt.Sprintf("p.payload_jsonb @> $%d::jsonb", argPos))
		args = append(args, rawFilter)
		argPos++
	}

	// Bind each parameterized SQL predicate independently so $1..$N numbering is rebased safely.
	for _, pred := range []struct {
		sql  string
		args []any
	}{
		{sql: in.ospWhereSQL, args: in.ospWhereArgs},
		{sql: in.filterWhereSQL, args: in.filterWhereArgs},
		{sql: in.extraWhereSQL, args: in.extraWhereArgs},
	} {
		trimmed := strings.TrimSpace(pred.sql)
		if trimmed == "" {
			continue
		}
		boundSQL, boundArgs, bErr := bindSafeProjectionExtraWhereSQL(trimmed, pred.args, argPos)
		if bErr != nil {
			return "", nil, argPos, false, bErr
		}
		conds = append(conds, "("+boundSQL+")")
		args = append(args, boundArgs...)
		argPos += len(boundArgs)
	}

	whereClause = "TRUE"
	if len(conds) > 0 {
		whereClause = strings.Join(conds, " AND ")
	}
	return whereClause, args, argPos, false, nil
}

type compiledProjectionAgg struct {
	alias string
	op    string
	expr  string
}

func compileProjectionAggregateSpecs(specs []ProjectionAggregateSpec) ([]compiledProjectionAgg, error) {
	if len(specs) > maxProjectionAggregates {
		return nil, fmt.Errorf("%w: too many aggregates (%d > %d)", ErrInvalidInput, len(specs), maxProjectionAggregates)
	}
	compiled := make([]compiledProjectionAgg, 0, len(specs))
	seenAlias := make(map[string]struct{}, len(specs))
	for _, sp := range specs {
		op := strings.ToLower(strings.TrimSpace(sp.Op))
		prop := strings.TrimSpace(sp.Property)
		alias := strings.TrimSpace(sp.Alias)
		if alias == "" {
			alias = op
			if prop != "" && prop != "*" {
				alias += "_" + prop
			}
		}
		if _, dup := seenAlias[alias]; dup {
			return nil, fmt.Errorf("%w: duplicate aggregate alias %q", ErrInvalidInput, alias)
		}
		seenAlias[alias] = struct{}{}

		switch op {
		case "count":
			if prop == "" || prop == "*" {
				compiled = append(compiled, compiledProjectionAgg{
					alias: alias,
					op:    op,
					expr:  "COUNT(*)::bigint",
				})
			} else if prop == "source_pk" {
				compiled = append(compiled, compiledProjectionAgg{
					alias: alias,
					op:    op,
					expr:  "COUNT(p.source_pk)::bigint",
				})
			} else {
				if !reFilterFieldKey.MatchString(prop) {
					return nil, fmt.Errorf("%w: invalid aggregate property %q", ErrInvalidInput, sp.Property)
				}
				compiled = append(compiled, compiledProjectionAgg{
					alias: alias,
					op:    op,
					expr:  fmt.Sprintf("COUNT(*) FILTER (WHERE p.payload_jsonb ? '%s' AND p.payload_jsonb -> '%s' <> 'null'::jsonb)::bigint", prop, prop),
				})
			}
		case "sum":
			if !reFilterFieldKey.MatchString(prop) {
				return nil, fmt.Errorf("%w: sum aggregate requires valid property %q", ErrInvalidInput, sp.Property)
			}
			compiled = append(compiled, compiledProjectionAgg{
				alias: alias,
				op:    op,
				expr:  fmt.Sprintf("COALESCE(SUM(fdbase_jsonb_num(p.payload_jsonb -> '%s'))::double precision, 0.0)", prop),
			})
		case "avg":
			if !reFilterFieldKey.MatchString(prop) {
				return nil, fmt.Errorf("%w: avg aggregate requires valid property %q", ErrInvalidInput, sp.Property)
			}
			compiled = append(compiled, compiledProjectionAgg{
				alias: alias,
				op:    op,
				expr:  fmt.Sprintf("AVG(fdbase_jsonb_num(p.payload_jsonb -> '%s'))::double precision", prop),
			})
		case "min":
			if !reFilterFieldKey.MatchString(prop) {
				return nil, fmt.Errorf("%w: min aggregate requires valid property %q", ErrInvalidInput, sp.Property)
			}
			compiled = append(compiled, compiledProjectionAgg{
				alias: alias,
				op:    op,
				expr:  fmt.Sprintf("MIN(fdbase_jsonb_num(p.payload_jsonb -> '%s'))::double precision", prop),
			})
		case "max":
			if !reFilterFieldKey.MatchString(prop) {
				return nil, fmt.Errorf("%w: max aggregate requires valid property %q", ErrInvalidInput, sp.Property)
			}
			compiled = append(compiled, compiledProjectionAgg{
				alias: alias,
				op:    op,
				expr:  fmt.Sprintf("MAX(fdbase_jsonb_num(p.payload_jsonb -> '%s'))::double precision", prop),
			})
		default:
			return nil, fmt.Errorf("%w: unsupported aggregate op %q", ErrInvalidInput, sp.Op)
		}
	}
	return compiled, nil
}

func emptyProjectionAggregateValues(compiled []compiledProjectionAgg) map[string]any {
	vals := make(map[string]any, len(compiled))
	for _, c := range compiled {
		switch c.op {
		case "count":
			vals[c.alias] = int64(0)
		case "sum":
			vals[c.alias] = 0.0
		default:
			vals[c.alias] = nil
		}
	}
	return vals
}

// AggregateProjections executes SQL-pushed COUNT/SUM/AVG/MIN/MAX (and optional GROUP BY) directly
// in PostgreSQL 17 using fdbase_jsonb_num + OSPWhereSQL + FilterWhereSQL in a single round-trip.
func (s *Service) AggregateProjections(ctx context.Context, filter ProjectionAggregateFilter) (*ProjectionAggregateResult, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	compiled, err := compileProjectionAggregateSpecs(filter.Aggregates)
	if err != nil {
		return nil, err
	}
	if len(filter.GroupBy) > maxProjectionGroupBy {
		return nil, fmt.Errorf("%w: too many group_by properties (%d > %d)", ErrInvalidInput, len(filter.GroupBy), maxProjectionGroupBy)
	}
	groupCols := make([]string, 0, len(filter.GroupBy))
	for _, rawG := range filter.GroupBy {
		g := strings.TrimSpace(rawG)
		if !reFilterFieldKey.MatchString(g) {
			return nil, fmt.Errorf("%w: invalid group_by property %q", ErrInvalidInput, rawG)
		}
		groupCols = append(groupCols, g)
	}

	var cleanSpaces []string
	if strings.TrimSpace(filter.SpaceID) == "" && filter.AllowedSpaceIDs != nil {
		cleanSpaces = cleanUUIDSlice(filter.AllowedSpaceIDs)
		if len(cleanSpaces) == 0 {
			return &ProjectionAggregateResult{
				TotalRows: 0,
				Values:    emptyProjectionAggregateValues(compiled),
			}, nil
		}
	}

	whereClause, args, _, emptyMatch, err := buildProjectionWhereClause(projectionWhereInput{
		orgID:           filter.OrgID,
		spaceID:         filter.SpaceID,
		allowedSpaceIDs: cleanSpaces,
		connectorID:     filter.ConnectorID,
		connectorSlug:   filter.ConnectorSlug,
		sourceTable:     filter.SourceTable,
		includeDeleted:  filter.IncludeDeleted,
		filters:         filter.Filters,
		ospWhereSQL:     filter.OSPWhereSQL,
		ospWhereArgs:    filter.OSPWhereArgs,
		filterWhereSQL:  filter.FilterWhereSQL,
		filterWhereArgs: filter.FilterWhereArgs,
		extraWhereSQL:   filter.ExtraWhereSQL,
		extraWhereArgs:  filter.ExtraWhereArgs,
	})
	if err != nil {
		return nil, err
	}
	if emptyMatch {
		return &ProjectionAggregateResult{
			TotalRows: 0,
			Values:    emptyProjectionAggregateValues(compiled),
		}, nil
	}

	selectExprs := make([]string, 0, len(groupCols)+len(compiled)+1)
	groupExprs := make([]string, 0, len(groupCols))
	for _, g := range groupCols {
		var expr string
		if g == "source_pk" {
			expr = "p.source_pk"
		} else {
			expr = fmt.Sprintf("p.payload_jsonb ->> '%s'", g)
		}
		selectExprs = append(selectExprs, expr)
		groupExprs = append(groupExprs, expr)
	}
	selectExprs = append(selectExprs, "COUNT(*)::bigint")
	for _, c := range compiled {
		selectExprs = append(selectExprs, c.expr)
	}

	if len(groupCols) == 0 {
		q := fmt.Sprintf(`
			SELECT %s
			FROM connector_projections p
			JOIN connector_sources cs ON cs.id = p.connector_id
			WHERE %s
		`, strings.Join(selectExprs, ", "), whereClause)

		var totalRows int64
		dests := make([]any, 0, len(compiled)+1)
		dests = append(dests, &totalRows)
		intVals := make([]int64, len(compiled))
		floatVals := make([]*float64, len(compiled))
		for i, c := range compiled {
			if c.op == "count" {
				dests = append(dests, &intVals[i])
			} else {
				dests = append(dests, &floatVals[i])
			}
		}
		if err := s.pool.QueryRow(ctx, q, args...).Scan(dests...); err != nil {
			return nil, err
		}
		values := make(map[string]any, len(compiled))
		for i, c := range compiled {
			if c.op == "count" {
				values[c.alias] = intVals[i]
			} else if floatVals[i] != nil {
				values[c.alias] = *floatVals[i]
			} else if c.op == "sum" {
				values[c.alias] = 0.0
			} else {
				values[c.alias] = nil
			}
		}
		return &ProjectionAggregateResult{
			TotalRows: totalRows,
			Values:    values,
		}, nil
	}

	q := fmt.Sprintf(`
		SELECT %s
		FROM connector_projections p
		JOIN connector_sources cs ON cs.id = p.connector_id
		WHERE %s
		GROUP BY %s
		ORDER BY %s
	`, strings.Join(selectExprs, ", "), whereClause, strings.Join(groupExprs, ", "), strings.Join(groupExprs, ", "))

	rows, err := s.pool.Query(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var (
		totalRows int64
		groups    = make([]map[string]any, 0)
	)
	for rows.Next() {
		groupVals := make([]*string, len(groupCols))
		var bucketCount int64
		intVals := make([]int64, len(compiled))
		floatVals := make([]*float64, len(compiled))

		dests := make([]any, 0, len(groupCols)+len(compiled)+1)
		for i := range groupCols {
			dests = append(dests, &groupVals[i])
		}
		dests = append(dests, &bucketCount)
		for i, c := range compiled {
			if c.op == "count" {
				dests = append(dests, &intVals[i])
			} else {
				dests = append(dests, &floatVals[i])
			}
		}
		if err := rows.Scan(dests...); err != nil {
			return nil, err
		}
		totalRows += bucketCount
		bucket := make(map[string]any, len(groupCols)+len(compiled)+1)
		for i, g := range groupCols {
			if groupVals[i] != nil {
				bucket[g] = *groupVals[i]
			} else {
				bucket[g] = nil
			}
		}
		bucket["_count"] = bucketCount
		for i, c := range compiled {
			if c.op == "count" {
				bucket[c.alias] = intVals[i]
			} else if floatVals[i] != nil {
				bucket[c.alias] = *floatVals[i]
			} else if c.op == "sum" {
				bucket[c.alias] = 0.0
			} else {
				bucket[c.alias] = nil
			}
		}
		groups = append(groups, bucket)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return &ProjectionAggregateResult{
		TotalRows: totalRows,
		Values:    map[string]any{"count": totalRows},
		Groups:    groups,
	}, nil
}
