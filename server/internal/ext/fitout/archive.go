package fitout

import (
	"archive/tar"
	"bufio"
	"bytes"
	"compress/gzip"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

const (
	// ArchiveExtension is the canonical file extension for FDBase Fit-Out archives.
	ArchiveExtension = ".fdbpkg"
	// DefaultMaxFiles caps the total number of regular files extracted from a .fdbpkg archive (aligned with FITOUT_STANDARD & conformance).
	DefaultMaxFiles = 2048
	// DefaultMaxFileBytes caps any single extracted file at 32 MiB.
	DefaultMaxFileBytes int64 = 32 * 1024 * 1024
	// DefaultMaxTotalBytes caps total decompressed archive bytes at 128 MiB against gzip bombs.
	DefaultMaxTotalBytes int64 = 128 * 1024 * 1024
)

var skippedPackEntries = map[string]bool{
	".git":         true,
	".DS_Store":    true,
	".gemini-task": true,
	".env":         true,
	"node_modules": true,
}

// PackOptions controls deterministic .fdbpkg archive creation.
type PackOptions struct {
	PrivateKey ed25519.PrivateKey
	KeyID      string
	SignedAt   time.Time
}

// PackResult summarizes a newly created deterministic .fdbpkg archive.
type PackResult struct {
	SHA256     string            `json:"sha256"`
	FileCount  int               `json:"file_count"`
	TotalBytes int64             `json:"total_bytes"`
	Signed     bool              `json:"signed"`
	KeyID      string            `json:"key_id,omitempty"`
	Checksums  map[string]string `json:"checksums"`
}

// ExtractOptions controls hardened .fdbpkg archive inspection and extraction.
type ExtractOptions struct {
	DestDir           string
	TrustedPublicKeys []ed25519.PublicKey
	RequireSignature  bool
	MaxFiles          int
	MaxFileBytes      int64
	MaxTotalBytes     int64
}

// ExtractedArchive holds the verified contents and metadata of an inspected .fdbpkg archive.
type ExtractedArchive struct {
	SHA256            string             `json:"sha256"`
	FileCount         int                `json:"file_count"`
	TotalBytes        int64              `json:"total_bytes"`
	Files             map[string][]byte  `json:"-"`
	Checksums         map[string]string  `json:"checksums"`
	Signature         *SignatureDocument `json:"signature,omitempty"`
	SignatureVerified bool               `json:"signature_verified"`
}

// ValidateArchivePath enforces strict relative POSIX path hygiene inside .fdbpkg archives.
// It rejects empty paths, NUL bytes, backslashes, Windows drive letters, absolute paths,
// and any ".." traversal segments.
func ValidateArchivePath(raw string) (string, error) {
	if raw == "" {
		return "", fmt.Errorf("%w: empty path", ErrUnsafePath)
	}
	if strings.ContainsRune(raw, '\x00') {
		return "", fmt.Errorf("%w: NUL byte in path", ErrUnsafePath)
	}
	if strings.ContainsRune(raw, '\\') {
		return "", fmt.Errorf("%w: backslash not permitted in %q", ErrUnsafePath, raw)
	}
	if strings.HasPrefix(raw, "/") {
		return "", fmt.Errorf("%w: absolute path %q", ErrUnsafePath, raw)
	}
	if len(raw) >= 2 && ((raw[0] >= 'a' && raw[0] <= 'z') || (raw[0] >= 'A' && raw[0] <= 'Z')) && raw[1] == ':' {
		return "", fmt.Errorf("%w: drive-letter path %q", ErrUnsafePath, raw)
	}
	trimmed := strings.TrimPrefix(raw, "./")
	trimmed = strings.TrimSuffix(trimmed, "/")
	if trimmed == "" || trimmed == "." {
		return "", fmt.Errorf("%w: root directory entry %q", ErrUnsafePath, raw)
	}
	for _, seg := range strings.Split(trimmed, "/") {
		if seg == "" || seg == "." || seg == ".." {
			return "", fmt.Errorf("%w: invalid segment %q in %q", ErrUnsafePath, seg, raw)
		}
	}
	cleaned := path.Clean(trimmed)
	if cleaned == "." || cleaned == ".." || strings.HasPrefix(cleaned, "../") || strings.HasPrefix(cleaned, "/") {
		return "", fmt.Errorf("%w: unsafe cleaned path %q", ErrUnsafePath, raw)
	}
	return cleaned, nil
}

type packEntry struct {
	relPath string
	absPath string
	mode    int64
	data    []byte
	sha256  string
}

// PackDir packs srcDir into a deterministic .fdbpkg (tar.gz) stream written to out.
// Identical inputs and PackOptions always produce byte-identical output and SHA-256 digests.
func PackDir(srcDir string, out io.Writer, opts PackOptions) (*PackResult, error) {
	if strings.TrimSpace(srcDir) == "" || out == nil {
		return nil, fmt.Errorf("%w: srcDir and out writer are required", ErrInvalidInput)
	}
	info, err := os.Stat(srcDir)
	if err != nil {
		return nil, fmt.Errorf("fitout: stat source dir: %w", err)
	}
	if !info.IsDir() {
		return nil, fmt.Errorf("%w: %q is not a directory", ErrInvalidInput, srcDir)
	}

	var entries []packEntry
	err = filepath.WalkDir(srcDir, func(p string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if p == srcDir {
			return nil
		}
		name := d.Name()
		if skippedPackEntries[name] {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if d.Type()&fs.ModeSymlink != 0 {
			return fmt.Errorf("%w: symlink not allowed in fit-out bundle: %s", ErrUnsafePath, name)
		}
		if d.IsDir() {
			return nil
		}
		if !d.Type().IsRegular() {
			return fmt.Errorf("%w: non-regular file not allowed in fit-out bundle: %s", ErrUnsafePath, name)
		}
		rel, err := filepath.Rel(srcDir, p)
		if err != nil {
			return err
		}
		relSlash := filepath.ToSlash(rel)
		if relSlash == ChecksumsFileName || relSlash == SignatureFileName {
			return nil
		}
		normPath, err := ValidateArchivePath(relSlash)
		if err != nil {
			return err
		}
		data, err := os.ReadFile(p)
		if err != nil {
			return fmt.Errorf("fitout: read %s: %w", normPath, err)
		}
		fi, err := d.Info()
		if err != nil {
			return err
		}
		mode := int64(0o644)
		if fi.Mode().Perm()&0o111 != 0 {
			mode = 0o755
		}
		sum := sha256.Sum256(data)
		entries = append(entries, packEntry{
			relPath: normPath,
			absPath: p,
			mode:    mode,
			data:    data,
			sha256:  hex.EncodeToString(sum[:]),
		})
		return nil
	})
	if err != nil {
		return nil, err
	}

	return packDeterministicEntries(entries, out, opts)
}

// PackFiles packs an in-memory map of relative POSIX paths to byte slices into a deterministic
// .fdbpkg (tar.gz) stream written to out. Checksums and optional Ed25519 signatures are computed
// identically to PackDir.
func PackFiles(files map[string][]byte, out io.Writer, opts PackOptions) (*PackResult, error) {
	if out == nil {
		return nil, fmt.Errorf("%w: out writer is required", ErrInvalidInput)
	}
	entries := make([]packEntry, 0, len(files))
	seen := make(map[string]bool, len(files))
	for rel, raw := range files {
		trimmed := strings.TrimPrefix(strings.TrimSpace(strings.ReplaceAll(rel, "\\", "/")), "./")
		if trimmed == "" || trimmed == "." || trimmed == ChecksumsFileName || trimmed == SignatureFileName {
			continue
		}
		base := path.Base(trimmed)
		if skippedPackEntries[base] {
			continue
		}
		normPath, err := ValidateArchivePath(trimmed)
		if err != nil {
			return nil, err
		}
		if seen[normPath] {
			return nil, fmt.Errorf("%w: duplicate file path %q", ErrInvalidInput, normPath)
		}
		seen[normPath] = true
		cp := append([]byte(nil), raw...)
		sum := sha256.Sum256(cp)
		entries = append(entries, packEntry{
			relPath: normPath,
			mode:    0o644,
			data:    cp,
			sha256:  hex.EncodeToString(sum[:]),
		})
	}
	return packDeterministicEntries(entries, out, opts)
}

func packDeterministicEntries(entries []packEntry, out io.Writer, opts PackOptions) (*PackResult, error) {
	sort.Slice(entries, func(i, j int) bool {
		return entries[i].relPath < entries[j].relPath
	})

	checksums := make(map[string]string, len(entries))
	var totalBytes int64
	for _, e := range entries {
		checksums[e.relPath] = e.sha256
		totalBytes += int64(len(e.data))
	}
	checksumsRaw, err := json.MarshalIndent(checksums, "", "  ")
	if err != nil {
		return nil, fmt.Errorf("fitout: marshal checksums.json: %w", err)
	}
	checksumsRaw = append(checksumsRaw, '\n')

	var sigRaw []byte
	var sigDoc *SignatureDocument
	if len(opts.PrivateKey) > 0 {
		sigRaw, sigDoc, err = signChecksumsAt(checksumsRaw, opts.PrivateKey, opts.KeyID, opts.SignedAt)
		if err != nil {
			return nil, err
		}
	}

	archiveHash := sha256.New()
	mw := io.MultiWriter(out, archiveHash)
	gz, err := gzip.NewWriterLevel(mw, gzip.BestCompression)
	if err != nil {
		return nil, fmt.Errorf("fitout: create gzip writer: %w", err)
	}
	gz.Header.ModTime = time.Unix(0, 0).UTC()
	gz.Header.OS = 255
	gz.Header.Name = ""

	tw := tar.NewWriter(gz)
	writeFile := func(name string, mode int64, data []byte) error {
		hdr := &tar.Header{
			Typeflag: tar.TypeReg,
			Name:     name,
			Size:     int64(len(data)),
			Mode:     mode,
			ModTime:  time.Unix(0, 0).UTC(),
			Uid:      0,
			Gid:      0,
			Uname:    "",
			Gname:    "",
			Format:   tar.FormatPAX,
		}
		if err := tw.WriteHeader(hdr); err != nil {
			return fmt.Errorf("fitout: write tar header %s: %w", name, err)
		}
		if _, err := tw.Write(data); err != nil {
			return fmt.Errorf("fitout: write tar payload %s: %w", name, err)
		}
		return nil
	}

	for _, e := range entries {
		if err := writeFile(e.relPath, e.mode, e.data); err != nil {
			_ = tw.Close()
			_ = gz.Close()
			return nil, err
		}
	}
	if err := writeFile(ChecksumsFileName, 0o644, checksumsRaw); err != nil {
		_ = tw.Close()
		_ = gz.Close()
		return nil, err
	}
	if len(sigRaw) > 0 {
		if err := writeFile(SignatureFileName, 0o644, sigRaw); err != nil {
			_ = tw.Close()
			_ = gz.Close()
			return nil, err
		}
	}
	if err := tw.Close(); err != nil {
		_ = gz.Close()
		return nil, fmt.Errorf("fitout: close tar writer: %w", err)
	}
	if err := gz.Close(); err != nil {
		return nil, fmt.Errorf("fitout: close gzip writer: %w", err)
	}

	res := &PackResult{
		SHA256:     hex.EncodeToString(archiveHash.Sum(nil)),
		FileCount:  len(entries),
		TotalBytes: totalBytes,
		Signed:     sigDoc != nil,
		Checksums:  checksums,
	}
	if sigDoc != nil {
		res.KeyID = sigDoc.KeyID
	}
	return res, nil
}

// InspectAndExtract verifies a .fdbpkg archive stream against path traversal, link/device
// entries, decompression bombs, SHA-256 checksums, and optional Ed25519 signatures.
// If opts.DestDir is non-empty, verified payload files are written cleanly to opts.DestDir.
func InspectAndExtract(r io.Reader, opts ExtractOptions) (*ExtractedArchive, error) {
	if r == nil {
		return nil, fmt.Errorf("%w: archive reader is nil", ErrInvalidInput)
	}
	maxFiles := opts.MaxFiles
	if maxFiles <= 0 {
		maxFiles = DefaultMaxFiles
	}
	maxFileBytes := opts.MaxFileBytes
	if maxFileBytes <= 0 {
		maxFileBytes = DefaultMaxFileBytes
	}
	maxTotalBytes := opts.MaxTotalBytes
	if maxTotalBytes <= 0 {
		maxTotalBytes = DefaultMaxTotalBytes
	}

	archiveHash := sha256.New()
	// Wrap TeeReader in our own bufio.Reader (which implements flate.Reader) so gzip.NewReader
	// does not allocate an opaque internal buffer that could swallow trailing garbage bytes.
	br := bufio.NewReader(io.TeeReader(r, archiveHash))
	gz, err := gzip.NewReader(br)
	if err != nil {
		return nil, fmt.Errorf("%w: open gzip stream: %v", ErrInvalidArchive, err)
	}
	defer gz.Close()
	// Reject concatenated multistream gzip payloads so trailing members cannot smuggle unhashed data.
	gz.Multistream(false)

	// Cap total decompressed stream bytes (plus reasonable tar header overhead) against gzip bombs.
	streamCap := maxTotalBytes + int64(maxFiles+16)*1024
	if streamCap < maxTotalBytes {
		streamCap = maxTotalBytes
	}
	limitedStream := &io.LimitedReader{R: gz, N: streamCap + 1}
	tr := tar.NewReader(limitedStream)

	files := make(map[string][]byte)
	var checksumsRaw []byte
	var checksumsSeen bool
	var sigRaw []byte
	var sigSeen bool
	var totalBytes int64
	var fileCount int

	for {
		hdr, err := tr.Next()
		if limitedStream.N <= 0 {
			return nil, fmt.Errorf("%w: decompressed stream exceeds cap (%d bytes)", ErrArchiveTooLarge, maxTotalBytes)
		}
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, fmt.Errorf("%w: read tar header: %v", ErrInvalidArchive, err)
		}

		switch hdr.Typeflag {
		case tar.TypeSymlink, tar.TypeLink:
			return nil, fmt.Errorf("%w: symlink/hardlink entry %q is forbidden", ErrUnsafePath, hdr.Name)
		case tar.TypeChar, tar.TypeBlock, tar.TypeFifo:
			return nil, fmt.Errorf("%w: device/FIFO entry %q is forbidden", ErrUnsafePath, hdr.Name)
		case tar.TypeDir:
			if hdr.Name != "." && hdr.Name != "./" {
				if _, err := ValidateArchivePath(hdr.Name); err != nil {
					return nil, err
				}
			}
			continue
		case tar.TypeXHeader, tar.TypeXGlobalHeader, tar.TypeGNULongName, tar.TypeGNULongLink:
			continue
		case tar.TypeReg, tar.TypeRegA:
			// Allowed regular file.
		default:
			return nil, fmt.Errorf("%w: unsupported tar entry type %q for %q", ErrUnsafePath, hdr.Typeflag, hdr.Name)
		}

		normPath, err := ValidateArchivePath(hdr.Name)
		if err != nil {
			return nil, err
		}
		if hdr.Size < 0 || hdr.Size > maxFileBytes {
			return nil, fmt.Errorf("%w: file %q size %d exceeds max %d bytes", ErrArchiveTooLarge, normPath, hdr.Size, maxFileBytes)
		}
		fileCount++
		if fileCount > maxFiles+2 {
			return nil, fmt.Errorf("%w: archive contains more than %d files", ErrArchiveTooLarge, maxFiles)
		}

		var buf bytes.Buffer
		n, err := io.Copy(&buf, io.LimitReader(tr, maxFileBytes+1))
		if err != nil {
			return nil, fmt.Errorf("%w: read entry %q: %v", ErrInvalidArchive, normPath, err)
		}
		if n > maxFileBytes {
			return nil, fmt.Errorf("%w: file %q exceeds max %d bytes", ErrArchiveTooLarge, normPath, maxFileBytes)
		}
		totalBytes += n
		if totalBytes > maxTotalBytes {
			return nil, fmt.Errorf("%w: total extracted bytes %d exceeds max %d bytes", ErrArchiveTooLarge, totalBytes, maxTotalBytes)
		}

		data := buf.Bytes()
		switch normPath {
		case ChecksumsFileName:
			if checksumsSeen {
				return nil, fmt.Errorf("%w: duplicate %s entry", ErrInvalidArchive, ChecksumsFileName)
			}
			checksumsSeen = true
			checksumsRaw = data
		case SignatureFileName:
			if sigSeen {
				return nil, fmt.Errorf("%w: duplicate %s entry", ErrInvalidArchive, SignatureFileName)
			}
			sigSeen = true
			sigRaw = data
		default:
			if _, exists := files[normPath]; exists {
				return nil, fmt.Errorf("%w: duplicate archive entry %q", ErrInvalidArchive, normPath)
			}
			if len(files)+1 > maxFiles {
				return nil, fmt.Errorf("%w: archive exceeds max %d payload files", ErrArchiveTooLarge, maxFiles)
			}
			files[normPath] = data
		}
	}

	// Drain up to 64 KiB of zero-byte tar EOF padding inside the gzip stream (which also validates
	// the gzip CRC32 + ISIZE trailer) and reject any non-zero trailing garbage beyond tar EOF.
	const maxTarZeroPadding = 64 * 1024
	var padBuf [4096]byte
	var padRead int
	for {
		n, padErr := gz.Read(padBuf[:])
		if n > 0 {
			padRead += n
			if padRead > maxTarZeroPadding {
				return nil, fmt.Errorf("%w: unexpected trailing data beyond tar EOF", ErrInvalidArchive)
			}
			for _, b := range padBuf[:n] {
				if b != 0 {
					return nil, fmt.Errorf("%w: unexpected non-zero trailing data beyond tar EOF", ErrInvalidArchive)
				}
			}
		}
		if errors.Is(padErr, io.EOF) {
			break
		}
		if padErr != nil {
			return nil, fmt.Errorf("%w: verify gzip trailer: %v", ErrInvalidArchive, padErr)
		}
	}
	if err := gz.Close(); err != nil {
		return nil, fmt.Errorf("%w: close gzip stream: %v", ErrInvalidArchive, err)
	}

	// Reject any unexpected trailing bytes after the gzip member trailer.
	var trailing [1]byte
	tn, tErr := br.Read(trailing[:])
	if tn > 0 {
		return nil, fmt.Errorf("%w: unexpected trailing garbage after gzip stream", ErrInvalidArchive)
	}
	if tErr != nil && !errors.Is(tErr, io.EOF) {
		return nil, fmt.Errorf("%w: read archive end: %v", ErrInvalidArchive, tErr)
	}

	if len(checksumsRaw) == 0 {
		return nil, fmt.Errorf("%w: missing required %s", ErrChecksumMismatch, ChecksumsFileName)
	}

	// Strict Verify-Before-Parse: verify Ed25519 signature over raw checksums.json bytes BEFORE
	// unmarshaling checksums.json or trusting/mounting any archive metadata.
	var sigDoc *SignatureDocument
	var sigVerified bool
	if opts.RequireSignature || len(opts.TrustedPublicKeys) > 0 {
		if len(sigRaw) == 0 {
			return nil, ErrSignatureRequired
		}
		doc, err := VerifyChecksumsSignature(checksumsRaw, sigRaw, opts.TrustedPublicKeys)
		if err != nil {
			return nil, err
		}
		sigDoc = doc
		sigVerified = true
	} else if len(sigRaw) > 0 {
		var doc SignatureDocument
		if err := json.Unmarshal(sigRaw, &doc); err == nil {
			sigDoc = &doc
		}
	}

	var checksums map[string]string
	if err := json.Unmarshal(checksumsRaw, &checksums); err != nil || checksums == nil {
		return nil, fmt.Errorf("%w: parse %s: %v", ErrChecksumMismatch, ChecksumsFileName, err)
	}

	// Verify every extracted payload file matches checksums.json and zero unlisted files exist.
	for p, data := range files {
		expected, ok := checksums[p]
		if !ok {
			return nil, fmt.Errorf("%w: unlisted extra file %q not in %s", ErrChecksumMismatch, p, ChecksumsFileName)
		}
		sum := sha256.Sum256(data)
		actual := hex.EncodeToString(sum[:])
		if !strings.EqualFold(expected, actual) {
			return nil, fmt.Errorf("%w: digest mismatch for %q (expected %s, got %s)", ErrChecksumMismatch, p, expected, actual)
		}
	}
	// Verify every file declared in checksums.json is present in the archive.
	for p := range checksums {
		if _, ok := files[p]; !ok {
			return nil, fmt.Errorf("%w: missing file %q listed in %s", ErrChecksumMismatch, p, ChecksumsFileName)
		}
	}

	if destDir := strings.TrimSpace(opts.DestDir); destDir != "" {
		if err := writeExtractedFiles(destDir, files); err != nil {
			return nil, err
		}
	}

	var payloadTotal int64
	for _, b := range files {
		payloadTotal += int64(len(b))
	}

	return &ExtractedArchive{
		SHA256:            hex.EncodeToString(archiveHash.Sum(nil)),
		FileCount:         len(files),
		TotalBytes:        payloadTotal,
		Files:             files,
		Checksums:         checksums,
		Signature:         sigDoc,
		SignatureVerified: sigVerified,
	}, nil
}

func writeExtractedFiles(destDir string, files map[string][]byte) error {
	absDest, err := filepath.Abs(destDir)
	if err != nil {
		return fmt.Errorf("fitout: resolve dest dir: %w", err)
	}
	if err := os.MkdirAll(absDest, 0o750); err != nil {
		return fmt.Errorf("fitout: create dest dir: %w", err)
	}
	// Confine all directory creation and file writes to absDest using Go 1.24+ os.OpenRoot so
	// pre-existing symlinks inside destDir can never escape the extraction directory.
	root, err := os.OpenRoot(absDest)
	if err != nil {
		return fmt.Errorf("fitout: open extraction root: %w", err)
	}
	defer root.Close()

	paths := make([]string, 0, len(files))
	for p := range files {
		paths = append(paths, p)
	}
	sort.Strings(paths)

	for _, rel := range paths {
		cleanRel, err := ValidateArchivePath(rel)
		if err != nil {
			return err
		}
		nativeRel := filepath.FromSlash(cleanRel)
		if dir := path.Dir(cleanRel); dir != "." && dir != "" {
			if err := root.MkdirAll(filepath.FromSlash(dir), 0o750); err != nil {
				return fmt.Errorf("%w: mkdir %s inside root: %v", ErrUnsafePath, cleanRel, err)
			}
		}
		if fi, statErr := root.Lstat(nativeRel); statErr == nil && fi.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("%w: destination path %q is a symlink", ErrUnsafePath, cleanRel)
		}
		f, err := root.OpenFile(nativeRel, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
		if err != nil {
			return fmt.Errorf("%w: open extracted file %s inside root: %v", ErrUnsafePath, cleanRel, err)
		}
		_, writeErr := f.Write(files[rel])
		closeErr := f.Close()
		if writeErr != nil {
			return fmt.Errorf("fitout: write extracted file %s: %w", cleanRel, writeErr)
		}
		if closeErr != nil {
			return fmt.Errorf("fitout: close extracted file %s: %w", cleanRel, closeErr)
		}
	}
	return nil
}
