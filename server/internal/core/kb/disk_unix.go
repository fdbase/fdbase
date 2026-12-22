//go:build unix

package kb

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"
)

// CheckDiskWatermark inspects the host filesystem containing dataDir via syscall.Statfs
// and classifies utilization against the 85% warning and 95% upload-block thresholds.
func CheckDiskWatermark(dataDir string) (DiskWatermark, error) {
	target := strings.TrimSpace(dataDir)
	if target == "" {
		return DiskWatermark{}, fmt.Errorf("%w: empty dataDir", ErrInvalidInput)
	}
	absPath, err := filepath.Abs(target)
	if err != nil {
		return DiskWatermark{}, fmt.Errorf("kb: resolve dataDir: %w", err)
	}

	probe := absPath
	for {
		if _, err := os.Stat(probe); err == nil {
			break
		}
		parent := filepath.Dir(probe)
		if parent == probe {
			break
		}
		probe = parent
	}

	var st syscall.Statfs_t
	if err := syscall.Statfs(probe, &st); err != nil {
		return DiskWatermark{}, fmt.Errorf("kb: statfs %s: %w", probe, err)
	}
	if st.Bsize <= 0 {
		return DiskWatermark{}, fmt.Errorf("kb: invalid filesystem block size %d", st.Bsize)
	}

	bsize := uint64(st.Bsize)
	total := st.Blocks * bsize
	free := st.Bfree * bsize
	avail := st.Bavail * bsize

	var used uint64
	if total > avail {
		used = total - avail
	}
	var usedPct float64
	if total > 0 {
		usedPct = (float64(used) / float64(total)) * 100.0
	}

	return classifyDiskWatermark(probe, total, free, avail, used, usedPct, DefaultDiskWarnPercent, DefaultDiskBlockPercent), nil
}

func classifyDiskWatermark(path string, total, free, avail, used uint64, usedPct, warnPct, blockPct float64) DiskWatermark {
	wm := DiskWatermark{
		Path:        path,
		TotalBytes:  total,
		FreeBytes:   free,
		AvailBytes:  avail,
		UsedBytes:   used,
		UsedPercent: usedPct,
		Warning:     usedPct >= warnPct,
		Blocked:     usedPct >= blockPct,
		Status:      "ok",
	}
	switch {
	case wm.Blocked:
		wm.Status = "blocked"
	case wm.Warning:
		wm.Status = "warning"
	}
	return wm
}
