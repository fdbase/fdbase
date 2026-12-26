package auth

import (
	"context"
	"net/http"
	"strings"

	"github.com/danielgtaylor/huma/v2"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	coreauth "github.com/fdbase/fdbase/server/internal/core/auth"
	coreops "github.com/fdbase/fdbase/server/internal/core/ops"
)

type UserABACOutput struct {
	Body struct {
		UserID        string         `json:"user_id"`
		OrgID         string         `json:"org_id"`
		Role          string         `json:"role"`
		ABACAttrs     map[string]any `json:"abac_attrs"`
		BusinessRoles []string       `json:"business_roles"`
	}
}

type UpdateUserABACBodyInput struct {
	ID   string `path:"id"`
	Body struct {
		ABACAttrs     map[string]any `json:"abac_attrs,omitempty"`
		BusinessRoles *[]string      `json:"business_roles,omitempty"`
	}
}

type ListBusinessRolesOutput struct {
	Body struct {
		Items []coreauth.FitoutBusinessRole `json:"items"`
	}
}

type UpsertBusinessRoleBodyInput struct {
	Body struct {
		Slug          string         `json:"slug" minLength:"2"`
		Name          string         `json:"name,omitempty"`
		Description   string         `json:"description,omitempty"`
		PackSlug      string         `json:"pack_slug,omitempty"`
		DefaultScopes []string       `json:"default_scopes,omitempty"`
		ABACDefaults  map[string]any `json:"abac_defaults,omitempty"`
	}
}

type BusinessRoleOutput struct {
	Body coreauth.FitoutBusinessRole
}

type BusinessRoleSlugPathInput struct {
	Slug string `path:"slug"`
}

func (h *Handler) registerABACRoutes(api huma.API) {
	huma.Register(api, huma.Operation{
		OperationID: "get-user-abac",
		Method:      http.MethodGet,
		Path:        "/api/v1/users/{id}/abac",
		Summary:     "Inspect controlled ABAC attributes and Fit-Out business roles for an organization user (owner/admin only)",
		Tags:        []string{"Users"},
	}, func(ctx context.Context, in *httpx.IDPathInput) (*UserABACOutput, error) {
		if h.Auth == nil {
			return nil, httpx.ErrServiceUnavailable("auth service")
		}
		p, err := httpx.RequireAdminOrOwner(ctx, h.Auth)
		if err != nil {
			return nil, err
		}
		u, err := h.Auth.GetUserABAC(ctx, p.Org.ID, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return buildUserABACOutput(u), nil
	})

	handleUpdateUserABAC := func(ctx context.Context, in *UpdateUserABACBodyInput) (*UserABACOutput, error) {
		if h.Auth == nil {
			return nil, httpx.ErrServiceUnavailable("auth service")
		}
		if _, err := httpx.RequireSessionCookie(ctx, h.Auth); err != nil {
			return nil, err
		}
		p, err := httpx.RequireAdminOrOwner(ctx, h.Auth)
		if err != nil {
			return nil, err
		}
		updated, err := h.Auth.UpdateUserABAC(ctx, p.User, in.ID, coreauth.UpdateUserABACInput{
			ABACAttrs:     in.Body.ABACAttrs,
			BusinessRoles: in.Body.BusinessRoles,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		h.Audit.Record(ctx, coreops.AuditWriteInput{
			OrgID:      p.Org.ID,
			ActorType:  "user",
			ActorID:    p.User.ID,
			Action:     "user.abac_updated",
			TargetType: "user",
			TargetID:   updated.ID,
			IPAddr:     httpx.MetaFromContext(ctx).ClientIP,
			Detail: map[string]any{
				"username":       updated.Username,
				"business_roles": updated.BusinessRoles,
			},
		})
		return buildUserABACOutput(updated), nil
	}

	huma.Register(api, huma.Operation{
		OperationID: "update-user-abac",
		Method:      http.MethodPatch,
		Path:        "/api/v1/users/{id}/abac",
		Summary:     "Update controlled ABAC attributes and Fit-Out business role bindings for an organization user (owner/admin cookie-only)",
		Tags:        []string{"Users"},
	}, handleUpdateUserABAC)

	huma.Register(api, huma.Operation{
		OperationID: "put-user-abac",
		Method:      http.MethodPut,
		Path:        "/api/v1/users/{id}/abac",
		Summary:     "Update controlled ABAC attributes and Fit-Out business role bindings for an organization user via PUT (owner/admin cookie-only)",
		Tags:        []string{"Users"},
	}, handleUpdateUserABAC)

	huma.Register(api, huma.Operation{
		OperationID: "list-business-roles",
		Method:      http.MethodGet,
		Path:        "/api/v1/auth/business-roles",
		Summary:     "List declarative Fit-Out business roles registered in the current organization",
		Tags:        []string{"Auth"},
	}, func(ctx context.Context, _ *struct{}) (*ListBusinessRolesOutput, error) {
		if h.Auth == nil {
			return &ListBusinessRolesOutput{Body: struct {
				Items []coreauth.FitoutBusinessRole `json:"items"`
			}{Items: []coreauth.FitoutBusinessRole{}}}, nil
		}
		p, ok := coreauth.PrincipalFromContext(ctx)
		if !ok {
			return nil, httpx.NewCodedError(http.StatusUnauthorized, "AUTH_UNAUTHORIZED", "authentication required")
		}
		items, err := h.Auth.ListBusinessRoles(ctx, p.Org.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if items == nil {
			items = []coreauth.FitoutBusinessRole{}
		}
		out := &ListBusinessRolesOutput{}
		out.Body.Items = items
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "upsert-business-role",
		Method:      http.MethodPut,
		Path:        "/api/v1/auth/business-roles",
		Summary:     "Create or update a declarative Fit-Out business role for OSP and HITL approverRoles (owner/admin/fde)",
		Tags:        []string{"Auth"},
	}, func(ctx context.Context, in *UpsertBusinessRoleBodyInput) (*BusinessRoleOutput, error) {
		if h.Auth == nil {
			return nil, httpx.ErrServiceUnavailable("auth service")
		}
		p, ok := coreauth.PrincipalFromContext(ctx)
		if !ok {
			return nil, httpx.NewCodedError(http.StatusUnauthorized, "AUTH_UNAUTHORIZED", "authentication required")
		}
		if p.AuthMethod == coreauth.AuthMethodBearer && !p.HasScope("ext:manage") {
			return nil, httpx.NewCodedError(http.StatusForbidden, "FORBIDDEN", "session cookie or ext:manage scope required")
		}
		role, err := h.Auth.UpsertBusinessRole(ctx, p.User, coreauth.UpsertBusinessRoleInput{
			Slug:          in.Body.Slug,
			Name:          in.Body.Name,
			Description:   in.Body.Description,
			PackSlug:      in.Body.PackSlug,
			DefaultScopes: in.Body.DefaultScopes,
			ABACDefaults:  in.Body.ABACDefaults,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		h.Audit.Record(ctx, coreops.AuditWriteInput{
			OrgID:      p.Org.ID,
			ActorType:  "user",
			ActorID:    p.User.ID,
			Action:     "auth.business_role_upserted",
			TargetType: "business_role",
			TargetID:   role.Slug,
			IPAddr:     httpx.MetaFromContext(ctx).ClientIP,
			Detail: map[string]any{
				"name":      role.Name,
				"pack_slug": role.PackSlug,
			},
		})
		return &BusinessRoleOutput{Body: role}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "delete-business-role",
		Method:      http.MethodDelete,
		Path:        "/api/v1/auth/business-roles/{slug}",
		Summary:     "Delete a declarative Fit-Out business role and unbind it from organization users (owner/admin cookie-only)",
		Tags:        []string{"Auth"},
	}, func(ctx context.Context, in *BusinessRoleSlugPathInput) (*httpx.DeletedOutput, error) {
		if h.Auth == nil {
			return nil, httpx.ErrServiceUnavailable("auth service")
		}
		if _, err := httpx.RequireSessionCookie(ctx, h.Auth); err != nil {
			return nil, err
		}
		p, err := httpx.RequireAdminOrOwner(ctx, h.Auth)
		if err != nil {
			return nil, err
		}
		slug := strings.ToLower(strings.TrimSpace(in.Slug))
		if err := h.Auth.DeleteBusinessRole(ctx, p.User, slug); err != nil {
			return nil, httpx.MapErr(err)
		}
		h.Audit.Record(ctx, coreops.AuditWriteInput{
			OrgID:      p.Org.ID,
			ActorType:  "user",
			ActorID:    p.User.ID,
			Action:     "auth.business_role_deleted",
			TargetType: "business_role",
			TargetID:   slug,
			IPAddr:     httpx.MetaFromContext(ctx).ClientIP,
		})
		out := &httpx.DeletedOutput{}
		out.Body.Deleted = slug
		return out, nil
	})
}

func buildUserABACOutput(u coreauth.User) *UserABACOutput {
	out := &UserABACOutput{}
	out.Body.UserID = u.ID
	out.Body.OrgID = u.OrgID
	out.Body.Role = u.Role
	out.Body.ABACAttrs = u.ABACAttrs
	if out.Body.ABACAttrs == nil {
		out.Body.ABACAttrs = map[string]any{}
	}
	out.Body.BusinessRoles = u.BusinessRoles
	if out.Body.BusinessRoles == nil {
		out.Body.BusinessRoles = []string{}
	}
	return out
}
