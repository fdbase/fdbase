package fabric_test

import (
	"fmt"
	"net/http"
	"testing"

	_ "github.com/fdbase/fdbase/server/internal/api/fabric"
	"github.com/fdbase/fdbase/server/internal/api/httpx"
	"github.com/fdbase/fdbase/server/internal/platform/compute"
)

func TestFabricErrorMappingRegistration(t *testing.T) {
	cases := []struct {
		name       string
		err        error
		wantStatus int
		wantCode   string
	}{
		{"invalid_node_token", compute.ErrInvalidNodeToken, http.StatusUnauthorized, "AUTH_UNAUTHORIZED"},
		{"permission_denied", compute.ErrPermissionDenied, http.StatusForbidden, "FORBIDDEN"},
		{"quota_exceeded", fmt.Errorf("dispatch: %w", compute.ErrQuotaExceeded), http.StatusTooManyRequests, "QUOTA_EXCEEDED"},
		{"not_found", compute.ErrNotFound, http.StatusNotFound, "NOT_FOUND"},
		{"conflict", compute.ErrConflict, http.StatusConflict, "CONFLICT"},
		{"invalid_input", compute.ErrInvalidInput, http.StatusBadRequest, "INVALID_INPUT"},
		{"database_required", compute.ErrDatabaseRequired, http.StatusServiceUnavailable, "DATABASE_REQUIRED"},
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
