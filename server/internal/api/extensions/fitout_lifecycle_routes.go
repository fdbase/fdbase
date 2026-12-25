package extensions

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/base64"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	"github.com/fdbase/fdbase/server/internal/config"
	coreauth "github.com/fdbase/fdbase/server/internal/core/auth"
	coreops "github.com/fdbase/fdbase/server/internal/core/ops"
	"github.com/fdbase/fdbase/server/internal/ext/fitout"
	"github.com/fdbase/fdbase/server/internal/ext/overlay"
)

type ImportFitoutArchiveInput struct {
	Body struct {
		ArchiveB64       string `json:"archive_b64" required:"true" doc:"Base64-encoded .fdbpkg archive payload"`
		PubKeyB64        string `json:"pubkey_b64,omitempty" doc:"Optional base64-encoded Ed25519 public key for signature verification"`
		RequireSignature bool   `json:"require_signature,omitempty" doc:"When true, reject unsigned or untrusted archives"`
		DryRun           bool   `json:"dry_run,omitempty" doc:"When true, return TransitionPlan without mutating database state"`
		ProvisionSchema  bool   `json:"provision_schema,omitempty" doc:"When true, provision isolated app_<slug> PG schema and role"`
		SpaceID          string `json:"space_id,omitempty" doc:"Optional space ID for tenant overlay conflict analysis"`
	}
}

type ImportFitoutArchiveOutput struct {
	Body struct {
		DryRun            bool                      `json:"dry_run"`
		SHA256            string                    `json:"sha256"`
		SignatureVerified bool                      `json:"signature_verified"`
		SignatureKeyID    string                    `json:"signature_key_id,omitempty"`
		Spec              fitout.Spec               `json:"spec"`
		Plan              fitout.TransitionPlan     `json:"plan"`
		Bundle            *overlay.FitoutBundle     `json:"bundle,omitempty"`
		Release           *fitout.Release           `json:"release,omitempty"`
		Materialized      *fitout.MaterializeReport `json:"materialized,omitempty"`
	}
}

type PlanFitoutTransitionInput struct {
	Slug    string `path:"slug" doc:"Fit-Out bundle slug"`
	SpaceID string `query:"space_id" doc:"Optional space ID for space-scoped tenant overlay diff"`
	Body    struct {
		Version              string              `json:"version" required:"true" doc:"Target bundle version (e.g. v1.1)"`
		Defaults             map[string]any      `json:"defaults,omitempty" doc:"Incoming Layer 2 Fit-Out defaults map"`
		Assets               fitout.FitoutAssets `json:"assets,omitempty" doc:"Optional declarative starter assets summary"`
		RequiresCoreVersion  string              `json:"requires_core_version,omitempty" doc:"Optional SemVer constraint on host core version"`
		RequiredCapabilities []string            `json:"required_capabilities,omitempty" doc:"Optional required host capabilities/extensions"`
	}
}

type PlanFitoutTransitionOutput struct {
	Body fitout.TransitionPlan
}

type ListFitoutReleasesInput struct {
	Slug string `path:"slug" doc:"Fit-Out bundle slug"`
}

type ListFitoutReleasesOutput struct {
	Body struct {
		Items []fitout.Release `json:"items"`
	}
}

type RollbackFitoutInput struct {
	Slug    string `path:"slug" doc:"Fit-Out bundle slug"`
	SpaceID string `query:"space_id" doc:"Optional space ID for tenant overlay diff"`
	Body    struct {
		TargetRevision int `json:"target_revision,omitempty" doc:"Revision number to restore (0 selects the previous distinct revision)"`
	}
}

type RollbackFitoutOutput struct {
	Body fitout.RollbackResult
}

type UninstallFitoutInput struct {
	Slug          string `path:"slug" doc:"Fit-Out bundle slug"`
	PurgeOverlays bool   `query:"purge_overlays" doc:"When true, purge caller org tenant overlays before uninstalling"`
}

type UninstallFitoutOutput struct {
	Body fitout.UninstallResult
}

type RotateFitoutSchemaCredentialsInput struct {
	Slug string `path:"slug" doc:"Fit-Out bundle slug"`
}

type RotateFitoutSchemaCredentialsOutput struct {
	Body struct {
		Slug              string    `json:"slug"`
		SchemaName        string    `json:"schema_name"`
		RoleName          string    `json:"role_name"`
		SearchPath        string    `json:"search_path"`
		ScopedDatabaseURL string    `json:"scoped_database_url"`
		ConnectionLimit   int       `json:"connection_limit"`
		RotatedAt         time.Time `json:"rotated_at"`
	}
}

func mapFitoutErr(err error) error {
	switch {
	case errors.Is(err, fitout.ErrReleaseNotFound),
		errors.Is(err, fitout.ErrNoRollbackTarget),
		errors.Is(err, overlay.ErrBundleNotFound),
		errors.Is(err, overlay.ErrOverlayNotFound):
		return httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", err.Error())
	case errors.Is(err, fitout.ErrIncompatibleBundle):
		return httpx.NewCodedError(http.StatusUnprocessableEntity, "FITOUT_INCOMPATIBLE", err.Error())
	case errors.Is(err, fitout.ErrInvalidArchive),
		errors.Is(err, fitout.ErrUnsafePath),
		errors.Is(err, fitout.ErrArchiveTooLarge),
		errors.Is(err, fitout.ErrChecksumMismatch),
		errors.Is(err, fitout.ErrSignatureRequired),
		errors.Is(err, fitout.ErrInvalidSignature),
		errors.Is(err, fitout.ErrUntrustedKey),
		errors.Is(err, fitout.ErrInvalidSpec),
		errors.Is(err, fitout.ErrInvalidInput),
		errors.Is(err, overlay.ErrInvalidSlug),
		errors.Is(err, overlay.ErrInvalidSchemaName),
		errors.Is(err, overlay.ErrInvalidInput):
		return httpx.NewCodedError(http.StatusBadRequest, "INVALID_ARGUMENT", err.Error())
	default:
		return httpx.MapErr(err)
	}
}

func (h *Handler) requireFitoutLifecycle() (*fitout.LifecycleStore, error) {
	if h.FitoutLifecycle == nil {
		return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "FITOUT_LIFECYCLE_UNAVAILABLE", "fit-out lifecycle store is not configured")
	}
	return h.FitoutLifecycle, nil
}

// mustRequireFitoutSignature enforces fail-closed .fdbpkg signature verification:
//   - Always true when client explicitly requests require_signature=true.
//   - In non-local binary deployment modes (docker/kubernetes/helm/systemd/oem/1panel/casaos),
//     ALWAYS true unless explicitly opted out via FDBASE_ALLOW_UNSIGNED_FITOUT=true.
//   - Whenever server FitoutTrustedPublicKeys are configured (and !AllowUnsignedFitout),
//     ALWAYS true so callers cannot downgrade trust root verification via require_signature=false.
func (h *Handler) mustRequireFitoutSignature(clientRequested bool) bool {
	if clientRequested {
		return true
	}
	if h.AllowUnsignedFitout {
		return false
	}
	mode := strings.ToLower(strings.TrimSpace(h.DeployMode))
	if mode != "" && mode != config.DeployModeBinary {
		return true
	}
	if len(h.FitoutTrustedPublicKeys) > 0 {
		return true
	}
	return false
}

func (h *Handler) recordFitoutAudit(ctx context.Context, spaceID, action, slug string, meta map[string]any) {
	if h == nil || h.Audit == nil {
		return
	}
	actor := httpx.CurrentActor(ctx)
	h.Audit.Record(ctx, coreops.AuditWriteInput{
		OrgID:      httpx.CurrentOrgID(ctx),
		SpaceID:    strings.TrimSpace(spaceID),
		ActorType:  actor.Type,
		ActorID:    actor.ID,
		Action:     action,
		TargetType: "fitout_bundle",
		TargetID:   strings.TrimSpace(slug),
		Detail:     meta,
		IPAddr:     httpx.MetaFromContext(ctx).ClientIP,
	})
}

func (h *Handler) registerFitoutLifecycleRoutes(api huma.API) {
	huma.Register(api, huma.Operation{
		OperationID:  "import-fitout-archive",
		Method:       http.MethodPost,
		Path:         "/api/v1/extensions/fitouts/import",
		Summary:      "Inspect, verify, dry-run plan, or atomically install/upgrade a signed .fdbpkg Fit-Out archive",
		Tags:         []string{"Extensions"},
		MaxBodyBytes: 16 << 20,
	}, func(ctx context.Context, in *ImportFitoutArchiveInput) (*ImportFitoutArchiveOutput, error) {
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		if _, err := httpx.RequireSessionCookie(ctx, h.Auth); err != nil {
			return nil, err
		}
		store, err := h.requireFitoutLifecycle()
		if err != nil {
			return nil, err
		}
		spaceID := strings.TrimSpace(in.Body.SpaceID)
		if spaceID != "" {
			if err := httpx.CheckSpacePermission(ctx, h.Auth, spaceID, coreauth.PermRead); err != nil {
				return nil, err
			}
		}

		rawArchive, err := base64.StdEncoding.DecodeString(strings.TrimSpace(in.Body.ArchiveB64))
		if err != nil || len(rawArchive) == 0 {
			return nil, httpx.NewCodedError(http.StatusBadRequest, "INVALID_ARGUMENT", "archive_b64 must be a valid non-empty base64-encoded .fdbpkg archive")
		}

		// Server-configured trust root takes strict precedence; non-binary production modes
		// enforce fail-closed signature verification regardless of client require_signature=false.
		effectiveRequireSig := h.mustRequireFitoutSignature(in.Body.RequireSignature)
		var trustedKeys []ed25519.PublicKey
		usingServerTrustRoot := len(h.FitoutTrustedPublicKeys) > 0 && (!h.AllowUnsignedFitout || effectiveRequireSig)
		if usingServerTrustRoot {
			trustedKeys = h.FitoutTrustedPublicKeys
		} else {
			if effectiveRequireSig {
				return nil, httpx.NewCodedError(http.StatusForbidden, "FITOUT_TRUST_ROOT_UNCONFIGURED", "signature verification requires server-configured FDBASE_FITOUT_TRUSTED_PUBKEYS")
			}
			if pk := strings.TrimSpace(in.Body.PubKeyB64); pk != "" {
				pub, err := fitout.ParsePublicKeyBase64(pk)
				if err != nil {
					return nil, mapFitoutErr(err)
				}
				trustedKeys = append(trustedKeys, pub)
			}
		}

		extracted, err := fitout.InspectAndExtract(bytes.NewReader(rawArchive), fitout.ExtractOptions{
			TrustedPublicKeys: trustedKeys,
			RequireSignature:  effectiveRequireSig,
		})
		if err != nil {
			return nil, mapFitoutErr(err)
		}

		spec, defaults, err := fitout.ResolveArchiveSpec(extracted)
		if err != nil {
			return nil, mapFitoutErr(err)
		}

		orgID := httpx.CurrentOrgID(ctx)
		sigKeyID := ""
		if extracted.Signature != nil {
			sigKeyID = extracted.Signature.KeyID
		}
		// Only mark signature_verified=true in responses & audit ledger when backed by server trust root.
		serverVerified := usingServerTrustRoot && extracted.SignatureVerified

		out := &ImportFitoutArchiveOutput{}
		out.Body.DryRun = in.Body.DryRun
		out.Body.SHA256 = extracted.SHA256
		out.Body.SignatureVerified = serverVerified
		out.Body.SignatureKeyID = sigKeyID
		out.Body.Spec = *spec

		if in.Body.DryRun {
			plan, err := store.PlanWithSpec(ctx, fitout.PlanInput{
				OrgID:                orgID,
				SpaceID:              spaceID,
				Slug:                 spec.Slug,
				Version:              spec.Version,
				Defaults:             defaults,
				Assets:               spec.Assets,
				RequiresCoreVersion:  spec.RequiresCoreVersion,
				RequiredCapabilities: spec.RequiredCapabilities,
			})
			if err != nil {
				return nil, mapFitoutErr(err)
			}
			out.Body.Plan = *plan
			return out, nil
		}

		actor := httpx.CurrentActor(ctx)
		provisionSchema := in.Body.ProvisionSchema || spec.StorageIsolation == fitout.StorageIsolationAppSchema
		res, err := store.InstallOrUpgrade(ctx, fitout.InstallInput{
			OrgID:                orgID,
			SpaceID:              spaceID,
			Slug:                 spec.Slug,
			Version:              spec.Version,
			DisplayName:          spec.Name.DisplayName(spec.Slug),
			Defaults:             defaults,
			Assets:               spec.Assets,
			Manifest:             spec.ToMap(),
			RequiresCoreVersion:  spec.RequiresCoreVersion,
			RequiredCapabilities: spec.RequiredCapabilities,
			Spec:                 spec,
			ArchiveFiles:         extracted.Files,
			BundleSHA256:         extracted.SHA256,
			SignatureVerified:    serverVerified,
			SignatureKeyID:       sigKeyID,
			ProvisionSchema:      provisionSchema,
			Actor:                actor.ID,
		})
		if err != nil {
			return nil, mapFitoutErr(err)
		}
		out.Body.Plan = res.Plan
		out.Body.Bundle = &res.Bundle
		out.Body.Release = &res.Release
		out.Body.Materialized = res.Materialized
		h.recordFitoutAudit(ctx, spaceID, "fitout.imported", spec.Slug, map[string]any{
			"version":            spec.Version,
			"revision":           res.Release.Revision,
			"sha256":             extracted.SHA256,
			"signature_verified": serverVerified,
			"signature_key_id":   sigKeyID,
			"provision_schema":   provisionSchema,
		})
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "plan-fitout-transition",
		Method:      http.MethodPost,
		Path:        "/api/v1/extensions/fitouts/{slug}/plan",
		Summary:     "Dry-run install/upgrade plan comparing incoming Layer 2 defaults against current state and Layer 5 Tenant Overlay",
		Tags:        []string{"Extensions"},
	}, func(ctx context.Context, in *PlanFitoutTransitionInput) (*PlanFitoutTransitionOutput, error) {
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		store, err := h.requireFitoutLifecycle()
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
		plan, err := store.PlanWithSpec(ctx, fitout.PlanInput{
			OrgID:                orgID,
			SpaceID:              spaceID,
			Slug:                 in.Slug,
			Version:              in.Body.Version,
			Defaults:             in.Body.Defaults,
			Assets:               in.Body.Assets,
			RequiresCoreVersion:  in.Body.RequiresCoreVersion,
			RequiredCapabilities: in.Body.RequiredCapabilities,
		})
		if err != nil {
			return nil, mapFitoutErr(err)
		}
		return &PlanFitoutTransitionOutput{Body: *plan}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-fitout-releases",
		Method:      http.MethodGet,
		Path:        "/api/v1/extensions/fitouts/{slug}/releases",
		Summary:     "List immutable PG17 release history for a Fit-Out bundle",
		Tags:        []string{"Extensions"},
	}, func(ctx context.Context, in *ListFitoutReleasesInput) (*ListFitoutReleasesOutput, error) {
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		store, err := h.requireFitoutLifecycle()
		if err != nil {
			return nil, err
		}
		items, err := store.ListReleases(ctx, in.Slug)
		if err != nil {
			return nil, mapFitoutErr(err)
		}
		out := &ListFitoutReleasesOutput{}
		out.Body.Items = items
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "rollback-fitout-release",
		Method:      http.MethodPost,
		Path:        "/api/v1/extensions/fitouts/{slug}/rollback",
		Summary:     "1-click atomic rollback to a previous Fit-Out release while preserving Layer 5 Tenant Overlays",
		Tags:        []string{"Extensions"},
	}, func(ctx context.Context, in *RollbackFitoutInput) (*RollbackFitoutOutput, error) {
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		if _, err := httpx.RequireSessionCookie(ctx, h.Auth); err != nil {
			return nil, err
		}
		store, err := h.requireFitoutLifecycle()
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
		actor := httpx.CurrentActor(ctx)
		res, err := store.Rollback(ctx, orgID, spaceID, in.Slug, in.Body.TargetRevision, actor.ID)
		if err != nil {
			return nil, mapFitoutErr(err)
		}
		h.recordFitoutAudit(ctx, spaceID, "fitout.rolled_back", in.Slug, map[string]any{
			"target_revision": res.TargetRevision,
			"new_revision":    res.Release.Revision,
			"version":         res.Bundle.Version,
		})
		return &RollbackFitoutOutput{Body: *res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "uninstall-fitout-bundle",
		Method:      http.MethodDelete,
		Path:        "/api/v1/extensions/fitouts/{slug}",
		Summary:     "Uninstall a Fit-Out bundle with optional org tenant overlay purge",
		Tags:        []string{"Extensions"},
	}, func(ctx context.Context, in *UninstallFitoutInput) (*UninstallFitoutOutput, error) {
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		if _, err := httpx.RequireSessionCookie(ctx, h.Auth); err != nil {
			return nil, err
		}
		store, err := h.requireFitoutLifecycle()
		if err != nil {
			return nil, err
		}
		orgID := httpx.CurrentOrgID(ctx)
		actor := httpx.CurrentActor(ctx)
		res, err := store.Uninstall(ctx, orgID, in.Slug, in.PurgeOverlays, actor.ID)
		if err != nil {
			return nil, mapFitoutErr(err)
		}
		h.recordFitoutAudit(ctx, "", "fitout.uninstalled", in.Slug, map[string]any{
			"purge_overlays":  in.PurgeOverlays,
			"overlays_purged": res.OverlaysPurged,
			"removed":         res.Removed,
		})
		return &UninstallFitoutOutput{Body: *res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "rotate-fitout-schema-credentials",
		Method:      http.MethodPost,
		Path:        "/api/v1/extensions/fitouts/{slug}/schema-credentials/rotate",
		Summary:     "Provision or rotate kernel-enforced PostgreSQL LOGIN credentials scoped strictly to app_<slug>",
		Tags:        []string{"Extensions"},
	}, func(ctx context.Context, in *RotateFitoutSchemaCredentialsInput) (*RotateFitoutSchemaCredentialsOutput, error) {
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		if _, err := httpx.RequireSessionCookie(ctx, h.Auth); err != nil {
			return nil, err
		}
		store, err := h.requireOverlayStore()
		if err != nil {
			return nil, err
		}
		if strings.TrimSpace(h.DatabaseURL) == "" {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "DATABASE_URL_UNAVAILABLE", "database URL is not configured for schema credential provisioning")
		}
		bundle, err := store.GetBundle(ctx, in.Slug)
		if err != nil {
			return nil, mapFitoutErr(err)
		}
		if strings.TrimSpace(bundle.SchemaName) == "" {
			return nil, httpx.NewCodedError(http.StatusBadRequest, "INVALID_ARGUMENT", "bundle does not have app_schema isolation enabled; install with provision_schema=true first")
		}
		creds, err := store.ProvisionSchemaCredentials(ctx, h.DatabaseURL, bundle.Slug)
		if err != nil {
			return nil, mapFitoutErr(err)
		}
		h.recordFitoutAudit(ctx, "", "fitout.schema_credentials_rotated", bundle.Slug, map[string]any{
			"schema_name":      creds.SchemaName,
			"role_name":        creds.RoleName,
			"connection_limit": creds.ConnectionLimit,
		})
		out := &RotateFitoutSchemaCredentialsOutput{}
		out.Body.Slug = bundle.Slug
		out.Body.SchemaName = creds.SchemaName
		out.Body.RoleName = creds.RoleName
		out.Body.SearchPath = creds.SearchPath
		out.Body.ScopedDatabaseURL = creds.ScopedDatabaseURL
		out.Body.ConnectionLimit = creds.ConnectionLimit
		out.Body.RotatedAt = creds.RotatedAt
		return out, nil
	})
}
