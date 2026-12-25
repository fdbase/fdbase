//go:build !unix

package supervisor

import (
	"fmt"
	"io"
	"os/exec"
	"sync"
	"time"
)

func spawnLocalProcess(spec spawnSpec) (managedProcess, error) {
	if spec.RequireDualUID {
		return nil, fmt.Errorf("%w: dual-UID process execution requires a Unix host", ErrDualUIDViolation)
	}
	cmd := exec.Command(spec.Command, spec.Args...)
	if spec.WorkDir != "" {
		cmd.Dir = spec.WorkDir
	}
	cmd.Env = append([]string(nil), spec.EnvSlice...)
	cmd.Stdout = io.Discard
	cmd.Stderr = io.Discard
	if err := cmd.Start(); err != nil {
		return nil, fmt.Errorf("supervisor: start plugin process: %w", err)
	}
	p := &fallbackManagedProcess{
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

type fallbackManagedProcess struct {
	cmd     *exec.Cmd
	pid     int
	doneCh  chan struct{}
	mu      sync.Mutex
	waitErr error
}

func (p *fallbackManagedProcess) PID() int              { return p.pid }
func (p *fallbackManagedProcess) Done() <-chan struct{} { return p.doneCh }
func (p *fallbackManagedProcess) WaitErr() error {
	<-p.doneCh
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.waitErr
}

func (p *fallbackManagedProcess) TerminateGroup(_ time.Duration) error {
	return p.KillGroup()
}

func (p *fallbackManagedProcess) KillGroup() error {
	if p.cmd != nil && p.cmd.Process != nil {
		_ = p.cmd.Process.Kill()
	}
	<-p.doneCh
	return nil
}
