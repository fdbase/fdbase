package main

import (
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
)

func TestMCPStdioBridgeRoundTrip(t *testing.T) {
	var (
		mu       sync.Mutex
		gotAuths []string
		gotSids  []string
		gotBody  []string
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var buf bytes.Buffer
		_, _ = buf.ReadFrom(r.Body)
		mu.Lock()
		gotAuths = append(gotAuths, r.Header.Get("Authorization"))
		gotSids = append(gotSids, r.Header.Get(mcpSessionHeader))
		gotBody = append(gotBody, strings.TrimSpace(buf.String()))
		mu.Unlock()

		if strings.Contains(buf.String(), `"initialize"`) {
			w.Header().Set(mcpSessionHeader, "mcp-sess-123")
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte("{\n  \"jsonrpc\": \"2.0\",\n  \"id\": 1,\n  \"result\": {\"protocolVersion\": \"2025-03-26\"}\n}"))
			return
		}
		if strings.Contains(buf.String(), `"notifications/initialized"`) {
			w.WriteHeader(http.StatusAccepted)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":2,"result":{"tools":[]}}`))
	}))
	defer srv.Close()

	input := strings.Join([]string{
		`{"jsonrpc":"2.0","id":1,"method":"initialize"}`,
		`{"jsonrpc":"2.0","method":"notifications/initialized"}`,
		`{"jsonrpc":"2.0","id":2,"method":"tools/list"}`,
		``,
	}, "\n")

	var stdout, stderr bytes.Buffer
	code := runMCPStdioBridge(context.Background(), strings.NewReader(input), &stdout, &stderr, srv.Client(), srv.URL+"/api/v1/mcp", "fdb_secret_tok")
	if code != ExitOK {
		t.Fatalf("expected ExitOK, got %d (stderr=%s)", code, stderr.String())
	}

	lines := strings.Split(strings.TrimSpace(stdout.String()), "\n")
	if len(lines) != 2 {
		t.Fatalf("expected 2 NDJSON response lines (notification omitted), got %d: %q", len(lines), stdout.String())
	}
	if !strings.Contains(lines[0], `"id":1`) || !strings.Contains(lines[1], `"id":2`) {
		t.Fatalf("unexpected stdout lines: %+v", lines)
	}
	if gotAuths[0] != "Bearer fdb_secret_tok" || gotAuths[2] != "Bearer fdb_secret_tok" {
		t.Fatalf("expected Bearer auth forwarded on all calls, got %+v", gotAuths)
	}
	if gotSids[1] != "mcp-sess-123" || gotSids[2] != "mcp-sess-123" {
		t.Fatalf("expected Mcp-Session-Id propagated, got %+v", gotSids)
	}
}

func TestCmdMCP_UsesEnvStdinAndURLFlag(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/v1/mcp" {
			t.Errorf("unexpected path %q", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
			return
		}
		if r.Header.Get("Authorization") != "Bearer fdb_cli_url_flag" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-03-26"}}`))
	}))
	defer srv.Close()

	var stdout, stderr bytes.Buffer
	env := cliEnv{
		getenv:     func(string) string { return "" },
		stdin:      strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"initialize"}` + "\n"),
		stdout:     &stdout,
		stderr:     &stderr,
		httpClient: srv.Client(),
	}
	code := run(context.Background(), []string{"mcp", "--url", srv.URL, "--token", "fdb_cli_url_flag"}, env)
	if code != ExitOK {
		t.Fatalf("expected ExitOK, got %d (stderr=%s)", code, stderr.String())
	}
	if !strings.Contains(stdout.String(), `"protocolVersion":"2025-03-26"`) {
		t.Fatalf("unexpected stdout: %q", stdout.String())
	}
}
