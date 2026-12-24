//go:build !unix

package wire

import "net"

func listenUnixSocketRestricted(socketPath string) (net.Listener, error) {
	return net.Listen("unix", socketPath)
}
