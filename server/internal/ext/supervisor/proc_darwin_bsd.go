//go:build unix && !linux

package supervisor

import (
	"fmt"
	"os"
	"os/exec"
	"sync"
	"syscall"
)

const (
	// PluginParentWatchFDEnvKey tells non-Linux child processes which inherited pipe FD (3)
	// closes with EOF immediately if the parent supervisor dies unexpectedly (PR_SET_PDEATHSIG analog).
	PluginParentWatchFDEnvKey = "FDBASE_PARENT_WATCH_FD"
)

var (
	darwinActiveProcsMu sync.Mutex
	darwinActiveProcs   = make(map[int]*unixManagedProcess)
)

func applyPlatformSysProcAttr(_ *syscall.SysProcAttr, _ spawnSpec) {}

// startAndReapUnixCmd on macOS/BSD (which lack Linux PR_SET_PDEATHSIG) attaches a read-end
// parent-death watchdog pipe (FD 3, exposed via FDBASE_PARENT_WATCH_FD=3) whose write end stays
// open only for the lifetime of this supervisor process, AND tracks the child process group
// in darwinActiveProcs for deterministic cleanup if the supervisor shuts down.
func startAndReapUnixCmd(cmd *exec.Cmd, _ spawnSpec) (*unixManagedProcess, error) {
	watchR, watchW, pipeErr := os.Pipe()
	if pipeErr == nil {
		cmd.ExtraFiles = append(cmd.ExtraFiles, watchR)
		cmd.Env = append(cmd.Env, fmt.Sprintf("%s=%d", PluginParentWatchFDEnvKey, 3+len(cmd.ExtraFiles)-1))
	}

	if err := cmd.Start(); err != nil {
		if watchR != nil {
			_ = watchR.Close()
		}
		if watchW != nil {
			_ = watchW.Close()
		}
		return nil, fmt.Errorf("supervisor: start plugin process: %w", err)
	}
	// Parent closes the read end immediately so only the child holds watchR;
	// if parent crashes, the kernel closes watchW and the child observes EOF on FD 3.
	if watchR != nil {
		_ = watchR.Close()
	}

	p := &unixManagedProcess{
		pid:    cmd.Process.Pid,
		doneCh: make(chan struct{}),
	}

	darwinActiveProcsMu.Lock()
	darwinActiveProcs[p.pid] = p
	darwinActiveProcsMu.Unlock()

	go func() {
		waitErr := cmd.Wait()
		if watchW != nil {
			_ = watchW.Close()
		}
		darwinActiveProcsMu.Lock()
		delete(darwinActiveProcs, p.pid)
		darwinActiveProcsMu.Unlock()

		p.mu.Lock()
		p.waitErr = waitErr
		p.mu.Unlock()
		close(p.doneCh)
	}()
	return p, nil
}

// CleanupTrackedDarwinProcesses terminates any tracked macOS/BSD plugin process groups.
func CleanupTrackedDarwinProcesses() {
	darwinActiveProcsMu.Lock()
	procs := make([]*unixManagedProcess, 0, len(darwinActiveProcs))
	for _, p := range darwinActiveProcs {
		procs = append(procs, p)
	}
	darwinActiveProcsMu.Unlock()
	for _, p := range procs {
		_ = p.KillGroup()
	}
}
