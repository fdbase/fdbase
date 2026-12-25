//go:build unix && !linux

package supervisor

import (
	"os/exec"
	"syscall"
)

func applyPlatformSysProcAttr(_ *syscall.SysProcAttr, _ spawnSpec) {}

func startCmdWithSecurityGuards(cmd *exec.Cmd, _ spawnSpec) error {
	return cmd.Start()
}

func applyChildOOMScoreAdj(_ int) {}
