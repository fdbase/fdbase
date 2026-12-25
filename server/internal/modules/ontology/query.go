package ontology

import (
	"context"
	"errors"
	"fmt"
	"math"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/expr-lang/expr"
	"github.com/expr-lang/expr/ast"
	"github.com/expr-lang/expr/parser"
	"github.com/expr-lang/expr/vm"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// QueryObjects executes a unified semantic query across native_table, vfs_asset, or external_projection
// backing sources, enforcing OSP row filtering, formula evaluation, structured filters/sorting/aggregations,
// and deterministic PSP property masking before returning canonical fdb:// ObjectInstances.
func (s *Service) QueryObjects(
	ctx context.Context,
	spaceID, spaceSlug string,
	principal extsdk.Principal,
	in QueryObjectsInput,
) (*QueryObjectsResult, error) {
	rec, err := s.GetSchema(ctx, spaceID, in.Namespace)
	if err != nil {
		return nil, err
	}
	objDef, ok := findObjectType(&rec.Effective, in.ObjectType)
	if !ok {
		return nil, fmt.Errorf("%w: objectType %q not found in namespace %q", ErrNotFound, in.ObjectType, in.Namespace)
	}

	// Reject aggregations, filters, and sort specs targeting PSP-restricted properties BEFORE touching backing data.
	for _, agg := range in.Aggregates {
		if agg.Property != "" && !IsPropertyAllowedForPrincipal(objDef, principal, nil, agg.Property) {
			return nil, fmt.Errorf("%w: cannot aggregate restricted property %q", ErrForbidden, agg.Property)
		}
	}
	for _, flt := range in.Filters {
		if flt.Property != "" && !IsPropertyAllowedForPrincipal(objDef, principal, nil, flt.Property) {
			return nil, fmt.Errorf("%w: cannot filter on restricted property %q", ErrForbidden, flt.Property)
		}
	}
	for _, sp := range in.Sort {
		if sp.Property != "" && !IsPropertyAllowedForPrincipal(objDef, principal, nil, sp.Property) {
			return nil, fmt.Errorf("%w: cannot sort on restricted property %q", ErrForbidden, sp.Property)
		}
	}

	limit := in.Limit
	if limit <= 0 {
		limit = defaultQueryLimit
	}
	if limit > maxQueryLimit {
		limit = maxQueryLimit
	}
	offset := in.Offset
	if offset < 0 {
		offset = 0
	}

	// Compile OSP + pushable Filters to SQL so DB engines filter/sort/paginate without scanning 50,000 rows into memory.
	compiledOSP, filterSQL, filterArgs, pushedFilters, remainingFilters, alwaysEmpty, err := compileQueryPushdown(objDef, principal, in.Filters)
	if err != nil {
		return nil, err
	}
	if alwaysEmpty {
		var aggs map[string]any
		if len(in.Aggregates) > 0 {
			aggs = computeAggregations(nil, in.Aggregates)
		}
		return &QueryObjectsResult{
			OntologyURI:  extsdk.FormatOntologyURI(in.Namespace, objDef.ID),
			Namespace:    in.Namespace,
			ObjectType:   objDef.ID,
			BackingKind:  string(objDef.Backing.Kind),
			Items:        []ObjectInstance{},
			Total:        0,
			HasMore:      false,
			Aggregations: aggs,
		}, nil
	}

	// Fast-path: single-query SQL pushdown of Filter + Sort + Limit + Offset when no aggregations
	// or unpushable formula/default filters/sorts require full materialization.
	if len(in.Aggregates) == 0 && len(remainingFilters) == 0 && canPushdownSortSpecs(objDef, in.Sort) {
		if res, handled, pErr := s.tryPagedSQLPushdown(ctx, spaceID, spaceSlug, principal, in.Namespace, objDef, compiledOSP, pushedFilters, filterSQL, filterArgs, in.Filters, in.Sort, limit, offset); pErr != nil {
			return nil, pErr
		} else if handled {
			return res, nil
		}
	}

	rawRows, err := s.fetchAuthorizedRowsWithPushdown(ctx, spaceID, spaceSlug, principal, &rec.Effective, objDef, compiledOSP, pushedFilters, filterSQL, filterArgs)
	if err != nil {
		return nil, err
	}

	filtered := make([]authorizedRow, 0, len(rawRows))
	for _, row := range rawRows {
		if matchesAllFilters(row.props, in.Filters) {
			filtered = append(filtered, row)
		}
	}

	// Compute aggregations over ALL OSP-authorized & query-filtered rows (before pagination).
	var aggs map[string]any
	if len(in.Aggregates) > 0 {
		aggs = computeAggregations(filtered, in.Aggregates)
	}

	// Sort deterministically.
	if len(in.Sort) > 0 {
		sortAuthorizedRows(filtered, in.Sort)
	} else {
		sort.SliceStable(filtered, func(i, j int) bool {
			return filtered[i].id < filtered[j].id
		})
	}

	total := len(filtered)
	if offset > total {
		offset = total
	}
	end := offset + limit
	if end > total {
		end = total
	}
	page := filtered[offset:end]

	items := make([]ObjectInstance, 0, len(page))
	for _, row := range page {
		items = append(items, buildObjectInstance(spaceSlug, in.Namespace, objDef, principal, row))
	}

	return &QueryObjectsResult{
		OntologyURI:  extsdk.FormatOntologyURI(in.Namespace, objDef.ID),
		Namespace:    in.Namespace,
		ObjectType:   objDef.ID,
		BackingKind:  string(objDef.Backing.Kind),
		Items:        items,
		Total:        total,
		HasMore:      end < total,
		Aggregations: aggs,
	}, nil
}

// GetObject fetches a single object instance by ID or primary key, strictly enforcing OSP (fail-closed)
// and PSP masking prior to returning.
func (s *Service) GetObject(
	ctx context.Context,
	spaceID, spaceSlug string,
	principal extsdk.Principal,
	namespace, objectType, objectID string,
) (*ObjectInstance, error) {
	rec, err := s.GetSchema(ctx, spaceID, namespace)
	if err != nil {
		return nil, err
	}
	objDef, ok := findObjectType(&rec.Effective, objectType)
	if !ok {
		return nil, fmt.Errorf("%w: objectType %q not found in namespace %q", ErrNotFound, objectType, namespace)
	}
	row, err := s.fetchSingleAuthorizedRow(ctx, spaceID, spaceSlug, principal, namespace, objDef, objectID)
	if err != nil {
		return nil, err
	}
	inst := buildObjectInstance(spaceSlug, namespace, objDef, principal, *row)
	return &inst, nil
}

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

	limit := in.Limit
	if limit <= 0 {
		limit = defaultQueryLimit
	}
	if limit > maxQueryLimit {
		limit = maxQueryLimit
	}
	offset := in.Offset
	if offset < 0 {
		offset = 0
	}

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

		compiledOSP, filterSQL, filterArgs, pushedFilters, _, alwaysEmpty, err := compileQueryPushdown(t.objDef, principal, translatedFilters)
		if err != nil {
			return sourceResult{objID: t.objDef.ID, err: err}
		}
		if alwaysEmpty {
			return sourceResult{objID: t.objDef.ID}
		}
		rawRows, err := s.fetchAuthorizedRowsWithPushdown(ctx, spaceID, spaceSlug, principal, t.schema, t.objDef, compiledOSP, pushedFilters, filterSQL, filterArgs)
		if err != nil {
			return sourceResult{objID: t.objDef.ID, err: err}
		}

		entries := make([]projectedEntry, 0, len(rawRows))
		for _, row := range rawRows {
			if !matchesAllFilters(row.props, translatedFilters) {
				continue
			}
			// Build full ObjectInstance (applies deterministic PSP masking per source ObjectType).
			inst := buildObjectInstance(spaceSlug, t.schema.Namespace, t.objDef, principal, row)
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

	total := len(merged)
	if offset > total {
		offset = total
	}
	end := offset + limit
	if end > total {
		end = total
	}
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

// TraverseLinks executes 1-hop or multi-hop typed LinkType traversal across backing sources
// (`join` and `link_table`), enforcing OSP + PSP on EVERY hop (zero cross-row or field leakage).
func (s *Service) TraverseLinks(
	ctx context.Context,
	spaceID, spaceSlug string,
	principal extsdk.Principal,
	in TraverseLinksInput,
) (*TraverseLinksResult, error) {
	rec, err := s.GetSchema(ctx, spaceID, in.Namespace)
	if err != nil {
		return nil, err
	}
	linkPath := in.LinkPath
	if len(linkPath) == 0 && strings.TrimSpace(in.LinkType) != "" {
		linkPath = []string{strings.TrimSpace(in.LinkType)}
	}
	if len(linkPath) == 0 {
		return nil, fmt.Errorf("%w: link_type or link_path is required", ErrInvalidInput)
	}
	if len(linkPath) > maxTraverseDepth {
		return nil, fmt.Errorf("%w: link_path depth %d exceeds max %d", ErrInvalidInput, len(linkPath), maxTraverseDepth)
	}

	// Validate the entire hop chain against schema before touching any backing data.
	hops := make([]extsdk.LinkTypeDef, 0, len(linkPath))
	for i, ltID := range linkPath {
		lt, ok := findLinkType(&rec.Effective, ltID)
		if !ok {
			return nil, fmt.Errorf("%w: linkType %q not found in namespace %q", ErrNotFound, ltID, in.Namespace)
		}
		if i > 0 && lt.From != hops[i-1].To {
			return nil, fmt.Errorf("%w: discontinuous link_path: %q ends at %q but %q starts at %q",
				ErrInvalidInput, hops[i-1].ID, hops[i-1].To, lt.ID, lt.From)
		}
		hops = append(hops, lt)
	}

	firstObj, ok := findObjectType(&rec.Effective, hops[0].From)
	if !ok {
		return nil, fmt.Errorf("%w: source objectType %q not found", ErrNotFound, hops[0].From)
	}

	// Load & OSP-filter starting objects.
	allStart, err := s.fetchAuthorizedRows(ctx, spaceID, spaceSlug, principal, &rec.Effective, firstObj)
	if err != nil {
		return nil, err
	}
	var currentRows []authorizedRow
	if len(in.FromIDs) > 0 {
		wantIDs := make(map[string]struct{}, len(in.FromIDs))
		for _, id := range in.FromIDs {
			wantIDs[id] = struct{}{}
		}
		for _, r := range allStart {
			if _, ok := wantIDs[r.id]; ok {
				currentRows = append(currentRows, r)
			}
		}
	} else {
		currentRows = allStart
	}

	var allEdges []LinkEdge
	curObjDef := firstObj

	for _, hop := range hops {
		toObj, ok := findObjectType(&rec.Effective, hop.To)
		if !ok {
			return nil, fmt.Errorf("%w: target objectType %q not found", ErrNotFound, hop.To)
		}
		targetRows, err := s.fetchAuthorizedRows(ctx, spaceID, spaceSlug, principal, &rec.Effective, toObj)
		if err != nil {
			return nil, err
		}

		nextMap := make(map[string]authorizedRow)
		var nextOrder []string

		storageKind := hop.Storage
		if storageKind == "" {
			storageKind = extsdk.LinkStorageJoin
		}

		switch storageKind {
		case extsdk.LinkStorageJoin:
			if hop.Join == nil {
				return nil, fmt.Errorf("%w: join linkType %q missing join predicate", ErrInvalidInput, hop.ID)
			}
			// Index target rows by join.toProperty value.
			targetByJoinVal := make(map[string][]authorizedRow, len(targetRows))
			for _, tr := range targetRows {
				if v, exists := tr.props[hop.Join.ToProperty]; exists && v != nil {
					key := fmt.Sprint(v)
					targetByJoinVal[key] = append(targetByJoinVal[key], tr)
				}
			}
			for _, fr := range currentRows {
				fv, exists := fr.props[hop.Join.FromProperty]
				if !exists || fv == nil {
					continue
				}
				matches := targetByJoinVal[fmt.Sprint(fv)]
				for _, tr := range matches {
					allEdges = append(allEdges, LinkEdge{
						LinkType: hop.ID,
						FromID:   fr.id,
						FromURI:  FormatObjectURI(spaceSlug, in.Namespace, curObjDef.ID, fr.id),
						ToID:     tr.id,
						ToURI:    FormatObjectURI(spaceSlug, in.Namespace, toObj.ID, tr.id),
					})
					if _, seen := nextMap[tr.id]; !seen {
						nextMap[tr.id] = tr
						nextOrder = append(nextOrder, tr.id)
					}
				}
			}

		case extsdk.LinkStorageLinkTable:
			fromIDs := make([]string, 0, len(currentRows))
			for _, fr := range currentRows {
				fromIDs = append(fromIDs, fr.id)
			}
			links, err := s.listLinkTableTargets(ctx, spaceID, in.Namespace, hop.ID, fromIDs)
			if err != nil {
				return nil, err
			}
			// Also gather optional collab backlinks if wired.
			_, _, _, collabLinks, _ := s.getBackends()
			targetByID := make(map[string]authorizedRow, len(targetRows))
			for _, tr := range targetRows {
				targetByID[tr.id] = tr
			}
			seenEdge := make(map[string]struct{})
			for _, l := range links {
				tr, ok := targetByID[l.ToObjectID]
				if !ok {
					continue // Target filtered out by OSP or missing.
				}
				ek := l.FromObjectID + "->" + l.ToObjectID
				if _, dup := seenEdge[ek]; dup {
					continue
				}
				seenEdge[ek] = struct{}{}
				allEdges = append(allEdges, LinkEdge{
					LinkType: hop.ID,
					FromID:   l.FromObjectID,
					FromURI:  FormatObjectURI(spaceSlug, in.Namespace, curObjDef.ID, l.FromObjectID),
					ToID:     tr.id,
					ToURI:    FormatObjectURI(spaceSlug, in.Namespace, toObj.ID, tr.id),
				})
				if _, seen := nextMap[tr.id]; !seen {
					nextMap[tr.id] = tr
					nextOrder = append(nextOrder, tr.id)
				}
			}
			if collabLinks != nil && len(currentRows) > 0 {
				fromURIs := make([]string, len(currentRows))
				for i, fr := range currentRows {
					fromURIs[i] = FormatObjectURI(spaceSlug, in.Namespace, curObjDef.ID, fr.id)
				}
				var linkedByFrom map[string][]string
				if batchCollab, ok := collabLinks.(BatchCollabLinkBackend); ok {
					var bErr error
					linkedByFrom, bErr = batchCollab.ListLinkedURIsBatch(ctx, spaceID, fromURIs, hop.ID)
					if bErr != nil {
						return nil, bErr
					}
				} else {
					linkedByFrom = make(map[string][]string, len(currentRows))
					for _, fromURI := range fromURIs {
						uris, lErr := collabLinks.ListLinkedURIs(ctx, spaceID, fromURI, hop.ID)
						if lErr != nil {
							return nil, lErr
						}
						linkedByFrom[fromURI] = uris
					}
				}
				for i, fr := range currentRows {
					fromURI := fromURIs[i]
					for _, rawTo := range linkedByFrom[fromURI] {
						parsed, pErr := extsdk.ParseURI(rawTo)
						if pErr != nil || parsed.Provider != ModuleSlug || parsed.Kind != toObj.ID {
							continue
						}
						_, toID, pErr := ParseObjectResourceID(parsed.ResourceID)
						if pErr != nil {
							continue
						}
						tr, ok := targetByID[toID]
						if !ok {
							continue
						}
						ek := fr.id + "->" + tr.id
						if _, dup := seenEdge[ek]; dup {
							continue
						}
						seenEdge[ek] = struct{}{}
						allEdges = append(allEdges, LinkEdge{
							LinkType: hop.ID,
							FromID:   fr.id,
							FromURI:  fromURI,
							ToID:     tr.id,
							ToURI:    FormatObjectURI(spaceSlug, in.Namespace, toObj.ID, tr.id),
						})
						if _, seen := nextMap[tr.id]; !seen {
							nextMap[tr.id] = tr
							nextOrder = append(nextOrder, tr.id)
						}
					}
				}
			}
		}

		nextRows := make([]authorizedRow, 0, len(nextOrder))
		for _, id := range nextOrder {
			nextRows = append(nextRows, nextMap[id])
		}
		currentRows = nextRows
		curObjDef = toObj
	}

	limit := in.Limit
	if limit <= 0 {
		limit = defaultQueryLimit
	}
	if limit > maxQueryLimit {
		limit = maxQueryLimit
	}
	if len(currentRows) > limit {
		currentRows = currentRows[:limit]
	}

	items := make([]ObjectInstance, 0, len(currentRows))
	for _, r := range currentRows {
		items = append(items, buildObjectInstance(spaceSlug, in.Namespace, curObjDef, principal, r))
	}
	if allEdges == nil {
		allEdges = []LinkEdge{}
	}

	return &TraverseLinksResult{
		Namespace:      in.Namespace,
		LinkPath:       linkPath,
		FromObjectType: firstObj.ID,
		ToObjectType:   curObjDef.ID,
		Items:          items,
		Edges:          allEdges,
	}, nil
}

// --- extsdk.ResourceResolver implementation for `fdb://<space>/ontology/<objectType>/<ns>:<id>` ---

// CanResolve reports whether uri belongs to the `ontology` provider.
func (s *Service) CanResolve(uri extsdk.ResourceURI) bool {
	return uri.Provider == ModuleSlug || uri.Provider == "ext:"+ModuleSlug
}

// ResolveResource resolves an `fdb://<space>/ontology/<objectType>/<ns>:<id>` URI with full OSP+PSP enforcement.
func (s *Service) ResolveResource(ctx context.Context, principal extsdk.Principal, uri extsdk.ResourceURI) (*extsdk.ResolvedResource, error) {
	ns, objID, err := ParseObjectResourceID(uri.ResourceID)
	if err != nil {
		return nil, err
	}
	_, _, spaces, _ := s.getGovBridges()
	if spaces == nil {
		return nil, ErrBackingUnavailable
	}
	spaceID, err := spaces.ResolveSpaceBySlug(ctx, principal.OrgID, uri.Space)
	if err != nil {
		return nil, err
	}
	if err := spaces.CheckSpacePermission(ctx, principal, spaceID, "read"); err != nil {
		return nil, err
	}
	inst, err := s.GetObject(ctx, spaceID, uri.Space, principal, ns, uri.Kind, objID)
	if err != nil {
		return nil, err
	}
	title := inst.Title
	if title == "" {
		title = inst.ObjectType + ":" + inst.ID
	}
	res := &extsdk.ResolvedResource{
		URI:       inst.URI,
		Title:     title,
		Kind:      inst.ObjectType,
		Provider:  ModuleSlug,
		SpaceSlug: uri.Space,
		Metadata: map[string]any{
			"ontology_uri": inst.OntologyURI,
			"namespace":    inst.Namespace,
			"object_type":  inst.ObjectType,
			"backing_kind": inst.BackingKind,
			"properties":   inst.Properties,
		},
	}
	if inst.UpdatedAt != nil {
		res.UpdatedAt = *inst.UpdatedAt
	}
	return res, nil
}

// --- Backing Fetching & OSP Evaluation ---

type authorizedRow struct {
	id         string
	backingURI string
	props      map[string]any
	lineage    *extsdk.RecordLineage
	updatedAt  *time.Time
}
func compileQueryPushdown(
	objDef extsdk.ObjectTypeDef,
	principal extsdk.Principal,
	filters []FilterClause,
) (compiledOSP CompiledOSPSQL, filterSQL string, filterArgs []any, pushedFilters []FilterClause, remainingFilters []FilterClause, alwaysEmpty bool, err error) {
	allowedProps := make(map[string]extsdk.PropertyDef, len(objDef.Properties))
	for _, p := range objDef.Properties {
		allowedProps[p.Key] = p
	}
	col := "data"
	if objDef.Backing.Kind == extsdk.BackingKindExternalProjection {
		col = "payload_jsonb"
	}
	if objDef.Policies != nil && strings.TrimSpace(objDef.Policies.RowFilter) != "" {
		compiledOSP, err = CompileOSPSQL(objDef.Policies.RowFilter, principal, allowedProps, col, 1)
		if err != nil {
			return CompiledOSPSQL{}, "", nil, nil, nil, false, err
		}
		if compiledOSP.AlwaysFalse {
			return compiledOSP, "", nil, nil, nil, true, nil
		}
	}
	if len(filters) > 0 && (objDef.Backing.Kind == extsdk.BackingKindNativeTable || objDef.Backing.Kind == extsdk.BackingKindExternalProjection) {
		var filterAlwaysFalse bool
		filterSQL, filterArgs, pushedFilters, remainingFilters, filterAlwaysFalse, err = CompileFiltersSQL(filters, objDef, col, 1)
		if err != nil {
			return CompiledOSPSQL{}, "", nil, nil, nil, false, err
		}
		if filterAlwaysFalse {
			return compiledOSP, filterSQL, filterArgs, pushedFilters, remainingFilters, true, nil
		}
	} else if len(filters) > 0 && objDef.Backing.Kind == extsdk.BackingKindWireProvider {
		// Push structured filter predicates down to the external wire_provider plugin as hints,
		// AND keep remainingFilters populated so host ALWAYS re-evaluates OSP/filters in memory.
		pushedFilters = append([]FilterClause(nil), filters...)
		remainingFilters = filters
	} else {
		remainingFilters = filters
	}
	return compiledOSP, filterSQL, filterArgs, pushedFilters, remainingFilters, false, nil
}

func canPushdownSortSpecs(objDef extsdk.ObjectTypeDef, sorts []SortSpec) bool {
	if len(sorts) == 0 {
		return true
	}
	propByKey := make(map[string]extsdk.PropertyDef, len(objDef.Properties))
	for _, pd := range objDef.Properties {
		propByKey[pd.Key] = pd
	}
	for _, sp := range sorts {
		pd, ok := propByKey[sp.Property]
		if !ok || pd.Type == extsdk.PropTypeFormula || pd.Default != nil || !extsdk.IsValidOntologyIdent(sp.Property) {
			return false
		}
		if sp.Property == "_record_id" {
			return false
		}
	}
	return true
}

func numericPropertyMap(objDef extsdk.ObjectTypeDef) map[string]bool {
	out := make(map[string]bool)
	for _, pd := range objDef.Properties {
		switch pd.Type {
		case extsdk.PropTypeNumber, extsdk.PropTypeInteger, extsdk.PropTypeCurrency, extsdk.PropTypePercent:
			out[pd.Key] = true
		}
	}
	return out
}

func (s *Service) tryPagedSQLPushdown(
	ctx context.Context,
	spaceID, spaceSlug string,
	principal extsdk.Principal,
	namespace string,
	objDef extsdk.ObjectTypeDef,
	compiledOSP CompiledOSPSQL,
	pushedFilters []FilterClause,
	filterSQL string,
	filterArgs []any,
	allFilters []FilterClause,
	sorts []SortSpec,
	limit, offset int,
) (*QueryObjectsResult, bool, error) {
	nativeTbl, _, extProj, _, _ := s.getBackends()
	var (
		page *BackingQueryPage
		err  error
	)
	switch objDef.Backing.Kind {
	case extsdk.BackingKindNativeTable:
		pagedTbl, ok := nativeTbl.(PagedNativeTableBackend)
		if !ok || pagedTbl == nil {
			return nil, false, nil
		}
		page, err = pagedTbl.QueryTablePage(ctx, spaceID, objDef.Backing.TableSlug, TableQueryRequest{
			SpaceSlug:       spaceSlug,
			OSPWhereSQL:     compiledOSP.SQL,
			OSPWhereArgs:    compiledOSP.Args,
			Filters:         pushedFilters,
			FilterWhereSQL:  filterSQL,
			FilterWhereArgs: filterArgs,
			Sort:            sorts,
			Limit:           limit,
			Offset:          offset,
		})
	case extsdk.BackingKindExternalProjection:
		pagedProj, ok := extProj.(PagedExternalProjectionBackend)
		if !ok || pagedProj == nil {
			return nil, false, nil
		}
		page, err = pagedProj.QueryProjectionsPage(ctx, spaceID, objDef.Backing.Connector, objDef.Backing.SourceTable, ProjectionQueryRequest{
			OSPWhereSQL:     compiledOSP.SQL,
			OSPWhereArgs:    compiledOSP.Args,
			Filters:         pushedFilters,
			FilterWhereSQL:  filterSQL,
			FilterWhereArgs: filterArgs,
			Sort:            sorts,
			NumericProps:    numericPropertyMap(objDef),
			Limit:           limit,
			Offset:          offset,
		})
	default:
		return nil, false, nil
	}
	if err != nil {
		return nil, false, err
	}
	if page == nil || !page.Pushed {
		return nil, false, nil
	}

	items := make([]ObjectInstance, 0, len(page.Records))
	dropped := 0
	for _, br := range page.Records {
		props := normalizeObjectProperties(objDef, br)
		// Defense-in-depth: ALWAYS re-evaluate OSP and filters in memory even after SQL pushdown.
		if objDef.Policies != nil && strings.TrimSpace(objDef.Policies.RowFilter) != "" {
			allowed, pErr := EvalPolicyExpr(objDef.Policies.RowFilter, principal, props)
			if pErr != nil || !allowed {
				dropped++
				continue
			}
		}
		if !matchesAllFilters(props, allFilters) {
			dropped++
			continue
		}
		row := authorizedRow{
			id:         extractObjectID(objDef, br, props),
			backingURI: br.BackingURI,
			props:      props,
			lineage:    br.Lineage,
			updatedAt:  br.UpdatedAt,
		}
		items = append(items, buildObjectInstance(spaceSlug, namespace, objDef, principal, row))
	}
	total := page.Total - dropped
	if total < len(items) {
		total = len(items)
	}
	return &QueryObjectsResult{
		OntologyURI: extsdk.FormatOntologyURI(namespace, objDef.ID),
		Namespace:   namespace,
		ObjectType:  objDef.ID,
		BackingKind: string(objDef.Backing.Kind),
		Items:       items,
		Total:       total,
		HasMore:     offset+len(items) < total,
	}, true, nil
}

func (s *Service) fetchAuthorizedRows(
	ctx context.Context,
	spaceID, spaceSlug string,
	principal extsdk.Principal,
	schema *extsdk.OntologySchema,
	objDef extsdk.ObjectTypeDef,
) ([]authorizedRow, error) {
	compiledOSP, _, _, _, _, alwaysEmpty, err := compileQueryPushdown(objDef, principal, nil)
	if err != nil {
		return nil, err
	}
	if alwaysEmpty {
		return []authorizedRow{}, nil
	}
	return s.fetchAuthorizedRowsWithPushdown(ctx, spaceID, spaceSlug, principal, schema, objDef, compiledOSP, nil, "", nil)
}

func (s *Service) fetchAuthorizedRowsWithPushdown(
	ctx context.Context,
	spaceID, spaceSlug string,
	principal extsdk.Principal,
	schema *extsdk.OntologySchema,
	objDef extsdk.ObjectTypeDef,
	compiledOSP CompiledOSPSQL,
	pushedFilters []FilterClause,
	filterSQL string,
	filterArgs []any,
) ([]authorizedRow, error) {
	nativeTbl, vfsAssets, extProj, _, _ := s.getBackends()

	var backingRows []BackingRecord
	var err error
	switch objDef.Backing.Kind {
	case extsdk.BackingKindNativeTable:
		if nativeTbl == nil {
			return nil, fmt.Errorf("%w: native_table backend is not connected", ErrBackingUnavailable)
		}
		backingRows, err = nativeTbl.QueryTableRows(ctx, spaceID, objDef.Backing.TableSlug, TableQueryRequest{
			SpaceSlug:       spaceSlug,
			OSPWhereSQL:     compiledOSP.SQL,
			OSPWhereArgs:    compiledOSP.Args,
			Filters:         pushedFilters,
			FilterWhereSQL:  filterSQL,
			FilterWhereArgs: filterArgs,
		})
	case extsdk.BackingKindVFSAsset:
		if vfsAssets == nil {
			return nil, fmt.Errorf("%w: vfs_asset backend is not connected", ErrBackingUnavailable)
		}
		backingRows, err = vfsAssets.ListAssets(ctx, spaceID, spaceSlug, objDef.Backing.PathGlob)
	case extsdk.BackingKindExternalProjection:
		if extProj == nil {
			return nil, fmt.Errorf("%w: external_projection backend is not connected", ErrBackingUnavailable)
		}
		backingRows, err = extProj.QueryProjections(ctx, spaceID, objDef.Backing.Connector, objDef.Backing.SourceTable, ProjectionQueryRequest{
			OSPWhereSQL:     compiledOSP.SQL,
			OSPWhereArgs:    compiledOSP.Args,
			Filters:         pushedFilters,
			FilterWhereSQL:  filterSQL,
			FilterWhereArgs: filterArgs,
			NumericProps:    numericPropertyMap(objDef),
		})
	case extsdk.BackingKindWireProvider:
		ns := ""
		if schema != nil {
			ns = schema.Namespace
		}
		backingRows, err = s.queryWireProviderRecords(ctx, spaceID, spaceSlug, principal, ns, objDef, pushedFilters, nil)
	default:
		return nil, fmt.Errorf("%w: unsupported backing kind %q", ErrInvalidInput, objDef.Backing.Kind)
	}
	if err != nil {
		return nil, err
	}

	out := make([]authorizedRow, 0, len(backingRows))
	for _, br := range backingRows {
		props := normalizeObjectProperties(objDef, br)
		// Defense-in-depth: ALWAYS evaluate OSP in memory even when SQL pushdown ran.
		if objDef.Policies != nil && strings.TrimSpace(objDef.Policies.RowFilter) != "" {
			allowed, pErr := EvalPolicyExpr(objDef.Policies.RowFilter, principal, props)
			if pErr != nil || !allowed {
				continue
			}
		}
		pk := extractObjectID(objDef, br, props)
		out = append(out, authorizedRow{
			id:         pk,
			backingURI: br.BackingURI,
			props:      props,
			lineage:    br.Lineage,
			updatedAt:  br.UpdatedAt,
		})
	}
	return out, nil
}

func (s *Service) fetchSingleAuthorizedRow(
	ctx context.Context,
	spaceID, spaceSlug string,
	principal extsdk.Principal,
	namespace string,
	objDef extsdk.ObjectTypeDef,
	objectID string,
) (*authorizedRow, error) {
	nativeTbl, vfsAssets, extProj, _, _ := s.getBackends()
	var br *BackingRecord
	var err error
	switch objDef.Backing.Kind {
	case extsdk.BackingKindNativeTable:
		if nativeTbl == nil {
			return nil, fmt.Errorf("%w: native_table backend is not connected", ErrBackingUnavailable)
		}
		br, err = nativeTbl.GetTableRow(ctx, spaceID, objDef.Backing.TableSlug, objectID)
	case extsdk.BackingKindVFSAsset:
		if vfsAssets != nil {
			br, err = vfsAssets.GetAsset(ctx, spaceID, spaceSlug, objectID)
		} else {
			// Fallback to Cordis ResolverRegistry for single fdb://<space>/vfs/file/... lookup.
			_, _, _, resolvers := s.getGovBridges()
			if resolvers == nil {
				return nil, fmt.Errorf("%w: vfs_asset backend is not connected", ErrBackingUnavailable)
			}
			u := extsdk.ResourceURI{Space: spaceSlug, Provider: "vfs", Kind: "file", ResourceID: objectID}
			resolved, rErr := resolvers.Resolve(ctx, principal, u)
			if rErr != nil {
				return nil, fmt.Errorf("%w: %v", ErrNotFound, rErr)
			}
			props := cloneMapShallow(resolved.Metadata)
			props["path"] = objectID
			props["title"] = resolved.Title
			props["mime_type"] = resolved.MimeType
			t := resolved.UpdatedAt
			br = &BackingRecord{
				ID:         objectID,
				BackingURI: resolved.URI,
				Properties: props,
				UpdatedAt:  &t,
			}
		}
	case extsdk.BackingKindExternalProjection:
		if extProj == nil {
			return nil, fmt.Errorf("%w: external_projection backend is not connected", ErrBackingUnavailable)
		}
		br, err = extProj.GetProjection(ctx, spaceID, objDef.Backing.Connector, objDef.Backing.SourceTable, objectID)
	case extsdk.BackingKindWireProvider:
		br, err = s.getWireProviderRecord(ctx, spaceID, spaceSlug, principal, namespace, objDef, objectID)
	default:
		return nil, fmt.Errorf("%w: unsupported backing kind %q", ErrInvalidInput, objDef.Backing.Kind)
	}
	if err != nil {
		return nil, err
	}
	if br == nil {
		return nil, fmt.Errorf("%w: object %q not found", ErrNotFound, objectID)
	}

	props := normalizeObjectProperties(objDef, *br)
	// Enforce OSP rowFilter fail-closed: unauthorized rows must not be revealed.
	if objDef.Policies != nil && strings.TrimSpace(objDef.Policies.RowFilter) != "" {
		allowed, pErr := EvalPolicyExpr(objDef.Policies.RowFilter, principal, props)
		if pErr != nil || !allowed {
			return nil, fmt.Errorf("%w: object %q blocked by object security policy", ErrForbidden, objectID)
		}
	}
	return &authorizedRow{
		id:         extractObjectID(objDef, *br, props),
		backingURI: br.BackingURI,
		props:      props,
		lineage:    br.Lineage,
		updatedAt:  br.UpdatedAt,
	}, nil
}

func normalizeObjectProperties(objDef extsdk.ObjectTypeDef, br BackingRecord) map[string]any {
	props := cloneMapShallow(br.Properties)
	if objDef.PrimaryKey != "" {
		if _, exists := props[objDef.PrimaryKey]; !exists && br.ID != "" {
			props[objDef.PrimaryKey] = br.ID
		}
	}
	for _, pd := range objDef.Properties {
		if _, exists := props[pd.Key]; !exists && pd.Default != nil {
			props[pd.Key] = pd.Default
		}
	}
	// Evaluate computed formula properties in a bounded sandbox.
	for _, pd := range objDef.Properties {
		if pd.Type == extsdk.PropTypeFormula && strings.TrimSpace(pd.Expr) != "" {
			if val, err := evalSandboxedFormulaExpr(pd.Expr, props); err == nil {
				props[pd.Key] = val
			}
		}
	}
	return props
}

func extractObjectID(objDef extsdk.ObjectTypeDef, br BackingRecord, props map[string]any) string {
	if br.ID != "" {
		return br.ID
	}
	if objDef.PrimaryKey != "" {
		if v, ok := props[objDef.PrimaryKey]; ok && v != nil {
			return fmt.Sprint(v)
		}
	}
	return ""
}

func buildObjectInstance(spaceSlug, namespace string, objDef extsdk.ObjectTypeDef, principal extsdk.Principal, row authorizedRow) ObjectInstance {
	maskedProps, maskedKeys := ApplyPSP(objDef, principal, row.props)
	title := ""
	if objDef.TitleProperty != "" {
		if v, ok := maskedProps[objDef.TitleProperty]; ok && v != nil {
			title = fmt.Sprint(v)
		}
	}
	if title == "" {
		title = row.id
	}
	return ObjectInstance{
		URI:              FormatObjectURI(spaceSlug, namespace, objDef.ID, row.id),
		OntologyURI:      extsdk.FormatOntologyURI(namespace, objDef.ID),
		Namespace:        namespace,
		ObjectType:       objDef.ID,
		ID:               row.id,
		Title:            title,
		BackingKind:      objDef.Backing.Kind,
		BackingURI:       row.backingURI,
		Properties:       maskedProps,
		MaskedProperties: maskedKeys,
		Lineage:          row.lineage,
		UpdatedAt:        row.updatedAt,
	}
}

// --- Filtering, Sorting, Aggregations & Sandboxed Formula Evaluator ---

func matchesAllFilters(props map[string]any, filters []FilterClause) bool {
	for _, f := range filters {
		val := props[f.Property]
		switch strings.ToLower(strings.TrimSpace(f.Op)) {
		case "", "eq", "=":
			if !policyValuesEqual(val, f.Value) {
				return false
			}
		case "neq", "!=":
			if policyValuesEqual(val, f.Value) {
				return false
			}
		case "gt", ">":
			cmp, ok := policyCompareOrdered(val, f.Value)
			if !ok || cmp <= 0 {
				return false
			}
		case "gte", ">=":
			cmp, ok := policyCompareOrdered(val, f.Value)
			if !ok || cmp < 0 {
				return false
			}
		case "lt", "<":
			cmp, ok := policyCompareOrdered(val, f.Value)
			if !ok || cmp >= 0 {
				return false
			}
		case "lte", "<=":
			cmp, ok := policyCompareOrdered(val, f.Value)
			if !ok || cmp > 0 {
				return false
			}
		case "in":
			if !policyValueIn(val, f.Value) {
				return false
			}
		case "contains":
			if val == nil || !strings.Contains(strings.ToLower(fmt.Sprint(val)), strings.ToLower(fmt.Sprint(f.Value))) {
				return false
			}
		default:
			return false
		}
	}
	return true
}

func sortAuthorizedRows(rows []authorizedRow, specs []SortSpec) {
	sort.SliceStable(rows, func(i, j int) bool {
		for _, sp := range specs {
			cmp, ok := policyCompareOrdered(rows[i].props[sp.Property], rows[j].props[sp.Property])
			if !ok || cmp == 0 {
				continue
			}
			if sp.Desc {
				return cmp > 0
			}
			return cmp < 0
		}
		return rows[i].id < rows[j].id
	})
}

func computeAggregations(rows []authorizedRow, specs []AggregateSpec) map[string]any {
	out := make(map[string]any, len(specs))
	for _, sp := range specs {
		alias := strings.TrimSpace(sp.Alias)
		if alias == "" {
			alias = sp.Op
			if sp.Property != "" {
				alias += "_" + sp.Property
			}
		}
		switch strings.ToLower(strings.TrimSpace(sp.Op)) {
		case "count":
			if sp.Property == "" {
				out[alias] = len(rows)
			} else {
				cnt := 0
				for _, r := range rows {
					if r.props[sp.Property] != nil {
						cnt++
					}
				}
				out[alias] = cnt
			}
		case "sum":
			sum := 0.0
			for _, r := range rows {
				if f, ok := toFloat64(r.props[sp.Property]); ok {
					sum += f
				}
			}
			out[alias] = sum
		case "avg":
			sum := 0.0
			cnt := 0
			for _, r := range rows {
				if f, ok := toFloat64(r.props[sp.Property]); ok {
					sum += f
					cnt++
				}
			}
			if cnt == 0 {
				out[alias] = nil
			} else {
				out[alias] = sum / float64(cnt)
			}
		case "min":
			minVal := math.Inf(1)
			found := false
			for _, r := range rows {
				if f, ok := toFloat64(r.props[sp.Property]); ok {
					if !found || f < minVal {
						minVal = f
						found = true
					}
				}
			}
			if found {
				out[alias] = minVal
			} else {
				out[alias] = nil
			}
		case "max":
			maxVal := math.Inf(-1)
			found := false
			for _, r := range rows {
				if f, ok := toFloat64(r.props[sp.Property]); ok {
					if !found || f > maxVal {
						maxVal = f
						found = true
					}
				}
			}
			if found {
				out[alias] = maxVal
			} else {
				out[alias] = nil
			}
		}
	}
	return out
}

type strictSandboxASTVisitor struct {
	nodes     int
	forbidden string
}

func (v *strictSandboxASTVisitor) Visit(node *ast.Node) {
	if node == nil || *node == nil || v.forbidden != "" {
		return
	}
	v.nodes++
	switch (*node).(type) {
	case *ast.PredicateNode:
		v.forbidden = "predicate loop"
	case *ast.BuiltinNode:
		v.forbidden = "builtin call"
	case *ast.CallNode:
		v.forbidden = "function or method call"
	}
}

func evalSandboxedFormulaExpr(expression string, env map[string]any) (any, error) {
	trimmed := strings.TrimSpace(expression)
	if trimmed == "" || len(trimmed) > extsdk.MaxOntologyExprLength {
		return nil, fmt.Errorf("%w: invalid formula expression length", ErrInvalidInput)
	}
	tree, err := parser.Parse(trimmed)
	if err != nil {
		return nil, err
	}
	vis := &strictSandboxASTVisitor{}
	ast.Walk(&tree.Node, vis)
	if vis.forbidden != "" {
		return nil, fmt.Errorf("%w: %s forbidden in sandbox", ErrPolicyViolation, vis.forbidden)
	}
	if vis.nodes > maxActionExprAST {
		return nil, fmt.Errorf("%w: expression exceeds max AST nodes", ErrPolicyViolation)
	}
	prog, err := expr.Compile(
		trimmed,
		expr.DisableAllBuiltins(),
		expr.MaxNodes(maxActionExprAST),
		expr.AllowUndefinedVariables(),
	)
	if err != nil {
		return nil, err
	}
	machine := vm.VM{MemoryBudget: maxActionVMBudget}
	return machine.Run(prog, env)
}
