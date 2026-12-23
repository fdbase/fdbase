package mcp

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"

	"github.com/realchendahuang/fdbase/server/internal/api/httpx"
	"github.com/realchendahuang/fdbase/server/internal/compose"
)

type CatalogOutput struct {
	Body compose.MCPCatalog
}

// Handler mounts compose.MCPService onto `/api/v1/mcp` and `/api/v1/mcp/catalog`.
type Handler struct {
	Service *compose.MCPService
}

var _ httpx.RouteRegistrar = (*Handler)(nil)

func (h *Handler) RegisterHuma(api huma.API) {
	huma.Register(api, huma.Operation{
		OperationID: "get-builtin-mcp-catalog",
		Method:      http.MethodGet,
		Path:        "/api/v1/mcp/catalog",
		Summary:     "Describe built-in FDBase MCP Streamable HTTP endpoint, tools, resources, and client configuration snippets",
		Tags:        []string{"DevStudio"},
	}, func(ctx context.Context, _ *struct{}) (*CatalogOutput, error) {
		origin := httpx.MetaFromContext(ctx).Origin
		return &CatalogOutput{Body: h.Service.BuildCatalog(ctx, origin)}, nil
	})
}

func (h *Handler) RegisterRaw(_ chi.Router, mountStreaming httpx.StreamingMounter) {
	mountStreaming(http.MethodPost, "/api/v1/mcp", h.Service.ServeHTTP)
	mountStreaming(http.MethodGet, "/api/v1/mcp", h.Service.ServeHTTP)
	mountStreaming(http.MethodDelete, "/api/v1/mcp", h.Service.ServeHTTP)
}
