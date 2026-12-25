//go:build unix && !linux

package supervisor

import (
	"fmt"
	"os/exec"
	"syscall"
)

func applyPlatformSysProcAttr(_ *syscall.SysProcAttr, _ spawnSpec) {}

func startAndReapUnixCmd(cmd *exec.Cmd, _ spawnSpec) (*unixManagedProcess, error) {
	if err := cmd.Start(); err != nil {
		return nil, fmt.Errorf("supervisor: start plugin process: %w", err)
	}
	p := &unixManagedProcess{
		pid:    cmd.Process.Pid,
		doneCh: make(chan struct{}),
	}
	go func() {
		waitErr := cmd.Wait()
		p.mu.Lock()
		p.waitErr = waitErr
		p.mu.Unlock()
		close(p.doneCh)
	}()
	return p, nil
}
