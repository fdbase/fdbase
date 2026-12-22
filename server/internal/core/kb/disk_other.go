//go:build !unix

package kb

import (
	"fmt"
	"strings"
)

// CheckDiskWatermark falls back to a non-blocking report on non-Unix platforms.
func CheckDiskWatermark(dataDir string) (DiskWatermark, error) {
	target := strings.TrimSpace(dataDir)
	if target == "" {
		return DiskWatermark{}, fmt.Errorf("%w: empty dataDir", ErrInvalidInput)
	}
	return DiskWatermark{
		Path:   target,
		Status: "ok",
	}, nil
}
