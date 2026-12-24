package refinery_test

import (
	"fmt"
	"net/http"
	"testing"

	"github.com/realchendahuang/fdbase/server/internal/api/httpx"
	_ "github.com/realchendahuang/fdbase/server/internal/api/refinery"
	modrefinery "github.com/realchendahuang/fdbase/server/internal/modules/refinery"
)

func TestRefineryErrorMappingRegistration(t *testing.T) {
	cases := []struct {
		name       string
		err        error
		wantStatus int
		wantCode   string
	}{
		{"invalid_input", fmt.Errorf("bad: %w", modrefinery.ErrInvalidInput), http.StatusBadRequest, "INVALID_INPUT"},
		{"unsafe_refinery_url", modrefinery.ErrUnsafeRefineryURL, http.StatusBadRequest, "INVALID_INPUT"},
		{"zip_bomb", modrefinery.ErrZipBomb, http.StatusBadRequest, "INVALID_INPUT"},
		{"external_refinery_failed", modrefinery.ErrExternalRefineryFailed, http.StatusBadGateway, "UPSTREAM_UNAVAILABLE"},
		{"vfs_unavailable", modrefinery.ErrVFSUnavailable, http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE"},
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
