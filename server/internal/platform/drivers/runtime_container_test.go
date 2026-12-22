package drivers

import (
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"sync"
	"testing"
	"time"
)

func containsFlagPair(args []string, flag, val string) bool {
	for i := 0; i+1 < len(args); i++ {
		if args[i] == flag && args[i+1] == val {
			return true
		}
	}
	return false
}

func TestContainerBuildArgsHardeningDefaults(t *testing.T) {
	spaceRoot := filepath.Join(t.TempDir(), "spaces")
	salesDir := filepath.Join(spaceRoot, "sales")
	if err := os.MkdirAll(salesDir, 0o755); err != nil {
		t.Fatalf("mkdir salesDir: %v", err)
	}

	cfg := ContainerRuntimeConfig{
		Binary:            "docker",
		Image:             "fdbase-runner:v1.2",
		AllowedImages:     []string{"fdbase-runner:v1.2"},
		AllowedSpaceRoots: []string{spaceRoot},
	}

	args, err := BuildContainerArgs(cfg, RunSpec{
		ID:      "Run_ABC/123..XYZ",
		Command: "pi",
		Args:    []string{"--mode", "rpc"},
		WorkDir: "/workspace",
		Mounts: []MountSpec{
			{HostPath: salesDir, ContainerPath: "/workspace"},
		},
		EnvWhitelist: map[string]string{
			"Z_VAR": "last",
			"A_VAR": "first",
		},
		Interactive: true,
	})
	if err != nil {
		t.Fatalf("BuildContainerArgs failed: %v", err)
	}

	if args[0] != "run" {
		t.Fatalf("expected args[0] = run, got %q", args[0])
	}

	requiredSingle := []string{
		"--rm",
		"--read-only",
		"--cap-drop=ALL",
		"--security-opt=no-new-privileges:true",
		"--network=none",
		"--oom-score-adj=500",
		"-i",
	}
	for _, flag := range requiredSingle {
		if !slices.Contains(args, flag) {
			t.Fatalf("missing required hardening flag %q in args: %v", flag, args)
		}
	}

	requiredPairs := [][2]string{
		{"--name", "fdbase-run-run-abc-123-xyz"},
		{"--user", "10002:10002"},
		{"--pids-limit", "128"},
		{"--memory", "512m"},
		{"--cpus", "1"},
		{"--tmpfs", "/tmp:rw,noexec,nosuid,size=64m"},
		{"-w", "/workspace"},
		{"-e", "A_VAR=first"},
		{"-e", "Z_VAR=last"},
	}
	for _, pair := range requiredPairs {
		if !containsFlagPair(args, pair[0], pair[1]) {
			t.Fatalf("missing required flag pair %q %q in args: %v", pair[0], pair[1], args)
		}
	}

	// Verify deterministic sorted env order: A_VAR before Z_VAR.
	idxA := slices.Index(args, "A_VAR=first")
	idxZ := slices.Index(args, "Z_VAR=last")
	if idxA < 0 || idxZ < 0 || idxA >= idxZ {
		t.Fatalf("expected sorted env flags A_VAR before Z_VAR, got args: %v", args)
	}

	// Verify custom resource overrides and gVisor runtime.
	cfgRunsc := cfg
	cfgRunsc.Runtime = "runsc"
	argsCustom, err := BuildContainerArgs(cfgRunsc, RunSpec{
		ID:            "custom-01",
		Command:       "sh",
		Args:          []string{"-c", "echo ok"},
		MemoryLimitMB: 1024,
		PIDsLimit:     256,
		CPUs:          2.5,
		Network:       "fdbase-sandbox-internal",
	})
	if err != nil {
		t.Fatalf("BuildContainerArgs custom failed: %v", err)
	}
	if !containsFlagPair(argsCustom, "--memory", "1024m") ||
		!containsFlagPair(argsCustom, "--pids-limit", "256") ||
		!containsFlagPair(argsCustom, "--cpus", "2.5") ||
		!slices.Contains(argsCustom, "--network=fdbase-sandbox-internal") ||
		!slices.Contains(argsCustom, "--runtime=runsc") {
		t.Fatalf("unexpected custom args: %v", argsCustom)
	}

	// Reject forbidden network mode (--network=host).
	if _, err := BuildContainerArgs(cfg, RunSpec{
		Command: "pi",
		Network: "host",
	}); !errors.Is(err, ErrInvalidContainerConfig) {
		t.Fatalf("expected ErrInvalidContainerConfig for --network=host, got %v", err)
	}

	// Reject image outside AllowedImages.
	if _, err := BuildContainerArgs(cfg, RunSpec{
		Command: "pi",
		Image:   "alpine:latest",
	}); !errors.Is(err, ErrForbiddenImage) {
		t.Fatalf("expected ErrForbiddenImage for disallowed image, got %v", err)
	}

	// Reject root UID.
	if _, err := BuildContainerArgs(cfg, RunSpec{
		Command:  "pi",
		AgentUID: -1,
	}); !errors.Is(err, ErrInvalidContainerConfig) {
		t.Fatalf("expected ErrInvalidContainerConfig for negative UID, got %v", err)
	}
}

func TestContainerBindMountRedlines(t *testing.T) {
	base := t.TempDir()
	spaceRoot := filepath.Join(base, "spaces")
	salesDir := filepath.Join(spaceRoot, "sales")
	outsideDir := filepath.Join(base, "outside-secret")
	if err := os.MkdirAll(salesDir, 0o755); err != nil {
		t.Fatalf("mkdir salesDir: %v", err)
	}
	if err := os.MkdirAll(outsideDir, 0o755); err != nil {
		t.Fatalf("mkdir outsideDir: %v", err)
	}
	masterKeyPath := filepath.Join(base, ".master.key")
	if err := os.WriteFile(masterKeyPath, []byte("secret"), 0o600); err != nil {
		t.Fatalf("write fake master key: %v", err)
	}

	symlinkEscape := filepath.Join(salesDir, "escape-link")
	if err := os.Symlink(outsideDir, symlinkEscape); err != nil {
		t.Fatalf("create symlink escape: %v", err)
	}
	symlinkToEtc := filepath.Join(salesDir, "etc-link")
	if err := os.Symlink("/etc", symlinkToEtc); err != nil {
		t.Fatalf("create symlink to /etc: %v", err)
	}

	cfg := ContainerRuntimeConfig{
		AllowedSpaceRoots: []string{spaceRoot},
	}

	// Allowed mount inside AllowedSpaceRoots succeeds.
	args, err := BuildContainerArgs(cfg, RunSpec{
		ID:      "valid-mount",
		Command: "pi",
		Mounts: []MountSpec{
			{HostPath: salesDir, ContainerPath: "/workspace", ReadOnly: true},
		},
	})
	if err != nil {
		t.Fatalf("expected valid space mount to succeed, got %v", err)
	}
	resolvedSales, _ := filepath.EvalSymlinks(salesDir)
	if !containsFlagPair(args, "-v", resolvedSales+":/workspace:ro") {
		t.Fatalf("expected canonical mount flag -v %s:/workspace:ro, got %v", resolvedSales, args)
	}

	unsafeCases := []struct {
		name  string
		cfg   ContainerRuntimeConfig
		mount MountSpec
	}{
		{
			name:  "root filesystem mount",
			cfg:   cfg,
			mount: MountSpec{HostPath: "/", ContainerPath: "/workspace"},
		},
		{
			name:  "etc mount",
			cfg:   cfg,
			mount: MountSpec{HostPath: "/etc", ContainerPath: "/workspace"},
		},
		{
			name:  "master key path",
			cfg:   cfg,
			mount: MountSpec{HostPath: "/data/.master.key", ContainerPath: "/workspace/key"},
		},
		{
			name:  "master key inside allowed root",
			cfg:   cfg,
			mount: MountSpec{HostPath: filepath.Join(salesDir, ".master.key"), ContainerPath: "/workspace/key"},
		},
		{
			name:  "dot-dot path traversal",
			cfg:   cfg,
			mount: MountSpec{HostPath: salesDir + "/../../.master.key", ContainerPath: "/workspace"},
		},
		{
			name:  "symlink escape outside allowed root",
			cfg:   cfg,
			mount: MountSpec{HostPath: symlinkEscape, ContainerPath: "/workspace"},
		},
		{
			name:  "symlink escape to /etc",
			cfg:   cfg,
			mount: MountSpec{HostPath: symlinkToEtc, ContainerPath: "/workspace"},
		},
		{
			name:  "outside directory without symlink",
			cfg:   cfg,
			mount: MountSpec{HostPath: outsideDir, ContainerPath: "/workspace"},
		},
		{
			name:  "empty allowed space roots fails closed",
			cfg:   ContainerRuntimeConfig{},
			mount: MountSpec{HostPath: salesDir, ContainerPath: "/workspace"},
		},
		{
			name:  "container root overwrite blocked",
			cfg:   cfg,
			mount: MountSpec{HostPath: salesDir, ContainerPath: "/"},
		},
		{
			name:  "container /etc overwrite blocked",
			cfg:   cfg,
			mount: MountSpec{HostPath: salesDir, ContainerPath: "/etc/config"},
		},
		{
			name:  "delimiter injection blocked",
			cfg:   cfg,
			mount: MountSpec{HostPath: salesDir + ":rw", ContainerPath: "/workspace"},
		},
	}

	for _, tc := range unsafeCases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := BuildContainerArgs(tc.cfg, RunSpec{
				ID:      "unsafe-test",
				Command: "pi",
				Mounts:  []MountSpec{tc.mount},
			})
			if !errors.Is(err, ErrUnsafeMount) {
				t.Fatalf("%s: expected ErrUnsafeMount, got %v", tc.name, err)
			}
		})
	}
}

func TestContainerEnvWhitelistRedlines(t *testing.T) {
	forbiddenKeys := []string{
		"DATABASE_URL",
		"database_url",
		"FDBASE_DATABASE_URL",
		"FDBASE_DATABASE_DIRECT_URL",
		"FDBASE_MASTER_KEY",
		"FDBASE_MASTER_KEY_PREV",
		"FDBASE_CLUSTER_SECRET",
		"STELLQORE_MASTER_KEY",
		"STELLQORE_CLUSTER_SECRET",
	}

	for _, key := range forbiddenKeys {
		_, err := BuildContainerArgs(ContainerRuntimeConfig{}, RunSpec{
			ID:      "env-redline",
			Command: "pi",
			EnvWhitelist: map[string]string{
				key: "top-secret-value",
			},
		})
		if !errors.Is(err, ErrForbiddenEnvVar) {
			t.Fatalf("expected ErrForbiddenEnvVar for key %q, got %v", key, err)
		}
	}
}

func TestContainerLifecycleStartStopWaitKillAndDaemonUnavailable(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("unix shell mock executor test")
	}

	// Poison host process env with control-plane secrets to ensure CLI subprocess never inherits them.
	t.Setenv("FDBASE_MASTER_KEY", "host-master-key-must-not-leak")
	t.Setenv("DATABASE_URL", "postgres://host-secret")
	t.Setenv("FDBASE_CLUSTER_SECRET", "host-cluster-secret")

	spaceRoot := filepath.Join(t.TempDir(), "spaces")
	spaceDir := filepath.Join(spaceRoot, "finance")
	if err := os.MkdirAll(spaceDir, 0o755); err != nil {
		t.Fatalf("mkdir spaceDir: %v", err)
	}

	type recordedCall struct {
		binary string
		args   []string
	}
	var (
		mu    sync.Mutex
		calls []recordedCall
	)

	mockExec := CommandExecutorFunc(func(ctx context.Context, name string, arg ...string) *exec.Cmd {
		mu.Lock()
		copied := append([]string(nil), arg...)
		calls = append(calls, recordedCall{binary: name, args: copied})
		mu.Unlock()

		subcmd := ""
		if len(arg) > 0 {
			subcmd = arg[0]
		}
		switch subcmd {
		case "run":
			// Print leaked secrets check + args summary to stdout, then exit or sleep if requested.
			if slices.Contains(arg, "sleep-forever") {
				return exec.CommandContext(ctx, "/bin/sh", "-c", "sleep 30")
			}
			return exec.CommandContext(ctx, "/bin/sh", "-c", `printf "OK;KEY=%s;DB=%s;CLUSTER=%s" "$FDBASE_MASTER_KEY" "$DATABASE_URL" "$FDBASE_CLUSTER_SECRET"`)
		case "stop", "kill", "info":
			return exec.CommandContext(ctx, "/bin/sh", "-c", "exit 0")
		default:
			return exec.CommandContext(ctx, "/bin/sh", "-c", "exit 1")
		}
	})

	rt := NewContainerRuntime(ContainerRuntimeConfig{
		Binary:            "docker",
		Image:             "fdbase-runner:test",
		AllowedSpaceRoots: []string{spaceRoot},
		CommandExecutor:   mockExec,
	})

	if rt.Name() != DriverDocker {
		t.Fatalf("expected Name() = docker, got %q", rt.Name())
	}
	caps := rt.Capabilities()
	if !caps.SupportsContainerIsolation || !caps.SupportsDualUID || !caps.SupportsOOMScoreAdj {
		t.Fatalf("unexpected container capabilities: %+v", caps)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	// 1. Spawn via RuntimeDriver interface (ProcessConfig -> ContainerHandle).
	procCfg := DefaultProcessConfig("pi", []string{"--mode", "rpc"}, spaceDir)
	procCfg.EnvWhitelist["SAFE_RUN_TOKEN"] = "tok-abc"
	handle, err := rt.Spawn(ctx, procCfg)
	if err != nil {
		t.Fatalf("ContainerRuntime.Spawn failed: %v", err)
	}
	if handle.PID() <= 0 {
		t.Fatalf("expected positive PID from ContainerHandle")
	}
	outBytes, err := io.ReadAll(handle.Stdout())
	if err != nil {
		t.Fatalf("read stdout: %v", err)
	}
	if err := handle.Wait(); err != nil {
		t.Fatalf("Wait failed: %v", err)
	}
	if got := string(outBytes); got != "OK;KEY=;DB=;CLUSTER=" {
		t.Fatalf("control-plane env leaked into OCI CLI subprocess: got %q", got)
	}

	// 2. Start + Stop + KillTree on a long-running container verifies precise `docker kill fdbase-run-<id>`.
	sleepHandle, err := rt.Start(ctx, RunSpec{
		ID:      "long-job-42",
		Command: "sleep-forever",
		Mounts:  []MountSpec{{HostPath: spaceDir, ContainerPath: "/workspace"}},
	})
	if err != nil {
		t.Fatalf("Start sleep container failed: %v", err)
	}
	if sleepHandle.ContainerName() != "fdbase-run-long-job-42" {
		t.Fatalf("unexpected container name: %q", sleepHandle.ContainerName())
	}
	if err := rt.Stop(ctx, sleepHandle.ContainerName(), 3); err != nil {
		t.Fatalf("Stop failed: %v", err)
	}
	if err := sleepHandle.KillTree(); err != nil {
		t.Fatalf("KillTree failed: %v", err)
	}
	_ = sleepHandle.Wait()

	// Verify exact stop and kill CLI commands were recorded.
	mu.Lock()
	var sawStop, sawKill bool
	for _, c := range calls {
		if len(c.args) >= 4 && c.args[0] == "stop" && c.args[3] == "fdbase-run-long-job-42" {
			sawStop = true
		}
		if len(c.args) >= 2 && c.args[0] == "kill" && c.args[1] == "fdbase-run-long-job-42" {
			sawKill = true
		}
	}
	mu.Unlock()
	if !sawStop || !sawKill {
		t.Fatalf("expected recorded stop and kill calls for fdbase-run-long-job-42 (sawStop=%v, sawKill=%v)", sawStop, sawKill)
	}

	// 3. Refuse stopping/killing unmanaged containers without fdbase-run- prefix.
	if err := rt.Kill(ctx, "postgres-prod"); !errors.Is(err, ErrInvalidContainerConfig) {
		t.Fatalf("expected ErrInvalidContainerConfig for unmanaged container kill, got %v", err)
	}

	// 4. Daemon unavailable detection (missing binary & daemon socket failure).
	missingBinRT := NewContainerRuntime(ContainerRuntimeConfig{
		Binary: "/nonexistent/fdbase-missing-docker-bin",
	})
	if _, err := missingBinRT.Start(ctx, RunSpec{Command: "pi"}); !errors.Is(err, ErrContainerDaemonUnavailable) {
		t.Fatalf("expected ErrContainerDaemonUnavailable for missing binary, got %v", err)
	}

	daemonDownRT := NewContainerRuntime(ContainerRuntimeConfig{
		Binary: "docker",
		CommandExecutor: CommandExecutorFunc(func(ctx context.Context, _ string, _ ...string) *exec.Cmd {
			return exec.CommandContext(ctx, "/bin/sh", "-c", `echo "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?" >&2; exit 1`)
		}),
	})
	if err := daemonDownRT.CheckDaemon(ctx); !errors.Is(err, ErrContainerDaemonUnavailable) {
		t.Fatalf("expected ErrContainerDaemonUnavailable from CheckDaemon, got %v", err)
	}

	// 5. Name resolution for podman and runsc.
	podmanRT := NewContainerRuntime(ContainerRuntimeConfig{Binary: "/usr/bin/podman"})
	if podmanRT.Name() != DriverPodman {
		t.Fatalf("expected podman driver name, got %q", podmanRT.Name())
	}
	runscRT := NewContainerRuntime(ContainerRuntimeConfig{Binary: "docker", Runtime: "runsc"})
	if runscRT.Name() != DriverRunsc {
		t.Fatalf("expected runsc driver name, got %q", runscRT.Name())
	}
}
