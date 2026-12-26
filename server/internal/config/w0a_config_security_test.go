package config

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestConfig_AppSchemaSupervisorNoSilentFallbackAndStickyDirMode(t *testing.T) {
	if Version != "0.10.0" {
		t.Fatalf("expected Version = 0.10.0, got %q", Version)
	}

	tmpDir := t.TempDir()
	cfg := Config{
		DataDir:                tmpDir,
		AgentSupervisorSocket:  filepath.Join(tmpDir, "runtime", "supervisor", "agent.sock"),
		PluginSupervisorSocket: "",
	}

	// Stateless plugin (hasAppSchema=false) may fall back to AgentSupervisorSocket when unconfigured.
	sock, err := cfg.ResolvePluginSupervisorSocket(false)
	if err != nil || sock != cfg.AgentSupervisorSocket {
		t.Fatalf("expected stateless fallback to %q, got %q (err=%v)", cfg.AgentSupervisorSocket, sock, err)
	}

	// Stateful app_schema plugin (hasAppSchema=true) MUST fail closed instead of silently falling back
	// to network-isolated agent-supervisor lacking PostgreSQL reachability.
	if _, err := cfg.ResolvePluginSupervisorSocket(true); !errors.Is(err, ErrAppSchemaRequiresPluginSupervisor) {
		t.Fatalf("expected ErrAppSchemaRequiresPluginSupervisor when PluginSupervisorSocket is unset, got %v", err)
	}

	cfg.PluginSupervisorSocket = filepath.Join(tmpDir, "runtime", "supervisor", "plugin.sock")
	sock, err = cfg.ResolvePluginSupervisorSocket(true)
	if err != nil || sock != cfg.PluginSupervisorSocket {
		t.Fatalf("expected explicit PluginSupervisorSocket %q, got %q (err=%v)", cfg.PluginSupervisorSocket, sock, err)
	}

	// EnsureDataDirs must apply sticky 01750 mode to runtime/supervisor.
	if err := cfg.EnsureDataDirs(); err != nil {
		t.Fatalf("EnsureDataDirs: %v", err)
	}
	st, err := os.Stat(filepath.Join(tmpDir, "runtime", "supervisor"))
	if err != nil {
		t.Fatalf("stat runtime/supervisor: %v", err)
	}
	if st.Mode()&os.ModeSticky == 0 {
		t.Fatalf("expected sticky bit on runtime/supervisor, got mode %v", st.Mode())
	}
	if st.Mode().Perm() != 0o750 {
		t.Fatalf("expected 0750 perm bits on runtime/supervisor, got %04o", st.Mode().Perm())
	}
}
