package extconformance

import (
	"archive/tar"
	"bufio"
	"bytes"
	"compress/gzip"
	"crypto/ed25519"
	"crypto/sha256"
	"debug/elf"
	"debug/macho"
	"debug/pe"
	"encoding/base64"
	"encoding/binary"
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

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

const (
	// ChecksumsFileName is the archive-root flat SHA-256 map.
	ChecksumsFileName = "checksums.json"
	// SignatureFileName is the archive-root Ed25519 signature document covering checksums.json.
	SignatureFileName = "signature.ed25519"
	// PackageMetaFileName is the mandatory Tier 2 target metadata file (`{os, arch, entrypoint}`).
	PackageMetaFileName = "package.json"
	// ManifestFileName is the canonical extension manifest filename.
	ManifestFileName = "fdbase-extension.json"

	DefaultMaxCompressedBytes   int64 = 50 << 20  // 50 MiB
	DefaultMaxDecompressedBytes int64 = 128 << 20 // 128 MiB
	DefaultMaxSingleFileBytes   int64 = 64 << 20  // 64 MiB
	DefaultMaxArchiveFiles      int   = 1024
)

var skippedPackEntries = map[string]bool{
	".git":         true,
	".DS_Store":    true,
	".gemini-task": true,
	".env":         true,
	"node_modules": true,
}

// PackageMetadata is stored in `package.json` at the root of a `.fdbpkg` archive.
type PackageMetadata struct {
	OS         string `json:"os,omitempty"`
	Arch       string `json:"arch,omitempty"`
	Entrypoint string `json:"entrypoint,omitempty"`
	Slug       string `json:"slug,omitempty"`
	Version    string `json:"version,omitempty"`
	Tier       string `json:"tier,omitempty"`
}

// SignatureDocument matches FDBase's canonical `signature.ed25519` JSON contract.
type SignatureDocument struct {
	Algorithm    string `json:"algorithm"`
	KeyID        string `json:"key_id"`
	SignatureB64 string `json:"signature_b64"`
	SignedAt     string `json:"signed_at"`
	Role         string `json:"role,omitempty"`
}

// PackOptions controls deterministic PAX `.fdbpkg` packaging.
type PackOptions struct {
	OS               string
	Arch             string
	Entrypoint       string
	PrivateKey       ed25519.PrivateKey
	KeyID            string
	Role             string
	SignedAt         time.Time
	RequireSignature bool
}

// PackResult summarizes a newly created `.fdbpkg` archive.
type PackResult struct {
	SHA256     string            `json:"sha256"`
	FileCount  int               `json:"file_count"`
	TotalBytes int64             `json:"total_bytes"`
	Signed     bool              `json:"signed"`
	KeyID      string            `json:"key_id,omitempty"`
	Package    *PackageMetadata  `json:"package,omitempty"`
	Checksums  map[string]string `json:"checksums"`
}

// VerifyPackageOptions controls offline `.fdbpkg` verification.
type VerifyPackageOptions struct {
	TrustedPublicKeys []ed25519.PublicKey
	TUFRoot           *TUFTrustRoot
	ColdRootKeys      []ed25519.PublicKey
	Revocations       *TUFRevocations
	RequireSignature  bool
	TargetOS          string
	TargetArch        string
	MaxCompressed     int64
	MaxDecompressed   int64
	MaxSingleFile     int64
	MaxFiles          int
	Now               time.Time
}

// VerifiedPackageReport carries both extracted metadata and the conformance Report.
type VerifiedPackageReport struct {
	ArchiveSHA256     string             `json:"archive_sha256"`
	Manifest          *extsdk.ManifestV2 `json:"manifest,omitempty"`
	Package           *PackageMetadata   `json:"package,omitempty"`
	Signature         *SignatureDocument `json:"signature,omitempty"`
	SignatureVerified bool               `json:"signature_verified"`
	FileCount         int                `json:"file_count"`
	Checksums         map[string]string  `json:"checksums,omitempty"`
	Report            *Report            `json:"report"`
}

// ValidateArchivePath enforces strict relative POSIX archive path safety.
func ValidateArchivePath(raw string) (string, error) {
	if raw == "" {
		return "", errors.New("empty archive path")
	}
	if strings.ContainsRune(raw, '\x00') || strings.ContainsRune(raw, '\\') {
		return "", fmt.Errorf("forbidden NUL or backslash in archive path %q", raw)
	}
	if strings.HasPrefix(raw, "/") {
		return "", fmt.Errorf("absolute archive path %q forbidden", raw)
	}
	if len(raw) >= 2 && ((raw[0] >= 'a' && raw[0] <= 'z') || (raw[0] >= 'A' && raw[0] <= 'Z')) && raw[1] == ':' {
		return "", fmt.Errorf("drive-letter archive path %q forbidden", raw)
	}
	trimmed := strings.TrimSuffix(strings.TrimPrefix(raw, "./"), "/")
	if trimmed == "" || trimmed == "." {
		return "", fmt.Errorf("invalid root archive path %q", raw)
	}
	for _, seg := range strings.Split(trimmed, "/") {
		if seg == "" || seg == "." || seg == ".." {
			return "", fmt.Errorf("invalid path segment %q in %q", seg, raw)
		}
	}
	cleaned := path.Clean(trimmed)
	if cleaned == "." || cleaned == ".." || strings.HasPrefix(cleaned, "../") || strings.HasPrefix(cleaned, "/") {
		return "", fmt.Errorf("unsafe cleaned path %q", raw)
	}
	return cleaned, nil
}

// SignChecksums creates a canonical `signature.ed25519` document covering raw `checksums.json` bytes.
func SignChecksums(checksumsRaw []byte, priv ed25519.PrivateKey, keyID, role string, signedAt time.Time) ([]byte, *SignatureDocument, error) {
	if len(checksumsRaw) == 0 {
		return nil, nil, errors.New("extconformance: checksums payload is empty")
	}
	if len(priv) != ed25519.PrivateKeySize {
		return nil, nil, fmt.Errorf("extconformance: invalid ed25519 private key length %d", len(priv))
	}
	pub := priv.Public().(ed25519.PublicKey)
	kid := strings.TrimSpace(keyID)
	if kid == "" {
		kid = KeyIDFromPublicKey(pub)
	}
	if signedAt.IsZero() {
		signedAt = time.Unix(0, 0).UTC()
	}
	sig := ed25519.Sign(priv, checksumsRaw)
	doc := &SignatureDocument{
		Algorithm:    "ed25519",
		KeyID:        kid,
		SignatureB64: base64.StdEncoding.EncodeToString(sig),
		SignedAt:     signedAt.UTC().Format(time.RFC3339),
		Role:         strings.TrimSpace(role),
	}
	raw, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return nil, nil, err
	}
	raw = append(raw, '\n')
	return raw, doc, nil
}

// VerifyChecksumsSignature verifies `signature.ed25519` over raw `checksums.json` bytes.
func VerifyChecksumsSignature(checksumsRaw, sigRaw []byte, trusted []ed25519.PublicKey) (*SignatureDocument, error) {
	if len(sigRaw) == 0 {
		return nil, errors.New("signature.ed25519 is required")
	}
	var doc SignatureDocument
	if err := json.Unmarshal(sigRaw, &doc); err != nil {
		return nil, fmt.Errorf("parse signature.ed25519: %w", err)
	}
	if strings.ToLower(strings.TrimSpace(doc.Algorithm)) != "ed25519" {
		return nil, fmt.Errorf("unsupported signature algorithm %q", doc.Algorithm)
	}
	sigBytes, err := base64.StdEncoding.DecodeString(strings.TrimSpace(doc.SignatureB64))
	if err != nil || len(sigBytes) != ed25519.SignatureSize {
		return nil, errors.New("malformed ed25519 signature bytes")
	}
	if len(trusted) == 0 {
		return nil, errors.New("no trusted Ed25519 public keys configured")
	}
	keyMatched := false
	for _, pub := range trusted {
		if len(pub) != ed25519.PublicKeySize {
			continue
		}
		if doc.KeyID != "" && doc.KeyID != KeyIDFromPublicKey(pub) {
			continue
		}
		keyMatched = true
		if ed25519.Verify(pub, checksumsRaw, sigBytes) {
			return &doc, nil
		}
	}
	if keyMatched {
		return nil, fmt.Errorf("ed25519 signature verification failed for key_id %q", doc.KeyID)
	}
	return nil, fmt.Errorf("signing key_id %q is not in trusted key set", doc.KeyID)
}

type packFile struct {
	rel  string
	mode int64
	data []byte
	sum  string
}

// PackDir writes a deterministic PAX `.fdbpkg` (tar.gz) archive from srcDir.
// Identical inputs and options produce byte-identical archives and SHA-256 digests.
// For Tier 2 sidecar plugins, package.json (`{os, arch, entrypoint}`) is enforced or synthesized
// from PackOptions so packages never fail with ErrArchMismatch on install.
func PackDir(srcDir string, out io.Writer, opts PackOptions) (*PackResult, error) {
	if strings.TrimSpace(srcDir) == "" || out == nil {
		return nil, errors.New("extconformance: srcDir and out writer are required")
	}
	if opts.RequireSignature && len(opts.PrivateKey) != ed25519.PrivateKeySize {
		return nil, errors.New("extconformance: --require-signature set but no valid Ed25519 private key provided")
	}

	filesMap := make(map[string]packFile)
	err := filepath.WalkDir(srcDir, func(p string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if p == srcDir {
			return nil
		}
		if skippedPackEntries[d.Name()] {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if d.Type()&fs.ModeSymlink != 0 {
			return fmt.Errorf("extconformance: symlink not allowed in .fdbpkg: %s", d.Name())
		}
		if d.IsDir() {
			return nil
		}
		if !d.Type().IsRegular() {
			return fmt.Errorf("extconformance: non-regular file not allowed: %s", d.Name())
		}
		rel, err := filepath.Rel(srcDir, p)
		if err != nil {
			return err
		}
		relSlash := filepath.ToSlash(rel)
		if relSlash == ChecksumsFileName || relSlash == SignatureFileName {
			return nil
		}
		norm, err := ValidateArchivePath(relSlash)
		if err != nil {
			return err
		}
		data, err := os.ReadFile(p)
		if err != nil {
			return err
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
		filesMap[norm] = packFile{rel: norm, mode: mode, data: data, sum: hex.EncodeToString(sum[:])}
		return nil
	})
	if err != nil {
		return nil, err
	}

	// Ensure package.json is present when OS/Arch/Entrypoint provided or manifest is sidecar.
	var pkgMeta *PackageMetadata
	if existing, ok := filesMap[PackageMetaFileName]; ok {
		var pm PackageMetadata
		if err := json.Unmarshal(existing.data, &pm); err != nil {
			return nil, fmt.Errorf("extconformance: invalid package.json: %w", err)
		}
		pkgMeta = &pm
	}
	if opts.OS != "" || opts.Arch != "" || opts.Entrypoint != "" {
		if pkgMeta == nil {
			pkgMeta = &PackageMetadata{}
		}
		if opts.OS != "" {
			pkgMeta.OS = strings.ToLower(strings.TrimSpace(opts.OS))
		}
		if opts.Arch != "" {
			pkgMeta.Arch = strings.ToLower(strings.TrimSpace(opts.Arch))
		}
		if opts.Entrypoint != "" {
			normEP, err := ValidateArchivePath(opts.Entrypoint)
			if err != nil {
				return nil, fmt.Errorf("extconformance: invalid entrypoint %q: %w", opts.Entrypoint, err)
			}
			pkgMeta.Entrypoint = normEP
		}
	}
	if mf, ok := filesMap[ManifestFileName]; ok {
		var m extsdk.ManifestV2
		if err := json.Unmarshal(mf.data, &m); err == nil {
			if m.Runtime.Tier == extsdk.TierSidecar {
				if pkgMeta == nil {
					return nil, errors.New("extconformance: Tier 2 sidecar .fdbpkg requires package.json with {os, arch, entrypoint}")
				}
				if pkgMeta.Slug == "" {
					pkgMeta.Slug = m.Slug
				}
				if pkgMeta.Version == "" {
					pkgMeta.Version = m.Version
				}
				if pkgMeta.Tier == "" {
					pkgMeta.Tier = string(m.Runtime.Tier)
				}
				if pkgMeta.OS == "" || pkgMeta.Arch == "" || pkgMeta.Entrypoint == "" {
					return nil, errors.New("extconformance: Tier 2 package.json must declare non-empty os, arch, and entrypoint")
				}
				if _, exists := filesMap[pkgMeta.Entrypoint]; !exists {
					return nil, fmt.Errorf("extconformance: package.json entrypoint %q not found in source dir", pkgMeta.Entrypoint)
				}
			}
		}
	}
	if pkgMeta != nil {
		rawPM, err := json.MarshalIndent(pkgMeta, "", "  ")
		if err != nil {
			return nil, err
		}
		rawPM = append(rawPM, '\n')
		sum := sha256.Sum256(rawPM)
		filesMap[PackageMetaFileName] = packFile{rel: PackageMetaFileName, mode: 0o644, data: rawPM, sum: hex.EncodeToString(sum[:])}
	}

	return writeDeterministicArchive(filesMap, pkgMeta, out, opts)
}

// SignArchive reads an existing `.fdbpkg`, verifies its payload checksums, and writes a newly
// signed deterministic PAX `.fdbpkg` with Ed25519 `signature.ed25519`.
func SignArchive(in io.Reader, out io.Writer, priv ed25519.PrivateKey, keyID, role string, signedAt time.Time) (*PackResult, error) {
	if in == nil || out == nil {
		return nil, errors.New("extconformance: input and output required")
	}
	if len(priv) != ed25519.PrivateKeySize {
		return nil, errors.New("extconformance: valid Ed25519 private key required")
	}
	rawFiles, modes, _, _, _, err := readArchiveEntries(in, DefaultMaxCompressedBytes, DefaultMaxDecompressedBytes, DefaultMaxSingleFileBytes, DefaultMaxArchiveFiles)
	if err != nil {
		return nil, err
	}
	filesMap := make(map[string]packFile, len(rawFiles))
	for p, data := range rawFiles {
		sum := sha256.Sum256(data)
		mode := modes[p]
		if mode == 0 {
			mode = 0o644
		}
		filesMap[p] = packFile{rel: p, mode: mode, data: data, sum: hex.EncodeToString(sum[:])}
	}
	var pkgMeta *PackageMetadata
	if pmData, ok := rawFiles[PackageMetaFileName]; ok {
		var pm PackageMetadata
		if json.Unmarshal(pmData, &pm) == nil {
			pkgMeta = &pm
		}
	}
	return writeDeterministicArchive(filesMap, pkgMeta, out, PackOptions{
		PrivateKey: priv,
		KeyID:      keyID,
		Role:       role,
		SignedAt:   signedAt,
	})
}

func writeDeterministicArchive(filesMap map[string]packFile, pkgMeta *PackageMetadata, out io.Writer, opts PackOptions) (*PackResult, error) {
	paths := make([]string, 0, len(filesMap))
	checksums := make(map[string]string, len(filesMap))
	var totalBytes int64
	for p, pf := range filesMap {
		paths = append(paths, p)
		checksums[p] = pf.sum
		totalBytes += int64(len(pf.data))
	}
	sort.Strings(paths)

	checksumsRaw, err := json.MarshalIndent(checksums, "", "  ")
	if err != nil {
		return nil, err
	}
	checksumsRaw = append(checksumsRaw, '\n')

	var sigRaw []byte
	var sigDoc *SignatureDocument
	if len(opts.PrivateKey) == ed25519.PrivateKeySize {
		sigRaw, sigDoc, err = SignChecksums(checksumsRaw, opts.PrivateKey, opts.KeyID, opts.Role, opts.SignedAt)
		if err != nil {
			return nil, err
		}
	}

	hasher := sha256.New()
	mw := io.MultiWriter(out, hasher)
	gz, err := gzip.NewWriterLevel(mw, gzip.BestCompression)
	if err != nil {
		return nil, err
	}
	gz.ModTime = time.Unix(0, 0).UTC()
	gz.Name = ""
	gz.Comment = ""
	tw := tar.NewWriter(gz)

	writeTarEntry := func(name string, mode int64, data []byte) error {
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
			return err
		}
		_, err := tw.Write(data)
		return err
	}

	for _, p := range paths {
		pf := filesMap[p]
		if err := writeTarEntry(pf.rel, pf.mode, pf.data); err != nil {
			return nil, err
		}
	}
	if err := writeTarEntry(ChecksumsFileName, 0o644, checksumsRaw); err != nil {
		return nil, err
	}
	if len(sigRaw) > 0 {
		if err := writeTarEntry(SignatureFileName, 0o644, sigRaw); err != nil {
			return nil, err
		}
	}
	if err := tw.Close(); err != nil {
		return nil, err
	}
	if err := gz.Close(); err != nil {
		return nil, err
	}

	res := &PackResult{
		SHA256:     hex.EncodeToString(hasher.Sum(nil)),
		FileCount:  len(paths),
		TotalBytes: totalBytes,
		Signed:     sigDoc != nil,
		Package:    pkgMeta,
		Checksums:  checksums,
	}
	if sigDoc != nil {
		res.KeyID = sigDoc.KeyID
	}
	return res, nil
}

// VerifyPackageFile opens and verifies a `.fdbpkg` archive on disk.
func VerifyPackageFile(filePath string, opts VerifyPackageOptions) (*VerifiedPackageReport, error) {
	f, err := os.Open(filePath)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return VerifyPackage(f, filePath, opts)
}

// VerifyPackage performs strict Verify-Before-Parse verification of a `.fdbpkg` archive stream.
func VerifyPackage(r io.Reader, target string, opts VerifyPackageOptions) (*VerifiedPackageReport, error) {
	started := time.Now()
	rep := NewReport("package", target)
	out := &VerifiedPackageReport{Report: rep}

	maxComp := opts.MaxCompressed
	if maxComp <= 0 {
		maxComp = DefaultMaxCompressedBytes
	}
	maxDecomp := opts.MaxDecompressed
	if maxDecomp <= 0 {
		maxDecomp = DefaultMaxDecompressedBytes
	}
	maxSingle := opts.MaxSingleFile
	if maxSingle <= 0 {
		maxSingle = DefaultMaxSingleFileBytes
	}
	maxFiles := opts.MaxFiles
	if maxFiles <= 0 {
		maxFiles = DefaultMaxArchiveFiles
	}
	now := opts.Now
	if now.IsZero() {
		now = time.Now().UTC()
	}

	files, _, checksumsRaw, sigRaw, archiveSHA, err := readArchiveEntries(r, maxComp, maxDecomp, maxSingle, maxFiles)
	out.ArchiveSHA256 = archiveSHA
	out.FileCount = len(files)
	if err != nil {
		rep.AddCheck(CheckResult{
			ID: "pkg.archive_safety", Category: "security", Name: "Archive Format & Traversal Safety",
			Status: StatusFail, Required: true, Detail: err.Error(),
		})
		rep.Finalize(started)
		return out, err
	}
	rep.AddCheck(CheckResult{
		ID: "pkg.archive_safety", Category: "security", Name: "Archive Format & Traversal Safety",
		Status: StatusPass, Required: true, Detail: fmt.Sprintf("verified %d files, sha256=%s", len(files), archiveSHA[:16]),
	})

	// Build effective trusted public keys (explicit + TUF-Lite root.json).
	trustedKeys := append([]ed25519.PublicKey(nil), opts.TrustedPublicKeys...)
	if opts.TUFRoot != nil {
		if err := opts.TUFRoot.VerifyRoot(opts.ColdRootKeys, now); err != nil {
			rep.AddCheck(CheckResult{
				ID: "pkg.tuf_root", Category: "security", Name: "TUF-Lite Trust Root Verification",
				Status: StatusFail, Required: true, Detail: err.Error(),
			})
			rep.Finalize(started)
			return out, err
		}
		tufKeys, err := opts.TUFRoot.ActivePublicKeys(opts.Revocations, now)
		if err != nil {
			rep.AddCheck(CheckResult{
				ID: "pkg.tuf_root", Category: "security", Name: "TUF-Lite Trust Root Verification",
				Status: StatusFail, Required: true, Detail: err.Error(),
			})
			rep.Finalize(started)
			return out, err
		}
		trustedKeys = append(trustedKeys, tufKeys...)
	}

	// Verify-Before-Parse: checksums.json presence + Ed25519 signature check BEFORE parsing manifests!
	if len(checksumsRaw) == 0 {
		err := errors.New("missing required checksums.json")
		rep.AddCheck(CheckResult{
			ID: "pkg.checksums", Category: "security", Name: "Flat checksums.json Integrity",
			Status: StatusFail, Required: true, Detail: err.Error(),
		})
		rep.Finalize(started)
		return out, err
	}
	if opts.RequireSignature || len(trustedKeys) > 0 {
		sigDoc, sigErr := VerifyChecksumsSignature(checksumsRaw, sigRaw, trustedKeys)
		if sigErr != nil {
			rep.AddCheck(CheckResult{
				ID: "pkg.signature", Category: "security", Name: "Ed25519 Verify-Before-Parse Signature",
				Status: StatusFail, Required: true, Detail: sigErr.Error(),
			})
			rep.Finalize(started)
			return out, sigErr
		}
		out.Signature = sigDoc
		out.SignatureVerified = true
		rep.AddCheck(CheckResult{
			ID: "pkg.signature", Category: "security", Name: "Ed25519 Verify-Before-Parse Signature",
			Status: StatusPass, Required: true, Detail: fmt.Sprintf("verified Ed25519 signature (key_id=%s)", sigDoc.KeyID),
		})
	} else if len(sigRaw) > 0 {
		var sigDoc SignatureDocument
		if json.Unmarshal(sigRaw, &sigDoc) == nil {
			out.Signature = &sigDoc
		}
	}

	// Verify flat checksums.json covers exact set of archive payload files.
	var checksums map[string]string
	if err := json.Unmarshal(checksumsRaw, &checksums); err != nil {
		rep.AddCheck(CheckResult{
			ID: "pkg.checksums", Category: "security", Name: "Flat checksums.json Integrity",
			Status: StatusFail, Required: true, Detail: fmt.Sprintf("invalid flat checksums.json: %v", err),
		})
		rep.Finalize(started)
		return out, err
	}
	if len(checksums) != len(files) {
		err := fmt.Errorf("checksums.json has %d entries but archive has %d payload files", len(checksums), len(files))
		rep.AddCheck(CheckResult{
			ID: "pkg.checksums", Category: "security", Name: "Flat checksums.json Integrity",
			Status: StatusFail, Required: true, Detail: err.Error(),
		})
		rep.Finalize(started)
		return out, err
	}
	for p, data := range files {
		want, ok := checksums[p]
		if !ok {
			err := fmt.Errorf("archive file %q missing from checksums.json", p)
			rep.AddCheck(CheckResult{
				ID: "pkg.checksums", Category: "security", Name: "Flat checksums.json Integrity",
				Status: StatusFail, Required: true, Detail: err.Error(),
			})
			rep.Finalize(started)
			return out, err
		}
		sum := sha256.Sum256(data)
		got := hex.EncodeToString(sum[:])
		if !strings.EqualFold(got, strings.TrimSpace(want)) {
			err := fmt.Errorf("checksum mismatch for %q: expected %s got %s", p, want, got)
			rep.AddCheck(CheckResult{
				ID: "pkg.checksums", Category: "security", Name: "Flat checksums.json Integrity",
				Status: StatusFail, Required: true, Detail: err.Error(),
			})
			rep.Finalize(started)
			return out, err
		}
	}
	out.Checksums = checksums
	rep.AddCheck(CheckResult{
		ID: "pkg.checksums", Category: "security", Name: "Flat checksums.json Integrity",
		Status: StatusPass, Required: true, Detail: fmt.Sprintf("all %d file SHA-256 checksums verified", len(files)),
	})

	// Manifest validation.
	manifestRaw, hasManifest := files[ManifestFileName]
	if !hasManifest {
		err := errors.New("archive missing fdbase-extension.json")
		rep.AddCheck(CheckResult{
			ID: "pkg.manifest", Category: "manifest", Name: "Extension Manifest Conformance",
			Status: StatusFail, Required: true, Detail: err.Error(),
		})
		rep.Finalize(started)
		return out, err
	}
	mRep := ValidateManifestBytes(target+":fdbase-extension.json", manifestRaw)
	for _, ch := range mRep.Checks {
		rep.AddCheck(ch)
	}
	var m extsdk.ManifestV2
	if json.Unmarshal(manifestRaw, &m) == nil {
		out.Manifest = &m
	}

	// Revocation check (key_id, slug@version, archive sha256).
	if opts.Revocations != nil {
		kid := ""
		if out.Signature != nil {
			kid = out.Signature.KeyID
		}
		slug, ver := "", ""
		if out.Manifest != nil {
			slug, ver = out.Manifest.Slug, out.Manifest.Version
		}
		if reason, revoked := opts.Revocations.IsRevoked(kid, slug, ver, archiveSHA); revoked {
			rep.AddCheck(CheckResult{
				ID: "pkg.revocations", Category: "security", Name: "TUF-Lite Revocation Check",
				Status: StatusFail, Required: true, Detail: reason,
			})
		} else {
			rep.AddCheck(CheckResult{
				ID: "pkg.revocations", Category: "security", Name: "TUF-Lite Revocation Check",
				Status: StatusPass, Required: true, Detail: "not revoked",
			})
		}
	}

	// icon.svg XSS/16KiB check if present.
	if iconData, ok := files["icon.svg"]; ok {
		if err := ValidateIconSVG(iconData); err != nil {
			rep.AddCheck(CheckResult{
				ID: "pkg.icon_svg", Category: "security", Name: "Static icon.svg Safety",
				Status: StatusFail, Required: true, Detail: err.Error(),
			})
		} else {
			rep.AddCheck(CheckResult{
				ID: "pkg.icon_svg", Category: "security", Name: "Static icon.svg Safety",
				Status: StatusPass, Required: true, Detail: fmt.Sprintf("icon.svg clean (%d bytes)", len(iconData)),
			})
		}
	}

	// package.json {os, arch, entrypoint} + single-arch binary inspection for Tier 2 sidecar archives.
	if pmData, ok := files[PackageMetaFileName]; ok {
		var pm PackageMetadata
		if err := json.Unmarshal(pmData, &pm); err != nil {
			rep.AddCheck(CheckResult{
				ID: "pkg.package_json", Category: "package", Name: "package.json {os,arch,entrypoint}",
				Status: StatusFail, Required: true, Detail: fmt.Sprintf("invalid package.json: %v", err),
			})
		} else {
			out.Package = &pm
		}
	}
	if out.Manifest != nil && out.Manifest.Runtime.Tier == extsdk.TierSidecar {
		if err := validateSidecarPackageMeta(out.Package, files, opts.TargetOS, opts.TargetArch); err != nil {
			rep.AddCheck(CheckResult{
				ID: "pkg.package_json", Category: "package", Name: "package.json {os,arch,entrypoint}",
				Status: StatusFail, Required: true, Detail: err.Error(),
			})
		} else {
			rep.AddCheck(CheckResult{
				ID: "pkg.package_json", Category: "package", Name: "package.json {os,arch,entrypoint}",
				Status: StatusPass, Required: true,
				Detail: fmt.Sprintf("os=%s arch=%s entrypoint=%s verified", out.Package.OS, out.Package.Arch, out.Package.Entrypoint),
			})
		}
	}

	rep.Finalize(started)
	if !rep.Passed {
		return out, errors.New("extconformance: package verification failed")
	}
	return out, nil
}

func validateSidecarPackageMeta(pm *PackageMetadata, files map[string][]byte, targetOS, targetArch string) error {
	if pm == nil {
		return errors.New("Tier 2 sidecar .fdbpkg requires package.json with {os, arch, entrypoint}")
	}
	pmOS := strings.ToLower(strings.TrimSpace(pm.OS))
	pmArch := strings.ToLower(strings.TrimSpace(pm.Arch))
	ep := strings.TrimSpace(pm.Entrypoint)
	if pmOS == "" || pmArch == "" || ep == "" {
		return errors.New("package.json must specify non-empty os, arch, and entrypoint")
	}
	normEP, err := ValidateArchivePath(ep)
	if err != nil {
		return fmt.Errorf("invalid package.json entrypoint %q: %w", ep, err)
	}
	entryData, ok := files[normEP]
	if !ok {
		return fmt.Errorf("package.json entrypoint %q not found in archive", normEP)
	}
	if len(entryData) < 4 {
		return fmt.Errorf("entrypoint %q is too small (%d bytes)", normEP, len(entryData))
	}

	// Reject multi-binary bin/ layouts.
	binCount := 0
	for p := range files {
		if strings.HasPrefix(p, "bin/") || strings.HasPrefix(p, "sidecar/bin/") {
			binCount++
		}
	}
	if binCount > 1 {
		return fmt.Errorf("multi-binary package forbidden (%d binaries under bin/); Tier 2 .fdbpkg must be single-arch", binCount)
	}

	binOS, binArch, isScript, err := inspectExecutableHeader(entryData)
	if err != nil {
		return err
	}
	if !isScript {
		if binOS != pmOS || binArch != pmArch {
			return fmt.Errorf("package.json (%s/%s) conflicts with binary header (%s/%s)", pmOS, pmArch, binOS, binArch)
		}
	}
	if targetOS != "" && pmOS != strings.ToLower(targetOS) {
		return fmt.Errorf("package os=%s does not match target os=%s", pmOS, targetOS)
	}
	if targetArch != "" && pmArch != strings.ToLower(targetArch) {
		return fmt.Errorf("package arch=%s does not match target arch=%s", pmArch, targetArch)
	}
	return nil
}

func inspectExecutableHeader(data []byte) (goos, goarch string, isScript bool, err error) {
	magicBE := binary.BigEndian.Uint32(data[:4])
	magicLE := binary.LittleEndian.Uint32(data[:4])
	if magicBE == macho.MagicFat || magicLE == macho.MagicFat || magicBE == 0xcafebabf || magicLE == 0xcafebabf {
		return "", "", false, errors.New("Mach-O universal/fat binary is forbidden")
	}
	if bytes.HasPrefix(data, []byte{0x7f, 'E', 'L', 'F'}) {
		ef, eErr := elf.NewFile(bytes.NewReader(data))
		if eErr != nil {
			return "", "", false, fmt.Errorf("parse ELF header: %w", eErr)
		}
		defer ef.Close()
		switch ef.Machine {
		case elf.EM_X86_64:
			return "linux", "amd64", false, nil
		case elf.EM_AARCH64:
			return "linux", "arm64", false, nil
		default:
			return "", "", false, fmt.Errorf("unsupported ELF arch %s", ef.Machine.String())
		}
	}
	if mf, mErr := macho.NewFile(bytes.NewReader(data)); mErr == nil {
		defer mf.Close()
		switch mf.Cpu {
		case macho.CpuAmd64:
			return "darwin", "amd64", false, nil
		case macho.CpuArm64:
			return "darwin", "arm64", false, nil
		default:
			return "", "", false, fmt.Errorf("unsupported Mach-O arch %s", mf.Cpu.String())
		}
	}
	if bytes.HasPrefix(data, []byte{'M', 'Z'}) {
		pf, pErr := pe.NewFile(bytes.NewReader(data))
		if pErr != nil {
			return "", "", false, fmt.Errorf("parse PE header: %w", pErr)
		}
		defer pf.Close()
		switch pf.FileHeader.Machine {
		case pe.IMAGE_FILE_MACHINE_AMD64:
			return "windows", "amd64", false, nil
		case pe.IMAGE_FILE_MACHINE_ARM64:
			return "windows", "arm64", false, nil
		default:
			return "", "", false, fmt.Errorf("unsupported PE arch 0x%x", pf.FileHeader.Machine)
		}
	}
	if bytes.HasPrefix(data, []byte("#!")) {
		return "", "", true, nil
	}
	return "", "", false, errors.New("unrecognized executable binary format (expected ELF, thin Mach-O, PE, or #! script)")
}

func readArchiveEntries(r io.Reader, maxComp, maxDecomp, maxSingle int64, maxFiles int) (
	files map[string][]byte,
	modes map[string]int64,
	checksumsRaw []byte,
	sigRaw []byte,
	archiveSHA string,
	err error,
) {
	compLimiter := &io.LimitedReader{R: r, N: maxComp + 1}
	h := sha256.New()
	br := bufio.NewReaderSize(io.TeeReader(compLimiter, h), 64*1024)
	gz, err := gzip.NewReader(br)
	if err != nil {
		return nil, nil, nil, nil, "", fmt.Errorf("open gzip stream: %w", err)
	}
	defer gz.Close()
	gz.Multistream(false)

	decompLimiter := &io.LimitedReader{R: gz, N: maxDecomp + int64(maxFiles+16)*1024 + 1}
	tr := tar.NewReader(decompLimiter)

	files = make(map[string][]byte)
	modes = make(map[string]int64)
	var totalBytes int64
	fileCount := 0

	for {
		hdr, tErr := tr.Next()
		if compLimiter.N <= 0 {
			return nil, nil, nil, nil, "", fmt.Errorf("compressed archive exceeds %d bytes", maxComp)
		}
		if decompLimiter.N <= 0 {
			return nil, nil, nil, nil, "", fmt.Errorf("decompressed archive exceeds %d bytes", maxDecomp)
		}
		if errors.Is(tErr, io.EOF) {
			break
		}
		if tErr != nil {
			return nil, nil, nil, nil, "", fmt.Errorf("read tar header: %w", tErr)
		}
		switch hdr.Typeflag {
		case tar.TypeSymlink, tar.TypeLink:
			return nil, nil, nil, nil, "", fmt.Errorf("symlink/hardlink entry %q forbidden", hdr.Name)
		case tar.TypeChar, tar.TypeBlock, tar.TypeFifo:
			return nil, nil, nil, nil, "", fmt.Errorf("device/FIFO entry %q forbidden", hdr.Name)
		case tar.TypeDir:
			if hdr.Name != "." && hdr.Name != "./" {
				if _, pErr := ValidateArchivePath(hdr.Name); pErr != nil {
					return nil, nil, nil, nil, "", pErr
				}
			}
			continue
		case tar.TypeXHeader, tar.TypeXGlobalHeader, tar.TypeGNULongName, tar.TypeGNULongLink:
			continue
		case tar.TypeReg, tar.TypeRegA:
		default:
			return nil, nil, nil, nil, "", fmt.Errorf("unsupported tar entry type %q", hdr.Typeflag)
		}

		norm, pErr := ValidateArchivePath(hdr.Name)
		if pErr != nil {
			return nil, nil, nil, nil, "", pErr
		}
		if hdr.Size < 0 || hdr.Size > maxSingle {
			return nil, nil, nil, nil, "", fmt.Errorf("file %q exceeds single-file cap", norm)
		}
		fileCount++
		if fileCount > maxFiles+2 {
			return nil, nil, nil, nil, "", fmt.Errorf("archive exceeds max %d files", maxFiles)
		}

		var buf bytes.Buffer
		n, cpErr := io.Copy(&buf, io.LimitReader(tr, maxSingle+1))
		if cpErr != nil {
			return nil, nil, nil, nil, "", fmt.Errorf("read entry %q: %w", norm, cpErr)
		}
		if n > maxSingle {
			return nil, nil, nil, nil, "", fmt.Errorf("file %q exceeds single-file cap", norm)
		}
		totalBytes += n
		if totalBytes > maxDecomp {
			return nil, nil, nil, nil, "", fmt.Errorf("decompressed total exceeds %d bytes", maxDecomp)
		}

		switch norm {
		case ChecksumsFileName:
			if checksumsRaw != nil {
				return nil, nil, nil, nil, "", errors.New("duplicate checksums.json")
			}
			checksumsRaw = buf.Bytes()
		case SignatureFileName:
			if sigRaw != nil {
				return nil, nil, nil, nil, "", errors.New("duplicate signature.ed25519")
			}
			sigRaw = buf.Bytes()
		default:
			if _, exists := files[norm]; exists {
				return nil, nil, nil, nil, "", fmt.Errorf("duplicate archive entry %q", norm)
			}
			files[norm] = buf.Bytes()
			modes[norm] = hdr.Mode
		}
	}

	// Drain tar EOF zero padding and verify gzip CRC/ISIZE trailer + zero trailing bytes.
	var pad [4096]byte
	for {
		n, gErr := gz.Read(pad[:])
		for _, b := range pad[:n] {
			if b != 0 {
				return nil, nil, nil, nil, "", errors.New("unexpected non-zero trailing data after tar EOF")
			}
		}
		if errors.Is(gErr, io.EOF) {
			break
		}
		if gErr != nil {
			return nil, nil, nil, nil, "", fmt.Errorf("verify gzip trailer: %w", gErr)
		}
	}
	if err := gz.Close(); err != nil {
		return nil, nil, nil, nil, "", fmt.Errorf("close gzip: %w", err)
	}
	var trailing [1]byte
	if n, tErr := br.Read(trailing[:]); n > 0 || (tErr != nil && !errors.Is(tErr, io.EOF)) {
		return nil, nil, nil, nil, "", errors.New("unexpected trailing garbage after gzip stream")
	}

	return files, modes, checksumsRaw, sigRaw, hex.EncodeToString(h.Sum(nil)), nil
}
