package drivers

import (
	"context"
	"errors"
	"io"
	"os"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestProcessConfigDefaultsAndSecurityValidation(t *testing.T) {
	cfg := DefaultProcessConfig("pi", []string{"--mode", "rpc"}, "/tmp")
	if DefaultChildOOMScoreAdj != 500 {
		t.Fatalf("DefaultChildOOMScoreAdj constant = %d, want 500", DefaultChildOOMScoreAdj)
	}
	if cfg.ChildOOMScoreAdj != DefaultChildOOMScoreAdj {
		t.Fatalf("expected default ChildOOMScoreAdj=+500, got %d", cfg.ChildOOMScoreAdj)
	}
	if !cfg.Setpgid {
		t.Fatalf("expected default Setpgid=true")
	}
	if err := cfg.Validate(); err != nil {
		t.Fatalf("valid default config failed validation: %v", err)
	}

	// Negative OOM score for child process must be rejected (control plane protection)
	badOOM := cfg
	badOOM.ChildOOMScoreAdj = -100
	if err := badOOM.Validate(); !errors.Is(err, ErrInvalidProcessConfig) {
		t.Fatalf("expected ErrInvalidProcessConfig for negative child oom_score_adj, got %v", err)
	}

	// Control-plane secrets in EnvWhitelist must be rejected
	for _, secretKey := range []string{"FDBASE_MASTER_KEY", "FDBASE_MASTER_KEY_PREV", "DATABASE_URL", "FDBASE_DATABASE_DIRECT_URL"} {
		badEnv := DefaultProcessConfig("pi", nil, "")
		badEnv.EnvWhitelist[secretKey] = "leak"
		if err := badEnv.Validate(); !errors.Is(err, ErrForbiddenEnvVar) {
			t.Fatalf("expected ErrForbiddenEnvVar for %s, got %v", secretKey, err)
		}
	}

	// Dual-UID enforcement checks
	dualZero := DefaultProcessConfig("pi", nil, "")
	dualZero.RequireDualUID = true
	if err := dualZero.Validate(); !errors.Is(err, ErrDualUIDViolation) {
		t.Fatalf("expected ErrDualUIDViolation when AgentUID=0, got %v", err)
	}

	dualSame := DefaultProcessConfig("pi", nil, "")
	dualSame.RequireDualUID = true
	dualSame.AgentUID = os.Geteuid()
	dualSame.AgentGID = os.Getegid()
	if os.Geteuid() > 0 {
		if err := dualSame.Validate(); !errors.Is(err, ErrDualUIDViolation) {
			t.Fatalf("expected ErrDualUIDViolation when AgentUID == control-plane EUID, got %v", err)
		}
	}

	dualDistinct := DefaultProcessConfig("pi", nil, "")
	dualDistinct.RequireDualUID = true
	dualDistinct.AgentUID = os.Geteuid() + 1000
	dualDistinct.AgentGID = os.Getegid() + 1000
	if err := dualDistinct.Validate(); err != nil {
		t.Fatalf("expected distinct dual-UID config to pass validation, got %v", err)
	}
}

func TestProcessRuntimeStrictEnvIsolationAndKillTree(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("unix shell test")
	}

	// Inject a fake secret into parent process env; child must NOT inherit it.
	t.Setenv("FDBASE_MASTER_KEY", "super-secret-control-plane-key")
	t.Setenv("DATABASE_URL", "postgres://control-plane")

	rt := NewProcessRuntime(0, 0)
	if rt.Name() != DriverProcess {
		t.Fatalf("unexpected driver name: %q", rt.Name())
	}

	cfg := DefaultProcessConfig("/bin/sh", []string{"-c", `printf "ALLOWED=%s;LEAK_KEY=%s;LEAK_DB=%s" "$SAFE_TOKEN" "$FDBASE_MASTER_KEY" "$DATABASE_URL"`}, t.TempDir())
	cfg.EnvWhitelist["SAFE_TOKEN"] = "ok-123"

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	handle, err := rt.Spawn(ctx, cfg)
	if err != nil {
		t.Fatalf("Spawn: %v", err)
	}
	if handle.PID() <= 0 {
		t.Fatalf("expected positive PID")
	}

	outBytes, err := io.ReadAll(handle.Stdout())
	if err != nil {
		t.Fatalf("ReadAll stdout: %v", err)
	}
	if err := handle.Wait(); err != nil {
		t.Fatalf("Wait: %v", err)
	}

	got := strings.TrimSpace(string(outBytes))
	want := "ALLOWED=ok-123;LEAK_KEY=;LEAK_DB="
	if got != want {
		t.Fatalf("env isolation failed: got %q, want %q", got, want)
	}

	// Test KillTree on a sleeping process group
	sleepCfg := DefaultProcessConfig("/bin/sh", []string{"-c", "sleep 30"}, t.TempDir())
	sleepHandle, err := rt.Spawn(ctx, sleepCfg)
	if err != nil {
		t.Fatalf("Spawn sleep: %v", err)
	}
	if err := sleepHandle.KillTree(); err != nil {
		t.Fatalf("KillTree: %v", err)
	}
	if err := sleepHandle.Wait(); err == nil {
		t.Fatalf("expected killed process Wait() to return non-nil error")
	}
}
