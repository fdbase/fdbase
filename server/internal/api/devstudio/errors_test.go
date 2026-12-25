package devstudio_test

import (
	"fmt"
	"net/http"
	"testing"

	_ "github.com/fdbase/fdbase/server/internal/api/devstudio"
	"github.com/fdbase/fdbase/server/internal/api/httpx"
	moddevstudio "github.com/fdbase/fdbase/server/internal/modules/devstudio"
)

func TestDevStudioErrorMappingRegistration(t *testing.T) {
	cases := []struct {
		name       string
		err        error
		wantStatus int
		wantCode   string
	}{
		{"invalid_node_token", moddevstudio.ErrInvalidNodeToken, http.StatusUnauthorized, "AUTH_UNAUTHORIZED"},
		{"table_not_allowed", moddevstudio.ErrTableNotAllowed, http.StatusForbidden, "DEVSTUDIO_TABLE_NOT_ALLOWED"},
		{"permission_denied", moddevstudio.ErrPermissionDenied, http.StatusForbidden, "FORBIDDEN"},
		{"release_not_found", moddevstudio.ErrReleaseNotFound, http.StatusNotFound, "DEVSTUDIO_RELEASE_NOT_FOUND"},
		{"not_found", moddevstudio.ErrNotFound, http.StatusNotFound, "NOT_FOUND"},
		{"release_exists", moddevstudio.ErrReleaseExists, http.StatusConflict, "DEVSTUDIO_RELEASE_EXISTS"},
		{"conflict", moddevstudio.ErrConflict, http.StatusConflict, "CONFLICT"},
		{"invalid_tone_blocks", fmt.Errorf("validate: %w", moddevstudio.ErrInvalidToneBlocks), http.StatusBadRequest, "DEVSTUDIO_INVALID_TONE_BLOCKS"},
		{"malicious_skill", moddevstudio.ErrMaliciousSkill, http.StatusBadRequest, "DEVSTUDIO_MALICIOUS_SKILL"},
		{"unsafe_sql", moddevstudio.ErrUnsafeSQL, http.StatusBadRequest, "DEVSTUDIO_UNSAFE_SQL"},
		{"unsupported_driver", moddevstudio.ErrUnsupportedDriver, http.StatusBadRequest, "DEVSTUDIO_UNSUPPORTED_DRIVER"},
		{"unsafe_sqpkg", moddevstudio.ErrUnsafeSQPKG, http.StatusBadRequest, "DEVSTUDIO_UNSAFE_SQPKG"},
		{"unsafe_artifact", moddevstudio.ErrUnsafeArtifact, http.StatusBadRequest, "DEVSTUDIO_UNSAFE_ARTIFACT"},
		{"invalid_input", moddevstudio.ErrInvalidInput, http.StatusBadRequest, "INVALID_INPUT"},
		{"health_check_failed", moddevstudio.ErrHealthCheckFailed, http.StatusBadGateway, "UPSTREAM_UNAVAILABLE"},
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
