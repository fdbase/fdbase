package kbconnectors_test

import (
	"fmt"
	"net/http"
	"testing"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	_ "github.com/fdbase/fdbase/server/internal/api/kbconnectors"
	modkbconn "github.com/fdbase/fdbase/server/internal/modules/kbconnectors"
)

func TestKBConnectorsErrorMappingRegistration(t *testing.T) {
	cases := []struct {
		name       string
		err        error
		wantStatus int
		wantCode   string
	}{
		{"not_found", modkbconn.ErrNotFound, http.StatusNotFound, "NOT_FOUND"},
		{"conflict", modkbconn.ErrConflict, http.StatusConflict, "CONFLICT"},
		{"invalid_input", modkbconn.ErrInvalidInput, http.StatusBadRequest, "INVALID_INPUT"},
		{"local_only_blocked", fmt.Errorf("sync: %w", modkbconn.ErrLocalOnlyBlocked), http.StatusForbidden, "KBCONNECTORS_LOCAL_ONLY_BLOCKED"},
		{"egress_blocked", modkbconn.ErrEgressBlocked, http.StatusForbidden, "FORBIDDEN"},
		{"ssrf_blocked", modkbconn.ErrSSRFBlocked, http.StatusForbidden, "FORBIDDEN"},
		{"access_denied", modkbconn.ErrAccessDenied, http.StatusForbidden, "FORBIDDEN"},
		{"reauth_required", modkbconn.ErrReauthRequired, http.StatusUnauthorized, "KBCONNECTORS_REAUTH_REQUIRED"},
		{"database_required", modkbconn.ErrDatabaseRequired, http.StatusServiceUnavailable, "DATABASE_REQUIRED"},
		{"connector_offline", modkbconn.ErrConnectorOffline, http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE"},
		{"not_connector_peer", modkbconn.ErrNotConnectorPeer, http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE"},
		{"vault_required", modkbconn.ErrVaultRequired, http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE"},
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
