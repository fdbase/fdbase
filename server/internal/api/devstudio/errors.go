package devstudio

import (
	"errors"
	"net/http"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	moddevstudio "github.com/fdbase/fdbase/server/internal/modules/devstudio"
)

func init() {
	httpx.RegisterCodedErrorMapper(func(err error) (int, string) {
		switch {
		case errors.Is(err, moddevstudio.ErrInvalidNodeToken):
			return http.StatusUnauthorized, "AUTH_UNAUTHORIZED"
		case errors.Is(err, moddevstudio.ErrTableNotAllowed):
			return http.StatusForbidden, "DEVSTUDIO_TABLE_NOT_ALLOWED"
		case errors.Is(err, moddevstudio.ErrPermissionDenied):
			return http.StatusForbidden, "FORBIDDEN"
		case errors.Is(err, moddevstudio.ErrReleaseNotFound):
			return http.StatusNotFound, "DEVSTUDIO_RELEASE_NOT_FOUND"
		case errors.Is(err, moddevstudio.ErrNotFound):
			return http.StatusNotFound, "NOT_FOUND"
		case errors.Is(err, moddevstudio.ErrReleaseExists):
			return http.StatusConflict, "DEVSTUDIO_RELEASE_EXISTS"
		case errors.Is(err, moddevstudio.ErrConflict):
			return http.StatusConflict, "CONFLICT"
		case errors.Is(err, moddevstudio.ErrInvalidToneBlocks):
			return http.StatusBadRequest, "DEVSTUDIO_INVALID_TONE_BLOCKS"
		case errors.Is(err, moddevstudio.ErrMaliciousSkill):
			return http.StatusBadRequest, "DEVSTUDIO_MALICIOUS_SKILL"
		case errors.Is(err, moddevstudio.ErrUnsafeSQL):
			return http.StatusBadRequest, "DEVSTUDIO_UNSAFE_SQL"
		case errors.Is(err, moddevstudio.ErrUnsupportedDriver):
			return http.StatusBadRequest, "DEVSTUDIO_UNSUPPORTED_DRIVER"
		case errors.Is(err, moddevstudio.ErrUnsafeSQPKG):
			return http.StatusBadRequest, "DEVSTUDIO_UNSAFE_SQPKG"
		case errors.Is(err, moddevstudio.ErrUnsafeArtifact):
			return http.StatusBadRequest, "DEVSTUDIO_UNSAFE_ARTIFACT"
		case errors.Is(err, moddevstudio.ErrInvalidInput):
			return http.StatusBadRequest, "INVALID_INPUT"
		case errors.Is(err, moddevstudio.ErrHealthCheckFailed):
			return http.StatusBadGateway, "UPSTREAM_UNAVAILABLE"
		case errors.Is(err, moddevstudio.ErrDatabaseRequired):
			return http.StatusServiceUnavailable, "DATABASE_REQUIRED"
		case errors.Is(err, moddevstudio.ErrVaultRequired):
			return http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE"
		default:
			return 0, ""
		}
	})
}
