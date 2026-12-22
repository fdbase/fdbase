//go:build !linux && !darwin

package memory

// DetectHostMemoryMB returns FallbackHostMemoryMB on platforms without OS-specific memory probes.
func DetectHostMemoryMB() int {
	return FallbackHostMemoryMB
}
