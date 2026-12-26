package main

import (
	"archive/tar"
	"bufio"
	"compress/gzip"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/fdbase/fdbase/server/internal/platform/updater"
)

var releaseExecutableNames = []string{
	"fdbased",
	"fdbase",
	"fdbase-conformance",
	"fdbase-updater",
}

// resolveReleaseMigrateBinary locates the fdbased binary inside an extracted release directory,
// preferring the canonical systemd layout <releaseDir>/bin/fdbased and falling back to <releaseDir>/fdbased.
func resolveReleaseMigrateBinary(releaseDir string) (string, error) {
	binCandidate := filepath.Join(releaseDir, "bin", "fdbased")
	if st, err := os.Stat(binCandidate); err == nil && !st.IsDir() {
		return binCandidate, nil
	}
	rootCandidate := filepath.Join(releaseDir, "fdbased")
	if st, err := os.Stat(rootCandidate); err == nil && !st.IsDir() {
		return rootCandidate, nil
	}
	return "", fmt.Errorf("release binary missing at %s (and %s)", binCandidate, rootCandidate)
}

// normalizeReleaseBinLayout guarantees that whether a release tarball places binaries at the
// archive root (<releaseDir>/fdbased) or inside bin/ (<releaseDir>/bin/fdbased), BOTH paths exist
// with 0755 executable permissions so systemd ExecStart=/opt/fdbase/current/bin/fdbased and
// defaultMigrate never diverge.
func normalizeReleaseBinLayout(releaseDir string) error {
	binDir := filepath.Join(releaseDir, "bin")
	for _, name := range releaseExecutableNames {
		rootPath := filepath.Join(releaseDir, name)
		binPath := filepath.Join(binDir, name)

		rootInfo, rootErr := os.Lstat(rootPath)
		binInfo, binErr := os.Lstat(binPath)
		hasRoot := rootErr == nil && rootInfo.Mode().IsRegular()
		hasBin := binErr == nil && binInfo.Mode().IsRegular()

		if !hasRoot && !hasBin {
			continue
		}
		if hasRoot {
			_ = os.Chmod(rootPath, 0o755)
		}
		if hasBin {
			_ = os.Chmod(binPath, 0o755)
		}
		if hasRoot && !hasBin {
			if err := os.MkdirAll(binDir, 0o755); err != nil {
				return fmt.Errorf("create release bin dir: %w", err)
			}
			if err := linkOrCopyExecutable(rootPath, binPath); err != nil {
				return err
			}
		} else if hasBin && !hasRoot {
			if err := linkOrCopyExecutable(binPath, rootPath); err != nil {
				return err
			}
		}
	}
	return nil
}

func linkOrCopyExecutable(srcPath, dstPath string) error {
	_ = os.Remove(dstPath)
	if err := os.Link(srcPath, dstPath); err == nil {
		return os.Chmod(dstPath, 0o755)
	}
	in, err := os.Open(srcPath)
	if err != nil {
		return err
	}
	defer in.Close()

	out, err := os.OpenFile(dstPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o755)
	if err != nil {
		return err
	}
	_, copyErr := io.Copy(out, in)
	closeErr := out.Close()
	if copyErr != nil {
		return copyErr
	}
	if closeErr != nil {
		return closeErr
	}
	return os.Chmod(dstPath, 0o755)
}

func openReleaseArchiveStream(f io.Reader) (io.Reader, func(), error) {
	br := bufio.NewReaderSize(f, 64*1024)
	magic, err := br.Peek(4)
	if err != nil && !errors.Is(err, io.EOF) {
		return nil, func() {}, err
	}
	if len(magic) >= 2 && magic[0] == 0x1f && magic[1] == 0x8b {
		gz, gzErr := gzip.NewReader(br)
		if gzErr != nil {
			return nil, func() {}, gzErr
		}
		return gz, func() { _ = gz.Close() }, nil
	}
	if len(magic) >= 4 && magic[0] == 0x28 && magic[1] == 0xb5 && magic[2] == 0x2f && magic[3] == 0xfd {
		zr, zErr := updater.NewZstdReader(br)
		if zErr != nil {
			return nil, func() {}, zErr
		}
		return zr, func() { _ = zr.Close() }, nil
	}
	return nil, func() {}, errors.New("unsupported release archive compression (expected .tar.gz or .tar.zst)")
}

func extractReleaseTarGz(archivePath, destDir string) error {
	f, err := os.Open(archivePath)
	if err != nil {
		return err
	}
	defer f.Close()

	parentDir := filepath.Dir(destDir)
	if err := os.MkdirAll(parentDir, 0o755); err != nil {
		return err
	}
	tmpDir := destDir + ".extracting"
	_ = os.RemoveAll(tmpDir)
	if err := os.MkdirAll(tmpDir, 0o755); err != nil {
		return err
	}
	ok := false
	defer func() {
		if !ok {
			_ = os.RemoveAll(tmpDir)
		}
	}()

	tarStream, closeStream, err := openReleaseArchiveStream(f)
	if err != nil {
		return err
	}
	defer closeStream()

	tr := tar.NewReader(tarStream)
	const maxExtract = 1 << 30 // 1 GiB safety cap
	var written int64
	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return err
		}
		clean := filepath.Clean(strings.TrimPrefix(hdr.Name, "./"))
		if clean == "." || clean == "" {
			continue
		}
		if strings.HasPrefix(clean, "..") || filepath.IsAbs(clean) {
			return fmt.Errorf("unsafe tar path: %q", hdr.Name)
		}
		target := filepath.Join(tmpDir, clean)
		switch hdr.Typeflag {
		case tar.TypeDir:
			if err := os.MkdirAll(target, 0o755); err != nil {
				return err
			}
		case tar.TypeReg, tar.TypeRegA:
			if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
				return err
			}
			mode := os.FileMode(hdr.Mode) & 0o755
			if mode == 0 {
				mode = 0o644
			}
			out, err := os.OpenFile(target, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, mode)
			if err != nil {
				return err
			}
			n, copyErr := io.Copy(out, io.LimitReader(tr, maxExtract-written+1))
			closeErr := out.Close()
			if copyErr != nil {
				return copyErr
			}
			if closeErr != nil {
				return closeErr
			}
			written += n
			if written > maxExtract {
				return errors.New("release archive exceeded 1 GiB extraction limit")
			}
		default:
			return fmt.Errorf("disallowed tar entry type %d for %q", hdr.Typeflag, hdr.Name)
		}
	}

	if err := normalizeReleaseBinLayout(tmpDir); err != nil {
		return fmt.Errorf("normalize release binary layout: %w", err)
	}

	var oldBackup string
	if _, statErr := os.Lstat(destDir); statErr == nil {
		var rnd [4]byte
		_, _ = rand.Read(rnd[:])
		oldBackup = destDir + ".old." + hex.EncodeToString(rnd[:])
		if err := os.Rename(destDir, oldBackup); err != nil {
			return fmt.Errorf("move existing release dir aside: %w", err)
		}
	}
	if err := os.Rename(tmpDir, destDir); err != nil {
		if oldBackup != "" {
			_ = os.Rename(oldBackup, destDir)
		}
		return err
	}
	if oldBackup != "" {
		_ = os.RemoveAll(oldBackup)
	}
	ok = true
	return nil
}
