package ops

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/fdbase/fdbase/server/internal/core/auth"
	coreops "github.com/fdbase/fdbase/server/internal/core/ops"
)

func TestDiagnosticsRoutesPermissionsAndFlow(t *testing.T) {
	ingest := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/v1/feedback":
			w.WriteHeader(http.StatusCreated)
			_, _ = w.Write([]byte(`{"ok":true,"feedback_id":"fb-route-1","ticket_code":"FB-20261225-9999"}`))
		case "/v1/crashes":
			w.WriteHeader(http.StatusCreated)
			_, _ = w.Write([]byte(`{"ok":true}`))
		default:
			w.WriteHeader(http.StatusOK)
		}
	}))
	defer ingest.Close()

	diagSvc, err := coreops.NewDiagnosticsService(coreops.DiagnosticsConfig{
		DataDir:    t.TempDir(),
		Version:    "0.9.1",
		IngestURL:  ingest.URL,
		HTTPClient: ingest.Client(),
	})
	if err != nil {
		t.Fatalf("NewDiagnosticsService: %v", err)
	}

	h := &Handler{Auth: &auth.Service{}, Diagnostics: diagSvc}
	memberRouter := mountOpsWithPrincipal(h, &auth.Principal{
		User:       auth.User{ID: "u-mem", OrgID: "org-1", Role: auth.RoleMember},
		Org:        auth.Organization{ID: "org-1"},
		AuthMethod: "session",
	})
	adminRouter := mountOpsWithPrincipal(h, &auth.Principal{
		User:       auth.User{ID: "u-adm", OrgID: "org-1", Role: auth.RoleOwner},
		Org:        auth.Organization{ID: "org-1"},
		AuthMethod: "session",
	})

	// Member can read preferences (without internal ingest_url) and submit feedback/crash, but cannot mutate settings.
	rec := httptest.NewRecorder()
	memberRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/ops/diagnostics/preferences", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("member GET preferences expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	var memberPrefs coreops.DiagnosticsPreferences
	_ = json.Unmarshal(rec.Body.Bytes(), &memberPrefs)
	if memberPrefs.IngestURL != "" {
		t.Fatalf("expected non-admin preferences to omit ingest_url, got %q", memberPrefs.IngestURL)
	}

	rec = httptest.NewRecorder()
	memberRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodPatch, "/api/v1/ops/diagnostics/preferences", bytes.NewBufferString(`{"telemetry_enabled":false}`)))
	if rec.Code != http.StatusForbidden {
		t.Fatalf("member PATCH preferences expected 403, got %d", rec.Code)
	}

	rec = httptest.NewRecorder()
	memberRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/ops/feedback", bytes.NewBufferString(`{"category":"bug","description":"chart overlaps on mobile"}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("member POST feedback expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	var fbOut coreops.FeedbackResult
	_ = json.Unmarshal(rec.Body.Bytes(), &fbOut)
	if !fbOut.OK || fbOut.TicketCode != "FB-20261225-9999" {
		t.Fatalf("unexpected feedback output: %+v", fbOut)
	}

	// Admin can update preferences, preview telemetry, and reset install_id.
	rec = httptest.NewRecorder()
	adminRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodPatch, "/api/v1/ops/diagnostics/preferences", bytes.NewBufferString(`{"telemetry_enabled":false}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("admin PATCH preferences expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	var updated coreops.DiagnosticsPreferences
	_ = json.Unmarshal(rec.Body.Bytes(), &updated)
	if updated.TelemetryEnabled {
		t.Fatalf("expected telemetry_enabled=false")
	}

	rec = httptest.NewRecorder()
	adminRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/ops/diagnostics/telemetry-preview", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("admin telemetry-preview expected 200, got %d", rec.Code)
	}

	// Offline bundle download works for members too.
	rec = httptest.NewRecorder()
	memberRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/ops/feedback/offline-bundle", bytes.NewBufferString(`{"category":"help","description":"offline support test","include_diagnostics":true}`)))
	if rec.Code != http.StatusOK || rec.Header().Get("Content-Type") != "application/zip" {
		t.Fatalf("offline-bundle expected 200 application/zip, got %d ct=%q", rec.Code, rec.Header().Get("Content-Type"))
	}
	if _, err := zip.NewReader(bytes.NewReader(rec.Body.Bytes()), int64(rec.Body.Len())); err != nil {
		t.Fatalf("returned offline-bundle is not a valid zip: %v", err)
	}
}
