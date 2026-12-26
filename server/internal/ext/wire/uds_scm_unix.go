//go:build unix

package wire

import (
	"errors"
	"fmt"
	"net"
	"os"
	"syscall"
)

// SendReadOnlyFD passes an open read-only file descriptor (O_RDONLY) for a local immutable
// CAS blob across a Unix Domain Socket using kernel SCM_RIGHTS ancillary data (zero user-space
// copies, pure Go CGO_ENABLED=0). meta carries an optional small descriptor payload (e.g. sha256).
func SendReadOnlyFD(conn *net.UnixConn, file *os.File, meta []byte) error {
	if conn == nil || file == nil {
		return errors.New("wire/uds: unix conn and file are required for SCM_RIGHTS")
	}
	if len(meta) == 0 {
		meta = []byte{1} // Unix SCM_RIGHTS requires at least 1 byte of normal data on macOS/Linux.
	}
	rights := syscall.UnixRights(int(file.Fd()))
	n, oobn, err := conn.WriteMsgUnix(meta, rights, nil)
	if err != nil {
		return fmt.Errorf("wire/uds: WriteMsgUnix SCM_RIGHTS: %w", err)
	}
	if n != len(meta) || oobn != len(rights) {
		return fmt.Errorf("wire/uds: short SCM_RIGHTS send (data=%d/%d oob=%d/%d)", n, len(meta), oobn, len(rights))
	}
	DefaultMetrics.ZeroCopyFDSentTotal.Add(1)
	return nil
}

// RecvReadOnlyFD receives a file descriptor passed via SCM_RIGHTS on conn along with its metadata bytes.
func RecvReadOnlyFD(conn *net.UnixConn) (*os.File, []byte, error) {
	if conn == nil {
		return nil, nil, errors.New("wire/uds: unix conn is required for SCM_RIGHTS")
	}
	buf := make([]byte, 4096)
	oob := make([]byte, syscall.CmsgSpace(4))
	n, oobn, _, _, err := conn.ReadMsgUnix(buf, oob)
	if err != nil {
		return nil, nil, fmt.Errorf("wire/uds: ReadMsgUnix SCM_RIGHTS: %w", err)
	}
	scms, err := syscall.ParseSocketControlMessage(oob[:oobn])
	if err != nil {
		return nil, nil, fmt.Errorf("wire/uds: parse control message: %w", err)
	}
	for _, scm := range scms {
		fds, fdErr := syscall.ParseUnixRights(&scm)
		if fdErr != nil {
			continue
		}
		if len(fds) > 0 {
			// Close any extra unexpected FDs defensively.
			for _, extra := range fds[1:] {
				_ = syscall.Close(extra)
			}
			f := os.NewFile(uintptr(fds[0]), "fdbase-cas-ro-fd")
			if f == nil {
				_ = syscall.Close(fds[0])
				return nil, nil, errors.New("wire/uds: failed to wrap received FD")
			}
			return f, append([]byte(nil), buf[:n]...), nil
		}
	}
	return nil, nil, errors.New("wire/uds: no file descriptor received in SCM_RIGHTS control message")
}

// OpenReadOnlyCASFile opens a local CAS blob file strictly with O_RDONLY (never writable)
// and verifies it is a regular file (never a symlink/FIFO/device).
func OpenReadOnlyCASFile(absPath string) (*os.File, os.FileInfo, error) {
	fi, err := os.Lstat(absPath)
	if err != nil {
		return nil, nil, err
	}
	if !fi.Mode().IsRegular() {
		return nil, nil, fmt.Errorf("wire/uds: refusing to pass non-regular CAS path %q", absPath)
	}
	f, err := os.OpenFile(absPath, os.O_RDONLY, 0)
	if err != nil {
		return nil, nil, err
	}
	return f, fi, nil
}
