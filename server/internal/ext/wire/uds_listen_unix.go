//go:build unix

package wire

import (
	"net"
	"sync"
	"syscall"
)

var udsUmaskMu sync.Mutex

// listenUnixSocketRestricted binds a Unix Domain Socket atomically under umask 0o177
// so the socket inode is created with 0o600 permissions without a Listen->Chmod TOCTOU window.
func listenUnixSocketRestricted(socketPath string) (net.Listener, error) {
	udsUmaskMu.Lock()
	oldMask := syscall.Umask(0o177)
	ln, err := net.Listen("unix", socketPath)
	syscall.Umask(oldMask)
	udsUmaskMu.Unlock()
	return ln, err
}
