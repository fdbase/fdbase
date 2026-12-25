package extensions

import (
	"context"
	"errors"
	"net/http"
	"strings"

	"github.com/danielgtaylor/huma/v2"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	coreauth "github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/ext/fitout"
	"github.com/fdbase/fdbase/server/internal/ext/overlay"
)

type ListFitoutBundlesOutput struct {
	Body struct {
		Items []overlay.FitoutBundle `json:"items"`
	}
}

type UpsertFitoutBundleInput struct {
	Slug string `path:"slug" doc:"Fit-Out bundle slug (e.g. acme-fitout)"`
	Body struct {
		Version         string         `json:"version" required:"true" doc:"Bundle version (e.g. v1.0, v1.1)"`
		DisplayName     string         `json:"display_name,omitempty" doc:"Human-readable display name"`
		BaseDefaults    map[string]any `json:"base_defaults,omitempty" doc:"Layer 1 base defaults"`
		BundleConfig    map[string]any `json:"bundle_config,omitempty" doc:"Layer 2 Fit-Out bundle configuration"`
		ProvisionSchema bool           `json:"provision_schema,omitempty" doc:"When true, provision isolated app_<slug> PG schema and role"`
	}
}

type UpsertFitoutBundleOutput struct {
	Body overlay.FitoutBundle
}

type GetFitoutEffectiveInput struct {
	Slug    string `path:"slug" doc:"Fit-Out bundle slug"`
	SpaceID string `query:"space_id" doc:"Optional space ID for space-scoped tenant overlay"`
}

type GetFitoutEffectiveOutput struct {
	Body overlay.EffectiveConfig
}

type UpsertTenantOverlayInput struct {
	Slug    string `path:"slug" doc:"Fit-Out bundle slug"`
	SpaceID string `query:"space_id" doc:"Optional space ID for space-scoped tenant overlay"`
	Body    struct {
		Patch map[string]any `json:"patch" required:"true" doc:"Layer 3 RFC 7396 JSON Merge Patch document"`
	}
}

type UpsertTenantOverlayOutput struct {
	Body struct {
		Overlay   overlay.TenantOverlay   `json:"overlay"`
		Effective overlay.EffectiveConfig `json:"effective"`
	}
}

type ResetTenantOverlayInput struct {
	Slug    string `path:"slug" doc:"Fit-Out bundle slug"`
	SpaceID string `query:"space_id" doc:"Optional space ID for space-scoped tenant overlay"`
}

type ResetTenantOverlayOutput struct {
	Body struct {
		Reset     bool                    `json:"reset"`
		Effective overlay.EffectiveConfig `json:"effective"`
	}
}

func mapOverlayErr(err error) error {
	switch {
	case errors.Is(err, overlay.ErrBundleNotFound), errors.Is(err, overlay.ErrOverlayNotFound):
		return httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", err.Error())
	case errors.Is(err, overlay.ErrInvalidSlug), errors.Is(err, overlay.ErrInvalidSchemaName), errors.Is(err, overlay.ErrInvalidInput):
		return httpx.NewCodedError(http.StatusBadRequest, "INVALID_ARGUMENT", err.Error())
	default:
		return httpx.MapErr(err)
	}
}

func (h *Handler) requireOverlayStore() (*overlay.Store, error) {
	if h.OverlayStore == nil {
		return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "OVERLAY_UNAVAILABLE", "fit-out overlay store is not configured")
	}
	return h.OverlayStore, nil
}

func (h *Handler) registerFitoutOverlayRoutes(api huma.API) {
	huma.Register(api, huma.Operation{
		OperationID: "list-fitout-bundles",
		Method:      http.MethodGet,
		Path:        "/api/v1/extensions/fitouts",
		Summary:     "List installed Fit-Out bundles (Layer 2)",
		Tags:        []string{"Extensions"},
	}, func(ctx context.Context, _ *struct{}) (*ListFitoutBundlesOutput, error) {
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		store, err := h.requireOverlayStore()
		if err != nil {
			return nil, err
		}
		items, err := store.ListBundles(ctx)
		if err != nil {
			return nil, mapOverlayErr(err)
		}
		out := &ListFitoutBundlesOutput{}
		out.Body.Items = items
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "upsert-fitout-bundle",
		Method:      http.MethodPut,
		Path:        "/api/v1/extensions/fitouts/{slug}",
		Summary:     "Install or upgrade a Fit-Out bundle (Layer 2) while preserving all Layer 3 Tenant Overlays",
		Tags:        []string{"Extensions"},
	}, func(ctx context.Context, in *UpsertFitoutBundleInput) (*UpsertFitoutBundleOutput, error) {
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		if h.FitoutLifecycle != nil {
			orgID := httpx.CurrentOrgID(ctx)
			actor := httpx.CurrentActor(ctx)
			res, err := h.FitoutLifecycle.InstallOrUpgrade(ctx, fitout.InstallInput{
				OrgID:           orgID,
				Slug:            in.Slug,
				Version:         in.Body.Version,
				DisplayName:     in.Body.DisplayName,
				BaseDefaults:    in.Body.BaseDefaults,
				Defaults:        in.Body.BundleConfig,
				ProvisionSchema: in.Body.ProvisionSchema,
				Actor:           actor.ID,
			})
			if err != nil {
				return nil, mapFitoutErr(err)
			}
			return &UpsertFitoutBundleOutput{Body: res.Bundle}, nil
		}
		store, err := h.requireOverlayStore()
		if err != nil {
			return nil, err
		}
		bundle, err := store.InstallOrUpgradeBundle(ctx, overlay.BundleUpsertInput{
			Slug:            in.Slug,
			Version:         in.Body.Version,
			DisplayName:     in.Body.DisplayName,
			BaseDefaults:    in.Body.BaseDefaults,
			BundleConfig:    in.Body.BundleConfig,
			ProvisionSchema: in.Body.ProvisionSchema,
		})
		if err != nil {
			return nil, mapOverlayErr(err)
		}
		return &UpsertFitoutBundleOutput{Body: *bundle}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "get-fitout-effective-config",
		Method:      http.MethodGet,
		Path:        "/api/v1/extensions/fitouts/{slug}/effective",
		Summary:     "Resolve effective 3-layer Fit-Out configuration (Base <- Fit-Out <- Tenant Overlay) with provenance",
		Tags:        []string{"Extensions"},
	}, func(ctx context.Context, in *GetFitoutEffectiveInput) (*GetFitoutEffectiveOutput, error) {
		store, err := h.requireOverlayStore()
		if err != nil {
			return nil, err
		}
		spaceID := strings.TrimSpace(in.SpaceID)
		if spaceID != "" {
			if err := httpx.CheckSpacePermission(ctx, h.Auth, spaceID, coreauth.PermRead); err != nil {
				return nil, err
			}
		}
		orgID := httpx.CurrentOrgID(ctx)
		eff, err := store.GetEffectiveConfig(ctx, orgID, spaceID, in.Slug, nil)
		if err != nil {
			return nil, mapOverlayErr(err)
		}
		return &GetFitoutEffectiveOutput{Body: *eff}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "put-fitout-tenant-overlay",
		Method:      http.MethodPut,
		Path:        "/api/v1/extensions/fitouts/{slug}/overlay",
		Summary:     "Replace the Layer 3 Tenant Overlay patch for the caller's organization (and optional space)",
		Tags:        []string{"Extensions"},
	}, func(ctx context.Context, in *UpsertTenantOverlayInput) (*UpsertTenantOverlayOutput, error) {
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		spaceID := strings.TrimSpace(in.SpaceID)
		if spaceID != "" {
			if err := httpx.CheckSpacePermission(ctx, h.Auth, spaceID, coreauth.PermAdmin); err != nil {
				return nil, err
			}
		}
		store, err := h.requireOverlayStore()
		if err != nil {
			return nil, err
		}
		orgID := httpx.CurrentOrgID(ctx)
		actor := httpx.CurrentActor(ctx)
		ov, err := store.PutTenantOverlay(ctx, overlay.TenantOverlayInput{
			OrgID:      orgID,
			SpaceID:    spaceID,
			FitoutSlug: in.Slug,
			Patch:      in.Body.Patch,
			UpdatedBy:  actor.ID,
		})
		if err != nil {
			return nil, mapOverlayErr(err)
		}
		eff, err := store.GetEffectiveConfig(ctx, orgID, spaceID, in.Slug, nil)
		if err != nil {
			return nil, mapOverlayErr(err)
		}
		out := &UpsertTenantOverlayOutput{}
		out.Body.Overlay = *ov
		out.Body.Effective = *eff
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "patch-fitout-tenant-overlay",
		Method:      http.MethodPatch,
		Path:        "/api/v1/extensions/fitouts/{slug}/overlay",
		Summary:     "Merge-patch the Layer 3 Tenant Overlay for the caller's organization (and optional space)",
		Tags:        []string{"Extensions"},
	}, func(ctx context.Context, in *UpsertTenantOverlayInput) (*UpsertTenantOverlayOutput, error) {
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		spaceID := strings.TrimSpace(in.SpaceID)
		if spaceID != "" {
			if err := httpx.CheckSpacePermission(ctx, h.Auth, spaceID, coreauth.PermAdmin); err != nil {
				return nil, err
			}
		}
		store, err := h.requireOverlayStore()
		if err != nil {
			return nil, err
		}
		orgID := httpx.CurrentOrgID(ctx)
		actor := httpx.CurrentActor(ctx)
		ov, err := store.PatchTenantOverlay(ctx, overlay.TenantOverlayInput{
			OrgID:      orgID,
			SpaceID:    spaceID,
			FitoutSlug: in.Slug,
			Patch:      in.Body.Patch,
			UpdatedBy:  actor.ID,
		})
		if err != nil {
			return nil, mapOverlayErr(err)
		}
		eff, err := store.GetEffectiveConfig(ctx, orgID, spaceID, in.Slug, nil)
		if err != nil {
			return nil, mapOverlayErr(err)
		}
		out := &UpsertTenantOverlayOutput{}
		out.Body.Overlay = *ov
		out.Body.Effective = *eff
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "reset-fitout-tenant-overlay",
		Method:      http.MethodDelete,
		Path:        "/api/v1/extensions/fitouts/{slug}/overlay",
		Summary:     "1-click reset: delete the Layer 3 Tenant Overlay and revert cleanly to Fit-Out defaults",
		Tags:        []string{"Extensions"},
	}, func(ctx context.Context, in *ResetTenantOverlayInput) (*ResetTenantOverlayOutput, error) {
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		spaceID := strings.TrimSpace(in.SpaceID)
		if spaceID != "" {
			if err := httpx.CheckSpacePermission(ctx, h.Auth, spaceID, coreauth.PermAdmin); err != nil {
				return nil, err
			}
		}
		store, err := h.requireOverlayStore()
		if err != nil {
			return nil, err
		}
		orgID := httpx.CurrentOrgID(ctx)
		deleted, err := store.ResetTenantOverlay(ctx, orgID, spaceID, in.Slug)
		if err != nil {
			return nil, mapOverlayErr(err)
		}
		eff, err := store.GetEffectiveConfig(ctx, orgID, spaceID, in.Slug, nil)
		if err != nil {
			return nil, mapOverlayErr(err)
		}
		out := &ResetTenantOverlayOutput{}
		out.Body.Reset = deleted
		out.Body.Effective = *eff
		return out, nil
	})
}
