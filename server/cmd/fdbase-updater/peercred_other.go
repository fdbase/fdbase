//go:build !linux

package main

import (
	"fmt"
	"net"
	"runtime"
)

// verifyUnixPeerCred fails closed on non-Linux platforms where Linux SO_PEERCRED is unavailable.
func verifyUnixPeerCred(_ net.Conn, _ uint32) error {
	return fmt.Errorf("SO_PEERCRED peer authentication is unsupported on %s (fail-closed)", runtime.GOOS)
}
