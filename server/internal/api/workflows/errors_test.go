package workflows_test

import (
	"fmt"
	"net/http"
	"testing"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	_ "github.com/fdbase/fdbase/server/internal/api/workflows"
	modworkflows "github.com/fdbase/fdbase/server/internal/modules/workflows"
)

func TestWorkflowsErrorMappingRegistration(t *testing.T) {
	cases := []struct {
		name       string
		err        error
		wantStatus int
		wantCode   string
	}{
		{"not_found", modworkflows.ErrNotFound, http.StatusNotFound, "NOT_FOUND"},
		{"run_not_waiting", modworkflows.ErrRunNotWaiting, http.StatusConflict, "WORKFLOW_RUN_NOT_WAITING"},
		{"workflow_disabled", fmt.Errorf("trigger: %w", modworkflows.ErrWorkflowDisabled), http.StatusConflict, "WORKFLOW_DISABLED"},
		{"max_depth_exceeded", modworkflows.ErrMaxDepthExceeded, http.StatusBadRequest, "WORKFLOW_MAX_DEPTH_EXCEEDED"},
		{"invalid_cron", modworkflows.ErrInvalidCron, http.StatusBadRequest, "WORKFLOW_INVALID_CRON"},
		{"invalid_input", modworkflows.ErrInvalidInput, http.StatusBadRequest, "INVALID_INPUT"},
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
