package drivers

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"sort"
	"strings"
)

const (
	// DefaultChildOOMScoreAdj protects the fdbased control plane from OOM collateral damage.
	// Writing +500 is permitted inside unprivileged containers without CAP_SYS_RESOURCE.
	DefaultChildOOMScoreAdj = 500

	// BestEffortControlOOMScoreAdj is applied to fdbased itself only when CAP_SYS_RESOURCE is present.
	BestEffortControlOOMScoreAdj = -500

	// Standard runtime driver identifiers per ARCHITECTURE.md §1.1 & TECH_STACK.md §5.3.
	DriverProcess    = "process"
	DriverSupervisor = "supervisor"
	DriverDocker     = "docker"
	DriverPodman     = "podman"
	DriverRunsc      = "runsc"
	DriverK8s        = "k8s"
	DriverRemoteNode = "remote-node"
)

var (
	ErrInvalidProcessConfig = errors.New("runtime: invalid process config")
	ErrForbiddenEnvVar      = errors.New("runtime: forbidden control-plane secret in child env whitelist")
	ErrDualUIDViolation     = errors.New("runtime: dual-UID isolation violated")

	forbiddenChildEnvKeys = map[string]struct{}{
		"FDBASE_MASTER_KEY":          {},
		"FDBASE_MASTER_KEY_PREV":     {},
		"DATABASE_URL":               {},
		"FDBASE_DATABASE_URL":        {},
		"FDBASE_DATABASE_DIRECT_URL": {},
		"DATABASE_DIRECT_URL":        {},
		"FDBASE_S3_SECRET_KEY":       {},
		"FDBASE_S3_SECRET_ACCESS_KEY": {},
		"FDBASE_CLUSTER_SECRET":      {},
		"FDBASE_SETUP_TOKEN":         {},
		"FDBASE_BOOTSTRAP_TOKEN":     {},
		"FDBASE_REFINERY_API_KEY":    {},
		"FDBASE_ASR_API_KEY":         {},
	}
)

// ProcessConfig defines the isolation contract for spawning Agent/tool child processes.
// In default process mode, control plane (fdbased) drops child privileges to AgentUID/AgentGID,
// strips all ambient control-plane env vars via EnvWhitelist, isolates the process group via
// Setpgid, and assigns ChildOOMScoreAdj=+500 so OOM killer targets children before fdbased.
type ProcessConfig struct {
	Command          string            `json:"command"`
	Args             []string          `json:"args,omitempty"`
	WorkDir          string            `json:"work_dir,omitempty"`
	EnvWhitelist     map[string]string `json:"env_whitelist,omitempty"`
	AgentUID         int               `json:"agent_uid"`
	AgentGID         int               `json:"agent_gid"`
	RequireDualUID   bool              `json:"require_dual_uid"`
	ChildOOMScoreAdj int               `json:"child_oom_score_adj"`
	MemoryLimitMB    int               `json:"memory_limit_mb,omitempty"`
	Setpgid          bool              `json:"setpgid"`
}

// DefaultProcessConfig builds a ProcessConfig pre-populated with FDBase security defaults:
// ChildOOMScoreAdj = +500 and Setpgid = true.
func DefaultProcessConfig(command string, args []string, workDir string) ProcessConfig {
	return ProcessConfig{
		Command:          command,
		Args:             args,
		WorkDir:          workDir,
		EnvWhitelist:     make(map[string]string),
		ChildOOMScoreAdj: DefaultChildOOMScoreAdj,
		Setpgid:          true,
	}
}

// Validate enforces the dual-UID, OOM score, and secret-env hygiene invariants.
func (c ProcessConfig) Validate() error {
	if strings.TrimSpace(c.Command) == "" {
		return fmt.Errorf("%w: command is required", ErrInvalidProcessConfig)
	}
	if c.ChildOOMScoreAdj < 0 || c.ChildOOMScoreAdj > 1000 {
		return fmt.Errorf("%w: child_oom_score_adj=%d must be within [0, 1000]", ErrInvalidProcessConfig, c.ChildOOMScoreAdj)
	}
	if c.AgentUID < 0 || c.AgentGID < 0 {
		return fmt.Errorf("%w: agent_uid/agent_gid must be non-negative", ErrInvalidProcessConfig)
	}
	if c.MemoryLimitMB < 0 {
		return fmt.Errorf("%w: memory_limit_mb must be non-negative", ErrInvalidProcessConfig)
	}
	if c.RequireDualUID {
		if c.AgentUID <= 0 || c.AgentGID <= 0 {
			return fmt.Errorf("%w: RequireDualUID demands non-root AgentUID>0 and AgentGID>0", ErrDualUIDViolation)
		}
		if c.AgentUID == os.Geteuid() {
			return fmt.Errorf("%w: AgentUID (%d) must differ from control-plane EUID (%d)", ErrDualUIDViolation, c.AgentUID, os.Geteuid())
		}
	}
	for k := range c.EnvWhitelist {
		upper := strings.ToUpper(strings.TrimSpace(k))
		if upper == "" {
			return fmt.Errorf("%w: empty env key", ErrInvalidProcessConfig)
		}
		if _, banned := forbiddenChildEnvKeys[upper]; banned {
			return fmt.Errorf("%w: %s", ErrForbiddenEnvVar, k)
		}
	}
	return nil
}

// BuildEnvSlice converts EnvWhitelist into a deterministic sorted KEY=VALUE slice.
// It NEVER inherits os.Environ() so control-plane secrets cannot leak into child processes.
func (c ProcessConfig) BuildEnvSlice() []string {
	if len(c.EnvWhitelist) == 0 {
		return []string{}
	}
	keys := make([]string, 0, len(c.EnvWhitelist))
	for k := range c.EnvWhitelist {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	out := make([]string, 0, len(keys))
	for _, k := range keys {
		out = append(out, k+"="+c.EnvWhitelist[k])
	}
	return out
}

// RuntimeCapabilities advertises isolation features supported by a RuntimeDriver implementation.
type RuntimeCapabilities struct {
	DriverName                 string `json:"driver_name"`
	SupportsDualUID            bool   `json:"supports_dual_uid"`
	SupportsProcessGroupKill   bool   `json:"supports_process_group_kill"`
	SupportsOOMScoreAdj        bool   `json:"supports_oom_score_adj"`
	SupportsContainerIsolation bool   `json:"supports_container_isolation"`
}

// ProcessHandle controls a running child process spawned by a RuntimeDriver.
type ProcessHandle interface {
	PID() int
	Stdin() io.WriteCloser
	Stdout() io.ReadCloser
	Stderr() io.ReadCloser
	Wait() error
	KillTree() error
}

// RuntimeDriver is the decoupled L2 compute & sandbox execution driver
// (process / docker / podman / runsc / k8s / remote-node).
type RuntimeDriver interface {
	Name() string
	Capabilities() RuntimeCapabilities
	Spawn(ctx context.Context, cfg ProcessConfig) (ProcessHandle, error)
}

// ProcessRuntime is the default standalone dual-UID host/container process RuntimeDriver.
type ProcessRuntime struct {
	defaultAgentUID int
	defaultAgentGID int
}

// NewProcessRuntime creates a standalone ProcessRuntime with optional default AgentUID/AgentGID.
func NewProcessRuntime(defaultAgentUID, defaultAgentGID int) *ProcessRuntime {
	return &ProcessRuntime{
		defaultAgentUID: defaultAgentUID,
		defaultAgentGID: defaultAgentGID,
	}
}

func (r *ProcessRuntime) Name() string { return DriverProcess }

func (r *ProcessRuntime) Capabilities() RuntimeCapabilities {
	return runtimePlatformCapabilities()
}

// Spawn validates cfg, builds an isolated exec.Cmd with strict EnvWhitelist (never inheriting
// control-plane environment), configures Setpgid + optional dual-UID credentials, starts the
// child, and applies best-effort ChildOOMScoreAdj on Linux.
func (r *ProcessRuntime) Spawn(ctx context.Context, cfg ProcessConfig) (ProcessHandle, error) {
	if cfg.AgentUID == 0 && r.defaultAgentUID > 0 {
		cfg.AgentUID = r.defaultAgentUID
	}
	if cfg.AgentGID == 0 && r.defaultAgentGID > 0 {
		cfg.AgentGID = r.defaultAgentGID
	}
	if cfg.ChildOOMScoreAdj == 0 {
		cfg.ChildOOMScoreAdj = DefaultChildOOMScoreAdj
	}
	if err := cfg.Validate(); err != nil {
		return nil, err
	}

	cmd := exec.CommandContext(ctx, cfg.Command, cfg.Args...)
	if cfg.WorkDir != "" {
		cmd.Dir = cfg.WorkDir
	}
	// Strict env allowlist: never inherit control-plane os.Environ().
	cmd.Env = cfg.BuildEnvSlice()
	if err := configureSysProcAttr(cmd, cfg); err != nil {
		return nil, err
	}

	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, fmt.Errorf("runtime: stdin pipe: %w", err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		_ = stdin.Close()
		return nil, fmt.Errorf("runtime: stdout pipe: %w", err)
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		_ = stdin.Close()
		_ = stdout.Close()
		return nil, fmt.Errorf("runtime: stderr pipe: %w", err)
	}

	if err := cmd.Start(); err != nil {
		return nil, fmt.Errorf("runtime: start process: %w", err)
	}

	// Best-effort oom_score_adj=+500 on Linux (non-fatal on macOS or restricted procfs).
	applyChildOOMScoreAdj(cmd.Process.Pid, cfg.ChildOOMScoreAdj)

	return &localProcessHandle{
		cmd:     cmd,
		stdin:   stdin,
		stdout:  stdout,
		stderr:  stderr,
		setpgid: cfg.Setpgid,
	}, nil
}

type localProcessHandle struct {
	cmd     *exec.Cmd
	stdin   io.WriteCloser
	stdout  io.ReadCloser
	stderr  io.ReadCloser
	setpgid bool
}

func (h *localProcessHandle) PID() int {
	if h.cmd == nil || h.cmd.Process == nil {
		return 0
	}
	return h.cmd.Process.Pid
}

func (h *localProcessHandle) Stdin() io.WriteCloser { return h.stdin }
func (h *localProcessHandle) Stdout() io.ReadCloser { return h.stdout }
func (h *localProcessHandle) Stderr() io.ReadCloser { return h.stderr }
func (h *localProcessHandle) Wait() error           { return h.cmd.Wait() }

func (h *localProcessHandle) KillTree() error {
	if h.cmd == nil || h.cmd.Process == nil {
		return nil
	}
	return killProcessTree(h.cmd.Process, h.setpgid)
}
