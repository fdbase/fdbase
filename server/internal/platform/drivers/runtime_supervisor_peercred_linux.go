//go:build linux

package drivers

import (
	"fmt"
	"net"
	"syscall"
)

func getUnixPeerUID(conn net.Conn) (int, error) {
	uc, ok := conn.(*net.UnixConn)
	if !ok {
		return 0, fmt.Errorf("expected *net.UnixConn, got %T", conn)
	}
	rawConn, err := uc.SyscallConn()
	if err != nil {
		return 0, fmt.Errorf("unix syscall conn: %w", err)
	}
	var (
		ucred   *syscall.Ucred
		credErr error
	)
	if ctrlErr := rawConn.Control(func(fd uintptr) {
		ucred, credErr = syscall.GetsockoptUcred(int(fd), syscall.SOL_SOCKET, syscall.SO_PEERCRED)
	}); ctrlErr != nil {
		return 0, fmt.Errorf("SO_PEERCRED control: %w", ctrlErr)
	}
	if credErr != nil {
		return 0, fmt.Errorf("SO_PEERCRED getsockopt: %w", credErr)
	}
	if ucred == nil {
		return 0, fmt.Errorf("SO_PEERCRED returned nil credentials")
	}
	return int(ucred.Uid), nil
}
