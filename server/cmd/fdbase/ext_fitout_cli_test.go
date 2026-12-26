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

	"github.com/fdbase/fdbase/server/internal/ext/fitout"
)

func TestCLI_ExtInstallAndUninstall(t *testing.T) {
	var lastPath string
	var lastBody map[string]any

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		lastPath = r.URL.Path
		raw, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(raw, &lastBody)
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/v1/extensions/registry/install":
			_, _ = w.Write([]byte(`{
				"slug":"workspace-suite",
				"install_order":["workspace-suite"],
				"steps":[{"slug":"workspace-suite","species":"plugin","tier":"sidecar","version":"0.9.0","action":"installed","signature_verified":true,"running":true}]
			}`))
		case "/api/v1/extensions/registry/uninstall":
			_, _ = w.Write([]byte(`{
				"slug":"workspace-suite",
				"uninstalled":true,
				"kind":"supervisor",
				"schema_preserved":true
			}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	var stdout, stderr bytes.Buffer
	env := cliEnv{
		stdout:     &stdout,
		stderr:     &stderr,
		httpClient: srv.Client(),
		getenv: func(k string) string {
			if k == "FDBASE_API_TOKEN" {
				return "test-cli-token"
			}
			return ""
		},
		tmpDir: t.TempDir(),
	}

	// 1. fdbase ext install workspace-suite --table
	code := run(context.Background(), []string{"--url", srv.URL, "ext", "install", "workspace-suite", "--table"}, env)
	if code != ExitOK {
		t.Fatalf("ext install expected ExitOK, got %d (stderr=%s)", code, stderr.String())
	}
	if lastPath != "/api/v1/extensions/registry/install" || lastBody["slug"] != "workspace-suite" || lastBody["auto_start"] != true {
		t.Fatalf("unexpected ext install request: path=%s body=%+v", lastPath, lastBody)
	}
	if !strings.Contains(stdout.String(), "workspace-suite") || !strings.Contains(stdout.String(), "0.9.0") {
		t.Fatalf("expected table output with workspace-suite 0.9.0, got:\n%s", stdout.String())
	}

	// 2. fdbase ext install workspace-suite --no-auto-start --json
	stdout.Reset()
	stderr.Reset()
	code = run(context.Background(), []string{"--url", srv.URL, "ext", "install", "workspace-suite", "--no-auto-start", "--json"}, env)
	if code != ExitOK || lastBody["auto_start"] != false {
		t.Fatalf("ext install --no-auto-start failed: code=%d body=%+v stderr=%s", code, lastBody, stderr.String())
	}

	// 3. fdbase ext uninstall workspace-suite
	stdout.Reset()
	stderr.Reset()
	code = run(context.Background(), []string{"--url", srv.URL, "ext", "uninstall", "workspace-suite"}, env)
	if code != ExitOK || lastPath != "/api/v1/extensions/registry/uninstall" || lastBody["slug"] != "workspace-suite" {
		t.Fatalf("ext uninstall failed: code=%d path=%s body=%+v stderr=%s", code, lastPath, lastBody, stderr.String())
	}
}

func TestCLI_FitoutInstallStreamingMultipartAndLegacyFallback(t *testing.T) {
	dir := t.TempDir()
	spec := fitout.Spec{
		SchemaVersion: fitout.SpecSchemaVersion,
		Slug:          "cli-mp-demo",
		Version:       "1.0.0",
		Name:          fitout.LocalizedText{EN: "CLI Multipart Demo"},
	}
	rawSpec, _ := json.Marshal(spec)
	if err := os.WriteFile(filepath.Join(dir, fitout.SpecFileName), rawSpec, 0o644); err != nil {
		t.Fatal(err)
	}
	pkgPath := filepath.Join(t.TempDir(), "cli-mp-demo-1.0.0.fdbpkg")
	outFile, err := os.Create(pkgPath)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := fitout.PackDir(dir, outFile, fitout.PackOptions{}); err != nil {
		t.Fatal(err)
	}
	_ = outFile.Close()

	var gotMultipart bool
	var gotForceOverwrite string
	var gotArchiveLen int
	enableUploadEndpoint := true

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/extensions/fitouts/upload":
			if !enableUploadEndpoint {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			if err := r.ParseMultipartForm(16 << 20); err != nil {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			gotMultipart = true
			gotForceOverwrite = r.FormValue("force_overwrite_drift")
			f, _, err := r.FormFile("archive")
			if err != nil {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			data, _ := io.ReadAll(f)
			_ = f.Close()
			gotArchiveLen = len(data)
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"dry_run":false,"sha256":"abc","signature_verified":true,"spec":{"schema_version":"fdbase.fitout/v1","slug":"cli-mp-demo","version":"1.0.0","name":{"en":"CLI Multipart Demo"}},"plan":{"slug":"cli-mp-demo","action":"install","to_version":"1.0.0"}}`))
		case "/api/v1/extensions/fitouts/import":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"dry_run":true,"sha256":"def","signature_verified":false,"spec":{"schema_version":"fdbase.fitout/v1","slug":"cli-mp-demo","version":"1.0.0","name":{"en":"CLI Multipart Demo"}},"plan":{"slug":"cli-mp-demo","action":"install","to_version":"1.0.0"}}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	var stdout, stderr bytes.Buffer
	env := cliEnv{
		stdout:     &stdout,
		stderr:     &stderr,
		httpClient: srv.Client(),
		getenv: func(k string) string {
			if k == "FDBASE_API_TOKEN" {
				return "test-cli-token"
			}
			return ""
		},
		tmpDir: t.TempDir(),
	}

	// 1. Streaming multipart/form-data upload with --force-overwrite-drift.
	code := run(context.Background(), []string{"--url", srv.URL, "fitout", "install", pkgPath, "--force-overwrite-drift", "--json"}, env)
	if code != ExitOK {
		t.Fatalf("fitout install multipart expected ExitOK, got %d (stderr=%s)", code, stderr.String())
	}
	if !gotMultipart || gotForceOverwrite != "true" || gotArchiveLen == 0 {
		t.Fatalf("expected multipart upload with force_overwrite_drift=true, got mp=%v force=%q len=%d", gotMultipart, gotForceOverwrite, gotArchiveLen)
	}

	// 2. Fallback to /api/v1/extensions/fitouts/import when server returns 404 on /upload.
	enableUploadEndpoint = false
	stdout.Reset()
	stderr.Reset()
	code = run(context.Background(), []string{"--url", srv.URL, "fitout", "plan", pkgPath, "--force-overwrite-drift", "--json"}, env)
	if code != ExitOK || !strings.Contains(stdout.String(), `"sha256": "def"`) {
		t.Fatalf("expected 404 fallback to JSON /fitouts/import, got code=%d out=%s err=%s", code, stdout.String(), stderr.String())
	}
}
