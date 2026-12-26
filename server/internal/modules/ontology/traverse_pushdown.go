package ontology

import (
	"context"
	"sort"
	"strings"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// canPushdownAggregatesCompiled reports whether all requested aggregates and OSP predicates
// can be faithfully executed inside PostgreSQL 17 without requiring full materialization
// (no formula properties, no non-nil default values, no synthesized-only primary key columns).
func canPushdownAggregatesCompiled(
	cot *CompiledObjectType,
	compiledOSP CompiledOSPSQL,
	aggs []AggregateSpec,
) bool {
	if cot == nil || len(aggs) == 0 {
		return false
	}
	if cot.Def.Backing.Kind != extsdk.BackingKindNativeTable {
		return false
	}
	// If OSP degraded to in-memory or references any formula/default property, SQL alone cannot evaluate it faithfully.
	if compiledOSP.DegradedInMemory {
		return false
	}
	if cot.HasOSP && !compiledOSP.AlwaysTrue {
		for _, prop := range compiledOSP.ReferencedProps {
			pd, ok := cot.PropsByKey[prop]
			if !ok || pd.Type == extsdk.PropTypeFormula || pd.Default != nil || prop == "_record_id" {
				return false
			}
		}
	}
	for _, sp := range aggs {
		op := strings.ToLower(strings.TrimSpace(sp.Op))
		switch op {
		case "count", "sum", "avg", "min", "max":
		default:
			return false
		}
		prop := strings.TrimSpace(sp.Property)
		if prop == "" {
			if op != "count" {
				return false
			}
			continue
		}
		pd, ok := cot.PropsByKey[prop]
		if !ok || pd.Type == extsdk.PropTypeFormula || pd.Default != nil || prop == "_record_id" || !extsdk.IsValidOntologyIdent(prop) {
			return false
		}
		// PrimaryKey may exist only in table_records.id rather than JSONB data.
		if cot.Def.PrimaryKey != "" && prop == cot.Def.PrimaryKey {
			return false
		}
	}
	return true
}

// tryAggregateSQLPushdown executes SQL-pushed COUNT/SUM/AVG/MIN/MAX in 1 PG17 RTT (zero 50k cap)
// and pairs it with a single indexed LIMIT/OFFSET page fetch (with mandatory in-memory 0-alloc OSP check).
func (s *Service) tryAggregateSQLPushdown(
	ctx context.Context,
	spaceID, spaceSlug, namespace string,
	cot *CompiledObjectType,
	ospPred compiledPolicyPred,
	pspPlan *compiledPSPPlan,
	compiledOSP CompiledOSPSQL,
	pushedFilters []FilterClause,
	filterSQL string,
	filterArgs []any,
	allFilters []FilterClause,
	sorts []SortSpec,
	aggs []AggregateSpec,
	limit, offset int,
) (*QueryObjectsResult, bool, error) {
	nativeTbl, _, _, _, _ := s.getBackends()
	aggregator, ok := nativeTbl.(contracts.RowAggregator)
	if !ok || aggregator == nil {
		return nil, false, nil
	}

	reqSpecs := make([]contracts.PushdownAggregateSpec, len(aggs))
	for i, sp := range aggs {
		reqSpecs[i] = contracts.PushdownAggregateSpec{
			Alias:    sp.Alias,
			Op:       sp.Op,
			Property: sp.Property,
		}
	}

	aggRes, err := aggregator.AggregateRows(ctx, spaceID, cot.Def.Backing.TableSlug, contracts.PushdownAggregateRequest{
		SpaceSlug:       spaceSlug,
		OSPWhereSQL:     compiledOSP.SQL,
		OSPWhereArgs:    compiledOSP.Args,
		FilterWhereSQL:  filterSQL,
		FilterWhereArgs: filterArgs,
		Aggregates:      reqSpecs,
	})
	if err != nil {
		return nil, false, err
	}
	if aggRes == nil || !aggRes.Pushed {
		return nil, false, nil
	}

	// Short-circuit: 0 matching rows -> ZERO extra page fetch RTT!
	if aggRes.Total == 0 {
		return &QueryObjectsResult{
			OntologyURI:  extsdk.FormatOntologyURI(namespace, cot.Def.ID),
			Namespace:    namespace,
			ObjectType:   cot.Def.ID,
			BackingKind:  string(cot.Def.Backing.Kind),
			Items:        []ObjectInstance{},
			Total:        0,
			HasMore:      false,
			Aggregations: aggRes.Aggregations,
		}, true, nil
	}

	// Fetch only the requested page using SQL pushdown with SkipTotal=true (exact total already known).
	pageRes, handled, err := s.tryPagedSQLPushdown(
		ctx, spaceID, spaceSlug, namespace,
		cot, ospPred, pspPlan, compiledOSP,
		pushedFilters, filterSQL, filterArgs, allFilters,
		sorts, limit, offset, true,
	)
	if err != nil {
		return nil, false, err
	}
	if !handled || pageRes == nil {
		return nil, false, nil
	}

	pageRes.Total = aggRes.Total
	pageRes.HasMore = offset+len(pageRes.Items) < aggRes.Total
	pageRes.Aggregations = aggRes.Aggregations
	return pageRes, true, nil
}

// fetchAuthorizedRowsByKeys executes an indexed semi-join key lookup (`WHERE id = ANY($1)` or
// `WHERE fdbase_jsonb_text(col -> key) = ANY($1)`) via the L2 KeyLookupBackend SPI,
// ALWAYS enforcing defense-in-depth in-memory compiled OSP on every returned row.
// Returns (rows, true, nil) when handled by semi-join pushdown, or (nil, false, nil) to fall back.
func (s *Service) fetchAuthorizedRowsByKeys(
	ctx context.Context,
	spaceID, spaceSlug string,
	principal extsdk.Principal,
	cot *CompiledObjectType,
	keyProperty string,
	keys []string,
	limit int,
) ([]authorizedRow, bool, error) {
	if cot == nil || len(keys) == 0 {
		return []authorizedRow{}, true, nil
	}

	// If keyProperty is a formula or has a non-nil default, SQL JSONB lookup might miss synthesized values.
	if keyProperty != "" {
		pd, ok := cot.PropsByKey[keyProperty]
		if !ok || pd.Type == extsdk.PropTypeFormula || pd.Default != nil || keyProperty == "_record_id" {
			return nil, false, nil
		}
	}

	storageInfo := s.inspectNativeTableStorage(ctx, spaceID, cot.Def)
	compiledOSP, _, _, _, _, alwaysEmpty, err := compileQueryPushdownCompiled(cot, principal, nil, storageInfo)
	if err != nil {
		return nil, false, err
	}
	if alwaysEmpty {
		return []authorizedRow{}, true, nil
	}
	if compiledOSP.DegradedInMemory && limit > 0 {
		// Cannot apply a SQL LIMIT before in-memory OSP filtering without risking false truncation.
		return nil, false, nil
	}
	ospPred := compileOSPForRequest(cot, principal)
	if ospPred.err != nil {
		return nil, false, ospPred.err
	}
	if ospPred.isConst && !ospPred.constVal {
		return []authorizedRow{}, true, nil
	}

	objDef := cot.Def
	nativeTbl, _, extProj, _, _ := s.getBackends()

	req := contracts.PushdownKeysRequest{
		SpaceSlug:      spaceSlug,
		KeyProperty:    keyProperty,
		PrimaryKeyProp: objDef.PrimaryKey,
		Keys:           keys,
		OSPWhereSQL:    compiledOSP.SQL,
		OSPWhereArgs:   compiledOSP.Args,
		Limit:          limit,
	}

	var backingRows []BackingRecord
	switch objDef.Backing.Kind {
	case extsdk.BackingKindNativeTable:
		lookup, ok := nativeTbl.(contracts.KeyLookupBackend)
		if !ok || lookup == nil {
			return nil, false, nil
		}
		rows, lErr := lookup.QueryByKeys(ctx, spaceID, objDef.Backing.TableSlug, req)
		if lErr != nil {
			return nil, false, lErr
		}
		backingRows = make([]BackingRecord, len(rows))
		for i, r := range rows {
			backingRows[i] = BackingRecord{
				ID:         r.ID,
				BackingURI: r.BackingURI,
				Properties: r.Properties,
				UpdatedAt:  r.UpdatedAt,
			}
		}

	case extsdk.BackingKindExternalProjection:
		lookup, ok := extProj.(KeyLookupExternalProjectionBackend)
		if !ok || lookup == nil {
			return nil, false, nil
		}
		var lErr error
		backingRows, lErr = lookup.QueryProjectionsByKeys(ctx, spaceID, objDef.Backing.Connector, objDef.Backing.SourceTable, req)
		if lErr != nil {
			return nil, false, lErr
		}

	default:
		return nil, false, nil
	}

	needOSP := !(ospPred.isConst && ospPred.constVal)
	out := make([]authorizedRow, 0, len(backingRows))
	for _, br := range backingRows {
		props := normalizeObjectPropertiesCompiled(cot, br)
		// Defense-in-depth: ALWAYS re-evaluate principal-folded OSP in memory even after SQL pushdown.
		if needOSP {
			allowed, pErr := ospPred.Eval(props)
			if pErr != nil || !allowed {
				continue
			}
		}
		out = append(out, authorizedRow{
			id:         extractObjectID(objDef, br, props),
			backingURI: br.BackingURI,
			props:      props,
			lineage:    br.Lineage,
			updatedAt:  br.UpdatedAt,
		})
	}
	return out, true, nil
}

// ensureSchemaBackingIndexes best-effort requests partial B-Tree expression indexes on native_table
// backing stores for OSP-referenced properties, LinkType join keys, and PrimaryKeys.
func (s *Service) ensureSchemaBackingIndexes(ctx context.Context, spaceID string, compiled *CompiledOntology) {
	if s == nil || compiled == nil {
		return
	}
	nativeTbl, _, _, _, _ := s.getBackends()
	ensurer, ok := nativeTbl.(contracts.IndexEnsurer)
	if !ok || ensurer == nil {
		return
	}

	keysByObj := make(map[string]map[string]struct{}, len(compiled.Objects))
	addKey := func(objID, prop string) {
		prop = strings.TrimSpace(prop)
		if prop == "" || prop == "_record_id" || !extsdk.IsValidOntologyIdent(prop) {
			return
		}
		cot, exists := compiled.Objects[objID]
		if !exists || cot.Def.Backing.Kind != extsdk.BackingKindNativeTable {
			return
		}
		if pd, ok := cot.PropsByKey[prop]; ok && pd.Type == extsdk.PropTypeFormula {
			return
		}
		set := keysByObj[objID]
		if set == nil {
			set = make(map[string]struct{})
			keysByObj[objID] = set
		}
		set[prop] = struct{}{}
	}

	for objID, cot := range compiled.Objects {
		if cot.Def.Backing.Kind != extsdk.BackingKindNativeTable {
			continue
		}
		if cot.Def.PrimaryKey != "" {
			addKey(objID, cot.Def.PrimaryKey)
		}
		if cot.HasOSP && cot.RowFilterAST != nil {
			for _, prop := range collectPolicyObjectProps(cot.RowFilterAST) {
				addKey(objID, prop)
			}
		}
	}
	for _, lt := range compiled.Links {
		if lt.Join != nil {
			addKey(lt.From, lt.Join.FromProperty)
			addKey(lt.To, lt.Join.ToProperty)
		}
	}

	for objID, keySet := range keysByObj {
		cot := compiled.Objects[objID]
		if cot == nil || cot.Def.Backing.TableSlug == "" || len(keySet) == 0 {
			continue
		}
		keys := make([]string, 0, len(keySet))
		for k := range keySet {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		_ = ensurer.EnsurePropertyIndexes(ctx, spaceID, cot.Def.Backing.TableSlug, keys)
	}
}

func collectPolicyObjectProps(node polNode) []string {
	seen := make(map[string]struct{})
	var walk func(n polNode)
	walk = func(n polNode) {
		switch x := n.(type) {
		case *polPathNode:
			if x.root == "object" && len(x.segs) == 1 {
				seen[x.segs[0]] = struct{}{}
			}
		case *polNotNode:
			walk(x.inner)
		case *polLogicNode:
			walk(x.left)
			walk(x.right)
		case *polCmpNode:
			walk(x.left)
			walk(x.right)
		case *polListNode:
			for _, item := range x.items {
				walk(item)
			}
		}
	}
	walk(node)
	out := make([]string, 0, len(seen))
	for k := range seen {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}
