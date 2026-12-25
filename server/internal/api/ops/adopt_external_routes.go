package ops

import (
	"context"
	"errors"
	"net/http"
	"strings"

	"github.com/danielgtaylor/huma/v2"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	coreops "github.com/fdbase/fdbase/server/internal/core/ops"
	"github.com/fdbase/fdbase/server/internal/ext/overlay"
)

// AdoptExternalMigrationInput is the JSON body for POST /api/v1/ops/migrations/adopt-external.
type AdoptExternalMigrationInput struct {
	Body struct {
		PluginSlug string `json:"plugin_slug" doc:"Allowlisted extracted workspace plugin slug (workspace-calendar, workspace-meetings, workspace-projects, workspace-hub-chat)"`
		DryRun     bool   `json:"dry_run,omitempty" doc:"Inspect table existence, row counts, and cross-schema FKs without modifying PostgreSQL"`
		Rollback   bool   `json:"rollback,omitempty" doc:"Move tables back from app_<slug> to public and clear the external_owned marker"`
	}
}

// AdoptExternalMigrationOutput wraps overlay.AdoptExternalResult for OpenAPI 3.1.
type AdoptExternalMigrationOutput struct {
	Body overlay.AdoptExternalResult
}

func (h *Handler) registerAdoptExternalHumaRoutes(api huma.API) {
	huma.Register(api, huma.Operation{
		OperationID: "adopt-external-plugin-tables",
		Method:      http.MethodPost,
		Path:        "/api/v1/ops/migrations/adopt-external",
		Summary:     "Adopt or roll back allowlisted legacy public tables into isolated app_<slug> PG17 schema via zero-copy SET SCHEMA (owner/admin cookie-only)",
		Tags:        []string{"Ops"},
	}, func(ctx context.Context, in *AdoptExternalMigrationInput) (*AdoptExternalMigrationOutput, error) {
		if h.Auth != nil {
			if _, err := httpx.RequireSessionCookie(ctx, h.Auth); err != nil {
				return nil, err
			}
		}
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}

		pluginSlug := strings.TrimSpace(in.Body.PluginSlug)
		if pluginSlug == "" {
			return nil, httpx.NewCodedError(http.StatusBadRequest, "INVALID_INPUT", "plugin_slug is required")
		}

		opts := overlay.AdoptExternalOptions{
			PluginSlug: pluginSlug,
			DryRun:     in.Body.DryRun,
		}

		var (
			res *overlay.AdoptExternalResult
			err error
		)
		switch {
		case h.Backups != nil:
			res, err = h.Backups.AdoptExternalPlugin(ctx, opts, in.Body.Rollback)
		case h.Audit != nil:
			res, err = h.Audit.AdoptExternalPlugin(ctx, opts, in.Body.Rollback)
		default:
			return nil, httpx.ErrDatabaseRequired("external table adoption")
		}
		if err != nil {
			return nil, mapAdoptExternalErr(err)
		}

		action := "ops.migrations.adopt_external"
		switch {
		case in.Body.Rollback && in.Body.DryRun:
			action = "ops.migrations.rollback_external_dry_run"
		case in.Body.Rollback:
			action = "ops.migrations.rollback_external"
		case in.Body.DryRun:
			action = "ops.migrations.adopt_external_dry_run"
		}
		h.Audit.Record(ctx, coreops.AuditWriteInput{
			OrgID:      httpx.CurrentOrgID(ctx),
			ActorType:  "user",
			ActorID:    httpx.CurrentUserID(ctx),
			Action:     action,
			TargetType: "plugin_schema",
			TargetID:   res.PluginSlug,
			IPAddr:     httpx.MetaFromContext(ctx).ClientIP,
			Detail: map[string]any{
				"plugin_slug":           res.PluginSlug,
				"module_slugs":          res.ModuleSlugs,
				"target_schema":         res.TargetSchema,
				"role_name":             res.RoleName,
				"mode":                  res.Mode,
				"dry_run":               res.DryRun,
				"applied":               res.Applied,
				"external_owned_marked": res.ExternalOwnedMarked,
				"table_count":           len(res.Tables),
			},
		})

		return &AdoptExternalMigrationOutput{Body: *res}, nil
	})
}

func mapAdoptExternalErr(err error) error {
	switch {
	case errors.Is(err, coreops.ErrDatabaseRequired):
		return httpx.ErrDatabaseRequired("external table adoption")
	case errors.Is(err, overlay.ErrUnknownExternalPlugin),
		errors.Is(err, overlay.ErrProtectedCoreTable),
		errors.Is(err, overlay.ErrInvalidInput),
		errors.Is(err, overlay.ErrInvalidSlug),
		errors.Is(err, overlay.ErrInvalidSchemaName):
		return httpx.NewCodedError(http.StatusBadRequest, "INVALID_INPUT", err.Error())
	case errors.Is(err, overlay.ErrAdoptConflict):
		return httpx.NewCodedError(http.StatusConflict, "CONFLICT", err.Error())
	default:
		return httpx.MapErr(err)
	}
}
