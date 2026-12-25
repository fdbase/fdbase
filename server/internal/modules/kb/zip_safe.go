package kb

import (
	"archive/zip"
	"bytes"
	"fmt"
	"io"
)

const (
	// Safe ZIP extraction limits to prevent Zip Bombs / OOM on DOCX/PPTX fallback parsing.
	maxSafeZipEntries    = 2000
	maxSafeZipEntryBytes = 16 << 20 // 16 MiB per single XML entry
	maxSafeZipTotalBytes = 32 << 20 // 32 MiB total decompressed bytes across entire archive
	maxSafeZipRatio      = 100      // Maximum uncompressed:compressed ratio (100:1)
)

// safeZipReader wraps archive/zip.Reader with entry count, total decompressed size,
// per-entry size, and compression ratio guards against Zip Bombs.
type safeZipReader struct {
	zr        *zip.Reader
	totalRead int64
}

func openSafeZipReader(data []byte) (*safeZipReader, error) {
	zr, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return nil, err
	}
	if len(zr.File) > maxSafeZipEntries {
		return nil, fmt.Errorf("%w: archive exceeds max %d entries", ErrTooLarge, maxSafeZipEntries)
	}
	var declaredTotal uint64
	for _, f := range zr.File {
		if f.UncompressedSize64 > uint64(maxSafeZipEntryBytes) {
			return nil, fmt.Errorf("%w: zip entry %q exceeds %d bytes", ErrTooLarge, f.Name, maxSafeZipEntryBytes)
		}
		declaredTotal += f.UncompressedSize64
		if declaredTotal > uint64(maxSafeZipTotalBytes) {
			return nil, fmt.Errorf("%w: archive total uncompressed size exceeds %d bytes", ErrTooLarge, maxSafeZipTotalBytes)
		}
		if f.UncompressedSize64 > 4096 && f.CompressedSize64 > 0 && f.UncompressedSize64/maxSafeZipRatio > f.CompressedSize64 {
			return nil, fmt.Errorf("%w: suspicious zip compression ratio in %q", ErrTooLarge, f.Name)
		}
	}
	return &safeZipReader{zr: zr}, nil
}

func (s *safeZipReader) ReadEntry(f *zip.File, entryCap int64) ([]byte, error) {
	if entryCap <= 0 || entryCap > maxSafeZipEntryBytes {
		entryCap = maxSafeZipEntryBytes
	}
	remaining := int64(maxSafeZipTotalBytes) - s.totalRead
	if remaining <= 0 {
		return nil, fmt.Errorf("%w: archive total decompressed limit exceeded", ErrTooLarge)
	}
	limit := entryCap
	if limit > remaining {
		limit = remaining
	}

	rc, err := f.Open()
	if err != nil {
		return nil, err
	}
	defer rc.Close()

	// Read up to limit+1 bytes to detect overflow even when ZIP headers lie about UncompressedSize64.
	raw, err := io.ReadAll(io.LimitReader(rc, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(raw)) > limit {
		return nil, fmt.Errorf("%w: zip entry %q exceeds decompressed size budget", ErrTooLarge, f.Name)
	}
	// Verify actual compression ratio against compressed header size (ignoring tiny <= 4KB entries, overflow-safe).
	if len(raw) > 4096 && f.CompressedSize64 > 0 && uint64(len(raw))/maxSafeZipRatio > f.CompressedSize64 {
		return nil, fmt.Errorf("%w: actual zip compression ratio exceeds %d:1 in %q", ErrTooLarge, maxSafeZipRatio, f.Name)
	}
	s.totalRead += int64(len(raw))
	return raw, nil
}
