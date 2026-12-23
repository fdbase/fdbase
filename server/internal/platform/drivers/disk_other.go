//go:build !unix

package drivers

import (
	"fmt"
	"strings"
)

const (
	DefaultDiskWarnPercent  float64 = 85.0
	DefaultDiskBlockPercent float64 = 95.0
)

// DiskWatermark reports host filesystem utilization for disk self-protection (85% warn / 95% block).
type DiskWatermark struct {
	Path        string  `json:"path"`
	TotalBytes  uint64  `json:"total_bytes"`
	FreeBytes   uint64  `json:"free_bytes"`
	AvailBytes  uint64  `json:"avail_bytes"`
	UsedBytes   uint64  `json:"used_bytes"`
	UsedPercent float64 `json:"used_percent"`
	Warning     bool    `json:"warning"`
	Blocked     bool    `json:"blocked"`
	Status      string  `json:"status"`
}

// CheckDiskWatermark falls back to a non-blocking report on non-Unix platforms.
func CheckDiskWatermark(dataDir string) (DiskWatermark, error) {
	target := strings.TrimSpace(dataDir)
	if target == "" {
		return DiskWatermark{}, fmt.Errorf("%w: empty dataDir", ErrInvalidPath)
	}
	return DiskWatermark{
		Path:   target,
		Status: "ok",
	}, nil
}
