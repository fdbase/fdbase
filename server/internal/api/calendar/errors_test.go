package calendar_test

import (
	"fmt"
	"net/http"
	"testing"

	_ "github.com/fdbase/fdbase/server/internal/api/calendar"
	"github.com/fdbase/fdbase/server/internal/api/httpx"
	modcal "github.com/fdbase/fdbase/server/internal/modules/calendar"
)

func TestCalendarErrorMappingRegistration(t *testing.T) {
	cases := []struct {
		name       string
		err        error
		wantStatus int
		wantCode   string
	}{
		{"not_found", modcal.ErrNotFound, http.StatusNotFound, "NOT_FOUND"},
		{"unsafe_feed_url", fmt.Errorf("sync: %w", modcal.ErrUnsafeFeedURL), http.StatusBadRequest, "CALENDAR_UNSAFE_FEED_URL"},
		{"invalid_input", modcal.ErrInvalidInput, http.StatusBadRequest, "INVALID_INPUT"},
		{"read_only", modcal.ErrReadOnly, http.StatusForbidden, "CALENDAR_READ_ONLY"},
		{"forbidden", modcal.ErrForbidden, http.StatusForbidden, "FORBIDDEN"},
		{"conflict", modcal.ErrConflict, http.StatusConflict, "CONFLICT"},
		{"payload_too_large", modcal.ErrPayloadTooLarge, http.StatusRequestEntityTooLarge, "PAYLOAD_TOO_LARGE"},
		{"database_required", modcal.ErrDatabaseRequired, http.StatusServiceUnavailable, "DATABASE_REQUIRED"},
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
