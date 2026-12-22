//go:build linux

package memory

import (
	"bufio"
	"os"
	"strconv"
	"strings"
)

const unreasonableLimitBytes = uint64(1) << 50 // 1 PiB sentinel for "unlimited" cgroup v1

// DetectHostMemoryMB returns the effective memory limit in MiB on Linux,
// honoring cgroup v2/v1 container limits when smaller than host MemTotal.
func DetectHostMemoryMB() int {
	hostBytes := readProcMemTotalBytes()
	cgroupBytes := readCgroupMemoryLimitBytes()

	effective := hostBytes
	if cgroupBytes > 0 && (effective == 0 || cgroupBytes < effective) {
		effective = cgroupBytes
	}
	if effective == 0 {
		return FallbackHostMemoryMB
	}
	return int(effective / (1024 * 1024))
}

func readCgroupMemoryLimitBytes() uint64 {
	// cgroup v2
	if data, err := os.ReadFile("/sys/fs/cgroup/memory.max"); err == nil {
		s := strings.TrimSpace(string(data))
		if s != "" && s != "max" {
			if v, err := strconv.ParseUint(s, 10, 64); err == nil && v > 0 && v < unreasonableLimitBytes {
				return v
			}
		}
	}
	// cgroup v1
	if data, err := os.ReadFile("/sys/fs/cgroup/memory/memory.limit_in_bytes"); err == nil {
		s := strings.TrimSpace(string(data))
		if v, err := strconv.ParseUint(s, 10, 64); err == nil && v > 0 && v < unreasonableLimitBytes {
			return v
		}
	}
	return 0
}

func readProcMemTotalBytes() uint64 {
	f, err := os.Open("/proc/meminfo")
	if err != nil {
		return 0
	}
	defer f.Close()

	scanner := bufio.NewScanner(f)
	for scanner.Scan() {
		line := scanner.Text()
		if strings.HasPrefix(line, "MemTotal:") {
			fields := strings.Fields(line)
			if len(fields) >= 2 {
				if kib, err := strconv.ParseUint(fields[1], 10, 64); err == nil {
					return kib * 1024
				}
			}
			break
		}
	}
	return 0
}
