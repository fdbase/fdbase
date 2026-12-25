package projects_test

import (
	"fmt"
	"net/http"
	"testing"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	_ "github.com/fdbase/fdbase/server/internal/api/projects"
	modprojects "github.com/fdbase/fdbase/server/internal/modules/projects"
)

func TestProjectsErrorMappingRegistration(t *testing.T) {
	cases := []struct {
		name       string
		err        error
		wantStatus int
		wantCode   string
	}{
		{"forbidden", modprojects.ErrForbidden, http.StatusForbidden, "FORBIDDEN"},
		{"not_found", modprojects.ErrNotFound, http.StatusNotFound, "NOT_FOUND"},
		{"invalid_state", fmt.Errorf("transition: %w", modprojects.ErrInvalidState), http.StatusConflict, "PROJECTS_INVALID_STATE"},
		{"conflict", modprojects.ErrConflict, http.StatusConflict, "CONFLICT"},
		{"invalid_input", modprojects.ErrInvalidInput, http.StatusBadRequest, "INVALID_INPUT"},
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
