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
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fdbase/fdbase/server/internal/config"
	coreauth "github.com/fdbase/fdbase/server/internal/core/auth"
	coreops "github.com/fdbase/fdbase/server/internal/core/ops"
	"github.com/fdbase/fdbase/server/internal/ext/fitout"
	"github.com/fdbase/fdbase/server/internal/ext/overlay"
)

type systemMockTokenIssuer struct {
	mu           sync.Mutex
	seq          int
	userCalls    int
	systemCalls  int
	forcedScope  string
	issued       map[string]IssuedToken
	revoked      map[string]bool
	requireActor bool
}

func newSystemMockTokenIssuer() *systemMockTokenIssuer {
	return &systemMockTokenIssuer{
		issued:  make(map[string]IssuedToken),
		revoked: make(map[string]bool),
	}
}

func (m *systemMockTokenIssuer) IssuePluginToken(ctx context.Context, slug string) (IssuedToken, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.userCalls++
	if m.requireActor {
		if p, ok := coreauth.PrincipalFromContext(ctx); !ok || strings.TrimSpace(p.User.ID) == "" {
			return IssuedToken{}, ErrTokenIssuerUnavailable
		}
	}
	return m.issueLocked("user", slug), nil
}

func (m *systemMockTokenIssuer) IssueSystemPluginToken(_ context.Context, slug string) (IssuedToken, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.systemCalls++
	return m.issueLocked("sys", slug), nil
}

func (m *systemMockTokenIssuer) issueLocked(kind, slug string) IssuedToken {
	m.seq++
	id := fmt.Sprintf("%s-tok-%d", kind, m.seq)
	scope := "ext:manage:" + slug
	if m.forcedScope != "" {
		scope = m.forcedScope
	}
	tok := IssuedToken{
		ID:       id,
		RawToken: fmt.Sprintf("fdb_%s_secret_%s_%d", kind, slug, m.seq),
		Scope:    scope,
		IssuedAt: time.Now().UTC(),
	}
	m.issued[id] = tok
	return tok
}

func (m *systemMockTokenIssuer) RevokePluginToken(_ context.Context, tokenID string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.revoked[tokenID] = true
	return nil
}

func (m *systemMockTokenIssuer) stats() (userCalls, systemCalls int) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.userCalls, m.systemCalls
}

func (m *systemMockTokenIssuer) isRevoked(tokenID string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.revoked[tokenID]
}

func TestBuildLocalWireWSURL(t *testing.T) {
	cases := []struct {
		name string
		cfg  config.Config
		want string
	}{
		{
			name: "gateway http wins over port and public url",
			cfg: config.Config{
				GatewayURL: "http://fdbase:8080",
				Port:       "8080",
				PublicURL:  "https://public.example.com",
			},
			want: "ws://fdbase:8080/api/v1/ext/wire/ws",
		},
		{
			name: "gateway https converts to wss",
			cfg: config.Config{
				GatewayURL: "https://fdbase.internal:8443/",
				Port:       "8080",
			},
			want: "wss://fdbase.internal:8443/api/v1/ext/wire/ws",
		},
		{
			name: "gateway preserves base path prefix",
			cfg: config.Config{
				GatewayURL: "https://gw.example.com/fdbase/",
				Port:       "8080",
			},
			want: "wss://gw.example.com/fdbase/api/v1/ext/wire/ws",
		},
		{
			name: "gateway already containing ws path is idempotent and strips query/fragment",
			cfg: config.Config{
				GatewayURL: "wss://fdbase:8443/prefix/api/v1/ext/wire/ws?slug=hijack#frag",
				Port:       "8080",
			},
			want: "wss://fdbase:8443/prefix/api/v1/ext/wire/ws",
		},
		{
			name: "gateway with ws scheme accepted",
			cfg: config.Config{
				GatewayURL: "ws://fdbase:8080",
			},
			want: "ws://fdbase:8080/api/v1/ext/wire/ws",
		},
		{
			name: "gateway with embedded userinfo rejected and falls back to port",
			cfg: config.Config{
				GatewayURL: "http://admin:secret@fdbase:8080",
				Port:       "9090",
			},
			want: "ws://127.0.0.1:9090/api/v1/ext/wire/ws",
		},
		{
			name: "gateway with unsupported scheme rejected and falls back to port",
			cfg: config.Config{
				GatewayURL: "ftp://fdbase:8080",
				Port:       "8081",
			},
			want: "ws://127.0.0.1:8081/api/v1/ext/wire/ws",
		},
		{
			name: "gateway with path traversal rejected and falls back to port",
			cfg: config.Config{
				GatewayURL: "http://fdbase:8080/../secret",
				Port:       "8082",
			},
			want: "ws://127.0.0.1:8082/api/v1/ext/wire/ws",
		},
		{
			name: "gateway with newline injection rejected and falls back to port",
			cfg: config.Config{
				GatewayURL: "http://fdbase:8080\r\nX-Inject: 1",
				Port:       "8083",
			},
			want: "ws://127.0.0.1:8083/api/v1/ext/wire/ws",
		},
		{
			name: "port with leading colon normalized when gateway unset",
			cfg: config.Config{
				Port: ":7070",
			},
			want: "ws://127.0.0.1:7070/api/v1/ext/wire/ws",
		},
		{
			name: "public url fallback when gateway and port unset",
			cfg: config.Config{
				PublicURL: "https://hub.example.com",
			},
			want: "wss://hub.example.com/api/v1/ext/wire/ws",
		},
		{
			name: "default fallback when all unset or invalid",
			cfg: config.Config{
				GatewayURL: "javascript:alert(1)",
				Port:       "not-a-port",
				PublicURL:  "file:///etc/passwd",
			},
			want: "ws://127.0.0.1:8080/api/v1/ext/wire/ws",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := buildLocalWireWSURL(tc.cfg)
			if got != tc.want {
				t.Fatalf("buildLocalWireWSURL(%+v) = %q, want %q", tc.cfg, got, tc.want)
			}
		})
	}
}

func TestNewFromHost_SocketRoutingAndGatewayURL(t *testing.T) {
	supDedicated := NewFromHost(HostOptions{
		Cfg: config.Config{
			DataDir:                t.TempDir(),
			Port:                   "8080",
			GatewayURL:             "http://fdbase:8080",
			AgentSupervisorSocket:  "/data/runtime/supervisor/agent-supervisor.sock",
			PluginSupervisorSocket: "/data/runtime/supervisor/plugin-supervisor.sock",
		},
	})
	if supDedicated.cfg.WireURL != "ws://fdbase:8080/api/v1/ext/wire/ws" {
		t.Fatalf("WireURL = %q, want ws://fdbase:8080/api/v1/ext/wire/ws", supDedicated.cfg.WireURL)
	}
	if got := supDedicated.cfg.effectiveSupervisorSocket(); got != "/data/runtime/supervisor/plugin-supervisor.sock" {
		t.Fatalf("effectiveSupervisorSocket() = %q, want plugin socket", got)
	}

	supFallback := NewFromHost(HostOptions{
		Cfg: config.Config{
			DataDir:               t.TempDir(),
			Port:                  "8080",
			AgentSupervisorSocket: "/data/runtime/supervisor/agent-supervisor.sock",
		},
	})
	if got := supFallback.cfg.effectiveSupervisorSocket(); got != "/data/runtime/supervisor/agent-supervisor.sock" {
		t.Fatalf("effectiveSupervisorSocket() fallback = %q, want agent socket", got)
	}
}

func TestSupervisor_RestoreFromDisk_RestartRecoveryAndIdempotency(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell script test requires Unix")
	}

	kp, err := fitout.GenerateKeyPair()
	if err != nil {
		t.Fatalf("GenerateKeyPair: %v", err)
	}

	pluginsDir := t.TempDir()
	tokIssuer1 := newSystemMockTokenIssuer()
	schemaIso1 := &mockSchemaIsolator{}

	sup1 := New(Config{
		PluginsDir:          pluginsDir,
		LocalExecEnabled:    true,
		RequireDualUID:      false,
		WireURL:             "ws://fdbase:8080/api/v1/ext/wire/ws",
		TrustedPublicKeys:   []ed25519.PublicKey{kp.PublicKey},
		RequireSignature:    true,
		TokenIssuer:         tokIssuer1,
		SchemaIsolator:      schemaIso1,
		GracefulStopTimeout: 200 * time.Millisecond,
		HealthStartupGrace:  time.Hour,
	})

	script := `#!/bin/sh
printf "%s\n%s\n%s\n" "$FDBASE_WIRE_URL" "$FDBASE_PLUGIN_TOKEN" "$FDBASE_PLUGIN_DATABASE_URL" > "$FDBASE_PLUGIN_DATA_DIR/boot.txt"
sleep 30
`
	runArc := buildScriptPackageBytes(t, kp, "ext-running", true, "app_running", script)
	stopArc := buildScriptPackageBytes(t, kp, "ext-stopped", false, "", script)

	stRun, err := sup1.InstallFromStream(context.Background(), bytes.NewReader(runArc), InstallOptions{AutoStart: true})
	if err != nil {
		t.Fatalf("InstallFromStream(ext-running): %v", err)
	}
	if stRun.State != StateRunning || stRun.PID <= 0 {
		t.Fatalf("ext-running initial state = %+v, want running", stRun)
	}
	firstPID := stRun.PID

	if _, err := sup1.InstallFromStream(context.Background(), bytes.NewReader(stopArc), InstallOptions{AutoStart: true}); err != nil {
		t.Fatalf("InstallFromStream(ext-stopped): %v", err)
	}
	if _, err := sup1.Stop(context.Background(), "ext-stopped"); err != nil {
		t.Fatalf("Stop(ext-stopped): %v", err)
	}

	// Verify installed.json carries desired_state and file_checksums with zero leaked secrets.
	metaRaw, err := os.ReadFile(filepath.Join(pluginsDir, "ext-running", "installed.json"))
	if err != nil {
		t.Fatalf("read installed.json: %v", err)
	}
	if strings.Contains(string(metaRaw), "fdb_user_secret") || strings.Contains(string(metaRaw), "scram_secret_pw") {
		t.Fatalf("SECURITY VIOLATION: secret leaked into installed.json: %s", metaRaw)
	}
	var meta persistedInstallMeta
	if err := json.Unmarshal(metaRaw, &meta); err != nil {
		t.Fatalf("unmarshal installed.json: %v", err)
	}
	if meta.DesiredState != StateRunning {
		t.Fatalf("ext-running desired_state = %q, want %q", meta.DesiredState, StateRunning)
	}
	if len(meta.FileChecksums) == 0 {
		t.Fatalf("expected non-empty file_checksums in installed.json")
	}

	// Simulate graceful control-plane shutdown: Close stops processes, revokes token & PG login,
	// while PRESERVING desired_state="running" on disk for restart recovery.
	if err := sup1.Close(context.Background()); err != nil {
		t.Fatalf("sup1.Close: %v", err)
	}
	if isProcessAlive(firstPID) {
		t.Fatalf("expected firstPID %d to be stopped after Close", firstPID)
	}
	if !tokIssuer1.isRevoked(stRun.WireTokenID) {
		t.Fatalf("expected token %s revoked on Close", stRun.WireTokenID)
	}

	// Remove boot marker before simulating fresh control-plane process boot.
	bootMarker := filepath.Join(pluginsDir, "ext-running", "runtime", "data", "boot.txt")
	_ = os.Remove(bootMarker)

	tokIssuer2 := newSystemMockTokenIssuer()
	tokIssuer2.requireActor = true // Proves RestoreFromDisk uses headless IssueSystemPluginToken, NOT HTTP Principal!
	schemaIso2 := &mockSchemaIsolator{}
	sup2 := New(Config{
		PluginsDir:          pluginsDir,
		LocalExecEnabled:    true,
		RequireDualUID:      false,
		WireURL:             "ws://fdbase:8080/api/v1/ext/wire/ws",
		TrustedPublicKeys:   []ed25519.PublicKey{kp.PublicKey},
		RequireSignature:    true,
		TokenIssuer:         tokIssuer2,
		SchemaIsolator:      schemaIso2,
		GracefulStopTimeout: 200 * time.Millisecond,
		HealthStartupGrace:  time.Hour,
	})
	defer sup2.Close(context.Background())

	if err := sup2.RestoreFromDisk(context.Background()); err != nil {
		t.Fatalf("sup2.RestoreFromDisk: %v", err)
	}

	restoredRun, ok := sup2.Get("ext-running")
	if !ok || restoredRun.State != StateRunning || restoredRun.PID <= 0 {
		t.Fatalf("expected ext-running restored & running, got (%+v, %v)", restoredRun, ok)
	}
	if restoredRun.WireTokenScope != "ext:manage:ext-running" {
		t.Fatalf("restored WireTokenScope = %q, want ext:manage:ext-running", restoredRun.WireTokenScope)
	}
	userCalls, sysCalls := tokIssuer2.stats()
	if userCalls != 0 || sysCalls != 1 {
		t.Fatalf("token issuer calls = (user=%d, system=%d), want (0, 1)", userCalls, sysCalls)
	}
	if len(schemaIso2.provisioned) != 1 || schemaIso2.provisioned[0] != "app_running" {
		t.Fatalf("expected app_running PG login re-provisioned on restore, got %v", schemaIso2.provisioned)
	}

	bootOut := waitForFileContent(t, bootMarker, 3*time.Second)
	lines := strings.Split(strings.TrimSpace(bootOut), "\n")
	if len(lines) != 3 {
		t.Fatalf("expected 3 boot lines, got %q", bootOut)
	}
	if lines[0] != "ws://fdbase:8080/api/v1/ext/wire/ws" {
		t.Fatalf("restored FDBASE_WIRE_URL = %q, want ws://fdbase:8080/api/v1/ext/wire/ws", lines[0])
	}
	if !strings.HasPrefix(lines[1], "fdb_sys_secret_ext-running_") {
		t.Fatalf("restored FDBASE_PLUGIN_TOKEN = %q, want headless system token", lines[1])
	}
	if !strings.Contains(lines[2], "role_app_running") {
		t.Fatalf("restored FDBASE_PLUGIN_DATABASE_URL = %q, want scoped role_app_running DSN", lines[2])
	}

	restoredStop, ok := sup2.Get("ext-stopped")
	if !ok || restoredStop.State != StateStopped || restoredStop.PID != 0 {
		t.Fatalf("expected ext-stopped loaded as stopped with PID 0, got (%+v, %v)", restoredStop, ok)
	}

	// Idempotency check: calling RestoreFromDisk a second time must NOT duplicate spawns or tokens.
	if err := sup2.RestoreFromDisk(context.Background()); err != nil {
		t.Fatalf("second RestoreFromDisk: %v", err)
	}
	afterSecond, _ := sup2.Get("ext-running")
	if afterSecond.PID != restoredRun.PID {
		t.Fatalf("expected idempotent PID %d, got %d", restoredRun.PID, afterSecond.PID)
	}
	userCalls, sysCalls = tokIssuer2.stats()
	if userCalls != 0 || sysCalls != 1 {
		t.Fatalf("expected idempotent token calls (0, 1), got (%d, %d)", userCalls, sysCalls)
	}
}

func TestSupervisor_RestoreFromDisk_CorruptAndTamperedIsolation(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell script test requires Unix")
	}

	kp, err := fitout.GenerateKeyPair()
	if err != nil {
		t.Fatalf("GenerateKeyPair: %v", err)
	}

	pluginsDir := t.TempDir()
	sup1 := New(Config{
		PluginsDir:          pluginsDir,
		LocalExecEnabled:    true,
		RequireDualUID:      false,
		TrustedPublicKeys:   []ed25519.PublicKey{kp.PublicKey},
		RequireSignature:    true,
		TokenIssuer:         newSystemMockTokenIssuer(),
		GracefulStopTimeout: 200 * time.Millisecond,
		HealthStartupGrace:  time.Hour,
	})

	goodArc := buildScriptPackageBytes(t, kp, "ext-good", false, "", "#!/bin/sh\nsleep 30\n")
	tamperedArc := buildScriptPackageBytes(t, kp, "ext-tampered", false, "", "#!/bin/sh\nsleep 30\n")

	if _, err := sup1.InstallFromStream(context.Background(), bytes.NewReader(goodArc), InstallOptions{AutoStart: true}); err != nil {
		t.Fatalf("install ext-good: %v", err)
	}
	if _, err := sup1.InstallFromStream(context.Background(), bytes.NewReader(tamperedArc), InstallOptions{AutoStart: true}); err != nil {
		t.Fatalf("install ext-tampered: %v", err)
	}
	if err := sup1.Close(context.Background()); err != nil {
		t.Fatalf("sup1.Close: %v", err)
	}

	// 1. Tamper with ext-tampered's extracted binary on disk.
	tamperedBin := filepath.Join(pluginsDir, "ext-tampered", "current", "bin", "ext-tampered")
	if err := os.WriteFile(tamperedBin, []byte("#!/bin/sh\necho pwned\nsleep 30\n"), 0o755); err != nil {
		t.Fatalf("tamper binary: %v", err)
	}

	// 2. Plant a corrupt installed.json plugin directory.
	corruptDir := filepath.Join(pluginsDir, "ext-corrupt")
	if err := os.MkdirAll(corruptDir, 0o750); err != nil {
		t.Fatalf("mkdir ext-corrupt: %v", err)
	}
	if err := os.WriteFile(filepath.Join(corruptDir, "installed.json"), []byte("{not-json"), 0o640); err != nil {
		t.Fatalf("write corrupt installed.json: %v", err)
	}

	// 3. Plant an unsigned plugin when RequireSignature=true.
	unsignedDir := filepath.Join(pluginsDir, "ext-unsigned")
	if err := os.MkdirAll(filepath.Join(unsignedDir, "current"), 0o750); err != nil {
		t.Fatalf("mkdir ext-unsigned: %v", err)
	}
	unsignedMeta, _ := json.Marshal(persistedInstallMeta{
		Slug:              "ext-unsigned",
		Version:           "1.0.0",
		PlatformOS:        runtime.GOOS,
		PlatformArch:      runtime.GOARCH,
		EntrypointRel:     "bin/ext-unsigned",
		SignatureVerified: false,
		DesiredState:      StateRunning,
	})
	if err := os.WriteFile(filepath.Join(unsignedDir, "installed.json"), unsignedMeta, 0o640); err != nil {
		t.Fatalf("write unsigned installed.json: %v", err)
	}

	// 4. Plant a symlinked plugin directory (must be skipped safely).
	if err := os.Symlink(filepath.Join(pluginsDir, "ext-good"), filepath.Join(pluginsDir, "ext-symlink")); err != nil {
		t.Fatalf("symlink: %v", err)
	}

	sup2 := New(Config{
		PluginsDir:          pluginsDir,
		LocalExecEnabled:    true,
		RequireDualUID:      false,
		TrustedPublicKeys:   []ed25519.PublicKey{kp.PublicKey},
		RequireSignature:    true,
		TokenIssuer:         newSystemMockTokenIssuer(),
		GracefulStopTimeout: 200 * time.Millisecond,
		HealthStartupGrace:  time.Hour,
	})
	defer sup2.Close(context.Background())

	restoreErr := sup2.RestoreFromDisk(context.Background())
	if restoreErr == nil {
		t.Fatal("expected RestoreFromDisk to report errors for tampered/corrupt/unsigned plugins")
	}
	if !errors.Is(restoreErr, ErrChecksumMismatch) {
		t.Fatalf("expected ErrChecksumMismatch for tampered plugin, got: %v", restoreErr)
	}
	if !errors.Is(restoreErr, ErrSignatureRequired) {
		t.Fatalf("expected ErrSignatureRequired for unsigned plugin, got: %v", restoreErr)
	}

	// Healthy ext-good MUST still recover cleanly despite sibling failures!
	goodSt, ok := sup2.Get("ext-good")
	if !ok || goodSt.State != StateRunning || goodSt.PID <= 0 {
		t.Fatalf("expected ext-good to remain healthy & running, got (%+v, %v)", goodSt, ok)
	}
	for _, badSlug := range []string{"ext-tampered", "ext-corrupt", "ext-unsigned", "ext-symlink"} {
		if _, exists := sup2.Get(badSlug); exists {
			t.Fatalf("expected bad plugin %q NOT to be loaded", badSlug)
		}
	}
}

func TestSupervisor_OverbroadWireTokenScopeRejectedAndRevoked(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell script test requires Unix")
	}
	kp, err := fitout.GenerateKeyPair()
	if err != nil {
		t.Fatalf("GenerateKeyPair: %v", err)
	}
	badIssuer := newSystemMockTokenIssuer()
	badIssuer.forcedScope = "*" // Overbroad wildcard scope MUST be rejected and revoked!

	sup := New(Config{
		PluginsDir:          t.TempDir(),
		LocalExecEnabled:    true,
		RequireDualUID:      false,
		TrustedPublicKeys:   []ed25519.PublicKey{kp.PublicKey},
		RequireSignature:    true,
		TokenIssuer:         badIssuer,
		GracefulStopTimeout: 200 * time.Millisecond,
	})
	defer sup.Close(context.Background())

	arc := buildScriptPackageBytes(t, kp, "ext-strict-scope", false, "", "#!/bin/sh\nsleep 30\n")
	if _, err := sup.InstallFromStream(context.Background(), bytes.NewReader(arc), InstallOptions{AutoStart: true}); !errors.Is(err, ErrTokenIssuerUnavailable) {
		t.Fatalf("expected ErrTokenIssuerUnavailable on overbroad token scope, got %v", err)
	}
	if !badIssuer.isRevoked("user-tok-1") {
		t.Fatal("expected overbroad token to be immediately revoked on rollback")
	}
}

func TestAuthTokenIssuer_SystemTokenGuards(t *testing.T) {
	// Reject invalid/wildcard slugs before touching auth service.
	issuer := &AuthTokenIssuer{
		Auth: &coreauth.Service{},
		SystemActorResolver: func(context.Context) (coreauth.User, error) {
			return coreauth.User{ID: "u1", OrgID: "o1", Role: coreauth.RoleOwner, Status: coreauth.StatusActive}, nil
		},
	}
	for _, badSlug := range []string{"", "*", "ext-*", "ext:admin", "../evil", "EXT-UPPER", "ext foo"} {
		if _, err := issuer.IssueSystemPluginToken(context.Background(), badSlug); !errors.Is(err, ErrInvalidManifest) {
			t.Fatalf("IssueSystemPluginToken(%q) err = %v, want ErrInvalidManifest", badSlug, err)
		}
	}

	// Reject non-owner/admin system actor.
	memberIssuer := &AuthTokenIssuer{
		Auth: &coreauth.Service{},
		SystemActorResolver: func(context.Context) (coreauth.User, error) {
			return coreauth.User{ID: "u2", OrgID: "o1", Role: coreauth.RoleMember, Status: coreauth.StatusActive}, nil
		},
	}
	if _, err := memberIssuer.IssueSystemPluginToken(context.Background(), "ext-demo"); !errors.Is(err, ErrTokenIssuerUnavailable) {
		t.Fatalf("member system actor err = %v, want ErrTokenIssuerUnavailable", err)
	}

	// Reject disabled owner system actor.
	disabledIssuer := &AuthTokenIssuer{
		Auth: &coreauth.Service{},
		SystemActorResolver: func(context.Context) (coreauth.User, error) {
			return coreauth.User{ID: "u3", OrgID: "o1", Role: coreauth.RoleOwner, Status: coreauth.StatusDisabled}, nil
		},
	}
	if _, err := disabledIssuer.IssueSystemPluginToken(context.Background(), "ext-demo"); !errors.Is(err, ErrTokenIssuerUnavailable) {
		t.Fatalf("disabled system actor err = %v, want ErrTokenIssuerUnavailable", err)
	}
}

func TestAuthTokenIssuer_HeadlessSystemTokenAndRestore_RealPG17(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell script test requires Unix")
	}
	pool, dsn := openIsolatedSupervisorPG(t)
	ctx := context.Background()

	authSvc := coreauth.NewService(pool, nil)
	auditSvc := coreops.NewAuditService(pool)
	boot, err := authSvc.Bootstrap(ctx, coreauth.BootstrapInput{
		OrgName:     "Headless Recovery Org",
		Username:    "bootowner",
		DisplayName: "Boot Owner",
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

	// 1. Direct headless IssueSystemPluginToken test (zero HTTP Principal in context!).
	issuer := NewAuthTokenIssuer(authSvc).WithPool(pool).WithAudit(auditSvc)
	sysTok, err := issuer.IssueSystemPluginToken(context.Background(), "ext-headless-check")
	if err != nil {
		t.Fatalf("IssueSystemPluginToken: %v", err)
	}
	if sysTok.Scope != "ext:manage:ext-headless-check" || sysTok.RawToken == "" {
		t.Fatalf("unexpected headless system token: %+v", sysTok)
	}
	principal, err := authSvc.AuthenticateAPIToken(ctx, sysTok.RawToken)
	if err != nil {
		t.Fatalf("AuthenticateAPIToken(system token): %v", err)
	}
	if len(principal.Scopes) != 1 || principal.Scopes[0] != "ext:manage:ext-headless-check" {
		t.Fatalf("system token scopes = %+v, want strictly [ext:manage:ext-headless-check]", principal.Scopes)
	}

	// Verify immutable audit log recorded headless issuance without leaking raw token.
	auditRes, err := auditSvc.List(ctx, coreops.AuditListFilter{OrgID: boot.Org.ID, Action: "ext.supervisor.system_token_issued", Limit: 10})
	if err != nil {
		t.Fatalf("auditSvc.List: %v", err)
	}
	if len(auditRes.Items) == 0 {
		t.Fatal("expected audit log entry for ext.supervisor.system_token_issued")
	}
	detailRaw, _ := json.Marshal(auditRes.Items[0].Detail)
	if strings.Contains(string(detailRaw), sysTok.RawToken) {
		t.Fatal("SECURITY VIOLATION: raw system wire token leaked into audit_logs detail")
	}

	// Headless revocation (no HTTP Principal in context) must invalidate the token.
	if err := issuer.RevokePluginToken(context.Background(), sysTok.ID); err != nil {
		t.Fatalf("RevokePluginToken(headless): %v", err)
	}
	if _, err := authSvc.AuthenticateAPIToken(ctx, sysTok.RawToken); err == nil {
		t.Fatal("expected revoked system token to fail authentication")
	}

	// 2. End-to-end restart recovery with real PG17 app_<slug> schema + headless token!
	var rnd [4]byte
	_, _ = rand.Read(rnd[:])
	suffix := hex.EncodeToString(rnd[:])
	pluginSlug := "ext-rec-" + suffix
	schemaName := "app_rec_" + suffix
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

	makeSup := func() *PluginProcessSupervisor {
		return New(Config{
			PluginsDir:          pluginsDir,
			LocalExecEnabled:    true,
			RequireDualUID:      false,
			WireURL:             "ws://fdbase:8080/api/v1/ext/wire/ws",
			HostDatabaseURL:     dsn,
			TrustedPublicKeys:   []ed25519.PublicKey{kp.PublicKey},
			RequireSignature:    true,
			TokenIssuer:         NewAuthTokenIssuer(authSvc).WithPool(pool).WithAudit(auditSvc),
			SchemaIsolator:      NewPGSchemaIsolator(ovStore, pool, dsn),
			GracefulStopTimeout: 300 * time.Millisecond,
			HealthStartupGrace:  time.Hour,
		})
	}

	script := `#!/bin/sh
printf "%s\n%s\n" "$FDBASE_PLUGIN_TOKEN" "$FDBASE_PLUGIN_DATABASE_URL" > "$FDBASE_PLUGIN_DATA_DIR/recovered.txt"
sleep 30
`
	sup1 := makeSup()
	arc := buildScriptPackageBytes(t, kp, pluginSlug, true, schemaName, script)
	if _, err := sup1.InstallFromStream(ownerCtx, bytes.NewReader(arc), InstallOptions{AutoStart: true}); err != nil {
		t.Fatalf("sup1 InstallFromStream: %v", err)
	}
	marker := filepath.Join(pluginsDir, pluginSlug, "runtime", "data", "recovered.txt")
	_ = waitForFileContent(t, marker, 3*time.Second)
	if err := sup1.Close(ownerCtx); err != nil {
		t.Fatalf("sup1.Close: %v", err)
	}
	_ = os.Remove(marker)

	// Fresh supervisor restores plugin headlessly without any HTTP user principal!
	sup2 := makeSup()
	defer sup2.Close(context.Background())
	if err := sup2.RestoreFromDisk(context.Background()); err != nil {
		t.Fatalf("sup2.RestoreFromDisk: %v", err)
	}

	recovered := waitForFileContent(t, marker, 3*time.Second)
	parts := strings.Split(strings.TrimSpace(recovered), "\n")
	if len(parts) != 2 {
		t.Fatalf("expected 2 recovered lines, got %q", recovered)
	}
	recPrincipal, err := authSvc.AuthenticateAPIToken(ctx, strings.TrimSpace(parts[0]))
	if err != nil {
		t.Fatalf("AuthenticateAPIToken(recovered): %v", err)
	}
	if len(recPrincipal.Scopes) != 1 || recPrincipal.Scopes[0] != "ext:manage:"+pluginSlug {
		t.Fatalf("recovered scopes = %+v, want [ext:manage:%s]", recPrincipal.Scopes, pluginSlug)
	}

	// Verify restored PG17 scoped role has LOGIN re-enabled and still cannot touch public.users.
	recPool, err := pgxpool.New(ctx, strings.TrimSpace(parts[1]))
	if err != nil {
		t.Fatalf("pgxpool.New(recovered DSN): %v", err)
	}
	defer recPool.Close()
	var whoami string
	if err := recPool.QueryRow(ctx, `SELECT current_user`).Scan(&whoami); err != nil || whoami != roleName {
		t.Fatalf("recovered current_user = (%q, %v), want %q", whoami, err, roleName)
	}
	var dummy int
	if err := recPool.QueryRow(ctx, `SELECT count(*) FROM public.users`).Scan(&dummy); err == nil {
		t.Fatalf("SECURITY VIOLATION: restored %s was allowed to SELECT public.users", roleName)
	}
}
