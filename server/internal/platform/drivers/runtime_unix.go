//go:build unix

package drivers

import (
	"fmt"
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
	"syscall"
)

func canSwitchUID() bool {
	if os.Geteuid() == 0 {
		return true
	}
	if runtime.GOOS == "linux" {
		// Check effective Linux capability bitmask (CAP_SETGID=6, CAP_SETUID=7).
		if raw, err := os.ReadFile("/proc/self/status"); err == nil {
			for _, line := range strings.Split(string(raw), "\n") {
				if strings.HasPrefix(line, "CapEff:") {
					hexVal := strings.TrimSpace(strings.TrimPrefix(line, "CapEff:"))
					if mask, parseErr := strconv.ParseUint(hexVal, 16, 64); parseErr == nil {
						const capSetGIDBit = 1 << 6
						const capSetUIDBit = 1 << 7
						return (mask&capSetGIDBit) != 0 && (mask&capSetUIDBit) != 0
					}
				}
			}
		}
	}
	return false
}

func runtimePlatformCapabilities() RuntimeCapabilities {
	return RuntimeCapabilities{
		DriverName:                 DriverProcess,
		SupportsDualUID:            canSwitchUID(),
		SupportsProcessGroupKill:   true,
		SupportsOOMScoreAdj:        runtime.GOOS == "linux",
		SupportsContainerIsolation: false,
	}
}

func configureSysProcAttr(cmd *exec.Cmd, cfg ProcessConfig) error {
	attr := &syscall.SysProcAttr{
		Setpgid: cfg.Setpgid,
	}
	// Switching UID via syscall.Credential requires root or CAP_SETUID+CAP_SETGID.
	// Under hardened production manifests (UID 10001 + cap_drop=ALL + no-new-privileges=true),
	// fail closed with ErrDualUIDViolation when RequireDualUID is enabled rather than hitting
	// kernel EPERM; in local non-root dev (RequireDualUID=false), avoid attaching impossible creds.
	if cfg.AgentUID > 0 && cfg.AgentGID > 0 && (cfg.RequireDualUID || cfg.AgentUID != os.Geteuid()) {
		if cfg.AgentUID != os.Geteuid() && !canSwitchUID() {
			if cfg.RequireDualUID {
				return fmt.Errorf("%w: process driver cannot switch UID %d -> %d under non-root cap_drop=ALL; use container driver (FDBASE_RUNTIME_DRIVER=container) or UID 10002 supervisor socket (FDBASE_AGENT_SUPERVISOR_SOCKET)", ErrDualUIDViolation, os.Geteuid(), cfg.AgentUID)
			}
			cmd.SysProcAttr = attr
			return nil
		}
		attr.Credential = &syscall.Credential{
			Uid: uint32(cfg.AgentUID),
			Gid: uint32(cfg.AgentGID),
		}
	}
	cmd.SysProcAttr = attr
	return nil
}

func applyChildOOMScoreAdj(pid int, score int) {
	if runtime.GOOS != "linux" || pid <= 0 {
		return
	}
	path := fmt.Sprintf("/proc/%d/oom_score_adj", pid)
	_ = os.WriteFile(path, []byte(strconv.Itoa(score)), 0o644)
}

func terminateProcessTree(proc *os.Process, setpgid bool) error {
	if proc == nil {
		return nil
	}
	if setpgid {
		if err := syscall.Kill(-proc.Pid, syscall.SIGTERM); err == nil || err == syscall.ESRCH {
			return nil
		}
	}
	err := proc.Signal(syscall.SIGTERM)
	if err == os.ErrProcessDone {
		return nil
	}
	return err
}

func killProcessTree(proc *os.Process, setpgid bool) error {
	if setpgid {
		if err := syscall.Kill(-proc.Pid, syscall.SIGKILL); err == nil || err == syscall.ESRCH {
			return nil
		}
	}
	err := proc.Kill()
	if err == os.ErrProcessDone {
		return nil
	}
	return err
}
