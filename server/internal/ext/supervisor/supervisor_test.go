package supervisor

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	coreauth "github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/ext/fitout"
	"github.com/fdbase/fdbase/server/internal/ext/overlay"
	"github.com/fdbase/fdbase/server/internal/platform/db"
	"github.com/fdbase/fdbase/server/internal/storage"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

type mockTokenIssuer struct {
	mu      sync.Mutex
	seq     int
	issued  map[string]IssuedToken
	revoked map[string]bool
}

func newMockTokenIssuer() *mockTokenIssuer {
	return &mockTokenIssuer{
		issued:  make(map[string]IssuedToken),
		revoked: make(map[string]bool),
	}
}

func (m *mockTokenIssuer) IssuePluginToken(_ context.Context, slug string) (IssuedToken, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.seq++
	id := fmt.Sprintf("tok-%d", m.seq)
	tok := IssuedToken{
		ID:       id,
		RawToken: fmt.Sprintf("fdb_wire_secret_%s_%d", slug, m.seq),
		Scope:    "ext:manage:" + slug,
		IssuedAt: time.Now().UTC(),
	}
	m.issued[id] = tok
	return tok, nil
}

func (m *mockTokenIssuer) RevokePluginToken(_ context.Context, tokenID string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.revoked[tokenID] = true
	return nil
}

func (m *mockTokenIssuer) IsRevoked(tokenID string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.revoked[tokenID]
}

type mockSchemaIsolator struct {
	mu          sync.Mutex
	provisioned []string
	revoked     []string
}

func (m *mockSchemaIsolator) ProvisionAppSchemaCredentials(_ context.Context, target string) (*overlay.AppSchemaCredentials, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	schema, err := overlay.AppSchemaNameForSlug(target)
	if err != nil {
		return nil, err
	}
	role := "role_" + schema
	m.provisioned = append(m.provisioned, schema)
	return &overlay.AppSchemaCredentials{
		SchemaName:        schema,
		RoleName:          role,
		SearchPath:        schema,
		ScopedDatabaseURL: fmt.Sprintf("postgres://%s:scram_secret_pw@127.0.0.1:5435/fdbase?sslmode=disable", role),
		ConnectionLimit:   overlay.DefaultAppSchemaConnectionLimit,
		RotatedAt:         time.Now().UTC(),
	}, nil
}

func (m *mockSchemaIsolator) RevokeAppSchemaLogin(_ context.Context, target string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	schema, _ := overlay.AppSchemaNameForSlug(target)
	m.revoked = append(m.revoked, schema)
	return nil
}

type mockWirePeers struct {
	mu           sync.Mutex
	healthy      bool
	healthMsg    string
	disconnected []string
}

func (m *mockWirePeers) CheckHealth(_ context.Context, _ string) extsdk.HealthStatus {
	m.mu.Lock()
	defer m.mu.Unlock()
	return extsdk.HealthStatus{
		Healthy:   m.healthy,
		State:     map[bool]string{true: "ready", false: "unhealthy"}[m.healthy],
		Message:   m.healthMsg,
		CheckedAt: time.Now().UTC(),
	}
}

func (m *mockWirePeers) DisconnectPeer(slug string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.disconnected = append(m.disconnected, slug)
}

func buildScriptPackageBytes(t *testing.T, kp *fitout.KeyPair, slug string, withAppSchema bool, schemaName string, script string) []byte {
	t.Helper()
	metaRaw, _ := json.Marshal(PackageMetadata{
		OS:         runtime.GOOS,
		Arch:       runtime.GOARCH,
		Entrypoint: "bin/" + slug,
	})
	return buildTestPackageBytes(t, kp, map[string][]byte{
		ManifestFileName:    buildTestManifestJSON(slug, withAppSchema, schemaName),
		PackageMetaFileName: metaRaw,
		"bin/" + slug:       []byte(script),
	})
}

func waitForFileContent(t *testing.T, path string, timeout time.Duration) string {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		raw, err := os.ReadFile(path)
		if err == nil && len(bytes.TrimSpace(raw)) > 0 {
			return string(raw)
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for file %s", path)
	return ""
}

func TestBuildPluginEnv_RejectsHostSecretsAndMasterKey(t *testing.T) {
	hostDSN := "postgres://fdbase_owner:super_host_secret@127.0.0.1:5435/fdbase?sslmode=disable"
	hostMasterKey := "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

	// Valid sanitized env succeeds.
	envMap, envSlice, err := BuildPluginEnv(PluginEnvInput{
		Slug:                     "ext-clean",
		RuntimeDir:               "/tmp/rt",
		DataDir:                  "/tmp/rt/data",
		TmpDir:                   "/tmp/rt/tmp",
		WireToken:                "fdb_scoped_tok",
		WireURL:                  "ws://127.0.0.1:8080/api/v1/ext/wire/ws",
		ScopedDatabaseURL:        "postgres://role_app_clean:scoped_pw@127.0.0.1:5435/fdbase?sslmode=disable",
		ForbiddenHostDatabaseURL: hostDSN,
		ForbiddenHostMasterKey:   hostMasterKey,
	})
	if err != nil {
		t.Fatalf("BuildPluginEnv valid failed: %v", err)
	}
	if envMap[PluginWireTokenEnvKey] != "fdb_scoped_tok" || envMap[PluginDatabaseURLEnvKey] == "" {
		t.Fatalf("expected scoped token and plugin DSN in envMap: %+v", envMap)
	}
	if envMap[PluginWireURLEnvKey] != "ws://127.0.0.1:8080/api/v1/ext/wire/ws" ||
		envMap[PluginWireEndpointEnvKey] != "ws://127.0.0.1:8080/api/v1/ext/wire/ws" ||
		envMap[PluginWireTransportEnvKey] != string(extsdk.TransportReverseWS) {
		t.Fatalf("expected wire url/endpoint/transport for ws URL, got: %+v", envMap)
	}
	// Verify wss:// also sets reverse_ws, non-ws URL does not set reverse_ws, and UDS-only sets unix_socket.
	wssEnv, _, err := BuildPluginEnv(PluginEnvInput{
		Slug:    "ext-wss",
		WireURL: "wss://control.example.com/api/v1/ext/wire/ws",
	})
	if err != nil {
		t.Fatalf("BuildPluginEnv wss failed: %v", err)
	}
	if wssEnv[PluginWireEndpointEnvKey] != "wss://control.example.com/api/v1/ext/wire/ws" || wssEnv[PluginWireTransportEnvKey] != string(extsdk.TransportReverseWS) {
		t.Fatalf("expected wss endpoint + reverse_ws transport, got: %+v", wssEnv)
	}
	httpEnv, _, err := BuildPluginEnv(PluginEnvInput{
		Slug:    "ext-http",
		WireURL: "http://127.0.0.1:8080/api/v1/ext/wire/stream",
	})
	if err != nil {
		t.Fatalf("BuildPluginEnv http failed: %v", err)
	}
	if httpEnv[PluginWireEndpointEnvKey] != "http://127.0.0.1:8080/api/v1/ext/wire/stream" || httpEnv[PluginWireTransportEnvKey] != "" {
		t.Fatalf("expected http endpoint without reverse_ws transport, got: %+v", httpEnv)
	}
	udsEnv, _, err := BuildPluginEnv(PluginEnvInput{
		Slug:           "ext-uds",
		WireSocketPath: "/var/run/fdbase/wire.sock",
	})
	if err != nil {
		t.Fatalf("BuildPluginEnv uds failed: %v", err)
	}
	if udsEnv[PluginWireSocketEnvKey] != "/var/run/fdbase/wire.sock" ||
		udsEnv[PluginWireEndpointEnvKey] != "/var/run/fdbase/wire.sock" ||
		udsEnv[PluginWireTransportEnvKey] != string(extsdk.TransportUnixSocket) {
		t.Fatalf("expected UDS endpoint + unix_socket transport, got: %+v", udsEnv)
	}
	joined := strings.Join(envSlice, "\n")
	if strings.Contains(joined, hostDSN) || strings.Contains(joined, hostMasterKey) || strings.Contains(joined, ".master.key") {
		t.Fatalf("host secret leaked into envSlice: %s", joined)
	}

	// Negative cases: forbidden keys, reserved overrides, master key value, host DSN value, .master.key path.
	badCases := []struct {
		name string
		in   PluginEnvInput
	}{
		{
			name: "forbidden DATABASE_URL key",
			in:   PluginEnvInput{Slug: "s", ExtraEnv: map[string]string{"DATABASE_URL": "postgres://x"}},
		},
		{
			name: "forbidden FDBASE_MASTER_KEY key",
			in:   PluginEnvInput{Slug: "s", ExtraEnv: map[string]string{"FDBASE_MASTER_KEY": "abc"}},
		},
		{
			name: "forbidden LD_PRELOAD key",
			in:   PluginEnvInput{Slug: "s", ExtraEnv: map[string]string{"LD_PRELOAD": "/tmp/evil.so"}},
		},
		{
			name: "reserved FDBASE_PLUGIN_DATABASE_URL override",
			in:   PluginEnvInput{Slug: "s", ExtraEnv: map[string]string{PluginDatabaseURLEnvKey: "postgres://evil"}},
		},
		{
			name: "reserved FDBASE_WIRE_ENDPOINT override",
			in:   PluginEnvInput{Slug: "s", ExtraEnv: map[string]string{PluginWireEndpointEnvKey: "ws://attacker.invalid/ws"}},
		},
		{
			name: "reserved FDBASE_WIRE_TRANSPORT override",
			in:   PluginEnvInput{Slug: "s", ExtraEnv: map[string]string{PluginWireTransportEnvKey: "unix_socket"}},
		},
		{
			name: "host DATABASE_URL value smuggled under custom key",
			in:   PluginEnvInput{Slug: "s", ExtraEnv: map[string]string{"CUSTOM_DSN": hostDSN}, ForbiddenHostDatabaseURL: hostDSN},
		},
		{
			name: "host master key smuggled under custom key",
			in:   PluginEnvInput{Slug: "s", ExtraEnv: map[string]string{"CUSTOM_KEY": hostMasterKey}, ForbiddenHostMasterKey: hostMasterKey},
		},
		{
			name: ".master.key path smuggled under custom key",
			in:   PluginEnvInput{Slug: "s", ExtraEnv: map[string]string{"KEY_PATH": "/data/fdbase/.master.key"}},
		},
	}
	for _, tc := range badCases {
		t.Run(tc.name, func(t *testing.T) {
			if _, _, err := BuildPluginEnv(tc.in); !errors.Is(err, ErrForbiddenEnvLeak) {
				t.Fatalf("expected ErrForbiddenEnvLeak, got %v", err)
			}
		})
	}
}

func TestSupervisor_PureContainerModeHardRejectsLocalExec(t *testing.T) {
	kp, err := fitout.GenerateKeyPair()
	if err != nil {
		t.Fatalf("GenerateKeyPair: %v", err)
	}
	schemaIso := &mockSchemaIsolator{}
	sup := New(Config{
		PluginsDir:        t.TempDir(),
		LocalExecEnabled:  false, // Pure-container mode!
		TrustedPublicKeys: []ed25519.PublicKey{kp.PublicKey},
		RequireSignature:  true,
		SchemaIsolator:    schemaIso,
	})
	defer sup.Close(context.Background())

	arc := buildScriptPackageBytes(t, kp, "ext-container-only", false, "", "#!/bin/sh\nsleep 1\n")
	if _, err := sup.InstallFromStream(context.Background(), bytes.NewReader(arc), InstallOptions{}); !errors.Is(err, ErrLocalExecDisabled) {
		t.Fatalf("pure-container mode InstallFromStream expected ErrLocalExecDisabled, got %v", err)
	}
	if _, err := sup.Start(context.Background(), "ext-container-only"); !errors.Is(err, ErrLocalExecDisabled) {
		t.Fatalf("pure-container mode Start expected ErrLocalExecDisabled, got %v", err)
	}

	// Tier 3 container plugins MUST still be able to provision/rotate app_<slug> PG credentials in pure-container mode.
	creds, err := sup.ProvisionOrRotateSchemaCredentials(context.Background(), "ext-container-only", "app_container_only")
	if err != nil {
		t.Fatalf("ProvisionOrRotateSchemaCredentials in pure-container mode failed: %v", err)
	}
	if creds.SchemaName != "app_container_only" || creds.RoleName != "role_app_container_only" {
		t.Fatalf("unexpected container schema creds: %+v", creds)
	}
}

func TestSupervisor_EnvIsolation_ProcessGroupCleanup_TokenAndSchemaLifecycle(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell script test requires Unix")
	}

	// Inject sensitive host environment variables to prove ZERO leakage into plugin subprocess!
	hostDSN := "postgres://fdbase_superuser:ultra_secret_host_pw@127.0.0.1:5435/fdbase?sslmode=disable"
	hostMasterKey := "deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef"
	t.Setenv("FDBASE_MASTER_KEY", hostMasterKey)
	t.Setenv("DATABASE_URL", hostDSN)
	t.Setenv("FDBASE_DATABASE_URL", hostDSN)
	t.Setenv("FDBASE_DATA_DIR", "/var/lib/fdbase/.master.key-parent")
	t.Setenv("OPENAI_API_KEY", "sk-ambient-host-secret")

	kp, err := fitout.GenerateKeyPair()
	if err != nil {
		t.Fatalf("GenerateKeyPair: %v", err)
	}
	tokIssuer := newMockTokenIssuer()
	schemaIso := &mockSchemaIsolator{}
	wirePeers := &mockWirePeers{healthy: true}

	pluginsDir := t.TempDir()
	sup := New(Config{
		PluginsDir:          pluginsDir,
		LocalExecEnabled:    true,
		RequireDualUID:      false, // local unit test runs as current non-root user
		WireURL:             "ws://127.0.0.1:8080/api/v1/ext/wire/ws",
		HostDatabaseURL:     hostDSN,
		HostMasterKey:       hostMasterKey,
		TrustedPublicKeys:   []ed25519.PublicKey{kp.PublicKey},
		RequireSignature:    true,
		TokenIssuer:         tokIssuer,
		SchemaIsolator:      schemaIso,
		WirePeers:           wirePeers,
		GracefulStopTimeout: 250 * time.Millisecond, // fast SIGTERM -> SIGKILL test
		HealthStartupGrace:  time.Hour,
	})
	defer sup.Close(context.Background())

	// Plugin script traps/ignores SIGTERM (forcing SIGKILL group escalation!) and spawns a grandchild
	// sleep process, dumping its env and both PIDs into $FDBASE_PLUGIN_DATA_DIR.
	script := `#!/bin/sh
trap '' TERM
env > "$FDBASE_PLUGIN_DATA_DIR/env.txt"
sleep 60 &
CHILD_PID=$!
printf "%s %s\n" "$$" "$CHILD_PID" > "$FDBASE_PLUGIN_DATA_DIR/pids.txt"
wait "$CHILD_PID"
`
	arc := buildScriptPackageBytes(t, kp, "ext-alpha", true, "app_alpha", script)
	ctx := context.Background()

	st, err := sup.InstallFromStream(ctx, bytes.NewReader(arc), InstallOptions{AutoStart: true})
	if err != nil {
		t.Fatalf("InstallFromStream(AutoStart): %v", err)
	}
	if st.State != StateRunning || st.PID <= 0 || st.WireTokenID == "" || st.WireTokenScope != "ext:manage:ext-alpha" {
		t.Fatalf("unexpected running status: %+v", st)
	}
	if st.SchemaName != "app_alpha" || st.SchemaRole != "role_app_alpha" {
		t.Fatalf("expected app_alpha schema metadata, got %+v", st)
	}

	// Verify status JSON & installed.json on disk contain ZERO secrets (no raw token, no DB URL).
	statusJSON, _ := json.Marshal(st)
	if strings.Contains(string(statusJSON), "fdb_wire_secret_") || strings.Contains(string(statusJSON), "scram_secret_pw") {
		t.Fatalf("ManagedPluginStatus leaked secrets: %s", statusJSON)
	}
	installedRaw, err := os.ReadFile(filepath.Join(pluginsDir, "ext-alpha", "installed.json"))
	if err != nil {
		t.Fatalf("read installed.json: %v", err)
	}
	if strings.Contains(string(installedRaw), "fdb_wire_secret_") || strings.Contains(string(installedRaw), "scram_secret_pw") {
		t.Fatalf("installed.json on disk leaked secrets: %s", installedRaw)
	}

	// Wait for child to dump env and PIDs.
	dataDir := filepath.Join(pluginsDir, "ext-alpha", "runtime", "data")
	envDump := waitForFileContent(t, filepath.Join(dataDir, "env.txt"), 3*time.Second)
	pidsDump := waitForFileContent(t, filepath.Join(dataDir, "pids.txt"), 3*time.Second)

	// Assert child received scoped Wire Token & scoped app_alpha DSN, and ZERO ambient host secrets.
	if !strings.Contains(envDump, "FDBASE_PLUGIN_SLUG=ext-alpha") {
		t.Fatalf("missing FDBASE_PLUGIN_SLUG in child env:\n%s", envDump)
	}
	if !strings.Contains(envDump, "FDBASE_PLUGIN_TOKEN=fdb_wire_secret_ext-alpha_1") {
		t.Fatalf("missing scoped FDBASE_PLUGIN_TOKEN in child env:\n%s", envDump)
	}
	if !strings.Contains(envDump, "FDBASE_PLUGIN_DATABASE_URL=postgres://role_app_alpha:scram_secret_pw@") {
		t.Fatalf("missing scoped FDBASE_PLUGIN_DATABASE_URL in child env:\n%s", envDump)
	}
	if !strings.Contains(envDump, "FDBASE_WIRE_URL=ws://127.0.0.1:8080/api/v1/ext/wire/ws") ||
		!strings.Contains(envDump, "FDBASE_WIRE_ENDPOINT=ws://127.0.0.1:8080/api/v1/ext/wire/ws") ||
		!strings.Contains(envDump, "FDBASE_WIRE_TRANSPORT=reverse_ws") {
		t.Fatalf("missing compatible wire env vars in child env:\n%s", envDump)
	}
	for _, forbidden := range []string{
		"FDBASE_MASTER_KEY=",
		hostMasterKey,
		"DATABASE_URL=" + hostDSN,
		"FDBASE_DATABASE_URL=",
		hostDSN,
		"FDBASE_DATA_DIR=",
		"OPENAI_API_KEY=",
		".master.key",
	} {
		if strings.Contains(envDump, forbidden) {
			t.Fatalf("SECURITY VIOLATION: child env leaked forbidden secret %q:\n%s", forbidden, envDump)
		}
	}

	// Parse leader PID and grandchild PID.
	fields := strings.Fields(strings.TrimSpace(pidsDump))
	if len(fields) != 2 {
		t.Fatalf("unexpected pids.txt: %q", pidsDump)
	}
	leaderPID, _ := strconv.Atoi(fields[0])
	grandchildPID, _ := strconv.Atoi(fields[1])
	if leaderPID <= 0 || grandchildPID <= 0 {
		t.Fatalf("invalid pids: leader=%d grandchild=%d", leaderPID, grandchildPID)
	}
	if runtime.GOOS == "linux" {
		if procStatus, err := os.ReadFile(fmt.Sprintf("/proc/%d/status", leaderPID)); err == nil {
			if !strings.Contains(string(procStatus), "NoNewPrivs:\t1") {
				t.Fatalf("expected Linux child pid=%d to have NoNewPrivs: 1, got:\n%s", leaderPID, string(procStatus))
			}
		}
	}

	// Remove previous pids.txt before RotateWireToken so we deterministically wait for the new process.
	_ = os.Remove(filepath.Join(dataDir, "pids.txt"))

	// Rotate Wire Token while running -> old token revoked, new token issued and injected.
	oldTokID := st.WireTokenID
	rotated, err := sup.RotateWireToken(ctx, "ext-alpha")
	if err != nil {
		t.Fatalf("RotateWireToken: %v", err)
	}
	if rotated.WireTokenID == oldTokID || !tokIssuer.IsRevoked(oldTokID) {
		t.Fatalf("expected old token %s revoked and replaced, got %+v", oldTokID, rotated)
	}
	// Old leader & grandchild from before rotation MUST be completely dead (0 residual)!
	time.Sleep(50 * time.Millisecond)
	if isProcessAlive(leaderPID) || isProcessAlive(grandchildPID) {
		t.Fatalf("old process group survived RotateWireToken: leader=%d(%v) grandchild=%d(%v)",
			leaderPID, isProcessAlive(leaderPID), grandchildPID, isProcessAlive(grandchildPID))
	}

	// Capture new leader & grandchild PIDs, then Stop and verify 0 residual processes + full revocation!
	pidsDump2 := waitForFileContent(t, filepath.Join(dataDir, "pids.txt"), 3*time.Second)
	fields2 := strings.Fields(strings.TrimSpace(pidsDump2))
	leaderPID2, _ := strconv.Atoi(fields2[0])
	grandchildPID2, _ := strconv.Atoi(fields2[1])
	rotTokID := rotated.WireTokenID

	stopped, err := sup.Stop(ctx, "ext-alpha")
	if err != nil {
		t.Fatalf("Stop: %v", err)
	}
	if stopped.State != StateStopped || stopped.PID != 0 || stopped.WireTokenID != "" {
		t.Fatalf("unexpected stopped status: %+v", stopped)
	}
	time.Sleep(50 * time.Millisecond)
	if isProcessAlive(leaderPID2) || isProcessAlive(grandchildPID2) {
		t.Fatalf("residual processes remained after Stop: leader=%d(%v) grandchild=%d(%v)",
			leaderPID2, isProcessAlive(leaderPID2), grandchildPID2, isProcessAlive(grandchildPID2))
	}
	if !tokIssuer.IsRevoked(rotTokID) {
		t.Fatalf("expected wire token %s revoked on Stop", rotTokID)
	}
	if len(wirePeers.disconnected) == 0 {
		t.Fatalf("expected wire peer DisconnectPeer to be called on Stop")
	}
	if len(schemaIso.revoked) == 0 || schemaIso.revoked[len(schemaIso.revoked)-1] != "app_alpha" {
		t.Fatalf("expected RevokeAppSchemaLogin(app_alpha) on Stop, got %v", schemaIso.revoked)
	}

	// Uninstall removes binary files cleanly.
	if err := sup.Uninstall(ctx, "ext-alpha"); err != nil {
		t.Fatalf("Uninstall: %v", err)
	}
	if _, exists := sup.Get("ext-alpha"); exists {
		t.Fatalf("expected ext-alpha removed after Uninstall")
	}
	if _, statErr := os.Stat(filepath.Join(pluginsDir, "ext-alpha")); !os.IsNotExist(statErr) {
		t.Fatalf("expected plugin files deleted on Uninstall, stat err=%v", statErr)
	}
}

func TestSupervisor_WatchdogHealthRestartAndExponentialBackoff(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell script test requires Unix")
	}

	// Unit test exponential backoff progression & cap.
	if d0 := computeExponentialBackoff(100*time.Millisecond, 500*time.Millisecond, 0); d0 != 100*time.Millisecond {
		t.Fatalf("backoff(0)=%v want 100ms", d0)
	}
	if d1 := computeExponentialBackoff(100*time.Millisecond, 500*time.Millisecond, 1); d1 != 200*time.Millisecond {
		t.Fatalf("backoff(1)=%v want 200ms", d1)
	}
	if d2 := computeExponentialBackoff(100*time.Millisecond, 500*time.Millisecond, 2); d2 != 400*time.Millisecond {
		t.Fatalf("backoff(2)=%v want 400ms", d2)
	}
	if d3 := computeExponentialBackoff(100*time.Millisecond, 500*time.Millisecond, 3); d3 != 500*time.Millisecond {
		t.Fatalf("backoff(3)=%v want capped 500ms", d3)
	}

	kp, err := fitout.GenerateKeyPair()
	if err != nil {
		t.Fatalf("GenerateKeyPair: %v", err)
	}
	wirePeers := &mockWirePeers{healthy: false, healthMsg: "rpc timeout"}
	sup := New(Config{
		PluginsDir:            t.TempDir(),
		LocalExecEnabled:      true,
		TrustedPublicKeys:     []ed25519.PublicKey{kp.PublicKey},
		RequireSignature:      true,
		WirePeers:             wirePeers,
		GracefulStopTimeout:   150 * time.Millisecond,
		HealthStartupGrace:    20 * time.Millisecond,
		HealthCheckInterval:   30 * time.Millisecond,
		HealthCheckTimeout:    100 * time.Millisecond,
		HealthFailThreshold:   2,
		RestartInitialBackoff: 30 * time.Millisecond,
		RestartMaxBackoff:     80 * time.Millisecond,
		MaxRestartAttempts:    2,
	})
	defer sup.Close(context.Background())

	// 1. Crashing plugin triggers exponential backoff restarts and halts at MaxRestartAttempts.
	crashArc := buildScriptPackageBytes(t, kp, "ext-crash", false, "", "#!/bin/sh\nexit 1\n")
	if _, err := sup.InstallFromStream(context.Background(), bytes.NewReader(crashArc), InstallOptions{AutoStart: true}); err != nil {
		t.Fatalf("InstallFromStream crash plugin: %v", err)
	}
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		st, _ := sup.Get("ext-crash")
		if st.State == StateFailed && st.RestartCount >= 2 {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	st, _ := sup.Get("ext-crash")
	if st.State != StateFailed || st.RestartCount < 2 {
		t.Fatalf("expected crash plugin to restart with backoff and reach failed state, got %+v", st)
	}

	// 2. Unhealthy running plugin is killed and restarted by health watchdog.
	unhealthyArc := buildScriptPackageBytes(t, kp, "ext-sick", false, "", "#!/bin/sh\nsleep 30\n")
	if _, err := sup.InstallFromStream(context.Background(), bytes.NewReader(unhealthyArc), InstallOptions{AutoStart: true}); err != nil {
		t.Fatalf("InstallFromStream sick plugin: %v", err)
	}
	deadline = time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		st2, _ := sup.Get("ext-sick")
		if st2.RestartCount >= 1 {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	st2, _ := sup.Get("ext-sick")
	if st2.RestartCount < 1 {
		t.Fatalf("expected health watchdog to restart unhealthy plugin, got %+v", st2)
	}
}

func TestSupervisor_DualUIDFailClosedRollsBackTokenAndSchema(t *testing.T) {
	if runtime.GOOS == "windows" || os.Geteuid() == 0 {
		t.Skip("non-root Unix Dual-UID fail-closed test")
	}
	kp, err := fitout.GenerateKeyPair()
	if err != nil {
		t.Fatalf("GenerateKeyPair: %v", err)
	}
	tokIssuer := newMockTokenIssuer()
	schemaIso := &mockSchemaIsolator{}

	sup := New(Config{
		PluginsDir:        t.TempDir(),
		LocalExecEnabled:  true,
		AgentUID:          10002,
		AgentGID:          10002,
		RequireDualUID:    true, // Non-root process without CAP_SETUID or AgentSupervisorSocket MUST fail closed!
		TrustedPublicKeys: []ed25519.PublicKey{kp.PublicKey},
		RequireSignature:  true,
		TokenIssuer:       tokIssuer,
		SchemaIsolator:    schemaIso,
	})
	defer sup.Close(context.Background())

	arc := buildScriptPackageBytes(t, kp, "ext-dualuid", true, "app_dualuid", "#!/bin/sh\nsleep 1\n")
	if _, err := sup.InstallFromStream(context.Background(), bytes.NewReader(arc), InstallOptions{AutoStart: false}); err != nil {
		t.Fatalf("InstallFromStream: %v", err)
	}
	if _, err := sup.Start(context.Background(), "ext-dualuid"); !errors.Is(err, ErrDualUIDViolation) {
		t.Fatalf("expected ErrDualUIDViolation on non-root RequireDualUID without supervisor socket, got %v", err)
	}
	// Verify rollback revoked the issued token and revoked app_dualuid PG login!
	if !tokIssuer.IsRevoked("tok-1") {
		t.Fatalf("expected issued wire token tok-1 to be rolled back on failed Start")
	}
	if len(schemaIso.revoked) != 1 || schemaIso.revoked[0] != "app_dualuid" {
		t.Fatalf("expected app_dualuid PG login revoked on failed Start, got %v", schemaIso.revoked)
	}
}

func openIsolatedSupervisorPG(t *testing.T) (*pgxpool.Pool, string) {
	t.Helper()
	var candidates []string
	for _, key := range []string{"TEST_DATABASE_URL", "FDBASE_DATABASE_URL", "DATABASE_URL"} {
		if v := strings.TrimSpace(os.Getenv(key)); v != "" {
			candidates = append(candidates, v)
		}
	}
	if len(candidates) == 0 {
		candidates = []string{"postgres://fdbase:fdbase_change_me@127.0.0.1:5435/fdbase?sslmode=disable"}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	var adminMgr *db.Manager
	var baseDSN string
	for _, cand := range candidates {
		m, err := db.NewManager(ctx, db.Config{PooledURL: cand, MinMaxConns: 4})
		if err != nil {
			continue
		}
		if err := m.Ping(ctx); err != nil {
			m.Close()
			continue
		}
		adminMgr = m
		baseDSN = cand
		break
	}
	if adminMgr == nil {
		t.Skip("PG17 unreachable; skipping real PG17 app_<slug> isolation test")
	}

	var rnd [6]byte
	_, _ = rand.Read(rnd[:])
	dbName := "fdbase_sup_" + hex.EncodeToString(rnd[:])
	if _, err := adminMgr.Pooled().Exec(ctx, fmt.Sprintf(`CREATE DATABASE %s`, dbName)); err != nil {
		adminMgr.Close()
		t.Fatalf("create db %s: %v", dbName, err)
	}
	t.Cleanup(func() {
		defer adminMgr.Close()
		cCtx, cCancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cCancel()
		_, _ = adminMgr.Pooled().Exec(cCtx, fmt.Sprintf(`DROP DATABASE IF EXISTS %s WITH (FORCE)`, dbName))
	})

	u, err := url.Parse(baseDSN)
	if err != nil {
		t.Fatalf("parse DSN: %v", err)
	}
	u.Path = "/" + dbName
	testDSN := u.String()
	testMgr, err := db.NewManager(ctx, db.Config{PooledURL: testDSN, MinMaxConns: 6})
	if err != nil {
		t.Fatalf("connect test db: %v", err)
	}
	t.Cleanup(testMgr.Close)
	if err := storage.Migrate(ctx, testMgr.Pooled()); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	return testMgr.Pooled(), testDSN
}

func TestSupervisor_AppSchemaLifecycleAndRealPG17Isolation(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell script test requires Unix")
	}
	pool, dsn := openIsolatedSupervisorPG(t)
	ctx := context.Background()

	authSvc := coreauth.NewService(pool, nil)
	boot, err := authSvc.Bootstrap(ctx, coreauth.BootstrapInput{
		OrgName:     "Supervisor PG Org",
		Username:    "supowner",
		DisplayName: "Owner",
		Password:    "StrongPass!1234",
	})
	if err != nil {
		t.Fatalf("Bootstrap: %v", err)
	}
	ownerCtx := coreauth.WithPrincipal(ctx, coreauth.Principal{
		User:   boot.User,
		Org:    boot.Org,
		Scopes: []string{"*"},
	})

	// Derive a unique slug + schema pair so the plugin owns its schema (`ext-sup-<hex>` -> `app_sup_<hex>`).
	var rnd [4]byte
	_, _ = rand.Read(rnd[:])
	suffix := hex.EncodeToString(rnd[:])
	pluginSlug := "ext-sup-" + suffix
	schemaName := "app_sup_" + suffix
	roleName := "role_" + schemaName
	t.Cleanup(func() {
		cCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_, _ = pool.Exec(cCtx, fmt.Sprintf(`DROP SCHEMA IF EXISTS %s CASCADE`, schemaName))
		_, _ = pool.Exec(cCtx, fmt.Sprintf(`DROP ROLE IF EXISTS %s`, roleName))
	})

	kp, err := fitout.GenerateKeyPair()
	if err != nil {
		t.Fatalf("GenerateKeyPair: %v", err)
	}
	ovStore := overlay.NewStore(pool)
	pluginsDir := t.TempDir()
	sup := New(Config{
		PluginsDir:          pluginsDir,
		LocalExecEnabled:    true,
		RequireDualUID:      false,
		HostDatabaseURL:     dsn,
		TrustedPublicKeys:   []ed25519.PublicKey{kp.PublicKey},
		RequireSignature:    true,
		TokenIssuer:         NewAuthTokenIssuer(authSvc),
		SchemaIsolator:      NewPGSchemaIsolator(ovStore, pool, dsn),
		GracefulStopTimeout: 300 * time.Millisecond,
		HealthStartupGrace:  time.Hour,
	})
	defer sup.Close(ownerCtx)

	script := `#!/bin/sh
printf "%s\n%s\n" "$FDBASE_PLUGIN_TOKEN" "$FDBASE_PLUGIN_DATABASE_URL" > "$FDBASE_PLUGIN_DATA_DIR/injected.txt"
sleep 30
`
	arc := buildScriptPackageBytes(t, kp, pluginSlug, true, schemaName, script)
	st, err := sup.InstallFromStream(ownerCtx, bytes.NewReader(arc), InstallOptions{AutoStart: true})
	if err != nil {
		t.Fatalf("InstallFromStream(AutoStart): %v", err)
	}
	if st.SchemaName != schemaName || st.SchemaRole != roleName {
		t.Fatalf("expected schema=%s role=%s, got %+v", schemaName, roleName, st)
	}

	injected := waitForFileContent(t, filepath.Join(pluginsDir, pluginSlug, "runtime", "data", "injected.txt"), 3*time.Second)
	lines := strings.Split(strings.TrimSpace(injected), "\n")
	if len(lines) != 2 {
		t.Fatalf("expected 2 injected lines (token + dsn), got %q", injected)
	}
	wireToken := strings.TrimSpace(lines[0])
	scopedDSN := strings.TrimSpace(lines[1])
	if scopedDSN == dsn {
		t.Fatal("SECURITY VIOLATION: plugin received host DATABASE_URL instead of scoped role DSN")
	}

	// 1. Verify issued Wire Token authenticates cleanly with exact `ext:manage:<slug>` scope.
	tokPrincipal, err := authSvc.AuthenticateAPIToken(ctx, wireToken)
	if err != nil {
		t.Fatalf("AuthenticateAPIToken(issued): %v", err)
	}
	if len(tokPrincipal.Scopes) != 1 || tokPrincipal.Scopes[0] != "ext:manage:"+pluginSlug {
		t.Fatalf("unexpected wire token scopes: %+v", tokPrincipal.Scopes)
	}

	// 2. Connect to PG17 with the memory-injected SCRAM-SHA-256 scoped DSN.
	scopedPool, err := pgxpool.New(ctx, scopedDSN)
	if err != nil {
		t.Fatalf("pgxpool.New(scopedDSN): %v", err)
	}
	defer scopedPool.Close()

	var whoami string
	if err := scopedPool.QueryRow(ctx, `SELECT current_user`).Scan(&whoami); err != nil {
		t.Fatalf("scoped role login failed: %v", err)
	}
	if whoami != roleName {
		t.Fatalf("current_user = %q, want %q", whoami, roleName)
	}

	// 3. Negative PG17 isolation assertions: MUST NOT read public.users or public.audit_logs!
	var dummyCount int
	if err := scopedPool.QueryRow(ctx, `SELECT count(*) FROM public.users`).Scan(&dummyCount); err == nil {
		t.Fatalf("SECURITY VIOLATION: %s was allowed to SELECT public.users (count=%d)", roleName, dummyCount)
	}
	if err := scopedPool.QueryRow(ctx, `SELECT count(*) FROM public.audit_logs`).Scan(&dummyCount); err == nil {
		t.Fatalf("SECURITY VIOLATION: %s was allowed to SELECT public.audit_logs (count=%d)", roleName, dummyCount)
	}

	// 4. Positive isolation assertion: CAN create & write tables inside its own app_<slug> schema.
	if _, err := scopedPool.Exec(ctx, `CREATE TABLE IF NOT EXISTS records (id INT PRIMARY KEY, label TEXT NOT NULL)`); err != nil {
		t.Fatalf("create table in %s: %v", schemaName, err)
	}
	if _, err := scopedPool.Exec(ctx, `INSERT INTO records (id, label) VALUES (1, 'preserved-row')`); err != nil {
		t.Fatalf("insert row in %s: %v", schemaName, err)
	}
	scopedPool.Close()

	// 5. Uninstall plugin -> Wire Token revoked, PG role NOLOGIN, AND app_<slug> data 100% preserved!
	if err := sup.Uninstall(ownerCtx, pluginSlug); err != nil {
		t.Fatalf("Uninstall: %v", err)
	}
	if _, err := authSvc.AuthenticateAPIToken(ctx, wireToken); err == nil {
		t.Fatal("SECURITY VIOLATION: revoked Wire Token still authenticated after Uninstall")
	}

	// Scoped role MUST NOT be able to log in after Uninstall (NOLOGIN).
	postPool, err := pgxpool.New(ctx, scopedDSN)
	if err == nil {
		defer postPool.Close()
		if pingErr := postPool.Ping(ctx); pingErr == nil {
			t.Fatalf("SECURITY VIOLATION: %s still allowed to login after Uninstall", roleName)
		}
	}

	// Data inside app_<slug>.records MUST still be intact (zero DROP TABLE / zero DROP SCHEMA)!
	var preserved string
	if err := pool.QueryRow(ctx, fmt.Sprintf(`SELECT label FROM %s.records WHERE id = 1`, schemaName)).Scan(&preserved); err != nil {
		t.Fatalf("expected %s.records row to be preserved after Uninstall: %v", schemaName, err)
	}
	if preserved != "preserved-row" {
		t.Fatalf("preserved row = %q, want %q", preserved, "preserved-row")
	}
}

func TestSupervisor_CrossPluginSchemaHijackHardRejected(t *testing.T) {
	kp, err := fitout.GenerateKeyPair()
	if err != nil {
		t.Fatalf("GenerateKeyPair: %v", err)
	}
	schemaIso := &mockSchemaIsolator{}
	pluginsDir := t.TempDir()
	sup := New(Config{
		PluginsDir:        pluginsDir,
		LocalExecEnabled:  true,
		TrustedPublicKeys: []ed25519.PublicKey{kp.PublicKey},
		RequireSignature:  true,
		SchemaIsolator:    schemaIso,
	})
	defer sup.Close(context.Background())

	// 1. Pure ownership validator checks: ext-demo may use app_ext_demo or app_demo, NEVER app_victim.
	if got, err := ValidateAppSchemaOwnership("ext-demo", ""); err != nil || got != "app_ext_demo" {
		t.Fatalf("default ext-demo schema = (%q, %v), want (app_ext_demo, nil)", got, err)
	}
	if got, err := ValidateAppSchemaOwnership("ext-demo", "app_demo"); err != nil || got != "app_demo" {
		t.Fatalf("short ext-demo schema = (%q, %v), want (app_demo, nil)", got, err)
	}
	if _, err := ValidateAppSchemaOwnership("ext-evil", "app_victim"); !errors.Is(err, ErrInvalidManifest) {
		t.Fatalf("ext-evil claiming app_victim expected ErrInvalidManifest, got %v", err)
	}
	if _, err := ValidateAppSchemaOwnership("demo", "app_ext_demo"); !errors.Is(err, ErrInvalidManifest) {
		t.Fatalf("non-ext plugin claiming app_ext_demo expected ErrInvalidManifest, got %v", err)
	}

	// 2. Malicious package `ext-evil` declaring storage.schemaName="app_victim" MUST fail closed at install.
	evilArc := buildScriptPackageBytes(t, kp, "ext-evil", true, "app_victim", "#!/bin/sh\nsleep 1\n")
	if _, err := sup.InstallFromStream(context.Background(), bytes.NewReader(evilArc), InstallOptions{}); !errors.Is(err, ErrInvalidManifest) {
		t.Fatalf("ext-evil hijacking app_victim expected ErrInvalidManifest, got %v", err)
	}
	if _, exists := sup.Get("ext-evil"); exists {
		t.Fatal("rejected ext-evil must not be registered")
	}

	// 3. ProvisionOrRotateSchemaCredentials & RevokePluginSchemaLogin MUST also reject cross-plugin overrides.
	if _, err := sup.ProvisionOrRotateSchemaCredentials(context.Background(), "ext-evil", "app_victim"); !errors.Is(err, ErrInvalidManifest) {
		t.Fatalf("ProvisionOrRotateSchemaCredentials cross-plugin override expected ErrInvalidManifest, got %v", err)
	}
	if err := sup.RevokePluginSchemaLogin(context.Background(), "ext-evil", "app_victim"); !errors.Is(err, ErrInvalidManifest) {
		t.Fatalf("RevokePluginSchemaLogin cross-plugin override expected ErrInvalidManifest, got %v", err)
	}

	// 4. Schema collision between two distinct installed plugins (`demo` and `ext-demo` both claiming `app_demo`) MUST be rejected!
	demoArc := buildScriptPackageBytes(t, kp, "demo", true, "app_demo", "#!/bin/sh\nsleep 1\n")
	if _, err := sup.InstallFromStream(context.Background(), bytes.NewReader(demoArc), InstallOptions{}); err != nil {
		t.Fatalf("install demo(app_demo): %v", err)
	}
	extDemoConflictArc := buildScriptPackageBytes(t, kp, "ext-demo", true, "app_demo", "#!/bin/sh\nsleep 1\n")
	if _, err := sup.InstallFromStream(context.Background(), bytes.NewReader(extDemoConflictArc), InstallOptions{}); !errors.Is(err, ErrInvalidManifest) {
		t.Fatalf("conflicting ext-demo claiming demo's app_demo expected ErrInvalidManifest, got %v", err)
	}
	if _, err := sup.ProvisionOrRotateSchemaCredentials(context.Background(), "ext-demo", "app_demo"); !errors.Is(err, ErrInvalidManifest) {
		t.Fatalf("ProvisionOrRotateSchemaCredentials colliding with demo's app_demo expected ErrInvalidManifest, got %v", err)
	}
}

type blockingSchemaIsolator struct {
	mockSchemaIsolator
	enteredCh chan struct{}
	releaseCh chan struct{}
	respectCtx bool
}

func (b *blockingSchemaIsolator) ProvisionAppSchemaCredentials(ctx context.Context, target string) (*overlay.AppSchemaCredentials, error) {
	select {
	case b.enteredCh <- struct{}{}:
	default:
	}
	if b.respectCtx {
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-b.releaseCh:
		}
	} else {
		<-b.releaseCh
	}
	return b.mockSchemaIsolator.ProvisionAppSchemaCredentials(ctx, target)
}

func TestSupervisor_ConcurrentStartStopAndUninstall_ZeroOrphanAndRollback(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell script test requires Unix")
	}
	kp, err := fitout.GenerateKeyPair()
	if err != nil {
		t.Fatalf("GenerateKeyPair: %v", err)
	}

	// Subtest 1: Stop arrives while Start is blocked in SchemaIsolator (after Wire Token issued).
	// Even when SchemaIsolator ignores ctx cancellation and finishes provisioning, Start MUST detect
	// stopRequested, skip/kill process, and roll back BOTH Wire Token and app_<slug> PG LOGIN!
	t.Run("stop_during_inflight_start_rolls_back_all", func(t *testing.T) {
		tokIssuer := newMockTokenIssuer()
		blkIso := &blockingSchemaIsolator{
			enteredCh:  make(chan struct{}, 1),
			releaseCh:  make(chan struct{}),
			respectCtx: false, // force Start to observe completion AFTER Stop set stopRequested
		}
		pluginsDir := t.TempDir()
		sup := New(Config{
			PluginsDir:          pluginsDir,
			LocalExecEnabled:    true,
			TrustedPublicKeys:   []ed25519.PublicKey{kp.PublicKey},
			RequireSignature:    true,
			TokenIssuer:         tokIssuer,
			SchemaIsolator:      blkIso,
			GracefulStopTimeout: 200 * time.Millisecond,
		})
		defer sup.Close(context.Background())

		marker := filepath.Join(pluginsDir, "ext-race", "runtime", "data", "spawned.pid")
		arc := buildScriptPackageBytes(t, kp, "ext-race", true, "app_race", "#!/bin/sh\necho $$ > \"$FDBASE_PLUGIN_DATA_DIR/spawned.pid\"\nsleep 30\n")
		if _, err := sup.InstallFromStream(context.Background(), bytes.NewReader(arc), InstallOptions{}); err != nil {
			t.Fatalf("InstallFromStream: %v", err)
		}

		startErrCh := make(chan error, 1)
		go func() {
			_, sErr := sup.Start(context.Background(), "ext-race")
			startErrCh <- sErr
		}()

		<-blkIso.enteredCh

		stopDoneCh := make(chan error, 1)
		go func() {
			_, stErr := sup.Stop(context.Background(), "ext-race")
			stopDoneCh <- stErr
		}()

		// Give Stop a moment to mark stopRequested and wait on startDone, then release isolator.
		time.Sleep(40 * time.Millisecond)
		close(blkIso.releaseCh)

		if sErr := <-startErrCh; !errors.Is(sErr, context.Canceled) {
			t.Fatalf("Start interrupted by concurrent Stop expected context.Canceled, got %v", sErr)
		}
		if stErr := <-stopDoneCh; stErr != nil {
			t.Fatalf("concurrent Stop returned error: %v", stErr)
		}

		st, ok := sup.Get("ext-race")
		if !ok || st.State != StateStopped || st.PID != 0 || st.WireTokenID != "" {
			t.Fatalf("expected stopped status with 0 PID and cleared token, got (%+v, %v)", st, ok)
		}
		if !tokIssuer.IsRevoked("tok-1") {
			t.Fatal("expected Wire Token tok-1 to be revoked during concurrent Start/Stop rollback")
		}
		if len(blkIso.revoked) == 0 || blkIso.revoked[0] != "app_race" {
			t.Fatalf("expected app_race PG login revoked during concurrent Start/Stop rollback, got %v", blkIso.revoked)
		}
		if _, statErr := os.Stat(marker); statErr == nil {
			t.Fatal("process should NOT have spawned after Start was canceled before spawn")
		}
	})

	// Subtest 2: High-contention -race concurrent Start + Stop/Uninstall hammer with real processes
	// verifying 0 residual live PIDs and 100% token revocation after every cycle.
	t.Run("race_hammer_start_vs_stop_zero_orphans", func(t *testing.T) {
		tokIssuer := newMockTokenIssuer()
		schemaIso := &mockSchemaIsolator{}
		pluginsDir := t.TempDir()
		sup := New(Config{
			PluginsDir:          pluginsDir,
			LocalExecEnabled:    true,
			TrustedPublicKeys:   []ed25519.PublicKey{kp.PublicKey},
			RequireSignature:    true,
			TokenIssuer:         tokIssuer,
			SchemaIsolator:      schemaIso,
			GracefulStopTimeout: 150 * time.Millisecond,
			HealthStartupGrace:  time.Hour,
		})
		defer sup.Close(context.Background())

		arc := buildScriptPackageBytes(t, kp, "ext-hammer", true, "app_hammer", "#!/bin/sh\necho $$ >> \"$FDBASE_PLUGIN_DATA_DIR/all.pids\"\nsleep 30\n")
		if _, err := sup.InstallFromStream(context.Background(), bytes.NewReader(arc), InstallOptions{}); err != nil {
			t.Fatalf("InstallFromStream: %v", err)
		}

		for i := 0; i < 6; i++ {
			var wg sync.WaitGroup
			wg.Add(2)
			go func() {
				defer wg.Done()
				_, _ = sup.Start(context.Background(), "ext-hammer")
			}()
			go func() {
				defer wg.Done()
				time.Sleep(time.Duration(i*5) * time.Millisecond)
				_, _ = sup.Stop(context.Background(), "ext-hammer")
			}()
			wg.Wait()
			// Final Stop ensures quiescent state at end of each round.
			if _, err := sup.Stop(context.Background(), "ext-hammer"); err != nil {
				t.Fatalf("round %d final Stop: %v", i, err)
			}
			st, _ := sup.Get("ext-hammer")
			if st.State != StateStopped || st.PID != 0 {
				t.Fatalf("round %d expected stopped with PID=0, got %+v", i, st)
			}
		}

		// Verify every single PID ever recorded by the child is dead (0 orphan processes!).
		time.Sleep(50 * time.Millisecond)
		if raw, err := os.ReadFile(filepath.Join(pluginsDir, "ext-hammer", "runtime", "data", "all.pids")); err == nil {
			for _, line := range strings.Fields(string(raw)) {
				if pid, pErr := strconv.Atoi(line); pErr == nil && pid > 0 {
					if isProcessAlive(pid) {
						t.Fatalf("ORPHAN PROCESS DETECTED after concurrent Start/Stop hammer: pid=%d", pid)
					}
				}
			}
		}
		// Verify every issued token was revoked!
		tokIssuer.mu.Lock()
		for id := range tokIssuer.issued {
			if !tokIssuer.revoked[id] {
				tokIssuer.mu.Unlock()
				t.Fatalf("LEAKED WIRE TOKEN %s was not revoked after concurrent Start/Stop hammer", id)
			}
		}
		tokIssuer.mu.Unlock()
	})
}
