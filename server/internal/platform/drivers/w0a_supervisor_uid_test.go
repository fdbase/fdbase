package drivers

import (
	"context"
	"errors"
	"net"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestSupervisorRuntime_ReversePeerUIDVerification(t *testing.T) {
	// Use a short /tmp path so Unix socket path stays well under macOS 104-byte sun_path limit.
	sockDir, err := os.MkdirTemp("/tmp", "fdbw0a")
	if err != nil {
		t.Fatalf("MkdirTemp: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(sockDir) })
	sockPath := filepath.Join(sockDir, "s.sock")

	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatalf("listen unix: %v", err)
	}
	defer ln.Close()

	receivedBytes := make(chan int, 2)
	go func() {
		for {
			c, aErr := ln.Accept()
			if aErr != nil {
				return
			}
			go func(conn net.Conn) {
				defer conn.Close()
				_ = conn.SetReadDeadline(time.Now().Add(300 * time.Millisecond))
				buf := make([]byte, 64)
				n, _ := conn.Read(buf)
				receivedBytes <- n
			}(c)
		}
	}()

	rt := NewSupervisorRuntime(sockPath, 10002, 10002)
	rt.currentEUID = func() int { return 10001 }
	// Simulate rogue/spoofed socket server running as UID 9999 instead of AgentUID 10002.
	rt.peerUIDFn = func(net.Conn) (int, error) { return 9999, nil }

	_, err = rt.Spawn(context.Background(), ProcessConfig{
		Command:        "/bin/echo",
		Args:           []string{"hello"},
		WorkDir:        sockDir,
		AgentUID:       10002,
		AgentGID:       10002,
		RequireDualUID: true,
	})
	if !errors.Is(err, ErrPeerUIDMismatch) {
		t.Fatalf("expected ErrPeerUIDMismatch when supervisor UDS server UID != AgentUID, got %v", err)
	}

	// Confirm zero spawn payload bytes were transmitted before disconnecting the unauthorized peer.
	select {
	case n := <-receivedBytes:
		if n != 0 {
			t.Fatalf("expected 0 bytes transmitted to unauthorized UDS server, got %d", n)
		}
	case <-time.After(500 * time.Millisecond):
	}
}
