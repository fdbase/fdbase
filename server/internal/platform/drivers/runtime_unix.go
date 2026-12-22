//go:build unix

package drivers

import (
	"fmt"
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"syscall"
)

func runtimePlatformCapabilities() RuntimeCapabilities {
	return RuntimeCapabilities{
		DriverName:                 DriverProcess,
		SupportsDualUID:            true,
		SupportsProcessGroupKill:   true,
		SupportsOOMScoreAdj:        runtime.GOOS == "linux",
		SupportsContainerIsolation: false,
	}
}

func configureSysProcAttr(cmd *exec.Cmd, cfg ProcessConfig) {
	attr := &syscall.SysProcAttr{
		Setpgid: cfg.Setpgid,
	}
	// Only attach Credential when switching to a distinct non-root UID (or explicitly requested).
	if cfg.AgentUID > 0 && cfg.AgentGID > 0 && (cfg.RequireDualUID || cfg.AgentUID != os.Geteuid()) {
		attr.Credential = &syscall.Credential{
			Uid: uint32(cfg.AgentUID),
			Gid: uint32(cfg.AgentGID),
		}
	}
	cmd.SysProcAttr = attr
}

func applyChildOOMScoreAdj(pid int, score int) {
	if runtime.GOOS != "linux" || pid <= 0 {
		return
	}
	path := fmt.Sprintf("/proc/%d/oom_score_adj", pid)
	_ = os.WriteFile(path, []byte(strconv.Itoa(score)), 0o644)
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
