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

// startCmdWithSecurityGuards starts cmd on Linux with kernel-enforced PR_SET_NO_NEW_PRIVS
// applied on a dedicated locked OS thread that exits without unlocking (so the Go runtime
// terminates the thread and PR_SET_NO_NEW_PRIVS never leaks onto unrelated goroutines).
func startCmdWithSecurityGuards(cmd *exec.Cmd, spec spawnSpec) error {
	if !spec.EnforceNoNewPrivs {
		return cmd.Start()
	}
	errCh := make(chan error, 1)
	go func() {
		// Lock OS thread and intentionally do NOT call runtime.UnlockOSThread so the
		// Go runtime cleanly terminates this OS thread once cmd.Start() finishes.
		runtime.LockOSThread()
		if _, _, errno := syscall.Syscall6(syscall.SYS_PRCTL, prSetNoNewPrivs, 1, 0, 0, 0, 0); errno != 0 {
			errCh <- fmt.Errorf("prctl(PR_SET_NO_NEW_PRIVS): %w", errno)
			return
		}
		errCh <- cmd.Start()
	}()
	return <-errCh
}

func applyChildOOMScoreAdj(pid int) {
	if pid <= 0 {
		return
	}
	_ = os.WriteFile(fmt.Sprintf("/proc/%d/oom_score_adj", pid), []byte(strconv.Itoa(500)), 0o644)
}
