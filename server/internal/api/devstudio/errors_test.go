package devstudio_test

import (
	"fmt"
	"net/http"
	"testing"

	_ "github.com/fdbase/fdbase/server/internal/api/devstudio"
	"github.com/fdbase/fdbase/server/internal/api/httpx"
	moddevstudio "github.com/fdbase/fdbase/server/internal/modules/devstudio"
	platformwebhooks "github.com/fdbase/fdbase/server/internal/platform/webhooks"
)

func TestDevStudioErrorMappingRegistration(t *testing.T) {
	cases := []struct {
		name       string
		err        error
		wantStatus int
		wantCode   string
	}{
		{"permission_denied", moddevstudio.ErrPermissionDenied, http.StatusForbidden, "FORBIDDEN"},
		{"release_not_found", moddevstudio.ErrReleaseNotFound, http.StatusNotFound, "DEVSTUDIO_RELEASE_NOT_FOUND"},
		{"not_found", moddevstudio.ErrNotFound, http.StatusNotFound, "NOT_FOUND"},
		{"webhook_not_found", platformwebhooks.ErrNotFound, http.StatusNotFound, "NOT_FOUND"},
		{"release_exists", moddevstudio.ErrReleaseExists, http.StatusConflict, "DEVSTUDIO_RELEASE_EXISTS"},
		{"conflict", moddevstudio.ErrConflict, http.StatusConflict, "CONFLICT"},
		{"webhook_conflict", platformwebhooks.ErrConflict, http.StatusConflict, "CONFLICT"},
		{"invalid_tone_blocks", fmt.Errorf("validate: %w", moddevstudio.ErrInvalidToneBlocks), http.StatusBadRequest, "DEVSTUDIO_INVALID_TONE_BLOCKS"},
		{"malicious_skill", moddevstudio.ErrMaliciousSkill, http.StatusBadRequest, "DEVSTUDIO_MALICIOUS_SKILL"},
		{"invalid_input", moddevstudio.ErrInvalidInput, http.StatusBadRequest, "INVALID_INPUT"},
		{"webhook_ssrf", platformwebhooks.ErrSSRFBlocked, http.StatusBadRequest, "INVALID_INPUT"},
		{"database_required", moddevstudio.ErrDatabaseRequired, http.StatusServiceUnavailable, "DATABASE_REQUIRED"},
		{"vault_required", moddevstudio.ErrVaultRequired, http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE"},
	}
	for _, tc := range cases {
		if got := httpx.MapErrStatus(tc.err); got != tc.wantStatus {
			t.Errorf("MapErrStatus(%s) = %d, want %d", tc.name, got, tc.wantStatus)
		}
		if got := httpx.MapErrCode(tc.err); got != tc.wantCode {
			t.Errorf("MapErrCode(%s) = %q, want %q", tc.name, got, tc.wantCode)
		}
	}
}
