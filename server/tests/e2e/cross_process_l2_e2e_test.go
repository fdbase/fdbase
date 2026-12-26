package e2e_test

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

type e2eHarness struct {
	repoRoot           string
	serverDir          string
	binDir             string
	fdbasedBin         string
	fdbaseBin          string
	conformanceBin     string
	baseURL            string
	wsBaseURL          string
	tempDSN            string
	ownerCookie        *http.Cookie
	conformancePAT     string
	cliPAT             string
	approverPAT        string
	httpClient         *http.Client
	fdbasedStdout      *lockedBuffer
	fdbasedStderr      *lockedBuffer
}

type lockedBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *lockedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *lockedBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

func resolveRepoRoot(t *testing.T) string {
	t.Helper()
	dir, err := os.Getwd()
	if err != nil {
		t.Fatalf("getwd: %v", err)
	}
	for {
		if _, err := os.Stat(filepath.Join(dir, "VERSION")); err == nil {
			if _, err := os.Stat(filepath.Join(dir, "server", "go.mod")); err == nil {
				return dir
			}
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			t.Fatalf("could not locate FDBase repo root from %s", dir)
		}
		dir = parent
	}
}

func createIsolatedPG17DB(t *testing.T, prefix string) string {
	t.Helper()
	baseDSN := strings.TrimSpace(os.Getenv("FDBASE_DATABASE_URL"))
	if baseDSN == "" {
		baseDSN = strings.TrimSpace(os.Getenv("DATABASE_URL"))
	}
	if baseDSN == "" {
		t.Skip("FDBASE_DATABASE_URL / DATABASE_URL not set; skipping cross-process PG17 E2E suite")
	}

	var rnd [4]byte
	_, _ = rand.Read(rnd[:])
	dbName := fmt.Sprintf("%s_%s", prefix, hex.EncodeToString(rnd[:]))

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	adminPool, err := pgxpool.New(ctx, baseDSN)
	if err != nil {
		t.Fatalf("connect admin PG17: %v", err)
	}
	if _, err := adminPool.Exec(ctx, fmt.Sprintf(`CREATE DATABASE %s`, dbName)); err != nil {
		adminPool.Close()
		t.Fatalf("CREATE DATABASE %s: %v", dbName, err)
	}
	adminPool.Close()

	t.Cleanup(func() {
		cleanCtx, cleanCancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cleanCancel()
		ap, err := pgxpool.New(cleanCtx, baseDSN)
		if err != nil {
			return
		}
		defer ap.Close()
		_, _ = ap.Exec(cleanCtx, fmt.Sprintf(`DROP DATABASE IF EXISTS %s WITH (FORCE)`, dbName))
	})

	u, err := url.Parse(baseDSN)
	if err != nil {
		t.Fatalf("parse base DSN: %v", err)
	}
	u.Path = "/" + dbName
	return u.String()
}

func reserveFreeTCPPort(t *testing.T) int {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("reserve free port: %v", err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	_ = ln.Close()
	return port
}

func stopProcessCleanly(proc *exec.Cmd) {
	if proc == nil || proc.Process == nil {
		return
	}
	_ = proc.Process.Signal(syscall.SIGTERM)
	done := make(chan error, 1)
	go func() { done <- proc.Wait() }()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		_ = proc.Process.Kill()
		<-done
	}
}

func buildGoBinary(t *testing.T, ctx context.Context, workDir, pkg, outPath string, cgoDisabled bool) {
	t.Helper()
	cmd := exec.CommandContext(ctx, "go", "build", "-o", outPath, pkg)
	cmd.Dir = workDir
	cmd.Env = os.Environ()
	if cgoDisabled {
		cmd.Env = append(cmd.Env, "CGO_ENABLED=0")
	}
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("go build %s (dir=%s) failed: %v\n%s", pkg, workDir, err, string(out))
	}
}

func runBinary(
	ctx context.Context,
	bin string,
	args []string,
	env []string,
	stdin io.Reader,
) (exitCode int, stdout string, stderr string, err error) {
	cmd := exec.CommandContext(ctx, bin, args...)
	if len(env) > 0 {
		cmd.Env = env
	}
	if stdin != nil {
		cmd.Stdin = stdin
	}
	var outBuf, errBuf bytes.Buffer
	cmd.Stdout = &outBuf
	cmd.Stderr = &errBuf
	runErr := cmd.Run()
	if runErr != nil {
		var exitErr *exec.ExitError
		if errors.As(runErr, &exitErr) {
			return exitErr.ExitCode(), outBuf.String(), errBuf.String(), nil
		}
		return -1, outBuf.String(), errBuf.String(), runErr
	}
	return 0, outBuf.String(), errBuf.String(), nil
}

func bootMinimalE2EHarness(t *testing.T, ctx context.Context) *e2eHarness {
	t.Helper()
	tempDSN := createIsolatedPG17DB(t, "fdbase_l2e2e")
	repoRoot := resolveRepoRoot(t)
	serverDir := filepath.Join(repoRoot, "server")
	binDir := t.TempDir()

	fdbasedBin := filepath.Join(binDir, "fdbased")
	fdbaseBin := filepath.Join(binDir, "fdbase")
	conformanceBin := filepath.Join(binDir, "fdbase-conformance")

	buildGoBinary(t, ctx, serverDir, "./cmd/fdbased", fdbasedBin, false)
	buildGoBinary(t, ctx, serverDir, "./cmd/fdbase", fdbaseBin, true)
	buildGoBinary(t, ctx, serverDir, "./cmd/fdbase-conformance", conformanceBin, true)

	port := reserveFreeTCPPort(t)
	baseURL := fmt.Sprintf("http://127.0.0.1:%d", port)
	wsBaseURL := fmt.Sprintf("ws://127.0.0.1:%d", port)

	dataDir := t.TempDir()
	webDistDir := t.TempDir()
	stubIndexHTML := `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <!--FDBASE_BRAND-->
    <title>FDBase E2E</title>
    <script src="/theme-init.js"></script>
  </head>
  <body><div id="root"></div></body>
</html>
`
	if err := os.WriteFile(filepath.Join(webDistDir, "index.html"), []byte(stubIndexHTML), 0o644); err != nil {
		t.Fatalf("write stub index.html: %v", err)
	}
	if err := os.WriteFile(filepath.Join(webDistDir, "theme-init.js"), []byte("window.__FDBASE_THEME_INIT__=true;\n"), 0o644); err != nil {
		t.Fatalf("write stub theme-init.js: %v", err)
	}

	stdoutBuf := &lockedBuffer{}
	stderrBuf := &lockedBuffer{}
	proc := exec.CommandContext(ctx, fdbasedBin)
	proc.Env = append(os.Environ(),
		fmt.Sprintf("FDBASE_PORT=%d", port),
		fmt.Sprintf("PORT=%d", port),
		"FDBASE_PROFILE=minimal",
		"FDBASE_DATABASE_URL="+tempDSN,
		"FDBASE_DATABASE_DIRECT_URL="+tempDSN,
		"DATABASE_URL="+tempDSN,
		"FDBASE_DATA_DIR="+dataDir,
		"FDBASE_WEB_DIST_DIR="+webDistDir,
		"FDBASE_PUBLIC_URL="+baseURL,
		"FDBASE_OFFLINE_MODE=true",
		"FDBASE_UPDATE_CHECK_ENABLED=false",
	)
	proc.Stdout = stdoutBuf
	proc.Stderr = stderrBuf

	if err := proc.Start(); err != nil {
		t.Fatalf("start compiled fdbased: %v", err)
	}
	t.Cleanup(func() { stopProcessCleanly(proc) })

	httpClient := &http.Client{Timeout: 10 * time.Second}
	ready := false
	deadline := time.Now().Add(30 * time.Second)
	for time.Now().Before(deadline) {
		resp, reqErr := httpClient.Get(baseURL + "/api/v1/readyz")
		if reqErr == nil {
			_, _ = io.Copy(io.Discard, resp.Body)
			_ = resp.Body.Close()
			if resp.StatusCode == http.StatusOK {
				ready = true
				break
			}
		}
		time.Sleep(150 * time.Millisecond)
	}
	if !ready {
		t.Fatalf("compiled fdbased did not become ready in time.\nSTDOUT:\n%s\nSTDERR:\n%s", stdoutBuf.String(), stderrBuf.String())
	}

	// Bootstrap owner account via real loopback HTTP.
	bootBody := `{"org_name":"L2 Seal E2E Org","mode":"enterprise","base_currency":"USD","default_locale":"en","default_timezone":"UTC","username":"e2eowner","email":"e2eowner@test.local","display_name":"E2E Owner","password":"L2SealE2EPass#2026!"}`
	bootReq, err := http.NewRequestWithContext(ctx, http.MethodPost, baseURL+"/api/v1/setup/bootstrap", strings.NewReader(bootBody))
	if err != nil {
		t.Fatalf("new bootstrap req: %v", err)
	}
	bootReq.Header.Set("Content-Type", "application/json")
	bootReq.Header.Set("Origin", baseURL)
	bootResp, err := httpClient.Do(bootReq)
	if err != nil {
		t.Fatalf("POST /api/v1/setup/bootstrap: %v", err)
	}
	bootBytes, _ := io.ReadAll(bootResp.Body)
	bootCookies := bootResp.Cookies()
	_ = bootResp.Body.Close()
	if bootResp.StatusCode != http.StatusOK && bootResp.StatusCode != http.StatusCreated {
		t.Fatalf("bootstrap failed status=%d body=%s", bootResp.StatusCode, string(bootBytes))
	}

	var ownerCookie *http.Cookie
	for _, c := range bootCookies {
		if c.Name == "fdbase_session" {
			ownerCookie = c
			break
		}
	}
	if ownerCookie == nil {
		t.Fatalf("bootstrap did not set fdbase_session cookie")
	}

	mintPATWithCookie := func(cookie *http.Cookie, name string) string {
		req, rErr := http.NewRequestWithContext(ctx, http.MethodPost, baseURL+"/api/v1/auth/tokens",
			strings.NewReader(fmt.Sprintf(`{"name":%q,"scopes":["*"],"expires_in_days":1}`, name)))
		if rErr != nil {
			t.Fatalf("new token req: %v", rErr)
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Origin", baseURL)
		req.AddCookie(cookie)
		resp, dErr := httpClient.Do(req)
		if dErr != nil {
			t.Fatalf("mint PAT %s: %v", name, dErr)
		}
		raw, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusCreated {
			t.Fatalf("mint PAT %s status=%d body=%s", name, resp.StatusCode, string(raw))
		}
		var out struct {
			RawToken string `json:"raw_token"`
		}
		if uErr := json.Unmarshal(raw, &out); uErr != nil || out.RawToken == "" {
			t.Fatalf("decode minted PAT %s: %v (%s)", name, uErr, string(raw))
		}
		return out.RawToken
	}

	// Create an independent admin approver account + PAT to satisfy Separation-of-Duties on high-risk L3 HITL approvals.
	createApproverReq, err := http.NewRequestWithContext(ctx, http.MethodPost, baseURL+"/api/v1/users",
		strings.NewReader(`{"username":"e2eapprover","email":"e2eapprover@test.local","display_name":"E2E Approver","role":"admin","password":"L2SealE2EPass#2026!"}`))
	if err != nil {
		t.Fatalf("new create approver req: %v", err)
	}
	createApproverReq.Header.Set("Content-Type", "application/json")
	createApproverReq.Header.Set("Origin", baseURL)
	createApproverReq.AddCookie(ownerCookie)
	createApproverResp, err := httpClient.Do(createApproverReq)
	if err != nil {
		t.Fatalf("POST /api/v1/users (e2eapprover): %v", err)
	}
	createApproverBytes, _ := io.ReadAll(createApproverResp.Body)
	_ = createApproverResp.Body.Close()
	if createApproverResp.StatusCode != http.StatusCreated {
		t.Fatalf("create e2eapprover status=%d body=%s", createApproverResp.StatusCode, string(createApproverBytes))
	}

	loginApproverReq, err := http.NewRequestWithContext(ctx, http.MethodPost, baseURL+"/api/v1/auth/login",
		strings.NewReader(`{"username":"e2eapprover","password":"L2SealE2EPass#2026!"}`))
	if err != nil {
		t.Fatalf("new login approver req: %v", err)
	}
	loginApproverReq.Header.Set("Content-Type", "application/json")
	loginApproverReq.Header.Set("Origin", baseURL)
	loginApproverResp, err := httpClient.Do(loginApproverReq)
	if err != nil {
		t.Fatalf("POST /api/v1/auth/login (e2eapprover): %v", err)
	}
	_, _ = io.Copy(io.Discard, loginApproverResp.Body)
	approverCookies := loginApproverResp.Cookies()
	_ = loginApproverResp.Body.Close()
	var approverCookie *http.Cookie
	for _, c := range approverCookies {
		if c.Name == "fdbase_session" {
			approverCookie = c
			break
		}
	}
	if approverCookie == nil {
		t.Fatalf("e2eapprover login did not set fdbase_session cookie")
	}

	return &e2eHarness{
		repoRoot:       repoRoot,
		serverDir:      serverDir,
		binDir:         binDir,
		fdbasedBin:     fdbasedBin,
		fdbaseBin:      fdbaseBin,
		conformanceBin: conformanceBin,
		baseURL:        baseURL,
		wsBaseURL:      wsBaseURL,
		tempDSN:        tempDSN,
		ownerCookie:    ownerCookie,
		cliPAT:         mintPATWithCookie(ownerCookie, "e2e-cli-pat"),
		approverPAT:    mintPATWithCookie(approverCookie, "e2e-approver-pat"),
		conformancePAT: mintPATWithCookie(ownerCookie, "e2e-conformance-pat"),
		httpClient:     httpClient,
		fdbasedStdout:  stdoutBuf,
		fdbasedStderr:  stderrBuf,
	}
}

// TestCrossProcess_Layer2Seal_FullStackE2E compiles and executes real static binaries
// (`fdbased`, `fdbase`, `fdbase-conformance`, plus Wire v2 plugins & Compute Node hooks)
// against an isolated live PostgreSQL 17 database over real loopback TCP/HTTP/WS.
func TestCrossProcess_Layer2Seal_FullStackE2E(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()

	h := bootMinimalE2EHarness(t, ctx)

	t.Run("CLI_Auth_Spaces_ApprovalsHITL_MCP_Security_Logout", func(t *testing.T) {
		homeDir := t.TempDir()
		cliEnv := []string{
			"PATH=" + os.Getenv("PATH"),
			"HOME=" + homeDir,
			"TMPDIR=" + t.TempDir(),
			"FDBASE_DISABLE_KEYCHAIN=1",
		}

		// 1. version
		code, stdout, stderr, err := runBinary(ctx, h.fdbaseBin, []string{"version"}, cliEnv, nil)
		if err != nil || code != 0 || !strings.Contains(stdout, `"name": "fdbase"`) {
			t.Fatalf("fdbase version: code=%d err=%v stdout=%s stderr=%s", code, err, stdout, stderr)
		}

		// 2. login via --token-stdin -> stores 0600 credentials.json in 0700 ~/.fdbase
		code, stdout, stderr, err = runBinary(ctx, h.fdbaseBin,
			[]string{"login", "--url", h.baseURL, "--token-stdin"},
			cliEnv, strings.NewReader(h.cliPAT+"\n"))
		if err != nil || code != 0 {
			t.Fatalf("fdbase login failed: code=%d err=%v stdout=%s stderr=%s", code, err, stdout, stderr)
		}
		if runtime.GOOS != "windows" {
			dirInfo, sErr := os.Stat(filepath.Join(homeDir, ".fdbase"))
			if sErr != nil || dirInfo.Mode().Perm() != 0o700 {
				t.Fatalf("expected ~/.fdbase mode 0700, got info=%v err=%v", dirInfo, sErr)
			}
			credInfo, cErr := os.Stat(filepath.Join(homeDir, ".fdbase", "credentials.json"))
			if cErr != nil || credInfo.Mode().Perm() != 0o600 {
				t.Fatalf("expected credentials.json mode 0600, got info=%v err=%v", credInfo, cErr)
			}
		}

		// 3. whoami (no --url/--token flags; resolves from credentials.json)
		code, stdout, stderr, err = runBinary(ctx, h.fdbaseBin, []string{"whoami"}, cliEnv, nil)
		if err != nil || code != 0 {
			t.Fatalf("fdbase whoami failed: code=%d err=%v stdout=%s stderr=%s", code, err, stdout, stderr)
		}
		var whoami map[string]any
		if uErr := json.Unmarshal([]byte(stdout), &whoami); uErr != nil {
			t.Fatalf("unmarshal whoami: %v (%s)", uErr, stdout)
		}
		if whoami["token_source"] != "credentials_file" {
			t.Fatalf("expected token_source=credentials_file, got %v", whoami["token_source"])
		}

		// 4. health + doctor
		code, stdout, stderr, err = runBinary(ctx, h.fdbaseBin, []string{"health"}, cliEnv, nil)
		if err != nil || code != 0 || !strings.Contains(stdout, `"ok"`) {
			t.Fatalf("fdbase health failed: code=%d err=%v stdout=%s stderr=%s", code, err, stdout, stderr)
		}
		code, stdout, stderr, err = runBinary(ctx, h.fdbaseBin, []string{"doctor"}, cliEnv, nil)
		if err != nil || code != 0 || !strings.Contains(stdout, `"gateway_health"`) {
			t.Fatalf("fdbase doctor failed: code=%d err=%v stdout=%s stderr=%s", code, err, stdout, stderr)
		}

		// 5. space list
		code, stdout, stderr, err = runBinary(ctx, h.fdbaseBin, []string{"space", "list"}, cliEnv, nil)
		if err != nil || code != 0 || !strings.Contains(stdout, `"org-all"`) {
			t.Fatalf("fdbase space list failed: code=%d err=%v stdout=%s stderr=%s", code, err, stdout, stderr)
		}

		// 6. HITL L3 approval request MUST return deterministic exit code 10 (HTTP 202 Accepted)
		code, stdout, stderr, err = runBinary(ctx, h.fdbaseBin, []string{
			"approve", "request",
			"--space", "org-all",
			"--kind", "tool_l3",
			"--action", "e2e_send_quote",
			"--summary", "Cross-process E2E L3 HITL gate verification",
		}, cliEnv, nil)
		if err != nil || code != 10 {
			t.Fatalf("fdbase approve request expected exit code 10 (ExitApprovalPending), got code=%d err=%v stdout=%s stderr=%s", code, err, stdout, stderr)
		}
		var apvResp struct {
			ApprovalID string `json:"approval_id"`
			Status     string `json:"status"`
		}
		if uErr := json.Unmarshal([]byte(stdout), &apvResp); uErr != nil || apvResp.ApprovalID == "" || apvResp.Status != "pending" {
			t.Fatalf("unexpected approve request payload: %v (%s)", uErr, stdout)
		}

		// 7. approve status + approve decide (using independent admin approver PAT to satisfy SoD)
		code, stdout, stderr, err = runBinary(ctx, h.fdbaseBin, []string{"approve", "status", apvResp.ApprovalID}, cliEnv, nil)
		if err != nil || code != 0 || !strings.Contains(stdout, `"pending"`) {
			t.Fatalf("fdbase approve status failed: code=%d err=%v stdout=%s stderr=%s", code, err, stdout, stderr)
		}
		code, stdout, stderr, err = runBinary(ctx, h.fdbaseBin, []string{
			"approve", "decide", "--token", h.approverPAT, "--decision", "approved", "--note", "Approved by E2E", apvResp.ApprovalID,
		}, cliEnv, nil)
		if err != nil || code != 0 || !strings.Contains(stdout, `"approved"`) {
			t.Fatalf("fdbase approve decide failed: code=%d err=%v stdout=%s stderr=%s", code, err, stdout, stderr)
		}

		// 8. MCP stdio <-> live /api/v1/mcp Streamable HTTP bridge over real compiled binary
		mcpStdin := strings.Join([]string{
			`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"fdbase-e2e","version":"0.1.0"}}}`,
			`{"jsonrpc":"2.0","method":"notifications/initialized"}`,
			`{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}`,
			``,
		}, "\n")
		code, stdout, stderr, err = runBinary(ctx, h.fdbaseBin, []string{"mcp"}, cliEnv, strings.NewReader(mcpStdin))
		if err != nil || code != 0 {
			t.Fatalf("fdbase mcp bridge failed: code=%d err=%v stdout=%s stderr=%s", code, err, stdout, stderr)
		}
		mcpLines := strings.Split(strings.TrimSpace(stdout), "\n")
		if len(mcpLines) < 2 || !strings.Contains(mcpLines[0], `"protocolVersion"`) || !strings.Contains(mcpLines[1], `"tools"`) {
			t.Fatalf("unexpected MCP bridge NDJSON output (%d lines): %q (stderr=%s)", len(mcpLines), stdout, stderr)
		}

		// 9. FDBASE_RUN_TOKEN_FILE security enforcement on real binary (0644 rejected, 0600 accepted)
		if runtime.GOOS != "windows" {
			tokDir := t.TempDir()
			badTok := filepath.Join(tokDir, "bad.token")
			if wErr := os.WriteFile(badTok, []byte(h.cliPAT+"\n"), 0o644); wErr != nil {
				t.Fatal(wErr)
			}
			_ = os.Chmod(badTok, 0o644)
			badEnv := append(append([]string(nil), cliEnv...), "FDBASE_RUN_TOKEN_FILE="+badTok)
			code, _, stderr, err = runBinary(ctx, h.fdbaseBin, []string{"health"}, badEnv, nil)
			if err != nil || code != 3 {
				t.Fatalf("expected exit 3 (ExitForbidden) for 0644 FDBASE_RUN_TOKEN_FILE, got code=%d err=%v stderr=%s", code, err, stderr)
			}

			goodTok := filepath.Join(tokDir, "good.token")
			if wErr := os.WriteFile(goodTok, []byte(h.cliPAT+"\n"), 0o600); wErr != nil {
				t.Fatal(wErr)
			}
			goodEnv := append(append([]string(nil), cliEnv...), "FDBASE_RUN_TOKEN_FILE="+goodTok)
			code, _, stderr, err = runBinary(ctx, h.fdbaseBin, []string{"health"}, goodEnv, nil)
			if err != nil || code != 0 {
				t.Fatalf("expected exit 0 for 0600 FDBASE_RUN_TOKEN_FILE, got code=%d err=%v stderr=%s", code, err, stderr)
			}
		}

		// 10. logout revokes remote PAT and clears local credentials
		code, stdout, stderr, err = runBinary(ctx, h.fdbaseBin, []string{"logout"}, cliEnv, nil)
		if err != nil || code != 0 || !strings.Contains(stdout, `"revoked_remote": true`) {
			t.Fatalf("fdbase logout failed: code=%d err=%v stdout=%s stderr=%s", code, err, stdout, stderr)
		}
		// Revoked PAT must now fail whoami with ExitForbidden (3)
		code, _, _, err = runBinary(ctx, h.fdbaseBin, []string{"whoami", "--url", h.baseURL, "--token", h.cliPAT}, cliEnv, nil)
		if err != nil || code != 3 {
			t.Fatalf("revoked PAT should return ExitForbidden(3), got code=%d err=%v", code, err)
		}
	})

	t.Run("Conformance_CorePass_FlagshipFail_OpenAPI_FitoutGold", func(t *testing.T) {
		type confReport struct {
			Passed        bool   `json:"passed"`
			Standard      string `json:"standard"`
			Certification string `json:"certification"`
		}

		// 1. host --profile core MUST PASS on minimal fdbased
		code, stdout, stderr, err := runBinary(ctx, h.conformanceBin, []string{
			"host", "--url", h.baseURL, "--token", h.conformancePAT, "--profile", "core", "--json",
		}, os.Environ(), nil)
		if err != nil || code != 0 {
			t.Fatalf("fdbase-conformance host --profile core failed: code=%d err=%v stdout=%s stderr=%s", code, err, stdout, stderr)
		}
		var coreRep confReport
		if uErr := json.Unmarshal([]byte(stdout), &coreRep); uErr != nil || !coreRep.Passed {
			t.Fatalf("expected core host conformance pass, got %+v err=%v", coreRep, uErr)
		}

		// 2. host --profile flagship MUST FAIL on minimal fdbased (L3 routes intentionally unmounted)
		code, stdout, stderr, err = runBinary(ctx, h.conformanceBin, []string{
			"host", "--url", h.baseURL, "--token", h.conformancePAT, "--profile", "flagship", "--json",
		}, os.Environ(), nil)
		if err != nil || code == 0 {
			t.Fatalf("expected flagship conformance to FAIL on minimal profile, got code=%d err=%v stdout=%s stderr=%s", code, err, stdout, stderr)
		}
		var flagRep confReport
		if uErr := json.Unmarshal([]byte(stdout), &flagRep); uErr != nil || flagRep.Passed {
			t.Fatalf("expected flagship passed=false on minimal profile, got %+v err=%v", flagRep, uErr)
		}

		// 3. openapi docs/openapi.json MUST PASS
		openAPIPath := filepath.Join(h.repoRoot, "docs", "openapi.json")
		code, stdout, stderr, err = runBinary(ctx, h.conformanceBin, []string{
			"openapi", openAPIPath, "--json",
		}, os.Environ(), nil)
		if err != nil || code != 0 {
			t.Fatalf("fdbase-conformance openapi failed: code=%d err=%v stdout=%s stderr=%s", code, err, stdout, stderr)
		}
		var oapiRep confReport
		if uErr := json.Unmarshal([]byte(stdout), &oapiRep); uErr != nil || !oapiRep.Passed {
			t.Fatalf("expected openapi conformance pass, got %+v err=%v", oapiRep, uErr)
		}

		// 4. fitout plugins/packs/fitout-starter-acme MUST PASS with Gold certification
		acmePack := filepath.Join(h.repoRoot, "plugins", "packs", "fitout-starter-acme")
		code, stdout, stderr, err = runBinary(ctx, h.conformanceBin, []string{
			"fitout", acmePack, "--json",
		}, os.Environ(), nil)
		if err != nil || code != 0 {
			t.Fatalf("fdbase-conformance fitout fitout-starter-acme failed: code=%d err=%v stdout=%s stderr=%s", code, err, stdout, stderr)
		}
		var fitRep confReport
		if uErr := json.Unmarshal([]byte(stdout), &fitRep); uErr != nil || !fitRep.Passed || fitRep.Certification != "Gold" {
			t.Fatalf("expected Gold fitout pass for fitout-starter-acme, got %+v err=%v", fitRep, uErr)
		}
	})

	t.Run("WireV2_ExtReference_And_ChannelPlugin_CrossProcess", func(t *testing.T) {
		pluginsDir := filepath.Join(h.repoRoot, "plugins")
		if _, err := os.Stat(filepath.Join(pluginsDir, "go.mod")); err != nil {
			t.Skip("plugins/go.mod not found")
		}

		// Build real out-of-process ext-reference binary and connect via Reverse WS to live fdbased.
		extRefBin := filepath.Join(h.binDir, "ext-reference")
		buildGoBinary(t, ctx, pluginsDir, "./ext-reference", extRefBin, true)

		var extOut, extErr lockedBuffer
		extProc := exec.CommandContext(ctx, extRefBin,
			"--transport", "reverse_ws",
			"--endpoint", h.wsBaseURL+"/api/v1/ext/wire/ws",
			"--token", h.conformancePAT,
			"--slug", "ext-reference",
			"--heartbeat", "2s",
		)
		extProc.Stdout = &extOut
		extProc.Stderr = &extErr
		if err := extProc.Start(); err != nil {
			t.Fatalf("start ext-reference: %v", err)
		}
		t.Cleanup(func() { stopProcessCleanly(extProc) })

		// Poll `fdbase ext list` (real compiled CLI -> real fdbased -> Cordis WireHub) until ext-reference appears!
		cliEnv := []string{
			"PATH=" + os.Getenv("PATH"),
			"HOME=" + t.TempDir(),
			"TMPDIR=" + t.TempDir(),
			"FDBASE_DISABLE_KEYCHAIN=1",
		}
		registered := false
		deadline := time.Now().Add(15 * time.Second)
		for time.Now().Before(deadline) {
			code, stdout, _, _ := runBinary(ctx, h.fdbaseBin, []string{
				"ext", "list", "--url", h.baseURL, "--token", h.conformancePAT,
			}, cliEnv, nil)
			if code == 0 && strings.Contains(stdout, `"ext-reference"`) {
				registered = true
				break
			}
			time.Sleep(200 * time.Millisecond)
		}
		if !registered {
			t.Fatalf("ext-reference did not register on live fdbased via Reverse WS.\nEXT STDOUT:\n%s\nEXT STDERR:\n%s", extOut.String(), extErr.String())
		}

		// Note: official 7-channel fdbase-channel-plugin now lives in github.com/fdbase/plugins (ADR-0005).
		// ext-reference exercises full cross-process Wire v2 Reverse WS + Streamable HTTP registration & unmount.

		// Cleanly stop the Reverse WS ext-reference process (verifying Cordis LIFO unmount releases
		// its tool "ext_ref_echo"), then connect ext-reference over Wire v2 Streamable HTTP (/api/v1/ext/wire/stream).
		stopProcessCleanly(extProc)
		unmounted := false
		unmountDeadline := time.Now().Add(10 * time.Second)
		for time.Now().Before(unmountDeadline) {
			code, stdout, _, _ := runBinary(ctx, h.fdbaseBin, []string{
				"ext", "list", "--url", h.baseURL, "--token", h.conformancePAT,
			}, cliEnv, nil)
			if code == 0 && !strings.Contains(stdout, `"ext-reference"`) {
				unmounted = true
				break
			}
			time.Sleep(150 * time.Millisecond)
		}
		if !unmounted {
			t.Fatalf("ext-reference did not unmount cleanly after SIGTERM")
		}

		var streamOut, streamErr lockedBuffer
		streamProc := exec.CommandContext(ctx, extRefBin,
			"--transport", "streamable_http",
			"--endpoint", h.baseURL+"/api/v1/ext/wire/stream",
			"--token", h.conformancePAT,
			"--slug", "ext-ref-stream",
			"--heartbeat", "2s",
		)
		streamProc.Stdout = &streamOut
		streamProc.Stderr = &streamErr
		if err := streamProc.Start(); err != nil {
			t.Fatalf("start ext-reference (streamable_http): %v", err)
		}
		t.Cleanup(func() { stopProcessCleanly(streamProc) })

		streamRegistered := false
		streamDeadline := time.Now().Add(15 * time.Second)
		for time.Now().Before(streamDeadline) {
			code, stdout, _, _ := runBinary(ctx, h.fdbaseBin, []string{
				"ext", "list", "--url", h.baseURL, "--token", h.conformancePAT,
			}, cliEnv, nil)
			if code == 0 && strings.Contains(stdout, `"ext-ref-stream"`) {
				streamRegistered = true
				break
			}
			time.Sleep(200 * time.Millisecond)
		}
		if !streamRegistered {
			t.Fatalf("ext-reference (streamable_http) did not register on live fdbased via /api/v1/ext/wire/stream.\nSTDOUT:\n%s\nSTDERR:\n%s", streamOut.String(), streamErr.String())
		}
	})

	t.Run("ComputeNode_Enroll_CLIList_And_OptionalRustBridge", func(t *testing.T) {
		cliEnv := []string{
			"PATH=" + os.Getenv("PATH"),
			"HOME=" + t.TempDir(),
			"TMPDIR=" + t.TempDir(),
			"FDBASE_DISABLE_KEYCHAIN=1",
		}

		// 1. Enroll a compute node via real HTTP API and inspect via compiled `fdbase node list`.
		enrollReq, _ := http.NewRequestWithContext(ctx, http.MethodPost, h.baseURL+"/api/v1/compute-nodes/enroll",
			strings.NewReader(`{"slug":"e2e-edge-node","name":"E2E Edge Node","scope":"personal"}`))
		enrollReq.Header.Set("Content-Type", "application/json")
		enrollReq.Header.Set("Authorization", "Bearer "+h.conformancePAT)
		resp, err := h.httpClient.Do(enrollReq)
		if err != nil {
			t.Fatalf("POST /api/v1/compute-nodes/enroll: %v", err)
		}
		raw, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusCreated {
			t.Fatalf("compute-node enroll status=%d body=%s", resp.StatusCode, string(raw))
		}
		var enrolled struct {
			NodeToken string `json:"node_token"`
			WSPath    string `json:"ws_path"`
		}
		if uErr := json.Unmarshal(raw, &enrolled); uErr != nil || enrolled.NodeToken == "" {
			t.Fatalf("decode compute-node enroll: %v (%s)", uErr, string(raw))
		}

		code, stdout, stderr, err := runBinary(ctx, h.fdbaseBin, []string{
			"node", "list", "--url", h.baseURL, "--token", h.conformancePAT,
		}, cliEnv, nil)
		if err != nil || code != 0 || !strings.Contains(stdout, `"e2e-edge-node"`) {
			t.Fatalf("fdbase node list failed: code=%d err=%v stdout=%s stderr=%s", code, err, stdout, stderr)
		}

		// 2. Optional compiled Rust `fdbase-node` Go<->Rust cross-process bridge hook (#36).
		// Runs automatically when FDBASE_NODE_BIN is provided, a prebuilt binary exists in edge/target,
		// or FDBASE_E2E_RUST=1 requests an on-demand cargo build.
		rustBin := findOrBuildRustNodeBinary(t, ctx, h.repoRoot)
		if rustBin == "" {
			t.Log("Rust fdbase-node binary not prebuilt (set FDBASE_E2E_RUST=1 or FDBASE_NODE_BIN to run live Go<->Rust WS bridge subtest)")
		} else {
			edgeDir := t.TempDir()
			pairEnv := append(os.Environ(),
				"FDBASE_NODE_TOKEN="+enrolled.NodeToken,
				"FDBASE_EDGE_DIR="+edgeDir,
			)
			pCode, pOut, pErr, runErr := runBinary(ctx, rustBin, []string{
				"--data-dir", edgeDir, "--file-keystore",
				"pair", "--server", h.baseURL, "--slug", "e2e-edge-node",
			}, pairEnv, nil)
			if runErr != nil || pCode != 0 {
				t.Fatalf("fdbase-node pair failed: code=%d err=%v stdout=%s stderr=%s", pCode, runErr, pOut, pErr)
			}

			var nodeOut, nodeErr lockedBuffer
			nodeProc := exec.CommandContext(ctx, rustBin,
				"--data-dir", edgeDir, "--file-keystore",
				"run", "--server", h.baseURL, "--slug", "e2e-edge-node",
			)
			nodeProc.Stdout = &nodeOut
			nodeProc.Stderr = &nodeErr
			if err := nodeProc.Start(); err != nil {
				t.Fatalf("start fdbase-node run: %v", err)
			}
			t.Cleanup(func() { stopProcessCleanly(nodeProc) })

			online := false
			nodeDeadline := time.Now().Add(15 * time.Second)
			for time.Now().Before(nodeDeadline) {
				code, stdout, _, _ := runBinary(ctx, h.fdbaseBin, []string{
					"node", "list", "--url", h.baseURL, "--token", h.conformancePAT,
				}, cliEnv, nil)
				if code == 0 && strings.Contains(stdout, `"e2e-edge-node"`) && strings.Contains(stdout, `"online"`) {
					online = true
					break
				}
				time.Sleep(250 * time.Millisecond)
			}
			if !online {
				t.Fatalf("Rust fdbase-node did not come online.\nSTDOUT:\n%s\nSTDERR:\n%s", nodeOut.String(), nodeErr.String())
			}
		}

		// 3. Offboard / delete compute node (4401 kill switch on active WS).
		delReq, _ := http.NewRequestWithContext(ctx, http.MethodDelete, h.baseURL+"/api/v1/compute-nodes/e2e-edge-node", nil)
		delReq.Header.Set("Origin", h.baseURL)
		delReq.AddCookie(h.ownerCookie)
		delResp, err := h.httpClient.Do(delReq)
		if err != nil {
			t.Fatalf("DELETE /api/v1/compute-nodes/e2e-edge-node: %v", err)
		}
		_, _ = io.Copy(io.Discard, delResp.Body)
		_ = delResp.Body.Close()
		if delResp.StatusCode != http.StatusOK && delResp.StatusCode != http.StatusNoContent {
			t.Fatalf("delete compute node unexpected status=%d", delResp.StatusCode)
		}
	})
}

func findOrBuildRustNodeBinary(t *testing.T, ctx context.Context, repoRoot string) string {
	t.Helper()
	if explicit := strings.TrimSpace(os.Getenv("FDBASE_NODE_BIN")); explicit != "" {
		if _, err := os.Stat(explicit); err == nil {
			return explicit
		}
	}
	edgeRoot := filepath.Join(repoRoot, "edge")
	for _, rel := range []string{
		filepath.Join("target", "release", "fdbase-node"),
		filepath.Join("target", "debug", "fdbase-node"),
	} {
		cand := filepath.Join(edgeRoot, rel)
		if _, err := os.Stat(cand); err == nil {
			return cand
		}
	}
	if strings.TrimSpace(os.Getenv("FDBASE_E2E_RUST")) == "1" {
		if _, err := exec.LookPath("cargo"); err == nil {
			cmd := exec.CommandContext(ctx, "cargo", "build", "-p", "fdbase-node")
			cmd.Dir = edgeRoot
			if out, err := cmd.CombinedOutput(); err != nil {
				t.Fatalf("cargo build -p fdbase-node failed: %v\n%s", err, string(out))
			}
			cand := filepath.Join(edgeRoot, "target", "debug", "fdbase-node")
			if _, err := os.Stat(cand); err == nil {
				return cand
			}
		}
	}
	return ""
}
