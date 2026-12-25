package devstudio

import (
	"errors"
	"net/http"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	moddevstudio "github.com/fdbase/fdbase/server/internal/modules/devstudio"
	platformwebhooks "github.com/fdbase/fdbase/server/internal/platform/webhooks"
)

func init() {
	httpx.RegisterCodedErrorMapper(func(err error) (int, string) {
		switch {
		case errors.Is(err, moddevstudio.ErrPermissionDenied):
			return http.StatusForbidden, "FORBIDDEN"
		case errors.Is(err, moddevstudio.ErrReleaseNotFound):
			return http.StatusNotFound, "DEVSTUDIO_RELEASE_NOT_FOUND"
		case errors.Is(err, moddevstudio.ErrNotFound), errors.Is(err, platformwebhooks.ErrNotFound):
			return http.StatusNotFound, "NOT_FOUND"
		case errors.Is(err, moddevstudio.ErrReleaseExists):
			return http.StatusConflict, "DEVSTUDIO_RELEASE_EXISTS"
		case errors.Is(err, moddevstudio.ErrConflict), errors.Is(err, platformwebhooks.ErrConflict):
			return http.StatusConflict, "CONFLICT"
		case errors.Is(err, moddevstudio.ErrInvalidToneBlocks):
			return http.StatusBadRequest, "DEVSTUDIO_INVALID_TONE_BLOCKS"
		case errors.Is(err, moddevstudio.ErrMaliciousSkill):
			return http.StatusBadRequest, "DEVSTUDIO_MALICIOUS_SKILL"
		case errors.Is(err, moddevstudio.ErrInvalidInput),
			errors.Is(err, platformwebhooks.ErrInvalidInput),
			errors.Is(err, platformwebhooks.ErrSSRFBlocked):
			return http.StatusBadRequest, "INVALID_INPUT"
		case errors.Is(err, moddevstudio.ErrDatabaseRequired), errors.Is(err, platformwebhooks.ErrDatabaseRequired):
			return http.StatusServiceUnavailable, "DATABASE_REQUIRED"
		case errors.Is(err, moddevstudio.ErrVaultRequired), errors.Is(err, platformwebhooks.ErrVaultRequired):
			return http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE"
		default:
			return 0, ""
		}
	})
}
