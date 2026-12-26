//go:build !unix

package wire

import (
	"errors"
	"net"
	"os"
)

func SendReadOnlyFD(_ *net.UnixConn, _ *os.File, _ []byte) error {
	return errors.New("wire/uds: SCM_RIGHTS unsupported on this platform")
}

func RecvReadOnlyFD(_ *net.UnixConn) (*os.File, []byte, error) {
	return nil, nil, errors.New("wire/uds: SCM_RIGHTS unsupported on this platform")
}

func OpenReadOnlyCASFile(absPath string) (*os.File, os.FileInfo, error) {
	fi, err := os.Lstat(absPath)
	if err != nil {
		return nil, nil, err
	}
	f, err := os.Open(absPath)
	if err != nil {
		return nil, nil, err
	}
	return f, fi, nil
}
