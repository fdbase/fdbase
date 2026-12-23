package conversations_test

import (
	"fmt"
	"net/http"
	"testing"

	_ "github.com/realchendahuang/fdbase/server/internal/api/conversations"
	"github.com/realchendahuang/fdbase/server/internal/api/httpx"
	modconv "github.com/realchendahuang/fdbase/server/internal/modules/conversations"
)

func TestConversationsErrorMappingRegistration(t *testing.T) {
	cases := []struct {
		name       string
		err        error
		wantStatus int
		wantCode   string
	}{
		{"local_only", modconv.ErrLocalOnlyViolation, http.StatusForbidden, "FORBIDDEN"},
		{"hitl_timeout", fmt.Errorf("wait: %w", modconv.ErrHITLTimeout), http.StatusGatewayTimeout, "APPROVAL_TIMEOUT"},
		{"not_found", modconv.ErrNotFound, http.StatusNotFound, "NOT_FOUND"},
		{"conflict", modconv.ErrConflict, http.StatusConflict, "CONFLICT"},
		{"invalid", modconv.ErrInvalid, http.StatusBadRequest, "INVALID_INPUT"},
		{"admission_denied", modconv.ErrAdmissionDenied, http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE"},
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
