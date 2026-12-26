package supervisor

import (
	"context"
	"fmt"
	"io"
	"strings"
	"sync"
	"time"

	"github.com/fdbase/fdbase/server/internal/platform/drivers"
)

type spawnSpec struct {
	Command               string
	Args                  []string
	WorkDir               string
	EnvMap                map[string]string
	EnvSlice              []string
	AgentUID              int
	AgentGID              int
	AgentSupervisorSocket string
	RequireDualUID        bool
	EnforceNoNewPrivs     bool
	Stdout                io.Writer
	Stderr                io.Writer
}

type managedProcess interface {
	PID() int
	Done() <-chan struct{}
	WaitErr() error
	TerminateGroup(grace time.Duration) error
	KillGroup() error
}

func spawnManagedProcess(ctx context.Context, spec spawnSpec) (managedProcess, error) {
	if sock := strings.TrimSpace(spec.AgentSupervisorSocket); sock != "" {
		return spawnViaAgentSupervisor(ctx, sock, spec)
	}
	return spawnLocalProcess(spec)
}

func spawnViaAgentSupervisor(ctx context.Context, sockPath string, spec spawnSpec) (managedProcess, error) {
	rt := drivers.NewSupervisorRuntime(sockPath, spec.AgentUID, spec.AgentGID)
	pCfg := drivers.ProcessConfig{
		Command:          spec.Command,
		Args:             spec.Args,
		WorkDir:          spec.WorkDir,
		EnvWhitelist:     spec.EnvMap,
		AgentUID:         spec.AgentUID,
		AgentGID:         spec.AgentGID,
		RequireDualUID:   spec.RequireDualUID,
		ChildOOMScoreAdj: drivers.DefaultChildOOMScoreAdj,
		Setpgid:          true,
	}
	handle, err := rt.Spawn(ctx, pCfg)
	if err != nil {
		if strings.Contains(err.Error(), drivers.ErrDualUIDViolation.Error()) {
			return nil, fmt.Errorf("%w: %v", ErrDualUIDViolation, err)
		}
		return nil, err
	}
	p := &delegatedProcess{
		handle: handle,
		doneCh: make(chan struct{}),
	}
	stdoutDst := spec.Stdout
	if stdoutDst == nil {
		stdoutDst = io.Discard
	}
	stderrDst := spec.Stderr
	if stderrDst == nil {
		stderrDst = io.Discard
	}
	go func() {
		_, _ = io.Copy(stdoutDst, handle.Stdout())
	}()
	go func() {
		_, _ = io.Copy(stderrDst, handle.Stderr())
	}()
	go func() {
		defer close(p.doneCh)
		p.mu.Lock()
		p.waitErr = handle.Wait()
		p.mu.Unlock()
	}()
	return p, nil
}

type delegatedProcess struct {
	handle  drivers.ProcessHandle
	doneCh  chan struct{}
	mu      sync.Mutex
	waitErr error
}

func (p *delegatedProcess) PID() int              { return p.handle.PID() }
func (p *delegatedProcess) Done() <-chan struct{} { return p.doneCh }
func (p *delegatedProcess) WaitErr() error {
	<-p.doneCh
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.waitErr
}

func (p *delegatedProcess) TerminateGroup(grace time.Duration) error {
	if grace <= 0 {
		grace = DefaultGracefulStopTimeout
	}
	// Step 1: Send SIGTERM to the remote process group when supported, allowing clean drain.
	type gracefulTerminator interface {
		TerminateTree() error
	}
	if gt, ok := p.handle.(gracefulTerminator); ok {
		_ = gt.TerminateTree()
	} else {
		_ = p.handle.KillTree()
	}
	timer := time.NewTimer(grace)
	defer timer.Stop()
	select {
	case <-p.doneCh:
		return nil
	case <-timer.C:
		// Step 2: Grace period expired -> escalate to SIGKILL.
		_ = p.handle.KillTree()
		<-p.doneCh
		return nil
	}
}

func (p *delegatedProcess) KillGroup() error {
	_ = p.handle.KillTree()
	<-p.doneCh
	return nil
}
