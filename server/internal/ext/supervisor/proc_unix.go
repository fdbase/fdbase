//go:build unix

package supervisor

import (
	"fmt"
	"io"
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

func canSwitchUID() bool {
	if os.Geteuid() == 0 {
		return true
	}
	if runtime.GOOS == "linux" {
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

func spawnLocalProcess(spec spawnSpec) (managedProcess, error) {
	if strings.TrimSpace(spec.Command) == "" {
		return nil, fmt.Errorf("%w: command is empty", ErrInvalidPackage)
	}

	cmd := exec.Command(spec.Command, spec.Args...)
	if spec.WorkDir != "" {
		cmd.Dir = spec.WorkDir
	}
	// Strictly isolated environment slice (never inherits os.Environ()).
	cmd.Env = append([]string(nil), spec.EnvSlice...)
	cmd.Stdout = io.Discard
	cmd.Stderr = io.Discard

	attr := &syscall.SysProcAttr{
		Setpgid: true,
	}
	applyPlatformSysProcAttr(attr, spec)

	if spec.AgentUID > 0 && spec.AgentGID > 0 && (spec.RequireDualUID || spec.AgentUID != os.Geteuid()) {
		if spec.RequireDualUID && spec.AgentUID == os.Geteuid() {
			return nil, fmt.Errorf("%w: control plane EUID %d must differ from plugin AgentUID %d", ErrDualUIDViolation, os.Geteuid(), spec.AgentUID)
		}
		if spec.AgentUID != os.Geteuid() && !canSwitchUID() {
			if spec.RequireDualUID {
				return nil, fmt.Errorf("%w: cannot drop privileges UID %d -> %d without root/CAP_SETUID; configure FDBASE_AGENT_SUPERVISOR_SOCKET", ErrDualUIDViolation, os.Geteuid(), spec.AgentUID)
			}
		} else if spec.AgentUID != os.Geteuid() {
			attr.Credential = &syscall.Credential{
				Uid:         uint32(spec.AgentUID),
				Gid:         uint32(spec.AgentGID),
				NoSetGroups: true,
			}
		}
	}
	cmd.SysProcAttr = attr

	if err := startCmdWithSecurityGuards(cmd, spec); err != nil {
		return nil, fmt.Errorf("supervisor: start plugin process: %w", err)
	}
	applyChildOOMScoreAdj(cmd.Process.Pid)

	p := &unixManagedProcess{
		cmd:    cmd,
		pid:    cmd.Process.Pid,
		doneCh: make(chan struct{}),
	}
	go func() {
		err := cmd.Wait()
		p.mu.Lock()
		p.waitErr = err
		p.mu.Unlock()
		close(p.doneCh)
	}()
	return p, nil
}

type unixManagedProcess struct {
	cmd     *exec.Cmd
	pid     int
	doneCh  chan struct{}
	mu      sync.Mutex
	waitErr error
}

func (p *unixManagedProcess) PID() int              { return p.pid }
func (p *unixManagedProcess) Done() <-chan struct{} { return p.doneCh }

func (p *unixManagedProcess) WaitErr() error {
	<-p.doneCh
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.waitErr
}

// TerminateGroup sends SIGTERM to the entire child process group (-pgid), waits up to grace,
// and escalates to SIGKILL on the entire process group (-pgid) so zero residual child/grandchild
// processes remain.
func (p *unixManagedProcess) TerminateGroup(grace time.Duration) error {
	if p.pid <= 0 {
		return nil
	}
	if grace <= 0 {
		grace = DefaultGracefulStopTimeout
	}
	// Already exited?
	select {
	case <-p.doneCh:
		// Still sweep process group with SIGKILL in case a detached grandchild outlived the leader.
		_ = syscall.Kill(-p.pid, syscall.SIGKILL)
		return nil
	default:
	}

	// Step 1: SIGTERM entire process group.
	_ = syscall.Kill(-p.pid, syscall.SIGTERM)

	timer := time.NewTimer(grace)
	defer timer.Stop()
	select {
	case <-p.doneCh:
		// Ensure no straggler grandchildren remain in the process group.
		_ = syscall.Kill(-p.pid, syscall.SIGKILL)
		return nil
	case <-timer.C:
	}

	// Step 2: Grace period expired -> SIGKILL entire process group and reap leader.
	return p.KillGroup()
}

// KillGroup immediately sends SIGKILL to the entire child process group (-pgid) and waits for reap.
func (p *unixManagedProcess) KillGroup() error {
	if p.pid <= 0 {
		return nil
	}
	if err := syscall.Kill(-p.pid, syscall.SIGKILL); err != nil && err != syscall.ESRCH {
		_ = p.cmd.Process.Kill()
	}
	<-p.doneCh
	return nil
}

// isProcessAlive reports whether pid still exists in the OS process table (used in tests/health checks).
func isProcessAlive(pid int) bool {
	if pid <= 0 {
		return false
	}
	err := syscall.Kill(pid, 0)
	return err == nil || err == syscall.EPERM
}
