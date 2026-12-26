package ontology

import (
	"context"
	"errors"
	"fmt"
	"math"
	"sort"
	"strings"
	"time"

	"github.com/expr-lang/expr/ast"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
	"github.com/fdbase/fdbase/server/pkg/extsdk/policy"
)

// TableStorageInfo reports the storage tier and physical column mappings for a native_table backing.
type TableStorageInfo struct {
	StorageTier string            // "jsonb" | "physical"
	ColumnMap   map[string]string // field_key -> physical_col ("_extra" or "" means JSONB overflow)
	FieldTypes  map[string]string // optional field_key -> normalized type override
}

// NativeTableStorageInspector is an optional extension of NativeTableBackend so Ontology SQL
// pushdown can compile DialectPhysical predicates when a table has been promoted to Tier-2.
type NativeTableStorageInspector interface {
	InspectTableStorage(ctx context.Context, spaceID, tableSlug string) (*TableStorageInfo, error)
}

// QueryObjects executes a unified semantic query across native_table, vfs_asset, or external_projection
// backing sources, enforcing OSP row filtering, formula evaluation, structured filters/sorting/aggregations,
// and deterministic PSP property masking before returning canonical fdb:// ObjectInstances.
func (s *Service) QueryObjects(
	ctx context.Context,
	spaceID, spaceSlug string,
	principal extsdk.Principal,
	in QueryObjectsInput,
) (*QueryObjectsResult, error) {
	compiled, err := s.getCompiledSchema(ctx, spaceID, in.Namespace)
	if err != nil {
		return nil, err
	}
	cot, ok := compiled.Objects[in.ObjectType]
	if !ok {
		return nil, fmt.Errorf("%w: objectType %q not found in namespace %q", ErrNotFound, in.ObjectType, in.Namespace)
	}
	objDef := cot.Def

	// Reject aggregations, filters, and sort specs targeting PSP-restricted properties BEFORE touching backing data.
	for _, agg := range in.Aggregates {
		if agg.Property != "" && !isPropertyAllowedCompiled(cot, principal, agg.Property) {
			return nil, fmt.Errorf("%w: cannot aggregate restricted property %q", ErrForbidden, agg.Property)
		}
	}
	for _, flt := range in.Filters {
		if flt.Property != "" && !isPropertyAllowedCompiled(cot, principal, flt.Property) {
			return nil, fmt.Errorf("%w: cannot filter on restricted property %q", ErrForbidden, flt.Property)
		}
	}
	for _, sp := range in.Sort {
		if sp.Property != "" && !isPropertyAllowedCompiled(cot, principal, sp.Property) {
			return nil, fmt.Errorf("%w: cannot sort on restricted property %q", ErrForbidden, sp.Property)
		}
	}

	limit, offset := clampQueryPage(in.Limit, in.Offset)

	// Compile OSP + pushable Filters to SQL using pre-parsed ASTs, O(1) property maps, and physical table storage awareness.
	storageInfo := s.inspectNativeTableStorage(ctx, spaceID, objDef)
	compiledOSP, filterSQL, filterArgs, pushedFilters, remainingFilters, alwaysEmpty, err := compileQueryPushdownCompiled(cot, principal, in.Filters, storageInfo)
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

	// Pre-compile per-request principal-folded OSP predicate and static PSP plan ONCE.
	ospPred := compileOSPForRequest(cot, principal)
	if ospPred.err != nil {
		return nil, ospPred.err
	}
	pspPlan := compilePSPPlan(cot, principal)

	// Fast-path 1: single-query SQL pushdown of Filter + Sort + Limit + Offset when no aggregations
	// or unpushable formula/default filters/sorts/OSP require full materialization.
	if !compiledOSP.DegradedInMemory && len(in.Aggregates) == 0 && len(remainingFilters) == 0 && canPushdownSortSpecsCompiled(cot, in.Sort) {
		if res, handled, pErr := s.tryPagedSQLPushdown(ctx, spaceID, spaceSlug, in.Namespace, cot, ospPred, &pspPlan, compiledOSP, pushedFilters, filterSQL, filterArgs, in.Filters, in.Sort, limit, offset, false); pErr != nil {
			return nil, pErr
		} else if handled {
			return res, nil
		}
	}

	// Fast-path 2: single-RTT SQL AggregateRows + indexed page fetch (eliminates 250-RTT OFFSET & 50k cap).
	if !compiledOSP.DegradedInMemory && len(in.Aggregates) > 0 && len(remainingFilters) == 0 && canPushdownSortSpecsCompiled(cot, in.Sort) && canPushdownAggregatesCompiled(cot, compiledOSP, in.Aggregates) {
		if res, handled, aErr := s.tryAggregateSQLPushdown(ctx, spaceID, spaceSlug, in.Namespace, cot, ospPred, &pspPlan, compiledOSP, pushedFilters, filterSQL, filterArgs, in.Filters, in.Sort, in.Aggregates, limit, offset); aErr != nil {
			return nil, aErr
		} else if handled {
			return res, nil
		}
	}

	rawRows, err := s.fetchAuthorizedRowsWithPushdown(ctx, spaceID, spaceSlug, principal, in.Namespace, cot, ospPred, compiledOSP, pushedFilters, filterSQL, filterArgs)
	if err != nil {
		return nil, err
	}

	filtered := rawRows
	if len(in.Filters) > 0 {
		filtered = make([]authorizedRow, 0, len(rawRows))
		for _, row := range rawRows {
			if matchesAllFilters(row.props, in.Filters) {
				filtered = append(filtered, row)
			}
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

	total, end := sliceBounds(len(filtered), &offset, limit)
	page := filtered[offset:end]

	items := make([]ObjectInstance, 0, len(page))
	for _, row := range page {
		items = append(items, buildObjectInstanceWithPlan(spaceSlug, in.Namespace, objDef, &pspPlan, row, true))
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
	compiled, err := s.getCompiledSchema(ctx, spaceID, namespace)
	if err != nil {
		return nil, err
	}
	cot, ok := compiled.Objects[objectType]
	if !ok {
		return nil, fmt.Errorf("%w: objectType %q not found in namespace %q", ErrNotFound, objectType, namespace)
	}
	row, err := s.fetchSingleAuthorizedRowCompiled(ctx, spaceID, spaceSlug, principal, namespace, cot, objectID)
	if err != nil {
		return nil, err
	}
	pspPlan := compilePSPPlan(cot, principal)
	inst := buildObjectInstanceWithPlan(spaceSlug, namespace, cot.Def, &pspPlan, *row, true)
	return &inst, nil
}

// TraverseLinks executes 1-hop or multi-hop typed LinkType traversal across backing sources
// (`join` and `link_table`), enforcing OSP + PSP on EVERY hop (zero cross-row or field leakage).
func (s *Service) TraverseLinks(
	ctx context.Context,
	spaceID, spaceSlug string,
	principal extsdk.Principal,
	in TraverseLinksInput,
) (*TraverseLinksResult, error) {
	compiled, err := s.getCompiledSchema(ctx, spaceID, in.Namespace)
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

	firstObj, finalObj, currentRows, allEdges, err := s.traverseLinksAuthorizedRows(ctx, spaceID, spaceSlug, principal, compiled, in.Namespace, linkPath, in.FromIDs)
	if err != nil {
		return nil, err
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

	pspPlan := compilePSPPlan(finalObj, principal)
	items := make([]ObjectInstance, 0, len(currentRows))
	for _, r := range currentRows {
		items = append(items, buildObjectInstanceWithPlan(spaceSlug, in.Namespace, finalObj.Def, &pspPlan, r, true))
	}
	if allEdges == nil {
		allEdges = []LinkEdge{}
	}

	return &TraverseLinksResult{
		Namespace:      in.Namespace,
		LinkPath:       linkPath,
		FromObjectType: firstObj.Def.ID,
		ToObjectType:   finalObj.Def.ID,
		Items:          items,
		Edges:          allEdges,
	}, nil
}

func (s *Service) traverseLinksAuthorizedRows(
	ctx context.Context,
	spaceID, spaceSlug string,
	principal extsdk.Principal,
	compiled *CompiledOntology,
	namespace string,
	linkPath []string,
	fromIDsIn []string,
) (firstObj *CompiledObjectType, finalObj *CompiledObjectType, currentRows []authorizedRow, allEdges []LinkEdge, err error) {
	// Validate the entire hop chain against compiled schema before touching any backing data.
	hops := make([]extsdk.LinkTypeDef, 0, len(linkPath))
	hopTargets := make([]*CompiledObjectType, 0, len(linkPath))
	for i, ltID := range linkPath {
		lt, ok := compiled.Links[ltID]
		if !ok {
			return nil, nil, nil, nil, fmt.Errorf("%w: linkType %q not found in namespace %q", ErrNotFound, ltID, namespace)
		}
		if i > 0 && lt.From != hops[i-1].To {
			return nil, nil, nil, nil, fmt.Errorf("%w: discontinuous link_path: %q ends at %q but %q starts at %q",
				ErrInvalidInput, hops[i-1].ID, hops[i-1].To, lt.ID, lt.From)
		}
		toObj, ok := compiled.Objects[lt.To]
		if !ok {
			return nil, nil, nil, nil, fmt.Errorf("%w: target objectType %q not found", ErrNotFound, lt.To)
		}
		storageKind := lt.Storage
		if storageKind == "" {
			storageKind = extsdk.LinkStorageJoin
		}
		if storageKind == extsdk.LinkStorageJoin && lt.Join == nil {
			return nil, nil, nil, nil, fmt.Errorf("%w: join linkType %q missing join predicate", ErrInvalidInput, lt.ID)
		}
		hops = append(hops, lt)
		hopTargets = append(hopTargets, toObj)
	}

	firstObj, ok := compiled.Objects[hops[0].From]
	if !ok {
		return nil, nil, nil, nil, fmt.Errorf("%w: source objectType %q not found", ErrNotFound, hops[0].From)
	}
	finalObj = hopTargets[len(hopTargets)-1]

	// Load & OSP-filter starting objects: push FromIDs into hop 0 via semi-join KeyLookupBackend when available.
	if len(fromIDsIn) > 0 {
		wantIDs := make(map[string]struct{}, len(fromIDsIn))
		for _, id := range fromIDsIn {
			wantIDs[id] = struct{}{}
		}
		var startCandidates []authorizedRow
		if pushedStart, handled, kErr := s.fetchAuthorizedRowsByKeys(ctx, spaceID, spaceSlug, principal, firstObj, "", fromIDsIn, 0); kErr != nil {
			return nil, nil, nil, nil, kErr
		} else if handled {
			startCandidates = pushedStart
		} else {
			startCandidates, err = s.fetchAuthorizedRowsCompiled(ctx, spaceID, spaceSlug, principal, namespace, firstObj)
			if err != nil {
				return nil, nil, nil, nil, err
			}
		}
		currentRows = make([]authorizedRow, 0, len(fromIDsIn))
		for _, r := range startCandidates {
			if _, ok := wantIDs[r.id]; ok {
				currentRows = append(currentRows, r)
			}
		}
	} else {
		allStart, err := s.fetchAuthorizedRowsCompiled(ctx, spaceID, spaceSlug, principal, namespace, firstObj)
		if err != nil {
			return nil, nil, nil, nil, err
		}
		currentRows = allStart
	}

	curObj := firstObj

	for hopIdx, hop := range hops {
		// Short-circuit immediately when frontier is empty: zero unnecessary DB scans or map builds.
		if len(currentRows) == 0 {
			break
		}
		toObj := hopTargets[hopIdx]
		nextMap := make(map[string]authorizedRow)
		var nextOrder []string

		storageKind := hop.Storage
		if storageKind == "" {
			storageKind = extsdk.LinkStorageJoin
		}

		appendEdge := func(fromID, fromURI string, tr authorizedRow) {
			allEdges = append(allEdges, LinkEdge{
				LinkType: hop.ID, FromID: fromID, FromURI: fromURI,
				ToID: tr.id, ToURI: FormatObjectURI(spaceSlug, namespace, toObj.Def.ID, tr.id),
			})
			if _, seen := nextMap[tr.id]; !seen {
				nextMap[tr.id] = tr
				nextOrder = append(nextOrder, tr.id)
			}
		}

		switch storageKind {
		case extsdk.LinkStorageJoin:
			// Collect only the join key values present on the active frontier BEFORE touching target backing.
			wantKeys := make(map[string]struct{}, len(currentRows))
			var wantKeyList []string
			for _, fr := range currentRows {
				if fv, exists := fr.props[hop.Join.FromProperty]; exists && fv != nil {
					k := fastStringVal(fv)
					if _, dup := wantKeys[k]; !dup {
						wantKeys[k] = struct{}{}
						wantKeyList = append(wantKeyList, k)
					}
				}
			}
			if len(wantKeys) == 0 {
				currentRows = nil
				curObj = toObj
				break
			}

			var targetRows []authorizedRow
			if pushedTargets, handled, kErr := s.fetchAuthorizedRowsByKeys(ctx, spaceID, spaceSlug, principal, toObj, hop.Join.ToProperty, wantKeyList, 0); kErr != nil {
				return nil, nil, nil, nil, kErr
			} else if handled {
				targetRows = pushedTargets
			} else {
				var joinFilters []FilterClause
				if len(wantKeyList) <= 500 && canPushJoinInFilter(toObj, hop.Join.ToProperty) {
					joinFilters = []FilterClause{{Property: hop.Join.ToProperty, Op: "in", Value: wantKeyList}}
				}
				targetRows, err = s.fetchAuthorizedRowsWithOptionalFilters(ctx, spaceID, spaceSlug, principal, namespace, toObj, joinFilters)
				if err != nil {
					return nil, nil, nil, nil, err
				}
			}

			// Index ONLY target rows whose join key is actually needed by currentRows.
			targetByJoinVal := make(map[string][]authorizedRow, len(wantKeys))
			for _, tr := range targetRows {
				if v, exists := tr.props[hop.Join.ToProperty]; exists && v != nil {
					key := fastStringVal(v)
					if _, needed := wantKeys[key]; needed {
						targetByJoinVal[key] = append(targetByJoinVal[key], tr)
					}
				}
			}
			for _, fr := range currentRows {
				fv, exists := fr.props[hop.Join.FromProperty]
				if !exists || fv == nil {
					continue
				}
				matches := targetByJoinVal[fastStringVal(fv)]
				if len(matches) == 0 {
					continue
				}
				fromURI := FormatObjectURI(spaceSlug, namespace, curObj.Def.ID, fr.id)
				for _, tr := range matches {
					appendEdge(fr.id, fromURI, tr)
				}
			}

		case extsdk.LinkStorageLinkTable:
			fromIDs := make([]string, 0, len(currentRows))
			for _, fr := range currentRows {
				fromIDs = append(fromIDs, fr.id)
			}
			// Query covering index on ontology_links + optional collab links BEFORE scanning target backing.
			pairs, err := s.listLinkTableTargetPairs(ctx, spaceID, namespace, hop.ID, fromIDs)
			if err != nil {
				return nil, nil, nil, nil, err
			}
			wantTargetIDs := make(map[string]struct{}, len(pairs))
			for _, p := range pairs {
				wantTargetIDs[p.toID] = struct{}{}
			}

			_, _, _, collabLinks, _ := s.getBackends()
			var fromURIs []string
			var linkedByFrom map[string][]string
			if collabLinks != nil {
				fromURIs = make([]string, len(currentRows))
				for i, fr := range currentRows {
					fromURIs[i] = FormatObjectURI(spaceSlug, namespace, curObj.Def.ID, fr.id)
				}
				if batchCollab, ok := collabLinks.(BatchCollabLinkBackend); ok {
					var bErr error
					linkedByFrom, bErr = batchCollab.ListLinkedURIsBatch(ctx, spaceID, fromURIs, hop.ID)
					if bErr != nil {
						return nil, nil, nil, nil, bErr
					}
				} else {
					linkedByFrom = make(map[string][]string, len(currentRows))
					for _, fromURI := range fromURIs {
						uris, lErr := collabLinks.ListLinkedURIs(ctx, spaceID, fromURI, hop.ID)
						if lErr != nil {
							return nil, nil, nil, nil, lErr
						}
						linkedByFrom[fromURI] = uris
					}
				}
				for _, uris := range linkedByFrom {
					for _, rawTo := range uris {
						parsed, pErr := extsdk.ParseURI(rawTo)
						if pErr != nil || parsed.Provider != ModuleSlug || parsed.Kind != toObj.Def.ID {
							continue
						}
						if _, toID, pErr := ParseObjectResourceID(parsed.ResourceID); pErr == nil {
							wantTargetIDs[toID] = struct{}{}
						}
					}
				}
			}

			// Zero links out of frontier -> skip fetching target backing completely!
			if len(wantTargetIDs) == 0 {
				currentRows = nil
				curObj = toObj
				break
			}

			wantTargetIDList := make([]string, 0, len(wantTargetIDs))
			for tid := range wantTargetIDs {
				wantTargetIDList = append(wantTargetIDList, tid)
			}
			var targetRows []authorizedRow
			if pushedTargets, handled, kErr := s.fetchAuthorizedRowsByKeys(ctx, spaceID, spaceSlug, principal, toObj, "", wantTargetIDList, 0); kErr != nil {
				return nil, nil, nil, nil, kErr
			} else if handled {
				targetRows = pushedTargets
			} else {
				targetRows, err = s.fetchAuthorizedRowsCompiled(ctx, spaceID, spaceSlug, principal, namespace, toObj)
				if err != nil {
					return nil, nil, nil, nil, err
				}
			}

			// Index ONLY target rows referenced by discovered links.
			targetByID := make(map[string]authorizedRow, len(wantTargetIDs))
			for _, tr := range targetRows {
				if _, needed := wantTargetIDs[tr.id]; needed {
					targetByID[tr.id] = tr
				}
			}
			seenEdge := make(map[string]struct{}, len(pairs))
			for _, l := range pairs {
				tr, ok := targetByID[l.toID]
				if !ok {
					continue // Target filtered out by OSP or missing.
				}
				ek := l.fromID + "->" + l.toID
				if _, dup := seenEdge[ek]; dup {
					continue
				}
				seenEdge[ek] = struct{}{}
				allEdges = append(allEdges, LinkEdge{
					LinkType: hop.ID,
					FromID:   l.fromID,
					FromURI:  FormatObjectURI(spaceSlug, namespace, curObj.Def.ID, l.fromID),
					ToID:     tr.id,
					ToURI:    FormatObjectURI(spaceSlug, namespace, toObj.Def.ID, tr.id),
				})
				if _, seen := nextMap[tr.id]; !seen {
					nextMap[tr.id] = tr
					nextOrder = append(nextOrder, tr.id)
				}
			}
			if len(linkedByFrom) > 0 {
				for i, fr := range currentRows {
					fromURI := fromURIs[i]
					for _, rawTo := range linkedByFrom[fromURI] {
						parsed, pErr := extsdk.ParseURI(rawTo)
						if pErr != nil || parsed.Provider != ModuleSlug || parsed.Kind != toObj.Def.ID {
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
						appendEdge(fr.id, fromURI, tr)
					}
				}
			}
		}

		nextRows := make([]authorizedRow, 0, len(nextOrder))
		for _, id := range nextOrder {
			nextRows = append(nextRows, nextMap[id])
		}
		currentRows = nextRows
		curObj = toObj
	}

	return firstObj, finalObj, currentRows, allEdges, nil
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
func (s *Service) inspectNativeTableStorage(ctx context.Context, spaceID string, objDef extsdk.ObjectTypeDef) *TableStorageInfo {
	if s == nil || objDef.Backing.Kind != extsdk.BackingKindNativeTable {
		return nil
	}
	nativeTbl, _, _, _, _ := s.getBackends()
	if insp, ok := nativeTbl.(NativeTableStorageInspector); ok && insp != nil {
		if info, err := insp.InspectTableStorage(ctx, spaceID, objDef.Backing.TableSlug); err == nil {
			return info
		}
	}
	return nil
}

func compileQueryPushdownWithStorage(
	objDef extsdk.ObjectTypeDef,
	principal extsdk.Principal,
	filters []FilterClause,
	storageInfo *TableStorageInfo,
) (compiledOSP CompiledOSPSQL, filterSQL string, filterArgs []any, pushedFilters []FilterClause, remainingFilters []FilterClause, alwaysEmpty bool, err error) {
	return compileQueryPushdownCompiled(compileObjectType(objDef), principal, filters, storageInfo)
}

func compileQueryPushdownCompiled(
	cot *CompiledObjectType,
	principal extsdk.Principal,
	filters []FilterClause,
	storageInfo *TableStorageInfo,
) (compiledOSP CompiledOSPSQL, filterSQL string, filterArgs []any, pushedFilters []FilterClause, remainingFilters []FilterClause, alwaysEmpty bool, err error) {
	objDef := cot.Def
	isSQLBacking := objDef.Backing.Kind == extsdk.BackingKindNativeTable || objDef.Backing.Kind == extsdk.BackingKindExternalProjection
	if !isSQLBacking {
		// Non-SQL backings (vfs_asset, wire_provider) never execute SQL WHERE clauses;
		// validate OSP AST fail-closed and evaluate OSP + filters safely in memory.
		if cot.HasOSP && cot.RowFilterErr != nil {
			return CompiledOSPSQL{}, "", nil, nil, nil, false, cot.RowFilterErr
		}
		if cot.HasOSP {
			compiledOSP = CompiledOSPSQL{DegradedInMemory: true}
		}
		if len(filters) > 0 && objDef.Backing.Kind == extsdk.BackingKindWireProvider {
			pushedFilters = append([]FilterClause(nil), filters...)
			remainingFilters = filters
		} else {
			remainingFilters = filters
		}
		return compiledOSP, "", nil, pushedFilters, remainingFilters, false, nil
	}

	isPhysical := objDef.Backing.Kind == extsdk.BackingKindNativeTable &&
		storageInfo != nil && strings.EqualFold(strings.TrimSpace(storageInfo.StorageTier), "physical")
	if isPhysical {
		fieldTypes := make(map[string]string, len(objDef.Properties)+len(storageInfo.FieldTypes))
		for _, p := range objDef.Properties {
			fieldTypes[p.Key] = string(p.Type)
		}
		for k, ft := range storageInfo.FieldTypes {
			if ft != "" {
				fieldTypes[k] = ft
			}
		}
		if objDef.Policies != nil && strings.TrimSpace(objDef.Policies.RowFilter) != "" {
			if cot.RowFilterErr != nil {
				return CompiledOSPSQL{}, "", nil, nil, nil, false, cot.RowFilterErr
			}
			// If OSP references PrimaryKey and PrimaryKey is not backed by a physical data column,
			// degrade safely to in-memory OSP evaluation so synthesized record IDs are never dropped.
			pkUnmapped := false
			if objDef.PrimaryKey != "" && cot.RowFilterAST != nil {
				for _, ref := range collectPolicyObjectProps(cot.RowFilterAST) {
					if ref == objDef.PrimaryKey {
						mapped, hasMap := storageInfo.ColumnMap[ref]
						if !hasMap || mapped == "" || mapped == "_extra" {
							pkUnmapped = true
						}
					}
				}
			}
			if pkUnmapped {
				compiledOSP = CompiledOSPSQL{DegradedInMemory: true}
			} else {
				res, pErr := policy.CompileOSPWithOptions(objDef.Policies.RowFilter, policy.CompileOptions{
					Dialect:    policy.DialectPhysical,
					FieldTypes: fieldTypes,
					ColumnMap:  storageInfo.ColumnMap,
				}, principal)
				if pErr != nil {
					// Distinguish invalid policy / unknown property (fail-closed) from unpushable construct (in-memory fallback).
					if ospPred := compileOSPForRequest(cot, principal); ospPred.err == nil && allPolicyObjectPropsKnown(cot.RowFilterAST, cot.PropsByKey) {
						compiledOSP = CompiledOSPSQL{DegradedInMemory: true}
					} else {
						return CompiledOSPSQL{}, "", nil, nil, nil, false, fmt.Errorf("%w: %v", ErrPolicyViolation, pErr)
					}
				} else {
					compiledOSP = CompiledOSPSQL{
						SQL: res.SQL, Args: res.Args, AlwaysTrue: res.AlwaysTrue,
						AlwaysFalse: res.AlwaysFalse, ReferencedProps: res.ReferencedProps,
					}
					if compiledOSP.AlwaysFalse {
						return compiledOSP, "", nil, nil, nil, true, nil
					}
				}
			}
		}
		if len(filters) > 0 {
			var filterAlwaysFalse bool
			filterSQL, filterArgs, pushedFilters, remainingFilters, filterAlwaysFalse, err = compilePhysicalFiltersSQL(filters, objDef, fieldTypes, storageInfo.ColumnMap)
			if err != nil {
				return CompiledOSPSQL{}, "", nil, nil, nil, false, err
			}
			if filterAlwaysFalse {
				return compiledOSP, filterSQL, filterArgs, pushedFilters, remainingFilters, true, nil
			}
		}
		return compiledOSP, filterSQL, filterArgs, pushedFilters, remainingFilters, false, nil
	}
	col := "data"
	if objDef.Backing.Kind == extsdk.BackingKindExternalProjection {
		col = "payload_jsonb"
	}
	if cot.HasOSP {
		if cot.RowFilterErr != nil {
			return CompiledOSPSQL{}, "", nil, nil, nil, false, cot.RowFilterErr
		}
		compiledOSP, err = compileOSPSQLFromASTWithPK(cot.RowFilterAST, principal, cot.PropsByKey, objDef.PrimaryKey, col, 1)
		if err != nil {
			if errors.Is(err, ErrUnsupportedOSPSQL) {
				compiledOSP = CompiledOSPSQL{DegradedInMemory: true}
				err = nil
			} else {
				return CompiledOSPSQL{}, "", nil, nil, nil, false, err
			}
		}
		if compiledOSP.AlwaysFalse {
			return compiledOSP, "", nil, nil, nil, true, nil
		}
	}
	if len(filters) > 0 {
		var filterAlwaysFalse bool
		filterSQL, filterArgs, pushedFilters, remainingFilters, filterAlwaysFalse, err = compileFiltersSQLWithPropsAndPK(filters, cot.PropsByKey, objDef.PrimaryKey, col, 1)
		if err != nil {
			return CompiledOSPSQL{}, "", nil, nil, nil, false, err
		}
		if filterAlwaysFalse {
			return compiledOSP, filterSQL, filterArgs, pushedFilters, remainingFilters, true, nil
		}
	}
	return compiledOSP, filterSQL, filterArgs, pushedFilters, remainingFilters, false, nil
}

func allPolicyObjectPropsKnown(node polNode, allowed map[string]extsdk.PropertyDef) bool {
	if len(allowed) == 0 || node == nil {
		return true
	}
	for _, prop := range collectPolicyObjectProps(node) {
		if _, ok := allowed[prop]; !ok {
			return false
		}
	}
	return true
}

func compilePhysicalFiltersSQL(
	filters []FilterClause,
	objDef extsdk.ObjectTypeDef,
	fieldTypes map[string]string,
	columnMap map[string]string,
) (sqlOut string, argsOut []any, pushed []FilterClause, remaining []FilterClause, alwaysFalse bool, err error) {
	propByKey := make(map[string]extsdk.PropertyDef, len(objDef.Properties))
	for _, pd := range objDef.Properties {
		propByKey[pd.Key] = pd
	}
	var clauses []string
	for _, f := range filters {
		prop := strings.TrimSpace(f.Property)
		pd, ok := propByKey[prop]
		if !ok || pd.Type == extsdk.PropTypeFormula || pd.Default != nil || prop == "_record_id" || !extsdk.IsValidOntologyIdent(prop) {
			remaining = append(remaining, f)
			continue
		}
		if objDef.PrimaryKey != "" && prop == objDef.PrimaryKey {
			mapped, exists := columnMap[prop]
			if !exists || mapped == "" || mapped == "_extra" {
				// PrimaryKey may live only in physical `id` column; leave in remaining unless exact eq/in UUID match.
				remaining = append(remaining, f)
				continue
			}
		}
		colName := prop
		if mapped, exists := columnMap[prop]; exists {
			if mapped == "" || mapped == "_extra" || !extsdk.IsValidOntologyIdent(mapped) {
				remaining = append(remaining, f)
				continue
			}
			colName = mapped
		}
		op := strings.ToLower(strings.TrimSpace(f.Op))
		if op == "contains" {
			if f.Value == nil {
				return "FALSE", nil, append(pushed, f), remaining, true, nil
			}
			argsOut = append(argsOut, fmt.Sprint(f.Value))
			ph := fmt.Sprintf("$%d", len(argsOut))
			clauses = append(clauses, fmt.Sprintf(`(%q IS NOT NULL AND STRPOS(LOWER((%q)::text), LOWER(%s)) > 0)`, colName, colName, ph))
			pushed = append(pushed, f)
			continue
		}
		polOp := map[string]string{"": "==", "eq": "==", "=": "==", "neq": "!=", "!=": "!=", "gt": ">", ">": ">", "gte": ">=", ">=": ">=", "lt": "<", "<": "<", "lte": "<=", "<=": "<=", "in": "in"}[op]
		if polOp == "" {
			remaining = append(remaining, f)
			continue
		}
		compiled, cErr := policy.CompileOSPWithOptions(
			fmt.Sprintf("object.%s %s principal.attrs.v", prop, polOp),
			policy.CompileOptions{Dialect: policy.DialectPhysical, FieldTypes: fieldTypes, ColumnMap: columnMap, ArgOffset: len(argsOut)},
			extsdk.Principal{Attrs: map[string]any{"v": f.Value}},
		)
		if cErr != nil {
			remaining = append(remaining, f)
			continue
		}
		pushed = append(pushed, f)
		if compiled.AlwaysFalse {
			return "FALSE", nil, pushed, remaining, true, nil
		}
		if !compiled.AlwaysTrue {
			clauses = append(clauses, compiled.SQL)
			argsOut = append(argsOut, compiled.Args...)
		}
	}
	if len(clauses) == 0 {
		return "", nil, pushed, remaining, false, nil
	}
	return "(" + strings.Join(clauses, " AND ") + ")", argsOut, pushed, remaining, false, nil
}

func canPushdownSortSpecsCompiled(cot *CompiledObjectType, sorts []SortSpec) bool {
	if len(sorts) == 0 {
		return true
	}
	for _, sp := range sorts {
		pd, ok := cot.PropsByKey[sp.Property]
		if !ok || pd.Type == extsdk.PropTypeFormula || pd.Default != nil || !extsdk.IsValidOntologyIdent(sp.Property) {
			return false
		}
		if sp.Property == "_record_id" {
			return false
		}
		if cot.Def.PrimaryKey != "" && sp.Property == cot.Def.PrimaryKey &&
			!(sp.Property == "source_pk" && cot.Def.Backing.Kind == extsdk.BackingKindExternalProjection) {
			return false
		}
	}
	return true
}

func canPushJoinInFilter(cot *CompiledObjectType, prop string) bool {
	if cot == nil {
		return false
	}
	if cot.Def.Backing.Kind != extsdk.BackingKindNativeTable && cot.Def.Backing.Kind != extsdk.BackingKindExternalProjection {
		return false
	}
	if cot.Def.PrimaryKey != "" && prop == cot.Def.PrimaryKey &&
		!(prop == "source_pk" && cot.Def.Backing.Kind == extsdk.BackingKindExternalProjection) {
		// PrimaryKey may live only in BackingRecord.ID (table_records.id / source_pk) and be
		// backfilled in normalizeObjectPropertiesCompiled, not inside JSONB data/payload_jsonb.
		return false
	}
	pd, ok := cot.PropsByKey[prop]
	if !ok || pd.Default != nil || prop == "_record_id" || !extsdk.IsValidOntologyIdent(prop) {
		return false
	}
	switch pd.Type {
	case extsdk.PropTypeText, extsdk.PropTypeSingleSelect, extsdk.PropTypeObjectRef, extsdk.PropTypeURI:
		return true
	default:
		return false
	}
}

func fastStringVal(v any) string {
	if s, ok := v.(string); ok {
		return s
	}
	return fmt.Sprint(v)
}

func (s *Service) tryPagedSQLPushdown(
	ctx context.Context,
	spaceID, spaceSlug string,
	namespace string,
	cot *CompiledObjectType,
	ospPred compiledPolicyPred,
	pspPlan *compiledPSPPlan,
	compiledOSP CompiledOSPSQL,
	pushedFilters []FilterClause,
	filterSQL string,
	filterArgs []any,
	allFilters []FilterClause,
	sorts []SortSpec,
	limit, offset int,
	skipTotal bool,
) (*QueryObjectsResult, bool, error) {
	objDef := cot.Def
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
			SkipTotal:       skipTotal,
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
			NumericProps:    cot.NumericProps,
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

	needOSP := !(ospPred.isConst && ospPred.constVal)
	hasFilters := len(allFilters) > 0
	items := make([]ObjectInstance, 0, len(page.Records))
	dropped := 0
	for _, br := range page.Records {
		props := normalizeObjectPropertiesCompiled(cot, br)
		// Defense-in-depth: ALWAYS re-evaluate principal-folded OSP and filters in memory even after SQL pushdown.
		if needOSP {
			allowed, pErr := ospPred.Eval(props)
			if pErr != nil || !allowed {
				dropped++
				continue
			}
		}
		if hasFilters && !matchesAllFilters(props, allFilters) {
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
		items = append(items, buildObjectInstanceWithPlan(spaceSlug, namespace, objDef, pspPlan, row, true))
	}
	total := max(page.Total-dropped, len(items))
	return &QueryObjectsResult{
		OntologyURI: extsdk.FormatOntologyURI(namespace, objDef.ID), Namespace: namespace,
		ObjectType: objDef.ID, BackingKind: string(objDef.Backing.Kind),
		Items: items, Total: total, HasMore: offset+len(items) < total,
	}, true, nil
}

func (s *Service) fetchAuthorizedRowsCompiled(
	ctx context.Context,
	spaceID, spaceSlug string,
	principal extsdk.Principal,
	namespace string,
	cot *CompiledObjectType,
) ([]authorizedRow, error) {
	return s.fetchAuthorizedRowsWithOptionalFilters(ctx, spaceID, spaceSlug, principal, namespace, cot, nil)
}

func (s *Service) fetchAuthorizedRowsWithOptionalFilters(
	ctx context.Context,
	spaceID, spaceSlug string,
	principal extsdk.Principal,
	namespace string,
	cot *CompiledObjectType,
	filters []FilterClause,
) ([]authorizedRow, error) {
	storageInfo := s.inspectNativeTableStorage(ctx, spaceID, cot.Def)
	compiledOSP, filterSQL, filterArgs, pushedFilters, _, alwaysEmpty, err := compileQueryPushdownCompiled(cot, principal, filters, storageInfo)
	if err != nil {
		return nil, err
	}
	if alwaysEmpty {
		return []authorizedRow{}, nil
	}
	ospPred := compileOSPForRequest(cot, principal)
	if ospPred.err != nil {
		return nil, ospPred.err
	}
	if ospPred.isConst && !ospPred.constVal {
		return []authorizedRow{}, nil
	}
	return s.fetchAuthorizedRowsWithPushdown(ctx, spaceID, spaceSlug, principal, namespace, cot, ospPred, compiledOSP, pushedFilters, filterSQL, filterArgs)
}

func (s *Service) fetchAuthorizedRowsWithPushdown(
	ctx context.Context,
	spaceID, spaceSlug string,
	principal extsdk.Principal,
	namespace string,
	cot *CompiledObjectType,
	ospPred compiledPolicyPred,
	compiledOSP CompiledOSPSQL,
	pushedFilters []FilterClause,
	filterSQL string,
	filterArgs []any,
) ([]authorizedRow, error) {
	objDef := cot.Def
	nativeTbl, vfsAssets, extProj, _, _ := s.getBackends()

	var backingRows []BackingRecord
	var err error
	switch objDef.Backing.Kind {
	case extsdk.BackingKindNativeTable:
		if nativeTbl == nil {
			return nil, fmt.Errorf("%w: native_table backend is not connected", ErrBackingUnavailable)
		}
		backingRows, err = nativeTbl.QueryTableRows(ctx, spaceID, objDef.Backing.TableSlug, TableQueryRequest{
			SpaceSlug: spaceSlug, OSPWhereSQL: compiledOSP.SQL, OSPWhereArgs: compiledOSP.Args,
			Filters: pushedFilters, FilterWhereSQL: filterSQL, FilterWhereArgs: filterArgs,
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
			NumericProps:    cot.NumericProps,
		})
	case extsdk.BackingKindWireProvider:
		backingRows, err = s.queryWireProviderRecords(ctx, spaceID, spaceSlug, principal, namespace, objDef, pushedFilters, nil)
	default:
		return nil, fmt.Errorf("%w: unsupported backing kind %q", ErrInvalidInput, objDef.Backing.Kind)
	}
	if err != nil {
		return nil, err
	}

	needOSP := !(ospPred.isConst && ospPred.constVal)
	out := make([]authorizedRow, 0, len(backingRows))
	for _, br := range backingRows {
		props := normalizeObjectPropertiesCompiled(cot, br)
		// Defense-in-depth: ALWAYS evaluate principal-folded OSP in memory even when SQL pushdown ran.
		if needOSP {
			allowed, pErr := ospPred.Eval(props)
			if pErr != nil || !allowed {
				continue
			}
		}
		out = append(out, authorizedRow{
			id: extractObjectID(objDef, br, props), backingURI: br.BackingURI,
			props: props, lineage: br.Lineage, updatedAt: br.UpdatedAt,
		})
	}
	return out, nil
}

func (s *Service) fetchSingleAuthorizedRowCompiled(
	ctx context.Context,
	spaceID, spaceSlug string,
	principal extsdk.Principal,
	namespace string,
	cot *CompiledObjectType,
	objectID string,
) (*authorizedRow, error) {
	objDef := cot.Def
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

	props := normalizeObjectPropertiesCompiled(cot, *br)
	// Enforce OSP rowFilter fail-closed: unauthorized rows must not be revealed.
	if cot.HasOSP {
		ospPred := compileOSPForRequest(cot, principal)
		allowed, pErr := ospPred.Eval(props)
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

func normalizeObjectPropertiesCompiled(cot *CompiledObjectType, br BackingRecord) map[string]any {
	objDef := cot.Def
	props := cloneMapShallow(br.Properties)
	if objDef.PrimaryKey != "" {
		if _, exists := props[objDef.PrimaryKey]; !exists && br.ID != "" {
			props[objDef.PrimaryKey] = br.ID
		}
	}
	for _, pd := range cot.DefaultProps {
		if _, exists := props[pd.Key]; !exists {
			props[pd.Key] = pd.Default
		}
	}
	// Evaluate AOT-compiled formula properties using pooled VM.
	for _, cf := range cot.Formulas {
		if cf.Err != nil || cf.Prog == nil {
			continue
		}
		if val, err := runCompiledExpr(cf.Prog, props); err == nil {
			props[cf.Key] = val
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
			return fastStringVal(v)
		}
	}
	return ""
}

func buildObjectInstanceWithPlan(spaceSlug, namespace string, objDef extsdk.ObjectTypeDef, pspPlan *compiledPSPPlan, row authorizedRow, ownProps bool) ObjectInstance {
	maskedProps, maskedKeys := pspPlan.Apply(row.props, ownProps)
	title := ""
	if objDef.TitleProperty != "" {
		if v, ok := maskedProps[objDef.TitleProperty]; ok && v != nil {
			title = fastStringVal(v)
		}
	}
	if title == "" {
		title = row.id
	}
	return ObjectInstance{
		URI: FormatObjectURI(spaceSlug, namespace, objDef.ID, row.id), OntologyURI: extsdk.FormatOntologyURI(namespace, objDef.ID),
		Namespace: namespace, ObjectType: objDef.ID, ID: row.id, Title: title, BackingKind: objDef.Backing.Kind,
		BackingURI: row.backingURI, Properties: maskedProps, MaskedProperties: maskedKeys, Lineage: row.lineage, UpdatedAt: row.updatedAt,
	}
}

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
			if cmp, ok := policyCompareOrdered(val, f.Value); !ok || cmp <= 0 {
				return false
			}
		case "gte", ">=":
			if cmp, ok := policyCompareOrdered(val, f.Value); !ok || cmp < 0 {
				return false
			}
		case "lt", "<":
			if cmp, ok := policyCompareOrdered(val, f.Value); !ok || cmp >= 0 {
				return false
			}
		case "lte", "<=":
			if cmp, ok := policyCompareOrdered(val, f.Value); !ok || cmp > 0 {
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
		case "min", "max":
			isMax := strings.EqualFold(strings.TrimSpace(sp.Op), "max")
			best := math.Inf(1)
			if isMax {
				best = math.Inf(-1)
			}
			found := false
			for _, r := range rows {
				if f, ok := toFloat64(r.props[sp.Property]); ok {
					if !found || (isMax && f > best) || (!isMax && f < best) {
						best = f
						found = true
					}
				}
			}
			if found {
				out[alias] = best
			} else {
				out[alias] = nil
			}
		}
	}
	return out
}

func clampQueryPage(limit, offset int) (int, int) {
	if limit <= 0 {
		limit = defaultQueryLimit
	}
	if limit > maxQueryLimit {
		limit = maxQueryLimit
	}
	if offset < 0 {
		offset = 0
	}
	return limit, offset
}

func sliceBounds(total int, offset *int, limit int) (int, int) {
	if *offset > total {
		*offset = total
	}
	end := *offset + limit
	if end > total {
		end = total
	}
	return total, end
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
	prog, err := compileSandboxedFormulaExpr(expression)
	if err != nil {
		return nil, err
	}
	return runCompiledExpr(prog, env)
}
