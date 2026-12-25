package ontology

import (
	"context"
	"fmt"
	"sort"
	"strings"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// GraphQueryInput configures a composite AIP graph query combining root filtering/aggregation,
// 1..5 hop semi-join traversal, and target filtering/sorting/aggregation in a single call.
type GraphQueryInput struct {
	Namespace        string          `json:"namespace"`
	RootObjectType   string          `json:"root_object_type,omitempty"`
	RootFilters      []FilterClause  `json:"root_filters,omitempty"`
	RootSort         []SortSpec      `json:"root_sort,omitempty"`
	RootAggregates   []AggregateSpec `json:"root_aggregates,omitempty"`
	RootLimit        int             `json:"root_limit,omitempty"`
	RootOffset       int             `json:"root_offset,omitempty"`
	LinkPath         []string        `json:"link_path,omitempty"`
	TargetFilters    []FilterClause  `json:"target_filters,omitempty"`
	TargetSort       []SortSpec      `json:"target_sort,omitempty"`
	TargetAggregates []AggregateSpec `json:"target_aggregates,omitempty"`
	TargetLimit      int             `json:"target_limit,omitempty"`
}

// GraphQueryResult returns root items/aggregations alongside traversed target items/aggregations and edges.
type GraphQueryResult struct {
	Namespace          string           `json:"namespace"`
	RootObjectType     string           `json:"root_object_type"`
	RootItems          []ObjectInstance `json:"root_items"`
	RootTotal          int              `json:"root_total"`
	RootHasMore        bool             `json:"root_has_more"`
	RootAggregations   map[string]any   `json:"root_aggregations,omitempty"`
	LinkPath           []string         `json:"link_path,omitempty"`
	TargetObjectType   string           `json:"target_object_type,omitempty"`
	TargetItems        []ObjectInstance `json:"target_items,omitempty"`
	TargetTotal        int              `json:"target_total,omitempty"`
	TargetAggregations map[string]any   `json:"target_aggregations,omitempty"`
	Edges              []LinkEdge       `json:"edges,omitempty"`
}

// QueryGraph executes root semantic query + optional multi-hop semi-join traversal + SQL/target
// aggregations in a single API/MCP call, enforcing OSP and PSP fail-closed on every hop.
func (s *Service) QueryGraph(
	ctx context.Context,
	spaceID, spaceSlug string,
	principal extsdk.Principal,
	in GraphQueryInput,
) (*GraphQueryResult, error) {
	compiled, err := s.getCompiledSchema(ctx, spaceID, in.Namespace)
	if err != nil {
		return nil, err
	}

	rootObjType := strings.TrimSpace(in.RootObjectType)
	if rootObjType == "" && len(in.LinkPath) > 0 {
		if lt, ok := compiled.Links[strings.TrimSpace(in.LinkPath[0])]; ok {
			rootObjType = lt.From
		}
	}
	if rootObjType == "" {
		return nil, fmt.Errorf("%w: root_object_type or link_path is required", ErrInvalidInput)
	}
	if _, ok := compiled.Objects[rootObjType]; !ok {
		return nil, fmt.Errorf("%w: root objectType %q not found in namespace %q", ErrNotFound, rootObjType, in.Namespace)
	}

	// Validate LinkPath and target PSP restrictions BEFORE touching any backing data (fail-closed).
	var finalObj *CompiledObjectType
	if len(in.LinkPath) > 0 {
		if len(in.LinkPath) > maxTraverseDepth {
			return nil, fmt.Errorf("%w: link_path depth %d exceeds max %d", ErrInvalidInput, len(in.LinkPath), maxTraverseDepth)
		}
		var prevTo string
		for i, rawLT := range in.LinkPath {
			ltID := strings.TrimSpace(rawLT)
			lt, ok := compiled.Links[ltID]
			if !ok {
				return nil, fmt.Errorf("%w: linkType %q not found in namespace %q", ErrNotFound, ltID, in.Namespace)
			}
			if i == 0 && lt.From != rootObjType {
				return nil, fmt.Errorf("%w: link_path[0] %q starts at %q, expected %q", ErrInvalidInput, lt.ID, lt.From, rootObjType)
			}
			if i > 0 && lt.From != prevTo {
				return nil, fmt.Errorf("%w: discontinuous link_path at %q (expected from %q, got %q)", ErrInvalidInput, lt.ID, prevTo, lt.From)
			}
			toObj, ok := compiled.Objects[lt.To]
			if !ok {
				return nil, fmt.Errorf("%w: target objectType %q not found", ErrNotFound, lt.To)
			}
			prevTo = lt.To
			finalObj = toObj
		}

		for _, agg := range in.TargetAggregates {
			if agg.Property != "" && !isPropertyAllowedCompiled(finalObj, principal, agg.Property) {
				return nil, fmt.Errorf("%w: cannot aggregate restricted target property %q", ErrForbidden, agg.Property)
			}
		}
		for _, flt := range in.TargetFilters {
			if flt.Property != "" && !isPropertyAllowedCompiled(finalObj, principal, flt.Property) {
				return nil, fmt.Errorf("%w: cannot filter on restricted target property %q", ErrForbidden, flt.Property)
			}
		}
		for _, sp := range in.TargetSort {
			if sp.Property != "" && !isPropertyAllowedCompiled(finalObj, principal, sp.Property) {
				return nil, fmt.Errorf("%w: cannot sort on restricted target property %q", ErrForbidden, sp.Property)
			}
		}
	}

	rootRes, err := s.QueryObjects(ctx, spaceID, spaceSlug, principal, QueryObjectsInput{
		Namespace:  in.Namespace,
		ObjectType: rootObjType,
		Filters:    in.RootFilters,
		Sort:       in.RootSort,
		Aggregates: in.RootAggregates,
		Limit:      in.RootLimit,
		Offset:     in.RootOffset,
	})
	if err != nil {
		return nil, err
	}

	out := &GraphQueryResult{
		Namespace:        in.Namespace,
		RootObjectType:   rootRes.ObjectType,
		RootItems:        rootRes.Items,
		RootTotal:        rootRes.Total,
		RootHasMore:      rootRes.HasMore,
		RootAggregations: rootRes.Aggregations,
	}
	if len(in.LinkPath) == 0 {
		return out, nil
	}

	out.LinkPath = append([]string(nil), in.LinkPath...)
	out.TargetObjectType = finalObj.Def.ID
	out.Edges = []LinkEdge{}
	out.TargetItems = []ObjectInstance{}

	if len(rootRes.Items) == 0 {
		if len(in.TargetAggregates) > 0 {
			out.TargetAggregations = computeAggregations(nil, in.TargetAggregates)
		}
		return out, nil
	}

	rootIDs := make([]string, len(rootRes.Items))
	for i, item := range rootRes.Items {
		rootIDs[i] = item.ID
	}

	_, traversedFinal, targetRows, edges, err := s.traverseLinksAuthorizedRows(
		ctx, spaceID, spaceSlug, principal, compiled, in.Namespace, in.LinkPath, rootIDs,
	)
	if err != nil {
		return nil, err
	}

	filteredTargets := targetRows
	if len(in.TargetFilters) > 0 {
		filteredTargets = make([]authorizedRow, 0, len(targetRows))
		survivingIDs := make(map[string]struct{}, len(targetRows))
		for _, row := range targetRows {
			if matchesAllFilters(row.props, in.TargetFilters) {
				filteredTargets = append(filteredTargets, row)
				survivingIDs[row.id] = struct{}{}
			}
		}
		lastLink := in.LinkPath[len(in.LinkPath)-1]
		prunedEdges := make([]LinkEdge, 0, len(edges))
		for _, e := range edges {
			if e.LinkType == lastLink {
				if _, ok := survivingIDs[e.ToID]; !ok {
					continue
				}
			}
			prunedEdges = append(prunedEdges, e)
		}
		edges = prunedEdges
	}

	if len(in.TargetAggregates) > 0 {
		out.TargetAggregations = computeAggregations(filteredTargets, in.TargetAggregates)
	}
	if len(in.TargetSort) > 0 {
		sortAuthorizedRows(filteredTargets, in.TargetSort)
	} else {
		sort.SliceStable(filteredTargets, func(i, j int) bool {
			return filteredTargets[i].id < filteredTargets[j].id
		})
	}

	out.TargetTotal = len(filteredTargets)
	targetLimit := in.TargetLimit
	if targetLimit <= 0 {
		targetLimit = defaultQueryLimit
	}
	if targetLimit > maxQueryLimit {
		targetLimit = maxQueryLimit
	}
	if len(filteredTargets) > targetLimit {
		filteredTargets = filteredTargets[:targetLimit]
	}

	pspPlan := compilePSPPlan(traversedFinal, principal)
	items := make([]ObjectInstance, 0, len(filteredTargets))
	for _, r := range filteredTargets {
		items = append(items, buildObjectInstanceWithPlan(spaceSlug, in.Namespace, traversedFinal.Def, &pspPlan, r, true))
	}
	out.TargetItems = items
	if edges != nil {
		out.Edges = edges
	}
	return out, nil
}
