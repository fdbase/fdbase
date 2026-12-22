package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func mapEnv(m map[string]string) func(string) string {
	return func(k string) string {
		return m[k]
	}
}

func TestResolveTokenPrecedence(t *testing.T) {
	tokenFile := filepath.Join(t.TempDir(), "run.token")
	if err := os.WriteFile(tokenFile, []byte("  tok_from_file \n"), 0o600); err != nil {
		t.Fatal(err)
	}

	// 1. FDBASE_RUN_TOKEN_FILE wins over all
	tok, src, err := resolveToken(mapEnv(map[string]string{
		"FDBASE_RUN_TOKEN_FILE": tokenFile,
		"FDBASE_RUN_TOKEN":      "tok_run",
		"FDBASE_API_TOKEN":      "tok_api",
	}))
	if err != nil || tok != "tok_from_file" || src != "run_token_file" {
		t.Fatalf("expected tok_from_file/run_token_file, got %q/%q err=%v", tok, src, err)
	}

	// 2. FDBASE_RUN_TOKEN wins over FDBASE_API_TOKEN
	tok, src, err = resolveToken(mapEnv(map[string]string{
		"FDBASE_RUN_TOKEN": "tok_run",
		"FDBASE_API_TOKEN": "tok_api",
	}))
	if err != nil || tok != "tok_run" || src != "run_token" {
		t.Fatalf("expected tok_run/run_token, got %q/%q err=%v", tok, src, err)
	}

	// 3. FDBASE_API_TOKEN fallback
	tok, src, err = resolveToken(mapEnv(map[string]string{
		"FDBASE_API_TOKEN": "tok_api",
	}))
	if err != nil || tok != "tok_api" || src != "api_token" {
		t.Fatalf("expected tok_api/api_token, got %q/%q err=%v", tok, src, err)
	}

	// 4. Missing FDBASE_RUN_TOKEN_FILE returns error
	_, _, err = resolveToken(mapEnv(map[string]string{
		"FDBASE_RUN_TOKEN_FILE": filepath.Join(t.TempDir(), "nonexistent.token"),
	}))
	if err == nil {
		t.Fatalf("expected error when FDBASE_RUN_TOKEN_FILE does not exist")
	}
}

func TestMapHTTPStatusToExitCode(t *testing.T) {
	cases := []struct {
		status int
		want   int
	}{
		{http.StatusOK, ExitOK},
		{http.StatusCreated, ExitOK},
		{http.StatusAccepted, ExitApprovalPending},
		{http.StatusBadRequest, ExitBadArgs},
		{http.StatusUnprocessableEntity, ExitBadArgs},
		{http.StatusUnauthorized, ExitForbidden},
		{http.StatusForbidden, ExitForbidden},
		{http.StatusNotFound, ExitNotFound},
		{http.StatusConflict, ExitConflict},
		{http.StatusInternalServerError, ExitServerError},
		{http.StatusServiceUnavailable, ExitServerError},
	}
	for _, tc := range cases {
		if got := mapHTTPStatusToExitCode(tc.status); got != tc.want {
			t.Errorf("status %d: expected exit code %d, got %d", tc.status, tc.want, got)
		}
	}
}

func TestStdoutSpillGuardrail12KB(t *testing.T) {
	tmp := t.TempDir()

	// Exactly 12,288 bytes -> inline output
	exactPayload := bytes.Repeat([]byte("a"), MaxInlineStdoutBytes)
	var inlineBuf bytes.Buffer
	if err := writeOutputWithSpill(&inlineBuf, exactPayload, tmp); err != nil {
		t.Fatalf("inline write failed: %v", err)
	}
	if strings.TrimSuffix(inlineBuf.String(), "\n") != string(exactPayload) {
		t.Fatalf("expected exact inline payload for %d bytes", MaxInlineStdoutBytes)
	}

	// 12,289 bytes -> spilled to $TMPDIR/fdbase-out/*.json + JSON summary envelope
	largePayload := bytes.Repeat([]byte("b"), MaxInlineStdoutBytes+1)
	var spillBuf bytes.Buffer
	if err := writeOutputWithSpill(&spillBuf, largePayload, tmp); err != nil {
		t.Fatalf("spill write failed: %v", err)
	}

	var env spillEnvelope
	if err := json.Unmarshal(spillBuf.Bytes(), &env); err != nil {
		t.Fatalf("expected valid JSON summary envelope, got error: %v, raw=%s", err, spillBuf.String())
	}
	if !env.Truncated || env.Bytes != MaxInlineStdoutBytes+1 || env.LimitBytes != MaxInlineStdoutBytes {
		t.Fatalf("unexpected spill envelope metadata: %+v", env)
	}
	if !strings.HasPrefix(env.OutputPath, filepath.Join(tmp, "fdbase-out")) || !strings.HasSuffix(env.OutputPath, ".json") {
		t.Fatalf("unexpected spill output path: %s", env.OutputPath)
	}

	spilled, err := os.ReadFile(env.OutputPath)
	if err != nil {
		t.Fatalf("failed reading spilled file: %v", err)
	}
	if !bytes.Equal(spilled, largePayload) {
		t.Fatalf("spilled file content mismatch: got %d bytes, want %d", len(spilled), len(largePayload))
	}
}

func TestCLIHealthDoctorSpacesAndHITL(t *testing.T) {
	var seenAuth string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenAuth = r.Header.Get("Authorization")
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/health":
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"status":"ok","service":"fdbase"}`))
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/system/info":
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"version":"0.2.0-dev","storage_backend":"postgres","database_configured":true}`))
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/spaces":
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"items":[{"slug":"org-all","name":"All Hands"}]}`))
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/spaces/sales/kb/search":
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"query":"invoice","items":[{"source_uri":"fdb://sales/vfs/file/1"}]}`))
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/tables/tbl_1":
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"table":{"id":"tbl_1","slug":"trade_quotes"},"fields":[],"views":[]}`))
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/tables/tbl_1/records/query":
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"items":[],"total":0,"fields":[]}`))
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/approvals":
			w.WriteHeader(http.StatusAccepted)
			_, _ = w.Write([]byte(`{"approval_id":"apv_12345","status":"pending"}`))
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/tables/tbl_1/batches/propose":
			w.WriteHeader(http.StatusConflict)
			_, _ = w.Write([]byte(`{"error":"data_version mismatch"}`))
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/tables/tbl_1/batches/batch_9/undo":
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"batch_id":"batch_9","undone":2}`))
		default:
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"error":"not found"}`))
		}
	}))
	defer srv.Close()

	baseEnv := func(out, errBuf *bytes.Buffer) cliEnv {
		return cliEnv{
			getenv: mapEnv(map[string]string{
				"FDBASE_GATEWAY_URL": srv.URL,
				"FDBASE_API_TOKEN":   "fdb_test_token",
			}),
			stdout:     out,
			stderr:     errBuf,
			httpClient: srv.Client(),
			tmpDir:     t.TempDir(),
		}
	}

	// health
	var out, errBuf bytes.Buffer
	if code := run(context.Background(), []string{"health"}, baseEnv(&out, &errBuf)); code != ExitOK {
		t.Fatalf("health expected exit 0, got %d stderr=%s", code, errBuf.String())
	}
	if seenAuth != "Bearer fdb_test_token" {
		t.Fatalf("expected Bearer auth header, got %q", seenAuth)
	}

	// doctor
	out.Reset()
	errBuf.Reset()
	if code := run(context.Background(), []string{"doctor"}, baseEnv(&out, &errBuf)); code != ExitOK {
		t.Fatalf("doctor expected exit 0, got %d stdout=%s stderr=%s", code, out.String(), errBuf.String())
	}
	var doc doctorReport
	if err := json.Unmarshal(out.Bytes(), &doc); err != nil {
		t.Fatalf("invalid doctor JSON: %v", err)
	}
	if doc.Status == "fail" || doc.TokenSrc != "api_token" {
		t.Fatalf("unexpected doctor report: %+v", doc)
	}

	// version
	out.Reset()
	if code := run(context.Background(), []string{"version"}, baseEnv(&out, &errBuf)); code != ExitOK {
		t.Fatalf("version expected exit 0, got %d", code)
	}

	// space list
	out.Reset()
	if code := run(context.Background(), []string{"space", "list"}, baseEnv(&out, &errBuf)); code != ExitOK {
		t.Fatalf("space list expected exit 0, got %d", code)
	}
	if !strings.Contains(out.String(), "org-all") {
		t.Fatalf("expected space list payload, got %s", out.String())
	}

	// kb search
	out.Reset()
	if code := run(context.Background(), []string{"kb", "search", "--space", "sales", "invoice"}, baseEnv(&out, &errBuf)); code != ExitOK {
		t.Fatalf("kb search expected exit 0, got %d", code)
	}

	// approve request -> HTTP 202 -> exit code 10 (HITL)
	out.Reset()
	if code := run(context.Background(), []string{"approve", "request", "--action", "send_email", "--summary", "Send PI"}, baseEnv(&out, &errBuf)); code != ExitApprovalPending {
		t.Fatalf("approve request expected exit 10, got %d stdout=%s", code, out.String())
	}
	if !strings.Contains(out.String(), "apv_12345") {
		t.Fatalf("expected approval_id in output, got %s", out.String())
	}

	// table schema, query, propose-upsert (409 -> exit 5), undo (200 -> exit 0)
	out.Reset()
	if code := run(context.Background(), []string{"table", "schema", "tbl_1"}, baseEnv(&out, &errBuf)); code != ExitOK {
		t.Fatalf("table schema expected exit 0, got %d stdout=%s", code, out.String())
	}
	out.Reset()
	if code := run(context.Background(), []string{"table", "query", "--limit", "10", "tbl_1"}, baseEnv(&out, &errBuf)); code != ExitOK {
		t.Fatalf("table query expected exit 0, got %d stdout=%s", code, out.String())
	}
	out.Reset()
	if code := run(context.Background(), []string{"table", "propose-upsert", "--json", `{"rows":[]}`, "tbl_1"}, baseEnv(&out, &errBuf)); code != ExitConflict {
		t.Fatalf("table propose-upsert expected exit 5, got %d stdout=%s", code, out.String())
	}
	out.Reset()
	if code := run(context.Background(), []string{"table", "undo", "tbl_1", "batch_9"}, baseEnv(&out, &errBuf)); code != ExitOK {
		t.Fatalf("table undo expected exit 0, got %d stdout=%s", code, out.String())
	}
}

func TestResolveGatewayURL_DesktopActiveFallback(t *testing.T) {
	homeDir := t.TempDir()
	fdbaseDir := filepath.Join(homeDir, ".fdbase")
	if err := os.MkdirAll(fdbaseDir, 0o700); err != nil {
		t.Fatal(err)
	}
	activeFile := filepath.Join(fdbaseDir, "desktop-active.json")
	payload := `{"server_url":"https://fdbase.example.com///","token":"fdb_secret_must_never_be_read"}`
	if err := os.WriteFile(activeFile, []byte(payload), 0o600); err != nil {
		t.Fatal(err)
	}

	// 1. Falls back to ~/.fdbase/desktop-active.json when flags and env vars are unset.
	got := resolveGatewayURL("", mapEnv(map[string]string{"HOME": homeDir}))
	if got != "https://fdbase.example.com" {
		t.Fatalf("resolveGatewayURL fallback = %q, want https://fdbase.example.com", got)
	}

	// 2. Must NEVER read plaintext token from desktop-active.json.
	tok, src, err := resolveToken(mapEnv(map[string]string{"HOME": homeDir}))
	if err != nil || tok != "" || src != "none" {
		t.Fatalf("resolveToken must ignore desktop-active.json, got tok=%q src=%q err=%v", tok, src, err)
	}

	// 3. Env var takes precedence over desktop-active.json.
	gotEnv := resolveGatewayURL("", mapEnv(map[string]string{
		"HOME":              homeDir,
		"FDBASE_GATEWAY_URL": "http://10.0.0.5:8080/",
	}))
	if gotEnv != "http://10.0.0.5:8080" {
		t.Fatalf("env override = %q, want http://10.0.0.5:8080", gotEnv)
	}

	// 4. Explicit --gateway flag takes precedence over both env and desktop-active.json.
	gotFlag := resolveGatewayURL("https://override.local:9443/", mapEnv(map[string]string{
		"HOME":              homeDir,
		"FDBASE_GATEWAY_URL": "http://10.0.0.5:8080",
	}))
	if gotFlag != "https://override.local:9443" {
		t.Fatalf("flag override = %q, want https://override.local:9443", gotFlag)
	}

	// 5. Invalid URL scheme or malformed JSON safely falls back to http://127.0.0.1:8080.
	if err := os.WriteFile(activeFile, []byte(`{"server_url":"file:///etc/passwd"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if gotBad := resolveGatewayURL("", mapEnv(map[string]string{"HOME": homeDir})); gotBad != "http://127.0.0.1:8080" {
		t.Fatalf("invalid scheme fallback = %q, want http://127.0.0.1:8080", gotBad)
	}

	if err := os.WriteFile(activeFile, []byte(`{not-json`), 0o600); err != nil {
		t.Fatal(err)
	}
	if gotCorrupt := resolveGatewayURL("", mapEnv(map[string]string{"HOME": homeDir})); gotCorrupt != "http://127.0.0.1:8080" {
		t.Fatalf("corrupt json fallback = %q, want http://127.0.0.1:8080", gotCorrupt)
	}
}
