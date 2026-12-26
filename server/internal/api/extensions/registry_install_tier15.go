package extensions

import (
	"context"
	"errors"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	"github.com/fdbase/fdbase/server/internal/ext/fitout"
	"github.com/fdbase/fdbase/server/internal/ext/supervisor"
	"github.com/fdbase/fdbase/server/internal/platform/netsec"
)

func (h *Handler) installTier15CatalogEntry(
	ctx context.Context,
	rec catalogEntryRecord,
	payload []byte,
	actualSHA string,
	activePlugins map[string]bool,
) (RegistryInstalledStep, error) {
	// Tier 1.5 Trusted ESM plugin: strictly requires official Ed25519 signature & installs
	// into content-addressed TrustedESMStore (never routed to Tier 2 PluginProcessSupervisor).
	esmRec, _, err := h.installTrustedESMArchiveBytes(ctx, payload, h.effectiveTrustedESMRootKeys())
	if err != nil {
		return RegistryInstalledStep{}, err
	}
	activePlugins[esmRec.PluginID] = true
	activePlugins[rec.Slug] = true
	return RegistryInstalledStep{
		Slug:              esmRec.PluginID,
		Species:           firstNonEmptyExtString(rec.Species, "plugin"),
		Tier:              "tier1.5",
		Version:           esmRec.Version,
		Action:            "installed",
		SHA256:            actualSHA,
		SignatureVerified: esmRec.OfficialSigned,
	}, nil
}

func mapRegistryInstallErr(err error) error {
	switch {
	case err == nil:
		return nil
	case errors.Is(err, ErrCyclicRegistryDependency):
		return httpx.NewCodedError(http.StatusBadRequest, "CYCLIC_DEPENDENCY", err.Error())
	case errors.Is(err, ErrMissingRegistryDependency):
		return httpx.NewCodedError(http.StatusUnprocessableEntity, "DEPENDENCY_MISSING", err.Error())
	case errors.Is(err, ErrRegistryChecksumMismatch):
		return httpx.NewCodedError(http.StatusBadRequest, "CHECKSUM_MISMATCH", err.Error())
	case errors.Is(err, ErrRegistryArtifactUnavailable):
		return httpx.NewCodedError(http.StatusUnprocessableEntity, "ARTIFACT_UNAVAILABLE", err.Error())
	case errors.Is(err, netsec.ErrSSRFBlocked),
		errors.Is(err, netsec.ErrCrossOriginRedirect),
		errors.Is(err, netsec.ErrTooManyRedirects),
		errors.Is(err, netsec.ErrInvalidURL):
		return httpx.NewCodedError(http.StatusBadRequest, "SSRF_BLOCKED", err.Error())
	case errors.Is(err, netsec.ErrBodyTooLarge),
		errors.Is(err, supervisor.ErrPackageTooLarge),
		errors.Is(err, fitout.ErrArchiveTooLarge):
		return httpx.NewCodedError(http.StatusRequestEntityTooLarge, "PACKAGE_TOO_LARGE", err.Error())
	case errors.Is(err, supervisor.ErrLocalExecDisabled),
		errors.Is(err, supervisor.ErrDualUIDViolation),
		errors.Is(err, supervisor.ErrPluginNotFound),
		errors.Is(err, supervisor.ErrPluginAlreadyRunning),
		errors.Is(err, supervisor.ErrInvalidPackage),
		errors.Is(err, supervisor.ErrUnsafePath),
		errors.Is(err, supervisor.ErrMultiArchFatPackage),
		errors.Is(err, supervisor.ErrArchMismatch),
		errors.Is(err, supervisor.ErrSignatureRequired),
		errors.Is(err, supervisor.ErrInvalidSignature),
		errors.Is(err, supervisor.ErrUntrustedKey),
		errors.Is(err, supervisor.ErrChecksumMismatch),
		errors.Is(err, supervisor.ErrInvalidManifest):
		return mapSupervisorErr(err)
	case errors.Is(err, fitout.ErrIncompatibleBundle),
		errors.Is(err, fitout.ErrInvalidArchive),
		errors.Is(err, fitout.ErrUnsafePath),
		errors.Is(err, fitout.ErrChecksumMismatch),
		errors.Is(err, fitout.ErrSignatureRequired),
		errors.Is(err, fitout.ErrInvalidSignature),
		errors.Is(err, fitout.ErrUntrustedKey),
		errors.Is(err, fitout.ErrInvalidSpec),
		errors.Is(err, fitout.ErrInvalidInput):
		return mapFitoutErr(err)
	default:
		var se huma.StatusError
		if errors.As(err, &se) {
			return err
		}
		return httpx.MapErr(err)
	}
}
