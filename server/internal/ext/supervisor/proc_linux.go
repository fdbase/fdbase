//go:build linux

package supervisor

import (
	"fmt"
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"syscall"
)

const prSetNoNewPrivs = 38 // Linux PR_SET_NO_NEW_PRIVS

func applyPlatformSysProcAttr(attr *syscall.SysProcAttr, _ spawnSpec) {
	// Ensure managed plugin processes cannot survive an unexpected parent crash.
	attr.Pdeathsig = syscall.SIGKILL
}

// startAndReapUnixCmd starts and reaps cmd on the SAME locked OS thread on Linux.
//
// Two Linux kernel invariants make keeping Start() and Wait() on the same locked OS thread essential:
//  1. PR_SET_NO_NEW_PRIVS is per-thread (task_struct) and inherited across fork/exec; exiting the
//     goroutine without UnlockOSThread causes Go to terminate the thread once the child exits so
//     PR_SET_NO_NEW_PRIVS never leaks onto unrelated goroutines.
//  2. PR_SET_PDEATHSIG (SysProcAttr.Pdeathsig) fires when the spawning OS thread exits — NOT when
//     the process exits. Keeping the spawning thread alive in cmd.Wait() for the child's lifetime
//     prevents premature SIGKILL while still guaranteeing kernel SIGKILL if fdbased itself crashes.
func startAndReapUnixCmd(cmd *exec.Cmd, spec spawnSpec) (*unixManagedProcess, error) {
	p := &unixManagedProcess{
		doneCh: make(chan struct{}),
	}
	type startResult struct {
		pid int
		err error
	}
	startCh := make(chan startResult, 1)

	go func() {
		// Lock OS thread and intentionally do NOT call runtime.UnlockOSThread so the
		// Go runtime cleanly terminates this OS thread after cmd.Wait() finishes.
		runtime.LockOSThread()
		if spec.EnforceNoNewPrivs {
			if _, _, errno := syscall.Syscall6(syscall.SYS_PRCTL, prSetNoNewPrivs, 1, 0, 0, 0, 0); errno != 0 {
				startCh <- startResult{err: fmt.Errorf("supervisor: prctl(PR_SET_NO_NEW_PRIVS): %w", errno)}
				return
			}
		}
		if err := cmd.Start(); err != nil {
			startCh <- startResult{err: fmt.Errorf("supervisor: start plugin process: %w", err)}
			return
		}
		pid := cmd.Process.Pid
		applyChildOOMScoreAdj(pid)
		p.pid = pid
		startCh <- startResult{pid: pid}

		waitErr := cmd.Wait()
		p.mu.Lock()
		p.waitErr = waitErr
		p.mu.Unlock()
		close(p.doneCh)
	}()

	res := <-startCh
	if res.err != nil {
		return nil, res.err
	}
	return p, nil
}

func applyChildOOMScoreAdj(pid int) {
	if pid <= 0 {
		return
	}
	_ = os.WriteFile(fmt.Sprintf("/proc/%d/oom_score_adj", pid), []byte(strconv.Itoa(500)), 0o644)
}
