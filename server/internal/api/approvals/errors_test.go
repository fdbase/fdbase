package approvals_test

import (
	"fmt"
	"net/http"
	"testing"

	_ "github.com/realchendahuang/fdbase/server/internal/api/approvals"
	"github.com/realchendahuang/fdbase/server/internal/api/httpx"
	"github.com/realchendahuang/fdbase/server/internal/modules/samples"
)

func TestSamplesErrorMappingRegistration(t *testing.T) {
	cases := []struct {
		name       string
		err        error
		wantStatus int
		wantCode   string
	}{
		{"unknown_kit", fmt.Errorf("install: %w", samples.ErrUnknownKit), http.StatusNotFound, "NOT_FOUND"},
		{"invalid_input", samples.ErrInvalidInput, http.StatusBadRequest, "INVALID_INPUT"},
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
