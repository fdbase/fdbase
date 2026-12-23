package ops

import (
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	coreops "github.com/realchendahuang/fdbase/server/internal/core/ops"
)

func TestOpsUpdateRoutes_RejectsRawPathsAndUnauthorizedSkipBackup(t *testing.T) {
	dataDir := t.TempDir()
	sockDir, err := os.MkdirTemp("/tmp", "fdbupd-sec-*")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(sockDir) })
	sockPath := filepath.Join(sockDir, "u.sock")
	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()

	var updaterCalled bool
	srv := &http.Server{
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			updaterCalled = true
			w.WriteHeader(http.StatusAccepted)
			_, _ = w.Write([]byte(`{"accepted":true,"job_id":"job-bad","phase":"preflight"}`))
		}),
	}
	go func() { _ = srv.Serve(ln) }()
	defer srv.Close()

	updateSvc, err := coreops.NewUpdateService(coreops.UpdateServiceConfig{
		DataDir:           dataDir,
		CurrentVersion:    "0.3.0",
		DeployMode:        "oem",
		ExternalDBBackup:  false,
		UpdaterSocketPath: sockPath,
	})
	if err != nil {
		t.Fatal(err)
	}
	router := mountOpsTestRouter(&Handler{
		DataDir: dataDir,
		Updates: updateSvc,
	})

	cases := []struct {
		name string
		body string
	}{
		{"raw bundle_path", `{"target_version":"0.5.0","bundle_path":"/etc/passwd"}`},
		{"raw manifest_path", `{"target_version":"0.5.0","manifest_path":"/tmp/evil.json"}`},
		{"raw sig_path", `{"target_version":"0.5.0","sig_path":"/tmp/evil.sig"}`},
		{"skip_backup without ExternalDBBackup", `{"target_version":"0.5.0","skip_backup":true}`},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			updaterCalled = false
			req := httptest.NewRequest(http.MethodPost, "/api/v1/system/update/apply", strings.NewReader(tc.body))
			req.Header.Set("Content-Type", "application/json")
			rec := httptest.NewRecorder()
			router.ServeHTTP(rec, req)
			if rec.Code != http.StatusBadRequest {
				t.Fatalf("SECURITY BUG (%s): expected 400 Bad Request, got %d body=%s", tc.name, rec.Code, rec.Body.String())
			}
			if updaterCalled {
				t.Fatalf("SECURITY BUG (%s): request reached privileged updater socket!", tc.name)
			}
		})
	}
}
