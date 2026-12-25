package main

import (
	"archive/tar"
	"compress/gzip"
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

const (
	fitoutArchiveExtension = ".fdbpkg"
	fitoutChecksumsFile    = "checksums.json"
	fitoutSignatureFile    = "signature.ed25519"
	fitoutSpecFile         = "fitout.json"

	maxFitoutArchiveTotalBytes int64 = 128 << 20 // 128 MiB uncompressed cap
	maxFitoutArchiveFileBytes  int64 = 32 << 20  // 32 MiB single-file cap
	maxFitoutArchiveFiles            = 2048
)

var (
	errArchiveSafety    = errors.New("archive safety violation")
	errArchiveChecksum  = errors.New("checksum verification failed")
	errArchiveSignature = errors.New("signature verification failed")
	fitoutSlugPattern    = regexp.MustCompile(`^[a-z][a-z0-9-]{1,46}$`)
	fitoutSemverPattern  = regexp.MustCompile(`^v?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$`)
)

// fitoutSuiteOptions configures optional signature verification and live control plane
// dry-run plan verification when certifying Fit-Out bundles or .fdbpkg archives.
type fitoutSuiteOptions struct {
	Context          context.Context
	PubKey           string
	RequireSignature bool
	CoreVersion      string
	LiveVerify       bool
	BaseURL          string
	Token            string
	Cookie           string
	SpaceID          string
	Timeout          time.Duration
	HTTPClient       *http.Client
}

type fitoutSignatureDoc struct {
	Algorithm    string `json:"algorithm"`
	KeyID        string `json:"key_id"`
	SignatureB64 string `json:"signature_b64"`
	SignedAt     string `json:"signed_at"`
}

type fitoutLocalizedName struct {
	EN   string `json:"en"`
	ZhCN string `json:"zh-CN"`
}

type fitoutSpecDoc struct {
	SchemaVersion    string              `json:"schema_version"`
	Slug             string              `json:"slug"`
	Version          string              `json:"version"`
	Name             fitoutLocalizedName `json:"name"`
	StorageIsolation string              `json:"storage_isolation"`
	SchemaName       string              `json:"schema_name"`
	DefaultsFile     string              `json:"defaults_file"`
}

type extractedFitoutArchive struct {
	SHA256            string
	FileCount         int
	TotalBytes        int64
	Files             map[string][]byte
	Checksums         map[string]string
	Signature         *fitoutSignatureDoc
	SignatureVerified bool
}

func isFitoutArchiveTarget(targetPath string) bool {
	clean := strings.TrimSpace(targetPath)
	if clean == "" {
		return false
	}
	if strings.HasSuffix(strings.ToLower(clean), fitoutArchiveExtension) {
		return true
	}
	info, err := os.Stat(clean)
	if err != nil || info.IsDir() {
		return false
	}
	if strings.HasSuffix(strings.ToLower(clean), ".json") {
		return false
	}
	f, err := os.Open(clean)
	if err != nil {
		return false
	}
	defer f.Close()
	var magic [2]byte
	n, _ := f.Read(magic[:])
	return n == 2 && magic[0] == 0x1f && magic[1] == 0x8b
}

func loadFitoutPublicKey(raw string) (ed25519.PublicKey, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, fmt.Errorf("empty --pubkey value")
	}
	content := trimmed
	if info, err := os.Stat(trimmed); err == nil && !info.IsDir() {
		b, readErr := os.ReadFile(trimmed)
		if readErr != nil {
			return nil, fmt.Errorf("read public key file %q: %w", trimmed, readErr)
		}
		content = strings.TrimSpace(string(b))
	}
	decoded, err := base64.StdEncoding.DecodeString(content)
	if err != nil {
		return nil, fmt.Errorf("decode public key base64: %w", err)
	}
	if len(decoded) != ed25519.PublicKeySize {
		return nil, fmt.Errorf("ed25519 public key must be %d bytes, got %d", ed25519.PublicKeySize, len(decoded))
	}
	return ed25519.PublicKey(decoded), nil
}

func isASCIIAlpha(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z')
}

func sanitizeArchiveRelPath(raw string) (string, error) {
	if raw == "" || strings.ContainsRune(raw, '\x00') || strings.ContainsRune(raw, '\\') {
		return "", fmt.Errorf("%w: unsafe entry path %q", errArchiveSafety, raw)
	}
	trimmed := strings.TrimPrefix(raw, "./")
	if trimmed == "" || trimmed == "." {
		return "", nil
	}
	if strings.HasPrefix(trimmed, "/") || (len(trimmed) >= 2 && isASCIIAlpha(trimmed[0]) && trimmed[1] == ':') {
		return "", fmt.Errorf("%w: absolute or drive-prefixed path %q forbidden", errArchiveSafety, raw)
	}
	for _, seg := range strings.Split(trimmed, "/") {
		if seg == "" || seg == "." || seg == ".." {
			return "", fmt.Errorf("%w: invalid path segment in %q", errArchiveSafety, raw)
		}
	}
	cleaned := path.Clean(trimmed)
	if cleaned == "." || cleaned == ".." || strings.HasPrefix(cleaned, "../") || strings.HasPrefix(cleaned, "/") {
		return "", fmt.Errorf("%w: path traversal %q forbidden", errArchiveSafety, raw)
	}
	return cleaned, nil
}

func extractAndVerifyFitoutArchive(r io.Reader, destDir string, trustedKeys []ed25519.PublicKey, requireSig bool) (*extractedFitoutArchive, error) {
	rawHasher := sha256.New()
	gz, err := gzip.NewReader(io.TeeReader(r, rawHasher))
	if err != nil {
		return nil, fmt.Errorf("%w: invalid gzip archive: %v", errArchiveSafety, err)
	}
	defer gz.Close()

	limitedStream := &io.LimitedReader{R: gz, N: maxFitoutArchiveTotalBytes + 1}
	tr := tar.NewReader(limitedStream)

	files := make(map[string][]byte)
	var checksumsRaw, sigRaw []byte
	var checksumsSeen, sigSeen bool
	var totalBytes int64
	var fileCount int

	for {
		hdr, err := tr.Next()
		if limitedStream.N <= 0 {
			return nil, fmt.Errorf("%w: uncompressed archive exceeds %d bytes limit", errArchiveSafety, maxFitoutArchiveTotalBytes)
		}
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, fmt.Errorf("%w: read tar entry: %v", errArchiveSafety, err)
		}
		switch hdr.Typeflag {
		case tar.TypeDir:
			if hdr.Name != "." && hdr.Name != "./" {
				if _, pathErr := sanitizeArchiveRelPath(strings.TrimSuffix(hdr.Name, "/")); pathErr != nil {
					return nil, pathErr
				}
			}
			continue
		case tar.TypeReg, tar.TypeRegA:
		default:
			return nil, fmt.Errorf("%w: unsupported tar entry type %q for %q", errArchiveSafety, hdr.Typeflag, hdr.Name)
		}

		rel, err := sanitizeArchiveRelPath(hdr.Name)
		if err != nil || rel == "" {
			if err != nil {
				return nil, err
			}
			return nil, fmt.Errorf("%w: empty entry path", errArchiveSafety)
		}
		fileCount++
		if fileCount > maxFitoutArchiveFiles {
			return nil, fmt.Errorf("%w: archive exceeds %d files limit", errArchiveSafety, maxFitoutArchiveFiles)
		}
		if hdr.Size < 0 || hdr.Size > maxFitoutArchiveFileBytes {
			return nil, fmt.Errorf("%w: entry %q exceeds single-file size limit (%d bytes)", errArchiveSafety, rel, maxFitoutArchiveFileBytes)
		}
		data, err := io.ReadAll(io.LimitReader(tr, maxFitoutArchiveFileBytes+1))
		if err != nil {
			return nil, fmt.Errorf("%w: read entry %q: %v", errArchiveSafety, rel, err)
		}
		if int64(len(data)) > maxFitoutArchiveFileBytes {
			return nil, fmt.Errorf("%w: entry %q exceeds single-file size limit", errArchiveSafety, rel)
		}
		totalBytes += int64(len(data))
		if totalBytes > maxFitoutArchiveTotalBytes {
			return nil, fmt.Errorf("%w: archive payload exceeds %d bytes limit", errArchiveSafety, maxFitoutArchiveTotalBytes)
		}

		switch rel {
		case fitoutChecksumsFile:
			if checksumsSeen {
				return nil, fmt.Errorf("%w: duplicate %s entry", errArchiveSafety, fitoutChecksumsFile)
			}
			checksumsSeen = true
			checksumsRaw = data
		case fitoutSignatureFile:
			if sigSeen {
				return nil, fmt.Errorf("%w: duplicate %s entry", errArchiveSafety, fitoutSignatureFile)
			}
			sigSeen = true
			sigRaw = data
		default:
			if _, dup := files[rel]; dup {
				return nil, fmt.Errorf("%w: duplicate archive entry %q", errArchiveSafety, rel)
			}
			files[rel] = data
		}
	}

	if _, err := io.Copy(io.Discard, io.LimitReader(io.TeeReader(r, rawHasher), 1024)); err != nil {
		return nil, fmt.Errorf("%w: finalize archive hash: %v", errArchiveSafety, err)
	}
	archiveSHA := hex.EncodeToString(rawHasher.Sum(nil))

	if !checksumsSeen || len(checksumsRaw) == 0 {
		return nil, fmt.Errorf("%w: missing required %s", errArchiveChecksum, fitoutChecksumsFile)
	}
	var checksums map[string]string
	if err := json.Unmarshal(checksumsRaw, &checksums); err != nil {
		return nil, fmt.Errorf("%w: invalid %s JSON: %v", errArchiveChecksum, fitoutChecksumsFile, err)
	}
	for rel, data := range files {
		wantHex, ok := checksums[rel]
		if !ok {
			return nil, fmt.Errorf("%w: unlisted payload file %q not in %s", errArchiveChecksum, rel, fitoutChecksumsFile)
		}
		sum := sha256.Sum256(data)
		gotHex := hex.EncodeToString(sum[:])
		if !strings.EqualFold(strings.TrimSpace(wantHex), gotHex) {
			return nil, fmt.Errorf("%w: sha256 mismatch for %q (expected %s, got %s)", errArchiveChecksum, rel, wantHex, gotHex)
		}
	}
	for rel := range checksums {
		if _, ok := files[rel]; !ok {
			return nil, fmt.Errorf("%w: %s references missing file %q", errArchiveChecksum, fitoutChecksumsFile, rel)
		}
	}

	var sigDoc *fitoutSignatureDoc
	sigVerified := false
	if sigSeen {
		if len(sigRaw) == 0 {
			return nil, fmt.Errorf("%w: empty %s", errArchiveSignature, fitoutSignatureFile)
		}
		var parsed fitoutSignatureDoc
		if err := json.Unmarshal(sigRaw, &parsed); err != nil {
			return nil, fmt.Errorf("%w: invalid %s JSON: %v", errArchiveSignature, fitoutSignatureFile, err)
		}
		if strings.ToLower(strings.TrimSpace(parsed.Algorithm)) != "ed25519" {
			return nil, fmt.Errorf("%w: unsupported signature algorithm %q", errArchiveSignature, parsed.Algorithm)
		}
		sigBytes, err := base64.StdEncoding.DecodeString(strings.TrimSpace(parsed.SignatureB64))
		if err != nil || len(sigBytes) != ed25519.SignatureSize {
			return nil, fmt.Errorf("%w: malformed ed25519 signature bytes", errArchiveSignature)
		}
		sigDoc = &parsed
		if len(trustedKeys) > 0 {
			for _, pub := range trustedKeys {
				if ed25519.Verify(pub, checksumsRaw, sigBytes) {
					sigVerified = true
					break
				}
			}
			if !sigVerified {
				return nil, fmt.Errorf("%w: ed25519 signature did not verify against any trusted public key", errArchiveSignature)
			}
		} else if requireSig {
			return nil, fmt.Errorf("%w: --require-signature specified without --pubkey", errArchiveSignature)
		}
	} else if requireSig || len(trustedKeys) > 0 {
		return nil, fmt.Errorf("%w: missing required %s", errArchiveSignature, fitoutSignatureFile)
	}

	if destDir != "" {
		absDest, err := filepath.Abs(destDir)
		if err != nil {
			return nil, fmt.Errorf("%w: resolve destination dir: %v", errArchiveSafety, err)
		}
		for rel, data := range files {
			target := filepath.Join(absDest, filepath.FromSlash(rel))
			if !strings.HasPrefix(target, absDest+string(filepath.Separator)) {
				return nil, fmt.Errorf("%w: target path %q escapes destination", errArchiveSafety, rel)
			}
			if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
				return nil, fmt.Errorf("%w: mkdir for %q: %v", errArchiveSafety, rel, err)
			}
			if err := os.WriteFile(target, data, 0o644); err != nil {
				return nil, fmt.Errorf("%w: write %q: %v", errArchiveSafety, rel, err)
			}
		}
	}

	return &extractedFitoutArchive{
		SHA256:            archiveSHA,
		FileCount:         len(files),
		TotalBytes:        totalBytes,
		Files:             files,
		Checksums:         checksums,
		Signature:         sigDoc,
		SignatureVerified: sigVerified,
	}, nil
}

func validateExtractedFitoutSpec(ext *extractedFitoutArchive) (*fitoutSpecDoc, error) {
	raw, ok := ext.Files[fitoutSpecFile]
	if !ok {
		return nil, fmt.Errorf("missing required %s at archive root", fitoutSpecFile)
	}
	var spec fitoutSpecDoc
	if err := json.Unmarshal(raw, &spec); err != nil {
		return nil, fmt.Errorf("parse %s: %w", fitoutSpecFile, err)
	}
	if strings.TrimSpace(spec.SchemaVersion) != "fdbase.fitout/v1" {
		return nil, fmt.Errorf("fitout.json schema_version must be %q, got %q", "fdbase.fitout/v1", spec.SchemaVersion)
	}
	slug := strings.TrimSpace(spec.Slug)
	if !fitoutSlugPattern.MatchString(slug) || strings.Contains(slug, "--") || strings.HasSuffix(slug, "-") {
		return nil, fmt.Errorf("fitout.json invalid slug %q", spec.Slug)
	}
	ver := strings.TrimSpace(spec.Version)
	if !fitoutSemverPattern.MatchString(ver) {
		return nil, fmt.Errorf("fitout.json invalid semver version %q", spec.Version)
	}
	if strings.TrimSpace(spec.Name.EN) == "" && strings.TrimSpace(spec.Name.ZhCN) == "" {
		return nil, fmt.Errorf("fitout.json name (en or zh-CN) is required")
	}
	iso := strings.TrimSpace(spec.StorageIsolation)
	if iso == "" {
		iso = "none"
		spec.StorageIsolation = iso
	}
	schemaName := strings.TrimSpace(spec.SchemaName)
	switch iso {
	case "none":
		if schemaName != "" {
			return nil, fmt.Errorf("fitout.json schema_name must be empty when storage_isolation=%q", iso)
		}
	case "app_schema":
		expectedSchema := "app_" + strings.ReplaceAll(slug, "-", "_")
		if schemaName != "" {
			if !isValidAppSchemaName(schemaName) || schemaName != expectedSchema {
				return nil, fmt.Errorf("fitout.json invalid schema_name %q (expected %q)", schemaName, expectedSchema)
			}
		}
	default:
		return nil, fmt.Errorf("fitout.json unsupported storage_isolation %q (allowed: none, app_schema)", iso)
	}
	if df := strings.TrimSpace(spec.DefaultsFile); df != "" {
		cleanDF, err := sanitizeArchiveRelPath(df)
		if err != nil {
			return nil, fmt.Errorf("fitout.json defaults_file %q: %w", df, err)
		}
		defRaw, exists := ext.Files[cleanDF]
		if !exists {
			return nil, fmt.Errorf("fitout.json defaults_file %q not found in archive", cleanDF)
		}
		var obj map[string]any
		if err := json.Unmarshal(defRaw, &obj); err != nil || obj == nil {
			return nil, fmt.Errorf("fitout.json defaults_file %q must be a JSON object", cleanDF)
		}
	}
	return &spec, nil
}

func runFitoutTargetSuite(targetPath string, opts fitoutSuiteOptions) *Report {
	ctx := opts.Context
	if ctx == nil {
		ctx = context.Background()
	}
	if isFitoutArchiveTarget(targetPath) {
		return runFitoutArchiveSuite(ctx, targetPath, opts)
	}
	return runFitoutBundleSuiteWithOpts(ctx, targetPath, opts)
}

func runFitoutArchiveSuite(ctx context.Context, archivePath string, opts fitoutSuiteOptions) *Report {
	started := time.Now()
	rep := newReport("fitout", "FDBase Fit-Out Bundle Conformance", archivePath)

	var trustedKeys []ed25519.PublicKey
	if pk := strings.TrimSpace(opts.PubKey); pk != "" {
		pub, err := loadFitoutPublicKey(pk)
		if err != nil {
			rep.addCheck(CheckResult{
				ID:         "fitout.archive_signature",
				Category:   "signature",
				Name:       ".fdbpkg Ed25519 Signature Verification",
				Status:     StatusFail,
				Required:   true,
				Detail:     fmt.Sprintf("invalid --pubkey: %v", err),
				DurationMS: time.Since(started).Milliseconds(),
			})
			rep.finalizeFitout(started)
			return rep
		}
		trustedKeys = append(trustedKeys, pub)
	}

	f, err := os.Open(archivePath)
	if err != nil {
		rep.addCheck(CheckResult{
			ID:         "fitout.archive_safety",
			Category:   "archive",
			Name:       ".fdbpkg Archive Safety & Extraction Hygiene",
			Status:     StatusFail,
			Required:   true,
			Detail:     fmt.Sprintf("open archive %q: %v", archivePath, err),
			DurationMS: time.Since(started).Milliseconds(),
		})
		rep.finalizeFitout(started)
		return rep
	}
	defer f.Close()

	tmpDir, err := os.MkdirTemp("", "fdbase-conformance-fitout-*")
	if err != nil {
		rep.addCheck(CheckResult{
			ID:         "fitout.archive_safety",
			Category:   "archive",
			Name:       ".fdbpkg Archive Safety & Extraction Hygiene",
			Status:     StatusFail,
			Required:   true,
			Detail:     fmt.Sprintf("create temp dir: %v", err),
			DurationMS: time.Since(started).Milliseconds(),
		})
		rep.finalizeFitout(started)
		return rep
	}
	defer os.RemoveAll(tmpDir)

	extractStart := time.Now()
	extracted, err := extractAndVerifyFitoutArchive(f, tmpDir, trustedKeys, opts.RequireSignature)
	extractMS := time.Since(extractStart).Milliseconds()

	if err != nil {
		switch {
		case errors.Is(err, errArchiveChecksum):
			rep.addCheck(CheckResult{
				ID:         "fitout.archive_safety",
				Category:   "archive",
				Name:       ".fdbpkg Archive Safety & Extraction Hygiene",
				Status:     StatusPass,
				Required:   true,
				Detail:     "archive structure and entry paths passed safety checks",
				DurationMS: extractMS,
			})
			rep.addCheck(CheckResult{
				ID:         "fitout.archive_checksums",
				Category:   "archive",
				Name:       ".fdbpkg SHA-256 Checksums Integrity",
				Status:     StatusFail,
				Required:   true,
				Detail:     err.Error(),
				DurationMS: extractMS,
			})
		case errors.Is(err, errArchiveSignature):
			rep.addCheck(CheckResult{
				ID:         "fitout.archive_safety",
				Category:   "archive",
				Name:       ".fdbpkg Archive Safety & Extraction Hygiene",
				Status:     StatusPass,
				Required:   true,
				Detail:     "archive structure and entry paths passed safety checks",
				DurationMS: extractMS,
			})
			rep.addCheck(CheckResult{
				ID:         "fitout.archive_checksums",
				Category:   "archive",
				Name:       ".fdbpkg SHA-256 Checksums Integrity",
				Status:     StatusPass,
				Required:   true,
				Detail:     "all payload files matched checksums.json",
				DurationMS: extractMS,
			})
			rep.addCheck(CheckResult{
				ID:         "fitout.archive_signature",
				Category:   "signature",
				Name:       ".fdbpkg Ed25519 Signature Verification",
				Status:     StatusFail,
				Required:   true,
				Detail:     err.Error(),
				DurationMS: extractMS,
			})
		default:
			rep.addCheck(CheckResult{
				ID:         "fitout.archive_safety",
				Category:   "archive",
				Name:       ".fdbpkg Archive Safety & Extraction Hygiene",
				Status:     StatusFail,
				Required:   true,
				Detail:     err.Error(),
				DurationMS: extractMS,
			})
		}
		rep.finalizeFitout(started)
		return rep
	}

	rep.Metadata["archive_sha256"] = extracted.SHA256
	rep.Metadata["archive_file_count"] = extracted.FileCount
	rep.Metadata["signature_verified"] = extracted.SignatureVerified
	if extracted.Signature != nil && extracted.Signature.KeyID != "" {
		rep.Metadata["signature_key_id"] = extracted.Signature.KeyID
	}

	rep.addCheck(CheckResult{
		ID:         "fitout.archive_safety",
		Category:   "archive",
		Name:       ".fdbpkg Archive Safety & Extraction Hygiene",
		Status:     StatusPass,
		Required:   true,
		Detail:     fmt.Sprintf("extracted %d regular file(s) (%d bytes, sha256=%s) safely", extracted.FileCount, extracted.TotalBytes, extracted.SHA256),
		DurationMS: extractMS,
	})
	rep.addCheck(CheckResult{
		ID:         "fitout.archive_checksums",
		Category:   "archive",
		Name:       ".fdbpkg SHA-256 Checksums Integrity",
		Status:     StatusPass,
		Required:   true,
		Detail:     fmt.Sprintf("%d file digest(s) verified against checksums.json with zero unlisted entries", len(extracted.Checksums)),
		DurationMS: extractMS,
	})

	sigDetail := "unsigned archive (signature not required)"
	if extracted.SignatureVerified {
		sigDetail = fmt.Sprintf("Ed25519 signature verified (key_id=%s)", extracted.Signature.KeyID)
	} else if extracted.Signature != nil {
		sigDetail = fmt.Sprintf("signature present (key_id=%s, pass --pubkey to verify cryptographically)", extracted.Signature.KeyID)
	}
	rep.addCheck(CheckResult{
		ID:         "fitout.archive_signature",
		Category:   "signature",
		Name:       ".fdbpkg Ed25519 Signature Verification",
		Status:     StatusPass,
		Required:   opts.RequireSignature || len(trustedKeys) > 0,
		Detail:     sigDetail,
		DurationMS: extractMS,
	})

	specStart := time.Now()
	spec, specErr := validateExtractedFitoutSpec(extracted)
	if specErr != nil {
		rep.addCheck(CheckResult{
			ID:         "fitout.spec_validate",
			Category:   "spec",
			Name:       "Declarative fitout.json Spec & Defaults Validation",
			Status:     StatusFail,
			Required:   true,
			Detail:     specErr.Error(),
			DurationMS: time.Since(specStart).Milliseconds(),
		})
	} else {
		rep.Metadata["fitout_slug"] = spec.Slug
		rep.Metadata["fitout_version"] = spec.Version
		rep.addCheck(CheckResult{
			ID:         "fitout.spec_validate",
			Category:   "spec",
			Name:       "Declarative fitout.json Spec & Defaults Validation",
			Status:     StatusPass,
			Required:   true,
			Detail:     fmt.Sprintf("fitout.json %s@%s (isolation=%s) valid", spec.Slug, spec.Version, spec.StorageIsolation),
			DurationMS: time.Since(specStart).Milliseconds(),
		})
	}

	bundleDir, manifestPath, resolveErr := resolveFitoutTarget(tmpDir)
	if resolveErr != nil {
		rep.addCheck(CheckResult{
			ID:         "fitout.resolve",
			Category:   "fitout",
			Name:       "Resolve Fit-Out Bundle Directory & Manifest",
			Status:     StatusFail,
			Required:   true,
			Detail:     resolveErr.Error(),
			DurationMS: time.Since(started).Milliseconds(),
		})
		rep.finalizeFitout(started)
		return rep
	}

	runFitoutDirChecksWithOpts(rep, bundleDir, manifestPath, opts)
	if opts.LiveVerify {
		rep.Metadata["live_verify"] = true
		rep.addCheck(runFitoutLivePlanCheck(ctx, bundleDir, opts, rep))
	}
	rep.finalizeFitout(started)
	return rep
}
