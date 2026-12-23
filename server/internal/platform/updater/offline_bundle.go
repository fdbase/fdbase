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

// VerifyAndExtractBundle streams a .fdbpkg (.tar.gz or uncompressed .tar) archive into an isolated
// staging directory under StagingRoot, verifies the embedded manifest.json + manifest.json.sig
// via Ed25519 + seq anti-rollback, and verifies SHA-256 checksums of all referenced artifacts.
// On any failure, the staging directory is completely removed (fail-closed).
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

	if err := os.MkdirAll(opts.StagingRoot, 0o750); err != nil {
		return nil, fmt.Errorf("updater: create staging root: %w", err)
	}
	var rnd [6]byte
	_, _ = rand.Read(rnd[:])
	stagingDir := filepath.Join(opts.StagingRoot, "pkg-"+hex.EncodeToString(rnd[:]))
	if err := os.MkdirAll(stagingDir, 0o750); err != nil {
		return nil, fmt.Errorf("updater: create staging dir: %w", err)
	}

	success := false
	defer func() {
		if !success {
			_ = os.RemoveAll(stagingDir)
		}
	}()

	// Sniff compression magic bytes (gzip: 0x1f 0x8b; zstd: 0x28 0xb5 0x2f 0xfd; otherwise raw tar).
	br := bufio.NewReaderSize(r, 64*1024)
	magic, err := br.Peek(4)
	if err != nil && !errors.Is(err, io.EOF) {
		return nil, fmt.Errorf("%w: %v", ErrBundleInvalidFormat, err)
	}
	var tarStream io.Reader = br
	var gzReader *gzip.Reader
	if len(magic) >= 2 && magic[0] == 0x1f && magic[1] == 0x8b {
		gzReader, err = gzip.NewReader(br)
		if err != nil {
			return nil, fmt.Errorf("%w: gzip header: %v", ErrBundleInvalidFormat, err)
		}
		defer gzReader.Close()
		tarStream = gzReader
	} else if len(magic) >= 4 && magic[0] == 0x28 && magic[1] == 0xb5 && magic[2] == 0x2f && magic[3] == 0xfd {
		return nil, fmt.Errorf("%w: zstd stream requires pre-decompression or tar.gz .fdbpkg in pure-stdlib mode", ErrBundleInvalidFormat)
	}

	tr := tar.NewReader(tarStream)
	extracted := make(map[string]string)
	var (
		totalBytes    int64
		entries       int
		manifestBytes []byte
		sigBytes      []byte
		checksumsRaw  []byte
	)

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

			sumHex := hex.EncodeToString(h.Sum(nil))
			extracted[cleanRel] = sumHex

			switch cleanRel {
			case "manifest.json":
				manifestBytes, err = os.ReadFile(destPath)
				if err != nil {
					return nil, err
				}
			case "manifest.json.sig":
				sigBytes, err = os.ReadFile(destPath)
				if err != nil {
					return nil, err
				}
			case "SHA256SUMS":
				checksumsRaw, err = os.ReadFile(destPath)
				if err != nil {
					return nil, err
				}
			}
		default:
			// Reject symlinks, hardlinks, FIFOs, and device nodes inside offline bundles for defense-in-depth.
			return nil, fmt.Errorf("%w: disallowed tar entry type %d for %q", ErrBundlePathTraversal, hdr.Typeflag, hdr.Name)
		}
	}

	if len(manifestBytes) == 0 || len(sigBytes) == 0 {
		return nil, ErrBundleMissingManifest
	}

	// Verify Ed25519 signature, certificate chain, revocation, seq anti-rollback, and expiry.
	manifest, err := opts.Verifier.VerifyManifest(manifestBytes, sigBytes)
	if err != nil {
		return nil, err
	}

	// Verify SHA-256 of any extracted files referenced by manifest artifacts.
	if err := verifyExtractedArtifacts(manifest, extracted, checksumsRaw); err != nil {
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

func verifyExtractedArtifacts(m *Manifest, extracted map[string]string, checksumsRaw []byte) error {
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

	// Parse optional SHA256SUMS lines ("<hex>  <filename>").
	if len(checksumsRaw) > 0 {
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

	// Every extracted payload file (other than manifest/sig/checksums metadata) must match an expected checksum if declared,
	// and every manifest-declared file present in the bundle must match its SHA-256 (fail-closed).
	for relPath, gotSum := range extracted {
		if relPath == "manifest.json" || relPath == "manifest.json.sig" || relPath == "SHA256SUMS" || relPath == "SHA256SUMS.sig" {
			continue
		}
		base := filepath.Base(relPath)
		want, ok := expectedByFile[relPath]
		if !ok {
			want, ok = expectedByFile[base]
		}
		if !ok || want == "" {
			return fmt.Errorf("%w: unverified payload file %q not listed in manifest or SHA256SUMS", ErrMissingChecksum, relPath)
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
