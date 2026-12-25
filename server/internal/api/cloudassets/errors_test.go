package cloudassets_test

import (
	"fmt"
	"net/http"
	"testing"

	_ "github.com/fdbase/fdbase/server/internal/api/cloudassets"
	"github.com/fdbase/fdbase/server/internal/api/httpx"
	modcloudassets "github.com/fdbase/fdbase/server/internal/modules/cloudassets"
)

func TestCloudAssetsErrorMappingRegistration(t *testing.T) {
	cases := []struct {
		name       string
		err        error
		wantStatus int
		wantCode   string
	}{
		{"auth_failed", modcloudassets.ErrAuthFailed, http.StatusUnauthorized, "AUTH_UNAUTHORIZED"},
		{"public_cloud_forbidden", fmt.Errorf("bind: %w", modcloudassets.ErrPublicCloudForbidden), http.StatusForbidden, "CLOUDASSETS_PUBLIC_CLOUD_FORBIDDEN"},
		{"ssrf_blocked", modcloudassets.ErrSSRFBlocked, http.StatusForbidden, "CLOUDASSETS_SSRF_BLOCKED"},
		{"not_found", modcloudassets.ErrNotFound, http.StatusNotFound, "NOT_FOUND"},
		{"conflict", modcloudassets.ErrConflict, http.StatusConflict, "CONFLICT"},
		{"unsupported_export", modcloudassets.ErrUnsupportedExport, http.StatusBadRequest, "UNSUPPORTED_FORMAT"},
		{"invalid_input", modcloudassets.ErrInvalidInput, http.StatusBadRequest, "INVALID_INPUT"},
		{"database_required", modcloudassets.ErrDatabaseRequired, http.StatusServiceUnavailable, "DATABASE_REQUIRED"},
		{"vault_required", modcloudassets.ErrVaultRequired, http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE"},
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
