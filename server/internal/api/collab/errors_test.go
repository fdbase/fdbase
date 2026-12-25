package collab_test

import (
	"fmt"
	"net/http"
	"testing"

	_ "github.com/fdbase/fdbase/server/internal/api/collab"
	"github.com/fdbase/fdbase/server/internal/api/httpx"
	modcollab "github.com/fdbase/fdbase/server/internal/modules/collab"
)

func TestCollabErrorMappingRegistration(t *testing.T) {
	cases := []struct {
		name       string
		err        error
		wantStatus int
		wantCode   string
	}{
		{"forbidden", modcollab.ErrForbidden, http.StatusForbidden, "FORBIDDEN"},
		{"not_found", modcollab.ErrNotFound, http.StatusNotFound, "NOT_FOUND"},
		{"conflict", fmt.Errorf("comment: %w", modcollab.ErrConflict), http.StatusConflict, "CONFLICT"},
		{"invalid_input", modcollab.ErrInvalidInput, http.StatusBadRequest, "INVALID_INPUT"},
		{"database_required", modcollab.ErrDatabaseRequired, http.StatusServiceUnavailable, "DATABASE_REQUIRED"},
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
