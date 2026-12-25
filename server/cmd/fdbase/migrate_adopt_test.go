package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestMigrateAdoptExternalCLI(t *testing.T) {
	t.Run("missing plugin returns ExitBadArgs", func(t *testing.T) {
		var stdout, stderr bytes.Buffer
		env := cliEnv{
			getenv: func(string) string { return "" },
			stdout: &stdout,
			stderr: &stderr,
		}
		code := run(context.Background(), []string{"migrate-adopt-external", "--dry-run"}, env)
		if code != ExitBadArgs {
			t.Fatalf("expected ExitBadArgs (%d), got %d stderr=%s", ExitBadArgs, code, stderr.String())
		}
		if !strings.Contains(stderr.String(), "migrate-adopt-external --plugin") {
			t.Fatalf("expected usage hint in stderr, got %s", stderr.String())
		}
	})

	t.Run("dry-run JSON posts expected payload", func(t *testing.T) {
		var gotMethod, gotPath, gotCookie, gotOrigin string
		var gotBody map[string]any

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			gotMethod = r.Method
			gotPath = r.URL.Path
			gotCookie = r.Header.Get("Cookie")
			gotOrigin = r.Header.Get("Origin")
			_ = json.NewDecoder(r.Body).Decode(&gotBody)
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{
				"plugin_slug": "workspace-calendar",
				"module_slugs": ["mod-calendar"],
				"target_schema": "app_workspace_calendar",
				"role_name": "role_app_workspace_calendar",
				"mode": "adopt",
				"dry_run": true,
				"applied": false,
				"external_owned_marked": false,
				"tables": [{"table_name":"calendars","initial_location":"public","final_location":"target","row_count":3,"action":"would_adopt","cross_schema_fks":[{"constraint_name":"calendars_org_id_fkey"}]}]
			}`))
		}))
		defer srv.Close()

		var stdout, stderr bytes.Buffer
		env := cliEnv{
			getenv: func(k string) string {
				if k == "FDBASE_GATEWAY_URL" {
					return srv.URL
				}
				return ""
			},
			stdout:     &stdout,
			stderr:     &stderr,
			httpClient: srv.Client(),
			tmpDir:     t.TempDir(),
		}
		code := run(context.Background(), []string{
			"migrate-adopt-external",
			"--plugin", "workspace-calendar",
			"--dry-run",
			"--session-cookie", "sess-xyz",
		}, env)
		if code != ExitOK {
			t.Fatalf("expected ExitOK, got %d stdout=%s stderr=%s", code, stdout.String(), stderr.String())
		}
		if gotMethod != http.MethodPost || gotPath != "/api/v1/ops/migrations/adopt-external" {
			t.Fatalf("unexpected request %s %s", gotMethod, gotPath)
		}
		if !strings.Contains(gotCookie, "fdbase_session=sess-xyz") || gotOrigin == "" {
			t.Fatalf("expected session cookie and Origin header, got cookie=%q origin=%q", gotCookie, gotOrigin)
		}
		if gotBody["plugin_slug"] != "workspace-calendar" || gotBody["dry_run"] != true || gotBody["rollback"] != false {
			t.Fatalf("unexpected request JSON: %+v", gotBody)
		}
		if !strings.Contains(stdout.String(), "app_workspace_calendar") {
			t.Fatalf("expected JSON output to include target_schema, got %s", stdout.String())
		}
	})

	t.Run("rollback table mode renders summary and tables", func(t *testing.T) {
		var gotBody map[string]any
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			_ = json.NewDecoder(r.Body).Decode(&gotBody)
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{
				"plugin_slug": "workspace-meetings",
				"target_schema": "app_workspace_meetings",
				"role_name": "role_app_workspace_meetings",
				"mode": "rollback",
				"dry_run": false,
				"applied": true,
				"external_owned_marked": false,
				"tables": [{"table_name":"meetings","initial_location":"target","final_location":"public","row_count":7,"action":"rolled_back"}]
			}`))
		}))
		defer srv.Close()

		var stdout, stderr bytes.Buffer
		env := cliEnv{
			getenv: func(k string) string {
				switch k {
				case "FDBASE_GATEWAY_URL":
					return srv.URL
				case "FDBASE_SESSION_COOKIE":
					return "env-cookie"
				default:
					return ""
				}
			},
			stdout:     &stdout,
			stderr:     &stderr,
			httpClient: srv.Client(),
			tmpDir:     t.TempDir(),
		}
		code := run(context.Background(), []string{
			"migrate-adopt-external",
			"--plugin", "workspace-meetings",
			"--rollback",
			"--table",
		}, env)
		if code != ExitOK {
			t.Fatalf("expected ExitOK, got %d stdout=%s stderr=%s", code, stdout.String(), stderr.String())
		}
		if gotBody["rollback"] != true || gotBody["dry_run"] != false {
			t.Fatalf("unexpected rollback request JSON: %+v", gotBody)
		}
		out := stdout.String()
		for _, want := range []string{"workspace-meetings", "app_workspace_meetings", "rolled_back", "meetings"} {
			if !strings.Contains(out, want) {
				t.Fatalf("expected table output to contain %q, got:\n%s", want, out)
			}
		}
	})

	t.Run("HTTP 403 maps to ExitForbidden and 409 maps to ExitConflict", func(t *testing.T) {
		for _, tc := range []struct {
			status int
			want   int
		}{
			{http.StatusForbidden, ExitForbidden},
			{http.StatusConflict, ExitConflict},
			{http.StatusBadRequest, ExitBadArgs},
		} {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(tc.status)
				_, _ = w.Write([]byte(`{"error":"rejected"}`))
			}))
			var stdout, stderr bytes.Buffer
			env := cliEnv{
				getenv: func(k string) string {
					if k == "FDBASE_GATEWAY_URL" {
						return srv.URL
					}
					return ""
				},
				stdout:     &stdout,
				stderr:     &stderr,
				httpClient: srv.Client(),
				tmpDir:     t.TempDir(),
			}
			code := run(context.Background(), []string{"migrate-adopt-external", "--plugin", "workspace-calendar"}, env)
			srv.Close()
			if code != tc.want {
				t.Fatalf("status %d: expected exit code %d, got %d", tc.status, tc.want, code)
			}
		}
	})
}
