package ontology

import (
	"context"
	"net/http"
	"sort"
	"strings"

	"github.com/danielgtaylor/huma/v2"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	modontology "github.com/fdbase/fdbase/server/internal/modules/ontology"
	"github.com/fdbase/fdbase/server/internal/storage"
)

// BatchQueryHTTPItem describes one semantic object query inside POST /api/v1/ontology/batch-query.
type BatchQueryHTTPItem struct {
	Key        string                      `json:"key,omitempty"`
	SpaceSlug  string                      `json:"space_slug,omitempty"`
	Namespace  string                      `json:"namespace" minLength:"1"`
	ObjectType string                      `json:"object_type" minLength:"1"`
	Filters    []modontology.FilterClause  `json:"filters,omitempty"`
	Where      map[string]any              `json:"where,omitempty"`
	Sort       []modontology.SortSpec      `json:"sort,omitempty"`
	Aggregates []modontology.AggregateSpec `json:"aggregates,omitempty"`
	Limit      int                         `json:"limit,omitempty"`
	Offset     int                         `json:"offset,omitempty"`
}

// BatchQueryHTTPInput configures concurrent multi-query execution in 1 HTTP RTT.
type BatchQueryHTTPInput struct {
	Body struct {
		SpaceSlug string               `json:"space_slug,omitempty"`
		Queries   []BatchQueryHTTPItem `json:"queries" minItems:"1" maxItems:"32"`
	}
}

// BatchQueryHTTPOutput returns ordered per-query results (or fail-closed per-query errors).
type BatchQueryHTTPOutput struct {
	Body modontology.BatchQueryResult
}

// GraphQueryHTTPInput configures a composite AIP root-filter + multi-hop traverse + aggregation call.
type GraphQueryHTTPInput struct {
	Slug      string `path:"slug"`
	Namespace string `path:"namespace"`
	Body      struct {
		RootObjectType   string                      `json:"root_object_type,omitempty"`
		RootFilters      []modontology.FilterClause  `json:"root_filters,omitempty"`
		RootSort         []modontology.SortSpec      `json:"root_sort,omitempty"`
		RootAggregates   []modontology.AggregateSpec `json:"root_aggregates,omitempty"`
		RootLimit        int                         `json:"root_limit,omitempty"`
		RootOffset       int                         `json:"root_offset,omitempty"`
		LinkPath         []string                    `json:"link_path,omitempty"`
		TargetFilters    []modontology.FilterClause  `json:"target_filters,omitempty"`
		TargetSort       []modontology.SortSpec      `json:"target_sort,omitempty"`
		TargetAggregates []modontology.AggregateSpec `json:"target_aggregates,omitempty"`
		TargetLimit      int                         `json:"target_limit,omitempty"`
	}
}

// GraphQueryHTTPOutput wraps GraphQueryResult.
type GraphQueryHTTPOutput struct {
	Body modontology.GraphQueryResult
}

// ScenarioSimulateHTTPInput configures a zero-copy ephemeral multi-step Action What-If simulation.
type ScenarioSimulateHTTPInput struct {
	Slug      string `path:"slug"`
	Namespace string `path:"namespace"`
	Body      struct {
		Steps    []modontology.ScenarioActionStep `json:"steps" minItems:"1" maxItems:"32"`
		ReadBack []modontology.ScenarioReadSpec   `json:"read_back,omitempty"`
	}
}

// ScenarioSimulateHTTPOutput wraps ScenarioSimulateResult.
type ScenarioSimulateHTTPOutput struct {
	Body modontology.ScenarioSimulateResult
}

func (h *Handler) registerAIPRoutes(api huma.API) {
	huma.Register(api, huma.Operation{
		OperationID: "batch-query-ontology-objects",
		Method:      http.MethodPost,
		Path:        "/api/v1/ontology/batch-query",
		Summary:     "Execute multiple Ontology object queries concurrently in 1 HTTP RTT with bounded concurrency and fail-closed OSP/PSP",
		Tags:        []string{"Ontology"},
	}, func(ctx context.Context, in *BatchQueryHTTPInput) (*BatchQueryHTTPOutput, error) {
		if h.Ontology == nil {
			return nil, httpx.ErrServiceUnavailable("ontology engine")
		}
		if len(in.Body.Queries) == 0 {
			return nil, huma.Error400BadRequest("queries must not be empty")
		}
		if len(in.Body.Queries) > modontology.MaxBatchQueryItems {
			return nil, huma.Error400BadRequest("queries exceeds maximum batch size")
		}

		// Resolve & verify Space ACL fail-closed once per distinct space_slug in this batch.
		defaultSlug := strings.TrimSpace(in.Body.SpaceSlug)
		allUseDefaultSpace := defaultSlug != ""
		for _, q := range in.Body.Queries {
			if s := strings.TrimSpace(q.SpaceSlug); s != "" && s != defaultSlug {
				allUseDefaultSpace = false
				break
			}
		}
		type spaceResolution struct {
			sp  storage.Space
			err error
		}
		resolvedSpaces := make(map[string]spaceResolution, 4)
		if allUseDefaultSpace {
			sp, err := h.resolveAuthorizedSpace(ctx, defaultSlug, auth.PermRead)
			if err != nil {
				return nil, err
			}
			resolvedSpaces[defaultSlug] = spaceResolution{sp: sp}
		}
		resolveSpace := func(slug string) (storage.Space, error) {
			s := strings.TrimSpace(slug)
			if s == "" {
				return storage.Space{}, modontology.ErrInvalidInput
			}
			if cached, ok := resolvedSpaces[s]; ok {
				return cached.sp, cached.err
			}
			sp, err := h.resolveAuthorizedSpace(ctx, s, auth.PermRead)
			if err != nil {
				if se, ok := err.(huma.StatusError); ok {
					switch se.GetStatus() {
					case http.StatusForbidden, http.StatusUnauthorized:
						err = modontology.ErrForbidden
					case http.StatusNotFound:
						err = modontology.ErrNotFound
					}
				}
			}
			resolvedSpaces[s] = spaceResolution{sp: sp, err: err}
			return sp, err
		}

		batchItems := make([]modontology.ResolvedBatchQuery, len(in.Body.Queries))
		for i, q := range in.Body.Queries {
			targetSlug := strings.TrimSpace(q.SpaceSlug)
			if targetSlug == "" {
				targetSlug = defaultSlug
			}
			sp, sErr := resolveSpace(targetSlug)
			filters := append([]modontology.FilterClause(nil), q.Filters...)
			if len(q.Where) > 0 {
				keys := make([]string, 0, len(q.Where))
				for k := range q.Where {
					keys = append(keys, k)
				}
				sort.Strings(keys)
				for _, k := range keys {
					filters = append(filters, modontology.FilterClause{Property: k, Op: "eq", Value: q.Where[k]})
				}
			}
			batchItems[i] = modontology.ResolvedBatchQuery{
				Key:       q.Key,
				SpaceID:   sp.ID,
				SpaceSlug: sp.Slug,
				PreError:  sErr,
				Input: modontology.QueryObjectsInput{
					Namespace:  q.Namespace,
					ObjectType: q.ObjectType,
					Filters:    filters,
					Sort:       q.Sort,
					Aggregates: q.Aggregates,
					Limit:      q.Limit,
					Offset:     q.Offset,
				},
			}
		}

		res, err := h.Ontology.BatchQueryObjects(ctx, httpx.CurrentSDKPrincipal(ctx), batchItems)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &BatchQueryHTTPOutput{Body: *res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "query-ontology-graph",
		Method:      http.MethodPost,
		Path:        "/api/v1/ontology/spaces/{slug}/namespaces/{namespace}/graph-query",
		Summary:     "Execute composite root query, multi-hop typed traversal, and aggregations in 1 call with OSP/PSP enforcement",
		Tags:        []string{"Ontology"},
	}, func(ctx context.Context, in *GraphQueryHTTPInput) (*GraphQueryHTTPOutput, error) {
		sp, err := h.resolveAuthorizedSpace(ctx, in.Slug, auth.PermRead)
		if err != nil {
			return nil, err
		}
		res, err := h.Ontology.QueryGraph(ctx, sp.ID, sp.Slug, httpx.CurrentSDKPrincipal(ctx), modontology.GraphQueryInput{
			Namespace:        in.Namespace,
			RootObjectType:   in.Body.RootObjectType,
			RootFilters:      in.Body.RootFilters,
			RootSort:         in.Body.RootSort,
			RootAggregates:   in.Body.RootAggregates,
			RootLimit:        in.Body.RootLimit,
			RootOffset:       in.Body.RootOffset,
			LinkPath:         in.Body.LinkPath,
			TargetFilters:    in.Body.TargetFilters,
			TargetSort:       in.Body.TargetSort,
			TargetAggregates: in.Body.TargetAggregates,
			TargetLimit:      in.Body.TargetLimit,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &GraphQueryHTTPOutput{Body: *res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "simulate-ontology-scenario",
		Method:      http.MethodPost,
		Path:        "/api/v1/ontology/spaces/{slug}/namespaces/{namespace}/scenarios/simulate",
		Summary:     "Chain N Kinetic Action dry-runs in a zero-copy in-memory ScenarioOverlay with 0 DB mutations and L1 HITL prediction",
		Tags:        []string{"Ontology"},
	}, func(ctx context.Context, in *ScenarioSimulateHTTPInput) (*ScenarioSimulateHTTPOutput, error) {
		sp, err := h.resolveAuthorizedSpace(ctx, in.Slug, auth.PermRead)
		if err != nil {
			return nil, err
		}
		res, err := h.Ontology.SimulateScenario(ctx, sp.ID, sp.Slug, httpx.CurrentSDKPrincipal(ctx), modontology.ScenarioSimulateInput{
			Namespace: in.Namespace,
			Steps:     in.Body.Steps,
			ReadBack:  in.Body.ReadBack,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &ScenarioSimulateHTTPOutput{Body: *res}, nil
	})
}
