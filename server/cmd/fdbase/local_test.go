package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestEmbeddedPersonalComposeParity(t *testing.T) {
	diskPath := filepath.Join("..", "..", "..", "deploy", "compose", "docker-compose.personal.yml")
	diskBytes, err := os.ReadFile(diskPath)
	if err != nil {
		t.Fatalf("read %s: %v", diskPath, err)
	}
	if string(diskBytes) != personalComposeYAML {
		t.Fatalf("embedded personalComposeYAML in server/cmd/fdbase/local.go drifted from %s", diskPath)
	}
	for _, want := range []string{
		"postgres:17",
		"FDBASE_STORAGE_BACKEND: ${FDBASE_STORAGE_BACKEND:-local}",
		"/api/v1/readyz",
		"no-new-privileges:true",
		"cap_drop:",
		"10002:10002",
		"POSTGRES_PASSWORD:?",
		"internal: true",
		"fdbase-plugin-supervisor:",
		"/run/fdbase-agent/agent-supervisor.sock",
		"/run/fdbase-plugin/plugin-supervisor.sock",
		"FDBASE_SIDECAR_BOOTSTRAP_SECRET",
		"FDBASE_SEED_PLUGINS_DIR",
		"workspace-calendar:",
		"workspace-meetings:",
		"workspace-projects:",
		"workspace-hub-chat:",
	} {
		if !strings.Contains(personalComposeYAML, want) {
			t.Errorf("personalComposeYAML missing required security/config token %q", want)
		}
	}
	if strings.Contains(personalComposeYAML, "change_me") {
		t.Errorf("personalComposeYAML must not contain hardcoded weak change_me secrets")
	}
	if strings.Contains(personalComposeYAML, "--plugin-supervisor") {
		t.Errorf("personalComposeYAML must not reference non-existent --plugin-supervisor flag")
	}
}

func TestEnsureLocalStackFilesPermissionsRandomAndIdempotent(t *testing.T) {
	dir1 := filepath.Join(t.TempDir(), "local1")
	res1, err := ensureLocalStackFiles(dir1, localEnvConfig{BindIP: "127.0.0.1", Port: 8080}, false)
	if err != nil {
		t.Fatalf("ensureLocalStackFiles(dir1): %v", err)
	}
	if !res1.EnvCreated || !res1.ComposeCreated {
		t.Fatalf("expected EnvCreated=true ComposeCreated=true, got %+v", res1)
	}

	if runtime.GOOS != "windows" {
		dirInfo, err := os.Stat(dir1)
		if err != nil {
			t.Fatal(err)
		}
		if got := dirInfo.Mode().Perm(); got != 0o700 {
			t.Errorf("expected local dir mode 0700, got %04o", got)
		}
		envInfo, err := os.Stat(res1.EnvPath)
		if err != nil {
			t.Fatal(err)
		}
		if got := envInfo.Mode().Perm(); got != 0o600 {
			t.Errorf("expected .env mode 0600, got %04o", got)
		}
	}

	envRaw1, err := os.ReadFile(res1.EnvPath)
	if err != nil {
		t.Fatal(err)
	}
	envStr1 := string(envRaw1)
	pgPass1 := extractEnvValue(envStr1, "POSTGRES_PASSWORD")
	master1 := extractEnvValue(envStr1, "FDBASE_MASTER_KEY")
	bootSec1 := extractEnvValue(envStr1, "FDBASE_SIDECAR_BOOTSTRAP_SECRET")
	if len(pgPass1) != 64 || len(master1) != 64 || len(bootSec1) != 64 {
		t.Fatalf("expected 64-hex random secrets, got pg=%d master=%d bootstrap=%d", len(pgPass1), len(master1), len(bootSec1))
	}
	if pgPass1 == master1 || pgPass1 == bootSec1 || master1 == bootSec1 {
		t.Fatalf("POSTGRES_PASSWORD, FDBASE_MASTER_KEY, and FDBASE_SIDECAR_BOOTSTRAP_SECRET must be distinct random secrets")
	}
	if !strings.Contains(envStr1, "FDBASE_STORAGE_BACKEND=local") {
		t.Errorf("expected FDBASE_STORAGE_BACKEND=local in generated .env")
	}
	if st, statErr := os.Stat(res1.SeedPluginsDir); statErr != nil || !st.IsDir() {
		t.Fatalf("expected seed-plugins directory created at %s, err=%v", res1.SeedPluginsDir, statErr)
	}

	// Second call on same dir MUST be idempotent and NEVER overwrite existing .env secrets.
	res1Again, err := ensureLocalStackFiles(dir1, localEnvConfig{BindIP: "0.0.0.0", Port: 9999}, false)
	if err != nil {
		t.Fatalf("second ensureLocalStackFiles: %v", err)
	}
	if res1Again.EnvCreated || res1Again.ComposeCreated {
		t.Fatalf("expected idempotent second call (EnvCreated=false ComposeCreated=false), got %+v", res1Again)
	}
	envRaw1Again, err := os.ReadFile(res1.EnvPath)
	if err != nil {
		t.Fatal(err)
	}
	if string(envRaw1Again) != envStr1 {
		t.Fatalf("existing .env was modified on idempotent re-run")
	}
	if res1Again.Config.Port != 8080 || res1Again.Config.BindIP != "127.0.0.1" {
		t.Fatalf("expected existing .env port/bind preserved, got %+v", res1Again.Config)
	}

	// Independent directory produces independent random secrets.
	dir2 := filepath.Join(t.TempDir(), "local2")
	res2, err := ensureLocalStackFiles(dir2, localEnvConfig{BindIP: "127.0.0.1", Port: 8081}, false)
	if err != nil {
		t.Fatalf("ensureLocalStackFiles(dir2): %v", err)
	}
	envRaw2, err := os.ReadFile(res2.EnvPath)
	if err != nil {
		t.Fatal(err)
	}
	pgPass2 := extractEnvValue(string(envRaw2), "POSTGRES_PASSWORD")
	master2 := extractEnvValue(string(envRaw2), "FDBASE_MASTER_KEY")
	bootSec2 := extractEnvValue(string(envRaw2), "FDBASE_SIDECAR_BOOTSTRAP_SECRET")
	if pgPass2 == pgPass1 || master2 == master1 || bootSec2 == bootSec1 {
		t.Fatalf("expected fresh random secrets per installation")
	}

	// Stage pre-built workspace-*.fdbpkg seed bundles into <dir>/seed-plugins
	seedSrc := filepath.Join(t.TempDir(), "seed-src")
	if err := os.MkdirAll(seedSrc, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(seedSrc, "workspace-calendar.fdbpkg"), []byte("dummy-pkg"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(seedSrc, "workspace-suite.lock.json"), []byte(`{"version":"0.9.0"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	resSeed, err := ensureLocalStackFiles(dir2, localEnvConfig{BindIP: "127.0.0.1", Port: 8081}, false, seedSrc)
	if err != nil {
		t.Fatalf("ensureLocalStackFiles with seedSrc: %v", err)
	}
	if resSeed.SeedPluginsStaged != 1 {
		t.Fatalf("expected SeedPluginsStaged=1, got %d", resSeed.SeedPluginsStaged)
	}
	if _, err := os.Stat(filepath.Join(resSeed.SeedPluginsDir, "workspace-calendar.fdbpkg")); err != nil {
		t.Fatalf("expected staged workspace-calendar.fdbpkg: %v", err)
	}
}

func TestEnsureLocalStackFilesRejectsSymlinkEnv(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink permissions differ on Windows")
	}
	dir := filepath.Join(t.TempDir(), "local-symlink")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(t.TempDir(), "target.env")
	if err := os.WriteFile(target, []byte("POSTGRES_PASSWORD=abc\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, filepath.Join(dir, localEnvFilename)); err != nil {
		t.Fatal(err)
	}
	if _, err := ensureLocalStackFiles(dir, localEnvConfig{Port: 8080}, false); err == nil {
		t.Fatalf("expected error when .env is a symlink")
	}
}

func TestParseComposePSJSON(t *testing.T) {
	// Docker Compose v2.21+ NDJSON format
	ndjson := `
{"Name":"fdbase-personal-postgres-1","Service":"postgres","State":"running","Health":"healthy","Status":"Up 2 minutes (healthy)"}
{"Name":"fdbase-personal-fdbase-1","Service":"fdbase","State":"running","Health":"healthy","Status":"Up 2 minutes (healthy)"}
{"Name":"fdbase-personal-fdbase-agent-supervisor-1","Service":"fdbase-agent-supervisor","State":"running","Health":"healthy","Status":"Up 1 minute (healthy)"}
`
	gotND := parseComposePSJSON([]byte(ndjson))
	if len(gotND) != 3 {
		t.Fatalf("expected 3 containers from NDJSON, got %d: %+v", len(gotND), gotND)
	}
	if gotND[1].Service != "fdbase" || gotND[1].State != "running" || gotND[1].Health != "healthy" {
		t.Fatalf("unexpected container entry: %+v", gotND[1])
	}
	if st := computeLocalOverallStatus(gotND, true); st != "running" {
		t.Fatalf("expected running, got %q", st)
	}
	if st := computeLocalOverallStatus(gotND, false); st != "starting" {
		t.Fatalf("expected starting when containers up but readyz false, got %q", st)
	}

	// JSON array format (Podman / older Docker Compose)
	arrJSON := `[{"Name":"pg","Service":"postgres","State":"","Status":"Exited (0) 3 minutes ago"}]`
	gotArr := parseComposePSJSON([]byte(arrJSON))
	if len(gotArr) != 1 || gotArr[0].State != "exited" {
		t.Fatalf("expected 1 exited container from array JSON, got %+v", gotArr)
	}
	if st := computeLocalOverallStatus(gotArr, false); st != "degraded" {
		t.Fatalf("expected degraded when container exited, got %q", st)
	}
	if st := computeLocalOverallStatus(nil, false); st != "stopped" {
		t.Fatalf("expected stopped for empty list, got %q", st)
	}
}

func TestDetectLocalRuntimePriority(t *testing.T) {
	origLookPath := localLookPath
	origExec := localExecCmd
	t.Cleanup(func() {
		localLookPath = origLookPath
		localExecCmd = origExec
	})

	// 1. OrbStack detected via orbctl + docker compose
	localLookPath = func(file string) (string, error) {
		if file == "docker" || file == "orbctl" {
			return "/usr/local/bin/" + file, nil
		}
		return "", errors.New("not found")
	}
	localExecCmd = func(ctx context.Context, name string, args ...string) ([]byte, error) {
		return []byte("Docker Compose version v2.29.0"), nil
	}
	rt, err := detectLocalRuntime(context.Background())
	if err != nil || rt.Name != "orbstack" || strings.Join(rt.ComposeCmd, " ") != "docker compose" {
		t.Fatalf("expected orbstack, got %+v err=%v", rt, err)
	}

	// 2. Podman fallback when docker absent
	localLookPath = func(file string) (string, error) {
		if file == "podman" {
			return "/usr/bin/podman", nil
		}
		return "", errors.New("not found")
	}
	rt, err = detectLocalRuntime(context.Background())
	if err != nil || rt.Name != "podman" || strings.Join(rt.ComposeCmd, " ") != "podman compose" {
		t.Fatalf("expected podman, got %+v err=%v", rt, err)
	}

	// 3. No runtime installed -> actionable error
	localLookPath = func(file string) (string, error) {
		return "", errors.New("not found")
	}
	if _, err := detectLocalRuntime(context.Background()); err == nil {
		t.Fatalf("expected error when no container runtime is available")
	}
}

func TestLocalCLIUpStatusDownZeroSecretLeak(t *testing.T) {
	origLookPath := localLookPath
	origExec := localExecCmd
	origPoll := localPollInterval
	t.Cleanup(func() {
		localLookPath = origLookPath
		localExecCmd = origExec
		localPollInterval = origPoll
	})

	localPollInterval = 5 * time.Millisecond

	var readyCalls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/v1/readyz" {
			if readyCalls.Add(1) < 2 {
				w.WriteHeader(http.StatusServiceUnavailable)
				_, _ = w.Write([]byte(`{"status":"starting"}`))
				return
			}
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"status":"ok"}`))
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer srv.Close()

	u, err := url.Parse(srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	port, err := strconv.Atoi(u.Port())
	if err != nil {
		t.Fatal(err)
	}

	var recordedCalls [][]string
	localLookPath = func(file string) (string, error) {
		if file == "docker" {
			return "/usr/bin/docker", nil
		}
		return "", errors.New("not found")
	}
	localExecCmd = func(ctx context.Context, name string, args ...string) ([]byte, error) {
		call := append([]string{name}, args...)
		recordedCalls = append(recordedCalls, call)
		joined := strings.Join(args, " ")
		switch {
		case strings.Contains(joined, "compose version"):
			return []byte("Docker Compose version v2.29.0"), nil
		case strings.Contains(joined, "context show"):
			return []byte("default\n"), nil
		case strings.Contains(joined, " ps "):
			return []byte(`{"Name":"fdbase-personal-postgres-1","Service":"postgres","State":"running","Health":"healthy"}
{"Name":"fdbase-personal-fdbase-1","Service":"fdbase","State":"running","Health":"healthy"}`), nil
		default:
			return []byte("ok"), nil
		}
	}

	homeDir := t.TempDir()
	newEnv := func(out, errBuf *bytes.Buffer) cliEnv {
		return cliEnv{
			getenv:     mapEnv(map[string]string{"HOME": homeDir}),
			stdout:     out,
			stderr:     errBuf,
			httpClient: srv.Client(),
			tmpDir:     t.TempDir(),
		}
	}

	// 1. status before init -> not_initialized
	var out, errBuf bytes.Buffer
	if code := run(context.Background(), []string{"local", "status"}, newEnv(&out, &errBuf)); code != ExitOK {
		t.Fatalf("local status before init failed: code=%d stderr=%s", code, errBuf.String())
	}
	var preStatus localStatusReport
	if err := json.Unmarshal(out.Bytes(), &preStatus); err != nil {
		t.Fatalf("parse pre-init status JSON: %v", err)
	}
	if preStatus.Status != "not_initialized" {
		t.Fatalf("expected not_initialized, got %q", preStatus.Status)
	}

	// 2. local up -> generates 0600 .env, runs compose up -d, polls readyz, prints URL, leaks ZERO secrets
	out.Reset()
	errBuf.Reset()
	code := run(context.Background(), []string{"local", "up", "--port", strconv.Itoa(port), "--wait", "5s"}, newEnv(&out, &errBuf))
	if code != ExitOK {
		t.Fatalf("local up failed: code=%d stdout=%s stderr=%s", code, out.String(), errBuf.String())
	}

	envPath := filepath.Join(homeDir, ".fdbase", "local", ".env")
	envBytes, err := os.ReadFile(envPath)
	if err != nil {
		t.Fatalf("expected .env created at %s: %v", envPath, err)
	}
	pgSecret := extractEnvValue(string(envBytes), "POSTGRES_PASSWORD")
	masterSecret := extractEnvValue(string(envBytes), "FDBASE_MASTER_KEY")
	bootSecret := extractEnvValue(string(envBytes), "FDBASE_SIDECAR_BOOTSTRAP_SECRET")
	if strings.Contains(out.String(), pgSecret) || strings.Contains(errBuf.String(), pgSecret) ||
		strings.Contains(out.String(), masterSecret) || strings.Contains(errBuf.String(), masterSecret) ||
		strings.Contains(out.String(), bootSecret) || strings.Contains(errBuf.String(), bootSecret) {
		t.Fatalf("SECRET LEAK DETECTED in local up output!")
	}
	var upResp map[string]any
	if err := json.Unmarshal(out.Bytes(), &upResp); err != nil {
		t.Fatalf("invalid local up JSON: %v", err)
	}
	if upResp["ready"] != true || upResp["env_created"] != true || upResp["url"] != srv.URL {
		t.Fatalf("unexpected local up response: %+v", upResp)
	}

	// 3. local status -> running & ready=true, zero secret leak
	out.Reset()
	errBuf.Reset()
	if code := run(context.Background(), []string{"local", "status"}, newEnv(&out, &errBuf)); code != ExitOK {
		t.Fatalf("local status failed: code=%d stderr=%s", code, errBuf.String())
	}
	if strings.Contains(out.String(), pgSecret) || strings.Contains(out.String(), masterSecret) {
		t.Fatalf("SECRET LEAK DETECTED in local status output!")
	}
	var postStatus localStatusReport
	if err := json.Unmarshal(out.Bytes(), &postStatus); err != nil {
		t.Fatalf("invalid status JSON: %v", err)
	}
	if postStatus.Status != "running" || !postStatus.Ready || len(postStatus.Containers) != 2 {
		t.Fatalf("unexpected running status: %+v", postStatus)
	}

	// 3b. local status --table
	out.Reset()
	errBuf.Reset()
	if code := run(context.Background(), []string{"local", "status", "--table"}, newEnv(&out, &errBuf)); code != ExitOK {
		t.Fatalf("local status --table failed: code=%d stderr=%s", code, errBuf.String())
	}
	if !strings.Contains(out.String(), "STATUS") || !strings.Contains(out.String(), "fdbase") {
		t.Fatalf("unexpected table output: %s", out.String())
	}

	// 4. local down -> stops containers without passing -v / --volumes
	out.Reset()
	errBuf.Reset()
	recordedCalls = nil
	if code := run(context.Background(), []string{"local", "down"}, newEnv(&out, &errBuf)); code != ExitOK {
		t.Fatalf("local down failed: code=%d stderr=%s", code, errBuf.String())
	}
	foundDown := false
	for _, call := range recordedCalls {
		for _, arg := range call {
			if arg == "-v" || arg == "--volumes" {
				t.Fatalf("local down MUST NOT delete volumes; saw forbidden flag %q in %v", arg, call)
			}
		}
		if call[len(call)-1] == "down" {
			foundDown = true
		}
	}
	if !foundDown {
		t.Fatalf("expected compose down invocation, saw calls: %v", recordedCalls)
	}
}

func extractEnvValue(content, key string) string {
	prefix := key + "="
	for _, line := range strings.Split(content, "\n") {
		if strings.HasPrefix(line, prefix) {
			return strings.TrimSpace(strings.TrimPrefix(line, prefix))
		}
	}
	return ""
}
