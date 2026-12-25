package drivers

import (
	"os"
	"path/filepath"
	"testing"
)

func TestAgentSupervisorServer_RefusesToUnlinkNonSocketOrSymlink_P3(t *testing.T) {
	dir := t.TempDir()

	// 1. Pre-existing regular file at SocketPath MUST NOT be deleted!
	regFile := filepath.Join(dir, "precious.key")
	if err := os.WriteFile(regFile, []byte("secret-master-key"), 0o600); err != nil {
		t.Fatalf("WriteFile: %v", err)
	}
	if srv, err := NewAgentSupervisorServer(AgentSupervisorConfig{SocketPath: regFile}); err == nil {
		_ = srv.Close()
		t.Fatal("SECURITY VIOLATION: NewAgentSupervisorServer overwrote a regular file!")
	}
	data, err := os.ReadFile(regFile)
	if err != nil || string(data) != "secret-master-key" {
		t.Fatalf("SECURITY VIOLATION: regular file at SocketPath was removed or corrupted: err=%v data=%q", err, string(data))
	}

	// 2. Pre-existing symlink at SocketPath MUST NOT be unlinked!
	symlinkPath := filepath.Join(dir, "supervisor.sock")
	if err := os.Symlink(regFile, symlinkPath); err != nil {
		t.Fatalf("Symlink: %v", err)
	}
	if srv, err := NewAgentSupervisorServer(AgentSupervisorConfig{SocketPath: symlinkPath}); err == nil {
		_ = srv.Close()
		t.Fatal("SECURITY VIOLATION: NewAgentSupervisorServer accepted a symlink SocketPath!")
	}
	if fi, err := os.Lstat(symlinkPath); err != nil || fi.Mode()&os.ModeSymlink == 0 {
		t.Fatalf("SECURITY VIOLATION: symlink at SocketPath was removed: err=%v", err)
	}
}
