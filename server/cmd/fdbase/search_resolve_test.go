package main

import (
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestCLISearchAndResolveCommands(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/search":
			if got := r.URL.Query().Get("q"); got != "ACME margin" {
				t.Errorf("unexpected search q=%q", got)
			}
			if got := r.URL.Query().Get("types"); got != "tables,documents" {
				t.Errorf("unexpected search types=%q", got)
			}
			if got := r.URL.Query().Get("space"); got != "org-all" {
				t.Errorf("unexpected search space=%q", got)
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"query":"ACME margin","total":1,"items":[{"type":"table","id":"t1","uri":"fdb://org-all/tables/table/t1","title":"Trade Quotes"}]}`))
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/resources/resolve":
			if got := r.URL.Query().Get("uri"); got != "fdb://org-all/tables/table/t1" {
				t.Errorf("unexpected resolve uri=%q", got)
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"uri":"fdb://org-all/tables/table/t1","found":true,"kind":"table","title":"Trade Quotes"}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	var stdout, stderr bytes.Buffer
	env := cliEnv{
		stdout: &stdout,
		stderr: &stderr,
		getenv: func(k string) string {
			if k == "FDBASE_URL" {
				return srv.URL
			}
			return ""
		},
	}

	code := run(context.Background(), []string{"search", "--space", "org-all", "--types", "tables,documents", "--limit", "5", "ACME", "margin"}, env)
	if code != ExitOK {
		t.Fatalf("fdbase search failed: exit=%d stderr=%s", code, stderr.String())
	}
	if !strings.Contains(stdout.String(), `"Trade Quotes"`) {
		t.Fatalf("unexpected search stdout: %s", stdout.String())
	}

	stdout.Reset()
	stderr.Reset()
	code = run(context.Background(), []string{"resolve", "fdb://org-all/tables/table/t1"}, env)
	if code != ExitOK {
		t.Fatalf("fdbase resolve failed: exit=%d stderr=%s", code, stderr.String())
	}
	if !strings.Contains(stdout.String(), `"found": true`) && !strings.Contains(stdout.String(), `"found":true`) {
		t.Fatalf("unexpected resolve stdout: %s", stdout.String())
	}
}
