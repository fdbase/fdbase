package tables_test

import (
	"fmt"
	"net/http"
	"testing"

	"github.com/realchendahuang/fdbase/server/internal/api/httpx"
	_ "github.com/realchendahuang/fdbase/server/internal/api/tables"
	modtables "github.com/realchendahuang/fdbase/server/internal/modules/tables"
)

func TestTablesErrorMappingRegistration(t *testing.T) {
	cases := []struct {
		name       string
		err        error
		wantStatus int
		wantCode   string
	}{
		{"forbidden", modtables.ErrForbidden, http.StatusForbidden, "FORBIDDEN"},
		{"not_found", modtables.ErrNotFound, http.StatusNotFound, "NOT_FOUND"},
		{"version_conflict", fmt.Errorf("update: %w", modtables.ErrVersionConflict), http.StatusConflict, "VERSION_CONFLICT"},
		{"field_has_dependents", modtables.ErrFieldHasDependents, http.StatusConflict, "FIELD_HAS_DEPENDENTS"},
		{"record_locked", modtables.ErrRecordLocked, http.StatusConflict, "RECORD_LOCKED"},
		{"conflict", modtables.ErrConflict, http.StatusConflict, "CONFLICT"},
		{"index_limit_exceeded", modtables.ErrIndexLimitExceeded, http.StatusConflict, "CONFLICT"},
		{"cell_value_too_large", modtables.ErrCellValueTooLarge, http.StatusBadRequest, "PAYLOAD_TOO_LARGE"},
		{"cyclic_formula", modtables.ErrCyclicFormula, http.StatusBadRequest, "FORMULA_INVALID"},
		{"formula_invalid", modtables.ErrFormulaInvalid, http.StatusBadRequest, "FORMULA_INVALID"},
		{"formula_too_complex", modtables.ErrFormulaTooComplex, http.StatusBadRequest, "FORMULA_INVALID"},
		{"invalid", modtables.ErrInvalid, http.StatusBadRequest, "INVALID_INPUT"},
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
