//go:build darwin

package memory

import (
	"encoding/binary"
	"syscall"
)

// DetectHostMemoryMB returns total physical RAM in MiB on macOS via sysctl hw.memsize.
func DetectHostMemoryMB() int {
	raw, err := syscall.Sysctl("hw.memsize")
	if err != nil || len(raw) == 0 {
		return FallbackHostMemoryMB
	}
	// syscall.Sysctl strips one trailing NUL byte; pad back to 8 bytes for little-endian uint64.
	var buf [8]byte
	copy(buf[:], raw)
	bytes := binary.LittleEndian.Uint64(buf[:])
	if bytes == 0 {
		return FallbackHostMemoryMB
	}
	return int(bytes / (1024 * 1024))
}
