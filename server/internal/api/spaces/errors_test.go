package spaces_test

import (
	"fmt"
	"net/http"
	"testing"

	"github.com/realchendahuang/fdbase/server/internal/api/httpx"
	_ "github.com/realchendahuang/fdbase/server/internal/api/spaces"
	"github.com/realchendahuang/fdbase/server/internal/modules/kb"
)

func TestKBErrorMappingRegistration(t *testing.T) {
	cases := []struct {
		name       string
		err        error
		wantStatus int
		wantCode   string
	}{
		{"space_not_found", fmt.Errorf("lookup: %w", kb.ErrSpaceNotFound), http.StatusNotFound, "NOT_FOUND"},
		{"file_not_found", kb.ErrFileNotFound, http.StatusNotFound, "NOT_FOUND"},
		{"upload_not_found", kb.ErrUploadNotFound, http.StatusNotFound, "NOT_FOUND"},
		{"sheet_not_found", kb.ErrSheetNotFound, http.StatusNotFound, "NOT_FOUND"},
		{"path_conflict", kb.ErrPathConflict, http.StatusConflict, "CONFLICT"},
		{"disk_full", kb.ErrDiskFull, http.StatusInsufficientStorage, "STORAGE_FULL"},
		{"quota_exceeded", kb.ErrQuotaExceeded, http.StatusInsufficientStorage, "STORAGE_FULL"},
		{"too_large", kb.ErrTooLarge, http.StatusBadRequest, "PAYLOAD_TOO_LARGE"},
		{"part_too_large", kb.ErrPartTooLarge, http.StatusBadRequest, "PAYLOAD_TOO_LARGE"},
		{"unsupported_format", kb.ErrUnsupportedFormat, http.StatusBadRequest, "UNSUPPORTED_FORMAT"},
		{"path_escape", kb.ErrPathEscape, http.StatusBadRequest, "INVALID_INPUT"},
		{"is_dir", kb.ErrIsDir, http.StatusBadRequest, "INVALID_INPUT"},
		{"invalid_path", kb.ErrInvalidPath, http.StatusBadRequest, "INVALID_INPUT"},
		{"invalid_space_slug", kb.ErrInvalidSpaceSlug, http.StatusBadRequest, "INVALID_INPUT"},
		{"invalid_part_index", kb.ErrInvalidPartIndex, http.StatusBadRequest, "INVALID_INPUT"},
		{"invalid_input", kb.ErrInvalidInput, http.StatusBadRequest, "INVALID_INPUT"},
		{"upload_incomplete", kb.ErrUploadIncomplete, http.StatusBadRequest, "INVALID_INPUT"},
		{"upload_size_mismatch", kb.ErrUploadSizeMismatch, http.StatusBadRequest, "INVALID_INPUT"},
		{"unsafe_refinery_url", kb.ErrUnsafeRefineryURL, http.StatusBadRequest, "INVALID_INPUT"},
		{"external_refinery_failed", kb.ErrExternalRefineryFailed, http.StatusBadGateway, "UPSTREAM_UNAVAILABLE"},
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
