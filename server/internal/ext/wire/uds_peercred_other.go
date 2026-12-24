//go:build !linux && !darwin

package wire

import (
	"fmt"
	"net"
	"runtime"
)

func getUnixPeerUID(_ net.Conn) (int, error) {
	return 0, fmt.Errorf("peer credential verification unsupported on %s", runtime.GOOS)
}
