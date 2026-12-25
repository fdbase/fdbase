package meetings_test

import (
	"fmt"
	"net/http"
	"testing"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	_ "github.com/fdbase/fdbase/server/internal/api/meetings"
	modmeetings "github.com/fdbase/fdbase/server/internal/modules/meetings"
)

func TestMeetingsErrorMappingRegistration(t *testing.T) {
	cases := []struct {
		name       string
		err        error
		wantStatus int
		wantCode   string
	}{
		{"personal_isolation_required", modmeetings.ErrPersonalIsolationRequired, http.StatusForbidden, "MEETINGS_PERSONAL_ISOLATION_REQUIRED"},
		{"voiceprint_forbidden", modmeetings.ErrVoiceprintForbidden, http.StatusForbidden, "MEETINGS_VOICEPRINT_FORBIDDEN"},
		{"not_found", modmeetings.ErrNotFound, http.StatusNotFound, "NOT_FOUND"},
		{"consent_required", fmt.Errorf("ingest: %w", modmeetings.ErrConsentRequired), http.StatusBadRequest, "MEETINGS_CONSENT_REQUIRED"},
		{"unsafe_asr_url", modmeetings.ErrUnsafeASRURL, http.StatusBadRequest, "MEETINGS_UNSAFE_ASR_URL"},
		{"invalid_input", modmeetings.ErrInvalidInput, http.StatusBadRequest, "INVALID_INPUT"},
		{"raw_purged", modmeetings.ErrRawPurged, http.StatusGone, "MEETINGS_RAW_PURGED"},
		{"evidence_raw_burned", modmeetings.ErrEvidenceRawBurned, http.StatusGone, "MEETINGS_EVIDENCE_RAW_BURNED"},
		{"evidence_quote_mismatch", modmeetings.ErrEvidenceQuoteMismatch, http.StatusUnprocessableEntity, "MEETINGS_EVIDENCE_MISMATCH"},
		{"approval_bridge_unavailable", modmeetings.ErrApprovalBridgeUnavailable, http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE"},
		{"asr_failed", modmeetings.ErrASRFailed, http.StatusBadGateway, "UPSTREAM_UNAVAILABLE"},
		{"database_required", modmeetings.ErrDatabaseRequired, http.StatusServiceUnavailable, "DATABASE_REQUIRED"},
		{"asr_not_configured", modmeetings.ErrASRNotConfigured, http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE"},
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
