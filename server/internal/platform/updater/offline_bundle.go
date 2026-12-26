package updater

import (
	"archive/tar"
	"bufio"
	"bytes"
	"compress/gzip"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
)

const (
	// DefaultMaxBundleExtractBytes caps total extracted .fdbpkg payload size (2 GiB) against tar bombs.
	DefaultMaxBundleExtractBytes int64 = 2 << 30
	// DefaultMaxBundleEntries caps maximum files inside a single .fdbpkg archive.
	DefaultMaxBundleEntries = 4096
)

var (
	ErrBundleInvalidFormat   = errors.New("updater: unsupported or corrupt .fdbpkg archive format")
	ErrBundlePathTraversal   = errors.New("updater: unsafe path inside .fdbpkg archive")
	ErrBundleTooLarge        = errors.New("updater: .fdbpkg archive exceeds size or entry limit")
	ErrBundleMissingManifest = errors.New("updater: .fdbpkg archive missing manifest.json or manifest.json.sig")
)

// OfflineBundleOptions configures streaming verification and extraction of an air-gapped .fdbpkg bundle.
type OfflineBundleOptions struct {
	// StagingRoot is typically <DataDir>/cache/updates/staging (0750 fdbased:fdbased).
	StagingRoot string
	// Verifier verifies the embedded manifest.json + manifest.json.sig (fail-closed).
	Verifier *Verifier
	// MaxExtractBytes overrides DefaultMaxBundleExtractBytes when > 0.
	MaxExtractBytes int64
	// MaxEntries overrides DefaultMaxBundleEntries when > 0.
	MaxEntries int
}

// OfflineBundleResult reports the verified manifest and staged artifact paths extracted from a .fdbpkg bundle.
type OfflineBundleResult struct {
	Manifest       *Manifest         `json:"manifest"`
	ManifestBytes  []byte            `json:"-"`
	SigBytes       []byte            `json:"-"`
	StagingDir     string            `json:"staging_dir"`
	ExtractedFiles map[string]string `json:"extracted_files"` // archive rel path -> sha256 hex
	TotalBytes     int64             `json:"total_bytes"`
}

// VerifyAndExtractBundle verifies the embedded manifest.json + manifest.json.sig (and optional
// SHA256SUMS + SHA256SUMS.sig) IN MEMORY via Ed25519 + seq anti-rollback BEFORE writing any
// payload files to disk, then extracts and verifies SHA-256 checksums of all payload artifacts
// into an isolated staging directory under StagingRoot. On any failure, zero untrusted files
// remain on disk (fail-closed).
func VerifyAndExtractBundle(r io.Reader, opts OfflineBundleOptions) (*OfflineBundleResult, error) {
	if r == nil {
		return nil, ErrBundleInvalidFormat
	}
	if opts.Verifier == nil {
		return nil, errors.New("updater: verifier is required for offline bundle extraction")
	}
	if strings.TrimSpace(opts.StagingRoot) == "" {
		return nil, errors.New("updater: staging root is required")
	}
	maxBytes := opts.MaxExtractBytes
	if maxBytes <= 0 {
		maxBytes = DefaultMaxBundleExtractBytes
	}
	maxEntries := opts.MaxEntries
	if maxEntries <= 0 {
		maxEntries = DefaultMaxBundleEntries
	}

	if rs, ok := r.(io.ReadSeeker); ok {
		return verifyAndExtractSeekableBundle(rs, opts, maxBytes, maxEntries)
	}
	return verifyAndExtractStreamingBundle(r, opts, maxBytes, maxEntries)
}

func openTarStream(r io.Reader) (*tar.Reader, func(), error) {
	br := bufio.NewReaderSize(r, 64*1024)
	magic, err := br.Peek(4)
	if err != nil && !errors.Is(err, io.EOF) {
		return nil, func() {}, fmt.Errorf("%w: %v", ErrBundleInvalidFormat, err)
	}
	var tarStream io.Reader = br
	cleanup := func() {}
	if len(magic) >= 2 && magic[0] == 0x1f && magic[1] == 0x8b {
		gzReader, gzErr := gzip.NewReader(br)
		if gzErr != nil {
			return nil, func() {}, fmt.Errorf("%w: gzip header: %v", ErrBundleInvalidFormat, gzErr)
		}
		cleanup = func() { _ = gzReader.Close() }
		tarStream = gzReader
	} else if len(magic) >= 4 && magic[0] == 0x28 && magic[1] == 0xb5 && magic[2] == 0x2f && magic[3] == 0xfd {
		zstReader, zstErr := NewZstdReader(br)
		if zstErr != nil {
			return nil, func() {}, zstErr
		}
		cleanup = func() { _ = zstReader.Close() }
		tarStream = zstReader
	}
	return tar.NewReader(tarStream), cleanup, nil
}

func isBundleMetaEntry(cleanRel string) bool {
	return cleanRel == "manifest.json" || cleanRel == "manifest.json.sig" || cleanRel == "SHA256SUMS" || cleanRel == "SHA256SUMS.sig"
}

func verifyBundleMetadata(verifier *Verifier, manifestBytes, sigBytes, checksumsRaw, checksumsSigRaw []byte) (*Manifest, bool, error) {
	if len(manifestBytes) == 0 || len(sigBytes) == 0 {
		return nil, false, ErrBundleMissingManifest
	}
	manifest, err := verifier.VerifyManifest(manifestBytes, sigBytes)
	if err != nil {
		return nil, false, err
	}
	checksumsVerified := false
	if len(checksumsRaw) > 0 || len(checksumsSigRaw) > 0 {
		if len(checksumsRaw) == 0 || len(checksumsSigRaw) == 0 {
			return nil, false, fmt.Errorf("%w: SHA256SUMS inside .fdbpkg requires a valid Ed25519 SHA256SUMS.sig", ErrMissingSignature)
		}
		if _, err := verifier.VerifyDetachedFileWithRevoked(checksumsRaw, checksumsSigRaw, manifest.RevokedKeyIDs); err != nil {
			return nil, false, fmt.Errorf("updater: verify SHA256SUMS.sig: %w", err)
		}
		checksumsVerified = true
	}
	return manifest, checksumsVerified, nil
}

func createBundleStagingDir(stagingRoot string) (string, error) {
	if err := os.MkdirAll(stagingRoot, 0o750); err != nil {
		return "", fmt.Errorf("updater: create staging root: %w", err)
	}
	var rnd [6]byte
	_, _ = rand.Read(rnd[:])
	stagingDir := filepath.Join(stagingRoot, "pkg-"+hex.EncodeToString(rnd[:]))
	if err := os.MkdirAll(stagingDir, 0o750); err != nil {
		return "", fmt.Errorf("updater: create staging dir: %w", err)
	}
	return stagingDir, nil
}

func writeVerifiedMetaFile(stagingDir, relPath string, data []byte, extracted map[string]string) error {
	if len(data) == 0 {
		return nil
	}
	destPath := filepath.Join(stagingDir, filepath.FromSlash(relPath))
	if !isWithinDir(stagingDir, destPath) {
		return fmt.Errorf("%w: %q escapes staging root", ErrBundlePathTraversal, relPath)
	}
	if err := os.WriteFile(destPath, data, 0o640); err != nil {
		return err
	}
	sum := sha256.Sum256(data)
	extracted[relPath] = hex.EncodeToString(sum[:])
	return nil
}

// verifyAndExtractSeekableBundle performs Pass 1 completely in memory (reading ONLY metadata
// entries, touching ZERO disk) to verify Ed25519 signatures before rewinding for Pass 2 extraction.
func verifyAndExtractSeekableBundle(rs io.ReadSeeker, opts OfflineBundleOptions, maxBytes int64, maxEntries int) (*OfflineBundleResult, error) {
	if _, err := rs.Seek(0, io.SeekStart); err != nil {
		return nil, fmt.Errorf("%w: seek start: %v", ErrBundleInvalidFormat, err)
	}
	tr, closeTar, err := openTarStream(rs)
	if err != nil {
		return nil, err
	}

	var (
		entries         int
		manifestBytes   []byte
		sigBytes        []byte
		checksumsRaw    []byte
		checksumsSigRaw []byte
	)
	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			closeTar()
			return nil, fmt.Errorf("%w: tar read: %v", ErrBundleInvalidFormat, err)
		}
		entries++
		if entries > maxEntries {
			closeTar()
			return nil, fmt.Errorf("%w: exceeded %d entries", ErrBundleTooLarge, maxEntries)
		}
		cleanRel, err := sanitizeTarPath(hdr.Name)
		if err != nil {
			closeTar()
			return nil, err
		}
		if cleanRel == "" || cleanRel == "." {
			continue
		}
		switch hdr.Typeflag {
		case tar.TypeDir:
			continue
		case tar.TypeReg, tar.TypeRegA:
			if hdr.Size < 0 || hdr.Size > maxBytes {
				closeTar()
				return nil, fmt.Errorf("%w: archive entry exceeds %d bytes", ErrBundleTooLarge, maxBytes)
			}
			switch cleanRel {
			case "manifest.json":
				manifestBytes, err = readAllCapped(tr, MaxManifestBytes)
			case "manifest.json.sig":
				sigBytes, err = readAllCapped(tr, MaxSignatureBytes)
			case "SHA256SUMS":
				checksumsRaw, err = readAllCapped(tr, MaxManifestBytes)
			case "SHA256SUMS.sig":
				checksumsSigRaw, err = readAllCapped(tr, MaxSignatureBytes)
			default:
				continue
			}
			if err != nil {
				closeTar()
				return nil, err
			}
		default:
			closeTar()
			return nil, fmt.Errorf("%w: disallowed tar entry type %d for %q", ErrBundlePathTraversal, hdr.Typeflag, hdr.Name)
		}
	}
	closeTar()

	manifest, checksumsVerified, err := verifyBundleMetadata(opts.Verifier, manifestBytes, sigBytes, checksumsRaw, checksumsSigRaw)
	if err != nil {
		return nil, err
	}

	// Pass 2: Rewind and extract ONLY after Ed25519 verification passed.
	if _, err := rs.Seek(0, io.SeekStart); err != nil {
		return nil, fmt.Errorf("%w: seek rewind: %v", ErrBundleInvalidFormat, err)
	}
	tr2, closeTar2, err := openTarStream(rs)
	if err != nil {
		return nil, err
	}
	defer closeTar2()

	stagingDir, err := createBundleStagingDir(opts.StagingRoot)
	if err != nil {
		return nil, err
	}
	success := false
	defer func() {
		if !success {
			_ = os.RemoveAll(stagingDir)
		}
	}()

	extracted := make(map[string]string)
	var totalBytes int64
	entries = 0
	for {
		hdr, err := tr2.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, fmt.Errorf("%w: tar read: %v", ErrBundleInvalidFormat, err)
		}
		entries++
		if entries > maxEntries {
			return nil, fmt.Errorf("%w: exceeded %d entries", ErrBundleTooLarge, maxEntries)
		}
		cleanRel, err := sanitizeTarPath(hdr.Name)
		if err != nil {
			return nil, err
		}
		if cleanRel == "" || cleanRel == "." {
			continue
		}
		destPath := filepath.Join(stagingDir, filepath.FromSlash(cleanRel))
		if !isWithinDir(stagingDir, destPath) {
			return nil, fmt.Errorf("%w: %q escapes staging root", ErrBundlePathTraversal, hdr.Name)
		}
		switch hdr.Typeflag {
		case tar.TypeDir:
			if err := os.MkdirAll(destPath, 0o750); err != nil {
				return nil, err
			}
		case tar.TypeReg, tar.TypeRegA:
			if hdr.Size < 0 || totalBytes+hdr.Size > maxBytes {
				return nil, fmt.Errorf("%w: archive exceeds %d bytes", ErrBundleTooLarge, maxBytes)
			}
			if err := os.MkdirAll(filepath.Dir(destPath), 0o750); err != nil {
				return nil, err
			}
			outFile, err := os.OpenFile(destPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o640)
			if err != nil {
				return nil, err
			}
			h := sha256.New()
			remaining := maxBytes - totalBytes
			n, copyErr := io.Copy(io.MultiWriter(outFile, h), io.LimitReader(tr2, remaining+1))
			closeErr := outFile.Close()
			if copyErr != nil {
				return nil, copyErr
			}
			if closeErr != nil {
				return nil, closeErr
			}
			totalBytes += n
			if totalBytes > maxBytes {
				return nil, fmt.Errorf("%w: extracted bytes exceeded %d", ErrBundleTooLarge, maxBytes)
			}
			extracted[cleanRel] = hex.EncodeToString(h.Sum(nil))
		default:
			return nil, fmt.Errorf("%w: disallowed tar entry type %d for %q", ErrBundlePathTraversal, hdr.Typeflag, hdr.Name)
		}
	}

	if err := verifyExtractedArtifacts(manifest, extracted, checksumsRaw, checksumsVerified); err != nil {
		return nil, err
	}

	success = true
	return &OfflineBundleResult{
		Manifest:       manifest,
		ManifestBytes:  manifestBytes,
		SigBytes:       sigBytes,
		StagingDir:     stagingDir,
		ExtractedFiles: extracted,
		TotalBytes:     totalBytes,
	}, nil
}

// verifyAndExtractStreamingBundle verifies manifest.json + manifest.json.sig in memory BEFORE
// creating StagingDir or writing any payload file on non-seekable streams (e.g. HTTP uploads).
func verifyAndExtractStreamingBundle(r io.Reader, opts OfflineBundleOptions, maxBytes int64, maxEntries int) (*OfflineBundleResult, error) {
	tr, closeTar, err := openTarStream(r)
	if err != nil {
		return nil, err
	}
	defer closeTar()

	extracted := make(map[string]string)
	var (
		stagingDir      string
		manifest        *Manifest
		totalBytes      int64
		entries         int
		manifestBytes   []byte
		sigBytes        []byte
		checksumsRaw    []byte
		checksumsSigRaw []byte
		success         bool
	)
	defer func() {
		if !success && stagingDir != "" {
			_ = os.RemoveAll(stagingDir)
		}
	}()

	ensureVerifiedAndStaged := func() error {
		if manifest != nil {
			return nil
		}
		if len(manifestBytes) == 0 || len(sigBytes) == 0 {
			return fmt.Errorf("%w: manifest.json and manifest.json.sig must precede payload files in streaming .fdbpkg", ErrBundleMissingManifest)
		}
		m, vErr := opts.Verifier.VerifyManifest(manifestBytes, sigBytes)
		if vErr != nil {
			return vErr
		}
		manifest = m
		dir, dErr := createBundleStagingDir(opts.StagingRoot)
		if dErr != nil {
			return dErr
		}
		stagingDir = dir
		if err := writeVerifiedMetaFile(stagingDir, "manifest.json", manifestBytes, extracted); err != nil {
			return err
		}
		if err := writeVerifiedMetaFile(stagingDir, "manifest.json.sig", sigBytes, extracted); err != nil {
			return err
		}
		return nil
	}

	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, fmt.Errorf("%w: tar read: %v", ErrBundleInvalidFormat, err)
		}
		entries++
		if entries > maxEntries {
			return nil, fmt.Errorf("%w: exceeded %d entries", ErrBundleTooLarge, maxEntries)
		}
		cleanRel, err := sanitizeTarPath(hdr.Name)
		if err != nil {
			return nil, err
		}
		if cleanRel == "" || cleanRel == "." {
			continue
		}

		switch hdr.Typeflag {
		case tar.TypeDir:
			if manifest == nil {
				if err := ensureVerifiedAndStaged(); err != nil {
					return nil, err
				}
			}
			destPath := filepath.Join(stagingDir, filepath.FromSlash(cleanRel))
			if !isWithinDir(stagingDir, destPath) {
				return nil, fmt.Errorf("%w: %q escapes staging root", ErrBundlePathTraversal, hdr.Name)
			}
			if err := os.MkdirAll(destPath, 0o750); err != nil {
				return nil, err
			}
		case tar.TypeReg, tar.TypeRegA:
			if hdr.Size < 0 || totalBytes+hdr.Size > maxBytes {
				return nil, fmt.Errorf("%w: archive exceeds %d bytes", ErrBundleTooLarge, maxBytes)
			}
			if isBundleMetaEntry(cleanRel) {
				limit := int64(MaxManifestBytes)
				if strings.HasSuffix(cleanRel, ".sig") {
					limit = MaxSignatureBytes
				}
				data, rErr := readAllCapped(tr, limit)
				if rErr != nil {
					return nil, rErr
				}
				totalBytes += int64(len(data))
				if totalBytes > maxBytes {
					return nil, fmt.Errorf("%w: extracted bytes exceeded %d", ErrBundleTooLarge, maxBytes)
				}
				switch cleanRel {
				case "manifest.json":
					manifestBytes = data
				case "manifest.json.sig":
					sigBytes = data
				case "SHA256SUMS":
					checksumsRaw = data
				case "SHA256SUMS.sig":
					checksumsSigRaw = data
				}
				continue
			}

			// Payload file: MUST have verified manifest.json + manifest.json.sig in memory FIRST!
			if err := ensureVerifiedAndStaged(); err != nil {
				return nil, err
			}
			destPath := filepath.Join(stagingDir, filepath.FromSlash(cleanRel))
			if !isWithinDir(stagingDir, destPath) {
				return nil, fmt.Errorf("%w: %q escapes staging root", ErrBundlePathTraversal, hdr.Name)
			}
			if err := os.MkdirAll(filepath.Dir(destPath), 0o750); err != nil {
				return nil, err
			}
			outFile, err := os.OpenFile(destPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o640)
			if err != nil {
				return nil, err
			}
			h := sha256.New()
			remaining := maxBytes - totalBytes
			n, copyErr := io.Copy(io.MultiWriter(outFile, h), io.LimitReader(tr, remaining+1))
			closeErr := outFile.Close()
			if copyErr != nil {
				return nil, copyErr
			}
			if closeErr != nil {
				return nil, closeErr
			}
			totalBytes += n
			if totalBytes > maxBytes {
				return nil, fmt.Errorf("%w: extracted bytes exceeded %d", ErrBundleTooLarge, maxBytes)
			}
			extracted[cleanRel] = hex.EncodeToString(h.Sum(nil))
		default:
			return nil, fmt.Errorf("%w: disallowed tar entry type %d for %q", ErrBundlePathTraversal, hdr.Typeflag, hdr.Name)
		}
	}

	if err := ensureVerifiedAndStaged(); err != nil {
		return nil, err
	}

	checksumsVerified := false
	if len(checksumsRaw) > 0 || len(checksumsSigRaw) > 0 {
		if len(checksumsRaw) == 0 || len(checksumsSigRaw) == 0 {
			return nil, fmt.Errorf("%w: SHA256SUMS inside .fdbpkg requires a valid Ed25519 SHA256SUMS.sig", ErrMissingSignature)
		}
		if _, err := opts.Verifier.VerifyDetachedFileWithRevoked(checksumsRaw, checksumsSigRaw, manifest.RevokedKeyIDs); err != nil {
			return nil, fmt.Errorf("updater: verify SHA256SUMS.sig: %w", err)
		}
		checksumsVerified = true
		if err := writeVerifiedMetaFile(stagingDir, "SHA256SUMS", checksumsRaw, extracted); err != nil {
			return nil, err
		}
		if err := writeVerifiedMetaFile(stagingDir, "SHA256SUMS.sig", checksumsSigRaw, extracted); err != nil {
			return nil, err
		}
	}

	if err := verifyExtractedArtifacts(manifest, extracted, checksumsRaw, checksumsVerified); err != nil {
		return nil, err
	}

	success = true
	return &OfflineBundleResult{
		Manifest:       manifest,
		ManifestBytes:  manifestBytes,
		SigBytes:       sigBytes,
		StagingDir:     stagingDir,
		ExtractedFiles: extracted,
		TotalBytes:     totalBytes,
	}, nil
}

func verifyExtractedArtifacts(m *Manifest, extracted map[string]string, checksumsRaw []byte, checksumsVerified bool) error {
	expectedByFile := make(map[string]string)
	for _, rel := range m.Releases {
		if rel.Artifacts == nil {
			continue
		}
		for _, art := range rel.Artifacts.LinuxTarball {
			if art.Filename != "" {
				expectedByFile[art.Filename] = normalizeSHA256Hex(art.SHA256)
			}
		}
		for _, art := range rel.Artifacts.OfflineBundle {
			if art.Filename != "" {
				expectedByFile[art.Filename] = normalizeSHA256Hex(art.SHA256)
			}
		}
	}

	// Only trust SHA256SUMS lines when SHA256SUMS.sig was cryptographically verified via Ed25519!
	if len(checksumsRaw) > 0 {
		if !checksumsVerified {
			return fmt.Errorf("%w: unsigned SHA256SUMS is not trusted", ErrMissingSignature)
		}
		sc := bufio.NewScanner(bytes.NewReader(checksumsRaw))
		for sc.Scan() {
			line := strings.TrimSpace(sc.Text())
			if line == "" || strings.HasPrefix(line, "#") {
				continue
			}
			fields := strings.Fields(line)
			if len(fields) < 2 {
				continue
			}
			sum := normalizeSHA256Hex(fields[0])
			name := strings.TrimPrefix(fields[1], "./")
			if sum != "" && name != "" {
				if prev, exists := expectedByFile[name]; exists && prev != "" && prev != sum {
					return fmt.Errorf("%w: SHA256SUMS conflicts with manifest for %s", ErrChecksumMismatch, name)
				}
				expectedByFile[name] = sum
			}
		}
	}

	// Every extracted payload file (other than verified metadata) MUST match an expected checksum
	// from the Ed25519-verified manifest (or Ed25519-verified SHA256SUMS) (fail-closed).
	for relPath, gotSum := range extracted {
		if relPath == "manifest.json" || relPath == "manifest.json.sig" {
			continue
		}
		if (relPath == "SHA256SUMS" || relPath == "SHA256SUMS.sig") && checksumsVerified {
			continue
		}
		base := filepath.Base(relPath)
		want, ok := expectedByFile[relPath]
		if !ok {
			want, ok = expectedByFile[base]
		}
		if !ok || want == "" {
			return fmt.Errorf("%w: unverified payload file %q not listed in verified manifest or signed SHA256SUMS", ErrMissingChecksum, relPath)
		}
		if gotSum != want {
			return fmt.Errorf("%w: %s got %s, want %s", ErrChecksumMismatch, relPath, gotSum, want)
		}
	}
	return nil
}

// CreateOfflineBundle writes a gzipped .fdbpkg archive containing manifest.json, manifest.json.sig,
// and any extra files (for packaging tools and deterministic tests).
func CreateOfflineBundle(w io.Writer, manifestBytes, sigBytes []byte, files map[string][]byte) error {
	gz := gzip.NewWriter(w)
	tw := tar.NewWriter(gz)

	writeEntry := func(name string, data []byte) error {
		hdr := &tar.Header{
			Name: name,
			Mode: 0o640,
			Size: int64(len(data)),
		}
		if err := tw.WriteHeader(hdr); err != nil {
			return err
		}
		_, err := tw.Write(data)
		return err
	}

	if err := writeEntry("manifest.json", manifestBytes); err != nil {
		return err
	}
	if err := writeEntry("manifest.json.sig", sigBytes); err != nil {
		return err
	}
	for name, data := range files {
		if err := writeEntry(name, data); err != nil {
			return err
		}
	}
	if err := tw.Close(); err != nil {
		return err
	}
	return gz.Close()
}

func sanitizeTarPath(raw string) (string, error) {
	p := strings.TrimSpace(raw)
	if p == "" {
		return "", nil
	}
	if strings.HasPrefix(p, "/") || strings.HasPrefix(p, "\\") || strings.Contains(p, "\x00") {
		return "", fmt.Errorf("%w: absolute or null path %q", ErrBundlePathTraversal, raw)
	}
	slashed := strings.ReplaceAll(p, "\\", "/")
	for _, seg := range strings.Split(slashed, "/") {
		if seg == ".." {
			return "", fmt.Errorf("%w: parent traversal %q", ErrBundlePathTraversal, raw)
		}
	}
	clean := filepath.ToSlash(filepath.Clean(slashed))
	if clean == ".." || strings.HasPrefix(clean, "../") || strings.HasPrefix(clean, "/") {
		return "", fmt.Errorf("%w: unsafe cleaned path %q", ErrBundlePathTraversal, raw)
	}
	return clean, nil
}

func isWithinDir(root, target string) bool {
	absRoot, err1 := filepath.Abs(root)
	absTarget, err2 := filepath.Abs(target)
	if err1 != nil || err2 != nil {
		return false
	}
	rel, err := filepath.Rel(absRoot, absTarget)
	if err != nil {
		return false
	}
	return rel != ".." && !strings.HasPrefix(rel, ".."+string(os.PathSeparator))
}
