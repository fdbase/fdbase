package ontology

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"strings"
	"sync"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// QueryInterface executes a polymorphic semantic query fanned out concurrently across every
// ObjectType implementing in.Interface (covering native_table, vfs_asset, external_projection,
// and wire_provider backing sources). Each source independently enforces OSP row filtering and
// PSP property masking BEFORE projecting properties onto the Interface contract and applying
// unified sorting, aggregations, and pagination.
func (s *Service) QueryInterface(
	ctx context.Context,
	spaceID, spaceSlug string,
	principal extsdk.Principal,
	in QueryInterfaceInput,
) (*QueryInterfaceResult, error) {
	ifaceID := strings.TrimSpace(in.Interface)
	if ifaceID == "" {
		return nil, fmt.Errorf("%w: interface is required", ErrInvalidInput)
	}

	type fanoutTarget struct {
		schema   *extsdk.OntologySchema
		ifaceDef extsdk.InterfaceDef
		objDef   extsdk.ObjectTypeDef
	}

	var targets []fanoutTarget
	allowedIfaceProps := make(map[string]struct{})
	ns := strings.TrimSpace(in.Namespace)
	if ns != "" {
		rec, err := s.GetSchema(ctx, spaceID, ns)
		if err != nil {
			return nil, err
		}
		ifaceDef, ok := findInterface(&rec.Effective, ifaceID)
		if !ok {
			return nil, fmt.Errorf("%w: interface %q not found in namespace %q", ErrNotFound, ifaceID, ns)
		}
		for _, p := range ifaceDef.Properties {
			allowedIfaceProps[p] = struct{}{}
		}
		for _, objDef := range rec.Effective.ObjectTypes {
			if objectImplementsInterface(objDef, ifaceDef.ID) {
				targets = append(targets, fanoutTarget{
					schema:   &rec.Effective,
					ifaceDef: ifaceDef,
					objDef:   objDef,
				})
			}
		}
	} else {
		schemas, err := s.ListSchemas(ctx, spaceID)
		if err != nil {
			return nil, err
		}
		for i := range schemas {
			eff := schemas[i].Effective
			ifaceDef, ok := findInterface(&eff, ifaceID)
			if !ok {
				continue
			}
			for _, p := range ifaceDef.Properties {
				allowedIfaceProps[p] = struct{}{}
			}
			for _, objDef := range eff.ObjectTypes {
				if objectImplementsInterface(objDef, ifaceDef.ID) {
					schemaCopy := eff
					targets = append(targets, fanoutTarget{
						schema:   &schemaCopy,
						ifaceDef: ifaceDef,
						objDef:   objDef,
					})
				}
			}
		}
		if len(allowedIfaceProps) == 0 {
			return &QueryInterfaceResult{
				Namespace:   ns,
				Interface:   ifaceID,
				ObjectTypes: []string{},
				Items:       []ObjectInstance{},
				Total:       0,
				HasMore:     false,
			}, nil
		}
	}

	// Validate query predicates/sorts/aggregates against declared Interface properties.
	for _, flt := range in.Filters {
		if flt.Property != "" {
			if _, ok := allowedIfaceProps[flt.Property]; !ok {
				return nil, fmt.Errorf("%w: filter property %q is not declared on interface %q", ErrInvalidInput, flt.Property, ifaceID)
			}
		}
	}
	for _, sp := range in.Sort {
		if sp.Property != "" {
			if _, ok := allowedIfaceProps[sp.Property]; !ok {
				return nil, fmt.Errorf("%w: sort property %q is not declared on interface %q", ErrInvalidInput, sp.Property, ifaceID)
			}
		}
	}
	for _, agg := range in.Aggregates {
		if agg.Property != "" {
			if _, ok := allowedIfaceProps[agg.Property]; !ok {
				return nil, fmt.Errorf("%w: aggregate property %q is not declared on interface %q", ErrInvalidInput, agg.Property, ifaceID)
			}
		}
	}

	limit, offset := clampQueryPage(in.Limit, in.Offset)

	objTypeIDs := make([]string, 0, len(targets))
	for _, t := range targets {
		objTypeIDs = append(objTypeIDs, t.objDef.ID)
	}
	sort.Strings(objTypeIDs)

	if len(targets) == 0 {
		var aggs map[string]any
		if len(in.Aggregates) > 0 {
			aggs = computeAggregations(nil, in.Aggregates)
		}
		return &QueryInterfaceResult{
			Namespace:    ns,
			Interface:    ifaceID,
			ObjectTypes:  objTypeIDs,
			Items:        []ObjectInstance{},
			Total:        0,
			HasMore:      false,
			Aggregations: aggs,
		}, nil
	}

	type projectedEntry struct {
		inst ObjectInstance
		row  authorizedRow
	}
	type sourceResult struct {
		objID   string
		entries []projectedEntry
		err     error
	}

	runSource := func(t fanoutTarget) sourceResult {
		// Pre-query PSP check: reject filtering, sorting, or aggregating on any PSP-restricted mapped property.
		for _, agg := range in.Aggregates {
			if agg.Property != "" {
				mapped := resolveInterfacePropKey(t.objDef, t.ifaceDef.ID, agg.Property)
				if !IsPropertyAllowedForPrincipal(t.objDef, principal, nil, mapped) {
					return sourceResult{objID: t.objDef.ID, err: fmt.Errorf("%w: cannot aggregate restricted property %q on %q", ErrForbidden, agg.Property, t.objDef.ID)}
				}
			}
		}
		translatedFilters := make([]FilterClause, 0, len(in.Filters))
		for _, flt := range in.Filters {
			mapped := resolveInterfacePropKey(t.objDef, t.ifaceDef.ID, flt.Property)
			if flt.Property != "" && !IsPropertyAllowedForPrincipal(t.objDef, principal, nil, mapped) {
				return sourceResult{objID: t.objDef.ID, err: fmt.Errorf("%w: cannot filter on restricted property %q on %q", ErrForbidden, flt.Property, t.objDef.ID)}
			}
			translatedFilters = append(translatedFilters, FilterClause{
				Property: mapped,
				Op:       flt.Op,
				Value:    flt.Value,
			})
		}
		for _, sp := range in.Sort {
			if sp.Property != "" {
				mapped := resolveInterfacePropKey(t.objDef, t.ifaceDef.ID, sp.Property)
				if !IsPropertyAllowedForPrincipal(t.objDef, principal, nil, mapped) {
					return sourceResult{objID: t.objDef.ID, err: fmt.Errorf("%w: cannot sort on restricted property %q on %q", ErrForbidden, sp.Property, t.objDef.ID)}
				}
			}
		}

		storageInfo := s.inspectNativeTableStorage(ctx, spaceID, t.objDef)
		compiledSchema := compileOntologySchema(t.schema)
		cot := compiledSchema.Objects[t.objDef.ID]
		compiledOSP, filterSQL, filterArgs, pushedFilters, _, alwaysEmpty, err := compileQueryPushdownCompiled(cot, principal, translatedFilters, storageInfo)
		if err != nil {
			return sourceResult{objID: t.objDef.ID, err: err}
		}
		if alwaysEmpty {
			return sourceResult{objID: t.objDef.ID}
		}
		ospPred := compileOSPForRequest(cot, principal)
		if ospPred.err != nil {
			return sourceResult{objID: t.objDef.ID, err: ospPred.err}
		}
		if ospPred.isConst && !ospPred.constVal {
			return sourceResult{objID: t.objDef.ID}
		}
		rawRows, err := s.fetchAuthorizedRowsWithPushdown(ctx, spaceID, spaceSlug, principal, t.schema.Namespace, cot, ospPred, compiledOSP, pushedFilters, filterSQL, filterArgs)
		if err != nil {
			return sourceResult{objID: t.objDef.ID, err: err}
		}

		pspPlan := compilePSPPlan(cot, principal)
		entries := make([]projectedEntry, 0, len(rawRows))
		for _, row := range rawRows {
			if !matchesAllFilters(row.props, translatedFilters) {
				continue
			}
			// Build full ObjectInstance (applies deterministic PSP masking per source ObjectType).
			inst := buildObjectInstanceWithPlan(spaceSlug, t.schema.Namespace, t.objDef, &pspPlan, row, true)
			// Project strictly onto the Interface's declared property contract using masked values.
			ifaceProps := make(map[string]any, len(t.ifaceDef.Properties))
			for _, ifaceProp := range t.ifaceDef.Properties {
				mapped := resolveInterfacePropKey(t.objDef, t.ifaceDef.ID, ifaceProp)
				if val, exists := inst.Properties[mapped]; exists {
					ifaceProps[ifaceProp] = val
				}
			}
			inst.Properties = ifaceProps
			entries = append(entries, projectedEntry{
				inst: inst,
				row: authorizedRow{
					id:         inst.Namespace + ":" + inst.ObjectType + ":" + inst.ID,
					backingURI: inst.BackingURI,
					props:      ifaceProps,
					lineage:    inst.Lineage,
					updatedAt:  inst.UpdatedAt,
				},
			})
		}
		return sourceResult{objID: t.objDef.ID, entries: entries}
	}

	results := make([]sourceResult, len(targets))
	if len(targets) == 1 {
		results[0] = runSource(targets[0])
	} else {
		var wg sync.WaitGroup
		for i, t := range targets {
			wg.Add(1)
			go func(idx int, tgt fanoutTarget) {
				defer wg.Done()
				results[idx] = runSource(tgt)
			}(i, t)
		}
		wg.Wait()
	}

	var (
		merged        []projectedEntry
		partialErrors map[string]string
		firstErr      error
		successCount  int
	)
	for _, r := range results {
		if r.err != nil {
			// Security/policy violations are always fail-closed across the entire fan-out.
			if errors.Is(r.err, ErrForbidden) || errors.Is(r.err, ErrPolicyViolation) {
				return nil, r.err
			}
			if firstErr == nil {
				firstErr = r.err
			}
			if partialErrors == nil {
				partialErrors = make(map[string]string)
			}
			partialErrors[r.objID] = r.err.Error()
			continue
		}
		successCount++
		merged = append(merged, r.entries...)
	}
	if successCount == 0 && firstErr != nil {
		return nil, firstErr
	}

	var aggs map[string]any
	if len(in.Aggregates) > 0 {
		aggRows := make([]authorizedRow, len(merged))
		for i, m := range merged {
			aggRows[i] = m.row
		}
		aggs = computeAggregations(aggRows, in.Aggregates)
	}

	// Unified deterministic sort across all fan-out sources.
	sort.SliceStable(merged, func(i, j int) bool {
		for _, sp := range in.Sort {
			cmp, ok := policyCompareOrdered(merged[i].inst.Properties[sp.Property], merged[j].inst.Properties[sp.Property])
			if !ok || cmp == 0 {
				continue
			}
			if sp.Desc {
				return cmp > 0
			}
			return cmp < 0
		}
		if merged[i].inst.Namespace != merged[j].inst.Namespace {
			return merged[i].inst.Namespace < merged[j].inst.Namespace
		}
		if merged[i].inst.ObjectType != merged[j].inst.ObjectType {
			return merged[i].inst.ObjectType < merged[j].inst.ObjectType
		}
		return merged[i].inst.ID < merged[j].inst.ID
	})

	total, end := sliceBounds(len(merged), &offset, limit)
	page := merged[offset:end]
	items := make([]ObjectInstance, 0, len(page))
	for _, p := range page {
		items = append(items, p.inst)
	}

	return &QueryInterfaceResult{
		Namespace:     ns,
		Interface:     ifaceID,
		ObjectTypes:   objTypeIDs,
		Items:         items,
		Total:         total,
		HasMore:       end < total,
		Aggregations:  aggs,
		PartialErrors: partialErrors,
	}, nil
}

func findInterface(schema *extsdk.OntologySchema, id string) (extsdk.InterfaceDef, bool) {
	if schema == nil {
		return extsdk.InterfaceDef{}, false
	}
	for _, iface := range schema.Interfaces {
		if iface.ID == id {
			return iface, true
		}
	}
	return extsdk.InterfaceDef{}, false
}

func objectImplementsInterface(obj extsdk.ObjectTypeDef, ifaceID string) bool {
	for _, impl := range obj.Implements {
		if impl == ifaceID {
			return true
		}
	}
	return false
}

func resolveInterfacePropKey(obj extsdk.ObjectTypeDef, ifaceID, ifaceProp string) string {
	if obj.InterfaceMappings != nil {
		if m, ok := obj.InterfaceMappings[ifaceID]; ok {
			if mapped, exists := m[ifaceProp]; exists && strings.TrimSpace(mapped) != "" {
				return mapped
			}
		}
	}
	return ifaceProp
}
