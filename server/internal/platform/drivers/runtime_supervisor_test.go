package drivers

import (
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestProcessRuntimeNonRootDualUIDFailClosedAndDevNoEPERM(t *testing.T) {
	if runtime.GOOS == "windows" || os.Geteuid() == 0 {
		t.Skip("non-root unix test")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	// 1. Production RequireDualUID=true from non-root without CAP_SETUID must fail closed
	//    with ErrDualUIDViolation instead of raw kernel EPERM.
	rt := NewProcessRuntime(10002, 10002)
	cfgStrict := DefaultProcessConfig("/bin/sh", []string{"-c", "echo hi"}, t.TempDir())
	cfgStrict.RequireDualUID = true
	if _, err := rt.Spawn(ctx, cfgStrict); !errors.Is(err, ErrDualUIDViolation) {
		t.Fatalf("expected ErrDualUIDViolation on non-root RequireDualUID=true, got %v", err)
	}

	// 2. Local dev RequireDualUID=false with default AgentUID=10002 must NOT crash with EPERM.
	cfgDev := DefaultProcessConfig("/bin/sh", []string{"-c", "printf ok"}, t.TempDir())
	cfgDev.RequireDualUID = false
	handle, err := rt.Spawn(ctx, cfgDev)
	if err != nil {
		t.Fatalf("expected non-root local dev Spawn (RequireDualUID=false) to succeed without EPERM, got %v", err)
	}
	out, _ := io.ReadAll(handle.Stdout())
	if err := handle.Wait(); err != nil {
		t.Fatalf("Wait: %v", err)
	}
	if string(out) != "ok" {
		t.Fatalf("unexpected stdout: %q", string(out))
	}
}

func TestSupervisorRuntimeUDSRoundTripAndSecretIsolation(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("unix domain socket test")
	}

	sockDir, err := os.MkdirTemp("/tmp", "fdb-sup-*")
	if err != nil {
		t.Fatalf("MkdirTemp: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(sockDir) })
	sockPath := filepath.Join(sockDir, "s.sock")
	srv, err := NewAgentSupervisorServer(AgentSupervisorConfig{
		SocketPath: sockPath,
	})
	if err != nil {
		t.Fatalf("NewAgentSupervisorServer: %v", err)
	}
	srvCtx, srvCancel := context.WithCancel(context.Background())
	defer srvCancel()
	errCh := make(chan error, 1)
	go func() { errCh <- srv.Serve(srvCtx) }()
	defer func() {
		srvCancel()
		_ = srv.Close()
		<-errCh
	}()

	// Verify socket file permissions are group-scoped (0660) with zero world access.
	info, err := os.Stat(sockPath)
	if err != nil {
		t.Fatalf("stat supervisor socket: %v", err)
	}
	if perm := info.Mode().Perm(); perm != 0o660 {
		t.Fatalf("supervisor socket perm = %04o, want 0660", perm)
	}

	t.Setenv("FDBASE_MASTER_KEY", "host-master-key-secret")
	t.Setenv("FDBASE_S3_SECRET_KEY", "host-s3-secret")
	t.Setenv("FDBASE_CLUSTER_SECRET", "host-cluster-secret")

	rt := NewSupervisorRuntime(sockPath, os.Geteuid(), os.Getegid())
	if rt.Name() != DriverSupervisor {
		t.Fatalf("Name() = %q, want %q", rt.Name(), DriverSupervisor)
	}
	if !rt.Capabilities().SupportsDualUID {
		t.Fatalf("SupervisorRuntime must advertise SupportsDualUID=true")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	cfg := DefaultProcessConfig("/bin/sh", []string{"-c", `printf "OK=%s;MK=%s;S3=%s" "$SAFE_VAR" "$FDBASE_MASTER_KEY" "$FDBASE_S3_SECRET_KEY"`}, t.TempDir())
	cfg.EnvWhitelist["SAFE_VAR"] = "hello-uds"

	handle, err := rt.Spawn(ctx, cfg)
	if err != nil {
		t.Fatalf("SupervisorRuntime.Spawn: %v", err)
	}
	stdoutBytes, err := io.ReadAll(handle.Stdout())
	if err != nil {
		t.Fatalf("read stdout: %v", err)
	}
	if err := handle.Wait(); err != nil {
		t.Fatalf("Wait: %v", err)
	}
	if got := string(stdoutBytes); got != "OK=hello-uds;MK=;S3=" {
		t.Fatalf("unexpected supervisor stdout: %q", got)
	}

	// KillTree must terminate a sleeping child over UDS.
	sleepCfg := DefaultProcessConfig("/bin/sh", []string{"-c", "sleep 30"}, t.TempDir())
	sleepHandle, err := rt.Spawn(ctx, sleepCfg)
	if err != nil {
		t.Fatalf("Spawn sleep over UDS: %v", err)
	}
	if err := sleepHandle.KillTree(); err != nil {
		t.Fatalf("KillTree over UDS: %v", err)
	}
	if err := sleepHandle.Wait(); err == nil {
		t.Fatalf("expected non-nil Wait error after KillTree")
	}
}

func TestChildEnvDenyListCompleteness(t *testing.T) {
	allSecrets := []string{
		"FDBASE_MASTER_KEY",
		"FDBASE_MASTER_KEY_PREV",
		"DATABASE_URL",
		"DATABASE_DIRECT_URL",
		"FDBASE_DATABASE_URL",
		"FDBASE_DATABASE_DIRECT_URL",
		"FDBASE_S3_SECRET_KEY",
		"FDBASE_S3_SECRET_ACCESS_KEY",
		"FDBASE_CLUSTER_SECRET",
		"FDBASE_SETUP_TOKEN",
		"FDBASE_BOOTSTRAP_TOKEN",
		"FDBASE_REFINERY_API_KEY",
		"FDBASE_ASR_API_KEY",
	}
	for _, k := range allSecrets {
		pCfg := DefaultProcessConfig("pi", nil, "")
		pCfg.EnvWhitelist[k] = "secret-val"
		if err := pCfg.Validate(); !errors.Is(err, ErrForbiddenEnvVar) {
			t.Fatalf("ProcessConfig.Validate did not block %s: got %v", k, err)
		}
		_, cErr := BuildContainerArgs(ContainerRuntimeConfig{
			AllowedSpaceRoots: []string{t.TempDir()},
		}, RunSpec{
			Command:      "pi",
			EnvWhitelist: map[string]string{k: "secret-val"},
		})
		if !errors.Is(cErr, ErrForbiddenEnvVar) {
			t.Fatalf("BuildContainerArgs did not block %s: got %v", k, cErr)
		}
	}
	_ = strings.TrimSpace
}

func TestSupervisorRuntimeRequireDualUIDAndSecretIsolation(t *testing.T) {
	if runtime.GOOS == "windows" || os.Geteuid() == 0 {
		t.Skip("non-root unix domain socket test")
	}

	sockDir, err := os.MkdirTemp("/tmp", "fdb-sup-dual-*")
	if err != nil {
		t.Fatalf("MkdirTemp: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(sockDir) })
	sockPath := filepath.Join(sockDir, "agent-supervisor.sock")

	euid := os.Geteuid()
	egid := os.Getegid()

	srv, err := NewAgentSupervisorServer(AgentSupervisorConfig{
		SocketPath:  sockPath,
		ExpectedUID: euid,
	})
	if err != nil {
		t.Fatalf("NewAgentSupervisorServer: %v", err)
	}
	srvCtx, srvCancel := context.WithCancel(context.Background())
	defer srvCancel()
	errCh := make(chan error, 1)
	go func() { errCh <- srv.Serve(srvCtx) }()
	defer func() {
		srvCancel()
		_ = srv.Close()
		<-errCh
	}()

	// 1. Socket file must be created with mode 0660 (zero world access).
	info, err := os.Stat(sockPath)
	if err != nil {
		t.Fatalf("stat supervisor socket: %v", err)
	}
	if perm := info.Mode().Perm(); perm != 0o660 {
		t.Fatalf("supervisor socket perm = %04o, want 0660", perm)
	}

	// Ambient control-plane secrets in parent environment must NEVER leak into child processes.
	t.Setenv("FDBASE_DATABASE_URL", "postgres://secret@127.0.0.1:5432/fdbase")
	t.Setenv("FDBASE_MASTER_KEY", "0123456789abcdef0123456789abcdef")
	t.Setenv("OPENAI_API_KEY", "sk-control-plane-secret")

	rt := NewSupervisorRuntime(sockPath, euid, egid)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	// 2a. Fail-closed when caller EUID == AgentUID with RequireDualUID: true (prevents misconfigured same-UID deployment).
	sameUIDCfg := DefaultProcessConfig("/bin/sh", []string{"-c", "echo should-not-run"}, t.TempDir())
	sameUIDCfg.RequireDualUID = true
	sameUIDCfg.AgentUID = euid
	sameUIDCfg.AgentGID = egid
	if _, err := rt.Spawn(ctx, sameUIDCfg); !errors.Is(err, ErrDualUIDViolation) {
		t.Fatalf("expected ErrDualUIDViolation when caller EUID == AgentUID, got %v", err)
	}

	// 2b. Fail-closed when AgentUID <= 0 with RequireDualUID: true.
	zeroRT := NewSupervisorRuntime(sockPath, 0, 0)
	zeroCfg := DefaultProcessConfig("/bin/sh", []string{"-c", "echo should-not-run"}, t.TempDir())
	zeroCfg.RequireDualUID = true
	if _, err := zeroRT.Spawn(ctx, zeroCfg); !errors.Is(err, ErrDualUIDViolation) {
		t.Fatalf("expected ErrDualUIDViolation when AgentUID<=0, got %v", err)
	}

	// Simulate distinct control-plane EUID (e.g. UID 10001) delegating to supervisor EUID (e.g. UID 10002).
	rt.currentEUID = func() int { return euid + 1 }

	// 2c. Spawn succeeds with RequireDualUID: true when control-plane EUID != supervisor AgentUID.
	cfg := DefaultProcessConfig(
		"/bin/sh",
		[]string{"-c", `printf "OK=%s;DB=%s;MK=%s;OAI=%s" "$SAFE_VAR" "$FDBASE_DATABASE_URL" "$FDBASE_MASTER_KEY" "$OPENAI_API_KEY"`},
		t.TempDir(),
	)
	cfg.RequireDualUID = true
	cfg.AgentUID = euid
	cfg.AgentGID = egid
	cfg.EnvWhitelist["SAFE_VAR"] = "dual-uid-ok"

	handle, err := rt.Spawn(ctx, cfg)
	if err != nil {
		t.Fatalf("SupervisorRuntime.Spawn(RequireDualUID=true) failed: %v", err)
	}
	out, err := io.ReadAll(handle.Stdout())
	if err != nil {
		t.Fatalf("read stdout: %v", err)
	}
	if err := handle.Wait(); err != nil {
		t.Fatalf("Wait: %v", err)
	}
	if got := string(out); got != "OK=dual-uid-ok;DB=;MK=;OAI=" {
		t.Fatalf("child output = %q, want %q", got, "OK=dual-uid-ok;DB=;MK=;OAI=")
	}

	// 3. Forbidden control-plane env vars explicitly placed in EnvWhitelist are rejected.
	for _, forbidden := range []string{"FDBASE_DATABASE_URL", "FDBASE_MASTER_KEY"} {
		badCfg := DefaultProcessConfig("/bin/sh", []string{"-c", "echo should-not-run"}, t.TempDir())
		badCfg.RequireDualUID = true
		badCfg.AgentUID = euid
		badCfg.AgentGID = egid
		badCfg.EnvWhitelist[forbidden] = "leaked"
		if _, err := rt.Spawn(ctx, badCfg); !errors.Is(err, ErrForbiddenEnvVar) {
			t.Fatalf("expected ErrForbiddenEnvVar for %s, got %v", forbidden, err)
		}
	}
}

func TestSupervisorServer_PeerCredVerification(t *testing.T) {
	if runtime.GOOS != "linux" && runtime.GOOS != "darwin" {
		t.Skip("SO_PEERCRED/LOCAL_PEERCRED test requires linux or darwin")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	// 1. Mismatched AllowedPeerUID must reject real UDS connection via kernel peercred before reading commands.
	sockDir, err := os.MkdirTemp("/tmp", "fdb-sup-cred-*")
	if err != nil {
		t.Fatalf("MkdirTemp: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(sockDir) })

	mismatchedUID := os.Geteuid() + 1
	rejectSock := filepath.Join(sockDir, "reject.sock")
	rejectSrv, err := NewAgentSupervisorServer(AgentSupervisorConfig{
		SocketPath:     rejectSock,
		AllowedPeerUID: &mismatchedUID,
	})
	if err != nil {
		t.Fatalf("NewAgentSupervisorServer(reject): %v", err)
	}
	rejectCtx, rejectCancel := context.WithCancel(context.Background())
	rejectDone := make(chan error, 1)
	go func() { rejectDone <- rejectSrv.Serve(rejectCtx) }()
	defer func() {
		rejectCancel()
		_ = rejectSrv.Close()
		<-rejectDone
	}()

	rejectRT := NewSupervisorRuntime(rejectSock, 0, 0)
	cfg := DefaultProcessConfig("/bin/sh", []string{"-c", "echo should-not-run"}, t.TempDir())
	if _, err := rejectRT.Spawn(ctx, cfg); err == nil || !strings.Contains(err.Error(), ErrPeerUIDMismatch.Error()) {
		t.Fatalf("expected peer UID mismatch rejection, got %v", err)
	}

	// 2. Explicit matching AllowedPeerUID accepts real UDS connection and executes child.
	selfUID := os.Geteuid()
	allowSock := filepath.Join(sockDir, "allow.sock")
	allowSrv, err := NewAgentSupervisorServer(AgentSupervisorConfig{
		SocketPath:     allowSock,
		AllowedPeerUID: &selfUID,
	})
	if err != nil {
		t.Fatalf("NewAgentSupervisorServer(allow): %v", err)
	}
	allowCtx, allowCancel := context.WithCancel(context.Background())
	allowDone := make(chan error, 1)
	go func() { allowDone <- allowSrv.Serve(allowCtx) }()
	defer func() {
		allowCancel()
		_ = allowSrv.Close()
		<-allowDone
	}()

	allowRT := NewSupervisorRuntime(allowSock, 0, 0)
	okCfg := DefaultProcessConfig("/bin/sh", []string{"-c", "printf peercred-ok"}, t.TempDir())
	h, err := allowRT.Spawn(ctx, okCfg)
	if err != nil {
		t.Fatalf("expected matching AllowedPeerUID Spawn to succeed, got %v", err)
	}
	out, err := io.ReadAll(h.Stdout())
	if err != nil {
		t.Fatalf("read stdout: %v", err)
	}
	if err := h.Wait(); err != nil {
		t.Fatalf("Wait: %v", err)
	}
	if string(out) != "peercred-ok" {
		t.Fatalf("unexpected stdout: %q", string(out))
	}
}
