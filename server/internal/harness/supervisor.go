package harness

import (
	"context"
	"os/exec"
	"strings"
	"time"
)

// ProbeStatus describes the availability of the pi agent harness runtime.
type ProbeStatus struct {
	Engine    string `json:"engine"`
	Binary    string `json:"binary"`
	Available bool   `json:"available"`
	Version   string `json:"version,omitempty"`
	Error     string `json:"error,omitempty"`
}

// SessionSpec defines the isolated workspace and RBAC boundary passed to a `pi --mode rpc` worker.
type SessionSpec struct {
	SessionID    string
	SpaceID      string
	SessionDir   string
	AgentDir     string
	WorkingDir   string
	AllowedTools []string
	ExcludeTools []string
	Extensions   []string
	ModelPattern string
}

// BuildArgs constructs deterministic CLI arguments for launching an isolated pi RPC process.
func (s SessionSpec) BuildArgs() []string {
	args := []string{"--mode", "rpc"}
	if s.SessionID != "" {
		args = append(args, "--session-id", s.SessionID)
	}
	if s.SessionDir != "" {
		args = append(args, "--session-dir", s.SessionDir)
	}
	if s.AgentDir != "" {
		args = append(args, "--agent-dir", s.AgentDir)
	}
	if s.ModelPattern != "" {
		args = append(args, "--model", s.ModelPattern)
	}
	if len(s.AllowedTools) > 0 {
		args = append(args, "--tools", strings.Join(s.AllowedTools, ","))
	}
	if len(s.ExcludeTools) > 0 {
		args = append(args, "--exclude-tools", strings.Join(s.ExcludeTools, ","))
	}
	for _, ext := range s.Extensions {
		args = append(args, "--extension", ext)
	}
	return args
}

// Probe checks whether the configured pi binary is installed and executable.
func Probe(ctx context.Context, binary string) ProbeStatus {
	if binary == "" {
		binary = "pi"
	}
	status := ProbeStatus{
		Engine: "pi-rpc",
		Binary: binary,
	}

	resolved, err := exec.LookPath(binary)
	if err != nil {
		status.Error = err.Error()
		return status
	}
	status.Binary = resolved

	probeCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()

	out, err := exec.CommandContext(probeCtx, resolved, "--version").Output()
	if err != nil {
		status.Error = err.Error()
		return status
	}

	status.Available = true
	status.Version = strings.TrimSpace(string(out))
	return status
}
