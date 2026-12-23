package main

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestKeychainSaveUsesInteractiveStdinNoArgvSecret(t *testing.T) {
	orig := execKeychainCmd
	t.Cleanup(func() { execKeychainCmd = orig })

	var (
		gotArgs  []string
		gotStdin string
	)
	execKeychainCmd = func(ctx context.Context, stdin string, args ...string) ([]byte, error) {
		gotArgs = append([]string(nil), args...)
		gotStdin = stdin
		return nil, nil
	}

	const secretPAT = `fdb_secret_pat_"quote"_\slash_99`
	if err := saveKeychainToken("https://fdbase.example.com", secretPAT); err != nil {
		t.Fatalf("saveKeychainToken failed: %v", err)
	}
	if len(gotArgs) != 1 || gotArgs[0] != "-i" {
		t.Fatalf("expected security invoked strictly with [-i], got %v", gotArgs)
	}
	for _, a := range gotArgs {
		if strings.Contains(a, secretPAT) || a == "-w" {
			t.Fatalf("secret or -w leaked in process argv: %v", gotArgs)
		}
	}
	wantHex := hex.EncodeToString([]byte(secretPAT))
	if !strings.Contains(gotStdin, "add-generic-password -U -s io.fdbase.fdbase") ||
		!strings.Contains(gotStdin, `-a "https://fdbase.example.com"`) ||
		!strings.Contains(gotStdin, "-X "+wantHex) {
		t.Fatalf("unexpected interactive stdin script: %q", gotStdin)
	}

	// Control characters must be rejected to prevent interactive command injection.
	if err := saveKeychainToken("https://fdbase.example.com\ndelete-keychain", "fdb_ok"); err == nil {
		t.Fatal("expected newline in origin to be rejected")
	}
	if err := saveKeychainToken("https://fdbase.example.com", "fdb_bad\nline"); err == nil {
		t.Fatal("expected newline in token to be rejected")
	}

	// Error redaction when security -i fails.
	execKeychainCmd = func(ctx context.Context, stdin string, args ...string) ([]byte, error) {
		return []byte("error containing " + secretPAT), errors.New("exit status 1")
	}
	err := saveKeychainToken("https://fdbase.example.com", secretPAT)
	if err == nil || strings.Contains(err.Error(), secretPAT) {
		t.Fatalf("expected error with secret redacted, got %v", err)
	}

	// findKeychainToken & deleteKeychainToken via hook.
	execKeychainCmd = func(ctx context.Context, stdin string, args ...string) ([]byte, error) {
		if len(args) > 0 && args[0] == "find-generic-password" {
			return []byte("fdb_found_tok\n"), nil
		}
		return nil, nil
	}
	if tok, ok := findKeychainToken("https://fdbase.example.com"); !ok || tok != "fdb_found_tok" {
		t.Fatalf("expected fdb_found_tok, got %q ok=%v", tok, ok)
	}
	deleteKeychainToken("https://fdbase.example.com")
}

func TestBoundedResponseBodyRejectsOversizedPayload(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/spaces":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write(bytes.Repeat([]byte("A"), 4096))
		case "/api/v1/spaces/demo/sqpkg/export":
			w.Header().Set("Content-Type", "application/zip")
			_, _ = w.Write(bytes.Repeat([]byte("Z"), 4096))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	env, _, stderr := newMockCLIEnv(srv, nil, nil)
	env.maxResponseBytes = 1024
	if code := run(context.Background(), []string{"space", "list"}, env); code != ExitServerError {
		t.Fatalf("expected ExitServerError on oversized API response, got %d stderr=%s", code, stderr.String())
	}
	if !strings.Contains(stderr.String(), "exceeds maximum allowed size") {
		t.Fatalf("expected size limit error, got %q", stderr.String())
	}

	// Streaming sqpkg export also enforces max download cap cleanly without leaving target file.
	outZip := filepath.Join(t.TempDir(), "oversized.sqpkg.zip")
	env, _, stderr = newMockCLIEnv(srv, nil, nil)
	env.maxResponseBytes = 1024
	if code := run(context.Background(), []string{"sqpkg", "export", "--space", "demo", "--out", outZip}, env); code != ExitServerError {
		t.Fatalf("expected ExitServerError on oversized sqpkg export, got %d stderr=%s", code, stderr.String())
	}
	if _, err := os.Stat(outZip); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("oversized export must not leave output file behind")
	}
}

func TestWriteCredentialsFile_HardensExistingDirAndRejectsSymlink(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("unix permission semantics")
	}
	homeDir := t.TempDir()
	fdbaseDir := filepath.Join(homeDir, ".fdbase")
	if err := os.MkdirAll(fdbaseDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(fdbaseDir, 0o755); err != nil {
		t.Fatal(err)
	}

	env := mapEnv(map[string]string{
		"HOME":                    homeDir,
		"FDBASE_DISABLE_KEYCHAIN": "1",
	})

	// Concurrent writers must not race on a fixed credentials.json.tmp path.
	var wg sync.WaitGroup
	errs := make(chan error, 8)
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			payload := credentialsFilePayload{
				DefaultURL: "https://fdbase.example.com",
				Entries: map[string]storedCredentialEntry{
					"https://fdbase.example.com": {Token: "fdb_tok_" + string(rune('a'+idx))},
				},
			}
			if err := writeCredentialsFile(env, payload); err != nil {
				errs <- err
			}
		}(i)
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatalf("concurrent writeCredentialsFile failed: %v", err)
	}

	dirInfo, err := os.Stat(fdbaseDir)
	if err != nil {
		t.Fatal(err)
	}
	if dirInfo.Mode().Perm() != 0o700 {
		t.Fatalf("expected existing ~/.fdbase dir hardened to 0700, got %04o", dirInfo.Mode().Perm())
	}

	// Ensure no leftover .tmp files remain.
	entries, err := os.ReadDir(fdbaseDir)
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		if strings.Contains(e.Name(), ".tmp") {
			t.Fatalf("unexpected leftover temp file in ~/.fdbase: %s", e.Name())
		}
	}

	// Symlink at credentials.json must be rejected on both write and load.
	target := filepath.Join(t.TempDir(), "victim.json")
	if err := os.WriteFile(target, []byte(`{"default_url":"https://evil.example"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	credPath := filepath.Join(fdbaseDir, "credentials.json")
	_ = os.Remove(credPath)
	if err := os.Symlink(target, credPath); err != nil {
		t.Fatal(err)
	}
	if _, err := loadCredentialsFile(env); err == nil {
		t.Fatalf("expected loadCredentialsFile to reject symlink %s", credPath)
	}
	if err := writeCredentialsFile(env, credentialsFilePayload{DefaultURL: "https://safe.example"}); err == nil {
		t.Fatalf("expected writeCredentialsFile to reject symlink %s", credPath)
	}
}

func TestRunTokenFile_PermissionsSymlinkAndSizeCap(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("unix permission semantics")
	}
	dir := t.TempDir()

	// 0600 allowed
	tok600 := filepath.Join(dir, "tok600")
	if err := os.WriteFile(tok600, []byte("  fdb_run_600 \n"), 0o600); err != nil {
		t.Fatal(err)
	}
	tok, src, err := resolveToken(mapEnv(map[string]string{"FDBASE_RUN_TOKEN_FILE": tok600}))
	if err != nil || tok != "fdb_run_600" || src != "run_token_file" {
		t.Fatalf("expected 0600 token file allowed, got tok=%q src=%q err=%v", tok, src, err)
	}

	// 0640 allowed (dual-UID group read)
	tok640 := filepath.Join(dir, "tok640")
	if err := os.WriteFile(tok640, []byte("fdb_run_640\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(tok640, 0o640); err != nil {
		t.Fatal(err)
	}
	tok, _, err = resolveToken(mapEnv(map[string]string{"FDBASE_RUN_TOKEN_FILE": tok640}))
	if err != nil || tok != "fdb_run_640" {
		t.Fatalf("expected 0640 token file allowed, got tok=%q err=%v", tok, err)
	}

	// 0644 world-readable rejected
	tok644 := filepath.Join(dir, "tok644")
	if err := os.WriteFile(tok644, []byte("fdb_run_644\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(tok644, 0o644); err != nil {
		t.Fatal(err)
	}
	if _, _, err := resolveToken(mapEnv(map[string]string{"FDBASE_RUN_TOKEN_FILE": tok644})); err == nil {
		t.Fatalf("expected 0644 world-readable FDBASE_RUN_TOKEN_FILE to be rejected")
	}

	// 0660 group-writable rejected
	tok660 := filepath.Join(dir, "tok660")
	if err := os.WriteFile(tok660, []byte("fdb_run_660\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(tok660, 0o660); err != nil {
		t.Fatal(err)
	}
	if _, _, err := resolveToken(mapEnv(map[string]string{"FDBASE_RUN_TOKEN_FILE": tok660})); err == nil {
		t.Fatalf("expected 0660 group-writable FDBASE_RUN_TOKEN_FILE to be rejected")
	}

	// Symlink rejected even if target is 0600
	symPath := filepath.Join(dir, "tok.link")
	if err := os.Symlink(tok600, symPath); err != nil {
		t.Fatal(err)
	}
	if _, _, err := resolveToken(mapEnv(map[string]string{"FDBASE_RUN_TOKEN_FILE": symPath})); err == nil {
		t.Fatalf("expected symlink FDBASE_RUN_TOKEN_FILE to be rejected")
	}

	// Oversized file (> 16 KiB) rejected
	bigFile := filepath.Join(dir, "tok.big")
	if err := os.WriteFile(bigFile, bytes.Repeat([]byte("a"), 32*1024), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := resolveToken(mapEnv(map[string]string{"FDBASE_RUN_TOKEN_FILE": bigFile})); err == nil {
		t.Fatalf("expected oversized FDBASE_RUN_TOKEN_FILE (>16KiB) to be rejected")
	}
}

func TestCmdLogin_PreservesReverseProxyPathPrefix(t *testing.T) {
	var seenMePath, seenLogoutPath string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/proxy/fdbase/api/v1/auth/me":
			seenMePath = r.URL.Path
			_, _ = w.Write([]byte(`{"user":{"id":"u1","username":"alice"},"org":{"id":"o1","name":"Acme"}}`))
		case r.Method == http.MethodDelete && r.URL.Path == "/proxy/fdbase/api/v1/auth/tokens/current":
			seenLogoutPath = r.URL.Path
			w.WriteHeader(http.StatusNoContent)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	homeDir := t.TempDir()
	baseEnv := map[string]string{
		"HOME":                    homeDir,
		"FDBASE_DISABLE_KEYCHAIN": "1",
	}
	prefixedURL := srv.URL + "/proxy/fdbase"

	var stdout, stderr bytes.Buffer
	code := run(context.Background(), []string{"login", "--url", prefixedURL, "--token-stdin"}, cliEnv{
		getenv:     mapEnv(baseEnv),
		stdin:      strings.NewReader("fdb_proxy_pat\n"),
		stdout:     &stdout,
		stderr:     &stderr,
		httpClient: srv.Client(),
		tmpDir:     t.TempDir(),
	})
	if code != ExitOK {
		t.Fatalf("login with path prefix failed: code=%d stderr=%s stdout=%s", code, stderr.String(), stdout.String())
	}
	if seenMePath != "/proxy/fdbase/api/v1/auth/me" {
		t.Fatalf("expected /proxy/fdbase/api/v1/auth/me, got %q", seenMePath)
	}

	var loginResp map[string]any
	if err := json.Unmarshal(stdout.Bytes(), &loginResp); err != nil {
		t.Fatal(err)
	}
	if loginResp["gateway_url"] != prefixedURL {
		t.Fatalf("expected gateway_url=%q, got %v", prefixedURL, loginResp["gateway_url"])
	}

	// Subsequent whoami without --url must retain /proxy/fdbase prefix from credentials.json DefaultURL.
	seenMePath = ""
	stdout.Reset()
	stderr.Reset()
	code = run(context.Background(), []string{"whoami"}, cliEnv{
		getenv:     mapEnv(baseEnv),
		stdout:     &stdout,
		stderr:     &stderr,
		httpClient: srv.Client(),
		tmpDir:     t.TempDir(),
	})
	if code != ExitOK {
		t.Fatalf("whoami after prefixed login failed: code=%d stderr=%s stdout=%s", code, stderr.String(), stdout.String())
	}
	if seenMePath != "/proxy/fdbase/api/v1/auth/me" {
		t.Fatalf("expected whoami to keep path prefix, got %q", seenMePath)
	}

	// Logout without --url must also hit the prefixed path.
	stdout.Reset()
	stderr.Reset()
	code = run(context.Background(), []string{"logout"}, cliEnv{
		getenv:     mapEnv(baseEnv),
		stdout:     &stdout,
		stderr:     &stderr,
		httpClient: srv.Client(),
		tmpDir:     t.TempDir(),
	})
	if code != ExitOK || seenLogoutPath != "/proxy/fdbase/api/v1/auth/tokens/current" {
		t.Fatalf("logout failed: code=%d path=%q stderr=%s", code, seenLogoutPath, stderr.String())
	}
}

func TestMCPBridge_SlowToolDrainAndUpstreamDisconnect(t *testing.T) {
	t.Run("slow tool over 5s completes after stdin EOF without drop", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			body, _ := io.ReadAll(r.Body)
			if strings.Contains(string(body), `"initialize"`) {
				w.Header().Set(mcpSessionHeader, "slow-sess-1")
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-03-26"}}`))
				return
			}
			// Simulate a >5s slow MCP tool response over SSE stream so remoteConn.Write returns
			// immediately on 200 OK headers and the response MUST survive post-EOF pending drain (>5s).
			w.Header().Set("Content-Type", "text/event-stream")
			w.WriteHeader(http.StatusOK)
			if fl, ok := w.(http.Flusher); ok {
				fl.Flush()
			}
			time.Sleep(5150 * time.Millisecond)
			_, _ = w.Write([]byte("event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"content\":[{\"type\":\"text\",\"text\":\"slow-ok\"}]}}\n\n"))
			if fl, ok := w.(http.Flusher); ok {
				fl.Flush()
			}
		}))
		defer srv.Close()

		input := strings.Join([]string{
			`{"jsonrpc":"2.0","id":1,"method":"initialize"}`,
			`{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"slow_op"}}`,
			``,
		}, "\n")

		client := &http.Client{Timeout: 15 * time.Second}
		var stdout, stderr bytes.Buffer
		code := runMCPStdioBridge(context.Background(), strings.NewReader(input), &stdout, &stderr, client, srv.URL+"/api/v1/mcp", "")
		if code != ExitOK {
			t.Fatalf("expected ExitOK for 5.15s slow tool, got %d (stderr=%s stdout=%s)", code, stderr.String(), stdout.String())
		}
		if !strings.Contains(stdout.String(), `"slow-ok"`) {
			t.Fatalf("slow tool response was dropped! stdout=%q stderr=%q", stdout.String(), stderr.String())
		}
	})

	t.Run("drain timeout exits non-zero instead of silent ExitOK", func(t *testing.T) {
		origDrain := mcpDrainTimeoutOverride
		mcpDrainTimeoutOverride = 150 * time.Millisecond
		t.Cleanup(func() { mcpDrainTimeoutOverride = origDrain })

		unblock := make(chan struct{})
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "text/event-stream")
			w.WriteHeader(http.StatusOK)
			if fl, ok := w.(http.Flusher); ok {
				fl.Flush()
			}
			select {
			case <-unblock:
			case <-r.Context().Done():
			}
		}))
		defer srv.Close()
		defer close(unblock)

		client := &http.Client{Timeout: 10 * time.Second}
		var stdout, stderr bytes.Buffer
		code := runMCPStdioBridge(context.Background(), strings.NewReader(`{"jsonrpc":"2.0","id":9,"method":"tools/call"}`+"\n"), &stdout, &stderr, client, srv.URL+"/api/v1/mcp", "")
		if code != ExitServerError {
			t.Fatalf("expected ExitServerError when drain times out, got %d (stderr=%s)", code, stderr.String())
		}
		if !strings.Contains(stderr.String(), "timed out") {
			t.Fatalf("expected timeout error on stderr, got %q", stderr.String())
		}
	})

	t.Run("upstream SSE drop wakes blocked stdin reader and exits non-zero", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "text/event-stream")
			w.WriteHeader(http.StatusOK)
			// Emit priming event ID (SEP-1699) so the streamable client treats an abrupt
			// disconnect with MaxRetries=-1 as a fatal upstream connection failure.
			_, _ = w.Write([]byte("id: evt-1\n\n"))
			if fl, ok := w.(http.Flusher); ok {
				fl.Flush()
			}
			// Abruptly sever the underlying TCP connection mid-stream!
			if hj, ok := w.(http.Hijacker); ok {
				conn, _, err := hj.Hijack()
				if err == nil {
					_ = conn.Close()
				}
			}
		}))
		defer srv.Close()

		// Use io.Pipe so stdin stays open (never hits EOF) — bridge MUST wake up when upstream dies!
		pr, pw := io.Pipe()
		defer pw.Close()

		done := make(chan int, 1)
		var stdout, stderr bytes.Buffer
		go func() {
			done <- runMCPStdioBridge(context.Background(), pr, &stdout, &stderr, &http.Client{Timeout: 5 * time.Second}, srv.URL+"/api/v1/mcp", "")
		}()

		_, _ = pw.Write([]byte(`{"jsonrpc":"2.0","id":1,"method":"tools/list"}` + "\n"))

		select {
		case code := <-done:
			if code != ExitServerError {
				t.Fatalf("expected ExitServerError on upstream SSE disconnect, got %d (stderr=%s)", code, stderr.String())
			}
		case <-time.After(3 * time.Second):
			t.Fatalf("bridge hung waiting on stdin after upstream died! stderr=%s", stderr.String())
		}
	})

	t.Run("cmdMCP validates scheme and supports --gateway and interspersed flags", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-03-26"}}`))
		}))
		defer srv.Close()

		var stdout, stderr bytes.Buffer
		badEnv := cliEnv{
			getenv:     func(string) string { return "" },
			stdin:      strings.NewReader(""),
			stdout:     &stdout,
			stderr:     &stderr,
			httpClient: srv.Client(),
		}
		if code := run(context.Background(), []string{"mcp", "--endpoint", "file:///etc/passwd"}, badEnv); code != ExitBadArgs {
			t.Fatalf("expected ExitBadArgs for file:// endpoint, got %d (stderr=%s)", code, stderr.String())
		}

		stdout.Reset()
		stderr.Reset()
		goodEnv := cliEnv{
			getenv:     func(string) string { return "" },
			stdin:      strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"initialize"}` + "\n"),
			stdout:     &stdout,
			stderr:     &stderr,
			httpClient: srv.Client(),
		}
		if code := run(context.Background(), []string{"mcp", "--gateway", srv.URL, "--token", "tok1"}, goodEnv); code != ExitOK {
			t.Fatalf("expected ExitOK with --gateway flag, got %d (stderr=%s)", code, stderr.String())
		}
	})
}

func TestPerformRawRequest_Retry502_504_TransientEOF_AndHTTPDate(t *testing.T) {
	var attempts502, attempts504, attemptsEOF, post502 atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/health":
			if attempts502.Add(1) == 1 {
				w.WriteHeader(http.StatusBadGateway)
				_, _ = w.Write([]byte(`bad gateway`))
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case "/api/v1/spaces":
			if attempts504.Add(1) == 1 {
				w.Header().Set("Retry-After", time.Now().UTC().Add(5*time.Second).Format(http.TimeFormat))
				w.WriteHeader(http.StatusGatewayTimeout)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"items":[]}`))
		case "/api/v1/extensions":
			if attemptsEOF.Add(1) == 1 {
				if hj, ok := w.(http.Hijacker); ok {
					conn, _, err := hj.Hijack()
					if err == nil {
						_ = conn.Close()
						return
					}
				}
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"items":[]}`))
		case "/api/v1/approvals":
			post502.Add(1)
			w.WriteHeader(http.StatusBadGateway)
		}
	}))
	defer srv.Close()

	env, _, stderr := newMockCLIEnv(srv, nil, nil)
	if code := run(context.Background(), []string{"health"}, env); code != ExitOK {
		t.Fatalf("expected GET 502 retry to succeed, got %d stderr=%s", code, stderr.String())
	}
	if attempts502.Load() != 2 {
		t.Fatalf("expected 2 attempts for 502, got %d", attempts502.Load())
	}

	env, _, stderr = newMockCLIEnv(srv, nil, nil)
	if code := run(context.Background(), []string{"space", "list"}, env); code != ExitOK {
		t.Fatalf("expected GET 504 retry to succeed, got %d stderr=%s", code, stderr.String())
	}
	if attempts504.Load() != 2 {
		t.Fatalf("expected 2 attempts for 504, got %d", attempts504.Load())
	}

	env, _, stderr = newMockCLIEnv(srv, nil, nil)
	if code := run(context.Background(), []string{"ext", "list"}, env); code != ExitOK {
		t.Fatalf("expected GET transient EOF retry to succeed, got %d stderr=%s", code, stderr.String())
	}
	if attemptsEOF.Load() != 2 {
		t.Fatalf("expected 2 attempts for transient EOF, got %d", attemptsEOF.Load())
	}

	// Non-idempotent POST must NOT retry on 502
	env, _, _ = newMockCLIEnv(srv, nil, nil)
	if code := run(context.Background(), []string{"approve", "request", "--action", "a", "--summary", "s"}, env); code != ExitServerError {
		t.Fatalf("expected ExitServerError on POST 502, got %d", code)
	}
	if post502.Load() != 1 {
		t.Fatalf("POST must not retry on 502, got %d attempts", post502.Load())
	}
}

func TestStreamingUploadAndTimeoutFlag(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("slow") == "1" {
			time.Sleep(300 * time.Millisecond)
		}
		switch r.URL.Path {
		case "/api/v1/system/update/import":
			f, _, err := r.FormFile("bundle")
			if err != nil {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			n, _ := io.Copy(io.Discard, f)
			_ = f.Close()
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "bytes": n})
		case "/api/v1/spaces/demo/sqpkg/import":
			f, _, err := r.FormFile("file")
			if err != nil {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			n, _ := io.Copy(io.Discard, f)
			_ = f.Close()
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"imported": true, "slug": "demo", "bytes": n})
		case "/api/v1/spaces/demo/sqpkg/export":
			w.Header().Set("Content-Type", "application/zip")
			_, _ = w.Write([]byte("PK\x03\x04streamed-zip-content"))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	bundleFile := filepath.Join(t.TempDir(), "test.fdbpkg")
	if err := os.WriteFile(bundleFile, bytes.Repeat([]byte("X"), 64*1024), 0o600); err != nil {
		t.Fatal(err)
	}

	env, stdout, stderr := newMockCLIEnv(srv, nil, nil)
	if code := run(context.Background(), []string{"update", "import", "--timeout", "5s", bundleFile}, env); code != ExitOK {
		t.Fatalf("update import --timeout 5s failed: code=%d stderr=%s stdout=%s", code, stderr.String(), stdout.String())
	}
	if !strings.Contains(stdout.String(), "65536") {
		t.Fatalf("expected 65536 bytes streamed, got %s", stdout.String())
	}

	// sqpkg import with --timeout
	sqFile := filepath.Join(t.TempDir(), "demo.sqpkg.zip")
	if err := os.WriteFile(sqFile, bytes.Repeat([]byte("Z"), 32*1024), 0o600); err != nil {
		t.Fatal(err)
	}
	env, stdout, stderr = newMockCLIEnv(srv, nil, nil)
	if code := run(context.Background(), []string{"sqpkg", "import", "--space", "demo", "--file", sqFile, "--timeout", "5s"}, env); code != ExitOK {
		t.Fatalf("sqpkg import --timeout 5s failed: code=%d stderr=%s stdout=%s", code, stderr.String(), stdout.String())
	}

	// sqpkg export streaming to file with --timeout
	outZip := filepath.Join(t.TempDir(), "exported.sqpkg.zip")
	env, stdout, stderr = newMockCLIEnv(srv, nil, nil)
	if code := run(context.Background(), []string{"sqpkg", "export", "--space", "demo", "--out", outZip, "--timeout", "5s"}, env); code != ExitOK {
		t.Fatalf("sqpkg export --timeout 5s failed: code=%d stderr=%s stdout=%s", code, stderr.String(), stdout.String())
	}
	exported, err := os.ReadFile(outZip)
	if err != nil || string(exported) != "PK\x03\x04streamed-zip-content" {
		t.Fatalf("unexpected exported zip: %q err=%v", string(exported), err)
	}

	// Short --timeout must abort slow server cleanly
	slowSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(400 * time.Millisecond)
		w.WriteHeader(http.StatusOK)
	}))
	defer slowSrv.Close()
	env, _, _ = newMockCLIEnv(slowSrv, nil, nil)
	if code := run(context.Background(), []string{"update", "import", "--timeout", "50ms", bundleFile}, env); code != ExitServerError {
		t.Fatalf("expected ExitServerError when --timeout 50ms expires, got %d", code)
	}
	// Negative --timeout must return ExitBadArgs
	if code := run(context.Background(), []string{"health", "--timeout", "-1s"}, env); code != ExitBadArgs {
		t.Fatalf("expected ExitBadArgs for negative --timeout, got %d", code)
	}
	if code := run(context.Background(), []string{"mcp", "--timeout", "-1s"}, env); code != ExitBadArgs {
		t.Fatalf("expected ExitBadArgs for negative mcp --timeout, got %d", code)
	}

	// Positive --timeout on regular gateway command exercises withRequestTimeout
	env, stdout, stderr = newMockCLIEnv(srv, nil, nil)
	if code := run(context.Background(), []string{"sqpkg", "export", "--space", "missing", "--out", filepath.Join(t.TempDir(), "x.zip"), "--timeout", "2s"}, env); code != ExitNotFound {
		t.Fatalf("expected ExitNotFound for missing sqpkg export, got %d stderr=%s stdout=%s", code, stderr.String(), stdout.String())
	}

	// Directory passed to update import / sqpkg import must fail cleanly
	dirPath := t.TempDir()
	env, _, _ = newMockCLIEnv(srv, nil, nil)
	if code := run(context.Background(), []string{"update", "import", dirPath}, env); code != ExitServerError {
		t.Fatalf("expected ExitServerError when passing directory to update import, got %d", code)
	}
	env, _, _ = newMockCLIEnv(srv, nil, nil)
	if code := run(context.Background(), []string{"sqpkg", "import", "--space", "demo", "--file", dirPath}, env); code != ExitBadArgs {
		t.Fatalf("expected ExitBadArgs when passing directory to sqpkg import, got %d", code)
	}

	// Past HTTP-date Retry-After falls back to default delay
	pastDate := time.Now().UTC().Add(-10 * time.Second).Format(http.TimeFormat)
	if d := parseRetryDelay(pastDate); d != 15*time.Millisecond {
		t.Fatalf("expected defaultDelay 15ms for past HTTP-date, got %v", d)
	}
	// Regular positive --timeout on withRequestTimeout with nil httpClient
	nilEnv := withRequestTimeout(cliEnv{}, 2*time.Second)
	if nilEnv.httpClient == nil || nilEnv.httpClient.Timeout != 2*time.Second {
		t.Fatalf("withRequestTimeout(nil) unexpected client: %+v", nilEnv.httpClient)
	}
	// effectiveTransferClient lifts default 30s timeout to 10m
	lifted := effectiveTransferClient(cliEnv{httpClient: &http.Client{Timeout: defaultRequestTimeout}}, 0)
	if lifted.Timeout != defaultTransferTimeout {
		t.Fatalf("expected lifted timeout %v, got %v", defaultTransferTimeout, lifted.Timeout)
	}
}
