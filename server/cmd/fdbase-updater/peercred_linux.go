//go:build linux

package main

import (
	"fmt"
	"net"
	"syscall"
)

// verifyUnixPeerCred enforces Linux SO_PEERCRED on an accepted Unix domain socket connection.
// Only root (UID 0) or the dedicated unprivileged fdbased user (default UID 10001) may connect.
func verifyUnixPeerCred(conn net.Conn, allowedUID uint32) error {
	uc, ok := conn.(*net.UnixConn)
	if !ok {
		return fmt.Errorf("expected unix socket connection, got %T", conn)
	}
	rawConn, err := uc.SyscallConn()
	if err != nil {
		return fmt.Errorf("syscall conn: %w", err)
	}
	var (
		ucred    *syscall.Ucred
		sockErr  error
		ctlErr   error
	)
	ctlErr = rawConn.Control(func(fd uintptr) {
		ucred, sockErr = syscall.GetsockoptUcred(int(fd), syscall.SOL_SOCKET, syscall.SO_PEERCRED)
	})
	if ctlErr != nil {
		return fmt.Errorf("control fd: %w", ctlErr)
	}
	if sockErr != nil {
		return fmt.Errorf("getsockopt SO_PEERCRED: %w", sockErr)
	}
	if ucred == nil {
		return fmt.Errorf("empty SO_PEERCRED result")
	}
	if ucred.Uid != 0 && ucred.Uid != allowedUID {
		return fmt.Errorf("unauthorized peer uid=%d (expected 0 or %d)", ucred.Uid, allowedUID)
	}
	return nil
}
