package gitkb_test

import (
	"fmt"
	"net/http"
	"testing"

	_ "github.com/fdbase/fdbase/server/internal/api/gitkb"
	"github.com/fdbase/fdbase/server/internal/api/httpx"
	modgitkb "github.com/fdbase/fdbase/server/internal/modules/gitkb"
)

func TestGitKBErrorMappingRegistration(t *testing.T) {
	cases := []struct {
		name       string
		err        error
		wantStatus int
		wantCode   string
	}{
		{"invalid_webhook_signature", modgitkb.ErrInvalidWebhookSignature, http.StatusUnauthorized, "AUTH_UNAUTHORIZED"},
		{"ssrf_blocked", modgitkb.ErrSSRFBlocked, http.StatusForbidden, "GITKB_SSRF_BLOCKED"},
		{"not_found", modgitkb.ErrNotFound, http.StatusNotFound, "NOT_FOUND"},
		{"conflict", modgitkb.ErrConflict, http.StatusConflict, "CONFLICT"},
		{"quota_exceeded", modgitkb.ErrQuotaExceeded, http.StatusInsufficientStorage, "STORAGE_FULL"},
		{"commit_unreachable", fmt.Errorf("sync: %w", modgitkb.ErrCommitUnreachable), http.StatusBadRequest, "GITKB_COMMIT_UNREACHABLE"},
		{"invalid_input", modgitkb.ErrInvalidInput, http.StatusBadRequest, "INVALID_INPUT"},
		{"database_required", modgitkb.ErrDatabaseRequired, http.StatusServiceUnavailable, "DATABASE_REQUIRED"},
		{"vault_required", modgitkb.ErrVaultRequired, http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE"},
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
