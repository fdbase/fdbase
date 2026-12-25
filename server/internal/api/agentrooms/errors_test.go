package agentrooms_test

import (
	"fmt"
	"net/http"
	"testing"

	_ "github.com/fdbase/fdbase/server/internal/api/agentrooms"
	"github.com/fdbase/fdbase/server/internal/api/httpx"
	modagentrooms "github.com/fdbase/fdbase/server/internal/modules/agentrooms"
)

func TestAgentRoomsErrorMappingRegistration(t *testing.T) {
	cases := []struct {
		name       string
		err        error
		wantStatus int
		wantCode   string
	}{
		{"external_agent_blocked", modagentrooms.ErrExternalAgentBlocked, http.StatusForbidden, "AGENTROOMS_EXTERNAL_AGENT_BLOCKED"},
		{"not_found", modagentrooms.ErrNotFound, http.StatusNotFound, "NOT_FOUND"},
		{"room_stopped", fmt.Errorf("turn: %w", modagentrooms.ErrRoomStopped), http.StatusConflict, "AGENTROOMS_ROOM_STOPPED"},
		{"conflict", modagentrooms.ErrConflict, http.StatusConflict, "CONFLICT"},
		{"loop_circuit_tripped", modagentrooms.ErrLoopCircuitTripped, http.StatusTooManyRequests, "AGENTROOMS_LOOP_CIRCUIT_TRIPPED"},
		{"budget_exceeded", modagentrooms.ErrBudgetExceeded, http.StatusTooManyRequests, "QUOTA_EXCEEDED"},
		{"import_too_large", modagentrooms.ErrImportTooLarge, http.StatusRequestEntityTooLarge, "PAYLOAD_TOO_LARGE"},
		{"unsupported_format", modagentrooms.ErrUnsupportedFormat, http.StatusBadRequest, "UNSUPPORTED_FORMAT"},
		{"invalid_input", modagentrooms.ErrInvalidInput, http.StatusBadRequest, "INVALID_INPUT"},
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
