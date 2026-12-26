package supervisor

import (
	"archive/tar"
	"bufio"
	"bytes"
	"compress/gzip"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"debug/elf"
	"debug/macho"
	"debug/pe"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"sort"
	"strings"

	"github.com/fdbase/fdbase/server/internal/ext/fitout"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// PackageVerifyOptions controls streaming verification and extraction of a Tier 2 code plugin .fdbpkg.
type PackageVerifyOptions struct {
	// InstallRoot is the base directory where verified packages are atomically staged (<PluginsDir>).
	// When empty, VerifyAndStagePackage verifies the stream in memory without writing to disk.
	InstallRoot       string
	TrustedPublicKeys []ed25519.PublicKey
	RevokedKeyIDs     []string
	RequireSignature  bool
	// CheckBeforeStage is invoked after cryptographic verification and manifest validation
	// BEFORE touching InstallRoot on disk (used for zero-side-effect downgrade protection).
	CheckBeforeStage func(manifest *extsdk.ManifestV2) error
	MaxCompressed    int64
	MaxDecompressed   int64
	MaxSingleFile     int64
	MaxFiles          int
	TargetGOOS        string
	TargetGOARCH      string
}

// VerifyAndStagePackage streams and verifies a Tier 2 code plugin .fdbpkg archive:
//   - Hard caps compressed stream at <= 50 MiB and decompressed payload against gzip/tar bombs.
//   - Rejects path traversal, absolute paths, symlinks, hardlinks, devices/FIFOs, and duplicate entries.
//   - Enforces Verify-Before-Parse: verifies Ed25519 signature over raw checksums.json BEFORE parsing
//     manifests or touching disk.
//   - Rejects multi-architecture fat packages (Mach-O universal binaries or multi-binary bin/ trees)
//     and verifies exact host GOOS/GOARCH compatibility.
//   - Atomically extracts into an isolated os.OpenRoot-confined directory when InstallRoot is set.
func VerifyAndStagePackage(r io.Reader, opts PackageVerifyOptions) (*VerifiedPackage, error) {
	if r == nil {
		return nil, fmt.Errorf("%w: archive reader is nil", ErrInvalidPackage)
	}
	maxCompressed := opts.MaxCompressed
	if maxCompressed <= 0 {
		maxCompressed = MaxPackageBytes
	}
	maxDecompressed := opts.MaxDecompressed
	if maxDecompressed <= 0 {
		maxDecompressed = MaxDecompressedBytes
	}
	maxSingle := opts.MaxSingleFile
	if maxSingle <= 0 {
		maxSingle = MaxSingleFileBytes
	}
	maxFiles := opts.MaxFiles
	if maxFiles <= 0 {
		maxFiles = MaxArchiveFiles
	}
	targetOS := strings.ToLower(strings.TrimSpace(opts.TargetGOOS))
	if targetOS == "" {
		targetOS = runtime.GOOS
	}
	targetArch := strings.ToLower(strings.TrimSpace(opts.TargetGOARCH))
	if targetArch == "" {
		targetArch = runtime.GOARCH
	}

	// 1. Cap compressed stream bytes strictly at MaxPackageBytes (default 50 MiB).
	compressedLimiter := &io.LimitedReader{R: r, N: maxCompressed + 1}
	archiveHash := sha256.New()
	br := bufio.NewReaderSize(io.TeeReader(compressedLimiter, archiveHash), 64*1024)

	gz, err := gzip.NewReader(br)
	if err != nil {
		if compressedLimiter.N <= 0 {
			return nil, fmt.Errorf("%w: compressed archive exceeds %d bytes", ErrPackageTooLarge, maxCompressed)
		}
		return nil, fmt.Errorf("%w: open gzip stream: %v", ErrInvalidPackage, err)
	}
	defer gz.Close()
	// Disallow multistream gzip members so trailing unverified streams cannot be smuggled.
	gz.Multistream(false)

	streamCap := maxDecompressed + int64(maxFiles+16)*1024
	if streamCap < maxDecompressed {
		streamCap = maxDecompressed
	}
	decompressedLimiter := &io.LimitedReader{R: gz, N: streamCap + 1}
	tr := tar.NewReader(decompressedLimiter)

	files := make(map[string][]byte)
	modes := make(map[string]int64)
	var (
		checksumsRaw  []byte
		checksumsSeen bool
		sigRaw        []byte
		sigSeen       bool
		totalBytes    int64
		fileCount     int
	)

	for {
		hdr, err := tr.Next()
		if compressedLimiter.N <= 0 {
			return nil, fmt.Errorf("%w: compressed archive exceeds %d bytes", ErrPackageTooLarge, maxCompressed)
		}
		if decompressedLimiter.N <= 0 {
			return nil, fmt.Errorf("%w: decompressed stream exceeds cap (%d bytes)", ErrPackageTooLarge, maxDecompressed)
		}
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, fmt.Errorf("%w: read tar header: %v", ErrInvalidPackage, err)
		}

		switch hdr.Typeflag {
		case tar.TypeSymlink, tar.TypeLink:
			return nil, fmt.Errorf("%w: symlink/hardlink entry %q is forbidden", ErrUnsafePath, hdr.Name)
		case tar.TypeChar, tar.TypeBlock, tar.TypeFifo:
			return nil, fmt.Errorf("%w: device/FIFO entry %q is forbidden", ErrUnsafePath, hdr.Name)
		case tar.TypeDir:
			if hdr.Name != "." && hdr.Name != "./" {
				if _, err := fitout.ValidateArchivePath(hdr.Name); err != nil {
					return nil, fmt.Errorf("%w: %v", ErrUnsafePath, err)
				}
			}
			continue
		case tar.TypeXHeader, tar.TypeXGlobalHeader, tar.TypeGNULongName, tar.TypeGNULongLink:
			continue
		case tar.TypeReg, tar.TypeRegA:
			// Regular file permitted.
		default:
			return nil, fmt.Errorf("%w: unsupported tar entry type %q for %q", ErrUnsafePath, hdr.Typeflag, hdr.Name)
		}

		normPath, err := fitout.ValidateArchivePath(hdr.Name)
		if err != nil {
			return nil, fmt.Errorf("%w: %v", ErrUnsafePath, err)
		}
		if hdr.Size < 0 || hdr.Size > maxSingle {
			return nil, fmt.Errorf("%w: file %q size %d exceeds single-file cap %d bytes", ErrPackageTooLarge, normPath, hdr.Size, maxSingle)
		}
		fileCount++
		if fileCount > maxFiles+2 {
			return nil, fmt.Errorf("%w: archive contains more than %d files", ErrPackageTooLarge, maxFiles)
		}

		var buf bytes.Buffer
		n, err := io.Copy(&buf, io.LimitReader(tr, maxSingle+1))
		if compressedLimiter.N <= 0 {
			return nil, fmt.Errorf("%w: compressed archive exceeds %d bytes", ErrPackageTooLarge, maxCompressed)
		}
		if err != nil {
			return nil, fmt.Errorf("%w: read entry %q: %v", ErrInvalidPackage, normPath, err)
		}
		if n > maxSingle {
			return nil, fmt.Errorf("%w: file %q exceeds single-file cap %d bytes", ErrPackageTooLarge, normPath, maxSingle)
		}
		totalBytes += n
		if totalBytes > maxDecompressed {
			return nil, fmt.Errorf("%w: total decompressed bytes %d exceeds cap %d bytes", ErrPackageTooLarge, totalBytes, maxDecompressed)
		}

		data := buf.Bytes()
		switch normPath {
		case fitout.ChecksumsFileName:
			if checksumsSeen {
				return nil, fmt.Errorf("%w: duplicate %s entry", ErrInvalidPackage, fitout.ChecksumsFileName)
			}
			checksumsSeen = true
			checksumsRaw = data
		case fitout.SignatureFileName:
			if sigSeen {
				return nil, fmt.Errorf("%w: duplicate %s entry", ErrInvalidPackage, fitout.SignatureFileName)
			}
			sigSeen = true
			sigRaw = data
		default:
			if _, exists := files[normPath]; exists {
				return nil, fmt.Errorf("%w: duplicate archive entry %q", ErrInvalidPackage, normPath)
			}
			if len(files)+1 > maxFiles {
				return nil, fmt.Errorf("%w: archive exceeds max %d payload files", ErrPackageTooLarge, maxFiles)
			}
			files[normPath] = data
			modes[normPath] = hdr.Mode
		}
	}

	// Drain up to 64 KiB of zero-byte tar EOF padding to verify gzip CRC32 + ISIZE trailer.
	const maxTarZeroPadding = 64 * 1024
	var padBuf [4096]byte
	var padRead int
	for {
		n, padErr := gz.Read(padBuf[:])
		if n > 0 {
			padRead += n
			if padRead > maxTarZeroPadding {
				return nil, fmt.Errorf("%w: unexpected trailing data beyond tar EOF", ErrInvalidPackage)
			}
			for _, b := range padBuf[:n] {
				if b != 0 {
					return nil, fmt.Errorf("%w: unexpected non-zero trailing data beyond tar EOF", ErrInvalidPackage)
				}
			}
		}
		if errors.Is(padErr, io.EOF) {
			break
		}
		if padErr != nil {
			return nil, fmt.Errorf("%w: verify gzip trailer: %v", ErrInvalidPackage, padErr)
		}
	}
	if err := gz.Close(); err != nil {
		return nil, fmt.Errorf("%w: close gzip stream: %v", ErrInvalidPackage, err)
	}
	if compressedLimiter.N <= 0 {
		return nil, fmt.Errorf("%w: compressed archive exceeds %d bytes", ErrPackageTooLarge, maxCompressed)
	}

	// Reject any trailing garbage after the gzip member trailer.
	var trailing [1]byte
	tn, tErr := br.Read(trailing[:])
	if tn > 0 {
		return nil, fmt.Errorf("%w: unexpected trailing garbage after gzip stream", ErrInvalidPackage)
	}
	if tErr != nil && !errors.Is(tErr, io.EOF) {
		return nil, fmt.Errorf("%w: read archive end: %v", ErrInvalidPackage, tErr)
	}

	// 2. Strict Verify-Before-Parse: verify Ed25519 signature over raw checksums.json BEFORE
	//    unmarshaling checksums.json or any manifest/metadata!
	if len(checksumsRaw) == 0 {
		return nil, fmt.Errorf("%w: missing required %s", ErrChecksumMismatch, fitout.ChecksumsFileName)
	}
	var (
		sigDoc      *fitout.SignatureDocument
		sigVerified bool
	)
	if opts.RequireSignature || len(opts.TrustedPublicKeys) > 0 {
		if len(sigRaw) == 0 {
			return nil, ErrSignatureRequired
		}
		doc, err := VerifyPackageChecksumsSignature(checksumsRaw, sigRaw, opts.TrustedPublicKeys, opts.RevokedKeyIDs)
		if err != nil {
			return nil, err
		}
		sigDoc = doc
		sigVerified = true
	} else if len(sigRaw) > 0 {
		var doc fitout.SignatureDocument
		if json.Unmarshal(sigRaw, &doc) == nil {
			sigDoc = &doc
		}
	}

	// 3. Verify SHA-256 checksums for every payload file (fail-closed on extra or missing files).
	checksums, err := parsePackageChecksums(checksumsRaw)
	if err != nil {
		return nil, err
	}
	for p, data := range files {
		expected, ok := checksums[p]
		if !ok {
			return nil, fmt.Errorf("%w: unlisted extra file %q not in %s", ErrChecksumMismatch, p, fitout.ChecksumsFileName)
		}
		sum := sha256.Sum256(data)
		actual := hex.EncodeToString(sum[:])
		if !strings.EqualFold(expected, actual) {
			return nil, fmt.Errorf("%w: digest mismatch for %q", ErrChecksumMismatch, p)
		}
	}
	for p := range checksums {
		if _, ok := files[p]; !ok {
			return nil, fmt.Errorf("%w: missing file %q listed in %s", ErrChecksumMismatch, p, fitout.ChecksumsFileName)
		}
	}

	// 4. Parse and validate fdbase-extension.json (ManifestV2 or upgraded Manifest v1).
	manifestRaw, ok := files[ManifestFileName]
	if !ok || len(manifestRaw) == 0 {
		return nil, fmt.Errorf("%w: missing %s", ErrInvalidManifest, ManifestFileName)
	}
	manifest, err := parseCodePluginManifest(manifestRaw)
	if err != nil {
		return nil, err
	}
	if _, _, err := ResolveAppSchemaTarget(manifest); err != nil {
		return nil, err
	}
	if opts.CheckBeforeStage != nil {
		if err := opts.CheckBeforeStage(manifest); err != nil {
			return nil, err
		}
	}

	// 5. Parse optional package.json, detect multi-arch fat packages, and enforce GOOS/GOARCH match.
	var meta PackageMetadata
	if metaRaw, hasMeta := files[PackageMetaFileName]; hasMeta {
		if err := json.Unmarshal(metaRaw, &meta); err != nil {
			return nil, fmt.Errorf("%w: invalid %s: %v", ErrInvalidPackage, PackageMetaFileName, err)
		}
	}
	entryRel, binOS, binArch, err := resolveAndValidateEntrypoint(manifest.Slug, meta, files, targetOS, targetArch)
	if err != nil {
		return nil, err
	}

	var payloadTotal int64
	for _, b := range files {
		payloadTotal += int64(len(b))
	}
	sigKeyID := ""
	if sigDoc != nil {
		sigKeyID = sigDoc.KeyID
	}

	checksumsCopy := make(map[string]string, len(checksums))
	for k, v := range checksums {
		checksumsCopy[k] = strings.ToLower(strings.TrimSpace(v))
	}

	pkg := &VerifiedPackage{
		Slug:              manifest.Slug,
		Version:           manifest.Version,
		Manifest:          manifest,
		ManifestRaw:       append([]byte(nil), manifestRaw...),
		PlatformOS:        binOS,
		PlatformArch:      binArch,
		EntrypointRel:     entryRel,
		Args:              append([]string(nil), meta.Args...),
		SHA256:            hex.EncodeToString(archiveHash.Sum(nil)),
		FileCount:         len(files),
		TotalBytes:        payloadTotal,
		SignatureVerified: sigVerified,
		SignatureKeyID:    sigKeyID,
		FileChecksums:     checksumsCopy,
	}

	// 6. Atomically stage extracted files using os.OpenRoot when InstallRoot is configured.
	if installRoot := strings.TrimSpace(opts.InstallRoot); installRoot != "" {
		installDir, entryAbs, err := stageVerifiedFiles(installRoot, manifest.Slug, entryRel, files)
		if err != nil {
			return nil, err
		}
		pkg.InstallDir = installDir
		pkg.EntrypointAbs = entryAbs
	}

	return pkg, nil
}

func mapFitoutSigErr(err error) error {
	switch {
	case errors.Is(err, fitout.ErrSignatureRequired):
		return fmt.Errorf("%w: %v", ErrSignatureRequired, err)
	case errors.Is(err, fitout.ErrUntrustedKey):
		return fmt.Errorf("%w: %v", ErrUntrustedKey, err)
	case errors.Is(err, fitout.ErrInvalidSignature):
		return fmt.Errorf("%w: %v", ErrInvalidSignature, err)
	default:
		return fmt.Errorf("%w: %v", ErrInvalidSignature, err)
	}
}

func parseCodePluginManifest(raw []byte) (*extsdk.ManifestV2, error) {
	var probe struct {
		SchemaVersion string `json:"schemaVersion"`
	}
	if err := json.Unmarshal(raw, &probe); err != nil {
		return nil, fmt.Errorf("%w: invalid JSON in %s: %v", ErrInvalidManifest, ManifestFileName, err)
	}
	if probe.SchemaVersion != extsdk.SchemaVersionV2 {
		return nil, fmt.Errorf("%w: unsupported schemaVersion %q (expected %q)", ErrInvalidManifest, probe.SchemaVersion, extsdk.SchemaVersionV2)
	}
	m2, err := extsdk.ParseManifestV2(raw)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalidManifest, err)
	}
	if m2.Runtime.Tier != extsdk.TierSidecar {
		return nil, fmt.Errorf("%w: Tier 2 binary package requires runtime.tier=%q, got %q", ErrInvalidManifest, extsdk.TierSidecar, m2.Runtime.Tier)
	}
	return m2, nil
}

func parsePackageChecksums(raw []byte) (map[string]string, error) {
	var rawMap map[string]json.RawMessage
	if err := json.Unmarshal(raw, &rawMap); err != nil || rawMap == nil {
		return nil, fmt.Errorf("%w: parse %s: %v", ErrChecksumMismatch, fitout.ChecksumsFileName, err)
	}

	filesRaw, hasFiles := rawMap["files"]
	algRaw, hasAlg := rawMap["algorithm"]
	isStructured := false
	if hasFiles {
		trimmedFiles := bytes.TrimSpace(filesRaw)
		if !bytes.HasPrefix(trimmedFiles, []byte{'"'}) || hasAlg {
			isStructured = true
		}
	} else if hasAlg && !isJSONHexSHA256(algRaw) {
		isStructured = true
	}

	var entries map[string]string
	if isStructured {
		var envelope struct {
			Algorithm string            `json:"algorithm"`
			Files     map[string]string `json:"files"`
		}
		if err := json.Unmarshal(raw, &envelope); err != nil {
			return nil, fmt.Errorf("%w: parse structured %s: %v", ErrChecksumMismatch, fitout.ChecksumsFileName, err)
		}
		alg := strings.ToLower(strings.TrimSpace(envelope.Algorithm))
		if alg != "" && alg != "sha256" {
			return nil, fmt.Errorf("%w: unsupported checksum algorithm %q in %s", ErrChecksumMismatch, envelope.Algorithm, fitout.ChecksumsFileName)
		}
		if len(envelope.Files) == 0 {
			return nil, fmt.Errorf("%w: empty files map in %s", ErrChecksumMismatch, fitout.ChecksumsFileName)
		}
		entries = envelope.Files
	} else {
		var flat map[string]string
		if err := json.Unmarshal(raw, &flat); err != nil || flat == nil {
			return nil, fmt.Errorf("%w: parse %s: %v", ErrChecksumMismatch, fitout.ChecksumsFileName, err)
		}
		if len(flat) == 0 {
			return nil, fmt.Errorf("%w: empty %s", ErrChecksumMismatch, fitout.ChecksumsFileName)
		}
		entries = flat
	}

	normalized := make(map[string]string, len(entries))
	for rawPath, digest := range entries {
		cleanPath, err := fitout.ValidateArchivePath(rawPath)
		if err != nil {
			return nil, fmt.Errorf("%w: invalid path %q in %s: %v", ErrChecksumMismatch, rawPath, fitout.ChecksumsFileName, err)
		}
		if _, dup := normalized[cleanPath]; dup {
			return nil, fmt.Errorf("%w: duplicate normalized path %q in %s", ErrChecksumMismatch, cleanPath, fitout.ChecksumsFileName)
		}
		normalized[cleanPath] = strings.TrimSpace(digest)
	}
	return normalized, nil
}

func isJSONHexSHA256(raw json.RawMessage) bool {
	var s string
	if err := json.Unmarshal(raw, &s); err != nil {
		return false
	}
	s = strings.TrimSpace(s)
	if len(s) != sha256.Size*2 {
		return false
	}
	_, err := hex.DecodeString(s)
	return err == nil
}

func resolveAndValidateEntrypoint(slug string, meta PackageMetadata, files map[string][]byte, targetOS, targetArch string) (string, string, string, error) {
	// Detect multi-arch fat directory layouts under bin/ or sidecar/bin/ (e.g.
	// bin/linux-amd64/... + bin/darwin-arm64/... or multiple executables packed into a single .fdbpkg).
	var binFiles []string
	binPlatformDirs := make(map[string]struct{})
	for p := range files {
		var rest string
		switch {
		case strings.HasPrefix(p, "bin/"):
			rest = strings.TrimPrefix(p, "bin/")
		case strings.HasPrefix(p, "sidecar/bin/"):
			rest = strings.TrimPrefix(p, "sidecar/bin/")
		default:
			continue
		}
		binFiles = append(binFiles, p)
		if idx := strings.IndexByte(rest, '/'); idx > 0 {
			binPlatformDirs[rest[:idx]] = struct{}{}
		}
	}
	sort.Strings(binFiles)
	if len(binPlatformDirs) > 1 {
		return "", "", "", fmt.Errorf("%w: multiple platform directories under bin/ or sidecar/bin/ (%d found)", ErrMultiArchFatPackage, len(binPlatformDirs))
	}
	if len(binFiles) > 1 {
		return "", "", "", fmt.Errorf("%w: multiple binaries under bin/ or sidecar/bin/ (%d found); Tier 2 .fdbpkg must contain exactly one single-arch binary", ErrMultiArchFatPackage, len(binFiles))
	}

	var entryRel string
	if ep := strings.TrimSpace(meta.Entrypoint); ep != "" {
		normEP, err := fitout.ValidateArchivePath(ep)
		if err != nil {
			return "", "", "", fmt.Errorf("%w: invalid package.json entrypoint %q: %v", ErrUnsafePath, ep, err)
		}
		if _, ok := files[normEP]; !ok {
			return "", "", "", fmt.Errorf("%w: declared entrypoint %q not found in archive", ErrInvalidPackage, normEP)
		}
		entryRel = normEP
	} else if len(binFiles) == 1 {
		entryRel = binFiles[0]
	} else if _, ok := files[slug]; ok {
		entryRel = slug
	} else if _, ok := files[slug+".exe"]; ok {
		entryRel = slug + ".exe"
	} else {
		return "", "", "", fmt.Errorf("%w: missing plugin executable (expected sidecar/bin/%s, bin/%s, or package.json entrypoint)", ErrInvalidPackage, slug, slug)
	}

	entryData := files[entryRel]
	if len(entryData) == 0 {
		return "", "", "", fmt.Errorf("%w: entrypoint %q is empty", ErrInvalidPackage, entryRel)
	}

	metaOS := meta.ResolvedOS()
	metaArch := meta.ResolvedArch()

	binOS, binArch, isScript, err := inspectExecutablePlatform(entryData)
	if err != nil {
		return "", "", "", err
	}

	var effOS, effArch string
	if isScript {
		// Scripts carry no ELF/Mach-O/PE header, so explicit package.json os/arch declaration is required.
		if metaOS == "" || metaArch == "" {
			return "", "", "", fmt.Errorf("%w: script entrypoint %q requires explicit os and arch in %s", ErrArchMismatch, entryRel, PackageMetaFileName)
		}
		effOS = metaOS
		effArch = metaArch
	} else {
		// Native compiled binary: if package.json also declares os/arch, they MUST match binary headers.
		if metaOS != "" && metaOS != binOS {
			return "", "", "", fmt.Errorf("%w: %s os=%q conflicts with binary header os=%q", ErrArchMismatch, PackageMetaFileName, metaOS, binOS)
		}
		if metaArch != "" && metaArch != binArch {
			return "", "", "", fmt.Errorf("%w: %s arch=%q conflicts with binary header arch=%q", ErrArchMismatch, PackageMetaFileName, metaArch, binArch)
		}
		effOS = binOS
		effArch = binArch
	}

	if effOS != targetOS || effArch != targetArch {
		return "", "", "", fmt.Errorf("%w: package is built for %s/%s, host requires %s/%s", ErrArchMismatch, effOS, effArch, targetOS, targetArch)
	}
	return entryRel, effOS, effArch, nil
}

// inspectExecutablePlatform inspects native binary headers (ELF, Mach-O, PE) and rejects
// Mach-O Universal Fat binaries to enforce single-arch Tier 2 .fdbpkg invariants.
func inspectExecutablePlatform(data []byte) (goos, goarch string, isScript bool, err error) {
	if len(data) < 4 {
		return "", "", false, fmt.Errorf("%w: executable too small (%d bytes)", ErrInvalidPackage, len(data))
	}

	// 1. Detect Mach-O Universal Fat binary (32-bit or 64-bit universal magic) -> hard reject!
	magicBE := binary.BigEndian.Uint32(data[:4])
	magicLE := binary.LittleEndian.Uint32(data[:4])
	if magicBE == macho.MagicFat || magicLE == macho.MagicFat || magicBE == 0xcafebabf || magicLE == 0xcafebabf {
		return "", "", false, fmt.Errorf("%w: Mach-O universal/fat binary detected", ErrMultiArchFatPackage)
	}
	if f, fatErr := macho.NewFatFile(bytes.NewReader(data)); fatErr == nil {
		_ = f.Close()
		return "", "", false, fmt.Errorf("%w: Mach-O universal/fat binary detected", ErrMultiArchFatPackage)
	}

	// 2. ELF binary (Linux).
	if bytes.HasPrefix(data, []byte{0x7f, 'E', 'L', 'F'}) {
		ef, eErr := elf.NewFile(bytes.NewReader(data))
		if eErr != nil {
			return "", "", false, fmt.Errorf("%w: parse ELF header: %v", ErrInvalidPackage, eErr)
		}
		defer ef.Close()
		arch, ok := elfMachineToGOARCH(ef.Machine)
		if !ok {
			return "", "", false, fmt.Errorf("%w: unsupported ELF machine %s", ErrArchMismatch, ef.Machine.String())
		}
		return "linux", arch, false, nil
	}

	// 3. Thin Mach-O binary (macOS / Darwin).
	if mf, mErr := macho.NewFile(bytes.NewReader(data)); mErr == nil {
		defer mf.Close()
		arch, ok := machoCPUToGOARCH(mf.Cpu)
		if !ok {
			return "", "", false, fmt.Errorf("%w: unsupported Mach-O CPU %s", ErrArchMismatch, mf.Cpu.String())
		}
		return "darwin", arch, false, nil
	}

	// 4. PE binary (Windows).
	if bytes.HasPrefix(data, []byte{'M', 'Z'}) {
		pf, pErr := pe.NewFile(bytes.NewReader(data))
		if pErr != nil {
			return "", "", false, fmt.Errorf("%w: parse PE header: %v", ErrInvalidPackage, pErr)
		}
		defer pf.Close()
		arch, ok := peMachineToGOARCH(pf.FileHeader.Machine)
		if !ok {
			return "", "", false, fmt.Errorf("%w: unsupported PE machine 0x%x", ErrArchMismatch, pf.FileHeader.Machine)
		}
		return "windows", arch, false, nil
	}

	// 5. POSIX shebang script (e.g. #!/bin/sh) — allowed only when package.json explicitly declares target os/arch.
	if bytes.HasPrefix(data, []byte("#!")) {
		return "", "", true, nil
	}

	return "", "", false, fmt.Errorf("%w: unrecognized executable binary format", ErrInvalidPackage)
}

func elfMachineToGOARCH(m elf.Machine) (string, bool) {
	switch m {
	case elf.EM_X86_64:
		return "amd64", true
	case elf.EM_AARCH64:
		return "arm64", true
	case elf.EM_386:
		return "386", true
	case elf.EM_ARM:
		return "arm", true
	case elf.EM_RISCV:
		return "riscv64", true
	default:
		return "", false
	}
}

func machoCPUToGOARCH(c macho.Cpu) (string, bool) {
	switch c {
	case macho.CpuAmd64:
		return "amd64", true
	case macho.CpuArm64:
		return "arm64", true
	case macho.Cpu386:
		return "386", true
	default:
		return "", false
	}
}

func peMachineToGOARCH(m uint16) (string, bool) {
	switch m {
	case pe.IMAGE_FILE_MACHINE_AMD64:
		return "amd64", true
	case pe.IMAGE_FILE_MACHINE_ARM64:
		return "arm64", true
	case pe.IMAGE_FILE_MACHINE_I386:
		return "386", true
	default:
		return "", false
	}
}

// stageVerifiedFiles atomically extracts verified files under <installRoot>/<slug>/current
// using Go 1.24+ os.OpenRoot so symlinks can never escape the plugin directory.
// Only entryRel receives executable mode 0755; all other files are written 0644.
func stageVerifiedFiles(installRoot, slug, entryRel string, files map[string][]byte) (string, string, error) {
	absRoot, err := filepath.Abs(installRoot)
	if err != nil {
		return "", "", fmt.Errorf("supervisor: resolve install root: %w", err)
	}
	if err := os.MkdirAll(absRoot, 0o750); err != nil {
		return "", "", fmt.Errorf("supervisor: create install root: %w", err)
	}
	slugDir := filepath.Join(absRoot, slug)
	if err := os.MkdirAll(slugDir, 0o750); err != nil {
		return "", "", fmt.Errorf("supervisor: create plugin dir: %w", err)
	}

	var rnd [6]byte
	_, _ = rand.Read(rnd[:])
	stageDir := filepath.Join(slugDir, ".stage-"+hex.EncodeToString(rnd[:]))
	if err := os.MkdirAll(stageDir, 0o750); err != nil {
		return "", "", fmt.Errorf("supervisor: create stage dir: %w", err)
	}
	success := false
	defer func() {
		if !success {
			_ = os.RemoveAll(stageDir)
		}
	}()

	root, err := os.OpenRoot(stageDir)
	if err != nil {
		return "", "", fmt.Errorf("supervisor: open extraction root: %w", err)
	}

	paths := make([]string, 0, len(files))
	for p := range files {
		paths = append(paths, p)
	}
	sort.Strings(paths)

	for _, rel := range paths {
		cleanRel, err := fitout.ValidateArchivePath(rel)
		if err != nil {
			_ = root.Close()
			return "", "", fmt.Errorf("%w: %v", ErrUnsafePath, err)
		}
		nativeRel := filepath.FromSlash(cleanRel)
		if dir := path.Dir(cleanRel); dir != "." && dir != "" {
			if err := root.MkdirAll(filepath.FromSlash(dir), 0o750); err != nil {
				_ = root.Close()
				return "", "", fmt.Errorf("%w: mkdir %s inside root: %v", ErrUnsafePath, cleanRel, err)
			}
		}
		if fi, statErr := root.Lstat(nativeRel); statErr == nil && fi.Mode()&os.ModeSymlink != 0 {
			_ = root.Close()
			return "", "", fmt.Errorf("%w: destination path %q is a symlink", ErrUnsafePath, cleanRel)
		}
		perm := os.FileMode(0o644)
		if cleanRel == entryRel {
			perm = 0o755
		}
		f, err := root.OpenFile(nativeRel, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, perm)
		if err != nil {
			_ = root.Close()
			return "", "", fmt.Errorf("%w: open extracted file %s inside root: %v", ErrUnsafePath, cleanRel, err)
		}
		_, writeErr := f.Write(files[rel])
		closeErr := f.Close()
		if writeErr != nil {
			_ = root.Close()
			return "", "", fmt.Errorf("supervisor: write extracted file %s: %w", cleanRel, writeErr)
		}
		if closeErr != nil {
			_ = root.Close()
			return "", "", fmt.Errorf("supervisor: close extracted file %s: %w", cleanRel, closeErr)
		}
		if cleanRel == entryRel {
			// Ensure executable bit is set regardless of process umask.
			if err := os.Chmod(filepath.Join(stageDir, nativeRel), 0o755); err != nil {
				_ = root.Close()
				return "", "", fmt.Errorf("supervisor: chmod entrypoint %s: %w", cleanRel, err)
			}
		}
	}
	if err := root.Close(); err != nil {
		return "", "", fmt.Errorf("supervisor: close extraction root: %w", err)
	}

	currentDir := filepath.Join(slugDir, "current")
	prevSlotDir := filepath.Join(slugDir, "prev")
	prevOldDir := filepath.Join(slugDir, ".prev-old-"+hex.EncodeToString(rnd[:]))
	hadCurrent := false
	hadOldPrev := false
	if _, statErr := os.Stat(currentDir); statErr == nil {
		// Preserve 1 previous binary revision under <slugDir>/prev for atomic rollback.
		if _, prevErr := os.Stat(prevSlotDir); prevErr == nil {
			if err := os.Rename(prevSlotDir, prevOldDir); err != nil {
				return "", "", fmt.Errorf("supervisor: rotate older previous plugin revision: %w", err)
			}
			hadOldPrev = true
		}
		if err := os.Rename(currentDir, prevSlotDir); err != nil {
			if hadOldPrev {
				_ = os.Rename(prevOldDir, prevSlotDir)
			}
			return "", "", fmt.Errorf("supervisor: rotate previous plugin version: %w", err)
		}
		hadCurrent = true
	}
	if err := os.Rename(stageDir, currentDir); err != nil {
		if hadCurrent {
			_ = os.Rename(prevSlotDir, currentDir)
		}
		if hadOldPrev {
			_ = os.Rename(prevOldDir, prevSlotDir)
		}
		return "", "", fmt.Errorf("supervisor: activate staged plugin version: %w", err)
	}
	if hadOldPrev {
		_ = os.RemoveAll(prevOldDir)
	}
	success = true

	entryAbs := filepath.Join(currentDir, filepath.FromSlash(entryRel))
	return currentDir, entryAbs, nil
}

// verifyStagedDirIntegrity re-verifies an already-extracted Tier 2 plugin directory under
// <PluginsDir>/<slug>/current using os.OpenRoot before restoring it after a control-plane restart.
// Rejects symlinks, missing/extra/tampered files, manifest mismatches, and platform/fat-binary violations.
func verifyStagedDirIntegrity(
	currentDir string,
	slug string,
	expectedVersion string,
	entryRel string,
	expectedChecksums map[string]string,
	metaOS string,
	metaArch string,
	targetOS string,
	targetArch string,
) (*extsdk.ManifestV2, []byte, string, error) {
	fi, err := os.Lstat(currentDir)
	if err != nil {
		return nil, nil, "", fmt.Errorf("%w: stat staged dir: %v", ErrInvalidPackage, err)
	}
	if fi.Mode()&os.ModeSymlink != 0 || !fi.IsDir() {
		return nil, nil, "", fmt.Errorf("%w: staged dir is not a regular directory", ErrUnsafePath)
	}

	normEntry, err := fitout.ValidateArchivePath(entryRel)
	if err != nil {
		return nil, nil, "", fmt.Errorf("%w: invalid persisted entrypoint %q: %v", ErrUnsafePath, entryRel, err)
	}

	root, err := os.OpenRoot(currentDir)
	if err != nil {
		return nil, nil, "", fmt.Errorf("supervisor: open staged root: %w", err)
	}
	defer root.Close()

	// Walk currentDir to detect any symlinks, special files, or unlisted files planted on disk.
	actualFiles := make(map[string]struct{})
	var walkErr error
	walkErr = filepath.WalkDir(currentDir, func(p string, d os.DirEntry, wErr error) error {
		if wErr != nil {
			return wErr
		}
		if p == currentDir {
			return nil
		}
		relNative, err := filepath.Rel(currentDir, p)
		if err != nil {
			return err
		}
		relSlash := filepath.ToSlash(relNative)
		cleanRel, err := fitout.ValidateArchivePath(relSlash)
		if err != nil {
			return fmt.Errorf("%w: %v", ErrUnsafePath, err)
		}
		lfi, err := root.Lstat(filepath.FromSlash(cleanRel))
		if err != nil {
			return fmt.Errorf("%w: lstat %q: %v", ErrUnsafePath, cleanRel, err)
		}
		if lfi.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("%w: symlink %q is forbidden inside staged plugin dir", ErrUnsafePath, cleanRel)
		}
		if lfi.IsDir() {
			return nil
		}
		if !lfi.Mode().IsRegular() {
			return fmt.Errorf("%w: non-regular file %q is forbidden inside staged plugin dir", ErrUnsafePath, cleanRel)
		}
		if lfi.Size() > MaxSingleFileBytes {
			return fmt.Errorf("%w: staged file %q exceeds single-file cap", ErrPackageTooLarge, cleanRel)
		}
		actualFiles[cleanRel] = struct{}{}
		return nil
	})
	if walkErr != nil {
		return nil, nil, "", walkErr
	}

	readConfinedFile := func(relSlash string) ([]byte, error) {
		f, err := root.Open(filepath.FromSlash(relSlash))
		if err != nil {
			return nil, err
		}
		defer f.Close()
		var buf bytes.Buffer
		n, err := io.Copy(&buf, io.LimitReader(f, MaxSingleFileBytes+1))
		if err != nil {
			return nil, err
		}
		if n > MaxSingleFileBytes {
			return nil, fmt.Errorf("%w: file %q exceeds single-file cap", ErrPackageTooLarge, relSlash)
		}
		return buf.Bytes(), nil
	}

	if len(expectedChecksums) > 0 {
		for rel := range actualFiles {
			if _, listed := expectedChecksums[rel]; !listed {
				return nil, nil, "", fmt.Errorf("%w: unlisted extra staged file %q", ErrChecksumMismatch, rel)
			}
		}
		for rel, wantHex := range expectedChecksums {
			cleanRel, err := fitout.ValidateArchivePath(rel)
			if err != nil {
				return nil, nil, "", fmt.Errorf("%w: invalid checksum path %q: %v", ErrChecksumMismatch, rel, err)
			}
			if _, ok := actualFiles[cleanRel]; !ok {
				return nil, nil, "", fmt.Errorf("%w: missing staged file %q", ErrChecksumMismatch, cleanRel)
			}
			data, err := readConfinedFile(cleanRel)
			if err != nil {
				return nil, nil, "", fmt.Errorf("%w: read staged file %q: %v", ErrChecksumMismatch, cleanRel, err)
			}
			sum := sha256.Sum256(data)
			gotHex := hex.EncodeToString(sum[:])
			if !strings.EqualFold(strings.TrimSpace(wantHex), gotHex) {
				return nil, nil, "", fmt.Errorf("%w: staged digest mismatch for %q", ErrChecksumMismatch, cleanRel)
			}
		}
	}

	manifestRaw, err := readConfinedFile(ManifestFileName)
	if err != nil {
		return nil, nil, "", fmt.Errorf("%w: read staged %s: %v", ErrInvalidManifest, ManifestFileName, err)
	}
	manifest, err := parseCodePluginManifest(manifestRaw)
	if err != nil {
		return nil, nil, "", err
	}
	if manifest.Slug != slug {
		return nil, nil, "", fmt.Errorf("%w: staged manifest slug %q does not match directory %q", ErrInvalidManifest, manifest.Slug, slug)
	}
	if expectedVersion != "" && manifest.Version != expectedVersion {
		return nil, nil, "", fmt.Errorf("%w: staged manifest version %q does not match persisted %q", ErrInvalidManifest, manifest.Version, expectedVersion)
	}

	if _, ok := actualFiles[normEntry]; !ok {
		return nil, nil, "", fmt.Errorf("%w: staged entrypoint %q not found", ErrInvalidPackage, normEntry)
	}
	entryBytes, err := readConfinedFile(normEntry)
	if err != nil {
		return nil, nil, "", fmt.Errorf("%w: read staged entrypoint %q: %v", ErrInvalidPackage, normEntry, err)
	}
	binOS, binArch, isScript, err := inspectExecutablePlatform(entryBytes)
	if err != nil {
		return nil, nil, "", err
	}
	var effOS, effArch string
	if isScript {
		effOS = strings.ToLower(strings.TrimSpace(metaOS))
		effArch = strings.ToLower(strings.TrimSpace(metaArch))
	} else {
		effOS = binOS
		effArch = binArch
	}
	if effOS != targetOS || effArch != targetArch {
		return nil, nil, "", fmt.Errorf("%w: staged binary is %s/%s, host requires %s/%s", ErrArchMismatch, effOS, effArch, targetOS, targetArch)
	}

	entryAbs := filepath.Join(currentDir, filepath.FromSlash(normEntry))
	return manifest, manifestRaw, entryAbs, nil
}
