//go:build !linux

package main

import "net"

// verifyUnixPeerCred is a non-Linux build stub so `go test ./...` compiles and runs on macOS/other OSes.
// Production OEM/systemd deployments run on Linux where peercred_linux.go enforces kernel SO_PEERCRED.
func verifyUnixPeerCred(_ net.Conn, _ uint32) error {
	return nil
}
