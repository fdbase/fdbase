package main

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestCLI_VersionUpdateBackupAndDoctorEnhancements(t *testing.T) {
	var (
		seenRequireFullDump bool
		seenPlanTarget      string
		seenImportFilename  string
		seenImportBytes     int
	)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/health":
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/system/info":
			_, _ = w.Write([]byte(`{"version":"0.9.9","storage_backend":"postgres","database_configured":true}`))
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/system/update":
			_, _ = w.Write([]byte(`{"current_version":"0.3.0","latest_version":"0.5.0","channel":"stable","deploy_mode":"docker","offline_mode":false,"update_available":true,"current_yanked":false,"urgency":"recommended","migration_risk":"backup_recommended"}`))
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/system/update/check":
			_, _ = w.Write([]byte(`{"current_version":"0.3.0","latest_version":"0.5.0","channel":"stable","deploy_mode":"docker","update_available":true,"urgency":"routine","migration_risk":"safe"}`))
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/system/update/plan":
			seenPlanTarget = r.URL.Query().Get("target")
			_, _ = w.Write([]byte(`{"current_version":"0.3.0","target_version":"0.5.0","overall_risk":"backup_recommended","backup_required":true,"urgency":"recommended","hops":[{"from":"0.3.0","to":"0.4.2","migration_risk":"backup_recommended","mandatory":true},{"from":"0.4.2","to":"0.5.0","migration_risk":"safe","mandatory":false}]}`))
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/system/update/import":
			f, hdr, err := r.FormFile("bundle")
			if err != nil {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			defer f.Close()
			b, _ := io.ReadAll(f)
			seenImportFilename = hdr.Filename
			seenImportBytes = len(b)
			_, _ = w.Write([]byte(`{"ok":true,"manifest_seq":42,"version":"0.5.0"}`))
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/ops/backups":
			var body struct {
				Label           string `json:"label"`
				RequireFullDump bool   `json:"require_full_dump"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			seenRequireFullDump = body.RequireFullDump
			w.WriteHeader(http.StatusCreated)
			_, _ = w.Write([]byte(`{"id":"bkp_001","mode":"pg_dump","label":"pre-upgrade","size_bytes":4096,"table_count":65}`))
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/ops/backups":
			_, _ = w.Write([]byte(`{"items":[{"id":"bkp_001","mode":"pg_dump","label":"pre-upgrade","size_bytes":4096,"table_count":65,"created_at":"2026-06-15T00:00:00Z"}]}`))
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/ops/backups/bkp_001/verify":
			_, _ = w.Write([]byte(`{"id":"bkp_001","valid":true,"sha256_match":true}`))
		default:
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"error":"not found"}`))
		}
	}))
	defer srv.Close()

	makeEnv := func(out, errBuf *bytes.Buffer, extraEnv map[string]string) cliEnv {
		m := map[string]string{
			"FDBASE_GATEWAY_URL": srv.URL,
			"FDBASE_API_TOKEN":   "fdb_test_tok",
		}
		for k, v := range extraEnv {
			m[k] = v
		}
		return cliEnv{
			getenv:     mapEnv(m),
			stdout:     out,
			stderr:     errBuf,
			httpClient: srv.Client(),
			tmpDir:     t.TempDir(),
		}
	}

	// 1. version includes commit, build_time, deploy_mode
	var out, errBuf bytes.Buffer
	if code := run(context.Background(), []string{"version"}, makeEnv(&out, &errBuf, nil)); code != ExitOK {
		t.Fatalf("version failed: code=%d stderr=%s", code, errBuf.String())
	}
	var ver map[string]string
	if err := json.Unmarshal(out.Bytes(), &ver); err != nil {
		t.Fatal(err)
	}
	for _, field := range []string{"version", "commit", "build_time", "deploy_mode"} {
		if _, ok := ver[field]; !ok {
			t.Fatalf("expected version output to contain %q, got %+v", field, ver)
		}
	}

	// 2. update check (--table)
	out.Reset()
	errBuf.Reset()
	if code := run(context.Background(), []string{"update", "check", "--table"}, makeEnv(&out, &errBuf, nil)); code != ExitOK {
		t.Fatalf("update check failed: code=%d stderr=%s", code, errBuf.String())
	}
	if !strings.Contains(out.String(), "0.5.0") {
		t.Fatalf("expected 0.5.0 in update check table, got %s", out.String())
	}

	// 3. update plan --target 0.5.0 --table
	out.Reset()
	errBuf.Reset()
	if code := run(context.Background(), []string{"update", "plan", "--target", "0.5.0", "--table"}, makeEnv(&out, &errBuf, nil)); code != ExitOK {
		t.Fatalf("update plan failed: code=%d stderr=%s", code, errBuf.String())
	}
	if seenPlanTarget != "0.5.0" || !strings.Contains(out.String(), "0.4.2") {
		t.Fatalf("unexpected plan output or target (%q): %s", seenPlanTarget, out.String())
	}

	// 4. update import <bundle.fdbpkg>
	bundleFile := filepath.Join(t.TempDir(), "fdbase_0.5.0.fdbpkg")
	if err := os.WriteFile(bundleFile, []byte("signed-bundle-bytes"), 0o600); err != nil {
		t.Fatal(err)
	}
	out.Reset()
	errBuf.Reset()
	if code := run(context.Background(), []string{"update", "import", bundleFile}, makeEnv(&out, &errBuf, nil)); code != ExitOK {
		t.Fatalf("update import failed: code=%d stderr=%s", code, errBuf.String())
	}
	if seenImportFilename != "fdbase_0.5.0.fdbpkg" || seenImportBytes != len("signed-bundle-bytes") {
		t.Fatalf("unexpected imported bundle: name=%q bytes=%d", seenImportFilename, seenImportBytes)
	}

	// 5. backup create --require-full-dump, list, verify
	out.Reset()
	errBuf.Reset()
	if code := run(context.Background(), []string{"backup", "create", "--label", "pre-upgrade", "--require-full-dump"}, makeEnv(&out, &errBuf, nil)); code != ExitOK {
		t.Fatalf("backup create failed: code=%d stderr=%s", code, errBuf.String())
	}
	if !seenRequireFullDump || !strings.Contains(out.String(), "bkp_001") {
		t.Fatalf("expected require_full_dump=true and bkp_001, got flag=%v out=%s", seenRequireFullDump, out.String())
	}

	out.Reset()
	errBuf.Reset()
	if code := run(context.Background(), []string{"backup", "list", "--table"}, makeEnv(&out, &errBuf, nil)); code != ExitOK {
		t.Fatalf("backup list failed: code=%d stderr=%s", code, errBuf.String())
	}
	if !strings.Contains(out.String(), "pg_dump") {
		t.Fatalf("expected pg_dump in backup list table, got %s", out.String())
	}

	out.Reset()
	errBuf.Reset()
	if code := run(context.Background(), []string{"backup", "verify", "bkp_001"}, makeEnv(&out, &errBuf, nil)); code != ExitOK {
		t.Fatalf("backup verify failed: code=%d stderr=%s", code, errBuf.String())
	}
	if !strings.Contains(out.String(), `"valid": true`) {
		t.Fatalf("expected valid:true in backup verify output, got %s", out.String())
	}

	// 6. doctor reports offline_mode, update_status, and cli_version_drift
	out.Reset()
	errBuf.Reset()
	if code := run(context.Background(), []string{"doctor"}, makeEnv(&out, &errBuf, map[string]string{
		"FDBASE_OFFLINE_MODE": "true",
	})); code != ExitOK {
		t.Fatalf("doctor failed: code=%d stderr=%s", code, errBuf.String())
	}
	var doc doctorReport
	if err := json.Unmarshal(out.Bytes(), &doc); err != nil {
		t.Fatal(err)
	}
	found := map[string]doctorCheck{}
	for _, c := range doc.Checks {
		found[c.Name] = c
	}
	if c, ok := found["offline_mode"]; !ok || !strings.Contains(c.Detail, "enabled") {
		t.Fatalf("expected offline_mode check enabled, got %+v", c)
	}
	if c, ok := found["cli_version_drift"]; !ok || c.Status != "warn" {
		t.Fatalf("expected cli_version_drift warn (server 0.9.9 vs cli), got %+v", c)
	}
	if c, ok := found["update_status"]; !ok || !strings.Contains(c.Detail, "0.5.0") {
		t.Fatalf("expected update_status mentioning 0.5.0, got %+v", c)
	}
}
