package channels_test

import (
	"fmt"
	"net/http"
	"testing"

	_ "github.com/realchendahuang/fdbase/server/internal/api/channels"
	"github.com/realchendahuang/fdbase/server/internal/api/httpx"
	modchannels "github.com/realchendahuang/fdbase/server/internal/modules/channels"
)

func TestChannelsErrorMappingRegistration(t *testing.T) {
	cases := []struct {
		name       string
		err        error
		wantStatus int
		wantCode   string
	}{
		{"not_found", modchannels.ErrNotFound, http.StatusNotFound, "NOT_FOUND"},
		{"conflict", modchannels.ErrConflict, http.StatusConflict, "CONFLICT"},
		{"risk_ack_required", fmt.Errorf("create: %w", modchannels.ErrRiskAckRequired), http.StatusBadRequest, "RISK_ACK_REQUIRED"},
		{"invalid_input", modchannels.ErrInvalidInput, http.StatusBadRequest, "INVALID_INPUT"},
		{"vault_required", modchannels.ErrVaultRequired, http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE"},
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
