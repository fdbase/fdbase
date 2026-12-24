//go:build darwin

package drivers

import (
	"fmt"
	"net"

	"golang.org/x/sys/unix"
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
		xucred  *unix.Xucred
		credErr error
	)
	if ctrlErr := rawConn.Control(func(fd uintptr) {
		xucred, credErr = unix.GetsockoptXucred(int(fd), unix.SOL_LOCAL, unix.LOCAL_PEERCRED)
	}); ctrlErr != nil {
		return 0, fmt.Errorf("LOCAL_PEERCRED control: %w", ctrlErr)
	}
	if credErr != nil {
		return 0, fmt.Errorf("LOCAL_PEERCRED getsockopt: %w", credErr)
	}
	if xucred == nil {
		return 0, fmt.Errorf("LOCAL_PEERCRED returned nil credentials")
	}
	return int(xucred.Uid), nil
}
