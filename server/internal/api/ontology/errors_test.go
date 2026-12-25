package ontology_test

import (
	"fmt"
	"net/http"
	"testing"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	_ "github.com/fdbase/fdbase/server/internal/api/ontology"
	modontology "github.com/fdbase/fdbase/server/internal/modules/ontology"
)

func TestOntologyErrorMappingRegistration(t *testing.T) {
	cases := []struct {
		name       string
		err        error
		wantStatus int
		wantCode   string
	}{
		{"forbidden", modontology.ErrForbidden, http.StatusForbidden, "FORBIDDEN"},
		{"not_found", modontology.ErrNotFound, http.StatusNotFound, "NOT_FOUND"},
		{"conflict", modontology.ErrConflict, http.StatusConflict, "CONFLICT"},
		{"policy_violation", fmt.Errorf("apply: %w", modontology.ErrPolicyViolation), http.StatusBadRequest, "ONTOLOGY_POLICY_VIOLATION"},
		{"invalid_input", modontology.ErrInvalidInput, http.StatusBadRequest, "INVALID_INPUT"},
		{"validation_failed", modontology.ErrValidationFailed, http.StatusUnprocessableEntity, "ONTOLOGY_VALIDATION_FAILED"},
		{"database_required", modontology.ErrDatabaseRequired, http.StatusServiceUnavailable, "DATABASE_REQUIRED"},
		{"backing_unavailable", modontology.ErrBackingUnavailable, http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE"},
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
