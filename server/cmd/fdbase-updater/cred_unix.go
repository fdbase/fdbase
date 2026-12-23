//go:build unix

package main

import (
	"os"
	"os/exec"
	"syscall"
)

// dropPrivileges configures cmd to execute under (uid, gid) when fdbase-updater is running as root (UID 0).
func dropPrivileges(cmd *exec.Cmd, uid, gid uint32) {
	if cmd == nil || os.Geteuid() != 0 {
		return
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{
		Credential: &syscall.Credential{
			Uid: uid,
			Gid: gid,
		},
	}
}

// chownForFDBased ensures files shared with fdbased (such as upgrade-events.jsonl) are owned by 10001:10001.
func chownForFDBased(path string, uid, gid int) {
	if os.Geteuid() != 0 {
		return
	}
	_ = os.Chown(path, uid, gid)
}

// chownRootOnly ensures privileged updater state and staging directories are owned strictly by root:root.
func chownRootOnly(path string) {
	if os.Geteuid() != 0 {
		return
	}
	_ = os.Chown(path, 0, 0)
}
