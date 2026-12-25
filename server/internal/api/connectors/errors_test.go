package connectors_test

import (
	"fmt"
	"net/http"
	"testing"

	_ "github.com/fdbase/fdbase/server/internal/api/connectors"
	"github.com/fdbase/fdbase/server/internal/api/httpx"
	modconnectors "github.com/fdbase/fdbase/server/internal/modules/connectors"
)

func TestConnectorsErrorMappingRegistration(t *testing.T) {
	cases := []struct {
		name       string
		err        error
		wantStatus int
		wantCode   string
	}{
		{"ssrf_blocked", modconnectors.ErrSSRFBlocked, http.StatusForbidden, "CONNECTOR_SSRF_BLOCKED"},
		{"egress_denied", modconnectors.ErrEgressDenied, http.StatusForbidden, "CONNECTOR_EGRESS_DENIED"},
		{"approval_not_approved", modconnectors.ErrApprovalNotApproved, http.StatusForbidden, "CONNECTOR_APPROVAL_NOT_APPROVED"},
		{"not_found", modconnectors.ErrNotFound, http.StatusNotFound, "NOT_FOUND"},
		{"conflict", modconnectors.ErrConflict, http.StatusConflict, "CONFLICT"},
		{"approval_required", fmt.Errorf("writeback: %w", modconnectors.ErrApprovalRequired), http.StatusBadRequest, "CONNECTOR_APPROVAL_REQUIRED"},
		{"writeback_unsupported", modconnectors.ErrWritebackUnsupported, http.StatusBadRequest, "CONNECTOR_WRITEBACK_UNSUPPORTED"},
		{"unsupported_driver", modconnectors.ErrUnsupportedDriver, http.StatusBadRequest, "CONNECTOR_UNSUPPORTED_DRIVER"},
		{"invalid_input", modconnectors.ErrInvalidInput, http.StatusBadRequest, "INVALID_INPUT"},
		{"database_required", modconnectors.ErrDatabaseRequired, http.StatusServiceUnavailable, "DATABASE_REQUIRED"},
		{"vault_required", modconnectors.ErrVaultRequired, http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE"},
		{"sidecar_unavailable", modconnectors.ErrSidecarUnavailable, http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE"},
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
