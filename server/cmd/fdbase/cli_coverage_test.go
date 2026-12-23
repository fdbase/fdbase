package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
)

func newMockCLIEnv(srv *httptest.Server, extraEnv map[string]string, stdin io.Reader) (cliEnv, *bytes.Buffer, *bytes.Buffer) {
	var stdout, stderr bytes.Buffer
	m := map[string]string{
		"FDBASE_DISABLE_KEYCHAIN": "1",
	}
	if srv != nil {
		m["FDBASE_GATEWAY_URL"] = srv.URL
	}
	for k, v := range extraEnv {
		m[k] = v
	}
	var client *http.Client
	if srv != nil {
		client = srv.Client()
	}
	return cliEnv{
		getenv:     mapEnv(m),
		stdin:      stdin,
		stdout:     &stdout,
		stderr:     &stderr,
		httpClient: client,
		tmpDir:     os.TempDir(),
	}, &stdout, &stderr
}

func TestCLI_GlobalFlagsHelpUnknownAndFormatValidation(t *testing.T) {
	// Help flag & help command
	for _, args := range [][]string{{"--help"}, {"-h"}, {"help"}, {"-h", "space"}} {
		env, stdout, stderr := newMockCLIEnv(nil, nil, nil)
		code := run(context.Background(), args, env)
		if code != ExitOK {
			t.Fatalf("args=%v: expected ExitOK, got %d (out=%q err=%q)", args, code, stdout.String(), stderr.String())
		}
		if !strings.Contains(stdout.String()+stderr.String(), "Usage:") {
			t.Fatalf("args=%v: expected usage output", args)
		}
	}

	// Empty args, unknown global flag, invalid --format, unknown command
	badCases := [][]string{
		nil,
		{"--nonexistent"},
		{"--format", "xml", "version"},
		{"does-not-exist"},
	}
	for _, args := range badCases {
		env, _, _ := newMockCLIEnv(nil, nil, nil)
		if code := run(context.Background(), args, env); code != ExitBadArgs {
			t.Fatalf("args=%v: expected ExitBadArgs, got %d", args, code)
		}
	}

	// Nil getenv safety
	if got := resolveGatewayURL("", nil); got != "http://127.0.0.1:8080" {
		t.Fatalf("resolveGatewayURL(nil) = %q", got)
	}
	if tok, src, err := resolveToken(nil); err != nil || tok != "" || src != "none" {
		t.Fatalf("resolveToken(nil) = (%q,%q,%v)", tok, src, err)
	}
	if got := truncateString("hello", 0); got != "" {
		t.Fatalf("truncateString(0) = %q", got)
	}
	if got := truncateString("hello", -5); got != "" {
		t.Fatalf("truncateString(-5) = %q", got)
	}
	if got := truncateString("你好世界", 4); !strings.HasSuffix(got, "...") {
		t.Fatalf("truncateString utf8 = %q", got)
	}
}

func TestCLI_SpaceKBTableAndApproveSubcommands(t *testing.T) {
	var seenPaths []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenPaths = append(seenPaths, r.Method+" "+r.URL.RequestURI())
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/spaces":
			_, _ = w.Write([]byte(`{"items":[{"slug":"sales","name":"Sales"}]}`))
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/spaces/sales/files":
			_, _ = w.Write([]byte(`{"items":[{"path":"docs/q1.md"}]}`))
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/spaces/sales/file":
			_, _ = w.Write([]byte(`{"path":"docs/q1.md","content":"# Q1"}`))
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/spaces/sales/kb/search":
			_, _ = w.Write([]byte(`{"hits":[{"uri":"fdb://sales/vfs/file/1"}]}`))
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/kb/search":
			_, _ = w.Write([]byte(`{"hits":[]}`))
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/tables":
			_, _ = w.Write([]byte(`{"items":[{"id":"tbl_1"}]}`))
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/spaces/sales/tables":
			_, _ = w.Write([]byte(`{"items":[{"id":"tbl_sales"}]}`))
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/tables/tbl_1":
			_, _ = w.Write([]byte(`{"id":"tbl_1","fields":[]}`))
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/tables/tbl_1/records/query":
			_, _ = w.Write([]byte(`{"records":[{"id":"rec_1"}]}`))
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/tables/tbl_1/batches/propose":
			_, _ = w.Write([]byte(`{"batch_id":"b_1"}`))
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/tables/tbl_1/batches/commit":
			_, _ = w.Write([]byte(`{"committed":true}`))
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/tables/tbl_1/batches/b_1/undo":
			_, _ = w.Write([]byte(`{"undone":true}`))
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/approvals":
			_, _ = w.Write([]byte(`{"items":[{"id":"apv_1","status":"pending"}]}`))
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/approvals/apv_1":
			_, _ = w.Write([]byte(`{"id":"apv_1","status":"pending"}`))
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/approvals":
			// L3 HITL approval pending -> HTTP 202 -> exit code 10
			w.WriteHeader(http.StatusAccepted)
			_, _ = w.Write([]byte(`{"approval_id":"apv_new","status":"pending"}`))
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/approvals/apv_1/decide":
			var body map[string]string
			_ = json.NewDecoder(r.Body).Decode(&body)
			_, _ = w.Write([]byte(`{"id":"apv_1","decision":"` + body["decision"] + `","note":"` + body["note"] + `"}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	okCases := []struct {
		args     []string
		wantCode int
		wantSub  string
	}{
		{[]string{"space", "list"}, ExitOK, `"sales"`},
		{[]string{"space", "ls", "sales", "docs"}, ExitOK, `"docs/q1.md"`},
		{[]string{"space", "read", "sales", "docs/q1.md"}, ExitOK, `"# Q1"`},
		{[]string{"kb", "search", "--space", "sales", "--limit", "5", "margin", "report"}, ExitOK, `"fdb://sales/vfs/file/1"`},
		{[]string{"kb", "search", "--limit", "3", "global"}, ExitOK, `"hits"`},
		{[]string{"table", "list"}, ExitOK, `"tbl_1"`},
		{[]string{"table", "list", "--space", "sales"}, ExitOK, `"tbl_sales"`},
		{[]string{"table", "schema", "tbl_1"}, ExitOK, `"fields"`},
		{[]string{"table", "query", "--filter", `{"status":"open"}`, "--limit", "10", "--offset", "2", "tbl_1"}, ExitOK, `"rec_1"`},
		{[]string{"table", "propose-upsert", "--json", `{"rows":[]}`, "tbl_1"}, ExitOK, `"b_1"`},
		{[]string{"table", "commit", "--json", `{"batch_id":"b_1"}`, "tbl_1"}, ExitOK, `"committed"`},
		{[]string{"table", "undo", "tbl_1", "b_1"}, ExitOK, `"undone"`},
		{[]string{"approve", "list", "--status", "pending", "--space", "sales"}, ExitOK, `"apv_1"`},
		{[]string{"approval", "status", "apv_1"}, ExitOK, `"pending"`},
		{[]string{"approve", "request", "--space", "sales", "--kind", "tool_l3", "--action", "export_pi", "--summary", "Send quote"}, ExitApprovalPending, `"apv_new"`},
		{[]string{"approve", "decide", "--decision", "approve", "--reason", "LGTM", "apv_1"}, ExitOK, `"approved"`},
		{[]string{"approve", "decide", "--decision", "reject", "--note", "margin low", "apv_1"}, ExitOK, `"rejected"`},
	}

	for _, tc := range okCases {
		env, stdout, stderr := newMockCLIEnv(srv, nil, nil)
		code := run(context.Background(), tc.args, env)
		if code != tc.wantCode {
			t.Fatalf("args=%v: got exit=%d want=%d (stdout=%s stderr=%s)", tc.args, code, tc.wantCode, stdout.String(), stderr.String())
		}
		if !strings.Contains(stdout.String(), tc.wantSub) {
			t.Fatalf("args=%v: stdout %q missing %q", tc.args, stdout.String(), tc.wantSub)
		}
	}

	// Argument validation error branches across space, kb, search, resolve, table, approve
	badArgCases := [][]string{
		{"space"},
		{"space", "unknown"},
		{"space", "list", "--badflag"},
		{"space", "list", "--format", "bad"},
		{"space", "ls"},
		{"space", "ls", "--badflag"},
		{"space", "ls", "--format", "bad", "sales"},
		{"space", "read", "only-slug"},
		{"space", "read", "--badflag"},
		{"space", "read", "--format", "bad", "sales", "f"},
		{"kb"},
		{"kb", "unknown"},
		{"kb", "search"},
		{"kb", "search", "--badflag"},
		{"kb", "search", "--format", "bad", "q"},
		{"search"},
		{"search", "--badflag"},
		{"search", "--format", "bad", "q"},
		{"resolve"},
		{"resolve", "--badflag"},
		{"resolve", "--format", "bad", "fdb://a/b/c/d"},
		{"table"},
		{"table", "unknown"},
		{"table", "list", "--badflag"},
		{"table", "list", "--format", "bad"},
		{"table", "schema"},
		{"table", "schema", "--badflag"},
		{"table", "schema", "--format", "bad", "t1"},
		{"table", "query"},
		{"table", "query", "--badflag"},
		{"table", "query", "--format", "bad", "t1"},
		{"table", "query", "--filter", "{not-json", "t1"},
		{"table", "propose-upsert"},
		{"table", "propose-upsert", "--badflag"},
		{"table", "propose-upsert", "--format", "bad", "--json", "{}", "t1"},
		{"table", "propose-upsert", "--json", "{bad", "t1"},
		{"table", "commit"},
		{"table", "commit", "--badflag"},
		{"table", "commit", "--format", "bad", "--json", "{}", "t1"},
		{"table", "commit", "--json", "{bad", "t1"},
		{"table", "undo", "only-table"},
		{"table", "undo", "--badflag"},
		{"table", "undo", "--format", "bad", "t1", "b1"},
		{"approve"},
		{"approve", "unknown"},
		{"approve", "list", "--badflag"},
		{"approve", "list", "--format", "bad"},
		{"approve", "status"},
		{"approve", "status", "--badflag"},
		{"approve", "status", "--format", "bad", "a1"},
		{"approve", "request"},
		{"approve", "request", "--badflag"},
		{"approve", "request", "--format", "bad", "--action", "a", "--summary", "s"},
		{"approve", "decide", "--decision", "maybe", "a1"},
		{"approve", "decide", "--badflag"},
		{"approve", "decide", "--format", "bad", "--decision", "approved", "a1"},
	}
	for _, args := range badArgCases {
		env, _, _ := newMockCLIEnv(srv, nil, nil)
		if code := run(context.Background(), args, env); code != ExitBadArgs {
			t.Fatalf("bad args=%v: expected ExitBadArgs(2), got %d", args, code)
		}
	}
}

func TestCLI_HTTPStatusAndTransient503RetryHandling(t *testing.T) {
	var attempts503 atomic.Int32
	var postAttempts503 atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/health":
			switch r.URL.Query().Get("mode") {
			case "":
				// First call 503 with Retry-After, second call 200 OK
				if attempts503.Add(1) == 1 {
					w.Header().Set("Retry-After", "0")
					w.WriteHeader(http.StatusServiceUnavailable)
					_, _ = w.Write([]byte(`{"error":"warming up"}`))
					return
				}
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write([]byte(`{"status":"ok"}`))
			}
		case "/api/v1/spaces":
			switch r.Header.Get("Authorization") {
			case "Bearer tok_401":
				w.WriteHeader(http.StatusUnauthorized)
				_, _ = w.Write([]byte(`{"error":"invalid token"}`))
			case "Bearer tok_403":
				w.WriteHeader(http.StatusForbidden)
				_, _ = w.Write([]byte(`{"error":"forbidden"}`))
			case "Bearer tok_404":
				w.WriteHeader(http.StatusNotFound)
				_, _ = w.Write([]byte(`{"error":"not found"}`))
			case "Bearer tok_409":
				w.WriteHeader(http.StatusConflict)
				_, _ = w.Write([]byte(`{"error":"conflict"}`))
			case "Bearer tok_503":
				w.Header().Set("Retry-After", "1")
				w.WriteHeader(http.StatusServiceUnavailable)
				_, _ = w.Write([]byte(`{"error":"unavailable"}`))
			case "Bearer tok_empty":
				w.WriteHeader(http.StatusNoContent)
			default:
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write([]byte(`plain text non-json`))
			}
		case "/api/v1/approvals":
			// Non-idempotent POST must NEVER retry on 503!
			postAttempts503.Add(1)
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"error":"down"}`))
		}
	}))
	defer srv.Close()

	// 1. Idempotent GET recovers from transient 503 on retry
	env, stdout, stderr := newMockCLIEnv(srv, nil, nil)
	if code := run(context.Background(), []string{"health"}, env); code != ExitOK {
		t.Fatalf("expected transient 503 GET retry to succeed, got code=%d out=%s err=%s", code, stdout.String(), stderr.String())
	}
	if attempts503.Load() != 2 {
		t.Fatalf("expected exactly 2 attempts for transient 503 GET, got %d", attempts503.Load())
	}

	// 2. Non-idempotent POST on 503 does NOT retry
	env, _, _ = newMockCLIEnv(srv, nil, nil)
	if code := run(context.Background(), []string{"approve", "request", "--action", "a", "--summary", "s"}, env); code != ExitServerError {
		t.Fatalf("expected ExitServerError on POST 503, got %d", code)
	}
	if postAttempts503.Load() != 1 {
		t.Fatalf("POST must not retry on 503; got %d attempts", postAttempts503.Load())
	}

	// 3. Status-to-exit-code matrix: 401, 403, 404, 409, persistent 503, 204 empty, plain text
	matrix := []struct {
		token    string
		wantCode int
	}{
		{"tok_401", ExitForbidden},
		{"tok_403", ExitForbidden},
		{"tok_404", ExitNotFound},
		{"tok_409", ExitConflict},
		{"tok_503", ExitServerError},
		{"tok_empty", ExitOK},
		{"tok_plain", ExitOK},
	}
	for _, tc := range matrix {
		env, stdout, _ := newMockCLIEnv(srv, map[string]string{"FDBASE_TOKEN": tc.token}, nil)
		if code := run(context.Background(), []string{"space", "list"}, env); code != tc.wantCode {
			t.Fatalf("token=%s: expected exit=%d, got %d (out=%s)", tc.token, tc.wantCode, code, stdout.String())
		}
	}

	// 4. parseRetryDelay cases
	if d := parseRetryDelay(""); d <= 0 {
		t.Fatalf("expected positive default retry delay, got %v", d)
	}
	if d := parseRetryDelay("999"); d > 250*1e6 {
		t.Fatalf("expected capped retry delay <=250ms, got %v", d)
	}
	if d := parseRetryDelay("not-a-number"); d <= 0 {
		t.Fatalf("expected fallback delay for invalid header, got %v", d)
	}
	if d := parseRetryDelay("-2"); d <= 0 {
		t.Fatalf("expected fallback delay for negative header, got %v", d)
	}

	// 5. Context canceled during 503 backoff
	cancelCtx, cancel := context.WithCancel(context.Background())
	cancel()
	env, _, _ = newMockCLIEnv(srv, map[string]string{"FDBASE_TOKEN": "tok_503"}, nil)
	if code := run(cancelCtx, []string{"space", "list"}, env); code != ExitServerError {
		t.Fatalf("expected ExitServerError on canceled ctx, got %d", code)
	}
}

func TestCLI_AuthEdgeCasesAndCanonicalOrigin(t *testing.T) {
	// canonicalOrigin edge cases (IPv6, default ports, non-http, trailing slash, empty)
	originCases := []struct {
		in   string
		want string
	}{
		{"", ""},
		{"https://Example.COM:443/api/v1", "https://example.com"},
		{"http://Example.COM:80/", "http://example.com"},
		{"http://[::1]:80/path", "http://[::1]"},
		{"https://[::1]:8443/path", "https://[::1]:8443"},
		{"ftp://host/path/", "ftp://host/path"},
		{"not a url/", "not a url"},
	}
	for _, tc := range originCases {
		if got := canonicalOrigin(tc.in); got != tc.want {
			t.Errorf("canonicalOrigin(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}

	// Flat credentials.json format & invalid default_url handling
	home := t.TempDir()
	fdbDir := filepath.Join(home, ".fdbase")
	if err := os.MkdirAll(fdbDir, 0o700); err != nil {
		t.Fatal(err)
	}
	credPath := filepath.Join(fdbDir, "credentials.json")
	if err := os.WriteFile(credPath, []byte(`{"https://Flat.Example.COM:443":{"token":"fdb_flat_tok"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	envFn := mapEnv(map[string]string{"USERPROFILE": home, "FDBASE_DISABLE_KEYCHAIN": "1"})
	tok, src, err := resolveTokenForOrigin("", "https://flat.example.com", envFn)
	if err != nil || tok != "fdb_flat_tok" || src != "credentials_file" {
		t.Fatalf("flat creds lookup failed: tok=%q src=%q err=%v", tok, src, err)
	}

	// Structured credentials.json with invalid default_url
	if err := os.WriteFile(credPath, []byte(`{"default_url":"ftp://invalid","entries":{}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if u := readDefaultCredentialURL(envFn); u != "" {
		t.Fatalf("expected empty default url for ftp scheme, got %q", u)
	}

	// Empty HOME -> writeCredentialsFile fails cleanly
	if err := writeCredentialsFile(mapEnv(nil), credentialsFilePayload{}); err == nil {
		t.Fatal("expected error writing credentials without HOME")
	}
	if _, err := saveOriginCredential("", "tok", "", envFn); err == nil {
		t.Fatal("expected error saving empty origin")
	}
	if err := deleteOriginCredential("", envFn); err != nil {
		t.Fatalf("delete empty origin should be nil, got %v", err)
	}

	// Login error paths: bad flags, invalid format, missing token, 401 rejected, network error
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/v1/auth/me" {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"error":"bad token"}`))
			return
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	defer srv.Close()

	for _, tc := range []struct {
		args     []string
		stdin    string
		wantCode int
	}{
		{[]string{"login", "--badflag"}, "", ExitBadArgs},
		{[]string{"login", "--format", "bad"}, "", ExitBadArgs},
		{[]string{"login", "--url", "not-valid"}, "", ExitBadArgs},
		{[]string{"login", "--url", srv.URL}, "", ExitBadArgs},
		{[]string{"login", "--url", srv.URL, "--token-stdin"}, "", ExitBadArgs},
		{[]string{"login", "--url", srv.URL, "--token", "fdb_bad"}, "", ExitForbidden},
		{[]string{"whoami", "--badflag"}, "", ExitBadArgs},
		{[]string{"whoami", "--format", "bad"}, "", ExitBadArgs},
		{[]string{"whoami", "--url", srv.URL, "--token", "fdb_bad"}, "", ExitForbidden},
		{[]string{"logout", "--badflag"}, "", ExitBadArgs},
		{[]string{"logout", "--format", "bad"}, "", ExitBadArgs},
		{[]string{"logout", "--url", srv.URL, "--token", "fdb_tok"}, "", ExitOK},
	} {
		env, _, _ := newMockCLIEnv(srv, map[string]string{"HOME": home}, strings.NewReader(tc.stdin))
		if code := run(context.Background(), tc.args, env); code != tc.wantCode {
			t.Fatalf("auth args=%v: got %d want %d", tc.args, code, tc.wantCode)
		}
	}

	// Unsafe credentials.json perms propagate ExitForbidden in whoami & doGatewayFormatted
	if runtime.GOOS != "windows" {
		if err := os.Chmod(credPath, 0o644); err != nil {
			t.Fatal(err)
		}
		env, _, _ := newMockCLIEnv(srv, map[string]string{"HOME": home}, nil)
		if code := run(context.Background(), []string{"whoami", "--url", srv.URL}, env); code != ExitForbidden {
			t.Fatalf("expected ExitForbidden on unsafe creds in whoami, got %d", code)
		}
		if code := run(context.Background(), []string{"space", "list", "--url", srv.URL}, env); code != ExitForbidden {
			t.Fatalf("expected ExitForbidden on unsafe creds in gateway call, got %d", code)
		}
		_ = os.Chmod(credPath, 0o600)
	}
}

func TestCLI_DoctorUpdateStatusBranchesAndMasterKeyPerms(t *testing.T) {
	updatePayloads := []string{
		`{"current_version":"0.1.0","latest_version":"0.2.0","current_yanked":true,"urgency":"immediate"}`,
		`{"current_version":"0.1.0","latest_version":"0.2.0","urgency":"immediate"}`,
		`{"current_version":"0.1.0","offline_mode":true,"deploy_mode":"compose"}`,
		`{"current_version":"0.1.0","latest_version":"0.2.0","update_available":true,"urgency":"normal"}`,
		`{"current_version":"0.1.0","latest_version":"0.1.0","deploy_mode":"native"}`,
	}

	for i, updJSON := range updatePayloads {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			switch r.URL.Path {
			case "/api/v1/health":
				_, _ = w.Write([]byte(`{"status":"ok"}`))
			case "/api/v1/system/info":
				_, _ = w.Write([]byte(`{"version":"9.9.9","storage_backend":"local","database_configured":true}`))
			case "/api/v1/system/update":
				_, _ = w.Write([]byte(updJSON))
			}
		}))
		dataDir := t.TempDir()
		keyPath := filepath.Join(dataDir, ".master.key")
		if i == 0 {
			// missing .master.key -> skipped
		} else if i == 1 && runtime.GOOS != "windows" {
			_ = os.WriteFile(keyPath, []byte("secret"), 0o644)
		} else {
			_ = os.WriteFile(keyPath, []byte("secret"), 0o600)
		}
		env, stdout, _ := newMockCLIEnv(srv, map[string]string{
			"FDBASE_OFFLINE_MODE": "true",
			"FDBASE_DATA_DIR":     dataDir,
			"FDBASE_API_TOKEN":    "fdb_doc_tok",
		}, nil)
		code := run(context.Background(), []string{"doctor"}, env)
		srv.Close()
		if i == 1 && runtime.GOOS != "windows" {
			if code != ExitServerError {
				t.Fatalf("case %d: expected ExitServerError on 0644 .master.key, got %d (%s)", i, code, stdout.String())
			}
		} else if code != ExitOK {
			t.Fatalf("case %d: expected ExitOK, got %d (%s)", i, code, stdout.String())
		}
	}

	// Doctor failure when gateway returns 500 or bad args
	srv500 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = w.Write([]byte(`{"error":"boom"}`))
	}))
	defer srv500.Close()
	env, _, _ := newMockCLIEnv(srv500, nil, nil)
	if code := run(context.Background(), []string{"doctor"}, env); code != ExitServerError {
		t.Fatalf("expected ExitServerError when health=500, got %d", code)
	}
	if code := run(context.Background(), []string{"doctor", "--badflag"}, env); code != ExitBadArgs {
		t.Fatalf("expected ExitBadArgs on bad doctor flag, got %d", code)
	}
	if code := run(context.Background(), []string{"doctor", "--format", "bad"}, env); code != ExitBadArgs {
		t.Fatalf("expected ExitBadArgs on bad doctor format, got %d", code)
	}
	if code := run(context.Background(), []string{"health", "--badflag"}, env); code != ExitBadArgs {
		t.Fatalf("expected ExitBadArgs on bad health flag, got %d", code)
	}
	if code := run(context.Background(), []string{"health", "--format", "bad"}, env); code != ExitBadArgs {
		t.Fatalf("expected ExitBadArgs on bad health format, got %d", code)
	}
}

func TestCLI_ModulesOpsStudioAndUpdateBackupErrorAndTableBranches(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.URL.Path == "/api/v1/workflows/wf1/trigger":
			_, _ = w.Write([]byte(`{"id":"run_1","workflow_id":"wf1","status":"completed","nodes":[{}]}`))
		case r.URL.Path == "/api/v1/spaces/sales/sqpkg/export":
			_, _ = w.Write([]byte("PK\x03\x04dummy-zip"))
		case r.URL.Path == "/api/v1/system/update/import":
			_, _ = w.Write([]byte(`{"imported":true}`))
		case r.URL.Path == "/api/v1/spaces/sales/backlinks":
			_, _ = w.Write([]byte(`{"uri":"fdb://sales/vfs/file/1","edges":[{"id":"e1","from":"a","to":"b","relation":"refs","weight":1.0}]}`))
		case r.URL.Path == "/api/v1/git/repositories/r1/sync":
			_, _ = w.Write([]byte(`{"id":"sync_1","repository_id":"r1","status":"done","commit_sha":"abcdef1234567890"}`))
		case r.URL.Path == "/api/v1/extensions":
			_, _ = w.Write([]byte(`{"items":[{"id":"ext.a","version":"1.0.0","tier":"sidecar","slots":["tool"],"health":{"healthy":false,"message":"offline"}},{"id":"ext.b","health":{"healthy":true}}]}`))
		default:
			_, _ = w.Write([]byte(`{"ok":true}`))
		}
	}))
	defer srv.Close()

	// Workflow trigger with envelope key + --table (covers renderWorkflowRunTable & hasWorkflowEnvelopeKey)
	env, stdout, stderr := newMockCLIEnv(srv, nil, nil)
	if code := run(context.Background(), []string{"workflow", "trigger", "wf1", "--input", `{"trigger_event":{"x":1}}`, "--dedupe-key", "dk1", "--force", "--table"}, env); code != ExitOK {
		t.Fatalf("workflow trigger table failed: %d %s %s", code, stdout.String(), stderr.String())
	}
	if !strings.Contains(stdout.String(), "RUN_ID") || !strings.Contains(stdout.String(), "run_1") {
		t.Fatalf("expected workflow run table, got: %s", stdout.String())
	}

	// SQPKG export --table (covers renderSQPKGExportTable & nested dir creation)
	outZip := filepath.Join(t.TempDir(), "nested", "pack.sqpkg.zip")
	env, stdout, stderr = newMockCLIEnv(srv, nil, nil)
	if code := run(context.Background(), []string{"sqpkg", "export", "--space", "sales", "--out", outZip, "--table"}, env); code != ExitOK {
		t.Fatalf("sqpkg export table failed: %d %s %s", code, stdout.String(), stderr.String())
	}
	if !strings.Contains(stdout.String(), "OUTPUT_PATH") {
		t.Fatalf("expected sqpkg export table, got: %s", stdout.String())
	}

	// Backlinks edges fallback table, git sync commit_sha fallback table, ext list health fallback table
	for _, args := range [][]string{
		{"collab", "backlinks", "--space", "sales", "--table"},
		{"git", "sync", "r1", "--ref", "main", "--force-full", "--table"},
		{"ext", "list", "--table"},
	} {
		env, stdout, stderr = newMockCLIEnv(srv, nil, nil)
		if code := run(context.Background(), args, env); code != ExitOK {
			t.Fatalf("args=%v failed: %d %s %s", args, code, stdout.String(), stderr.String())
		}
	}

	// Renderers invalid JSON fallback returns false cleanly
	badJSON := []byte("{invalid")
	renderers := []tableRendererFunc{
		renderWorkflowsTable,
		renderWorkflowRunTable,
		renderProjectsTable,
		renderContextPackTable,
		renderGitReposTable,
		renderGitSyncTable,
		renderMeetingsTable,
		renderBacklinksTable,
		renderCommentTable,
		renderCloudStoresTable,
		renderCloudConflictsTable,
		renderExtensionsTable,
		renderClusterStatusTable,
		renderComputeNodesTable,
		renderAppsTable,
		renderSingleAppTable,
		renderERPQueryTable,
		renderSQPKGExportTable,
		renderSQPKGImportTable,
		renderUpdateStatusTable,
		renderUpdatePlanTable,
		renderBackupsTable,
	}
	for i, fn := range renderers {
		if _, ok := fn(badJSON); ok {
			t.Fatalf("renderer[%d] should return ok=false on invalid JSON", i)
		}
	}

	// formatBytesHuman & dashOr
	if got := formatBytesHuman(512); got != "512B" {
		t.Fatalf("formatBytesHuman(512) = %q", got)
	}
	if got := formatBytesHuman(2048); got != "2.0KiB" {
		t.Fatalf("formatBytesHuman(2048) = %q", got)
	}
	if got := formatBytesHuman(2 * 1024 * 1024); got != "2.0MiB" {
		t.Fatalf("formatBytesHuman(2MiB) = %q", got)
	}
	if got := dashOr("   "); got != "-" {
		t.Fatalf("dashOr blank = %q", got)
	}

	// Missing/unknown subcommands & bad args across modules, ops, studio, update, backup
	badCases := [][]string{
		{"ext"}, {"ext", "nope"}, {"ext", "list", "--bad"}, {"ext", "list", "--format", "x"},
		{"cluster"}, {"cluster", "nope"}, {"cluster", "status", "--bad"}, {"cluster", "status", "--format", "x"},
		{"node"}, {"node", "nope"}, {"node", "list", "--bad"}, {"node", "list", "--format", "x"},
		{"update"}, {"update", "nope"}, {"update", "check", "--bad"}, {"update", "check", "--format", "x"},
		{"update", "plan", "--bad"}, {"update", "plan", "--format", "x"},
		{"update", "import"}, {"update", "import", "--bad"}, {"update", "import", "--format", "x", "f"},
		{"update", "import", filepath.Join(t.TempDir(), "missing.fdbpkg")},
		{"backup"}, {"backup", "nope"}, {"backup", "create", "--bad"}, {"backup", "create", "--format", "x"},
		{"backup", "list", "--bad"}, {"backup", "list", "--format", "x"},
		{"backup", "verify"}, {"backup", "verify", "--bad"}, {"backup", "verify", "--format", "x", "b1"},
		{"workflow"}, {"workflow", "nope"}, {"workflow", "list"}, {"workflow", "list", "--bad"}, {"workflow", "list", "--format", "x", "s"},
		{"workflow", "trigger"}, {"workflow", "trigger", "--bad"}, {"workflow", "trigger", "--format", "x", "w1"}, {"workflow", "trigger", "w1", "--input", "{bad"},
		{"project"}, {"project", "nope"}, {"project", "list"}, {"project", "list", "--bad"}, {"project", "list", "--format", "x", "s"},
		{"project", "context"}, {"project", "context", "--bad"}, {"project", "context", "--format", "x", "p1"},
		{"git"}, {"git", "nope"}, {"git", "list"}, {"git", "list", "--bad"}, {"git", "list", "--format", "x", "s"},
		{"git", "sync"}, {"git", "sync", "--bad"}, {"git", "sync", "--format", "x", "r1"},
		{"meeting"}, {"meeting", "nope"}, {"meeting", "list"}, {"meeting", "list", "--bad"}, {"meeting", "list", "--format", "x", "s"},
		{"collab"}, {"collab", "nope"}, {"collab", "backlinks"}, {"collab", "backlinks", "--bad"}, {"collab", "backlinks", "--format", "x", "--space", "s"},
		{"collab", "comment"}, {"collab", "comment", "--bad"}, {"collab", "comment", "--format", "x"},
		{"cloud"}, {"cloud", "nope"}, {"cloud", "stores"}, {"cloud", "stores", "--bad"}, {"cloud", "stores", "--format", "x", "s"},
		{"cloud", "conflicts"}, {"cloud", "conflicts", "--bad"}, {"cloud", "conflicts", "--format", "x", "s"},
		{"app"}, {"app", "nope"}, {"app", "list", "--bad"}, {"app", "list", "--format", "x"},
		{"app", "publish"}, {"app", "publish", "--bad"}, {"app", "publish", "--format", "x", "a1", "--version", "v1"}, {"app", "publish", "a1", "--version", "v1", "--payload", "{bad"},
		{"app", "rollback"}, {"app", "rollback", "--bad"}, {"app", "rollback", "--format", "x", "a1"},
		{"erp"}, {"erp", "nope"}, {"erp", "query"}, {"erp", "query", "--bad"}, {"erp", "query", "--format", "x", "c1", "--sql", "SELECT 1"},
		{"sqpkg"}, {"sqpkg", "nope"}, {"sqpkg", "export"}, {"sqpkg", "export", "--bad"}, {"sqpkg", "export", "--format", "x"},
		{"sqpkg", "import"}, {"sqpkg", "import", "--bad"}, {"sqpkg", "import", "--format", "x"},
		{"sqpkg", "import", "--space", "sales", "--file", filepath.Join(t.TempDir(), "missing.zip")},
	}
	for _, args := range badCases {
		env, _, _ := newMockCLIEnv(srv, nil, nil)
		if code := run(context.Background(), args, env); code != ExitBadArgs {
			t.Fatalf("bad args=%v: got %d want ExitBadArgs(2)", args, code)
		}
	}
}

type failingWriter struct{}

func (failingWriter) Write([]byte) (int, error) { return 0, errors.New("broken pipe") }

func TestCLI_MCPBridgeErrorsAndWriterFailure(t *testing.T) {
	// 1. Upstream HTTP 500 returns JSON-RPC error -32000 on stdout instead of crashing
	srvErr := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = w.Write([]byte("internal failure"))
	}))
	defer srvErr.Close()

	var stdout, stderr bytes.Buffer
	code := runMCPStdioBridge(
		context.Background(),
		strings.NewReader(`{"jsonrpc":"2.0","id":7,"method":"tools/list"}`+"\n"),
		&stdout,
		&stderr,
		srvErr.Client(),
		srvErr.URL+"/api/v1/mcp",
		"",
	)
	if code != ExitOK {
		t.Fatalf("expected ExitOK after emitting JSON-RPC error frame, got %d (stderr=%s)", code, stderr.String())
	}
	if !strings.Contains(stdout.String(), `-32000`) || !strings.Contains(stdout.String(), `"id":7`) {
		t.Fatalf("expected JSON-RPC -32000 error response for id 7, got %q", stdout.String())
	}

	// 2. Malformed stdin JSON-RPC returns ExitBadArgs
	stdout.Reset()
	stderr.Reset()
	code = runMCPStdioBridge(context.Background(), strings.NewReader("not-json\n"), &stdout, &stderr, srvErr.Client(), srvErr.URL, "")
	if code != ExitBadArgs {
		t.Fatalf("expected ExitBadArgs on invalid stdin JSON-RPC, got %d", code)
	}

	// 3. cmdMCP bad flags & --endpoint & --server
	env, _, _ := newMockCLIEnv(srvErr, nil, strings.NewReader(""))
	if c := run(context.Background(), []string{"mcp", "--badflag"}, env); c != ExitBadArgs {
		t.Fatalf("expected ExitBadArgs on bad mcp flag, got %d", c)
	}
	if c := run(context.Background(), []string{"mcp", "--endpoint", srvErr.URL + "/mcp", "--server", srvErr.URL}, env); c != ExitOK {
		t.Fatalf("expected ExitOK on empty stdin mcp, got %d", c)
	}

	// 4. emitJSON & writeOutputWithSpill writer error paths
	var errBuf bytes.Buffer
	failEnv := cliEnv{stdout: failingWriter{}, stderr: &errBuf, tmpDir: t.TempDir()}
	if c := emitJSON(failEnv, map[string]string{"a": "b"}, ExitOK); c != ExitServerError {
		t.Fatalf("expected ExitServerError on failing stdout writer, got %d", c)
	}
	if c := emitJSON(failEnv, func() {}, ExitOK); c != ExitServerError {
		t.Fatalf("expected ExitServerError on unmarshalable JSON, got %d", c)
	}
	if err := writeOutputWithSpill(failingWriter{}, []byte("abc"), t.TempDir()); err == nil {
		t.Fatal("expected writeOutputWithSpill error on failing writer")
	}

	// 5. parseInterspersedFlags with "--" terminator
	fs := flag.NewFlagSet("test", flag.ContinueOnError)
	fs.String("flag", "", "")
	pos, err := parseInterspersedFlags(fs, []string{"pos1", "--flag", "val", "--", "--not-flag"})
	if err != nil || len(pos) != 2 || pos[0] != "pos1" || pos[1] != "--not-flag" {
		t.Fatalf("unexpected parseInterspersedFlags result: pos=%v err=%v", pos, err)
	}
}
