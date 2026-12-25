package extensions

import (
	"context"
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	coreops "github.com/fdbase/fdbase/server/internal/core/ops"
	"github.com/fdbase/fdbase/server/internal/ext/fitout"
	"github.com/fdbase/fdbase/server/internal/ext/overlay"
	"github.com/fdbase/fdbase/server/internal/ext/supervisor"
)

type ListSupervisedPluginsOutput struct {
	Body struct {
		LocalExecEnabled bool                             `json:"local_exec_enabled"`
		Items            []supervisor.ManagedPluginStatus `json:"items"`
	}
}

type SupervisedPluginSlugInput struct {
	Slug string `path:"slug" doc:"Managed Tier 2 code plugin slug"`
}

type SupervisedPluginStatusOutput struct {
	Body supervisor.ManagedPluginStatus
}

type UninstallSupervisedPluginOutput struct {
	Body struct {
		Slug            string `json:"slug"`
		Uninstalled     bool   `json:"uninstalled"`
		SchemaPreserved bool   `json:"schema_preserved"`
	}
}

type RotatePluginSchemaCredentialsInput struct {
	Slug string `path:"slug" doc:"Code plugin slug"`
	Body struct {
		SchemaName string `json:"schema_name,omitempty" doc:"Optional explicit app_<slug> schema override for Tier 3 container plugins"`
	}
}

type RotatePluginSchemaCredentialsOutput struct {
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

type RevokePluginSchemaLoginInput struct {
	Slug       string `path:"slug" doc:"Code plugin slug"`
	SchemaName string `query:"schema_name" doc:"Optional explicit app_<slug> schema override"`
}

type RevokePluginSchemaLoginOutput struct {
	Body struct {
		Slug            string `json:"slug"`
		Revoked         bool   `json:"revoked"`
		SchemaPreserved bool   `json:"schema_preserved"`
	}
}

func (h *Handler) requirePluginSupervisor() (*supervisor.PluginProcessSupervisor, error) {
	if h.PluginSupervisor == nil {
		return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "PLUGIN_SUPERVISOR_UNAVAILABLE", "plugin process supervisor is not configured")
	}
	return h.PluginSupervisor, nil
}

func mapSupervisorErr(err error) error {
	switch {
	case errors.Is(err, supervisor.ErrLocalExecDisabled):
		return httpx.NewCodedError(http.StatusForbidden, "PLUGIN_LOCAL_EXEC_DISABLED", err.Error())
	case errors.Is(err, supervisor.ErrPluginNotFound):
		return httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", err.Error())
	case errors.Is(err, supervisor.ErrPluginAlreadyRunning):
		return httpx.NewCodedError(http.StatusConflict, "PLUGIN_ALREADY_RUNNING", err.Error())
	case errors.Is(err, supervisor.ErrPackageTooLarge):
		return httpx.NewCodedError(http.StatusRequestEntityTooLarge, "PACKAGE_TOO_LARGE", err.Error())
	case errors.Is(err, supervisor.ErrDualUIDViolation):
		return httpx.NewCodedError(http.StatusForbidden, "DUAL_UID_VIOLATION", err.Error())
	case errors.Is(err, supervisor.ErrSchemaProvisionUnavailable),
		errors.Is(err, supervisor.ErrTokenIssuerUnavailable):
		return httpx.NewCodedError(http.StatusServiceUnavailable, "SUPERVISOR_DEPENDENCY_UNAVAILABLE", err.Error())
	case errors.Is(err, supervisor.ErrInvalidPackage),
		errors.Is(err, supervisor.ErrUnsafePath),
		errors.Is(err, supervisor.ErrMultiArchFatPackage),
		errors.Is(err, supervisor.ErrArchMismatch),
		errors.Is(err, supervisor.ErrSignatureRequired),
		errors.Is(err, supervisor.ErrInvalidSignature),
		errors.Is(err, supervisor.ErrUntrustedKey),
		errors.Is(err, supervisor.ErrChecksumMismatch),
		errors.Is(err, supervisor.ErrInvalidManifest),
		errors.Is(err, supervisor.ErrForbiddenEnvLeak),
		errors.Is(err, overlay.ErrInvalidSlug),
		errors.Is(err, overlay.ErrInvalidSchemaName),
		errors.Is(err, overlay.ErrInvalidInput):
		return httpx.NewCodedError(http.StatusBadRequest, "INVALID_ARGUMENT", err.Error())
	default:
		return httpx.MapErr(err)
	}
}

func (h *Handler) recordSupervisorAudit(ctx context.Context, action, slug string, meta map[string]any) {
	if h == nil || h.Audit == nil {
		return
	}
	actor := httpx.CurrentActor(ctx)
	h.Audit.Record(ctx, coreops.AuditWriteInput{
		OrgID:      httpx.CurrentOrgID(ctx),
		ActorType:  actor.Type,
		ActorID:    actor.ID,
		Action:     action,
		TargetType: "managed_plugin",
		TargetID:   strings.TrimSpace(slug),
		Detail:     meta,
		IPAddr:     httpx.MetaFromContext(ctx).ClientIP,
	})
}

func (h *Handler) registerSupervisorRawRoutes(r chi.Router, mountStreaming httpx.StreamingMounter) {
	if mountStreaming != nil {
		mountStreaming(http.MethodPost, "/api/v1/extensions/runtime/packages/install", h.handleInstallSupervisedPackage)
		return
	}
	r.Post("/api/v1/extensions/runtime/packages/install", h.handleInstallSupervisedPackage)
}

func (h *Handler) registerSupervisorRawOpenAPI(api huma.API) {
	api.OpenAPI().AddOperation(&huma.Operation{
		OperationID: "install-supervised-plugin-package",
		Method:      http.MethodPost,
		Path:        "/api/v1/extensions/runtime/packages/install",
		Summary:     "Stream-upload, Ed25519-verify, and stage a single-arch Tier 2 .fdbpkg code plugin (<= 50 MiB)",
		Tags:        []string{"Extensions"},
		RequestBody: &huma.RequestBody{
			Required: true,
			Content: map[string]*huma.MediaType{
				"multipart/form-data": {
					Schema: &huma.Schema{
						Type: huma.TypeObject,
						Properties: map[string]*huma.Schema{
							"package":           {Type: huma.TypeString, Format: "binary", Description: "Single-arch .fdbpkg code plugin archive (<= 50 MiB)"},
							"auto_start":        {Type: huma.TypeBoolean, Description: "Start plugin immediately after verification"},
							"require_signature": {Type: huma.TypeBoolean, Description: "Require Ed25519 signature verification"},
						},
					},
				},
			},
		},
		Responses: map[string]*huma.Response{
			"200": {Description: "Verified and installed managed plugin status"},
			"400": {Description: "Invalid package, signature failure, unsafe path, multi-arch fat package, or arch mismatch"},
			"403": {Description: "Pure-container mode (local binary execution disabled) or insufficient privileges"},
			"413": {Description: "Package exceeds 50 MiB limit"},
		},
	})
}

func (h *Handler) handleInstallSupervisedPackage(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
		httpx.WriteHumaOrPlainErr(w, err)
		return
	}
	if _, err := httpx.RequireSessionCookie(ctx, h.Auth); err != nil {
		httpx.WriteHumaOrPlainErr(w, err)
		return
	}
	sup, err := h.requirePluginSupervisor()
	if err != nil {
		httpx.WriteHumaOrPlainErr(w, err)
		return
	}
	if !sup.LocalExecEnabled() {
		httpx.WriteHumaOrPlainErr(w, mapSupervisorErr(supervisor.ErrLocalExecDisabled))
		return
	}

	// Hard cap raw HTTP body stream at 50 MiB + 1 MiB multipart framing overhead.
	const maxUploadHTTPBytes = supervisor.MaxPackageBytes + (1 << 20)
	r.Body = http.MaxBytesReader(w, r.Body, maxUploadHTTPBytes)

	autoStart := parseQueryBool(r.URL.Query().Get("auto_start"))
	clientReqSig := parseQueryBool(r.URL.Query().Get("require_signature"))
	clientPubKeyB64 := strings.TrimSpace(r.URL.Query().Get("pubkey_b64"))

	var (
		pkgReader io.Reader
		cleanup   func()
	)
	ct := strings.TrimSpace(r.Header.Get("Content-Type"))
	mediaType, _, parseErr := mime.ParseMediaType(ct)
	if parseErr == nil && strings.HasPrefix(mediaType, "multipart/") {
		mr, mErr := r.MultipartReader()
		if mErr != nil {
			httpx.WriteCodedStatusError(w, http.StatusBadRequest, "INVALID_ARGUMENT", fmt.Sprintf("invalid multipart upload: %v", mErr))
			return
		}
		var filePart io.ReadCloser
		for {
			part, pErr := mr.NextPart()
			if errors.Is(pErr, io.EOF) {
				break
			}
			if pErr != nil {
				var maxErr *http.MaxBytesError
				if errors.As(pErr, &maxErr) {
					httpx.WriteCodedStatusError(w, http.StatusRequestEntityTooLarge, "PACKAGE_TOO_LARGE", supervisor.ErrPackageTooLarge.Error())
					return
				}
				httpx.WriteCodedStatusError(w, http.StatusBadRequest, "INVALID_ARGUMENT", fmt.Sprintf("read multipart stream: %v", pErr))
				return
			}
			formName := strings.TrimSpace(part.FormName())
			switch formName {
			case "auto_start":
				raw, _ := io.ReadAll(io.LimitReader(part, 64))
				_ = part.Close()
				autoStart = parseQueryBool(string(raw))
				continue
			case "require_signature":
				raw, _ := io.ReadAll(io.LimitReader(part, 64))
				_ = part.Close()
				clientReqSig = parseQueryBool(string(raw))
				continue
			case "pubkey_b64":
				raw, _ := io.ReadAll(io.LimitReader(part, 256))
				_ = part.Close()
				clientPubKeyB64 = strings.TrimSpace(string(raw))
				continue
			}
			if formName == "package" || formName == "file" || formName == "bundle" || part.FileName() != "" {
				filePart = part
				break
			}
			_ = part.Close()
		}
		if filePart == nil {
			httpx.WriteCodedStatusError(w, http.StatusBadRequest, "INVALID_ARGUMENT", `multipart upload missing "package" or "file" part`)
			return
		}
		pkgReader = filePart
		cleanup = func() { _ = filePart.Close() }
	} else {
		pkgReader = r.Body
	}
	if cleanup != nil {
		defer cleanup()
	}

	effectiveRequireSig := h.mustRequireFitoutSignature(clientReqSig)
	var trustedKeys []ed25519.PublicKey
	if len(h.FitoutTrustedPublicKeys) > 0 && (!h.AllowUnsignedFitout || effectiveRequireSig) {
		trustedKeys = h.FitoutTrustedPublicKeys
	} else {
		if effectiveRequireSig {
			httpx.WriteCodedStatusError(w, http.StatusForbidden, "PLUGIN_TRUST_ROOT_UNCONFIGURED", "signature verification requires server-configured FDBASE_FITOUT_TRUSTED_PUBKEYS")
			return
		}
		if clientPubKeyB64 != "" {
			pub, pErr := fitout.ParsePublicKeyBase64(clientPubKeyB64)
			if pErr != nil {
				httpx.WriteCodedStatusError(w, http.StatusBadRequest, "INVALID_ARGUMENT", pErr.Error())
				return
			}
			trustedKeys = append(trustedKeys, pub)
		}
	}

	status, err := sup.InstallFromStream(ctx, pkgReader, supervisor.InstallOptions{
		TrustedPublicKeys: trustedKeys,
		RequireSignature:  effectiveRequireSig,
		AutoStart:         autoStart,
	})
	if err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			httpx.WriteCodedStatusError(w, http.StatusRequestEntityTooLarge, "PACKAGE_TOO_LARGE", supervisor.ErrPackageTooLarge.Error())
			return
		}
		httpx.WriteHumaOrPlainErr(w, mapSupervisorErr(err))
		return
	}

	h.recordSupervisorAudit(ctx, "plugin.package_installed", status.Slug, map[string]any{
		"version":            status.Version,
		"platform":           status.PlatformOS + "/" + status.PlatformArch,
		"package_sha256":     status.PackageSHA256,
		"signature_verified": status.SignatureVerified,
		"signature_key_id":   status.SignatureKeyID,
		"pg_isolation":       status.PGIsolation,
		"schema_name":        status.SchemaName,
		"auto_start":         autoStart,
	})

	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_ = json.NewEncoder(w).Encode(status)
}

func (h *Handler) registerSupervisorHumaRoutes(api huma.API) {
	huma.Register(api, huma.Operation{
		OperationID: "list-supervised-plugins",
		Method:      http.MethodGet,
		Path:        "/api/v1/extensions/runtime/plugins",
		Summary:     "List all locally supervised Tier 2 code plugins and local execution mode status",
		Tags:        []string{"Extensions"},
	}, func(ctx context.Context, _ *struct{}) (*ListSupervisedPluginsOutput, error) {
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		sup, err := h.requirePluginSupervisor()
		if err != nil {
			return nil, err
		}
		out := &ListSupervisedPluginsOutput{}
		out.Body.LocalExecEnabled = sup.LocalExecEnabled()
		out.Body.Items = sup.List()
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "get-supervised-plugin",
		Method:      http.MethodGet,
		Path:        "/api/v1/extensions/runtime/plugins/{slug}",
		Summary:     "Get live operational status of a supervised Tier 2 code plugin",
		Tags:        []string{"Extensions"},
	}, func(ctx context.Context, in *SupervisedPluginSlugInput) (*SupervisedPluginStatusOutput, error) {
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		sup, err := h.requirePluginSupervisor()
		if err != nil {
			return nil, err
		}
		st, ok := sup.Get(in.Slug)
		if !ok {
			return nil, mapSupervisorErr(fmt.Errorf("%w: %q", supervisor.ErrPluginNotFound, in.Slug))
		}
		return &SupervisedPluginStatusOutput{Body: st}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "start-supervised-plugin",
		Method:      http.MethodPost,
		Path:        "/api/v1/extensions/runtime/plugins/{slug}/start",
		Summary:     "Start a supervised Tier 2 code plugin (auto-issues Wire token and provisions app_<slug> schema when declared)",
		Tags:        []string{"Extensions"},
	}, func(ctx context.Context, in *SupervisedPluginSlugInput) (*SupervisedPluginStatusOutput, error) {
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		if _, err := httpx.RequireSessionCookie(ctx, h.Auth); err != nil {
			return nil, err
		}
		sup, err := h.requirePluginSupervisor()
		if err != nil {
			return nil, err
		}
		st, err := sup.Start(ctx, in.Slug)
		if err != nil {
			return nil, mapSupervisorErr(err)
		}
		h.recordSupervisorAudit(ctx, "plugin.process_started", st.Slug, map[string]any{
			"version":          st.Version,
			"pid":              st.PID,
			"wire_token_scope": st.WireTokenScope,
			"schema_name":      st.SchemaName,
		})
		return &SupervisedPluginStatusOutput{Body: *st}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "stop-supervised-plugin",
		Method:      http.MethodPost,
		Path:        "/api/v1/extensions/runtime/plugins/{slug}/stop",
		Summary:     "Stop a supervised Tier 2 code plugin (kills process group, revokes Wire token and app_<slug> PG login while preserving data)",
		Tags:        []string{"Extensions"},
	}, func(ctx context.Context, in *SupervisedPluginSlugInput) (*SupervisedPluginStatusOutput, error) {
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		if _, err := httpx.RequireSessionCookie(ctx, h.Auth); err != nil {
			return nil, err
		}
		sup, err := h.requirePluginSupervisor()
		if err != nil {
			return nil, err
		}
		st, err := sup.Stop(ctx, in.Slug)
		if err != nil {
			return nil, mapSupervisorErr(err)
		}
		h.recordSupervisorAudit(ctx, "plugin.process_stopped", st.Slug, map[string]any{
			"schema_name": st.SchemaName,
		})
		return &SupervisedPluginStatusOutput{Body: *st}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "rotate-supervised-plugin-wire-token",
		Method:      http.MethodPost,
		Path:        "/api/v1/extensions/runtime/plugins/{slug}/rotate-token",
		Summary:     "Rotate single-plugin bound ext:manage:<slug> Wire Token and restart supervised process",
		Tags:        []string{"Extensions"},
	}, func(ctx context.Context, in *SupervisedPluginSlugInput) (*SupervisedPluginStatusOutput, error) {
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		if _, err := httpx.RequireSessionCookie(ctx, h.Auth); err != nil {
			return nil, err
		}
		sup, err := h.requirePluginSupervisor()
		if err != nil {
			return nil, err
		}
		st, err := sup.RotateWireToken(ctx, in.Slug)
		if err != nil {
			return nil, mapSupervisorErr(err)
		}
		h.recordSupervisorAudit(ctx, "plugin.wire_token_rotated", st.Slug, map[string]any{
			"wire_token_id":    st.WireTokenID,
			"wire_token_scope": st.WireTokenScope,
		})
		return &SupervisedPluginStatusOutput{Body: *st}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "rotate-plugin-schema-credentials",
		Method:      http.MethodPost,
		Path:        "/api/v1/extensions/runtime/plugins/{slug}/schema-credentials/rotate",
		Summary:     "Provision or rotate least-privilege app_<slug> PG17 SCRAM-SHA-256 credentials for Tier 2 or Tier 3 code plugins",
		Tags:        []string{"Extensions"},
	}, func(ctx context.Context, in *RotatePluginSchemaCredentialsInput) (*RotatePluginSchemaCredentialsOutput, error) {
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		if _, err := httpx.RequireSessionCookie(ctx, h.Auth); err != nil {
			return nil, err
		}
		sup, err := h.requirePluginSupervisor()
		if err != nil {
			return nil, err
		}
		creds, err := sup.ProvisionOrRotateSchemaCredentials(ctx, in.Slug, in.Body.SchemaName)
		if err != nil {
			return nil, mapSupervisorErr(err)
		}
		h.recordSupervisorAudit(ctx, "plugin.schema_credentials_rotated", in.Slug, map[string]any{
			"schema_name":      creds.SchemaName,
			"role_name":        creds.RoleName,
			"connection_limit": creds.ConnectionLimit,
		})
		out := &RotatePluginSchemaCredentialsOutput{}
		out.Body.Slug = in.Slug
		out.Body.SchemaName = creds.SchemaName
		out.Body.RoleName = creds.RoleName
		out.Body.SearchPath = creds.SearchPath
		out.Body.ScopedDatabaseURL = creds.ScopedDatabaseURL
		out.Body.ConnectionLimit = creds.ConnectionLimit
		out.Body.RotatedAt = creds.RotatedAt
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "revoke-plugin-schema-login",
		Method:      http.MethodPost,
		Path:        "/api/v1/extensions/runtime/plugins/{slug}/schema-credentials/revoke",
		Summary:     "Revoke PG17 LOGIN privileges (NOLOGIN) for app_<slug> role while preserving schema data",
		Tags:        []string{"Extensions"},
	}, func(ctx context.Context, in *RevokePluginSchemaLoginInput) (*RevokePluginSchemaLoginOutput, error) {
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		if _, err := httpx.RequireSessionCookie(ctx, h.Auth); err != nil {
			return nil, err
		}
		sup, err := h.requirePluginSupervisor()
		if err != nil {
			return nil, err
		}
		if err := sup.RevokePluginSchemaLogin(ctx, in.Slug, in.SchemaName); err != nil {
			return nil, mapSupervisorErr(err)
		}
		h.recordSupervisorAudit(ctx, "plugin.schema_login_revoked", in.Slug, map[string]any{
			"schema_name": in.SchemaName,
		})
		out := &RevokePluginSchemaLoginOutput{}
		out.Body.Slug = in.Slug
		out.Body.Revoked = true
		out.Body.SchemaPreserved = true
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "uninstall-supervised-plugin",
		Method:      http.MethodDelete,
		Path:        "/api/v1/extensions/runtime/plugins/{slug}",
		Summary:     "Uninstall a supervised Tier 2 code plugin (stops process group, revokes Wire token & PG login, preserves app_<slug> data)",
		Tags:        []string{"Extensions"},
	}, func(ctx context.Context, in *SupervisedPluginSlugInput) (*UninstallSupervisedPluginOutput, error) {
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		if _, err := httpx.RequireSessionCookie(ctx, h.Auth); err != nil {
			return nil, err
		}
		sup, err := h.requirePluginSupervisor()
		if err != nil {
			return nil, err
		}
		if err := sup.Uninstall(ctx, in.Slug); err != nil {
			return nil, mapSupervisorErr(err)
		}
		h.recordSupervisorAudit(ctx, "plugin.package_uninstalled", in.Slug, map[string]any{
			"schema_preserved": true,
		})
		out := &UninstallSupervisedPluginOutput{}
		out.Body.Slug = in.Slug
		out.Body.Uninstalled = true
		out.Body.SchemaPreserved = true
		return out, nil
	})
}

func parseQueryBool(raw string) bool {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "1", "true", "yes", "on":
		return true
	default:
		return false
	}
}
