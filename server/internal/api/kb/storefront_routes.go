package kb

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	coreops "github.com/fdbase/fdbase/server/internal/core/ops"
	modkb "github.com/fdbase/fdbase/server/internal/modules/kb"
)

type GetFolderStorefrontInput struct {
	Slug string `path:"slug"`
	Path string `query:"path,omitempty"`
	View string `query:"view,omitempty" enum:",published,draft"`
}

type GetFolderStorefrontOutput struct {
	Body modkb.FolderStorefront
}

type PatchFolderMetaInput struct {
	Slug string `path:"slug"`
	Body struct {
		Path               string  `json:"path"`
		DisplayTitle       *string `json:"display_title,omitempty"`
		Summary            *string `json:"summary,omitempty"`
		StorefrontFilePath *string `json:"storefront_file_path,omitempty"`
		PortalVisible      *bool   `json:"portal_visible,omitempty"`
		PortalSortOrder    *int    `json:"portal_sort_order,omitempty"`
	}
}

type PatchFolderMetaOutput struct {
	Body modkb.FolderMeta
}

func (h *Handler) registerStorefrontRoutes(api huma.API) {
	huma.Register(api, huma.Operation{
		OperationID: "get-space-folder-storefront",
		Method:      http.MethodGet,
		Path:        "/api/v1/spaces/{slug}/folders/storefront",
		Summary:     "Get folder storefront metadata, resolved README/index Markdown body, and ACL-filtered children",
		Tags:        []string{"KB"},
	}, func(ctx context.Context, in *GetFolderStorefrontInput) (*GetFolderStorefrontOutput, error) {
		if h.KBVFS == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "kb vfs service unavailable")
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermRead); err != nil {
			return nil, err
		}
		caller, l1Perm := h.callerAndSpacePerm(ctx, sp.ID)
		sf, err := h.KBVFS.GetFolderStorefront(ctx, sp.Slug, in.Path, in.View, caller, l1Perm)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &GetFolderStorefrontOutput{Body: *sf}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "patch-space-folder-meta",
		Method:      http.MethodPatch,
		Path:        "/api/v1/spaces/{slug}/folders/meta",
		Summary:     "Update storefront metadata (title, summary, explicit storefront file, portal visibility/order) for a non-root folder",
		Tags:        []string{"KB"},
	}, func(ctx context.Context, in *PatchFolderMetaInput) (*PatchFolderMetaOutput, error) {
		if h.KBVFS == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "kb vfs service unavailable")
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermWrite); err != nil {
			return nil, err
		}
		caller, l1Perm := h.callerAndSpacePerm(ctx, sp.ID)
		meta, err := h.KBVFS.PatchFolderMeta(ctx, sp.Slug, modkb.PatchFolderMetaInput{
			Path:               in.Body.Path,
			DisplayTitle:       in.Body.DisplayTitle,
			Summary:            in.Body.Summary,
			StorefrontFilePath: in.Body.StorefrontFilePath,
			PortalVisible:      in.Body.PortalVisible,
			PortalSortOrder:    in.Body.PortalSortOrder,
		}, caller, l1Perm)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if h.Audit != nil {
			actor := httpx.CurrentActor(ctx)
			h.Audit.Record(ctx, coreops.AuditWriteInput{
				OrgID:      sp.OrgID,
				SpaceID:    sp.ID,
				ActorType:  actor.Type,
				ActorID:    actor.ID,
				Action:     "kb.folder.meta_updated",
				TargetType: "space_folder",
				TargetID:   meta.ID,
				Detail: map[string]any{
					"rel_path":             meta.RelPath,
					"display_title":        meta.DisplayTitle,
					"storefront_file_path": meta.StorefrontFilePath,
					"portal_visible":       meta.PortalVisible,
				},
			})
		}
		return &PatchFolderMetaOutput{Body: *meta}, nil
	})
}
