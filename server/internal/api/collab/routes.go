package collab

import (
	"context"
	"errors"
	"net/http"
	"strings"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"

	"github.com/realchendahuang/fdbase/server/internal/api/httpx"
	"github.com/realchendahuang/fdbase/server/internal/core/approvals"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/modules/conversations"
	"github.com/realchendahuang/fdbase/server/internal/modules/tables"
	modcollab "github.com/realchendahuang/fdbase/server/internal/modules/collab"
	"github.com/realchendahuang/fdbase/server/internal/storage"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

func init() {
	httpx.RegisterErrorMapper(func(err error) int {
		switch {
		case errors.Is(err, modcollab.ErrForbidden):
			return http.StatusForbidden
		case errors.Is(err, modcollab.ErrNotFound):
			return http.StatusNotFound
		case errors.Is(err, modcollab.ErrConflict):
			return http.StatusConflict
		case errors.Is(err, modcollab.ErrInvalidInput):
			return http.StatusBadRequest
		case errors.Is(err, modcollab.ErrDatabaseRequired):
			return http.StatusServiceUnavailable
		default:
			return 0
		}
	})
}

// Handler exposes Universal fdb:// Backlinks, Anchor Comments, Mentions Inbox & Dashboard Widgets HTTP endpoints.
type Handler struct {
	Auth                  *auth.Service
	Store                 storage.Store
	Collab                *modcollab.Service
	Tables                *tables.Store
	Conversations         *conversations.Service
	Approvals             *approvals.Service
	CheckURIProjectAccess func(ctx context.Context, rawURI string, write bool) error
	ResolveURITitle       func(ctx context.Context, parsed extsdk.ResourceURI) string
}

var _ httpx.RouteRegistrar = (*Handler)(nil)

func (h *Handler) RegisterRaw(chi.Router, httpx.StreamingMounter) {}

func (h *Handler) checkURIProjectAccess(ctx context.Context, rawURI string, write bool) error {
	if h.CheckURIProjectAccess == nil || strings.TrimSpace(rawURI) == "" {
		return nil
	}
	return h.CheckURIProjectAccess(ctx, rawURI, write)
}

type ListBacklinksInput struct {
	Slug string `path:"slug"`
	URI  string `query:"uri"`
}

type ListBacklinksOutput struct {
	Body struct {
		URI       string                `json:"uri"`
		TargetURI string                `json:"target_uri"`
		Inbound   []modcollab.Backlink  `json:"inbound"`
		Outbound  []modcollab.Backlink  `json:"outbound"`
		Nodes     []modcollab.GraphNode `json:"nodes"`
		Edges     []modcollab.GraphEdge `json:"edges"`
	}
}

type CreateBacklinkBodyInput struct {
	Slug string `path:"slug"`
	Body struct {
		FromURI  string   `json:"from_uri" minLength:"1"`
		ToURI    string   `json:"to_uri" minLength:"1"`
		Relation string   `json:"relation,omitempty"`
		Weight   *float32 `json:"weight,omitempty"`
	}
}

type BacklinkOutput struct {
	Body modcollab.Backlink
}

type DeleteBacklinkInput struct {
	Slug string `path:"slug"`
	ID   string `path:"id"`
}

type ListCommentsInput struct {
	Slug string `path:"slug"`
	URI  string `query:"uri"`
}

type ListCommentsOutput struct {
	Body struct {
		Items []modcollab.Comment `json:"items"`
	}
}

type CreateCommentBodyInput struct {
	Slug string `path:"slug"`
	Body struct {
		TargetURI  string         `json:"target_uri" minLength:"1"`
		ParentID   string         `json:"parent_id,omitempty"`
		AnchorJSON map[string]any `json:"anchor_json,omitempty"`
		Body       string         `json:"body" minLength:"1"`
		Mentions   []string       `json:"mentions,omitempty"`
	}
}

type ListMentionsInboxInput struct {
	OnlyOpen bool `query:"only_open" default:"false"`
	Limit    int  `query:"limit" default:"30"`
}

type ListMentionableUsersInput struct {
	Slug  string `path:"slug"`
	Q     string `query:"q"`
	Limit int    `query:"limit" default:"50"`
}

type ListMentionableUsersOutput struct {
	Body struct {
		Items []modcollab.MentionUser `json:"items"`
	}
}

type CommentOutput struct {
	Body modcollab.Comment
}

type UpdateCommentBodyInput struct {
	ID   string `path:"id"`
	Body modcollab.UpdateCommentInput
}

type ListWidgetsOutput struct {
	Body struct {
		Items []modcollab.DashboardWidget `json:"items"`
	}
}

type UpsertWidgetBodyInput struct {
	Body struct {
		ID         string         `json:"id,omitempty"`
		Kind       string         `json:"kind" minLength:"1"`
		LayoutJSON map[string]any `json:"layout_json,omitempty"`
		ConfigJSON map[string]any `json:"config_json,omitempty"`
		Position   int            `json:"position,omitempty"`
	}
}

type WidgetOutput struct {
	Body modcollab.DashboardWidget
}

func (h *Handler) RegisterHuma(api huma.API) {
	huma.Register(api, huma.Operation{
		OperationID: "list-space-backlinks",
		Method:      http.MethodGet,
		Path:        "/api/v1/spaces/{slug}/backlinks",
		Summary:     "List inbound and outbound fdb:// backlinks and lightweight graph (mod-collab)",
		Tags:        []string{"Collab"},
	}, func(ctx context.Context, in *ListBacklinksInput) (*ListBacklinksOutput, error) {
		out := &ListBacklinksOutput{}
		out.Body.URI = strings.TrimSpace(in.URI)
		out.Body.TargetURI = strings.TrimSpace(in.URI)
		out.Body.Inbound = []modcollab.Backlink{}
		out.Body.Outbound = []modcollab.Backlink{}
		out.Body.Nodes = []modcollab.GraphNode{}
		out.Body.Edges = []modcollab.GraphEdge{}
		if h.Collab == nil {
			return out, nil
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermRead); err != nil {
			return nil, err
		}
		if err := h.checkURIProjectAccess(ctx, in.URI, false); err != nil {
			return nil, err
		}
		graph, err := h.Collab.ListBacklinks(ctx, sp.ID, strings.TrimSpace(in.URI))
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		// Filter out edges pointing to private projects the caller cannot read.
		if h.CheckURIProjectAccess != nil && h.Auth != nil {
			filterBacklinks := func(list []modcollab.Backlink) []modcollab.Backlink {
				res := make([]modcollab.Backlink, 0, len(list))
				for _, bl := range list {
					if h.checkURIProjectAccess(ctx, bl.FromURI, false) != nil {
						continue
					}
					if h.checkURIProjectAccess(ctx, bl.ToURI, false) != nil {
						continue
					}
					res = append(res, bl)
				}
				return res
			}
			graph.Inbound = filterBacklinks(graph.Inbound)
			graph.Outbound = filterBacklinks(graph.Outbound)
			filteredEdges := make([]modcollab.GraphEdge, 0, len(graph.Edges))
			for _, e := range graph.Edges {
				if h.checkURIProjectAccess(ctx, e.FromURI, false) != nil ||
					h.checkURIProjectAccess(ctx, e.ToURI, false) != nil {
					continue
				}
				filteredEdges = append(filteredEdges, e)
			}
			graph.Edges = filteredEdges
			filteredNodes := make([]modcollab.GraphNode, 0, len(graph.Nodes))
			for _, n := range graph.Nodes {
				if h.checkURIProjectAccess(ctx, n.URI, false) != nil {
					continue
				}
				filteredNodes = append(filteredNodes, n)
			}
			graph.Nodes = filteredNodes
		}
		// Enrich backlink titles & kinds across spaces/modules so UI never shows raw UUID URIs.
		h.hydrateBacklinkGraphTitles(ctx, &graph)

		out.Body.URI = graph.TargetURI
		out.Body.TargetURI = graph.TargetURI
		out.Body.Inbound = graph.Inbound
		out.Body.Outbound = graph.Outbound
		out.Body.Nodes = graph.Nodes
		out.Body.Edges = graph.Edges
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "create-space-backlink",
		Method:        http.MethodPost,
		Path:          "/api/v1/spaces/{slug}/backlinks",
		Summary:       "Create a bidirectional fdb:// resource backlink in a space",
		Tags:          []string{"Collab"},
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, in *CreateBacklinkBodyInput) (*BacklinkOutput, error) {
		if h.Collab == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "collab module unavailable")
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermWrite); err != nil {
			return nil, err
		}
		if err := h.checkURIProjectAccess(ctx, in.Body.FromURI, true); err != nil {
			return nil, err
		}
		if err := h.checkURIProjectAccess(ctx, in.Body.ToURI, false); err != nil {
			return nil, err
		}
		bl, err := h.Collab.AddBacklink(ctx, modcollab.AddBacklinkInput{
			SpaceID:  sp.ID,
			FromURI:  in.Body.FromURI,
			ToURI:    in.Body.ToURI,
			Relation: in.Body.Relation,
			Weight:   in.Body.Weight,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &BacklinkOutput{Body: bl}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "delete-space-backlink",
		Method:      http.MethodDelete,
		Path:        "/api/v1/spaces/{slug}/backlinks/{id}",
		Summary:     "Delete an fdb:// backlink from a space",
		Tags:        []string{"Collab"},
	}, func(ctx context.Context, in *DeleteBacklinkInput) (*httpx.DeletedOutput, error) {
		if h.Collab == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "collab module unavailable")
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermWrite); err != nil {
			return nil, err
		}
		if err := h.Collab.DeleteBacklink(ctx, sp.ID, in.ID); err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &httpx.DeletedOutput{}
		out.Body.Deleted = in.ID
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-space-comments",
		Method:      http.MethodGet,
		Path:        "/api/v1/spaces/{slug}/comments",
		Summary:     "List anchored @mention comments bound to an fdb:// URI",
		Tags:        []string{"Collab"},
	}, func(ctx context.Context, in *ListCommentsInput) (*ListCommentsOutput, error) {
		if h.Collab == nil {
			out := &ListCommentsOutput{}
			out.Body.Items = []modcollab.Comment{}
			return out, nil
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermRead); err != nil {
			return nil, err
		}
		if err := h.checkURIProjectAccess(ctx, in.URI, false); err != nil {
			return nil, err
		}
		items, err := h.Collab.ListComments(ctx, sp.ID, strings.TrimSpace(in.URI))
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if h.CheckURIProjectAccess != nil && h.Auth != nil && strings.TrimSpace(in.URI) == "" {
			filtered := make([]modcollab.Comment, 0, len(items))
			for _, cm := range items {
				if h.checkURIProjectAccess(ctx, cm.TargetURI, false) == nil {
					filtered = append(filtered, cm)
				}
			}
			items = filtered
		}
		if items == nil {
			items = []modcollab.Comment{}
		}
		out := &ListCommentsOutput{}
		out.Body.Items = items
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "create-space-comment",
		Method:        http.MethodPost,
		Path:          "/api/v1/spaces/{slug}/comments",
		Summary:       "Create an anchored @mention comment on an fdb:// URI",
		Tags:          []string{"Collab"},
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, in *CreateCommentBodyInput) (*CommentOutput, error) {
		if h.Collab == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "collab module unavailable")
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermWrite); err != nil {
			return nil, err
		}
		if err := h.checkURIProjectAccess(ctx, in.Body.TargetURI, true); err != nil {
			return nil, err
		}
		comment, err := h.Collab.CreateComment(ctx, modcollab.CreateCommentInput{
			OrgID:      httpx.CurrentOrgID(ctx),
			SpaceID:    sp.ID,
			TargetURI:  in.Body.TargetURI,
			ParentID:   in.Body.ParentID,
			AnchorJSON: in.Body.AnchorJSON,
			AuthorID:   httpx.CurrentUserID(ctx),
			Body:       in.Body.Body,
			Mentions:   in.Body.Mentions,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &CommentOutput{Body: comment}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "resolve-comment",
		Method:      http.MethodPost,
		Path:        "/api/v1/comments/{id}/resolve",
		Summary:     "Mark an anchored comment thread as resolved",
		Tags:        []string{"Collab"},
	}, func(ctx context.Context, in *httpx.IDPathInput) (*CommentOutput, error) {
		if h.Collab == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "collab module unavailable")
		}
		existing, err := h.Collab.GetComment(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, existing.SpaceID, auth.PermWrite); err != nil {
			return nil, err
		}
		if err := h.checkURIProjectAccess(ctx, existing.TargetURI, true); err != nil {
			return nil, err
		}
		resolved, err := h.Collab.ResolveComment(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &CommentOutput{Body: resolved}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "update-comment",
		Method:      http.MethodPatch,
		Path:        "/api/v1/comments/{id}",
		Summary:     "Edit or toggle resolution of an anchored comment (author or admin/owner)",
		Tags:        []string{"Collab"},
	}, func(ctx context.Context, in *UpdateCommentBodyInput) (*CommentOutput, error) {
		if h.Collab == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "collab module unavailable")
		}
		existing, err := h.Collab.GetComment(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, existing.SpaceID, auth.PermWrite); err != nil {
			return nil, err
		}
		if err := h.checkURIProjectAccess(ctx, existing.TargetURI, true); err != nil {
			return nil, err
		}
		isAdmin := false
		if p, ok := auth.PrincipalFromContext(ctx); ok {
			isAdmin = p.User.Role == auth.RoleOwner || p.User.Role == auth.RoleAdmin
		} else if h.Auth == nil {
			isAdmin = true
		}
		updated, err := h.Collab.UpdateComment(ctx, in.ID, httpx.CurrentUserID(ctx), isAdmin, in.Body)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &CommentOutput{Body: updated}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "delete-comment",
		Method:      http.MethodDelete,
		Path:        "/api/v1/comments/{id}",
		Summary:     "Delete an anchored comment (author or admin/owner)",
		Tags:        []string{"Collab"},
	}, func(ctx context.Context, in *httpx.IDPathInput) (*httpx.DeletedOutput, error) {
		if h.Collab == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "collab module unavailable")
		}
		existing, err := h.Collab.GetComment(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, existing.SpaceID, auth.PermWrite); err != nil {
			return nil, err
		}
		if err := h.checkURIProjectAccess(ctx, existing.TargetURI, true); err != nil {
			return nil, err
		}
		isAdmin := false
		if p, ok := auth.PrincipalFromContext(ctx); ok {
			isAdmin = p.User.Role == auth.RoleOwner || p.User.Role == auth.RoleAdmin
		} else if h.Auth == nil {
			isAdmin = true
		}
		if err := h.Collab.DeleteComment(ctx, in.ID, httpx.CurrentUserID(ctx), isAdmin); err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &httpx.DeletedOutput{}
		out.Body.Deleted = in.ID
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "delete-dashboard-widget",
		Method:      http.MethodDelete,
		Path:        "/api/v1/dashboard/widgets/{id}",
		Summary:     "Delete a user's home dashboard widget",
		Tags:        []string{"Collab"},
	}, func(ctx context.Context, in *httpx.IDPathInput) (*httpx.DeletedOutput, error) {
		if h.Collab == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "collab module unavailable")
		}
		if err := h.Collab.DeleteWidget(ctx, httpx.CurrentOrgID(ctx), httpx.CurrentUserID(ctx), in.ID); err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &httpx.DeletedOutput{}
		out.Body.Deleted = in.ID
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-dashboard-widgets",
		Method:      http.MethodGet,
		Path:        "/api/v1/dashboard/widgets",
		Summary:     "List user-customizable home dashboard widgets",
		Tags:        []string{"Collab"},
	}, func(ctx context.Context, _ *struct{}) (*ListWidgetsOutput, error) {
		out := &ListWidgetsOutput{}
		out.Body.Items = []modcollab.DashboardWidget{}
		if h.Collab == nil || httpx.CurrentUserID(ctx) == "" {
			return out, nil
		}
		items, err := h.Collab.ListWidgets(ctx, httpx.CurrentOrgID(ctx), httpx.CurrentUserID(ctx))
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if items != nil {
			out.Body.Items = items
		}
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "upsert-dashboard-widget",
		Method:      http.MethodPost,
		Path:        "/api/v1/dashboard/widgets",
		Summary:     "Create or update a user home dashboard widget",
		Tags:        []string{"Collab"},
	}, func(ctx context.Context, in *UpsertWidgetBodyInput) (*WidgetOutput, error) {
		if h.Collab == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "collab module unavailable")
		}
		w, err := h.Collab.UpsertWidget(ctx, modcollab.UpsertWidgetInput{
			ID:         in.Body.ID,
			OrgID:      httpx.CurrentOrgID(ctx),
			UserID:     httpx.CurrentUserID(ctx),
			Kind:       in.Body.Kind,
			LayoutJSON: in.Body.LayoutJSON,
			ConfigJSON: in.Body.ConfigJSON,
			Position:   in.Body.Position,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &WidgetOutput{Body: w}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-collab-mentions-inbox",
		Method:      http.MethodGet,
		Path:        "/api/v1/collab/mentions",
		Summary:     "List anchored comments @mentioning the authenticated user across accessible spaces",
		Tags:        []string{"Collab"},
	}, func(ctx context.Context, in *ListMentionsInboxInput) (*ListCommentsOutput, error) {
		out := &ListCommentsOutput{}
		out.Body.Items = []modcollab.Comment{}
		uid := httpx.CurrentUserID(ctx)
		if h.Collab == nil || uid == "" {
			return out, nil
		}
		items, err := h.Collab.ListMentionsInbox(ctx, httpx.CurrentOrgID(ctx), uid, in.OnlyOpen, in.Limit)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if h.Auth != nil && len(items) > 0 {
			accessible, err := httpx.ListAccessibleSpaces(ctx, h.Auth, h.Store, auth.PermRead)
			if err != nil {
				return nil, err
			}
			allowed := make(map[string]struct{}, len(accessible))
			for _, sp := range accessible {
				allowed[sp.ID] = struct{}{}
			}
			filtered := make([]modcollab.Comment, 0, len(items))
			for _, cm := range items {
				if _, ok := allowed[cm.SpaceID]; !ok {
					continue
				}
				if h.CheckURIProjectAccess != nil && h.checkURIProjectAccess(ctx, cm.TargetURI, false) != nil {
					continue
				}
				filtered = append(filtered, cm)
			}
			items = filtered
		}
		if items != nil {
			out.Body.Items = items
		}
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-space-mentionable-users",
		Method:      http.MethodGet,
		Path:        "/api/v1/spaces/{slug}/mentionable-users",
		Summary:     "List safe active user directory entries (id, username, display_name) for @mention autocomplete",
		Tags:        []string{"Collab"},
	}, func(ctx context.Context, in *ListMentionableUsersInput) (*ListMentionableUsersOutput, error) {
		out := &ListMentionableUsersOutput{}
		out.Body.Items = []modcollab.MentionUser{}
		if h.Collab == nil {
			return out, nil
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermRead); err != nil {
			return nil, err
		}
		users, err := h.Collab.ListMentionableUsers(ctx, httpx.CurrentOrgID(ctx), in.Q, in.Limit)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if users != nil {
			out.Body.Items = users
		}
		return out, nil
	})
}

func (h *Handler) hydrateBacklinkGraphTitles(ctx context.Context, graph *modcollab.BacklinkGraph) {
	if graph == nil || (len(graph.Inbound) == 0 && len(graph.Outbound) == 0 && len(graph.Nodes) == 0) {
		return
	}
	titleCache := make(map[string]struct{ title, kind string })
	resolveOne := func(rawURI string) (string, string) {
		if cached, ok := titleCache[rawURI]; ok {
			return cached.title, cached.kind
		}
		parsed, err := extsdk.ParseURI(rawURI)
		if err != nil {
			titleCache[rawURI] = struct{ title, kind string }{}
			return "", ""
		}
		title := ""
		kind := parsed.Kind
		switch {
		case parsed.Kind == "file":
			title = parsed.ResourceID
			if idx := strings.LastIndex(title, "/"); idx >= 0 && idx+1 < len(title) {
				title = title[idx+1:]
			}
		case parsed.Kind == "table" && h.Tables != nil:
			if tws, tErr := h.Tables.GetTableWithSchema(ctx, parsed.ResourceID); tErr == nil {
				title = tws.Table.Name
			}
		case parsed.Kind == "conversation" && h.Conversations != nil:
			if cv, cErr := h.Conversations.GetConversation(ctx, parsed.ResourceID); cErr == nil {
				title = cv.Title
			}
		case (parsed.Kind == "approval" || parsed.Kind == "request") && h.Approvals != nil:
			if apv, aErr := h.Approvals.Get(ctx, parsed.ResourceID); aErr == nil && apv.Title != "" {
				title = apv.Title
			}
		default:
			if h.ResolveURITitle != nil {
				title = h.ResolveURITitle(ctx, parsed)
			}
		}
		titleCache[rawURI] = struct{ title, kind string }{title: title, kind: kind}
		return title, kind
	}

	for i := range graph.Inbound {
		graph.Inbound[i].FromTitle, graph.Inbound[i].FromKind = resolveOne(graph.Inbound[i].FromURI)
		graph.Inbound[i].ToTitle, graph.Inbound[i].ToKind = resolveOne(graph.Inbound[i].ToURI)
	}
	for i := range graph.Outbound {
		graph.Outbound[i].FromTitle, graph.Outbound[i].FromKind = resolveOne(graph.Outbound[i].FromURI)
		graph.Outbound[i].ToTitle, graph.Outbound[i].ToKind = resolveOne(graph.Outbound[i].ToURI)
	}
	for i := range graph.Nodes {
		t, _ := resolveOne(graph.Nodes[i].URI)
		if t != "" {
			graph.Nodes[i].Title = t
		}
	}
}
