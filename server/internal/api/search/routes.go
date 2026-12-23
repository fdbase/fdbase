package search

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"

	"github.com/realchendahuang/fdbase/server/internal/api/httpx"
	"github.com/realchendahuang/fdbase/server/internal/compose"
	"github.com/realchendahuang/fdbase/server/internal/ext/registry"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

type GlobalSearchInput struct {
	Q     string `query:"q"`
	Types string `query:"types"`
	Space string `query:"space"`
	Limit int    `query:"limit" default:"20"`
}

type GlobalSearchOutput struct {
	Body struct {
		Query  string                                `json:"query"`
		Total  int                                   `json:"total"`
		Counts map[string]int                        `json:"counts"`
		Groups map[string][]compose.GlobalSearchItem `json:"groups"`
		Items  []compose.GlobalSearchItem            `json:"items"`
	}
}

type ResolveResourceInput struct {
	URI string `query:"uri" minLength:"6"`
}

type ResolveResourceOutput struct {
	Body struct {
		URI               string                      `json:"uri"`
		Parsed            extsdk.ResourceURI          `json:"parsed"`
		Found             bool                        `json:"found"`
		Kind              string                      `json:"kind"`
		Title             string                      `json:"title"`
		Snippet           string                      `json:"snippet,omitempty"`
		SpaceID           string                      `json:"space_id"`
		SpaceSlug         string                      `json:"space_slug"`
		SpaceName         string                      `json:"space_name,omitempty"`
		RouteHint         string                      `json:"route_hint,omitempty"`
		Metadata          map[string]any              `json:"metadata,omitempty"`
		BacklinksCount    int                         `json:"backlinks_count"`
		InboundBacklinks  int                         `json:"inbound_backlinks"`
		OutboundBacklinks int                         `json:"outbound_backlinks"`
		CommentsCount     int                         `json:"comments_count"`
		Panels            []registry.RegisteredPanel  `json:"panels"`
		Actions           []registry.RegisteredAction `json:"actions"`
	}
}

// Handler adapts compose.SearchService to Huma HTTP routes.
type Handler struct {
	Service *compose.SearchService
}

var _ httpx.RouteRegistrar = (*Handler)(nil)

func (h *Handler) RegisterRaw(chi.Router, httpx.StreamingMounter) {}

func (h *Handler) RegisterHuma(api huma.API) {
	huma.Register(api, huma.Operation{
		OperationID: "global-federated-search",
		Method:      http.MethodGet,
		Path:        "/api/v1/search",
		Summary:     "Permission-first federated global search across documents, tables, records, projects, meetings, conversations, approvals, workflows, and apps",
		Tags:        []string{"Search"},
	}, func(ctx context.Context, in *GlobalSearchInput) (*GlobalSearchOutput, error) {
		res, err := h.Service.Search(ctx, in.Q, in.Types, in.Space, in.Limit)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &GlobalSearchOutput{}
		out.Body.Query = res.Query
		out.Body.Total = res.Total
		out.Body.Counts = res.Counts
		out.Body.Groups = res.Groups
		out.Body.Items = res.Items
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "resolve-fdb-resource",
		Method:      http.MethodGet,
		Path:        "/api/v1/resources/resolve",
		Summary:     "Universal fdb:// resource resolver returning canonical metadata, route hint, backlink/comment counts, and matching extension panels/actions",
		Tags:        []string{"Search"},
	}, func(ctx context.Context, in *ResolveResourceInput) (*ResolveResourceOutput, error) {
		res, err := h.Service.Resolve(ctx, in.URI)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &ResolveResourceOutput{}
		out.Body.URI = res.URI
		out.Body.Parsed = res.Parsed
		out.Body.Found = res.Found
		out.Body.Kind = res.Kind
		out.Body.Title = res.Title
		out.Body.Snippet = res.Snippet
		out.Body.SpaceID = res.SpaceID
		out.Body.SpaceSlug = res.SpaceSlug
		out.Body.SpaceName = res.SpaceName
		out.Body.RouteHint = res.RouteHint
		out.Body.Metadata = res.Metadata
		out.Body.BacklinksCount = res.BacklinksCount
		out.Body.InboundBacklinks = res.InboundBacklinks
		out.Body.OutboundBacklinks = res.OutboundBacklinks
		out.Body.CommentsCount = res.CommentsCount
		out.Body.Panels = res.Panels
		out.Body.Actions = res.Actions
		return out, nil
	})
}
