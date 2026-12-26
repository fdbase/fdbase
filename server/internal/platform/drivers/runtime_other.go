//go:build !unix

package drivers

import (
	"os"
	"os/exec"
)

func runtimePlatformCapabilities() RuntimeCapabilities {
	return RuntimeCapabilities{
		DriverName:                 DriverProcess,
		SupportsDualUID:            false,
		SupportsProcessGroupKill:   false,
		SupportsOOMScoreAdj:        false,
		SupportsContainerIsolation: false,
	}
}

func configureSysProcAttr(_ *exec.Cmd, cfg ProcessConfig) error {
	if cfg.RequireDualUID {
		return ErrDualUIDViolation
	}
	return nil
}

func applyChildOOMScoreAdj(_ int, _ int) {}

func terminateProcessTree(proc *os.Process, setpgid bool) error {
	return killProcessTree(proc, setpgid)
}

func killProcessTree(proc *os.Process, _ bool) error {
	err := proc.Kill()
	if err == os.ErrProcessDone {
		return nil
	}
	return err
}
