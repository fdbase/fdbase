package spaces

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	coreops "github.com/fdbase/fdbase/server/internal/core/ops"
	"github.com/fdbase/fdbase/server/internal/storage"
)

// Handler exposes pure Layer 1 Spaces CRUD HTTP endpoints (zero Layer 3 KB/VFS dependencies).
type Handler struct {
	Auth                *auth.Service
	Store               storage.Store
	Audit               *coreops.AuditService
	SetSpaceModelPolicy func(ctx context.Context, spaceID, policy string) error
	OnSpaceCreated      func(ctx context.Context, sp storage.Space) error
}

var _ httpx.RouteRegistrar = (*Handler)(nil)

func (h *Handler) RegisterRaw(chi.Router, httpx.StreamingMounter) {}

type SpaceSlugPathInput struct {
	Slug string `path:"slug"`
}

type ListSpacesInput struct {
	IncludeAll bool `query:"include_all" doc:"When true, include the legacy org-all space in personal (opc) mode listings"`
}

type ListSpacesOutput struct {
	Body struct {
		Items            []storage.Space `json:"items"`
		DefaultSpaceSlug string          `json:"default_space_slug,omitempty"`
	}
}

type CreateSpaceInput struct {
	Body struct {
		Slug        string `json:"slug" minLength:"2" maxLength:"49" doc:"URL and directory slug"`
		Name        string `json:"name" minLength:"1" maxLength:"100"`
		Kind        string `json:"kind,omitempty" enum:",personal,department,enterprise,project"`
		Description string `json:"description,omitempty"`
		ModelPolicy string `json:"model_policy,omitempty" enum:",any,local_only"`
	}
}

type SpaceOutput struct {
	Body storage.Space
}

type SpaceDetailView struct {
	ID            string    `json:"id"`
	Slug          string    `json:"slug"`
	Name          string    `json:"name"`
	Kind          string    `json:"kind"`
	Description   string    `json:"description"`
	MountPath     string    `json:"mount_path"`
	ModelPolicy   string    `json:"model_policy,omitempty"`
	AllowCrossRef bool      `json:"allow_cross_ref"`
	CreatedAt     time.Time `json:"created_at"`
}

type SpaceDetailOutput struct {
	Body SpaceDetailView
}

type UpdateSpaceInput struct {
	Slug string `path:"slug"`
	Body struct {
		Name          *string `json:"name,omitempty"`
		Description   *string `json:"description,omitempty"`
		ModelPolicy   *string `json:"model_policy,omitempty" enum:",any,local_only"`
		AllowCrossRef *bool   `json:"allow_cross_ref,omitempty"`
	}
}

func (h *Handler) RegisterHuma(api huma.API) {
	huma.Register(api, huma.Operation{
		OperationID: "list-spaces",
		Method:      http.MethodGet,
		Path:        "/api/v1/spaces",
		Summary:     "List workspace spaces",
		Tags:        []string{"Spaces"},
	}, func(ctx context.Context, in *ListSpacesInput) (*ListSpacesOutput, error) {
		items, err := httpx.ListAccessibleSpaces(ctx, h.Auth, h.Store, auth.PermRead)
		if err != nil {
			return nil, err
		}
		if items == nil {
			items = []storage.Space{}
		}
		resolver := NewDefaultSpaceResolver()
		orgMode := auth.ModeEnterprise
		username := ""
		if p, ok := auth.PrincipalFromContext(ctx); ok {
			orgMode = auth.NormalizeMode(p.Org.Mode)
			username = p.User.Username
		}
		includeAll := in != nil && in.IncludeAll
		items = resolver.ConvergeList(orgMode, username, items, includeAll)
		out := &ListSpacesOutput{}
		out.Body.Items = items
		out.Body.DefaultSpaceSlug = resolver.DefaultSpaceSlug(orgMode, username, items)
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "create-space",
		Method:        http.MethodPost,
		Path:          "/api/v1/spaces",
		Summary:       "Create a workspace space",
		Tags:          []string{"Spaces"},
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, in *CreateSpaceInput) (*SpaceOutput, error) {
		p, err := httpx.RequireAdminOrOwner(ctx, h.Auth)
		if err != nil {
			return nil, err
		}
		kind := strings.TrimSpace(in.Body.Kind)
		if kind == "" {
			if h.Auth != nil && auth.NormalizeMode(p.Org.Mode) == auth.ModeOPC {
				kind = "personal"
			} else {
				kind = "department"
			}
		}
		sp, err := h.Store.CreateSpace(ctx, storage.CreateSpaceInput{
			OrgID:       p.Org.ID,
			OwnerID:     p.User.ID,
			Slug:        in.Body.Slug,
			Name:        in.Body.Name,
			Kind:        kind,
			Description: in.Body.Description,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		modelPolicy := "any"
		if mp := strings.TrimSpace(in.Body.ModelPolicy); mp == "local_only" && h.SetSpaceModelPolicy != nil {
			if err := h.SetSpaceModelPolicy(ctx, sp.ID, mp); err != nil {
				return nil, httpx.MapErr(err)
			}
			modelPolicy = mp
		}
		if h.OnSpaceCreated != nil {
			if err := h.OnSpaceCreated(ctx, sp); err != nil {
				return nil, httpx.NewCodedError(http.StatusInternalServerError, "INTERNAL_ERROR", "failed to initialize space directory: "+err.Error())
			}
		}
		h.Audit.Record(ctx, coreops.AuditWriteInput{
			OrgID:      sp.OrgID,
			SpaceID:    sp.ID,
			ActorType:  "user",
			ActorID:    p.User.ID,
			Action:     "space.created",
			TargetType: "space",
			TargetID:   sp.ID,
			Detail: map[string]any{
				"slug":         sp.Slug,
				"name":         sp.Name,
				"kind":         sp.Kind,
				"model_policy": modelPolicy,
			},
			IPAddr: httpx.MetaFromContext(ctx).ClientIP,
		})
		return &SpaceOutput{Body: sp}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "get-space",
		Method:      http.MethodGet,
		Path:        "/api/v1/spaces/{slug}",
		Summary:     "Get workspace space metadata including model_policy and allow_cross_ref",
		Tags:        []string{"Spaces"},
	}, func(ctx context.Context, in *SpaceSlugPathInput) (*SpaceDetailOutput, error) {
		sp, err := httpx.CheckSpaceSlugPermission(ctx, h.Auth, h.Store, in.Slug, auth.PermRead)
		if err != nil {
			return nil, err
		}
		view := SpaceDetailView{
			ID:          sp.ID,
			Slug:        sp.Slug,
			Name:        sp.Name,
			Kind:        sp.Kind,
			Description: sp.Description,
			MountPath:   sp.MountPath,
			ModelPolicy: "any",
			CreatedAt:   sp.CreatedAt,
		}
		if ext, ok := h.Store.(storage.ExtendedStore); ok {
			if detail, dErr := ext.GetSpaceDetail(ctx, sp.ID); dErr == nil {
				view.ModelPolicy = detail.ModelPolicy
				view.AllowCrossRef = detail.AllowCrossRef
			}
		}
		return &SpaceDetailOutput{Body: view}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "update-space",
		Method:      http.MethodPatch,
		Path:        "/api/v1/spaces/{slug}",
		Summary:     "Update workspace space name, description, model_policy, or allow_cross_ref",
		Tags:        []string{"Spaces"},
	}, func(ctx context.Context, in *UpdateSpaceInput) (*SpaceDetailOutput, error) {
		sp, err := httpx.CheckSpaceSlugPermission(ctx, h.Auth, h.Store, in.Slug, auth.PermAdmin)
		if err != nil {
			return nil, err
		}
		ext, ok := h.Store.(storage.ExtendedStore)
		if !ok {
			return nil, httpx.ErrDatabaseRequired("space update")
		}
		prevPolicy := ""
		if prevDetail, pErr := ext.GetSpaceDetail(ctx, sp.ID); pErr == nil {
			prevPolicy = prevDetail.ModelPolicy
		}
		detail, err := ext.UpdateSpace(ctx, sp.ID, storage.UpdateSpaceInput{
			Name:          in.Body.Name,
			Description:   in.Body.Description,
			ModelPolicy:   in.Body.ModelPolicy,
			AllowCrossRef: in.Body.AllowCrossRef,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		auditAction := "space.updated"
		if in.Body.ModelPolicy != nil && strings.TrimSpace(*in.Body.ModelPolicy) != "" {
			auditAction = "space.model_policy_updated"
			if h.SetSpaceModelPolicy != nil {
				_ = h.SetSpaceModelPolicy(ctx, detail.ID, detail.ModelPolicy)
			}
		}
		h.Audit.Record(ctx, coreops.AuditWriteInput{
			OrgID:      httpx.CurrentOrgID(ctx),
			SpaceID:    detail.ID,
			ActorType:  "user",
			ActorID:    httpx.CurrentUserID(ctx),
			Action:     auditAction,
			TargetType: "space",
			TargetID:   detail.ID,
			Detail: map[string]any{
				"slug":                  detail.Slug,
				"name":                  detail.Name,
				"previous_model_policy": prevPolicy,
				"model_policy":          detail.ModelPolicy,
				"allow_cross_ref":       detail.AllowCrossRef,
			},
			IPAddr: httpx.MetaFromContext(ctx).ClientIP,
		})
		view := SpaceDetailView{
			ID:            detail.ID,
			Slug:          detail.Slug,
			Name:          detail.Name,
			Kind:          detail.Kind,
			Description:   detail.Description,
			MountPath:     detail.MountPath,
			ModelPolicy:   detail.ModelPolicy,
			AllowCrossRef: detail.AllowCrossRef,
			CreatedAt:     detail.CreatedAt,
		}
		return &SpaceDetailOutput{Body: view}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "delete-space",
		Method:      http.MethodDelete,
		Path:        "/api/v1/spaces/{slug}",
		Summary:     "Delete a non-default workspace space (owner or admin only)",
		Tags:        []string{"Spaces"},
	}, func(ctx context.Context, in *SpaceSlugPathInput) (*httpx.DeletedOutput, error) {
		if _, err := httpx.RequireSessionCookie(ctx, h.Auth); err != nil {
			return nil, err
		}
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		slug := strings.TrimSpace(in.Slug)
		if slug == "org-all" {
			return nil, httpx.NewCodedError(http.StatusBadRequest, "INVALID_INPUT", "cannot delete the default org-all space")
		}
		orgID := httpx.CurrentOrgID(ctx)
		sp, err := h.Store.GetSpaceBySlug(ctx, orgID, slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		ext, ok := h.Store.(storage.ExtendedStore)
		if !ok {
			return nil, httpx.ErrDatabaseRequired("space deletion")
		}
		if err := ext.DeleteSpace(ctx, sp.ID, orgID); err != nil {
			if errors.Is(err, storage.ErrNotFound) {
				return nil, httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", "space not found")
			}
			return nil, httpx.MapErr(err)
		}
		if h.Auth != nil {
			h.Auth.InvalidateSpace(sp.ID)
		}
		if h.SetSpaceModelPolicy != nil {
			_ = h.SetSpaceModelPolicy(ctx, sp.ID, "")
		}
		h.Audit.Record(ctx, coreops.AuditWriteInput{
			OrgID:      orgID,
			SpaceID:    sp.ID,
			ActorType:  "user",
			ActorID:    httpx.CurrentUserID(ctx),
			Action:     "space.deleted",
			TargetType: "space",
			TargetID:   sp.ID,
			Detail: map[string]any{
				"slug": sp.Slug,
				"name": sp.Name,
			},
			IPAddr: httpx.MetaFromContext(ctx).ClientIP,
		})
		out := &httpx.DeletedOutput{}
		out.Body.Deleted = sp.Slug
		return out, nil
	})
}
